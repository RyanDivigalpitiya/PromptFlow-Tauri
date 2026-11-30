//! The sync wire format — protocol v1.
//!
//! Deliberately a SEPARATE serialization from the `promptflow.outline` export format,
//! which stays byte-compatible with the SwiftUI app and whose seconds-precision ISO
//! dates are far too coarse for merge clocks. Nothing here may leak into `archive.rs`
//! and nothing there may leak into here.
//!
//! Forward compatibility: every type decodes with serde's default of IGNORING unknown
//! keys, so a newer peer may add fields without breaking an older one. Do not add
//! `deny_unknown_fields` anywhere in this module.

use crate::model::{is_false, NodeKind, NodeRec, Stage};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Bumped only on a BREAKING change. Requests carrying a different major version are
/// rejected 400; responses always state theirs.
pub const PROTOCOL_VERSION: u32 = 1;

/// Which ADDITIVE wire changes this build carries — bumped by one in the same commit as
/// every new `WireNode` key, `Stage` value or record type. Within protocol v1 an older
/// peer decodes newer payloads by ignoring what it does not know, which is safe for a
/// CLIENT but silently lossy for a HUB: it re-encodes every payload through its own
/// `WireNode` and drops the rest. So the hub and every app report this number (Phase 5's
/// status surface), and an app whose number is above the hub's means "redeploy the hub".
/// 0 is any build from before this constant (the hub on the mini in Nov 2026 predates
/// even `stage`). The history is pinned by `field_set_names_every_wire_key`. The hub
/// reports its own on `/v1/health` (`fieldSet`), so a client can tell "this hub predates
/// templates" from "this hub holds none" — and a SEED refuses a hub whose number is below
/// this build's, since a seed is the one push that hands the hub everything at once.
pub const FIELD_SET: u32 = 5;

/// The device id the hub uses for its own deterministic repairs (reparent-to-root,
/// cascade tombstones). Reserved: no real device may claim it, and `/v1/changes` never
/// filters it out — a repair triggered by device A's push must still reach A.
pub const SERVER_DEVICE_ID: &str = "server";

/// A node as it travels between devices and the hub.
///
/// `NodeRec`'s own serde output is NOT used: it carries `is_collapsed`, which is
/// per-window UI state in both apps and must never sync. Dates are ms-epoch integers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireNode {
    pub id: Uuid,
    /// `None` = a root node.
    pub parent: Option<Uuid>,
    pub position: i64,
    pub text: String,
    pub note: String,
    pub kind: NodeKind,
    pub is_completed: bool,
    pub is_highlighted: bool,
    /// Structure group. Absent ⇒ `Planning`, and `Planning` is never WRITTEN: every node
    /// at the default stage encodes byte-identically to protocol v1 before stages existed,
    /// so this is an additive change an older peer decodes by ignoring the key. (An older
    /// HUB would also drop a non-default value on its way through — it re-encodes every
    /// payload through its own `WireNode` — so the hub must be redeployed before a client
    /// that sets stages syncs through it.)
    #[serde(default, skip_serializing_if = "Stage::is_default")]
    pub stage: Stage,
    /// Structure group, beside `stage` (see `NodeRec::prefers_executing`). Same additive
    /// rule: `false` is never written, so a node that never chose Executing encodes exactly
    /// as before — and an older hub would DROP a `true` on its way through, so it needs the
    /// same redeploy `stage` does.
    #[serde(default, skip_serializing_if = "is_false")]
    pub prefers_executing: bool,
    /// Structure group, beside `is_highlighted` (see `NodeRec::focus_position`). `None` is
    /// never written, so an unpinned node encodes byte-identically to before (FIELD_SET 2).
    /// The usual additive caveats: a hub that predates it DROPS it on the way through, so
    /// redeploy first; and an older client that pushes a structure change on a pinned node
    /// erases it — the pane then shows that node in pin order instead of failing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_position: Option<i64>,
    #[serde(default)]
    pub bold_ranges: Vec<i64>,
    #[serde(default)]
    pub italic_ranges: Vec<i64>,
    #[serde(default)]
    pub underline_ranges: Vec<i64>,
    pub created_at: i64,
    /// Content clock: text, note, and the three style-range arrays.
    pub updated_at: i64,
    /// Structure clock: parent, position, kind, is_completed, completed_at,
    /// is_highlighted, stage, prefers_executing, focus_position.
    pub structure_updated_at: i64,
    #[serde(default)]
    pub completed_at: Option<i64>,
}

impl WireNode {
    /// The larger of the two clocks — the "this node changed at all" instant, used by
    /// the resurrect test and the delete-vs-edit race.
    pub fn newest_clock(&self) -> i64 {
        self.updated_at.max(self.structure_updated_at)
    }

    /// Copy the CONTENT group (and its clock) out of `src`.
    pub fn take_content(&mut self, src: &WireNode) {
        self.text = src.text.clone();
        self.note = src.note.clone();
        self.bold_ranges = src.bold_ranges.clone();
        self.italic_ranges = src.italic_ranges.clone();
        self.underline_ranges = src.underline_ranges.clone();
        self.updated_at = src.updated_at;
    }

    /// Whether `self` and `other` agree on every CONTENT field, clocks aside. Defined
    /// through `take_content`, so it can never drift from the group's membership.
    pub fn same_content(&self, other: &WireNode) -> bool {
        let mut x = self.clone();
        x.take_content(other);
        x.updated_at = self.updated_at;
        x == *self
    }

