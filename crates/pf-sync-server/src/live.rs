//! Live updates (Phase 14, step 14.1): `GET /v1/wait?since=<cursor>&device=<id>&wait=<secs>`
//! holds until a row that is not the waiting device's own lands past its cursor, then answers
//! `{"protocolVersion":1,"changed":true,"latestSeq":N}` — or `changed: false` at its deadline,
//! or when a newer wait from the same device ends it.
//!
//! A DOORBELL, never a data path (D14.1): the answer carries one boolean and one sequence
//! number, and a client's only response to it is to run its ORDINARY cycle sooner, so the pull
//! — with its 410 path, restore generation, hub identity and push gate — stays the one apply
//! path. A wait writes nothing: no `devices` row, no `note_pull`, no device report, so it never
//! moves `behind` or `LAST PULL` on the status surface.
//!
//! How a hold is woken (D14.4): the push handler publishes the oplog's newest sequence on a
//! `watch` AFTER `push_for` has committed and released the hub mutex; a hold SUBSCRIBES before
//! its first check of the oplog, so a commit landing between a client's last pull and that
//! check is never lost; and whenever the sequence moves past what it has checked, it checks
//! again under the hub mutex (`wait_check`, one `EXISTS` on the primary key's range) — so the
//! wake never precedes visibility, and a device is never woken by its own push (D14.5). The
//! hold never holds the mutex across an await, and waiting for it is itself bounded by the
//! hold's deadline, so a hold is timed from ARRIVAL, as Cloudflare's edge times it.
//!
//! One hold per device, `MAX_HELD` devices in all (D14.6): a new wait from a device ends that
//! device's older hold AT ONCE through the old hold's own `Notify` — never a `select!` branch
//! behind an `if` precondition, which tokio evaluates once, when the `select!` starts, so a
//! supersede written that way never fires (measured by two attacks; M14.5b and `w8`'s timing
//! assertion catch it). The cap's test and a hold's entry happen under ONE lock of
//! `Metrics::live.holding`, so two workers cannot both pass it.
//!
//! `close()` (SIGINT, `lib.rs`) ends every hold with a 503 at once and refuses every later
//! one: it is `send_replace`, which STORES the value even with no hold subscribed (`send`
//! stores nothing then), and each hold reads it right after subscribing (D14.8).
//!
//! Nothing here is configurable (D14.0): every knob is a compile-time constant, because the
//! `.prev` v0.2.0 binary's `deny_unknown_fields` would refuse a rollback over a new config key.

use crate::hub::Hub;
use crate::metrics::{HoldOutcome, Metrics};
use rusqlite::Connection;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, Mutex, Notify};
use tokio::time::Instant;

/// `liveWait`: the longest hold this hub grants, in seconds, and the hold's cap (D14.3) —
/// half the strictest figure ever documented for Cloudflare's edge.
pub const WAIT_MAX_SECS: u32 = 50;
/// The plan's Cloudflare Proxy Read Timeout (125 s is documented as of 2026-11-29).
pub const STRICTEST_EDGE_READ_SECS: u32 = 100;
/// Devices holding a wait at once; beyond, a wait from a NEW device is answered 503 (a device
/// that already holds one is never refused: its new hold replaces the old).
pub const MAX_HELD: usize = 32;

/// The oplog's newest commit as the push handler published it. `at` is tokio's clock, so the
/// paused-clock scenarios time the wake exactly.
#[derive(Clone, Copy, Debug)]
pub struct Commit {
    pub seq: i64,
    pub at: Instant,
}

/// The hub's live state: the commit watch, the closing watch and the hold tickets. Every
/// counter, and the map of who holds a wait, lives in `Metrics::live` (the status listener
/// reads only `Metrics`).
pub struct Live {
    commits: watch::Sender<Commit>,
    closing: watch::Sender<bool>,
    tickets: AtomicU64,
    metrics: Arc<Metrics>,
}

impl Live {
    /// `latest_seq` is the database's `MAX(seq)` when the hub starts (`latest_seq` below).
    pub fn new(latest_seq: i64, metrics: Arc<Metrics>) -> Live {
        Live {
            commits: watch::Sender::new(Commit { seq: latest_seq, at: Instant::now() }),
            closing: watch::Sender::new(false),
            tickets: AtomicU64::new(0),
            metrics,
        }
    }

