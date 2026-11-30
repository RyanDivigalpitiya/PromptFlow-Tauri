//! The live-updates controller (Phase 14, design-p14 §4.2.2): WHEN this device may hold a
//! `GET /v1/wait` open on the hub beside its ordinary cycle, and what an answer makes the
//! loop do. Pure, like `pacer.rs`: no thread, no network, no store, no clock of its own —
//! every `Instant` is handed in, and the backoff's jitter comes from a source the caller
//! hands in — so every rule below is a table test, and "it never spins" is a property test
//! over random sequences.
//!
//! The wait is a DOORBELL (D14.1): a `Changed` answer only makes the loop run its ordinary
//! cycle sooner, and nothing a wait returns is ever written anywhere. The controller arms a
//! wait only after a cycle whose last page named `liveWait` (the OFFER), only while the gate
//! is open (the switch on, the app in the foreground, a window visible on the Mac), and at
//! most once per fresh event — a cycle's end, a current answer, a gate opening or a backoff
//! timer. Trouble here is never sync trouble: the controller keeps its OWN failure counter,
//! and its only way out is the line it derives (`shown`), which Settings shows dimly.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// The hold this client asks for — capped by the hub's own `liveWait` (D14.3).
pub const LIVE_WAIT_SECS: u32 = 50;
/// The least it asks: a hub offering a shorter hold is asked this, answers at its own, and
/// its quick answers read as EARLY — so a short-hold hub backs off instead of re-arming
/// every second.
pub const LIVE_MIN_SECS: u32 = 10;
/// The waiter's own per-request timeout is the asked hold plus this.
pub const LIVE_MARGIN: Duration = Duration::from_secs(15);
/// The first backoff, doubling to `BACKOFF_MAX`; each delay × a jitter in [0.5, 1.0].
pub const BACKOFF_FIRST: Duration = Duration::from_secs(2);
pub const BACKOFF_MAX: Duration = Duration::from_secs(120);
/// After a 404 from a hub whose page offered: a rollback between a cycle and its arm, or a
/// misroute. Cleared by the next cycle that offers after an unoffered one.
pub const NOT_OFFERED_BACKOFF: Duration = Duration::from_secs(600);
/// A `Quiet` answer sooner than this share of the hold asked is EARLY (an intermediary, a
/// misroute or a supersede answered it): a failure.
pub const EARLY_FRACTION: f64 = 0.5;
/// Waiter threads alive at once, stale ones included (D14.9).
pub const MAX_ALIVE: u32 = 3;
/// Cycles a `Changed` may cause in any minute; beyond, the answer backs off instead.
pub const LIVE_CYCLES_PER_MINUTE: usize = 30;
/// Arms in any minute, whatever caused them (gate flapping included) — the belt.
pub const MAX_ARMS_PER_MINUTE: usize = 40;
/// Consecutive failures after which the line reads "paused".
pub const PAUSED_AFTER: u32 = 2;

const MINUTE: Duration = Duration::from_secs(60);

/// How one wait ended, as its thread reports it (`sync::live_wait_once`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// 200 `changed: true`: rows not this device's lie past its cursor (or the cursor cannot
    /// be served) — run the ordinary cycle.
    Changed { latest_seq: i64 },
    /// 200 `changed: false`: the hold ran out (or was superseded).
    Quiet,
    /// 404: the hub has no `/v1/wait` (a rollback, a misroute).
    NotOffered,
    /// 401 / 403 / a redirection.
    Refused,
    /// 503: the hub's cap, or the hub restarting.
    Busy,
    /// Any other status, a transport error, a timeout, an unreadable body, or a thread that
    /// ended without answering.
    Failed,
}

impl Outcome {
    /// The trace's word for it.
    pub fn name(&self) -> &'static str {
        match self {
            Outcome::Changed { .. } => "changed",
            Outcome::Quiet => "quiet",
            Outcome::NotOffered => "not-offered",
            Outcome::Refused => "refused",
            Outcome::Busy => "busy",
            Outcome::Failed => "failed",
        }
    }
}

/// One wait's answer: which arm it belongs to, how it ended, and how long it took.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Answered {
    pub gen: u64,
    pub outcome: Outcome,
    pub elapsed: Duration,
}

/// What `Nudge::Live` carries to the loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveEvent {
    /// A waiter thread's answer — exactly one per thread.
    Answer(Answered),
    /// The switch or (the Mac) the window visibility may have changed: re-read the gate.
    Gate,
}

/// What the loop's `start` hook made of an arm.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start {
    /// A waiter thread is running.
    Started,
    /// The store's configuration epoch is no longer the offer's, or sync is off: no thread.
    Stale,
    /// The thread could not be spawned.
    SpawnFailed,
}

impl Start {
    pub fn name(&self) -> &'static str {
        match self {
            Start::Started => "started",
            Start::Stale => "stale",
            Start::SpawnFailed => "spawn-failed",
        }
    }
}

/// One wait to start: its generation, the cursor and epoch it was armed on, and the hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Arm {
    pub gen: u64,
    pub since: i64,
    pub epoch: i64,
    pub secs: u32,
}

/// The facts of a cycle's offer (the loop keeps the whole `sync::LiveOffer`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OfferFacts {
    pub wait_secs: u32,
    pub cursor: i64,
    pub epoch: i64,
}

/// The gate: all three must hold for a wait to be armed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Gate {
    /// Settings ▸ Sync ▸ Live updates.
    pub switch: bool,
    /// The pacer's own foreground (iOS; always true on the desktop).
    pub foreground: bool,
    /// A PromptFlow window visible (the Mac; always true elsewhere).
    pub visible: bool,
}

impl Gate {
    pub const CLOSED: Gate = Gate { switch: false, foreground: true, visible: true };

    fn open(&self) -> bool {
        self.switch && self.foreground && self.visible
    }
}

/// How a cycle ended, as the controller judges it (`loop_core` maps the loop's `Ran`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum End {
    /// The loop runs another cycle at once (more to do, a bootstrap, a snapshot, a chunked
    /// push, a configuration change under the cycle, a stale hold, a cycle that pulled no
    /// page): judgement waits for the cycle that follows.
    Defer,
    /// A cycle that pulled and has nothing more to do at once.
    Judge,
    Failed,
    /// A mass-delete hold stands.
    Held,
    /// Switched off, unconfigured, or stopped on a hub it does not know.
    Off,
}

/// The one line Settings ▸ Sync shows under the switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LiveShown {
    On,
    Unavailable,
    Paused,
}

impl LiveShown {
    pub fn name(s: Option<LiveShown>) -> &'static str {
        match s {
            None => "none",
            Some(LiveShown::On) => "on",
            Some(LiveShown::Unavailable) => "unavailable",
            Some(LiveShown::Paused) => "paused",
        }
    }
}

/// The last JUDGED cycle (a DEFER and a hold judge nothing).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Judged {
    OkOffered,
    OkUnoffered,
    Failed,
    Off,
}

