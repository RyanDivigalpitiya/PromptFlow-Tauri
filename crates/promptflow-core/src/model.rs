use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Sibling spacing. New nodes are inserted at the midpoint of a gap so a single edit is
/// O(1); a sibling list is only renumbered when its gap is exhausted (same as the SwiftUI app).
pub const GAP: i64 = 1024;

/// Node kinds. Serialized with the SAME raw strings as the SwiftUI app's `NodeKind`
/// (`kindRaw` column / export JSON), so archives round-trip between the two apps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NodeKind {
    #[serde(rename = "bulletPoint")]
    BulletPoint,
    #[serde(rename = "checkbox")]
    Checkbox,
    #[serde(rename = "promptDraft")]
    PromptDraft,
    #[serde(rename = "line")]
    Line,
}

impl NodeKind {
    pub fn from_raw(s: &str) -> Self {
        match s {
            "checkbox" => Self::Checkbox,
            "promptDraft" => Self::PromptDraft,
            "line" => Self::Line,
            _ => Self::BulletPoint,
        }
    }

    pub fn raw(self) -> &'static str {
        match self {
            Self::BulletPoint => "bulletPoint",
            Self::Checkbox => "checkbox",
            Self::PromptDraft => "promptDraft",
            Self::Line => "line",
        }
    }

    /// The kind a NEW node spawned from a node of this kind inherits. A divider (`line`)
    /// never propagates — Enter / "+" on a divider yields a plain bullet.
    pub fn inheritable(self) -> Self {
        if self == Self::Line {
            Self::BulletPoint
        } else {
            self
        }
    }
}

/// Where a piece of work is in its lifecycle — the focus pane's stage selector. Every
/// node carries one, but only a PINNED (⌘⇧F) node shows it; un-pinning keeps the value,
/// so re-pinning brings the row back at the stage it left at. A new node always starts at
/// `Planning` — the default is never inherited from the node it was split from.
///
/// Raw strings are lowercase and are what SQLite, the sync wire and the export file all
/// carry. DECODING IS LENIENT: an unknown string (a newer peer that added a stage) reads
/// back as `Planning` rather than failing the whole node, the same forward-compatibility
/// stance the wire module takes on unknown keys — a strict enum here would turn one new
/// stage into a node that cannot be pulled at all.
///
/// `Building` and `Executing` are TWO VALUES FOR ONE SLOT of the selector: the second
/// segment reads "Building" by default, and clicking it while it is lit flips it to
/// "Executing" and back. They are distinct stored values rather than a label preference
/// so that the choice belongs to the node (synced, undoable, exported) exactly as the stage
/// itself does. Declaration order is NOT slot order; the frontend's `STAGE_SLOTS` owns that.
/// The choice OUTLIVES the slot: `NodeRec::prefers_executing` remembers which of the two the
/// node last held, so moving on to Testing and back lands on Executing again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(from = "String")]
pub enum Stage {
    #[default]
    #[serde(rename = "planning")]
    Planning,
    #[serde(rename = "building")]
    Building,
    #[serde(rename = "executing")]
    Executing,
    #[serde(rename = "testing")]
    Testing,
    #[serde(rename = "deploying")]
    Deploying,
}

impl Stage {
    /// Every value, in declaration order. `FIELD_SET`'s pin test walks it: a new stage is
    /// a wire change an older hub silently reads as `Planning` and drops, so adding one
    /// must bump `FIELD_SET` (the match in that test stops compiling until it does).
    pub const ALL: [Stage; 5] = [
        Stage::Planning,
        Stage::Building,
        Stage::Executing,
        Stage::Testing,
        Stage::Deploying,
    ];

    pub fn from_raw(s: &str) -> Self {
        match s {
            "building" => Self::Building,
            "executing" => Self::Executing,
            "testing" => Self::Testing,
            "deploying" => Self::Deploying,
            _ => Self::Planning,
        }
    }

    pub fn raw(self) -> &'static str {
        match self {
            Self::Planning => "planning",
            Self::Building => "building",
            Self::Executing => "executing",
            Self::Testing => "testing",
            Self::Deploying => "deploying",
        }
    }

    /// For `skip_serializing_if`: the default stage is never written to the wire or the
    /// export file, so every stage-free document stays byte-identical to before.
    pub fn is_default(&self) -> bool {
        *self == Self::Planning
    }

    /// The Building/Executing slot's choice this stage MAKES — `Some(true)` for Executing,
    /// `Some(false)` for Building, `None` for every stage outside that slot. What
    /// `prefers_executing` is set from.
    pub fn building_slot_choice(self) -> Option<bool> {
        match self {
            Self::Building => Some(false),
            Self::Executing => Some(true),
            _ => None,
        }
    }
}

