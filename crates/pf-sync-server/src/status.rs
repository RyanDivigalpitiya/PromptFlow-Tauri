//! The status surface: a second, tokenless, read-only listener (`GET /health`, `GET
//! /stats`) for FLEET's Server → Status row — contract v1 in the mobile plan, served
//! EXACTLY (`w20_the_status_routes_serve_exactly_contract_v1` pins every key).
//!
//! Phase 14 (live updates) adds keys under contract v1's own rule — keys are only ever added,
//! `stats_version` stays 1 — as the plan's amendment of 2026-11-30 lists them: `live` (the
//! held waits and their outcomes), `delivery` (how long after a push committed an online
//! device's pull handed it over), `process` (the hub's own CPU and memory) and, on each
//! device, `waiting` and `req_pulls` / `req_pushes` / `req_waits`. FLEET draws none of them
//! (D12). No new key ends in `_at` or is named `since`: FLEET's intake reads those as times.
//! The 503 body gains nothing.
//!
//! Counts and timings only, never outline text. Two things make that structural rather
//! than a promise:
//! * `StatusState` holds the database's PATH and the request metrics — nothing else. No
//!   hub, no settings, no credentials: there is nothing here that could serve them.
//! * Every read is a COUNT or a clock: no query in this file selects a stored record's
//!   body (a source scan pins it).
//!
//! Reads never take the hub's mutex: each request opens its own READ-ONLY connection
//! (in a blocking task, under a 2 s timeout, with a 1 s busy timeout) and runs one read
//! transaction, which under WAL neither waits for a push nor holds one up. Opening per
//! request also notices a database that was moved aside.
//!
//! FLEET's two intake rules, held on both routes and pinned by the `golden_*` tests in
//! `tests/scenarios.rs`: every time is `YYYY-MM-DDTHH:MM:SSZ` or null (*Times*, below), and
//! `/stats`'s `database` is ALWAYS an object — on the 503 answer too, its unknowns null.
//!
//! Every query takes a plain `&rusqlite::Connection`, so the scenario tests run them on
//! the in-process hub too (`Hub::with_conn`).

use crate::metrics::{HistRead, Metrics};
use crate::process::Usage;
use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use promptflow_core::model::now_ms;
use rusqlite::types::Value;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// How many days `/stats` reports, oldest first, today last.
pub const DAYS: i64 = 14;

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
    /// The live nodes the device's last HELD PUSH would kill, cascades included — one
    /// request: a client pushes at most 500 ops at a time, so for a larger delete this is the
    /// first push's share (the device's own popover and Settings state its whole queue).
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

/// When the last push that counted as a sync landed; `None` = never — or a stored value
/// that is not an instant (see `stored_instant`), which is unknown and never "1970".
pub fn last_sync_at(conn: &Connection) -> rusqlite::Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![crate::hub::LAST_SYNC_AT_KEY],
            |r| r.get::<_, Value>(0),
        )
        .optional()?
        .and_then(stored_instant))
}