/// The facts a wait was armed on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Armed {
    since: i64,
    epoch: i64,
    secs: u32,
}

/// A current `Changed` whose cycle has not been judged yet: the cursor the wait was armed
/// on, the hub's answer, and the epoch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Remote {
    from: i64,
    latest: i64,
    epoch: i64,
}

/// What an answer asks of the loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Says {
    /// Run the ordinary cycle (`pacer.on(Nudge::Remote)`).
    pub cycle: bool,
    pub arm: Option<Arm>,
}

/// The controller. See the module comment and design-p14 §4.2.2's table.
pub struct Controller {
    gen: u64,
    inflight: Option<u64>,
    armed: Option<Armed>,
    offer: Option<OfferFacts>,
    gate: Gate,
    alive: u32,
    failures: u32,
    retry_at: Option<Instant>,
    remote: Option<Remote>,
    last_judged: Option<Judged>,
    live_cycles: VecDeque<Instant>,
    arms: VecDeque<Instant>,
    jitter: Box<dyn FnMut() -> f64>,
    /// Why the last disarm that dropped a CURRENT wait happened, for the dev trace.
    disarmed: Option<&'static str>,
}

/// `n` of the instants in `q` inside the half-open minute (now − 60 s, now]; older ones
/// are dropped.
fn in_minute(q: &mut VecDeque<Instant>, now: Instant) -> usize {
    while q.front().is_some_and(|t| *t + MINUTE <= now) {
        q.pop_front();
    }
    q.len()
}

impl Controller {
    /// A controller with the gate closed and nothing offered. `jitter` returns a factor in
    /// [0.5, 1.0] for each backoff (values outside are clamped).
    pub fn new(jitter: Box<dyn FnMut() -> f64>) -> Controller {
        Controller {
            gen: 0,
            inflight: None,
            armed: None,
            offer: None,
            gate: Gate::CLOSED,
            alive: 0,
            failures: 0,
            retry_at: None,
            remote: None,
            last_judged: None,
            live_cycles: VecDeque::new(),
            arms: VecDeque::new(),
            jitter,
            disarmed: None,
        }
    }

    /// When the controller wants a timer: its backoff, while the gate is open and an offer is
    /// held.
    pub fn wake_at(&self) -> Option<Instant> {
        if self.gate.open() && self.offer.is_some() {
            self.retry_at
        } else {
            None
        }
    }

    /// The line, DERIVED from the state (no rule sets it): nothing while switched off or
    /// before any cycle was judged; after a judged cycle that failed or was off, nothing (its
    /// own status speaks); after one the hub did not offer, `Unavailable` whatever the
    /// failures; after one it offered, `Paused` from `PAUSED_AFTER` failures, else `On`.
    pub fn shown(&self) -> Option<LiveShown> {
        if !self.gate.switch {
            return None;
        }
        match self.last_judged? {
            Judged::Failed | Judged::Off => None,
            Judged::OkUnoffered => Some(LiveShown::Unavailable),
            Judged::OkOffered if self.failures >= PAUSED_AFTER => Some(LiveShown::Paused),
            Judged::OkOffered => Some(LiveShown::On),
        }
    }

