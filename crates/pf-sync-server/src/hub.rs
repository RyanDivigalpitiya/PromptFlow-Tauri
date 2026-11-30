//! The canonical replica: nodes + tombstones + an append-only oplog, in one SQLite
//! file.
//!
//! Every endpoint below runs as ONE SQLite transaction. That is not an optimization —
//! it is the correctness property the protocol rests on:
//!   * a torn `/v1/snapshot` (state read at one instant, `latestSeq` at another) makes a
//!     bootstrapping client permanently skip whatever landed in between;
//!   * a torn `/v1/push` could tombstone a parent and lose its cascade, leaving orphans
//!     no later op ever mentions.
//!
//! Write model: one connection, WAL, serialized behind a mutex by the caller. Two
//! clients — correctness over throughput.

use promptflow_core::merge::{
    is_clock_absurd, merge_delete, merge_template_delete, merge_template_upsert, merge_upsert,
    NodeState, Side, Stored, StoredTemplate, TreeLookup, MAX_FUTURE_SKEW_MS, WARN_SKEW_MS,
};
use promptflow_core::model::now_ms;
use promptflow_core::model::GAP;
use promptflow_core::wire::{
    mass_delete_threshold, order_parents_first, ChangesResponse, DeviceHealth, DeviceReport,
    HealthResponse, OpResult, Outcome, PushRequest, PushResponse, Reason, SeqOp,
    SnapshotResponse, TemplateOp, TemplateResult, TemplateSeqOp, TemplateTombstone,
    TombstoneRef, WireNode, WireOp, WireTemplate, FIELD_SET, MASS_DELETE_WINDOW_MS,
    PROTOCOL_VERSION, SERVER_DEVICE_ID,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// The most oplog rows one `/v1/changes` will scan.
const MAX_CHANGES: usize = 2000;

/// …and the most payload bytes. A page stops after the row that crosses this, and always
/// carries at least one row so a cursor can never stall. The cap is what a client's read
/// limit is weighed against: 2000 rows was never a size bound — every row is a FULL
/// payload, a debounced push of a long prompt is one full-text row, and a template can be
/// 256 KB — so one page of a device that fell behind could pass ureq's 10 MB default and
/// fail that device's every cycle, forever, with its cursor stuck in front of it.
pub const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;

/// Oplog `op` strings. Node rows keep the v1 names; templates have their own, so one
/// sequence, one cursor and one truncation/410 path cover both record types, the
/// tripwire's literal `op = 'delete'` excludes template deletes by construction, and a
/// reader that meets a string it does not know SKIPS the row (`decode_row`) instead of
/// guessing it is a node.
pub const OP_UPSERT: &str = "upsert";
pub const OP_DELETE: &str = "delete";
pub const OP_TEMPLATE_UPSERT: &str = "template_upsert";
pub const OP_TEMPLATE_DELETE: &str = "template_delete";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS nodes (
  id           TEXT PRIMARY KEY,
  parent       TEXT,                    -- materialized so tree validation is one query
  position     INTEGER NOT NULL DEFAULT 0, -- materialized too: a repair needs max(root positions)
  deleted      INTEGER NOT NULL DEFAULT 0,
  deleted_at   INTEGER,
  content_at   INTEGER NOT NULL,        -- = the wire's updatedAt
  structure_at INTEGER NOT NULL,
  server_seq   INTEGER NOT NULL,        -- last oplog seq that touched this row
  payload      TEXT NOT NULL            -- full WireNode JSON, decoded and re-encoded through
                                        -- this binary's own WireNode (so NOT opaque: a key
                                        -- this build does not know is dropped — FIELD_SET)
);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent);
-- Prompt templates (FIELD_SET 3). No tree, so nothing materialized beyond the clock.
CREATE TABLE IF NOT EXISTS templates (
  id         TEXT PRIMARY KEY,
  deleted    INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  updated_at INTEGER NOT NULL,
  server_seq INTEGER NOT NULL,
  payload    TEXT NOT NULL              -- WireTemplate JSON (decoded/re-encoded, like nodes)
);
-- APPEND-ONLY, and never truncated: no `DELETE FROM oplog` exists anywhere. The conflicts
-- rule (`seen`) reads a record's whole clock history from it, so any future compaction must
-- keep each record's clocks or replace that rule.
CREATE TABLE IF NOT EXISTS oplog (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  node_id   TEXT NOT NULL,              -- the node's id, or the template's
  op        TEXT NOT NULL,              -- 'upsert' | 'delete' | 'template_upsert' | 'template_delete'
  payload   TEXT NOT NULL,              -- WireNode / {id, deletedAt} / WireTemplate / {id, deletedAt}
  server_ts INTEGER NOT NULL,
  cause_device TEXT                     -- on a node 'delete' that KILLED a live node: the device
                                        -- whose push did it (a cascade's rows too, though they are
                                        -- filed under the server id); NULL for everything else
);
CREATE TABLE IF NOT EXISTS devices (
  device_id     TEXT PRIMARY KEY,
  last_push_at  INTEGER,
  last_pull_seq INTEGER,
  -- A mass-delete confirmation covers the device until this instant, so one press
  -- releases a whole chunked burst instead of demanding one press per chunk.
  confirmed_until INTEGER,
  -- What the device last said about itself (`DeviceReport`, query parameters), for the
  -- status surface. NULL until a build that reports has spoken.
  label         TEXT,
  model         TEXT,
  app_version   TEXT,
  field_set     INTEGER,
  queued        INTEGER,
  last_pull_at  INTEGER,
  -- The live nodes the device's last REFUSED push (a 428) would have killed, cascades
  -- included; zeroed by its next successful push or a report of an empty queue. The hub
  -- holds nothing itself — the deletes wait in the device's own queue.
  held_deletes  INTEGER NOT NULL DEFAULT 0,
  held_at       INTEGER
);
-- Accepted pushes and conflicts per calendar day, in the hub's local time zone — the
-- status surface's ACTIVITY chart. A conflict is counted only beside its sync, in the same
-- statement, so a day's conflicts can never exceed its syncs.
CREATE TABLE IF NOT EXISTS daily_stats (
  day       TEXT PRIMARY KEY,           -- YYYY-MM-DD
  syncs     INTEGER NOT NULL DEFAULT 0,
  conflicts INTEGER NOT NULL DEFAULT 0
);
-- All-time counters for this database: `orphan_repairs`, `refused_clock_skew`,
-- `refused_invalid` (see `Hub::push`).
CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
-- Key/value facts about the database itself: `hub_id`, its identity, `restore_gen`, the
-- generation its last restore from a backup was given (`--mark-restored`: a value never
-- issued before, so not a count), and `last_sync_at`, the instant of the last push that
-- counted as a sync.
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
";

/// The `meta` key holding this database's identity.
const HUB_ID_KEY: &str = "hub_id";
/// The `meta` key holding this database's restore generation (absent = 0).
const RESTORE_GEN_KEY: &str = "restore_gen";
/// The `meta` key holding the instant (ms) of the last push that counted as a sync.
pub const LAST_SYNC_AT_KEY: &str = "last_sync_at";
/// `counters` keys.
pub const ORPHAN_REPAIRS: &str = "orphan_repairs";
pub const REFUSED_CLOCK_SKEW: &str = "refused_clock_skew";
pub const REFUSED_INVALID: &str = "refused_invalid";

pub type HubResult<T> = Result<T, HubError>;

#[derive(Debug)]
pub enum HubError {
    Sqlite(rusqlite::Error),
    Json(serde_json::Error),
    /// The caller's cursor predates what the log still holds (or is ahead of it, which a
    /// hub restored from backup produces). Re-bootstrap from `/v1/snapshot`.
    Gone,
    /// The mass-delete tripwire: this many deletes, over this threshold — and `kills`, the
    /// live nodes this push itself would kill (cascades included; = `held_deletes`).
    MassDelete { deletes: usize, threshold: usize, kills: usize },
    /// A protocol-level refusal the caller must fix, not retry.
    BadRequest(String),
}

