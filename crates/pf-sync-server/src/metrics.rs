//! Request metrics for the status surface's `requests` block, the last database error
//! `/health` reports, and Phase 14's figures: the live-update holds' accounting (`live`), the
//! delivery figure (`delivery`) and each device's requests by kind (`devices[].req_*`).
//!
//! Counted by a middleware OUTERMOST on the sync router, so a request the auth layer
//! refuses (401/403) or the body limit rejects (413) is counted too. The status
//! listener's own traffic is never counted: it has a router of its own. Everything here
//! resets when the process restarts (`since`).

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use promptflow_core::wire::SERVER_DEVICE_ID;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// 1 ms buckets up to 1 s, 10 ms up to 10 s, 100 ms up to 120 s, then one overflow bucket.
const FINE: usize = 1000; // 1..=1000 ms
const MEDIUM: usize = 900; // 1010..=10000 ms
const COARSE: usize = 1100; // 10100..=120000 ms
const BUCKETS: usize = FINE + MEDIUM + COARSE + 1;
const OVERFLOW: usize = BUCKETS - 1;

/// The one route kept OUT of `pulls`, `pushes` and the latency histogram (D14.16): a wait is
/// held up to 50 s by design, so one per device per minute against four ~5 ms polls would
/// put `p99_ms` at the hold. It still counts in `count`, `errors_5xx` and `auth_refused`;
/// its own figures are under `live`.
pub const WAIT_ROUTE: &str = "/v1/wait";

pub struct Metrics {
    /// When this process started (ms since the epoch): `/health`'s `started_at` and
    /// `requests.since`.
    pub started_at_ms: i64,
    /// Every request the sync listener answered, whatever the route or the status.
    count: AtomicU64,
    /// Requests to `/v1/push`.
    pushes: AtomicU64,
    /// Requests to `/v1/changes` and `/v1/snapshot`.
    pulls: AtomicU64,
    errors_5xx: AtomicU64,
    /// 401 and 403.
    auth_refused: AtomicU64,
    /// Every answered request's latency but a wait's.
    latency: Hist,
    /// The last database failure on a data route, as a fixed phrase (never a message or a
    /// path); cleared by the next data route that succeeds.
    last_db_error: Mutex<Option<String>>,
    /// The live-update holds (`/v1/wait`, Phase 14): their outcomes, the gauge, and the
    /// map of who holds one — the map the cap is tested and entered under (`live.rs`).
    pub live: LiveStats,
    /// The hub→device leg of an edit's journey (Phase 14, `/stats` `delivery`): how long
    /// after a push committed the pull that handed it to an online device answered.
    pub delivery: DeliveryStats,
    /// Each device's requests by kind since the process started (`/stats`
    /// `devices[].req_*`), from the device id each route names. At most `PER_DEVICE_MAX`
    /// devices; a device beyond that is not counted.
    per_device: Mutex<HashMap<String, DeviceReq>>,
}

/// A latency histogram: 1 ms buckets up to 1 s, 10 ms up to 10 s, 100 ms up to 120 s, then
/// one overflow bucket that reports the slowest observation seen.
pub struct Hist {
    buckets: Vec<AtomicU64>,
    /// The slowest observation seen, for the overflow bucket's report.
    max_ms: AtomicU64,
}

impl Default for Hist {
    fn default() -> Hist {
        Hist {
            buckets: (0..BUCKETS).map(|_| AtomicU64::new(0)).collect(),
            max_ms: AtomicU64::new(0),
        }
    }
}

impl Hist {
    pub fn observe(&self, elapsed: Duration) {
        let us = elapsed.as_micros().min(u64::MAX as u128) as u64;
        self.buckets[bucket_of(us)].fetch_add(1, Relaxed);
        self.max_ms.fetch_max(us.div_ceil(1000), Relaxed);
    }

    /// How many observations it holds.
    pub fn total(&self) -> u64 {
        self.buckets.iter().map(|b| b.load(Relaxed)).sum()
    }

    /// The `p`-th percentile in ms (a bucket's ceiling); 0 before any observation.
    pub fn percentile(&self, p: f64) -> u64 {
        let hist: Vec<u64> = self.buckets.iter().map(|b| b.load(Relaxed)).collect();
        percentile(&hist, p, self.max_ms.load(Relaxed))
    }

