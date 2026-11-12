//! WHEN the sync loop runs a cycle — the triggers, behind a platform-neutral interface
//! (Phase 5.2). Pure: no `tauri`, no store, no network, no clock of its own (every
//! `Instant` is handed in), so it holds no `AppHandle` by construction and its whole
//! behaviour is pinned by table tests with made-up instants.
//!
//! The desktop sends three nudges — a local commit, "now" (Sync Now, a configuration
//! change, the loop's own "come back now"), and the explicit mass-delete confirmation —
//! and its behaviour is exactly the loop's before this file existed: the first cycle after
//! a grace, a commit waits for quiet (each one restarting the wait, no cap), "now" and the
//! confirmation cut a wait short, every message is one cycle, and the poll runs a fixed
//! interval after the previous cycle ENDED and is off while a debounce runs.
//!
//! A mobile app adds the lifecycle (Phase 8): `Foreground` (iOS `Focused(true)` or
//! `Resumed` — a Control Center peek gives no `Resumed`), `Background` with a `Flush` (iOS
//! `Suspended`: push what is owed in the time iOS allows), and `NetworkChanged`. In the
//! background nothing runs; a trigger only marks a cycle OWED, and the next `Foreground`
//! runs it. The desktop sends none of those three — window focus is not app foreground —
//! and does not flush on quit (the outbox persists; a flush would only delay ⌘Q).

use std::time::{Duration, Instant};

/// A wake-up for the sync loop.
pub enum Nudge {
    /// A local mutation committed — cycle after the debounce.
    Commit,
    /// The user asked for a sync now, or the configuration changed, or the loop itself has
    /// more to do at once.
    Now,
    /// Re-send the pending batch ONCE with the mass-delete confirmation header. Only ever
    /// sent from an explicit user action.
    ConfirmMassDelete,
    /// The app came to the foreground (mobile).
    Foreground,
    /// The app is going to the background (mobile): flush what is owed before `deadline`.
    Background(Flush),
    /// The network path changed (mobile): pooled connections may be dead.
    NetworkChanged,
    /// Replace the poll interval (`None` = no poll).
    SetPoll(Option<Duration>),
}

/// The loop's timings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Schedule {
    /// Before the first cycle — let the windows load.
    pub grace: Duration,
    /// Quiet time after the last commit before a cycle, so a typing burst is one push.
    pub debounce: Duration,
    /// Idle poll, measured from the END of the previous cycle; `None` = none.
    pub poll: Option<Duration>,
}

impl Schedule {
    /// 15 s (was 30 s): Phase 9's gate expects an edit made on the iPad on this Mac within
    /// about 20 s, and at 30 s the worst case was about 32 s (Ryan's decision Q2). One
    /// tokened GET every 15 s is nothing for the hub. Live updates (Phase 14) may change it.
    pub const DESKTOP: Schedule = Schedule {
        grace: Duration::from_secs(3),
        debounce: Duration::from_secs(2),
        poll: Some(Duration::from_secs(15)),
    };
    pub const MOBILE: Schedule = Schedule {
        grace: Duration::from_secs(3),
        debounce: Duration::from_secs(2),
        poll: Some(Duration::from_secs(15)),
    };

    /// `poll` overridden by `PROMPTFLOW_SYNC_POLL_SECS` (clamped to 5..=600) — the dev and
    /// playground knob; there is no user setting and no `sync.*` key for it.
    pub fn with_poll_override(mut self, secs: Option<&str>) -> Schedule {
        if let Some(s) = secs.and_then(|v| v.trim().parse::<u64>().ok()) {
            self.poll = Some(Duration::from_secs(s.clamp(5, 600)));
        }
        self
    }
}

/// What the loop should do next.
pub enum Step {
    Wait,
    /// Run one cycle — with the mass-delete confirmation (that cycle only), and on a fresh
    /// HTTP agent when the old one's pooled connections may be dead.
    Cycle { confirm: bool, fresh_agent: bool },
    /// Run a flush (see `flush_loop`), then `Flush::finish` it.
    Flush(Flush),
}

