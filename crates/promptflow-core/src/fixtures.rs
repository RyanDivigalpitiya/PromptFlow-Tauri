//! The cross-language contract fixtures.
//!
//! `fixtures/*.json` beside this crate are the SHARED source of truth for the wire
//! format, the merge rules and the style-run splice. `cargo test` here asserts the Rust
//! implementation against them; `SyncContractTests` in the SwiftUI repo decodes the same
//! files and asserts its hand-written Swift against them. The two implementations meet
//! at these bytes and nowhere else.
//!
//! Comparison is **value-identical after decode**, never byte equality — two JSON
//! serializers will not agree on key order, and requiring them to would make the
//! fixtures a serializer test instead of a protocol test.
//!
//! Any protocol change edits the fixtures FIRST, in one commit with both suites.
//! `PF_REGEN_FIXTURES=1 cargo test -p promptflow-core` rewrites the `expected` halves
//! from the current Rust implementation — a review aid for authoring new cases, never
//! a way to make a red suite green.

use crate::merge::{NodeState, Side, Stored, StoredTemplate, TreeLookup};
use crate::wire::{
    ChangesResponse, Current, HealthResponse, Outcome, PushRequest, PushResponse, Reason,
    SnapshotResponse, TemplateCurrent, TemplateOp, WireNode, WireTemplate,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::HashMap;
use uuid::Uuid;

/// Where the fixture directory sits relative to this source file. The Swift side walks
/// up from `#filePath` to find the sibling checkout; here `CARGO_MANIFEST_DIR` is exact.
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
    /// `changesResponse` | `snapshotResponse` | `healthResponse`.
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

    fn write(name: &str, value: &impl Serialize) {
        let p = fixtures_dir().join(name);
        let json = serde_json::to_string_pretty(value).unwrap();
        std::fs::write(&p, format!("{json}\n")).unwrap();
        eprintln!("regenerated {}", p.display());
    }

    #[test]
    fn wire_nodes_round_trip() {
        let mut file: WireNodeFile = serde_json::from_str(&read("wire_nodes.json")).unwrap();
        for case in &mut file.cases {
            let decoded: WireNode = serde_json::from_value(case.json.clone())
                .unwrap_or_else(|e| panic!("{}: decode failed: {e}", case.name));
            let reencoded = serde_json::to_value(&decoded).unwrap();
            if regenerating() {
                case.canonical = reencoded;
                continue;
            }
            assert_eq!(
                reencoded, case.canonical,
                "{}: re-encode differs from the canonical form",
                case.name
            );
            // And the canonical form must itself decode to the same value — the
            // property the Swift side asserts, since its encoder orders keys its own
            // way.
            let again: WireNode = serde_json::from_value(case.canonical.clone()).unwrap();
            assert_eq!(again, decoded, "{}: canonical form is not stable", case.name);
        }
        if regenerating() {
            write("wire_nodes.json", &file);
        }
    }

    #[test]
    fn merge_vectors_match() {
        let mut file: MergeFile = serde_json::from_str(&read("merge_vectors.json")).unwrap();
        for case in &mut file.cases {
            let actual = run_merge_case(case);
            if regenerating() {
                case.expected = actual;
                continue;
            }
            assert_eq!(actual, case.expected, "merge vector `{}`", case.name);
        }
        if regenerating() {
            write("merge_vectors.json", &file);
        }
    }

    #[test]
    fn wire_templates_round_trip() {
        let mut file: WireTemplateFile =
            serde_json::from_str(&read("wire_templates.json")).unwrap();
        for case in &mut file.cases {
            let actual = run_wire_template_case(case).unwrap_or_else(|e| panic!("{e}"));
            if regenerating() {
                if case.canonical.is_some() {
                    case.canonical = Some(actual);
                }
                continue;
            }
            if let Some(canonical) = &case.canonical {
                assert_eq!(
                    &actual, canonical,
                    "{}: re-encode differs from the canonical form",
                    case.name
                );
            }
        }
        if regenerating() {
            write("wire_templates.json", &file);
        }
    }

    #[test]
    fn template_vectors_match() {
        let mut file: TemplateMergeFile =
            serde_json::from_str(&read("template_vectors.json")).unwrap();
        // Every disagreement, not just the first: a merge change usually moves several
        // vectors at once, and the set is what tells you which rule moved.
        let mut failures = Vec::new();
        for case in &mut file.cases {
            let actual = run_template_merge_case(case);
            if regenerating() {
                case.expected = actual;
                continue;
            }
            if actual != case.expected {
                failures.push(format!(
                    "template vector `{}`\n  expected {:?}\n  actual   {:?}",
                    case.name, case.expected, actual
                ));
            }
        }
        if regenerating() {
            write("template_vectors.json", &file);
        }
        assert!(failures.is_empty(), "{} failing:\n{}", failures.len(), failures.join("\n"));
    }

    #[test]
    fn splice_vectors_match() {
        let mut file: SpliceFile = serde_json::from_str(&read("splice_vectors.json")).unwrap();
        for case in &mut file.cases {
            let actual = crate::splice::splice_ranges(
                &case.ranges,
                case.old_length,
                case.location,
                case.length,
                case.replacement_length,
            );
            if regenerating() {
                case.expected = actual;
                continue;
            }
            assert_eq!(actual, case.expected, "splice vector `{}`", case.name);
        }
        if regenerating() {
            write("splice_vectors.json", &file);
        }
    }

    /// A verifier that passes everything proves nothing: corrupt one expectation and
    /// the suite above must notice.
    #[test]
    fn the_checks_can_actually_fail() {
        let file: SpliceFile = serde_json::from_str(&read("splice_vectors.json")).unwrap();
        let case = &file.cases[0];
        let mut wrong = case.expected.clone();
        wrong.push(999);
        let actual = crate::splice::splice_ranges(
            &case.ranges,
            case.old_length,
            case.location,
            case.length,
            case.replacement_length,
        );
        assert_ne!(actual, wrong);

        // A template merge case: hand the identical re-push the answer the brief first
        // proposed (a tie that echoes the whole body back) and the runner must disagree.
        let file: TemplateMergeFile =
            serde_json::from_str(&read("template_vectors.json")).unwrap();
        let case = file
            .cases
            .iter()
            .find(|c| c.name.starts_with("hub: an identical re-push"))
            .expect("the identical re-push vector");
        let mut wrong = run_template_merge_case(case);
        assert_eq!(wrong, case.expected, "the vector itself must pass");
        wrong.outcome = Outcome::Rejected;
        wrong.reason = Some(Reason::Tie);
        assert_ne!(run_template_merge_case(case), wrong);

        // And a template wire case: a node-only push that grew an empty `templateOps`
        // key must be caught by the canonical comparison.
        let file: WireTemplateFile = serde_json::from_str(&read("wire_templates.json")).unwrap();
        let case = file
            .cases
            .iter()
            .find(|c| c.name.starts_with("a node-only push"))
            .expect("the node-only push case");
        let mut wrong = case.canonical.clone().unwrap();
        wrong["templateOps"] = serde_json::json!([]);
        assert_ne!(run_wire_template_case(case).unwrap(), wrong);
    }
}
