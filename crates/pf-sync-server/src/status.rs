//! The status surface's READS — counts and timings only, never outline text.
//!
//! Every query here takes a plain `&rusqlite::Connection`, so the scenario tests run them
//! on the in-process hub (`Hub::with_conn`), and the listener runs them on a read-only
//! connection of its own. Nothing here reads a stored record's body: what is served is
//! counted, never quoted.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

/// How many days `/stats` reports, oldest first, today last.
pub const DAYS: i64 = 14;

/// `strftime` to the contract's time format: extended ISO 8601, whole seconds, `Z`.
const ISO: &str = "%Y-%m-%dT%H:%M:%SZ";

/// One calendar day, in the hub's local time zone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Day {
    pub date: String,
    pub syncs: i64,
    pub conflicts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Totals {
    pub syncs_today: i64,
    pub syncs_14d: i64,
    pub conflicts_14d: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DatabaseStats {
    pub bytes: i64,
    pub live_nodes: i64,
    pub tombstones: i64,
    pub templates: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceStats {
    pub id: String,
    pub label: String,
    pub model: String,
    pub app_version: String,
    pub field_set: i64,
    pub last_push_at: Option<String>,
    pub last_pull_at: Option<String>,
    pub behind: i64,
    pub queued: i64,
    pub held_deletes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Integrity {
    pub orphan_repairs: i64,
    pub refused_clock_skew: i64,
    pub refused_invalid: i64,
}

/// One app newer than this hub (`/health`'s `apps_newer`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AppNewer {
    pub label: String,
    pub app_version: String,
    pub field_set: i64,
}

/// Exactly `DAYS` consecutive calendar days ending today (the hub's local time), oldest
/// first, zero-filled where nothing was counted. Stepping on DATE strings, so a DST change
/// cannot skip or repeat a day.
pub fn days(conn: &Connection, now_ms: i64) -> rusqlite::Result<Vec<Day>> {
    let mut stmt = conn.prepare(
        "WITH RECURSIVE d(n, day) AS (
           SELECT 0, date(?1 / 1000, 'unixepoch', 'localtime')
           UNION ALL SELECT n + 1, date(day, '-1 day') FROM d WHERE n < ?2 - 1)
         SELECT d.day, COALESCE(s.syncs, 0), COALESCE(s.conflicts, 0)
           FROM d LEFT JOIN daily_stats s ON s.day = d.day
          ORDER BY d.day",
    )?;
    let rows = stmt.query_map(params![now_ms, DAYS], |r| {
        Ok(Day {
            date: r.get(0)?,
            syncs: r.get::<_, i64>(1)?.max(0),
            conflicts: r.get::<_, i64>(2)?.max(0),
        })
    })?;
    rows.collect()
}

/// The totals FLEET shows, summed from the very vector it draws — so they always agree.
pub fn totals(days: &[Day]) -> Totals {
    Totals {
        syncs_today: days.last().map_or(0, |d| d.syncs),
        syncs_14d: days.iter().map(|d| d.syncs).sum(),
        conflicts_14d: days.iter().map(|d| d.conflicts).sum(),
    }
}

/// The database's size and what it holds, by count.
pub fn database(conn: &Connection) -> rusqlite::Result<DatabaseStats> {
    let count = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0));
    let page_count = count("PRAGMA page_count")?;
    let page_size = count("PRAGMA page_size")?;
    Ok(DatabaseStats {
        bytes: page_count.saturating_mul(page_size).max(0),
        live_nodes: count("SELECT COUNT(*) FROM nodes WHERE deleted = 0")?,
        tombstones: count("SELECT COUNT(*) FROM nodes WHERE deleted = 1")?,
        templates: count("SELECT COUNT(*) FROM templates WHERE deleted = 0")?,
    })
}