    /// Whether `self` and `other` agree on every STRUCTURE field, clocks aside (through
    /// `take_structure`, for the same reason).
    pub fn same_structure(&self, other: &WireNode) -> bool {
        let mut x = self.clone();
        x.take_structure(other);
        x.structure_updated_at = self.structure_updated_at;
        x == *self
    }

    /// Copy the STRUCTURE group (and its clock) out of `src`.
    pub fn take_structure(&mut self, src: &WireNode) {
        self.parent = src.parent;
        self.position = src.position;
        self.kind = src.kind;
        self.is_completed = src.is_completed;
        self.completed_at = src.completed_at;
        self.is_highlighted = src.is_highlighted;
        self.stage = src.stage;
        self.prefers_executing = src.prefers_executing;
        self.focus_position = src.focus_position;
        self.structure_updated_at = src.structure_updated_at;
    }
}

impl From<&NodeRec> for WireNode {
    fn from(r: &NodeRec) -> Self {
        WireNode {
            id: r.id,
            parent: r.parent,
            position: r.position,
            text: r.text.clone(),
            note: r.note.clone(),
            kind: r.kind,
            is_completed: r.is_completed,
            is_highlighted: r.is_highlighted,
            stage: r.stage,
            prefers_executing: r.prefers_executing,
            focus_position: r.focus_position,
            bold_ranges: r.bold_ranges.clone(),
            italic_ranges: r.italic_ranges.clone(),
            underline_ranges: r.underline_ranges.clone(),
            created_at: r.created_at,
            updated_at: r.updated_at,
            // A row written before the two-clock split reads back 0; the content clock
            // is the only history it has, so that is what the structure clock inherits.
            structure_updated_at: if r.structure_updated_at == 0 {
                r.updated_at
            } else {
                r.structure_updated_at
            },
            completed_at: r.completed_at,
        }
    }
}

impl From<&WireNode> for NodeRec {
    /// `is_collapsed` is not on the wire, so a node arriving from another device lands
    /// EXPANDED. That is the right default and not a loss: collapse is per-window state
    /// in this app, and the flag on `NodeRec` exists only to seed the export format.
    fn from(w: &WireNode) -> Self {
        NodeRec {
            id: w.id,
            parent: w.parent,
            position: w.position,
            text: w.text.clone(),
            note: w.note.clone(),
            kind: w.kind,
            is_completed: w.is_completed,
            is_highlighted: w.is_highlighted,
            stage: w.stage,
            prefers_executing: w.prefers_executing,
            focus_position: w.focus_position,
            is_collapsed: false,
            bold_ranges: w.bold_ranges.clone(),
            italic_ranges: w.italic_ranges.clone(),
            underline_ranges: w.underline_ranges.clone(),
            created_at: w.created_at,
            updated_at: w.updated_at,
            structure_updated_at: w.structure_updated_at,
            completed_at: w.completed_at,
        }
    }
}

/// Merge a wire node into an EXISTING local record, preserving the fields the wire
/// deliberately does not carry. Only `is_collapsed` qualifies today — a remote edit
/// must not silently expand a subtree the local window had folded in its export seed.
pub fn apply_wire_to_rec(w: &WireNode, existing: Option<&NodeRec>) -> NodeRec {
    let mut rec = NodeRec::from(w);
    if let Some(old) = existing {
        rec.is_collapsed = old.is_collapsed;
    }
    rec
}

// MARK: - Ops

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WireOp {
    Upsert {
        node: Box<WireNode>,
    },
    #[serde(rename_all = "camelCase")]
    Delete {
        id: Uuid,
        deleted_at: i64,
    },
}

impl WireOp {
    pub fn upsert(node: WireNode) -> Self {
        WireOp::Upsert {
            node: Box::new(node),
        }
    }

    pub fn node_id(&self) -> Uuid {
        match self {
            WireOp::Upsert { node } => node.id,
            WireOp::Delete { id, .. } => *id,
        }
    }

    pub fn is_delete(&self) -> bool {
        matches!(self, WireOp::Delete { .. })
    }
}

/// Reorder a batch so a node is never applied before its parent, when both are in the
/// batch.
///
/// **This is not a nicety — without it a first sync shreds the outline.** Tree validation
/// repairs a node whose parent it cannot find by moving it to the ROOT, which is right
/// when the parent is genuinely gone and catastrophic when the parent is merely three
/// entries further down the same batch. Every producer of a batch has an order that is
/// arbitrary with respect to the tree: the desktop outbox sorts by `(queued_at, node_id)`
/// and a first-configuration seed stamps every row with ONE `queued_at`, so it degenerates
/// to uuid order; the iPad pushes an unordered SwiftData fetch; and `/v1/snapshot` returns
/// rows in whatever order SQLite hands back. Half a nested outline arriving child-first
/// ends up flat, on the hub and — because the repair does not move the structure clock —
/// on the device that sent it.
///
/// A stable partial sort, not a full topological one: an op moves only when something
/// else in the batch must precede it, so ordinary batches come out untouched and the
/// relative order of everything else (including deletes, and an upsert and delete of the
/// same node) is preserved. A parent chain that loops — only reachable from corrupted data
/// — falls out on the safety valve rather than spinning, and tree validation catches it.
pub fn order_parents_first(ops: &mut Vec<WireOp>) {
    use std::collections::{HashMap, HashSet};

    // Only UPSERTS can depend on anything: a delete names a node whose parent is
    // irrelevant to it.
    let parents: HashMap<Uuid, Uuid> = ops
        .iter()
        .filter_map(|op| match op {
            WireOp::Upsert { node } => node.parent.map(|p| (node.id, p)),
            _ => None,
        })
        .collect();
    let upserted: HashSet<Uuid> = ops
        .iter()
        .filter_map(|op| match op {
            WireOp::Upsert { node } => Some(node.id),
            _ => None,
        })
        .collect();
    // Nothing in this batch waits on anything else in it — the common case, and worth
    // detecting so an ordinary push does no work at all.
    if !parents
        .iter()
        .any(|(child, parent)| child != parent && upserted.contains(parent))
    {
        return;
    }

    let mut emitted: HashSet<Uuid> = HashSet::new();
    let mut out: Vec<WireOp> = Vec::with_capacity(ops.len());
    let mut pending: Vec<WireOp> = std::mem::take(ops);
    while !pending.is_empty() {
        let mut deferred = Vec::new();
        let mut progressed = false;
        for op in pending {
            let ready = match &op {
                WireOp::Upsert { node } => match node.parent {
                    Some(p) if p != node.id && upserted.contains(&p) => emitted.contains(&p),
                    _ => true,
                },
                WireOp::Delete { .. } => true,
            };
            if ready {
                emitted.insert(op.node_id());
                out.push(op);
                progressed = true;
            } else {
                deferred.push(op);
            }
        }
        if !progressed {
            // A cycle among the batch's own parents. Emit the rest in their original order
            // and let tree validation deal with it — that is exactly what it is for.
            out.extend(deferred);
            break;
        }
        pending = deferred;
    }
    *ops = out;
}