    /// The NON-ZERO buckets as `[ceiling_ms, count]`, fastest first, each count cumulative
    /// since the process started — so a reader computes any window's percentiles from the
    /// difference of two samples (the measuring week's per-day figures). The overflow bucket,
    /// when it holds anything, is last and reported at the slowest observation seen (above
    /// 120 000), as the percentiles report it.
    pub fn buckets(&self) -> Vec<[u64; 2]> {
        self.read().buckets
    }

    /// The count, the median, the p99 and the bucket list, all from ONE reading of the
    /// buckets — so on one `/stats` they agree with each other (the count is the buckets'
    /// sum) however many observations land meanwhile.
    pub fn read(&self) -> HistRead {
        let hist: Vec<u64> = self.buckets.iter().map(|b| b.load(Relaxed)).collect();
        let max_ms = self.max_ms.load(Relaxed);
        HistRead {
            count: hist.iter().sum(),
            median_ms: percentile(&hist, 0.5, max_ms),
            p99_ms: percentile(&hist, 0.99, max_ms),
            buckets: hist
                .iter()
                .enumerate()
                .filter(|(_, n)| **n > 0)
                .map(|(i, n)| [ceiling_of(i, max_ms), *n])
                .collect(),
        }
    }
}

/// One reading of a `Hist`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistRead {
    pub count: u64,
    pub median_ms: u64,
    pub p99_ms: u64,
    pub buckets: Vec<[u64; 2]>,
}

/// The delivery figure (design-p14 §4.3.2): for every batch — one push, one `server_ts` — a
/// `/v1/changes` page hands a device that was online (its previous pull within the last
/// 60 s) and that was committed after that previous pull, the pull's instant less the
/// commit's, both the hub's own clock. `woken` holds the same for pulls made within 10 s of a
/// wait answered `changed` to that device: the deliveries a wake caused.
#[derive(Default)]
pub struct DeliveryStats {
    all: Hist,
    woken: Hist,
    /// Observations a clock step made negative (a push stamped after the pull that read it),
    /// recorded as 0.
    clamped: AtomicU64,
}

/// One reading of `DeliveryStats`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryRead {
    pub all: HistRead,
    pub woken: HistRead,
    pub clamped: u64,
}

impl DeliveryStats {
    /// One batch, `age_ms` after its commit; `after_wake` when the pull followed a wake.
    pub fn observe(&self, age_ms: i64, after_wake: bool) {
        let age = if age_ms < 0 {
            self.clamped.fetch_add(1, Relaxed);
            0
        } else {
            age_ms as u64
        };
        let d = Duration::from_millis(age);
        self.all.observe(d);
        if after_wake {
            self.woken.observe(d);
        }
    }

    pub fn read(&self) -> DeliveryRead {
        DeliveryRead {
            all: self.all.read(),
            woken: self.woken.read(),
            clamped: self.clamped.load(Relaxed),
        }
    }
}

/// One device's requests by kind (`/stats` `devices[].req_pulls` / `req_pushes` /
/// `req_waits`): pulls are changes pages and snapshots, as `requests.pulls` counts them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DeviceReq {
    pub pulls: u64,
    pub pushes: u64,
    pub waits: u64,
}

/// Which of a device's counters a request moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Req {
    Pull,
    Push,
    Wait,
}

/// `per_device`'s bound: beyond it a NEW device id is not counted (its requests still are,
/// in `requests`), so a client minting ids cannot grow the map without end.
pub const PER_DEVICE_MAX: usize = 64;

/// The outcomes of `/v1/wait`'s holds since the process started, and who holds one now.
/// Written only by `live.rs` (its `HoldGuard` records exactly one outcome per hold that
/// was entered); read by the status listener.
#[derive(Default)]
pub struct LiveStats {
    /// Holds open now (the status surface's `requests.live_connections`), and the most at
    /// once.
    held_now: AtomicU64,
    held_peak: AtomicU64,
    /// Holds entered (a refused or malformed wait is not one).
    waits: AtomicU64,
    /// Answered `changed` by a commit that landed during the hold.
    woken: AtomicU64,
    /// Answered `changed` at arrival: something was already past the cursor, or the cursor
    /// cannot be served.
    immediate: AtomicU64,
    /// Answered quiet at the hold's deadline — and, beyond the five outcomes, a hold whose
    /// oplog read FAILED (answered 500, so also in `requests.errors_5xx`), counted here so it is
    /// never `abandoned` (its client did not go away). So `/stats`' `timed_out`, and the
    /// `quiet` that `sync-status.sh` and `sync-measure.sh summary` print for it, include failed
    /// reads: read `errors_5xx` beside it.
    timed_out: AtomicU64,
    /// Answered quiet because a newer wait from the same device entered.
    superseded: AtomicU64,
    /// Dropped with no answer recorded: the client went away and hyper dropped the handler.
    abandoned: AtomicU64,
    /// Refused 503 at the cap (`MAX_HELD` devices holding at once).
    refused: AtomicU64,
    /// Answered 503 because the hub is shutting down.
    closed: AtomicU64,
    /// Commit → woken answer.
    pub wake: Hist,
    /// device → (its current hold's ticket, the wake that supersedes it). The cap is tested
    /// and a hold entered under ONE lock of this map.
    pub holding: Mutex<HashMap<String, (u64, Arc<tokio::sync::Notify>)>>,
    /// device → when a wait was last answered `changed` to it (the delivery figure's "after a
    /// wake" split). At most `LAST_WOKEN_MAX` entries; beyond, the oldest is evicted.
    last_woken: Mutex<HashMap<String, tokio::time::Instant>>,
}