impl From<rusqlite::Error> for HubError {
    fn from(e: rusqlite::Error) -> Self {
        HubError::Sqlite(e)
    }
}
impl From<serde_json::Error> for HubError {
    fn from(e: serde_json::Error) -> Self {
        HubError::Json(e)
    }
}

impl std::fmt::Display for HubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HubError::Sqlite(e) => write!(f, "sqlite: {e}"),
            HubError::Json(e) => write!(f, "json: {e}"),
            HubError::Gone => write!(f, "cursor predates the retained oplog"),
            HubError::MassDelete { deletes, threshold, .. } => {
                write!(f, "{deletes} deletes exceeds the {threshold} tripwire")
            }
            HubError::BadRequest(m) => write!(f, "{m}"),
        }
    }
}

pub struct Hub {
    conn: Connection,
    started_at: std::time::Instant,
    /// This DATABASE's identity (`meta.hub_id`), named on every answer a client compares:
    /// health, a changes page, a snapshot and a push response (FIELD_SET 4). It lives in the
    /// file, not the process, so a restart or a redeploy keeps it, a database restored
    /// from a backup brings its own back (a client then merges and re-offers), and a reset
    /// — a fresh file — answers with a new one, which every client that seeded or joined
    /// the old one treats as "stop and re-seed / re-join". Before it, a reset was
    /// invisible to a device whose cursor happened to be at or below the new log's end.
    ///
    /// `None` for a database that held data before identities existed (a pre-4.2 one,
    /// like the corrupt August database on the mini): it is minted only for a NEW
    /// database — no identity yet and an empty log — so such a hub is neither seedable nor
    /// joinable until it is reset, and no device ever records an identity for the world
    /// it holds.
    hub_id: Option<String>,
}

