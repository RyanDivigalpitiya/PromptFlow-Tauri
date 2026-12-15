use crate::model::{now_ms, NodeKind, NodeRec, Stage, TrackerRole};
use promptflow_core::wire::{
    TemplateOp, TemplateTombstone, TombstoneRef, WireNode, WireOp, WireTemplate,
};
use rusqlite::{params, Connection};
use std::collections::HashMap;
use uuid::Uuid;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS nodes (
  id            TEXT PRIMARY KEY,
  parent        TEXT,
  position      INTEGER NOT NULL,
  text          TEXT NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL,
  is_completed  INTEGER NOT NULL DEFAULT 0,
  is_highlighted INTEGER NOT NULL DEFAULT 0,
  stage         TEXT NOT NULL DEFAULT 'planning',
  prefers_executing INTEGER NOT NULL DEFAULT 0,
  focus_position INTEGER,
  tracker_role  TEXT,
  is_collapsed  INTEGER NOT NULL DEFAULT 0,
  bold_ranges   TEXT NOT NULL DEFAULT '[]',
  italic_ranges TEXT NOT NULL DEFAULT '[]',
  underline_ranges TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  structure_updated_at INTEGER NOT NULL DEFAULT 0,
  completed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- The sync outbox. It lives in the SAME database as the nodes precisely so a row can be
-- queued inside the very transaction that persists the change it describes: split across
-- two files, a crash between them would either lose an edit's sync forever or queue one
-- that never happened. Coalesced per node by the primary key — the latest image wins, and
-- a delete replaces a queued upsert (and an upsert a queued delete, which is what an
-- undone deletion is).
CREATE TABLE IF NOT EXISTS outbox (
  node_id   TEXT PRIMARY KEY,
  op        TEXT NOT NULL,    -- 'upsert' | 'delete'
  payload   TEXT NOT NULL,    -- WireNode JSON, or {id, deletedAt}
  queued_at INTEGER NOT NULL  -- guards the clear: a row re-queued since we read it stays
);
-- Prompt templates, created and edited in the app (see templates.rs) and synced as the
-- second record type (one clock, `updated_at`, over name and body). Not undoable, and no
-- node refers to a template — the ⋯ menu copies a body INTO a node, it does not link one.
CREATE TABLE IF NOT EXISTS prompt_templates (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- The templates' outbox: the same mechanism as `outbox` — written in the SAME transaction
-- as the change it describes, coalesced per template, cleared under a `queued_at` guard,
-- its pending deletes read as this device's template tombstones — in a sibling table,
-- because `outbox` is keyed and read as node UUIDs everywhere (`outbox_batch` fails the
-- whole batch on a non-UUID id, which would stop every node push) and SQLite cannot
-- re-key a table that holds a live delete journal without rebuilding it.
CREATE TABLE IF NOT EXISTS template_outbox (
  template_id TEXT PRIMARY KEY,
  op          TEXT NOT NULL,    -- 'upsert' | 'delete'
  payload     TEXT NOT NULL,    -- WireTemplate JSON, or {id, deletedAt}
  queued_at   INTEGER NOT NULL
);
-- Edit marks (the conflicts list, Phase 5.1): what this device knows about its OWN edits
-- of a record that the hub has not yet accepted, or has accepted but this device has not
-- yet pulled past. Local only, never queued, never exported. One row per record with
-- such an edit; it outlives the outbox row (a cleared row's edit can still meet an older
-- concurrent one on the next pull) and exists while sync is switched off (an edit made
-- then is weighed the same way once it is back on). See `EditMark`.
CREATE TABLE IF NOT EXISTS sync_edit_marks (
  record    TEXT NOT NULL,             -- 'node' | 'template'
  record_id TEXT NOT NULL,             -- node uuid | template id
  base      INTEGER NOT NULL,          -- newest clock of it seen from ELSEWHERE: what the edits were made on top of
  local_at  INTEGER,                   -- the clock of this device's newest edit of it; NULL once that edit has settled
  accepted  TEXT NOT NULL DEFAULT '[]',-- [[clock, untilSeq], ...]: own versions the hub took, until a pull passes untilSeq
  PRIMARY KEY (record, record_id)
);
-- The conflicts list (D8): text a sync merge replaced, kept on this device so it is not
-- simply gone. Local only — never queued, never exported, never in a pre-join backup —
-- and untouched by Seed, Join and Leave. Capped (`CONFLICTS_MAX_ROWS` /
-- `CONFLICTS_MAX_BYTES`, oldest evicted first, the newest always kept) in the same
-- transaction as each insert.
CREATE TABLE IF NOT EXISTS sync_conflicts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  record      TEXT NOT NULL,           -- 'node' | 'template'
  record_id   TEXT NOT NULL,           -- node uuid | template id
  cause       TEXT NOT NULL,           -- 'replaced' | 'deleted' | 'overwritten'
  lost_text   TEXT NOT NULL,           -- node text | template name
  lost_note   TEXT NOT NULL DEFAULT '',-- node note | template body
  lost_at     INTEGER NOT NULL,        -- the losing version's clock
  won_text    TEXT,                    -- the winner's text / name (first 2,000 chars); NULL for 'deleted'
  won_at      INTEGER,                 -- the winner's clock (its deletedAt for 'deleted')
  captured_at INTEGER NOT NULL,
  bytes       INTEGER NOT NULL         -- len(lost_text) + len(lost_note) + len(won_text), in bytes
);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_record ON sync_conflicts(record, record_id);
";

/// The conflicts list keeps at most this many entries…
pub const CONFLICTS_MAX_ROWS: i64 = 100;
/// …and at most this many bytes of text, the newest always kept even alone over it (one
/// node once held 4.25M characters).
pub const CONFLICTS_MAX_BYTES: i64 = 8 * 1024 * 1024;
/// How much of the WINNING text an entry keeps: context, not a second copy.
pub const CONFLICT_WON_CHARS: usize = 2000;
/// A guard on one mark's accepted list — never reached in practice, because every cycle
/// pulls (and so settles the previous push) before it pushes again.
const MARK_ACCEPTED_MAX: usize = 32;

/// What this device knows about its own edits of one record (see `sync_edit_marks`).
///
/// The point is to tell, when a remote version of the record arrives, three things the
/// merge alone cannot: whether the version it REPLACES is this device's edit that the hub
/// never took (`unaccepted` — the losing device's entry, "replaced"); whether a version it
/// KEEPS this device's edit over is one this device never saw (`unseen` — the winning
/// device's entry, "overwritten"); and neither, for everything else. A pending outbox row
/// cannot say that: it is a whole node image, queued just as well for a completion, a
/// move or a re-offer as for typing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EditMark {
    /// The newest clock of this record this device has seen from ELSEWHERE — adopted from
    /// the hub, kept over (and recorded), or its own version settled. A version at or
    /// below it is not news.
    pub base: i64,
    /// The clock of this device's newest edit of the record, until that edit settles.
    pub local_at: Option<i64>,
    /// This device's versions the hub ACCEPTED, each with the hub sequence its push was
    /// answered at: until a pull has passed that sequence, a version from elsewhere that
    /// reached the hub before it may still arrive, and these clocks are what tell such a
    /// version from an echo of this device's own.
    pub accepted: Vec<(i64, i64)>,
}

impl EditMark {
    pub fn is_accepted(&self, clock: i64) -> bool {
        self.accepted.iter().any(|(c, _)| *c == clock)
    }

    /// The version at `clock` is this device's own edit, and the hub has not taken it.
    pub fn unaccepted(&self, clock: i64) -> bool {
        self.local_at == Some(clock) && !self.is_accepted(clock)
    }

    /// The version at `clock` is this device's own (taken by the hub or not), not yet
    /// settled.
    pub fn ours(&self, clock: i64) -> bool {
        self.local_at == Some(clock) || self.is_accepted(clock)
    }

    /// A version at `clock` is one this device has never seen: newer than everything it
    /// has from elsewhere, and none of its own.
    pub fn unseen(&self, clock: i64) -> bool {
        clock > self.base && !self.ours(clock)
    }

    /// The hub took this device's version at `clock`, answering at `until_seq`. Only a
    /// clock above `base` is this device's own: a pushed image may carry content it had
    /// adopted (a completion queues the whole node).
    pub fn accept(&mut self, clock: i64, until_seq: i64) {
        if clock <= self.base || self.is_accepted(clock) {
            return;
        }
        self.accepted.push((clock, until_seq));
        while self.accepted.len() > MARK_ACCEPTED_MAX {
            let (oldest, _) = self.accepted.remove(0);
            self.settle_one(oldest);
        }
    }