/// When the last push that counted as a sync landed; `None` = never.
pub fn last_sync_at(conn: &Connection) -> rusqlite::Result<Option<String>> {
    Ok(conn
        .query_row(
            &format!(
                "SELECT strftime('{ISO}', CAST(value AS INTEGER) / 1000, 'unixepoch')
                   FROM meta WHERE key = ?1"
            ),
            params![crate::hub::LAST_SYNC_AT_KEY],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

/// Every device that ever spoke, except the hub's own `server` id, most recently active
/// first. A field a device never reported is served as `""` / 0 (never null), and only the
/// two instants may be null ("never").
pub fn devices(conn: &Connection) -> rusqlite::Result<Vec<DeviceStats>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT d.device_id,
                COALESCE(d.label, ''), COALESCE(d.model, ''), COALESCE(d.app_version, ''),
                MAX(COALESCE(d.field_set, 0), 0),
                strftime('{ISO}', d.last_push_at / 1000, 'unixepoch'),
                strftime('{ISO}', d.last_pull_at / 1000, 'unixepoch'),
                (SELECT COUNT(*) FROM oplog o
                  WHERE o.seq > COALESCE(d.last_pull_seq, 0) AND o.device_id <> d.device_id),
                MAX(COALESCE(d.queued, 0), 0),
                MAX(COALESCE(d.held_deletes, 0), 0)
           FROM devices d
          WHERE d.device_id <> ?1
          ORDER BY MAX(COALESCE(d.last_push_at, 0), COALESCE(d.last_pull_at, 0)) DESC,
                   d.device_id"
    ))?;
    let rows = stmt.query_map(params![promptflow_core::wire::SERVER_DEVICE_ID], |r| {
        Ok(DeviceStats {
            id: r.get(0)?,
            label: r.get(1)?,
            model: r.get(2)?,
            app_version: r.get(3)?,
            field_set: r.get(4)?,
            last_push_at: r.get(5)?,
            last_pull_at: r.get(6)?,
            behind: r.get(7)?,
            queued: r.get(8)?,
            held_deletes: r.get(9)?,
        })
    })?;
    rows.collect()
}

/// The all-time integrity counters (see `hub::Tally`).
pub fn integrity(conn: &Connection) -> rusqlite::Result<Integrity> {
    let counter = |key: &str| {
        conn.query_row(
            "SELECT COALESCE((SELECT value FROM counters WHERE key = ?1), 0)",
            params![key],
            |r| r.get::<_, i64>(0),
        )
        .map(|v| v.max(0))
    };
    Ok(Integrity {
        orphan_repairs: counter(crate::hub::ORPHAN_REPAIRS)?,
        refused_clock_skew: counter(crate::hub::REFUSED_CLOCK_SKEW)?,
        refused_invalid: counter(crate::hub::REFUSED_INVALID)?,
    })
}

/// How long a device counts as "in use" for `apps`: one that has not pushed or pulled in
/// this long is not holding anything this hub could drop.
pub const APPS_WINDOW_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// Devices active in the last 30 days (the later of push and pull) that write a NEWER
/// field set than this hub — whose fields this hub would silently drop.
pub fn apps_newer(conn: &Connection, now_ms: i64) -> rusqlite::Result<Vec<AppNewer>> {
    let mut stmt = conn.prepare(
        "SELECT COALESCE(label, ''), COALESCE(app_version, ''), field_set
           FROM devices
          WHERE device_id <> ?1 AND field_set > ?2
            AND MAX(COALESCE(last_push_at, 0), COALESCE(last_pull_at, 0)) >= ?3
          ORDER BY device_id",
    )?;
    let rows = stmt.query_map(
        params![
            promptflow_core::wire::SERVER_DEVICE_ID,
            promptflow_core::wire::FIELD_SET,
            now_ms - APPS_WINDOW_MS
        ],
        |r| {
            Ok(AppNewer {
                label: r.get(0)?,
                app_version: r.get(1)?,
                field_set: r.get(2)?,
            })
        },
    )?;
    rows.collect()
}

/// Whether this database has an identity (`meta.hub_id`); a pre-identity database must be
/// reset before anything can seed or join it.
pub fn has_identity(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM meta WHERE key = 'hub_id')",
        [],
        |r| r.get(0),
    )
}