/// For `skip_serializing_if` on a flag whose `false` must never be written.
pub fn is_false(b: &bool) -> bool {
    !*b
}

impl From<String> for Stage {
    fn from(s: String) -> Self {
        Self::from_raw(&s)
    }
}

/// A node's flag for the Project Tracker (decision D2 of the Project Tracker plan): what
/// the user MADE the node, through its ⋯ menu. NOT the focus pane's `Stage` above — that
/// keeps its name, and a node can carry both (`stage` and `trackerRole` are two keys with
/// two meanings).
///
/// There is no `Phase` value: a PHASE is never stored, it is derived from where a node
/// sits (D3). `NotPhase` is the one flag a phase-shaped node can carry, to keep it out of
/// its stage's phases. What a flag MEANS is derived as well, never enforced on write: a
/// `Project` counts only on a root node and a `Stage` only on a direct child of a counting
/// project, and a flag on a node moved elsewhere stays, DORMANT, counting again if it
/// moves back (the derivation, `tracker.rs`, is the one place that says so).
///
/// Raw strings are what the sync wire, SQLite and the export carry. Deriving `Deserialize`
/// keeps a direct decode (a command's argument) STRICT; a stored or synced FIELD decodes
/// through `TrackerRole::lenient` instead, where an unknown string reads as no role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TrackerRole {
    #[serde(rename = "project")]
    Project,
    #[serde(rename = "stage")]
    Stage,
    #[serde(rename = "notPhase")]
    NotPhase,
}

impl TrackerRole {
    /// Every value, in declaration order. `FIELD_SET`'s pin test walks it like `Stage::ALL`:
    /// a new role is a wire change an older hub reads as no role and drops, so adding one
    /// must bump `FIELD_SET` (the match in that test stops compiling until it does).
    pub const ALL: [TrackerRole; 3] = [
        TrackerRole::Project,
        TrackerRole::Stage,
        TrackerRole::NotPhase,
    ];

    /// `None` for anything this build does not know — `"phase"` included, which no build
    /// ever stores.
    pub fn from_raw(s: &str) -> Option<Self> {
        match s {
            "project" => Some(Self::Project),
            "stage" => Some(Self::Stage),
            "notPhase" => Some(Self::NotPhase),
            _ => None,
        }
    }

    pub fn raw(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Stage => "stage",
            Self::NotPhase => "notPhase",
        }
    }

    /// `deserialize_with` for an `Option<TrackerRole>` field: absent (with
    /// `serde(default)`), `null` and an UNKNOWN string all read as `None`. The same stance
    /// as `Stage`'s lenient decode — a newer peer's role this build cannot read must never
    /// fail the whole node — except that here the fallback is "no role" rather than a
    /// default value. A non-string still fails, as a non-string `stage` does.
    pub fn lenient<'de, D>(d: D) -> Result<Option<Self>, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        Ok(Option::<String>::deserialize(d)?.as_deref().and_then(Self::from_raw))
    }
}