impl Hub {
    pub fn open(path: &std::path::Path) -> HubResult<Hub> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| {
                HubError::BadRequest(format!("cannot create {}: {e}", dir.display()))
            })?;
        }
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_memory() -> HubResult<Hub> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> HubResult<Hub> {
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        conn.execute_batch(SCHEMA)?;
        // Migrations for a database created before `confirmed_until` / `cause_device`
        // existed — CREATE IF NOT EXISTS never alters an existing table.
        let _ = conn.execute("ALTER TABLE devices ADD COLUMN confirmed_until INTEGER", []);
        let _ = conn.execute("ALTER TABLE oplog ADD COLUMN cause_device TEXT", []);
        // …and before the status surface (Phase 5.3): the device report, the pull instant
        // and the held deletes. An error means the column is already there.
        for col in [
            "label TEXT",
            "model TEXT",
            "app_version TEXT",
            "field_set INTEGER",
            "queued INTEGER",
            "last_pull_at INTEGER",
            "held_deletes INTEGER NOT NULL DEFAULT 0",
            "held_at INTEGER",
        ] {
            let _ = conn.execute(&format!("ALTER TABLE devices ADD COLUMN {col}"), []);
        }
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_oplog_cause ON oplog(cause_device, server_ts);
             -- The conflicts rule looks up one record's history by (record, op).
             CREATE INDEX IF NOT EXISTS idx_oplog_node ON oplog(node_id, op);",
        )?;
        // The identity is minted ONCE, for a NEW database only (see the field), and only
        // ever read after that.
        let hub_id = match read_meta(&conn, HUB_ID_KEY)? {
            Some(id) => Some(id),
            None if latest_seq(&conn)? == 0 => {
                let id = Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO meta (key, value) VALUES (?1, ?2)",
                    params![HUB_ID_KEY, id],
                )?;
                Some(id)
            }
            None => {
                tracing::warn!(
                    "this database holds data from before hub identities and has none: no \
                     device can seed or join it — reset it (move it aside) first"
                );
                None
            }
        };
        Ok(Hub {
            conn,
            started_at: std::time::Instant::now(),
            hub_id,
        })
    }

    // MARK: - Reads

    /// Live nodes plus the sequence they are current as of, read in ONE transaction. A
    /// client bootstraps from this and then pulls `seq > latestSeq`; if the two halves
    /// came from different instants it would skip every op that landed between them,
    /// permanently.
    pub fn snapshot(&mut self) -> HubResult<SnapshotResponse> {
        self.snapshot_for(None, &DeviceReport::default())
    }

    /// `snapshot`, for a device that named itself (`?device=`): its row records the pull —
    /// `last_pull_seq` is the snapshot's `latestSeq`, which the device adopts as its cursor —
    /// and its report, in the SAME transaction. This is what makes a joining device visible
    /// on the status surface before it has ever pushed. A request naming no device records
    /// nothing, and one naming the reserved `server` id is served but never recorded (a
    /// bootstrap must never fail on a name).
    pub fn snapshot_for(
        &mut self,
        device: Option<&str>,
        report: &DeviceReport,
    ) -> HubResult<SnapshotResponse> {
        let now = now_ms();
        let tx = self.conn.transaction()?;
        let nodes = {
            let mut stmt = tx.prepare("SELECT payload FROM nodes WHERE deleted = 0")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            let mut out = Vec::new();
            for r in rows {
                out.push(serde_json::from_str::<WireNode>(&r?)?);
            }
            // Parents first. A bootstrapping client applies these in one pass, and a child
            // ahead of its parent would be "repaired" to the root permanently — nothing
            // re-queues a node the client adopted from a snapshot.
            let mut ops: Vec<WireOp> = out.into_iter().map(WireOp::upsert).collect();
            order_parents_first(&mut ops);
            ops.into_iter()
                .filter_map(|op| match op {
                    WireOp::Upsert { node } => Some(*node),
                    _ => None,
                })
                .collect()
        };
        // Templates from the SAME transaction, so they are current as of the same
        // `latestSeq` the nodes are.
        let templates = {
            let mut stmt =
                tx.prepare("SELECT payload FROM templates WHERE deleted = 0 ORDER BY id")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            let mut out = Vec::new();
            for r in rows {
                out.push(serde_json::from_str::<WireTemplate>(&r?)?);
            }
            out
        };
        let latest_seq = latest_seq(&tx)?;
        let restore_gen = restore_gen(&tx)?;
        if let Some(device) = device.filter(|d| !d.is_empty() && *d != SERVER_DEVICE_ID) {
            note_pull(&tx, device, latest_seq, now, report)?;
        }
        tx.commit()?;
        Ok(SnapshotResponse {
            protocol_version: PROTOCOL_VERSION,
            nodes,
            templates,
            latest_seq,
            hub_id: self.hub_id.clone(),
            restore_gen: Some(restore_gen),
        })
    }

    /// Oplog entries after `since`, excluding the caller's own — but never excluding
    /// `"server"`, whose repairs and cascade tombstones exist precisely to reach the
    /// device whose push triggered them (T2, T3). Node rows go to `ops`, template rows to
    /// `templateOps`, from ONE scan; a row whose `op` this build does not know is skipped.
    ///
    /// A page ends at `MAX_CHANGES` rows or after the row that crosses `MAX_PAGE_BYTES`
    /// of payload, whichever comes first. Either way `latestSeq` names the last row
    /// SCANNED and `hasMore` says the log goes on, and the client pulls again at once.
    pub fn changes(&mut self, since: i64, device: &str) -> HubResult<ChangesResponse> {
        self.changes_for(since, device, &DeviceReport::default())
    }

    /// `changes`, recording the pull (`last_pull_seq`, `last_pull_at`) and the device's
    /// report in the page's own transaction.
    pub fn changes_for(
        &mut self,
        since: i64,
        device: &str,
        report: &DeviceReport,
    ) -> HubResult<ChangesResponse> {
        if device == SERVER_DEVICE_ID {
            return Err(HubError::BadRequest(format!(
                "`{SERVER_DEVICE_ID}` is a reserved device id"
            )));
        }
        let tx = self.conn.transaction()?;
        let latest = latest_seq(&tx)?;
        let earliest: Option<i64> =
            tx.query_row("SELECT MIN(seq) FROM oplog", [], |r| r.get(0))?;
        // A cursor below the retained window, or above the log entirely (a hub restored
        // from backup), cannot be served incrementally.
        if let Some(min) = earliest {
            if since + 1 < min {
                return Err(HubError::Gone);
            }
        }
        if since > latest {
            return Err(HubError::Gone);
        }

        // The window is applied to the RAW range, before the caller's own ops are
        // filtered out, so `latest_seq` below can always name a sequence the caller has
        // now definitely considered. Filtering first and then limiting would let a long
        // run of the caller's own ops produce an empty page whose cursor could not
        // safely advance past them. For the same reason the BYTE count includes the
        // caller's own rows: it bounds the work and memory of one request, and a page
        // that is all echo still advances the cursor.
        //
        // Streamed, not collected: rows are decoded one at a time and the scan stops at
        // the cap, so a page never holds 2000 full payloads in memory to throw most away.
        let mut stmt = tx.prepare(
            "SELECT seq, device_id, op, payload FROM oplog WHERE seq > ?1 ORDER BY seq LIMIT ?2",
        )?;
        let mut rows = stmt.query(params![since, MAX_CHANGES as i64])?;
        let mut scanned_max = since;
        let mut bytes = 0usize;
        let mut ops = Vec::new();
        let mut template_ops = Vec::new();
        while let Some(r) = rows.next()? {
            let seq: i64 = r.get(0)?;
            let device_id: String = r.get(1)?;
            let kind: String = r.get(2)?;
            let payload: String = r.get(3)?;
            scanned_max = seq;
            bytes += payload.len();
            if device_id != device {
                match decode_row(&kind, &payload)? {
                    Some(Row::Node(op)) => ops.push(SeqOp { seq, device_id, op }),
                    Some(Row::Template(op)) => template_ops.push(TemplateSeqOp { seq, device_id, op }),
                    None => {
                        tracing::warn!(seq, op = %kind, "skipping an oplog row of an unknown kind");
                    }
                }
            }
            if bytes >= MAX_PAGE_BYTES {
                break;
            }
        }
        drop(rows);
        drop(stmt);
        // Rows past the last one scanned exist exactly when the scan stopped short of the
        // log's end — on either cap. (A page of exactly MAX_CHANGES rows that happens to
        // reach the end is NOT truncated, so the client does not come back for nothing.)
        let has_more = scanned_max < latest;
        note_pull(&tx, device, scanned_max, now_ms(), report)?;
        let restore_gen = restore_gen(&tx)?;
        tx.commit()?;
        Ok(ChangesResponse {
            protocol_version: PROTOCOL_VERSION,
            ops,
            template_ops,
            // When the page stopped short, this names the last sequence actually scanned —
            // the client advances there and comes straight back for the rest.
            latest_seq: if has_more { scanned_max } else { latest },
            has_more,
            hub_id: self.hub_id.clone(),
            restore_gen: Some(restore_gen),
            live_wait: None,
        })
    }

    /// This database's identity (see the field).
    pub fn hub_id(&self) -> Option<&str> {
        self.hub_id.as_deref()
    }

    /// Run `f` on the hub's own connection — for tests that read what the status surface
    /// reads (`status`'s query functions take a `&Connection`), or that reach under the API.
    pub fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> T) -> T {
        f(&self.conn)
    }

    /// The mandatory LAST step of a restore from backup: give the restored database a
    /// restore generation it has NEVER had before, so every answer from it says it is not
    /// the database the devices last talked to — and each device merges the snapshot and
    /// re-offers its world, as a 410 would make it. Run with the hub STOPPED, on the
    /// restored file (`promptflow-sync --mark-restored`). Returns the new generation.
    ///
    /// The generation is `max(stored + 1, now in ms)`, never just `stored + 1`: it lives IN
    /// the file being restored, so restoring the same backup twice (yesterday's still shows
    /// the problem, go back again) would otherwise hand out the generation the first
    /// restore did — and a device that recorded it would see "the same hub, the same
    /// generation" and pull on, never re-offering what the second restore lost. A client
    /// compares generations for EQUALITY only (`weigh_answer`), so any fresh value works.
    ///
    /// It refuses a file that is not there, or is not a hub's database: opening a missing
    /// path would CREATE a fresh database — a new `hubId`, which every device reads as a
    /// reset, not a restore.
    pub fn mark_restored(path: &std::path::Path) -> HubResult<i64> {
        if !path.is_file() {
            return Err(HubError::BadRequest(format!(
                "no database at {} — a restore copies the backup there FIRST (see \
                 deploy/sync-backup.sh); nothing was created",
                path.display()
            )));
        }
        let conn = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let is_hub: bool = conn.query_row(
            "SELECT COUNT(*) = 2 FROM sqlite_master WHERE type = 'table' AND name IN ('oplog', 'nodes')",
            [],
            |r| r.get(0),
        )?;
        if !is_hub {
            return Err(HubError::BadRequest(format!(
                "{} is not a sync hub's database (no oplog) — nothing was changed",
                path.display()
            )));
        }
        let hub = Self::init(conn)?;
        let next = (restore_gen(&hub.conn)? + 1).max(now_ms());
        hub.conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![RESTORE_GEN_KEY, next.to_string()],
        )?;
        Ok(next)
    }

    pub fn health(&self) -> HubResult<HealthResponse> {
        let latest_seq = latest_seq(&self.conn)?;
        let count = |sql: &str| -> HubResult<i64> {
            Ok(self.conn.query_row(sql, [], |r| r.get(0))?)
        };
        let live_nodes = count("SELECT COUNT(*) FROM nodes WHERE deleted = 0")?;
        let tombstones = count("SELECT COUNT(*) FROM nodes WHERE deleted = 1")?;
        let live_templates = count("SELECT COUNT(*) FROM templates WHERE deleted = 0")?;
        let template_tombstones = count("SELECT COUNT(*) FROM templates WHERE deleted = 1")?;
        let mut stmt = self
            .conn
            .prepare("SELECT device_id, last_push_at, last_pull_seq FROM devices ORDER BY device_id")?;
        let per_device = stmt
            .query_map([], |r| {
                Ok(DeviceHealth {
                    device_id: r.get(0)?,
                    last_push_at: r.get(1)?,
                    last_pull_seq: r.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(HealthResponse {
            protocol_version: PROTOCOL_VERSION,
            latest_seq,
            live_nodes,
            tombstones,
            live_templates,
            template_tombstones,
            field_set: FIELD_SET,
            hub_id: self.hub_id.clone(),
            restore_gen: Some(restore_gen(&self.conn)?),
            uptime: self.started_at.elapsed().as_secs() as i64,
            per_device,
            live_wait: None,
        })
    }

    // MARK: - Push

    /// Merge a device's ops. ONE transaction: either every op in the batch lands with
    /// its repairs and cascades, or none does.
    pub fn push(&mut self, req: &PushRequest, confirm_mass_delete: bool) -> HubResult<PushResponse> {
        self.push_for(req, confirm_mass_delete, &DeviceReport::default())
    }

    /// `push`, recording the device's report — on SUCCESS only, inside the push's own
    /// transaction. A refused push (428, or a 413 before it ever reaches here) records no
    /// report: the earlier pull's stands. A push that carried at least one EDIT is counted
    /// as a sync for today, and as a conflict when one of its edits lost to a newer one
    /// already here (see `Applied`).
    pub fn push_for(
        &mut self,
        req: &PushRequest,
        confirm_mass_delete: bool,
        report: &DeviceReport,
    ) -> HubResult<PushResponse> {
        if req.device_id.is_empty() {
            return Err(HubError::BadRequest("deviceId is required".into()));
        }
        if req.device_id == SERVER_DEVICE_ID {
            return Err(HubError::BadRequest(format!(
                "`{SERVER_DEVICE_ID}` is a reserved device id"
            )));
        }

        let live_nodes: usize =
            self.conn
                .query_row("SELECT COUNT(*) FROM nodes WHERE deleted = 0", [], |r| {
                    r.get::<_, i64>(0)
                })? as usize;
        let threshold = mass_delete_threshold(live_nodes);
        let now = now_ms();
        // The tripwire weighs what would actually DIE, not what the request names.
        // Three holes the 2026-08-12 forensics exposed, closed here:
        //   (1) CASCADES were never counted — deleting 211 unit roots killed 340 nodes,
        //       so the doomed set follows every live target to its whole live subtree;
        //   (2) the count was PER-REQUEST, so any client chunking under the bar walked
        //       through it — a device's recently-applied deletes now count with it;
        //   (3) a confirmation released ONE request, so a chunked burst would demand a
        //       press per chunk — a confirm now covers the device for the same window.
        // Checked BEFORE the transaction opens, so a refused batch leaves no trace in the
        // replica or the oplog (only the device's `held_deletes`, for the status surface).
        // Clients never set the confirm header on their own — it is an explicit user
        // action in each app's sync-error UI.
        let confirmed_standing: bool = self
            .conn
            .query_row(
                "SELECT confirmed_until FROM devices WHERE device_id = ?1",
                params![req.device_id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .unwrap_or(None)
            .is_some_and(|until| until >= now);
        //
        // And it weighs ONLY a push that would kill something (2026-11 fix): a push whose
        // deletes name no live node — or that carries none at all, or only templates — is
        // never held, and the "recent" count is of real KILLS, not of the pre-emptive
        // tombstones a delete of an id the hub never had leaves behind. Before this, every
        // re-enable after an off period (the journal names scratch nodes created and
        // deleted while off) and every push within ten minutes of a Clear Completed (whose
        // own kills had shrunk the threshold under them) asked for a confirmation of
        // deletions nobody was making — the August "confirm a delete you never made".
        if !confirm_mass_delete && !confirmed_standing {
            let mut doomed: HashSet<Uuid> = HashSet::new();
            for op in req.ops.iter().filter(|o| o.is_delete()) {
                let id = op.node_id();
                let alive: bool = self
                    .conn
                    .query_row(
                        "SELECT deleted = 0 FROM nodes WHERE id = ?1",
                        params![id.to_string()],
                        |r| r.get(0),
                    )
                    .unwrap_or(false);
                if alive && doomed.insert(id) {
                    for d in live_descendants(&self.conn, id)? {
                        doomed.insert(d);
                    }
                }
            }
            if !doomed.is_empty() {
                // Every live → dead transition is credited to the device whose push caused
                // it (`cause_device`): its own deletes AND the cascades they set off, which
                // are filed under "server" so they reach the pusher's pull. Counting only
                // rows filed under the pusher missed the cascades, so the same 630-node
                // outline was held after ~105 nodes when every node was deleted on its
                // own, after 126–252 in the client's real uuid order, and never when the
                // roots went first. A tombstone for an id the hub never had kills nothing
                // and carries no cause.
                let recent: usize = self.conn.query_row(
                    "SELECT COUNT(DISTINCT node_id) FROM oplog
                     WHERE cause_device = ?1 AND op = 'delete' AND server_ts > ?2",
                    params![req.device_id, now - MASS_DELETE_WINDOW_MS],
                    |r| r.get::<_, i64>(0),
                )? as usize;
                let deletes = doomed.len() + recent;
                if deletes > threshold {
                    // What the status surface shows as "deletes held": the live nodes THIS
                    // refused push would kill, cascades included (not the recent kills it
                    // was weighed with). Best effort and an upsert — a device whose very
                    // first push is held has no row yet, and a failure to note it must
                    // never turn the 428 the device acts on into a 500.
                    if let Err(e) = self.conn.execute(
                        "INSERT INTO devices (device_id, held_deletes, held_at) VALUES (?1, ?2, ?3)
                         ON CONFLICT(device_id) DO UPDATE SET
                           held_deletes = excluded.held_deletes, held_at = excluded.held_at",
                        params![req.device_id, doomed.len() as i64, now],
                    ) {
                        tracing::warn!(device = %req.device_id, "could not note the held deletes: {e}");
                    }
                    return Err(HubError::MassDelete { deletes, threshold, kills: doomed.len() });
                }
            }
        }
        if confirm_mass_delete {
            self.conn.execute(
                "INSERT INTO devices (device_id, confirmed_until) VALUES (?1, ?2)
                 ON CONFLICT(device_id) DO UPDATE SET confirmed_until = excluded.confirmed_until",
                params![req.device_id, now + MASS_DELETE_WINDOW_MS],
            )?;
        }
        // Parents before children, ALWAYS. Every client's batch order is arbitrary with
        // respect to the tree (a uuid-ordered outbox, an unordered SwiftData fetch), and a
        // child applied first finds no parent, gets "repaired" to the root, and — because
        // the repair does not move its structure clock — is adopted as flat by the very
        // device that sent it. Ordering here fixes every client at once.
        let mut ops = req.ops.clone();
        order_parents_first(&mut ops);

        let tx = self.conn.transaction()?;
        // Results are reported in the order the CLIENT sent them, not the order they were
        // applied: a client matches them against its own outbox by id, and handing back a
        // reshuffled list would be a gratuitous way to get that wrong.
        let mut by_id: std::collections::HashMap<Uuid, OpResult> = std::collections::HashMap::new();
        let mut tally = Tally::default();
        for op in &ops {
            let a = apply_op(&tx, &req.device_id, op, now)?;
            tally.node(&a);
            by_id.insert(a.result.id, a.result);
        }
        let mut results = Vec::with_capacity(req.ops.len());
        for op in &req.ops {
            if let Some(r) = by_id.remove(&op.node_id()) {
                results.push(r);
            }
        }
        // Templates after the nodes, in the SAME transaction: one push lands whole or not
        // at all. They have no tree, so no ordering, no repair and no cascade — and they
        // never touch the tripwire above, which weighs node deletes only (its literal
        // `op = 'delete'` cannot match a `template_delete` row). An op whose type this
        // build does not know names nothing, and gets no result.
        let mut template_by_id: HashMap<String, TemplateResult> = HashMap::new();
        for op in &req.template_ops {
            if let Some(a) = apply_template_op(&tx, &req.device_id, op, now)? {
                tally.template(&a);
                template_by_id.insert(a.result.id.clone(), a.result);
            }
        }
        let mut template_results = Vec::with_capacity(req.template_ops.len());
        for op in &req.template_ops {
            if let Some(r) = op.template_id().and_then(|id| template_by_id.remove(id)) {
                template_results.push(r);
            }
        }
        note_push(&tx, &req.device_id, now, report)?;
        tally.record(&tx, now)?;
        let latest_seq = latest_seq(&tx)?;
        let restore_gen = restore_gen(&tx)?;
        tx.commit()?;
        Ok(PushResponse {
            protocol_version: PROTOCOL_VERSION,
            latest_seq,
            results,
            template_results,
            hub_id: self.hub_id.clone(),
            restore_gen: Some(restore_gen),
        })
    }
}

// MARK: - What one op did

/// One op's answer plus what the status surface counts from it.
///
/// * `wrote` — the hub stored something FROM it (a row, a tombstone). A refusal (clock
///   skew, invalid), an identical re-push and a delete of what is already dead write
///   nothing.
/// * `lost_edit` — it carried an EDIT that lost to a newer one already here: a clock group
///   older than what is stored, whose content differs, and whose clock this hub has NEVER
///   accepted for this record (`seen`). That last clause is what keeps a whole-node image
///   from counting the group its device never touched: "moved here, typed there" pushes a
///   stale content group, but its clock is in the log already. Ties, refusals and records
///   the hub never had are never lost edits.
/// * `repaired` — tree validation moved it (`UpsertMerge::repaired`).
///
/// An op is an EDIT for the daily count when it `wrote` or is a `lost_edit`.
#[derive(Debug)]
pub struct Applied<R> {
    pub result: R,
    pub wrote: bool,
    pub lost_edit: bool,
    pub repaired: bool,
}

impl<R> Applied<R> {
    fn new(result: R) -> Self {
        Applied {
            result,
            wrote: false,
            lost_edit: false,
            repaired: false,
        }
    }
}

/// Has this hub ever accepted `clock` at `path` for this record under this op string?
/// Reads the WHOLE history, which is why the oplog is never truncated (see SCHEMA).
fn seen(tx: &Connection, record: &str, op: &str, path: &str, clock: i64) -> HubResult<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM oplog WHERE node_id = ?1 AND op = ?2 AND json_extract(payload, ?3) = ?4)",
        params![record, op, path, clock],
        |r| r.get(0),
    )?)
}

/// What one push adds to the daily counts and the integrity counters.
#[derive(Default)]
struct Tally {
    /// Ops that wrote something or lost an edit — the push is a SYNC when this is > 0.
    edits: usize,
    /// Ops whose edit lost — the push is a CONFLICT when this is > 0.
    lost: usize,
    orphan_repairs: i64,
    refused_clock_skew: i64,
    refused_invalid: i64,
}

impl Tally {
    fn node(&mut self, a: &Applied<OpResult>) {
        self.edit(a.wrote, a.lost_edit);
        let r = &a.result;
        if a.repaired && r.reason != Some(Reason::Invalid) {
            self.orphan_repairs += 1;
        }
        match r.reason {
            Some(Reason::Invalid) => self.refused_invalid += 1,
            Some(Reason::ClockSkew) => self.refused_clock_skew += 1,
            _ => {}
        }
    }

    fn template(&mut self, a: &Applied<TemplateResult>) {
        self.edit(a.wrote, a.lost_edit);
        let r = &a.result;
        if r.outcome == Outcome::Rejected {
            match r.reason {
                Some(Reason::Invalid) => self.refused_invalid += 1,
                Some(Reason::ClockSkew) => self.refused_clock_skew += 1,
                _ => {}
            }
        }
    }

    fn edit(&mut self, wrote: bool, lost: bool) {
        if wrote || lost {
            self.edits += 1;
        }
        if lost {
            self.lost += 1;
        }
    }

    /// Inside the push's transaction. A push with no edit is not a sync — an idle re-offer,
    /// a refused row a device keeps re-sending, a template the hub will not take: counting
    /// those would measure how long an app sat open, not what synced. The conflict rides
    /// the SAME statement as its sync, so a day's conflicts never exceed its syncs.
    ///
    /// The integrity counters count every REFUSAL, all-time for this database — so one row
    /// a device keeps re-sending (a clock far ahead, a template the hub calls invalid) adds
    /// one at each push that carries it.
    fn record(&self, tx: &Connection, now: i64) -> HubResult<()> {
        if self.edits > 0 {
            tx.execute(
                "INSERT INTO daily_stats (day, syncs, conflicts)
                 VALUES (date(?1 / 1000, 'unixepoch', 'localtime'), 1, ?2)
                 ON CONFLICT(day) DO UPDATE SET
                   syncs = syncs + 1, conflicts = conflicts + excluded.conflicts",
                params![now, (self.lost > 0) as i64],
            )?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![LAST_SYNC_AT_KEY, now.to_string()],
            )?;
        }
        for (key, n) in [
            (ORPHAN_REPAIRS, self.orphan_repairs),
            (REFUSED_CLOCK_SKEW, self.refused_clock_skew),
            (REFUSED_INVALID, self.refused_invalid),
        ] {
            if n > 0 {
                tx.execute(
                    "INSERT INTO counters (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = value + excluded.value",
                    params![key, n],
                )?;
            }
        }
        Ok(())
    }
}