// MARK: - Per-op results

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// The stored row now IS what the client pushed. (Includes a redundant re-push of
    /// state the hub already held — nothing was written, but nothing disagrees either.)
    Applied,
    /// Some of what the client pushed survived and some did not: one clock group lost,
    /// or tree validation repaired the result. `current` always accompanies this.
    Partial,
    /// Nothing the client pushed was taken.
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// A stored edit is newer than the pushed op.
    Stale,
    /// A standing tombstone outlives the pushed node.
    Tombstone,
    /// Equal clocks: the hub is canonical, so the stored value stands.
    Tie,
    /// Clocks beyond `server_now + 24h` — a broken device clock.
    ClockSkew,
    /// Structurally impossible (a cycle, a self-parent).
    Invalid,
}

/// What the hub currently holds for a node, handed back so the pusher can re-converge
/// from the push response alone — no extra pull round-trip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Current {
    Node(Box<WireNode>),
    Tombstone(TombstoneRef),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TombstoneRef {
    pub id: Uuid,
    pub deleted_at: i64,
}

impl Current {
    pub fn node(n: WireNode) -> Self {
        Current::Node(Box::new(n))
    }

    pub fn id(&self) -> Uuid {
        match self {
            Current::Node(n) => n.id,
            Current::Tombstone(t) => t.id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpResult {
    pub id: Uuid,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<Current>,
}

// MARK: - Prompt templates (the second record type, FIELD_SET 3)
//
// Everything a template adds to the protocol is a SIBLING key beside the node arrays —
// `templateOps` on a push and a changes page, `templateResults` on a push response,
// `templates` on a snapshot — never a new `WireOp` variant and never a template inside
// `Current`. `WireOp` and `Current` are closed: an older client's `read_json` of a page
// carrying a variant it does not know fails outright and the device is wedged forever,
// and an older hub answers the whole push 400, node ops included. An unknown sibling key
// is simply ignored by both. So a node-only push encodes byte-identically to before
// (`templateOps` is never written empty), and a pre-template peer degrades to "no
// templates" instead of "no sync".

/// A template as it travels. ONE clock, `updatedAt`, covering `name` and `body` together
/// (the editor always saves both). `createdAt` is immutable and the HUB's is canonical:
/// the hub keeps its own, and a client adopts the hub's (`merge_template_upsert`).
///
/// Every field is REQUIRED, and that is load-bearing: `TemplateCurrent` is untagged and
/// tries this shape first, so a tombstone (`{id, deletedAt}`) must fail to decode as a
/// template. A defaulted field here would let a tombstone read as an empty template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireTemplate {
    /// `[A-Za-z0-9._-]{1,128}` (`template::is_safe_template_id`): a shipped default's file
    /// stem, or a UUID. Never a colon — ids reach menu item ids that are split on ':'.
    pub id: String,
    pub name: String,
    pub body: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One template change. Internally tagged like `WireOp`, but OPEN: a `type` this build
/// does not know decodes as `Unknown` instead of failing the whole body, and both sides
/// skip it. That is what lets the next template change ship without repeating the
/// `WireOp` wedge (an older client stuck on a page it cannot read, an older hub 400ing a
/// push). Never serialize `Unknown`; nothing constructs it but the decoder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TemplateOp {
    Upsert {
        template: WireTemplate,
    },
    #[serde(rename_all = "camelCase")]
    Delete {
        id: String,
        deleted_at: i64,
    },
    #[serde(other)]
    Unknown,
}

impl TemplateOp {
    /// `None` for `Unknown`, which names nothing a peer could act on.
    pub fn template_id(&self) -> Option<&str> {
        match self {
            TemplateOp::Upsert { template } => Some(&template.id),
            TemplateOp::Delete { id, .. } => Some(id),
            TemplateOp::Unknown => None,
        }
    }
}

/// A dead template: the payload of a `template_delete` oplog row, and the `current` a
/// push loses to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateTombstone {
    pub id: String,
    pub deleted_at: i64,
}

/// What the hub holds for a template a push lost against. Untagged, `Template` FIRST:
/// a tombstone lacks `name`/`body`/`createdAt`/`updatedAt` and so can never decode as a
/// template (pinned by a fixture), while a template carries everything a tombstone has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TemplateCurrent {
    Template(WireTemplate),
    Tombstone(TemplateTombstone),
}