/// A foreground that arrives within this of the last cycle's end, with nothing owed, is
/// the second half of a `Resumed` + `Focused(true)` pair, or the launch cycle: no cycle.
pub const FOREGROUND_DEDUP: Duration = Duration::from_secs(2);

/// The trigger state machine. See the module comment.
pub struct Pacer {
    schedule: Schedule,
    foreground: bool,
    /// A debounce running until this instant.
    quiet_at: Option<Instant>,
    /// Something happened in the background that wants a cycle at the next foreground.
    owed: bool,
    /// …and it was the mass-delete confirmation, pressed just before backgrounding: carried
    /// to that one cycle (attack-data minor 9) rather than lost.
    owed_confirm: bool,
    /// A network change happened: the next cycle builds a fresh agent.
    fresh_agent: bool,
    last_end: Instant,
}

impl Pacer {
    /// A pacer whose loop starts at `now` (its first cycle runs after `grace`, outside the
    /// pacer, unconditionally — then `ended` is called).
    pub fn new(schedule: Schedule, now: Instant) -> Pacer {
        Pacer {
            schedule,
            foreground: true,
            quiet_at: None,
            owed: false,
            owed_confirm: false,
            fresh_agent: false,
            last_end: now,
        }
    }

    pub fn schedule(&self) -> Schedule {
        self.schedule
    }

    /// When the loop should wake with no message: nothing in the background; the end of a
    /// running debounce (the poll is OFF during one); else the poll after the last cycle.
    pub fn wake_at(&self) -> Option<Instant> {
        if !self.foreground {
            return None;
        }
        if let Some(q) = self.quiet_at {
            return Some(q);
        }
        self.schedule.poll.map(|p| self.last_end + p)
    }

    fn cycle(&mut self, confirm: bool) -> Step {
        self.quiet_at = None;
        self.owed = false;
        Step::Cycle {
            confirm,
            fresh_agent: std::mem::take(&mut self.fresh_agent),
        }
    }

    pub fn on(&mut self, n: Nudge, now: Instant) -> Step {
        match n {
            Nudge::SetPoll(p) => {
                self.schedule.poll = p;
                Step::Wait
            }
            Nudge::Background(f) => {
                self.foreground = false;
                // A debounce that was running is a commit still owed.
                if self.quiet_at.take().is_some() {
                    self.owed = true;
                }
                Step::Flush(f)
            }
            Nudge::Foreground => {
                self.foreground = true;
                self.fresh_agent = true;
                let recent = now.saturating_duration_since(self.last_end) < FOREGROUND_DEDUP;
                if self.owed || !recent {
                    let confirm = std::mem::take(&mut self.owed_confirm);
                    self.cycle(confirm)
                } else {
                    Step::Wait
                }
            }
            // In the background every other trigger only marks a cycle owed.
            other if !self.foreground => {
                self.owed = true;
                match other {
                    Nudge::ConfirmMassDelete => self.owed_confirm = true,
                    Nudge::NetworkChanged => self.fresh_agent = true,
                    _ => {}
                }
                Step::Wait
            }
            Nudge::Commit => {
                self.quiet_at = Some(now + self.schedule.debounce);
                Step::Wait
            }
            Nudge::NetworkChanged => {
                // The debounce doubles as a settle delay that absorbs a flapping path.
                self.fresh_agent = true;
                self.quiet_at = Some(now + self.schedule.debounce);
                Step::Wait
            }
            Nudge::Now => self.cycle(false),
            Nudge::ConfirmMassDelete => self.cycle(true),
        }
    }

    /// The loop woke with no message (`wake_at` passed).
    pub fn on_timer(&mut self, now: Instant) -> Step {
        match self.wake_at() {
            Some(at) if now >= at => self.cycle(false),
            _ => Step::Wait,
        }
    }

    /// A cycle just ended: the poll, and the foreground de-dup, count from here.
    pub fn ended(&mut self, now: Instant) {
        self.last_end = now;
    }