// MARK: - The device row

/// The report's columns, written with COALESCE so a field the device did not send keeps
/// what it said last.
const REPORT_SET: &str = "label = COALESCE(excluded.label, devices.label),
       model = COALESCE(excluded.model, devices.model),
       app_version = COALESCE(excluded.app_version, devices.app_version),
       field_set = COALESCE(excluded.field_set, devices.field_set),
       queued = COALESCE(excluded.queued, devices.queued)";

/// A pull (a changes page, or a snapshot naming its device): the cursor it handed out, the
/// instant, and the report. Then `after_report`.
fn note_pull(
    tx: &Connection,
    device: &str,
    seq: i64,
    now: i64,
    r: &DeviceReport,
) -> HubResult<()> {
    tx.execute(
        &format!(
            "INSERT INTO devices (device_id, last_pull_seq, last_pull_at, label, model, app_version, field_set, queued)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(device_id) DO UPDATE SET
               last_pull_seq = excluded.last_pull_seq, last_pull_at = excluded.last_pull_at,
               {REPORT_SET}"
        ),
        params![device, seq, now, r.label, r.model, r.app_version, r.field_set, r.queued],
    )?;
    after_report(tx, device, r)
}

/// A SUCCESSFUL push: its instant and report, and no deletes held any more — the queue the
/// 428 weighed has moved on.
fn note_push(tx: &Connection, device: &str, now: i64, r: &DeviceReport) -> HubResult<()> {
    tx.execute(
        &format!(
            "INSERT INTO devices (device_id, last_push_at, label, model, app_version, field_set, queued)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(device_id) DO UPDATE SET
               last_push_at = excluded.last_push_at, held_deletes = 0, held_at = NULL,
               {REPORT_SET}"
        ),
        params![device, now, r.label, r.model, r.app_version, r.field_set, r.queued],
    )?;
    after_report(tx, device, r)
}