/// The live figures at one instant.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LiveCounts {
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
}

/// How a hold that was entered ended — exactly one per hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoldOutcome {
    Woken,
    Immediate,
    TimedOut,
    Superseded,
    Closed,
}

/// `last_woken`'s bound.
pub const LAST_WOKEN_MAX: usize = 64;

impl LiveStats {
    pub fn counts(&self) -> LiveCounts {
        LiveCounts {
            held_now: self.held_now.load(Relaxed),
            held_peak: self.held_peak.load(Relaxed),
            waits: self.waits.load(Relaxed),
            woken: self.woken.load(Relaxed),
            immediate: self.immediate.load(Relaxed),
            timed_out: self.timed_out.load(Relaxed),
            superseded: self.superseded.load(Relaxed),
            abandoned: self.abandoned.load(Relaxed),
            refused: self.refused.load(Relaxed),
            closed: self.closed.load(Relaxed),
        }
    }

    /// Whether `device` holds a wait now.
    pub fn holds(&self, device: &str) -> bool {
        self.holding.lock().unwrap().contains_key(device)
    }

    /// A hold entered: the gauge, its peak and the wait count. Called with `holding` locked.
    pub(crate) fn entered(&self) {
        let now = self.held_now.fetch_add(1, Relaxed) + 1;
        self.held_peak.fetch_max(now, Relaxed);
        self.waits.fetch_add(1, Relaxed);
    }

    /// A hold left (its guard dropped), with the outcome it recorded, if any.
    pub(crate) fn left(&self, outcome: Option<HoldOutcome>) {
        self.held_now.fetch_sub(1, Relaxed);
        let counter = match outcome {
            Some(HoldOutcome::Woken) => &self.woken,
            Some(HoldOutcome::Immediate) => &self.immediate,
            Some(HoldOutcome::TimedOut) => &self.timed_out,
            Some(HoldOutcome::Superseded) => &self.superseded,
            Some(HoldOutcome::Closed) => &self.closed,
            None => &self.abandoned,
        };
        counter.fetch_add(1, Relaxed);
    }

    pub(crate) fn refused(&self) {
        self.refused.fetch_add(1, Relaxed);
    }

    /// A wait was answered `changed` to `device` now.
    pub fn note_woken(&self, device: &str) {
        let mut m = self.last_woken.lock().unwrap();
        if !m.contains_key(device) && m.len() >= LAST_WOKEN_MAX {
            if let Some(oldest) = m.iter().min_by_key(|(_, at)| **at).map(|(d, _)| d.clone()) {
                m.remove(&oldest);
            }
        }
        m.insert(device.to_string(), tokio::time::Instant::now());
    }

    /// When a wait was last answered `changed` to `device`.
    pub fn last_woken(&self, device: &str) -> Option<tokio::time::Instant> {
        self.last_woken.lock().unwrap().get(device).copied()
    }

    /// Whether a wait was answered `changed` to `device` within the last `window`.
    pub fn woken_within(&self, device: &str, window: Duration) -> bool {
        self.last_woken(device).is_some_and(|at| at.elapsed() <= window)
    }

    /// The devices holding a wait now (`/stats` `devices[].waiting`).
    pub fn holding_devices(&self) -> HashSet<String> {
        self.holding.lock().unwrap().keys().cloned().collect()
    }
}

/// What `/stats` serves as `requests`, less `since`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Counts {
    pub count: u64,
    pub pushes: u64,
    pub pulls: u64,
    pub median_ms: u64,
    pub p99_ms: u64,
    pub errors_5xx: u64,
    pub auth_refused: u64,
}