    /// A flush just ended. Only one that RAN a cycle (`Sent`, or `Failed` — a round ran and
    /// failed) is the last cycle's end: an `Idle` flush or one with no time to start pulled
    /// nothing, and counting it would let a `Foreground` right after it skip the pull it is
    /// there for — up to a whole poll of stale outline after a quick trip to the home screen.
    pub fn flushed(&mut self, result: &Flushed, now: Instant) {
        if matches!(result, Flushed::Sent | Flushed::Failed(_)) {
            self.ended(now);
        }
    }
}

/// How a flush ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Flushed {
    /// Nothing was owed (or this device may not push: unconfigured, joining, stopped).
    Idle,
    /// It pushed, and has nothing more it can send.
    Sent,
    /// The time left was too short to start (another) cycle.
    OutOfTime,
    Failed(String),
    /// No loop took it — none running, a closed channel, a dead thread.
    NotRunning,
}

/// A background flush request. `done` is called EXACTLY ONCE: by `finish`, or — if the
/// request is dropped unrun (no loop, a closed channel, a thread that died) — by `Drop`,
/// with `NotRunning`, so an iOS background task waiting on it is always ended.
pub struct Flush {
    deadline: Instant,
    done: Option<Box<dyn FnOnce(Flushed) + Send>>,
}

impl Flush {
    pub fn new(deadline: Instant, done: Box<dyn FnOnce(Flushed) + Send>) -> Flush {
        Flush {
            deadline,
            done: Some(done),
        }
    }

    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    pub fn finish(mut self, result: Flushed) {
        if let Some(done) = self.done.take() {
            done(result);
        }
    }
}

impl Drop for Flush {
    fn drop(&mut self) {
        if let Some(done) = self.done.take() {
            done(Flushed::NotRunning);
        }
    }
}

/// A flush round needs at least this much time left to start — a cycle that is cut off
/// mid-push is a wasted upload at best.
pub const FLUSH_MIN_ROUND: Duration = Duration::from_secs(3);