impl TemplateCurrent {
    /// As the op a client applies through its ordinary merge path.
    pub fn into_op(self) -> TemplateOp {
        match self {
            TemplateCurrent::Template(template) => TemplateOp::Upsert { template },
            TemplateCurrent::Tombstone(t) => TemplateOp::Delete {
                id: t.id,
                deleted_at: t.deleted_at,
            },
        }
    }
}

/// The per-op answer for a template, in its own array: `OpResult.id` is a `Uuid` and
/// `Current` is node-typed, so a template there would fail the whole response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateResult {
    pub id: String,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<TemplateCurrent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateSeqOp {
    pub seq: i64,
    pub device_id: String,
    pub op: TemplateOp,
}

// MARK: - Requests / responses

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushRequest {
    pub protocol_version: u32,
    pub device_id: String,
    pub ops: Vec<WireOp>,
    /// Never written empty, so a node-only push is byte-identical to protocol v1.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub template_ops: Vec<TemplateOp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResponse {
    pub protocol_version: u32,
    pub latest_seq: i64,
    pub results: Vec<OpResult>,
    /// In the order the template ops were sent. ABSENT from a hub that predates
    /// templates even when the push carried some — which is how a client can tell.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub template_results: Vec<TemplateResult>,
    /// The hub's identity (FIELD_SET 4): minted once, at its database's creation, and the
    /// same on every answer it gives. A client records it when it seeds or joins, and an
    /// answer naming a DIFFERENT hub — a reset, or a URL now pointing elsewhere — stops it
    /// pushing. Absent from a hub that predates it, and never written when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    /// The hub database's RESTORE GENERATION (FIELD_SET 5): 0 until the database is first
    /// restored from a backup, then given a value it never had by `promptflow-sync --mark-restored`, the
    /// mandatory last step of every restore. A restored log reuses sequence numbers, so a
    /// device whose cursor the restored log can still serve would otherwise pull on as if
    /// nothing happened and never re-offer what the restore lost; an answer from the SAME
    /// hub with a different generation sends it through the snapshot and a re-offer, as a
    /// 410 would. Absent (from a hub that predates it) reads as 0, and is never written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_gen: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeqOp {
    pub seq: i64,
    pub device_id: String,
    pub op: WireOp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesResponse {
    pub protocol_version: u32,
    pub ops: Vec<SeqOp>,
    /// Template rows from the SAME oplog scan as `ops` (one seq, one cursor).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub template_ops: Vec<TemplateSeqOp>,
    pub latest_seq: i64,
    /// The page stopped short of the log's end — on its row cap or its byte cap — and
    /// `latestSeq` is the last row it scanned. The client pulls again at once. Absent
    /// (false) from an older hub, which never truncated by bytes.
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_more: bool,
    /// The hub's identity (FIELD_SET 4): minted once, at its database's creation, and the
    /// same on every answer it gives. A client records it when it seeds or joins, and an
    /// answer naming a DIFFERENT hub — a reset, or a URL now pointing elsewhere — stops it
    /// pushing. Absent from a hub that predates it, and never written when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    /// The hub database's RESTORE GENERATION (FIELD_SET 5): 0 until the database is first
    /// restored from a backup, then given a value it never had by `promptflow-sync --mark-restored`, the
    /// mandatory last step of every restore. A restored log reuses sequence numbers, so a
    /// device whose cursor the restored log can still serve would otherwise pull on as if
    /// nothing happened and never re-offer what the restore lost; an answer from the SAME
    /// hub with a different generation sends it through the snapshot and a re-offer, as a
    /// 410 would. Absent (from a hub that predates it) reads as 0, and is never written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_gen: Option<i64>,
    /// The longest hold, in seconds, this hub grants a `GET /v1/wait` (Phase 14, live
    /// updates). Its PRESENCE is the capability: a client waits only after a cycle whose last
    /// page named it, so against a hub that predates it a client sends no wait at all.
    /// Response-only and gating nothing a Seed, a Join or a pairing weighs, so FIELD_SET does
    /// not move — as `ErrorResponse.kills` and the device report did not (a bump would make
    /// every new app refuse to seed, join or pair against the deployed hub). The LAST field,
    /// so a page from a hub that names it is a v0.2.0 page with `,"liveWait":50` before its
    /// closing brace (the compatibility matrix compares exactly that). Absent from an older
    /// hub, and never written when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_wait: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotResponse {
    pub protocol_version: u32,
    pub nodes: Vec<WireNode>,
    /// Live templates, read in the same transaction as `nodes` and `latestSeq`.
    #[serde(default)]
    pub templates: Vec<WireTemplate>,
    pub latest_seq: i64,
    /// The hub's identity (FIELD_SET 4): minted once, at its database's creation, and the
    /// same on every answer it gives. A client records it when it seeds or joins, and an
    /// answer naming a DIFFERENT hub — a reset, or a URL now pointing elsewhere — stops it
    /// pushing. Absent from a hub that predates it, and never written when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    /// The hub database's RESTORE GENERATION (FIELD_SET 5): 0 until the database is first
    /// restored from a backup, then given a value it never had by `promptflow-sync --mark-restored`, the
    /// mandatory last step of every restore. A restored log reuses sequence numbers, so a
    /// device whose cursor the restored log can still serve would otherwise pull on as if
    /// nothing happened and never re-offer what the restore lost; an answer from the SAME
    /// hub with a different generation sends it through the snapshot and a re-offer, as a
    /// 410 would. Absent (from a hub that predates it) reads as 0, and is never written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_gen: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHealth {
    pub device_id: String,
    pub last_push_at: Option<i64>,
    pub last_pull_seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub protocol_version: u32,
    pub latest_seq: i64,
    pub live_nodes: i64,
    pub tombstones: i64,
    #[serde(default)]
    pub live_templates: i64,
    #[serde(default)]
    pub template_tombstones: i64,
    /// The hub binary's own `FIELD_SET`. Absent ⇒ 0, a hub from before the constant —
    /// which is what tells "this hub cannot hold templates" apart from "it holds none".
    #[serde(default)]
    pub field_set: u32,
    /// The hub's identity (FIELD_SET 4): minted once, at its database's creation, and the
    /// same on every answer it gives. A client records it when it seeds or joins, and an
    /// answer naming a DIFFERENT hub — a reset, or a URL now pointing elsewhere — stops it
    /// pushing. Absent from a hub that predates it, and never written when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    /// The hub database's RESTORE GENERATION (FIELD_SET 5): 0 until the database is first
    /// restored from a backup, then given a value it never had by `promptflow-sync --mark-restored`, the
    /// mandatory last step of every restore. A restored log reuses sequence numbers, so a
    /// device whose cursor the restored log can still serve would otherwise pull on as if
    /// nothing happened and never re-offer what the restore lost; an answer from the SAME
    /// hub with a different generation sends it through the snapshot and a re-offer, as a
    /// 410 would. Absent (from a hub that predates it) reads as 0, and is never written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_gen: Option<i64>,
    /// Seconds since the process started.
    pub uptime: i64,
    pub per_device: Vec<DeviceHealth>,
    /// The longest hold, in seconds, this hub grants a `GET /v1/wait` (Phase 14, live
    /// updates). Its PRESENCE is the capability: a client waits only after a cycle whose last
    /// page named it (health names it too, for the status tools), so against a hub that predates it a client sends no wait at all.
    /// Response-only and gating nothing a Seed, a Join or a pairing weighs, so FIELD_SET does
    /// not move — as `ErrorResponse.kills` and the device report did not (a bump would make
    /// every new app refuse to seed, join or pair against the deployed hub). The LAST field,
    /// so a page from a hub that names it is a v0.2.0 page with `,"liveWait":50` before its
    /// closing brace (the compatibility matrix compares exactly that). Absent from an older
    /// hub, and never written when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_wait: Option<u32>,
}

/// `GET /v1/wait`'s answer (Phase 14, live updates): a DOORBELL, never a data path.
/// `changed` = rows not filed under the waiting device lie past its cursor — or the cursor
/// cannot be served (a restored or reset hub, whose pull then meets the 410 or the new
/// identity) — so run the ORDINARY cycle now; `false` = the hold ended at its deadline, or a
/// newer wait from the same device ended it. `latestSeq` is the hub's newest sequence at the
/// answer. It never carries rows, and nothing in it is ever written to a store: the pull the
/// client runs next, through every guard a pull has, is the only apply path.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WaitResponse {
    pub protocol_version: u32,
    pub changed: bool,
    pub latest_seq: i64,
}

