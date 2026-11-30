//! The sync loop's every decision, in ONE pure place (Phase 14, design-p14 §4.2.4): the
//! soaked `Pacer` and the live controller (`live.rs`), composed. No thread, no clock, no
//! channel, no `AppHandle` — every `Instant` is handed in — so the loop's behaviour is table
//! tests with made-up instants. `sync::drive_with` is only the shell around it: it sleeps the
//! grace, waits on its channel until `wake_at`, hands each message, timeout and cycle end in
//! here, and performs the actions that come back, in order.
//!
//! The core owns the pacer and the controller PRIVATELY: nothing outside can hand the pacer
//! a live fact, so the Mac's visibility can never reach the poll (M14.16), and a live
//! outcome leaves only as `Action::Shown` — never a status of its own.

use crate::live::{Arm, Controller, End, Gate, LiveEvent, LiveShown, Start};
use crate::pacer::{Flush, Flushed, Nudge, Pacer, Schedule, Step};
use crate::sync::{wants_now, LiveOffer, Ran};
use std::time::Instant;

/// What the shell must do, in order.
pub enum Action {
    /// Run one cycle (then `on_cycle_end`).
    Cycle { confirm: bool, fresh_agent: bool },
    /// Run this flush (then `on_flush_end`, then `Flush::finish`).
    Flush(Flush),
    /// Ask for another cycle at once — the app's `nudge(Now)`, queued behind what waits.
    Again,
    /// Start a wait (the `start` hook, then `on_started`).
    Arm(Arm, LiveOffer),
    /// The live line as it now stands (the hook publishes it only when it differs).
    Shown(Option<LiveShown>),
}

/// How a cycle went, as the core needs it: the loop's `Ran`, the pages it pulled, and its
/// live offer (the hub named `liveWait` on its last page).
pub struct CycleOut {
    pub ran: Ran,
    pub pages: usize,
    pub live: Option<LiveOffer>,
}

/// What the shell reads for the gate at each message: the switch, and (the Mac) whether a
/// PromptFlow window is visible. The third fact, the foreground, is the pacer's own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateFacts {
    pub switch: bool,
    pub visible: bool,
}

pub struct LoopCore {
    pacer: Pacer,
    live: Controller,
    /// The last cycle's whole offer (its `SyncConfig`), handed to the shell with an arm: the
    /// controller keeps only its facts.
    offer: Option<LiveOffer>,
}

/// How the controller judges a cycle's end (§4.2.2 (a)–(e)).
fn end_of(ran: &Ran, pages: usize) -> End {
    match ran {
        Ran::Done { again: true } | Ran::Abandoned | Ran::StaleHold => End::Defer,
        Ran::Done { again: false } if pages == 0 => End::Defer,
        Ran::Done { again: false } => End::Judge,
        Ran::Failed(_) => End::Failed,
        Ran::Held => End::Held,
        Ran::Off | Ran::Stopped => End::Off,
    }
}

impl LoopCore {
    /// A loop starting at `now`. `jitter` draws each live backoff's factor in [0.5, 1.0].
    pub fn new(schedule: Schedule, now: Instant, jitter: Box<dyn FnMut() -> f64>) -> LoopCore {
        LoopCore {
            pacer: Pacer::new(schedule, now),
            live: Controller::new(jitter),
            offer: None,
        }
    }

    /// The grace cycle: the gate as it stands at launch, then one cycle — judged like any
    /// other when it ends (sync-safety m3).
    pub fn start(&mut self, facts: GateFacts, now: Instant) -> Vec<Action> {
        let _ = self.live.on_gate(self.gate(facts), true, now);
        vec![Action::Cycle { confirm: false, fresh_agent: false }]
    }

    fn gate(&self, facts: GateFacts) -> Gate {
        Gate {
            switch: facts.switch,
            foreground: self.pacer.foreground(),
            visible: facts.visible,
        }
    }