    /// A push committed and the oplog now ends at `seq`. Wakes the holds only when the
    /// sequence GREW: a push that wrote nothing (all refused, an identical re-offer, a 428
    /// hold) appends no row and wakes nobody. `send_if_modified` stores the value even with no
    /// hold subscribed.
    pub fn publish(&self, seq: i64) {
        let at = Instant::now();
        self.commits.send_if_modified(|c| {
            if seq > c.seq {
                *c = Commit { seq, at };
                true
            } else {
                false
            }
        });
    }

    /// The hub is shutting down: end every hold now (503) and refuse every later one.
    pub fn close(&self) {
        self.closing.send_replace(true);
    }

    pub fn metrics(&self) -> &Arc<Metrics> {
        &self.metrics
    }
}

// MARK: - The hub's reads (free functions over its ONE connection, through `Hub::with_conn`
// under the hub mutex; hub.rs is not edited for them)

/// The oplog's newest sequence (0 for an empty log).
pub fn latest_seq(c: &Connection) -> rusqlite::Result<i64> {
    c.query_row("SELECT COALESCE(MAX(seq), 0) FROM oplog", [], |r| r.get(0))
}

/// `(latest, foreign)`: the oplog's newest sequence, and whether a row past `since` is filed
/// under anyone but `device` — exactly `changes_for`'s filter, so the `"server"` rows a
/// device's own push caused (cascades, repairs) DO wake it (D14.5). Read-only, two statements
/// under the caller's mutex (nothing can interleave), the second a range scan of the primary
/// key that stops at the first foreign row.
pub fn wait_check(c: &Connection, since: i64, device: &str) -> rusqlite::Result<(i64, bool)> {
    let latest = latest_seq(c)?;
    let foreign = since < latest
        && c.query_row(
            "SELECT EXISTS(SELECT 1 FROM oplog WHERE seq > ?1 AND device_id <> ?2)",
            rusqlite::params![since, device],
            |r| r.get::<_, bool>(0),
        )?;
    Ok((latest, foreign))
}

// MARK: - The guard

/// One hold's place in `Metrics::live`: entered under one lock of `holding` (the cap's test
/// and the entry together), exactly one outcome recorded through `done`, and on drop the
/// gauge back down, the device's entry removed only if it still names this hold's ticket, and
/// `abandoned` counted when no outcome was recorded — hyper dropped the handler because the
/// client went away.
pub struct HoldGuard {
    metrics: Arc<Metrics>,
    device: String,
    ticket: u64,
    notify: Arc<Notify>,
    outcome: Option<HoldOutcome>,
}

impl HoldGuard {
    /// Enter a hold for `device`, or `None` at the cap (counted `refused`). A device that
    /// already holds one is never refused: its old hold is told to end, through its own
    /// `Notify` — `notify_one` stores a permit when the old hold has not polled yet, so the
    /// wake-up is never lost.
    pub fn enter(live: &Live, device: &str) -> Option<HoldGuard> {
        let metrics = live.metrics.clone();
        let mut holding = metrics.live.holding.lock().unwrap();
        if holding.len() >= MAX_HELD && !holding.contains_key(device) {
            drop(holding);
            metrics.live.refused();
            return None;
        }
        let ticket = live.tickets.fetch_add(1, Relaxed) + 1;
        let notify = Arc::new(Notify::new());
        if let Some((_, old)) = holding.insert(device.to_string(), (ticket, notify.clone())) {
            old.notify_one();
        }
        metrics.live.entered();
        drop(holding);
        Some(HoldGuard {
            metrics,
            device: device.to_string(),
            ticket,
            notify,
            outcome: None,
        })
    }

    /// Record how this hold ended (the first call wins).
    pub fn done(&mut self, outcome: HoldOutcome) {
        self.outcome.get_or_insert(outcome);
    }
}