/// Every error the hub returns has this shape, so a client can show one message
/// whatever went wrong.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorResponse {
    pub protocol_version: u32,
    pub error: String,
    /// Present on 428: how many deletes the rejected batch carried, and the threshold
    /// it crossed, so the client's confirm affordance can state both.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold: Option<usize>,
    /// Present on 428 from a hub of Phase 8 or later: the live nodes THIS held push would
    /// kill, cascades included — what the status surface shows as the device's
    /// `held_deletes` — so the client can state the hold's real consequence (`deletes` also
    /// counts the device's recent kills it was weighed with). An older hub omits it; the
    /// client then states its own queued deletes — never `deletes`, which would overstate
    /// by those recent kills. One push's worth: a larger delete is held on its first push,
    /// and this counts that push's share. An error body is not a stored wire key, so
    /// FIELD_SET does not move. Pinned by `fixtures/wire_errors.json`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kills: Option<usize>,
}

// MARK: - The device report (query parameters, never a body key)

/// What a device says about itself on each sync request — its label, model, app version,
/// the newest field set it writes and its queue length — so the hub's status surface can
/// list it. Carried as QUERY PARAMETERS on `/v1/changes`, `/v1/snapshot` and `/v1/push`,
/// never inside a body: nothing here is a node, a template or a stored wire key, so no
/// FIELD_SET moves, and an older hub ignores every one of them (its changes query has no
/// `deny_unknown_fields`, and the other two routes read no query at all).
///
/// `from_query` NEVER fails: a sync request must never be refused for what a device said
/// about itself. Pinned by `fixtures/device_report.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceReport {
    pub label: Option<String>,
    pub model: Option<String>,
    pub app_version: Option<String>,
    pub field_set: Option<u32>,
    pub queued: Option<i64>,
    #[serde(default)]
    pub replaces: Vec<String>,
}

impl DeviceReport {
    /// The longest label, model and app version kept, in CHARACTERS (not bytes).
    pub const LABEL_MAX: usize = 64;
    pub const MODEL_MAX: usize = 64;
    pub const VERSION_MAX: usize = 32;
    /// `replaces`: at most this many retired ids, each at most `ID_MAX` characters from
    /// `[A-Za-z0-9_-]` (a device id is a UUID).
    pub const REPLACES_MAX: usize = 8;
    pub const ID_MAX: usize = 64;