    /// A gate the shell's facts have already CLOSED — the switch off, or (the Mac) no window
    /// visible — is applied BEFORE an event is handled, so nothing the event does arms on the
    /// controller's old, open gate: a held wait's answer queued ahead of the switch's `Gate`
    /// nudge, a cycle that ends while the switch is flipped, a backoff that expires while the
    /// window is hidden (review fix, clients 1 — each once handed the shell one more `Arm`, and
    /// `start_wait` sent it, with the switch off). Only a CLOSING is applied early: the
    /// foreground is the pacer's own and moves inside the message, and an open gate applied
    /// before `after_cycle` would arm on the old offer's cursor — opening stays the
    /// after-message `on_gate`'s and the `Gate` nudge's.
    fn close_from(&mut self, facts: GateFacts, now: Instant) {
        if !(facts.switch && facts.visible) {
            let _ = self.live.on_gate(self.gate(facts), false, now);
        }
    }

    /// When the shell should wake with no message: the pacer's instant or the controller's
    /// backoff, whichever is first.
    pub fn wake_at(&self) -> Option<Instant> {
        match (self.pacer.wake_at(), self.live.wake_at()) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    /// Why the last disarm dropped a current wait, once (the dev trace's).
    pub fn take_disarmed(&mut self) -> Option<&'static str> {
        self.live.take_disarmed()
    }

    fn step(&mut self, step: Step, acts: &mut Vec<Action>) -> bool {
        match step {
            Step::Wait => false,
            Step::Cycle { confirm, fresh_agent } => {
                acts.push(Action::Cycle { confirm, fresh_agent });
                true
            }
            Step::Flush(f) => {
                acts.push(Action::Flush(f));
                false
            }
        }
    }

    fn arm(&mut self, arm: Option<Arm>, acts: &mut Vec<Action>, now: Instant) {
        let Some(arm) = arm else { return };
        match self.offer.clone() {
            Some(o) if o.cursor == arm.since && o.epoch == arm.epoch => acts.push(Action::Arm(arm, o)),
            // Unreachable — the controller arms only on the offer the last cycle handed both —
            // but never a wait on facts the shell cannot match: as if the store had moved on.
            _ => self.live.on_started(arm.gen, Start::Stale, now),
        }
    }

    /// A message from the channel.
    pub fn on_message(&mut self, msg: Nudge, facts: GateFacts, now: Instant) -> Vec<Action> {
        self.close_from(facts, now);
        let mut acts = Vec::new();
        let mut cycle_follows = false;
        match msg {
            Nudge::Live(LiveEvent::Answer(a)) => {
                let says = self.live.on_answer(a, now);
                if says.cycle {
                    // During a debounce the pacer waits: that debounce's cycle is judged.
                    let step = self.pacer.on(Nudge::Remote, now);
                    cycle_follows = self.step(step, &mut acts);
                }
                self.arm(says.arm, &mut acts, now);
            }
            Nudge::Live(LiveEvent::Gate) => {}
            Nudge::NetworkChanged => {
                self.live.path_changed();
                let step = self.pacer.on(Nudge::NetworkChanged, now);
                cycle_follows = self.step(step, &mut acts);
            }
            Nudge::Foreground => {
                let step = self.pacer.on(Nudge::Foreground, now);
                if matches!(step, Step::Cycle { .. }) {
                    // A de-duplicated Foreground changes nothing, so drops nothing.
                    self.live.path_changed();
                }
                cycle_follows = self.step(step, &mut acts);
            }
            other => {
                let step = self.pacer.on(other, now);
                if matches!(step, Step::Flush(_)) {
                    // BEFORE the flush runs: no answer of the wait in flight may start a
                    // cycle once the flush's background task has ended (platform M2).
                    self.live.flush_begins();
                }
                cycle_follows = self.step(step, &mut acts);
            }
        }
        let arm = self.live.on_gate(self.gate(facts), cycle_follows, now);
        self.arm(arm, &mut acts, now);
        acts.push(Action::Shown(self.live.shown()));
        acts
    }

    /// The shell woke with no message; `facts` as the shell reads them now.
    pub fn on_timeout(&mut self, facts: GateFacts, now: Instant) -> Vec<Action> {
        self.close_from(facts, now);
        let mut acts = Vec::new();
        if self.live.wake_at().is_some_and(|t| now >= t) {
            let arm = self.live.on_timer(now);
            self.arm(arm, &mut acts, now);
        }
        // A live timer that fired early leaves this `Wait`: the poll's instants never move.
        let step = self.pacer.on_timer(now);
        self.step(step, &mut acts);
        acts.push(Action::Shown(self.live.shown()));
        acts
    }