    /// The reason of the last disarm that dropped a current wait, once.
    pub fn take_disarmed(&mut self) -> Option<&'static str> {
        self.disarmed.take()
    }

    fn disarm(&mut self, why: &'static str) {
        if self.inflight.take().is_some() {
            self.disarmed = Some(why);
        }
        self.armed = None;
    }

    fn fail(&mut self, now: Instant) {
        self.failures = self.failures.saturating_add(1);
        let doubled = BACKOFF_FIRST.saturating_mul(1u32 << (self.failures - 1).min(16));
        let jitter = (self.jitter)().clamp(0.5, 1.0);
        self.retry_at = Some(now + doubled.min(BACKOFF_MAX).mul_f64(jitter));
    }

    fn may_arm(&mut self, now: Instant) -> bool {
        self.gate.open()
            && self.offer.is_some()
            && self.inflight.is_none()
            && self.remote.is_none()
            && self.retry_at.is_none_or(|t| now >= t)
            && self.alive < MAX_ALIVE
    }

    fn try_arm(&mut self, now: Instant) -> Option<Arm> {
        if !self.may_arm(now) {
            return None;
        }
        if in_minute(&mut self.arms, now) >= MAX_ARMS_PER_MINUTE {
            // The belt: no failure counted, just no arm before the window has room.
            let room = *self.arms.front().unwrap() + MINUTE;
            self.retry_at = Some(self.retry_at.map_or(room, |t| t.max(room)));
            return None;
        }
        let offer = self.offer.unwrap();
        self.gen += 1;
        let secs = LIVE_WAIT_SECS.min(offer.wait_secs).max(LIVE_MIN_SECS);
        self.inflight = Some(self.gen);
        self.armed = Some(Armed { since: offer.cursor, epoch: offer.epoch, secs });
        self.arms.push_back(now);
        Some(Arm { gen: self.gen, since: offer.cursor, epoch: offer.epoch, secs })
    }

    /// A cycle ended (every cycle the loop runs, the grace cycle included): §4.2.2 (a)–(e).
    pub fn after_cycle(&mut self, end: End, offer: Option<OfferFacts>, fresh_agent: bool, now: Instant) -> Option<Arm> {
        match end {
            End::Defer => {
                // (a) Judgement waits for the cycle that follows; the offer is this cycle's
                // (none on the bootstrap and snapshot paths; a chunked push's, unarmed).
                self.disarm("cycle");
                self.offer = offer;
                None
            }
            End::Judge => {
                // (b) The transition rule first: the hub is back after an outage, offers again
                // after a rollback, or sync is back on — no backoff of the OLD trouble outlives
                // it (once per outage: it needs a failed, unoffered or off cycle before it). A
                // doorbell judged below may still back off anew.
                let returning = matches!(self.last_judged, Some(Judged::Failed | Judged::OkUnoffered | Judged::Off));
                if offer.is_some() && returning {
                    self.retry_at = None;
                }
                // Then the doorbell, if one rang: healthy only if its cycle got there.
                if let Some(r) = self.remote.take() {
                    let healthy = offer.is_some_and(|o| {
                        if r.latest > r.from {
                            o.cursor >= r.latest
                        } else {
                            // A BEHIND answer (the hub's log ends at or before the cursor —
                            // a restore, a reset): healthy only once the 410 → snapshot path
                            // moved the cursor or the epoch.
                            o.cursor != r.from || o.epoch != r.epoch
                        }
                    });
                    if healthy {
                        self.failures = 0;
                    } else {
                        self.fail(now);
                    }
                }
                match offer {
                    Some(o) => {
                        let differs = self.armed.is_some_and(|a| a.since != o.cursor || a.epoch != o.epoch);
                        if differs || fresh_agent {
                            self.disarm("cycle");
                        }
                        self.offer = Some(o);
                        self.last_judged = Some(Judged::OkOffered);
                    }
                    None => {
                        // A hub that offers nothing is not live trouble.
                        self.disarm("cycle");
                        self.offer = None;
                        self.failures = 0;
                        self.last_judged = Some(Judged::OkUnoffered);
                    }
                }
                self.try_arm(now)
            }
            End::Failed => {
                // (c) The cycle's own error speaks.
                self.disarm("cycle");
                self.offer = None;
                if self.remote.take().is_some() {
                    self.fail(now);
                }
                self.last_judged = Some(Judged::Failed);
                None
            }
            End::Held => {
                // (d) A device whose push waits for a confirmation polls only.
                self.disarm("cycle");
                self.offer = None;
                self.remote = None;
                None
            }
            End::Off => {
                // (e)
                self.disarm("cycle");
                self.offer = None;
                self.remote = None;
                self.last_judged = Some(Judged::Off);
                None
            }
        }
    }

    /// A waiter's answer — any generation.
    pub fn on_answer(&mut self, a: Answered, now: Instant) -> Says {
        self.alive = self.alive.saturating_sub(1);
        if self.inflight != Some(a.gen) {
            // Stale: dropped. It freed a thread.
            return Says { cycle: false, arm: self.try_arm(now) };
        }
        self.inflight = None;
        let armed = self.armed.take().expect("a current wait has its armed facts (the invariant)");
        match a.outcome {
            Outcome::Changed { latest_seq } => {
                // ALWAYS one ordinary cycle, never an instant re-arm (sync-safety B1).
                if in_minute(&mut self.live_cycles, now) >= LIVE_CYCLES_PER_MINUTE {
                    self.fail(now);
                    return Says::default();
                }
                self.live_cycles.push_back(now);
                self.remote = Some(Remote { from: armed.since, latest: latest_seq, epoch: armed.epoch });
                Says { cycle: true, arm: None }
            }
            Outcome::Quiet => {
                if a.elapsed.as_secs_f64() < armed.secs as f64 * EARLY_FRACTION {
                    self.fail(now);
                } else {
                    self.failures = 0;
                }
                Says { cycle: false, arm: self.try_arm(now) }
            }
            Outcome::NotOffered => {
                self.failures = self.failures.saturating_add(1);
                self.retry_at = Some(now + NOT_OFFERED_BACKOFF);
                Says::default()
            }
            Outcome::Refused | Outcome::Busy | Outcome::Failed => {
                self.fail(now);
                Says::default()
            }
        }
    }

    /// What the loop's `start` hook made of arm `gen`.
    pub fn on_started(&mut self, gen: u64, how: Start, now: Instant) {
        match how {
            Start::Started => self.alive += 1,
            Start::Stale if self.inflight == Some(gen) => {
                // An arm queued behind a Save, a Leave or a pairing: never the old bearer to
                // the old URL.
                self.disarm("stale");
                self.offer = None;
            }
            Start::SpawnFailed if self.inflight == Some(gen) => {
                self.inflight = None;
                self.armed = None;
                self.fail(now);
            }
            Start::Stale | Start::SpawnFailed => {}
        }
    }

    /// The gate as it now stands. `cycle_follows`: the same message also produced a cycle
    /// (iOS's `Foreground`), whose end arms on the fresh agent instead.
    pub fn on_gate(&mut self, gate: Gate, cycle_follows: bool, now: Instant) -> Option<Arm> {
        let was_open = self.gate.open();
        self.gate = gate;
        if !gate.open() {
            self.disarm("gate");
            return None;
        }
        if !was_open && !cycle_follows {
            return self.try_arm(now);
        }
        None
    }

    /// `NetworkChanged`, or a `Foreground` that runs a cycle: the wait in flight may ride a
    /// dead pool. Disarm and drop the offer WITHOUT a failure; the cycle these cause offers
    /// again.
    pub fn path_changed(&mut self) {
        self.disarm("path");
        self.offer = None;
    }

    /// A flush is about to run: every answer of the wait in flight is stale from its first
    /// instant, so none can start a cycle after the flush's background task has ended.
    pub fn flush_begins(&mut self) {
        self.disarm("flush");
        self.offer = None;
    }

    /// The loop woke for `wake_at`.
    pub fn on_timer(&mut self, now: Instant) -> Option<Arm> {
        if self.retry_at.is_some_and(|t| now >= t) {
            self.retry_at = None;
            return self.try_arm(now);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: Duration = Duration::from_secs(1);
    const OPEN: Gate = Gate { switch: true, foreground: true, visible: true };

    fn ctl() -> Controller {
        Controller::new(Box::new(|| 1.0))
    }

    fn offer(cursor: i64) -> Option<OfferFacts> {
        Some(OfferFacts { wait_secs: 50, cursor, epoch: 1 })
    }

    fn ans(gen: u64, outcome: Outcome, elapsed: Duration) -> Answered {
        Answered { gen, outcome, elapsed }
    }

    /// An open controller whose first judged cycle offered `cursor`: armed, started.
    fn armed_at(t0: Instant, cursor: i64) -> (Controller, Arm) {
        let mut c = ctl();
        assert_eq!(c.on_gate(OPEN, false, t0), None, "nothing offered yet");
        let arm = c.after_cycle(End::Judge, offer(cursor), false, t0).expect("an offered cycle arms");
        c.on_started(arm.gen, Start::Started, t0);
        (c, arm)
    }

    #[test]
    fn an_offered_cycle_arms_on_its_cursor_with_the_asked_hold() {
        let t0 = Instant::now();
        let (c, arm) = armed_at(t0, 7);
        assert_eq!(arm, Arm { gen: 1, since: 7, epoch: 1, secs: 50 });
        assert_eq!(c.shown(), Some(LiveShown::On));
        assert_eq!(c.wake_at(), None, "no backoff");
    }

    /// M14.8: the old hub's pages name no `liveWait` — never armed, and the line says so.
    #[test]
    fn no_offer_no_arm() {
        let t0 = Instant::now();
        let mut c = ctl();
        c.on_gate(OPEN, false, t0);
        for i in 0..20 {
            assert_eq!(c.after_cycle(End::Judge, None, false, t0 + i * S), None);
            assert_eq!(c.on_timer(t0 + i * S), None);
            assert_eq!(c.on_gate(OPEN, false, t0 + i * S), None);
        }
        assert_eq!(c.shown(), Some(LiveShown::Unavailable));
        assert_eq!(c.wake_at(), None);
    }

    /// M14.28: switched off, nothing arms, and no line shows — whatever the hub offers.
    #[test]
    fn switch_off_never_arms_and_shows_nothing() {
        let t0 = Instant::now();
        let mut c = ctl();
        let off = Gate { switch: false, ..OPEN };
        c.on_gate(off, false, t0);
        for i in 0..20 {
            assert_eq!(c.after_cycle(End::Judge, offer(i as i64), false, t0 + i * S), None);
            assert_eq!(c.on_timer(t0 + i * S), None);
        }
        assert_eq!(c.shown(), None);
        // …and switching it on arms at once (the offer is held).
        assert!(c.on_gate(OPEN, false, t0 + 30 * S).is_some());
        assert_eq!(c.shown(), Some(LiveShown::On));
        // Off again: disarmed, the line gone; the offer kept.
        assert_eq!(c.on_gate(off, false, t0 + 31 * S), None);
        assert_eq!(c.shown(), None);
    }

    /// (a) DEFER, each cause: no arm, the offer taken (none from a snapshot or bootstrap), the
    /// line and the failures untouched; the cycle that follows is judged and arms.
    #[test]
    fn a_deferred_cycle_judges_nothing_and_the_next_one_arms() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 5);
        // A failure first, so "untouched" can be seen.
        c.on_answer(ans(arm.gen, Outcome::Failed, S), t0 + S);
        let shown = c.shown();
        let retry = c.retry_at;
        // The snapshot path: no offer.
        assert_eq!(c.after_cycle(End::Defer, None, false, t0 + 2 * S), None);
        assert_eq!((c.shown(), c.failures, c.retry_at), (shown, 1, retry));
        assert_eq!(c.offer, None);
        // A chunked push: its offer kept, unarmed.
        assert_eq!(c.after_cycle(End::Defer, offer(9), false, t0 + 3 * S), None);
        assert_eq!(c.offer, offer(9));
        assert_eq!(c.inflight, None);
        // The judged cycle that follows arms once the backoff allows.
        let next = c.after_cycle(End::Judge, offer(9), false, t0 + 4 * S);
        assert!(next.is_some(), "the 2 s backoff from t0+1 s has passed");
        assert_eq!(next.unwrap().since, 9);
    }

    /// A DEFER with a wait in flight disarms it: its answer is then stale.
    #[test]
    fn a_deferred_cycle_disarms_the_wait_in_flight() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 5);
        c.after_cycle(End::Defer, offer(5), false, t0 + S);
        let says = c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 9 }, S), t0 + 2 * S);
        assert!(!says.cycle, "stale: dropped");
    }

    /// (b) An ordinary doorbell (`latest > from`) is healthy when the cycle it caused reached
    /// `latest`: failures reset, and the next arm is on the NEW cursor.
    #[test]
    fn an_ordinary_doorbell_is_healthy_when_its_cycle_reaches_it() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 5);
        c.failures = 1;
        let says = c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 8 }, S), t0 + S);
        assert_eq!(says, Says { cycle: true, arm: None }, "one cycle, no arm");
        let next = c.after_cycle(End::Judge, offer(8), false, t0 + 2 * S).expect("re-armed after the cycle");
        assert_eq!((next.since, c.failures), (8, 0));
    }

    /// …and unhealthy when the cycle stopped short of it: a failure, backed off.
    #[test]
    fn an_ordinary_doorbell_whose_cycle_fell_short_fails() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 5);
        c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 8 }, S), t0 + S);
        assert_eq!(c.after_cycle(End::Judge, offer(5), false, t0 + 2 * S), None, "backed off");
        assert_eq!(c.failures, 1);
        assert_eq!(c.retry_at, Some(t0 + 4 * S));
        assert!(c.on_timer(t0 + 4 * S).is_some(), "re-armed at the backoff");
    }

    /// A BEHIND doorbell (`latest <= from`: a restored or reset hub) is healthy only when its
    /// cycle MOVED the cursor or the epoch (the snapshot path ran).
    #[test]
    fn a_behind_doorbell_is_healthy_only_when_its_cycle_moved_the_cursor_or_epoch() {
        let t0 = Instant::now();
        // Not moved: a failure.
        let (mut c, arm) = armed_at(t0, 20);
        c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 12 }, S), t0 + S);
        assert_eq!(c.after_cycle(End::Judge, offer(20), false, t0 + S), None);
        assert_eq!(c.failures, 1);
        // Moved (the snapshot's cursor): healthy.
        let (mut c, arm) = armed_at(t0, 20);
        c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 12 }, S), t0 + S);
        assert_eq!(c.after_cycle(End::Defer, None, false, t0 + S), None, "the snapshot: deferred");
        let next = c.after_cycle(End::Judge, offer(12), false, t0 + 2 * S);
        assert_eq!((next.map(|a| a.since), c.failures), (Some(12), 0));
        // Same cursor, new epoch: healthy too.
        let (mut c, arm) = armed_at(t0, 20);
        c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 20 }, S), t0 + S);
        let moved = Some(OfferFacts { wait_secs: 50, cursor: 20, epoch: 2 });
        assert!(c.after_cycle(End::Judge, moved, false, t0 + 2 * S).is_some());
        assert_eq!(c.failures, 0);
    }

    /// M14.27: a behind `Changed` runs ONE cycle and never re-arms at once — however often
    /// the hub answers that way, each answer costs a cycle and a growing backoff.
    #[test]
    fn a_behind_changed_runs_one_cycle_and_never_rearms_at_once() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 20);
        let says = c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 20 }, Duration::from_millis(1)), t0);
        assert_eq!(says, Says { cycle: true, arm: None }, "a cycle, never an instant re-arm");
        assert_eq!(c.on_timer(t0), None);
        assert_eq!(c.on_gate(OPEN, false, t0), None);
        // Its cycle did not move the cursor: a failure, and so on, doubling.
        let mut t = t0;
        let mut waits = 1;
        for k in 1..=6u32 {
            assert_eq!(c.after_cycle(End::Judge, offer(20), false, t), None);
            let at = c.retry_at.expect("backed off");
            assert_eq!(at - t, (BACKOFF_FIRST * (1 << (k - 1))).min(BACKOFF_MAX), "backoff {k}");
            t = at;
            let arm = c.on_timer(t).expect("re-armed at the backoff");
            c.on_started(arm.gen, Start::Started, t);
            waits += 1;
            assert!(c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 20 }, Duration::from_millis(1)), t).cycle);
        }
        assert!(t - t0 >= Duration::from_secs(2 + 4 + 8 + 16 + 32 + 64), "{waits} waits over {:?}", t - t0);
    }

    /// M14.33: `remote` is cleared after a judged cycle, so the next wait arms after it.
    #[test]
    fn a_changed_answer_runs_one_cycle_and_rearms_after_it() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        assert!(c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 2 }, S), t0 + S).cycle);
        assert_eq!(c.on_timer(t0 + 2 * S), None, "no arm until the cycle is judged");
        let a2 = c.after_cycle(End::Judge, offer(2), false, t0 + 2 * S).expect("re-armed");
        c.on_started(a2.gen, Start::Started, t0 + 2 * S);
        assert!(c.on_answer(ans(a2.gen, Outcome::Changed { latest_seq: 3 }, S), t0 + 3 * S).cycle);
        assert!(c.after_cycle(End::Judge, offer(3), false, t0 + 4 * S).is_some(), "and again");
        assert_eq!(c.failures, 0);
    }

    /// The live-cycles cap: the 31st `Changed` in a minute backs off instead of cycling.
    #[test]
    fn a_stream_of_changes_is_capped_at_thirty_cycles_a_minute() {
        let t0 = Instant::now();
        let (mut c, mut arm) = armed_at(t0, 0);
        let mut cycled = 0;
        for i in 0..40i64 {
            let t = t0 + Duration::from_millis(1000 * i as u64);
            let says = c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: i + 1 }, S), t);
            if !says.cycle {
                break;
            }
            cycled += 1;
            arm = c.after_cycle(End::Judge, offer(i + 1), false, t).expect("healthy: re-armed");
            c.on_started(arm.gen, Start::Started, t);
        }
        assert_eq!(cycled, LIVE_CYCLES_PER_MINUTE);
        assert_eq!(c.failures, 1, "the 31st backed off");
    }

    /// M14.9: a `Quiet` sooner than half the hold is early — a failure; one at the hold resets.
    #[test]
    fn an_early_quiet_backs_off_and_a_full_hold_resets() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        let says = c.on_answer(ans(arm.gen, Outcome::Quiet, Duration::from_secs(24)), t0 + 24 * S);
        assert_eq!(says.arm, None, "early: backed off");
        assert_eq!((c.failures, c.retry_at), (1, Some(t0 + 26 * S)));
        let a2 = c.on_timer(t0 + 26 * S).expect("re-armed at the backoff");
        c.on_started(a2.gen, Start::Started, t0 + 26 * S);
        let says = c.on_answer(ans(a2.gen, Outcome::Quiet, Duration::from_secs(50)), t0 + 76 * S);
        assert!(says.arm.is_some(), "a full hold: re-armed at once");
        assert_eq!(c.failures, 0);
    }

    /// `NotOffered` (404): 600 s, counted; cleared by the transition rule once a hub offers
    /// again after an unoffered cycle.
    #[test]
    fn not_offered_waits_ten_minutes_until_a_hub_offers_again() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        assert_eq!(c.on_answer(ans(arm.gen, Outcome::NotOffered, S), t0 + S), Says::default());
        assert_eq!((c.failures, c.retry_at), (1, Some(t0 + 601 * S)));
        assert_eq!(c.after_cycle(End::Judge, offer(1), false, t0 + 15 * S), None, "still offered: the 600 s stands");
        assert_eq!(c.after_cycle(End::Judge, None, false, t0 + 30 * S), None, "the rolled-back hub offers nothing");
        assert_eq!(c.shown(), Some(LiveShown::Unavailable));
        assert!(c.after_cycle(End::Judge, offer(1), false, t0 + 45 * S).is_some(), "offered again: armed at once");
    }

    /// `Refused`, `Busy` and `Failed` each back off; never a status (there is none here).
    #[test]
    fn refused_busy_and_failed_each_back_off() {
        for o in [Outcome::Refused, Outcome::Busy, Outcome::Failed] {
            let t0 = Instant::now();
            let (mut c, arm) = armed_at(t0, 1);
            assert_eq!(c.on_answer(ans(arm.gen, o, S), t0 + S), Says::default(), "{o:?}");
            assert_eq!((c.failures, c.retry_at), (1, Some(t0 + 3 * S)), "{o:?}");
        }
    }

    /// M14.10: after `Failed` the re-arm waits for the backoff, which doubles to its cap
    /// within its jitter.
    #[test]
    fn the_backoff_doubles_to_its_cap_within_its_jitter() {
        for jitter in [0.5, 0.75, 1.0] {
            let t0 = Instant::now();
            let mut c = Controller::new(Box::new(move || jitter));
            c.on_gate(OPEN, false, t0);
            let mut arm = c.after_cycle(End::Judge, offer(1), false, t0).unwrap();
            let mut t = t0;
            for k in 1..=10u32 {
                c.on_started(arm.gen, Start::Started, t);
                c.on_answer(ans(arm.gen, Outcome::Failed, Duration::ZERO), t);
                let base = (BACKOFF_FIRST * (1 << (k - 1))).min(BACKOFF_MAX);
                let at = c.retry_at.unwrap();
                assert_eq!(at - t, base.mul_f64(jitter), "failure {k} at jitter {jitter}");
                assert_eq!(c.on_timer(at - Duration::from_millis(1)), None, "not before");
                assert_eq!(c.wake_at(), Some(at));
                t = at;
                arm = c.on_timer(t).expect("at the backoff");
            }
        }
    }

    /// Never more than three waiter threads, stale ones included: a fourth arm waits for an
    /// answer to free one.
    #[test]
    fn never_more_than_three_waiters() {
        let t0 = Instant::now();
        let (mut c, a1) = armed_at(t0, 1);
        // Two path changes, each disarming a live thread and re-arming on the next cycle.
        c.path_changed();
        let a2 = c.after_cycle(End::Judge, offer(1), true, t0 + S).unwrap();
        c.on_started(a2.gen, Start::Started, t0 + S);
        c.path_changed();
        let a3 = c.after_cycle(End::Judge, offer(1), true, t0 + 2 * S).unwrap();
        c.on_started(a3.gen, Start::Started, t0 + 2 * S);
        c.path_changed();
        assert_eq!(c.after_cycle(End::Judge, offer(1), true, t0 + 3 * S), None, "three alive: no fourth");
        assert_eq!(c.alive, 3);
        // A stale thread answers: one is free, and the arm goes.
        let says = c.on_answer(ans(a1.gen, Outcome::Failed, S), t0 + 4 * S);
        assert!(says.arm.is_some(), "a freed thread lets the next arm go");
        let _ = (a2, a3);
    }

    /// M14.32: the arms belt — gate flapping (Mission Control, Spaces) arms at most 40 times
    /// in any minute, with no failure counted.
    #[test]
    fn the_arms_belt_holds_at_forty_a_minute() {
        let t0 = Instant::now();
        let mut c = ctl();
        c.on_gate(OPEN, false, t0);
        let first = c.after_cycle(End::Judge, offer(1), false, t0).unwrap();
        c.on_started(first.gen, Start::Started, t0);
        let mut arms = 1;
        let mut gen = first.gen;
        for i in 1..200u64 {
            let t = t0 + Duration::from_millis(100 * i);
            c.on_gate(Gate { visible: false, ..OPEN }, false, t);
            c.on_answer(ans(gen, Outcome::Quiet, Duration::from_secs(50)), t); // stale by now
            if let Some(a) = c.on_gate(OPEN, false, t) {
                arms += 1;
                gen = a.gen;
                c.on_started(a.gen, Start::Started, t);
            }
        }
        assert_eq!(arms, MAX_ARMS_PER_MINUTE, "20 s of flapping");
        assert_eq!(c.failures, 0, "the belt counts no failure");
        assert_eq!(c.retry_at, Some(t0 + MINUTE), "room again a minute after the first arm");
    }

    /// A hub offering a shorter hold than the floor is asked 10 s; its 5 s answers are early,
    /// so it backs off instead of re-arming every few seconds.
    #[test]
    fn a_short_hold_hub_is_asked_ten_and_backs_off() {
        let t0 = Instant::now();
        let mut c = ctl();
        c.on_gate(OPEN, false, t0);
        // A hub that holds 3 s at most: asked 10, it answers at its own 3 — early.
        let short = Some(OfferFacts { wait_secs: 3, cursor: 1, epoch: 1 });
        let arm = c.after_cycle(End::Judge, short, false, t0).unwrap();
        assert_eq!(arm.secs, LIVE_MIN_SECS);
        c.on_started(arm.gen, Start::Started, t0);
        assert_eq!(c.on_answer(ans(arm.gen, Outcome::Quiet, Duration::from_secs(3)), t0 + 3 * S).arm, None);
        assert_eq!(c.failures, 1, "early");
        assert_eq!(c.retry_at, Some(t0 + 5 * S), "backed off, doubling from here");
        // One that holds at least half of what was asked is a real hold, bounded by itself.
        let mut c = ctl();
        c.on_gate(OPEN, false, t0);
        let six = Some(OfferFacts { wait_secs: 6, cursor: 1, epoch: 1 });
        let arm = c.after_cycle(End::Judge, six, false, t0).unwrap();
        c.on_started(arm.gen, Start::Started, t0);
        assert!(c.on_answer(ans(arm.gen, Outcome::Quiet, Duration::from_secs(6)), t0 + 6 * S).arm.is_some());
        let long = Some(OfferFacts { wait_secs: 120, cursor: 1, epoch: 1 });
        let mut c = ctl();
        c.on_gate(OPEN, false, t0);
        assert_eq!(c.after_cycle(End::Judge, long, false, t0).unwrap().secs, LIVE_WAIT_SECS, "capped at 50");
    }

    /// (c) A failed cycle: disarmed, the offer dropped, the line gone (the cycle's own error
    /// speaks); a doorbell it carried counts as a failure.
    #[test]
    fn a_failed_cycle_drops_the_offer_and_the_line() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 2 }, S), t0 + S);
        assert_eq!(c.after_cycle(End::Failed, None, false, t0 + 2 * S), None);
        assert_eq!((c.offer, c.remote, c.failures, c.shown()), (None, None, 1, None));
        // The hub back: the transition rule clears the backoff, armed at once.
        assert!(c.after_cycle(End::Judge, offer(2), false, t0 + 3 * S).is_some());
        assert_eq!(c.shown(), Some(LiveShown::On), "one failure is not paused");
    }

    /// The transition rule after an OFF cycle (sync switched back on): the backoff cleared.
    #[test]
    fn the_transition_rule_clears_a_backoff_after_an_off_cycle() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        c.on_answer(ans(arm.gen, Outcome::Failed, S), t0 + S);
        c.on_answer(ans(arm.gen, Outcome::Failed, S), t0 + S); // stale, ignored
        assert_eq!(c.after_cycle(End::Off, None, false, t0 + 2 * S), None);
        assert_eq!(c.shown(), None);
        assert!(c.after_cycle(End::Judge, offer(1), false, t0 + 2 * S).is_some(), "back on: armed at once");
    }

    /// (d) A mass-delete hold: polls only — disarmed, offer dropped, `remote` dropped unjudged,
    /// the line as it was.
    #[test]
    fn a_held_cycle_polls_only_and_keeps_the_line() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 2 }, S), t0 + S);
        assert_eq!(c.after_cycle(End::Held, None, false, t0 + 2 * S), None);
        assert_eq!((c.offer, c.remote, c.failures, c.shown()), (None, None, 0, Some(LiveShown::On)));
        assert_eq!(c.on_timer(t0 + 9 * S), None);
    }

    /// `started`: `Stale` drops the offer and arms nothing more; `SpawnFailed` backs off.
    #[test]
    fn a_stale_start_drops_the_offer_and_a_failed_spawn_backs_off() {
        let t0 = Instant::now();
        let mut c = ctl();
        c.on_gate(OPEN, false, t0);
        let arm = c.after_cycle(End::Judge, offer(1), false, t0).unwrap();
        c.on_started(arm.gen, Start::Stale, t0);
        assert_eq!((c.inflight, c.offer, c.alive), (None, None, 0));
        assert_eq!(c.on_gate(OPEN, false, t0 + S), None);
        let arm = c.after_cycle(End::Judge, offer(1), false, t0 + S).unwrap();
        c.on_started(arm.gen, Start::SpawnFailed, t0 + S);
        assert_eq!((c.inflight, c.alive, c.failures), (None, 0, 1));
        assert_eq!(c.retry_at, Some(t0 + 3 * S));
    }

    /// A gate change: closing disarms (keeping the offer); opening arms — unless the same
    /// message runs a cycle, whose end arms.
    #[test]
    fn a_gate_change_with_a_cycle_arms_after_the_cycle() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        let hidden = Gate { visible: false, ..OPEN };
        assert_eq!(c.on_gate(hidden, false, t0 + S), None);
        assert_eq!(c.inflight, None);
        assert!(!c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 2 }, S), t0 + S).cycle, "stale");
        let back = Gate { foreground: false, ..OPEN };
        c.on_gate(back, false, t0 + 2 * S);
        assert_eq!(c.on_gate(OPEN, true, t0 + 3 * S), None, "a cycle follows: it arms");
        assert!(c.after_cycle(End::Judge, offer(1), true, t0 + 4 * S).is_some());
        c.on_gate(hidden, false, t0 + 5 * S);
        assert!(c.on_gate(OPEN, false, t0 + 6 * S).is_some(), "no cycle: arms on the offer held");
    }

    /// A network change disarms with NO failure and drops the offer; its cycle offers again.
    #[test]
    fn a_path_change_disarms_without_a_failure() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        c.path_changed();
        assert_eq!((c.inflight, c.offer), (None, None));
        c.on_answer(ans(arm.gen, Outcome::Failed, S), t0 + S);
        assert_eq!(c.failures, 0, "the dying answer counted nothing");
        assert!(c.after_cycle(End::Judge, offer(1), true, t0 + 2 * S).is_some());
    }

    /// M14.30's rule at the controller: a flush disarms and drops the offer as it begins.
    #[test]
    fn a_flush_disarms_and_drops_the_offer() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        c.flush_begins();
        assert_eq!((c.inflight, c.offer), (None, None));
        assert!(!c.on_answer(ans(arm.gen, Outcome::Changed { latest_seq: 5 }, S), t0 + S).cycle);
        assert_eq!(c.on_gate(OPEN, false, t0 + S), None, "nothing to arm until a cycle offers");
    }

    /// A fresh agent (a renewed pool) disarms the wait riding the old one, and re-arms.
    #[test]
    fn a_cycle_on_a_fresh_agent_re_arms() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        let a2 = c.after_cycle(End::Judge, offer(1), true, t0 + S).expect("re-armed on the fresh agent");
        assert_ne!(a2.gen, arm.gen);
        // A cycle on the same agent and cursor keeps the wait.
        c.on_started(a2.gen, Start::Started, t0 + S);
        assert_eq!(c.after_cycle(End::Judge, offer(1), false, t0 + 2 * S), None);
        assert_eq!(c.inflight, Some(a2.gen));
        // A moved cursor re-arms on it.
        assert_eq!(c.after_cycle(End::Judge, offer(4), false, t0 + 3 * S).map(|a| a.since), Some(4));
    }

    /// M14.39 (check2 4): the line holds between cycles. After a rollback — the wait cut
    /// (`Failed`), a re-arm answered `NotOffered`, then an unoffered cycle — every non-cycle
    /// event leaves `Unavailable`; after a failed cycle with failures ≥ 2, `None`; after an
    /// outage the first offered cycle reads `Paused` until a non-early `Quiet`, then `On`.
    #[test]
    fn the_line_holds_between_cycles() {
        let t0 = Instant::now();
        let (mut c, arm) = armed_at(t0, 1);
        c.on_answer(ans(arm.gen, Outcome::Failed, S), t0 + S);
        let a2 = c.on_timer(t0 + 3 * S).unwrap();
        c.on_started(a2.gen, Start::Started, t0 + 3 * S);
        c.on_answer(ans(a2.gen, Outcome::NotOffered, S), t0 + 4 * S);
        assert_eq!(c.failures, 2);
        c.after_cycle(End::Judge, None, false, t0 + 15 * S);
        assert_eq!(c.shown(), Some(LiveShown::Unavailable));
        let noise = |c: &mut Controller, t: Instant| {
            for i in 0..20u64 {
                let t = t + Duration::from_millis(100 * i);
                match i % 5 {
                    0 => drop(c.on_answer(ans(999, Outcome::Failed, S), t)),
                    1 => drop(c.on_timer(t)),
                    2 => drop(c.on_gate(OPEN, false, t)),
                    3 => c.on_started(998, Start::SpawnFailed, t),
                    _ => drop(c.on_answer(ans(997, Outcome::Quiet, S), t)),
                }
            }
        };
        noise(&mut c, t0 + 16 * S);
        assert_eq!(c.shown(), Some(LiveShown::Unavailable), "between unoffered cycles");
        // A failed cycle with failures ≥ 2: nothing shown, whatever follows.
        let (mut c, arm) = armed_at(t0, 1);
        c.on_answer(ans(arm.gen, Outcome::Failed, S), t0 + S);
        let a2 = c.on_timer(t0 + 3 * S).unwrap();
        c.on_started(a2.gen, Start::Started, t0 + 3 * S);
        c.on_answer(ans(a2.gen, Outcome::Failed, S), t0 + 4 * S);
        assert_eq!(c.shown(), Some(LiveShown::Paused));
        c.after_cycle(End::Failed, None, false, t0 + 5 * S);
        assert_eq!(c.shown(), None);
        noise(&mut c, t0 + 6 * S);
        assert_eq!(c.shown(), None, "between failed cycles");
        // The hub back: Paused (failures kept), until a full hold lands.
        let a3 = c.after_cycle(End::Judge, offer(1), false, t0 + 20 * S).expect("the transition rule: armed");
        assert_eq!(c.shown(), Some(LiveShown::Paused));
        c.on_started(a3.gen, Start::Started, t0 + 20 * S);
        c.on_answer(ans(a3.gen, Outcome::Quiet, Duration::from_secs(50)), t0 + 70 * S);
        assert_eq!(c.shown(), Some(LiveShown::On));
    }

    // MARK: - The property test

    /// A tiny deterministic generator (xorshift64*), so the property test needs no crate.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
        fn unit(&mut self) -> f64 {
            (self.next() >> 11) as f64 / (1u64 << 53) as f64
        }
    }

    #[derive(Debug, Clone, Copy)]
    enum Ev {
        Cycle(End, Option<OfferFacts>, bool),
        /// An answer from one of the threads alive (picked at random: current or stale).
        Answer(Outcome),
        Gate(Gate),
        Path,
        Flush,
        Timer,
    }

    /// The controller never spins (design-p14 §4.2.2's nine bounds): 10 000 seeded random
    /// events per seed — cycles of every end, with and without an offer, with cursors that
    /// move and that do not; answers of every kind (a `Changed` BELOW, AT and ABOVE the armed
    /// cursor) from the threads actually alive, current or stale, each taking at most the
    /// time since its own arm; offers whose hold is drawn in 1..=60; start results of every
    /// kind; gate flips; path changes; flushes; timer ticks — at random virtual instants,
    /// every bound asserted after every event.
    #[test]
    fn the_controller_never_spins() {
        for seed in [0x9E37_79B9_7F4A_7C15u64, 1, 2, 3, 0xDEAD_BEEF] {
            run_property(seed, 10_000);
        }
    }

    fn run_property(seed: u64, events: usize) {
        let mut rng = Rng(seed);
        let jit = std::rc::Rc::new(std::cell::Cell::new(seed | 1));
        let j2 = jit.clone();
        let mut c = Controller::new(Box::new(move || {
            let mut r = Rng(j2.get());
            let v = 0.5 + 0.5 * r.unit();
            j2.set(r.0);
            v
        }));
        let t0 = Instant::now();
        let mut now = t0;
        let mut cursor: i64 = 10;
        let mut epoch: i64 = 1;
        let mut threads: Vec<(u64, Instant)> = Vec::new(); // started, not yet answered
        let mut arms: Vec<Instant> = Vec::new();
        let mut live_cycles: Vec<Instant> = Vec::new();
        let mut fresh_since_arm = true; // (1)
        let mut cycle_or_gate_since_arm = true; // (6)
        let mut last_shown = c.shown();
        let (mut n_arms, mut n_changed) = (0, 0);
        for step in 0..events {
            now += if rng.below(50) == 0 { Duration::from_secs(61) } else { Duration::from_millis(rng.below(3000)) };
            let ev = match rng.below(9) {
                0 | 1 => {
                    let end = match rng.below(6) {
                        0 => End::Defer,
                        1 => End::Failed,
                        2 => End::Held,
                        3 => End::Off,
                        _ => End::Judge,
                    };
                    if rng.below(3) == 0 {
                        cursor += rng.below(5) as i64;
                    }
                    if rng.below(40) == 0 {
                        epoch += 1;
                    }
                    let o = (rng.below(5) != 0).then(|| OfferFacts { wait_secs: 1 + rng.below(60) as u32, cursor, epoch });
                    Ev::Cycle(end, o, rng.below(4) == 0)
                }
                2..=4 => Ev::Answer(match rng.below(7) {
                    0 | 1 => {
                        let base = c.armed.map_or(cursor, |a| a.since);
                        Outcome::Changed { latest_seq: base + rng.below(5) as i64 - 2 }
                    }
                    2 => Outcome::Quiet,
                    3 => Outcome::NotOffered,
                    4 => Outcome::Refused,
                    5 => Outcome::Busy,
                    _ => Outcome::Failed,
                }),
                5 => Ev::Gate(Gate { switch: rng.below(8) != 0, foreground: rng.below(6) != 0, visible: rng.below(4) != 0 }),
                6 => {
                    if rng.below(2) == 0 {
                        Ev::Path
                    } else {
                        Ev::Flush
                    }
                }
                _ => Ev::Timer,
            };
            let judged_before = c.last_judged;
            let failures_before = c.failures;
            let was_open = c.gate.open();
            let mut new_arm = None;
            let mut judged_cycle = false;
            let mut moves_failures = false;
            let mut switch_flip = false;
            match ev {
                Ev::Cycle(end, o, fresh) => {
                    judged_cycle = !matches!(end, End::Defer | End::Held);
                    fresh_since_arm = true;
                    cycle_or_gate_since_arm = true;
                    new_arm = c.after_cycle(end, o, fresh, now);
                }
                Ev::Answer(outcome) => {
                    if threads.is_empty() {
                        continue;
                    }
                    let (gen, armed_at) = threads.swap_remove(rng.below(threads.len() as u64) as usize);
                    let elapsed = Duration::from_millis(rng.below((now - armed_at).as_millis() as u64 + 1));
                    let current = c.inflight == Some(gen);
                    fresh_since_arm = true;
                    moves_failures = true;
                    let says = c.on_answer(Answered { gen, outcome, elapsed }, now);
                    if says.cycle {
                        // (2) a current Changed runs exactly one cycle and arms nothing.
                        assert!(current && matches!(outcome, Outcome::Changed { .. }), "seed {seed} step {step}: (2)");
                        assert_eq!(says.arm, None, "seed {seed} step {step}: (2) a Changed never re-arms at once");
                        live_cycles.push(now);
                        n_changed += 1;
                    }
                    new_arm = says.arm;
                }
                Ev::Gate(g) => {
                    switch_flip = g.switch != c.gate.switch;
                    if !was_open && g.open() {
                        fresh_since_arm = true;
                        cycle_or_gate_since_arm = true;
                    }
                    new_arm = c.on_gate(g, false, now);
                }
                Ev::Path => c.path_changed(),
                Ev::Flush => c.flush_begins(),
                Ev::Timer => {
                    if c.retry_at.is_some_and(|t| now >= t) {
                        fresh_since_arm = true;
                    }
                    new_arm = c.on_timer(now);
                }
            }
            if let Some(a) = new_arm {
                n_arms += 1;
                // (1) a fresh event since the previous arm.
                assert!(fresh_since_arm, "seed {seed} step {step}: (1) an arm with no fresh event since the last");
                // (6) two arms < 1 s apart have a cycle end or an off→on gate change between.
                if let Some(prev) = arms.last() {
                    if now - *prev < S {
                        assert!(cycle_or_gate_since_arm, "seed {seed} step {step}: (6) arms {:?} apart", now - *prev);
                    }
                }
                arms.push(now);
                fresh_since_arm = false;
                cycle_or_gate_since_arm = false;
                // The loop reports the start at once.
                let how = match rng.below(10) {
                    0 => Start::Stale,
                    1 => Start::SpawnFailed,
                    _ => Start::Started,
                };
                let before = c.failures;
                c.on_started(a.gen, how, now);
                if how == Start::Started {
                    threads.push((a.gen, now));
                }
                if c.failures > before {
                    moves_failures = true;
                }
            }
            // (3) every failure backs off at least 1 s (2 s at the jitter floor of 0.5).
            if c.failures > failures_before {
                let at = c.retry_at.expect("(3): a failure backs off");
                assert!(at >= now + S, "seed {seed} step {step}: (3) a backoff of {:?}", at - now);
            }
            let in_window = |v: &Vec<Instant>| v.iter().filter(|t| **t + MINUTE > now).count();
            // (4) ≤ 30 live-caused cycles, and (5) ≤ 40 arms, in any half-open minute.
            assert!(in_window(&live_cycles) <= LIVE_CYCLES_PER_MINUTE, "seed {seed} step {step}: (4)");
            assert!(in_window(&arms) <= MAX_ARMS_PER_MINUTE, "seed {seed} step {step}: (5)");
            // (7) never more than three threads.
            assert!(c.alive <= MAX_ALIVE, "seed {seed} step {step}: (7) alive {}", c.alive);
            assert_eq!(c.alive as usize, threads.len(), "seed {seed} step {step}: the count is exact");
            // (8) the invariant.
            if c.inflight.is_some() {
                let o = c.offer.expect("(8): a current wait has its offer");
                let a = c.armed.expect("(8): and its armed facts");
                assert_eq!((a.since, a.epoch), (o.cursor, o.epoch), "seed {seed} step {step}: (8)");
            }
            // (9) between two judged cycle ends the line changes only at a switch flip, or at
            // an event that moves the failures while the last judged cycle offered.
            let shown = c.shown();
            if shown != last_shown && !judged_cycle && !switch_flip {
                assert!(
                    moves_failures && judged_before == Some(Judged::OkOffered) && c.failures != failures_before,
                    "seed {seed} step {step}: (9) the line moved from {last_shown:?} to {shown:?} on {ev:?}"
                );
            }
            last_shown = shown;
        }
        // The walk exercised what it claims to.
        assert!(n_arms > 200 && n_changed > 20, "seed {seed}: only {n_arms} arms and {n_changed} doorbells");
    }

    /// Against an answer that is always an instant failure: ≤ 10 waits in the first minute,
    /// and ≤ 1 in any half-open minute after ten minutes.
    #[test]
    fn an_always_failing_hub_is_asked_rarely() {
        for jitter in [0.5, 1.0] {
            let t0 = Instant::now();
            let mut c = Controller::new(Box::new(move || jitter));
            c.on_gate(OPEN, false, t0);
            let mut arms = vec![];
            let mut next = c.after_cycle(End::Judge, offer(1), false, t0);
            let mut now = t0;
            while now < t0 + Duration::from_secs(1800) {
                if let Some(a) = next.take() {
                    arms.push(now);
                    c.on_started(a.gen, Start::Started, now);
                    c.on_answer(ans(a.gen, Outcome::Failed, Duration::ZERO), now);
                }
                now = c.wake_at().unwrap_or(now + S).max(now + Duration::from_millis(1));
                next = c.on_timer(now);
            }
            let in_min = |from: Instant| arms.iter().filter(|t| **t > from && **t <= from + MINUTE).count();
            assert!(arms.iter().filter(|t| **t < t0 + MINUTE).count() <= 10, "jitter {jitter}: {:?}", arms.len());
            let mut w = t0 + Duration::from_secs(600);
            while w < t0 + Duration::from_secs(1740) {
                assert!(in_min(w) <= 1, "jitter {jitter}: {} waits in the minute after {:?}", in_min(w), w - t0);
                w += Duration::from_secs(7);
            }
        }
    }
}