    /// The query string (no leading `?`): only the fields that are set, camelCase like
    /// the rest of the wire, form-encoded. Sanitized on the way out exactly as `from_query`
    /// sanitizes on the way in, so what is sent is what is read.
    pub fn to_query(&self) -> String {
        let r = self.clone().sanitized();
        let mut q = form_urlencoded::Serializer::new(String::new());
        if let Some(v) = &r.label {
            q.append_pair("label", v);
        }
        if let Some(v) = &r.model {
            q.append_pair("model", v);
        }
        if let Some(v) = &r.app_version {
            q.append_pair("appVersion", v);
        }
        if let Some(v) = r.field_set {
            q.append_pair("fieldSet", &v.to_string());
        }
        if let Some(v) = r.queued {
            q.append_pair("queued", &v.to_string());
        }
        if !r.replaces.is_empty() {
            q.append_pair("replaces", &r.replaces.join(","));
        }
        q.finish()
    }

    /// Read a raw query string. Lenient and infallible: `+` is a space, a malformed escape
    /// stays as text, the LAST of a duplicated key wins, an unknown key is ignored, text is
    /// stripped of control characters, trimmed and capped (an empty value is no value), a
    /// number that does not parse is no value, and a negative queue length is 0.
    pub fn from_query(raw: &str) -> DeviceReport {
        let mut r = DeviceReport::default();
        for (k, v) in form_urlencoded::parse(raw.as_bytes()) {
            match k.as_ref() {
                "label" => r.label = Some(v.into_owned()),
                "model" => r.model = Some(v.into_owned()),
                "appVersion" => r.app_version = Some(v.into_owned()),
                "fieldSet" => r.field_set = v.trim().parse::<u32>().ok(),
                "queued" => r.queued = v.trim().parse::<i64>().ok(),
                "replaces" => r.replaces = v.split(',').map(str::to_string).collect(),
                _ => {}
            }
        }
        r.sanitized()
    }

    /// The one cleaning rule both directions share.
    pub fn sanitized(self) -> DeviceReport {
        fn text(v: Option<String>, max: usize) -> Option<String> {
            let v = v?;
            let clean: String = v.chars().filter(|c| !c.is_control()).collect();
            let capped: String = clean.trim().chars().take(max).collect();
            let capped = capped.trim();
            (!capped.is_empty()).then(|| capped.to_string())
        }
        let mut replaces: Vec<String> = Vec::new();
        for id in self.replaces.iter().map(|s| s.trim()) {
            let ok = !id.is_empty()
                && id.chars().count() <= Self::ID_MAX
                && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                && id != SERVER_DEVICE_ID;
            if ok && !replaces.iter().any(|r| r == id) && replaces.len() < Self::REPLACES_MAX {
                replaces.push(id.to_string());
            }
        }
        DeviceReport {
            label: text(self.label, Self::LABEL_MAX),
            model: text(self.model, Self::MODEL_MAX),
            app_version: text(self.app_version, Self::VERSION_MAX),
            field_set: self.field_set,
            queued: self.queued.map(|q| q.max(0)),
            replaces,
        }
    }
}

/// Header a client sets exactly once, on an explicit user confirmation, to push a
/// batch the mass-delete tripwire refused. Clients NEVER set it automatically.
pub const CONFIRM_MASS_DELETE_HEADER: &str = "x-pf-confirm-mass-delete";

/// The tripwire: a push may not delete more than this without the confirm header.
pub fn mass_delete_threshold(live_nodes: usize) -> usize {
    50.max(live_nodes / 5)
}

/// How far back a device's applied deletes still count against the tripwire, and how
/// long one explicit confirmation keeps covering the device. The first stops a chunked
/// burst from walking under a per-request bar; the second stops the SAME burst, once a
/// human has confirmed it, from demanding a press per chunk.
pub const MASS_DELETE_WINDOW_MS: i64 = 10 * 60 * 1000;

#[cfg(test)]
mod tests {
    use super::*;