    /// A cycle the shell ran has ended: today's order — `failed`, "again", `ended` — then the
    /// controller. `facts` as the shell reads them once the cycle has returned.
    pub fn on_cycle_end(&mut self, out: CycleOut, fresh_agent: bool, facts: GateFacts, now: Instant) -> Vec<Action> {
        self.close_from(facts, now);
        let mut acts = Vec::new();
        if matches!(out.ran, Ran::Failed(_)) {
            // Whatever path its connections took may be gone (D8.14).
            self.pacer.failed();
        }
        if wants_now(&out.ran) {
            acts.push(Action::Again);
        }
        self.pacer.ended(now);
        let end = end_of(&out.ran, out.pages);
        let facts = out.live.as_ref().map(LiveOffer::facts);
        self.offer = out.live;
        let arm = self.live.after_cycle(end, facts, fresh_agent, now);
        self.arm(arm, &mut acts, now);
        acts.push(Action::Shown(self.live.shown()));
        acts
    }

    /// A flush the shell ran has ended (its `flush_begins` already ran).
    pub fn on_flush_end(&mut self, result: &Flushed, now: Instant) -> Vec<Action> {
        if matches!(result, Flushed::Failed(_)) {
            self.pacer.failed();
        }
        // Only a flush that ran a cycle counts as the last cycle's end (the poll).
        self.pacer.flushed(result, now);
        vec![Action::Shown(self.live.shown())]
    }

