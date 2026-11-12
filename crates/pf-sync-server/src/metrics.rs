//! Request metrics for the status surface's `requests` block, and the last database error
//! `/health` reports.
//!
//! Counted by a middleware OUTERMOST on the sync router, so a request the auth layer
//! refuses (401/403) or the body limit rejects (413) is counted too. The status
//! listener's own traffic is never counted: it has a router of its own. Everything here
//! resets when the process restarts (`since`).

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// 1 ms buckets up to 1 s, 10 ms up to 10 s, 100 ms up to 120 s, then one overflow bucket.
const FINE: usize = 1000; // 1..=1000 ms
const MEDIUM: usize = 900; // 1010..=10000 ms
const COARSE: usize = 1100; // 10100..=120000 ms
const BUCKETS: usize = FINE + MEDIUM + COARSE + 1;
const OVERFLOW: usize = BUCKETS - 1;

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
    buckets: Vec<AtomicU64>,
    /// The slowest request seen, for the overflow bucket's report.
    max_ms: AtomicU64,
    /// The last database failure on a data route, as a fixed phrase (never a message or a
    /// path); cleared by the next data route that succeeds.
    last_db_error: Mutex<Option<String>>,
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
            buckets: (0..BUCKETS).map(|_| AtomicU64::new(0)).collect(),
            max_ms: AtomicU64::new(0),
            last_db_error: Mutex::new(None),
        }
    }

    /// Record one answered request.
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
        let us = elapsed.as_micros().min(u64::MAX as u128) as u64;
        self.buckets[bucket_of(us)].fetch_add(1, Relaxed);
        self.max_ms.fetch_max(us.div_ceil(1000), Relaxed);
    }

    pub fn counts(&self) -> Counts {
        let hist: Vec<u64> = self.buckets.iter().map(|b| b.load(Relaxed)).collect();
        let max = self.max_ms.load(Relaxed);
        Counts {
            count: self.count.load(Relaxed),
            pushes: self.pushes.load(Relaxed),
            pulls: self.pulls.load(Relaxed),
            median_ms: percentile(&hist, 0.5, max),
            p99_ms: percentile(&hist, 0.99, max),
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