impl Drop for HoldGuard {
    fn drop(&mut self) {
        {
            let mut holding = self.metrics.live.holding.lock().unwrap();
            if holding.get(&self.device).is_some_and(|(t, _)| *t == self.ticket) {
                holding.remove(&self.device);
            }
        }
        if self.outcome.is_none() {
            tracing::debug!(device = %self.device, "a live wait was abandoned (its client went away)");
        }
        self.metrics.live.left(self.outcome);
    }
}

// MARK: - The hold

/// What one check of the oplog found.
pub enum Check<E> {
    /// `(latest, foreign)`, as `wait_check` answers.
    Read(i64, bool),
    /// The hub mutex was not free before the hold's deadline.
    TimedOut,
    Failed(E),
}

/// How a hold ended, before the guard and the answer.
#[derive(Debug, PartialEq, Eq)]
pub enum Ended<E> {
    /// `changed: true` at arrival, with the log's end.
    Immediate(i64),
    /// `changed: true` after a commit landed during the hold, with the log's end and the
    /// commit's instant.
    Woken(i64, Instant),
    /// `changed: false` at the deadline (or a lock not free before it), with what was checked.
    TimedOut(i64),
    /// `changed: false`: a newer hold from the same device entered.
    Superseded(i64),
    /// 503: the hub is shutting down.
    Closed,
    /// The check's read failed.
    Failed(E),
}

/// The hold's whole algorithm (§4.1.4), generic over its check so a unit test can drive the
/// interleavings that matter. SUBSCRIBE FIRST, then read the closing flag, then check: a
/// commit published while the first check runs is then a change the loop sees at once.
/// No `select!` branch carries an `if` precondition (see the module doc).
pub async fn hold_core<E, F, Fut>(
    commits: &watch::Sender<Commit>,
    closing: &watch::Sender<bool>,
    notify: &Notify,
    deadline: Instant,
    since: i64,
    mut check: F,
) -> Ended<E>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Check<E>>,
{
    let mut commits_rx = commits.subscribe();
    let mut closing_rx = closing.subscribe();
    if *closing_rx.borrow_and_update() {
        return Ended::Closed;
    }
    let mut checked = commits_rx.borrow_and_update().seq;
    match check().await {
        Check::TimedOut => return Ended::TimedOut(checked),
        Check::Failed(e) => return Ended::Failed(e),
        Check::Read(latest, foreign) => {
            // A cursor below zero or past the log's end cannot be served: the client's pull
            // meets the 410 or the new identity, so ring at once.
            if since < 0 || since > latest || foreign {
                return Ended::Immediate(latest);
            }
            checked = checked.max(latest);
        }
    }
    loop {
        tokio::select! {
            biased;
            _ = closing_rx.changed() => return Ended::Closed,
            _ = notify.notified() => return Ended::Superseded(checked),
            r = commits_rx.changed() => {
                if r.is_err() {
                    return Ended::Closed;
                }
                let c = *commits_rx.borrow_and_update();
                if c.seq > checked {
                    match check().await {
                        Check::TimedOut => return Ended::TimedOut(checked),
                        Check::Failed(e) => return Ended::Failed(e),
                        Check::Read(latest, foreign) => {
                            checked = latest.max(c.seq);
                            if foreign {
                                return Ended::Woken(latest, c.at);
                            }
                        }
                    }
                }
            }
            _ = tokio::time::sleep_until(deadline) => return Ended::TimedOut(checked),
        }
    }
}

/// What `GET /v1/wait` answers (`api.rs` turns it into a response).
#[derive(Debug)]
pub enum Held {
    /// 200: `changed`, `latestSeq`.
    Answer { changed: bool, latest_seq: i64 },
    /// 503 "too many live waits".
    Refused,
    /// 503 "the hub is restarting".
    Closing,
    /// 500, answered as `/v1/health` answers its errors — never through the data routes'
    /// answer, so a wait never records or clears `/health`'s database phrase.
    Failed(rusqlite::Error),
}

