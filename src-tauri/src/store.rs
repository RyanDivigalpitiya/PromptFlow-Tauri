use crate::model::{
    focus_order, now_ms, sibling_order, utf16_len, NodeKind, NodeRec, Stage, TrackerRole,
};
use crate::persist;
use promptflow_core::tracker;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Sibling spacing (re-exported from `promptflow-core`, where the hub reads the same
/// constant when it repairs an orphan to the root list).
pub use crate::model::GAP;

/// The settings flag `migrate_focus_order` writes, once per store.
pub const FOCUS_ORDER_MIGRATED: &str = "focusOrderMigrated";

/// Stamp the CONTENT clock: text, note, and the three style-range arrays. Nothing else
/// may touch it — a move or a completion carrying a fresh content clock would let stale
/// text beat concurrent typing on another device (that race is test T7). The one write
/// that moves it otherwise is D6's automatic bold, which a structural gesture causes and
/// no one types: it moves the clock by the least step instead (`bold_newly_tracked`), so
/// that race still goes to the typing.
fn stamp_content(r: &mut NodeRec) {
    r.updated_at = now_ms();
}

/// Stamp the STRUCTURE clock: parent, position, kind, is_completed, completed_at,
/// is_highlighted, stage, prefers_executing, focus_position, tracker_role.
fn stamp_structure(r: &mut NodeRec) {
    r.structure_updated_at = now_ms();
}

/// Creation stamps both — a new node's content and structure are equally new.
fn stamp_both(r: &mut NodeRec) {
    let now = now_ms();
    r.updated_at = now;
    r.structure_updated_at = now;
}

/// Undo and redo restore whole node IMAGES verbatim, so without this a restored node
/// would arrive carrying its PRE-EDIT clocks — older than the state every other device
/// already holds, which makes it lose the very next merge and the undo silently
/// un-undoes itself (test T8). So each clock GROUP the restore actually changes is
/// stamped now, and a group it leaves as it is keeps the LIVE node's clock — never the
/// image's older one. Stamping both regardless (as this once did) let ⌘Z of a pane
/// reorder, a stage click or a completion re-assert this device's stale TEXT over typing
/// another device had made since. A node that appears (an undone delete) gets both.
/// `created_at` is identity rather than a clock and is left alone.
///
/// The undo ENTRY's own images are not touched — each application re-stamps at its own
/// instant, so undo → redo → undo works, and a step still sitting on the stack keeps the
/// clocks it was recorded with.
///
/// One exception to "now": a node in `least_step` — one whose content the step changed
/// ONLY by D6's automatic bold (`bold_newly_tracked`) — moves its content clock by the
/// least step past the live one, as the bold itself did. Its restore is a bold that no
/// one typed, carried by a structural gesture's undo or redo, so it must beat what this
/// device holds and never typing another device has made since (the two-clock rule).
fn restamped(
    images: impl Iterator<Item = (Uuid, Option<NodeRec>)>,
    live: impl Fn(Uuid) -> Option<NodeRec>,
    least_step: &HashSet<Uuid>,
) -> Vec<(Uuid, Option<NodeRec>)> {
    use promptflow_core::wire::WireNode;
    let now = now_ms();
    images
        .map(|(id, img)| {
            let img = img.map(|mut r| {
                match live(id) {
                    None => {
                        r.updated_at = now;
                        r.structure_updated_at = now;
                    }
                    Some(cur) => {
                        let (w, c) = (WireNode::from(&r), WireNode::from(&cur));
                        r.updated_at = if w.same_content(&c) {
                            cur.updated_at
                        } else if least_step.contains(&id) {
                            cur.updated_at + 1
                        } else {
                            now
                        };
                        r.structure_updated_at = if w.same_structure(&c) {
                            cur.structure_updated_at
                        } else {
                            now
                        };
                    }
                }
                r
            });
            (id, img)
        })
        .collect()
}

/// The content clock a local change was made ON TOP OF, when the change touched the
/// CONTENT group — `Some(0)` for a node that did not exist — and `None` when it left the
/// content alone (a move, a completion, a stage click). Clocks first: a moved content clock
/// IS the protocol's statement of a content edit, so a keystroke on a huge node costs one
/// integer compare; the fields are compared only for an edit stamped in the same
/// millisecond as the one before it.
fn content_edit(before: Option<&NodeRec>, after: &NodeRec) -> Option<i64> {
    let Some(b) = before else { return Some(0) };
    let edited = b.updated_at != after.updated_at
        || b.text != after.text
        || b.note != after.note
        || b.bold_ranges != after.bold_ranges
        || b.italic_ranges != after.italic_ranges
        || b.underline_ranges != after.underline_ranges;
    edited.then_some(b.updated_at)
}

/// Whether a transaction's change to one node can change who counts in the Project
/// Tracker: exactly the inputs `tracker::derive` reads off a node — whether it exists, its
/// parent (which child lists it is in), its flag, and whether it is a divider (only a phase
/// is limited by kind, D3). Its position only renumbers, its completion is carried as it is
/// (D5) and `Tracker::newly_tracked` compares kinds, never numbers, so a change to none of
/// these newly tracks nobody. Change this with `derive`'s rules, or `bold_newly_tracked`
/// skips a change that matters.
fn tracker_inputs_differ(before: Option<&NodeRec>, after: Option<&NodeRec>) -> bool {
    match (before, after) {
        (None, None) => false,
        (Some(b), Some(a)) => {
            b.parent != a.parent
                || b.tracker_role != a.tracker_role
                || (b.kind == NodeKind::Line) != (a.kind == NodeKind::Line)
        }
        _ => true,
    }
}

/// `content_edit` over a commit's changes: (id, base, new clock) for each node whose
/// content it changed. A deleted node is no edit (its mark is dropped instead).
fn content_edits(changes: &[Change]) -> Vec<(Uuid, i64, i64)> {
    changes
        .iter()
        .filter_map(|c| {
            let after = c.after.as_ref()?;
            content_edit(c.before.as_ref(), after).map(|base| (c.id, base, after.updated_at))
        })
        .collect()
}

/// Cap on the undo stack (the SwiftUI app relied on NSUndoManager's default; we bound ours).
const UNDO_CAP: usize = 500;
/// Consecutive text edits to the same node within this window coalesce into ONE undo step —
/// the moral equivalent of NSUndoManager's per-event grouping for a typing burst.
const COALESCE_MS: i64 = 2000;

// MARK: - Delta protocol (backend -> every window's mirror)

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DeltaOp {
    Upsert { node: NodeRec },
    Delete { id: Uuid },
}

/// One store change, broadcast to every window. `rev` increments by exactly 1 per delta;
/// a window that observes a gap re-requests the full snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delta {
    pub rev: u64,
    /// Window label that caused the mutation ("" for app-level ops like undo from the menu).
    pub origin: String,
    pub ops: Vec<DeltaOp>,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub rev: u64,
    pub nodes: Vec<NodeRec>,
    pub can_undo: bool,
    pub can_redo: bool,
}

/// What a mutation hands back to the CALLING window (deltas go to every window; these
/// hints are per-gesture): the node to focus, and parents this window should expand so
/// the new/moved node is visible (collapse is per-window frontend state).
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MutationOut {
    pub new_node: Option<Uuid>,
    pub expand: Vec<Uuid>,
    pub moved: bool,
}

/// One node of a NODE paste (`Store::paste_nodes`): what a copy of a selection or a row's
/// subtree carries (`src/lib/nodeClipboard.ts`), snapshotted at the copy. Content and kind
/// only — never an id, a pin, a stage, a pane place or a Project Tracker flag: a paste is a
/// new node with the copied words, not a second identity of the old one.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteNode {
    pub text: String,
    #[serde(default)]
    pub note: String,
    pub kind: NodeKind,
    #[serde(default)]
    pub is_completed: bool,
    #[serde(default)]
    pub bold_ranges: Vec<i64>,
    #[serde(default)]
    pub italic_ranges: Vec<i64>,
    #[serde(default)]
    pub underline_ranges: Vec<i64>,
    #[serde(default)]
    pub children: Vec<PasteNode>,
}

// MARK: - Undo machinery

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum CoalesceKey {
    Text(Uuid),
    Note(Uuid),
}

#[derive(Debug, Clone)]
struct Change {
    id: Uuid,
    before: Option<NodeRec>,
    after: Option<NodeRec>,
}

#[derive(Debug, Clone)]
struct UndoEntry {
    coalesce: Option<CoalesceKey>,
    at_ms: i64,
    changes: Vec<Change>,
    /// The nodes whose content this step changed only by D6's bold, at the least step
    /// past their clock (`TxData::least_step`), so ⌘Z and redo restamp them the same way
    /// (`restamped`).
    least_step: HashSet<Uuid>,
}

/// Before-images for the mutation currently being built. Insertion order is preserved
/// (Vec) so deltas replay deterministically.
#[derive(Default)]
struct TxData {
    order: Vec<Uuid>,
    before: HashMap<Uuid, Option<NodeRec>>,
    /// Nodes D6's bold leaves as they are in this transaction: the node a split makes out
    /// of words that were already a project's, stage's or phase's (`commit_new_node`).
    carried: HashSet<Uuid>,
    /// Nodes whose content clock D6's bold moved by the least step because nothing else
    /// in the transaction wrote their content (`bold_newly_tracked`).
    least_step: HashSet<Uuid>,
}

/// Split flat `[loc, len, …]` style pairs at `at`: head keeps runs before the split
/// (clipped), tail keeps runs after it, rebased to 0. Runs straddling `at` split.
/// Style-run offsets are UTF-16 code units (`utf16_len`, from the shared crate) — the
/// units the SwiftUI app's `NSRange`s use and the units the frontend's `String` indices
/// use. NEVER `text.len()`, which is BYTES: any non-ASCII character would put every run
/// after it at the wrong offset.
/// Append the part of `ranges` covering source `[lo, hi)` onto `out`, rebased so `lo`
/// lands at `dst` — the merge's counterpart to `split_ranges`: where a split rebases runs
/// to a new zero, this rebases them onto a position inside a longer text.
///
/// It clips as well as shifts because the merge no longer places a member's text as ONE
/// piece: every LINE of it gets its own indent prefix, so every line lands at its own
/// offset. A run spanning a newline therefore comes out as two runs with the indent
/// between them unstyled — which is what you want (indentation is structure, not text)
/// and is invisible for bold/italic either way. Zero/negative lengths are dropped rather
/// than carried.
fn push_clipped_ranges(out: &mut Vec<i64>, ranges: &[i64], lo: i64, hi: i64, dst: i64) {
    for pair in ranges.chunks(2) {
        if pair.len() < 2 || pair[1] <= 0 {
            continue;
        }
        let (a, b) = (pair[0].max(lo), (pair[0] + pair[1]).min(hi));
        if b > a {
            out.push(a - lo + dst);
            out.push(b - a);
        }
    }
}

fn split_ranges(ranges: &[i64], at: i64) -> (Vec<i64>, Vec<i64>) {
    let mut head = Vec::new();
    let mut tail = Vec::new();
    for pair in ranges.chunks(2) {
        if pair.len() < 2 {
            break;
        }
        let (lo, hi) = (pair[0], pair[0] + pair[1]);
        if lo < at {
            let h = hi.min(at);
            if h > lo {
                head.push(lo);
                head.push(h - lo);
            }
        }
        if hi > at {
            let l = lo.max(at);
            if hi > l {
                tail.push(l - at);
                tail.push(hi - l);
            }
        }
    }
    (head, tail)
}

// MARK: - Sync phases

/// How a store entered the sync world (`sync.mode`). Chosen once, from Unconfigured, and
/// fixed until the user leaves sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncMode {
    /// This device's outline becomes the hub's. Only the Mac seeds, and only an empty hub.
    Seed,
    /// This device adopts the hub's outline, its own wiped (backup first).
    Join,
}

impl SyncMode {
    pub fn raw(self) -> &'static str {
        match self {
            SyncMode::Seed => "seed",
            SyncMode::Join => "join",
        }
    }

    pub fn from_raw(s: &str) -> Option<SyncMode> {
        match s {
            "seed" => Some(SyncMode::Seed),
            "join" => Some(SyncMode::Join),
            _ => None,
        }
    }
}

/// Where a store stands with the hub — derived from the cached `sync.*` settings, never
/// stored as such. `enabled` is orthogonal: a configured device switched off keeps its
/// phase.
///
/// | Phase | Settings | May push | Its next cycle |
/// |---|---|---|---|
/// | Unconfigured | no `sync.mode` | – | nothing (not configured) |
/// | SeedPending | mode=seed, no `sync.seeded` | no | weigh the hub, then `seed_for_hub`, then a normal cycle |
/// | Seeded | mode=seed, seeded=1 | yes | normal |
/// | JoinPending | mode=join, no `sync.bootstrapped` | no | the snapshot ONLY (`apply_bootstrap`), then straight back |
/// | Joined | mode=join, bootstrapped=1 | yes | normal |
/// | NeedsAttention | a mode, and `sync.attention` | no | nothing: the hub is not the one it knew |
///
/// There is deliberately no "enabled with no mode" phase: every pre-4.2 store reads as
/// Unconfigured, and has to Seed or Join.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncPhase {
    Unconfigured,
    SeedPending,
    Seeded,
    JoinPending,
    Joined,
    NeedsAttention,
}

/// The cached `sync.*` settings (see `Store::refresh_sync`).
#[derive(Debug, Clone, Default)]
struct SyncState {
    enabled: bool,
    mode: Option<SyncMode>,
    seeded: bool,
    bootstrapped: bool,
    epoch: i64,
    hub_id: Option<String>,
    restore_gen: i64,
    field_set: u32,
    attention: Option<String>,
}

/// Permission to push, minted ONLY by `Store::may_push` (the field is private to this
/// module) and required by `sync::push` — so no path through the loop can reach the hub
/// with a push from a store that may not make one.
#[derive(Debug)]
pub struct PushPermit(());

/// Where `configure_sync` moves a store.
pub enum SyncTarget<'a> {
    Seed,
    /// `backup_dir` receives `pre-join-<ts>.json` before anything is wiped.
    /// `hub_id`, `restore_gen` and `url` are what the Join's preflight saw: the wipe is
    /// tied to THAT hub — refused if the stored server is no longer the URL it checked, and
    /// the bootstrap refuses a snapshot from any other hub.
    Join {
        backup_dir: &'a std::path::Path,
        hub_id: String,
        restore_gen: i64,
        url: String,
    },
    Leave,
}

/// What a configuration change hands back: the wipe's delta and the backup it wrote
/// (Join only).
#[derive(Debug, Default)]
pub struct Configured {
    pub delta: Option<Delta>,
    pub backup: Option<std::path::PathBuf>,
}

/// Set by `apply_bootstrap`, taken by a window: fold the joined outline (D8.15). Device-local,
/// not `sync.*`, and not writable from a window.
pub const JOIN_FOLD_KEY: &str = "joinFold";

/// `configure_sync`'s compare-and-set failure.
pub const CHANGED_ELSEWHERE: &str = "sync was changed in another window — look again";
const ALREADY_CONFIGURED: &str = "this device is already set up to sync — leave sync first";
/// An import while JoinPending.
pub const JOINING: &str = "joining — waiting for the hub; import once its outline has arrived";
/// A Join whose preflight weighed a server that is no longer the saved one.
pub const SERVER_CHANGED: &str =
    "the server was changed while the join was being set up — look again before joining";

/// A server URL as the loop sends to it: trimmed, without a trailing slash.
pub fn normalized_url(url: &str) -> &str {
    url.trim().trim_end_matches('/')
}

/// What a window tells the join fold (D8.15) about its mirror.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldAsk {
    /// The rev of the snapshot this window FIRST loaded, this session.
    pub first_rev: u64,
    /// Its mirror's rev now.
    pub rev: u64,
    /// The bootstrap rev it has already folded (the bootstrap delta itself, or an earlier
    /// answer), if any.
    pub folded_rev: Option<u64>,
}

/// What the join fold tells a window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum FoldAnswer {
    /// Nothing to fold here.
    Nothing,
    /// The window's mirror is behind the joined outline (it missed the bootstrap delta and
    /// has not noticed the gap yet): reload it, then ask again.
    Resync { rev: u64 },
    /// Fold the whole outline — the joined one, which the mirror now holds — and remember
    /// `rev` as folded.
    Fold { rev: u64 },
}

/// The join fold's decision, pure (D8.15). `session` is the rev this session's bootstrap
/// committed at; `pending`, whether the durable mark is still set — no window has folded
/// since a Join's outline landed (a kill right after the commit included). Returns the
/// answer and whether the durable mark is now spent.
///
/// It was one store-wide flag, taken by whichever window asked first: a window that
/// missed the bootstrap delta and had not yet noticed the rev gap took it and folded the
/// OLD ids (its mirror's), then its reload painted the joined outline expanded; and a
/// window that had already folded took it from under another that still needed it. Now a
/// window behind the bootstrap is told to reload first, and every window that existed
/// before the Join folds once, however many others have.
pub fn join_fold_answer(session: Option<u64>, pending: bool, ask: FoldAsk) -> (FoldAnswer, bool) {
    match session {
        Some(r) if ask.rev < r => (FoldAnswer::Resync { rev: r }, false),
        Some(r) if ask.folded_rev.is_some_and(|f| f >= r) => (FoldAnswer::Nothing, true),
        // It existed before the Join, or no window has folded yet (its page reloaded
        // before it could).
        Some(r) if ask.first_rev < r || pending => (FoldAnswer::Fold { rev: r }, true),
        // Opened after the Join, once another window folded: left as it opened.
        Some(_) => (FoldAnswer::Nothing, false),
        // A mark from before this launch: the first window to ask folds.
        None if pending => (FoldAnswer::Fold { rev: 0 }, true),
        None => (FoldAnswer::Nothing, false),
    }
}

/// Whether a launch may write the welcome outline into an EMPTY store: only one that was
/// never configured (no mode AND no server URL — an empty store with a hub behind it is a
/// device waiting to be filled, not a first launch), and never on mobile, which only ever
/// joins and starts empty.
pub fn welcome_seed_allowed(
    is_empty: bool,
    mode: Option<SyncMode>,
    url: Option<&str>,
    mobile: bool,
) -> bool {
    is_empty && !mobile && mode.is_none() && url.is_none_or(|u| u.trim().is_empty())
}

/// Whether a launch may run the DEV seeds — `PROMPTFLOW_DEMO_SEED`'s ~11k-node tree and
/// `PROMPTFLOW_SPIKE_BENCH`'s mutate-and-restore benchmark: only on a store that is not set
/// up to sync (no mode, no server URL). Once mobile runs a sync loop (Phase 8.4), either
/// one on a joined — or joining, which queues every commit — store would push into the
/// real outline on every device (attack-security M4).
pub fn dev_seed_allowed(mode: Option<SyncMode>, url: Option<&str>) -> bool {
    mode.is_none() && url.is_none_or(|u| u.trim().is_empty())
}

/// Whether the auto-archive sweep may run: the user's toggle (on unless "0"), and never
/// on a store that JOINED — the seeding Mac is the only archiver, and a joiner's sweep is
/// what mass-deleted the adopted outline in the August bootstrap.
pub fn auto_archive_allowed(setting: Option<&str>, mode: Option<SyncMode>) -> bool {
    setting != Some("0") && mode != Some(SyncMode::Join)
}

// MARK: - Store

pub struct Store {
    nodes: HashMap<Uuid, NodeRec>,
    /// Sibling lists sorted by (position, uuid). Key None = the roots list.
    children: HashMap<Option<Uuid>, Vec<Uuid>>,
    rev: u64,
    undo_stack: Vec<UndoEntry>,
    redo_stack: Vec<UndoEntry>,
    tx: Option<TxData>,
    db: Connection,
    /// The sync settings that decide what a commit queues and what the loop may do — the
    /// phase (see `SyncPhase`), `enabled` and the epoch. Read from the `settings` table at
    /// open and re-read whenever a `sync.*` key is written, so no mutation has to ask
    /// SQLite whether sync exists.
    sync: SyncState,
    /// Bumped whenever the conflicts list may have changed (an apply that kept text, a
    /// dismiss), so a window can tell "the same count, different entries" from no change.
    conflicts_rev: u64,
    /// The rev THIS SESSION's Join bootstrap committed at (D8.15), for `take_join_fold`:
    /// `rev` restarts at 0 with every launch, so it means nothing across one — the durable
    /// `joinFold` mark covers that.
    join_fold_rev: Option<u64>,
}

impl Store {
    pub fn open(path: &std::path::Path) -> Result<Self, String> {
        let db = persist::open(path)?;
        let nodes = persist::load_all(&db)?;
        let mut store = Store {
            nodes,
            children: HashMap::new(),
            rev: 0,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            tx: None,
            db,
            sync: SyncState::default(),
            conflicts_rev: 0,
            join_fold_rev: None,
        };
        store.rebuild_index();
        store.refresh_sync();
        store.migrate_sync_settings()?;
        Ok(store)
    }

    fn rebuild_index(&mut self) {
        self.children.clear();
        for (id, rec) in &self.nodes {
            self.children.entry(rec.parent).or_default().push(*id);
        }
        let nodes = &self.nodes;
        for list in self.children.values_mut() {
            list.sort_by(|a, b| sibling_order(&nodes[a], &nodes[b]));
        }
    }

    // MARK: Queries

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            rev: self.rev,
            nodes: self.nodes.values().cloned().collect(),
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    pub fn get(&self, id: Uuid) -> Option<&NodeRec> {
        self.nodes.get(&id)
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    pub fn roots(&self) -> Vec<Uuid> {
        self.children.get(&None).cloned().unwrap_or_default()
    }

    pub fn ordered_children(&self, id: Uuid) -> Vec<Uuid> {
        self.children.get(&Some(id)).cloned().unwrap_or_default()
    }

    fn has_children(&self, id: Uuid) -> bool {
        self.children.get(&Some(id)).map_or(false, |c| !c.is_empty())
    }

    /// Sibling id list of `id` (the roots list for a root).
    fn sibling_ids(&self, id: Uuid) -> Vec<Uuid> {
        let parent = self.nodes.get(&id).and_then(|n| n.parent);
        self.children.get(&parent).cloned().unwrap_or_default()
    }

    /// `id`'s whole subtree (self included), parents before children.
    pub fn descendants(&self, id: Uuid) -> Vec<Uuid> {
        let mut out = Vec::new();
        let mut stack = vec![id];
        let mut seen = HashSet::new();
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur) {
                continue; // cycle guard (imported data could be malformed)
            }
            out.push(cur);
            if let Some(kids) = self.children.get(&Some(cur)) {
                for k in kids.iter().rev() {
                    stack.push(*k);
                }
            }
        }
        out
    }

    /// Ancestor chain from topmost root down to `id`'s parent (excludes `id`). Cycle-guarded.
    pub fn ancestors(&self, id: Uuid) -> Vec<Uuid> {
        let mut chain = Vec::new();
        let mut seen: HashSet<Uuid> = HashSet::from([id]);
        let mut p = self.nodes.get(&id).and_then(|n| n.parent);
        while let Some(cur) = p {
            if !seen.insert(cur) {
                break;
            }
            chain.push(cur);
            p = self.nodes.get(&cur).and_then(|n| n.parent);
        }
        chain.reverse();
        chain
    }

    // MARK: Index-preserving primitive writes

    /// Insert or replace a record, keeping the children index sorted. The ONLY way any
    /// mutation below writes a node.
    fn put(&mut self, rec: NodeRec) {
        let id = rec.id;
        let old = self.nodes.insert(id, rec.clone());
        match old {
            Some(o) if o.parent == rec.parent && o.position == rec.position => {}
            Some(o) => {
                if let Some(list) = self.children.get_mut(&o.parent) {
                    list.retain(|x| *x != id);
                }
                self.insert_sorted(rec.parent, id);
            }
            None => self.insert_sorted(rec.parent, id),
        }
    }

    fn insert_sorted(&mut self, parent: Option<Uuid>, id: Uuid) {
        let nodes = &self.nodes;
        let list = self.children.entry(parent).or_default();
        let target = &nodes[&id];
        let at = list
            .binary_search_by(|other| sibling_order(&nodes[other], target))
            .unwrap_or_else(|e| e);
        list.insert(at, id);
    }

    fn drop_node(&mut self, id: Uuid) {
        if let Some(old) = self.nodes.remove(&id) {
            if let Some(list) = self.children.get_mut(&old.parent) {
                list.retain(|x| *x != id);
            }
        }
    }

    // MARK: Transaction harness

    fn begin(&mut self) {
        debug_assert!(self.tx.is_none(), "nested store transaction");
        self.tx = Some(TxData::default());
    }

    /// Record `id`'s before-image once per transaction (None = did not exist).
    fn touch(&mut self, id: Uuid) {
        let img = self.nodes.get(&id).cloned();
        if let Some(tx) = self.tx.as_mut() {
            if !tx.before.contains_key(&id) {
                tx.order.push(id);
                tx.before.insert(id, img);
            }
        }
    }

    /// Clone-edit-put: the standard mutation step for an EXISTING node.
    fn edit<F: FnOnce(&mut NodeRec)>(&mut self, id: Uuid, f: F) {
        self.touch(id);
        if let Some(mut rec) = self.nodes.get(&id).cloned() {
            f(&mut rec);
            self.put(rec);
        }
    }

    fn insert_new(&mut self, rec: NodeRec) {
        self.touch(rec.id);
        self.put(rec);
    }

    fn delete_subtree(&mut self, id: Uuid) {
        for d in self.descendants(id) {
            self.touch(d);
            self.drop_node(d);
        }
    }

    /// The Project Tracker's automatic bold (decision D6), as ONE step of the open
    /// transaction: every node that is newly a project, stage or phase compared with the
    /// state the transaction started from — `tracker::derive` over `tracker::Overlay` (the
    /// store with the transaction's before-images put back) against `tracker::derive` over
    /// the store, `Tracker::newly_tracked` — is bolded over its whole text, unless it is
    /// already bold end to end. So a promotion bolds the promoted node, a node made a stage
    /// bolds the children that become its phases, and a restored flag bolds the stages and
    /// phases it wakes; a node that only changes its place or number (a phase moved to
    /// another stage, a stage renumbered) is not new, so one the user un-bolded with ⌘B
    /// stays un-bolded. The bold is written in the SAME transaction (the node is touched
    /// first, as any edit is), so one ⌘Z undoes the change and its bold together. An empty
    /// text gets no run (the editor bolds the first text typed instead, Phase 2), and a
    /// divider has no text of its own to bold. A node a split makes out of words that were
    /// already a project's, stage's or phase's (`TxData::carried`, `commit_new_node`) keeps
    /// the runs the split gave it: those words are not newly tracked, so a ⌘B un-bold of
    /// them stands — Enter at the start of an un-bolded phase opens a row above it and
    /// never re-bolds the phase's words.
    ///
    /// THE CLOCK. Bold is CONTENT, so the bold moves the node's content clock — but no one
    /// typed it, and the gesture that caused it is structural, which must never carry this
    /// device's text over typing another device has made and this one has not pulled yet
    /// (the two-clock rule; `stamp_content`, test T7). So a node whose content nothing
    /// else in the transaction wrote gets its content clock moved by the LEAST step, one
    /// past the clock it had (`TxData::least_step`): it beats every version this device
    /// has seen, and so reaches every other device, yet loses to any newer typing it has
    /// not seen, which keeps its words (and the bold, never typed there, is lost with this
    /// image — as a remote change never bolds anything). A node the transaction created or
    /// retyped already carries this instant's stamp, which the bold rides. ⌘Z and redo of
    /// the step restamp a least-step node the same way (`restamped`).
    ///
    /// It runs from ONE place, `commit` — the commit of every local gesture (step 1.6) — so
    /// whatever a gesture does that makes a node newly count is caught there, whichever
    /// mutation it was: a promotion (`set_tracker_role`), a node created in a stage (Enter,
    /// a split of an untracked row, the "+", the sibling a completion adds), moved into one
    /// (a drop, a block drop), indented or outdented into one (alone or as a block), or a
    /// divider in one made another kind. It is NEVER reached from `apply_remote` (a remote change never bolds
    /// anything), undo / redo (they restore images, bold included), an import
    /// (`replace_all` / `import`, through `commit_plan`), the welcome or demo seed and the
    /// archive sweep (`insert_tree` and `delete_archived`, through `commit_unattended`), or
    /// the focus-order migration (`commit_with`); `d6_bold_runs_only_from_the_local_commit`
    /// pins that set. A delete, a completion or a reorder within a list newly tracks
    /// nobody, so for them it changes nothing.
    ///
    /// Cheap: a transaction that changes none of what the derivation reads — whether a node
    /// exists, its parent, its flag, whether it is a divider — cannot change who counts, so
    /// it returns before deriving anything (typing, a note, a completion, a reorder, a pin,
    /// a stage click). Otherwise the two derivations read only the roots, the projects'
    /// children and the stages' children.
    fn bold_newly_tracked(&mut self) {
        let Some(tx) = self.tx.as_ref() else {
            return;
        };
        if !tx
            .before
            .iter()
            .any(|(id, was)| tracker_inputs_differ(was.as_ref(), self.nodes.get(id)))
        {
            return;
        }
        let before = tracker::derive(&tracker::Overlay::new(&*self, &tx.before));
        let newly = tracker::derive(&*self).newly_tracked(&before);
        for id in newly {
            let Some(tx) = self.tx.as_ref() else {
                return;
            };
            if tx.carried.contains(&id) {
                continue;
            }
            let Some(rec) = self.nodes.get(&id) else {
                continue;
            };
            if rec.kind == NodeKind::Line || rec.text.is_empty() {
                continue;
            }
            let len = utf16_len(&rec.text);
            if promptflow_core::splice::span_marked(&rec.bold_ranges, len, 0, len) {
                continue;
            }
            // Did the transaction already write this node's content (create it, retype
            // it)? Then the bold rides that stamp; otherwise it takes the least step.
            let written = match tx.before.get(&id) {
                Some(None) => true,
                Some(Some(b)) => b.updated_at != rec.updated_at,
                None => false,
            };
            let bold = promptflow_core::splice::mark_span(&rec.bold_ranges, len, 0, len);
            self.edit(id, |r| {
                r.bold_ranges = bold;
                if written {
                    stamp_content(r);
                } else {
                    r.updated_at += 1;
                }
            });
            if !written {
                if let Some(tx) = self.tx.as_mut() {
                    tx.least_step.insert(id);
                }
            }
        }
    }

    /// Close the transaction: diff before/after images, push an undo entry (with optional
    /// text coalescing), persist to SQLite, bump `rev`, and produce the broadcast delta.
    /// Deletes are journalled even while sync is configured-but-OFF (a hub URL is set,
    /// enabled false): re-enabling re-offers every live node, but only tombstone rows
    /// can say what stopped existing in between — without them the next pull resurrects
    /// every off-period deletion (a full import-replace brings back the entire old
    /// outline; the 2026-08-12 chimera). A never-configured store journals nothing.
    /// The URL is the configuration mark, NOT the cursor: the cursor is only written by
    /// the first non-empty pull, so a configure→seed→disable sequence would journal
    /// nothing under a cursor test and the hole would reopen exactly where it bit.
    fn journal_deletes(&self) -> bool {
        !self.enqueues()
            && self
                .get_setting(crate::sync::URL_KEY)
                .is_some_and(|u| !u.is_empty())
    }

    /// The commit of a LOCAL GESTURE — every user mutation below ends in it — which first
    /// runs D6's bold over the open transaction (`bold_newly_tracked`), so a node the
    /// gesture makes newly a project, stage or phase is bolded in the same undo step.
    fn commit(&mut self, coalesce: Option<CoalesceKey>) -> Result<Delta, String> {
        self.bold_newly_tracked();
        let enqueue = self.enqueues();
        self.commit_with(coalesce, Vec::new(), enqueue)
    }

    /// The commit of a write no user's gesture made — the welcome and demo seeds
    /// (`insert_tree`) and the archive sweep (`delete_archived`): `commit` WITHOUT D6's
    /// bold, so a seeded or swept outline is written exactly as given.
    fn commit_unattended(&mut self) -> Result<Delta, String> {
        let enqueue = self.enqueues();
        self.commit_with(None, Vec::new(), enqueue)
    }

    /// `commit`, plus settings written in the SAME SQLite transaction as the nodes — for
    /// a one-time step whose done-flag must never be recorded without its writes (or the
    /// writes without the flag) — and a say over whether the change is queued for the hub
    /// (a local-only adjustment passes false). The settings are written only if the
    /// commit writes nodes.
    fn commit_with(
        &mut self,
        coalesce: Option<CoalesceKey>,
        settings: Vec<(String, String)>,
        enqueue: bool,
    ) -> Result<Delta, String> {
        self.commit_plan(coalesce, settings, Vec::new(), enqueue)
    }

    /// `commit_with`, plus template rows written in the SAME transaction (an import's
    /// restore), queued and journalled by the rules `write_templates` applies to a save.
    /// Template rows with no node change are still written, but make no history and no
    /// delta.
    fn commit_plan(
        &mut self,
        coalesce: Option<CoalesceKey>,
        settings: Vec<(String, String)>,
        templates: Vec<(String, persist::TemplateWrite)>,
        enqueue: bool,
    ) -> Result<Delta, String> {
        let TxData { order, before: befores, least_step, .. } =
            self.tx.take().expect("commit without begin");
        let mut changes: Vec<Change> = Vec::new();
        for id in order {
            let before = befores.get(&id).cloned().flatten();
            let after = self.nodes.get(&id).cloned();
            let same = match (&before, &after) {
                (Some(b), Some(a)) => b == a,
                (None, None) => true,
                _ => false,
            };
            if !same {
                changes.push(Change { id, before, after });
            }
        }
        if changes.is_empty() && templates.is_empty() {
            return Ok(self.empty_delta());
        }
        // A failed write must leave NO trace in memory. The mutation has already been
        // applied to `nodes`, but on error we bump no `rev` and emit no delta — so a
        // store that kept the change would diverge from every window permanently, with
        // nothing to tell them about it. Roll back to the before-images instead.
        let journal_deletes = self.journal_deletes();
        let mark_edits = self.sync.mode.is_some();
        let written = self.template_edits(&templates, mark_edits).and_then(|template_edits| {
            let mut plan = persist::ApplyPlan::local(
                changes.iter().map(|c| (c.id, c.after.as_ref())).collect(),
                enqueue,
                journal_deletes,
            );
            plan.settings = settings;
            plan.template_changes = templates;
            plan.enqueue_templates = enqueue;
            plan.journal_template_deletes = journal_deletes;
            plan.mark_edits = mark_edits;
            plan.content_edits = if mark_edits { content_edits(&changes) } else { Vec::new() };
            plan.template_edits = template_edits;
            persist::apply_plan(&mut self.db, plan)
        });
        if let Err(e) = written {
            let mut discard = Vec::new();
            for ch in &changes {
                self.apply_image(ch.id, ch.before.clone(), &mut discard);
            }
            return Err(e);
        }
        if changes.is_empty() {
            return Ok(self.empty_delta());
        }
        let least_step = least_step
            .into_iter()
            .filter(|id| changes.iter().any(|c| c.id == *id))
            .collect();
        self.push_undo(UndoEntry {
            coalesce: coalesce.clone(),
            at_ms: now_ms(),
            changes: changes.clone(),
            least_step,
        });
        self.redo_stack.clear();
        self.rev += 1;
        Ok(Delta {
            rev: self.rev,
            origin: String::new(),
            ops: changes
                .into_iter()
                .map(|c| match c.after {
                    Some(node) => DeltaOp::Upsert { node },
                    None => DeltaOp::Delete { id: c.id },
                })
                .collect(),
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        })
    }

    fn empty_delta(&self) -> Delta {
        Delta {
            rev: self.rev,
            origin: String::new(),
            ops: Vec::new(),
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    fn push_undo(&mut self, entry: UndoEntry) {
        if let (Some(key), Some(top)) = (&entry.coalesce, self.undo_stack.last_mut()) {
            if top.coalesce.as_ref() == Some(key) && entry.at_ms - top.at_ms < COALESCE_MS {
                // Merge: keep the top's before-images, adopt the new after-images. A
                // coalescing step is typing, which never makes anyone newly tracked, so it
                // carries no least-step node; were one ever merged, its node restamps at
                // "now" as any edit does (the safe side: it is no longer bold-only).
                for ch in &entry.changes {
                    top.least_step.remove(&ch.id);
                }
                for ch in entry.changes {
                    if let Some(existing) = top.changes.iter_mut().find(|c| c.id == ch.id) {
                        existing.after = ch.after;
                    } else {
                        top.changes.push(ch);
                    }
                }
                top.at_ms = entry.at_ms;
                return;
            }
        }
        self.undo_stack.push(entry);
        if self.undo_stack.len() > UNDO_CAP {
            self.undo_stack.remove(0);
        }
    }

    // MARK: Undo / redo

    pub fn undo(&mut self) -> Result<Delta, String> {
        let Some(entry) = self.undo_stack.pop() else {
            return Ok(self.empty_delta());
        };
        let images = restamped(
            entry.changes.iter().map(|c| (c.id, c.before.clone())),
            |id| self.nodes.get(&id).cloned(),
            &entry.least_step,
        );
        // Persist BEFORE touching memory, so a failed write leaves the store exactly as
        // it was. Mutating first would strand the popped entry (never pushed to redo)
        // AND move the tree without bumping `rev` or emitting a delta — a silent,
        // permanent divergence between the store and every window.
        if let Err(e) = self.persist_images(&images) {
            self.undo_stack.push(entry); // nothing happened — put the step back
            return Err(e);
        }
        let mut ops = Vec::new();
        for (id, img) in images {
            self.apply_image(id, img, &mut ops);
        }
        self.redo_stack.push(entry);
        self.rev += 1;
        Ok(Delta {
            rev: self.rev,
            origin: String::new(),
            ops,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        })
    }

    pub fn redo(&mut self) -> Result<Delta, String> {
        let Some(entry) = self.redo_stack.pop() else {
            return Ok(self.empty_delta());
        };
        let images = restamped(
            entry.changes.iter().map(|c| (c.id, c.after.clone())),
            |id| self.nodes.get(&id).cloned(),
            &entry.least_step,
        );
        // Persist before mutating — see the note in `undo`.
        if let Err(e) = self.persist_images(&images) {
            self.redo_stack.push(entry); // nothing happened — put the step back
            return Err(e);
        }
        let mut ops = Vec::new();
        for (id, img) in images {
            self.apply_image(id, img, &mut ops);
        }
        self.undo_stack.push(entry);
        self.rev += 1;
        Ok(Delta {
            rev: self.rev,
            origin: String::new(),
            ops,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        })
    }

    /// Write restored images (undo, redo) — queued and journalled like any local commit,
    /// and marked as edits where they change a node's content against the LIVE node.
    fn persist_images(&mut self, images: &[(Uuid, Option<NodeRec>)]) -> Result<(), String> {
        let mark_edits = self.sync.mode.is_some();
        let mut plan = persist::ApplyPlan::local(
            images.iter().map(|(id, r)| (*id, r.as_ref())).collect(),
            self.enqueues(),
            self.journal_deletes(),
        );
        plan.mark_edits = mark_edits;
        if mark_edits {
            plan.content_edits = images
                .iter()
                .filter_map(|(id, img)| {
                    let after = img.as_ref()?;
                    content_edit(self.nodes.get(id), after).map(|base| (*id, base, after.updated_at))
                })
                .collect();
        }
        persist::apply_plan(&mut self.db, plan)
    }

    /// The template edits a local write makes, against the rows as they stand: (id, the
    /// clock it was made on top of — 0 for a new one — and its new clock). A row whose name,
    /// body and clock are unchanged is no edit.
    fn template_edits(
        &self,
        changes: &[(String, persist::TemplateWrite)],
        mark_edits: bool,
    ) -> Result<Vec<(String, i64, i64)>, String> {
        if !mark_edits {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for (id, w) in changes {
            if let persist::TemplateWrite::Put(t) = w {
                match crate::templates::get_wire(&self.db, id)? {
                    Some(cur)
                        if cur.updated_at == t.updated_at && cur.name == t.name && cur.body == t.body => {}
                    Some(cur) => out.push((id.clone(), cur.updated_at, t.updated_at)),
                    None => out.push((id.clone(), 0, t.updated_at)),
                }
            }
        }
        Ok(out)
    }

    fn apply_image(&mut self, id: Uuid, image: Option<NodeRec>, ops: &mut Vec<DeltaOp>) {
        match image {
            Some(rec) => {
                self.put(rec.clone());
                ops.push(DeltaOp::Upsert { node: rec });
            }
            None => {
                self.drop_node(id);
                ops.push(DeltaOp::Delete { id });
            }
        }
    }

    /// Drop undo/redo history (import/replace-all — a post-import undo must not
    /// resurrect wiped nodes, mirroring the SwiftUI app's `removeAllActions`).
    pub fn clear_history(&mut self) {
        self.undo_stack.clear();
        self.redo_stack.clear();
    }

    // MARK: Position helpers (ported from OutlineStore)

    /// A position that places a new node immediately after `ref` among ref's siblings.
    /// Compacts the sibling list (renumber to 0, gap, 2·gap, …) if the gap is exhausted.
    ///
    /// A renumber stamps the STRUCTURE clock on every row it moves and deliberately
    /// leaves the content clock alone. Both halves matter for sync: unstamped, the new
    /// positions would lose every merge and the sibling list would silently disagree
    /// across devices; stamped as content, a renumber sweeping a whole list would beat
    /// concurrent typing on any of those rows (test T7).
    fn position_after(&mut self, ref_id: Uuid) -> i64 {
        let ref_pos = self.nodes[&ref_id].position;
        let sibs = self.sibling_ids(ref_id);
        let Some(idx) = sibs.iter().position(|x| *x == ref_id) else {
            return ref_pos + GAP;
        };
        let mut lower = ref_pos;
        let mut upper = if idx + 1 < sibs.len() {
            self.nodes[&sibs[idx + 1]].position
        } else {
            lower + 2 * GAP
        };
        if upper - lower < 2 {
            for (i, s) in sibs.iter().enumerate() {
                self.edit(*s, |r| {
                    r.position = (i as i64) * GAP;
                    stamp_structure(r);
                });
            }
            let sibs2 = self.sibling_ids(ref_id);
            let i2 = sibs2.iter().position(|x| *x == ref_id).unwrap_or(idx);
            lower = self.nodes[&sibs2[i2]].position;
            upper = if i2 + 1 < sibs2.len() {
                self.nodes[&sibs2[i2 + 1]].position
            } else {
                lower + 2 * GAP
            };
        }
        lower + (upper - lower) / 2
    }

    /// Position for a new FIRST child of `parent`: the midpoint below the current first
    /// child. Compacts the children if there's no room, keeping positions non-negative.
    fn first_child_position(&mut self, parent: Uuid) -> i64 {
        let kids = self.ordered_children(parent);
        let first_pos = kids.first().map(|k| self.nodes[k].position).unwrap_or(GAP);
        if first_pos >= 2 {
            return first_pos / 2;
        }
        for (i, k) in kids.iter().enumerate() {
            self.edit(*k, |r| {
                r.position = ((i as i64) + 1) * GAP;
                stamp_structure(r);
            });
        }
        0
    }

    /// Roots-list analogue of `first_child_position`.
    fn first_root_position(&mut self) -> i64 {
        let rs = self.roots();
        let first_pos = rs.first().map(|r| self.nodes[r].position).unwrap_or(GAP);
        if first_pos >= 2 {
            return first_pos / 2;
        }
        for (i, r) in rs.iter().enumerate() {
            self.edit(*r, |rec| {
                rec.position = ((i as i64) + 1) * GAP;
                stamp_structure(rec);
            });
        }
        0
    }

    /// The kind a new FIRST child of `node` inherits: the kind of the top child the user can
    /// SEE (with hide-completed on, the first non-completed child), falling back to the
    /// parent's own kind. Shared by Enter and the row's "+" (same rule, one place).
    ///
    /// The fallback is the PARENT, never a hidden child (Ryan, 2026-12-18): with every child
    /// completed and hidden the user sees no list to match, and copying the kind of a row
    /// they cannot see is exactly what this rule exists to prevent — Enter on a task whose
    /// subtasks are all done and hidden used to make a BULLET when the first done subtask
    /// was one.
    fn top_child_kind(&self, node: Uuid, hide_completed: bool) -> NodeKind {
        let kids = self.ordered_children(node);
        let visible_top = if hide_completed {
            kids.iter().find(|k| !self.nodes[*k].is_completed)
        } else {
            kids.first()
        };
        visible_top
            .map(|k| self.nodes[k].kind.inheritable())
            .unwrap_or_else(|| self.nodes[&node].kind.inheritable())
    }

    /// Position for a new node at the top of `parent`'s VISIBLE child list. Without
    /// hide-completed that is the first child (`first_child_position`). With it, the new
    /// node goes just above the first child the user can see — AFTER the hidden completed
    /// rows before it — so a new phase at the top of a list whose first phases are done and
    /// hidden is numbered after them, not as phase 1 (Ryan, 2026-12-18). Every child hidden:
    /// after the last of them.
    fn visible_top_child_position(&mut self, parent: Uuid, hide_completed: bool) -> i64 {
        if !hide_completed {
            return self.first_child_position(parent);
        }
        let kids = self.ordered_children(parent);
        match kids.iter().position(|k| !self.nodes[k].is_completed) {
            Some(0) => self.first_child_position(parent),
            Some(i) => self.position_after(kids[i - 1]),
            None => match kids.last() {
                Some(last) => self.position_after(*last),
                None => self.first_child_position(parent),
            },
        }
    }

    // MARK: Mutations (each = one transaction = one undo step = one delta)

    /// Enter: split `node` at the caret. Expanded-with-children parent → new node is the
    /// FIRST CHILD (inheriting the visible top child's kind); otherwise the NEXT SIBLING
    /// (inheriting the node's kind). `expanded_in_window` is the calling window's collapse
    /// state for `node` (collapse is per-window). Style runs split with the text: the
    /// source keeps runs clipped to the head, the new node gets the tail rebased — the
    /// offsets are UTF-16 code units (the editor's offset space).
    ///
    /// When `node` is a project, stage or phase, the tail's words were already tracked
    /// text, so the new node keeps exactly the runs the split gave it and D6 adds none
    /// (`TxData::carried`): Enter at the START of a phase the user un-bolded — the
    /// everyday way to open a row above it, which hands the whole text to the new node —
    /// must not bold those words again (D6: "⌘B un-bolds as usual and it stays
    /// un-bolded"). A split of an untracked row that makes a phase (a stage's `notPhase`
    /// child) is a node newly created in a stage, and D6 bolds it.
    pub fn commit_new_node(
        &mut self,
        node: Uuid,
        before: String,
        after: String,
        expanded_in_window: bool,
        hide_completed: bool,
    ) -> Result<(Delta, MutationOut), String> {
        self.commit_new_node_ex(node, before, after, expanded_in_window, hide_completed, false)
    }

    /// `commit_new_node` with `force_child`: the calling window's DRILL ROOT, whose siblings
    /// are not rendered, always splits into a first child — as its "+" does
    /// (`insert_new_node_relative`). Without it Enter on a childless drill root, or one the
    /// window had collapsed before drilling in, made a sibling outside the drilled view and
    /// the caret went with it, out of sight.
    pub fn commit_new_node_ex(
        &mut self,
        node: Uuid,
        before: String,
        after: String,
        expanded_in_window: bool,
        hide_completed: bool,
        force_child: bool,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        let at = before.encode_utf16().count() as i64;
        let src = &self.nodes[&node];
        let (bold_head, bold_tail) = split_ranges(&src.bold_ranges, at);
        let (italic_head, italic_tail) = split_ranges(&src.italic_ranges, at);
        let (under_head, under_tail) = split_ranges(&src.underline_ranges, at);
        let carried = tracker::derive(&*self).role(node).is_some();
        self.begin();
        self.edit(node, |r| {
            r.text = before;
            r.bold_ranges = bold_head;
            r.italic_ranges = italic_head;
            r.underline_ranges = under_head;
            stamp_content(r);
        });
        let as_child = force_child || (expanded_in_window && self.has_children(node));
        let mut new_rec = if as_child {
            let kind = self.top_child_kind(node, hide_completed);
            let pos = self.visible_top_child_position(node, hide_completed);
            NodeRec::new(after, kind, Some(node), pos)
        } else {
            let kind = self.nodes[&node].kind.inheritable();
            let pos = self.position_after(node);
            let parent = self.nodes[&node].parent;
            NodeRec::new(after, kind, parent, pos)
        };
        new_rec.bold_ranges = bold_tail;
        new_rec.italic_ranges = italic_tail;
        new_rec.underline_ranges = under_tail;
        let new_id = new_rec.id;
        self.insert_new(new_rec);
        if carried {
            if let Some(tx) = self.tx.as_mut() {
                tx.carried.insert(new_id);
            }
        }
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: Some(new_id),
                ..Default::default()
            },
        ))
    }

    /// The + button / empty state: append a new root node.
    pub fn append_root(&mut self, kind: NodeKind) -> Result<(Delta, MutationOut), String> {
        self.begin();
        let pos = self
            .roots()
            .last()
            .map(|r| self.nodes[r].position)
            .unwrap_or(-GAP)
            + GAP;
        let rec = NodeRec::new(String::new(), kind, None, pos);
        let id = rec.id;
        self.insert_new(rec);
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: Some(id),
                ..Default::default()
            },
        ))
    }

    /// The + button while drilled into `parent`: append a new last child.
    pub fn append_child(
        &mut self,
        parent: Uuid,
        kind: NodeKind,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(parent)?;
        self.begin();
        let pos = self
            .ordered_children(parent)
            .last()
            .map(|k| self.nodes[k].position)
            .unwrap_or(-GAP)
            + GAP;
        let rec = NodeRec::new(String::new(), kind, Some(parent), pos);
        let id = rec.id;
        self.insert_new(rec);
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: Some(id),
                expand: vec![parent],
                ..Default::default()
            },
        ))
    }

    /// Completing a task: a fresh empty sibling directly after `node`, same list level.
    pub fn insert_sibling_after(
        &mut self,
        node: Uuid,
        kind: NodeKind,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        self.begin();
        let pos = self.position_after(node);
        let parent = self.nodes[&node].parent;
        let rec = NodeRec::new(String::new(), kind, parent, pos);
        let id = rec.id;
        self.insert_new(rec);
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: Some(id),
                ..Default::default()
            },
        ))
    }

    /// The row's trailing "+": a PARENT (or `force_child`, used by the drill root) gets a
    /// new FIRST CHILD (and the caller window expands it); a LEAF gets a NEXT SIBLING.
    pub fn insert_new_node_relative(
        &mut self,
        node: Uuid,
        force_child: bool,
        hide_completed: bool,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        self.begin();
        let mut expand = Vec::new();
        let rec = if self.has_children(node) || force_child {
            expand.push(node);
            let kind = self.top_child_kind(node, hide_completed);
            let pos = self.visible_top_child_position(node, hide_completed);
            NodeRec::new(String::new(), kind, Some(node), pos)
        } else {
            let kind = self.nodes[&node].kind.inheritable();
            let pos = self.position_after(node);
            let parent = self.nodes[&node].parent;
            NodeRec::new(String::new(), kind, parent, pos)
        };
        let id = rec.id;
        self.insert_new(rec);
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: Some(id),
                expand,
                ..Default::default()
            },
        ))
    }

    /// ⌘V of copied NODES into a row being edited (Ryan, 2026-12-18): the trees go where
    /// Enter would put a new node from `target` — its first children (just above the first
    /// VISIBLE child, `visible_top_child_position`) when it is an expanded parent or
    /// `force_child` (the drill root), else its next siblings — in order, subtrees whole.
    /// An EMPTY target (no text, note or children; not a divider, pin or tracker flag; not
    /// forced) is REPLACED instead: Enter-then-⌘V must not leave a blank row above the
    /// paste. One transaction, so one ⌘Z.
    ///
    /// `new_node` is where the caret goes: the LAST pasted node in document order that the
    /// window will draw — not a divider, not completed (or under a completed one) while
    /// `hide_completed` — so the caret ends where the paste ends, as a text paste's does.
    /// None when nothing pasted is drawn; the caller keeps its caret then.
    pub fn paste_nodes(
        &mut self,
        target: Uuid,
        trees: Vec<PasteNode>,
        expanded_in_window: bool,
        hide_completed: bool,
        force_child: bool,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(target)?;
        if trees.is_empty() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let has_children = self.has_children(target);
        let t = &self.nodes[&target];
        let replace = !force_child
            && !has_children
            && t.text.is_empty()
            && t.note.is_empty()
            && t.kind != NodeKind::Line
            && !t.is_highlighted
            && t.tracker_role.is_none();
        let as_child = !replace && (force_child || (expanded_in_window && has_children));
        let parent = if as_child { Some(target) } else { t.parent };
        self.begin();
        let mut anchor: Option<Uuid> = None;
        let mut focus: Option<Uuid> = None;
        for tree in trees {
            let pos = match anchor {
                Some(a) => self.position_after(a),
                None if as_child => self.visible_top_child_position(target, hide_completed),
                None => self.position_after(target),
            };
            anchor = Some(self.paste_subtree(tree, parent, pos, hide_completed, false, &mut focus));
        }
        if replace {
            self.delete_subtree(target);
        }
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: focus,
                expand: if as_child { vec![target] } else { Vec::new() },
                ..Default::default()
            },
        ))
    }

    /// One pasted node and its subtree, children at 0, GAP, 2·GAP… under it. `hidden`: an
    /// ancestor in this paste is completed under hide-completed, so nothing below it is drawn.
    fn paste_subtree(
        &mut self,
        n: PasteNode,
        parent: Option<Uuid>,
        position: i64,
        hide_completed: bool,
        hidden: bool,
        focus: &mut Option<Uuid>,
    ) -> Uuid {
        let mut rec = NodeRec::new(n.text, n.kind, parent, position);
        rec.note = n.note;
        rec.is_completed = n.is_completed;
        rec.completed_at = if n.is_completed { Some(now_ms()) } else { None };
        rec.bold_ranges = n.bold_ranges;
        rec.italic_ranges = n.italic_ranges;
        rec.underline_ranges = n.underline_ranges;
        let id = rec.id;
        let hidden = hidden || (hide_completed && n.is_completed);
        self.insert_new(rec);
        if !hidden && n.kind != NodeKind::Line {
            *focus = Some(id);
        }
        for (i, child) in n.children.into_iter().enumerate() {
            self.paste_subtree(child, Some(id), (i as i64) * GAP, hide_completed, hidden, focus);
        }
        id
    }

    /// Tab: nest `node` under the nearest previous VISIBLE sibling (skipping hidden
    /// completed ones). No visible predecessor, or the predecessor is a divider → no-op.
    pub fn indent(
        &mut self,
        node: Uuid,
        hide_completed: bool,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        let sibs = self.sibling_ids(node);
        let Some(idx) = sibs.iter().position(|x| *x == node) else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let mut p = idx as i64 - 1;
        while p >= 0 && hide_completed && self.nodes[&sibs[p as usize]].is_completed {
            p -= 1;
        }
        if p < 0 {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let new_parent = sibs[p as usize];
        if self.nodes[&new_parent].kind == NodeKind::Line {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        self.begin();
        let last_child_pos = self
            .ordered_children(new_parent)
            .last()
            .map(|k| self.nodes[k].position)
            .unwrap_or(-GAP);
        self.edit(node, |r| {
            r.parent = Some(new_parent);
            r.position = last_child_pos + GAP;
            stamp_structure(r);
        });
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                expand: vec![new_parent],
                moved: true,
                ..Default::default()
            },
        ))
    }

    /// Shift+Tab: move `node` to be the next sibling of its parent.
    pub fn outdent(&mut self, node: Uuid) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        let Some(parent) = self.nodes[&node].parent else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        self.begin();
        self.outdent_inner(node, parent);
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                moved: true,
                ..Default::default()
            },
        ))
    }

    fn outdent_inner(&mut self, node: Uuid, parent: Uuid) {
        let target = self.position_after(parent);
        let grandparent = self.nodes[&parent].parent;
        self.edit(node, |r| {
            r.parent = grandparent;
            r.position = target;
            stamp_structure(r);
        });
    }

    /// Option+Up/Down: move `node` past the nearest VISIBLE sibling in that direction,
    /// renumbering the whole list with fresh gaps. Returns moved=false at the edge.
    pub fn move_by(
        &mut self,
        node: Uuid,
        offset: i64,
        hide_completed: bool,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        let mut sibs = self.sibling_ids(node);
        let Some(idx) = sibs.iter().position(|x| *x == node) else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let dir: i64 = if offset < 0 { -1 } else { 1 };
        let mut target = idx as i64 + dir;
        while target >= 0
            && (target as usize) < sibs.len()
            && hide_completed
            && self.nodes[&sibs[target as usize]].is_completed
        {
            target += dir;
        }
        if target < 0 || target as usize >= sibs.len() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        sibs.remove(idx);
        sibs.insert(target as usize, node);
        self.begin();
        for (i, s) in sibs.iter().enumerate() {
            let new_pos = (i as i64) * GAP;
            if self.nodes[s].position != new_pos {
                self.edit(*s, |r| {
                    r.position = new_pos;
                    stamp_structure(r);
                });
            }
        }
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                moved: true,
                ..Default::default()
            },
        ))
    }

    /// Drag-to-reorder: move `node` (whole subtree) to a new spot.
    ///   after=Some(R)                 → next sibling of R (new_parent = R's parent)
    ///   after=None, parent=Some(P)    → FIRST CHILD of P (caller window expands P)
    ///   after=None, parent=None       → FIRST ROOT
    pub fn move_to(
        &mut self,
        node: Uuid,
        new_parent: Option<Uuid>,
        after: Option<Uuid>,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        if let Some(np) = new_parent {
            self.ensure(np)?;
            if np == node || self.ancestors(np).contains(&node) {
                return Ok((self.empty_delta(), MutationOut::default()));
            }
        }
        // A drag's projection resolves `after` from the caller window's mirror, which can
        // lag a concurrent delete (another window's ⋯ Delete, the deferred auto-archive
        // sweep). `position_after` indexes `self.nodes[&after]` directly, so a stale id
        // would PANIC under the held store mutex and poison it for every window. Treat a
        // vanished drop target as a graceful no-op, like the cycle guard above.
        if let Some(r) = after {
            if !self.nodes.contains_key(&r) {
                return Ok((self.empty_delta(), MutationOut::default()));
            }
        }
        self.begin();
        let mut expand = Vec::new();
        let new_position = if let Some(r) = after {
            self.position_after(r)
        } else if let Some(np) = new_parent {
            expand.push(np);
            self.first_child_position(np)
        } else {
            self.first_root_position()
        };
        self.edit(node, |rec| {
            rec.parent = new_parent;
            rec.position = new_position;
            stamp_structure(rec);
        });
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                expand,
                moved: true,
                ..Default::default()
            },
        ))
    }

    /// Backspace on an empty node / the ⋯ menu's Delete: remove `node` and its whole subtree.
    pub fn delete(&mut self, node: Uuid) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        self.begin();
        self.delete_subtree(node);
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    pub fn toggle_completed(&mut self, node: Uuid) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        self.begin();
        self.edit(node, |r| {
            r.is_completed = !r.is_completed;
            if r.is_completed {
                r.is_highlighted = false; // a done item shouldn't stay accented
                r.focus_position = None; // ...and an un-pin always takes its pane place
            }
            r.completed_at = if r.is_completed { Some(now_ms()) } else { None };
            stamp_structure(r);
        });
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// Text edit from the editor. Coalesces with the previous edit to the same node so a
    /// typing burst is ONE undo step.
    pub fn set_text(
        &mut self,
        node: Uuid,
        text: String,
        bold_ranges: Option<Vec<i64>>,
        italic_ranges: Option<Vec<i64>>,
        underline_ranges: Option<Vec<i64>>,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        self.begin();
        self.edit(node, |r| {
            r.text = text;
            if let Some(b) = bold_ranges {
                r.bold_ranges = b;
            }
            if let Some(i) = italic_ranges {
                r.italic_ranges = i;
            }
            if let Some(u) = underline_ranges {
                r.underline_ranges = u;
            }
            stamp_content(r);
        });
        let delta = self.commit(Some(CoalesceKey::Text(node)))?;
        Ok((delta, MutationOut::default()))
    }

    pub fn set_note(&mut self, node: Uuid, note: String) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        self.begin();
        self.edit(node, |r| {
            r.note = note;
            stamp_content(r);
        });
        let delta = self.commit(Some(CoalesceKey::Note(node)))?;
        Ok((delta, MutationOut::default()))
    }

    pub fn set_kind(&mut self, node: Uuid, kind: NodeKind) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        self.begin();
        self.edit(node, |r| {
            r.kind = kind;
            stamp_structure(r);
        });
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// Fill a prompt from a Prompt Templates entry: the template body REPLACES the
    /// node's text wholesale, as one undo step.
    ///
    /// Three things here are load-bearing, none of them tidiness.
    ///
    /// `commit(None)`, never `CoalesceKey::Text(node)` — which is the whole reason this
    /// is not just `set_text`. That one coalesces, and `commit` merges into the top undo
    /// entry whenever the key matches within `COALESCE_MS`, so a template applied within
    /// two seconds of typing would fold into the typing burst and ⌘Z could never undo
    /// just the template. `None` blocks the merge in both directions.
    ///
    /// The three style-range arrays are CLEARED. They are UTF-16 offsets into the text
    /// that no longer exists, so carrying them over would stripe the template at
    /// arbitrary places — and past the end, where `segments` clamps them into nonsense.
    /// One exception, D6's, which is no offset: a Project Tracker project, stage or phase
    /// that was empty or bold end to end gets the template bold end to end (the first text
    /// put into an empty tracked row starts bold), and one the user un-bolded gets none.
    ///
    /// The completion flag is cleared, on `merge_into_prompt`'s precedent rather than
    /// `set_kind`'s. A completed, childless prompt with an old `completed_at` qualifies
    /// for `archive::collect`, so the deferred launch sweep would back it up to JSON and
    /// `delete_archived` it — which ends in `clear_history()`, i.e. the node the user
    /// just filled with a fresh template would be deleted UN-UNDOABLY. A kind flip leaves
    /// the flag alone because it keeps the node's content; this replaces all of it.
    pub fn apply_template(
        &mut self,
        node: Uuid,
        text: String,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        // A divider renders no editor and has no text, exactly as ⌘1/2/3 never converts
        // one — filling one would leave content nothing can display or reach.
        if self.nodes[&node].kind == NodeKind::Line {
            return Err("a divider has no text".into());
        }
        let converting = self.nodes[&node].kind != NodeKind::PromptDraft;
        let was_completed = self.nodes[&node].is_completed;
        // D6 on a project, stage or phase: the template's text is the row's whole text
        // anew, so it takes the bold the row had as a whole — bold end to end when the row
        // was empty (D6: the first text put into an empty tracked row starts bold) or bold
        // end to end already, none when the user had un-bolded it. Any other row's runs are
        // cleared, as ever.
        let bold_whole = {
            let old = &self.nodes[&node];
            let old_len = utf16_len(&old.text);
            tracker::derive(&*self).role(node).is_some()
                && (old.text.is_empty()
                    || promptflow_core::splice::span_marked(&old.bold_ranges, old_len, 0, old_len))
        };
        let new_len = utf16_len(&text);
        self.begin();
        self.edit(node, |r| {
            r.text = text;
            r.bold_ranges = if bold_whole {
                promptflow_core::splice::mark_span(&[], new_len, 0, new_len)
            } else {
                Vec::new()
            };
            r.italic_ranges.clear();
            r.underline_ranges.clear();
            r.kind = NodeKind::PromptDraft;
            r.is_completed = false;
            r.completed_at = None;
            // The text and its runs are CONTENT; the kind and the completion flag are
            // STRUCTURE. Stamp only what actually moved, or a template applied to an
            // already-open prompt would beat concurrent structural edits on another
            // device for no reason.
            if converting || was_completed {
                stamp_both(r);
            } else {
                stamp_content(r);
            }
        });
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: Some(node),
                ..Default::default()
            },
        ))
    }

    pub fn set_highlighted(
        &mut self,
        node: Uuid,
        on: bool,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        if self.nodes[&node].is_highlighted == on {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        // A pin goes to the BOTTOM of the focus pane (after every positioned member),
        // as it always has; an un-pin clears the position in the same edit, so the pin
        // and its place are one structure-group change everywhere it syncs.
        let position = on.then(|| self.next_focus_position());
        self.begin();
        self.edit(node, |r| {
            r.is_highlighted = on;
            r.focus_position = position;
            stamp_structure(r);
        });
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    // MARK: Focus pane order (node data — see `NodeRec::focus_position`)

    /// The pinned nodes in the focus pane's order.
    pub fn focus_members(&self) -> Vec<Uuid> {
        let mut v: Vec<&NodeRec> = self.nodes.values().filter(|r| r.is_highlighted).collect();
        v.sort_by(|a, b| focus_order(a, b));
        v.into_iter().map(|r| r.id).collect()
    }

    /// Where a node pinned now goes: one GAP after the last positioned member.
    fn next_focus_position(&self) -> i64 {
        self.nodes
            .values()
            .filter(|r| r.is_highlighted)
            .filter_map(|r| r.focus_position)
            .max()
            .map_or(GAP, |last| last + GAP)
    }

    /// Reorder the focus pane: put pinned `node` right after pinned `after`, or at the
    /// top when `after` is None. One commit, so one ⌘Z; a move that changes nothing emits
    /// nothing. It stamps as FEW nodes as it can, because every node it stamps re-sends
    /// its whole structure group — and on another device that would revert a concurrent
    /// completion, stage click or move of that node. Normally only the moved node: the
    /// midpoint of its new neighbours, or a GAP past an end. A neighbour above with no
    /// position (an older peer's pin) positions just the unpositioned members down to the
    /// drop; a tie or a worn gap re-spaces only the smallest window around the drop that
    /// has room. Never the whole pane, and never a node whose position does not change.
    pub fn move_focus(
        &mut self,
        node: Uuid,
        after: Option<Uuid>,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        if !self.nodes[&node].is_highlighted {
            return Err("node is not pinned".into());
        }
        let members = self.focus_members();
        let others: Vec<Uuid> = members.iter().copied().filter(|x| *x != node).collect();
        let at = match after {
            None => 0,
            Some(a) => {
                others.iter().position(|x| *x == a).ok_or("`after` is not pinned")? + 1
            }
        };
        let mut target = others.clone();
        target.insert(at, node);
        if target == members {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let writes = self.focus_slot_writes(&target, at);
        self.begin();
        for (id, position) in writes {
            if id == node || self.nodes[&id].focus_position != Some(position) {
                self.edit(id, |r| {
                    r.focus_position = Some(position);
                    stamp_structure(r);
                });
            }
        }
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// The positions `move_focus` writes to land `target[at]` where `target` says, as few
    /// as possible. A positioned node sorts before every unpositioned one, so "after the
    /// last positioned member" and "first, when none has a position" need nobody else.
    fn focus_slot_writes(&self, target: &[Uuid], at: usize) -> Vec<(Uuid, i64)> {
        let node = target[at];
        let pos = |i: usize| -> Option<i64> {
            if i == at {
                None
            } else {
                self.nodes[&target[i]].focus_position
            }
        };
        let prev = at.checked_sub(1).map(pos);
        let next = (at + 1 < target.len()).then(|| pos(at + 1));
        match (prev, next) {
            (None, None) | (None, Some(None)) => vec![(node, GAP)],
            (None, Some(Some(n))) => vec![(node, n - GAP)],
            (Some(Some(p)), None) | (Some(Some(p)), Some(None)) => vec![(node, p + GAP)],
            (Some(Some(p)), Some(Some(n))) if n - p >= 2 => vec![(node, p + (n - p) / 2)],
            (Some(None), _) => {
                // Dropped below a member with no position: position the unpositioned
                // members from the first of them down to the drop, after the last
                // positioned one. Unpositioned members below the drop stay as they are.
                let first = (0..at).find(|&i| pos(i).is_none()).unwrap_or(at);
                let base = first.checked_sub(1).and_then(pos).unwrap_or(0);
                (first..=at)
                    .enumerate()
                    .map(|(k, i)| (target[i], base + (k as i64 + 1) * GAP))
                    .collect()
            }
            _ => {
                // A tie or a worn gap between two positioned neighbours: widen a window
                // around the drop until the positions at its edges leave room, and
                // re-space only what is inside it. The window never reaches into the
                // unpositioned tail, and an edge that runs off the end is open.
                let last_positioned = (0..target.len())
                    .rev()
                    .find(|&i| i == at || pos(i).is_some())
                    .unwrap_or(at);
                let mut k = 1;
                loop {
                    let first = at.saturating_sub(k);
                    let last = (at + k).min(last_positioned);
                    let below = first.checked_sub(1).and_then(pos);
                    let above = (last + 1 < target.len()).then(|| pos(last + 1)).flatten();
                    let steps = (last - first + 2) as i64;
                    let (a, b) = match (below, above) {
                        (Some(a), Some(b)) => (a, b),
                        (Some(a), None) => (a, a + steps * GAP),
                        (None, Some(b)) => (b - steps * GAP, b),
                        (None, None) => (0, steps * GAP),
                    };
                    if b - a >= steps * 2 {
                        return (first..=last)
                            .enumerate()
                            .map(|(j, i)| (target[i], a + (b - a) * (j as i64 + 1) / steps))
                            .collect();
                    }
                    k += 1;
                }
            }
        }
    }

    /// ONE-TIME, per store: turn this device's old per-device pane order (the
    /// `pf.focusOrder` list the frontend kept in LocalStorage, passed in by the first
    /// window to load) into positions on the pinned nodes. The ids it names that are
    /// still pinned come first, in its order; every other pinned node follows in pane
    /// order. Only nodes WITHOUT a position are written, and it moves NO clock and queues
    /// nothing: the positions ride each node's existing structure clock, so on a store
    /// that syncs they tie with the hub's copy and lose to it (the device converges on the
    /// shared order, never pushes its stale local one over newer edits), while on the
    /// planned path — migrate, then Seed an empty hub — they travel whole with the seed.
    /// The done-flag lands in the same transaction as the positions, and the step leaves
    /// no undo entry: ⌘Z must not be able to un-migrate. Every later call is a no-op.
    pub fn migrate_focus_order(&mut self, legacy: &[Uuid]) -> Result<Delta, String> {
        if self.get_setting(FOCUS_ORDER_MIGRATED).is_some() {
            return Ok(self.empty_delta());
        }
        let members = self.focus_members();
        let pinned: HashSet<Uuid> = members.iter().copied().collect();
        let mut seen = HashSet::new();
        let mut target: Vec<Uuid> = legacy
            .iter()
            .copied()
            .filter(|id| pinned.contains(id) && seen.insert(*id))
            .collect();
        target.extend(members.into_iter().filter(|id| seen.insert(*id)));
        let unpositioned: Vec<Uuid> = target
            .into_iter()
            .filter(|id| self.nodes[id].focus_position.is_none())
            .collect();
        if unpositioned.is_empty() {
            self.set_setting(FOCUS_ORDER_MIGRATED, "1")?;
            return Ok(self.empty_delta());
        }
        let mut next = self.next_focus_position() - GAP;
        self.begin();
        for id in &unpositioned {
            next += GAP;
            let position = next;
            self.edit(*id, |r| r.focus_position = Some(position));
        }
        let delta = self.commit_with(
            None,
            vec![(FOCUS_ORDER_MIGRATED.to_string(), "1".to_string())],
            false,
        )?;
        self.drop_history_touching(&unpositioned.into_iter().collect());
        Ok(Delta {
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            ..delta
        })
    }

    /// The focus pane's stage selector. A STRUCTURE field — it sits beside
    /// `is_highlighted` as workflow state about the node rather than its words, so a stage
    /// click on one device can never carry stale text over concurrent typing on another
    /// (the T7 race, which the merge vectors pin for this field too). One commit, so one
    /// ⌘Z steps it back; re-selecting the current stage emits nothing.
    ///
    /// It also keeps `prefers_executing` — the Building/Executing slot's remembered choice
    /// — in the same commit, so one ⌘Z restores both. Read off whichever end of the move
    /// sits in that slot, the NEW stage winning: entering or flipping within the slot
    /// records what it lands on, and LEAVING it records what it leaves, which is what keeps
    /// the choice of a node stored at Executing before the field existed. A move between
    /// two stages outside the slot leaves the memory alone.
    pub fn set_stage(
        &mut self,
        node: Uuid,
        stage: Stage,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        if self.nodes[&node].stage == stage {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let choice = stage
            .building_slot_choice()
            .or(self.nodes[&node].stage.building_slot_choice());
        self.begin();
        self.edit(node, |r| {
            r.stage = stage;
            if let Some(executing) = choice {
                r.prefers_executing = executing;
            }
            stamp_structure(r);
        });
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// The Project Tracker flag (decisions D2, D3, D7): make `node` a project or a stage,
    /// take it out of its stage's phases (`NotPhase`, the menu's Remove Phase), or clear
    /// its flag (`None`: Remove Project, Remove Stage, and Make Phase, which clears a
    /// `NotPhase`).
    ///
    /// Eligibility is the derivation's own notion of counting (`tracker::derive`), and an
    /// ineligible request is REFUSED with an error — nothing committed, no delta, no undo
    /// entry: `Project` only on a root node; `Stage` only on a direct child of a project
    /// that counts; `NotPhase` only on a direct child of a stage that counts. `None` is
    /// allowed on any node, and clears a dormant flag too. Setting the flag the node
    /// already has is a no-op, as `set_stage`'s is.
    ///
    /// A STRUCTURE field beside `stage`: the flag stamps the node's structure clock and
    /// never its content clock. One commit, so one ⌘Z, and that commit (`commit`, as every
    /// local gesture's) also carries D6's bold for whatever the change makes newly tracked
    /// (`bold_newly_tracked`), so the same ⌘Z takes the bold back too. That bold IS a
    /// content write, but one that moves each bolded node's content clock only one step
    /// past the clock this device holds: it reaches every device that has seen no newer
    /// text, and loses to typing another device made that this one has not pulled — the
    /// typing keeps its words, the flag still stands, and the bold goes with the older
    /// image. So a promotion never carries stale text over typing on another device.
    pub fn set_tracker_role(
        &mut self,
        node: Uuid,
        role: Option<TrackerRole>,
    ) -> Result<(Delta, MutationOut), String> {
        self.ensure(node)?;
        if let Some(want) = role {
            let parent = self.nodes[&node].parent;
            let counts = |parent: Uuid, kind: tracker::RoleKind| {
                tracker::derive(&*self).role(parent).map(tracker::EffectiveRole::kind)
                    == Some(kind)
            };
            let eligible = match want {
                TrackerRole::Project => parent.is_none(),
                TrackerRole::Stage => parent.is_some_and(|p| counts(p, tracker::RoleKind::Project)),
                TrackerRole::NotPhase => {
                    parent.is_some_and(|p| counts(p, tracker::RoleKind::Stage))
                }
            };
            if !eligible {
                return Err(format!(
                    "node {node} cannot be flagged {}: {}",
                    want.raw(),
                    match want {
                        TrackerRole::Project => "a project must be a root node",
                        TrackerRole::Stage => "a stage must be a direct child of a project",
                        TrackerRole::NotPhase => "only a direct child of a stage is a phase",
                    }
                ));
            }
        }
        if self.nodes[&node].tracker_role == role {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        self.begin();
        self.edit(node, |r| {
            r.tracker_role = role;
            stamp_structure(r);
        });
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    // MARK: Multi-select block mutations (one transaction = one undo step)

    /// Defensive normalization: dedupe, keep only nodes sharing the FIRST node's parent,
    /// sort into canonical sibling order.
    fn normalized_block(&self, ids: &[Uuid]) -> Vec<Uuid> {
        let Some(first) = ids.iter().find(|x| self.nodes.contains_key(x)) else {
            return Vec::new();
        };
        let anchor_parent = self.nodes[first].parent;
        let mut seen = HashSet::new();
        let mut block: Vec<Uuid> = ids
            .iter()
            .filter(|x| {
                self.nodes
                    .get(x)
                    .map_or(false, |n| n.parent == anchor_parent)
                    && seen.insert(**x)
            })
            .copied()
            .collect();
        block.sort_by(|a, b| sibling_order(&self.nodes[a], &self.nodes[b]));
        block
    }

    /// Tab on a block: nest ALL members, in order, under the previous VISIBLE sibling of
    /// the block's first node (computed once up front — all-or-nothing).
    pub fn indent_block(
        &mut self,
        ids: &[Uuid],
        hide_completed: bool,
    ) -> Result<(Delta, MutationOut), String> {
        let block = self.normalized_block(ids);
        let Some(first) = block.first().copied() else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let sibs = self.sibling_ids(first);
        let Some(idx) = sibs.iter().position(|x| *x == first) else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let mut p = idx as i64 - 1;
        while p >= 0 && hide_completed && self.nodes[&sibs[p as usize]].is_completed {
            p -= 1;
        }
        if p < 0 {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let new_parent = sibs[p as usize];
        if self.nodes[&new_parent].kind == NodeKind::Line {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        self.begin();
        let mut pos = self
            .ordered_children(new_parent)
            .last()
            .map(|k| self.nodes[k].position)
            .unwrap_or(-GAP);
        for node in &block {
            pos += GAP;
            self.edit(*node, |r| {
                r.parent = Some(new_parent);
                r.position = pos;
                stamp_structure(r);
            });
        }
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                expand: vec![new_parent],
                moved: true,
                ..Default::default()
            },
        ))
    }

    /// Shift+Tab on a block: every member becomes a sibling AFTER the old parent,
    /// preserving order (reverse iteration — each earlier member slots in above).
    pub fn outdent_block(&mut self, ids: &[Uuid]) -> Result<(Delta, MutationOut), String> {
        let block = self.normalized_block(ids);
        let Some(first) = block.first() else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let Some(parent) = self.nodes[first].parent else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        self.begin();
        for node in block.iter().rev() {
            self.outdent_inner(*node, parent);
        }
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                moved: true,
                ..Default::default()
            },
        ))
    }

    /// Option+Up/Down on a block: the members move as ONE unit past the nearest visible
    /// sibling beyond the block's edge. Hidden completed siblings keep their slot among
    /// the non-moved siblings while the block lands contiguously past the anchor.
    pub fn move_block_by(
        &mut self,
        ids: &[Uuid],
        offset: i64,
        hide_completed: bool,
    ) -> Result<(Delta, MutationOut), String> {
        let block = self.normalized_block(ids);
        let Some(first) = block.first() else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let sibs = self.sibling_ids(*first);
        let id_set: HashSet<Uuid> = block.iter().copied().collect();
        let dir: i64 = if offset < 0 { -1 } else { 1 };
        let member_idxs: Vec<usize> = sibs
            .iter()
            .enumerate()
            .filter(|(_, s)| id_set.contains(s))
            .map(|(i, _)| i)
            .collect();
        let edge = if dir < 0 {
            member_idxs.first()
        } else {
            member_idxs.last()
        };
        let Some(edge) = edge else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let mut target = *edge as i64 + dir;
        while target >= 0
            && (target as usize) < sibs.len()
            && hide_completed
            && self.nodes[&sibs[target as usize]].is_completed
        {
            target += dir;
        }
        if target < 0 || target as usize >= sibs.len() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let anchor = sibs[target as usize];
        let mut reordered: Vec<Uuid> = sibs
            .iter()
            .filter(|s| !id_set.contains(s))
            .copied()
            .collect();
        let Some(a_idx) = reordered.iter().position(|x| *x == anchor) else {
            return Ok((self.empty_delta(), MutationOut::default()));
        };
        let insert_at = if dir < 0 { a_idx } else { a_idx + 1 };
        for (i, id) in block.iter().enumerate() {
            reordered.insert(insert_at + i, *id);
        }
        self.begin();
        for (i, s) in reordered.iter().enumerate() {
            let new_pos = (i as i64) * GAP;
            if self.nodes[s].position != new_pos {
                self.edit(*s, |r| {
                    r.position = new_pos;
                    stamp_structure(r);
                });
            }
        }
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                moved: true,
                ..Default::default()
            },
        ))
    }

    /// ⌘Return on a block: UNIFORM toggle — any incomplete member → complete all; all
    /// complete → un-complete all. Dividers skipped.
    pub fn toggle_completed_block(&mut self, ids: &[Uuid]) -> Result<(Delta, MutationOut), String> {
        let block: Vec<Uuid> = self
            .normalized_block(ids)
            .into_iter()
            .filter(|x| self.nodes[x].kind != NodeKind::Line)
            .collect();
        if block.is_empty() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let mark_complete = block.iter().any(|x| !self.nodes[x].is_completed);
        let changing: Vec<Uuid> = block
            .into_iter()
            .filter(|x| self.nodes[x].is_completed != mark_complete)
            .collect();
        if changing.is_empty() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        self.begin();
        for node in changing {
            self.edit(node, |r| {
                r.is_completed = mark_complete;
                if mark_complete {
                    r.is_highlighted = false;
                    r.focus_position = None;
                }
                r.completed_at = if mark_complete { Some(now_ms()) } else { None };
                stamp_structure(r);
            });
        }
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// ⌘1/2/3 on a block: set every member's kind. Dividers skipped.
    pub fn set_kind_block(
        &mut self,
        ids: &[Uuid],
        kind: NodeKind,
    ) -> Result<(Delta, MutationOut), String> {
        let changing: Vec<Uuid> = self
            .normalized_block(ids)
            .into_iter()
            .filter(|x| self.nodes[x].kind != NodeKind::Line && self.nodes[x].kind != kind)
            .collect();
        if changing.is_empty() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        self.begin();
        for node in changing {
            self.edit(node, |r| {
                r.kind = kind;
                stamp_structure(r);
            });
        }
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// ⌘B on a block: UNIFORM toggle, the same all-or-nothing shape `toggle_completed_block`
    /// uses — if ANY member's text isn't bold end to end, bold every member whole; only when
    /// they all already are does it clear them. (Per-member toggling would flip a mixed
    /// selection into its own inverse, which reads as nothing having happened.)
    ///
    /// Members with no text are skipped rather than given an empty run: a `[0, 0]` range is
    /// not "bold", so leaving them in would make `full` false forever and the block could
    /// never be un-bolded. Dividers have no text of their own at all.
    pub fn toggle_bold_block(&mut self, ids: &[Uuid]) -> Result<(Delta, MutationOut), String> {
        let block: Vec<Uuid> = self
            .normalized_block(ids)
            .into_iter()
            .filter(|x| self.nodes[x].kind != NodeKind::Line && !self.nodes[x].text.is_empty())
            .collect();
        if block.is_empty() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let whole = |r: &NodeRec| -> Vec<i64> { vec![0, utf16_len(&r.text)] };
        let make_bold = block.iter().any(|x| self.nodes[x].bold_ranges != whole(&self.nodes[x]));
        self.begin();
        for node in block {
            let run = if make_bold {
                whole(&self.nodes[&node])
            } else {
                Vec::new()
            };
            self.edit(node, |r| {
                r.bold_ranges = run;
                stamp_content(r);
            });
        }
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// The block in DOCUMENT order (pre-order, sibling order within a level), each node with
    /// its depth relative to the block's own level: every root at 0, then its subtree. Not
    /// "visible" order and not the flatten — collapse is per-window and the store has no
    /// window, so a collapsed or hide-completed-filtered node folds in like any other, the
    /// same nodes `delete_block` would take and `copySubtree` would copy. A DIVIDER
    /// contributes no line of its own —
    /// it renders no text, exactly as every caret path and the markdown copy treat one — but
    /// is still descended through. Explicit stack (never recursion) and cycle-guarded, like
    /// `descendants`, since imported data could be malformed.
    fn fold_lines(&self, roots: &[Uuid]) -> Vec<(Uuid, usize)> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut stack: Vec<(Uuid, usize)> = roots.iter().rev().map(|r| (*r, 0)).collect();
        while let Some((cur, depth)) = stack.pop() {
            let Some(rec) = self.nodes.get(&cur) else {
                continue;
            };
            if !seen.insert(cur) {
                continue;
            }
            if rec.kind != NodeKind::Line {
                out.push((cur, depth));
            }
            if let Some(kids) = self.children.get(&Some(cur)) {
                for k in kids.iter().rev() {
                    stack.push((*k, depth + 1));
                }
            }
        }
        out
    }

    /// ⌘3 on a block of NON-prompt nodes: FOLD it into its first member. That node becomes a
    /// `promptDraft` whose text is the whole selected BLOCK as an indented `"- "` list, and
    /// everything else in the block is deleted — the "collect these lines into one prompt"
    /// gesture, as opposed to `set_kind_block`, which converts each member into a prompt of
    /// its own.
    ///
    /// The block is not just the members: a selection is a sibling range with every member's
    /// SUBTREE tinted, so what the user sees selected spans levels. Each descendant therefore
    /// becomes its own bullet, indented two spaces per level below its member — the
    /// bullet-and-indent shape `subtreeLines` (⌘C) already writes to the clipboard. Folding
    /// used to take the members' text only and drop every descendant on the floor with the
    /// nodes; now nothing selected goes unmentioned.
    ///
    /// One transaction, so a single ⌘Z puts the whole block back. The HEAD's own children are
    /// deleted with the rest, because they are now IN its text — leaving them nested under
    /// the new prompt would show every folded line twice. It keeps its note and position,
    /// but NOT its completion: see the edit closure — a childless completed node is exactly
    /// what `archive::collect` sweeps away.
    /// A node's NOTE is not folded in: it is a second field rather than a line of the
    /// outline, and the head's own note survives as a note, so folding the others' in would
    /// put the same content in two different places depending on which member you swept
    /// first.
    ///
    /// Style runs are carried across rather than dropped: each LINE of each node lands at a
    /// known offset in the merged string, so its runs clip and shift by exactly that much
    /// (`push_clipped_ranges`). A node's own multi-line text keeps its shape too — later
    /// lines are indented to the bullet's TEXT column, so a wrapped thought stays visibly
    /// part of its bullet instead of resetting to the left margin.
    ///
    /// Dividers are skipped for the same reason ⌘1/2/3 never converts one — they are inert to
    /// kind operations — so a divider inside the range survives the merge at the top level,
    /// while one nested inside a folded subtree simply contributes no line before going with
    /// its parent.
    ///
    /// `new_node` names the HEAD: it is not newly created, but `MutationOut`'s contract for
    /// that field is "the node the calling window should focus", which is exactly what the
    /// caller wants next.
    pub fn merge_into_prompt(&mut self, ids: &[Uuid]) -> Result<(Delta, MutationOut), String> {
        const BULLET: &str = "- ";
        const INDENT: &str = "  ";
        /// What a continuation line hangs under: the bullet's width, spelled out rather
        /// than measured, since `BULLET.len()` is BYTES — the unit this function is
        /// otherwise at pains never to count in.
        const CONT: &str = "  ";
        let block: Vec<Uuid> = self
            .normalized_block(ids)
            .into_iter()
            .filter(|x| self.nodes[x].kind != NodeKind::Line)
            .collect();
        // Below two members there is nothing to merge; the caller falls back to set_kind.
        // Deliberately counts MEMBERS, not folded lines: ⌘3 on one node — with or without
        // children — is the ordinary "make this a prompt" conversion, and must not silently
        // eat its subtree.
        if block.len() < 2 {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let head = block[0];
        // Composed BEFORE any mutation, so the whole text/run computation reads one
        // consistent tree and the transaction below is pure application.
        let lines = self.fold_lines(&block);
        let mut text = String::new();
        let mut bold: Vec<i64> = Vec::new();
        let mut italic: Vec<i64> = Vec::new();
        let mut underline: Vec<i64> = Vec::new();
        // Where the NEXT character lands in the merged text, in UTF-16 units.
        let mut off: i64 = 0;
        for (i, (id, depth)) in lines.iter().enumerate() {
            if i > 0 {
                text.push('\n');
                off += 1;
            }
            let pad = INDENT.repeat(*depth);
            // A continuation line hangs under the bullet's TEXT, not under its dash.
            let cont = format!("{pad}{CONT}");
            let rec = &self.nodes[id];
            // Offset of the current line within `rec.text`, in the same UTF-16 units.
            let mut src: i64 = 0;
            for (j, line) in rec.text.split('\n').enumerate() {
                if j > 0 {
                    text.push('\n');
                    off += 1;
                    src += 1;
                }
                // An empty continuation line takes no prefix — indenting nothing would
                // leave trailing whitespace on a blank line.
                let prefix = if j == 0 {
                    format!("{pad}{BULLET}")
                } else if line.is_empty() {
                    String::new()
                } else {
                    cont.clone()
                };
                text.push_str(&prefix);
                off += utf16_len(&prefix);
                let len = utf16_len(line);
                push_clipped_ranges(&mut bold, &rec.bold_ranges, src, src + len, off);
                push_clipped_ranges(&mut italic, &rec.italic_ranges, src, src + len, off);
                push_clipped_ranges(&mut underline, &rec.underline_ranges, src, src + len, off);
                text.push_str(line);
                off += len;
                src += len;
            }
        }
        self.begin();
        // Everything folded goes: the other members' subtrees, and the head's OWN children,
        // which are in its text now. Resolved as one set first, with the head removed from
        // it, so no subtree walk can take out the node the fold is becoming — `fold_lines`
        // is cycle-guarded but `descendants` is only guarded per call, and `rebuild_index`
        // files a self-parented row (a hand-corrupted store is the only way to get one)
        // under its own id, which would put the head in its own child list.
        let mut doomed: Vec<Uuid> = Vec::new();
        let mut seen: HashSet<Uuid> = HashSet::from([head]);
        for root in block[1..].iter().copied().chain(self.ordered_children(head)) {
            for id in self.descendants(root) {
                if seen.insert(id) {
                    doomed.push(id);
                }
            }
        }
        for id in doomed {
            self.touch(id);
            self.drop_node(id);
        }
        self.edit(head, |r| {
            r.kind = NodeKind::PromptDraft;
            r.text = text;
            r.bold_ranges = bold;
            r.italic_ranges = italic;
            r.underline_ranges = underline;
            // The head's own completion does NOT survive the fold — the one place this
            // diverges from `set_kind`/`set_kind_block`, which leave the flag alone. A kind
            // change keeps the node; a fold makes a NEW document out of many nodes, and
            // "done" described the one that no longer exists in that form. It would also be
            // arbitrary (whichever member was swept first decides) and can be false on its
            // face, since the merged text holds every unfinished line in the block — and
            // the caller focuses this panel to type in, which a struck-through dimmed row is
            // a poor invitation to do. Ageing out into the auto-archive as a childless
            // completed node is then one thing less that can happen to it; that state is
            // reachable plenty of other ways (delete a completed parent's children by any
            // means), so this is not a fix for the sweep, just one fewer way in.
            r.is_completed = false;
            r.completed_at = None;
            // A fold rewrites BOTH groups: the text and its runs are new, and so are the
            // kind and the cleared completion.
            stamp_both(r);
        });
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                new_node: Some(head),
                ..Default::default()
            },
        ))
    }

    /// Batch delete: every selected node (subtrees cascade), one undo step.
    pub fn delete_block(&mut self, ids: &[Uuid]) -> Result<(Delta, MutationOut), String> {
        let block = self.normalized_block(ids);
        if block.is_empty() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        self.begin();
        for node in block {
            self.delete_subtree(node);
        }
        let delta = self.commit(None)?;
        Ok((delta, MutationOut::default()))
    }

    /// Group drag-drop: move the whole block contiguously (anchored composition — each
    /// member lands after the previously placed one). One block-level cycle pre-guard.
    pub fn move_block_to(
        &mut self,
        ids: &[Uuid],
        new_parent: Option<Uuid>,
        after: Option<Uuid>,
    ) -> Result<(Delta, MutationOut), String> {
        let block = self.normalized_block(ids);
        if block.is_empty() {
            return Ok((self.empty_delta(), MutationOut::default()));
        }
        let mut expand = Vec::new();
        if let Some(np) = new_parent {
            self.ensure(np)?;
            let block_ids: HashSet<Uuid> = block.iter().copied().collect();
            if block_ids.contains(&np) {
                return Ok((self.empty_delta(), MutationOut::default()));
            }
            if self.ancestors(np).iter().any(|a| block_ids.contains(a)) {
                return Ok((self.empty_delta(), MutationOut::default()));
            }
            if after.is_none() {
                expand.push(np);
            }
        }
        // A stale `after` (concurrently deleted drop target) would panic `position_after`'s
        // direct HashMap index under the held mutex — see `move_to`. No-op instead.
        if let Some(r) = after {
            if !self.nodes.contains_key(&r) {
                return Ok((self.empty_delta(), MutationOut::default()));
            }
        }
        self.begin();
        let mut anchor = after;
        for node in block {
            let pos = if let Some(r) = anchor {
                self.position_after(r)
            } else if let Some(np) = new_parent {
                self.first_child_position(np)
            } else {
                self.first_root_position()
            };
            self.edit(node, |rec| {
                rec.parent = new_parent;
                rec.position = pos;
                stamp_structure(rec);
            });
            anchor = Some(node);
        }
        let delta = self.commit(None)?;
        Ok((
            delta,
            MutationOut {
                expand,
                moved: true,
                ..Default::default()
            },
        ))
    }

    // MARK: Bulk import / seed

    /// Insert a whole tree of records in one transaction (the welcome and demo seeds).
    /// Records must already carry consistent parent/position values. Written exactly as
    /// given: no gesture made it, so no D6 bold (`commit_unattended`).
    pub fn insert_tree(&mut self, recs: Vec<NodeRec>) -> Result<Delta, String> {
        self.begin();
        for rec in recs {
            self.insert_new(rec);
        }
        self.commit_unattended()
    }

    /// REPLACE the entire outline (import). NOT undoable: history is cleared, mirroring
    /// the SwiftUI app's detached-undo import.
    ///
    /// EVERY node goes, not a walk from the roots: a node whose parent is missing, or a
    /// loop of nodes parenting each other (only reachable from corrupted or imported
    /// data), is reachable from no root, and a walk left it behind — alive, invisible, and
    /// still offered to the hub. That was the shape of bug #11's surviving islands.
    pub fn replace_all(&mut self, recs: Vec<NodeRec>) -> Result<Delta, String> {
        self.import(recs, Vec::new()).map(|(delta, _)| delta)
    }

    /// An import: REPLACE the outline with `recs` (see `replace_all`) and RESTORE
    /// `templates` — already in their stored form (`archive::to_records`) — in ONE
    /// transaction, so the two land together or not at all.
    ///
    /// Templates are only ever ADDED or UPDATED, never deleted: the file replaces the
    /// outline, but a template it does not carry is one made since it was written, and an
    /// import must not lose it. Each is upserted under its own id as a `template_changes`
    /// row of the same `ApplyPlan` a save writes, queued for the hub exactly when a save
    /// would be (`enqueues`), and stamped like a save — `now`, or one past the clock this
    /// device holds for that id (its row's, or a queued delete's) — because a restore is
    /// an explicit "this one" and must win. A template whose name and body already ARE the
    /// stored row is `unchanged`: nothing written, nothing queued, no fresh clock.
    pub fn import(
        &mut self,
        recs: Vec<NodeRec>,
        templates: Vec<promptflow_core::wire::WireTemplate>,
    ) -> Result<(Delta, crate::templates::TemplateImport), String> {
        // A device waiting for its first pull after a Join holds only what the user typed
        // since the wipe; an import here would mint a second copy of an outline the hub is
        // about to hand over, and the gate would push both (August link 5). Refused before
        // anything is read or written — the templates included.
        if self.sync_phase() == SyncPhase::JoinPending {
            return Err(JOINING.into());
        }
        let (restore, counts) = self.plan_template_restore(templates)?;
        self.begin();
        let all: Vec<Uuid> = self.nodes.keys().copied().collect();
        for id in all {
            self.touch(id);
            self.drop_node(id);
        }
        for rec in recs {
            self.insert_new(rec);
        }
        let enqueue = self.enqueues();
        let delta = self.commit_plan(None, Vec::new(), restore, enqueue)?;
        self.clear_history();
        Ok((delta, counts))
    }

    /// The template rows an import writes (see `import`), and what it does with each.
    fn plan_template_restore(
        &self,
        templates: Vec<promptflow_core::wire::WireTemplate>,
    ) -> Result<(Vec<(String, persist::TemplateWrite)>, crate::templates::TemplateImport), String>
    {
        use promptflow_core::wire::WireTemplate;
        let mut counts = crate::templates::TemplateImport::default();
        if templates.is_empty() {
            return Ok((Vec::new(), counts));
        }
        let now = now_ms();
        let deleted = persist::template_pending_deletes(&self.db)?;
        let mut writes = Vec::new();
        for t in templates {
            let row = match crate::templates::get_wire(&self.db, &t.id)? {
                Some(cur) if cur.name == t.name && cur.body == t.body => {
                    counts.unchanged += 1;
                    continue;
                }
                // The stored row's birth stands (a client adopts the hub's `createdAt`).
                Some(cur) => WireTemplate {
                    name: t.name,
                    body: t.body,
                    updated_at: now.max(cur.updated_at + 1),
                    ..cur
                },
                // Not here: restored under the file's id and birth. A delete of it still
                // queued is this device's tombstone, and the restore must out-clock it too.
                None => {
                    let at = deleted.get(&t.id).map_or(now, |d| now.max(d.deleted_at + 1));
                    WireTemplate {
                        created_at: t.created_at.min(at),
                        updated_at: at,
                        ..t
                    }
                }
            };
            counts.imported += 1;
            writes.push((row.id.clone(), persist::TemplateWrite::Put(row)));
        }
        Ok((writes, counts))
    }

    /// Archive-and-delete: remove the given roots (whole subtrees) in one NON-undoable
    /// step (the caller has already written the archive file). The auto-archive sweep runs
    /// it with no gesture behind it, so it commits unattended (no D6 bold — a delete newly
    /// tracks nobody anyway).
    pub fn delete_archived(&mut self, roots: &[Uuid]) -> Result<Delta, String> {
        self.begin();
        for r in roots {
            if self.nodes.contains_key(r) {
                self.delete_subtree(*r);
            }
        }
        let delta = self.commit_unattended()?;
        // A post-archive undo must not resurrect nodes that now live only on disk.
        self.clear_history();
        Ok(delta)
    }

    // MARK: Sync (see `sync.rs` for the loop that drives all of this)

    pub fn sync_enabled(&self) -> bool {
        self.sync.enabled
    }

    /// Re-read every `sync.*` setting the phase depends on.
    fn refresh_sync(&mut self) {
        use crate::sync::{
            ATTENTION_KEY, BOOTSTRAPPED_KEY, ENABLED_KEY, EPOCH_KEY, HUB_ID_KEY, MODE_KEY,
            FIELD_SET_KEY, RESTORE_GEN_KEY, SEEDED_KEY,
        };
        let get = |k: &str| self.get_setting(k).filter(|v| !v.is_empty());
        self.sync = SyncState {
            enabled: get(ENABLED_KEY).as_deref() == Some("1"),
            mode: get(MODE_KEY).as_deref().and_then(SyncMode::from_raw),
            seeded: get(SEEDED_KEY).as_deref() == Some("1"),
            bootstrapped: get(BOOTSTRAPPED_KEY).as_deref() == Some("1"),
            epoch: get(EPOCH_KEY).and_then(|v| v.parse().ok()).unwrap_or(0),
            hub_id: get(HUB_ID_KEY),
            restore_gen: get(RESTORE_GEN_KEY).and_then(|v| v.parse().ok()).unwrap_or(0),
            field_set: get(FIELD_SET_KEY).and_then(|v| v.parse().ok()).unwrap_or(0),
            attention: get(ATTENTION_KEY),
        };
    }

    /// One-time fixes to sync settings an older build could leave, run at open:
    /// - `sync.enabled=1` with no mode — the pre-4.2 "legacy" shape, a phase that no longer
    ///   exists — becomes plain Unconfigured (`enabled=0`). Left as it was, every Save in
    ///   the panel re-sent `enabled: true` and was refused after it had already written.
    /// - a stop recorded because a hub's answer named NO identity: since then that is a
    ///   failure of one cycle, never a stop, so the mark is dropped and the next answer
    ///   decides (a matching id simply syncs; a different one stops it again).
    fn migrate_sync_settings(&mut self) -> Result<(), String> {
        use crate::sync::{ATTENTION_KEY, ENABLED_KEY};
        if self.sync.enabled && self.sync.mode.is_none() {
            persist::write_settings(&mut self.db, &[(ENABLED_KEY.into(), "0".into())], &[])?;
        }
        if self
            .sync
            .attention
            .as_deref()
            .is_some_and(|a| a.starts_with(crate::sync::LEGACY_UNNAMED_HUB_REASON))
        {
            persist::write_settings(&mut self.db, &[], &[ATTENTION_KEY])?;
        }
        self.refresh_sync();
        Ok(())
    }

    /// The restore generation of the hub this store seeded or joined, as last seen.
    pub fn sync_restore_gen(&self) -> i64 {
        self.sync.restore_gen
    }

    /// The field set this store's copy of the outline is whole under (`sync::FIELD_SET_KEY`); 0
    /// when none was ever recorded, i.e. a build from before the key.
    pub fn sync_field_set(&self) -> u32 {
        self.sync.field_set
    }

    pub fn sync_mode(&self) -> Option<SyncMode> {
        self.sync.mode
    }

    /// Where this store stands — see `SyncPhase`. `enabled` is NOT part of it: a
    /// configured device switched off keeps its phase and picks up where it left off.
    pub fn sync_phase(&self) -> SyncPhase {
        match self.sync.mode {
            None => SyncPhase::Unconfigured,
            Some(_) if self.sync.attention.is_some() => SyncPhase::NeedsAttention,
            Some(SyncMode::Seed) if self.sync.seeded => SyncPhase::Seeded,
            Some(SyncMode::Seed) => SyncPhase::SeedPending,
            Some(SyncMode::Join) if self.sync.bootstrapped => SyncPhase::Joined,
            Some(SyncMode::Join) => SyncPhase::JoinPending,
        }
    }

    /// Bumped by every change of configuration — Seed, Join, Leave, a switch on or off.
    /// A sync cycle captures it with its cursor and abandons itself at its next lock if it
    /// moved, so nothing it fetched for the OLD configuration lands in the new one.
    pub fn sync_epoch(&self) -> i64 {
        self.sync.epoch
    }

    /// The identity of the hub this store seeded or joined (`hubId`), once it has.
    pub fn sync_hub_id(&self) -> Option<&str> {
        self.sync.hub_id.as_deref()
    }

    /// Why this store stopped syncing, in NeedsAttention.
    pub fn sync_attention(&self) -> Option<&str> {
        self.sync.attention.as_deref()
    }

    /// The ONLY way to obtain a `PushPermit`, and `sync::push` cannot run without one:
    /// switched on, and Seeded or Joined. A device whose seed has not run, whose first
    /// pull after a Join has not landed, or whose hub is not the one it knew, never pushes.
    pub fn may_push(&self) -> Option<PushPermit> {
        (self.sync.enabled && matches!(self.sync_phase(), SyncPhase::Seeded | SyncPhase::Joined))
            .then_some(PushPermit(()))
    }

    /// Whether switching sync back on re-offers the whole store. Only once its first
    /// exchange with the hub is done: a pending seed enqueues everything itself, and a
    /// pending join must offer nothing but what the user typed since the wipe.
    fn may_offer(&self) -> bool {
        matches!(self.sync_phase(), SyncPhase::Seeded | SyncPhase::Joined)
    }

    /// Whether a commit queues its changes. Any configured device that is switched on —
    /// and a JoinPending device ALWAYS, switched on or off: its store was just wiped, so
    /// every row in it is the user's own work since, and the push gate holds the queue
    /// until the bootstrap has landed. (Switched off and not queueing, those edits would
    /// exist nowhere but here, and JoinPending never re-offers.)
    fn enqueues(&self) -> bool {
        (self.sync.enabled && self.sync.mode.is_some())
            || self.sync_phase() == SyncPhase::JoinPending
    }

    /// Turn sync on or off for a configured store. Bumps the epoch, so a cycle in flight
    /// across the switch is abandoned rather than pushing after it was turned off.
    ///
    /// Turning it ON in Seeded or Joined re-queues every live node and every template, in
    /// the same transaction. While it was off nothing was queued, so an afternoon of edits
    /// exists nowhere but here — and the outbox, being a queue of pending work rather than
    /// a log, cannot say what was missed. Re-offering is idempotent by construction (the
    /// hub writes nothing where a merged result equals what it holds). DELETES made while
    /// it was off are what a queue of what exists cannot express, which is why they were
    /// journalled as they happened (`journal_deletes`) and are already waiting.
    ///
    /// A store with no mode cannot be switched on: it has to Seed or Join first — the
    /// "legacy" enabled-with-no-mode phase is gone from production.
    pub fn set_sync_enabled(&mut self, on: bool) -> Result<(), String> {
        use crate::sync::{ENABLED_KEY, EPOCH_KEY};
        if on && self.sync.mode.is_none() {
            return Err("sync has no mode on this device yet — seed the hub or join it first".into());
        }
        if on == self.sync.enabled {
            return Ok(());
        }
        let templates = if on && self.may_offer() {
            Some(crate::templates::load_wire(&self.db)?)
        } else {
            None
        };
        let mut plan = persist::ApplyPlan::local(Vec::new(), false, false);
        plan.settings = vec![
            (ENABLED_KEY.into(), if on { "1" } else { "0" }.into()),
            (EPOCH_KEY.into(), (self.sync.epoch + 1).to_string()),
        ];
        plan.reoffer = templates.map(|templates| persist::Reoffer {
            nodes: &self.nodes,
            templates,
        });
        persist::apply_plan(&mut self.db, plan)?;
        self.refresh_sync();
        Ok(())
    }

    /// Move between phases — Seed, Join or Leave — if, and only if, the store is still in
    /// the phase the caller saw (`expected`); otherwise "changed in another window".
    /// That compare-and-set is what stops a Settings window left open on a stale phase
    /// from acting on it (a stale "Join" over a store another window just seeded would
    /// wipe it). Every transition bumps the epoch. Nothing here touches the network:
    /// Seed and Join each have a preflight in `sync.rs`, and the hub is weighed again by
    /// the first cycle.
    ///
    /// - **Seed** (desktop only), from Unconfigured: `sync.mode=seed`, switched on.
    ///   Queues nothing — the first cycle checks the hub is empty and current, and then
    ///   `seed_for_hub` queues everything in one transaction. Refused until the focus
    ///   pane's order has been migrated (a window does that when it loads), so the Mac's
    ///   pane order cannot be skipped.
    /// - **Join**, from Unconfigured: BACKUP FIRST — the whole outline and every template
    ///   to `<backup_dir>/pre-join-<ts>.json`, and nothing is touched if that fails — then
    ///   the store is wiped in ONE transaction (see `persist::wipe_for_join`), never
    ///   through `commit`, which would queue every node as a junk tombstone (the URL is
    ///   already set). Not undoable; the delta deletes every removed id.
    /// - **Leave**, from any phase: back to Unconfigured. Clears the mode, the seed and
    ///   bootstrap marks, the cursor and the recorded hub; keeps the outline and the
    ///   outbox journal; switches off.
    pub fn configure_sync(
        &mut self,
        expected: SyncPhase,
        to: SyncTarget<'_>,
    ) -> Result<Configured, String> {
        use crate::sync::{
            ATTENTION_KEY, BOOTSTRAPPED_KEY, CURSOR_KEY, DEVICE_KEY, ENABLED_KEY, EPOCH_KEY,
            FIELD_SET_KEY, HUB_ID_KEY, MODE_KEY, RESTORE_GEN_KEY, SEEDED_KEY,
        };
        let phase = self.sync_phase();
        if phase != expected {
            return Err(CHANGED_ELSEWHERE.into());
        }
        let epoch = (self.sync.epoch + 1).to_string();
        let set = |pairs: &[(&str, &str)]| -> Vec<(String, String)> {
            pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
        };
        match to {
            SyncTarget::Leave => {
                persist::write_settings(
                    &mut self.db,
                    &set(&[(ENABLED_KEY, "0"), (EPOCH_KEY, &epoch)]),
                    &[
                        MODE_KEY,
                        SEEDED_KEY,
                        BOOTSTRAPPED_KEY,
                        CURSOR_KEY,
                        HUB_ID_KEY,
                        RESTORE_GEN_KEY,
                        FIELD_SET_KEY,
                        ATTENTION_KEY,
                    ],
                )?;
                self.refresh_sync();
                Ok(Configured::default())
            }
            SyncTarget::Seed => {
                if cfg!(mobile) {
                    return Err("only the Mac seeds the hub".into());
                }
                if phase != SyncPhase::Unconfigured {
                    return Err(ALREADY_CONFIGURED.into());
                }
                self.require_url()?;
                if self.get_setting(FOCUS_ORDER_MIGRATED).is_none() {
                    return Err(
                        "open a window first so the focus pane's order is carried over, then seed"
                            .into(),
                    );
                }
                persist::write_settings(
                    &mut self.db,
                    &set(&[(MODE_KEY, SyncMode::Seed.raw()), (ENABLED_KEY, "1"), (EPOCH_KEY, &epoch)]),
                    &[SEEDED_KEY, BOOTSTRAPPED_KEY, HUB_ID_KEY, RESTORE_GEN_KEY, FIELD_SET_KEY, ATTENTION_KEY],
                )?;
                self.refresh_sync();
                Ok(Configured::default())
            }
            SyncTarget::Join {
                backup_dir,
                hub_id,
                restore_gen,
                url,
            } => {
                if phase != SyncPhase::Unconfigured {
                    return Err(ALREADY_CONFIGURED.into());
                }
                self.require_url()?;
                // The preflight weighed the hub at `url`; another window may have saved a
                // different server since. Then that hub was never weighed: refuse.
                let stored = self.get_setting(crate::sync::URL_KEY).unwrap_or_default();
                if normalized_url(&stored) != normalized_url(&url) {
                    return Err(SERVER_CHANGED.into());
                }
                // BACKUP FIRST, and abort if it cannot be written: nothing below can be
                // undone, and this file is the only copy of what is about to go.
                let doc = crate::archive::whole_store_document(
                    self,
                    &self.backup_roots(),
                    &HashSet::new(),
                )?;
                let backup = crate::archive::write_pre_join(backup_dir, &doc)?;
                let device = Uuid::new_v4().to_string();
                let retired = self.retired_with_current();
                persist::wipe_for_join(
                    &mut self.db,
                    &set(&[
                        (MODE_KEY, SyncMode::Join.raw()),
                        (ENABLED_KEY, "1"),
                        (DEVICE_KEY, &device),
                        // Not `sync.*`, so the wipe keeps it either way.
                        (crate::sync::RETIRED_KEY, &retired),
                        (EPOCH_KEY, &epoch),
                        // The hub the preflight weighed: the bootstrap accepts no other.
                        (HUB_ID_KEY, &hub_id),
                        (RESTORE_GEN_KEY, &restore_gen.to_string()),
                        // The joiner adopts the hub's templates and the hub's pane order;
                        // neither one-time local step may run over them afterwards.
                        (crate::templates::SEEDED_KEY, "1"),
                        (FOCUS_ORDER_MIGRATED, "1"),
                    ]),
                )?;
                let mut removed: Vec<Uuid> = self.nodes.keys().copied().collect();
                removed.sort();
                self.nodes.clear();
                self.children.clear();
                self.clear_history();
                if !removed.is_empty() {
                    self.rev += 1;
                }
                self.refresh_sync();
                Ok(Configured {
                    delta: Some(Delta {
                        rev: self.rev,
                        origin: "sync-join".into(),
                        ops: removed.into_iter().map(|id| DeltaOp::Delete { id }).collect(),
                        can_undo: false,
                        can_redo: false,
                    }),
                    backup: Some(backup),
                })
            }
        }
    }

    /// Save the server URL and the Access client id. The URL cannot change while a mode
    /// is set: a device seeded or joined to one hub and pointed at another would merge one
    /// world into the other (a test hub's nodes into the real store, then back out to
    /// production). Leave sync first. (A changed URL that slips past this still meets the
    /// hub identity check.)
    pub fn set_server(&mut self, url: &str, access_client_id: &str) -> Result<(), String> {
        let stored = self.get_setting(crate::sync::URL_KEY).unwrap_or_default();
        if self.sync.mode.is_some() && url.trim() != stored.trim() {
            return Err("leave sync first to point this device at a different server".into());
        }
        persist::write_settings(
            &mut self.db,
            &[
                (crate::sync::URL_KEY.to_string(), url.trim().to_string()),
                (crate::sync::CLIENT_ID_KEY.to_string(), access_client_id.trim().to_string()),
            ],
            &[],
        )?;
        self.refresh_sync();
        Ok(())
    }

    fn require_url(&self) -> Result<(), String> {
        if self
            .get_setting(crate::sync::URL_KEY)
            .is_some_and(|u| !u.trim().is_empty())
        {
            Ok(())
        } else {
            Err("set the server URL first".into())
        }
    }

    /// The roots a full backup walks: every real root, then — for anything no root
    /// reaches (an orphan whose parent is gone, a loop of nodes parenting each other) —
    /// its topmost unreached ancestor, so the backup holds EVERY node, as the wipe after it
    /// deletes every node.
    fn backup_roots(&self) -> Vec<Uuid> {
        let mut roots = self.roots();
        let mut reached: HashSet<Uuid> = HashSet::new();
        for r in &roots {
            reached.extend(self.descendants(*r));
        }
        let mut rest: Vec<Uuid> = self
            .nodes
            .keys()
            .copied()
            .filter(|id| !reached.contains(id))
            .collect();
        rest.sort();
        for id in rest {
            if reached.contains(&id) {
                continue;
            }
            let mut top = id;
            let mut seen = HashSet::from([id]);
            while let Some(p) = self.nodes.get(&top).and_then(|n| n.parent) {
                if !self.nodes.contains_key(&p) || reached.contains(&p) || !seen.insert(p) {
                    break;
                }
                top = p;
            }
            roots.push(top);
            reached.extend(self.descendants(top));
        }
        roots
    }

    /// The seed step, under the lock, once the cycle has seen the hub is empty and current.
    /// Re-checks the phase is still SeedPending at the epoch the cycle began with (`None`
    /// = abandon the cycle), then in ONE transaction: purge BOTH outboxes (a delete journal
    /// against a fresh hub names nothing it holds, and on Ryan's store it is 2,306 rows
    /// that would arrive as pre-emptive tombstones), delete the stale cursor, re-mint the
    /// device id (a copied or restored store must not share one), record the hub's
    /// identity, queue every live node parents-first and every template, and mark it done.
    pub fn seed_for_hub(
        &mut self,
        epoch: i64,
        hub_id: &str,
        restore_gen: i64,
    ) -> Result<Option<usize>, String> {
        use crate::sync::{CURSOR_KEY, DEVICE_KEY, FIELD_SET_KEY, HUB_ID_KEY, RESTORE_GEN_KEY, SEEDED_KEY};
        if self.sync_phase() != SyncPhase::SeedPending || self.sync.epoch != epoch {
            return Ok(None);
        }
        let templates = crate::templates::load_wire(&self.db)?;
        let settings = vec![
            (crate::sync::RETIRED_KEY.to_string(), self.retired_with_current()),
            (DEVICE_KEY.to_string(), Uuid::new_v4().to_string()),
            (HUB_ID_KEY.to_string(), hub_id.to_string()),
            (RESTORE_GEN_KEY.to_string(), restore_gen.to_string()),
            // This store IS the outline: there is no older pull to make whole.
            (FIELD_SET_KEY.to_string(), promptflow_core::wire::FIELD_SET.to_string()),
            (SEEDED_KEY.to_string(), "1".to_string()),
        ];
        persist::seed_for_hub(&mut self.db, &self.nodes, &templates, &settings, &[CURSOR_KEY])?;
        self.refresh_sync();
        Ok(Some(self.nodes.len()))
    }

    /// A joiner's first pull: the hub's snapshot, merged (nodes parents-first, and
    /// templates) with the ordinary client merge, and in the SAME transaction the cursor
    /// it is current as of, the hub's identity and the bootstrapped mark. Re-checks
    /// JoinPending at the cycle's epoch (`None` = abandon). A snapshot that does not say
    /// which hub it came from is refused: there would be nothing to recognise a reset by.
    /// The delta's origin is `sync-bootstrap`, so a window can tell the joined outline
    /// arriving from an ordinary pull.
    pub fn apply_bootstrap(
        &mut self,
        epoch: i64,
        snap: &promptflow_core::wire::SnapshotResponse,
    ) -> Result<Option<Delta>, String> {
        use crate::sync::{BOOTSTRAPPED_KEY, FIELD_SET_KEY, HUB_ID_KEY, RESTORE_GEN_KEY};
        use promptflow_core::wire::{TemplateOp, WireOp};
        if self.sync_phase() != SyncPhase::JoinPending || self.sync.epoch != epoch {
            return Ok(None);
        }
        let Some(hub_id) = snap.hub_id.as_deref().filter(|h| !h.is_empty()) else {
            return Err("the hub's snapshot does not say which hub it is — redeploy the hub".into());
        };
        // The Join was weighed against one hub (`configure_sync` recorded it); a snapshot
        // from any other — a reset between the preflight and this first pull — is not the
        // outline the user agreed to adopt.
        if self.sync.hub_id.as_deref().is_some_and(|h| h != hub_id) {
            return Err(crate::sync::HUB_CHANGED_WHILE_JOINING.into());
        }
        let ops: Vec<WireOp> = snap.nodes.iter().cloned().map(WireOp::upsert).collect();
        let template_ops: Vec<TemplateOp> = snap
            .templates
            .iter()
            .cloned()
            .map(|template| TemplateOp::Upsert { template })
            .collect();
        let mut delta = self.apply_remote_inner(
            &ops,
            &template_ops,
            Some(snap.latest_seq),
            &[],
            &[],
            false,
            vec![
                (HUB_ID_KEY.to_string(), hub_id.to_string()),
                (RESTORE_GEN_KEY.to_string(), snap.restore_gen.unwrap_or(0).to_string()),
                (BOOTSTRAPPED_KEY.to_string(), "1".to_string()),
                // Pulled whole by this build (a Join refuses a hub older than it).
                (FIELD_SET_KEY.to_string(), promptflow_core::wire::FIELD_SET.to_string()),
                // D8.15: the joined outline arrives FOLDED (only the roots show) — marked in
                // this same transaction, so a window that missed the bootstrap delta (a
                // rev-gap reload, a webview suspended through it, a kill right after the
                // commit) still folds it when it next loads.
                (JOIN_FOLD_KEY.to_string(), "1".to_string()),
            ],
            &Accepted::default(),
        )?;
        self.refresh_sync();
        self.join_fold_rev = Some(delta.rev);
        delta.origin = "sync-bootstrap".into();
        Ok(Some(delta))
    }

    /// Ask the join fold (D8.15) from where a window's mirror stands — see `join_fold_answer`.
    /// The bootstrap delta folds every window that receives it; this is for the ones that did
    /// not, asked when a window loads, after every reload of its mirror and on every
    /// `sync://config`. The durable mark goes once it has done its job.
    pub fn take_join_fold(&mut self, ask: FoldAsk) -> Result<FoldAnswer, String> {
        let pending = self.get_setting(JOIN_FOLD_KEY).as_deref() == Some("1");
        let (answer, spent) = join_fold_answer(self.join_fold_rev, pending, ask);
        if spent && pending {
            persist::write_settings(&mut self.db, &[], &[JOIN_FOLD_KEY])?;
        }
        Ok(answer)
    }

    /// Stop: the hub answering is not the one this store seeded or joined. Recorded (so
    /// the next launch stops too) unless the configuration moved since the cycle began —
    /// `false` then, and the cycle is abandoned instead.
    pub fn mark_needs_attention(&mut self, epoch: i64, reason: &str) -> Result<bool, String> {
        if self.sync.epoch != epoch || self.sync.mode.is_none() {
            return Ok(false);
        }
        persist::write_settings(
            &mut self.db,
            &[(crate::sync::ATTENTION_KEY.to_string(), reason.to_string())],
            &[],
        )?;
        self.refresh_sync();
        Ok(true)
    }

    /// Whether this launch may write the welcome outline (see `welcome_seed_allowed`).
    pub fn welcome_seed_allowed_here(&self) -> bool {
        welcome_seed_allowed(
            self.is_empty(),
            self.sync.mode,
            self.get_setting(crate::sync::URL_KEY).as_deref(),
            cfg!(mobile),
        )
    }

    /// Whether this launch may run the dev seeds (see `dev_seed_allowed`).
    pub fn dev_seed_allowed_here(&self) -> bool {
        dev_seed_allowed(self.sync.mode, self.get_setting(crate::sync::URL_KEY).as_deref())
    }

    /// Whether the auto-archive sweep may run (see `auto_archive_allowed`).
    pub fn auto_archive_allowed_here(&self) -> bool {
        auto_archive_allowed(self.get_setting("autoArchive").as_deref(), self.sync.mode)
    }

    /// Whether pairing may join without asking (§4.3 step 6): no node at all, and every
    /// template still the shipped default at its fixed clock — a first run. Anything else is
    /// the user's (Ryan's real iPad holds the ~11k-node demo outline), so the Join asks first.
    pub fn trivial_for_pairing(&self) -> Result<bool, String> {
        Ok(self.node_count() == 0
            && self
                .templates_wire()?
                .iter()
                .all(|t| t.updated_at == promptflow_core::template::DEFAULT_TEMPLATE_CLOCK))
    }

    /// A same-hub pairing code on a joined (or joining) device: the server line is written
    /// back AS STORED (attack-security m13 — `set_server` compares trimmed text, and the
    /// route already compared normalized URLs) with the code's Access id, and — when the
    /// keychain had lost its bearer, which is what a device restored from another one's
    /// backup looks like — a FRESH device id in the same transaction (attack-security M1):
    /// the hub never sends a device its own id's ops, so two devices sharing one would never
    /// see each other's edits. The cursor, both outboxes and the marks stay; the old id is
    /// NOT retired (it is still alive on the original device).
    pub fn refresh_pairing(&mut self, stored_url: &str, access_client_id: &str, remint: bool) -> Result<(), String> {
        let mut set = vec![
            (crate::sync::URL_KEY.to_string(), stored_url.trim().to_string()),
            (crate::sync::CLIENT_ID_KEY.to_string(), access_client_id.trim().to_string()),
        ];
        if remint {
            set.push((crate::sync::DEVICE_KEY.to_string(), Uuid::new_v4().to_string()));
        }
        persist::write_settings(&mut self.db, &set, &[])?;
        self.refresh_sync();
        Ok(())
    }

    /// This store's device id, minted once and never regenerated. Echo exclusion on the
    /// hub is keyed on it: a device that re-minted its id on every launch would pull
    /// back every op it had just pushed.
    pub fn device_id(&mut self) -> Result<String, String> {
        if let Some(id) = self.get_setting(crate::sync::DEVICE_KEY) {
            if !id.is_empty() {
                return Ok(id);
            }
        }
        let id = Uuid::new_v4().to_string();
        self.set_setting(crate::sync::DEVICE_KEY, &id)?;
        Ok(id)
    }

    /// The ids this device used before a Seed or a Join re-minted its own, not yet told to
    /// the hub (`crate::sync::RETIRED_KEY`, sent as the report's `replaces`).
    pub fn retired_device_ids(&self) -> Vec<String> {
        self.get_setting(crate::sync::RETIRED_KEY)
            .map(|v| {
                v.split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The retired list with the CURRENT id added — what a re-mint records in the same
    /// transaction as the new id, so the hub can retire the old row (and the deletes it
    /// may still show held) once the new id reports. Capped at the report's limit.
    fn retired_with_current(&self) -> String {
        let mut ids = self.retired_device_ids();
        if let Some(cur) = self
            .get_setting(crate::sync::DEVICE_KEY)
            .filter(|c| !c.is_empty())
        {
            if !ids.contains(&cur) {
                ids.push(cur);
            }
        }
        let max = promptflow_core::wire::DeviceReport::REPLACES_MAX;
        if ids.len() > max {
            ids.drain(..ids.len() - max);
        }
        ids.join(",")
    }

    /// The hub has heard `told` (a request carrying them as `replaces` was answered):
    /// forget them. Ids retired since stay.
    pub fn forget_retired(&mut self, told: &[String]) -> Result<(), String> {
        let left: Vec<String> = self
            .retired_device_ids()
            .into_iter()
            .filter(|id| !told.contains(id))
            .collect();
        if left.is_empty() {
            persist::write_settings(&mut self.db, &[], &[crate::sync::RETIRED_KEY])
        } else {
            persist::write_settings(
                &mut self.db,
                &[(crate::sync::RETIRED_KEY.to_string(), left.join(","))],
                &[],
            )
        }
    }

    /// `None` = never synced. The distinction matters: it is what tells a first
    /// configuration (seed the outbox from the whole store) from an ordinary one.
    pub fn sync_cursor(&self) -> Option<i64> {
        self.get_setting(crate::sync::CURSOR_KEY)
            .and_then(|v| v.parse().ok())
    }

    /// Queue every live node. One transaction; not undoable and not a delta — nothing
    /// about the outline changes, only what the hub is owed.
    pub fn enqueue_all_live(&mut self) -> Result<usize, String> {
        let nodes = std::mem::take(&mut self.nodes);
        let out = persist::enqueue_all_live(&mut self.db, &nodes);
        self.nodes = nodes;
        out
    }

    pub fn outbox_batch(&self, limit: usize) -> Result<Vec<persist::OutboxRow>, String> {
        persist::outbox_batch(&self.db, limit)
    }

    pub fn outbox_pending_ids(&self) -> Result<std::collections::HashSet<Uuid>, String> {
        persist::outbox_pending_ids(&self.db)
    }

    pub fn outbox_count(&self) -> i64 {
        persist::outbox_count(&self.db)
    }

    pub fn outbox_delete_count(&self) -> i64 {
        persist::outbox_delete_count(&self.db)
    }

    /// Queue every template (the template half of `enqueue_all_live`).
    pub fn enqueue_all_templates(&mut self) -> Result<usize, String> {
        let all = crate::templates::load_wire(&self.db)?;
        persist::enqueue_all_templates(&mut self.db, &all)
    }

    pub fn template_outbox_batch(
        &self,
        limit: usize,
    ) -> Result<Vec<persist::TemplateOutboxRow>, String> {
        persist::template_outbox_batch(&self.db, limit)
    }

    pub fn template_outbox_count(&self) -> i64 {
        persist::template_outbox_count(&self.db)
    }

    /// Send refused template rows to the back of the queue (see
    /// `persist::rotate_template_rows`).
    pub fn rotate_template_rows(&mut self, rows: &[(String, i64)]) -> Result<(), String> {
        if rows.is_empty() {
            return Ok(());
        }
        persist::rotate_template_rows(&mut self.db, rows)
    }

    /// Everything owed to the hub, both record types — what the panel's "N waiting to
    /// send" counts, so rows stuck behind a hub that cannot take them are visible.
    pub fn pending_count(&self) -> i64 {
        self.outbox_count() + self.template_outbox_count()
    }

    /// Merge ops that came from the hub — a pull's `ops`, or a push response's
    /// `current` repairs, which take exactly the same path.
    ///
    /// Three things make this different from every other mutation here:
    ///
    /// 1. It NEVER pushes an undo entry. A remote change is not something the user did,
    ///    and ⌘Z must not walk backwards through another device's edits.
    /// 2. It DROPS local undo and redo entries touching any node it changed. Entries are
    ///    whole node IMAGES, so undoing across a remote change would revert fields the
    ///    local edit never touched — and then propagate the reversion as a fresh edit.
    /// 3. It never queues anything: echoing the hub's own ops back to it is the
    ///    definition of a sync loop.
    ///
    /// The cursor and the outbox clears ride the SAME SQLite transaction as the node
    /// writes. A crash between applying ops and advancing the cursor replays them, which
    /// merges idempotently; a crash the other way round would skip them forever.
    pub fn apply_remote(
        &mut self,
        ops: &[promptflow_core::wire::WireOp],
        cursor: Option<i64>,
        clear_outbox: &[(Uuid, i64)],
    ) -> Result<Delta, String> {
        self.apply_remote_with_templates(ops, &[], cursor, clear_outbox, &[])
    }

    /// `apply_remote`, with the template half: pulled template ops (or a push response's
    /// template `current`s) merge with `Side::Client` against this device's templates —
    /// its pending template deletes read as tombstones — and land in the SAME transaction
    /// as the node changes, the cursor and both outboxes' clears. Nothing is queued and
    /// nothing becomes an undo step, exactly as for nodes. A template that fails core's
    /// `check` (an unsafe id, a body over the limit) is skipped: it is one this device
    /// would refuse to save, and its id may reach a menu item id.
    pub fn apply_remote_with_templates(
        &mut self,
        ops: &[promptflow_core::wire::WireOp],
        template_ops: &[promptflow_core::wire::TemplateOp],
        cursor: Option<i64>,
        clear_outbox: &[(Uuid, i64)],
        clear_template_outbox: &[(String, i64)],
    ) -> Result<Delta, String> {
        self.apply_remote_inner(
            ops,
            template_ops,
            cursor,
            clear_outbox,
            clear_template_outbox,
            false,
            Vec::new(),
            &Accepted::default(),
        )
    }

    /// A push's answer: its `current` repairs merged exactly as a pull is, the rows it
    /// answered cleared, and — what only an answer can say — the versions of this device's
    /// own edits the hub TOOK (`accepted`), recorded on their edit marks before anything
    /// else in the same transaction (see `persist::EditMark`).
    pub fn apply_push_answer(
        &mut self,
        repairs: &[promptflow_core::wire::WireOp],
        template_repairs: &[promptflow_core::wire::TemplateOp],
        clear_outbox: &[(Uuid, i64)],
        clear_template_outbox: &[(String, i64)],
        accepted: &Accepted,
    ) -> Result<Delta, String> {
        self.apply_remote_inner(
            repairs,
            template_repairs,
            None,
            clear_outbox,
            clear_template_outbox,
            false,
            Vec::new(),
            accepted,
        )
    }

    /// The 410 path: merge a `/v1/snapshot` (nodes and templates) and RE-OFFER this
    /// device's whole world — every live node, every template — in ONE transaction with
    /// the snapshot's cursor. The hub that lost its database holds none of what it had
    /// acknowledged from here, and the outboxes are empty by construction, so the re-offer
    /// is the only way that work reaches it again. Committed separately from the cursor, a
    /// crash or a failed write between the two would leave a cursor the hub CAN serve, and
    /// nothing would ever re-offer. Together, a failure leaves nothing at all — no merge
    /// in memory, no cursor on disk — so the next cycle meets the same 410 and tries again,
    /// and there are no merge deltas a window could have missed.
    ///
    /// `restore_gen` is the snapshot's restore generation, recorded in the same transaction:
    /// a device that went through this path for a newly restored hub must not go through
    /// it again for the same restore.
    pub fn apply_snapshot(
        &mut self,
        ops: &[promptflow_core::wire::WireOp],
        template_ops: &[promptflow_core::wire::TemplateOp],
        cursor: i64,
        restore_gen: i64,
    ) -> Result<Delta, String> {
        let d = self.apply_remote_inner(
            ops,
            template_ops,
            Some(cursor),
            &[],
            &[],
            true,
            vec![(crate::sync::RESTORE_GEN_KEY.to_string(), restore_gen.to_string())],
            &Accepted::default(),
        )?;
        self.refresh_sync();
        Ok(d)
    }

    /// The hub's snapshot merged as a pull is, for the fields an older build dropped
    /// (`sync::reread_for_new_fields`): nothing re-offered, the cursor left where it is, and the
    /// field set recorded in the SAME transaction, so a failure leaves neither and the next cycle
    /// reads it again.
    pub fn apply_reread(
        &mut self,
        ops: &[promptflow_core::wire::WireOp],
        template_ops: &[promptflow_core::wire::TemplateOp],
        field_set: u32,
    ) -> Result<Delta, String> {
        let d = self.apply_remote_inner(
            ops,
            template_ops,
            None,
            &[],
            &[],
            false,
            vec![(crate::sync::FIELD_SET_KEY.to_string(), field_set.to_string())],
            &Accepted::default(),
        )?;
        self.refresh_sync();
        Ok(d)
    }

    /// The one remote apply. Beyond the merge it KEEPS what the merge replaced, for the
    /// conflicts list (D8), using the edit marks (`persist::EditMark`) — read up front with
    /// every other fallible read, updated as each op lands, and written with the merge, the
    /// cursor and the clears in ONE transaction:
    ///
    /// * **replaced** (the losing device): a version that REPLACES this device's own edit
    ///   the hub never took keeps that edit's text — whether it came by a pull or as the
    ///   `current` of this device's own losing push.
    /// * **overwritten** (the winning device): a version this device never saw, which its
    ///   own edit — pending or accepted, not yet settled — KEEPS out, keeps that version's
    ///   text: when the older edit reached the hub first it was accepted there, and only
    ///   the device whose newer edit is overwriting it ever sees it again.
    /// * **deleted**: a remote delete of a node holding this device's unaccepted edit.
    ///
    /// Text and note only (styles are not kept); a version whose text and note are the
    /// live ones records nothing.
    #[allow(clippy::too_many_arguments)]
    fn apply_remote_inner(
        &mut self,
        ops: &[promptflow_core::wire::WireOp],
        template_ops: &[promptflow_core::wire::TemplateOp],
        cursor: Option<i64>,
        clear_outbox: &[(Uuid, i64)],
        clear_template_outbox: &[(String, i64)],
        reoffer: bool,
        extra_settings: Vec<(String, String)>,
        accepted: &Accepted,
    ) -> Result<Delta, String> {
        use promptflow_core::merge::{merge_delete, merge_upsert, Side};
        use promptflow_core::wire::{apply_wire_to_rec, WireOp};

        // The edit marks, read with every other fallible read (below). What this push's
        // answer says the hub took is recorded FIRST: a repair that echoes this device's
        // own accepted version — a partial merge, its text with another device's move — is
        // then recognised as its own rather than kept as another device's edit (the
        // "typing through an accepted push" case).
        let (node_marks_before, template_marks_before) = persist::edit_marks(&self.db)?;
        let mut node_marks = node_marks_before.clone();
        let mut template_marks = template_marks_before.clone();
        for (id, clock) in &accepted.nodes {
            if let Some(m) = node_marks.get_mut(id) {
                m.accept(*clock, accepted.until_seq);
            }
        }
        for (id, clock) in &accepted.templates {
            if let Some(m) = template_marks.get_mut(id) {
                m.accept(*clock, accepted.until_seq);
            }
        }
        let mut conflicts: Vec<persist::ConflictRow> = Vec::new();

        // EVERY fallible read happens here, before the first change to `self.nodes`. The
        // node loop below edits memory as it goes; the only step after it that can fail is
        // the one write, whose failure path rolls memory back. A read failing in between
        // would return early with the node half applied in memory and nowhere on disk —
        // and a retry, comparing against that memory, would find nothing to write while
        // the cursor moved past it.
        let template_changes = self.merge_remote_templates(
            template_ops,
            clear_template_outbox,
            &mut template_marks,
            &mut conflicts,
            if reoffer { Some(i64::MAX) } else { cursor },
        )?;
        let reoffer_templates = if reoffer {
            let mut all: HashMap<String, promptflow_core::wire::WireTemplate> =
                crate::templates::load_wire(&self.db)?
                    .into_iter()
                    .map(|t| (t.id.clone(), t))
                    .collect();
            for (id, w) in &template_changes {
                match w {
                    persist::TemplateWrite::Put(t) => {
                        all.insert(id.clone(), t.clone());
                    }
                    persist::TemplateWrite::Delete { .. } => {
                        all.remove(id);
                    }
                }
            }
            let mut all: Vec<_> = all.into_values().collect();
            all.sort_by(|a, b| a.id.cmp(&b.id));
            Some(all)
        } else {
            None
        };

        // A cycle PULLS before it pushes, so the hub still believes anything we deleted
        // a moment ago is alive and will send it right back. The outbox is this client's
        // only tombstone record; read as such, the ordinary merge rule handles it —
        // an incoming edit older than our delete loses, a newer one resurrects, and a
        // just-deleted subtree does not flicker back into the outline for a poll cycle.
        //
        // EXCEPT a delete this very plan is clearing (its push was just answered, and its
        // row has not been re-queued since). Its answer is final: if the hub kept the node
        // — a newer edit, or an exact tie, which the hub's strict `>` loses — the `current`
        // that came back is the truth, and weighing it against the delete it already beat
        // would refuse a tie forever (resurrection is strictly-newer). The node would be
        // dead here, alive on the hub, and nothing queued to reconcile them.
        let mut pending_deletes = persist::pending_deletes(&self.db)?;
        for (id, guard) in clear_outbox {
            if pending_deletes.get(id).is_some_and(|p| p.queued_at <= *guard) {
                pending_deletes.remove(id);
            }
        }
        let pending_deletes: HashMap<Uuid, i64> = pending_deletes
            .into_iter()
            .map(|(id, p)| (id, p.deleted_at))
            .collect();

        // Parents before children. Tree validation repairs a node whose parent it cannot
        // find by moving it to the ROOT, so a batch that names a child first would flatten
        // a subtree the hub is perfectly happy with. The hub orders what it sends, but a
        // client that depends on that is one restored backup away from a shredded outline.
        let mut ops = ops.to_vec();
        promptflow_core::wire::order_parents_first(&mut ops);
        let ops = &ops[..];

        let mut order: Vec<Uuid> = Vec::new();
        let mut before: HashMap<Uuid, Option<NodeRec>> = HashMap::new();
        let touch = |id: Uuid,
                         nodes: &HashMap<Uuid, NodeRec>,
                         order: &mut Vec<Uuid>,
                         before: &mut HashMap<Uuid, Option<NodeRec>>| {
            if !before.contains_key(&id) {
                order.push(id);
                before.insert(id, nodes.get(&id).cloned());
            }
        };

        for op in ops {
            let id = op.node_id();
            match op {
                WireOp::Upsert { node } => {
                    // The merge borrows the tree immutably and returns owned values, so
                    // the borrow is over before anything is written — which is also what
                    // lets a repair inside this batch see the one before it.
                    let decision = {
                        let stored = local_state(&self.nodes, &pending_deletes, id);
                        let tree = StoreTree {
                            nodes: &self.nodes,
                            pending_deletes: &pending_deletes,
                        };
                        merge_upsert(node, &stored, &tree, Side::Client)
                    };
                    if let (Some(m), Some(live)) = (node_marks.get_mut(&id), self.nodes.get(&id)) {
                        capture_node_upsert(m, live, node, decision.write.as_ref(), &mut conflicts);
                    }
                    if let Some(w) = decision.write {
                        touch(id, &self.nodes, &mut order, &mut before);
                        let rec = apply_wire_to_rec(&w, self.nodes.get(&id));
                        self.put(rec);
                    }
                }
                WireOp::Delete { deleted_at, .. } => {
                    let decision = {
                        let stored = local_state(&self.nodes, &pending_deletes, id);
                        merge_delete(*deleted_at, &stored, Side::Client)
                    };
                    // A client keeps no tombstones of its own: the hub holds the
                    // authoritative one, and it cascades explicitly, so "gone from the
                    // map" is the whole of a local delete.
                    if decision.write_tombstone.is_some() && self.nodes.contains_key(&id) {
                        if let (Some(m), Some(live)) = (node_marks.get(&id), self.nodes.get(&id)) {
                            if m.unaccepted(live.updated_at) {
                                conflicts.push(persist::ConflictRow {
                                    record: "node",
                                    record_id: id.to_string(),
                                    cause: "deleted",
                                    lost_text: live.text.clone(),
                                    lost_note: live.note.clone(),
                                    lost_at: live.updated_at,
                                    won_text: None,
                                    won_at: Some(*deleted_at),
                                });
                            }
                        }
                        node_marks.remove(&id);
                        touch(id, &self.nodes, &mut order, &mut before);
                        self.drop_node(id);
                    }
                }
            }
        }

        let mut changes: Vec<Change> = Vec::new();
        for id in order {
            let b = before.get(&id).cloned().flatten();
            let a = self.nodes.get(&id).cloned();
            if b != a {
                changes.push(Change {
                    id,
                    before: b,
                    after: a,
                });
            }
        }

        // Settle what the pull has now passed (a snapshot settles everything: its log may
        // not be the one the accepted sequences came from), then let go of every mark with
        // nothing left to say — no accepted version pending, and no local edit still live.
        for m in node_marks.values_mut() {
            if reoffer {
                m.settle_all();
            } else if let Some(c) = cursor {
                m.settle(c);
            }
        }
        let nodes = &self.nodes;
        node_marks.retain(|id, m| {
            !m.accepted.is_empty()
                || m
                    .local_at
                    .is_some_and(|at| nodes.get(id).is_some_and(|l| l.updated_at == at))
        });
        let mut marks = mark_writes("node", &node_marks_before, &node_marks, |id| id.to_string());
        marks.extend(mark_writes("template", &template_marks_before, &template_marks, |id| {
            id.clone()
        }));
        let captured = !conflicts.is_empty();

        let plan = persist::ApplyPlan {
            changes: changes.iter().map(|c| (c.id, c.after.as_ref())).collect(),
            enqueue: false,
            // A remote delete is the hub talking; journalling it would echo it back.
            journal_deletes: false,
            settings: cursor
                .map(|c| (crate::sync::CURSOR_KEY.to_string(), c.to_string()))
                .into_iter()
                .chain(extra_settings)
                .collect(),
            clear_outbox: clear_outbox.to_vec(),
            template_changes,
            enqueue_templates: false,
            journal_template_deletes: false,
            clear_template_outbox: clear_template_outbox.to_vec(),
            reoffer: reoffer_templates.map(|templates| persist::Reoffer {
                nodes: &self.nodes,
                templates,
            }),
            mark_edits: false,
            content_edits: Vec::new(),
            template_edits: Vec::new(),
            marks,
            conflicts,
        };
        if let Err(e) = persist::apply_plan(&mut self.db, plan) {
            // Same discipline as `commit`: a failed write must leave NO trace in memory,
            // because nothing would ever tell the windows about it.
            let mut discard = Vec::new();
            for ch in &changes {
                self.apply_image(ch.id, ch.before.clone(), &mut discard);
            }
            return Err(e);
        }

        if captured {
            self.conflicts_rev += 1;
        }
        if !changes.is_empty() {
            let touched: HashSet<Uuid> = changes.iter().map(|c| c.id).collect();
            self.drop_history_touching(&touched);
            self.rev += 1;
        }
        Ok(Delta {
            rev: self.rev,
            origin: "sync".into(),
            ops: changes
                .into_iter()
                .map(|c| match c.after {
                    Some(node) => DeltaOp::Upsert { node },
                    None => DeltaOp::Delete { id: c.id },
                })
                .collect(),
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        })
    }

    /// The template half of a remote apply: which rows to write or drop. Reads only; the
    /// caller lands the result in its one plan. Ops apply in order against an overlay, so
    /// two ops on one template in a batch see each other. The node half's three capture
    /// rules apply over (name, body), against `marks`, which are then settled to `settle`
    /// (the cursor, or `i64::MAX` after a snapshot) and let go of when spent.
    fn merge_remote_templates(
        &self,
        ops: &[promptflow_core::wire::TemplateOp],
        clearing: &[(String, i64)],
        marks: &mut HashMap<String, persist::EditMark>,
        conflicts: &mut Vec<persist::ConflictRow>,
        settle: Option<i64>,
    ) -> Result<Vec<(String, persist::TemplateWrite)>, String> {
        let writes = self.merge_remote_template_ops(ops, clearing, marks, conflicts)?;
        if !marks.is_empty() {
            for m in marks.values_mut() {
                if let Some(c) = settle {
                    m.settle(c);
                }
            }
            let mut spent = Vec::new();
            for (id, m) in marks.iter() {
                if !m.accepted.is_empty() {
                    continue;
                }
                let live_at = match writes.iter().find(|(w, _)| w == id) {
                    Some((_, persist::TemplateWrite::Put(t))) => Some(t.updated_at),
                    Some((_, persist::TemplateWrite::Delete { .. })) => None,
                    None => crate::templates::get_wire(&self.db, id)?.map(|t| t.updated_at),
                };
                if m.local_at.is_none() || m.local_at != live_at {
                    spent.push(id.clone());
                }
            }
            for id in spent {
                marks.remove(&id);
            }
        }
        Ok(writes)
    }

    fn merge_remote_template_ops(
        &self,
        ops: &[promptflow_core::wire::TemplateOp],
        clearing: &[(String, i64)],
        marks: &mut HashMap<String, persist::EditMark>,
        conflicts: &mut Vec<persist::ConflictRow>,
    ) -> Result<Vec<(String, persist::TemplateWrite)>, String> {
        use promptflow_core::merge::{merge_template_delete, merge_template_upsert, Side, StoredTemplate};
        use promptflow_core::template::{check, is_safe_template_id};
        use promptflow_core::wire::{TemplateOp, WireTemplate};

        if ops.is_empty() {
            return Ok(Vec::new());
        }
        // This device's template tombstones, minus the ones this plan is acknowledging
        // (see the node half above: an answered delete is not a tombstone any more).
        let mut pending = persist::template_pending_deletes(&self.db)?;
        for (id, guard) in clearing {
            if pending.get(id).is_some_and(|p| p.queued_at <= *guard) {
                pending.remove(id);
            }
        }
        let mut overlay: HashMap<String, Option<WireTemplate>> = HashMap::new();
        let mut deleted: HashMap<String, i64> = HashMap::new();
        let mut order: Vec<String> = Vec::new();
        for op in ops {
            let Some(id) = op.template_id() else { continue }; // Unknown: names nothing
            let valid = match op {
                TemplateOp::Upsert { template } => check(template),
                _ if is_safe_template_id(id) => Ok(()),
                _ => Err(format!("unsafe template id {id:?}")),
            };
            if let Err(why) = valid {
                eprintln!("[sync] skipping a template from the hub: {why}");
                continue;
            }
            let row = match overlay.get(id) {
                Some(r) => r.clone(),
                None => crate::templates::get_wire(&self.db, id)?,
            };
            let stored = match (&row, pending.get(id)) {
                (Some(t), _) => StoredTemplate::Live(t.clone()),
                (None, Some(p)) => StoredTemplate::Tombstone { deleted_at: p.deleted_at },
                (None, None) => StoredTemplate::Missing,
            };
            let next = match op {
                TemplateOp::Upsert { template } => {
                    merge_template_upsert(template, &stored, Side::Client).write.map(Some)
                }
                TemplateOp::Delete { deleted_at, .. } => {
                    let m = merge_template_delete(*deleted_at, &stored, Side::Client);
                    (m.write_tombstone.is_some() && row.is_some()).then_some(None)
                }
                TemplateOp::Unknown => None,
            };
            if let (Some(m), Some(r)) = (marks.get_mut(id), &row) {
                match op {
                    TemplateOp::Upsert { template } => {
                        let w = match &next {
                            Some(Some(t)) => Some(t),
                            _ => None,
                        };
                        capture_template_upsert(m, r, template, w, conflicts);
                    }
                    TemplateOp::Delete { deleted_at, .. } => {
                        if matches!(next, Some(None)) && m.unaccepted(r.updated_at) {
                            conflicts.push(persist::ConflictRow {
                                record: "template",
                                record_id: id.to_string(),
                                cause: "deleted",
                                lost_text: r.name.clone(),
                                lost_note: r.body.clone(),
                                lost_at: r.updated_at,
                                won_text: None,
                                won_at: Some(*deleted_at),
                            });
                        }
                    }
                    TemplateOp::Unknown => {}
                }
            }
            if matches!(next, Some(None)) {
                marks.remove(id);
            }
            if let Some(next) = next {
                if !overlay.contains_key(id) {
                    order.push(id.to_string());
                }
                overlay.insert(id.to_string(), next);
                if let TemplateOp::Delete { deleted_at, .. } = op {
                    deleted.insert(id.to_string(), *deleted_at);
                }
            }
        }
        Ok(order
            .into_iter()
            .map(|id| {
                let write = match overlay.remove(&id).flatten() {
                    Some(t) => persist::TemplateWrite::Put(t),
                    // A remote delete is never queued; its instant is kept for the record.
                    None => persist::TemplateWrite::Delete {
                        deleted_at: deleted.get(&id).copied().unwrap_or(0),
                    },
                };
                (id, write)
            })
            .collect())
    }

    /// Forget every undo/redo step that touches one of these nodes. An entry is a set of
    /// whole node images, so a step that mentions a remotely-changed node can no longer
    /// be applied honestly — it would restore fields the remote edit owns.
    fn drop_history_touching(&mut self, ids: &HashSet<Uuid>) {
        let keeps = |e: &UndoEntry| !e.changes.iter().any(|c| ids.contains(&c.id));
        self.undo_stack.retain(keeps);
        self.redo_stack.retain(keeps);
    }

    // MARK: The conflicts list (D8 — see `apply_remote_inner` for what lands in it)

    /// Every entry, newest first.
    pub fn conflicts(&self) -> Result<Vec<persist::Conflict>, String> {
        persist::conflicts(&self.db)
    }

    pub fn conflict_count(&self) -> i64 {
        persist::conflict_count(&self.db)
    }

    /// Moves whenever the list may have changed — a capture or a dismiss — so a window
    /// re-reads it even when the count came out the same.
    pub fn conflicts_rev(&self) -> u64 {
        self.conflicts_rev
    }

    /// Dismiss one entry; whether it was there (another window may have got to it first).
    pub fn dismiss_conflict(&mut self, id: i64) -> Result<bool, String> {
        let gone = persist::dismiss_conflict(&self.db, id)?;
        if gone {
            self.conflicts_rev += 1;
        }
        Ok(gone)
    }

    /// Dismiss every entry up to and including `up_to` — the newest id the panel showed
    /// (see `persist::dismiss_conflicts_up_to`); how many there were.
    pub fn dismiss_conflicts_up_to(&mut self, up_to: i64) -> Result<usize, String> {
        let n = persist::dismiss_conflicts_up_to(&self.db, up_to)?;
        if n > 0 {
            self.conflicts_rev += 1;
        }
        Ok(n)
    }

    /// This device's edit mark for a node, if it has one (tests and the playground).
    pub fn edit_mark(&self, id: Uuid) -> Option<persist::EditMark> {
        persist::edit_marks(&self.db).ok()?.0.remove(&id)
    }

    // MARK: App settings (device-local key/value, e.g. the auto-archive toggle)

    pub fn get_setting(&self, key: &str) -> Option<String> {
        self.db
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [key],
                |row| row.get::<_, String>(0),
            )
            .ok()
    }

    /// Write one setting. A `sync.*` key re-reads the cached sync state, so a write here
    /// can never leave the phase this store acts on out of step with the one on disk.
    /// (The webview cannot reach `sync.*` at all — `commands::set_setting` is allow-listed.)
    pub fn set_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        self.db
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [key, value],
            )
            .map_err(|e| e.to_string())?;
        if key.starts_with("sync.") {
            self.refresh_sync();
        }
        Ok(())
    }

    // MARK: Prompt templates (rows in the same file, synced as the second record type — see
    // templates.rs; their queue is `template_outbox`, written in the same transaction)

    /// Every template, sorted by name. A read error is logged and reads as none, so a
    /// broken table costs the menus their templates and nothing else.
    pub fn templates(&self) -> Vec<crate::templates::Template> {
        crate::templates::load(&self.db).unwrap_or_else(|e| {
            eprintln!("prompt templates: {e}");
            Vec::new()
        })
    }

    pub fn template(&self, id: &str) -> Result<Option<crate::templates::Template>, String> {
        crate::templates::get(&self.db, id)
    }

    /// Every row, whole (`createdAt` included), as the wire and the backup files carry it.
    /// Unlike `templates`, a read error is an error: a backup must not quietly omit them.
    pub fn templates_wire(&self) -> Result<Vec<promptflow_core::wire::WireTemplate>, String> {
        crate::templates::load_wire(&self.db)
    }

    /// Create or update a template, writing the row and its sync outbox entry in ONE
    /// transaction (the outbox rule nodes follow).
    ///
    /// `id` names an existing template to overwrite; anything else — `None`, or an id that
    /// is not in the table (deleted in another window, or on another device, while this
    /// editor was open) — CREATES one under a fresh UUID. Never under the caller's id: it
    /// reaches menu item ids, and only ids minted here are known to be colon-free.
    ///
    /// Two guards keep a save from overwriting what it never saw:
    /// * a save whose name and body ARE the stored row is `Unchanged` — nothing written,
    ///   nothing queued, no fresh clock. Without it, ⌘S on an editor opened before another
    ///   device's edit arrived would re-stamp the OLD text at `now` and revert that edit
    ///   everywhere, with nobody having typed a thing.
    /// * `base` is the `updatedAt` the editor opened on. A stored row that has moved on
    ///   since is a `Conflict`: nothing is written, and the editor says so.
    ///
    /// The new clock is `now`, or one past the stored clock if that is ahead (another
    /// device's clock may run fast): a save the user made on top of what they saw must
    /// beat what they saw.
    pub fn save_template(
        &mut self,
        id: Option<&str>,
        name: &str,
        body: &str,
        base: Option<i64>,
    ) -> Result<crate::templates::SaveOutcome, String> {
        use crate::templates::SaveOutcome;
        use promptflow_core::wire::WireTemplate;
        let (name, body) = crate::templates::validate(name, body)?;
        let existing = match id {
            Some(id) => crate::templates::get_wire(&self.db, id)?,
            None => None,
        };
        let now = now_ms();
        let row = match existing {
            Some(cur) => {
                if cur.name == name && cur.body == body {
                    return Ok(SaveOutcome::Unchanged { template: cur.into() });
                }
                if base.is_some_and(|b| cur.updated_at > b) {
                    return Ok(SaveOutcome::Conflict);
                }
                WireTemplate {
                    name,
                    body,
                    updated_at: now.max(cur.updated_at + 1),
                    ..cur
                }
            }
            None => WireTemplate {
                id: Uuid::new_v4().to_string(),
                name,
                body,
                created_at: now,
                updated_at: now,
            },
        };
        self.write_templates(vec![(row.id.clone(), persist::TemplateWrite::Put(row.clone()))])?;
        Ok(SaveOutcome::Saved { template: row.into() })
    }

    /// Delete a template and queue its tombstone in the same transaction — journalled even
    /// while sync is configured-but-off, like a node delete. Returns whether anything was
    /// there: deleting one that is already gone (two windows, or another device first) is
    /// not an error, and queues nothing.
    ///
    /// Stamped like a save: `now`, or one past the stored clock when that is ahead. A
    /// delete of the row the user is looking at must beat that row — the hub lets a delete
    /// win only over an OLDER clock, and a peer whose clock runs fast would otherwise turn
    /// this delete into `rejected/stale`, whose `current` puts the template straight back
    /// here with no word said.
    pub fn delete_template(&mut self, id: &str) -> Result<bool, String> {
        let Some(cur) = crate::templates::get_wire(&self.db, id)? else {
            return Ok(false);
        };
        let deleted_at = now_ms().max(cur.updated_at + 1);
        self.write_templates(vec![(id.to_string(), persist::TemplateWrite::Delete { deleted_at })])?;
        Ok(true)
    }

    fn write_templates(&mut self, changes: Vec<(String, persist::TemplateWrite)>) -> Result<(), String> {
        let journal = self.journal_deletes();
        let enqueue = self.enqueues();
        let mark_edits = self.sync.mode.is_some();
        let template_edits = self.template_edits(&changes, mark_edits)?;
        let mut plan = persist::ApplyPlan::templates(changes, enqueue, journal);
        plan.mark_edits = mark_edits;
        plan.template_edits = template_edits;
        persist::apply_plan(&mut self.db, plan)
    }

    /// Fill an empty table from the shipped defaults, once per store (see `templates::seed`).
    pub fn seed_templates(&mut self) -> Result<usize, String> {
        crate::templates::seed(&self.db, now_ms())
    }

    fn ensure(&self, id: Uuid) -> Result<(), String> {
        if self.nodes.contains_key(&id) {
            Ok(())
        } else {
            Err(format!("node {id} not found"))
        }
    }
}

/// What a push's answer says the hub TOOK of this device's own edits: for each upsert
/// whose pushed CONTENT the hub now holds — `applied`, or answered with a `current`
/// carrying that very content at that very clock — the pushed content clock; and the
/// sequence the push was answered at (see `persist::EditMark::accept`).
#[derive(Debug, Clone, Default)]
pub struct Accepted {
    pub nodes: Vec<(Uuid, i64)>,
    pub templates: Vec<(String, i64)>,
    pub until_seq: i64,
}

/// The node capture rules (see `apply_remote_inner`) for one incoming version against a
/// marked live node. `write` is what the merge will store, if anything. Whatever the
/// merge adopts is "seen" from then on, and so is a version kept for the list — so a
/// second copy of either (another device's completion carrying the same text, say) is
/// never kept twice, nor brought back after a dismiss.
fn capture_node_upsert(
    m: &mut persist::EditMark,
    live: &NodeRec,
    incoming: &promptflow_core::wire::WireNode,
    write: Option<&promptflow_core::wire::WireNode>,
    out: &mut Vec<persist::ConflictRow>,
) {
    let took = write.filter(|w| {
        w.updated_at != live.updated_at
            || w.text != live.text
            || w.note != live.note
            || w.bold_ranges != live.bold_ranges
            || w.italic_ranges != live.italic_ranges
            || w.underline_ranges != live.underline_ranges
    });
    if let Some(w) = took {
        if m.unaccepted(live.updated_at) && (w.text != live.text || w.note != live.note) {
            out.push(persist::ConflictRow {
                record: "node",
                record_id: live.id.to_string(),
                cause: "replaced",
                lost_text: live.text.clone(),
                lost_note: live.note.clone(),
                lost_at: live.updated_at,
                won_text: Some(w.text.clone()),
                won_at: Some(w.updated_at),
            });
        }
        m.base = m.base.max(w.updated_at);
    } else if m.unseen(incoming.updated_at)
        && m.ours(live.updated_at)
        && (incoming.text != live.text || incoming.note != live.note)
    {
        out.push(persist::ConflictRow {
            record: "node",
            record_id: live.id.to_string(),
            cause: "overwritten",
            lost_text: incoming.text.clone(),
            lost_note: incoming.note.clone(),
            lost_at: incoming.updated_at,
            won_text: Some(live.text.clone()),
            won_at: Some(live.updated_at),
        });
        m.base = m.base.max(incoming.updated_at);
    }
}

/// `capture_node_upsert` for a template: (name, body) under its one clock.
fn capture_template_upsert(
    m: &mut persist::EditMark,
    row: &promptflow_core::wire::WireTemplate,
    incoming: &promptflow_core::wire::WireTemplate,
    write: Option<&promptflow_core::wire::WireTemplate>,
    out: &mut Vec<persist::ConflictRow>,
) {
    let took = write.filter(|w| {
        w.updated_at != row.updated_at || w.name != row.name || w.body != row.body
    });
    if let Some(w) = took {
        if m.unaccepted(row.updated_at) && (w.name != row.name || w.body != row.body) {
            out.push(persist::ConflictRow {
                record: "template",
                record_id: row.id.clone(),
                cause: "replaced",
                lost_text: row.name.clone(),
                lost_note: row.body.clone(),
                lost_at: row.updated_at,
                won_text: Some(w.name.clone()),
                won_at: Some(w.updated_at),
            });
        }
        m.base = m.base.max(w.updated_at);
    } else if m.unseen(incoming.updated_at)
        && m.ours(row.updated_at)
        && (incoming.name != row.name || incoming.body != row.body)
    {
        out.push(persist::ConflictRow {
            record: "template",
            record_id: row.id.clone(),
            cause: "overwritten",
            lost_text: incoming.name.clone(),
            lost_note: incoming.body.clone(),
            lost_at: incoming.updated_at,
            won_text: Some(row.name.clone()),
            won_at: Some(row.updated_at),
        });
        m.base = m.base.max(incoming.updated_at);
    }
}

/// The writes that turn the marks as read (`before`) into the marks as left (`after`).
fn mark_writes<K: std::hash::Hash + Eq>(
    record: &'static str,
    before: &HashMap<K, persist::EditMark>,
    after: &HashMap<K, persist::EditMark>,
    key: impl Fn(&K) -> String,
) -> Vec<persist::MarkWrite> {
    let mut out = Vec::new();
    for (k, m) in after {
        if before.get(k) != Some(m) {
            out.push(persist::MarkWrite::Put {
                record,
                id: key(k),
                mark: m.clone(),
            });
        }
    }
    for k in before.keys() {
        if !after.contains_key(k) {
            out.push(persist::MarkWrite::Drop { record, id: key(k) });
        }
    }
    out
}

/// What this device currently holds for a node, as the shared merge sees it.
///
/// A desktop client keeps no tombstone TABLE — the hub holds the authoritative ones and
/// cascades them explicitly — but a delete still sitting in the outbox is exactly a
/// tombstone this device has not told anyone about yet, and it has to be weighed as one
/// or the pull that precedes every push undoes it.
fn local_state(
    nodes: &HashMap<Uuid, NodeRec>,
    pending_deletes: &HashMap<Uuid, i64>,
    id: Uuid,
) -> promptflow_core::merge::Stored {
    use promptflow_core::merge::Stored;
    use promptflow_core::wire::WireNode;
    match nodes.get(&id) {
        Some(rec) => Stored::live(WireNode::from(rec)),
        None => match pending_deletes.get(&id) {
            Some(at) => Stored::Tombstone { deleted_at: *at },
            None => Stored::Missing,
        },
    }
}

/// The tree, as the shared merge sees it: a node whose parent is gone — or on its way to
/// being gone — is repaired to the root exactly as it would be on the hub.
struct StoreTree<'a> {
    nodes: &'a HashMap<Uuid, NodeRec>,
    pending_deletes: &'a HashMap<Uuid, i64>,
}

impl promptflow_core::merge::TreeLookup for StoreTree<'_> {
    fn state(&self, id: Uuid) -> promptflow_core::merge::NodeState {
        use promptflow_core::merge::NodeState;
        match self.nodes.get(&id) {
            Some(n) => NodeState::Live { parent: n.parent },
            // A parent whose delete is queued is dead as far as this device is
            // concerned, so an incoming child lands at the root rather than under a
            // node that is about to stop existing everywhere.
            None if self.pending_deletes.contains_key(&id) => NodeState::Deleted,
            None => NodeState::Missing,
        }
    }

    fn max_root_position(&self) -> Option<i64> {
        self.nodes
            .values()
            .filter(|n| n.parent.is_none())
            .map(|n| n.position)
            .max()
    }
}

/// The store as the Project Tracker's derivation reads it: a node's record, and a
/// parent's child list straight from the sibling index (which `put` / `drop_node` keep
/// holding exactly the nodes whose record names that parent).
impl tracker::TrackerSource for Store {
    fn node(&self, id: Uuid) -> Option<&NodeRec> {
        self.nodes.get(&id)
    }

    fn children(&self, parent: Option<Uuid>) -> Cow<'_, [Uuid]> {
        Cow::Borrowed(self.children.get(&parent).map_or(&[][..], |v| &v[..]))
    }
}

#[cfg(test)]
impl Store {
    pub fn open_in_memory_for_tests() -> Store {
        Store {
            nodes: HashMap::new(),
            children: HashMap::new(),
            rev: 0,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            tx: None,
            db: persist::open_in_memory().unwrap(),
            sync: SyncState::default(),
            conflicts_rev: 0,
            join_fold_rev: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_store() -> Store {
        Store::open_in_memory_for_tests()
    }

    #[test]
    fn append_and_order() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let roots = s.roots();
        assert_eq!(roots, vec![a.new_node.unwrap(), b.new_node.unwrap()]);
    }

    #[test]
    fn split_ranges_clips_and_rebases() {
        // "abcdef" bold [1,4] ("bcde"), split at 3 → head "abc" bold [1,2] ("bc"),
        // tail "def" bold [0,2] ("de"); a run entirely after the split rebases whole.
        assert_eq!(split_ranges(&[1, 4], 3), (vec![1, 2], vec![0, 2]));
        assert_eq!(split_ranges(&[4, 2], 3), (vec![], vec![1, 2]));
        assert_eq!(split_ranges(&[0, 2], 3), (vec![0, 2], vec![]));
    }

    #[test]
    fn toggle_bold_block_is_uniform() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "alpha".into(), Some(vec![0, 5]), None, None).unwrap();
        s.set_text(b, "beta".into(), None, None, None).unwrap();
        // MIXED (a whole-bold, b not) ⇒ bold everything, never per-member inversion.
        s.toggle_bold_block(&[a, b]).unwrap();
        assert_eq!(s.get(a).unwrap().bold_ranges, vec![0, 5]);
        assert_eq!(s.get(b).unwrap().bold_ranges, vec![0, 4]);
        // Now all bold ⇒ clear.
        s.toggle_bold_block(&[a, b]).unwrap();
        assert_eq!(s.get(a).unwrap().bold_ranges, Vec::<i64>::new());
        assert_eq!(s.get(b).unwrap().bold_ranges, Vec::<i64>::new());
    }

    #[test]
    fn toggle_bold_block_counts_utf16_units() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        // "é" is 2 BYTES but 1 UTF-16 unit; "😀" is 4 bytes and 2 units. A byte length
        // here would push every later run past the end of the text.
        s.set_text(a, "é😀x".into(), None, None, None).unwrap();
        s.toggle_bold_block(&[a]).unwrap();
        assert_eq!(s.get(a).unwrap().bold_ranges, vec![0, 4]);
    }

    #[test]
    fn merge_into_prompt_folds_block_and_shifts_runs() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::Checkbox).unwrap();
        let b = b.new_node.unwrap();
        let (_, c) = s.append_root(NodeKind::BulletPoint).unwrap();
        let c = c.new_node.unwrap();
        s.set_text(a, "one".into(), Some(vec![0, 3]), None, None).unwrap();
        s.set_text(b, "two".into(), Some(vec![1, 2]), None, None).unwrap();
        s.set_text(c, "three".into(), None, None, None).unwrap();
        // b gets a child, to pin that a folded member takes its subtree with it — as a
        // nested bullet in the text, and as a deleted node.
        let (_, kid) = s.append_child(b, NodeKind::BulletPoint).unwrap();
        let kid = kid.new_node.unwrap();
        s.set_text(kid, "kid".into(), None, None, None).unwrap();

        let (_, out) = s.merge_into_prompt(&[a, b, c]).unwrap();
        assert_eq!(out.new_node, Some(a));
        let head = s.get(a).unwrap();
        assert_eq!(head.kind, NodeKind::PromptDraft);
        assert_eq!(head.text, "- one\n- two\n  - kid\n- three");
        // "- one" bold [2,3]; "- two" starts at 6, its "wo" run at 6+2+1 = 9.
        assert_eq!(head.bold_ranges, vec![2, 3, 9, 2]);
        assert!(s.get(b).is_none());
        assert!(s.get(c).is_none());
        assert!(s.get(kid).is_none());
        assert_eq!(s.roots(), vec![a]);
        // ONE undo step puts the whole block back.
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().text, "one");
        assert_eq!(s.get(a).unwrap().kind, NodeKind::BulletPoint);
        assert_eq!(s.roots(), vec![a, b, c]);
        assert!(s.get(kid).is_some());
    }

    /// A selection is a sibling range with every member's SUBTREE tinted, so the block the
    /// user sees spans levels — and the fold has to say so. Each descendant is its own
    /// bullet, two spaces deeper per level, and the head's own children come along with the
    /// rest (they are in the text now).
    #[test]
    fn merge_into_prompt_nests_descendants_by_depth() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "Alpha".into(), None, None, None).unwrap();
        s.set_text(b, "Beta".into(), None, None, None).unwrap();
        // a ▸ a1 ▸ a1x, a ▸ a2 — the head's own subtree, two levels deep.
        let (_, a1) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let a1 = a1.new_node.unwrap();
        let (_, a1x) = s.append_child(a1, NodeKind::Checkbox).unwrap();
        let a1x = a1x.new_node.unwrap();
        let (_, a2) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let a2 = a2.new_node.unwrap();
        let (_, b1) = s.append_child(b, NodeKind::BulletPoint).unwrap();
        let b1 = b1.new_node.unwrap();
        s.set_text(a1, "Child one".into(), None, None, None).unwrap();
        s.set_text(a1x, "Grandchild".into(), Some(vec![0, 5]), None, None)
            .unwrap();
        s.set_text(a2, "Child two".into(), None, None, None).unwrap();
        s.set_text(b1, "Beta's child".into(), None, None, None).unwrap();

        let (_, out) = s.merge_into_prompt(&[a, b]).unwrap();
        assert_eq!(out.new_node, Some(a));
        let head = s.get(a).unwrap();
        assert_eq!(head.kind, NodeKind::PromptDraft);
        assert_eq!(
            head.text,
            "- Alpha\n  - Child one\n    - Grandchild\n  - Child two\n- Beta\n  - Beta's child"
        );
        // "Grandchild" starts after "- Alpha\n  - Child one\n    - " = 8+14+6 = 28.
        assert_eq!(head.bold_ranges, vec![28, 5]);
        // Everything folded is gone — the head's own children included, or every line
        // would show twice (once as text, once as a child of the new prompt).
        for id in [b, a1, a1x, a2, b1] {
            assert!(s.get(id).is_none());
        }
        assert_eq!(s.roots(), vec![a]);
        // Still ONE undo step, whole subtrees and all.
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().text, "Alpha");
        assert_eq!(s.ordered_children(a), vec![a1, a2]);
        assert_eq!(s.ordered_children(a1), vec![a1x]);
        assert_eq!(s.get(b1).unwrap().text, "Beta's child");
    }

    /// A node's own text can hold newlines (⇧Enter). Its later lines hang under the
    /// bullet's TEXT column, so the list shape survives — and a run spanning the newline
    /// clips into one run per line rather than sliding by the indent it never saw.
    #[test]
    fn merge_into_prompt_indents_a_members_own_newlines() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "head".into(), None, None, None).unwrap();
        let (_, kid) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let kid = kid.new_node.unwrap();
        // "one\ntwo" with a bold run covering both lines AND the newline between them.
        s.set_text(kid, "one\ntwo".into(), Some(vec![0, 7]), None, None)
            .unwrap();
        s.set_text(b, "tail".into(), None, None, None).unwrap();

        s.merge_into_prompt(&[a, b]).unwrap();
        let head = s.get(a).unwrap();
        assert_eq!(head.text, "- head\n  - one\n    two\n- tail");
        // "one" at 11 (after "- head\n  - "), "two" at 4 further on: 11+3+1+4 = 19.
        assert_eq!(head.bold_ranges, vec![11, 3, 19, 3]);

        // A BLANK line inside a node takes no prefix — indenting nothing would leave
        // trailing whitespace on an empty line, which is all a reader would see of it.
        s.undo().unwrap();
        s.set_text(kid, "one\n\ntwo".into(), None, None, None).unwrap();
        s.merge_into_prompt(&[a, b]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "- head\n  - one\n\n    two\n- tail");
    }

    /// UTF-16 units, not bytes: the indent has to be measured in the same units the runs
    /// are, or one non-ASCII bullet puts every later run past the end of the text.
    #[test]
    fn merge_into_prompt_counts_utf16_across_levels() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "é😀".into(), None, None, None).unwrap();
        let (_, kid) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let kid = kid.new_node.unwrap();
        s.set_text(kid, "xy".into(), Some(vec![1, 1]), None, None)
            .unwrap();
        s.set_text(b, "z".into(), None, None, None).unwrap();

        s.merge_into_prompt(&[a, b]).unwrap();
        let head = s.get(a).unwrap();
        assert_eq!(head.text, "- é😀\n  - xy\n- z");
        // "- é😀" is 5 UTF-16 units, + "\n" + "  - " = 10, so "y" is at 11.
        assert_eq!(head.bold_ranges, vec![11, 1]);
    }

    /// The head comes out UNCOMPLETED however it went in. Deleting its children while
    /// keeping it is unique to this mutation, and `archive::collect` qualifies a completed
    /// node only when every child qualifies — so those unfinished children were the guard
    /// keeping an old completed parent out of the auto-sweep. Leaving the stamp on the
    /// childless result would let the sweep archive (and delete, un-undoably) the prompt the
    /// user just built.
    #[test]
    fn merge_into_prompt_clears_the_heads_completion() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Checkbox).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::Checkbox).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "old parent".into(), None, None, None).unwrap();
        s.set_text(b, "sibling".into(), None, None, None).unwrap();
        let (_, kid) = s.append_child(a, NodeKind::Checkbox).unwrap();
        let kid = kid.new_node.unwrap();
        s.set_text(kid, "unfinished".into(), None, None, None).unwrap();
        // Completed four days ago — past the archive sweep's three-day retention.
        s.toggle_completed(a).unwrap();
        let stale = now_ms() - 4 * 24 * 60 * 60 * 1000;
        s.begin();
        s.edit(a, |r| r.completed_at = Some(stale));
        s.commit(None).unwrap();
        // Its unfinished child is what keeps it out of the sweep today.
        assert!(crate::archive::collect(&s, Some(now_ms() - crate::archive::RETENTION_MS)).is_empty());

        s.merge_into_prompt(&[a, b]).unwrap();
        let head = s.get(a).unwrap();
        assert_eq!(head.text, "- old parent\n  - unfinished\n- sibling");
        assert!(!head.is_completed);
        assert_eq!(head.completed_at, None);
        assert!(crate::archive::collect(&s, Some(now_ms() - crate::archive::RETENTION_MS)).is_empty());
    }

    // MARK: Prompt templates

    #[test]
    fn apply_template_replaces_the_text_and_clears_its_runs() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::PromptDraft).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "half written".into(), Some(vec![0, 4]), Some(vec![5, 7]), Some(vec![0, 12]))
            .unwrap();
        let (_, out) = s.apply_template(a, "# Title\n\n- one".into()).unwrap();
        assert_eq!(out.new_node, Some(a));
        let rec = s.get(a).unwrap();
        assert_eq!(rec.text, "# Title\n\n- one");
        // The old runs are UTF-16 offsets into text that no longer exists.
        assert!(rec.bold_ranges.is_empty());
        assert!(rec.italic_ranges.is_empty());
        assert!(rec.underline_ranges.is_empty());
        // One undo step puts the whole thing back, runs included.
        s.undo().unwrap();
        let rec = s.get(a).unwrap();
        assert_eq!(rec.text, "half written");
        assert_eq!(rec.bold_ranges, vec![0, 4]);
        assert_eq!(rec.italic_ranges, vec![5, 7]);
        assert_eq!(rec.underline_ranges, vec![0, 12]);
    }

    /// The reason this is NOT `set_text`. That one coalesces on `CoalesceKey::Text`, so a
    /// template landing inside the 2000ms window would fold into the typing burst and one
    /// ⌘Z would undo BOTH — the user would lose the sentence they were writing along with
    /// the template they just asked for. The mirror image of `text_coalescing_is_one_undo`.
    #[test]
    fn apply_template_never_coalesces_into_a_typing_burst() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::PromptDraft).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "t".into(), None, None, None).unwrap();
        s.set_text(a, "typed".into(), None, None, None).unwrap();
        // Immediately after, i.e. well inside COALESCE_MS.
        s.apply_template(a, "# Template".into()).unwrap();
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().text, "typed");
        // ...and the typing burst is still its own single step underneath.
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().text, "");
    }

    /// A completed prompt filled from a template must come back to life. Left completed
    /// with an old `completed_at`, a childless node qualifies for `archive::collect`, so
    /// the deferred launch sweep would archive and `delete_archived` it — and that path
    /// ends in `clear_history()`, so the deletion is NOT undoable. Same failure
    /// `merge_into_prompt_clears_the_heads_completion` documents.
    #[test]
    fn apply_template_clears_completion_so_the_archive_sweep_cannot_eat_it() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Checkbox).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "done thing".into(), None, None, None).unwrap();
        s.toggle_completed(a).unwrap();
        let stale = now_ms() - 4 * 24 * 60 * 60 * 1000;
        s.begin();
        s.edit(a, |r| r.completed_at = Some(stale));
        s.commit(None).unwrap();
        // Childless and long completed: the sweep would take it right now.
        assert_eq!(
            crate::archive::collect(&s, Some(now_ms() - crate::archive::RETENTION_MS)).len(),
            1
        );

        s.apply_template(a, "# Fresh start".into()).unwrap();
        let rec = s.get(a).unwrap();
        assert!(!rec.is_completed);
        assert_eq!(rec.completed_at, None);
        assert_eq!(rec.kind, NodeKind::PromptDraft);
        assert!(crate::archive::collect(&s, Some(now_ms() - crate::archive::RETENTION_MS)).is_empty());
    }

    /// A divider renders no editor at all, exactly as ⌘1/2/3 never converts one — filling
    /// it would put content somewhere nothing can display or reach.
    #[test]
    fn apply_template_refuses_a_divider() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Line).unwrap();
        let a = a.new_node.unwrap();
        assert!(s.apply_template(a, "# nope".into()).is_err());
        assert_eq!(s.get(a).unwrap().text, "");
        assert_eq!(s.get(a).unwrap().kind, NodeKind::Line);
    }

    /// Applying to a bullet converts it, and ONE undo restores both the kind and the text.
    #[test]
    fn apply_template_converts_a_bullet_in_one_step() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "a bullet".into(), None, None, None).unwrap();
        s.apply_template(a, "# Template".into()).unwrap();
        assert_eq!(s.get(a).unwrap().kind, NodeKind::PromptDraft);
        s.undo().unwrap();
        let rec = s.get(a).unwrap();
        assert_eq!(rec.kind, NodeKind::BulletPoint);
        assert_eq!(rec.text, "a bullet");
    }

    /// Clock classes. Filling an already-open prompt is pure CONTENT: stamping structure
    /// too would let it beat a concurrent reparent/reorder from another device for no
    /// reason. Converting a bullet, or reviving a completed node, moves structure as well.
    #[test]
    fn apply_template_stamps_content_and_structure_only_when_each_moved() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::PromptDraft).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        // Backdate both, then read the baselines, so a stamp is unambiguously newer.
        age(&mut s, &[a, b]);
        let (a0, a0s) = clocks(&s, a);
        let (_, b0s) = clocks(&s, b);

        s.apply_template(a, "# one".into()).unwrap();
        let (a1, a1s) = clocks(&s, a);
        assert!(a1 > a0, "content moved");
        assert_eq!(a1s, a0s, "an open prompt's structure did NOT move");

        s.apply_template(b, "# two".into()).unwrap();
        let (_, b1s) = clocks(&s, b);
        assert!(b1s > b0s, "converting a bullet moves structure too");
    }

    /// One queued upsert carrying the FINAL image, not one row per field — the outbox
    /// coalesces per node, and the hub must see the template, not the empty node.
    #[test]
    fn apply_template_queues_one_coalesced_outbox_row() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::PromptDraft).unwrap();
        let a = a.new_node.unwrap();
        s.apply_template(a, "# Template".into()).unwrap();
        assert_eq!(queued(&s), vec![(a, false)]);
        match &s.outbox_batch(10).unwrap()[0].op {
            WireOp::Upsert { node } => assert_eq!(node.text, "# Template"),
            _ => panic!("expected an upsert"),
        }
    }

    /// Only a hand-corrupted store can put a parent cycle through the head, but the delete
    /// pass must not be the thing that trips over one: a self-parented row lands in its own
    /// child list, and a subtree walk from there would drop the very node the fold is
    /// becoming — leaving the composed text nowhere to land and `new_node` naming a corpse.
    #[test]
    fn merge_into_prompt_survives_a_self_parented_head() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "one".into(), None, None, None).unwrap();
        s.set_text(b, "two".into(), None, None, None).unwrap();
        // What loading a corrupted row looks like: the head is filed under itself.
        s.children.entry(Some(a)).or_default().push(a);

        let (_, out) = s.merge_into_prompt(&[a, b]).unwrap();
        assert_eq!(out.new_node, Some(a));
        let head = s.get(a).expect("the head must survive its own child list");
        assert_eq!(head.kind, NodeKind::PromptDraft);
        assert_eq!(head.text, "- one\n- two");
    }

    /// A divider nested inside a folded subtree renders no text, so it contributes no
    /// bullet — but it still goes with its parent, exactly as `delete_block` takes it.
    #[test]
    fn merge_into_prompt_folds_over_a_nested_divider() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "one".into(), None, None, None).unwrap();
        s.set_text(b, "two".into(), None, None, None).unwrap();
        let (_, rule) = s.append_child(a, NodeKind::Line).unwrap();
        let rule = rule.new_node.unwrap();
        let (_, after) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let after = after.new_node.unwrap();
        s.set_text(after, "after the rule".into(), None, None, None)
            .unwrap();

        s.merge_into_prompt(&[a, b]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "- one\n  - after the rule\n- two");
        assert!(s.get(rule).is_none());
    }

    #[test]
    fn merge_into_prompt_skips_dividers_and_needs_two() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, d) = s.append_root(NodeKind::Line).unwrap();
        let d = d.new_node.unwrap();
        s.set_text(a, "solo".into(), None, None, None).unwrap();
        // One mergeable member + a divider is not a merge: nothing happens at all.
        let (delta, out) = s.merge_into_prompt(&[a, d]).unwrap();
        assert!(delta.ops.is_empty());
        assert_eq!(out.new_node, None);
        assert_eq!(s.get(a).unwrap().kind, NodeKind::BulletPoint);
        // With a second real member the divider is left standing, not folded or deleted.
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(b, "two".into(), None, None, None).unwrap();
        s.merge_into_prompt(&[a, d, b]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "- solo\n- two");
        assert_eq!(s.get(d).unwrap().kind, NodeKind::Line);
        assert!(s.get(b).is_none());
    }

    #[test]
    fn commit_new_node_splits_style_runs() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "abcdef".into(), Some(vec![1, 4]), Some(vec![0, 6]), None)
            .unwrap();
        let (_, out) = s
            .commit_new_node(a, "abc".into(), "def".into(), false, false)
            .unwrap();
        let b = out.new_node.unwrap();
        assert_eq!(s.get(a).unwrap().bold_ranges, vec![1, 2]);
        assert_eq!(s.get(a).unwrap().italic_ranges, vec![0, 3]);
        assert_eq!(s.get(b).unwrap().bold_ranges, vec![0, 2]);
        assert_eq!(s.get(b).unwrap().italic_ranges, vec![0, 3]);
    }

    #[test]
    fn commit_new_node_sibling_and_first_child() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Checkbox).unwrap();
        let a = a.new_node.unwrap();
        // Leaf: Enter → next sibling, inherits kind.
        let (_, b) = s
            .commit_new_node(a, "left".into(), "right".into(), true, false)
            .unwrap();
        let b = b.new_node.unwrap();
        assert_eq!(s.get(a).unwrap().text, "left");
        assert_eq!(s.get(b).unwrap().text, "right");
        assert_eq!(s.get(b).unwrap().kind, NodeKind::Checkbox);
        assert_eq!(s.roots(), vec![a, b]);
        // Give a a child; Enter on expanded a → new FIRST child inheriting top child's kind.
        let (_, c) = s.append_child(a, NodeKind::PromptDraft).unwrap();
        let c = c.new_node.unwrap();
        let (_, d) = s
            .commit_new_node(a, "left".into(), "".into(), true, false)
            .unwrap();
        let d = d.new_node.unwrap();
        assert_eq!(s.ordered_children(a), vec![d, c]);
        assert_eq!(s.get(d).unwrap().kind, NodeKind::PromptDraft);
    }

    /// A parent `p` (bullet) with children `[done1, done2, open, done3]`, the first two and
    /// the last completed: the shape of a stage whose first phases are finished.
    fn parent_with_done_children(s: &mut Store) -> (Uuid, [Uuid; 4]) {
        let p = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        let mut kids = [Uuid::nil(); 4];
        for (i, k) in kids.iter_mut().enumerate() {
            let kind = if i == 2 { NodeKind::Checkbox } else { NodeKind::PromptDraft };
            *k = s.append_child(p, kind).unwrap().1.new_node.unwrap();
        }
        for k in [kids[0], kids[1], kids[3]] {
            s.toggle_completed(k).unwrap();
        }
        (p, kids)
    }

    /// Ryan, 2026-12-18: a new node at the top of a list whose first rows are completed and
    /// HIDDEN goes after them — a new phase is not phase 1 — by Enter and by the "+" alike.
    /// With hide-completed off the top is the first child, as before.
    #[test]
    fn a_new_top_child_goes_after_the_hidden_completed_rows() {
        let mut s = mem_store();
        let (p, [d1, d2, open, d3]) = parent_with_done_children(&mut s);
        let e = s.commit_new_node(p, "P".into(), String::new(), true, true).unwrap().1.new_node.unwrap();
        assert_eq!(s.ordered_children(p), vec![d1, d2, e, open, d3]);
        assert_eq!(s.get(e).unwrap().kind, NodeKind::Checkbox, "the VISIBLE top child's kind");
        let plus = s.insert_new_node_relative(p, false, true).unwrap().1.new_node.unwrap();
        assert_eq!(s.ordered_children(p), vec![d1, d2, plus, e, open, d3]);
        // Hide-completed off: the very first child.
        let off = s.commit_new_node(p, "P".into(), String::new(), true, false).unwrap().1.new_node.unwrap();
        assert_eq!(s.ordered_children(p)[0], off);
        assert_eq!(s.get(off).unwrap().kind, NodeKind::PromptDraft);
    }

    /// Every child completed and hidden: the new node goes after the last of them and takes
    /// the PARENT's kind — never the kind of a row the user cannot see (Enter on a task whose
    /// done subtasks were bullets made a bullet).
    #[test]
    fn every_child_hidden_puts_the_new_node_last_with_the_parents_kind() {
        let mut s = mem_store();
        let task = s.append_root(NodeKind::Checkbox).unwrap().1.new_node.unwrap();
        let b1 = s.append_child(task, NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        let b2 = s.append_child(task, NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        s.toggle_completed(b1).unwrap();
        s.toggle_completed(b2).unwrap();
        let n = s.commit_new_node(task, "Task".into(), String::new(), true, true).unwrap().1.new_node.unwrap();
        assert_eq!(s.ordered_children(task), vec![b1, b2, n]);
        assert_eq!(s.get(n).unwrap().kind, NodeKind::Checkbox);
    }

    /// The drill root splits into a first child even when it has no children, or the window
    /// had it collapsed — its siblings are not drawn, so a sibling took the caret out of view.
    #[test]
    fn a_forced_split_makes_a_first_child_of_a_childless_node() {
        let mut s = mem_store();
        let a = s.append_root(NodeKind::Checkbox).unwrap().1.new_node.unwrap();
        let (_, out) = s.commit_new_node_ex(a, "a".into(), "b".into(), false, false, true).unwrap();
        let b = out.new_node.unwrap();
        assert_eq!(s.get(b).unwrap().parent, Some(a));
        assert_eq!(s.get(b).unwrap().kind, NodeKind::Checkbox);
        assert_eq!(s.get(a).unwrap().text, "a");
        assert_eq!(s.roots(), vec![a]);
    }

    fn paste(text: &str, kind: NodeKind, children: Vec<PasteNode>) -> PasteNode {
        PasteNode {
            text: text.into(),
            note: String::new(),
            kind,
            is_completed: false,
            bold_ranges: Vec::new(),
            italic_ranges: Vec::new(),
            underline_ranges: Vec::new(),
            children,
        }
    }

    /// ⌘V of copied nodes: after a leaf as its next siblings, subtrees whole, in ONE undo
    /// step, with the caret to the last pasted row in document order.
    #[test]
    fn paste_nodes_lands_below_the_row_in_one_undo_step() {
        let mut s = mem_store();
        let a = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        s.set_text(a, "a".into(), None, None, None).unwrap();
        let z = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        let mut x = paste("x", NodeKind::Checkbox, vec![paste("x1", NodeKind::BulletPoint, vec![])]);
        x.bold_ranges = vec![0, 1];
        x.note = "nx".into();
        let trees = vec![x, paste("y", NodeKind::PromptDraft, vec![])];
        let (_, out) = s.paste_nodes(a, trees, true, false, false).unwrap();
        let roots = s.roots();
        assert_eq!(roots.len(), 4);
        assert_eq!((roots[0], roots[3]), (a, z));
        let (px, py) = (s.get(roots[1]).unwrap().clone(), s.get(roots[2]).unwrap().clone());
        assert_eq!((px.text.as_str(), px.kind, px.note.as_str()), ("x", NodeKind::Checkbox, "nx"));
        assert_eq!(px.bold_ranges, vec![0, 1]);
        assert_eq!((py.text.as_str(), py.kind), ("y", NodeKind::PromptDraft));
        let kids = s.ordered_children(px.id);
        assert_eq!(kids.len(), 1);
        assert_eq!(s.get(kids[0]).unwrap().text, "x1");
        assert_eq!(out.new_node, Some(py.id), "the caret goes to the last pasted row");
        assert!(out.expand.is_empty());
        s.undo().unwrap();
        assert_eq!(s.roots(), vec![a, z], "one ⌘Z takes the whole paste back");
    }

    /// An empty row (Enter, then ⌘V) is REPLACED by the paste, in its place; an expanded
    /// parent takes the paste as its first VISIBLE children; a pinned empty row is kept.
    #[test]
    fn paste_nodes_replaces_an_empty_row_and_fills_an_expanded_parent() {
        let mut s = mem_store();
        let a = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        let empty = s.append_root(NodeKind::Checkbox).unwrap().1.new_node.unwrap();
        let z = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        let (_, out) = s.paste_nodes(empty, vec![paste("x", NodeKind::BulletPoint, vec![])], true, false, false).unwrap();
        assert!(s.get(empty).is_none(), "the empty row is replaced");
        let roots = s.roots();
        assert_eq!(roots.len(), 3);
        assert_eq!((roots[0], roots[2]), (a, z));
        assert_eq!(out.new_node, Some(roots[1]));

        let (p, [d1, d2, open, d3]) = parent_with_done_children(&mut s);
        let (_, out) = s.paste_nodes(p, vec![paste("q", NodeKind::Checkbox, vec![])], true, true, false).unwrap();
        let q = out.new_node.unwrap();
        assert_eq!(s.ordered_children(p), vec![d1, d2, q, open, d3]);
        assert_eq!(out.expand, vec![p]);

        let pinned = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        s.set_highlighted(pinned, true).unwrap();
        s.paste_nodes(pinned, vec![paste("w", NodeKind::BulletPoint, vec![])], true, false, false).unwrap();
        assert!(s.get(pinned).is_some(), "a pinned empty row is not replaced");
    }

    /// The caret skips what the window will not draw: a completed pasted row (and its
    /// subtree) under hide-completed, and a divider; with nothing drawable, no caret move.
    #[test]
    fn paste_nodes_puts_the_caret_on_a_drawn_row() {
        let mut s = mem_store();
        let a = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        s.set_text(a, "a".into(), None, None, None).unwrap();
        let mut done = paste("done", NodeKind::Checkbox, vec![paste("under", NodeKind::BulletPoint, vec![])]);
        done.is_completed = true;
        let trees = vec![paste("open", NodeKind::Checkbox, vec![]), done, paste("", NodeKind::Line, vec![])];
        let (_, out) = s.paste_nodes(a, trees.clone(), false, true, false).unwrap();
        assert_eq!(s.get(out.new_node.unwrap()).unwrap().text, "open");
        let roots = s.roots();
        assert!(s.get(roots[2]).unwrap().is_completed);
        assert!(s.get(roots[2]).unwrap().completed_at.is_some());
        let (_, out) = s.paste_nodes(a, trees, false, false, false).unwrap();
        assert_eq!(s.get(out.new_node.unwrap()).unwrap().text, "under", "hide-completed off: the last row");
    }

    #[test]
    fn indent_outdent_roundtrip() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.indent(b, false).unwrap();
        assert_eq!(s.ordered_children(a), vec![b]);
        s.outdent(b).unwrap();
        assert_eq!(s.roots(), vec![a, b]);
    }

    #[test]
    fn undo_redo_structure() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.indent(b, false).unwrap();
        assert_eq!(s.ordered_children(a), vec![b]);
        s.undo().unwrap();
        assert_eq!(s.roots(), vec![a, b]);
        assert!(s.get(b).unwrap().parent.is_none());
        s.redo().unwrap();
        assert_eq!(s.ordered_children(a), vec![b]);
    }

    #[test]
    fn text_coalescing_is_one_undo() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "h".into(), None, None, None).unwrap();
        s.set_text(a, "he".into(), None, None, None).unwrap();
        s.set_text(a, "hello".into(), None, None, None).unwrap();
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().text, "");
    }

    #[test]
    fn delete_cascades_and_undo_restores() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        let (_, c) = s.append_child(b, NodeKind::BulletPoint).unwrap();
        let c = c.new_node.unwrap();
        s.delete(a).unwrap();
        assert_eq!(s.node_count(), 0);
        s.undo().unwrap();
        assert_eq!(s.node_count(), 3);
        assert_eq!(s.ordered_children(a), vec![b]);
        assert_eq!(s.ordered_children(b), vec![c]);
    }

    #[test]
    fn gap_compaction() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let mut prev = a.new_node.unwrap();
        // Repeatedly inserting after the same node halves the gap — force compaction.
        let first = prev;
        for _ in 0..15 {
            let (_, out) = s.insert_sibling_after(first, NodeKind::BulletPoint).unwrap();
            prev = out.new_node.unwrap();
            let _ = prev;
        }
        assert_eq!(s.roots().len(), 16);
        // All positions distinct and ordered.
        let positions: Vec<i64> = s.roots().iter().map(|r| s.get(*r).unwrap().position).collect();
        let mut sorted = positions.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), positions.len());
    }

    #[test]
    fn move_to_stale_after_is_noop_not_panic() {
        // A drag whose `after` target was deleted concurrently must NOT panic the store
        // (which would poison the mutex for every window) — it does nothing.
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        let ghost = Uuid::new_v4(); // never in the store
        let (delta, out) = s.move_to(b, None, Some(ghost)).unwrap();
        assert!(delta.ops.is_empty(), "stale drop target should move nothing");
        assert!(!out.moved);
        assert_eq!(s.roots(), vec![a, b]); // unchanged
        // The block variant too.
        let (delta2, _) = s.move_block_to(&[b], None, Some(ghost)).unwrap();
        assert!(delta2.ops.is_empty());
        assert_eq!(s.roots(), vec![a, b]);
    }

    // MARK: Two-clock stamping (the sync contract, §3.4)
    //
    // Which clock a mutation moves IS the protocol. Getting it wrong is invisible
    // locally — the app never reads these — and shows up only as another device
    // silently losing an edit, so every mutation class is pinned here.

    /// Rewind both clocks far enough into the past that any fresh stamp is unmistakable,
    /// WITHOUT going through a mutation (which would stamp).
    fn age(s: &mut Store, ids: &[Uuid]) -> i64 {
        let old = now_ms() - 60_000;
        for id in ids {
            let mut rec = s.get(*id).unwrap().clone();
            rec.updated_at = old;
            rec.structure_updated_at = old;
            s.nodes.insert(*id, rec);
        }
        old
    }

    fn clocks(s: &Store, id: Uuid) -> (i64, i64) {
        let r = s.get(id).unwrap();
        (r.updated_at, r.structure_updated_at)
    }

    #[test]
    fn content_mutations_move_only_the_content_clock() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();

        for (label, apply) in [
            (
                "set_text",
                Box::new(|s: &mut Store, a: Uuid| {
                    s.set_text(a, "typed".into(), None, None, None).unwrap();
                }) as Box<dyn Fn(&mut Store, Uuid)>,
            ),
            (
                "set_note",
                Box::new(|s: &mut Store, a: Uuid| {
                    s.set_note(a, "a note".into()).unwrap();
                }),
            ),
            (
                "toggle_bold_block",
                Box::new(|s: &mut Store, a: Uuid| {
                    s.toggle_bold_block(&[a]).unwrap();
                }),
            ),
        ] {
            let old = age(&mut s, &[a]);
            apply(&mut s, a);
            let (content, structure) = clocks(&s, a);
            assert!(content > old, "{label} must stamp the content clock");
            assert_eq!(
                structure, old,
                "{label} must NOT stamp the structure clock — a text edit that moved it \
                 would beat a concurrent move from another device"
            );
        }
    }

    #[test]
    fn structure_mutations_move_only_the_structure_clock() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "alpha".into(), None, None, None).unwrap();
        s.set_text(b, "beta".into(), None, None, None).unwrap();

        type Step = Box<dyn Fn(&mut Store, Uuid, Uuid)>;
        // Some steps only do anything from a particular shape (you cannot outdent a
        // root). The prep runs BEFORE the clocks are aged, so it never pollutes the
        // measurement.
        let nest: Step = Box::new(|s, _a, b| {
            s.indent(b, false).unwrap();
        });
        let noop: Step = Box::new(|_, _, _| {});
        // set_tracker_role's promotion bolds a node that is not bold end to end (D6), and
        // bold is CONTENT — so the promotion is measured on a node already bold end to end,
        // where it changes the role alone (its own bold is pinned by the tracker tests).
        let bold_b_unflagged: Step = Box::new(|s, _a, b| {
            s.set_tracker_role(b, None).unwrap();
            s.set_text(b, "beta".into(), Some(vec![0, 4]), None, None).unwrap();
        });
        let b_a_project: Step = Box::new(|s, _a, b| {
            s.set_tracker_role(b, Some(TrackerRole::Project)).unwrap();
        });
        let pin_a_then_b: Step = Box::new(|s, a, b| {
            s.set_highlighted(a, false).unwrap();
            s.set_highlighted(b, false).unwrap();
            s.set_highlighted(a, true).unwrap();
            s.set_highlighted(b, true).unwrap();
        });
        let steps: Vec<(&str, Step, &Step)> = vec![
            (
                "move_focus",
                Box::new(|s, _a, b| {
                    s.move_focus(b, None).unwrap();
                }),
                &pin_a_then_b,
            ),
            (
                "indent",
                Box::new(|s, _a, b| {
                    s.indent(b, false).unwrap();
                }),
                &noop,
            ),
            (
                "outdent",
                Box::new(|s, _a, b| {
                    s.outdent(b).unwrap();
                }),
                &nest,
            ),
            (
                "move_by",
                Box::new(|s, _a, b| {
                    s.move_by(b, -1, false).unwrap();
                }),
                &noop,
            ),
            (
                "move_to",
                Box::new(|s, a, b| {
                    s.move_to(b, Some(a), None).unwrap();
                }),
                &noop,
            ),
            (
                "toggle_completed",
                Box::new(|s, _a, b| {
                    s.toggle_completed(b).unwrap();
                }),
                &noop,
            ),
            (
                "set_kind",
                Box::new(|s, _a, b| {
                    s.set_kind(b, NodeKind::Checkbox).unwrap();
                }),
                &noop,
            ),
            (
                "set_highlighted",
                Box::new(|s, _a, b| {
                    // The setter is a no-op when the flag already matches, so clear it
                    // first — an unchanged node stamps nothing, by design.
                    s.set_highlighted(b, false).unwrap();
                    s.set_highlighted(b, true).unwrap();
                }),
                &noop,
            ),
            (
                "set_stage",
                Box::new(|s, _a, b| {
                    s.set_stage(b, Stage::Testing).unwrap();
                }),
                &noop,
            ),
            (
                "set_tracker_role (set)",
                Box::new(|s, _a, b| {
                    s.set_tracker_role(b, Some(TrackerRole::Project)).unwrap();
                }),
                &bold_b_unflagged,
            ),
            (
                "set_tracker_role (clear)",
                Box::new(|s, _a, b| {
                    s.set_tracker_role(b, None).unwrap();
                }),
                &b_a_project,
            ),
            (
                "indent_block",
                Box::new(|s, _a, b| {
                    s.indent_block(&[b], false).unwrap();
                }),
                &noop,
            ),
            (
                "outdent_block",
                Box::new(|s, _a, b| {
                    s.outdent_block(&[b]).unwrap();
                }),
                &nest,
            ),
            (
                "move_block_by",
                Box::new(|s, _a, b| {
                    s.move_block_by(&[b], -1, false).unwrap();
                }),
                &noop,
            ),
            (
                "move_block_to",
                Box::new(|s, a, b| {
                    s.move_block_to(&[b], Some(a), None).unwrap();
                }),
                &noop,
            ),
            (
                "toggle_completed_block",
                Box::new(|s, _a, b| {
                    s.toggle_completed_block(&[b]).unwrap();
                }),
                &noop,
            ),
            (
                "set_kind_block",
                Box::new(|s, _a, b| {
                    s.set_kind_block(&[b], NodeKind::PromptDraft).unwrap();
                }),
                &noop,
            ),
        ];

        for (label, step, prep) in steps {
            // Put b back beside a so every step starts from the same shape, then let the
            // step's own prep move it where it needs to be.
            s.move_to(b, None, Some(a)).unwrap();
            s.set_kind(b, NodeKind::BulletPoint).unwrap();
            prep(&mut s, a, b);
            let old = age(&mut s, &[a, b]);
            step(&mut s, a, b);
            let (content, structure) = clocks(&s, b);
            assert!(structure > old, "{label} must stamp the structure clock");
            assert_eq!(
                content, old,
                "{label} must NOT stamp the content clock — a move that moved it would \
                 carry stale text over concurrent typing on another device"
            );
        }
    }

    /// T7's local half: a gap-exhaustion renumber sweeps a whole sibling list, and every
    /// row it touches must carry the new position forward (unstamped, the other device
    /// keeps its own positions and the two lists silently disagree) WITHOUT claiming to
    /// have retyped any of them.
    #[test]
    fn a_renumber_stamps_structure_on_every_row_it_touches() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let first = a.new_node.unwrap();
        for _ in 0..3 {
            s.append_root(NodeKind::BulletPoint).unwrap();
        }
        let roots = s.roots();
        assert_eq!(roots.len(), 4);
        // Squeeze the gap after `first` shut, so the next insert HAS to renumber. Poked
        // through `put` rather than the nodes map directly, so the sibling index stays
        // sorted (the house rule every mutation follows).
        for (i, r) in roots.iter().enumerate() {
            let mut rec = s.get(*r).unwrap().clone();
            rec.position = i as i64;
            s.put(rec);
        }
        let old = age(&mut s, &roots);
        s.insert_sibling_after(first, NodeKind::BulletPoint).unwrap();

        for r in &roots {
            assert!(
                clocks(&s, *r).1 > old,
                "every renumbered row must carry a fresh structure clock, or the other \
                 device keeps its own positions and the two lists silently disagree"
            );
        }
        for r in roots {
            let (content, _) = clocks(&s, r);
            assert_eq!(content, old, "a renumber never touches the content clock");
        }
    }

    /// T8: an undo restores a PRE-EDIT image, so without a fresh stamp the restored node
    /// arrives older than the state the hub already holds, loses the next merge, and the
    /// undo un-undoes itself.
    #[test]
    fn undo_and_redo_restamp_the_group_they_restore() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "first".into(), None, None, None).unwrap();
        // A second, non-coalescing step so there is something to undo back to: a kind
        // change, which is a STRUCTURE-group step.
        s.set_kind(a, NodeKind::Checkbox).unwrap();

        let old = age(&mut s, &[a]);
        s.undo().unwrap();
        let (content, structure) = clocks(&s, a);
        assert_eq!(s.get(a).unwrap().kind, NodeKind::BulletPoint);
        assert!(structure > old, "undo must restamp the group it restores (T8)");
        assert_eq!(content, old, "...and only that group: the text was not touched");

        let old2 = age(&mut s, &[a]);
        s.redo().unwrap();
        let (content2, structure2) = clocks(&s, a);
        assert_eq!(s.get(a).unwrap().kind, NodeKind::Checkbox);
        assert!(structure2 > old2, "redo must restamp the group it restores");
        assert_eq!(content2, old2);
    }

    /// An undo that RE-CREATES a deleted node is the case the restamp exists for: the
    /// hub only resurrects a tombstoned node when the incoming clock beats the instant
    /// it died, so the restored image must be newer than the delete that killed it.
    #[test]
    fn undoing_a_delete_restores_the_node_with_fresh_clocks() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, kid) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let kid = kid.new_node.unwrap();
        let before_delete = now_ms();
        s.delete(a).unwrap();
        assert_eq!(s.node_count(), 0);

        s.undo().unwrap();
        for id in [a, kid] {
            let (content, structure) = clocks(&s, id);
            assert!(
                content >= before_delete && structure >= before_delete,
                "a resurrected node must be newer than the delete that killed it"
            );
        }
    }

    /// A creation stamps both clocks, and the two agree — the protocol's "creation sets
    /// both = createdAt".
    #[test]
    fn creation_stamps_both_clocks_together() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let rec = s.get(a).unwrap();
        assert_eq!(rec.updated_at, rec.created_at);
        assert_eq!(rec.structure_updated_at, rec.created_at);

        // An Enter split: the source keeps its structure clock (it did not move) and the
        // new node gets both.
        let old = age(&mut s, &[a]);
        let (_, out) = s
            .commit_new_node(a, "left".into(), "right".into(), false, false)
            .unwrap();
        let b = out.new_node.unwrap();
        let (content, structure) = clocks(&s, a);
        assert!(content > old, "the split rewrote the source's text");
        assert_eq!(structure, old, "the source did not move");
        let nb = s.get(b).unwrap();
        assert_eq!(nb.updated_at, nb.structure_updated_at);
    }

    /// A fold rewrites the head's text AND its kind, so it is the one mutation that
    /// legitimately stamps both.
    #[test]
    fn merge_into_prompt_stamps_both_clocks() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "one".into(), None, None, None).unwrap();
        s.set_text(b, "two".into(), None, None, None).unwrap();
        let old = age(&mut s, &[a, b]);
        s.merge_into_prompt(&[a, b]).unwrap();
        let (content, structure) = clocks(&s, a);
        assert!(content > old && structure > old);
    }

    /// The migration's read path: a row written before the structure clock existed comes
    /// back carrying its content clock, never a 1970 timestamp that would lose every
    /// merge it ever takes part in.
    #[test]
    fn a_pre_migration_row_inherits_its_content_clock() {
        let db = persist::open_in_memory().unwrap();
        db.execute(
            "INSERT INTO nodes (id, parent, position, text, note, kind, is_completed,
               is_highlighted, is_collapsed, bold_ranges, italic_ranges, underline_ranges,
               created_at, updated_at, completed_at, structure_updated_at)
             VALUES (?1, NULL, 0, 'old row', '', 'bulletPoint', 0, 0, 0, '[]', '[]', '[]',
               1000, 7777, NULL, 0)",
            [Uuid::nil().to_string()],
        )
        .unwrap();
        let loaded = persist::load_all(&db).unwrap();
        assert_eq!(loaded[&Uuid::nil()].structure_updated_at, 7777);
    }

    // MARK: Focus pane stage

    #[test]
    fn set_stage_is_one_undo_step_and_a_noop_when_unchanged() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Checkbox).unwrap();
        let a = a.new_node.unwrap();
        assert_eq!(s.get(a).unwrap().stage, Stage::Planning, "a new node starts at Planning");
        let (d, _) = s.set_stage(a, Stage::Testing).unwrap();
        assert_eq!(d.ops.len(), 1);
        assert_eq!(s.get(a).unwrap().stage, Stage::Testing);
        // Re-selecting the current stage: no delta, no undo entry, no rev bump.
        let rev = s.rev;
        let (d, _) = s.set_stage(a, Stage::Testing).unwrap();
        assert!(d.ops.is_empty());
        assert_eq!(s.rev, rev);
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().stage, Stage::Planning);
        s.redo().unwrap();
        assert_eq!(s.get(a).unwrap().stage, Stage::Testing);
    }

    // MARK: The Project Tracker flag (set_tracker_role, D2, D3, D6, D7)

    /// A node with `text`, appended at the end of `parent`'s children (or the roots).
    fn tracker_node(s: &mut Store, parent: Option<Uuid>, kind: NodeKind, text: &str) -> Uuid {
        let (_, out) = match parent {
            None => s.append_root(kind),
            Some(p) => s.append_child(p, kind),
        }
        .unwrap();
        let id = out.new_node.unwrap();
        if !text.is_empty() {
            s.set_text(id, text.into(), None, None, None).unwrap();
        }
        id
    }

    fn role(s: &Store, id: Uuid) -> Option<TrackerRole> {
        s.get(id).unwrap().tracker_role
    }

    fn bold(s: &Store, id: Uuid) -> Vec<i64> {
        s.get(id).unwrap().bold_ranges.clone()
    }

    /// Every request the derivation does not count is refused with an error, and leaves
    /// NOTHING behind: no rev bump, no undo entry, no change to any node.
    #[test]
    fn set_tracker_role_refuses_every_ineligible_node() {
        use TrackerRole::{NotPhase, Project, Stage as St};
        let mut s = mem_store();
        let r = tracker_node(&mut s, None, NodeKind::BulletPoint, "root");
        let c = tracker_node(&mut s, Some(r), NodeKind::BulletPoint, "child");
        let g = tracker_node(&mut s, Some(c), NodeKind::BulletPoint, "grandchild");
        // A project and a stage that count, then each made dormant by moving its project
        // under a plain root: P2 / S2 / X2.
        let p2 = tracker_node(&mut s, None, NodeKind::BulletPoint, "p2");
        let s2 = tracker_node(&mut s, Some(p2), NodeKind::BulletPoint, "s2");
        let x2 = tracker_node(&mut s, Some(s2), NodeKind::BulletPoint, "x2");
        s.set_tracker_role(p2, Some(Project)).unwrap();
        s.set_tracker_role(s2, Some(St)).unwrap();
        s.move_to(p2, Some(r), None).unwrap();
        assert_eq!(role(&s, p2), Some(Project), "the moved flag stays, dormant");

        let refuse = |s: &mut Store, id: Uuid, want: TrackerRole, why: &str| {
            let (rev, undo, nodes) = (s.rev, s.undo_stack.len(), s.nodes.clone());
            let e = s.set_tracker_role(id, Some(want));
            assert!(e.is_err(), "{why}: {want:?} must be refused");
            assert_eq!((s.rev, s.undo_stack.len()), (rev, undo), "{why}: no commit");
            assert!(s.nodes == nodes, "{why}: no node changed");
        };
        refuse(&mut s, c, Project, "a project must be a root node");
        refuse(&mut s, g, Project, "nor deeper");
        refuse(&mut s, r, St, "a root is no stage");
        refuse(&mut s, c, St, "a child of a plain root");
        refuse(&mut s, r, NotPhase, "a root is never a phase");
        refuse(&mut s, c, NotPhase, "a child of a plain node is no phase");
        refuse(&mut s, g, NotPhase, "nor a grandchild");
        refuse(&mut s, x2, St, "a child of a dormant stage");
        refuse(&mut s, s2, St, "a child of a dormant project (it already carries the flag)");
        refuse(&mut s, x2, NotPhase, "a child of a dormant stage is no phase");
        refuse(&mut s, p2, Project, "a dormant project, still not a root");

        // Now count R: a project's child that is not a stage has no phases, and a
        // project's grandchild is never a stage.
        s.set_tracker_role(r, Some(Project)).unwrap();
        refuse(&mut s, c, NotPhase, "a child of a project is no phase");
        refuse(&mut s, g, St, "a child of a plain project child");
        refuse(&mut s, g, NotPhase, "a child of a plain project child is no phase");

        let missing = Uuid::new_v4();
        assert!(s.set_tracker_role(missing, Some(Project)).is_err());
        assert!(s.set_tracker_role(missing, None).is_err());
    }

    /// Set and clear, each one STRUCTURE-stamped commit of one node; clearing is allowed
    /// on any node, a dormant flag included; setting the flag a node already has is a no-op
    /// (no delta, no rev bump, no undo entry), as `set_stage`'s is.
    #[test]
    fn set_tracker_role_sets_and_clears_and_an_unchanged_set_is_a_noop() {
        use TrackerRole::{NotPhase, Project, Stage as St};
        let mut s = mem_store();
        let p = tracker_node(&mut s, None, NodeKind::BulletPoint, "");
        let st = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "");
        let x = tracker_node(&mut s, Some(st), NodeKind::Checkbox, "");
        assert_eq!(role(&s, p), None, "a new node has no role");

        for (id, want) in [(p, Some(Project)), (st, Some(St)), (x, Some(NotPhase))] {
            let old = age(&mut s, &[id]);
            let (d, out) = s.set_tracker_role(id, want).unwrap();
            assert_eq!(role(&s, id), want);
            assert_eq!(d.ops.len(), 1, "{want:?}: one node, its texts are empty");
            assert!(!out.moved && out.new_node.is_none() && out.expand.is_empty());
            let (content, structure) = clocks(&s, id);
            assert!(structure > old, "{want:?} stamps the structure clock");
            assert_eq!(content, old, "{want:?} with nothing to bold leaves the content clock");

            let (rev, undo) = (s.rev, s.undo_stack.len());
            let (d, _) = s.set_tracker_role(id, want).unwrap();
            assert!(d.ops.is_empty(), "{want:?} again is a no-op");
            assert_eq!((s.rev, s.undo_stack.len()), (rev, undo));
        }

        // Clearing: the stage flag first, which leaves X's notPhase dormant — and a dormant
        // flag can still be cleared.
        s.set_tracker_role(st, None).unwrap();
        assert_eq!(role(&s, st), None);
        let old = age(&mut s, &[x]);
        let (d, _) = s.set_tracker_role(x, None).unwrap();
        assert_eq!((role(&s, x), d.ops.len()), (None, 1), "a dormant flag clears");
        assert!(clocks(&s, x).1 > old);
        let (rev, undo) = (s.rev, s.undo_stack.len());
        let (d, _) = s.set_tracker_role(x, None).unwrap();
        assert!(d.ops.is_empty() && s.rev == rev && s.undo_stack.len() == undo, "None again");
        s.set_tracker_role(p, None).unwrap();
        assert_eq!(role(&s, p), None);
    }

    /// D6: a promotion bolds the promoted node's whole text in the SAME commit — one undo
    /// entry, one ⌘Z restoring the role AND the bold, one redo re-applying both — and the
    /// bold, being content, stamps the content clock so it carries in a merge.
    #[test]
    fn a_promotion_and_its_bold_are_one_undo_step() {
        let mut s = mem_store();
        let p = tracker_node(&mut s, None, NodeKind::BulletPoint, "Alpha");
        let old = age(&mut s, &[p]);
        let undo = s.undo_stack.len();
        let (d, _) = s.set_tracker_role(p, Some(TrackerRole::Project)).unwrap();
        assert_eq!(d.ops.len(), 1, "the role and the bold are one node's one upsert");
        assert_eq!(s.undo_stack.len(), undo + 1, "one undo entry");
        assert_eq!((role(&s, p), bold(&s, p)), (Some(TrackerRole::Project), vec![0, 5]));
        let (content, structure) = clocks(&s, p);
        assert!(content > old && structure > old, "the bold stamps content, the role structure");

        s.undo().unwrap();
        assert_eq!((role(&s, p), bold(&s, p)), (None, vec![]), "one ⌘Z takes back both");
        assert_eq!(s.undo_stack.len(), undo);
        s.redo().unwrap();
        assert_eq!((role(&s, p), bold(&s, p)), (Some(TrackerRole::Project), vec![0, 5]));

        // ⌘B un-bolds as usual, and clearing then setting again (a re-promotion) bolds it
        // again: the node is newly a project then.
        s.toggle_bold_block(&[p]).unwrap();
        assert_eq!(bold(&s, p), Vec::<i64>::new());
        s.set_tracker_role(p, None).unwrap();
        assert_eq!(bold(&s, p), Vec::<i64>::new(), "a demotion never bolds");
        s.set_tracker_role(p, Some(TrackerRole::Project)).unwrap();
        assert_eq!(bold(&s, p), vec![0, 5]);
    }

    /// Already bold end to end — whatever shape the runs take — means no change at all:
    /// the runs and the content clock stay as they were. A partial bold is merged into one
    /// whole-text run.
    #[test]
    fn a_node_already_bold_end_to_end_is_left_alone() {
        let mut s = mem_store();
        let a = tracker_node(&mut s, None, NodeKind::BulletPoint, "Alpha");
        s.set_text(a, "Alpha".into(), Some(vec![2, 3, 0, 2]), None, None).unwrap();
        let old = age(&mut s, &[a]);
        s.set_tracker_role(a, Some(TrackerRole::Project)).unwrap();
        assert_eq!(bold(&s, a), vec![2, 3, 0, 2], "covered: the runs are not rewritten");
        assert_eq!(clocks(&s, a).0, old, "and the content clock does not move");

        let b = tracker_node(&mut s, None, NodeKind::BulletPoint, "Bravo one");
        s.set_text(b, "Bravo one".into(), Some(vec![1, 2, 6, 1]), None, None).unwrap();
        s.set_tracker_role(b, Some(TrackerRole::Project)).unwrap();
        assert_eq!(bold(&s, b), vec![0, 9], "a partial bold merges into one whole run");
    }

    /// An empty text gets no run — the editor bolds the first text typed into it (Phase
    /// 2) — so the commit is the role alone.
    #[test]
    fn an_empty_text_gets_no_bold_run() {
        let mut s = mem_store();
        let p = tracker_node(&mut s, None, NodeKind::BulletPoint, "");
        let st = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "");
        let x = tracker_node(&mut s, Some(st), NodeKind::BulletPoint, "");
        let old = age(&mut s, &[p, st, x]);
        s.set_tracker_role(p, Some(TrackerRole::Project)).unwrap();
        let (d, _) = s.set_tracker_role(st, Some(TrackerRole::Stage)).unwrap();
        assert_eq!(d.ops.len(), 1, "the stage alone: its empty phase child is not touched");
        for id in [p, st, x] {
            assert_eq!(bold(&s, id), Vec::<i64>::new());
        }
        assert_eq!(clocks(&s, x), (old, old), "the empty phase is not even touched");
    }

    /// Bold runs are UTF-16 code units: a text with surrogate pairs, a skin-tone modifier
    /// and an accent is bolded over its UTF-16 length — not its bytes, not its chars.
    #[test]
    fn the_bold_covers_the_whole_text_in_utf16_units() {
        let mut s = mem_store();
        let text = "Ship 🚀 it 👍🏽 — café";
        let p = tracker_node(&mut s, None, NodeKind::BulletPoint, text);
        let units = text.encode_utf16().count() as i64;
        assert_ne!(units, text.len() as i64, "the text's bytes differ");
        assert_ne!(units, text.chars().count() as i64, "and so do its chars");
        s.set_tracker_role(p, Some(TrackerRole::Project)).unwrap();
        assert_eq!(bold(&s, p), vec![0, units]);
    }

    /// Making a node a stage bolds the children that BECOME its phases in the same commit,
    /// never a divider child or a notPhase child; one ⌘Z takes all of it back.
    #[test]
    fn making_a_stage_bolds_its_phases_but_not_a_divider_or_a_not_phase_child() {
        use TrackerRole::{NotPhase, Project, Stage as St};
        let mut s = mem_store();
        let p = tracker_node(&mut s, None, NodeKind::BulletPoint, "Project");
        let st = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "Build");
        let x1 = tracker_node(&mut s, Some(st), NodeKind::Checkbox, "one");
        let div = tracker_node(&mut s, Some(st), NodeKind::Line, "");
        s.set_text(div, "---".into(), None, None, None).unwrap(); // a divider WITH text
        let n = tracker_node(&mut s, Some(st), NodeKind::BulletPoint, "skip");
        let x2 = tracker_node(&mut s, Some(st), NodeKind::PromptDraft, "two");
        let grand = tracker_node(&mut s, Some(x1), NodeKind::BulletPoint, "under a phase");
        s.set_tracker_role(p, Some(Project)).unwrap();

        // First promotion: every non-divider child is a phase and is bolded with the stage.
        let (d, _) = s.set_tracker_role(st, Some(St)).unwrap();
        assert_eq!(d.ops.len(), 4, "the stage and its three phases, in one commit");
        for (id, len) in [(st, 5), (x1, 3), (n, 4), (x2, 3)] {
            assert_eq!(bold(&s, id), vec![0, len]);
        }
        assert_eq!(bold(&s, div), Vec::<i64>::new(), "a divider is never a phase");
        assert_eq!(bold(&s, grand), Vec::<i64>::new(), "a phase's child is nothing");

        // Take N out of the phases, demote the stage, un-bold the children with ⌘B, and
        // make it a stage again: only the children that become phases are bolded.
        s.set_tracker_role(n, Some(NotPhase)).unwrap();
        s.set_tracker_role(st, None).unwrap();
        s.toggle_bold_block(&[x1, n, x2]).unwrap();
        for id in [x1, n, x2] {
            assert_eq!(bold(&s, id), Vec::<i64>::new());
        }
        let undo = s.undo_stack.len();
        s.set_tracker_role(st, Some(St)).unwrap();
        assert_eq!(s.undo_stack.len(), undo + 1);
        assert_eq!((bold(&s, x1), bold(&s, x2)), (vec![0, 3], vec![0, 3]));
        assert_eq!(bold(&s, n), Vec::<i64>::new(), "a notPhase child is not a phase");
        assert_eq!(bold(&s, div), Vec::<i64>::new());
        assert_eq!(bold(&s, st), vec![0, 5], "the stage kept its bold");

        s.undo().unwrap();
        assert_eq!(role(&s, st), None);
        for id in [x1, n, x2] {
            assert_eq!(bold(&s, id), Vec::<i64>::new(), "one ⌘Z un-bolds the phases too");
        }
        s.redo().unwrap();
        assert_eq!((role(&s, st), bold(&s, x1), bold(&s, x2)), (Some(St), vec![0, 3], vec![0, 3]));

        // Make Phase (clearing notPhase) makes N newly a phase: bolded.
        s.set_tracker_role(n, None).unwrap();
        assert_eq!(bold(&s, n), vec![0, 4]);

        // A divider flagged a project counts (D3 limits only phases by kind), but it has no
        // text of its own to bold — as ⌘B on a block skips one.
        let dp = tracker_node(&mut s, None, NodeKind::Line, "");
        s.set_text(dp, "---".into(), None, None, None).unwrap();
        s.set_tracker_role(dp, Some(Project)).unwrap();
        assert_eq!(tracker::derive(&s).role(dp), Some(tracker::EffectiveRole::Project));
        assert_eq!(bold(&s, dp), Vec::<i64>::new());
    }

    /// A restored flag wakes what it held: a project made again brings back its stages
    /// and their phases, every one newly tracked, so every one is bolded.
    #[test]
    fn a_restored_project_bolds_the_stages_and_phases_it_wakes() {
        use TrackerRole::{Project, Stage as St};
        let mut s = mem_store();
        let p = tracker_node(&mut s, None, NodeKind::BulletPoint, "P");
        let st = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "S");
        let x = tracker_node(&mut s, Some(st), NodeKind::BulletPoint, "X");
        s.set_tracker_role(p, Some(Project)).unwrap();
        s.set_tracker_role(st, Some(St)).unwrap();
        s.set_tracker_role(p, None).unwrap(); // the stage flag stays on S, dormant
        s.toggle_bold_block(&[p]).unwrap();
        s.toggle_bold_block(&[st]).unwrap();
        s.toggle_bold_block(&[x]).unwrap();
        assert_eq!((bold(&s, p), bold(&s, st), bold(&s, x)), (vec![], vec![], vec![]));
        let (d, _) = s.set_tracker_role(p, Some(Project)).unwrap();
        assert_eq!(d.ops.len(), 3);
        assert_eq!((bold(&s, p), bold(&s, st), bold(&s, x)), (vec![0, 1], vec![0, 1], vec![0, 1]));
    }

    /// ⌘B's un-bold stands against a set that does not NEWLY track the node: a stage
    /// renumbered by a new stage above it, and a phase renumbered by a sibling taken out
    /// of the phases, keep their kind, so they stay un-bolded.
    #[test]
    fn an_unbolded_node_is_not_rebolded_by_a_set_that_does_not_newly_track_it() {
        use TrackerRole::{NotPhase, Project, Stage as St};
        let mut s = mem_store();
        let p = tracker_node(&mut s, None, NodeKind::BulletPoint, "P");
        let s0 = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "zero");
        let s1 = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "first");
        let y = tracker_node(&mut s, Some(s1), NodeKind::BulletPoint, "why");
        let x = tracker_node(&mut s, Some(s1), NodeKind::BulletPoint, "ex");
        s.set_tracker_role(p, Some(Project)).unwrap();
        s.set_tracker_role(s1, Some(St)).unwrap();
        s.toggle_bold_block(&[s1]).unwrap();
        s.toggle_bold_block(&[y, x]).unwrap();
        assert_eq!((bold(&s, s1), bold(&s, x)), (vec![], vec![]));

        // S0 above S1 becomes stage 1, S1 stage 2.
        s.set_tracker_role(s0, Some(St)).unwrap();
        assert_eq!(bold(&s, s0), vec![0, 4], "the new stage is bolded");
        assert_eq!(bold(&s, s1), Vec::<i64>::new(), "the renumbered stage is not");
        assert_eq!(bold(&s, x), Vec::<i64>::new());
        // Y out of the phases: X goes from phase 2 to phase 1, and stays un-bolded.
        s.set_tracker_role(y, Some(NotPhase)).unwrap();
        assert_eq!((bold(&s, x), bold(&s, y)), (vec![], vec![]));
        let t = tracker::derive(&s);
        assert!(matches!(
            t.role(s1),
            Some(tracker::EffectiveRole::Stage { number: 2, .. })
        ));
        assert!(matches!(
            t.role(x),
            Some(tracker::EffectiveRole::Phase { number: 1, .. })
        ));
    }

    /// The role and its bold are written to SQLite with the commit, so a reopened store
    /// reads them back — a cleared role as none.
    #[test]
    fn a_reopened_store_reads_the_tracker_role_back() {
        use TrackerRole::{NotPhase, Project, Stage as St};
        let dir = tempdir::TempDir::new("pf-tracker").unwrap();
        let path = dir.path().join("promptflow.sqlite");
        let (p, st, x, cleared) = {
            let mut s = Store::open(&path).unwrap();
            let p = tracker_node(&mut s, None, NodeKind::BulletPoint, "Project");
            let st = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "Stage");
            let x = tracker_node(&mut s, Some(st), NodeKind::BulletPoint, "out");
            let cleared = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "was a stage");
            s.set_tracker_role(p, Some(Project)).unwrap();
            s.set_tracker_role(st, Some(St)).unwrap();
            s.set_tracker_role(x, Some(NotPhase)).unwrap();
            s.set_tracker_role(cleared, Some(St)).unwrap();
            s.set_tracker_role(cleared, None).unwrap();
            (p, st, x, cleared)
        };
        let s = Store::open(&path).unwrap();
        assert_eq!(role(&s, p), Some(Project));
        assert_eq!(role(&s, st), Some(St));
        assert_eq!(role(&s, x), Some(NotPhase));
        assert_eq!(role(&s, cleared), None);
        assert_eq!((bold(&s, p), bold(&s, st), bold(&s, x)), (vec![0, 7], vec![0, 5], vec![0, 3]));
    }

    // MARK: D6 on local structural edits (step 1.6): every gesture's `commit` runs the bold

    /// What a gesture can change about a node that D6 cares about: its place, kind, words,
    /// bold and flag (the clocks are left out — undo and redo restamp them).
    type Shape = (Option<Uuid>, i64, NodeKind, String, Vec<i64>, Option<TrackerRole>);

    fn shapes(s: &Store) -> HashMap<Uuid, Shape> {
        s.nodes
            .values()
            .map(|r| {
                let shape = (r.parent, r.position, r.kind, r.text.clone(), r.bold_ranges.clone(), r.tracker_role);
                (r.id, shape)
            })
            .collect()
    }

    /// Runs `gesture` and asserts what D6 promises of it: ONE undo entry, one ⌘Z putting
    /// every node back as it was (the bold included, a node the gesture created gone), and
    /// one redo re-applying exactly what the gesture left — the bold once, not again.
    fn one_step<R>(s: &mut Store, gesture: impl FnOnce(&mut Store) -> R) -> R {
        let before = shapes(s);
        let undo = s.undo_stack.len();
        let out = gesture(s);
        assert_eq!(s.undo_stack.len(), undo + 1, "the gesture and its bold are ONE undo entry");
        let after = shapes(s);
        s.undo().unwrap();
        assert_eq!(shapes(s), before, "one ⌘Z takes back the edit and its bold together");
        s.redo().unwrap();
        assert_eq!(shapes(s), after, "one redo re-applies both, the bold exactly once");
        out
    }

    /// Project "Project" ▸ stage "Stage" ▸ phases "one" and "two" (checkboxes), every one
    /// bolded by its promotion.
    fn tracked_stage(s: &mut Store) -> (Uuid, Uuid, Uuid, Uuid) {
        let p = tracker_node(s, None, NodeKind::BulletPoint, "Project");
        let st = tracker_node(s, Some(p), NodeKind::BulletPoint, "Stage");
        let x1 = tracker_node(s, Some(st), NodeKind::Checkbox, "one");
        let x2 = tracker_node(s, Some(st), NodeKind::Checkbox, "two");
        s.set_tracker_role(p, Some(TrackerRole::Project)).unwrap();
        s.set_tracker_role(st, Some(TrackerRole::Stage)).unwrap();
        assert_eq!((bold(s, x1), bold(s, x2)), (vec![0, 3], vec![0, 3]));
        (p, st, x1, x2)
    }

    /// `id`'s number if it is a phase now, as the derivation reads the store.
    fn phase_number(s: &Store, id: Uuid) -> Option<u32> {
        match tracker::derive(s).role(id) {
            Some(tracker::EffectiveRole::Phase { number, .. }) => Some(number),
            _ => None,
        }
    }

    fn effective(s: &Store, id: Uuid) -> Option<tracker::RoleKind> {
        tracker::derive(s).role(id).map(tracker::EffectiveRole::kind)
    }

    /// Clear `ids`' bold as ⌘B would leave it, keeping their text.
    fn unbold(s: &mut Store, ids: &[Uuid]) {
        for id in ids {
            let text = s.get(*id).unwrap().text.clone();
            s.set_text(*id, text, Some(Vec::new()), None, None).unwrap();
        }
    }

    /// Enter in a phase (`commit_new_node`) makes a new phase. At the end of the text it is
    /// empty, so it gets no run (the editor bolds what is typed into it, Phase 2). A split
    /// "abc|def" hands the tail to the new phase with exactly the runs it had: those words
    /// were a phase's already, so a phase the user un-bolded stays un-bolded in both halves,
    /// and a bold one stays bold. Enter at the START of an un-bolded phase — the everyday way
    /// to open a row above it, which hands the WHOLE text to the new node — therefore never
    /// re-bolds its words (D6: "⌘B un-bolds as usual and it stays un-bolded"), nor does
    /// Enter at the start of an un-bolded expanded stage, whose words go to its new first
    /// phase. A split of an untracked row in a stage (a `notPhase` child) makes a node newly
    /// created there, and that one D6 bolds. Enter on an expanded stage makes its new FIRST
    /// phase, and the other ways a new node is made there (the drilled "+", a row's "+", the
    /// sibling a completion adds) make an empty phase too. Each is one ⌘Z.
    #[test]
    fn enter_in_a_phase_makes_a_new_phase_and_a_split_carries_its_runs() {
        let mut s = mem_store();
        let (_p, st, x1, x2) = tracked_stage(&mut s);
        unbold(&mut s, &[x1]);
        s.set_text(x1, "abcdef".into(), None, None, None).unwrap();

        let out = one_step(&mut s, |s| {
            s.commit_new_node(x1, "abcdef".into(), String::new(), false, false).unwrap().1
        });
        let n = out.new_node.unwrap();
        assert_eq!((s.get(n).unwrap().parent, phase_number(&s, n)), (Some(st), Some(2)));
        assert_eq!(bold(&s, n), Vec::<i64>::new(), "an empty new phase gets no run");
        assert_eq!(bold(&s, x1), Vec::<i64>::new(), "the head is no new phase: its un-bold stands");
        s.delete(n).unwrap();

        let out = one_step(&mut s, |s| {
            s.commit_new_node(x1, "abc".into(), "def".into(), false, false).unwrap().1
        });
        let m = out.new_node.unwrap();
        assert_eq!((s.get(m).unwrap().text.as_str(), phase_number(&s, m)), ("def", Some(2)));
        assert_eq!(bold(&s, m), Vec::<i64>::new(), "the tail was a phase's words: its un-bold stands");
        assert_eq!(bold(&s, x1), Vec::<i64>::new(), "and the head is left as it was");

        // Enter at the start of the un-bolded phase: an empty row above, the words below in
        // the new node, still un-bolded.
        let out = one_step(&mut s, |s| {
            s.commit_new_node(x1, String::new(), "abc".into(), false, false).unwrap().1
        });
        let k = out.new_node.unwrap();
        assert_eq!(s.ordered_children(st)[..3], [x1, k, m]);
        assert_eq!((s.get(x1).unwrap().text.as_str(), bold(&s, x1)), ("", vec![]));
        assert_eq!((s.get(k).unwrap().text.as_str(), phase_number(&s, k)), ("abc", Some(2)));
        assert_eq!(bold(&s, k), Vec::<i64>::new(), "Enter at the start never re-bolds the words");

        // A phase bold end to end: the tail carries its share of the run, already bold end
        // to end, so it stays exactly as the split made it.
        s.set_text(x2, "twofold".into(), Some(vec![0, 7]), None, None).unwrap();
        let out = one_step(&mut s, |s| {
            s.commit_new_node(x2, "two".into(), "fold".into(), false, false).unwrap().1
        });
        let f = out.new_node.unwrap();
        assert_eq!((bold(&s, x2), bold(&s, f), phase_number(&s, f)), (vec![0, 3], vec![0, 4], Some(5)));

        // Enter on the stage itself, expanded: its new first phase.
        let out = one_step(&mut s, |s| {
            s.commit_new_node(st, "Stage".into(), String::new(), true, false).unwrap().1
        });
        let first = out.new_node.unwrap();
        assert_eq!(s.ordered_children(st)[0], first);
        assert_eq!((phase_number(&s, first), bold(&s, first)), (Some(1), vec![]));

        // Enter at the start of the expanded stage the user un-bolded: its words go to a new
        // first phase (the flag stays on the stage row, never inherited: D2), un-bolded.
        unbold(&mut s, &[st]);
        let out = one_step(&mut s, |s| {
            s.commit_new_node(st, String::new(), "Stage".into(), true, false).unwrap().1
        });
        let g = out.new_node.unwrap();
        assert_eq!(s.ordered_children(st)[0], g);
        assert_eq!((s.get(g).unwrap().text.as_str(), phase_number(&s, g)), ("Stage", Some(1)));
        assert_eq!(bold(&s, g), Vec::<i64>::new(), "the stage's words were tracked: no re-bold");
        assert_eq!(role(&s, st), Some(TrackerRole::Stage));

        // A split of a row taken out of the phases: its tail is a node newly created in the
        // stage, so D6 bolds it, on its creation stamp.
        let nb = tracker_node(&mut s, Some(st), NodeKind::Checkbox, "notes");
        s.set_tracker_role(nb, Some(TrackerRole::NotPhase)).unwrap();
        assert_eq!((phase_number(&s, nb), bold(&s, nb)), (None, vec![]));
        let t0 = now_ms();
        let out = one_step(&mut s, |s| {
            s.commit_new_node(nb, "no".into(), "tes".into(), false, false).unwrap().1
        });
        let t = out.new_node.unwrap();
        assert!(phase_number(&s, t).is_some(), "the tail is a phase");
        assert_eq!((bold(&s, t), bold(&s, nb)), (vec![0, 3], vec![]), "a new phase's words: bolded");
        assert!(clocks(&s, t).0 >= t0, "on the stamp of its creation");

        // The drilled "+", a row's "+" on a phase, and a completion's new sibling.
        let made = [
            one_step(&mut s, |s| s.append_child(st, NodeKind::Checkbox).unwrap().1),
            one_step(&mut s, |s| s.insert_new_node_relative(x2, false, false).unwrap().1),
            one_step(&mut s, |s| s.insert_sibling_after(m, NodeKind::Checkbox).unwrap().1),
        ];
        for out in made {
            let id = out.new_node.unwrap();
            assert!(phase_number(&s, id).is_some(), "created in the stage: a phase");
            assert_eq!(bold(&s, id), Vec::<i64>::new(), "empty: no run");
        }
    }

    /// Tab into a stage (`indent`, `indent_block`): a node indented under a stage is its new
    /// LAST phase and is bolded — its own children are nothing, and stay as they were — and
    /// a block indented there bolds every member, in one ⌘Z with the move.
    #[test]
    fn indenting_into_a_stage_bolds_each_new_phase() {
        let mut s = mem_store();
        let (p, st, _x1, x2) = tracked_stage(&mut s);
        unbold(&mut s, &[x2]);
        let y = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "why");
        let kid = tracker_node(&mut s, Some(y), NodeKind::BulletPoint, "under why");

        one_step(&mut s, |s| s.indent(y, false).unwrap());
        assert_eq!(s.ordered_children(st).last(), Some(&y));
        assert_eq!((phase_number(&s, y), bold(&s, y)), (Some(3), vec![0, 3]));
        assert_eq!(bold(&s, kid), Vec::<i64>::new(), "a phase's child is nothing");
        assert_eq!(bold(&s, x2), Vec::<i64>::new(), "a phase already there is not re-bolded");

        let b1 = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "bee");
        let b2 = tracker_node(&mut s, Some(p), NodeKind::PromptDraft, "sea");
        one_step(&mut s, |s| s.indent_block(&[b1, b2], false).unwrap());
        assert_eq!((phase_number(&s, b1), phase_number(&s, b2)), (Some(4), Some(5)));
        assert_eq!((bold(&s, b1), bold(&s, b2)), (vec![0, 3], vec![0, 3]));
    }

    /// ⇧Tab into a stage (`outdent`, `outdent_block`): a phase's child is nothing, and
    /// outdented it becomes a phase of the stage right after its old parent — bolded; a
    /// block of them bolds each.
    #[test]
    fn outdenting_a_phases_children_into_the_stage_bolds_them() {
        let mut s = mem_store();
        let (_p, st, x1, x2) = tracked_stage(&mut s);
        let c = tracker_node(&mut s, Some(x1), NodeKind::BulletPoint, "see");
        let d = tracker_node(&mut s, Some(x1), NodeKind::BulletPoint, "dee");
        let e = tracker_node(&mut s, Some(x1), NodeKind::Checkbox, "ee");
        assert_eq!(phase_number(&s, c), None);

        one_step(&mut s, |s| s.outdent(c).unwrap());
        assert_eq!(s.ordered_children(st), vec![x1, c, x2]);
        assert_eq!((phase_number(&s, c), bold(&s, c)), (Some(2), vec![0, 3]));

        one_step(&mut s, |s| s.outdent_block(&[d, e]).unwrap());
        assert_eq!(s.ordered_children(st), vec![x1, d, e, c, x2]);
        assert_eq!((bold(&s, d), bold(&s, e)), (vec![0, 3], vec![0, 2]));
    }

    /// A drop into a stage (`move_to`, `move_block_to`): the dropped node is a new phase and
    /// is bolded, its own children are not; a block dropped there bolds every member. A
    /// stage-flagged node dropped back into a project wakes with its phases, and a
    /// project-flagged node dropped back to the roots wakes with its stages and phases —
    /// every one newly tracked, so every one bolded, in the drop's one ⌘Z.
    #[test]
    fn a_drop_into_a_stage_bolds_it_and_a_block_drop_bolds_each() {
        use TrackerRole::{Project, Stage as St};
        let mut s = mem_store();
        let (p, st, x1, _x2) = tracked_stage(&mut s);
        let r = tracker_node(&mut s, None, NodeKind::BulletPoint, "Inbox");
        let z = tracker_node(&mut s, Some(r), NodeKind::BulletPoint, "zed");
        let zc = tracker_node(&mut s, Some(z), NodeKind::BulletPoint, "zed's child");
        let a = tracker_node(&mut s, Some(r), NodeKind::Checkbox, "alpha");
        let b = tracker_node(&mut s, Some(r), NodeKind::Checkbox, "bravo");

        one_step(&mut s, |s| s.move_to(z, Some(st), Some(x1)).unwrap());
        assert_eq!((phase_number(&s, z), bold(&s, z)), (Some(2), vec![0, 3]));
        assert_eq!(bold(&s, zc), Vec::<i64>::new(), "the dropped node's child is nothing");

        one_step(&mut s, |s| s.move_block_to(&[a, b], Some(st), None).unwrap());
        assert_eq!((phase_number(&s, a), phase_number(&s, b)), (Some(1), Some(2)));
        assert_eq!((bold(&s, a), bold(&s, b)), (vec![0, 5], vec![0, 5]));

        // A stage dragged out of its project goes dormant with its phases; ⌘B'd plain, then
        // dropped back into the project, it and its phase are newly tracked.
        let later = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "Later");
        let lx = tracker_node(&mut s, Some(later), NodeKind::BulletPoint, "someday");
        s.set_tracker_role(later, Some(St)).unwrap();
        s.move_to(later, Some(r), None).unwrap();
        assert_eq!((role(&s, later), effective(&s, later)), (Some(St), None), "dormant");
        unbold(&mut s, &[later, lx]);
        one_step(&mut s, |s| s.move_to(later, Some(p), Some(st)).unwrap());
        assert_eq!((effective(&s, later), phase_number(&s, lx)), (Some(tracker::RoleKind::Stage), Some(1)));
        assert_eq!((bold(&s, later), bold(&s, lx)), (vec![0, 5], vec![0, 7]));

        // A project dragged under a plain root and back again.
        let p2 = tracker_node(&mut s, None, NodeKind::BulletPoint, "Two");
        let s2 = tracker_node(&mut s, Some(p2), NodeKind::BulletPoint, "Build");
        let x = tracker_node(&mut s, Some(s2), NodeKind::Checkbox, "ship");
        s.set_tracker_role(p2, Some(Project)).unwrap();
        s.set_tracker_role(s2, Some(St)).unwrap();
        s.move_to(p2, Some(r), None).unwrap();
        assert!(tracker::derive(&s).role(x).is_none(), "the whole project is dormant");
        unbold(&mut s, &[p2, s2, x]);
        one_step(&mut s, |s| s.move_to(p2, None, Some(r)).unwrap());
        assert_eq!(phase_number(&s, x), Some(1));
        assert_eq!((bold(&s, p2), bold(&s, s2), bold(&s, x)), (vec![0, 3], vec![0, 5], vec![0, 4]));
    }

    /// Undo of a bolding move: one ⌘Z puts the node back where it was WITH the bold it had
    /// (a partial run here, not none), and redo re-applies the move and the bold exactly
    /// once — redo restores the commit's image; it never runs D6 again.
    #[test]
    fn undo_of_a_bolding_move_restores_the_old_bold_and_redo_reapplies_it_once() {
        let mut s = mem_store();
        let (_p, st, x1, _x2) = tracked_stage(&mut s);
        let r = tracker_node(&mut s, None, NodeKind::BulletPoint, "Inbox");
        let z = tracker_node(&mut s, Some(r), NodeKind::BulletPoint, "zebra");
        s.set_text(z, "zebra".into(), Some(vec![1, 2]), None, None).unwrap();
        let undo = s.undo_stack.len();

        s.move_to(z, Some(st), Some(x1)).unwrap();
        assert_eq!((s.get(z).unwrap().parent, bold(&s, z)), (Some(st), vec![0, 5]));
        assert_eq!(s.undo_stack.len(), undo + 1);

        let d = s.undo().unwrap();
        assert_eq!((s.get(z).unwrap().parent, bold(&s, z)), (Some(r), vec![1, 2]));
        assert_eq!(d.ops.len(), 1, "one node: its place and its bold");
        let d = s.redo().unwrap();
        assert_eq!((s.get(z).unwrap().parent, bold(&s, z)), (Some(st), vec![0, 5]));
        assert_eq!(d.ops.len(), 1);
        assert_eq!((s.undo_stack.len(), s.redo_stack.len()), (undo + 1, 0));

        s.undo().unwrap();
        assert_eq!(bold(&s, z), vec![1, 2], "a second round trip lands on the same states");
        s.redo().unwrap();
        assert_eq!(bold(&s, z), vec![0, 5]);
    }

    /// D6's bold is content no one typed, caused by a structural gesture, so it moves the
    /// content clock by the LEAST step — one past the clock the node had — never to "now":
    /// it then beats every version this device has seen and loses to typing another device
    /// made since (the two-clock rule; `sync_e2e`'s drag and promotion cases show it through
    /// the hub). That holds for a drag into a stage, a promotion, the phases a new stage
    /// makes and the stages and phases a re-promotion wakes, and for ⌘Z and redo of each,
    /// which restamp the bold-only node one step past the live clock again. The gesture's
    /// own structure stamp is "now" as ever.
    #[test]
    fn d6_bold_moves_the_content_clock_one_step_past_what_the_gesture_saw() {
        use TrackerRole::{Project, Stage as St};
        let mut s = mem_store();
        let (p, st, x1, _x2) = tracked_stage(&mut s);
        let r = tracker_node(&mut s, None, NodeKind::BulletPoint, "Inbox");
        let z = tracker_node(&mut s, Some(r), NodeKind::BulletPoint, "zed");

        // A drag into a stage, its ⌘Z and its redo.
        let old = age(&mut s, &[z]);
        let t0 = now_ms();
        s.move_to(z, Some(st), Some(x1)).unwrap();
        let (content, structure) = clocks(&s, z);
        assert_eq!((bold(&s, z), content), (vec![0, 3], old + 1), "the bold: one step past what it saw");
        assert!(structure >= t0, "the drag itself: now, on the structure clock");
        s.undo().unwrap();
        assert_eq!((bold(&s, z), clocks(&s, z).0), (vec![], old + 2), "⌘Z: one step past the live clock");
        s.redo().unwrap();
        assert_eq!((bold(&s, z), clocks(&s, z).0), (vec![0, 3], old + 3), "redo: one more");

        // A promotion, and the phases the new stage makes.
        let q = tracker_node(&mut s, None, NodeKind::BulletPoint, "Queue");
        let qs = tracker_node(&mut s, Some(q), NodeKind::BulletPoint, "Doing");
        let qx = tracker_node(&mut s, Some(qs), NodeKind::Checkbox, "task");
        let old = age(&mut s, &[q, qs, qx]);
        s.set_tracker_role(q, Some(Project)).unwrap();
        assert_eq!((bold(&s, q), clocks(&s, q).0), (vec![0, 5], old + 1));
        s.set_tracker_role(qs, Some(St)).unwrap();
        assert_eq!((bold(&s, qs), clocks(&s, qs).0), (vec![0, 5], old + 1));
        assert_eq!((bold(&s, qx), clocks(&s, qx).0), (vec![0, 4], old + 1), "a phase the stage made");

        // The stages and phases a re-promotion wakes, each one step past its own clock.
        s.set_tracker_role(p, None).unwrap();
        unbold(&mut s, &[st, x1]);
        let old = age(&mut s, &[st]);
        let x1_old = clocks(&s, x1).0;
        let undo = s.undo_stack.len();
        s.set_tracker_role(p, Some(Project)).unwrap();
        assert_eq!((bold(&s, st), clocks(&s, st).0), (vec![0, 5], old + 1));
        assert_eq!((bold(&s, x1), clocks(&s, x1).0), (vec![0, 3], x1_old + 1));
        assert_eq!(s.undo_stack.len(), undo + 1);
        s.undo().unwrap();
        assert_eq!((bold(&s, st), clocks(&s, st).0), (vec![], old + 2));
        assert_eq!((bold(&s, x1), clocks(&s, x1).0), (vec![], x1_old + 2));
    }

    /// A template (`apply_template`) replaces a row's whole text and clears its runs — but
    /// on a project, stage or phase it gives the new text the bold the row had as a whole
    /// (D6): an EMPTY tracked row gets it bold end to end (the first text put into one
    /// starts bold), a tracked row bold end to end stays so, and one the user un-bolded
    /// stays un-bolded. An untracked row's runs are cleared as ever. One ⌘Z each.
    #[test]
    fn a_template_on_a_tracked_row_keeps_its_whole_text_bold() {
        let mut s = mem_store();
        let (p, st, x1, x2) = tracked_stage(&mut s);
        let body = "Template body"; // 13 units
        let empty = tracker_node(&mut s, Some(st), NodeKind::PromptDraft, "");
        unbold(&mut s, &[x2]);
        let plain = tracker_node(&mut s, None, NodeKind::PromptDraft, "plain");
        s.set_text(plain, "plain".into(), Some(vec![0, 5]), None, None).unwrap();
        for (label, id, want) in [
            ("an empty phase", empty, vec![0, 13]),
            ("a bold phase", x1, vec![0, 13]),
            ("a bold stage", st, vec![0, 13]),
            ("a bold project", p, vec![0, 13]),
            ("an un-bolded phase", x2, vec![]),
            ("an untracked row", plain, vec![]),
        ] {
            one_step(&mut s, |s| drop(s.apply_template(id, body.into()).unwrap()));
            assert_eq!(s.get(id).unwrap().text, body, "{label}");
            assert_eq!(bold(&s, id), want, "{label}");
        }
    }

    /// A divider in a stage made another kind (`set_kind`) becomes a phase and is bolded. A
    /// divider can carry text: ⌘4 turns a row into one and keeps its words. The other way, a
    /// phase made a divider stops being a phase, and nothing is bolded or un-bolded. Only
    /// `set_kind` can make a divider a text kind: the UI's ⌘1/2/3 never converts one and
    /// `set_kind_block` skips one (pinned below), so today no gesture reaches it except
    /// through the store — and an undo of a ⌘4 is a restore, not a gesture.
    #[test]
    fn a_divider_in_a_stage_made_another_kind_becomes_a_bolded_phase() {
        let mut s = mem_store();
        let (_p, st, _x1, x2) = tracked_stage(&mut s);
        one_step(&mut s, |s| s.set_kind(x2, NodeKind::Line).unwrap());
        assert_eq!(phase_number(&s, x2), None, "a divider is no phase");
        assert_eq!((s.get(x2).unwrap().text.as_str(), bold(&s, x2)), ("two", vec![0, 3]));

        unbold(&mut s, &[x2]);
        let (d, _) = s.set_kind_block(&[x2], NodeKind::Checkbox).unwrap();
        assert!(d.ops.is_empty(), "a block kind change skips a divider");
        one_step(&mut s, |s| s.set_kind(x2, NodeKind::Checkbox).unwrap());
        assert_eq!((phase_number(&s, x2), bold(&s, x2)), (Some(2), vec![0, 3]));

        // A divider made in the stage with no words: a phase with an empty text, no run.
        let l = tracker_node(&mut s, Some(st), NodeKind::Line, "");
        one_step(&mut s, |s| s.set_kind(l, NodeKind::BulletPoint).unwrap());
        assert_eq!((phase_number(&s, l), bold(&s, l)), (Some(3), vec![]));
    }

    /// What newly tracks nobody bolds nothing, so the phases the user un-bolded stay
    /// un-bolded and no content clock moves: Opt-Up / Opt-Down and a drag within the stage
    /// (a reorder only renumbers), a block reordered, a phase dragged to ANOTHER stage (a
    /// phase still), a completion, a kind change between two text kinds, and a delete that
    /// renumbers the rest. Opt-Up / Opt-Down never changes a node's parent (`move_by` and
    /// `move_block_by` reorder within the list), so it can never carry a node into a stage:
    /// a plain project child moved past a stage is still one.
    #[test]
    fn reorders_and_other_gestures_that_track_nobody_new_bold_nothing() {
        let mut s = mem_store();
        let (p, st, x1, x2) = tracked_stage(&mut s);
        let x3 = tracker_node(&mut s, Some(st), NodeKind::Checkbox, "three");
        let st2 = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "Second");
        s.set_tracker_role(st2, Some(TrackerRole::Stage)).unwrap();
        let y = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "plain");
        unbold(&mut s, &[x1, x2, x3, y]);

        type Gesture = Box<dyn Fn(&mut Store)>;
        let gestures: Vec<(&str, Gesture)> = vec![
            ("Opt-Up in the stage", Box::new(move |s| drop(s.move_by(x3, -1, false).unwrap()))),
            ("Opt-Down in the stage", Box::new(move |s| drop(s.move_by(x1, 1, false).unwrap()))),
            ("a block Opt-Down", Box::new(move |s| drop(s.move_block_by(&[x1, x3], 1, false).unwrap()))),
            ("a drag within the stage", Box::new(move |s| drop(s.move_to(x1, Some(st), None).unwrap()))),
            (
                "a block drag within it",
                Box::new(move |s| drop(s.move_block_to(&[x1, x3], Some(st), Some(x2)).unwrap())),
            ),
            ("Opt-Up past a stage", Box::new(move |s| drop(s.move_by(y, -1, false).unwrap()))),
            ("Opt-Up past another", Box::new(move |s| drop(s.move_by(y, -1, false).unwrap()))),
            ("a phase to another stage", Box::new(move |s| drop(s.move_to(x2, Some(st2), None).unwrap()))),
            ("a completion", Box::new(move |s| drop(s.toggle_completed(x1).unwrap()))),
            ("a block completion", Box::new(move |s| drop(s.toggle_completed_block(&[x1, x3]).unwrap()))),
            ("a kind change", Box::new(move |s| drop(s.set_kind(x3, NodeKind::PromptDraft).unwrap()))),
            ("a delete", Box::new(move |s| drop(s.delete(x1).unwrap()))),
        ];
        for (label, gesture) in gestures {
            let live: Vec<Uuid> = [x1, x2, x3, y].into_iter().filter(|id| s.get(*id).is_some()).collect();
            let old = age(&mut s, &live);
            let undo = s.undo_stack.len();
            gesture(&mut s);
            assert_eq!(s.undo_stack.len(), undo + 1, "{label} did something");
            for id in live.iter().filter(|id| s.get(**id).is_some()) {
                assert_eq!(bold(&s, *id), Vec::<i64>::new(), "{label} bolded nobody");
                assert_eq!(clocks(&s, *id).0, old, "{label} moved no content clock");
            }
        }
        assert_eq!((s.get(y).unwrap().parent, effective(&s, y)), (Some(p), None));
        assert_eq!(s.ordered_children(p)[0], y, "Opt-Up carried it past both stages, into neither");
        assert_eq!(phase_number(&s, x2), Some(1), "the moved phase is stage 2's first phase");
    }

    /// A remote change never bolds anything (D6): a node another device moved into a
    /// stage, a node it created there, and the phases its stage promotion makes are all
    /// phases here, and un-bolded — `apply_remote` never reaches `commit`. Nor is it an undo
    /// step.
    #[test]
    fn a_remote_change_that_makes_phases_bolds_nothing() {
        use promptflow_core::wire::{WireNode, WireOp};
        let mut s = sync_store();
        let (p, st, _x1, x2) = tracked_stage(&mut s);
        let r = tracker_node(&mut s, None, NodeKind::BulletPoint, "Inbox");
        let z = tracker_node(&mut s, Some(r), NodeKind::BulletPoint, "zed");
        let cand = tracker_node(&mut s, Some(p), NodeKind::BulletPoint, "Candidate");
        let ck = tracker_node(&mut s, Some(cand), NodeKind::Checkbox, "kid");
        let later = now_ms() + 10_000;

        let mut moved = WireNode::from(s.get(z).unwrap());
        moved.parent = Some(st);
        moved.position = s.get(x2).unwrap().position + GAP;
        moved.structure_updated_at = later;
        let born_rec = NodeRec::new("born".into(), NodeKind::Checkbox, Some(st), moved.position + GAP);
        let born = born_rec.id;
        let mut promoted = WireNode::from(s.get(cand).unwrap());
        promoted.tracker_role = Some(TrackerRole::Stage);
        promoted.structure_updated_at = later;
        let undo = s.undo_stack.len();
        s.apply_remote(
            &[WireOp::upsert(moved), WireOp::upsert(WireNode::from(&born_rec)), WireOp::upsert(promoted)],
            None,
            &[],
        )
        .unwrap();

        assert_eq!((phase_number(&s, z), phase_number(&s, born)), (Some(3), Some(4)));
        assert_eq!((effective(&s, cand), phase_number(&s, ck)), (Some(tracker::RoleKind::Stage), Some(1)));
        for id in [z, born, cand, ck] {
            assert_eq!(bold(&s, id), Vec::<i64>::new(), "a remote change bolds nothing");
        }
        assert!(s.undo_stack.len() <= undo, "and makes no undo step");
    }

    /// An outline with no tracker flag never has a bold run touched by a structural edit:
    /// every gesture's commit runs D6, and where nothing counts nothing is newly tracked.
    /// Partial runs on every node, then each structural mutation in turn; every node that
    /// was there before keeps its runs exactly, and — but for the node Enter splits, which
    /// is retyped by design — its content clock.
    #[test]
    fn a_role_less_outline_never_has_its_bold_touched() {
        let mut s = mem_store();
        let a = tracker_node(&mut s, None, NodeKind::BulletPoint, "alpha");
        let b = tracker_node(&mut s, None, NodeKind::Checkbox, "bravo");
        let c = tracker_node(&mut s, Some(b), NodeKind::BulletPoint, "charlie");
        let d = tracker_node(&mut s, Some(b), NodeKind::PromptDraft, "delta");
        let e = tracker_node(&mut s, Some(c), NodeKind::BulletPoint, "echo");
        let l = tracker_node(&mut s, Some(b), NodeKind::BulletPoint, "line");
        s.set_kind(l, NodeKind::Line).unwrap(); // ⌘4 keeps the words
        let runs: Vec<(Uuid, Vec<i64>)> = vec![
            (a, vec![0, 2]),
            (b, vec![1, 3]),
            (c, vec![2, 4]),
            (d, vec![]),
            (e, vec![0, 1, 3, 1]),
            (l, vec![0, 4]),
        ];
        for (id, r) in &runs {
            let text = s.get(*id).unwrap().text.clone();
            s.set_text(*id, text, Some(r.clone()), None, None).unwrap();
        }
        let before_runs: HashMap<Uuid, Vec<i64>> = runs.iter().map(|(id, _)| (*id, bold(&s, *id))).collect();

        type Gesture = Box<dyn Fn(&mut Store)>;
        let gestures: Vec<(&str, Option<Uuid>, Gesture)> = vec![
            (
                "Enter",
                Some(a),
                Box::new(move |s| {
                    drop(s.commit_new_node(a, "alpha".into(), String::new(), false, false).unwrap())
                }),
            ),
            ("+ on a parent", None, Box::new(move |s| drop(s.insert_new_node_relative(b, false, false).unwrap()))),
            ("drilled +", None, Box::new(move |s| drop(s.append_child(c, NodeKind::Checkbox).unwrap()))),
            (
                "a completion's sibling",
                None,
                Box::new(move |s| drop(s.insert_sibling_after(e, NodeKind::Checkbox).unwrap())),
            ),
            ("indent", None, Box::new(move |s| drop(s.indent(d, false).unwrap()))),
            ("outdent", None, Box::new(move |s| drop(s.outdent(d).unwrap()))),
            ("indent a block", None, Box::new(move |s| drop(s.indent_block(&[d, l], false).unwrap()))),
            ("outdent a block", None, Box::new(move |s| drop(s.outdent_block(&[d, l]).unwrap()))),
            ("Opt-Down", None, Box::new(move |s| drop(s.move_by(c, 1, false).unwrap()))),
            ("Opt-Down a block", None, Box::new(move |s| drop(s.move_block_by(&[c, d], 1, false).unwrap()))),
            ("a drop", None, Box::new(move |s| drop(s.move_to(e, Some(a), None).unwrap()))),
            ("a block drop", None, Box::new(move |s| drop(s.move_block_to(&[c, d], None, Some(a)).unwrap()))),
            ("a divider made a bullet", None, Box::new(move |s| drop(s.set_kind(l, NodeKind::BulletPoint).unwrap()))),
            ("a bullet made a divider", None, Box::new(move |s| drop(s.set_kind(l, NodeKind::Line).unwrap()))),
            ("a delete", None, Box::new(move |s| drop(s.delete(e).unwrap()))),
        ];
        for (label, retyped, gesture) in gestures {
            let live: Vec<Uuid> = runs.iter().map(|(id, _)| *id).filter(|id| s.get(*id).is_some()).collect();
            let old = age(&mut s, &live);
            let undo = s.undo_stack.len();
            gesture(&mut s);
            assert_eq!(s.undo_stack.len(), undo + 1, "{label} did something");
            for id in live.iter().filter(|id| s.get(**id).is_some()) {
                assert_eq!(bold(&s, *id), before_runs[id], "{label} left every run alone");
                if retyped != Some(*id) {
                    assert_eq!(clocks(&s, *id).0, old, "{label} moved no content clock");
                }
            }
        }
        assert!(tracker::derive(&s).is_empty());
    }

    /// What no gesture made never bolds: a seed (`insert_tree`, the welcome and demo seeds'
    /// path) and an import (`replace_all`) of an outline whose flags make a project, a
    /// stage and a phase are written exactly as given, with no run added.
    #[test]
    fn a_seeded_or_imported_tracked_outline_is_written_as_given() {
        let recs = {
            let mut p = NodeRec::new("Project".into(), NodeKind::BulletPoint, None, 0);
            p.tracker_role = Some(TrackerRole::Project);
            let mut st = NodeRec::new("Stage".into(), NodeKind::BulletPoint, Some(p.id), 0);
            st.tracker_role = Some(TrackerRole::Stage);
            let x = NodeRec::new("Phase".into(), NodeKind::Checkbox, Some(st.id), 0);
            vec![p, st, x]
        };
        let x = recs[2].id;
        type Writer = Box<dyn Fn(&mut Store, Vec<NodeRec>)>;
        let writes: Vec<(&str, Writer)> = vec![
            ("a seed", Box::new(|s, r| drop(s.insert_tree(r).unwrap()))),
            ("an import", Box::new(|s, r| drop(s.replace_all(r).unwrap()))),
        ];
        for (label, write) in writes {
            let mut s = mem_store();
            write(&mut s, recs.clone());
            assert_eq!(phase_number(&s, x), Some(1), "{label}: the flags count");
            for rec in &recs {
                assert_eq!(bold(&s, rec.id), Vec::<i64>::new(), "{label} adds no run");
            }
        }
    }

    /// D6's bold runs from ONE place, the local gesture's `commit`, and nothing that is not a
    /// gesture reaches it: no remote apply, undo, redo, import, seed, archive sweep or
    /// focus-order migration calls `commit` or the helper. Read off this file's own source
    /// (the code above the tests), so a path that calls the helper directly, or a
    /// non-gesture path that commits through `commit`, fails here.
    #[test]
    fn d6_bold_runs_only_from_the_local_commit() {
        let src: &'static str = include_str!("store.rs");
        let code = &src[..src.find("#[cfg(test)]\nmod tests").unwrap()];
        // A method's body: from its `fn` to the brace that closes it at the impl's indent.
        let body = |name: &str| -> &'static str {
            let at = code.find(&format!("fn {name}(")).unwrap_or_else(|| panic!("no fn {name}"));
            let rest = &code[at..];
            &rest[..rest.find("\n    }\n").unwrap()]
        };
        assert_eq!(code.matches("fn bold_newly_tracked(").count(), 1);
        assert_eq!(code.matches("bold_newly_tracked()").count(), 1, "ONE call");
        assert!(body("commit").contains("self.bold_newly_tracked();"), "the call is in `commit`");
        for name in [
            "apply_remote_inner",
            "apply_push_answer",
            "apply_snapshot",
            "apply_bootstrap",
            "undo",
            "redo",
            "import",
            "insert_tree",
            "delete_archived",
            "migrate_focus_order",
            "commit_unattended",
            "commit_with",
            "commit_plan",
        ] {
            let b = body(name);
            assert!(!b.contains("self.commit("), "{name} must not commit through the gesture commit");
            assert!(!b.contains("bold_newly_tracked"), "{name} must not run D6's bold");
        }
    }

    /// "Default stage for a new bullet is always Planning" — so a node split off a staged
    /// one, or created beside it, never inherits the stage the way it inherits the kind.
    /// `n` roots, each pinned in turn.
    fn pinned_roots(s: &mut Store, n: usize) -> Vec<Uuid> {
        (0..n)
            .map(|i| {
                let (_, out) = s.append_root(NodeKind::BulletPoint).unwrap();
                let id = out.new_node.unwrap();
                s.set_text(id, format!("n{i}"), None, None, None).unwrap();
                s.set_highlighted(id, true).unwrap();
                id
            })
            .collect()
    }

    fn focus_positions(s: &Store, ids: &[Uuid]) -> Vec<Option<i64>> {
        ids.iter().map(|id| s.get(*id).unwrap().focus_position).collect()
    }

    #[test]
    fn pinning_appends_and_every_unpin_clears_the_place() {
        let mut s = mem_store();
        let ids = pinned_roots(&mut s, 3);
        assert_eq!(s.focus_members(), ids);
        assert_eq!(focus_positions(&s, &ids), vec![Some(GAP), Some(2 * GAP), Some(3 * GAP)]);
        s.set_highlighted(ids[1], false).unwrap();
        assert_eq!(s.get(ids[1]).unwrap().focus_position, None);
        s.set_highlighted(ids[1], true).unwrap();
        assert_eq!(s.focus_members(), vec![ids[0], ids[2], ids[1]], "a re-pin goes last");
        // Completing un-pins, by either completion path, and takes the place with it.
        s.toggle_completed(ids[0]).unwrap();
        s.toggle_completed_block(&[ids[2]]).unwrap();
        for id in [ids[0], ids[2]] {
            let r = s.get(id).unwrap();
            assert!(!r.is_highlighted && r.focus_position.is_none());
        }
        assert_eq!(s.focus_members(), vec![ids[1]]);
    }

    #[test]
    fn move_focus_stamps_only_the_moved_node_and_is_one_undo_step() {
        let mut s = mem_store();
        let ids = pinned_roots(&mut s, 4);
        let (d, _) = s.move_focus(ids[1], Some(ids[0])).unwrap();
        assert!(d.ops.is_empty(), "a move to where it already is emits nothing");
        let old = age(&mut s, &ids);
        let (d, _) = s.move_focus(ids[3], Some(ids[0])).unwrap();
        assert_eq!(d.ops.len(), 1, "only the moved node is written");
        assert_eq!(s.focus_members(), vec![ids[0], ids[3], ids[1], ids[2]]);
        assert_eq!(s.get(ids[3]).unwrap().focus_position, Some(GAP + GAP / 2));
        for id in [ids[0], ids[1], ids[2]] {
            assert_eq!(clocks(&s, id), (old, old), "a neighbour is never restamped");
        }
        let (_, structure) = clocks(&s, ids[3]);
        assert!(structure > old);
        assert_eq!(clocks(&s, ids[3]).0, old, "and the content clock never moves");
        // The top and the bottom need no neighbour on the far side.
        s.move_focus(ids[2], None).unwrap();
        assert_eq!(s.focus_members(), vec![ids[2], ids[0], ids[3], ids[1]]);
        s.move_focus(ids[0], Some(ids[1])).unwrap();
        assert_eq!(s.focus_members(), vec![ids[2], ids[3], ids[1], ids[0]]);
        s.undo().unwrap();
        assert_eq!(s.focus_members(), vec![ids[2], ids[0], ids[3], ids[1]], "one ⌘Z, one move");
        // Only pinned nodes have a place to move to or after.
        let (_, loose) = s.append_root(NodeKind::BulletPoint).unwrap();
        let loose = loose.new_node.unwrap();
        assert!(s.move_focus(loose, None).is_err());
        assert!(s.move_focus(ids[0], Some(loose)).is_err());
    }

    #[test]
    fn a_drop_below_an_unpositioned_pin_places_only_the_unpositioned_run() {
        let mut s = mem_store();
        let ids = pinned_roots(&mut s, 3);
        // ids[1] was pinned by a peer that predates positions: it sorts after the rest.
        s.nodes.get_mut(&ids[1]).unwrap().focus_position = None;
        assert_eq!(s.focus_members(), vec![ids[0], ids[2], ids[1]], "unpositioned sorts last");
        let old = age(&mut s, &ids);
        s.move_focus(ids[0], Some(ids[1])).unwrap();
        assert_eq!(s.focus_members(), vec![ids[2], ids[1], ids[0]]);
        assert_eq!(clocks(&s, ids[2]), (old, old), "a positioned member above is never touched");
        assert_eq!(focus_positions(&s, &[ids[1], ids[0]]), vec![Some(4 * GAP), Some(5 * GAP)]);
        assert!(clocks(&s, ids[1]).1 > old && clocks(&s, ids[0]).1 > old);
    }

    #[test]
    fn a_tie_or_worn_gap_respaces_only_the_window_around_the_drop() {
        let mut s = mem_store();
        let ids = pinned_roots(&mut s, 6);
        // Two pins collided on one position (two devices pinned while offline), far from
        // the top and the bottom of the pane.
        let set = |s: &mut Store, i: usize, p: i64| s.nodes.get_mut(&ids[i]).unwrap().focus_position = Some(p);
        set(&mut s, 2, 3 * GAP);
        set(&mut s, 3, 3 * GAP);
        let members = s.focus_members();
        let (lo, hi) = (members[2], members[3]); // the tied pair, in id order
        let old = age(&mut s, &ids);
        s.move_focus(ids[5], Some(lo)).unwrap();
        let after = s.focus_members();
        assert_eq!(after[2..5], [lo, ids[5], hi], "the drop lands between the tied pair");
        let stamped: Vec<Uuid> = ids.iter().copied().filter(|id| clocks(&s, *id).1 > old).collect();
        assert!(stamped.contains(&ids[5]));
        assert!(stamped.len() <= 3, "a local window, never the pane: {} stamped", stamped.len());
        assert_eq!(clocks(&s, ids[0]), (old, old), "the far end of the pane is untouched");
        // Strictly increasing afterwards, so the next drop anywhere is a midpoint again.
        let pos: Vec<i64> = after.iter().map(|id| s.get(*id).unwrap().focus_position.unwrap()).collect();
        assert!(pos.windows(2).all(|w| w[0] < w[1]), "{pos:?}");
    }

    #[test]
    fn undo_stamps_only_the_clock_group_it_restores() {
        let mut s = mem_store();
        let a = pinned_roots(&mut s, 2)[0];
        // A structure-only step (a stage click): its undo must not move the CONTENT clock,
        // or ⌘Z would re-assert this device's text over typing made elsewhere since.
        s.set_stage(a, Stage::Testing).unwrap();
        let old = age(&mut s, &[a]);
        s.undo().unwrap();
        let (content, structure) = clocks(&s, a);
        assert_eq!(content, old, "a structure undo leaves the content clock alone");
        assert!(structure > old, "and stamps the group it restored (T8)");
        // And the mirror: a text-only step's undo leaves the STRUCTURE clock alone.
        s.set_text(a, "retyped".into(), None, None, None).unwrap();
        let old = age(&mut s, &[a]);
        s.undo().unwrap();
        let (content, structure) = clocks(&s, a);
        assert!(content > old);
        assert_eq!(structure, old);
        // An undone DELETE brings the node back with both clocks fresh.
        s.delete(a).unwrap();
        s.undo().unwrap();
        let (content, structure) = clocks(&s, a);
        assert!(content > old && structure > old);
    }

    #[test]
    fn new_nodes_never_inherit_a_focus_position() {
        let mut s = mem_store();
        let a = pinned_roots(&mut s, 1)[0];
        let (_, split) = s.commit_new_node(a, "n".into(), "0".into(), false, false).unwrap();
        let (_, sib) = s.insert_sibling_after(a, NodeKind::BulletPoint).unwrap();
        let (_, child) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        for id in [split.new_node, sib.new_node, child.new_node] {
            let r = s.get(id.unwrap()).unwrap();
            assert!(!r.is_highlighted && r.focus_position.is_none());
        }
        assert_eq!(s.get(a).unwrap().focus_position, Some(GAP), "the source keeps its own");
    }

    #[test]
    fn migrate_focus_order_runs_once_and_never_stamps_anything() {
        let mut s = mem_store();
        let ids = pinned_roots(&mut s, 4);
        let (_, loose) = s.append_root(NodeKind::BulletPoint).unwrap();
        let loose = loose.new_node.unwrap();
        // A store from before positions — except one node pinned (and placed) since.
        for id in &ids[..3] {
            s.nodes.get_mut(id).unwrap().focus_position = None;
        }
        s.nodes.get_mut(&ids[3]).unwrap().focus_position = Some(5 * GAP);
        let old = age(&mut s, &ids);
        // The device's old list: out of order, with a deleted id, an unpinned one and a
        // duplicate in it. Only pinned ids it names count, once, in its order.
        let legacy = [ids[2], Uuid::new_v4(), ids[0], loose, ids[2]];
        let d = s.migrate_focus_order(&legacy).unwrap();
        assert_eq!(d.ops.len(), 3, "exactly the three unpositioned pins are written");
        assert_eq!(s.focus_members(), vec![ids[3], ids[2], ids[0], ids[1]]);
        for id in &ids {
            assert_eq!(clocks(&s, *id), (old, old), "the migration moves no clock, ever");
        }
        assert!(s.get(loose).unwrap().focus_position.is_none());
        // ⌘Z cannot reach the migration: no undo or redo step touching a node it placed
        // survives (steps about other nodes — creating `loose` — are left alone).
        let placed: HashSet<Uuid> = ids[..3].iter().copied().collect();
        let touches = |e: &UndoEntry| e.changes.iter().any(|c| placed.contains(&c.id));
        assert!(!s.undo_stack.iter().any(touches) && !s.redo_stack.iter().any(touches));
        assert!(d.can_undo, "the unrelated steps are still there");
        assert_eq!(s.get_setting(FOCUS_ORDER_MIGRATED).as_deref(), Some("1"));
        let again = s.migrate_focus_order(&[ids[1], ids[0]]).unwrap();
        assert!(again.ops.is_empty(), "every later call, from any window, is a no-op");
        assert_eq!(s.focus_members(), vec![ids[3], ids[2], ids[0], ids[1]]);
    }

    #[test]
    fn migrate_focus_order_with_nothing_to_place_still_records_itself() {
        let mut s = mem_store();
        assert!(s.migrate_focus_order(&[Uuid::new_v4()]).unwrap().ops.is_empty());
        assert_eq!(s.get_setting(FOCUS_ORDER_MIGRATED).as_deref(), Some("1"));
    }

    #[test]
    fn new_nodes_never_inherit_a_stage() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Checkbox).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "leftright".into(), None, None, None).unwrap();
        s.set_stage(a, Stage::Deploying).unwrap();
        let (_, split) = s
            .commit_new_node(a, "left".into(), "right".into(), false, false)
            .unwrap();
        let (_, sib) = s.insert_sibling_after(a, NodeKind::Checkbox).unwrap();
        let (_, child) = s.append_child(a, NodeKind::Checkbox).unwrap();
        for id in [split.new_node, sib.new_node, child.new_node] {
            assert_eq!(s.get(id.unwrap()).unwrap().stage, Stage::Planning);
        }
        // …nor the remembered Executing choice.
        s.set_stage(a, Stage::Executing).unwrap();
        s.set_stage(a, Stage::Deploying).unwrap();
        let (_, sib) = s.insert_sibling_after(a, NodeKind::Checkbox).unwrap();
        assert!(!s.get(sib.new_node.unwrap()).unwrap().prefers_executing);
        assert_eq!(s.get(a).unwrap().stage, Stage::Deploying, "the source keeps its own");
    }

    #[test]
    fn a_stage_persists_through_the_commit() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_stage(a, Stage::Executing).unwrap();
        let loaded = persist::load_all(&s.db).unwrap();
        assert_eq!(loaded[&a].stage, Stage::Executing);
    }

    /// Building and Executing share the selector's second slot, but they are two stored
    /// values: flipping between them is a real change (one delta, one undo step), not a
    /// no-op the "unchanged" guard swallows, and each survives the SQLite round trip.
    #[test]
    fn building_and_executing_are_distinct_stages() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_stage(a, Stage::Building).unwrap();
        assert_eq!(persist::load_all(&s.db).unwrap()[&a].stage, Stage::Building);
        let (d, _) = s.set_stage(a, Stage::Executing).unwrap();
        assert_eq!(d.ops.len(), 1, "the label flip is a real mutation");
        assert_eq!(persist::load_all(&s.db).unwrap()[&a].stage, Stage::Executing);
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().stage, Stage::Building, "one ⌘Z undoes just the flip");
    }

    /// The Building/Executing choice OUTLIVES the slot: Executing → Testing → Planning keeps
    /// remembering Executing, Building forgets it again, and ⌘Z steps the memory back with
    /// the stage — one undo step for both, never one for each.
    #[test]
    fn the_building_slot_remembers_its_last_choice() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Checkbox).unwrap();
        let a = a.new_node.unwrap();
        let at = |s: &Store| {
            let r = s.get(a).unwrap();
            (r.stage, r.prefers_executing)
        };
        assert_eq!(at(&s), (Stage::Planning, false), "a new node has never chosen Executing");
        s.set_stage(a, Stage::Building).unwrap();
        assert_eq!(at(&s), (Stage::Building, false));
        s.set_stage(a, Stage::Executing).unwrap();
        assert_eq!(at(&s), (Stage::Executing, true));
        s.set_stage(a, Stage::Testing).unwrap();
        assert_eq!(at(&s), (Stage::Testing, true), "leaving the slot keeps the choice");
        s.set_stage(a, Stage::Planning).unwrap();
        assert_eq!(at(&s), (Stage::Planning, true), "…across any number of moves outside it");
        assert!(persist::load_all(&s.db).unwrap()[&a].prefers_executing, "and it persists");
        s.set_stage(a, Stage::Building).unwrap();
        assert_eq!(at(&s), (Stage::Building, false), "choosing Building again forgets it");
        s.undo().unwrap();
        assert_eq!(at(&s), (Stage::Planning, true), "one ⌘Z restores the stage AND the memory");
        s.undo().unwrap();
        s.undo().unwrap();
        assert_eq!(at(&s), (Stage::Executing, true));
        s.undo().unwrap();
        assert_eq!(at(&s), (Stage::Building, false));
    }

    /// A node stored at Executing before the memory existed has `prefers_executing` false.
    /// While it is in the slot that is harmless (the stage itself is what reads), and the
    /// first move out records what it LEAVES — so it keeps Executing with no migration.
    #[test]
    fn a_node_left_at_executing_before_the_memory_keeps_it_on_leaving() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::Checkbox).unwrap();
        let a = a.new_node.unwrap();
        s.set_stage(a, Stage::Executing).unwrap();
        // What a pre-field row loads as: the stage, and no memory.
        s.nodes.get_mut(&a).unwrap().prefers_executing = false;
        s.set_stage(a, Stage::Deploying).unwrap();
        let r = s.get(a).unwrap();
        assert_eq!((r.stage, r.prefers_executing), (Stage::Deploying, true));
    }

    // MARK: Sync client (the outbox, and the remote-apply path)
    //
    // The wire-level scenarios live in the server crate's matrix; these pin the parts
    // that only exist on THIS side — that a local edit queues and a remote one does not,
    // and that a remote apply cannot corrupt the undo stack.

    use promptflow_core::wire::{WireNode, WireOp};

    /// A store that has SEEDED a hub (the state `seed_for_hub` leaves) and is switched on —
    /// the phase every ordinary outbox test runs in.
    fn sync_store() -> Store {
        let mut s = mem_store();
        s.set_setting(crate::sync::URL_KEY, "http://127.0.0.1:1").unwrap();
        s.set_setting(crate::sync::MODE_KEY, "seed").unwrap();
        s.set_setting(crate::sync::SEEDED_KEY, "1").unwrap();
        s.set_setting(crate::sync::HUB_ID_KEY, "hub-a").unwrap();
        s.set_sync_enabled(true).unwrap();
        assert_eq!(s.sync_phase(), SyncPhase::Seeded);
        s
    }

    fn queued(s: &Store) -> Vec<(Uuid, bool)> {
        s.outbox_batch(100)
            .unwrap()
            .into_iter()
            .map(|r| (r.node_id, r.op.is_delete()))
            .collect()
    }

    #[test]
    fn local_mutations_queue_and_coalesce_per_node() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        // A typing burst is many commits but ONE queued row — the outbox holds images,
        // not a change log.
        s.set_text(a, "h".into(), None, None, None).unwrap();
        s.set_text(a, "he".into(), None, None, None).unwrap();
        s.set_text(a, "hello".into(), None, None, None).unwrap();
        assert_eq!(queued(&s), vec![(a, false)]);
        match &s.outbox_batch(10).unwrap()[0].op {
            WireOp::Upsert { node } => assert_eq!(node.text, "hello", "the LATEST image wins"),
            _ => panic!("expected an upsert"),
        }

        // A delete replaces the queued upsert.
        s.delete(a).unwrap();
        assert_eq!(queued(&s), vec![(a, true)]);

        // ...and undoing the delete replaces the queued delete right back, because the
        // node is alive again.
        s.undo().unwrap();
        assert_eq!(queued(&s), vec![(a, false)]);
    }

    #[test]
    fn nothing_queues_while_sync_is_off() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        s.set_text(a.new_node.unwrap(), "typed".into(), None, None, None)
            .unwrap();
        assert!(queued(&s).is_empty());
    }

    /// The 2026-08-12 chimera's local half: a delete made while sync is CONFIGURED but
    /// OFF must journal a tombstone, or re-enabling re-offers every live node while the
    /// hub keeps the deleted ones and the next pull resurrects them. A never-configured
    /// store still journals nothing (the test above).
    #[test]
    fn deletes_journal_while_sync_is_configured_but_off() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        // A hub URL is the configuration mark — deliberately NOT the cursor, which a
        // configure→seed→disable sequence never writes.
        s.set_setting(crate::sync::URL_KEY, "https://hub.example").unwrap();
        s.set_sync_enabled(false).unwrap();
        // Pre-existing queue rows are irrelevant here; what matters is the delete.
        s.delete(a).unwrap();
        assert!(
            queued(&s).contains(&(a, true)),
            "the off-period delete left no tombstone in the outbox: {:?}",
            queued(&s),
        );
        // An undo while still off revives the node; the tombstone must not survive to
        // kill it remotely on re-enable. enqueue_all_live's ON CONFLICT upsert is what
        // clears it — the same sweep re-enabling always runs.
        s.undo().unwrap();
        s.enqueue_all_live().unwrap();
        assert!(
            !queued(&s).iter().any(|(id, del)| *id == a && *del),
            "a stale tombstone outlived the node's restoration",
        );
    }

    /// The 2026-08-12 seed's local half: the seed's sweep must drain
    /// parents before children ACROSS push batches — batches are queue prefixes, so a
    /// global parent-first order is what keeps a chunk boundary from stranding a child
    /// on the hub as a permanently-flattened orphan.
    #[test]
    fn seed_queue_drains_parents_before_children() {
        let mut s = mem_store();
        // Several roots, each with a chain and a fanout, so uuid order would lose.
        for _ in 0..5 {
            let (_, r) = s.append_root(NodeKind::BulletPoint).unwrap();
            let r = r.new_node.unwrap();
            let (_, c1) = s.append_child(r, NodeKind::Checkbox).unwrap();
            let c1 = c1.new_node.unwrap();
            let (_, c2) = s.append_child(c1, NodeKind::Checkbox).unwrap();
            let c2 = c2.new_node.unwrap();
            s.append_child(c2, NodeKind::BulletPoint).unwrap();
            s.append_child(c1, NodeKind::BulletPoint).unwrap();
        }
        s.enqueue_all_live().unwrap();
        let rows = s.outbox_batch(10_000).unwrap();
        assert_eq!(rows.len(), 25);
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            if let promptflow_core::wire::WireOp::Upsert { node } = &row.op {
                if let Some(p) = node.parent {
                    assert!(
                        seen.contains(&p),
                        "child {} drained before its parent {p}",
                        node.id,
                    );
                }
                seen.insert(node.id);
            }
        }
    }

    // MARK: The sync phases (step 4.2)

    use crate::sync::{
        ATTENTION_KEY, BOOTSTRAPPED_KEY, CURSOR_KEY, DEVICE_KEY, ENABLED_KEY, EPOCH_KEY,
        HUB_ID_KEY, MODE_KEY, SEEDED_KEY, URL_KEY,
    };

    /// What a Join's preflight would have seen of the test server.
    fn join_target(dir: &std::path::Path) -> SyncTarget<'_> {
        SyncTarget::Join {
            backup_dir: dir,
            hub_id: "hub-j".into(),
            restore_gen: 0,
            url: "http://127.0.0.1:1".into(),
        }
    }

    /// A never-configured store with a server URL saved — what Settings ▸ Sync looks like
    /// before Seed or Join — whose window has loaded (the focus order is migrated).
    fn configurable_store() -> Store {
        let mut s = mem_store();
        s.set_setting(URL_KEY, "http://127.0.0.1:1").unwrap();
        s.migrate_focus_order(&[]).unwrap();
        s
    }

    fn sync_settings(s: &Store) -> Vec<(String, String)> {
        let mut stmt = s
            .db
            .prepare("SELECT key, value FROM settings WHERE key LIKE 'sync.%' ORDER BY key")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn snapshot_of(nodes: &[NodeRec], hub: Option<&str>, seq: i64) -> promptflow_core::wire::SnapshotResponse {
        promptflow_core::wire::SnapshotResponse {
            protocol_version: 1,
            nodes: nodes.iter().map(WireNode::from).collect(),
            templates: vec![],
            latest_seq: seq,
            hub_id: hub.map(str::to_string),
            restore_gen: None,
        }
    }

    /// The phase table, walked: Unconfigured → Seed → SeedPending → (seed) → Seeded →
    /// Leave → Unconfigured → Join → JoinPending → (bootstrap) → Joined → (an unknown hub)
    /// → NeedsAttention → Leave. Only Seeded and Joined, switched on, may push; every
    /// transition bumps the epoch.
    #[test]
    fn the_sync_phases_follow_the_table() {
        let dir = tempdir::TempDir::new("pf-phase").unwrap();
        let mut s = configurable_store();
        let pushes = |s: &Store| s.may_push().is_some();
        assert_eq!(s.sync_phase(), SyncPhase::Unconfigured);
        assert!(!pushes(&s));
        let e0 = s.sync_epoch();

        s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap();
        assert_eq!(s.sync_phase(), SyncPhase::SeedPending);
        assert!(s.sync_enabled() && !pushes(&s), "a pending seed never pushes");
        assert!(s.sync_epoch() > e0);
        let e1 = s.sync_epoch();
        assert_eq!(s.seed_for_hub(e1, "hub-a", 0).unwrap(), Some(0));
        assert_eq!(s.sync_phase(), SyncPhase::Seeded);
        assert_eq!(s.sync_hub_id(), Some("hub-a"));
        assert!(pushes(&s));
        s.set_sync_enabled(false).unwrap();
        assert!(!pushes(&s), "switched off, nothing pushes");
        assert!(s.sync_epoch() > e1, "a switch is a configuration change");
        s.set_sync_enabled(true).unwrap();

        s.configure_sync(SyncPhase::Seeded, SyncTarget::Leave).unwrap();
        assert_eq!(s.sync_phase(), SyncPhase::Unconfigured);
        assert!(!s.sync_enabled() && s.sync_hub_id().is_none());

        s.configure_sync(SyncPhase::Unconfigured, join_target(dir.path()))
            .unwrap();
        assert_eq!(s.sync_phase(), SyncPhase::JoinPending);
        assert!(s.sync_enabled() && !pushes(&s), "a pending join never pushes");
        let snap = snapshot_of(&[], Some("hub-j"), 0);
        let d = s.apply_bootstrap(s.sync_epoch(), &snap).unwrap().expect("applied");
        assert_eq!(d.origin, "sync-bootstrap");
        assert_eq!(s.sync_phase(), SyncPhase::Joined);
        assert_eq!(s.sync_cursor(), Some(0), "a joiner of an empty hub still has a cursor");
        assert!(pushes(&s));

        assert!(s.mark_needs_attention(s.sync_epoch(), "reset").unwrap());
        assert_eq!(s.sync_phase(), SyncPhase::NeedsAttention);
        assert_eq!(s.sync_attention(), Some("reset"));
        assert!(!pushes(&s), "an unknown hub stops pushing");
        s.configure_sync(SyncPhase::NeedsAttention, SyncTarget::Leave).unwrap();
        assert_eq!(s.sync_phase(), SyncPhase::Unconfigured);
        assert!(s.sync_attention().is_none());
        assert_eq!(s.sync_cursor(), None);
    }

    /// The mode is chosen once: Seed and Join only from Unconfigured, and every change is
    /// compare-and-set on the phase the caller saw.
    #[test]
    fn the_mode_is_fixed_once_chosen_and_every_change_is_compare_and_set() {
        let dir = tempdir::TempDir::new("pf-phase").unwrap();
        let mut s = configurable_store();
        s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap();
        let err = s
            .configure_sync(SyncPhase::Unconfigured, join_target(dir.path()))
            .unwrap_err();
        assert_eq!(err, CHANGED_ELSEWHERE, "a window still showing Unconfigured cannot Join");
        let err = s
            .configure_sync(SyncPhase::SeedPending, join_target(dir.path()))
            .unwrap_err();
        assert_eq!(err, ALREADY_CONFIGURED, "a pending seed cannot become a join");
        assert_eq!(s.node_count(), 0);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "nothing was even backed up");
        let e = s.sync_epoch();
        s.seed_for_hub(e, "hub-a", 0).unwrap();
        assert_eq!(
            s.configure_sync(SyncPhase::Seeded, SyncTarget::Seed).unwrap_err(),
            ALREADY_CONFIGURED,
            "the mode is fixed once pushed"
        );
        assert_eq!(
            s.configure_sync(SyncPhase::Joined, SyncTarget::Leave).unwrap_err(),
            CHANGED_ELSEWHERE
        );
        assert_eq!(s.sync_phase(), SyncPhase::Seeded);
        // A store with no mode cannot simply be switched on: there is no legacy phase.
        let mut fresh = configurable_store();
        assert!(fresh.set_sync_enabled(true).is_err());
        assert!(!fresh.sync_enabled());
    }

    #[test]
    fn seed_is_refused_until_the_focus_order_is_migrated() {
        let mut s = mem_store();
        s.set_setting(URL_KEY, "http://127.0.0.1:1").unwrap();
        let err = s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap_err();
        assert!(err.contains("focus pane's order"), "{err}");
        assert_eq!(s.sync_phase(), SyncPhase::Unconfigured);
        s.migrate_focus_order(&[]).unwrap();
        s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap();
        // And there is nothing to seed TO without a server.
        let mut bare = mem_store();
        bare.migrate_focus_order(&[]).unwrap();
        assert!(bare.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).is_err());
    }

    /// The seed, in one transaction, on a store shaped like Ryan's: a delete journal and a
    /// template journal from an earlier hub, a stale cursor, an old device id. Afterwards:
    /// both outboxes hold exactly the live world, parents first; no cursor; a fresh device
    /// id; the hub recorded. And a seed whose epoch or phase moved does nothing at all.
    #[test]
    fn seed_for_hub_purges_both_journals_drops_the_cursor_and_queues_everything() {
        let mut s = configurable_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_child(a, NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        let (_, gone) = s.append_root(NodeKind::BulletPoint).unwrap();
        s.delete(gone.new_node.unwrap()).unwrap(); // journalled: URL set, sync off
        s.save_template(None, "T", "# T", None).unwrap();
        let t = s.templates()[0].id.clone();
        s.save_template(None, "Doomed", "# D", None).unwrap();
        let doomed = s.templates().into_iter().find(|x| x.name == "Doomed").unwrap().id;
        s.delete_template(&doomed).unwrap(); // journalled too
        assert_eq!(s.outbox_delete_count(), 1);
        assert_eq!(s.template_outbox_count(), 1);
        s.set_setting(CURSOR_KEY, "1225").unwrap();
        let old_device = s.device_id().unwrap();

        s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap();
        assert_eq!(s.outbox_count(), 1, "configuring queues nothing");
        let before = sync_settings(&s);
        // A cycle that began before a configuration change does nothing.
        assert_eq!(s.seed_for_hub(s.sync_epoch() - 1, "hub-a", 0).unwrap(), None);
        assert_eq!(sync_settings(&s), before);
        assert_eq!(s.outbox_delete_count(), 1, "the stale seed purged nothing");

        assert_eq!(s.seed_for_hub(s.sync_epoch(), "hub-a", 0).unwrap(), Some(2));
        let rows = s.outbox_batch(100).unwrap();
        assert_eq!(rows.iter().map(|r| r.node_id).collect::<Vec<_>>(), vec![a, b], "parents first");
        assert!(rows.iter().all(|r| !r.op.is_delete()), "the delete journal was purged");
        let trows = s.template_outbox_batch(100).unwrap();
        assert_eq!(trows.iter().map(|r| r.template_id.clone()).collect::<Vec<_>>(), vec![t]);
        assert!(trows.iter().all(|r| matches!(r.op, promptflow_core::wire::TemplateOp::Upsert { .. })));
        assert_eq!(s.sync_cursor(), None, "the old hub's cursor is gone");
        assert_ne!(s.device_id().unwrap(), old_device, "a fresh device id");
        assert_eq!(s.sync_hub_id(), Some("hub-a"));
        assert_eq!(s.sync_phase(), SyncPhase::Seeded);
        // Done once: a second call is refused (the phase moved on).
        assert_eq!(s.seed_for_hub(s.sync_epoch(), "hub-a", 0).unwrap(), None);
    }

    /// The Join wipe: WHOLE TABLES and every `sync.*` key but the server URL and the
    /// Access client id, in one transaction, after a backup holding every node (an orphan
    /// included) and every template.
    #[test]
    fn a_join_backs_up_then_wipes_everything_but_the_server() {
        let dir = tempdir::TempDir::new("pf-join").unwrap();
        let mut s = configurable_store();
        s.set_setting(crate::sync::CLIENT_ID_KEY, "client.access").unwrap();
        s.set_setting("autoArchive", "0").unwrap();
        s.insert_tree(crate::seed::welcome_tree()).unwrap();
        let orphan = NodeRec::new("an orphan".into(), NodeKind::BulletPoint, Some(Uuid::new_v4()), 0);
        let orphan_id = orphan.id;
        s.insert_tree(vec![orphan]).unwrap();
        s.seed_templates().unwrap();
        let victim = s.roots()[0];
        s.delete(victim).unwrap(); // a journal row (URL set, off)
        let tid = s.templates()[0].id.clone();
        s.delete_template(&tid).unwrap(); // a template journal row
        let first = s.roots()[0];
        s.set_text(first, "typed".into(), None, None, None).unwrap(); // undo history
        let ids: HashSet<Uuid> = s.nodes.keys().copied().collect();
        let n = ids.len();
        let templates_before = s.templates().len();
        for (k, v) in [(CURSOR_KEY, "1225"), (HUB_ID_KEY, "old"), ("sync.templates_offered", "1")] {
            s.set_setting(k, v).unwrap();
        }
        let old_device = s.device_id().unwrap();
        assert!(s.outbox_count() > 0 && s.template_outbox_count() > 0);

        let done = s
            .configure_sync(SyncPhase::Unconfigured, join_target(dir.path()))
            .unwrap();
        // The backup holds every node — the orphan too — and every template.
        let path = done.backup.unwrap();
        assert!(path.file_name().unwrap().to_string_lossy().starts_with("pre-join-"));
        let json: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let mut count = 0;
        fn walk(v: &serde_json::Value, count: &mut usize, texts: &mut Vec<String>) {
            for e in v.as_array().unwrap() {
                *count += 1;
                texts.push(e["text"].as_str().unwrap().to_string());
                walk(&e["children"], count, texts);
            }
        }
        let mut texts = Vec::new();
        walk(&json["roots"], &mut count, &mut texts);
        assert_eq!(count, n, "every node is in the backup");
        assert!(texts.iter().any(|t| t == "an orphan"), "an orphan too: {texts:?}");
        assert_eq!(json["templates"].as_array().unwrap().len(), templates_before);
        assert!(templates_before > 0);
        assert!(crate::archive::decode(&std::fs::read_to_string(&path).unwrap()).is_ok(), "importable");
        assert!(ids.contains(&orphan_id));

        // Wiped: memory, disk, both outboxes, the templates, the history.
        let d = done.delta.unwrap();
        assert_eq!(d.ops.len(), n, "the delta deletes every removed id");
        assert!(d.ops.iter().all(|op| matches!(op, DeltaOp::Delete { id } if ids.contains(id))));
        assert_eq!(s.node_count(), 0);
        assert!(persist::load_all(&s.db).unwrap().is_empty());
        assert_eq!((s.outbox_count(), s.template_outbox_count()), (0, 0));
        assert!(s.templates().is_empty());
        assert!(s.undo_stack.is_empty() && s.redo_stack.is_empty());
        // Every sync.* key but the two, then the join's own.
        let keys: Vec<String> = sync_settings(&s).into_iter().map(|(k, _)| k).collect();
        assert_eq!(
            keys,
            vec![
                CLIENT_ID_KEY_S,
                DEVICE_KEY,
                ENABLED_KEY,
                EPOCH_KEY,
                HUB_ID_KEY,
                MODE_KEY,
                crate::sync::RESTORE_GEN_KEY,
                URL_KEY,
            ],
            "every other sync.* key is gone"
        );
        assert_ne!(s.device_id().unwrap(), old_device, "a fresh device id");
        assert_eq!(s.get_setting(MODE_KEY).as_deref(), Some("join"));
        assert_eq!(s.get_setting(crate::templates::SEEDED_KEY).as_deref(), Some("1"));
        assert_eq!(s.get_setting(FOCUS_ORDER_MIGRATED).as_deref(), Some("1"));
        assert_eq!(s.get_setting("autoArchive").as_deref(), Some("0"), "non-sync settings stay");
        assert_eq!(s.get_setting(URL_KEY).as_deref(), Some("http://127.0.0.1:1"));
        // Nothing ever re-seeds the templates on the joiner.
        assert_eq!(s.seed_templates().unwrap(), 0);
        assert!(!s.auto_archive_allowed_here() && !s.welcome_seed_allowed_here());
    }

    const CLIENT_ID_KEY_S: &str = crate::sync::CLIENT_ID_KEY;

    /// BACKUP FIRST: a Join whose backup cannot be written touches nothing.
    #[test]
    fn a_join_whose_backup_fails_changes_nothing() {
        let dir = tempdir::TempDir::new("pf-join").unwrap();
        let blocker = dir.path().join("a-file");
        std::fs::write(&blocker, "not a directory").unwrap();
        let mut s = configurable_store();
        s.insert_tree(crate::seed::welcome_tree()).unwrap();
        s.seed_templates().unwrap();
        let (n, t, before) = (s.node_count(), s.templates().len(), sync_settings(&s));
        let err = s
            .configure_sync(
                SyncPhase::Unconfigured,
                join_target(&blocker.join("Archive")),
            )
            .unwrap_err();
        assert!(!err.is_empty());
        assert_eq!((s.node_count(), s.templates().len()), (n, t));
        assert_eq!(persist::load_all(&s.db).unwrap().len(), n);
        assert_eq!(sync_settings(&s), before);
        assert_eq!(s.sync_phase(), SyncPhase::Unconfigured);
    }

    /// While JoinPending EVERY commit queues, switched on or off: the store was just
    /// wiped, so every row is the user's own, and the push gate holds them. Switching on
    /// again re-offers nothing (only Seeded and Joined re-offer), and import is refused.
    #[test]
    fn a_join_pending_store_queues_every_commit_and_refuses_an_import() {
        let dir = tempdir::TempDir::new("pf-join").unwrap();
        let mut s = configurable_store();
        s.configure_sync(SyncPhase::Unconfigured, join_target(dir.path()))
            .unwrap();
        s.set_sync_enabled(false).unwrap();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "typed while off".into(), None, None, None).unwrap();
        s.save_template(None, "Mine", "# Mine", None).unwrap();
        assert_eq!(queued(&s), vec![(a, false)], "queued although switched off");
        assert_eq!(s.template_outbox_count(), 1);
        s.set_sync_enabled(true).unwrap();
        assert_eq!(queued(&s), vec![(a, false)], "and switching on re-offers nothing more");
        assert!(s.may_push().is_none());

        let err = s.replace_all(vec![NodeRec::new("imported".into(), NodeKind::BulletPoint, None, 0)]);
        assert_eq!(err.unwrap_err(), JOINING);
        assert_eq!(s.node_count(), 1);
        // Its templates are refused with it: nothing written, nothing queued.
        let from_file = promptflow_core::wire::WireTemplate {
            id: "From-File".into(),
            name: "From file".into(),
            body: "# file".into(),
            created_at: 1,
            updated_at: 1,
        };
        let err = s.import(vec![], vec![from_file]);
        assert_eq!(err.unwrap_err(), JOINING);
        assert!(s.template("From-File").unwrap().is_none());
        assert_eq!(s.template_outbox_count(), 1);

        // Once Joined, an import is the ordinary (428-guarded) replace again.
        s.apply_bootstrap(s.sync_epoch(), &snapshot_of(&[], Some("hub-j"), 3)).unwrap();
        assert!(s.replace_all(vec![]).is_ok());
    }

    /// Switching on re-offers the whole store only in Seeded and Joined.
    #[test]
    fn switching_on_re_offers_only_once_seeded_or_joined() {
        let mut s = configurable_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap();
        s.set_sync_enabled(false).unwrap();
        s.set_sync_enabled(true).unwrap();
        assert!(queued(&s).is_empty(), "a pending seed re-offers nothing — it enqueues everything itself");
        s.seed_for_hub(s.sync_epoch(), "hub", 0).unwrap();
        s.apply_remote(&[], None, &[(a, i64::MAX)]).unwrap(); // acknowledged
        assert!(queued(&s).is_empty());
        s.set_sync_enabled(false).unwrap();
        s.set_sync_enabled(true).unwrap();
        assert_eq!(queued(&s), vec![(a, false)], "Seeded re-offers on the way back on");
    }

    /// Leave keeps the outline and the journal (Seed purges it, Join wipes it — Leave
    /// destroys nothing) and clears every phase mark.
    #[test]
    fn leaving_sync_keeps_the_outline_and_the_journal() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_setting(CURSOR_KEY, "40").unwrap();
        s.set_setting(crate::sync::FIELD_SET_KEY, "6").unwrap();
        s.configure_sync(SyncPhase::Seeded, SyncTarget::Leave).unwrap();
        assert_eq!(s.sync_phase(), SyncPhase::Unconfigured);
        assert!(s.get(a).is_some());
        assert_eq!(queued(&s), vec![(a, false)]);
        for k in [MODE_KEY, SEEDED_KEY, BOOTSTRAPPED_KEY, CURSOR_KEY, HUB_ID_KEY, crate::sync::FIELD_SET_KEY, ATTENTION_KEY] {
            assert_eq!(s.get_setting(k), None, "{k}");
        }
        // Configured-but-off from here: deletes keep journalling.
        s.delete(a).unwrap();
        assert_eq!(queued(&s), vec![(a, true)]);
    }

    /// A Join is tied to the hub its preflight weighed: refused if the saved server is no
    /// longer the URL it checked (touching nothing — not even a backup), and its first
    /// snapshot refused if it names a different hub.
    #[test]
    fn a_join_is_tied_to_the_hub_its_preflight_weighed() {
        let dir = tempdir::TempDir::new("pf-join").unwrap();
        let mut s = configurable_store();
        s.insert_tree(crate::seed::welcome_tree()).unwrap();
        let n = s.node_count();
        let moved = SyncTarget::Join {
            backup_dir: dir.path(),
            hub_id: "hub-j".into(),
            restore_gen: 0,
            url: "http://127.0.0.1:2".into(),
        };
        assert_eq!(s.configure_sync(SyncPhase::Unconfigured, moved).unwrap_err(), SERVER_CHANGED);
        assert_eq!(s.node_count(), n);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "no backup, no wipe");
        // A trailing slash is the same server.
        let same = SyncTarget::Join {
            backup_dir: dir.path(),
            hub_id: "hub-j".into(),
            restore_gen: 2,
            url: "http://127.0.0.1:1/".into(),
        };
        s.configure_sync(SyncPhase::Unconfigured, same).unwrap();
        assert_eq!((s.sync_hub_id(), s.sync_restore_gen()), (Some("hub-j"), 2));
        let other = snapshot_of(&[], Some("hub-other"), 9);
        assert_eq!(
            s.apply_bootstrap(s.sync_epoch(), &other).unwrap_err(),
            crate::sync::HUB_CHANGED_WHILE_JOINING
        );
        assert_eq!((s.sync_phase(), s.sync_cursor()), (SyncPhase::JoinPending, None));
        let mut ours = snapshot_of(&[], Some("hub-j"), 9);
        ours.restore_gen = Some(3);
        s.apply_bootstrap(s.sync_epoch(), &ours).unwrap();
        assert_eq!((s.sync_phase(), s.sync_restore_gen()), (SyncPhase::Joined, 3), "the snapshot's generation");
    }

    /// The settings an older build could leave, fixed once at open: enabled-with-no-mode
    /// becomes plain Unconfigured (Save no longer errors), and a stop recorded for an
    /// answer that named NO hub is dropped (that is a one-cycle failure now). A stop for a
    /// DIFFERENT hub stays.
    #[test]
    fn open_migrates_what_older_builds_left() {
        let dir = tempdir::TempDir::new("pf-open").unwrap();
        let path = dir.path().join("promptflow.sqlite");
        {
            let mut s = Store::open(&path).unwrap();
            s.set_setting(crate::sync::ENABLED_KEY, "1").unwrap();
            s.set_setting(URL_KEY, "http://127.0.0.1:1").unwrap();
        }
        let mut s = Store::open(&path).unwrap();
        assert!(!s.sync_enabled() && s.sync_phase() == SyncPhase::Unconfigured);
        s.set_sync_enabled(false).unwrap(); // what Save sends: no error now
        drop(s);

        for (reason, kept) in [
            (format!("{}. Sync has stopped here.", crate::sync::LEGACY_UNNAMED_HUB_REASON), false),
            ("The server at this address is not the hub this device synced with.".to_string(), true),
        ] {
            {
                let mut s = Store::open(&path).unwrap();
                for (k, v) in [(MODE_KEY, "join"), (BOOTSTRAPPED_KEY, "1"), (HUB_ID_KEY, "hub-a")] {
                    s.set_setting(k, v).unwrap();
                }
                s.set_setting(ATTENTION_KEY, &reason).unwrap();
                assert_eq!(s.sync_phase(), SyncPhase::NeedsAttention);
            }
            let s = Store::open(&path).unwrap();
            let phase = s.sync_phase();
            assert_eq!(phase == SyncPhase::NeedsAttention, kept, "{reason}: {phase:?}");
            if !kept {
                assert_eq!(phase, SyncPhase::Joined);
            }
        }
    }

    /// The server cannot be changed under a mode — only the Access client id beside it.
    #[test]
    fn the_server_cannot_change_under_a_mode() {
        let mut s = configurable_store();
        s.set_server("http://127.0.0.1:2", "").unwrap();
        s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap();
        let err = s.set_server("http://127.0.0.1:3", "").unwrap_err();
        assert!(err.contains("leave sync first"), "{err}");
        assert_eq!(s.get_setting(URL_KEY).as_deref(), Some("http://127.0.0.1:2"));
        s.set_server(" http://127.0.0.1:2 ", "new-client").unwrap();
        assert_eq!(s.get_setting(crate::sync::CLIENT_ID_KEY).as_deref(), Some("new-client"));
        s.configure_sync(SyncPhase::SeedPending, SyncTarget::Leave).unwrap();
        s.set_server("http://127.0.0.1:3", "").unwrap();
        assert_eq!(s.get_setting(URL_KEY).as_deref(), Some("http://127.0.0.1:3"));
    }

    /// The bootstrap: one step, re-checked, and refused from a hub that does not say which
    /// it is.
    #[test]
    fn apply_bootstrap_lands_the_snapshot_cursor_and_hub_in_one_step() {
        let dir = tempdir::TempDir::new("pf-join").unwrap();
        let mut s = configurable_store();
        s.configure_sync(SyncPhase::Unconfigured, join_target(dir.path()))
            .unwrap();
        let p = NodeRec::new("parent".into(), NodeKind::BulletPoint, None, 0);
        let c = NodeRec::new("child".into(), NodeKind::BulletPoint, Some(p.id), 0);
        // Child first: the merge orders parents first itself.
        let snap = snapshot_of(&[c.clone(), p.clone()], Some("hub-j"), 7);
        assert_eq!(s.apply_bootstrap(s.sync_epoch() + 1, &snap).unwrap().map(|_| ()), None, "a moved epoch");
        assert!(s.apply_bootstrap(s.sync_epoch(), &snapshot_of(&[p.clone()], None, 7)).is_err());
        assert_eq!(s.node_count(), 0, "a refused snapshot lands nothing");
        assert_eq!(s.sync_phase(), SyncPhase::JoinPending);

        let d = s.apply_bootstrap(s.sync_epoch(), &snap).unwrap().unwrap();
        assert_eq!(d.ops.len(), 2);
        assert_eq!(s.get(c.id).unwrap().parent, Some(p.id), "nested, not repaired to the root");
        assert_eq!(s.sync_cursor(), Some(7));
        assert_eq!(s.sync_hub_id(), Some("hub-j"));
        assert_eq!(s.get_setting(BOOTSTRAPPED_KEY).as_deref(), Some("1"));
        assert!(queued(&s).is_empty(), "the hub's own outline is never queued back to it");
        assert!(s.undo_stack.is_empty());
        assert_eq!(s.apply_bootstrap(s.sync_epoch(), &snap).unwrap().map(|_| ()), None, "once");
    }

    /// D8.15: the bootstrap marks the joined outline to arrive folded, with the outline
    /// itself — and a bootstrap that lands nothing (a moved epoch, a nameless hub) marks
    /// nothing. (That the mark rides the SAME transaction is by construction — it is one
    /// entry of the settings set `apply_remote_inner` writes with the nodes and the cursor;
    /// persist has no fault injection to prove it, so no test claims it.)
    #[test]
    fn a_bootstrap_marks_the_outline_to_arrive_folded() {
        let dir = tempdir::TempDir::new("pf-join").unwrap();
        let mut s = configurable_store();
        s.configure_sync(SyncPhase::Unconfigured, join_target(dir.path())).unwrap();
        let p = NodeRec::new("parent".into(), NodeKind::BulletPoint, None, 0);
        let c = NodeRec::new("child".into(), NodeKind::BulletPoint, Some(p.id), 0);
        let snap = snapshot_of(&[p.clone(), c.clone()], Some("hub-j"), 7);
        assert_eq!(s.apply_bootstrap(s.sync_epoch() + 1, &snap).unwrap().map(|_| ()), None);
        let _ = s.apply_bootstrap(s.sync_epoch(), &snapshot_of(&[p.clone()], None, 7));
        assert_eq!(s.get_setting(JOIN_FOLD_KEY), None, "nothing landed, nothing marked");
        s.apply_bootstrap(s.sync_epoch(), &snap).unwrap().unwrap();
        assert_eq!(s.get_setting(JOIN_FOLD_KEY).as_deref(), Some("1"));
    }

    /// A mark from before this launch: the first window to ask folds, and spends it.
    #[test]
    fn taking_the_fold_mark_clears_it() {
        let mut s = Store::open_in_memory_for_tests();
        let ask = FoldAsk { first_rev: 0, rev: 0, folded_rev: None };
        assert_eq!(s.take_join_fold(ask).unwrap(), FoldAnswer::Nothing, "none to take");
        s.set_setting(JOIN_FOLD_KEY, "1").unwrap();
        assert_eq!(s.take_join_fold(ask).unwrap(), FoldAnswer::Fold { rev: 0 });
        assert_eq!(s.take_join_fold(ask).unwrap(), FoldAnswer::Nothing, "taken");
        assert_eq!(s.get_setting(JOIN_FOLD_KEY), None);
    }

    /// D8.15, whatever a window missed (the Phase 8 review's #7): one behind the joined
    /// outline is told to reload BEFORE it folds anything (it used to take the mark and fold
    /// its old ids); every window that existed before the Join folds once, though another
    /// took the durable mark first; a window the bootstrap delta itself folded, or one
    /// opened after the Join once another has folded, is left alone.
    #[test]
    fn the_join_fold_reaches_every_window_once_whatever_it_missed() {
        use FoldAnswer::*;
        let r = 40;
        let ask = |first_rev, rev, folded_rev| FoldAsk { first_rev, rev, folded_rev };
        assert_eq!(join_fold_answer(Some(r), true, ask(10, 39, None)), (Resync { rev: r }, false), "behind: reload first");
        assert_eq!(join_fold_answer(Some(r), true, ask(10, 40, None)), (Fold { rev: r }, true), "caught up: fold");
        assert_eq!(join_fold_answer(Some(r), false, ask(10, 41, None)), (Fold { rev: r }, true), "a second window that missed it too");
        assert_eq!(join_fold_answer(Some(r), true, ask(10, 40, Some(40))), (Nothing, true), "the delta folded it");
        assert_eq!(join_fold_answer(Some(r), false, ask(45, 45, None)), (Nothing, false), "opened after, another folded");
        assert_eq!(join_fold_answer(Some(r), true, ask(45, 45, None)), (Fold { rev: r }, true), "opened after, none folded yet");
        assert_eq!(join_fold_answer(Some(r), false, ask(10, 40, Some(12))), (Fold { rev: r }, true), "an earlier Join's fold");
        assert_eq!(join_fold_answer(None, true, ask(0, 3, None)), (Fold { rev: 0 }, true), "a mark from before a relaunch");
        assert_eq!(join_fold_answer(None, false, ask(0, 3, None)), (Nothing, false));
        // …through the store: the bootstrap records its rev; a window behind it is not
        // spent on, one at it folds, a second that existed before folds too.
        let dir = tempdir::TempDir::new("pf-fold").unwrap();
        let mut s = Store::open_in_memory_for_tests();
        s.set_server("http://127.0.0.1:1", "").unwrap();
        s.configure_sync(SyncPhase::Unconfigured, join_target(dir.path())).unwrap();
        let p = NodeRec::new("parent".into(), NodeKind::BulletPoint, None, 0);
        let c = NodeRec::new("child".into(), NodeKind::BulletPoint, Some(p.id), 0);
        let d = s.apply_bootstrap(s.sync_epoch(), &snapshot_of(&[p, c], Some("hub-j"), 7)).unwrap().unwrap();
        assert_eq!(s.take_join_fold(ask(0, d.rev - 1, None)).unwrap(), Resync { rev: d.rev });
        assert_eq!(s.get_setting(JOIN_FOLD_KEY).as_deref(), Some("1"), "not spent on a stale mirror");
        assert_eq!(s.take_join_fold(ask(0, d.rev, None)).unwrap(), Fold { rev: d.rev });
        assert_eq!(s.get_setting(JOIN_FOLD_KEY), None);
        assert_eq!(s.take_join_fold(ask(0, d.rev, None)).unwrap(), Fold { rev: d.rev }, "the other window");
        assert_eq!(s.take_join_fold(ask(0, d.rev, Some(d.rev))).unwrap(), Nothing, "once each");
    }

    /// §4.3 step 6: a first-run store (no node, the shipped templates untouched) is joined
    /// without asking; one node typed, or one template edited, and the Join asks first.
    #[test]
    fn a_first_run_store_is_trivial_for_pairing_and_a_typed_node_or_an_edited_template_is_not() {
        let mut s = Store::open_in_memory_for_tests();
        s.seed_templates().unwrap();
        assert!(s.templates_wire().unwrap().len() > 0, "the defaults are there");
        assert!(s.trivial_for_pairing().unwrap(), "a first run");
        let (_, out) = s.append_root(NodeKind::BulletPoint).unwrap();
        assert!(!s.trivial_for_pairing().unwrap(), "a node");
        s.delete(out.new_node.unwrap()).unwrap();
        assert!(s.trivial_for_pairing().unwrap(), "empty again");
        let id = s.templates_wire().unwrap()[0].id.clone();
        s.save_template(Some(&id), "Renamed", "# changed", None).unwrap();
        assert!(!s.trivial_for_pairing().unwrap(), "an edited template");
    }

    /// attack-security M1: a refresh writes the server back as stored, and re-mints the
    /// device id only when asked (the keychain had lost its bearer) — keeping the cursor
    /// and retiring nothing.
    #[test]
    fn a_pairing_refresh_remints_the_device_id_only_when_the_bearer_was_lost() {
        use crate::sync::{CURSOR_KEY, DEVICE_KEY, RETIRED_KEY, URL_KEY};
        let mut s = Store::open_in_memory_for_tests();
        s.set_setting(URL_KEY, "http://127.0.0.1:47011/").unwrap();
        s.set_setting(CURSOR_KEY, "42").unwrap();
        let id = s.device_id().unwrap();
        s.refresh_pairing("http://127.0.0.1:47011/", "", false).unwrap();
        assert_eq!(s.get_setting(DEVICE_KEY).as_deref(), Some(id.as_str()), "kept");
        assert_eq!(s.get_setting(URL_KEY).as_deref(), Some("http://127.0.0.1:47011/"), "as stored");
        s.refresh_pairing("http://127.0.0.1:47011/", "", true).unwrap();
        let new = s.get_setting(DEVICE_KEY).unwrap();
        assert_ne!(new, id, "re-minted");
        assert_eq!(s.sync_cursor(), Some(42), "the cursor stays");
        assert_eq!(s.get_setting(RETIRED_KEY), None, "the old id is alive elsewhere: not retired");
    }

    /// The welcome outline and the auto-archive sweep, as the pure rules they are.
    #[test]
    fn the_welcome_and_auto_archive_gates() {
        use SyncMode::*;
        // Welcome: an EMPTY store that was NEVER configured, and never on mobile.
        assert!(welcome_seed_allowed(true, None, None, false));
        assert!(welcome_seed_allowed(true, None, Some("  "), false));
        assert!(!welcome_seed_allowed(false, None, None, false), "not empty");
        assert!(!welcome_seed_allowed(true, None, Some("https://hub"), false), "a URL is configuration");
        assert!(!welcome_seed_allowed(true, Some(Join), None, false));
        assert!(!welcome_seed_allowed(true, Some(Seed), None, false));
        assert!(!welcome_seed_allowed(true, None, None, true), "mobile only ever joins");
        // The dev seeds (attack-security M4): only a store not set up to sync, whatever its
        // size, on either platform.
        assert!(dev_seed_allowed(None, None));
        assert!(dev_seed_allowed(None, Some(" ")));
        assert!(!dev_seed_allowed(None, Some("http://127.0.0.1:47011")), "a pairing saved a server");
        assert!(!dev_seed_allowed(Some(Join), None), "joining or joined");
        assert!(!dev_seed_allowed(Some(Seed), Some("https://hub")));
        // Auto-archive: the toggle, and never on a joiner.
        assert!(auto_archive_allowed(None, None));
        assert!(auto_archive_allowed(Some("1"), Some(Seed)), "the seeding Mac archives");
        assert!(!auto_archive_allowed(Some("0"), None));
        assert!(!auto_archive_allowed(None, Some(Join)), "JoinPending, Joined, or stopped: never");
        assert!(!auto_archive_allowed(Some("1"), Some(Join)));
    }

    /// A row stamped into the future (`enqueue_all_live` stamps `start + i`) is read by a
    /// push with that stamp as its guard. An edit re-queued while the push is in flight
    /// must out-stamp it, or the clear takes the edit with it.
    #[test]
    fn an_edit_requeued_mid_push_is_never_cleared_by_an_older_guard() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.enqueue_all_live().unwrap();
        // The seed's stamps, as they are for a big outline: well ahead of the wall clock.
        s.db.execute("UPDATE outbox SET queued_at = queued_at + 60000", []).unwrap();
        let read = s.outbox_batch(10).unwrap();
        let guard = read[0].queued_at;

        s.set_text(a, "typed while the push was in flight".into(), None, None, None)
            .unwrap();
        let requeued = s.outbox_batch(10).unwrap()[0].queued_at;
        assert!(requeued > guard, "re-queued at {requeued}, under the in-flight guard {guard}");
        s.apply_remote(&[], None, &[(a, guard)]).unwrap();
        assert_eq!(queued(&s), vec![(a, false)], "the edit must survive the clear");

        // Templates follow the same rule.
        s.save_template(None, "T", "# T", None).unwrap();
        s.db.execute("UPDATE template_outbox SET queued_at = queued_at + 60000", []).unwrap();
        let row = s.template_outbox_batch(10).unwrap().remove(0);
        let id = row.template_id.clone();
        let base = s.template(&id).unwrap().unwrap().updated_at;
        s.save_template(Some(&id), "T", "# T, edited", Some(base)).unwrap();
        s.apply_remote_with_templates(&[], &[], None, &[], &[(id.clone(), row.queued_at)])
            .unwrap();
        assert_eq!(s.template_outbox_count(), 1, "the template edit must survive its clear too");
    }

    /// Import replaces EVERYTHING — an orphan (its parent gone) and a loop of nodes
    /// parenting each other are reachable from no root, and a walk from the roots left
    /// them alive (bug #11's islands).
    #[test]
    fn replace_all_deletes_every_node_not_a_walk_from_the_roots() {
        let mut s = mem_store();
        let (_, r) = s.append_root(NodeKind::BulletPoint).unwrap();
        let r = r.new_node.unwrap();
        let orphan = NodeRec::new("orphan".into(), NodeKind::BulletPoint, Some(Uuid::new_v4()), 0);
        let mut x = NodeRec::new("x".into(), NodeKind::BulletPoint, None, 0);
        let mut y = NodeRec::new("y".into(), NodeKind::BulletPoint, None, 0);
        x.parent = Some(y.id);
        y.parent = Some(x.id);
        let ids = [orphan.id, x.id, y.id];
        s.insert_tree(vec![orphan, x, y]).unwrap();
        assert_eq!(s.node_count(), 4);

        let fresh = NodeRec::new("imported".into(), NodeKind::BulletPoint, None, 0);
        let fresh_id = fresh.id;
        let d = s.replace_all(vec![fresh]).unwrap();
        assert_eq!(s.node_count(), 1, "only the import is left");
        assert!(s.get(fresh_id).is_some());
        for id in ids.iter().chain([&r]) {
            assert!(s.get(*id).is_none());
            assert!(d.ops.iter().any(|op| matches!(op, DeltaOp::Delete { id: d } if d == id)));
        }
        assert_eq!(persist::load_all(&s.db).unwrap().len(), 1, "and on disk");
    }

    #[test]
    fn a_device_id_is_minted_once_and_never_again() {
        let mut s = mem_store();
        let first = s.device_id().unwrap();
        assert_eq!(s.device_id().unwrap(), first, "re-minting breaks echo exclusion");
        assert!(Uuid::parse_str(&first).is_ok());
    }

    #[test]
    fn apply_remote_merges_without_queueing_or_undo() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "local".into(), None, None, None).unwrap();
        // Clear what the local edits queued, so what follows is unambiguous.
        let pending: Vec<(Uuid, i64)> = s
            .outbox_batch(100)
            .unwrap()
            .iter()
            .map(|r| (r.node_id, r.queued_at))
            .collect();
        s.apply_remote(&[], None, &pending).unwrap();
        assert!(queued(&s).is_empty());

        let undo_depth = s.undo_stack.len();
        let mut incoming = WireNode::from(s.get(a).unwrap());
        incoming.text = "from another device".into();
        incoming.updated_at = now_ms() + 10_000;

        let delta = s.apply_remote(&[WireOp::upsert(incoming)], Some(42), &[]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "from another device");
        assert_eq!(delta.origin, "sync");
        assert_eq!(delta.ops.len(), 1);
        assert!(
            queued(&s).is_empty(),
            "echoing the hub's own op back to it is the definition of a sync loop"
        );
        assert!(
            s.undo_stack.len() < undo_depth || undo_depth == 0,
            "a remote change must not become an undo step, and must drop the ones it invalidates"
        );
        assert_eq!(s.sync_cursor(), Some(42), "the cursor moves with the apply");
    }

    /// The undo stack holds whole node IMAGES, so a step that mentions a remotely-changed
    /// node can no longer be applied honestly: ⌘Z would restore fields the remote edit
    /// owns and then propagate the reversion as a fresh local edit.
    #[test]
    fn a_remote_change_drops_only_the_history_that_touches_it() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(a, "a text".into(), None, None, None).unwrap();
        s.set_kind(b, NodeKind::Checkbox).unwrap();
        let before = s.undo_stack.len();

        let mut incoming = WireNode::from(s.get(b).unwrap());
        incoming.is_highlighted = true;
        incoming.structure_updated_at = now_ms() + 10_000;
        s.apply_remote(&[WireOp::upsert(incoming)], None, &[]).unwrap();

        assert!(s.undo_stack.len() < before, "b's steps are gone");
        assert!(
            s.undo_stack.iter().any(|e| e.changes.iter().any(|c| c.id == a)),
            "a's history is untouched — the remote change never mentioned it"
        );
        // And the surviving step still works.
        s.undo().unwrap();
        assert_eq!(s.get(a).unwrap().text, "");
        assert!(s.get(b).unwrap().is_highlighted, "the remote change stands");
    }

    /// A remote delete of a node this device edited more recently must LOSE — the same
    /// rule the hub applies, from the same code.
    #[test]
    fn a_remote_delete_loses_to_a_newer_local_edit() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "still being worked on".into(), None, None, None)
            .unwrap();
        let clock = s.get(a).unwrap().updated_at;

        s.apply_remote(
            &[WireOp::Delete {
                id: a,
                deleted_at: clock - 1_000,
            }],
            None,
            &[],
        )
        .unwrap();
        assert!(s.get(a).is_some(), "an older delete cannot take a newer edit");

        s.apply_remote(
            &[WireOp::Delete {
                id: a,
                deleted_at: clock + 1_000,
            }],
            None,
            &[],
        )
        .unwrap();
        assert!(s.get(a).is_none());
    }

    /// An incoming node whose parent this device has never seen lands at the root rather
    /// than becoming invisible — the same deterministic repair the hub performs.
    #[test]
    fn a_remote_orphan_is_repaired_to_the_root() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let mut orphan = WireNode::from(s.get(a).unwrap());
        orphan.id = Uuid::new_v4();
        orphan.parent = Some(Uuid::new_v4()); // a parent that does not exist here
        orphan.text = "from a device that knows more than we do".into();

        s.apply_remote(&[WireOp::upsert(orphan.clone())], None, &[]).unwrap();
        let landed = s.get(orphan.id).expect("the node must exist somewhere");
        assert_eq!(landed.parent, None);
        assert_eq!(landed.text, "from a device that knows more than we do");
    }

    /// The `queued_at` guard: a row the user re-queued while the push was in flight must
    /// survive the clear, or that edit is lost with nothing to re-derive it.
    #[test]
    fn clearing_the_outbox_spares_a_row_requeued_mid_flight() {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "sent".into(), None, None, None).unwrap();
        let snapshot: Vec<(Uuid, i64)> = s
            .outbox_batch(10)
            .unwrap()
            .iter()
            .map(|r| (r.node_id, r.queued_at))
            .collect();

        // The user keeps typing while the request is in flight.
        std::thread::sleep(std::time::Duration::from_millis(2));
        s.set_text(a, "sent, then typed some more".into(), None, None, None)
            .unwrap();

        s.apply_remote(&[], None, &snapshot).unwrap();
        assert_eq!(queued(&s).len(), 1, "the newer image is still owed to the hub");
        match &s.outbox_batch(10).unwrap()[0].op {
            WireOp::Upsert { node } => assert_eq!(node.text, "sent, then typed some more"),
            _ => panic!("expected an upsert"),
        }
    }

    // MARK: Templates (the second synced record type)

    use crate::templates::SaveOutcome;
    use promptflow_core::wire::{TemplateOp, WireTemplate};

    fn saved(out: SaveOutcome) -> crate::templates::Template {
        match out {
            SaveOutcome::Saved { template } => template,
            other => panic!("expected a save, got {other:?}"),
        }
    }

    fn template_rows(s: &Store) -> Vec<(String, bool)> {
        s.template_outbox_batch(100)
            .unwrap()
            .into_iter()
            .map(|r| (r.template_id, matches!(r.op, TemplateOp::Delete { .. })))
            .collect()
    }

    /// Clear the template queue the way an acknowledged push would.
    fn ack_templates(s: &mut Store) {
        let rows: Vec<(String, i64)> = s
            .template_outbox_batch(100)
            .unwrap()
            .into_iter()
            .map(|r| (r.template_id, r.queued_at))
            .collect();
        s.apply_remote_with_templates(&[], &[], None, &[], &rows).unwrap();
    }

    fn wire(t: &crate::templates::Template, s: &Store) -> WireTemplate {
        crate::templates::get_wire(&s.db, &t.id).unwrap().unwrap()
    }

    #[test]
    fn save_template_queues_one_row_in_the_same_transaction() {
        let mut s = sync_store();
        let t = saved(s.save_template(None, "Launch", "- ship", None).unwrap());
        assert!(Uuid::parse_str(&t.id).is_ok(), "a new template gets a minted UUID");
        assert_eq!(template_rows(&s), vec![(t.id.clone(), false)]);
        assert_eq!(s.outbox_count(), 0, "a template never enters the NODE outbox");
        match &s.template_outbox_batch(1).unwrap()[0].op {
            TemplateOp::Upsert { template } => assert_eq!(template, &wire(&t, &s)),
            other => panic!("expected an upsert, got {other:?}"),
        }

        // An edit coalesces onto the same row, latest image winning.
        let t2 = saved(s.save_template(Some(&t.id), "Launch", "- ship it", Some(t.updated_at)).unwrap());
        assert_eq!(t2.id, t.id);
        assert_eq!(template_rows(&s).len(), 1);
        match &s.template_outbox_batch(1).unwrap()[0].op {
            TemplateOp::Upsert { template } => assert_eq!(template.body, "- ship it"),
            other => panic!("expected an upsert, got {other:?}"),
        }

        // ONE transaction: an outbox write that fails AFTER the row was written takes the
        // row write with it. (A CHECK that refuses every insert fails at execute time, past
        // the template row's own statement.)
        s.db.execute_batch(
            "DROP TABLE template_outbox;
             CREATE TABLE template_outbox (template_id TEXT PRIMARY KEY, op TEXT NOT NULL,
               payload TEXT NOT NULL CHECK (0), queued_at INTEGER NOT NULL);",
        )
        .unwrap();
        assert!(s.save_template(Some(&t.id), "Launch", "- never queued", Some(t2.updated_at)).is_err());
        assert_eq!(
            s.template(&t.id).unwrap().unwrap().body,
            "- ship it",
            "the row must roll back with its queue entry"
        );
    }

    /// Deleted in another window — or on another device — while this editor was open:
    /// the save must not be lost, and must not trust an id it did not mint.
    #[test]
    fn a_save_under_an_unknown_id_creates_a_fresh_one() {
        let mut s = sync_store();
        let t = saved(s.save_template(Some("x:y"), "  Kept ", "- [ ] ship\n\n", Some(5)).unwrap());
        assert_ne!(t.id, "x:y");
        assert!(Uuid::parse_str(&t.id).is_ok());
        assert_eq!((t.name.as_str(), t.body.as_str()), ("Kept", "- [ ] ship"), "stored normalized");
        assert_eq!(s.templates().len(), 1);
        assert!(s.save_template(None, "   ", "body", None).is_err(), "validation still refuses");
    }

    /// M2: ⌘S on an editor nobody typed in must not re-stamp the text it opened with —
    /// that would revert another device's edit everywhere.
    #[test]
    fn a_noop_save_queues_nothing() {
        let mut s = sync_store();
        let t = saved(s.save_template(None, "Plan", "# Plan", None).unwrap());
        ack_templates(&mut s);
        let out = s.save_template(Some(&t.id), "  Plan ", "# Plan\n", Some(t.updated_at)).unwrap();
        assert!(matches!(out, SaveOutcome::Unchanged { .. }), "{out:?}");
        assert!(template_rows(&s).is_empty(), "nothing queued");
        assert_eq!(wire(&t, &s).updated_at, t.updated_at, "and no fresh clock");
    }

    /// M2's other half: the editor carries the `updatedAt` it opened on, and a save over a
    /// row that moved on since is a conflict — nothing written, nothing queued.
    #[test]
    fn a_save_over_a_newer_stored_row_is_a_conflict() {
        let mut s = sync_store();
        let t = saved(s.save_template(None, "Plan", "# Plan", None).unwrap());
        ack_templates(&mut s);
        let mut remote = wire(&t, &s);
        remote.body = "# Plan, from the iPad".into();
        remote.updated_at = t.updated_at + 5_000;
        s.apply_remote_with_templates(&[], &[TemplateOp::Upsert { template: remote.clone() }], None, &[], &[])
            .unwrap();

        let out = s.save_template(Some(&t.id), "Plan", "# my stale edit", Some(t.updated_at)).unwrap();
        assert_eq!(out, SaveOutcome::Conflict);
        assert_eq!(s.template(&t.id).unwrap().unwrap().body, "# Plan, from the iPad");
        assert!(template_rows(&s).is_empty());

        // Opened again (base = what is stored now), the save goes through, and beats what
        // it saw even though that clock ran ahead of this one.
        let t3 = saved(s.save_template(Some(&t.id), "Plan", "# my edit", Some(remote.updated_at)).unwrap());
        assert!(t3.updated_at > remote.updated_at);
    }

    #[test]
    fn delete_template_queues_a_tombstone_and_journals_while_configured_but_off() {
        let mut s = sync_store();
        let a = saved(s.save_template(None, "A", "a", None).unwrap());
        let b = saved(s.save_template(None, "B", "b", None).unwrap());
        ack_templates(&mut s);
        assert!(s.delete_template(&a.id).unwrap());
        assert_eq!(template_rows(&s), vec![(a.id.clone(), true)]);
        assert!(s.template(&a.id).unwrap().is_none());

        // Configured but OFF: the delete still journals, exactly as a node's does.
        s.set_setting(crate::sync::URL_KEY, "https://hub.example").unwrap();
        s.set_sync_enabled(false).unwrap();
        ack_templates(&mut s);
        assert!(s.delete_template(&b.id).unwrap());
        assert_eq!(template_rows(&s), vec![(b.id.clone(), true)]);
        // A save while off queues nothing — it is re-offered when sync comes back on.
        let c = saved(s.save_template(None, "C", "c", None).unwrap());
        assert_eq!(template_rows(&s), vec![(b.id.clone(), true)]);
        // Deleting what is already gone is no error and queues nothing more.
        assert!(!s.delete_template(&b.id).unwrap());
        assert_eq!(template_rows(&s).len(), 1);

        s.set_sync_enabled(true).unwrap();
        assert!(template_rows(&s).contains(&(c.id.clone(), false)), "re-enabling re-offers it");
        assert!(template_rows(&s).contains(&(b.id.clone(), true)), "and keeps the tombstone");
        assert_eq!(s.pending_count(), 2, "pending counts the template outbox");

        // A store that was never configured journals nothing.
        let mut plain = mem_store();
        let x = saved(plain.save_template(None, "X", "x", None).unwrap());
        plain.delete_template(&x.id).unwrap();
        assert_eq!(plain.template_outbox_count(), 0);
    }

    #[test]
    fn apply_remote_merges_templates_without_queueing() {
        let mut s = sync_store();
        let undo_depth = s.undo_stack.len();
        let hub = WireTemplate {
            id: "New-Feature-Plan".into(),
            name: "Plan".into(),
            body: "# Plan".into(),
            created_at: 1,
            updated_at: 5_000,
        };
        let up = |t: &WireTemplate| TemplateOp::Upsert { template: t.clone() };
        s.apply_remote_with_templates(&[], &[up(&hub)], Some(7), &[], &[]).unwrap();
        assert_eq!(crate::templates::get_wire(&s.db, &hub.id).unwrap(), Some(hub.clone()));
        assert_eq!(s.template_outbox_count(), 0, "echoing the hub back is a sync loop");
        assert_eq!(s.undo_stack.len(), undo_depth, "and it is not an undo step");
        assert_eq!(s.sync_cursor(), Some(7), "the cursor rides the same transaction");

        // An older copy loses; a newer delete removes it, still queueing nothing.
        let older = WireTemplate { body: "# older".into(), updated_at: 4_000, ..hub.clone() };
        s.apply_remote_with_templates(&[], &[up(&older)], None, &[], &[]).unwrap();
        assert_eq!(s.template(&hub.id).unwrap().unwrap().body, "# Plan");
        s.apply_remote_with_templates(
            &[],
            &[TemplateOp::Delete { id: hub.id.clone(), deleted_at: 6_000 }],
            None,
            &[],
            &[],
        )
        .unwrap();
        assert!(s.template(&hub.id).unwrap().is_none());
        assert_eq!(s.template_outbox_count(), 0);

        // What this device would refuse to save is skipped, never stored: an id that
        // would break the menu route, a body not in its stored form — and an op type
        // this build does not know.
        let colon = WireTemplate { id: "a:b".into(), ..hub.clone() };
        let untrimmed = WireTemplate { id: "untrimmed".into(), body: "# x\n".into(), ..hub.clone() };
        s.apply_remote_with_templates(&[], &[up(&colon), up(&untrimmed), TemplateOp::Unknown], None, &[], &[])
            .unwrap();
        assert!(s.templates().is_empty(), "{:?}", s.templates());
    }

    /// A delete still in the template outbox is this device's tombstone: the hub, not yet
    /// told, sends the template back at its old clock and it must stay gone — while an
    /// edit made AFTER the delete legitimately brings it back.
    #[test]
    fn a_pending_template_delete_is_a_local_tombstone() {
        let mut s = sync_store();
        let t = saved(s.save_template(None, "Plan", "# Plan", None).unwrap());
        let before = wire(&t, &s);
        ack_templates(&mut s);
        std::thread::sleep(std::time::Duration::from_millis(2));
        s.delete_template(&t.id).unwrap();
        let deleted_at = match &s.template_outbox_batch(1).unwrap()[0].op {
            TemplateOp::Delete { deleted_at, .. } => *deleted_at,
            other => panic!("{other:?}"),
        };

        s.apply_remote_with_templates(&[], &[TemplateOp::Upsert { template: before.clone() }], None, &[], &[])
            .unwrap();
        assert!(s.template(&t.id).unwrap().is_none(), "the pull must not undo a queued delete");

        let newer = WireTemplate { body: "# kept".into(), updated_at: deleted_at + 1, ..before };
        s.apply_remote_with_templates(&[], &[TemplateOp::Upsert { template: newer }], None, &[], &[])
            .unwrap();
        assert_eq!(s.template(&t.id).unwrap().unwrap().body, "# kept");
    }

    /// m3: a pending delete that TIES on the hub loses there (strict `>`), and the push
    /// answers with the live row. The same plan clears that delete, so it must not be
    /// weighed as a tombstone against its own answer — resurrection is strictly-newer, and
    /// the row would stay dead here and alive on the hub with nothing queued to fix it.
    /// A delete re-queued since (a newer `queued_at` than the guard) still stands.
    #[test]
    fn an_answered_tie_is_not_a_local_tombstone_for_templates_or_nodes() {
        // Templates.
        let mut s = sync_store();
        let t = saved(s.save_template(None, "Plan", "# Plan", None).unwrap());
        let live = wire(&t, &s);
        ack_templates(&mut s);
        s.delete_template(&t.id).unwrap();
        let row = s.template_outbox_batch(1).unwrap().remove(0);
        let TemplateOp::Delete { deleted_at, .. } = row.op else { panic!() };
        let current = WireTemplate { body: "# edited in the same ms".into(), updated_at: deleted_at, ..live };
        let answer = [TemplateOp::Upsert { template: current }];

        // Re-queued since (the guard is older than the row): still a tombstone.
        s.apply_remote_with_templates(&[], &answer, None, &[], &[(t.id.clone(), row.queued_at - 1)])
            .unwrap();
        assert!(s.template(&t.id).unwrap().is_none(), "a delete re-queued since still stands");
        // Answered (the guard covers the row): the hub's row is the truth.
        s.apply_remote_with_templates(&[], &answer, None, &[], &[(t.id.clone(), row.queued_at)])
            .unwrap();
        assert_eq!(s.template(&t.id).unwrap().unwrap().body, "# edited in the same ms");
        assert_eq!(s.template_outbox_count(), 0);

        // Nodes, the same.
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        let image = WireNode::from(s.get(a).unwrap());
        let acked: Vec<(Uuid, i64)> = s.outbox_batch(10).unwrap().iter().map(|r| (r.node_id, r.queued_at)).collect();
        s.apply_remote(&[], None, &acked).unwrap();
        s.delete(a).unwrap();
        let row = s.outbox_batch(1).unwrap().remove(0);
        let WireOp::Delete { deleted_at, .. } = row.op else { panic!() };
        let mut current = image;
        current.text = "edited in the same ms".into();
        current.updated_at = deleted_at;
        current.structure_updated_at = current.structure_updated_at.min(deleted_at);
        let answer = [WireOp::upsert(current)];
        s.apply_remote(&answer, None, &[(a, row.queued_at - 1)]).unwrap();
        assert!(s.get(a).is_none(), "a node delete re-queued since still stands");
        s.apply_remote(&answer, None, &[(a, row.queued_at)]).unwrap();
        assert_eq!(s.get(a).map(|n| n.text.as_str()), Some("edited in the same ms"));
        assert_eq!(s.outbox_count(), 0);
    }

    /// A refused template row moves to the BACK of the queue, still owed; a row re-queued
    /// since it was read (its guard is older) is left where it is.
    #[test]
    fn a_refused_template_row_rotates_to_the_back_of_the_queue() {
        let mut s = sync_store();
        let a = saved(s.save_template(None, "A", "a", None).unwrap());
        std::thread::sleep(std::time::Duration::from_millis(2));
        let b = saved(s.save_template(None, "B", "b", None).unwrap());
        let rows = s.template_outbox_batch(10).unwrap();
        assert_eq!(rows[0].template_id, a.id);
        let read_a = rows[0].queued_at;
        s.rotate_template_rows(&[(a.id.clone(), read_a)]).unwrap();
        let order: Vec<String> = template_rows(&s).into_iter().map(|(id, _)| id).collect();
        assert_eq!(order, vec![b.id.clone(), a.id.clone()], "still owed, but behind B");
        assert_eq!(s.template_outbox_count(), 2);
        // A stale guard touches nothing.
        s.rotate_template_rows(&[(b.id.clone(), 0)]).unwrap();
        let order: Vec<String> = template_rows(&s).into_iter().map(|(id, _)| id).collect();
        assert_eq!(order, vec![b.id, a.id]);
    }

    const OUTBOX_TABLE: &str = "CREATE TABLE template_outbox (template_id TEXT PRIMARY KEY,
        op TEXT NOT NULL, payload TEXT NOT NULL, queued_at INTEGER NOT NULL);";

    /// A failed remote apply leaves NO trace, even when what fails is a READ in the
    /// template half: the node half used to be applied to memory first, so an early
    /// return left it there and nowhere on disk — and a retry, comparing against that
    /// memory, wrote nothing while the cursor moved past it.
    #[test]
    fn a_remote_apply_that_fails_reading_templates_leaves_no_node_behind() {
        let mut s = sync_store();
        let remote = WireNode::from(&NodeRec::new("from the hub".into(), NodeKind::BulletPoint, None, 0));
        let tpl = TemplateOp::Upsert {
            template: WireTemplate {
                id: "New-Feature-Plan".into(),
                name: "Plan".into(),
                body: "# Plan".into(),
                created_at: 1,
                updated_at: 5,
            },
        };
        s.db.execute_batch("ALTER TABLE template_outbox RENAME TO template_outbox_away;").unwrap();
        let r = s.apply_remote_with_templates(&[WireOp::upsert(remote.clone())], &[tpl.clone()], Some(9), &[], &[]);
        assert!(r.is_err(), "the template half's read must fail here");
        assert!(s.get(remote.id).is_none(), "the node half must not stay applied in memory");
        assert_eq!(s.sync_cursor(), None);

        s.db.execute_batch("ALTER TABLE template_outbox_away RENAME TO template_outbox;").unwrap();
        s.apply_remote_with_templates(&[WireOp::upsert(remote.clone())], &[tpl], Some(9), &[], &[])
            .unwrap();
        assert_eq!(s.get(remote.id).map(|n| n.text.as_str()), Some("from the hub"));
        assert!(persist::load_all(&s.db).unwrap().contains_key(&remote.id), "and on disk too");
        assert_eq!(s.sync_cursor(), Some(9));
    }

    /// A delete is stamped like a save: past the stored clock when that is ahead. The hub
    /// lets a delete win only over an OLDER clock, so a delete stamped plain `now` against
    /// a row from a fast-clocked peer came back `rejected/stale` — and its `current` put the
    /// template straight back here, silently.
    #[test]
    fn a_template_delete_out_clocks_the_row_it_deletes() {
        use promptflow_core::merge::{merge_template_delete, Side, StoredTemplate};
        use promptflow_core::wire::Outcome;
        let mut s = sync_store();
        let ahead = now_ms() + 60_000; // a peer whose clock runs a minute fast
        let peer = WireTemplate {
            id: "New-Feature-Plan".into(),
            name: "Plan".into(),
            body: "# Plan, from a fast clock".into(),
            created_at: 1,
            updated_at: ahead,
        };
        s.apply_remote_with_templates(&[], &[TemplateOp::Upsert { template: peer.clone() }], None, &[], &[])
            .unwrap();
        assert!(s.delete_template(&peer.id).unwrap());
        let TemplateOp::Delete { deleted_at, .. } = s.template_outbox_batch(1).unwrap().remove(0).op else {
            panic!("expected the queued delete")
        };
        assert!(deleted_at > ahead, "{deleted_at} must beat the row's {ahead}");
        let on_hub = merge_template_delete(deleted_at, &StoredTemplate::Live(peer), Side::Hub);
        assert_eq!(on_hub.outcome, Outcome::Applied, "so the hub takes the delete");
    }

    /// The 410 re-offer commits with the snapshot's cursor or not at all. Split across
    /// transactions, a failure after the cursor left one the hub CAN serve — no 410 ever
    /// came back — and the work only this device still had was never offered again.
    #[test]
    fn the_snapshot_re_offer_commits_with_its_cursor_or_not_at_all() {
        let mut s = sync_store();
        let mine = saved(s.save_template(None, "Mine", "# only here", None).unwrap());
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        // Everything was acknowledged by a hub that was then restored from a backup.
        let nodes: Vec<(Uuid, i64)> =
            s.outbox_batch(100).unwrap().iter().map(|r| (r.node_id, r.queued_at)).collect();
        s.apply_remote(&[], None, &nodes).unwrap();
        ack_templates(&mut s);
        assert_eq!(s.pending_count(), 0);

        let theirs = WireNode::from(&NodeRec::new("from the snapshot".into(), NodeKind::BulletPoint, None, 0));
        let snap_tpl = TemplateOp::Upsert {
            template: WireTemplate {
                id: "New-Feature-Plan".into(),
                name: "Plan".into(),
                body: "# Plan".into(),
                created_at: 1,
                updated_at: 5,
            },
        };
        // The re-offer's own write fails — a CHECK no insert passes, reached only after
        // the merge's writes and the cursor are already in the transaction.
        s.db.execute_batch(&format!(
            "DROP TABLE template_outbox; {}",
            OUTBOX_TABLE.replace("payload TEXT NOT NULL", "payload TEXT NOT NULL CHECK (0)")
        ))
        .unwrap();
        let r = s.apply_snapshot(&[WireOp::upsert(theirs.clone())], &[snap_tpl.clone()], 40, 0);
        assert!(r.is_err());
        assert_eq!(s.sync_cursor(), None, "no cursor without its re-offer: the next cycle meets the 410 again");
        assert!(s.get(theirs.id).is_none(), "and no merge left in memory");
        assert!(s.template("New-Feature-Plan").unwrap().is_none(), "nor on disk");
        assert_eq!(s.outbox_count(), 0);

        s.db.execute_batch(&format!("DROP TABLE template_outbox; {OUTBOX_TABLE}")).unwrap();
        let d = s.apply_snapshot(&[WireOp::upsert(theirs.clone())], &[snap_tpl], 40, 0).unwrap();
        assert_eq!(d.ops.len(), 1, "the snapshot's node arrived");
        assert_eq!(s.sync_cursor(), Some(40));
        let queued: HashSet<Uuid> = s.outbox_batch(100).unwrap().iter().map(|r| r.node_id).collect();
        assert!(queued.contains(&a) && queued.contains(&theirs.id), "every live node re-offered");
        let tq: Vec<String> = template_rows(&s).into_iter().map(|(id, _)| id).collect();
        assert!(
            tq.contains(&mine.id) && tq.contains(&"New-Feature-Plan".to_string()),
            "every template re-offered: {tq:?}"
        );
    }

    // MARK: Import restores templates

    /// An import's templates go through the template outbox like a save, stamped to beat
    /// what this device holds — a row from a fast-clocked peer, or a delete still queued —
    /// while one that already IS the stored row is left exactly as it was.
    #[test]
    fn an_import_restores_templates_through_the_outbox_out_clocking_what_is_stored() {
        use crate::templates::TemplateImport;
        let mut s = sync_store();
        let ahead = now_ms() + 60_000; // a peer whose clock runs a minute fast
        let peer = WireTemplate {
            id: "New-Feature-Plan".into(),
            name: "Plan".into(),
            body: "# Plan, from a fast clock".into(),
            created_at: 1,
            updated_at: ahead,
        };
        s.apply_remote_with_templates(&[], &[TemplateOp::Upsert { template: peer.clone() }], None, &[], &[])
            .unwrap();
        let same = saved(s.save_template(None, "Same", "# same", None).unwrap());
        ack_templates(&mut s);
        let same_before = wire(&same, &s);
        let started = now_ms();

        let file = vec![
            WireTemplate { body: "# Plan, restored".into(), updated_at: 3, ..peer.clone() },
            WireTemplate { updated_at: 1, ..same_before.clone() },
            WireTemplate {
                id: "From-File".into(),
                name: "From file".into(),
                body: "# file".into(),
                created_at: 7,
                updated_at: 9,
            },
        ];
        let (_, counts) = s.import(vec![], file.clone()).unwrap();
        assert_eq!(counts, TemplateImport { imported: 2, unchanged: 1, skipped: 0 });
        let restored = crate::templates::get_wire(&s.db, &peer.id).unwrap().unwrap();
        assert_eq!(restored.body, "# Plan, restored");
        assert_eq!(restored.updated_at, ahead + 1, "the restore beats the row it replaces");
        assert_eq!(restored.created_at, 1, "and the stored birth stands");
        let new = crate::templates::get_wire(&s.db, "From-File").unwrap().unwrap();
        assert!(new.updated_at >= started, "a new one is stamped now, not the file's clock");
        assert_eq!(new.created_at, 7, "under the file's id and birth");
        assert_eq!(wire(&same, &s), same_before, "an unchanged one is not re-stamped");
        let mut q = template_rows(&s);
        q.sort();
        assert_eq!(
            q,
            vec![("From-File".to_string(), false), (peer.id.clone(), false)],
            "queued like a save: the two written, not the unchanged one",
        );
        assert_eq!(s.undo_stack.len(), 0, "an import is not undoable");

        // A delete still queued is this device's tombstone, at a clock past the fast row:
        // the restore has to beat that too, and replaces it in the queue.
        ack_templates(&mut s);
        s.delete_template(&peer.id).unwrap();
        let TemplateOp::Delete { deleted_at, .. } = s.template_outbox_batch(1).unwrap().remove(0).op else {
            panic!("expected the queued delete")
        };
        assert!(deleted_at > now_ms());
        let (_, counts) = s.import(vec![], file).unwrap();
        assert_eq!((counts.imported, counts.unchanged), (1, 2));
        let back = crate::templates::get_wire(&s.db, &peer.id).unwrap().unwrap();
        assert_eq!(back.updated_at, deleted_at + 1);
        assert_eq!(template_rows(&s), vec![(peer.id.clone(), false)]);
    }

    /// A Join's backup is an importable whole-store document: outline AND templates come
    /// back from it — into another store, since this one, JoinPending, refuses any import.
    #[test]
    fn a_pre_join_backup_restores_its_outline_and_its_templates() {
        let dir = tempdir::TempDir::new("pf-join").unwrap();
        let mut s = configurable_store();
        s.set_setting("autoArchive", "0").unwrap();
        s.insert_tree(crate::seed::welcome_tree()).unwrap();
        s.seed_templates().unwrap();
        let first = s.templates()[0].id.clone();
        s.save_template(Some(&first), "Edited default", "# edited", None).unwrap();
        s.save_template(None, "Only on this Mac", "# mine\n- ", None).unwrap();
        let set = |s: &Store| {
            let mut v: Vec<(String, String, String)> =
                s.templates().into_iter().map(|t| (t.id, t.name, t.body)).collect();
            v.sort();
            v
        };
        let want = set(&s);
        let n = s.node_count();

        let done = s.configure_sync(SyncPhase::Unconfigured, join_target(dir.path())).unwrap();
        assert!(s.templates().is_empty(), "the join wiped them");
        let json = std::fs::read_to_string(done.backup.unwrap()).unwrap();
        assert_eq!(crate::archive::import_json(&mut s, &json).err().as_deref(), Some(JOINING));
        assert!(s.templates().is_empty(), "a refused import writes no template either");

        let mut fresh = mem_store();
        let out = crate::archive::import_json(&mut fresh, &json).unwrap();
        assert_eq!(out.nodes, n);
        assert_eq!(set(&fresh), want, "every template, id name and body");
        assert_eq!(out.templates.imported, want.len());
    }

    // MARK: The conflicts list (Phase 5.1, D8)
    //
    // Text a sync merge replaced is KEPT, in a device-local list, in the same transaction
    // as the merge. These drive the store's remote-apply paths directly (a pull is
    // `apply_remote`, a push's answer `apply_push_answer`); the e2e suite runs the same
    // races through the real hub.

    fn kept(s: &Store) -> Vec<(String, String)> {
        s.conflicts()
            .unwrap()
            .into_iter()
            .map(|c| (c.cause, c.lost_text))
            .collect()
    }

    fn tick() {
        std::thread::sleep(std::time::Duration::from_millis(3));
    }

    /// The version another device would send: this node, with `text` at content clock `at`.
    fn version(s: &Store, id: Uuid, text: &str, at: i64) -> WireNode {
        let mut w = WireNode::from(s.get(id).unwrap());
        w.text = text.into();
        w.updated_at = at;
        w
    }

    /// The hub took everything queued: clear the rows, and record each upsert's content as
    /// accepted at `until` — what `run_cycle` does with an all-`applied` answer.
    fn push_accepted(s: &mut Store, until: i64) {
        let rows = s.outbox_batch(1000).unwrap();
        let clear: Vec<(Uuid, i64)> = rows.iter().map(|r| (r.node_id, r.queued_at)).collect();
        let nodes = rows
            .iter()
            .filter_map(|r| match &r.op {
                WireOp::Upsert { node } => Some((node.id, node.updated_at)),
                _ => None,
            })
            .collect();
        let accepted = Accepted { nodes, templates: Vec::new(), until_seq: until };
        s.apply_push_answer(&[], &[], &clear, &[], &accepted).unwrap();
    }

    /// A Seeded store holding one node whose text "shared" both devices have: pushed,
    /// accepted, and pulled past — no mark left. Returns (store, id, the shared clock).
    fn shared_node() -> (Store, Uuid, i64) {
        let mut s = sync_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "shared".into(), None, None, None).unwrap();
        push_accepted(&mut s, 1);
        s.apply_remote(&[], Some(1), &[]).unwrap();
        assert_eq!(s.edit_mark(a), None, "settled and let go");
        let t0 = s.get(a).unwrap().updated_at;
        tick();
        (s, a, t0)
    }

    #[test]
    fn a_pull_over_a_pending_text_edit_keeps_it() {
        let (mut s, a, _) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let mine_at = s.get(a).unwrap().updated_at;
        let theirs = version(&s, a, "theirs", mine_at + 1_000);
        s.apply_remote(&[WireOp::upsert(theirs)], Some(2), &[]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "theirs", "the merge is unchanged: newer wins");
        assert_eq!(kept(&s), vec![("replaced".into(), "mine".into())]);
        let c = &s.conflicts().unwrap()[0];
        assert_eq!((c.lost_at, c.won_text.as_deref(), c.won_at), (mine_at, Some("theirs"), Some(mine_at + 1_000)));
        assert_eq!((c.record.as_str(), c.record_id.clone()), ("node", a.to_string()));
        assert_eq!(s.sync_cursor(), Some(2), "kept in the same apply as the cursor");
        assert_eq!(s.edit_mark(a), None, "the edit is spent");
    }

    /// The entry, the merge and the cursor commit together or not at all: a write that
    /// fails leaves memory, the cursor and the list exactly as they were, and the retry
    /// keeps the text once.
    #[test]
    fn a_failed_write_keeps_no_entry() {
        let (mut s, a, _) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let mine_at = s.get(a).unwrap().updated_at;
        let mark = s.edit_mark(a);
        let ddl = "CREATE TABLE sync_conflicts (id INTEGER PRIMARY KEY AUTOINCREMENT,
            record TEXT NOT NULL, record_id TEXT NOT NULL, cause TEXT NOT NULL,
            lost_text TEXT NOT NULL CHECK (0), lost_note TEXT NOT NULL DEFAULT '',
            lost_at INTEGER NOT NULL, won_text TEXT, won_at INTEGER,
            captured_at INTEGER NOT NULL, bytes INTEGER NOT NULL);";
        s.db.execute_batch(&format!("DROP TABLE sync_conflicts; {ddl}")).unwrap();
        let theirs = WireOp::upsert(version(&s, a, "theirs", mine_at + 1_000));
        let r = s.apply_remote(std::slice::from_ref(&theirs), Some(2), &[]);
        assert!(r.unwrap_err().contains("CHECK"), "the failure is the list's own write");
        assert_eq!(s.get(a).unwrap().text, "mine", "no merge left in memory");
        assert_eq!(s.sync_cursor(), Some(1), "no cursor without its entry");
        assert_eq!(s.edit_mark(a), mark, "the mark is as it was");

        s.db.execute_batch(&format!("DROP TABLE sync_conflicts; {}", ddl.replace(" CHECK (0)", "")))
            .unwrap();
        s.apply_remote(&[theirs], Some(2), &[]).unwrap();
        assert_eq!(kept(&s), vec![("replaced".into(), "mine".into())], "kept exactly once");
    }

    /// A pending row is a whole node image, queued for a completion just as for typing.
    /// Only a CONTENT edit is this device's text to keep.
    #[test]
    fn a_structure_only_pending_row_keeps_nothing() {
        let (mut s, a, _) = shared_node();
        s.toggle_completed(a).unwrap();
        assert_eq!(s.outbox_count(), 1, "the completion is queued…");
        assert_eq!(s.edit_mark(a), None, "…but it is no text edit");
        let at = s.get(a).unwrap().updated_at;
        s.apply_remote(&[WireOp::upsert(version(&s, a, "retyped there", at + 1_000))], Some(2), &[])
            .unwrap();
        assert_eq!(s.get(a).unwrap().text, "retyped there");
        assert!(kept(&s).is_empty(), "completion against a retype is no conflict");
    }

    /// Switching sync back on re-offers every node; a re-offer is no edit.
    #[test]
    fn a_reoffered_row_keeps_nothing() {
        let (mut s, a, t0) = shared_node();
        s.set_sync_enabled(false).unwrap();
        s.set_sync_enabled(true).unwrap();
        assert!(s.outbox_count() >= 1, "re-offered");
        s.apply_remote(&[WireOp::upsert(version(&s, a, "theirs", t0 + 5_000))], Some(2), &[])
            .unwrap();
        assert!(kept(&s).is_empty());
    }

    /// An edit made while sync was switched off is weighed like any other once it is on.
    #[test]
    fn an_edit_made_while_off_is_kept() {
        let (mut s, a, _) = shared_node();
        s.set_sync_enabled(false).unwrap();
        s.set_text(a, "typed while off".into(), None, None, None).unwrap();
        s.set_sync_enabled(true).unwrap();
        let at = s.get(a).unwrap().updated_at;
        s.apply_remote(&[WireOp::upsert(version(&s, a, "theirs", at + 1_000))], Some(2), &[])
            .unwrap();
        assert_eq!(kept(&s), vec![("replaced".into(), "typed while off".into())]);
    }

    /// attack-data M3: the base of an edit made while off is the clock it was REALLY made
    /// on — not the moment sync was switched off. Another device's edit stamped between
    /// the two, accepted by the hub while this Mac was off, is kept when this Mac's newer
    /// edit overwrites it.
    #[test]
    fn a_remote_edit_stamped_before_the_switch_off_is_kept() {
        let (mut s, a, t0) = shared_node();
        s.set_sync_enabled(false).unwrap();
        tick();
        s.set_text(a, "mac, offline".into(), None, None, None).unwrap();
        s.set_sync_enabled(true).unwrap();
        let ipad = version(&s, a, "ipad, earlier", t0 + 1);
        s.apply_remote(&[WireOp::upsert(ipad)], Some(2), &[]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "mac, offline", "the newer edit stands");
        assert_eq!(kept(&s), vec![("overwritten".into(), "ipad, earlier".into())]);
    }

    /// Once the edit has been replaced, a SECOND remote change (in the same page here, so
    /// the mark is still in hand) replaces text that was never this device's.
    #[test]
    fn a_second_remote_change_keeps_no_second_entry() {
        let (mut s, a, _) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let at = s.get(a).unwrap().updated_at;
        let one = version(&s, a, "theirs one", at + 1_000);
        let two = version(&s, a, "theirs two", at + 2_000);
        s.apply_remote(&[WireOp::upsert(one), WireOp::upsert(two)], Some(3), &[]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "theirs two");
        assert_eq!(kept(&s), vec![("replaced".into(), "mine".into())]);
        s.apply_remote(&[WireOp::upsert(version(&s, a, "theirs three", at + 3_000))], Some(4), &[])
            .unwrap();
        assert_eq!(kept(&s).len(), 1);
    }

    /// The push-answer race: this device's push LOST, and the winner comes back as the
    /// `current` of the very row the answer is clearing — still this device's lost edit.
    #[test]
    fn a_push_current_that_beats_the_edit_keeps_it() {
        let (mut s, a, _) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let at = s.get(a).unwrap().updated_at;
        let clear: Vec<(Uuid, i64)> = s.outbox_batch(10).unwrap().iter().map(|r| (r.node_id, r.queued_at)).collect();
        let current = version(&s, a, "theirs", at + 1_000);
        s.apply_push_answer(&[WireOp::upsert(current)], &[], &clear, &[], &Accepted::default())
            .unwrap();
        assert_eq!(s.outbox_count(), 0, "answered");
        assert_eq!(kept(&s), vec![("replaced".into(), "mine".into())]);
    }

    #[test]
    fn a_remote_delete_of_an_edited_node_keeps_it() {
        let (mut s, a, _) = shared_node();
        // An untouched node deleted elsewhere keeps nothing.
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        let b = b.new_node.unwrap();
        push_accepted(&mut s, 2);
        s.apply_remote(&[], Some(2), &[]).unwrap();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let at = s.get(a).unwrap().updated_at;
        s.apply_remote(
            &[WireOp::Delete { id: a, deleted_at: at + 1_000 }, WireOp::Delete { id: b, deleted_at: at + 1_000 }],
            Some(3),
            &[],
        )
        .unwrap();
        assert!(s.get(a).is_none() && s.get(b).is_none());
        assert_eq!(kept(&s), vec![("deleted".into(), "mine".into())]);
        let c = &s.conflicts().unwrap()[0];
        assert_eq!((c.won_text.as_ref(), c.won_at), (None, Some(at + 1_000)));
        assert_eq!(s.edit_mark(a), None);
    }

    /// The winning device: an edit this device never saw, which its own newer pending
    /// edit is about to overwrite at the hub, is kept here — the only place it still exists.
    #[test]
    fn an_incoming_edit_our_pending_edit_will_overwrite_is_kept() {
        let (mut s, a, t0) = shared_node();
        tick();
        s.set_text(a, "mine, newer".into(), None, None, None).unwrap();
        let mine_at = s.get(a).unwrap().updated_at;
        let theirs = version(&s, a, "theirs, older", t0 + 1);
        s.apply_remote(&[WireOp::upsert(theirs)], Some(2), &[]).unwrap();
        assert_eq!(s.get(a).unwrap().text, "mine, newer");
        assert_eq!(kept(&s), vec![("overwritten".into(), "theirs, older".into())]);
        let c = &s.conflicts().unwrap()[0];
        assert_eq!((c.lost_at, c.won_text.as_deref(), c.won_at), (t0 + 1, Some("mine, newer"), Some(mine_at)));
    }

    /// A version at or below what this device had already seen is not news: another
    /// device's move carrying the old shared text (a server-filed row, say) keeps nothing.
    #[test]
    fn an_echo_of_our_own_accepted_text_is_not_a_conflict() {
        let (mut s, a, t0) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let mut moved = version(&s, a, "shared", t0);
        moved.is_highlighted = true;
        moved.structure_updated_at = t0 + 10_000;
        s.apply_remote(&[WireOp::upsert(moved)], Some(2), &[]).unwrap();
        assert!(s.get(a).unwrap().is_highlighted, "the move landed");
        assert_eq!(s.get(a).unwrap().text, "mine");
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn after_a_capture_a_structure_edit_clears_the_mark() {
        let (mut s, a, _) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let at = s.get(a).unwrap().updated_at;
        s.apply_remote(&[WireOp::upsert(version(&s, a, "theirs", at + 1_000))], Some(2), &[])
            .unwrap();
        assert_eq!(kept(&s).len(), 1);
        // A completion here re-queues the node with THEIR text in its image…
        s.toggle_completed(a).unwrap();
        // …and a later change to that text elsewhere is not this device's loss.
        s.apply_remote(&[WireOp::upsert(version(&s, a, "theirs again", at + 2_000))], Some(3), &[])
            .unwrap();
        assert_eq!(kept(&s).len(), 1);
    }

    /// A typing burst is many commits: the mark keeps the clock the FIRST was made on top
    /// of, so a version stamped anywhere since still reads as unseen.
    #[test]
    fn typing_on_keeps_the_original_base() {
        let (mut s, a, t0) = shared_node();
        for t in ["m", "mi", "min"] {
            s.set_text(a, t.into(), None, None, None).unwrap();
            tick();
        }
        let m = s.edit_mark(a).unwrap();
        assert_eq!(m.base, t0, "the pre-edit clock");
        assert_eq!(m.local_at, Some(s.get(a).unwrap().updated_at));
    }

    /// attack-data M1: the hub took this device's first draft (a partial merge: its text
    /// with another device's completion) while the user went on typing. The repair that
    /// echoes the first draft is this device's own — not "another device's edit".
    #[test]
    fn typing_through_an_accepted_push_records_the_accepted_draft() {
        let (mut s, a, _) = shared_node();
        s.set_text(a, "draft 1".into(), None, None, None).unwrap();
        let sent = s.outbox_batch(10).unwrap();
        let guard: Vec<(Uuid, i64)> = sent.iter().map(|r| (r.node_id, r.queued_at)).collect();
        let draft1 = s.get(a).unwrap().clone();
        tick();
        s.set_text(a, "draft 2".into(), None, None, None).unwrap(); // during the push
        let mut current = WireNode::from(&draft1);
        current.is_completed = true; // another device's completion, merged in
        current.structure_updated_at = draft1.updated_at + 5_000;
        let accepted = Accepted { nodes: vec![(a, draft1.updated_at)], templates: vec![], until_seq: 7 };
        s.apply_push_answer(&[WireOp::upsert(current)], &[], &guard, &[], &accepted).unwrap();
        assert_eq!(s.get(a).unwrap().text, "draft 2");
        assert!(s.get(a).unwrap().is_completed);
        assert!(kept(&s).is_empty(), "draft 1 is this device's own: {:?}", kept(&s));
        assert_eq!(s.outbox_count(), 1, "draft 2 is still owed");
    }

    /// attack-data M2, the mirror of the push-answer race: this device's newer edit was
    /// accepted (and its row cleared) before its pull ever saw the older concurrent edit,
    /// which reached the hub just before it. The next pull brings that edit; it is kept.
    #[test]
    fn an_older_edit_that_reached_the_hub_first_is_kept_after_our_push_clears() {
        let (mut s, a, t0) = shared_node();
        tick();
        s.set_text(a, "studio, newer".into(), None, None, None).unwrap();
        push_accepted(&mut s, 10);
        assert_eq!(s.outbox_count(), 0, "cleared…");
        assert!(s.edit_mark(a).is_some(), "…but the mark waits for the pull to pass seq 10");
        let mac = version(&s, a, "mac, older", t0 + 1);
        s.apply_remote(&[WireOp::upsert(mac)], Some(10), &[]).unwrap();
        assert_eq!(kept(&s), vec![("overwritten".into(), "mac, older".into())]);
        assert_eq!(s.edit_mark(a), None, "settled at 10 and let go");
    }

    /// The edit was accepted and then a device that SAW it edited again: an ordinary
    /// sequential change, not a conflict — the accepted list is what says so.
    #[test]
    fn a_later_edit_from_a_device_that_saw_ours_is_not_a_conflict() {
        let (mut s, a, _) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        let at = s.get(a).unwrap().updated_at;
        push_accepted(&mut s, 5);
        s.apply_remote(&[WireOp::upsert(version(&s, a, "theirs, later", at + 1_000))], Some(6), &[])
            .unwrap();
        assert_eq!(s.get(a).unwrap().text, "theirs, later");
        assert!(kept(&s).is_empty());
    }

    /// attack-data minor 4: a kept version is SEEN from then on — another copy of it (the
    /// same device's later completion, carrying the same text) does not bring a dismissed
    /// entry back.
    #[test]
    fn a_dismissed_overwritten_entry_does_not_come_back() {
        let (mut s, a, t0) = shared_node();
        tick();
        s.set_text(a, "mine, newer".into(), None, None, None).unwrap();
        let theirs = version(&s, a, "theirs, older", t0 + 1);
        s.apply_remote(&[WireOp::upsert(theirs.clone())], Some(2), &[]).unwrap();
        assert_eq!(kept(&s).len(), 1);
        assert_eq!(s.dismiss_conflicts_up_to(i64::MAX).unwrap(), 1);
        let mut completed = theirs;
        completed.is_completed = true;
        completed.structure_updated_at = t0 + 9_000;
        s.apply_remote(&[WireOp::upsert(completed)], Some(3), &[]).unwrap();
        assert!(s.get(a).unwrap().is_completed);
        assert!(kept(&s).is_empty(), "dismissed stays dismissed");
    }

    /// A local edit whose clock is BEHIND what it was made on (another device's clock runs
    /// fast) loses at the hub — and is still recognised as this device's edit when the
    /// winner comes back: the mark matches the live clock, it never compares against it.
    #[test]
    fn a_local_edit_clocked_behind_its_base_is_still_kept() {
        let (mut s, a, _) = shared_node();
        let future = now_ms() + 60_000;
        s.apply_remote(&[WireOp::upsert(version(&s, a, "fast clock", future))], Some(2), &[])
            .unwrap();
        s.set_text(a, "mine, slow clock".into(), None, None, None).unwrap();
        assert!(s.get(a).unwrap().updated_at < future);
        let clear: Vec<(Uuid, i64)> = s.outbox_batch(10).unwrap().iter().map(|r| (r.node_id, r.queued_at)).collect();
        let current = version(&s, a, "fast clock", future);
        s.apply_push_answer(&[WireOp::upsert(current)], &[], &clear, &[], &Accepted::default())
            .unwrap();
        assert_eq!(kept(&s), vec![("replaced".into(), "mine, slow clock".into())]);
    }

    /// A local delete lets go of the node's mark; an undo that brings content back marks
    /// it again (the restamped content is a local edit).
    #[test]
    fn a_local_delete_drops_the_mark_and_an_undo_marks_again() {
        let (mut s, a, t0) = shared_node();
        s.set_text(a, "mine".into(), None, None, None).unwrap();
        assert!(s.edit_mark(a).is_some());
        s.delete(a).unwrap();
        assert_eq!(s.edit_mark(a), None);
        s.undo().unwrap();
        let m = s.edit_mark(a).expect("the restored node is marked");
        assert_eq!(m.base, 0, "it reappeared");
        assert!(m.local_at.unwrap() > t0);
    }

    /// A never-configured store keeps no marks at all.
    #[test]
    fn an_unconfigured_store_marks_nothing() {
        let mut s = mem_store();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "local only".into(), None, None, None).unwrap();
        assert_eq!(s.edit_mark(a), None);
    }

    // Templates: the same rules over (name, body) under one clock.

    fn template_version(s: &Store, id: &str, body: &str, at: i64) -> WireTemplate {
        let mut t = crate::templates::get_wire(&s.db, id).unwrap().unwrap();
        t.body = body.into();
        t.updated_at = at;
        t
    }

    /// A Seeded store with one template both devices have, settled: (store, id, clock).
    fn shared_template() -> (Store, String, i64) {
        let mut s = sync_store();
        let t = saved(s.save_template(None, "Plan", "shared body", None).unwrap());
        let rows: Vec<(String, i64)> =
            s.template_outbox_batch(10).unwrap().into_iter().map(|r| (r.template_id, r.queued_at)).collect();
        let at = wire(&t, &s).updated_at;
        let accepted = Accepted { nodes: vec![], templates: vec![(t.id.clone(), at)], until_seq: 1 };
        s.apply_push_answer(&[], &[], &[], &rows, &accepted).unwrap();
        s.apply_remote(&[], Some(1), &[]).unwrap();
        tick();
        (s, t.id, at)
    }

    #[test]
    fn a_template_save_replaced_by_a_newer_one_is_kept() {
        let (mut s, id, _) = shared_template();
        s.save_template(Some(&id), "Plan", "my body", None).unwrap();
        let at = crate::templates::get_wire(&s.db, &id).unwrap().unwrap().updated_at;
        let theirs = TemplateOp::Upsert { template: template_version(&s, &id, "their body", at + 1_000) };
        s.apply_remote_with_templates(&[], &[theirs], Some(2), &[], &[]).unwrap();
        assert_eq!(kept(&s), vec![("replaced".into(), "Plan".into())]);
        assert_eq!(s.conflicts().unwrap()[0].lost_note, "my body");
        assert_eq!(s.conflicts().unwrap()[0].record, "template");
    }

    #[test]
    fn a_template_push_current_that_beats_the_save_is_kept() {
        let (mut s, id, _) = shared_template();
        s.save_template(Some(&id), "Plan", "my body", None).unwrap();
        let at = crate::templates::get_wire(&s.db, &id).unwrap().unwrap().updated_at;
        let rows: Vec<(String, i64)> =
            s.template_outbox_batch(10).unwrap().into_iter().map(|r| (r.template_id, r.queued_at)).collect();
        let current = TemplateOp::Upsert { template: template_version(&s, &id, "their body", at + 1_000) };
        s.apply_push_answer(&[], &[current], &[], &rows, &Accepted::default()).unwrap();
        assert_eq!(s.template_outbox_count(), 0);
        assert_eq!(kept(&s), vec![("replaced".into(), "Plan".into())]);
    }

    #[test]
    fn a_remote_delete_of_a_saved_template_is_kept() {
        let (mut s, id, _) = shared_template();
        s.save_template(Some(&id), "Plan", "my body", None).unwrap();
        let at = crate::templates::get_wire(&s.db, &id).unwrap().unwrap().updated_at;
        let gone = TemplateOp::Delete { id: id.clone(), deleted_at: at + 1_000 };
        s.apply_remote_with_templates(&[], &[gone], Some(2), &[], &[]).unwrap();
        assert!(s.template(&id).unwrap().is_none());
        assert_eq!(kept(&s), vec![("deleted".into(), "Plan".into())]);
    }

    #[test]
    fn an_older_template_save_our_save_will_overwrite_is_kept() {
        let (mut s, id, t0) = shared_template();
        tick();
        s.save_template(Some(&id), "Plan", "my body, newer", None).unwrap();
        let theirs = TemplateOp::Upsert { template: template_version(&s, &id, "their body, older", t0 + 1) };
        s.apply_remote_with_templates(&[], &[theirs], Some(2), &[], &[]).unwrap();
        assert_eq!(s.template(&id).unwrap().unwrap().body, "my body, newer");
        assert_eq!(kept(&s), vec![("overwritten".into(), "Plan".into())]);
        assert_eq!(s.conflicts().unwrap()[0].lost_note, "their body, older");
    }

    fn some_conflict(n: usize) -> persist::ConflictRow {
        persist::ConflictRow {
            record: "node",
            record_id: format!("id-{n}"),
            cause: "replaced",
            lost_text: format!("lost {n}"),
            lost_note: String::new(),
            lost_at: n as i64,
            won_text: Some("won".into()),
            won_at: Some(n as i64 + 1),
        }
    }

    fn keep(s: &mut Store, rows: Vec<persist::ConflictRow>) {
        let mut plan = persist::ApplyPlan::local(Vec::new(), false, false);
        plan.conflicts = rows;
        persist::apply_plan(&mut s.db, plan).unwrap();
    }

    #[test]
    fn dismiss_and_dismiss_all() {
        let mut s = sync_store();
        keep(&mut s, (0..3).map(some_conflict).collect());
        let list = s.conflicts().unwrap();
        assert_eq!(list.iter().map(|c| c.lost_text.as_str()).collect::<Vec<_>>(), ["lost 2", "lost 1", "lost 0"], "newest first");
        let rev = s.conflicts_rev();
        assert!(s.dismiss_conflict(list[1].id).unwrap());
        assert!(!s.dismiss_conflict(list[1].id).unwrap(), "already gone");
        assert!(s.conflicts_rev() > rev);
        assert_eq!(s.conflict_count(), 2);
        assert_eq!(s.dismiss_conflicts_up_to(list[0].id).unwrap(), 2);
        assert_eq!(s.conflict_count(), 0);
        // An identical entry is kept once.
        keep(&mut s, vec![some_conflict(7), some_conflict(7)]);
        assert_eq!(s.conflict_count(), 1);
    }

    /// "Dismiss all" removes what the panel SHOWED and nothing newer: an entry a pull page
    /// kept while the panel still showed the older list (it re-reads only when the cycle
    /// publishes, after the push) has a larger id and survives, to be shown next.
    #[test]
    fn dismiss_all_keeps_an_entry_the_panel_never_showed() {
        let mut s = sync_store();
        keep(&mut s, (0..2).map(some_conflict).collect());
        let shown = s.conflicts().unwrap();
        let newest_shown = shown.iter().map(|c| c.id).max().unwrap();
        // A pull keeps another entry before the user confirms.
        keep(&mut s, vec![some_conflict(9)]);
        let rev = s.conflicts_rev();
        assert_eq!(s.dismiss_conflicts_up_to(newest_shown).unwrap(), 2, "exactly what was shown");
        let left = s.conflicts().unwrap();
        assert_eq!(left.iter().map(|c| c.lost_text.as_str()).collect::<Vec<_>>(), ["lost 9"]);
        assert!(s.conflicts_rev() > rev, "the list changed: every window re-reads");
        // Nothing at or below the bound: nothing goes, the rev stays.
        let rev = s.conflicts_rev();
        assert_eq!(s.dismiss_conflicts_up_to(newest_shown).unwrap(), 0);
        assert_eq!(s.conflicts_rev(), rev);
    }

    /// The list is the user's, not the hub's: Leave keeps it, and so does a Join's wipe.
    #[test]
    fn the_conflicts_list_survives_join_and_leave() {
        let dir = tempdir::TempDir::new("pf-join-conflicts").unwrap();
        let mut s = configurable_store();
        keep(&mut s, vec![some_conflict(1)]);
        s.configure_sync(SyncPhase::Unconfigured, join_target(dir.path())).unwrap();
        assert_eq!(s.conflict_count(), 1, "the Join's wipe kept it");
        s.configure_sync(SyncPhase::JoinPending, SyncTarget::Leave).unwrap();
        assert_eq!(s.conflict_count(), 1, "Leave kept it");
    }

    #[test]
    fn block_move_and_toggle() {
        let mut s = mem_store();
        let mut ids = Vec::new();
        for _ in 0..4 {
            let (_, o) = s.append_root(NodeKind::Checkbox).unwrap();
            ids.push(o.new_node.unwrap());
        }
        // Move the first two down past the third.
        let block = [ids[0], ids[1]];
        let (_, out) = s.move_block_by(&block, 1, false).unwrap();
        assert!(out.moved);
        assert_eq!(s.roots(), vec![ids[2], ids[0], ids[1], ids[3]]);
        // Uniform toggle: mixed → all complete; one undo step restores.
        s.toggle_completed(ids[3]).unwrap();
        s.toggle_completed_block(&ids).unwrap();
        assert!(ids.iter().all(|i| s.get(*i).unwrap().is_completed));
    }
}