    fn settle_one(&mut self, clock: i64) {
        self.base = self.base.max(clock);
        if self.local_at == Some(clock) {
            self.local_at = None;
        }
    }

    /// The pull has reached `cursor`: every accepted version answered at or below it is
    /// settled — any version from elsewhere that reached the hub before it has now been
    /// seen, and whatever arrives later was written over it.
    pub fn settle(&mut self, cursor: i64) {
        let (done, keep): (Vec<_>, Vec<_>) =
            self.accepted.iter().copied().partition(|(_, until)| *until <= cursor);
        self.accepted = keep;
        for (clock, _) in done {
            self.settle_one(clock);
        }
    }

    /// Settle everything — after a snapshot, whose log may not be the one the sequences
    /// came from.
    pub fn settle_all(&mut self) {
        self.settle(i64::MAX);
    }
}

/// A change to one edit mark, computed by a remote apply.
#[derive(Debug, Clone, PartialEq)]
pub enum MarkWrite {
    Put {
        record: &'static str,
        id: String,
        mark: EditMark,
    },
    Drop {
        record: &'static str,
        id: String,
    },
}

/// One entry for the conflicts list, as a remote apply captures it.
#[derive(Debug, Clone, PartialEq)]
pub struct ConflictRow {
    pub record: &'static str,
    pub record_id: String,
    pub cause: &'static str,
    pub lost_text: String,
    pub lost_note: String,
    pub lost_at: i64,
    pub won_text: Option<String>,
    pub won_at: Option<i64>,
}

/// One entry of the conflicts list, as the panel reads it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub id: i64,
    pub record: String,
    pub record_id: String,
    pub cause: String,
    pub lost_text: String,
    pub lost_note: String,
    pub lost_at: i64,
    pub won_text: Option<String>,
    pub won_at: Option<i64>,
    pub captured_at: i64,
}

pub fn open(path: &std::path::Path) -> Result<Connection, String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    init(&db)?;
    Ok(db)
}

#[cfg(test)]
pub fn open_in_memory() -> Result<Connection, String> {
    let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
    init(&db)?;
    Ok(db)
}

fn init(db: &Connection) -> Result<(), String> {
    // WAL keeps per-keystroke upserts cheap and lets reads (none today) proceed during writes.
    let _ = db.pragma_update(None, "journal_mode", "WAL");
    let _ = db.pragma_update(None, "synchronous", "NORMAL");
    db.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    // Migrate stores created before italic/underline existed. ALTER errors mean the
    // column is already there (fresh stores get it from SCHEMA) — ignore them.
    for col in ["italic_ranges", "underline_ranges"] {
        let _ = db.execute(
            &format!("ALTER TABLE nodes ADD COLUMN {col} TEXT NOT NULL DEFAULT '[]'"),
            [],
        );
    }
    // Same idempotent-ALTER shape for the sync structure clock. Rows written before the
    // two-clock split have only one history, so they inherit it: the backfill runs once
    // (its WHERE clause makes a second run a no-op) and `load_all` normalizes any 0 it
    // still reads back, so a row can never present a 1970 structure clock and lose every
    // merge it takes part in.
    let _ = db.execute(
        "ALTER TABLE nodes ADD COLUMN structure_updated_at INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = db.execute(
        "UPDATE nodes SET structure_updated_at = updated_at WHERE structure_updated_at = 0",
        [],
    );
    // The focus pane's stage. Every existing row reads back as the default, which is what
    // "a node nobody has staged yet" means — no backfill, and no clock moves.
    let _ = db.execute(
        "ALTER TABLE nodes ADD COLUMN stage TEXT NOT NULL DEFAULT 'planning'",
        [],
    );
    // The remembered Building/Executing choice. Every existing row reads back as "never
    // chose Executing" — and a row already AT Executing still keeps its choice, because
    // `set_stage` records it from the stage being left. No backfill, no clock moves.
    let _ = db.execute(
        "ALTER TABLE nodes ADD COLUMN prefers_executing INTEGER NOT NULL DEFAULT 0",
        [],
    );
    // The focus pane's order as node data (NULL = no position). Every existing row reads
    // back NULL — no backfill and no clock moves here: the one-time migration from the
    // device's old `pf.focusOrder` list is `Store::migrate_focus_order`, which runs once
    // per store and stamps only the nodes it positions.
    let _ = db.execute("ALTER TABLE nodes ADD COLUMN focus_position INTEGER", []);
    // The Project Tracker flag (`TrackerRole`; NULL = no role, which is every node but the
    // few the user made a project or a stage or took out of a stage's phases). Every
    // existing row reads back NULL — no backfill, and no clock moves.
    let _ = db.execute("ALTER TABLE nodes ADD COLUMN tracker_role TEXT", []);
    Ok(())
}