/// Push what is owed before `deadline`: each round, stop if nothing is owed (`Idle`, or
/// `Sent` once a round has run) or if less than `FLUSH_MIN_ROUND` is left (`OutOfTime`);
/// otherwise run one cycle with the time left. A cycle that says there is more to do at
/// once (`Ok(true)` — a full batch, rows deferred) goes round again; `Ok(false)` means what
/// is left cannot be sent now (a template the hub refuses), so it stops — which is what
/// keeps it from re-uploading the same refused bytes back to back; an error stops it.
pub fn flush_loop(
    deadline: Instant,
    now: impl Fn() -> Instant,
    mut owed: impl FnMut() -> bool,
    mut run: impl FnMut(Duration) -> Result<bool, String>,
) -> Flushed {
    let mut ran = false;
    loop {
        if !owed() {
            return if ran { Flushed::Sent } else { Flushed::Idle };
        }
        let left = deadline.saturating_duration_since(now());
        if left < FLUSH_MIN_ROUND {
            return Flushed::OutOfTime;
        }
        match run(left) {
            Ok(true) => ran = true,
            Ok(false) => return Flushed::Sent,
            Err(e) => return Flushed::Failed(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    const S: Duration = Duration::from_secs(1);

    fn desktop(t0: Instant) -> Pacer {
        let mut p = Pacer::new(Schedule::DESKTOP, t0);
        p.ended(t0); // the launch cycle, after its grace
        p
    }

    fn cycles(step: &Step) -> Option<(bool, bool)> {
        match step {
            Step::Cycle { confirm, fresh_agent } => Some((*confirm, *fresh_agent)),
            _ => None,
        }
    }

    fn noop_flush(t: Instant) -> Flush {
        Flush::new(t, Box::new(|_| {}))
    }

    /// The desktop's schedule: a 3 s grace, a 2 s debounce, a 15 s poll (Q2).
    #[test]
    fn the_desktop_schedule() {
        let s = Schedule::DESKTOP;
        assert_eq!((s.grace, s.debounce, s.poll), (3 * S, 2 * S, Some(15 * S)));
        assert_eq!(s.with_poll_override(Some("2")).poll, Some(5 * S), "clamped up");
        assert_eq!(s.with_poll_override(Some("9999")).poll, Some(600 * S), "clamped down");
        assert_eq!(s.with_poll_override(Some("abc")).poll, Some(15 * S), "junk ignored");
        assert_eq!(s.with_poll_override(None), s);
    }

    /// Items 2–4 of what must not change: a commit waits for 2 s of quiet, each commit
    /// extends it with no cap, and the poll is OFF during a debounce.
    #[test]
    fn a_commit_waits_for_quiet_and_each_commit_extends_it() {
        let t0 = Instant::now();
        let mut p = desktop(t0);
        assert_eq!(p.wake_at(), Some(t0 + 15 * S), "idle: the poll, from the last end");
        assert!(cycles(&p.on(Nudge::Commit, t0 + S)).is_none());
        assert_eq!(p.wake_at(), Some(t0 + 3 * S), "a debounce, and no poll during it");
        // Typing on: each commit restarts the wait — for as long as it lasts.
        for i in 2..40 {
            assert!(cycles(&p.on(Nudge::Commit, t0 + i * S)).is_none());
        }
        assert_eq!(p.wake_at(), Some(t0 + 41 * S), "no cap");
        assert!(cycles(&p.on_timer(t0 + 40 * S)).is_none(), "not yet quiet");
        assert_eq!(cycles(&p.on_timer(t0 + 41 * S)), Some((false, false)));
        p.ended(t0 + 42 * S);
        assert_eq!(p.wake_at(), Some(t0 + 57 * S), "the poll counts from the cycle's END");
        assert_eq!(cycles(&p.on_timer(t0 + 57 * S)), Some((false, false)), "the idle poll");
    }

    /// Item 3: `Now` and the confirmation cut a debounce short; the confirmation applies
    /// to that one cycle only.
    #[test]
    fn now_and_confirm_cut_a_debounce_short() {
        let t0 = Instant::now();
        let mut p = desktop(t0);
        p.on(Nudge::Commit, t0);
        assert_eq!(cycles(&p.on(Nudge::Now, t0 + S / 2)), Some((false, false)));
        assert_eq!(p.wake_at(), Some(t0 + 15 * S), "the debounce is over");
        p.on(Nudge::Commit, t0 + S);
        assert_eq!(cycles(&p.on(Nudge::ConfirmMassDelete, t0 + S)), Some((true, false)));
        p.ended(t0 + 2 * S);
        assert_eq!(cycles(&p.on(Nudge::Now, t0 + 3 * S)), Some((false, false)), "confirm was one cycle");
    }

    /// Item 5: every message is one cycle — `Now`s are not merged.
    #[test]
    fn every_now_is_one_cycle() {
        let t0 = Instant::now();
        let mut p = desktop(t0);
        let n = (0..3).filter(|_| cycles(&p.on(Nudge::Now, t0)).is_some()).count();
        assert_eq!(n, 3);
    }

    /// Mobile: background pauses the poll and hands back the flush; triggers in the
    /// background are only owed; a foreground runs the owed cycle on a fresh agent.
    #[test]
    fn background_pauses_and_foreground_pays_what_is_owed() {
        let t0 = Instant::now();
        let mut p = Pacer::new(Schedule::MOBILE, t0);
        p.ended(t0);
        p.on(Nudge::Commit, t0 + S);
        assert!(matches!(p.on(Nudge::Background(noop_flush(t0 + 30 * S)), t0 + S), Step::Flush(_)));
        assert_eq!(p.wake_at(), None, "no poll, no debounce in the background");
        assert!(cycles(&p.on(Nudge::Now, t0 + 2 * S)).is_none(), "owed, not run");
        assert!(cycles(&p.on(Nudge::Commit, t0 + 2 * S)).is_none());
        assert!(cycles(&p.on_timer(t0 + 99 * S)).is_none());
        // Back within the de-dup window, but something is owed: it runs.
        p.ended(t0 + 3 * S);
        assert_eq!(cycles(&p.on(Nudge::Foreground, t0 + 3 * S)), Some((false, true)));
        assert_eq!(p.wake_at(), Some(t0 + 18 * S), "the poll is back");
    }

    /// A debounce still running when the app goes to the background is a commit OWED: the
    /// next foreground pays it even inside the de-dup window (here, right after a flush that
    /// ran and so counts as the last cycle).
    #[test]
    fn a_debounce_cut_off_by_the_background_is_owed() {
        let t0 = Instant::now();
        let mut p = Pacer::new(Schedule::MOBILE, t0);
        p.ended(t0);
        assert!(cycles(&p.on(Nudge::Commit, t0 + 4 * S)).is_none(), "a debounce, until t0 + 6 s");
        assert!(matches!(p.on(Nudge::Background(noop_flush(t0 + 30 * S)), t0 + 5 * S), Step::Flush(_)));
        p.flushed(&Flushed::Sent, t0 + 5 * S);
        assert_eq!(
            cycles(&p.on(Nudge::Foreground, t0 + 6 * S)),
            Some((false, true)),
            "owed: it runs, though within 2 s of the last cycle's end"
        );
    }

    /// A flush that ran no cycle — nothing owed, or no time to start one — is not the last
    /// cycle: a foreground right after it still pulls, rather than waiting a poll. One that
    /// ran a round is, and a foreground within 2 s of it with nothing owed runs nothing.
    #[test]
    fn only_a_flush_that_ran_a_cycle_counts_as_the_last_one() {
        for nothing_ran in [Flushed::Idle, Flushed::OutOfTime] {
            let t0 = Instant::now();
            let mut p = Pacer::new(Schedule::MOBILE, t0);
            p.ended(t0);
            assert!(matches!(p.on(Nudge::Background(noop_flush(t0 + 44 * S)), t0 + 14 * S), Step::Flush(_)));
            p.flushed(&nothing_ran, t0 + 14 * S);
            assert_eq!(
                cycles(&p.on(Nudge::Foreground, t0 + 15 * S)),
                Some((false, true)),
                "{nothing_ran:?}: a pull now, not at the poll after t0 + 14 s"
            );
        }
        for ran in [Flushed::Sent, Flushed::Failed("offline".into())] {
            let t0 = Instant::now();
            let mut p = Pacer::new(Schedule::MOBILE, t0);
            p.ended(t0);
            p.on(Nudge::Background(noop_flush(t0 + 44 * S)), t0 + 14 * S);
            p.flushed(&ran, t0 + 14 * S);
            assert!(cycles(&p.on(Nudge::Foreground, t0 + 15 * S)).is_none(), "{ran:?}: de-duplicated");
        }
    }

    /// The `Resumed` + `Focused(true)` pair, and the launch cycle: a foreground within 2 s
    /// of the last cycle's end with nothing owed runs nothing; a later one does.
    #[test]
    fn a_foreground_right_after_a_cycle_is_deduplicated() {
        let t0 = Instant::now();
        let mut p = Pacer::new(Schedule::MOBILE, t0);
        p.ended(t0);
        assert!(cycles(&p.on(Nudge::Foreground, t0 + S)).is_none());
        assert_eq!(cycles(&p.on(Nudge::Foreground, t0 + 5 * S)), Some((false, true)));
    }

    /// attack-data minor 9: a confirmation pressed just before backgrounding is carried to
    /// the next foreground cycle — exactly one.
    #[test]
    fn a_confirmation_pressed_in_the_background_is_not_lost() {
        let t0 = Instant::now();
        let mut p = Pacer::new(Schedule::MOBILE, t0);
        p.ended(t0);
        p.on(Nudge::Background(noop_flush(t0)), t0 + S);
        assert!(cycles(&p.on(Nudge::ConfirmMassDelete, t0 + S)).is_none());
        assert_eq!(cycles(&p.on(Nudge::Foreground, t0 + 9 * S)), Some((true, true)));
        p.ended(t0 + 10 * S);
        assert_eq!(cycles(&p.on(Nudge::Now, t0 + 11 * S)), Some((false, false)), "one cycle only");
    }

    #[test]
    fn a_network_change_debounces_and_renews_the_agent() {
        let t0 = Instant::now();
        let mut p = desktop(t0);
        assert!(cycles(&p.on(Nudge::NetworkChanged, t0)).is_none());
        assert_eq!(p.wake_at(), Some(t0 + 2 * S));
        assert_eq!(cycles(&p.on_timer(t0 + 2 * S)), Some((false, true)));
        p.ended(t0 + 3 * S);
        assert_eq!(cycles(&p.on(Nudge::Now, t0 + 4 * S)), Some((false, false)), "fresh once");
    }

    #[test]
    fn set_poll_replaces_the_interval() {
        let t0 = Instant::now();
        let mut p = desktop(t0);
        p.on(Nudge::SetPoll(Some(5 * S)), t0);
        assert_eq!(p.wake_at(), Some(t0 + 5 * S));
        p.on(Nudge::SetPoll(None), t0);
        assert_eq!(p.wake_at(), None);
        assert!(cycles(&p.on_timer(t0 + 999 * S)).is_none());
    }

    /// `done` runs exactly once — from `finish`, or from `Drop` with `NotRunning`.
    #[test]
    fn a_dropped_flush_reports_not_running() {
        let got = Arc::new(std::sync::Mutex::new(Vec::new()));
        let g = got.clone();
        drop(Flush::new(Instant::now(), Box::new(move |r| g.lock().unwrap().push(r))));
        let g = got.clone();
        Flush::new(Instant::now(), Box::new(move |r| g.lock().unwrap().push(r))).finish(Flushed::Sent);
        assert_eq!(*got.lock().unwrap(), vec![Flushed::NotRunning, Flushed::Sent]);
    }

    fn fake_clock(start: Instant) -> (impl Fn() -> Instant, Arc<AtomicUsize>) {
        let elapsed = Arc::new(AtomicUsize::new(0));
        let e = elapsed.clone();
        (move || start + Duration::from_secs(e.load(Ordering::SeqCst) as u64), elapsed)
    }

    #[test]
    fn flush_loop_runs_while_owed_and_more_is_waiting() {
        let t0 = Instant::now();
        let (now, elapsed) = fake_clock(t0);
        let queue = std::cell::Cell::new(3); // three rounds' worth
        let calls = std::cell::Cell::new(0);
        let r = flush_loop(
            t0 + 25 * S,
            now,
            || queue.get() > 0,
            |left| {
                calls.set(calls.get() + 1);
                assert!(left <= 25 * S);
                elapsed.fetch_add(2, Ordering::SeqCst);
                queue.set(queue.get() - 1);
                Ok(queue.get() > 0)
            },
        );
        assert_eq!((r, calls.get()), (Flushed::Sent, 3));
    }

    #[test]
    fn flush_loop_stops_when_a_round_says_nothing_more_can_go() {
        let t0 = Instant::now();
        let calls = std::cell::Cell::new(0);
        let r = flush_loop(t0 + 25 * S, Instant::now, || true, |_| {
            calls.set(calls.get() + 1);
            Ok(false) // a refused template: still owed, cannot be sent
        });
        assert_eq!((r, calls.get()), (Flushed::Sent, 1), "never spins on what the hub refuses");
    }

    #[test]
    fn flush_loop_past_its_deadline_runs_nothing() {
        let t0 = Instant::now();
        let r = flush_loop(t0 + 2 * S, move || t0, || true, |_| panic!("no time to run"));
        assert_eq!(r, Flushed::OutOfTime);
        let r = flush_loop(t0, move || t0 + 9 * S, || true, |_| panic!("long past"));
        assert_eq!(r, Flushed::OutOfTime);
    }

    #[test]
    fn flush_loop_with_nothing_owed_is_idle_and_an_error_is_failed() {
        let t0 = Instant::now();
        assert_eq!(flush_loop(t0 + 25 * S, Instant::now, || false, |_| panic!()), Flushed::Idle);
        let r = flush_loop(t0 + 25 * S, Instant::now, || true, |_| Err("offline".into()));
        assert_eq!(r, Flushed::Failed("offline".into()));
    }
}
