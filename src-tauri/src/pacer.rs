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
//! A mobile app adds the lifecycle (Phase 8), taken from UIApplication's own notifications
//! (`ios_sync.rs`; tao's window events give an incomplete lifecycle — attack-platform M1)
//! and decided by the pure `lifecycle_step` below: `Flush` (will-resign-active: push what
//! is owed, STAYING in the foreground — Control Center, the switcher and a system alert
//! leave the window visible, and the poll keeps running), `Background` with or without a
//! `Flush` (did-enter-background: no more cycles; a flush only if the resign-active one is
//! not still running), `Foreground` (back from the background: an immediate pull), and
//! `NetworkChanged`. In the background nothing runs; a trigger only marks a cycle OWED,
//! and the next `Foreground` runs it. A `Foreground` from the background ALWAYS runs a
//! cycle (D8.13): `Instant` stops while the device sleeps, so a flush followed by hours
//! locked could otherwise look "recent" and skip the pull. A failed cycle renews the HTTP
//! agent for the next one (D8.14). The desktop sends none of the mobile triggers — window
//! focus is not app foreground — and does not flush on quit (the outbox persists; a flush
//! would only delay ⌘Q).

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
    /// The app came back from the background (mobile).
    Foreground,
    /// The app is in the background (mobile): flush what is owed before `deadline`.
    Background(Flush),
    /// The app is in the background (mobile), and the flush begun when it resigned active
    /// is still running: no second one.
    Backgrounded,
    /// The app resigned active (mobile) but is still on screen: flush what is owed before
    /// `deadline`, staying in the foreground — it may be about to go.
    Flush(Flush),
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

/// A foreground that arrives while the pacer is ALREADY in the foreground, within this of
/// the last cycle's end and with nothing owed, runs no cycle (a duplicate signal, or the
/// launch cycle). One from the background always runs one (D8.13).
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
                self.to_background();
                Step::Flush(f)
            }
            Nudge::Backgrounded => {
                self.to_background();
                Step::Wait
            }
            // Resigned active but still on screen: the flush runs now, and the pacer stays
            // in the foreground — the poll and any debounce carry on.
            Nudge::Flush(f) => Step::Flush(f),
            Nudge::Foreground => {
                let was_background = !self.foreground;
                self.foreground = true;
                self.fresh_agent = true;
                let recent = now.saturating_duration_since(self.last_end) < FOREGROUND_DEDUP;
                if was_background || self.owed || !recent {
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

    fn to_background(&mut self) {
        self.foreground = false;
        // A debounce that was running is a commit still owed.
        if self.quiet_at.take().is_some() {
            self.owed = true;
        }
    }

    /// A cycle just ended: the poll, and the foreground de-dup, count from here.
    pub fn ended(&mut self, now: Instant) {
        self.last_end = now;
    }

    /// A cycle (or a flush round) failed: whatever path its connections took may be gone —
    /// a network change no monitor reported, a socket frozen across a suspension — so the
    /// next cycle builds a fresh agent (D8.14). Its own retry is the next trigger as ever.
    pub fn failed(&mut self) {
        self.fresh_agent = true;
    }

    /// A flush just ended. Only one that RAN a cycle (`Sent`, or `Failed` — a round ran and
    /// failed) counts as the last cycle's end, for the POLL: an `Idle` flush or one with no
    /// time to start pulled nothing. (A `Foreground` from the background pulls whatever this
    /// says — D8.13; this used to be what kept one from skipping its pull.)
    pub fn flushed(&mut self, result: &Flushed, now: Instant) {
        if matches!(result, Flushed::Sent | Flushed::Failed(_)) {
            self.ended(now);
        }
    }
}

// MARK: - The iOS lifecycle (decided here, purely; `ios_sync.rs` feeds it UIKit's signals)

/// UIApplication's app-level lifecycle notifications — taken from the APPLICATION, not
/// tao's window events, which never report did-enter-background, report will-resign-active
/// as `Suspended`, and report a key-window change as `Focused` (attack-platform M1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppEvent {
    WillResignActive,
    DidEnterBackground,
    WillEnterForeground,
    DidBecomeActive,
}

/// Where the app is, as far as sync cares. It starts `Active`: a cold launch's own
/// will-enter-foreground and did-become-active are not a return from the background (its
/// first cycle runs after the grace anyway).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppState {
    Active,
    /// Resigned active (Control Center, the switcher, a system alert, or on the way to the
    /// background) — or on the way back from it, not yet active.
    Inactive,
    Background,
}