    /// What the `start` hook made of an arm.
    pub fn on_started(&mut self, gen: u64, how: Start, now: Instant) -> Vec<Action> {
        self.live.on_started(gen, how, now);
        vec![Action::Shown(self.live.shown())]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::{Answered, Outcome, MAX_ALIVE};
    use crate::sync::SyncConfig;
    use std::time::Duration;

    const S: Duration = Duration::from_secs(1);
    const ON: GateFacts = GateFacts { switch: true, visible: true };
    const OFF: GateFacts = GateFacts { switch: false, visible: true };

    fn offer(cursor: i64) -> LiveOffer {
        LiveOffer {
            wait_secs: 50,
            cursor,
            epoch: 1,
            cfg: SyncConfig {
                url: "http://127.0.0.1:1".into(),
                device_id: "dev".into(),
                bearer: "b".into(),
                access_client_id: String::new(),
                access_client_secret: String::new(),
            },
        }
    }

    fn done(live: Option<LiveOffer>) -> CycleOut {
        CycleOut { ran: Ran::Done { again: false }, pages: 1, live }
    }

    fn core(schedule: Schedule, t0: Instant) -> LoopCore {
        LoopCore::new(schedule, t0, Box::new(|| 1.0))
    }

    fn cycles(acts: &[Action]) -> Vec<(bool, bool)> {
        acts.iter()
            .filter_map(|a| match a {
                Action::Cycle { confirm, fresh_agent } => Some((*confirm, *fresh_agent)),
                _ => None,
            })
            .collect()
    }

    fn arms(acts: &[Action]) -> Vec<Arm> {
        acts.iter()
            .filter_map(|a| match a {
                Action::Arm(arm, _) => Some(*arm),
                _ => None,
            })
            .collect()
    }

    fn shown(acts: &[Action]) -> Option<Option<LiveShown>> {
        acts.iter().rev().find_map(|a| match a {
            Action::Shown(s) => Some(*s),
            _ => None,
        })
    }

    fn answer(gen: u64, outcome: Outcome, elapsed: Duration) -> Nudge {
        Nudge::Live(LiveEvent::Answer(Answered { gen, outcome, elapsed }))
    }

    /// One scripted event for the parity test: a nudge, or the loop waking with no message.
    #[derive(Clone, Copy)]
    enum Ev {
        Commit,
        Now,
        Net,
        Timer,
    }

    /// The gate cases of §5.
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Case {
        SwitchOff,
        Hidden,
        NoOffer,
        /// Switched on, offered, and every wait failing at once: the controller's backoff
        /// timers fall between the polls.
        OfferWithBackoff,
    }

    /// Performs `acts` as the shell would — every cycle ending at once, Done, with the case's
    /// offer; every arm started, and (the backoff case) answered `Failed` at once — and
    /// records each cycle's instant.
    fn perform(core: &mut LoopCore, case: Case, facts: GateFacts, acts: Vec<Action>, t: Instant, t0: Instant, got: &mut Vec<(u128, bool, bool)>, n_arms: &mut usize) {
        let live = || (case != Case::NoOffer).then(|| offer(3));
        let mut queue = acts;
        while !queue.is_empty() {
            let mut next = vec![];
            for a in queue {
                match a {
                    Action::Cycle { confirm, fresh_agent } => {
                        got.push((t.duration_since(t0).as_millis(), confirm, fresh_agent));
                        next.extend(core.on_cycle_end(done(live()), fresh_agent, facts, t));
                    }
                    Action::Arm(arm, _) => {
                        *n_arms += 1;
                        next.extend(core.on_started(arm.gen, Start::Started, t));
                        next.extend(core.on_message(answer(arm.gen, Outcome::Failed, Duration::ZERO), facts, t));
                    }
                    Action::Flush(f) => {
                        next.extend(core.on_flush_end(&Flushed::Idle, t));
                        f.finish(Flushed::Idle);
                    }
                    Action::Again | Action::Shown(_) => {}
                }
            }
            queue = next;
        }
    }

    /// Runs `script` through a core whose live side is shaped by `case` and through a bare
    /// pacer, ending every cycle at once in both: each one's cycles (instant, confirm, fresh)
    /// and the number of arms.
    fn parity(case: Case, schedule: Schedule, script: &[(u64, Ev)]) -> (Vec<(u128, bool, bool)>, Vec<(u128, bool, bool)>, usize) {
        let t0 = Instant::now();
        let facts = match case {
            Case::SwitchOff => OFF,
            Case::Hidden => GateFacts { switch: true, visible: false },
            _ => ON,
        };
        let mut core = core(schedule, t0);
        let mut bare = Pacer::new(schedule, t0);
        let (mut got, mut want, mut n_arms) = (vec![], vec![], 0);
        // The grace cycle, in both, at t0.
        let acts = core.start(facts, t0);
        perform(&mut core, case, facts, acts, t0, t0, &mut got, &mut n_arms);
        want.push((0, false, false));
        bare.ended(t0);
        for (at, ev) in script {
            let t = t0 + Duration::from_millis(*at);
            let (acts, step) = match ev {
                Ev::Commit => (core.on_message(Nudge::Commit, facts, t), bare.on(Nudge::Commit, t)),
                Ev::Now => (core.on_message(Nudge::Now, facts, t), bare.on(Nudge::Now, t)),
                Ev::Net => (core.on_message(Nudge::NetworkChanged, facts, t), bare.on(Nudge::NetworkChanged, t)),
                Ev::Timer => (core.on_timeout(facts, t), bare.on_timer(t)),
            };
            if let Step::Cycle { confirm, fresh_agent } = step {
                want.push((t.duration_since(t0).as_millis(), confirm, fresh_agent));
                bare.ended(t);
            }
            perform(&mut core, case, facts, acts, t, t0, &mut got, &mut n_arms);
        }
        (got, want, n_arms)
    }

    /// §5 / M14.16 / M14.28: the core cycles exactly as the bare pacer, in all four gate
    /// cases — the switch off, a hidden window, no offer, and an offer whose waits keep
    /// failing so the controller's backoff timers fire between the polls — and the first
    /// three never arm.
    #[test]
    fn the_core_cycles_exactly_as_the_bare_pacer() {
        use Ev::*;
        // Timer wakes every 500 ms (so every backoff the live side sets is met within half a
        // second, between the polls), commits, `Now` and a network change among them.
        let mut script: Vec<(u64, Ev)> = (1..=200u64).map(|i| (i * 500, Timer)).collect();
        for (at, ev) in [(2000, Commit), (2500, Commit), (5000, Now), (9000, Net), (33_000, Commit), (47_100, Now), (61_000, Net)] {
            script.push((at, ev));
        }
        script.sort_by_key(|(at, _)| *at);
        for case in [Case::SwitchOff, Case::Hidden, Case::NoOffer, Case::OfferWithBackoff] {
            let (got, want, n_arms) = parity(case, Schedule::DESKTOP, &script);
            assert_eq!(got, want, "{case:?}: the core's cycles left the bare pacer's");
            assert!(!want.is_empty());
            if case == Case::OfferWithBackoff {
                assert!(n_arms >= 3, "{case:?}: the live side ran ({n_arms} arms)");
            } else {
                assert_eq!(n_arms, 0, "{case:?}: no wait may be armed");
            }
        }
    }

    /// The live timer never moves the poll: a backoff that expires between two polls arms
    /// a wait and runs no cycle; the poll fires at its own instant.
    #[test]
    fn the_live_timer_never_moves_the_poll() {
        let t0 = Instant::now();
        let mut c = core(Schedule::DESKTOP, t0);
        c.start(ON, t0);
        let acts = c.on_cycle_end(done(Some(offer(1))), false, ON, t0);
        let a = arms(&acts)[0];
        c.on_started(a.gen, Start::Started, t0);
        c.on_message(answer(a.gen, Outcome::Failed, S), ON, t0 + S);
        assert_eq!(c.wake_at(), Some(t0 + 3 * S), "the backoff is first");
        let acts = c.on_timeout(ON, t0 + 3 * S);
        assert!(cycles(&acts).is_empty(), "the live timer runs no cycle");
        assert_eq!(arms(&acts).len(), 1, "it re-arms");
        assert_eq!(c.wake_at(), Some(t0 + 15 * S), "the poll, from the grace cycle's end, unmoved");
        assert_eq!(cycles(&c.on_timeout(ON, t0 + 15 * S)), vec![(false, false)]);
    }

    /// sync-safety m3: the grace cycle is judged like any other — its offer arms a wait with
    /// no poll at all.
    #[test]
    fn the_grace_cycle_is_judged_like_any_other() {
        let t0 = Instant::now();
        let mut c = core(Schedule { grace: Duration::ZERO, debounce: 2 * S, poll: None }, t0);
        assert_eq!(cycles(&c.start(ON, t0)), vec![(false, false)]);
        let acts = c.on_cycle_end(done(Some(offer(4))), false, ON, t0);
        assert_eq!(arms(&acts).iter().map(|a| a.since).collect::<Vec<_>>(), vec![4]);
        assert_eq!(shown(&acts), Some(Some(LiveShown::On)));
        assert_eq!(c.wake_at(), None, "no poll, no backoff");
    }

    /// M14.30 (platform M2): a flush disarms BEFORE it runs — fed `[Flush, the current wait's
    /// Changed, Backgrounded]`, no cycle comes of it.
    #[test]
    fn a_flush_disarms_before_it_runs() {
        let t0 = Instant::now();
        let mut c = core(Schedule::MOBILE, t0);
        c.start(ON, t0);
        let a = arms(&c.on_cycle_end(done(Some(offer(1))), false, ON, t0))[0];
        c.on_started(a.gen, Start::Started, t0);
        let acts = c.on_message(Nudge::Flush(Flush::new(t0 + 25 * S, Box::new(|_| {}))), ON, t0 + S);
        assert!(acts.iter().any(|x| matches!(x, Action::Flush(_))));
        let acts = c.on_message(answer(a.gen, Outcome::Changed { latest_seq: 9 }, S), ON, t0 + S);
        assert!(cycles(&acts).is_empty(), "a live answer after the flush began starts no cycle");
        assert!(arms(&acts).is_empty());
        let acts = c.on_message(Nudge::Backgrounded, ON, t0 + S);
        assert!(cycles(&acts).is_empty() && arms(&acts).is_empty());
    }

    /// platform m3: a network change disarms without a failure; its debounced cycle (on a
    /// fresh agent) re-arms.
    #[test]
    fn a_network_change_disarms_without_a_failure() {
        let t0 = Instant::now();
        let mut c = core(Schedule::DESKTOP, t0);
        c.start(ON, t0);
        let a = arms(&c.on_cycle_end(done(Some(offer(1))), false, ON, t0))[0];
        c.on_started(a.gen, Start::Started, t0);
        let acts = c.on_message(Nudge::NetworkChanged, ON, t0 + S);
        assert!(cycles(&acts).is_empty() && arms(&acts).is_empty());
        let acts = c.on_message(answer(a.gen, Outcome::Failed, S), ON, t0 + S);
        assert_eq!(shown(&acts), Some(Some(LiveShown::On)), "the dying answer counted nothing");
        let acts = c.on_timeout(ON, t0 + 3 * S);
        assert_eq!(cycles(&acts), vec![(false, true)], "the debounced cycle, on a fresh agent");
        let acts = c.on_cycle_end(done(Some(offer(1))), true, ON, t0 + 3 * S);
        assert_eq!(arms(&acts).len(), 1, "re-armed on the fresh agent");
    }

    /// A Foreground that runs a cycle disarms; a de-duplicated one changes nothing.
    #[test]
    fn a_foreground_cycle_disarms_and_a_duplicate_keeps_the_wait() {
        let t0 = Instant::now();
        let mut c = core(Schedule::MOBILE, t0);
        c.start(ON, t0);
        let a = arms(&c.on_cycle_end(done(Some(offer(1))), false, ON, t0))[0];
        c.on_started(a.gen, Start::Started, t0);
        let acts = c.on_message(Nudge::Foreground, ON, t0 + S);
        assert!(cycles(&acts).is_empty(), "within the de-dup: nothing");
        let acts = c.on_message(answer(a.gen, Outcome::Changed { latest_seq: 2 }, S), ON, t0 + S);
        assert_eq!(cycles(&acts), vec![(false, true)], "the wait was kept: its doorbell rings (fresh from the Foreground)");
    }

    /// M14.12 at the loop: every answer kind — an early `Quiet` included — leaves the core
    /// only as `Action::Shown` (and a cycle for `Changed`): the core has no other way out.
    #[test]
    fn live_trouble_never_reaches_the_status() {
        for outcome in [
            Outcome::Quiet,
            Outcome::NotOffered,
            Outcome::Refused,
            Outcome::Busy,
            Outcome::Failed,
            Outcome::Changed { latest_seq: 1 },
        ] {
            let t0 = Instant::now();
            let mut c = core(Schedule::DESKTOP, t0);
            c.start(ON, t0);
            let a = arms(&c.on_cycle_end(done(Some(offer(1))), false, ON, t0))[0];
            c.on_started(a.gen, Start::Started, t0);
            for (i, acts) in [
                c.on_message(answer(a.gen, outcome, Duration::from_millis(10)), ON, t0 + S),
                c.on_message(answer(a.gen + 7, outcome, Duration::from_millis(10)), ON, t0 + S),
            ]
            .into_iter()
            .enumerate()
            {
                for act in &acts {
                    match act {
                        Action::Shown(_) => {}
                        Action::Cycle { .. } if i == 0 && matches!(outcome, Outcome::Changed { .. }) => {}
                        _ => panic!("{outcome:?}: an answer produced something other than a line"),
                    }
                }
            }
        }
    }

    /// The source pin (testability M2 (a); check2 7): `live.rs` and `loop_core.rs` never name
    /// the status — `SyncStatus`, `publish` or `sync::status` — and in `drive_with` and the
    /// app's live hooks no `.failures`, `.error` or `.notice` is touched, and the one
    /// `publish(` closure assigns `.live` and nothing else. (The controller's own `failures`
    /// counter is live.rs's, never the status's, and is not banned.)
    #[test]
    fn nothing_live_reaches_a_status_path() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let code = |f: &str| -> String {
            std::fs::read_to_string(src.join(f))
                .unwrap()
                .lines()
                .map(|l| l.split("//").next().unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n")
        };
        for f in ["live.rs", "loop_core.rs"] {
            let c = code(f);
            let c = &c[..c.find("#[cfg(test)]").unwrap_or(c.len())];
            for banned in [concat!("Sync", "Status"), concat!("pub", "lish"), concat!("sync::", "status")] {
                assert!(!c.contains(banned), "{f} names {banned}");
            }
        }
        let sync = code("sync.rs");
        let body = |sig: &str| -> String {
            let at = sync.find(sig).unwrap_or_else(|| panic!("sync.rs has no {sig}"));
            let open = at + sync[at..].find('{').unwrap();
            let mut depth = 0usize;
            for (i, ch) in sync[open..].char_indices() {
                match ch {
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            return sync[open..=open + i].to_string();
                        }
                    }
                    _ => {}
                }
            }
            panic!("{sig} is not closed")
        };
        for sig in [concat!("fn drive_", "with("), concat!("impl LoopHooks for App", "Hooks")] {
            let b = body(sig);
            for field in [".failures", ".error", ".notice"] {
                let hits = b.match_indices(field).filter(|(i, _)| {
                    let next = b[i + field.len()..].chars().next().unwrap_or(' ');
                    !(next.is_alphanumeric() || next == '_')
                });
                assert_eq!(hits.count(), 0, "{sig} touches {field}");
            }
            let publishes: Vec<&str> = b.match_indices(concat!("pub", "lish(")).map(|(i, _)| &b[i..]).collect();
            if sig.starts_with("impl") {
                assert_eq!(publishes.len(), 1, "the hooks publish exactly once");
                let closure = &publishes[0][..publishes[0].find(';').unwrap()];
                assert!(closure.contains(".live = "), "the hooks' publish assigns .live: {closure}");
                assert_eq!(closure.matches(" = ").count(), 1, "and nothing else: {closure}");
            } else {
                assert!(publishes.is_empty(), "drive_with publishes nothing");
            }
        }
    }

    /// The `drive` wrapper's cycles end through here unchanged: "again" after more to do, an
    /// abandoned cycle or a stale hold; a fresh agent after a failed cycle or flush.
    #[test]
    fn the_core_goes_again_and_renews_the_agent_as_the_old_loop_did() {
        let t0 = Instant::now();
        let mut c = core(Schedule { grace: Duration::ZERO, debounce: 2 * S, poll: None }, t0);
        c.start(OFF, t0);
        for (ran, again) in [
            (Ran::Done { again: true }, true),
            (Ran::Abandoned, true),
            (Ran::StaleHold, true),
            (Ran::Done { again: false }, false),
            (Ran::Held, false),
            (Ran::Off, false),
        ] {
            let acts = c.on_cycle_end(CycleOut { ran, pages: 1, live: None }, false, OFF, t0);
            assert_eq!(acts.iter().any(|a| matches!(a, Action::Again)), again);
        }
        c.on_cycle_end(CycleOut { ran: Ran::Failed("x".into()), pages: 0, live: None }, false, OFF, t0);
        assert_eq!(cycles(&c.on_message(Nudge::Now, OFF, t0)), vec![(false, true)]);
        c.on_cycle_end(done(None), true, OFF, t0);
        c.on_flush_end(&Flushed::Failed("x".into()), t0);
        assert_eq!(cycles(&c.on_message(Nudge::Now, OFF, t0)), vec![(false, true)]);
    }

    /// A remote wake during a debounce is judged on the debounce's own cycle.
    #[test]
    fn a_doorbell_during_a_debounce_is_judged_on_the_debounces_cycle() {
        let t0 = Instant::now();
        let mut c = core(Schedule::DESKTOP, t0);
        c.start(ON, t0);
        let a = arms(&c.on_cycle_end(done(Some(offer(1))), false, ON, t0))[0];
        c.on_started(a.gen, Start::Started, t0);
        c.on_message(Nudge::Commit, ON, t0 + S);
        let acts = c.on_message(answer(a.gen, Outcome::Changed { latest_seq: 2 }, S), ON, t0 + S);
        assert!(cycles(&acts).is_empty() && arms(&acts).is_empty(), "the debounce's cycle pulls first");
        let acts = c.on_timeout(ON, t0 + 3 * S);
        assert_eq!(cycles(&acts).len(), 1);
        let acts = c.on_cycle_end(done(Some(offer(2))), false, ON, t0 + 3 * S);
        assert_eq!(arms(&acts).iter().map(|a| a.since).collect::<Vec<_>>(), vec![2], "healthy: re-armed past it");
    }

    const HIDDEN: GateFacts = GateFacts { switch: true, visible: false };

    /// A core with one wait armed on cursor 1 and started — the switch on, the window visible.
    fn armed_core(t0: Instant) -> (LoopCore, Arm) {
        let mut c = core(Schedule::DESKTOP, t0);
        c.start(ON, t0);
        let a = arms(&c.on_cycle_end(done(Some(offer(1))), false, ON, t0))[0];
        c.on_started(a.gen, Start::Started, t0);
        (c, a)
    }

    /// Review fix (clients 1): the switch flipped off — or, on the Mac, the window hidden — while
    /// the held wait's answer is already queued ahead of the switch's `Gate` nudge. The answer is
    /// read with the gate the facts have closed, so it hands the shell NO Arm: a full hold's
    /// Quiet re-arms nothing, and a Changed rings no doorbell (the switched-off behaviour: the
    /// poll finds it). The offer is kept, so the gate opened again arms at once. The control:
    /// the same answers read with the gate open arm (a Quiet) or cycle (a Changed).
    #[test]
    fn an_answer_read_with_the_gate_closed_arms_nothing() {
        for closed in [OFF, HIDDEN] {
            for outcome in [Outcome::Quiet, Outcome::Changed { latest_seq: 9 }] {
                let t0 = Instant::now();
                let (mut c, a) = armed_core(t0);
                let acts = c.on_message(answer(a.gen, outcome, 50 * S), closed, t0 + 50 * S);
                let got: Vec<u64> = arms(&acts).iter().map(|x| x.gen).collect();
                assert!(got.is_empty(), "{closed:?} {outcome:?}: an Arm handed to the shell with the gate closed: {got:?}");
                assert!(cycles(&acts).is_empty(), "{closed:?} {outcome:?}: a doorbell rang with the gate closed");
                let acts = c.on_message(Nudge::Live(LiveEvent::Gate), ON, t0 + 51 * S);
                assert_eq!(arms(&acts).iter().map(|x| x.since).collect::<Vec<_>>(), vec![1], "{closed:?} {outcome:?}: opened again, it arms on the kept offer");

                let (mut c, a) = armed_core(t0);
                let acts = c.on_message(answer(a.gen, outcome, 50 * S), ON, t0 + 50 * S);
                match outcome {
                    Outcome::Quiet => assert_eq!(arms(&acts).len(), 1, "the control: a Quiet read with the gate open re-arms"),
                    _ => assert_eq!(cycles(&acts).len(), 1, "the control: a Changed read with the gate open runs its cycle"),
                }
            }
        }
    }

    /// Review fix (clients 1): a cycle that moved the cursor ends with the switch already off
    /// (flipped while it ran) or the window hidden: its end disarms and arms NOTHING, though the
    /// controller's stored gate was still open. Opened again, it arms on that cycle's cursor. The
    /// control: the same end with the gate open re-arms past it.
    #[test]
    fn a_cycle_that_ends_with_the_gate_closed_arms_nothing() {
        for closed in [OFF, HIDDEN] {
            let t0 = Instant::now();
            let (mut c, _) = armed_core(t0);
            let acts = c.on_cycle_end(done(Some(offer(2))), false, closed, t0 + S);
            assert!(arms(&acts).is_empty(), "{closed:?}: a cycle's end armed with the gate closed");
            let acts = c.on_message(Nudge::Live(LiveEvent::Gate), ON, t0 + 2 * S);
            assert_eq!(arms(&acts).iter().map(|x| x.since).collect::<Vec<_>>(), vec![2], "{closed:?}: opened again, past the cycle");

            let (mut c, _) = armed_core(t0);
            let acts = c.on_cycle_end(done(Some(offer(2))), false, ON, t0 + S);
            assert_eq!(arms(&acts).iter().map(|x| x.since).collect::<Vec<_>>(), vec![2], "the control: re-armed past the cycle");
        }
    }

    /// Review fix (clients 1): a backoff that expires with the switch off or the window hidden
    /// arms nothing. The control: the same expiry with the gate open re-arms.
    #[test]
    fn a_backoff_that_expires_with_the_gate_closed_arms_nothing() {
        for closed in [OFF, HIDDEN] {
            for (facts, want) in [(closed, 0), (ON, 1)] {
                let t0 = Instant::now();
                let (mut c, a) = armed_core(t0);
                c.on_message(answer(a.gen, Outcome::Failed, S), ON, t0 + S);
                assert_eq!(c.wake_at(), Some(t0 + 3 * S), "the backoff is first");
                let acts = c.on_timeout(facts, t0 + 3 * S);
                assert_eq!(arms(&acts).len(), want, "{facts:?} at the backoff's expiry");
            }
        }
    }

    /// Never more than three waiters through the core either.
    #[test]
    fn the_core_never_starts_a_fourth_waiter() {
        let t0 = Instant::now();
        let mut c = core(Schedule::DESKTOP, t0);
        c.start(ON, t0);
        let mut started = 0;
        let mut acts = c.on_cycle_end(done(Some(offer(1))), false, ON, t0);
        for i in 0..6u32 {
            for a in arms(&acts) {
                c.on_started(a.gen, Start::Started, t0);
                started += 1;
            }
            c.on_message(Nudge::NetworkChanged, ON, t0 + i * S);
            acts = c.on_cycle_end(done(Some(offer(1))), true, ON, t0 + i * S);
        }
        assert_eq!(started, MAX_ALIVE);
    }
}