    /// Every `FIELD_SET` and what it carries: the `WireNode` keys a maximal node writes,
    /// the `Stage` values, and the record types. Append a row (never edit one) in the
    /// commit that adds a key, a value or a record type, and bump `FIELD_SET` to it.
    const FIELD_SET_HISTORY: &[(u32, &[&str], &[&str], &[&str])] = &[
        (
            1,
            &[
                "boldRanges", "completedAt", "createdAt", "id", "isCompleted", "isHighlighted",
                "italicRanges", "kind", "note", "parent", "position", "prefersExecuting",
                "stage", "structureUpdatedAt", "text", "underlineRanges", "updatedAt",
            ],
            &["planning", "building", "executing", "testing", "deploying"],
            &["node"],
        ),
        (
            2,
            &[
                "boldRanges", "completedAt", "createdAt", "focusPosition", "id", "isCompleted",
                "isHighlighted", "italicRanges", "kind", "note", "parent", "position",
                "prefersExecuting", "stage", "structureUpdatedAt", "text", "underlineRanges",
                "updatedAt",
            ],
            &["planning", "building", "executing", "testing", "deploying"],
            &["node"],
        ),
        // + prompt templates: `templateOps` (push, changes), `templateResults` (push
        // response), snapshot `templates`, health `liveTemplates` / `templateTombstones` /
        // `fieldSet`, and the changes page's `hasMore`. WireNode itself is unchanged.
        (
            3,
            &[
                "boldRanges", "completedAt", "createdAt", "focusPosition", "id", "isCompleted",
                "isHighlighted", "italicRanges", "kind", "note", "parent", "position",
                "prefersExecuting", "stage", "structureUpdatedAt", "text", "underlineRanges",
                "updatedAt",
            ],
            &["planning", "building", "executing", "testing", "deploying"],
            &["node", "template"],
        ),
        // + the hub's identity: `hubId` beside the bodies on health, a changes page, a
        // snapshot and a push response (`field_set_4_names_the_hub_on_every_answer`).
        // Nothing a node or a template carries changed.
        (
            4,
            &[
                "boldRanges", "completedAt", "createdAt", "focusPosition", "id", "isCompleted",
                "isHighlighted", "italicRanges", "kind", "note", "parent", "position",
                "prefersExecuting", "stage", "structureUpdatedAt", "text", "underlineRanges",
                "updatedAt",
            ],
            &["planning", "building", "executing", "testing", "deploying"],
            &["node", "template"],
        ),
        // + the hub's restore generation: `restoreGen` beside `hubId` on the same four
        // answers (`field_set_4_names_the_hub_on_every_answer`). Nothing a node or a
        // template carries changed.
        (
            5,
            &[
                "boldRanges", "completedAt", "createdAt", "focusPosition", "id", "isCompleted",
                "isHighlighted", "italicRanges", "kind", "note", "parent", "position",
                "prefersExecuting", "stage", "structureUpdatedAt", "text", "underlineRanges",
                "updatedAt",
            ],
            &["planning", "building", "executing", "testing", "deploying"],
            &["node", "template"],
        ),
    ];

    /// The set that introduced the hub's identity on every answer, and the one that put
    /// its restore generation beside it.
    const HUB_IDENTITY_SINCE: u32 = 4;
    const RESTORE_GEN_SINCE: u32 = 5;

    /// From FIELD_SET 4 every answer a client compares names the hub: health (what a seed
    /// and a join read first), a changes page, a snapshot and a push response. A body type
    /// that stops carrying it would let a reset hub go unnoticed, so each is pinned here.
    #[test]
    fn field_set_4_names_the_hub_on_every_answer() {
        assert!(FIELD_SET >= HUB_IDENTITY_SINCE && FIELD_SET >= RESTORE_GEN_SINCE);
        let id = Some("hub".to_string());
        let gen = Some(7);
        let bodies = [
            serde_json::to_value(HealthResponse {
                protocol_version: 1,
                latest_seq: 0,
                live_nodes: 0,
                tombstones: 0,
                live_templates: 0,
                template_tombstones: 0,
                field_set: FIELD_SET,
                hub_id: id.clone(),
                restore_gen: gen,
                uptime: 0,
                per_device: vec![],
                live_wait: None,
            })
            .unwrap(),
            serde_json::to_value(ChangesResponse {
                protocol_version: 1,
                ops: vec![],
                template_ops: vec![],
                latest_seq: 0,
                has_more: false,
                hub_id: id.clone(),
                restore_gen: gen,
                live_wait: None,
            })
            .unwrap(),
            serde_json::to_value(SnapshotResponse {
                protocol_version: 1,
                nodes: vec![],
                templates: vec![],
                latest_seq: 0,
                hub_id: id.clone(),
                restore_gen: gen,
            })
            .unwrap(),
            serde_json::to_value(PushResponse {
                protocol_version: 1,
                latest_seq: 0,
                results: vec![],
                template_results: vec![],
                hub_id: id.clone(),
                restore_gen: gen,
            })
            .unwrap(),
        ];
        for b in bodies {
            assert_eq!(b["hubId"], "hub", "an answer stopped naming its hub: {b}");
            assert_eq!(b["restoreGen"], 7, "an answer stopped naming its restore generation: {b}");
        }
    }