/// One outline node — the flat record shape shared by the store, SQLite, and the
/// frontend mirror. The tree is expressed by `parent` + `position` (gapped sibling
/// ordering, exactly like the SwiftUI app's SwiftData model).
///
/// `is_collapsed` is NOT live UI state: collapse is per-window and lives in each
/// window's frontend state. The flag here is only an import/export seed so documents
/// round-trip with the SwiftUI app. It is also the one field the SYNC wire format
/// deliberately drops (see `WireNode`).
///
/// TWO merge clocks, both ms-epoch UTC (see the sync protocol):
///   * `updated_at` — the CONTENT clock: text, note, bold/italic/underline ranges.
///   * `structure_updated_at` — parent, position, kind, is_completed, completed_at,
///     is_highlighted, stage, prefers_executing, focus_position, tracker_role.
/// Creation sets both to `created_at`. Splitting them is what keeps a move or a
/// completion from carrying stale text over concurrent typing on another device. (The
/// Project Tracker's automatic bold, a content write that a move or a promotion causes,
/// keeps that promise by moving `updated_at` only one step past the clock it saw: the
/// app's `Store::bold_newly_tracked`.)
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRec {
    pub id: Uuid,
    pub parent: Option<Uuid>,
    pub position: i64,
    pub text: String,
    pub note: String,
    pub kind: NodeKind,
    pub is_completed: bool,
    pub is_highlighted: bool,
    /// The focus pane's stage. `serde(default)` so snapshots from before it existed
    /// still deserialize.
    #[serde(default)]
    pub stage: Stage,
    /// Which of the stage selector's Building/Executing pair this node last HELD — so the
    /// second segment keeps reading Executing while the node is at Testing, and a click on
    /// it lands there. Written only by `set_stage`, from whichever end of a transition sits
    /// in that slot (the new stage wins), which is also what lets a node stored at
    /// Executing before this field existed keep its choice the first time it moves on.
    /// While the node IS in the slot the stage itself is authoritative; this only speaks
    /// for it when the node is elsewhere. Structure group, beside `stage`; never inherited.
    #[serde(default)]
    pub prefers_executing: bool,
    /// The focus pane's order, as data ON the node instead of a per-device list: a gapped
    /// sort key among the PINNED nodes, `Some` while `is_highlighted` and cleared by every
    /// un-pin. Structure group, beside the pin itself, so a pane reorder and a move of the
    /// same node made offline on two devices resolve to the later one. `None` while pinned
    /// means a peer that predates the field pinned it; such nodes sort after every
    /// positioned one (`focus_order`). Never inherited, never written to the wire as null.
    #[serde(default)]
    pub focus_position: Option<i64>,
    /// The Project Tracker flag (`TrackerRole`; D2, D3): `Some` only on a node the user
    /// made a project or a stage, or took out of its stage's phases; `None` everywhere
    /// else. PHASE is never stored — a phase is derived from its place — and neither is
    /// what a flag means: a flag on a node moved elsewhere stays, dormant, and counts
    /// again if it moves back. Structure group, beside `stage`; never inherited by a new
    /// node. Decodes leniently (an unknown role is `None`).
    #[serde(default, deserialize_with = "TrackerRole::lenient")]
    pub tracker_role: Option<TrackerRole>,
    pub is_collapsed: bool,
    /// Bold character ranges over `text` as flat `[location, length, …]` pairs.
    pub bold_ranges: Vec<i64>,
    /// Italic / underline ranges — same flat-pair format. `serde(default)` so
    /// snapshots and archives from before these existed still deserialize.
    #[serde(default)]
    pub italic_ranges: Vec<i64>,
    #[serde(default)]
    pub underline_ranges: Vec<i64>,
    /// Milliseconds since the Unix epoch.
    pub created_at: i64,
    pub updated_at: i64,
    /// Structure clock. `serde(default)` for the same reason the style ranges have one:
    /// snapshots written before the two-clock split still deserialize. A 0 read back
    /// from a pre-migration SQLite row is normalized to `updated_at` on load.
    #[serde(default)]
    pub structure_updated_at: i64,
    pub completed_at: Option<i64>,
}