impl Metrics {
    pub fn new(started_at_ms: i64) -> Metrics {
        Metrics {
            started_at_ms,
            count: AtomicU64::new(0),
            pushes: AtomicU64::new(0),
            pulls: AtomicU64::new(0),
            errors_5xx: AtomicU64::new(0),
            auth_refused: AtomicU64::new(0),
            latency: Hist::default(),
            last_db_error: Mutex::new(None),
            live: LiveStats::default(),
            delivery: DeliveryStats::default(),
            per_device: Mutex::new(HashMap::new()),
        }
    }

    /// One request from `device`, by kind. The hub's own `server` id and an empty one are
    /// never counted (no device row shows them), nor a new id once `PER_DEVICE_MAX` are.
    pub fn note_request(&self, device: &str, req: Req) {
        if device.is_empty() || device == SERVER_DEVICE_ID {
            return;
        }
        let mut m = self.per_device.lock().unwrap();
        if !m.contains_key(device) && m.len() >= PER_DEVICE_MAX {
            return;
        }
        let d = m.entry(device.to_string()).or_default();
        match req {
            Req::Pull => d.pulls += 1,
            Req::Push => d.pushes += 1,
            Req::Wait => d.waits += 1,
        }
    }

    /// Every counted device's requests.
    pub fn device_requests(&self) -> HashMap<String, DeviceReq> {
        self.per_device.lock().unwrap().clone()
    }

    /// Record one answered request. A wait (`WAIT_ROUTE`) counts in `count` and, by its
    /// status, in `errors_5xx` / `auth_refused` — never in `pulls`, `pushes` or the latency
    /// histogram (D14.16).
    pub fn observe(&self, path: &str, status: u16, elapsed: Duration) {
        self.count.fetch_add(1, Relaxed);
        match path {
            "/v1/push" => {
                self.pushes.fetch_add(1, Relaxed);
            }
            "/v1/changes" | "/v1/snapshot" => {
                self.pulls.fetch_add(1, Relaxed);
            }
            _ => {}
        }
        if (500..600).contains(&status) {
            self.errors_5xx.fetch_add(1, Relaxed);
        }
        if status == 401 || status == 403 {
            self.auth_refused.fetch_add(1, Relaxed);
        }
        if path != WAIT_ROUTE {
            self.latency.observe(elapsed);
        }
    }

    /// How many answered requests the latency histogram holds (every one but the waits).
    pub fn latency_observations(&self) -> u64 {
        self.latency.total()
    }

    pub fn counts(&self) -> Counts {
        Counts {
            count: self.count.load(Relaxed),
            pushes: self.pushes.load(Relaxed),
            pulls: self.pulls.load(Relaxed),
            median_ms: self.latency.percentile(0.5),
            p99_ms: self.latency.percentile(0.99),
            errors_5xx: self.errors_5xx.load(Relaxed),
            auth_refused: self.auth_refused.load(Relaxed),
        }
    }

    pub fn record_db_error(&self, phrase: String) {
        *self.last_db_error.lock().unwrap() = Some(phrase);
    }

    pub fn clear_db_error(&self) {
        *self.last_db_error.lock().unwrap() = None;
    }

    pub fn last_db_error(&self) -> Option<String> {
        self.last_db_error.lock().unwrap().clone()
    }
}

/// The bucket a latency of `us` microseconds falls in (rounded UP to a whole ms first).
fn bucket_of(us: u64) -> usize {
    let ms = us.div_ceil(1000).max(1);
    if ms <= 1000 {
        (ms - 1) as usize
    } else if ms <= 10_000 {
        FINE - 1 + (ms - 1000).div_ceil(10) as usize
    } else if ms <= 120_000 {
        FINE + MEDIUM - 1 + (ms - 10_000).div_ceil(100) as usize
    } else {
        OVERFLOW
    }
}

/// A bucket's ceiling in whole ms; the overflow bucket reports the slowest request seen.
fn ceiling_of(i: usize, max_ms: u64) -> u64 {
    if i < FINE {
        i as u64 + 1
    } else if i < FINE + MEDIUM {
        1000 + (i - FINE + 1) as u64 * 10
    } else if i < OVERFLOW {
        10_000 + (i - FINE - MEDIUM + 1) as u64 * 100
    } else {
        max_ms.max(120_001)
    }
}