    /// Phase 14's capability, `liveWait`, is a RESPONSE-ONLY sibling key that gates nothing a
    /// seed, a join or a pairing weighs, so it moves no FIELD_SET (a bump would make every new
    /// app refuse to seed, join or pair against the deployed v0.2.0 hub, and turn FLEET's card
    /// to "redeploy the hub"). And a page or a health answer that does not name it is EXACTLY
    /// the v0.2.0 body — the same keys, in the same order — while one that does carries
    /// `liveWait` as its LAST key, which the compatibility matrix's byte comparison relies on.
    #[test]
    fn live_wait_moves_no_field_set() {
        assert_eq!(FIELD_SET, 5, "liveWait moves no FIELD_SET");
        assert_eq!(FIELD_SET_HISTORY.len(), 5, "no FIELD_SET_HISTORY row for liveWait");
        let (set, row_keys, row_stages, row_records) = *FIELD_SET_HISTORY.last().unwrap();
        assert_eq!(set, 5);
        assert_eq!(row_keys.len(), 18, "the last row's WireNode keys are FIELD_SET 5's");
        assert!(!row_keys.contains(&"liveWait"));
        assert_eq!(row_stages, ["planning", "building", "executing", "testing", "deploying"]);
        assert_eq!(row_records, ["node", "template"]);

        let ordered = |v: &serde_json::Value| -> Vec<String> {
            v.as_object().unwrap().keys().cloned().collect()
        };
        // A maximal v0.2.0 page: every key it can write. serde_json keeps the struct's own
        // order (`preserve_order` or not, the keys below are checked as a sorted SET and the
        // text's tail separately).
        let page: ChangesResponse = serde_json::from_value(serde_json::json!({
            "protocolVersion": 1,
            "ops": [],
            "templateOps": [{"seq": 4, "deviceId": "mac", "op": {"type": "delete", "id": "t", "deletedAt": 7}}],
            "latestSeq": 6,
            "hasMore": true,
            "hubId": "hub",
            "restoreGen": 0
        }))
        .unwrap();
        assert_eq!(page.live_wait, None, "a v0.2.0 page names no live wait");
        let v02_keys = ["hasMore", "hubId", "latestSeq", "ops", "protocolVersion", "restoreGen", "templateOps"];
        let mut keys = ordered(&serde_json::to_value(&page).unwrap());
        keys.sort();
        assert_eq!(keys, v02_keys, "a page without liveWait is v0.2.0's key set");
        let minimal: ChangesResponse =
            serde_json::from_str(r#"{"protocolVersion":1,"ops":[],"latestSeq":0}"#).unwrap();
        assert_eq!(
            serde_json::to_string(&minimal).unwrap(),
            r#"{"protocolVersion":1,"ops":[],"latestSeq":0}"#,
            "a minimal v0.2.0 page re-encodes byte for byte"
        );

        let old_text = serde_json::to_string(&page).unwrap();
        let live = ChangesResponse { live_wait: Some(50), ..page };
        let text = serde_json::to_string(&live).unwrap();
        assert!(text.ends_with(r#","liveWait":50}"#), "liveWait is a page's LAST key: {text}");
        assert_eq!(text.replace(r#","liveWait":50"#, ""), old_text, "and nothing else moved");

        let health: HealthResponse = serde_json::from_value(serde_json::json!({
            "protocolVersion": 1, "latestSeq": 1, "liveNodes": 1, "tombstones": 0,
            "liveTemplates": 0, "templateTombstones": 0, "fieldSet": 5, "hubId": "hub",
            "restoreGen": 0, "uptime": 1, "perDevice": []
        }))
        .unwrap();
        let mut keys = ordered(&serde_json::to_value(&health).unwrap());
        keys.sort();
        assert_eq!(
            keys,
            ["fieldSet", "hubId", "latestSeq", "liveNodes", "liveTemplates", "perDevice", "protocolVersion",
             "restoreGen", "templateTombstones", "tombstones", "uptime"],
            "a health answer without liveWait is v0.2.0's key set"
        );
        let text = serde_json::to_string(&HealthResponse { live_wait: Some(50), ..health }).unwrap();
        assert!(text.ends_with(r#","liveWait":50}"#), "{text}");
    }

    /// The record types this build syncs. A new one is a new row above.
    const RECORD_TYPES: &[&str] = &["node", "template"];

    /// The keys a template writes, from the set that introduced templates (3) on. A new
    /// template key is a FIELD_SET bump like a new node key: a hub that predates it drops
    /// it on the way through.
    const TEMPLATE_KEYS: &[&str] = &["body", "createdAt", "id", "name", "updatedAt"];

    #[test]
    fn field_set_names_every_template_key() {
        let t = WireTemplate {
            id: "a".into(),
            name: "n".into(),
            body: "b".into(),
            created_at: 1,
            updated_at: 1,
        };
        let v = serde_json::to_value(&t).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(keys, TEMPLATE_KEYS, "a WireTemplate key changed: append a FIELD_SET_HISTORY row, bump FIELD_SET, and update TEMPLATE_KEYS");
    }

    #[test]
    fn field_set_names_every_wire_key() {
        // A node with every optional field set, so every key it CAN write is written.
        let w = WireNode {
            id: Uuid::nil(),
            parent: Some(Uuid::nil()),
            position: 1,
            text: "t".into(),
            note: "n".into(),
            kind: NodeKind::Checkbox,
            is_completed: true,
            is_highlighted: true,
            stage: Stage::Testing,
            prefers_executing: true,
            focus_position: Some(1024),
            bold_ranges: vec![0, 1],
            italic_ranges: vec![0, 1],
            underline_ranges: vec![0, 1],
            created_at: 1,
            updated_at: 1,
            structure_updated_at: 1,
            completed_at: Some(1),
        };
        let v = serde_json::to_value(&w).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();

        // Adding a Stage variant stops this match compiling: add it to Stage::ALL and bump.
        for s in Stage::ALL {
            match s {
                Stage::Planning | Stage::Building | Stage::Executing | Stage::Testing
                | Stage::Deploying => {}
            }
        }
        let stages: Vec<&str> = Stage::ALL.iter().map(|s| s.raw()).collect();

        let (set, row_keys, row_stages, row_records) = *FIELD_SET_HISTORY.last().unwrap();
        assert_eq!(set, FIELD_SET, "the newest FIELD_SET_HISTORY row must be FIELD_SET");
        let mut expected: Vec<&str> = row_keys.to_vec();
        expected.sort_unstable();
        assert_eq!(keys, expected, "a WireNode key changed: append a FIELD_SET_HISTORY row and bump FIELD_SET");
        assert_eq!(stages, row_stages, "a Stage value changed: append a FIELD_SET_HISTORY row and bump FIELD_SET");
        assert_eq!(RECORD_TYPES, row_records, "a record type changed: append a FIELD_SET_HISTORY row and bump FIELD_SET");
        // Sets only ever grow by one.
        for pair in FIELD_SET_HISTORY.windows(2) {
            assert_eq!(pair[1].0, pair[0].0 + 1, "FIELD_SET_HISTORY must count up by one");
        }
    }
}