/// One wait, from arrival to answer: the clamp, the deadline (timed from ARRIVAL), the
/// guard, the hold, and the outcome recorded. `device` has been validated by the caller.
pub async fn hold(live: &Live, hub: &Mutex<Hub>, since: i64, device: &str, wait: Option<u32>) -> Held {
    let secs = wait.unwrap_or(WAIT_MAX_SECS).clamp(1, WAIT_MAX_SECS);
    let deadline = Instant::now() + Duration::from_secs(u64::from(secs));
    let Some(mut guard) = HoldGuard::enter(live, device) else {
        return Held::Refused;
    };
    let notify = guard.notify.clone();
    let check = || async move {
        match tokio::time::timeout_at(deadline, hub.lock()).await {
            Err(_) => Check::TimedOut,
            Ok(h) => match h.with_conn(|c| wait_check(c, since, device)) {
                Ok((latest, foreign)) => Check::Read(latest, foreign),
                Err(e) => Check::Failed(e),
            },
        }
    };
    let ended = hold_core(&live.commits, &live.closing, &notify, deadline, since, check).await;
    let live_stats = &live.metrics.live;
    match ended {
        Ended::Immediate(latest) => {
            guard.done(HoldOutcome::Immediate);
            live_stats.note_woken(device);
            Held::Answer { changed: true, latest_seq: latest }
        }
        Ended::Woken(latest, at) => {
            live_stats.wake.observe(at.elapsed());
            guard.done(HoldOutcome::Woken);
            live_stats.note_woken(device);
            Held::Answer { changed: true, latest_seq: latest }
        }
        Ended::TimedOut(checked) => {
            guard.done(HoldOutcome::TimedOut);
            Held::Answer { changed: false, latest_seq: checked }
        }
        Ended::Superseded(checked) => {
            guard.done(HoldOutcome::Superseded);
            Held::Answer { changed: false, latest_seq: checked }
        }
        Ended::Closed => {
            guard.done(HoldOutcome::Closed);
            Held::Closing
        }
        // Not an outcome of the five: the read failed. Recorded as timed out, so the hold is
        // never counted abandoned (its client did not go away).
        Ended::Failed(e) => {
            guard.done(HoldOutcome::TimedOut);
            Held::Failed(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The hold must end, by the hub's own deadline, well inside the strictest timeout ever
    /// documented for Cloudflare's edge — a held answer that outlives it is a 524.
    #[test]
    fn the_hold_never_reaches_the_edges_deadline() {
        const { assert!(2 * WAIT_MAX_SECS <= STRICTEST_EDGE_READ_SECS) };
        assert_eq!(WAIT_MAX_SECS, 50);
    }

    fn watches(seq: i64) -> (watch::Sender<Commit>, watch::Sender<bool>) {
        (watch::Sender::new(Commit { seq, at: Instant::now() }), watch::Sender::new(false))
    }

    /// M14.3's check, deterministic: the test's check publishes a commit while it runs and
    /// answers "nothing yet". A hold that subscribed BEFORE the check sees that commit at
    /// once and checks again; one that subscribed after would sleep to its deadline.
    #[tokio::test(start_paused = true)]
    async fn a_push_landing_during_the_first_check_still_wakes_the_hold() {
        let (commits, closing) = watches(10);
        let notify = Notify::new();
        let start = Instant::now();
        let deadline = start + Duration::from_secs(50);
        let mut calls = 0;
        let ended = hold_core::<(), _, _>(&commits, &closing, &notify, deadline, 10, || {
            calls += 1;
            let first = calls == 1;
            if first {
                // A push commits seq 11 (another device's) between the hold's subscription
                // and the end of its first read — which still saw the log end at 10.
                commits.send_replace(Commit { seq: 11, at: Instant::now() });
            }
            async move {
                if first {
                    Check::Read(10, false)
                } else {
                    Check::Read(11, true)
                }
            }
        })
        .await;
        assert_eq!(ended, Ended::Woken(11, start));
        assert_eq!(Instant::now() - start, Duration::ZERO, "woken at once, not at the deadline");
        assert_eq!(calls, 2);
    }

    /// A newer hold from the same device may enter BEFORE the old one first polls its
    /// `Notify` (it is still subscribing, or still in its first check): `notify_one` stores
    /// a permit, so the old hold still ends at once.
    #[tokio::test(start_paused = true)]
    async fn a_supersede_before_the_first_poll_is_not_lost() {
        let (commits, closing) = watches(5);
        let notify = Notify::new();
        notify.notify_one();
        let start = Instant::now();
        let ended =
            hold_core::<(), _, _>(&commits, &closing, &notify, start + Duration::from_secs(50), 5, || async {
                Check::Read(5, false)
            })
            .await;
        assert_eq!(ended, Ended::Superseded(5));
        assert_eq!(Instant::now() - start, Duration::ZERO);
    }

    /// A `close()` that ran before the hold subscribed is still seen: it is stored, and the
    /// hold reads it right after subscribing (a fresh subscriber's `changed()` would wait for
    /// a LATER send).
    #[tokio::test(start_paused = true)]
    async fn a_close_before_the_hold_subscribes_answers_at_once() {
        let live = Live::new(0, Arc::new(Metrics::new(0)));
        live.close();
        let notify = Notify::new();
        let start = Instant::now();
        let ended = hold_core::<(), _, _>(&live.commits, &live.closing, &notify, start + Duration::from_secs(50), 0, || async {
            Check::Read(0, false)
        })
        .await;
        assert_eq!(ended, Ended::Closed);
        assert_eq!(Instant::now() - start, Duration::ZERO);
    }

    /// The cap is tested and a hold entered under ONE lock: 33 devices entering at once from
    /// 33 tasks on a multi-thread runtime — exactly 32 enter and one is refused, every time.
    #[test]
    fn the_cap_is_tested_and_entered_under_one_lock() {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(8).build().unwrap();
        for round in 0..50 {
            let live = Arc::new(Live::new(0, Arc::new(Metrics::new(0))));
            let barrier = Arc::new(tokio::sync::Barrier::new(MAX_HELD + 1));
            let guards = rt.block_on(async {
                let tasks: Vec<_> = (0..=MAX_HELD)
                    .map(|i| {
                        let (live, barrier) = (live.clone(), barrier.clone());
                        tokio::spawn(async move {
                            barrier.wait().await;
                            HoldGuard::enter(&live, &format!("device-{i}"))
                        })
                    })
                    .collect();
                let mut guards = Vec::new();
                for t in tasks {
                    guards.push(t.await.unwrap());
                }
                guards
            });
            let entered = guards.iter().filter(|g| g.is_some()).count();
            let c = live.metrics.live.counts();
            assert_eq!((entered, c.refused, c.held_now), (MAX_HELD, 1, MAX_HELD as u64), "round {round}");
            assert_eq!(live.metrics.live.holding.lock().unwrap().len(), MAX_HELD);
            drop(guards);
            let c = live.metrics.live.counts();
            assert_eq!((c.held_now, c.abandoned), (0, MAX_HELD as u64), "dropped unanswered = abandoned");
            assert!(live.metrics.live.holding.lock().unwrap().is_empty());
        }
    }

    /// A device already holding a wait is never refused at the cap — its new hold replaces
    /// the old, whose `Notify` is rung — and the old guard's drop leaves the new entry alone.
    #[test]
    fn a_device_that_holds_one_is_never_refused_and_the_old_guard_leaves_the_new_entry() {
        let live = Live::new(0, Arc::new(Metrics::new(0)));
        let guards: Vec<_> = (0..MAX_HELD).map(|i| HoldGuard::enter(&live, &format!("d{i}")).unwrap()).collect();
        assert!(HoldGuard::enter(&live, "newcomer").is_none(), "a new device at the cap is refused");
        let mut again = HoldGuard::enter(&live, "d0").expect("a device already holding is never refused");
        again.done(HoldOutcome::TimedOut);
        let mut guards = guards.into_iter();
        let mut old = guards.next().unwrap();
        old.done(HoldOutcome::Superseded);
        drop(old);
        assert!(live.metrics.live.holds("d0"), "the old hold's drop must not remove the new hold's entry");
        drop(again);
        assert!(!live.metrics.live.holds("d0"));
        let c = live.metrics.live.counts();
        assert_eq!((c.waits, c.refused, c.superseded, c.timed_out, c.held_now), (MAX_HELD as u64 + 1, 1, 1, 1, MAX_HELD as u64 - 1));
    }
}
