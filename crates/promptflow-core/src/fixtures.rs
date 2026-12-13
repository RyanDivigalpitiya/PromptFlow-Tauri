//! The protocol's contract fixtures.
//!
//! `fixtures/*.json` beside this crate are the written record of the wire format, the
//! merge rules (nodes and templates) and the style-run splice. `cargo test` asserts this
//! crate against them. They were born cross-language — an abandoned Swift client once
//! hand-mirrored the merge and was pinned to these same bytes — and they stay the
//! language-neutral statement of the protocol: every client today runs this crate, but a
//! second implementation would meet this one here and nowhere else.
//!
//! Comparison is **value-identical after decode**, never byte equality — two JSON
//! serializers will not agree on key order, and requiring them to would make the
//! fixtures a serializer test instead of a protocol test.
//!
//! Any protocol change edits the fixtures FIRST, in one commit with the suites.
//! `PF_REGEN_FIXTURES=1 cargo test -p promptflow-core` rewrites the `expected` halves
//! from the current Rust implementation — a review aid for authoring new cases, never
//! a way to make a red suite green.

use crate::merge::{NodeState, Side, Stored, StoredTemplate, TreeLookup};
use crate::model::{NodeKind, NodeRec, TrackerRole};
use crate::tracker::{derive, EffectiveRole, NodeSet, RoleKind, TrackedProject};
use crate::wire::{
    ChangesResponse, Current, ErrorResponse, HealthResponse, Outcome, PushRequest, PushResponse, Reason,
    SnapshotResponse, TemplateCurrent, TemplateOp, WireNode, WireTemplate,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::HashMap;
use uuid::Uuid;

/// Where the fixture directory sits: beside this crate's manifest.
pub fn fixtures_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

// MARK: - Wire-node encode/decode vectors

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireNodeFile {
    pub version: u32,
    pub cases: Vec<WireNodeCase>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireNodeCase {
    pub name: String,
    /// What arrives on the wire — may omit defaulted keys and may carry unknown ones.
    pub json: serde_json::Value,
    /// What a re-encode of the decoded value must equal, key for key.
    pub canonical: serde_json::Value,
}

// MARK: - Merge vectors

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeFile {
    pub version: u32,
    pub cases: Vec<MergeCase>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeCase {
    pub name: String,
    pub side: FixtureSide,
    #[serde(default)]
    pub tree: FixtureTree,
    pub stored: FixtureStored,
    pub incoming: FixtureIncoming,
    pub expected: FixtureExpected,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FixtureSide {
    Hub,
    Client,
}

impl From<FixtureSide> for Side {
    fn from(s: FixtureSide) -> Self {
        match s {
            FixtureSide::Hub => Side::Hub,
            FixtureSide::Client => Side::Client,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureTree {
    #[serde(default)]
    pub nodes: HashMap<Uuid, FixtureNodeState>,
    #[serde(default)]
    pub max_root_position: Option<i64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureNodeState {
    /// "live" | "deleted"
    pub state: FixtureLiveness,
    #[serde(default)]
    pub parent: Option<Uuid>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FixtureLiveness {
    Live,
    Deleted,
}

impl TreeLookup for FixtureTree {
    fn state(&self, id: Uuid) -> NodeState {
        match self.nodes.get(&id) {
            None => NodeState::Missing,
            Some(s) => match s.state {
                FixtureLiveness::Live => NodeState::Live { parent: s.parent },
                FixtureLiveness::Deleted => NodeState::Deleted,
            },
        }
    }
    fn max_root_position(&self) -> Option<i64> {
        self.max_root_position
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FixtureStored {
    Missing,
    Live { node: Box<WireNode> },
    #[serde(rename_all = "camelCase")]
    Tombstone { deleted_at: i64 },
}

impl From<&FixtureStored> for Stored {
    fn from(f: &FixtureStored) -> Self {
        match f {
            FixtureStored::Missing => Stored::Missing,
            FixtureStored::Live { node } => Stored::Live(node.clone()),
            FixtureStored::Tombstone { deleted_at } => Stored::Tombstone {
                deleted_at: *deleted_at,
            },
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FixtureIncoming {
    Upsert {
        node: Box<WireNode>,
    },
    #[serde(rename_all = "camelCase")]
    Delete {
        id: Uuid,
        deleted_at: i64,
    },
}

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureExpected {
    pub outcome: Outcome,
    #[serde(default)]
    pub reason: Option<Reason>,
    /// The node to store, when the merge writes one.
    #[serde(default)]
    pub write: Option<Box<WireNode>>,
    /// The tombstone instant to store, when the merge writes one.
    #[serde(default)]
    pub write_tombstone: Option<i64>,
    #[serde(default)]
    pub current: Option<Current>,
    #[serde(default)]
    pub repaired: bool,
    #[serde(default)]
    pub cascade: bool,
}

impl Default for Outcome {
    fn default() -> Self {
        Outcome::Applied
    }
}

/// Run one merge case through the real implementation.
pub fn run_merge_case(case: &MergeCase) -> FixtureExpected {
    let stored = Stored::from(&case.stored);
    match &case.incoming {
        FixtureIncoming::Upsert { node } => {
            let r = crate::merge::merge_upsert(node, &stored, &case.tree, case.side.into());
            FixtureExpected {
                outcome: r.outcome,
                reason: r.reason,
                write: r.write.map(Box::new),
                write_tombstone: None,
                current: r.current,
                repaired: r.repaired,
                cascade: false,
            }
        }
        FixtureIncoming::Delete { deleted_at, .. } => {
            let r = crate::merge::merge_delete(*deleted_at, &stored, case.side.into());
            FixtureExpected {
                outcome: r.outcome,
                reason: r.reason,
                write: None,
                write_tombstone: r.write_tombstone,
                current: r.current,
                repaired: false,
                cascade: r.cascade,
            }
        }
    }
}

// MARK: - Project Tracker derivation cases

/// `tracker_cases.json`: the derivation's table (D3, D4, D5). Unlike the files above it
/// pins no wire bytes: it is what `tracker::derive` here and its TypeScript twin,
/// `src/lib/tracker.ts`, must BOTH answer for the same node set — the two meet here and
/// nowhere else.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackerFile {
    pub version: u32,
    pub cases: Vec<TrackerCase>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackerCase {
    pub name: String,
    /// The node set, listed in ANY order (some cases list siblings out of order on
    /// purpose: the order is the derivation's to find).
    pub nodes: Vec<TrackerNodeIn>,
    pub expected: TrackerExpected,
}

/// One input node: only what the derivation reads, in the wire's spellings. Strict, so
/// a typo in a hand-written case fails the parse instead of reading as a default.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackerNodeIn {
    pub id: Uuid,
    pub parent: Option<Uuid>,
    pub position: i64,
    pub kind: NodeKind,
    pub is_completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracker_role: Option<TrackerRole>,
}

impl TrackerNodeIn {
    pub fn to_rec(&self) -> NodeRec {
        let mut r = NodeRec::new(String::new(), self.kind, self.parent, self.position);
        r.id = self.id;
        r.is_completed = self.is_completed;
        r.tracker_role = self.tracker_role;
        r
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackerExpected {
    /// The tree: projects in root order, each with its stages, each with its phases.
    pub projects: Vec<TrackedProject>,
    /// One entry for EVERY input node, in input order — `role` null for each node that
    /// is none of the three, so an implementation that assigns too much fails too.
    pub roles: Vec<TrackerRoleEntry>,
}

/// A node's effective role, flat: `project` and `number` for a stage; `project`,
/// `stage` and `number` for a phase; neither for a project or for null.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackerRoleEntry {
    pub id: Uuid,
    pub role: Option<RoleKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u32>,
}

impl TrackerRoleEntry {
    pub fn of(id: Uuid, role: Option<EffectiveRole>) -> Self {
        let (project, stage, number) = match role {
            None | Some(EffectiveRole::Project) => (None, None, None),
            Some(EffectiveRole::Stage { project, number }) => (Some(project), None, Some(number)),
            Some(EffectiveRole::Phase { project, stage, number }) => (Some(project), Some(stage), Some(number)),
        };
        TrackerRoleEntry { id, role: role.map(EffectiveRole::kind), project, stage, number }
    }
}

/// Derive one case: the tree, and every input node's effective role in input order.
pub fn run_tracker_case(case: &TrackerCase) -> TrackerExpected {
    let tracker = derive(&NodeSet::new(case.nodes.iter().map(TrackerNodeIn::to_rec)));
    TrackerExpected {
        projects: tracker.projects.clone(),
        roles: case.nodes.iter().map(|n| TrackerRoleEntry::of(n.id, tracker.role(n.id))).collect(),
    }
}

// MARK: - Template wire vectors (FIELD_SET 3)

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireTemplateFile {
    pub version: u32,
    pub cases: Vec<WireTemplateCase>,
}

/// One encode/decode case for the template record type and the sibling keys it added to
/// the request and response bodies. Heterogeneous on purpose — `type` names which wire
/// type `json` decodes as — because the property under test is usually about the BODY
/// (a node-only push writes no `templateOps`; an older hub's snapshot still decodes), not
/// about one struct.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireTemplateCase {
    pub name: String,
    /// `template` | `templateOp` | `templateCurrent` | `pushRequest` | `pushResponse` |
    /// `changesResponse` | `snapshotResponse` | `healthResponse` | `errorResponse`.
    #[serde(rename = "type")]
    pub kind: String,
    pub json: serde_json::Value,
    /// What a re-encode must equal. Absent = the case only asserts that `json` DECODES
    /// (an op this build does not know is skipped, never re-encoded).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical: Option<serde_json::Value>,
    /// For the two enums: which variant `json` must decode as.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

/// Decode `json` as `T`, then re-encode it — and check the canonical form is itself
/// stable, the property a second implementation would assert in its own key order.
fn round_trip<T: Serialize + DeserializeOwned>(
    case: &WireTemplateCase,
) -> Result<(serde_json::Value, T), String> {
    let decoded: T = serde_json::from_value(case.json.clone())
        .map_err(|e| format!("{}: decode failed: {e}", case.name))?;
    let reencoded = serde_json::to_value(&decoded).map_err(|e| e.to_string())?;
    if let Some(canonical) = &case.canonical {
        let again: T = serde_json::from_value(canonical.clone())
            .map_err(|e| format!("{}: the canonical form does not decode: {e}", case.name))?;
        let again = serde_json::to_value(&again).map_err(|e| e.to_string())?;
        if &again != canonical {
            return Err(format!("{}: the canonical form is not stable", case.name));
        }
    }
    Ok((reencoded, decoded))
}

/// Run one template wire case: `Ok(re-encoded)` (or `Ok(Null)` for a decode-only case),
/// `Err` naming what disagreed.
pub fn run_wire_template_case(case: &WireTemplateCase) -> Result<serde_json::Value, String> {
    let (reencoded, variant) = match case.kind.as_str() {
        "template" => (round_trip::<WireTemplate>(case)?.0, None),
        "templateOp" => {
            let (v, op) = round_trip::<TemplateOp>(case)?;
            let variant = match op {
                TemplateOp::Upsert { .. } => "upsert",
                TemplateOp::Delete { .. } => "delete",
                TemplateOp::Unknown => "unknown",
            };
            (v, Some(variant))
        }
        "templateCurrent" => {
            let (v, cur) = round_trip::<TemplateCurrent>(case)?;
            let variant = match cur {
                TemplateCurrent::Template(_) => "template",
                TemplateCurrent::Tombstone(_) => "tombstone",
            };
            (v, Some(variant))
        }
        "pushRequest" => (round_trip::<PushRequest>(case)?.0, None),
        "pushResponse" => (round_trip::<PushResponse>(case)?.0, None),
        "changesResponse" => (round_trip::<ChangesResponse>(case)?.0, None),
        "snapshotResponse" => (round_trip::<SnapshotResponse>(case)?.0, None),
        "healthResponse" => (round_trip::<HealthResponse>(case)?.0, None),
        "errorResponse" => (round_trip::<ErrorResponse>(case)?.0, None),
        other => return Err(format!("{}: unknown case type `{other}`", case.name)),
    };
    if let Some(want) = &case.variant {
        if variant != Some(want.as_str()) {
            return Err(format!(
                "{}: decoded as {variant:?}, expected `{want}`",
                case.name
            ));
        }
    }
    Ok(if case.canonical.is_some() {
        reencoded
    } else {
        serde_json::Value::Null
    })
}

// MARK: - Template merge vectors

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateMergeFile {
    pub version: u32,
    pub cases: Vec<TemplateMergeCase>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateMergeCase {
    pub name: String,
    pub side: FixtureSide,
    pub stored: FixtureStoredTemplate,
    pub incoming: FixtureTemplateIncoming,
    pub expected: FixtureTemplateExpected,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FixtureStoredTemplate {
    Missing,
    Live { template: WireTemplate },
    #[serde(rename_all = "camelCase")]
    Tombstone { deleted_at: i64 },
}

impl From<&FixtureStoredTemplate> for StoredTemplate {
    fn from(f: &FixtureStoredTemplate) -> Self {
        match f {
            FixtureStoredTemplate::Missing => StoredTemplate::Missing,
            FixtureStoredTemplate::Live { template } => StoredTemplate::Live(template.clone()),
            FixtureStoredTemplate::Tombstone { deleted_at } => StoredTemplate::Tombstone {
                deleted_at: *deleted_at,
            },
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FixtureTemplateIncoming {
    Upsert {
        template: WireTemplate,
    },
    #[serde(rename_all = "camelCase")]
    Delete { id: String, deleted_at: i64 },
}

/// Every key is written, `null` included, so a case states "NO current, NO write" in so
/// many words rather than by omission.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureTemplateExpected {
    pub outcome: Outcome,
    #[serde(default)]
    pub reason: Option<Reason>,
    #[serde(default)]
    pub write: Option<WireTemplate>,
    #[serde(default)]
    pub write_tombstone: Option<i64>,
    #[serde(default)]
    pub current: Option<TemplateCurrent>,
}

/// Run one template merge case through the real implementation.
pub fn run_template_merge_case(case: &TemplateMergeCase) -> FixtureTemplateExpected {
    let stored = StoredTemplate::from(&case.stored);
    match &case.incoming {
        FixtureTemplateIncoming::Upsert { template } => {
            let r = crate::merge::merge_template_upsert(template, &stored, case.side.into());
            FixtureTemplateExpected {
                outcome: r.outcome,
                reason: r.reason,
                write: r.write,
                write_tombstone: None,
                current: r.current,
            }
        }
        FixtureTemplateIncoming::Delete { deleted_at, .. } => {
            let r = crate::merge::merge_template_delete(*deleted_at, &stored, case.side.into());
            FixtureTemplateExpected {
                outcome: r.outcome,
                reason: r.reason,
                write: None,
                write_tombstone: r.write_tombstone,
                current: r.current,
            }
        }
    }
}

// MARK: - Splice vectors

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpliceFile {
    pub version: u32,
    pub cases: Vec<SpliceCase>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpliceCase {
    pub name: String,
    pub ranges: Vec<i64>,
    pub old_length: i64,
    pub location: i64,
    pub length: i64,
    pub replacement_length: i64,
    pub expected: Vec<i64>,
}

// MARK: - Device report vectors (query parameters)

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceReportFile {
    pub version: u32,
    /// A raw query string, and the report the hub must read from it.
    pub decode: Vec<DeviceReportDecodeCase>,
    /// A report, and the exact set of keys its query writes; it must decode back to itself.
    pub encode: Vec<DeviceReportEncodeCase>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceReportDecodeCase {
    pub name: String,
    pub query: String,
    pub report: serde_json::Value,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceReportEncodeCase {
    pub name: String,
    pub report: crate::wire::DeviceReport,
    pub keys: Vec<String>,
}

/// One decode vector: what `from_query` reads from the raw string, as JSON (absent fields
/// as `null`, so "a missing key reads as null" is itself pinned).
pub fn run_device_report_decode_case(case: &DeviceReportDecodeCase) -> serde_json::Value {
    serde_json::to_value(crate::wire::DeviceReport::from_query(&case.query)).unwrap()
}

/// One encode vector: the keys `to_query` writes (sorted), or the reason it does not
/// decode back to the report it came from.
pub fn run_device_report_encode_case(case: &DeviceReportEncodeCase) -> Result<Vec<String>, String> {
    let q = case.report.to_query();
    let back = crate::wire::DeviceReport::from_query(&q);
    if back != case.report {
        return Err(format!("{}: `{q}` decodes to {back:?}, not the report it came from", case.name));
    }
    let mut keys: Vec<String> = q
        .split('&')
        .filter(|kv| !kv.is_empty())
        .map(|kv| kv.split('=').next().unwrap_or("").to_string())
        .collect();
    keys.sort();
    Ok(keys)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn regenerating() -> bool {
        std::env::var("PF_REGEN_FIXTURES").is_ok()
    }

    fn read(name: &str) -> String {
        let p = fixtures_dir().join(name);
        std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("reading {}: {e}", p.display()))
    }

    fn load<T: DeserializeOwned>(name: &str) -> T {
        serde_json::from_str(&read(name)).unwrap_or_else(|e| panic!("parsing {name}: {e}"))
    }

    fn write(name: &str, value: &impl Serialize) {
        let p = fixtures_dir().join(name);
        let json = serde_json::to_string_pretty(value).unwrap();
        std::fs::write(&p, format!("{json}\n")).unwrap();
        eprintln!("regenerated {}", p.display());
    }

    /// Each suite's comparison is a function over a parsed file, returning EVERY case that
    /// disagrees (a protocol change usually moves several at once, and the set is what says
    /// which rule moved). With `regen` it instead rewrites the expected halves in place.
    /// The `#[test]`s run these on the files on disk; `the_checks_can_actually_fail` runs
    /// the very same functions on in-memory corrupted copies.
    fn wire_nodes_failures(file: &mut WireNodeFile, regen: bool) -> Vec<String> {
        let mut failures = Vec::new();
        for case in &mut file.cases {
            let decoded: WireNode = match serde_json::from_value(case.json.clone()) {
                Ok(d) => d,
                Err(e) => {
                    failures.push(format!("{}: decode failed: {e}", case.name));
                    continue;
                }
            };
            let reencoded = serde_json::to_value(&decoded).unwrap();
            if regen {
                case.canonical = reencoded;
                continue;
            }
            if reencoded != case.canonical {
                failures.push(format!("{}: re-encode differs from the canonical form", case.name));
                continue;
            }
            // And the canonical form must itself decode to the same value — what a second
            // implementation, ordering keys its own way, would assert.
            match serde_json::from_value::<WireNode>(case.canonical.clone()) {
                Ok(again) if again == decoded => {}
                _ => failures.push(format!("{}: canonical form is not stable", case.name)),
            }
        }
        failures
    }

    fn merge_failures(file: &mut MergeFile, regen: bool) -> Vec<String> {
        let mut failures = Vec::new();
        for case in &mut file.cases {
            let actual = run_merge_case(case);
            if regen {
                case.expected = actual;
            } else if actual != case.expected {
                failures.push(format!(
                    "merge vector `{}`\n  expected {:?}\n  actual   {:?}",
                    case.name, case.expected, actual
                ));
            }
        }
        failures
    }

    fn wire_template_failures(file: &mut WireTemplateFile, regen: bool) -> Vec<String> {
        let mut failures = Vec::new();
        for case in &mut file.cases {
            let actual = match run_wire_template_case(case) {
                Ok(a) => a,
                Err(e) => {
                    failures.push(e);
                    continue;
                }
            };
            if regen {
                if case.canonical.is_some() {
                    case.canonical = Some(actual);
                }
            } else if let Some(canonical) = &case.canonical {
                if &actual != canonical {
                    failures.push(format!("{}: re-encode differs from the canonical form", case.name));
                }
            }
        }
        failures
    }

    fn template_merge_failures(file: &mut TemplateMergeFile, regen: bool) -> Vec<String> {
        let mut failures = Vec::new();
        for case in &mut file.cases {
            let actual = run_template_merge_case(case);
            if regen {
                case.expected = actual;
            } else if actual != case.expected {
                failures.push(format!(
                    "template vector `{}`\n  expected {:?}\n  actual   {:?}",
                    case.name, case.expected, actual
                ));
            }
        }
        failures
    }

    fn splice_failures(file: &mut SpliceFile, regen: bool) -> Vec<String> {
        let mut failures = Vec::new();
        for case in &mut file.cases {
            let actual = crate::splice::splice_ranges(
                &case.ranges,
                case.old_length,
                case.location,
                case.length,
                case.replacement_length,
            );
            if regen {
                case.expected = actual;
            } else if actual != case.expected {
                failures.push(format!(
                    "splice vector `{}`: expected {:?}, got {:?}",
                    case.name, case.expected, actual
                ));
            }
        }
        failures
    }

    fn device_report_failures(file: &mut DeviceReportFile, regen: bool) -> Vec<String> {
        let mut failures = Vec::new();
        for case in &mut file.decode {
            let actual = run_device_report_decode_case(case);
            if regen {
                case.report = actual;
            } else if actual != case.report {
                failures.push(format!(
                    "device report `{}`\n  expected {}\n  actual   {}",
                    case.name, case.report, actual
                ));
            }
        }
        for case in &mut file.encode {
            match run_device_report_encode_case(case) {
                Ok(keys) if regen => case.keys = keys,
                Ok(keys) if keys != case.keys => failures.push(format!(
                    "device report `{}`: writes keys {keys:?}, expected {:?}",
                    case.name, case.keys
                )),
                Ok(_) => {}
                Err(e) => failures.push(e),
            }
        }
        failures
    }

    fn tracker_failures(file: &mut TrackerFile, regen: bool) -> Vec<String> {
        let mut failures = Vec::new();
        for case in &mut file.cases {
            let mut seen = std::collections::HashSet::new();
            if let Some(dup) = case.nodes.iter().find(|n| !seen.insert(n.id)) {
                failures.push(format!("tracker case `{}`: node {} is listed twice", case.name, dup.id));
                continue;
            }
            let actual = run_tracker_case(case);
            if regen {
                case.expected = actual;
                continue;
            }
            let mut problems = Vec::new();
            let input: Vec<Uuid> = case.nodes.iter().map(|n| n.id).collect();
            let listed: Vec<Uuid> = case.expected.roles.iter().map(|r| r.id).collect();
            if listed != input {
                problems.push("`roles` must list every input node once, in input order".to_string());
            } else {
                for (want, got) in case.expected.roles.iter().zip(&actual.roles) {
                    if want != got {
                        problems.push(format!(
                            "role of {}: expected {}, got {}",
                            want.id,
                            serde_json::to_string(want).unwrap(),
                            serde_json::to_string(got).unwrap()
                        ));
                    }
                }
            }
            if actual.projects != case.expected.projects {
                problems.push(format!(
                    "the tree:\n    expected {}\n    actual   {}",
                    serde_json::to_string(&case.expected.projects).unwrap(),
                    serde_json::to_string(&actual.projects).unwrap()
                ));
            }
            if !problems.is_empty() {
                failures.push(format!("tracker case `{}`\n  {}", case.name, problems.join("\n  ")));
            }
        }
        failures
    }

    /// Run one suite over its file on disk: rewrite it when regenerating, else fail with
    /// every disagreeing case.
    fn run_suite<F: Serialize + DeserializeOwned>(
        name: &str,
        failures_of: fn(&mut F, bool) -> Vec<String>,
    ) {
        let mut file: F = load(name);
        let failures = failures_of(&mut file, regenerating());
        if regenerating() {
            write(name, &file);
        }
        assert!(failures.is_empty(), "{name}: {} failing:\n{}", failures.len(), failures.join("\n"));
    }

    #[test]
    fn wire_nodes_round_trip() {
        run_suite::<WireNodeFile>("wire_nodes.json", wire_nodes_failures);
    }

    #[test]
    fn merge_vectors_match() {
        run_suite::<MergeFile>("merge_vectors.json", merge_failures);
    }

    #[test]
    fn wire_templates_round_trip() {
        run_suite::<WireTemplateFile>("wire_templates.json", wire_template_failures);
    }

    /// The hub's identity (FIELD_SET 4): a `hubId` sibling key on health, a changes page, a
    /// snapshot and a push response — and a body from a hub that predates it decodes and
    /// writes none back. Same case shape as the template file, so the same runner.
    #[test]
    fn wire_hub_identity_round_trips() {
        run_suite::<WireTemplateFile>("wire_hub_identity.json", wire_template_failures);
    }

    /// An error body (Phase 8, D8.17): a 428 names what the held push would KILL (`kills`,
    /// cascades included — the hub's own `held_deletes`) beside `deletes` and `threshold`;
    /// an older hub's 428 has no `kills` and still decodes. An error body is not a stored
    /// wire key, so FIELD_SET does not move.
    #[test]
    fn wire_errors_round_trip() {
        run_suite::<WireTemplateFile>("wire_errors.json", wire_template_failures);
    }

    #[test]
    fn template_vectors_match() {
        run_suite::<TemplateMergeFile>("template_vectors.json", template_merge_failures);
    }

    #[test]
    fn splice_vectors_match() {
        run_suite::<SpliceFile>("splice_vectors.json", splice_failures);
    }

    /// The device report a client sends as query parameters, and how leniently the hub
    /// reads it (never a failure: a sync request is never refused for its report).
    #[test]
    fn device_report_vectors_match() {
        run_suite::<DeviceReportFile>("device_report.json", device_report_failures);
    }

    /// The Project Tracker's derivation (D3, D4, D5) against its table — the same table
    /// the frontend's twin, `src/lib/tracker.ts`, reads.
    #[test]
    fn tracker_cases_match() {
        run_suite::<TrackerFile>("tracker_cases.json", tracker_failures);
    }

    /// A verifier that passes everything proves nothing. Each suite's OWN comparison is run
    /// on an in-memory copy of its file with one expectation corrupted, and must report
    /// exactly that case — so dropping a comparison, or a suite that returns early, fails
    /// here. The corruptions are believable wrong answers, not noise.
    #[test]
    fn the_checks_can_actually_fail() {
        fn caught(failures: &[String], case: &str) {
            assert!(
                failures.len() == 1 && failures[0].contains(case),
                "the corrupted case `{case}` must be the one failure reported: {failures:?}"
            );
        }

        // An encoder that writes a key the canonical form lacks. (Dropping a DEFAULTED key
        // — the decode is unchanged — is what only the re-encode comparison can see; a
        // changed value would also trip the stability check behind it.)
        let mut f: WireNodeFile = load("wire_nodes.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.canonical.get("boldRanges").is_some_and(|v| v == &serde_json::json!([])))
            .expect("a node case with empty bold ranges");
        let name = c.name.clone();
        c.canonical.as_object_mut().unwrap().remove("boldRanges");
        caught(&wire_nodes_failures(&mut f, false), &name);

        // A merge that applied what it should have refused.
        let mut f: MergeFile = load("merge_vectors.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.expected.outcome == Outcome::Rejected)
            .expect("a rejected merge vector");
        let name = c.name.clone();
        c.expected.outcome = Outcome::Applied;
        caught(&merge_failures(&mut f, false), &name);

        // An older hub's health read as one that holds templates. (Self-consistent as a
        // canonical form, so only the re-encode comparison can catch it.)
        let mut f: WireTemplateFile = load("wire_templates.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.name.starts_with("health from an older hub"))
            .expect("the older-hub health case");
        let name = c.name.clone();
        c.canonical.as_mut().unwrap()["fieldSet"] = serde_json::json!(3);
        caught(&wire_template_failures(&mut f, false), &name);

        // A snapshot whose identity was dropped on the way through — the shape an encoder
        // without the key would produce, and the one thing a client compares to tell a
        // restored hub from a reset one.
        let mut f: WireTemplateFile = load("wire_hub_identity.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.name.starts_with("a snapshot names the hub"))
            .expect("the snapshot identity case");
        let name = c.name.clone();
        c.canonical.as_mut().unwrap().as_object_mut().unwrap().remove("hubId");
        caught(&wire_template_failures(&mut f, false), &name);
        // …and a push response whose restore generation was dropped.
        let mut f: WireTemplateFile = load("wire_hub_identity.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.name.starts_with("a push response names the restore generation"))
            .expect("the push restore-generation case");
        let name = c.name.clone();
        c.canonical.as_mut().unwrap().as_object_mut().unwrap().remove("restoreGen");
        caught(&wire_template_failures(&mut f, false), &name);

        // The answer the brief first proposed for an identical re-push: a tie that echoes
        // the whole stored body back.
        let mut f: TemplateMergeFile = load("template_vectors.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.name.starts_with("hub: an identical re-push"))
            .expect("the identical re-push vector");
        let name = c.name.clone();
        let FixtureStoredTemplate::Live { template } = &c.stored else { panic!() };
        c.expected.outcome = Outcome::Rejected;
        c.expected.reason = Some(Reason::Tie);
        c.expected.current = Some(TemplateCurrent::Template(template.clone()));
        caught(&template_merge_failures(&mut f, false), &name);

        // A splice that grew a run.
        let mut f: SpliceFile = load("splice_vectors.json");
        let name = f.cases[0].name.clone();
        f.cases[0].expected.push(999);
        caught(&splice_failures(&mut f, false), &name);

        // A hub that read a negative queue length as-is — FLEET's intake refuses a
        // negative count, and would blank the whole card for one device's report.
        let mut f: DeviceReportFile = load("device_report.json");
        let c = f
            .decode
            .iter_mut()
            .find(|c| c.name.starts_with("a negative queue length"))
            .expect("the negative queue case");
        let name = c.name.clone();
        c.report["queued"] = serde_json::json!(-3);
        caught(&device_report_failures(&mut f, false), &name);
        // …and an encoder that wrote a key under its Rust name.
        let mut f: DeviceReportFile = load("device_report.json");
        let c = &mut f.encode[1];
        let name = c.name.clone();
        c.keys = vec!["field_set".into(), "label".into()];
        caught(&device_report_failures(&mut f, false), &name);

        // A derivation that counted a divider among a stage's phases. Only the ROLES half is
        // corrupted — the divider given a phase's entry, the tree left right — so the role
        // comparison alone must see it.
        let mut f: TrackerFile = load("tracker_cases.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.name.starts_with("dividers among phases"))
            .expect("the dividers case");
        let name = c.name.clone();
        let divider = c.nodes.iter().find(|n| n.kind == NodeKind::Line && n.tracker_role.is_none()).unwrap().id;
        let phase = c.expected.roles.iter().find(|r| r.role == Some(RoleKind::Phase)).unwrap().clone();
        let e = c.expected.roles.iter_mut().find(|r| r.id == divider).unwrap();
        *e = TrackerRoleEntry { id: divider, number: Some(1), ..phase };
        caught(&tracker_failures(&mut f, false), &name);
        // …and one that broke a position tie by the order the nodes were listed in. Only
        // the TREE is corrupted this time.
        let mut f: TrackerFile = load("tracker_cases.json");
        let c = f
            .cases
            .iter_mut()
            .find(|c| c.name.starts_with("sibling order: position first"))
            .expect("the tie-break case");
        let name = c.name.clone();
        let phases = &mut c.expected.projects[1].stages[1].phases;
        phases[1..].reverse();
        for (i, p) in phases.iter_mut().enumerate() {
            p.number = i as u32 + 1;
        }
        caught(&tracker_failures(&mut f, false), &name);
    }
}