/// What any report implies beyond its columns: an EMPTY queue holds no deletes; and the
/// ids a device used before a Seed or a Join re-minted its own (`replaces`) are retired —
/// otherwise a device that left sync with deletes held, and came back as a new id, would
/// show those deletes held forever under an id that never speaks again.
fn after_report(tx: &Connection, device: &str, r: &DeviceReport) -> HubResult<()> {
    if r.queued == Some(0) {
        tx.execute(
            "UPDATE devices SET held_deletes = 0, held_at = NULL WHERE device_id = ?1",
            params![device],
        )?;
    }
    for old in &r.replaces {
        if old != device && old != SERVER_DEVICE_ID {
            tx.execute("DELETE FROM devices WHERE device_id = ?1", params![old])?;
        }
    }
    Ok(())
}

// MARK: - One template op

fn apply_template_op(
    tx: &Transaction,
    device: &str,
    op: &TemplateOp,
    now: i64,
) -> HubResult<Option<Applied<TemplateResult>>> {
    let (id, clock) = match op {
        TemplateOp::Upsert { template } => (template.id.as_str(), template.updated_at),
        TemplateOp::Delete { id, deleted_at } => (id.as_str(), *deleted_at),
        TemplateOp::Unknown => return Ok(None),
    };
    if let Some(r) = template_clock_guard(id, clock, now) {
        return Ok(Some(Applied::new(r)));
    }
    // EXACTLY the client's rules (promptflow-core's `template`): a template no client
    // could have stored is refused, never rewritten. `rejected/invalid` carries no
    // `current` — there is nothing on the hub to converge to.
    let invalid = match op {
        TemplateOp::Upsert { template } => promptflow_core::template::check(template).err(),
        _ => (!promptflow_core::template::is_safe_template_id(id))
            .then(|| format!("unsafe template id {id:?}")),
    };
    if let Some(why) = invalid {
        tracing::warn!(device, template = %id, "refusing a template: {why}");
        return Ok(Some(Applied::new(TemplateResult {
            id: id.to_string(),
            outcome: Outcome::Rejected,
            reason: Some(Reason::Invalid),
            current: None,
        })));
    }
    let stored = read_stored_template(tx, id)?;
    match op {
        TemplateOp::Upsert { template } => {
            let m = merge_template_upsert(template, &stored, Side::Hub);
            // Before anything is written: the rule asks what the log held BEFORE this op.
            let lost_edit = match (&stored, m.outcome) {
                (_, Outcome::Applied) => false,
                (StoredTemplate::Live(s), _) => {
                    template.updated_at < s.updated_at
                        && (template.name != s.name || template.body != s.body)
                        && !seen(tx, id, OP_TEMPLATE_UPSERT, "$.updatedAt", template.updated_at)?
                }
                // Strictly older than the delete: a save at the delete's very instant is a
                // tie (refused, since a resurrect needs a newer clock), never a lost edit.
                (StoredTemplate::Tombstone { deleted_at }, _) => {
                    template.updated_at < *deleted_at
                        && !seen(tx, id, OP_TEMPLATE_UPSERT, "$.updatedAt", template.updated_at)?
                }
                (StoredTemplate::Missing, _) => false,
            };
            let wrote = m.write.is_some();
            if let Some(write) = &m.write {
                // As for nodes: a row the hub had to change (here, only ever its own
                // `createdAt`) is filed under "server" so it reaches the pusher's pull.
                let author = if write == template { device } else { SERVER_DEVICE_ID };
                let seq = append_oplog(
                    tx,
                    author,
                    id,
                    OP_TEMPLATE_UPSERT,
                    &serde_json::to_string(write)?,
                    now,
                )?;
                put_template(tx, write, seq)?;
            }
            Ok(Some(Applied {
                result: TemplateResult {
                    id: id.to_string(),
                    outcome: m.outcome,
                    reason: m.reason,
                    current: m.current,
                },
                wrote,
                lost_edit,
                repaired: false,
            }))
        }
        TemplateOp::Delete { deleted_at, .. } => {
            let m = merge_template_delete(*deleted_at, &stored, Side::Hub);
            let lost_edit = match &stored {
                StoredTemplate::Live(s) if m.outcome == Outcome::Rejected => {
                    *deleted_at < s.updated_at
                        && !seen(tx, id, OP_TEMPLATE_DELETE, "$.deletedAt", *deleted_at)?
                }
                _ => false,
            };
            let wrote = m.write_tombstone.is_some();
            if let Some(at) = m.write_tombstone {
                let payload = serde_json::to_string(&TemplateTombstone {
                    id: id.to_string(),
                    deleted_at: at,
                })?;
                let seq = append_oplog(tx, device, id, OP_TEMPLATE_DELETE, &payload, now)?;
                put_template_tombstone(tx, id, at, seq)?;
            }
            Ok(Some(Applied {
                result: TemplateResult {
                    id: id.to_string(),
                    outcome: m.outcome,
                    reason: m.reason,
                    current: m.current,
                },
                wrote,
                lost_edit,
                repaired: false,
            }))
        }
        TemplateOp::Unknown => Ok(None),
    }
}