/// What a lifecycle signal asks of sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LifecycleAction {
    /// Begin a background task and flush, staying in the foreground (`Nudge::Flush`).
    Flush,
    /// In the background: stop cycling, and begin a task and flush unless the resign-active
    /// one is still running (`Nudge::Background` / `Nudge::Backgrounded`).
    Background,
    /// Back from the background: pull now (`Nudge::Foreground`).
    Foreground,
}

/// One signal: the new state, and what (if anything) sync must do. Three real orders the
/// window events got wrong are covered: the quick app-switch swipe that passes through the
/// foreground WITHOUT becoming active (foreground, then background again — with no
/// resign-active, so this is where its flush comes from); a cold launch's
/// will-enter-foreground (no action); a Control Center peek (resign and become active
/// again, never backgrounded — a flush, and no "foreground").
pub fn lifecycle_step(state: &mut AppState, e: AppEvent) -> Option<LifecycleAction> {
    use AppEvent::*;
    use AppState::*;
    let (next, action) = match (*state, e) {
        (Active, WillResignActive) => (Inactive, Some(LifecycleAction::Flush)),
        (s, WillResignActive) => (s, None),
        (Background, DidEnterBackground) => (Background, None),
        (_, DidEnterBackground) => (Background, Some(LifecycleAction::Background)),
        (Background, WillEnterForeground) => (Inactive, Some(LifecycleAction::Foreground)),
        (s, WillEnterForeground) => (s, None),
        (Background, DidBecomeActive) => (Active, Some(LifecycleAction::Foreground)),
        (_, DidBecomeActive) => (Active, None),
    };
    *state = next;
    action
}

/// How long a background flush may run, from `backgroundTimeRemaining` at the moment the
/// task began: 25 s, or 2 s less than iOS grants when that is less. While the app is only
/// inactive the value is "suitably large" (in practice `DBL_MAX`), so a finite, sane value
/// is the only one trusted.
pub fn flush_budget(remaining: f64) -> Duration {
    let secs = if remaining.is_finite() && remaining < 1e6 {
        (remaining - 2.0).clamp(0.0, 25.0)
    } else {
        25.0
    };
    Duration::from_secs_f64(secs)
}

/// The background task's identifier, ended EXACTLY once by whichever comes first — the
/// flush's `done` (any thread) or the expiration handler (the main thread). `take` is a
/// swap, and it is the only way to read the slot, so no load-then-store race exists.
pub struct BgSlot {
    id: std::sync::atomic::AtomicUsize,
    invalid: usize,
}

impl BgSlot {
    pub fn new(invalid: usize) -> BgSlot {
        BgSlot {
            id: std::sync::atomic::AtomicUsize::new(invalid),
            invalid,
        }
    }

    pub fn set(&self, id: usize) {
        self.id.store(id, std::sync::atomic::Ordering::Release);
    }

    /// The task to end — once: every later call (or a call before `set`) gets `None`.
    pub fn take(&self) -> Option<usize> {
        let id = self.id.swap(self.invalid, std::sync::atomic::Ordering::AcqRel);
        (id != self.invalid).then_some(id)
    }
}

/// A network path, as far as a retry cares (Network.framework's `nw_path_t`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PathKey {
    pub satisfied: bool,
    pub wifi: bool,
    pub cellular: bool,
    pub wired: bool,
}