/// The `p`-th percentile, as the ceiling of the bucket holding the ⌈p·n⌉-th observation;
/// 0 when nothing has been observed.
fn percentile(hist: &[u64], p: f64, max_ms: u64) -> u64 {
    let n: u64 = hist.iter().sum();
    if n == 0 {
        return 0;
    }
    let rank = ((p * n as f64).ceil() as u64).clamp(1, n);
    let mut seen = 0;
    for (i, c) in hist.iter().enumerate() {
        seen += c;
        if seen >= rank {
            return ceiling_of(i, max_ms);
        }
    }
    ceiling_of(OVERFLOW, max_ms)
}

/// The measuring middleware — OUTERMOST on the sync router.
pub async fn measure(State(m): State<Arc<Metrics>>, req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let start = std::time::Instant::now();
    let res = next.run(req).await;
    m.observe(&path, res.status().as_u16(), start.elapsed());
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_bucket_ceiling_is_where_its_latencies_round_up_to() {
        // Each tier's edges, in microseconds → the bucket's ceiling in ms.
        for (us, ceiling) in [
            (0, 1),
            (1, 1),
            (1_000, 1),
            (1_001, 2),
            (999_999, 1000),
            (1_000_000, 1000),
            (1_000_001, 1010),
            (1_010_000, 1010),
            (1_010_001, 1020),
            (10_000_000, 10_000),
            (10_000_001, 10_100),
            (120_000_000, 120_000),
        ] {
            assert_eq!(ceiling_of(bucket_of(us), 0), ceiling, "{us} µs");
        }
        assert_eq!(bucket_of(120_000_001), OVERFLOW);
        assert_eq!(ceiling_of(OVERFLOW, 300_000), 300_000, "the slowest request seen");
        // The tiers tile: every bucket index is reachable and ceilings only grow.
        let ceilings: Vec<u64> = (0..OVERFLOW).map(|i| ceiling_of(i, 0)).collect();
        assert!(ceilings.windows(2).all(|w| w[0] < w[1]));
        assert_eq!((ceilings[0], *ceilings.last().unwrap()), (1, 120_000));
    }

    #[test]
    fn the_percentiles_are_bucket_ceilings_and_zero_before_any_request() {
        let m = Metrics::new(0);
        assert_eq!((m.counts().median_ms, m.counts().p99_ms), (0, 0));
        // 98 fast requests (3 ms), one at 250 ms, one at 4.2 s.
        for _ in 0..98 {
            m.observe("/v1/changes", 200, Duration::from_micros(2_400));
        }
        m.observe("/v1/push", 200, Duration::from_millis(250));
        m.observe("/v1/push", 200, Duration::from_millis(4_200));
        let c = m.counts();
        assert_eq!(c.median_ms, 3);
        assert_eq!(c.p99_ms, 250, "the 99th of 100 is the 250 ms one");
        assert_eq!((c.count, c.pushes, c.pulls), (100, 2, 98));
        m.observe("/v1/push", 200, Duration::from_millis(4_200));
        m.observe("/v1/push", 200, Duration::from_millis(4_200));
        assert_eq!(m.counts().p99_ms, 4_200);
    }

    /// D14.16: a wait is held up to 50 s by design, so it never enters `pulls`, `pushes` or
    /// the histogram behind `median_ms` / `p99_ms` — it would put p99 at the hold — while it
    /// still counts as an answered request, and by its status as a refusal or a 5xx.
    #[test]
    fn waits_never_enter_pulls_or_the_histogram() {
        let m = Metrics::new(0);
        for _ in 0..98 {
            m.observe("/v1/changes", 200, Duration::from_micros(2_400));
        }
        m.observe("/v1/push", 200, Duration::from_millis(4));
        let before = m.counts();
        for _ in 0..5 {
            m.observe(WAIT_ROUTE, 200, Duration::from_secs(50));
        }
        m.observe(WAIT_ROUTE, 401, Duration::ZERO);
        m.observe(WAIT_ROUTE, 503, Duration::ZERO);
        let c = m.counts();
        assert_eq!(c.count, before.count + 7, "every wait is an answered request");
        assert_eq!((c.pulls, c.pushes), (before.pulls, before.pushes), "a wait is neither a pull nor a push");
        assert_eq!((c.median_ms, c.p99_ms), (3, 4), "no 50 s hold in the latency figures");
        assert_eq!(m.latency_observations(), 99);
        assert_eq!((c.auth_refused, c.errors_5xx), (1, 1), "by its status, as every route");
    }

    /// The bucket list (`/stats` `wake_buckets`, `buckets`, `woken_buckets`) names only the
    /// buckets holding something, fastest first, at their ceilings; its counts grow from one
    /// reading to the next (cumulative since the start, never reset by a read); the overflow
    /// bucket reports the slowest observation, as the percentiles do; and the count, median
    /// and p99 of one reading are the list's own.
    #[test]
    fn the_bucket_list_is_sparse_and_cumulative() {
        let h = Hist::default();
        assert_eq!(h.buckets(), Vec::<[u64; 2]>::new(), "nothing observed: an empty list, not 3001 zeros");
        assert_eq!(h.read(), HistRead { count: 0, median_ms: 0, p99_ms: 0, buckets: vec![] });
        for _ in 0..3 {
            h.observe(Duration::from_micros(2_400)); // 3 ms
        }
        h.observe(Duration::from_millis(1_234)); // the 1240 ms bucket
        assert_eq!(h.buckets(), vec![[3, 3], [1240, 1]]);
        let first = h.read();
        assert_eq!((first.count, first.median_ms, first.p99_ms), (4, 3, 1240));
        h.observe(Duration::from_micros(2_900)); // 3 ms again
        h.observe(Duration::from_secs(300)); // past 120 s: the overflow bucket
        let second = h.read();
        assert_eq!(second.buckets, vec![[3, 4], [1240, 1], [300_000, 1]], "cumulative: the first reading's counts are still in it");
        assert_eq!(second.count, second.buckets.iter().map(|b| b[1]).sum::<u64>());
        assert_eq!(second.p99_ms, 300_000);
        // A window's figures are the difference of two readings, bucket by bucket.
        let window: Vec<[u64; 2]> = second
            .buckets
            .iter()
            .map(|[c, n]| [*c, n - first.buckets.iter().find(|b| b[0] == *c).map_or(0, |b| b[1])])
            .filter(|b| b[1] > 0)
            .collect();
        assert_eq!(window, vec![[3, 1], [300_000, 1]]);
    }

    /// A delivery whose commit lies after the pull (a clock stepped back between them) is
    /// recorded as 0, never as a negative or a wrapped age, and counted `clamped`; `woken`
    /// gets only what followed a wake.
    #[test]
    fn a_negative_delivery_age_is_clamped_to_zero_and_counted() {
        let d = DeliveryStats::default();
        d.observe(7_300, false);
        d.observe(240, true);
        d.observe(-5_000, true);
        let r = d.read();
        assert_eq!(r.clamped, 1);
        assert_eq!(r.all.buckets, vec![[1, 1], [240, 1], [7_300, 1]]);
        assert_eq!(r.woken.buckets, vec![[1, 1], [240, 1]]);
        assert_eq!((r.all.count, r.woken.count), (3, 2));
    }

    /// Each device's requests by kind; the `server` id and an empty one never; at most
    /// `PER_DEVICE_MAX` devices, beyond which a NEW id is ignored while a known one still
    /// counts.
    #[test]
    fn per_device_requests_are_counted_and_bounded() {
        let m = Metrics::new(0);
        m.note_request("mac", Req::Pull);
        m.note_request("mac", Req::Pull);
        m.note_request("mac", Req::Push);
        m.note_request("ipad", Req::Wait);
        m.note_request("server", Req::Pull);
        m.note_request("", Req::Push);
        let r = m.device_requests();
        assert_eq!(r.len(), 2, "{r:?}");
        assert_eq!(r["mac"], DeviceReq { pulls: 2, pushes: 1, waits: 0 });
        assert_eq!(r["ipad"], DeviceReq { pulls: 0, pushes: 0, waits: 1 });
        for i in 0..100 {
            m.note_request(&format!("minted-{i}"), Req::Pull);
        }
        let r = m.device_requests();
        assert_eq!(r.len(), PER_DEVICE_MAX);
        assert!(!r.contains_key("minted-99"));
        m.note_request("mac", Req::Wait);
        assert_eq!(m.device_requests()["mac"].waits, 1, "a known device still counts at the bound");
    }

    #[test]
    fn refusals_and_server_errors_are_counted() {
        let m = Metrics::new(0);
        m.observe("/v1/health", 401, Duration::ZERO);
        m.observe("/v1/push", 403, Duration::ZERO);
        m.observe("/v1/push", 413, Duration::ZERO);
        m.observe("/v1/changes", 500, Duration::ZERO);
        m.observe("/nowhere", 404, Duration::ZERO);
        let c = m.counts();
        assert_eq!((c.count, c.auth_refused, c.errors_5xx, c.pushes, c.pulls), (5, 2, 1, 2, 1));
    }
}