/// `clock_guard` for a template: the same per-op refusal of a broken device clock.
fn template_clock_guard(id: &str, clock: i64, now: i64) -> Option<TemplateResult> {
    if is_clock_absurd(clock, now) {
        tracing::warn!(template = %id, skew_ms = clock - now, "rejecting template op: clock far in the future");
        return Some(TemplateResult {
            id: id.to_string(),
            outcome: Outcome::Rejected,
            reason: Some(Reason::ClockSkew),
            current: None,
        });
    }
    if clock > now + WARN_SKEW_MS {
        tracing::warn!(template = %id, skew_ms = clock - now, "template op clock is ahead of the hub");
    }
    None
}

fn read_stored_template(tx: &Transaction, id: &str) -> HubResult<StoredTemplate> {
    let row: Option<(i64, Option<i64>, String)> = tx
        .query_row(
            "SELECT deleted, deleted_at, payload FROM templates WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(match row {
        None => StoredTemplate::Missing,
        Some((1, deleted_at, _)) => StoredTemplate::Tombstone {
            deleted_at: deleted_at.unwrap_or(0),
        },
        Some((_, _, payload)) => StoredTemplate::Live(serde_json::from_str(&payload)?),
    })
}

fn put_template(tx: &Transaction, t: &WireTemplate, seq: i64) -> HubResult<()> {
    tx.execute(
        "INSERT INTO templates (id, deleted, deleted_at, updated_at, server_seq, payload)
         VALUES (?1, 0, NULL, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET
           deleted=0, deleted_at=NULL, updated_at=excluded.updated_at,
           server_seq=excluded.server_seq, payload=excluded.payload",
        params![t.id, t.updated_at, seq, serde_json::to_string(t)?],
    )?;
    Ok(())
}

/// Keeps the last payload, like a node tombstone: the merge never reads it, but it is the
/// only record of what died.
fn put_template_tombstone(tx: &Transaction, id: &str, deleted_at: i64, seq: i64) -> HubResult<()> {
    tx.execute(
        "INSERT INTO templates (id, deleted, deleted_at, updated_at, server_seq, payload)
         VALUES (?1, 1, ?2, 0, ?3, '{}')
         ON CONFLICT(id) DO UPDATE SET
           deleted=1, deleted_at=excluded.deleted_at, server_seq=excluded.server_seq",
        params![id, deleted_at, seq],
    )?;
    Ok(())
}

// MARK: - One op

fn apply_op(tx: &Transaction, device: &str, op: &WireOp, now: i64) -> HubResult<Applied<OpResult>> {
    match op {
        WireOp::Upsert { node } => apply_upsert(tx, device, node, now),
        WireOp::Delete { id, deleted_at } => apply_delete(tx, device, *id, *deleted_at, now),
    }
}

fn apply_upsert(
    tx: &Transaction,
    device: &str,
    node: &WireNode,
    now: i64,
) -> HubResult<Applied<OpResult>> {
    if let Some(res) = clock_guard(node.id, node.newest_clock(), now) {
        return Ok(Applied::new(res));
    }
    let stored = read_stored(tx, node.id)?;
    let tree = TxTree { tx };
    let m = merge_upsert(node, &stored, &tree, Side::Hub);
    // Weighed BEFORE this op writes anything: the rule asks whether the losing group's
    // clock was ever accepted here, and the log must not yet hold this op's own row.
    let lost_edit = node_lost_edit(tx, node, &stored, m.outcome)?;

    if let Some(write) = &m.write {
        // A row the hub had to change is filed under the RESERVED device id, so
        // `/v1/changes` never filters it out of the pusher's own pull. The pusher
        // already learns from `current` in this very response; the oplog entry is what
        // makes the repair survive a client that crashed before reading it.
        let author = if write == node { device } else { SERVER_DEVICE_ID };
        let seq = append_oplog(
            tx,
            author,
            &write.id.to_string(),
            OP_UPSERT,
            &serde_json::to_string(write)?,
            now,
        )?;
        put_node(tx, write, seq)?;
    }
    Ok(Applied {
        result: OpResult {
            id: node.id,
            outcome: m.outcome,
            reason: m.reason,
            current: m.current,
        },
        wrote: m.write.is_some(),
        lost_edit,
        repaired: m.repaired,
    })
}

/// The lost-edit rule for an upsert (see `Applied`), per clock group.
fn node_lost_edit(
    tx: &Connection,
    node: &WireNode,
    stored: &Stored,
    outcome: Outcome,
) -> HubResult<bool> {
    if outcome == Outcome::Applied {
        return Ok(false);
    }
    let id = node.id.to_string();
    Ok(match stored {
        Stored::Live(s) => {
            (node.updated_at < s.updated_at
                && !node.same_content(s)
                && !seen(tx, &id, OP_UPSERT, "$.updatedAt", node.updated_at)?)
                || (node.structure_updated_at < s.structure_updated_at
                    && !node.same_structure(s)
                    && !seen(tx, &id, OP_UPSERT, "$.structureUpdatedAt", node.structure_updated_at)?)
        }
        // Refused by a tombstone (a resurrect is `Applied`/`Partial` with a write): an
        // edit the hub never saw died with the node — when it is strictly OLDER than the
        // delete. An exact tie (`newest_clock == deleted_at`, refused because a resurrect
        // needs a newer clock) is a tie, and ties are never lost edits; counting it made the
        // daily count depend on which of the two arrived first.
        Stored::Tombstone { deleted_at } => {
            outcome == Outcome::Rejected
                && node.newest_clock() < *deleted_at
                && (!seen(tx, &id, OP_UPSERT, "$.updatedAt", node.updated_at)?
                    || !seen(tx, &id, OP_UPSERT, "$.structureUpdatedAt", node.structure_updated_at)?)
        }
        Stored::Missing => false,
    })
}

fn apply_delete(
    tx: &Transaction,
    device: &str,
    id: Uuid,
    deleted_at: i64,
    now: i64,
) -> HubResult<Applied<OpResult>> {
    if let Some(res) = clock_guard(id, deleted_at, now) {
        return Ok(Applied::new(res));
    }
    let stored = read_stored(tx, id)?;
    let m = merge_delete(deleted_at, &stored, Side::Hub);
    // A delete that lost to a newer edit (a tie never counts), unless this exact delete
    // was accepted here before (a replay).
    let lost_edit = match &stored {
        Stored::Live(s) if m.outcome == Outcome::Rejected => {
            deleted_at < s.newest_clock()
                && !seen(tx, &id.to_string(), OP_DELETE, "$.deletedAt", deleted_at)?
        }
        _ => false,
    };

    if let Some(at) = m.write_tombstone {
        // `cascade` is set exactly when the delete killed a LIVE node; a delete of an id
        // the hub never had writes a tombstone too, but kills nothing.
        let cause = m.cascade.then_some(device);
        let seq = append_oplog_caused(
            tx,
            device,
            &id.to_string(),
            OP_DELETE,
            &tombstone_json(id, at)?,
            now,
            cause,
        )?;
        put_tombstone(tx, id, at, seq)?;

        if m.cascade {
            // The pusher computed its delete set from its own replica, so it cannot know
            // about children another device created under this node. Each cascade
            // tombstone is its own oplog entry under `"server"` — which is exactly what
            // makes it reach the pusher, whose own ops its pull filters out (T3).
            //
            // Each child is WEIGHED, not simply asserted dead. A cascade stamps the
            // PARENT's `deletedAt` onto clocks it never compared against, so a child
            // edited after the delete was made would be tombstoned here and then REFUSED
            // by every client's own merge — leaving it dead on the hub and alive on the
            // devices, parented to a node that no longer exists, invisible in the outline
            // and irrecoverable. A child that outlives the delete is re-rooted instead, so
            // no live node is ever left under a tombstone.
            for child in live_descendants(tx, id)? {
                let stored = read_stored(tx, child)?;
                let decision = merge_delete(at, &stored, Side::Hub);
                if decision.write_tombstone.is_some() {
                    // Filed under "server" so it reaches the pusher's pull; CAUSED by the
                    // pusher, so its tripwire counts it.
                    let seq = append_oplog_caused(
                        tx,
                        SERVER_DEVICE_ID,
                        &child.to_string(),
                        OP_DELETE,
                        &tombstone_json(child, at)?,
                        now,
                        Some(device),
                    )?;
                    put_tombstone(tx, child, at, seq)?;
                } else if let Stored::Live(live) = stored {
                    let mut rescued = (*live).clone();
                    rescued.parent = None;
                    rescued.position = TxTree { tx }.max_root_position().map_or(0, |m| m + GAP);
                    // The clock has to MOVE, or the rescue loses to the very replica it is
                    // correcting: every device still holds this child under the dead
                    // parent at exactly the clock the payload would carry.
                    rescued.structure_updated_at = at.max(rescued.structure_updated_at) + 1;
                    let seq = append_oplog(
                        tx,
                        SERVER_DEVICE_ID,
                        &child.to_string(),
                        OP_UPSERT,
                        &serde_json::to_string(&rescued)?,
                        now,
                    )?;
                    put_node(tx, &rescued, seq)?;
                }
            }
        }
    }
    Ok(Applied {
        result: OpResult {
            id,
            outcome: m.outcome,
            reason: m.reason,
            current: m.current,
        },
        wrote: m.write_tombstone.is_some(),
        lost_edit,
        repaired: false,
    })
}

/// A clock far enough in the future to be a broken device clock rather than drift is
/// refused PER OP — the rest of the batch still applies (T10). No clamping: silently
/// rewriting the value would leave the client and the hub disagreeing about what was
/// stored, with nothing in the response to say so.
fn clock_guard(id: Uuid, clock: i64, now: i64) -> Option<OpResult> {
    if is_clock_absurd(clock, now) {
        tracing::warn!(
            node = %id,
            skew_ms = clock - now,
            "rejecting op: clock more than {}h in the future",
            MAX_FUTURE_SKEW_MS / 3_600_000
        );
        return Some(OpResult {
            id,
            outcome: Outcome::Rejected,
            reason: Some(Reason::ClockSkew),
            current: None,
        });
    }
    if clock > now + WARN_SKEW_MS {
        tracing::warn!(node = %id, skew_ms = clock - now, "op clock is ahead of the hub");
    }
    None
}

// MARK: - Row access

fn read_stored(tx: &Transaction, id: Uuid) -> HubResult<Stored> {
    let row: Option<(i64, Option<i64>, String)> = tx
        .query_row(
            "SELECT deleted, deleted_at, payload FROM nodes WHERE id = ?1",
            params![id.to_string()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(match row {
        None => Stored::Missing,
        Some((1, deleted_at, _)) => Stored::Tombstone {
            deleted_at: deleted_at.unwrap_or(0),
        },
        Some((_, _, payload)) => Stored::live(serde_json::from_str(&payload)?),
    })
}

fn put_node(tx: &Transaction, n: &WireNode, seq: i64) -> HubResult<()> {
    tx.execute(
        "INSERT INTO nodes (id, parent, position, deleted, deleted_at, content_at, structure_at, server_seq, payload)
         VALUES (?1, ?2, ?3, 0, NULL, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
           parent=excluded.parent, position=excluded.position, deleted=0, deleted_at=NULL,
           content_at=excluded.content_at, structure_at=excluded.structure_at,
           server_seq=excluded.server_seq, payload=excluded.payload",
        params![
            n.id.to_string(),
            n.parent.map(|p| p.to_string()),
            n.position,
            n.updated_at,
            n.structure_updated_at,
            seq,
            serde_json::to_string(n)?
        ],
    )?;
    Ok(())
}

fn put_tombstone(tx: &Transaction, id: Uuid, deleted_at: i64, seq: i64) -> HubResult<()> {
    // A tombstone keeps whatever the row last carried — its payload and its parent. The
    // merge never reads either, but they are the only record of what died and where it
    // lived, and a delete that arrived before its node ever did gets an empty one.
    // Crucially the CHILDREN's parent column is untouched, which is what lets the
    // cascade below walk a subtree whose root is already dead.
    tx.execute(
        "INSERT INTO nodes (id, parent, position, deleted, deleted_at, content_at, structure_at, server_seq, payload)
         VALUES (?1, NULL, 0, 1, ?2, 0, 0, ?3, '{}')
         ON CONFLICT(id) DO UPDATE SET
           deleted=1, deleted_at=excluded.deleted_at, server_seq=excluded.server_seq",
        params![id.to_string(), deleted_at, seq],
    )?;
    Ok(())
}

/// Every currently-live node under `root`, root excluded. Breadth-first over the
/// materialized `parent` column, cycle-guarded because imported data can be malformed.
/// Takes a plain Connection so the tripwire can weigh cascades before any transaction
/// opens; a `&Transaction` derefs straight into it.
fn live_descendants(tx: &Connection, root: Uuid) -> HubResult<Vec<Uuid>> {
    let mut out = Vec::new();
    let mut seen: HashSet<Uuid> = HashSet::from([root]);
    let mut frontier = vec![root];
    let mut stmt = tx.prepare("SELECT id FROM nodes WHERE parent = ?1 AND deleted = 0")?;
    while let Some(cur) = frontier.pop() {
        let kids: Vec<Uuid> = stmt
            .query_map(params![cur.to_string()], |r| r.get::<_, String>(0))?
            .filter_map(|s| s.ok().and_then(|s| Uuid::parse_str(&s).ok()))
            .collect();
        for k in kids {
            if seen.insert(k) {
                out.push(k);
                frontier.push(k);
            }
        }
    }
    Ok(out)
}

/// `record` is the node's id or the template's, as text — the column is shared.
fn append_oplog(
    tx: &Transaction,
    device: &str,
    record: &str,
    op: &str,
    payload: &str,
    now: i64,
) -> HubResult<i64> {
    append_oplog_caused(tx, device, record, op, payload, now, None)
}

/// `append_oplog` for a row that KILLED a live node: `cause` is the pushing device (see
/// the tripwire).
fn append_oplog_caused(
    tx: &Transaction,
    device: &str,
    record: &str,
    op: &str,
    payload: &str,
    now: i64,
    cause: Option<&str>,
) -> HubResult<i64> {
    tx.execute(
        "INSERT INTO oplog (device_id, node_id, op, payload, server_ts, cause_device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![device, record, op, payload, now, cause],
    )?;
    Ok(tx.last_insert_rowid())
}

fn tombstone_json(id: Uuid, deleted_at: i64) -> HubResult<String> {
    Ok(serde_json::to_string(&TombstoneRef { id, deleted_at })?)
}

/// One oplog row, by record type.
#[derive(Debug, PartialEq)]
pub enum Row {
    Node(WireOp),
    Template(TemplateOp),
}

/// Decode an oplog row by its `op` string. EXPLICIT for every kind: an op string this
/// build does not know is `None` — the caller skips the row with a warning — and is
/// never guessed to be a node. (The v1 reader decoded anything that was not `"delete"`
/// as a node upsert, so a template row would have failed the whole page with a 500, or —
/// had its payload happened to parse — arrived on every device as a phantom node.) A
/// KNOWN kind whose payload does not decode is still an error: that is corruption, and it
/// should be loud.
pub fn decode_row(kind: &str, payload: &str) -> HubResult<Option<Row>> {
    Ok(Some(match kind {
        OP_UPSERT => Row::Node(WireOp::upsert(serde_json::from_str(payload)?)),
        OP_DELETE => {
            let t: TombstoneRef = serde_json::from_str(payload)?;
            Row::Node(WireOp::Delete {
                id: t.id,
                deleted_at: t.deleted_at,
            })
        }
        OP_TEMPLATE_UPSERT => Row::Template(TemplateOp::Upsert {
            template: serde_json::from_str(payload)?,
        }),
        OP_TEMPLATE_DELETE => {
            let t: TemplateTombstone = serde_json::from_str(payload)?;
            Row::Template(TemplateOp::Delete {
                id: t.id,
                deleted_at: t.deleted_at,
            })
        }
        _ => return Ok(None),
    }))
}

fn read_meta(conn: &rusqlite::Connection, key: &str) -> HubResult<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get(0))
        .optional()?)
}

/// Read per answer, not cached: `--mark-restored` writes it to the file.
fn restore_gen(conn: &rusqlite::Connection) -> HubResult<i64> {
    Ok(read_meta(conn, RESTORE_GEN_KEY)?
        .and_then(|v| v.parse().ok())
        .unwrap_or(0))
}

fn latest_seq(conn: &rusqlite::Connection) -> HubResult<i64> {
    Ok(conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM oplog", [], |r| r.get(0))?)
}

/// Tree validation reads through the SAME transaction the push is writing in, so a node
/// repaired earlier in a batch is visible to the next one — two orphans in one push get
/// two different root positions rather than colliding.
struct TxTree<'a, 'b> {
    tx: &'a Transaction<'b>,
}

impl TreeLookup for TxTree<'_, '_> {
    fn state(&self, id: Uuid) -> NodeState {
        let row: Option<(i64, Option<String>)> = self
            .tx
            .query_row(
                "SELECT deleted, parent FROM nodes WHERE id = ?1",
                params![id.to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .unwrap_or(None);
        match row {
            None => NodeState::Missing,
            Some((1, _)) => NodeState::Deleted,
            Some((_, parent)) => NodeState::Live {
                parent: parent.and_then(|p| Uuid::parse_str(&p).ok()),
            },
        }
    }

    fn max_root_position(&self) -> Option<i64> {
        self.tx
            .query_row(
                "SELECT MAX(position) FROM nodes WHERE deleted = 0 AND parent IS NULL",
                [],
                |r| r.get::<_, Option<i64>>(0),
            )
            .unwrap_or(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node_json() -> String {
        serde_json::json!({
            "id": "11111111-1111-4111-8111-111111111111", "parent": null, "position": 0,
            "text": "t", "note": "", "kind": "bulletPoint", "isCompleted": false,
            "isHighlighted": false, "createdAt": 1, "updatedAt": 1, "structureUpdatedAt": 1
        })
        .to_string()
    }

    #[test]
    fn decode_row_is_explicit_for_every_kind() {
        assert!(matches!(decode_row(OP_UPSERT, &node_json()).unwrap(), Some(Row::Node(WireOp::Upsert { .. }))));
        let dead = r#"{"id":"11111111-1111-4111-8111-111111111111","deletedAt":5}"#;
        assert!(matches!(decode_row(OP_DELETE, dead).unwrap(), Some(Row::Node(WireOp::Delete { deleted_at: 5, .. }))));
        let tpl = r#"{"id":"a","name":"A","body":"x","createdAt":1,"updatedAt":2}"#;
        assert!(matches!(decode_row(OP_TEMPLATE_UPSERT, tpl).unwrap(), Some(Row::Template(TemplateOp::Upsert { .. }))));
        let gone = r#"{"id":"a","deletedAt":3}"#;
        assert_eq!(
            decode_row(OP_TEMPLATE_DELETE, gone).unwrap(),
            Some(Row::Template(TemplateOp::Delete { id: "a".into(), deleted_at: 3 }))
        );
        // A string this build does not know is skipped — even when its payload would
        // parse as a node, which is exactly what the v1 fallthrough would have done.
        assert_eq!(decode_row("node_rename", &node_json()).unwrap(), None);
        assert_eq!(decode_row("", &node_json()).unwrap(), None);
        // A KNOWN kind with a payload that does not decode is corruption: loud.
        assert!(decode_row(OP_TEMPLATE_UPSERT, &node_json()).is_err());
        assert!(decode_row(OP_UPSERT, "{}").is_err());
    }

    /// The byte cap ends a page after the row that crosses it, never before the first
    /// row, and `hasMore` is exactly "rows remain past the last one scanned".
    #[test]
    fn a_page_stops_after_the_row_that_crosses_the_byte_cap() {
        let mut hub = Hub::open_memory().unwrap();
        for i in 0..3 {
            let req = PushRequest {
                protocol_version: PROTOCOL_VERSION,
                device_id: "mac".into(),
                ops: vec![],
                template_ops: vec![TemplateOp::Upsert {
                    template: WireTemplate {
                        id: format!("t{i}"),
                        name: "T".into(),
                        body: "x".repeat(promptflow_core::template::MAX_BODY_BYTES),
                        created_at: 1,
                        updated_at: 1,
                    },
                }],
            };
            hub.push(&req, false).unwrap();
        }
        // Three ~256 KB rows fit one 4 MB page whole.
        let page = hub.changes(0, "ipad").unwrap();
        assert_eq!(page.template_ops.len(), 3);
        assert!(!page.has_more);
        assert_eq!(page.latest_seq, 3);

        // A single row larger than the cap still makes a page of its own: a stream of
        // big rows always advances the cursor by at least one.
        hub.conn
            .execute(
                "INSERT INTO oplog (device_id, node_id, op, payload, server_ts)
                 VALUES ('mac', 'big', 'template_upsert', ?1, 0)",
                params![serde_json::to_string(&WireTemplate {
                    id: "big".into(),
                    name: "Big".into(),
                    body: "y".repeat(MAX_PAGE_BYTES + 1),
                    created_at: 1,
                    updated_at: 1,
                })
                .unwrap()],
            )
            .unwrap();
        hub.conn
            .execute(
                "INSERT INTO oplog (device_id, node_id, op, payload, server_ts)
                 VALUES ('mac', 'small', 'template_delete', '{\"id\":\"small\",\"deletedAt\":2}', 0)",
                [],
            )
            .unwrap();
        let page = hub.changes(3, "ipad").unwrap();
        assert_eq!(page.template_ops.len(), 1, "the oversized row alone");
        assert!(page.has_more);
        assert_eq!(page.latest_seq, 4);
        let page = hub.changes(4, "ipad").unwrap();
        assert_eq!(page.template_ops.len(), 1);
        assert!(!page.has_more);
        assert_eq!(page.latest_seq, 5);
    }
}