impl NodeRec {
    pub fn new(text: String, kind: NodeKind, parent: Option<Uuid>, position: i64) -> Self {
        let now = now_ms();
        Self {
            id: Uuid::new_v4(),
            parent,
            position,
            text,
            note: String::new(),
            kind,
            is_completed: false,
            is_highlighted: false,
            stage: Stage::Planning,
            prefers_executing: false,
            focus_position: None,
            tracker_role: None,
            is_collapsed: false,
            bold_ranges: Vec::new(),
            italic_ranges: Vec::new(),
            underline_ranges: Vec::new(),
            created_at: now,
            updated_at: now,
            structure_updated_at: now,
            completed_at: None,
        }
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Deterministic sibling ordering: by explicit `position`, then the uuid as a stable
/// tiebreaker (the SwiftUI app compares uuid strings for the same reason — convergent
/// order when positions collide).
pub fn sibling_order(a: &NodeRec, b: &NodeRec) -> std::cmp::Ordering {
    a.position
        .cmp(&b.position)
        .then_with(|| a.id.as_bytes().cmp(b.id.as_bytes()))
}

/// The focus pane's order over PINNED nodes. By `focus_position`; a pinned node without
/// one (pinned by a peer that predates the field) after every node with one, those by
/// `created_at` — immutable and synced, so the fallback order is the same everywhere and
/// never moves (not a clock: typing, a stage click or a completion would reshuffle the
/// pane); and the uuid bytes last, so two devices that pinned concurrently onto the same
/// position converge on one order. `src/lib/focusOrder.ts` mirrors this exactly — change
/// both or neither.
pub fn focus_order(a: &NodeRec, b: &NodeRec) -> std::cmp::Ordering {
    use std::cmp::Ordering::{Greater, Less};
    match (a.focus_position, b.focus_position) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => Less,
        (None, Some(_)) => Greater,
        (None, None) => a.created_at.cmp(&b.created_at),
    }
    .then_with(|| a.id.as_bytes().cmp(b.id.as_bytes()))
}

/// Length of `s` in UTF-16 code units — the unit every style range in this project is
/// measured in (the SwiftUI app's `NSRange`s and the frontend's `String` indices agree
/// on it). NEVER `str::len()`, which is BYTES: one non-ASCII character puts every run
/// after it at the wrong offset.
pub fn utf16_len(s: &str) -> i64 {
    s.encode_utf16().count() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pinned(id: u128, pos: Option<i64>, created: i64) -> NodeRec {
        let mut r = NodeRec::new("x".into(), NodeKind::BulletPoint, None, 0);
        r.id = Uuid::from_u128(id);
        r.is_highlighted = true;
        r.focus_position = pos;
        r.created_at = created;
        // Neither clock may decide anything: both run against creation order here.
        r.updated_at = 9_000 - created;
        r.structure_updated_at = 9_000 - created;
        r
    }

    #[test]
    fn focus_order_positions_first_then_creation_order_then_id() {
        let mut v = vec![
            pinned(5, None, 300),
            pinned(4, Some(2048), 1),
            pinned(3, None, 100),
            pinned(2, Some(1024), 1),
            pinned(1, Some(1024), 1), // collides with 2 on position: the id breaks the tie
            pinned(6, None, 100),     // ties with 3 on creation: the id breaks it
        ];
        v.sort_by(focus_order);
        let ids: Vec<u128> = v.iter().map(|r| r.id.as_u128()).collect();
        assert_eq!(ids, vec![1, 2, 4, 3, 6, 5]);
    }

    #[test]
    fn new_nodes_carry_no_focus_position() {
        assert_eq!(NodeRec::new("x".into(), NodeKind::BulletPoint, None, 0).focus_position, None);
    }

    /// D2: a role is never inherited — every new node starts with none, whatever the store
    /// later copies from the node it was split from.
    #[test]
    fn new_nodes_carry_no_tracker_role() {
        assert_eq!(NodeRec::new("x".into(), NodeKind::BulletPoint, None, 0).tracker_role, None);
    }

    #[test]
    fn tracker_role_raw_strings_round_trip_and_phase_is_not_one() {
        for r in TrackerRole::ALL {
            assert_eq!(TrackerRole::from_raw(r.raw()), Some(r));
            // The derived serde names and `raw` must agree: SQLite and the export use `raw`.
            assert_eq!(serde_json::to_value(r).unwrap(), serde_json::json!(r.raw()));
        }
        for s in ["phase", "Project", "notphase", "milestone", ""] {
            assert_eq!(TrackerRole::from_raw(s), None, "{s:?} is not a stored role");
        }
    }

    /// A `NodeRec` read back from JSON (a snapshot) decodes its role as leniently as the
    /// wire does: absent, null and an unknown string are all no role, never a failed node.
    #[test]
    fn node_rec_decodes_its_tracker_role_leniently() {
        let mut v = serde_json::to_value(NodeRec::new("x".into(), NodeKind::BulletPoint, None, 0)).unwrap();
        let decode = |v: &serde_json::Value| serde_json::from_value::<NodeRec>(v.clone()).unwrap().tracker_role;
        v["trackerRole"] = serde_json::json!("notPhase");
        assert_eq!(decode(&v), Some(TrackerRole::NotPhase));
        v["trackerRole"] = serde_json::json!("milestone");
        assert_eq!(decode(&v), None);
        v["trackerRole"] = serde_json::Value::Null;
        assert_eq!(decode(&v), None);
        v.as_object_mut().unwrap().remove("trackerRole");
        assert_eq!(decode(&v), None);
    }
}