pub fn load_all(db: &Connection) -> Result<HashMap<Uuid, NodeRec>, String> {
    let mut stmt = db
        .prepare("SELECT id, parent, position, text, note, kind, is_completed, is_highlighted, is_collapsed, bold_ranges, italic_ranges, underline_ranges, created_at, updated_at, completed_at, structure_updated_at, stage, prefers_executing, focus_position, tracker_role FROM nodes")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let parent: Option<String> = row.get(1)?;
            let bold_json: String = row.get(9)?;
            let italic_json: String = row.get(10)?;
            let underline_json: String = row.get(11)?;
            let updated_at: i64 = row.get(13)?;
            // A 0 here is a row the backfill never reached (a store restored from a
            // pre-migration backup, say). The content clock is the only history it has.
            let structure_updated_at = match row.get::<_, i64>(15)? {
                0 => updated_at,
                s => s,
            };
            Ok(NodeRec {
                id: Uuid::parse_str(&id).unwrap_or_default(),
                parent: parent.and_then(|p| Uuid::parse_str(&p).ok()),
                position: row.get(2)?,
                text: row.get(3)?,
                note: row.get(4)?,
                kind: NodeKind::from_raw(&row.get::<_, String>(5)?),
                is_completed: row.get::<_, i64>(6)? != 0,
                is_highlighted: row.get::<_, i64>(7)? != 0,
                stage: Stage::from_raw(&row.get::<_, String>(16)?),
                prefers_executing: row.get::<_, i64>(17)? != 0,
                focus_position: row.get(18)?,
                // Lenient like the wire: a role this build does not know reads as none.
                tracker_role: row
                    .get::<_, Option<String>>(19)?
                    .as_deref()
                    .and_then(TrackerRole::from_raw),
                is_collapsed: row.get::<_, i64>(8)? != 0,
                bold_ranges: serde_json::from_str(&bold_json).unwrap_or_default(),
                italic_ranges: serde_json::from_str(&italic_json).unwrap_or_default(),
                underline_ranges: serde_json::from_str(&underline_json).unwrap_or_default(),
                created_at: row.get(12)?,
                updated_at,
                structure_updated_at,
                completed_at: row.get(14)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = HashMap::new();
    for r in rows {
        let rec = r.map_err(|e| e.to_string())?;
        out.insert(rec.id, rec);
    }
    Ok(out)
}

/// Everything one store commit writes, so it can all land in ONE SQLite transaction.
///
/// The point is the outbox: a local edit and the sync row describing it MUST commit
/// together. Written afterwards, a crash in between loses the edit's sync silently and
/// forever (nothing later re-derives it); written first, a failed node write leaves a
/// queued op for a change that never happened.
pub struct ApplyPlan<'a> {
    /// `Some(rec)` upserts, `None` deletes.
    pub changes: Vec<(Uuid, Option<&'a NodeRec>)>,
    /// Queue these changes for the hub. LOCAL mutations do; a remote apply does not —
    /// echoing back what the hub just told us is the definition of a sync loop.
    pub enqueue: bool,
    /// Queue DELETES even when `enqueue` is off — the configured-but-disabled store's
    /// tombstone journal (see `ApplyPlan::local`).
    pub journal_deletes: bool,
    /// Settings written in the same transaction. The sync CURSOR is the one that
    /// matters: advanced separately from the ops it covers, a crash between them either
    /// replays ops (harmless — they merge idempotently) or SKIPS them (silent data
    /// loss). Only the first of those is acceptable, so the cursor moves with the apply.
    pub settings: Vec<(String, String)>,
    /// Outbox rows to clear, each guarded by the `queued_at` it carried when the pusher
    /// read it: a row the user re-queued mid-flight is left alone rather than dropped.
    pub clear_outbox: Vec<(Uuid, i64)>,
    /// Template rows, in the same transaction as everything above.
    pub template_changes: Vec<(String, TemplateWrite)>,
    /// Queue `template_changes` for the hub (a local save or delete while sync is on).
    pub enqueue_templates: bool,
    /// Queue template DELETES even when `enqueue_templates` is off — the configured-but-
    /// disabled journal, for the same reason node deletes keep one.
    pub journal_template_deletes: bool,
    /// Template outbox rows to clear, under the same `queued_at` guard.
    pub clear_template_outbox: Vec<(String, i64)>,
    /// Queue EVERY live node and EVERY template, after everything above, in the same
    /// transaction — the 410 path's re-offer, which must commit with the cursor it rides
    /// beside: split from it, a crash or a failed write between the two leaves a valid
    /// cursor and nothing ever re-offers (no 410 comes back for it).
    pub reoffer: Option<Reoffer<'a>>,
    /// Record LOCAL edits as edit marks (`sync_edit_marks`): set for every local commit of
    /// a store with a sync mode — switched on or off, so an edit made while off is weighed
    /// exactly like any other once sync is back. With it, `content_edits` and
    /// `template_edits` are written and a deleted record's mark is dropped.
    pub mark_edits: bool,
    /// Nodes whose CONTENT group this plan changed: (id, the content clock it was made on
    /// top of — 0 for a new node — and the new one). Computed in memory by the store from
    /// the before and after images, so a keystroke costs no extra read.
    pub content_edits: Vec<(Uuid, i64, i64)>,
    /// Templates whose name or body this plan changed: (id, base, new clock).
    pub template_edits: Vec<(String, i64, i64)>,
    /// Edit-mark changes a remote apply computed (adopted versions, captures, accepted
    /// pushes, settles), in the same transaction as the merge they follow from.
    pub marks: Vec<MarkWrite>,
    /// Conflicts-list entries, inserted (deduped, then capped) in the same transaction as
    /// the merge that replaced the text: the replacement, the kept text and the cursor
    /// commit together or not at all.
    pub conflicts: Vec<ConflictRow>,
}

/// One template row's change.
#[derive(Debug, Clone, PartialEq)]
pub enum TemplateWrite {
    /// Upsert the whole row (`created_at` included — a client adopts the hub's).
    Put(WireTemplate),
    /// Drop the row; queued (when it is) as a tombstone at `deleted_at`, which the caller
    /// stamps — a local delete has to out-clock the row it deletes.
    Delete { deleted_at: i64 },
}

/// The world to re-offer: every live node (post-merge) and every template (post-merge).
pub struct Reoffer<'a> {
    pub nodes: &'a HashMap<Uuid, NodeRec>,
    pub templates: Vec<WireTemplate>,
}

impl<'a> ApplyPlan<'a> {
    /// The ordinary local-mutation plan. `journal_deletes` queues TOMBSTONES even when
    /// `enqueue` is off: a configured-but-disabled store must remember what stopped
    /// existing, or re-enabling sync re-offers every live node while the hub keeps the
    /// deleted ones alive and the next pull resurrects them — for an import that
    /// replaced the whole outline, that is the entire old world coming back (the
    /// 2026-08-12 chimera). Upserts need no journal: `enqueue_all_live` re-offers them
    /// wholesale on re-enable, and its ON CONFLICT upsert also clears any stale
    /// tombstone row for a node that was deleted and then restored while off.
    pub fn local(
        changes: Vec<(Uuid, Option<&'a NodeRec>)>,
        enqueue: bool,
        journal_deletes: bool,
    ) -> Self {
        ApplyPlan {
            changes,
            enqueue,
            journal_deletes,
            settings: Vec::new(),
            clear_outbox: Vec::new(),
            template_changes: Vec::new(),
            enqueue_templates: false,
            journal_template_deletes: false,
            clear_template_outbox: Vec::new(),
            reoffer: None,
            mark_edits: false,
            content_edits: Vec::new(),
            template_edits: Vec::new(),
            marks: Vec::new(),
            conflicts: Vec::new(),
        }
    }

    /// A local template save or delete: the row and its outbox entry, one transaction.
    pub fn templates(
        changes: Vec<(String, TemplateWrite)>,
        enqueue: bool,
        journal_deletes: bool,
    ) -> Self {
        ApplyPlan {
            template_changes: changes,
            enqueue_templates: enqueue,
            journal_template_deletes: journal_deletes,
            ..ApplyPlan::local(Vec::new(), false, false)
        }
    }
}

/// The `queued_at` a row queued NOW must carry in `table`: `now`, or one past the newest
/// row already there when that is ahead — so a stamp only ever grows. `enqueue_all_live`
/// stamps its rows `start + i`, up to a second or more into the future for a big outline,
/// and a push clears each row it carried under the `queued_at` it was READ with. An edit
/// re-queued while that push was in flight used to get a plain `now` — smaller than the
/// guard — and the clear took it: the edit was dropped from the queue having reached
/// nobody, while the panel reported a clean sync.
fn next_queued_at(tx: &rusqlite::Transaction<'_>, table: &str, now: i64) -> Result<i64, String> {
    let max: Option<i64> = tx
        .query_row(&format!("SELECT MAX(queued_at) FROM {table}"), [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    Ok(max.map_or(now, |m| now.max(m + 1)))
}

pub fn apply_plan(db: &mut Connection, plan: ApplyPlan<'_>) -> Result<(), String> {
    let now = now_ms();
    let tx = db.transaction().map_err(|e| e.to_string())?;
    // Monotone stamps (`next_queued_at`), read only when this plan queues anything.
    let queues_nodes = plan.reoffer.is_some()
        || plan.enqueue && !plan.changes.is_empty()
        || plan.journal_deletes && plan.changes.iter().any(|(_, r)| r.is_none());
    let queues_templates = plan.reoffer.is_some()
        || (plan.enqueue_templates || plan.journal_template_deletes)
            && !plan.template_changes.is_empty();
    let queued_at = if queues_nodes { next_queued_at(&tx, "outbox", now)? } else { now };
    let template_queued_at = if queues_templates {
        next_queued_at(&tx, "template_outbox", now)?
    } else {
        now
    };
    {
        let mut upsert = tx
            .prepare_cached(
                "INSERT INTO nodes (id, parent, position, text, note, kind, is_completed, is_highlighted, is_collapsed, bold_ranges, italic_ranges, underline_ranges, created_at, updated_at, completed_at, structure_updated_at, stage, prefers_executing, focus_position, tracker_role)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
                 ON CONFLICT(id) DO UPDATE SET
                   parent=excluded.parent, position=excluded.position, text=excluded.text,
                   note=excluded.note, kind=excluded.kind, is_completed=excluded.is_completed,
                   is_highlighted=excluded.is_highlighted, is_collapsed=excluded.is_collapsed,
                   bold_ranges=excluded.bold_ranges, italic_ranges=excluded.italic_ranges,
                   underline_ranges=excluded.underline_ranges, created_at=excluded.created_at,
                   updated_at=excluded.updated_at, completed_at=excluded.completed_at,
                   structure_updated_at=excluded.structure_updated_at, stage=excluded.stage,
                   prefers_executing=excluded.prefers_executing,
                   focus_position=excluded.focus_position,
                   tracker_role=excluded.tracker_role",
            )
            .map_err(|e| e.to_string())?;
        let mut delete = tx
            .prepare_cached("DELETE FROM nodes WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut enqueue = tx
            .prepare_cached(
                "INSERT INTO outbox (node_id, op, payload, queued_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(node_id) DO UPDATE SET
                   op=excluded.op, payload=excluded.payload, queued_at=excluded.queued_at",
            )
            .map_err(|e| e.to_string())?;
        for (id, rec) in &plan.changes {
            let (id, rec) = (*id, *rec);
            match rec {
                Some(r) => {
                    upsert
                        .execute(params![
                            r.id.to_string(),
                            r.parent.map(|p| p.to_string()),
                            r.position,
                            r.text,
                            r.note,
                            r.kind.raw(),
                            r.is_completed as i64,
                            r.is_highlighted as i64,
                            r.is_collapsed as i64,
                            serde_json::to_string(&r.bold_ranges).unwrap_or_else(|_| "[]".into()),
                            serde_json::to_string(&r.italic_ranges).unwrap_or_else(|_| "[]".into()),
                            serde_json::to_string(&r.underline_ranges).unwrap_or_else(|_| "[]".into()),
                            r.created_at,
                            r.updated_at,
                            r.completed_at,
                            r.structure_updated_at,
                            r.stage.raw(),
                            r.prefers_executing as i64,
                            r.focus_position,
                            r.tracker_role.map(TrackerRole::raw),
                        ])
                        .map_err(|e| e.to_string())?;
                }
                None => {
                    delete
                        .execute(params![id.to_string()])
                        .map_err(|e| e.to_string())?;
                }
            }
            if plan.enqueue || (plan.journal_deletes && rec.is_none()) {
                let (op, payload) = match rec {
                    Some(r) => (
                        "upsert",
                        serde_json::to_string(&WireNode::from(r)).map_err(|e| e.to_string())?,
                    ),
                    // `deletedAt` is stamped at ENQUEUE, not at push: the instant the
                    // user deleted is what the hub weighs against a concurrent edit, and
                    // an offline device might not push for hours. It is the wall clock,
                    // not `queued_at`, which may run ahead of it (`next_queued_at`).
                    None => (
                        "delete",
                        serde_json::to_string(&TombstoneRef {
                            id,
                            deleted_at: now,
                        })
                        .map_err(|e| e.to_string())?,
                    ),
                };
                enqueue
                    .execute(params![id.to_string(), op, payload, queued_at])
                    .map_err(|e| e.to_string())?;
            }
        }

        let mut setting = tx
            .prepare_cached(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )
            .map_err(|e| e.to_string())?;
        for (k, v) in &plan.settings {
            setting
                .execute(params![k, v])
                .map_err(|e| e.to_string())?;
        }

        let mut clear = tx
            .prepare_cached("DELETE FROM outbox WHERE node_id = ?1 AND queued_at <= ?2")
            .map_err(|e| e.to_string())?;
        for (id, at) in &plan.clear_outbox {
            clear
                .execute(params![id.to_string(), at])
                .map_err(|e| e.to_string())?;
        }

        // Templates, in the same transaction.
        let mut put_template = tx
            .prepare_cached(
                "INSERT INTO prompt_templates (id, name, body, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET
                   name=excluded.name, body=excluded.body,
                   created_at=excluded.created_at, updated_at=excluded.updated_at",
            )
            .map_err(|e| e.to_string())?;
        let mut drop_template = tx
            .prepare_cached("DELETE FROM prompt_templates WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut enqueue_template = tx
            .prepare_cached(
                "INSERT INTO template_outbox (template_id, op, payload, queued_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(template_id) DO UPDATE SET
                   op=excluded.op, payload=excluded.payload, queued_at=excluded.queued_at",
            )
            .map_err(|e| e.to_string())?;
        for (id, row) in &plan.template_changes {
            let is_delete = matches!(row, TemplateWrite::Delete { .. });
            match row {
                TemplateWrite::Put(t) => put_template
                    .execute(params![t.id, t.name, t.body, t.created_at, t.updated_at])
                    .map_err(|e| e.to_string())?,
                TemplateWrite::Delete { .. } => {
                    drop_template.execute(params![id]).map_err(|e| e.to_string())?
                }
            };
            if plan.enqueue_templates || (plan.journal_template_deletes && is_delete) {
                let (op, payload) = match row {
                    TemplateWrite::Put(t) => {
                        ("upsert", serde_json::to_string(t).map_err(|e| e.to_string())?)
                    }
                    TemplateWrite::Delete { deleted_at } => (
                        "delete",
                        serde_json::to_string(&TemplateTombstone {
                            id: id.clone(),
                            deleted_at: *deleted_at,
                        })
                        .map_err(|e| e.to_string())?,
                    ),
                };
                enqueue_template
                    .execute(params![id, op, payload, template_queued_at])
                    .map_err(|e| e.to_string())?;
            }
        }
        let mut clear_template = tx
            .prepare_cached("DELETE FROM template_outbox WHERE template_id = ?1 AND queued_at <= ?2")
            .map_err(|e| e.to_string())?;
        for (id, at) in &plan.clear_template_outbox {
            clear_template
                .execute(params![id, at])
                .map_err(|e| e.to_string())?;
        }
    }
    if let Some(r) = &plan.reoffer {
        // Read again: the rows above may have moved the newest stamp.
        let at = next_queued_at(&tx, "outbox", now)?;
        enqueue_nodes_tx(&tx, r.nodes, at)?;
        let at = next_queued_at(&tx, "template_outbox", now)?;
        enqueue_templates_tx(&tx, &r.templates, at)?;
    }
    write_marks_tx(&tx, &plan)?;
    insert_conflicts_tx(&tx, &plan.conflicts, now)?;
    tx.commit().map_err(|e| e.to_string())
}

/// The edit marks a plan carries: a local edit's (its base is kept when the record is
/// already marked — the edits since are all this device's, made on top of what it had
/// then), a deleted record's drop, and a remote apply's computed changes.
fn write_marks_tx(tx: &rusqlite::Transaction<'_>, plan: &ApplyPlan<'_>) -> Result<(), String> {
    if plan.mark_edits {
        if !plan.content_edits.is_empty() || !plan.template_edits.is_empty() {
            let mut put = tx
                .prepare_cached(
                    "INSERT INTO sync_edit_marks (record, record_id, base, local_at, accepted)
                     VALUES (?1, ?2, ?3, ?4, '[]')
                     ON CONFLICT(record, record_id) DO UPDATE SET local_at = excluded.local_at",
                )
                .map_err(|e| e.to_string())?;
            for (id, base, at) in &plan.content_edits {
                put.execute(params!["node", id.to_string(), base, at])
                    .map_err(|e| e.to_string())?;
            }
            for (id, base, at) in &plan.template_edits {
                put.execute(params!["template", id, base, at])
                    .map_err(|e| e.to_string())?;
            }
        }
        let deleted_nodes = plan.changes.iter().filter(|(_, r)| r.is_none());
        let deleted_templates = plan
            .template_changes
            .iter()
            .filter(|(_, w)| matches!(w, TemplateWrite::Delete { .. }));
        let mut drop = tx
            .prepare_cached("DELETE FROM sync_edit_marks WHERE record = ?1 AND record_id = ?2")
            .map_err(|e| e.to_string())?;
        for (id, _) in deleted_nodes {
            drop.execute(params!["node", id.to_string()]).map_err(|e| e.to_string())?;
        }
        for (id, _) in deleted_templates {
            drop.execute(params!["template", id]).map_err(|e| e.to_string())?;
        }
    }
    if !plan.marks.is_empty() {
        let mut put = tx
            .prepare_cached(
                "INSERT INTO sync_edit_marks (record, record_id, base, local_at, accepted)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(record, record_id) DO UPDATE SET
                   base = excluded.base, local_at = excluded.local_at, accepted = excluded.accepted",
            )
            .map_err(|e| e.to_string())?;
        let mut drop = tx
            .prepare_cached("DELETE FROM sync_edit_marks WHERE record = ?1 AND record_id = ?2")
            .map_err(|e| e.to_string())?;
        for w in &plan.marks {
            match w {
                MarkWrite::Put { record, id, mark } => {
                    let accepted =
                        serde_json::to_string(&mark.accepted).map_err(|e| e.to_string())?;
                    put.execute(params![record, id, mark.base, mark.local_at, accepted])
                        .map_err(|e| e.to_string())?;
                }
                MarkWrite::Drop { record, id } => {
                    drop.execute(params![record, id]).map_err(|e| e.to_string())?;
                }
            }
        }
    }
    Ok(())
}

/// Keep `rows` in the conflicts list: each one skipped when an identical entry (same
/// record, cause and lost text) is already there, then the list cut back to its cap —
/// oldest first, the newest always kept.
fn insert_conflicts_tx(
    tx: &rusqlite::Transaction<'_>,
    rows: &[ConflictRow],
    now: i64,
) -> Result<(), String> {
    if rows.is_empty() {
        return Ok(());
    }
    {
        let mut insert = tx
            .prepare_cached(
                "INSERT INTO sync_conflicts
                   (record, record_id, cause, lost_text, lost_note, lost_at, won_text, won_at,
                    captured_at, bytes)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
                 WHERE NOT EXISTS (
                   SELECT 1 FROM sync_conflicts
                   WHERE record = ?1 AND record_id = ?2 AND cause = ?3
                     AND lost_text = ?4 AND lost_note = ?5)",
            )
            .map_err(|e| e.to_string())?;
        for r in rows {
            let won: Option<String> =
                r.won_text.as_ref().map(|w| w.chars().take(CONFLICT_WON_CHARS).collect());
            let bytes = r.lost_text.len() + r.lost_note.len() + won.as_ref().map_or(0, |w| w.len());
            insert
                .execute(params![
                    r.record,
                    r.record_id,
                    r.cause,
                    r.lost_text,
                    r.lost_note,
                    r.lost_at,
                    won,
                    r.won_at,
                    now,
                    bytes as i64,
                ])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "DELETE FROM sync_conflicts WHERE id NOT IN
           (SELECT id FROM sync_conflicts ORDER BY id DESC LIMIT ?1)",
        params![CONFLICTS_MAX_ROWS],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM sync_conflicts
         WHERE id IN (SELECT id FROM
                        (SELECT id, SUM(bytes) OVER (ORDER BY id DESC) AS run FROM sync_conflicts)
                      WHERE run > ?1)
           AND id <> (SELECT MAX(id) FROM sync_conflicts)",
        params![CONFLICTS_MAX_BYTES],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Every edit mark, by record type: (node marks, template marks). A row whose accepted
/// list does not decode reads as an empty list — a mark's worst failure is a missed or a
/// spurious entry in the list, never a failed pull.
#[allow(clippy::type_complexity)]
pub fn edit_marks(
    db: &Connection,
) -> Result<(HashMap<Uuid, EditMark>, HashMap<String, EditMark>), String> {
    let mut stmt = db
        .prepare("SELECT record, record_id, base, local_at, accepted FROM sync_edit_marks")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<i64>>(3)?,
                r.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let (mut nodes, mut templates) = (HashMap::new(), HashMap::new());
    for row in rows {
        let (record, id, base, local_at, accepted) = row.map_err(|e| e.to_string())?;
        let mark = EditMark {
            base,
            local_at,
            accepted: serde_json::from_str(&accepted).unwrap_or_default(),
        };
        match record.as_str() {
            "node" => {
                if let Ok(id) = Uuid::parse_str(&id) {
                    nodes.insert(id, mark);
                }
            }
            "template" => {
                templates.insert(id, mark);
            }
            _ => {}
        }
    }
    Ok((nodes, templates))
}

/// The conflicts list, newest first.
pub fn conflicts(db: &Connection) -> Result<Vec<Conflict>, String> {
    let mut stmt = db
        .prepare(
            "SELECT id, record, record_id, cause, lost_text, lost_note, lost_at, won_text, won_at,
                    captured_at
             FROM sync_conflicts ORDER BY id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Conflict {
                id: r.get(0)?,
                record: r.get(1)?,
                record_id: r.get(2)?,
                cause: r.get(3)?,
                lost_text: r.get(4)?,
                lost_note: r.get(5)?,
                lost_at: r.get(6)?,
                won_text: r.get(7)?,
                won_at: r.get(8)?,
                captured_at: r.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn conflict_count(db: &Connection) -> i64 {
    db.query_row("SELECT COUNT(*) FROM sync_conflicts", [], |r| r.get(0))
        .unwrap_or(0)
}

/// Remove one entry; whether it was there.
pub fn dismiss_conflict(db: &Connection, id: i64) -> Result<bool, String> {
    db.execute("DELETE FROM sync_conflicts WHERE id = ?1", params![id])
        .map(|n| n > 0)
        .map_err(|e| e.to_string())
}

/// "Dismiss all" — of what the panel SHOWED: every entry up to and including `up_to`, the
/// newest id it rendered; how many went. An entry kept after the panel last read the list
/// (a pull page commits its captures at once, and the panel re-reads only when the cycle
/// publishes, after the push) has a larger id — ids are AUTOINCREMENT, never reused — and
/// stays, to be shown first. A blanket DELETE here removed text nobody had seen.
pub fn dismiss_conflicts_up_to(db: &Connection, up_to: i64) -> Result<usize, String> {
    db.execute("DELETE FROM sync_conflicts WHERE id <= ?1", params![up_to])
        .map_err(|e| e.to_string())
}

/// Write and delete settings in ONE transaction — a phase change is several keys, and a
/// crash between them must not leave half of one.
pub fn write_settings(
    db: &mut Connection,
    set: &[(String, String)],
    delete: &[&str],
) -> Result<(), String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    put_settings_tx(&tx, set, delete)?;
    tx.commit().map_err(|e| e.to_string())
}

fn put_settings_tx(
    tx: &rusqlite::Transaction<'_>,
    set: &[(String, String)],
    delete: &[&str],
) -> Result<(), String> {
    for k in delete {
        tx.execute("DELETE FROM settings WHERE key = ?1", params![k])
            .map_err(|e| e.to_string())?;
    }
    for (k, v) in set {
        tx.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![k, v],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The seed, in ONE transaction: purge BOTH outboxes, apply the settings (`delete` first —
/// the stale cursor — then `set`: a fresh device id, the hub's identity, the seeded mark),
/// and queue every live node parents-first (`enqueue_all_live`'s order and increasing
/// stamps) and every template. Either all of it lands or none of it: a half-seeded store
/// would push a purged journal's worth of nothing, or a cursor from the old hub.
pub fn seed_for_hub(
    db: &mut Connection,
    nodes: &HashMap<Uuid, NodeRec>,
    templates: &[WireTemplate],
    set: &[(String, String)],
    delete: &[&str],
) -> Result<(), String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    // The edit marks go with the journals they describe (a fresh hub holds none of those
    // versions); the conflicts list stays — it is the user's, not the hub's.
    tx.execute_batch(
        "DELETE FROM outbox; DELETE FROM template_outbox; DELETE FROM sync_edit_marks;",
    )
    .map_err(|e| e.to_string())?;
    put_settings_tx(&tx, set, delete)?;
    let now = now_ms();
    enqueue_nodes_tx(&tx, nodes, next_queued_at(&tx, "outbox", now)?)?;
    enqueue_templates_tx(&tx, templates, next_queued_at(&tx, "template_outbox", now)?)?;
    tx.commit().map_err(|e| e.to_string())
}

/// The Join wipe, in ONE transaction: WHOLE TABLES — every node, both outboxes, every
/// template — never a walk from the roots (an island unreachable from any root survived
/// exactly that walk in bug #11 and was re-uploaded). Every `sync.*` setting goes except
/// the server URL and the Access client id, then `set` is written (the join mode, a fresh
/// device id, the bumped epoch, the two one-time-step marks). Deliberately NOT through
/// `apply_plan`: with the URL set, a delete there would journal every node as a junk
/// tombstone for the hub. The edit marks go with the records they describe; the
/// conflicts list does NOT — it is text the user may still want, and nothing about the
/// hub being joined makes it less theirs.
pub fn wipe_for_join(db: &mut Connection, set: &[(String, String)]) -> Result<(), String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    tx.execute_batch(
        "DELETE FROM nodes;
         DELETE FROM outbox;
         DELETE FROM template_outbox;
         DELETE FROM sync_edit_marks;
         DELETE FROM prompt_templates;
         DELETE FROM settings
           WHERE substr(key, 1, 5) = 'sync.'
             AND key NOT IN ('sync.url', 'sync.access_client_id');",
    )
    .map_err(|e| e.to_string())?;
    put_settings_tx(&tx, set, &[])?;
    tx.commit().map_err(|e| e.to_string())
}

/// One queued op, as the sync loop reads it.
pub struct OutboxRow {
    pub node_id: Uuid,
    pub op: WireOp,
    pub queued_at: i64,
}

pub fn outbox_batch(db: &Connection, limit: usize) -> Result<Vec<OutboxRow>, String> {
    let mut stmt = db
        .prepare("SELECT node_id, op, payload, queued_at FROM outbox ORDER BY queued_at, node_id LIMIT ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![limit as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let (id, kind, payload, queued_at) = row.map_err(|e| e.to_string())?;
        let node_id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
        let op = if kind == "delete" {
            let t: TombstoneRef = serde_json::from_str(&payload).map_err(|e| e.to_string())?;
            WireOp::Delete {
                id: t.id,
                deleted_at: t.deleted_at,
            }
        } else {
            WireOp::upsert(serde_json::from_str(&payload).map_err(|e| e.to_string())?)
        };
        out.push(OutboxRow {
            node_id,
            op,
            queued_at,
        });
    }
    Ok(out)
}

/// Nodes this device has deleted but not yet pushed, and when.
///
/// The outbox IS the desktop client's tombstone record — it keeps no others. A pull runs
/// BEFORE the push in every cycle, so without this a pulled upsert re-inserts a node the
/// user just deleted, and it sits there visibly alive until the next cycle brings the
/// hub's own tombstone back. Reading these as local tombstones lets the ordinary merge
/// rule decide instead: an incoming edit older than the delete loses, a newer one
/// legitimately resurrects.
///
/// Each comes with its row's `queued_at`, so a caller clearing that row in the same plan
/// can tell "this delete is being acknowledged right now" from "re-queued since".
pub fn pending_deletes(db: &Connection) -> Result<HashMap<Uuid, PendingDelete>, String> {
    let mut stmt = db
        .prepare("SELECT node_id, payload, queued_at FROM outbox WHERE op = 'delete'")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
        })
        .map_err(|e| e.to_string())?;
    let mut out = HashMap::new();
    for row in rows {
        let (id, payload, queued_at) = row.map_err(|e| e.to_string())?;
        if let (Ok(id), Ok(t)) = (
            Uuid::parse_str(&id),
            serde_json::from_str::<TombstoneRef>(&payload),
        ) {
            out.insert(
                id,
                PendingDelete {
                    deleted_at: t.deleted_at,
                    queued_at,
                },
            );
        }
    }
    Ok(out)
}

/// A delete waiting in an outbox: the instant it was made, and its row's guard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PendingDelete {
    pub deleted_at: i64,
    pub queued_at: i64,
}

/// `pending_deletes` for templates: this device's template tombstones.
pub fn template_pending_deletes(db: &Connection) -> Result<HashMap<String, PendingDelete>, String> {
    let mut stmt = db
        .prepare("SELECT template_id, payload, queued_at FROM template_outbox WHERE op = 'delete'")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
        })
        .map_err(|e| e.to_string())?;
    let mut out = HashMap::new();
    for row in rows {
        let (id, payload, queued_at) = row.map_err(|e| e.to_string())?;
        if let Ok(t) = serde_json::from_str::<TemplateTombstone>(&payload) {
            out.insert(
                id,
                PendingDelete {
                    deleted_at: t.deleted_at,
                    queued_at,
                },
            );
        }
    }
    Ok(out)
}

/// One queued template op, as the sync loop reads it.
#[derive(Debug, Clone)]
pub struct TemplateOutboxRow {
    pub template_id: String,
    pub op: TemplateOp,
    pub queued_at: i64,
}

/// The template queue in drain order. A row whose payload does not decode is SKIPPED
/// (and stays queued, counted in pending) rather than failing the batch: unlike the node
/// outbox, which fails loudly on a bad row, a failure here would stop node pushes too.
pub fn template_outbox_batch(db: &Connection, limit: usize) -> Result<Vec<TemplateOutboxRow>, String> {
    let mut stmt = db
        .prepare(
            "SELECT template_id, op, payload, queued_at FROM template_outbox
             ORDER BY queued_at, template_id LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![limit as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let (template_id, kind, payload, queued_at) = row.map_err(|e| e.to_string())?;
        let op = if kind == "delete" {
            serde_json::from_str::<TemplateTombstone>(&payload).map(|t| TemplateOp::Delete {
                id: t.id,
                deleted_at: t.deleted_at,
            })
        } else {
            serde_json::from_str::<WireTemplate>(&payload).map(|template| TemplateOp::Upsert { template })
        };
        match op {
            Ok(op) => out.push(TemplateOutboxRow {
                template_id,
                op,
                queued_at,
            }),
            Err(e) => eprintln!("[sync] template outbox row {template_id:?} is unreadable: {e}"),
        }
    }
    Ok(out)
}

/// Move template rows to the BACK of the queue without clearing them — each guarded by
/// the `queued_at` it was read with, so a row re-queued since (a fresh edit) is left
/// alone. For rows the hub refused with nothing to converge to (clock skew, invalid): they
/// stay owed, but kept at the head they would fill every push's byte window and starve
/// every template queued behind them.
pub fn rotate_template_rows(db: &mut Connection, rows: &[(String, i64)]) -> Result<(), String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt = tx
            .prepare_cached(
                "UPDATE template_outbox
                 SET queued_at = (SELECT MAX(MAX(queued_at) + 1, ?3) FROM template_outbox)
                 WHERE template_id = ?1 AND queued_at <= ?2",
            )
            .map_err(|e| e.to_string())?;
        for (id, guard) in rows {
            stmt.execute(params![id, guard, now_ms()])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

pub fn template_outbox_count(db: &Connection) -> i64 {
    db.query_row("SELECT COUNT(*) FROM template_outbox", [], |r| r.get(0))
        .unwrap_or(0)
}

/// Queue EVERY template — the template half of `enqueue_all_live`, for the same moment
/// (sync switched back on in Seeded or Joined; the seed and the 410 re-offer run the same
/// body inside their own transactions — the re-offer's commits with its cursor). One
/// transaction; an
/// identical re-offer costs the hub nothing (it is `applied` with no write and no echo).
/// Like `enqueue_all_live`'s ON CONFLICT, it also replaces a stale journalled tombstone of
/// a template that exists again.
pub fn enqueue_all_templates(db: &mut Connection, templates: &[WireTemplate]) -> Result<usize, String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let at = next_queued_at(&tx, "template_outbox", now_ms())?;
    enqueue_templates_tx(&tx, templates, at)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(templates.len())
}

fn enqueue_templates_tx(
    tx: &rusqlite::Transaction<'_>,
    templates: &[WireTemplate],
    queued_at: i64,
) -> Result<(), String> {
    let mut stmt = tx
        .prepare_cached(
            "INSERT INTO template_outbox (template_id, op, payload, queued_at)
             VALUES (?1, 'upsert', ?2, ?3)
             ON CONFLICT(template_id) DO UPDATE SET
               op='upsert', payload=excluded.payload, queued_at=excluded.queued_at",
        )
        .map_err(|e| e.to_string())?;
    for t in templates {
        let payload = serde_json::to_string(t).map_err(|e| e.to_string())?;
        stmt.execute(params![t.id, payload, queued_at])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn outbox_count(db: &Connection) -> i64 {
    db.query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0))
        .unwrap_or(0)
}

/// Every node id with a pending outbox UPSERT — what the pusher's batch deferral
/// weighs a drained batch against (see `plan_push` in sync.rs). Deletes are excluded:
/// waiting on a parent that is queued to DIE would defer the child for nothing the
/// hub's cascade doesn't already decide.
pub fn outbox_pending_ids(db: &Connection) -> Result<std::collections::HashSet<Uuid>, String> {
    let mut stmt = db
        .prepare("SELECT node_id FROM outbox WHERE op = 'upsert'")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut out = std::collections::HashSet::new();
    for r in rows {
        if let Ok(Ok(id)) = r.map(|s| s.parse()) {
            out.insert(id);
        }
    }
    Ok(out)
}

/// How many DELETES are pending — what the mass-delete confirmation has to state.
pub fn outbox_delete_count(db: &Connection) -> i64 {
    db.query_row(
        "SELECT COUNT(*) FROM outbox WHERE op = 'delete'",
        [],
        |r| r.get(0),
    )
    .unwrap_or(0)
}

/// Queue EVERY live node in one transaction (switching sync back on; the seed and the 410
/// re-offer run the same body inside their own transactions). Without it the outbox would
/// only ever carry post-configuration edits, and the hub would start empty forever while
/// the Mac believed it was syncing (test T16).
pub fn enqueue_all_live(db: &mut Connection, nodes: &HashMap<Uuid, NodeRec>) -> Result<usize, String> {
    // PRE-ORDER, with queued_at increasing per row, so the outbox drains parents before
    // children ACROSS push batches. A single queued_at drained ORDER BY (queued_at,
    // node_id) is uuid order, and the hub's parents-first reorder only works WITHIN one
    // request — on the 2026-08-12 seed that stranded ~167 children whose parents sat in
    // the next batch, and the hub's orphan repair promoted every one of them to root,
    // permanently (the repair keeps the structure clock, so the flat version wins every
    // later tie). Ordering the queue is the fix at the source; sync.rs's batch deferral
    // is the belt for edits queued in arbitrary order later.
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let at = next_queued_at(&tx, "outbox", now_ms())?;
    enqueue_nodes_tx(&tx, nodes, at)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(nodes.len())
}

/// `enqueue_all_live`'s body, inside a caller's transaction (see `ApplyPlan::reoffer`).
fn enqueue_nodes_tx(
    tx: &rusqlite::Transaction<'_>,
    nodes: &HashMap<Uuid, NodeRec>,
    queued_at: i64,
) -> Result<(), String> {
    let mut ordered: Vec<&NodeRec> = Vec::with_capacity(nodes.len());
    {
        let mut children: HashMap<Option<Uuid>, Vec<&NodeRec>> = HashMap::new();
        for rec in nodes.values() {
            // A parent id that isn't in the live set walks as a root — unreachable
            // nodes still ship rather than silently dropping from the seed.
            let key = rec.parent.filter(|p| nodes.contains_key(p));
            children.entry(key).or_default().push(rec);
        }
        for v in children.values_mut() {
            v.sort_by_key(|r| (r.position, r.id));
        }
        let mut stack: Vec<&NodeRec> = children.remove(&None).unwrap_or_default();
        stack.reverse();
        while let Some(rec) = stack.pop() {
            ordered.push(rec);
            if let Some(mut kids) = children.remove(&Some(rec.id)) {
                kids.reverse();
                stack.append(&mut kids);
            }
        }
        // A cycle (corrupted data) leaves rows unreachable from any root; append them
        // rather than lose them — the hub's validation is the judge of what they are.
        let seen: std::collections::HashSet<Uuid> = ordered.iter().map(|r| r.id).collect();
        for rec in nodes.values() {
            if !seen.contains(&rec.id) {
                ordered.push(rec);
            }
        }
    }
    let mut stmt = tx
        .prepare_cached(
            "INSERT INTO outbox (node_id, op, payload, queued_at) VALUES (?1, 'upsert', ?2, ?3)
             ON CONFLICT(node_id) DO UPDATE SET
               op='upsert', payload=excluded.payload, queued_at=excluded.queued_at",
        )
        .map_err(|e| e.to_string())?;
    for (i, rec) in ordered.iter().enumerate() {
        let payload = serde_json::to_string(&WireNode::from(*rec)).map_err(|e| e.to_string())?;
        stmt.execute(params![rec.id.to_string(), payload, queued_at + i as i64])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A store created before stages existed has a `nodes` table WITHOUT the column. The
    /// idempotent ALTER in `init` must add it, every old row must read back as the
    /// default, and running `init` a second time (every launch does) must change nothing.
    #[test]
    fn a_store_from_before_stages_migrates_to_the_default() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE nodes (
               id TEXT PRIMARY KEY, parent TEXT, position INTEGER NOT NULL,
               text TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
               is_completed INTEGER NOT NULL DEFAULT 0,
               is_highlighted INTEGER NOT NULL DEFAULT 0,
               is_collapsed INTEGER NOT NULL DEFAULT 0,
               bold_ranges TEXT NOT NULL DEFAULT '[]',
               italic_ranges TEXT NOT NULL DEFAULT '[]',
               underline_ranges TEXT NOT NULL DEFAULT '[]',
               created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
               structure_updated_at INTEGER NOT NULL DEFAULT 0,
               completed_at INTEGER);
             INSERT INTO nodes (id, position, text, kind, created_at, updated_at,
               structure_updated_at)
             VALUES ('00000000-0000-0000-0000-000000000000', 0, 'old', 'bulletPoint',
               1000, 1000, 1000);",
        )
        .unwrap();
        init(&db).unwrap();
        init(&db).unwrap();
        let loaded = load_all(&db).unwrap();
        let rec = &loaded[&Uuid::nil()];
        assert_eq!(rec.stage, Stage::Planning);
        assert!(!rec.prefers_executing, "and has never chosen Executing");
        assert_eq!(rec.structure_updated_at, 1000, "the migration moves no clock");
    }

    /// A store from before focus positions: the ALTER adds a NULL column, every old row
    /// (pinned or not) reads back with no position, and a second `init` changes nothing.
    #[test]
    fn a_store_from_before_focus_positions_migrates_to_none() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE nodes (
               id TEXT PRIMARY KEY, parent TEXT, position INTEGER NOT NULL,
               text TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
               is_completed INTEGER NOT NULL DEFAULT 0,
               is_highlighted INTEGER NOT NULL DEFAULT 0,
               stage TEXT NOT NULL DEFAULT 'planning',
               prefers_executing INTEGER NOT NULL DEFAULT 0,
               is_collapsed INTEGER NOT NULL DEFAULT 0,
               bold_ranges TEXT NOT NULL DEFAULT '[]',
               italic_ranges TEXT NOT NULL DEFAULT '[]',
               underline_ranges TEXT NOT NULL DEFAULT '[]',
               created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
               structure_updated_at INTEGER NOT NULL DEFAULT 0,
               completed_at INTEGER);
             INSERT INTO nodes (id, position, text, kind, is_highlighted, created_at,
               updated_at, structure_updated_at)
             VALUES ('00000000-0000-0000-0000-000000000000', 0, 'pinned', 'bulletPoint', 1,
               1000, 1000, 1000);",
        )
        .unwrap();
        init(&db).unwrap();
        init(&db).unwrap();
        let rec = &load_all(&db).unwrap()[&Uuid::nil()];
        assert!(rec.is_highlighted);
        assert_eq!(rec.focus_position, None, "pinned, but with no position yet");
        assert_eq!(rec.structure_updated_at, 1000, "the migration moves no clock");
    }

    fn conflict(n: usize, bytes: usize) -> ConflictRow {
        ConflictRow {
            record: "node",
            record_id: format!("id-{n}"),
            cause: "replaced",
            lost_text: format!("{n}:{}", "x".repeat(bytes)),
            lost_note: String::new(),
            lost_at: n as i64,
            won_text: None,
            won_at: None,
        }
    }

    fn keep(db: &mut Connection, rows: Vec<ConflictRow>) {
        let mut plan = ApplyPlan::local(Vec::new(), false, false);
        plan.conflicts = rows;
        apply_plan(db, plan).unwrap();
    }

    fn kept_ids(db: &Connection) -> Vec<String> {
        conflicts(db).unwrap().into_iter().map(|c| c.record_id).collect()
    }

    /// 100 entries and 8 MiB, the OLDEST evicted first, in the same transaction as the
    /// insert — and the newest always kept, even alone over the byte cap.
    #[test]
    fn the_conflicts_list_is_capped_newest_kept() {
        let mut db = open_in_memory().unwrap();
        keep(&mut db, (0..101).map(|n| conflict(n, 1)).collect());
        let ids = kept_ids(&db);
        assert_eq!(ids.len(), 100);
        assert_eq!(ids.first().map(String::as_str), Some("id-100"), "the newest stays");
        assert!(!ids.contains(&"id-0".to_string()), "the oldest went");

        let mut db = open_in_memory().unwrap();
        let mib = 1024 * 1024;
        keep(&mut db, vec![conflict(1, 3 * mib), conflict(2, 3 * mib)]);
        keep(&mut db, vec![conflict(3, 3 * mib)]);
        assert_eq!(kept_ids(&db), ["id-3", "id-2"], "9 MiB in all: the oldest went");

        let mut db = open_in_memory().unwrap();
        keep(&mut db, vec![conflict(1, 10), conflict(2, 10)]);
        keep(&mut db, vec![conflict(3, 9 * mib)]);
        assert_eq!(kept_ids(&db), ["id-3"], "one entry over the cap survives alone");
        assert_eq!(conflicts(&db).unwrap()[0].lost_text.len(), 9 * mib + 2);
    }

    /// The winner's text is context, not a second copy.
    #[test]
    fn a_conflict_keeps_only_the_start_of_the_winning_text() {
        let mut db = open_in_memory().unwrap();
        let mut c = conflict(1, 1);
        c.won_text = Some("w".repeat(5_000));
        keep(&mut db, vec![c]);
        assert_eq!(conflicts(&db).unwrap()[0].won_text.as_ref().unwrap().len(), CONFLICT_WON_CHARS);
    }

    /// A store from before the conflicts list gains both tables at open; a second `init`
    /// (every launch runs one) changes nothing, and the outbox is untouched.
    #[test]
    fn a_store_from_before_the_conflicts_list_gains_its_tables() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE outbox (node_id TEXT PRIMARY KEY, op TEXT NOT NULL,
               payload TEXT NOT NULL, queued_at INTEGER NOT NULL);
             INSERT INTO outbox VALUES ('00000000-0000-0000-0000-000000000000', 'delete',
               '{\"id\":\"00000000-0000-0000-0000-000000000000\",\"deletedAt\":5}', 5);",
        )
        .unwrap();
        init(&db).unwrap();
        init(&db).unwrap();
        assert_eq!(conflict_count(&db), 0);
        assert_eq!(edit_marks(&db).unwrap(), (HashMap::new(), HashMap::new()));
        assert_eq!(outbox_delete_count(&db), 1, "the journal is untouched");
    }

    /// The mark's arithmetic: what counts as this device's own, as unseen, and when an
    /// accepted version settles.
    #[test]
    fn an_edit_mark_settles_what_the_pull_has_passed() {
        let mut m = EditMark { base: 100, local_at: Some(300), accepted: vec![] };
        assert!(m.unaccepted(300) && m.ours(300));
        assert!(m.unseen(200) && !m.unseen(100) && !m.unseen(300));
        m.accept(50, 9); // at or below the base: adopted content, not this device's
        assert!(m.accepted.is_empty());
        m.accept(250, 9);
        m.accept(300, 12);
        assert!(!m.unaccepted(300) && m.ours(300) && m.ours(250) && !m.unseen(250));
        m.settle(10);
        assert_eq!((m.base, m.local_at, m.accepted.clone()), (250, Some(300), vec![(300, 12)]));
        m.settle(12);
        assert_eq!((m.base, m.local_at, m.accepted.is_empty()), (300, None, true));
    }

    #[test]
    fn a_focus_position_survives_a_reload() {
        let mut db = open_in_memory().unwrap();
        let mut rec = NodeRec::new("pinned".into(), NodeKind::BulletPoint, None, 0);
        rec.is_highlighted = true;
        rec.focus_position = Some(3072);
        let id = rec.id;
        apply_plan(&mut db, ApplyPlan::local(vec![(id, Some(&rec))], false, false)).unwrap();
        assert_eq!(load_all(&db).unwrap()[&id].focus_position, Some(3072));
    }

    /// A store from before the Project Tracker: the ALTER adds a NULL `tracker_role`
    /// column, every old row reads back with no role and its clocks where they were, and a
    /// second `init` (every launch runs one) changes nothing.
    #[test]
    fn a_store_from_before_tracker_roles_migrates_to_none() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE nodes (
               id TEXT PRIMARY KEY, parent TEXT, position INTEGER NOT NULL,
               text TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
               is_completed INTEGER NOT NULL DEFAULT 0,
               is_highlighted INTEGER NOT NULL DEFAULT 0,
               stage TEXT NOT NULL DEFAULT 'planning',
               prefers_executing INTEGER NOT NULL DEFAULT 0,
               focus_position INTEGER,
               is_collapsed INTEGER NOT NULL DEFAULT 0,
               bold_ranges TEXT NOT NULL DEFAULT '[]',
               italic_ranges TEXT NOT NULL DEFAULT '[]',
               underline_ranges TEXT NOT NULL DEFAULT '[]',
               created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
               structure_updated_at INTEGER NOT NULL DEFAULT 0,
               completed_at INTEGER);
             INSERT INTO nodes (id, position, text, kind, stage, focus_position, is_highlighted,
               created_at, updated_at, structure_updated_at)
             VALUES ('00000000-0000-0000-0000-000000000000', 0, 'old', 'bulletPoint',
               'testing', 2048, 1, 1000, 1500, 1200);",
        )
        .unwrap();
        let has_column = |db: &Connection| -> bool {
            db.prepare("SELECT name FROM pragma_table_info('nodes')")
                .unwrap()
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .any(|c| c.unwrap() == "tracker_role")
        };
        assert!(!has_column(&db), "the old table has no role column");
        init(&db).unwrap();
        init(&db).unwrap();
        assert!(has_column(&db), "init added it");
        let raw: Option<String> = db
            .query_row("SELECT tracker_role FROM nodes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(raw, None, "the old row's role is NULL, not a backfilled value");
        let rec = &load_all(&db).unwrap()[&Uuid::nil()];
        assert_eq!(rec.tracker_role, None);
        assert_eq!(rec.stage, Stage::Testing, "the focus pane's stage is untouched");
        assert_eq!(rec.focus_position, Some(2048));
        assert_eq!(
            (rec.updated_at, rec.structure_updated_at),
            (1500, 1200),
            "the migration moves no clock"
        );
    }

    /// Every role survives closing the database and opening it again; a node with no role
    /// is written as NULL (never a string), and a role this build does not know — a newer
    /// peer's, written by a newer build of this app — reads back as no role, the wire's
    /// lenient stance.
    #[test]
    fn a_tracker_role_survives_a_reopen() {
        let dir = tempdir::TempDir::new("pf-tracker-role").unwrap();
        let path = dir.path().join("store.sqlite");
        let ids: Vec<(Uuid, Option<TrackerRole>)> = {
            let mut db = open(&path).unwrap();
            let mut recs: Vec<NodeRec> = TrackerRole::ALL
                .iter()
                .enumerate()
                .map(|(i, role)| {
                    let mut rec =
                        NodeRec::new(role.raw().into(), NodeKind::BulletPoint, None, i as i64);
                    rec.tracker_role = Some(*role);
                    rec
                })
                .collect();
            recs.push(NodeRec::new("plain".into(), NodeKind::BulletPoint, None, 9));
            let changes = recs.iter().map(|r| (r.id, Some(r))).collect();
            apply_plan(&mut db, ApplyPlan::local(changes, false, false)).unwrap();
            recs.iter().map(|r| (r.id, r.tracker_role)).collect()
        };
        let db = open(&path).unwrap();
        let back = load_all(&db).unwrap();
        for (id, role) in &ids {
            assert_eq!(back[id].tracker_role, *role, "{role:?} after a reopen");
        }
        let plain = ids.iter().find(|(_, r)| r.is_none()).unwrap().0;
        let raw: Option<String> = db
            .query_row("SELECT tracker_role FROM nodes WHERE id = ?1", [plain.to_string()], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(raw, None, "no role is stored as NULL");
        let project = ids[0].0;
        let raw: Option<String> = db
            .query_row("SELECT tracker_role FROM nodes WHERE id = ?1", [project.to_string()], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(raw.as_deref(), Some("project"), "the wire's raw string, not a debug name");

        // A role cleared by a later write goes back to NULL.
        let mut db = db;
        let mut cleared = back[&project].clone();
        cleared.tracker_role = None;
        apply_plan(&mut db, ApplyPlan::local(vec![(project, Some(&cleared))], false, false))
            .unwrap();
        assert_eq!(load_all(&db).unwrap()[&project].tracker_role, None, "cleared on update");

        db.execute(
            "UPDATE nodes SET tracker_role = 'milestone' WHERE id = ?1",
            [project.to_string()],
        )
        .unwrap();
        assert_eq!(load_all(&db).unwrap()[&project].tracker_role, None, "unknown reads as none");
    }

    #[test]
    fn a_stage_survives_a_reload() {
        let mut db = open_in_memory().unwrap();
        let mut rec = NodeRec::new("staged".into(), NodeKind::Checkbox, None, 0);
        rec.stage = Stage::Testing;
        rec.prefers_executing = true;
        let id = rec.id;
        apply_plan(&mut db, ApplyPlan::local(vec![(id, Some(&rec))], false, false)).unwrap();
        let back = &load_all(&db).unwrap()[&id];
        assert_eq!(back.stage, Stage::Testing);
        assert!(back.prefers_executing, "the remembered choice survives a reload too");
    }
}