/// Whether a path update deserves `NetworkChanged`: never the monitor's first callback
/// (the baseline — it fires with the current path when the monitor starts), never a path
/// that cannot carry anything (a cycle on it would only fail), and only a real change.
pub fn path_change_nudges(prev: Option<PathKey>, next: PathKey) -> bool {
    prev.is_some_and(|p| p != next) && next.satisfied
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

    /// D8.13 (amending Phase 5.2's rule, attack-verify M1): a `Foreground` from the
    /// background ALWAYS pulls — after a flush that ran nothing AND after one that ran a
    /// round, even 1 s later. `Instant` stops while the device sleeps, so "within 2 s of the
    /// flush" can be hours of wall clock, and the pull is the whole point of coming back.
    /// What `flushed` still decides is the POLL: a flush that ran a cycle (`Sent`, `Failed`)
    /// is the last cycle's end; one that ran nothing (`Idle`, `OutOfTime`) is not.
    #[test]
    fn a_foreground_after_the_background_always_pulls_even_inside_the_dedup() {
        for result in [Flushed::Idle, Flushed::OutOfTime, Flushed::Sent, Flushed::Failed("offline".into())] {
            let t0 = Instant::now();
            let mut p = Pacer::new(Schedule::MOBILE, t0);
            p.ended(t0);
            assert!(matches!(p.on(Nudge::Background(noop_flush(t0 + 44 * S)), t0 + 14 * S), Step::Flush(_)));
            p.flushed(&result, t0 + 14 * S);
            assert_eq!(
                cycles(&p.on(Nudge::Foreground, t0 + 15 * S)),
                Some((false, true)),
                "{result:?}: a pull now, 1 s after the flush"
            );
        }
        // The poll: a FOREGROUND flush (resign-active) that ran a round moves it; one that
        // ran nothing leaves it where the last cycle put it.
        for (result, poll_at) in [(Flushed::Sent, 29), (Flushed::Failed("x".into()), 29), (Flushed::Idle, 15), (Flushed::OutOfTime, 15)] {
            let t0 = Instant::now();
            let mut p = Pacer::new(Schedule::MOBILE, t0);
            p.ended(t0);
            assert!(matches!(p.on(Nudge::Flush(noop_flush(t0 + 44 * S)), t0 + 14 * S), Step::Flush(_)));
            p.flushed(&result, t0 + 14 * S);
            assert_eq!(p.wake_at(), Some(t0 + poll_at * S), "{result:?}");
        }
    }

    /// …while a second `Foreground` that arrives with the pacer ALREADY in the foreground,
    /// inside 2 s of a cycle and with nothing owed, is still a duplicate.
    #[test]
    fn a_second_foreground_while_in_the_foreground_is_still_deduped() {
        let t0 = Instant::now();
        let mut p = Pacer::new(Schedule::MOBILE, t0);
        p.ended(t0);
        p.on(Nudge::Background(noop_flush(t0 + 30 * S)), t0 + 5 * S);
        assert!(cycles(&p.on(Nudge::Foreground, t0 + 6 * S)).is_some(), "back: a pull");
        p.ended(t0 + 6 * S);
        assert!(cycles(&p.on(Nudge::Foreground, t0 + 7 * S)).is_none(), "already here: a duplicate");
    }

    /// A resign-active flush keeps the pacer in the foreground — the poll and a running
    /// debounce carry on (Control Center over a visible window must not stop sync).
    #[test]
    fn a_resign_active_flush_stays_in_the_foreground() {
        let t0 = Instant::now();
        let mut p = Pacer::new(Schedule::MOBILE, t0);
        p.ended(t0);
        p.on(Nudge::Commit, t0 + S);
        assert!(matches!(p.on(Nudge::Flush(noop_flush(t0 + 30 * S)), t0 + 2 * S), Step::Flush(_)));
        assert_eq!(p.wake_at(), Some(t0 + 3 * S), "the debounce still runs");
        // …and a later did-enter-background with the flush still going: background, no
        // second flush, the debounce owed.
        assert!(matches!(p.on(Nudge::Backgrounded, t0 + 2 * S), Step::Wait));
        assert_eq!(p.wake_at(), None);
        assert_eq!(cycles(&p.on(Nudge::Foreground, t0 + 60 * S)), Some((false, true)));
    }

    /// D8.14: after a failed cycle the next one builds a fresh agent — once.
    #[test]
    fn a_failed_cycle_makes_the_next_one_use_a_fresh_agent() {
        let t0 = Instant::now();
        let mut p = desktop(t0);
        p.failed();
        assert_eq!(cycles(&p.on(Nudge::Now, t0 + S)), Some((false, true)));
        p.ended(t0 + S);
        assert_eq!(cycles(&p.on(Nudge::Now, t0 + 2 * S)), Some((false, false)), "fresh once");
        p.failed();
        assert_eq!(cycles(&p.on_timer(t0 + 17 * S)), Some((false, true)), "the poll's cycle too");
    }

    /// attack-platform M1: the lifecycle from UIApplication's notifications, in the orders
    /// that actually happen.
    #[test]
    fn the_lifecycle_flushes_on_resign_and_backgrounds_and_pulls_on_return() {
        use AppEvent::*;
        use LifecycleAction as A;
        let run = |events: &[AppEvent]| {
            let mut s = AppState::Active;
            events.iter().map(|e| lifecycle_step(&mut s, *e)).collect::<Vec<_>>()
        };
        // A cold launch: its will-enter-foreground and did-become-active do nothing.
        assert_eq!(run(&[WillEnterForeground, DidBecomeActive]), vec![None, None]);
        // Home and back: a flush at resign, background (the flush still running is
        // ios_sync's call), one pull on the way back, nothing more when active.
        assert_eq!(
            run(&[WillResignActive, DidEnterBackground, WillEnterForeground, DidBecomeActive]),
            vec![Some(A::Flush), Some(A::Background), Some(A::Foreground), None]
        );
        // A Control Center peek: a flush, and NO foreground — it never left.
        assert_eq!(run(&[WillResignActive, DidBecomeActive]), vec![Some(A::Flush), None]);
        // The quick app-switch swipe, from the background: through the foreground without
        // ever becoming active, and back — a pull, then the background again WITH its flush
        // (no resign-active came); the next real return pulls again.
        let mut s = AppState::Background;
        let swipe: Vec<_> = [WillEnterForeground, DidEnterBackground, WillEnterForeground, DidBecomeActive]
            .iter()
            .map(|e| lifecycle_step(&mut s, *e))
            .collect();
        assert_eq!(swipe, vec![Some(A::Foreground), Some(A::Background), Some(A::Foreground), None]);
        // A did-become-active straight from the background (a missed will-enter) still pulls.
        let mut s = AppState::Background;
        assert_eq!(lifecycle_step(&mut s, DidBecomeActive), Some(A::Foreground));
        // Duplicates do nothing.
        assert_eq!(run(&[WillResignActive, WillResignActive]), vec![Some(A::Flush), None]);
        assert_eq!(run(&[DidEnterBackground, DidEnterBackground]), vec![Some(A::Background), None]);
    }

    #[test]
    fn the_network_watch_ignores_its_baseline_and_offline_and_nudges_on_a_new_usable_path() {
        let wifi = PathKey { satisfied: true, wifi: true, cellular: false, wired: false };
        let cell = PathKey { satisfied: true, wifi: false, cellular: true, wired: false };
        let offline = PathKey { satisfied: false, wifi: false, cellular: false, wired: false };
        assert!(!path_change_nudges(None, wifi), "the baseline");
        assert!(!path_change_nudges(Some(wifi), wifi), "no change");
        assert!(!path_change_nudges(Some(wifi), offline), "gone offline: nothing to retry on");
        assert!(path_change_nudges(Some(offline), wifi), "back online");
        assert!(path_change_nudges(Some(wifi), cell), "wifi → cellular");
    }

    #[test]
    fn the_flush_budget_is_25_s_while_inactive_and_leaves_a_margin_once_backgrounded() {
        assert_eq!(flush_budget(f64::MAX), 25 * S, "only inactive: DBL_MAX");
        assert_eq!(flush_budget(f64::INFINITY), 25 * S);
        assert_eq!(flush_budget(f64::NAN), 25 * S);
        assert_eq!(flush_budget(29.5), Duration::from_secs_f64(25.0));
        assert_eq!(flush_budget(12.0), 10 * S, "2 s of margin");
        assert_eq!(flush_budget(1.0), Duration::ZERO);
    }

    /// The task is ended exactly once whoever comes first — hammered by eight threads
    /// spinning on `take` while ids are set as fast as the main thread can: a load-then-
    /// store in place of the swap lets two spinners read the same id before either stores,
    /// and then an id is "ended" twice.
    #[test]
    fn a_background_task_is_ended_exactly_once_whoever_comes_first() {
        const INVALID: usize = usize::MAX;
        let empty = BgSlot::new(INVALID);
        assert_eq!(empty.take(), None, "nothing begun, nothing to end");
        let slot = Arc::new(BgSlot::new(INVALID));
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let takers: Vec<_> = (0..8)
            .map(|_| {
                let (slot, stop) = (slot.clone(), stop.clone());
                std::thread::spawn(move || {
                    let mut got = Vec::new();
                    while !stop.load(Ordering::Relaxed) {
                        if let Some(id) = slot.take() {
                            got.push(id);
                        }
                    }
                    got
                })
            })
            .collect();
        for id in 1..=300_000 {
            slot.set(id);
        }
        stop.store(true, Ordering::Relaxed);
        let mut all: Vec<usize> = takers.into_iter().flat_map(|t| t.join().unwrap()).collect();
        let taken = all.len();
        all.sort_unstable();
        all.dedup();
        assert!(taken > 0, "the takers never saw an id");
        assert_eq!(all.len(), taken, "an id was ended twice");
    }

    /// A repeated `Foreground` with the pacer already in the foreground — once tao's
    /// `Resumed` + `Focused(true)` pair; `lifecycle_step` now sends `Foreground` only on
    /// leaving the background, so iOS produces none, but the rule stands for any repeat —
    /// and the launch cycle: within 2 s of the last cycle's end with nothing owed it runs
    /// nothing; a later one does.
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