/// Every device that ever spoke, except the hub's own `server` id, most recently active
/// first. A field a device never reported is served as `""` / 0 (never null), and only the
/// two instants may be null ("never", or a stored value that is not an instant).
pub fn devices(conn: &Connection) -> rusqlite::Result<Vec<DeviceStats>> {
    let mut stmt = conn.prepare(
        "SELECT d.device_id,
                COALESCE(d.label, ''), COALESCE(d.model, ''), COALESCE(d.app_version, ''),
                MAX(COALESCE(d.field_set, 0), 0),
                d.last_push_at,
                d.last_pull_at,
                (SELECT COUNT(*) FROM oplog o
                  WHERE o.seq > COALESCE(d.last_pull_seq, 0) AND o.device_id <> d.device_id),
                MAX(COALESCE(d.queued, 0), 0),
                MAX(COALESCE(d.held_deletes, 0), 0)
           FROM devices d
          WHERE d.device_id <> ?1
          ORDER BY MAX(COALESCE(d.last_push_at, 0), COALESCE(d.last_pull_at, 0)) DESC,
                   d.device_id",
    )?;
    let rows = stmt.query_map(params![promptflow_core::wire::SERVER_DEVICE_ID], |r| {
        Ok(DeviceStats {
            id: r.get(0)?,
            label: r.get(1)?,
            model: r.get(2)?,
            app_version: r.get(3)?,
            field_set: r.get(4)?,
            last_push_at: stored_instant(r.get(5)?),
            last_pull_at: stored_instant(r.get(6)?),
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

// MARK: - Times
//
// Every time either route serves is formatted by `civil_utc` — through `iso_utc` for the
// hub's own clock, through `stored_instant` for a stored value; none by SQLite — so they
// cannot disagree, and each is `YYYY-MM-DDTHH:MM:SSZ` or null, never anything else (FLEET's intake: `YYYY-MM-DDTHH:MM:SS[.fff]` then `Z` or `±HH:MM`). `days[].date`
// is a DATE, `YYYY-MM-DD`, from SQLite's `date()` over the hub's own clock.

/// The first and last instants served: 0001-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z.
/// Past 9999 a year would need a fifth digit. The floor is year 0001, not 0000, although
/// four digits could write 0000: FLEET's intake parses every time with Python's `datetime`,
/// which has no year 0, and one time it cannot parse blanks the WHOLE `/stats` card.
pub const ISO_MIN_MS: i64 = -62_135_596_800_000;
pub const ISO_MAX_MS: i64 = 253_402_300_799_999;

/// A STORED instant (ms since the epoch, as the hub writes it) in the contract's format,
/// or `None` — served as null, "unknown" — when the stored value is not one: NULL, text
/// that is not a whole number (`meta.value` is TEXT), a REAL, a blob, or a number no
/// four-digit year can write. Never "1970-01-01T00:00:00Z" for garbage: SQLite's
/// `CAST('garbage' AS INTEGER)` is 0, which is how the old `strftime` read served it.
/// A stored 0 IS the epoch, and is served as such.
pub fn stored_instant(v: Value) -> Option<String> {
    let ms = match v {
        Value::Integer(n) => n,
        Value::Text(t) => t.parse::<i64>().ok()?,
        Value::Null | Value::Real(_) | Value::Blob(_) => return None,
    };
    (ISO_MIN_MS..=ISO_MAX_MS).contains(&ms).then(|| civil_utc(ms))
}

/// `ms` since the epoch as the contract's UTC time: `YYYY-MM-DDTHH:MM:SSZ`, whole seconds
/// (FLEET's ISO check and jq's `fromdateiso8601` both refuse fractions). For the hub's own
/// clock (`computed_at`, `started_at`, `requests.since`), which the contract never makes
/// null: a clock outside years 0001–9999 is clamped to the nearer end rather than written
/// with a sign or a fifth digit (`now_ms` already reads a clock before 1970 as 0).
pub fn iso_utc(ms: i64) -> String {
    civil_utc(ms.clamp(ISO_MIN_MS, ISO_MAX_MS))
}

/// Civil-from-days, so it needs no date crate; pinned against SQLite's own `strftime`.
/// Only ever called inside `ISO_MIN_MS..=ISO_MAX_MS`.
fn civil_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

// MARK: - The listener

/// Everything the status listener holds: where the database is, and the request metrics.
#[derive(Clone)]
pub struct StatusState {
    pub db_path: PathBuf,
    pub metrics: Arc<Metrics>,
}

/// `GET /health` and `GET /stats` (HEAD comes free; any other method is 405), 404 for
/// anything else, `Cache-Control: no-store` on every answer.
pub fn router(state: StatusState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/stats", get(stats))
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(axum::middleware::from_fn(guard))
        .with_state(state)
}

/// A belt: this listener is never routed by the tunnel, but if a wrongly set-up ingress
/// ever sent Cloudflare's traffic here, a request carrying its headers gets nothing.
async fn guard(req: Request, next: Next) -> Response {
    let h = req.headers();
    let mut res = if h.contains_key("cf-ray") || h.contains_key("cf-access-jwt-assertion") {
        StatusCode::NOT_FOUND.into_response()
    } else {
        next.run(req).await
    };
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

/// Run `f` in ONE read transaction on a fresh READ-ONLY connection, off the async
/// threads, and give up after 2 s. Never the hub's connection, never its mutex.
async fn read_db<T, F>(path: PathBuf, f: F) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
{
    let task = tokio::task::spawn_blocking(move || -> rusqlite::Result<T> {
        let mut conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(Duration::from_secs(1))?;
        let tx = conn.transaction()?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    });
    match tokio::time::timeout(Duration::from_secs(2), task).await {
        Ok(Ok(Ok(v))) => Some(v),
        Ok(Ok(Err(e))) => {
            tracing::warn!("status surface: cannot read the database: {e}");
            None
        }
        Ok(Err(e)) => {
            tracing::warn!("status surface: the read task failed: {e}");
            None
        }
        Err(_) => {
            tracing::warn!("status surface: the read took longer than 2 s");
            None
        }
    }
}

const UNREADABLE: &str = "cannot read the database";
const NO_IDENTITY: &str = "no hub identity — a pre-identity database; reset it";

/// `/health` — contract v1, exactly these keys.
#[derive(Debug, Serialize)]
pub struct Health {
    pub service: &'static str,
    pub database: &'static str,
    pub database_error: Option<String>,
    pub apps: &'static str,
    pub apps_newer: Vec<AppNewer>,
    pub version: &'static str,
    pub protocol: u32,
    pub field_set: u32,
    pub started_at: String,
}

/// `/health` from what was read (`None` = the database could not be read). Precedence of
/// the one `database_error` phrase: unreadable, then no identity, then the last failure a
/// data route met.
pub fn health_of(read: Option<(bool, Vec<AppNewer>)>, metrics: &Metrics) -> Health {
    let (database_error, apps_newer) = match read {
        None => (Some(UNREADABLE.to_string()), Vec::new()),
        Some((false, newer)) => (Some(NO_IDENTITY.to_string()), newer),
        Some((true, newer)) => (metrics.last_db_error(), newer),
    };
    Health {
        service: "ok",
        database: if database_error.is_some() { "error" } else { "ok" },
        database_error,
        apps: if apps_newer.is_empty() { "ok" } else { "newer" },
        apps_newer,
        version: env!("CARGO_PKG_VERSION"),
        protocol: promptflow_core::wire::PROTOCOL_VERSION,
        field_set: promptflow_core::wire::FIELD_SET,
        started_at: iso_utc(metrics.started_at_ms),
    }
}

async fn health(State(s): State<StatusState>) -> Response {
    let now = now_ms();
    let read = read_db(s.db_path.clone(), move |c| Ok((has_identity(c)?, apps_newer(c, now)?))).await;
    Json(health_of(read, &s.metrics)).into_response()
}

/// One device on `/stats`: what the database holds (`DeviceStats`, contract v1's keys), and
/// what this process counted since it started (Phase 14) — whether it holds a live wait now,
/// and its requests by kind. A device the process has not heard from reads `false` and 0s.
#[derive(Debug, Serialize)]
pub struct DeviceEntry {
    #[serde(flatten)]
    pub stored: DeviceStats,
    pub waiting: bool,
    pub req_pulls: u64,
    pub req_pushes: u64,
    pub req_waits: u64,
}

/// `/stats`'s `live` (Phase 14): the `/v1/wait` holds since the process started — how many
/// are held now and at most, how each one ended, and the hub's own share of a wake (a push's
/// commit → the woken hold's answer). Buckets are `[ceiling_ms, count]`, non-zero only,
/// cumulative since `requests.since`.
#[derive(Debug, Serialize)]
pub struct LiveBlock {
    /// The longest hold this hub grants (`liveWait`).
    pub wait_max_s: u32,
    pub held_now: u64,
    pub held_peak: u64,
    pub waits: u64,
    pub woken: u64,
    pub immediate: u64,
    pub timed_out: u64,
    pub superseded: u64,
    pub abandoned: u64,
    pub refused: u64,
    pub closed: u64,
    pub wake_median_ms: u64,
    pub wake_p99_ms: u64,
    pub wake_buckets: Vec<[u64; 2]>,
}

/// `/stats`'s `delivery` (Phase 14, design-p14 §4.3.2): ms from the hub's commit of a push to
/// the pull that handed it to a device whose previous pull was within the last 60 s and before
/// that commit — every batch, and those a pull made within 10 s of a wake delivered
/// (`woken_*`). `clamped` counts the observations a clock step made negative, recorded as 0.
#[derive(Debug, Serialize)]
pub struct DeliveryBlock {
    pub batches: u64,
    pub median_ms: u64,
    pub p99_ms: u64,
    pub buckets: Vec<[u64; 2]>,
    pub woken_batches: u64,
    pub woken_median_ms: u64,
    pub woken_p99_ms: u64,
    pub woken_buckets: Vec<[u64; 2]>,
    pub clamped: u64,
}

/// `/stats`'s `requests`.
#[derive(Debug, Serialize)]
pub struct Requests {
    pub since: String,
    pub count: u64,
    pub pushes: u64,
    pub pulls: u64,
    pub median_ms: u64,
    pub p99_ms: u64,
    pub errors_5xx: u64,
    pub auth_refused: u64,
    /// `/v1/wait` holds open now (Phase 14, live updates).
    pub live_connections: u64,
}

/// `/stats` — contract v1, exactly these keys.
#[derive(Debug, Serialize)]
pub struct Stats {
    pub service: &'static str,
    pub stats_version: u32,
    pub computed_at: String,
    /// A struct, not an `Option`: on the 200 path it is an object of four integers, by
    /// type (the 503 answer's is `DatabaseUnread`).
    pub database: DatabaseStats,
    pub last_sync_at: Option<String>,
    pub totals: Totals,
    pub days: Vec<Day>,
    pub devices: Vec<DeviceEntry>,
    pub requests: Requests,
    pub integrity: Integrity,
    pub live: LiveBlock,
    pub delivery: DeliveryBlock,
    pub process: Usage,
}

/// Everything `/stats` reads from the database, from ONE read transaction.
pub fn read_stats(
    c: &Connection,
    now: i64,
) -> rusqlite::Result<(DatabaseStats, Option<String>, Vec<Day>, Vec<DeviceStats>, Integrity)> {
    Ok((database(c)?, last_sync_at(c)?, days(c, now)?, devices(c)?, integrity(c)?))
}

/// `/stats` from what was read, this process's metrics, and its usage (`process::usage`).
pub fn stats_of(
    read: (DatabaseStats, Option<String>, Vec<Day>, Vec<DeviceStats>, Integrity),
    now: i64,
    metrics: &Metrics,
    process: Usage,
) -> Stats {
    let (database, last_sync_at, days, devices, integrity) = read;
    let c = metrics.counts();
    // ONE reading of the live figures, so `requests.live_connections` and `live.held_now`
    // agree on one body.
    let l = metrics.live.counts();
    let wake = metrics.live.wake.read();
    let delivery = metrics.delivery.read();
    let holding = metrics.live.holding_devices();
    let per_device = metrics.device_requests();
    let devices = devices
        .into_iter()
        .map(|stored| {
            let r = per_device.get(&stored.id).copied().unwrap_or_default();
            DeviceEntry {
                waiting: holding.contains(&stored.id),
                req_pulls: r.pulls,
                req_pushes: r.pushes,
                req_waits: r.waits,
                stored,
            }
        })
        .collect();
    let HistRead { count: batches, median_ms, p99_ms, buckets } = delivery.all;
    let woken = delivery.woken;
    Stats {
        service: "promptflow-sync",
        stats_version: 1,
        computed_at: iso_utc(now),
        database,
        last_sync_at,
        totals: totals(&days),
        days,
        devices,
        requests: Requests {
            since: iso_utc(metrics.started_at_ms),
            count: c.count,
            pushes: c.pushes,
            pulls: c.pulls,
            median_ms: c.median_ms,
            p99_ms: c.p99_ms,
            errors_5xx: c.errors_5xx,
            auth_refused: c.auth_refused,
            live_connections: l.held_now,
        },
        integrity,
        live: LiveBlock {
            wait_max_s: crate::live::WAIT_MAX_SECS,
            held_now: l.held_now,
            held_peak: l.held_peak,
            waits: l.waits,
            woken: l.woken,
            immediate: l.immediate,
            timed_out: l.timed_out,
            superseded: l.superseded,
            abandoned: l.abandoned,
            refused: l.refused,
            closed: l.closed,
            wake_median_ms: wake.median_ms,
            wake_p99_ms: wake.p99_ms,
            wake_buckets: wake.buckets,
        },
        delivery: DeliveryBlock {
            batches,
            median_ms,
            p99_ms,
            buckets,
            woken_batches: woken.count,
            woken_median_ms: woken.median_ms,
            woken_p99_ms: woken.p99_ms,
            woken_buckets: woken.buckets,
            clamped: delivery.clamped,
        },
        process,
    }
}

/// `/stats`'s `database` when the database could not be read: contract v1's four keys,
/// each null where it is unknown — never 0, which FLEET would draw as an empty hub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DatabaseUnread {
    /// The database file's length on disk, when it can be stat'ed (SQLite refusing a file
    /// does not make its size unknown); null when there is no file at the path. On the
    /// 200 path `bytes` is SQLite's page count × page size, which is the file's length
    /// once the WAL is checkpointed.
    pub bytes: Option<i64>,
    pub live_nodes: Option<i64>,
    pub tombstones: Option<i64>,
    pub templates: Option<i64>,
}

/// `/stats` when the database could not be read, answered with 503: the envelope, a
/// `database` that is ALWAYS an object (FLEET's intake: never null, never absent) holding
/// only what is still known, and the fixed `error` phrase. No other figure: a `days` or
/// `last_sync_at` would read as "nothing happened", which is not what is known — and none
/// of Phase 14's blocks either (`live`, `delivery`, `process`): this body is exactly
/// contract v1's five keys.
#[derive(Debug, Serialize)]
pub struct StatsUnavailable {
    pub service: &'static str,
    pub stats_version: u32,
    pub computed_at: String,
    pub database: DatabaseUnread,
    pub error: &'static str,
}

/// The 503 body, from the database file's length (`None` = not stat-able as a file).
pub fn stats_unavailable(bytes: Option<i64>, now: i64) -> StatsUnavailable {
    StatsUnavailable {
        service: "promptflow-sync",
        stats_version: 1,
        computed_at: iso_utc(now),
        database: DatabaseUnread {
            bytes,
            live_nodes: None,
            tombstones: None,
            templates: None,
        },
        error: UNREADABLE,
    }
}

/// The length of the file at `path` — a regular file only (a directory's size is no
/// database's) — off the async threads, and given up after 1 s (a stat that hangs is a
/// disk that hangs: the size is then unknown too). The main file only, never its `-wal`:
/// before a checkpoint this is less than the 200 path's page count × page size.
async fn file_bytes(path: PathBuf) -> Option<i64> {
    let task = tokio::task::spawn_blocking(move || {
        std::fs::metadata(&path)
            .ok()
            .filter(|m| m.is_file())
            .and_then(|m| i64::try_from(m.len()).ok())
    });
    match tokio::time::timeout(Duration::from_secs(1), task).await {
        Ok(Ok(bytes)) => bytes,
        _ => None,
    }
}

async fn stats(State(s): State<StatusState>) -> Response {
    let now = now_ms();
    match read_db(s.db_path.clone(), move |c| read_stats(c, now)).await {
        Some(read) => Json(stats_of(read, now, &s.metrics, crate::process::usage())).into_response(),
        // Unknown, not zero: FLEET draws `—` rather than a chart of nothing.
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(stats_unavailable(file_bytes(s.db_path.clone()).await, now)),
        )
            .into_response(),
    }
}

/// Serve the status surface on `addr` for as long as the process lives. Never exits the
/// process and never holds up the sync listener (`run` spawns this only AFTER the sync
/// port is bound, and never awaits it): if the address does not exist yet (Tailscale still
/// coming up at boot: EADDRNOTAVAIL) or is taken (EADDRINUSE), it retries — 1 s, doubling
/// to 30 s — with one WARN per distinct error and a reminder at most every 10 minutes.
/// Its log line deliberately does not say "listening on": that phrase is the SYNC
/// listener's, and the test harnesses wait for it.
pub async fn serve_forever(addr: SocketAddr, state: StatusState) {
    serve_with_backoff(addr, state, Duration::from_secs(1), Duration::from_secs(30)).await
}

pub async fn serve_with_backoff(
    addr: SocketAddr,
    state: StatusState,
    first: Duration,
    cap: Duration,
) {
    const REMIND: Duration = Duration::from_secs(600);
    let mut backoff = first;
    let mut last: Option<(String, std::time::Instant)> = None;
    loop {
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                tracing::info!("status surface bound to {addr}");
                backoff = first;
                last = None;
                if let Err(e) = axum::serve(listener, router(state.clone())).await {
                    tracing::warn!("status surface on {addr} stopped: {e} — binding again");
                }
            }
            Err(e) => {
                let msg = e.to_string();
                let say = match &last {
                    Some((m, at)) => *m != msg || at.elapsed() >= REMIND,
                    None => true,
                };
                if say {
                    tracing::warn!(
                        "status surface cannot bind {addr} yet ({msg}); retrying — sync is unaffected"
                    );
                    last = Some((msg, std::time::Instant::now()));
                }
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(cap);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The hand-rolled date maths agrees with SQLite's `strftime` across leap years, a
    /// century, the epoch and both ends of the four-digit years. (SQLite truncates a
    /// negative `ms / 1000` toward zero, so it is handed whole seconds: -1 ms is
    /// 1969-12-31T23:59:59.999, which `iso_utc` floors to :59, as it must.)
    #[test]
    fn iso_utc_agrees_with_sqlite() {
        let c = Connection::open_in_memory().unwrap();
        for ms in [
            0i64,
            999,
            1_000,
            951_782_400_000,   // 2000-02-29
            1_709_208_000_123, // 2024-02-29T12:00:00.123
            1_762_890_716_000, // 2025-11-11
            4_102_444_799_999, // 2099-12-31T23:59:59.999
            -1,                // a clock before 1970 still formats
            ISO_MIN_MS,        // 0001-01-01T00:00:00Z
            ISO_MAX_MS,        // 9999-12-31T23:59:59Z
        ] {
            let sqlite: String = c
                .query_row(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%SZ', ?1 / 1000, 'unixepoch')",
                    [ms.div_euclid(1000) * 1000],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(iso_utc(ms), sqlite, "{ms}");
            assert_eq!(stored_instant(Value::Integer(ms)).as_deref(), Some(sqlite.as_str()), "{ms}");
        }
        assert_eq!(iso_utc(ISO_MIN_MS), "0001-01-01T00:00:00Z");
        assert_eq!(iso_utc(ISO_MAX_MS), "9999-12-31T23:59:59Z");
    }

    /// Past either end of the four-digit years the old maths wrote `-001-12-31T…`,
    /// `10000-01-01T…` or `292278994-…` (and SQLite's `strftime` wrote `-249-10-15T…` below
    /// year 0 and NULL above 9999): the hub's own clock is clamped, a stored value is
    /// unknown.
    #[test]
    fn a_time_past_the_four_digit_years_is_clamped_or_unknown() {
        for (ms, clamped) in [
            (ISO_MIN_MS - 1, "0001-01-01T00:00:00Z"),
            (-62_150_000_000_000, "0001-01-01T00:00:00Z"), // year 0000: writable, but FLEET refuses it
            (-70_000_000_000_000, "0001-01-01T00:00:00Z"),
            (i64::MIN, "0001-01-01T00:00:00Z"),
            (ISO_MAX_MS + 1, "9999-12-31T23:59:59Z"),
            (1_000_000_000_000_000, "9999-12-31T23:59:59Z"),
            (i64::MAX, "9999-12-31T23:59:59Z"),
        ] {
            assert_eq!(iso_utc(ms), clamped, "{ms}");
            assert_eq!(stored_instant(Value::Integer(ms)), None, "{ms}");
        }
    }

    /// A stored value that is not a whole number of ms is unknown (null), never the epoch;
    /// a stored 0 IS the epoch.
    #[test]
    fn a_stored_value_that_is_not_an_instant_is_unknown_never_1970() {
        for v in [
            Value::Null,
            Value::Text("garbage".into()),
            Value::Text(String::new()),
            Value::Text("12abc".into()),
            Value::Text(" 1763251200000".into()),
            Value::Text("1.7632e12".into()),
            Value::Text("99999999999999999999".into()),
            Value::Real(1_763_251_200_000.5),
            Value::Blob(vec![0]),
        ] {
            assert_eq!(stored_instant(v.clone()), None, "{v:?}");
        }
        assert_eq!(stored_instant(Value::Text("1763251200000".into())).as_deref(), Some("2025-11-16T00:00:00Z"));
        assert_eq!(stored_instant(Value::Integer(0)).as_deref(), Some("1970-01-01T00:00:00Z"));
        assert_eq!(stored_instant(Value::Text("0".into())).as_deref(), Some("1970-01-01T00:00:00Z"));
    }

    fn hub_with_devices(rows: &[(&str, Option<i64>, Option<i64>, Option<i64>)]) -> crate::hub::Hub {
        let hub = crate::hub::Hub::open_memory().unwrap();
        hub.with_conn(|c| {
            for (id, fs, push, pull) in rows {
                c.execute(
                    "INSERT INTO devices (device_id, field_set, last_push_at, last_pull_at) VALUES (?1, ?2, ?3, ?4)",
                    params![id, fs, push, pull],
                )
                .unwrap();
            }
        });
        hub
    }

    /// An app newer than this hub counts when it was seen — the LATER of its push and
    /// pull — within 30 days: 29 days ago does, 31 does not. Never the hub's own id, and a
    /// device that never reported a label or version is listed with "".
    #[test]
    fn apps_newer_looks_back_30_days_at_the_later_of_push_and_pull() {
        let now = now_ms();
        let day = 24 * 60 * 60 * 1000;
        let newer = Some(promptflow_core::wire::FIELD_SET as i64 + 1);
        let hub = hub_with_devices(&[
            ("ipad-29", newer, Some(now - 40 * day), Some(now - 29 * day)),
            ("ipad-31", newer, Some(now - 31 * day), None),
            ("same", Some(promptflow_core::wire::FIELD_SET as i64), Some(now), None),
            ("server", newer, Some(now), None),
        ]);
        let found = hub.with_conn(|c| apps_newer(c, now).unwrap());
        assert_eq!(
            found,
            vec![AppNewer {
                label: String::new(),
                app_version: String::new(),
                field_set: newer.unwrap()
            }]
        );
        let h = health_of(Some((true, found)), &Metrics::new(now));
        assert_eq!((h.apps, h.database), ("newer", "ok"));
    }

    #[test]
    fn health_names_one_database_problem_in_a_fixed_phrase() {
        let m = Metrics::new(0);
        let h = health_of(None, &m);
        assert_eq!((h.database, h.database_error.as_deref(), h.apps), ("error", Some(UNREADABLE), "ok"));
        let h = health_of(Some((false, vec![])), &m);
        assert_eq!(h.database_error.as_deref(), Some(NO_IDENTITY));
        m.record_db_error("last write failed: DiskFull".into());
        let h = health_of(Some((true, vec![])), &m);
        assert_eq!(h.database_error.as_deref(), Some("last write failed: DiskFull"));
        m.clear_db_error();
        let h = health_of(Some((true, vec![])), &m);
        assert_eq!((h.database, h.database_error), ("ok", None));
        assert_eq!((h.version, h.field_set), (env!("CARGO_PKG_VERSION"), promptflow_core::wire::FIELD_SET));
    }

    /// The privacy rule, at the source: nothing in the serving code names a stored record's
    /// body, the hub's settings, or a credential. (The test module is excluded — it has to
    /// name them to look for them.)
    #[test]
    fn the_status_source_never_names_a_body_the_config_or_a_secret() {
        let src = include_str!("status.rs");
        let serving = src.split("#[cfg(test)]").next().unwrap();
        for word in ["payload", "Config", "config", "bearer", "access_client", "AppState"] {
            assert!(!serving.contains(word), "status.rs names `{word}`");
        }
    }
}
