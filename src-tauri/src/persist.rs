use crate::model::{now_ms, NodeKind, NodeRec, Stage};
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
";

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
    Ok(())
}

pub fn load_all(db: &Connection) -> Result<HashMap<Uuid, NodeRec>, String> {
    let mut stmt = db
        .prepare("SELECT id, parent, position, text, note, kind, is_completed, is_highlighted, is_collapsed, bold_ranges, italic_ranges, underline_ranges, created_at, updated_at, completed_at, structure_updated_at, stage, prefers_executing, focus_position FROM nodes")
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
                "INSERT INTO nodes (id, parent, position, text, note, kind, is_completed, is_highlighted, is_collapsed, bold_ranges, italic_ranges, underline_ranges, created_at, updated_at, completed_at, structure_updated_at, stage, prefers_executing, focus_position)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
                 ON CONFLICT(id) DO UPDATE SET
                   parent=excluded.parent, position=excluded.position, text=excluded.text,
                   note=excluded.note, kind=excluded.kind, is_completed=excluded.is_completed,
                   is_highlighted=excluded.is_highlighted, is_collapsed=excluded.is_collapsed,
                   bold_ranges=excluded.bold_ranges, italic_ranges=excluded.italic_ranges,
                   underline_ranges=excluded.underline_ranges, created_at=excluded.created_at,
                   updated_at=excluded.updated_at, completed_at=excluded.completed_at,
                   structure_updated_at=excluded.structure_updated_at, stage=excluded.stage,
                   prefers_executing=excluded.prefers_executing,
                   focus_position=excluded.focus_position",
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
    tx.commit().map_err(|e| e.to_string())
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
    tx.execute_batch("DELETE FROM outbox; DELETE FROM template_outbox;")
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
/// tombstone for the hub.
pub fn wipe_for_join(db: &mut Connection, set: &[(String, String)]) -> Result<(), String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    tx.execute_batch(
        "DELETE FROM nodes;
         DELETE FROM outbox;
         DELETE FROM template_outbox;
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
