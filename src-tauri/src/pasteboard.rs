//! The Mac's half of pairing's transport (design D8.8): the code goes onto the general
//! pasteboard FROM RUST — it is never returned to the webview, whose renderer has no
//! business holding a bearer (the `SyncConfigOut` rule) — and comes off it again.
//!
//! - The string goes out with the empty `org.nspasteboard.ConcealedType` and `TransientType`
//!   markers (clipboard managers and the system's clipboard history skip such items).
//!   `CurrentHostOnly` is NOT set: Universal Clipboard is how the code reaches the iPad.
//! - EVERY code is cleared 120 s after its own copy — only if the pasteboard's `changeCount`
//!   is still the one that copy left (anything copied since is the user's, or a later code
//!   with its own two minutes, and is left alone), and the pasteboard is never read back.
//!   The wait is on the WALL clock, so a Mac that slept through it still clears on waking;
//!   and a quit before then clears the latest code at exit (attack-security m6).
//! - The slot that remembers the latest code is compared and taken under ONE lock, and only
//!   on the main thread. It used to be taken before the compare, so a second copy inside the
//!   two minutes had its slot emptied by the FIRST copy's timer, and neither that timer, its
//!   own nor the quit ever cleared it: the second code stayed on the pasteboard for good.
//! - A write is never left without its clear: the clear is armed by the write itself, on
//!   the main thread, and a write whose caller has already stopped waiting for it (the main
//!   thread did not answer within 10 s) does not happen at all.
//!
//! NSPasteboard is not main-thread-only, but every call on the GENERAL pasteboard is made
//! through `run_on_main_thread` anyway. The logic (`Clearer`) takes its pasteboard, its
//! main thread and its timer as seams; the unit tests give it a private, uniquely named
//! pasteboard — never the general one — a main thread that runs inline (or late) and a
//! timer they fire by hand.
#![cfg(target_os = "macos")]

use objc2::rc::Retained;
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
use objc2_foundation::{NSData, NSString};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, SystemTime};

pub const CONCEALED: &str = "org.nspasteboard.ConcealedType";
pub const TRANSIENT: &str = "org.nspasteboard.TransientType";
/// How long a copied code stays on the pasteboard if nothing replaces it (Q8-10).
pub const CLEAR_AFTER: Duration = Duration::from_secs(120);
/// How long a copy waits for the main thread to write it.
const ANSWER_WITHIN: Duration = Duration::from_secs(10);

/// Put `text` on `pb` as a concealed, transient string; the `changeCount` it left.
pub fn put_secret(pb: &NSPasteboard, text: &str) -> isize {
    pb.clearContents();
    // SAFETY: an immutable AppKit static.
    let string_type = unsafe { NSPasteboardTypeString };
    pb.setString_forType(&NSString::from_str(text), string_type);
    let empty = NSData::new();
    pb.setData_forType(Some(&empty), &NSString::from_str(CONCEALED));
    pb.setData_forType(Some(&empty), &NSString::from_str(TRANSIENT));
    pb.changeCount()
}

/// Clear `pb` only if nothing has been put on it since `count`. Whether it cleared.
pub fn clear_if_unchanged(pb: &NSPasteboard, count: isize) -> bool {
    if pb.changeCount() != count {
        return false;
    }
    pb.clearContents();
    true
}

/// A job for the main thread.
pub type Job = Box<dyn FnOnce() + Send>;
/// Run a job on the main thread (the app: `run_on_main_thread`).
pub type OnMain = Arc<dyn Fn(Job) -> Result<(), String> + Send + Sync>;
/// The pasteboard a code goes onto (the app: the general one).
pub type Board = Arc<dyn Fn() -> Retained<NSPasteboard> + Send + Sync>;
/// Run a job once a copy's time is up (the app: `CLEAR_AFTER` on the wall clock).
pub type Arm = Arc<dyn Fn(Job) + Send + Sync>;

/// What the waiting caller and the main thread agree on about one write.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Answer {
    Waiting,
    Written,
    /// The caller stopped waiting: the write must not happen.
    Abandoned,
}

/// Remembers the latest code's `changeCount` until it is cleared. Every read and write of
/// the slot happens on the main thread, so a write, a timer's clear and the clear at exit
/// are serialized there.
pub struct Clearer {
    pending: Mutex<Option<isize>>,
}

impl Clearer {
    pub const fn new() -> Clearer {
        Clearer { pending: Mutex::new(None) }
    }

    /// Put `code` on the board (on the main thread, waited for up to `answer_within`) and
    /// arm its clear. Call from a background thread.
    pub fn put_and_clear_later(
        &'static self,
        code: String,
        on_main: OnMain,
        board: Board,
        arm: Arm,
        answer_within: Duration,
    ) -> Result<(), String> {
        let answer = Arc::new((Mutex::new(Answer::Waiting), Condvar::new()));
        let job = {
            let answer = answer.clone();
            let on_main = on_main.clone();
            Box::new(move || {
                let (lock, cv) = &*answer;
                let mut st = lock.lock().unwrap();
                if *st == Answer::Abandoned {
                    // Too late: the caller has already said the copy failed.
                    return;
                }
                let count = self.wrote(&board(), &code);
                arm(Box::new(move || {
                    let _ = on_main(Box::new(move || {
                        self.due(&board(), count);
                    }));
                }));
                *st = Answer::Written;
                cv.notify_all();
            })
        };
        on_main(job)?;
        let (lock, cv) = &*answer;
        let st = lock.lock().unwrap();
        let (mut st, _) = cv
            .wait_timeout_while(st, answer_within, |s| *s == Answer::Waiting)
            .unwrap();
        if *st == Answer::Written {
            return Ok(());
        }
        *st = Answer::Abandoned;
        Err("the pasteboard did not answer".into())
    }

    /// On the main thread: write `code` and remember it as the latest.
    fn wrote(&self, pb: &NSPasteboard, code: &str) -> isize {
        let count = put_secret(pb, code);
        *self.pending.lock().unwrap() = Some(count);
        count
    }

    /// On the main thread, when the copy that left `count` is due: clear it if it is still
    /// the latest code (compared and taken under one lock) and nothing was copied since.
    /// A later code is left for its own timer. Whether it cleared.
    pub fn due(&self, pb: &NSPasteboard, count: isize) -> bool {
        let mut pending = self.pending.lock().unwrap();
        if *pending != Some(count) {
            return false;
        }
        *pending = None;
        clear_if_unchanged(pb, count)
    }

    /// At exit (on the main thread): the latest code, if still pending, cleared if untouched.
    pub fn at_exit(&self, pb: &NSPasteboard) -> bool {
        match self.pending.lock().unwrap().take() {
            Some(count) => clear_if_unchanged(pb, count),
            None => false,
        }
    }
}

impl Default for Clearer {
    fn default() -> Self {
        Clearer::new()
    }
}

/// The app's one clearer, for the general pasteboard.
static CLEARER: Clearer = Clearer::new();

/// Put a pairing code on the GENERAL pasteboard (on the main thread, waited for), then
/// clear it `CLEAR_AFTER` later if untouched. Call from a background thread.
pub fn put_and_clear_later(app: &tauri::AppHandle, code: String) -> Result<(), String> {
    let handle = app.clone();
    let on_main: OnMain = Arc::new(move |job: Job| handle.run_on_main_thread(job).map_err(|e| e.to_string()));
    let arm: Arm = Arc::new(|clear: Job| {
        let due = SystemTime::now() + CLEAR_AFTER;
        std::thread::spawn(move || {
            while SystemTime::now() < due {
                std::thread::sleep(Duration::from_secs(1));
            }
            clear();
        });
    });
    CLEARER.put_and_clear_later(code, on_main, Arc::new(NSPasteboard::generalPasteboard), arm, ANSWER_WITHIN)
}

/// At exit (`RunEvent::Exit`, on the main thread): the latest code still pending is cleared
/// if untouched — a quit inside the two minutes must not leave it behind.
pub fn clear_on_exit() {
    CLEARER.at_exit(&NSPasteboard::generalPasteboard());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn string_on(pb: &NSPasteboard) -> Option<String> {
        // SAFETY: an immutable AppKit static.
        let string_type = unsafe { NSPasteboardTypeString };
        pb.stringForType(string_type).map(|s| s.to_string())
    }

    /// A private, uniquely named pasteboard — never the general one — found again by its
    /// name from any thread, and released when the test is done (`releaseGlobally` is
    /// `oneway`, so objc2-app-kit has no binding for it).
    struct Private {
        name: String,
    }

    impl Private {
        fn new() -> Private {
            let pb = NSPasteboard::pasteboardWithUniqueName();
            let name = pb.name().to_string();
            assert!(!name.contains("Apple CFPasteboard general"), "{name}");
            Private { name }
        }
        fn get(&self) -> Retained<NSPasteboard> {
            NSPasteboard::pasteboardWithName(&NSString::from_str(&self.name))
        }
        fn board(&self) -> Board {
            let name = self.name.clone();
            Arc::new(move || NSPasteboard::pasteboardWithName(&NSString::from_str(&name)))
        }
        fn user_copies(&self, text: &str) {
            let pb = self.get();
            pb.clearContents();
            // SAFETY: an immutable AppKit static.
            pb.setString_forType(&NSString::from_str(text), unsafe { NSPasteboardTypeString });
        }
    }

    impl Drop for Private {
        fn drop(&mut self) {
            let pb = self.get();
            // SAFETY: a pasteboard this test created; released once.
            let _: () = unsafe { objc2::msg_send![&*pb, releaseGlobally] };
        }
    }

    /// The seams as the tests drive them: a "main thread" that runs each job inline, and a
    /// timer the test fires by hand — `timers[i]` is the i-th copy's clear.
    struct Rig {
        pb: Private,
        clearer: &'static Clearer,
        timers: Arc<Mutex<Vec<Option<Job>>>>,
    }

    impl Rig {
        fn new() -> Rig {
            Rig {
                pb: Private::new(),
                clearer: Box::leak(Box::new(Clearer::new())),
                timers: Arc::new(Mutex::new(Vec::new())),
            }
        }
        fn inline() -> OnMain {
            Arc::new(|job: Job| {
                job();
                Ok(())
            })
        }
        fn arm(&self) -> Arm {
            let timers = self.timers.clone();
            Arc::new(move |clear: Job| timers.lock().unwrap().push(Some(clear)))
        }
        fn copy(&self, code: &str) -> Result<(), String> {
            self.clearer
                .put_and_clear_later(code.into(), Rig::inline(), self.pb.board(), self.arm(), Duration::from_secs(5))
        }
        /// The i-th copy's two minutes are up.
        fn fire(&self, i: usize) {
            let clear = self.timers.lock().unwrap()[i].take().expect("each timer fires once");
            clear();
        }
    }

    #[test]
    fn a_pairing_code_goes_out_concealed_and_transient_and_is_cleared_only_if_untouched() {
        let p = Private::new();
        let pb = p.get();
        let count = put_secret(&pb, "pfpair1-test");
        assert_eq!(string_on(&pb).as_deref(), Some("pfpair1-test"));
        let types: Vec<String> = pb.types().map(|a| a.iter().map(|t| t.to_string()).collect()).unwrap_or_default();
        for want in [CONCEALED, TRANSIENT] {
            assert!(types.iter().any(|t| t == want), "{want} missing from {types:?}");
        }
        // Something else copied since: left alone.
        p.user_copies("the user's own");
        assert!(!clear_if_unchanged(&pb, count));
        assert_eq!(string_on(&pb).as_deref(), Some("the user's own"));
        // Untouched: cleared.
        let count = put_secret(&pb, "pfpair1-again");
        assert!(clear_if_unchanged(&pb, count));
        assert_eq!(string_on(&pb), None);
    }

    /// One copy, its two minutes up: cleared. One copy and then the user's own: the user's
    /// stays. One copy and a quit: cleared at exit.
    #[test]
    fn a_copy_is_cleared_when_due_unless_something_was_copied_since() {
        let r = Rig::new();
        r.copy("pfpair1-only").unwrap();
        assert_eq!(string_on(&r.pb.get()).as_deref(), Some("pfpair1-only"));
        r.fire(0);
        assert_eq!(string_on(&r.pb.get()), None, "cleared when due");

        let r = Rig::new();
        r.copy("pfpair1-only").unwrap();
        r.pb.user_copies("mine");
        r.fire(0);
        assert_eq!(string_on(&r.pb.get()).as_deref(), Some("mine"), "the user's copy is left alone");

        let r = Rig::new();
        r.copy("pfpair1-only").unwrap();
        assert!(r.clearer.at_exit(&r.pb.get()));
        assert_eq!(string_on(&r.pb.get()), None, "a quit inside the two minutes clears it");
    }

    /// The review's major (three times over): a SECOND copy inside the two minutes. The first
    /// copy's timer must leave the second code alone (it is not its code) — and must not
    /// empty the slot under it, or neither the second timer nor a quit ever clears it.
    #[test]
    fn a_second_copy_inside_the_two_minutes_is_still_cleared_after_its_own() {
        let r = Rig::new();
        r.copy("pfpair1-first").unwrap();
        r.copy("pfpair1-second").unwrap();
        r.fire(0);
        assert_eq!(string_on(&r.pb.get()).as_deref(), Some("pfpair1-second"), "the first timer leaves the second code");
        r.fire(1);
        assert_eq!(string_on(&r.pb.get()), None, "the second code is cleared after ITS two minutes");

        // …and a quit after the first timer still clears the second code.
        let r = Rig::new();
        r.copy("pfpair1-first").unwrap();
        r.copy("pfpair1-second").unwrap();
        r.fire(0);
        assert!(r.clearer.at_exit(&r.pb.get()));
        assert_eq!(string_on(&r.pb.get()), None, "the quit clears the second code");

        // The timers in the other order clear it too.
        let r = Rig::new();
        r.copy("pfpair1-first").unwrap();
        r.copy("pfpair1-second").unwrap();
        r.fire(1);
        assert_eq!(string_on(&r.pb.get()), None);
        r.fire(0);
        assert_eq!(string_on(&r.pb.get()), None);
    }

    /// The late write: the main thread answers only after the caller gave up waiting. The
    /// caller says the copy failed — so the code must not reach the pasteboard at all (it
    /// would have no clear armed and nobody told it was there).
    #[test]
    fn a_write_that_lands_after_the_caller_gave_up_never_happens() {
        let r = Rig::new();
        r.pb.user_copies("before");
        let parked: Arc<Mutex<Option<Job>>> = Arc::new(Mutex::new(None));
        let late: OnMain = {
            let parked = parked.clone();
            Arc::new(move |job: Job| {
                *parked.lock().unwrap() = Some(job);
                Ok(())
            })
        };
        let out = r.clearer.put_and_clear_later(
            "pfpair1-late".into(),
            late,
            r.pb.board(),
            r.arm(),
            Duration::from_millis(30),
        );
        assert_eq!(out, Err("the pasteboard did not answer".to_string()));
        // Now the main thread gets round to it.
        let job = parked.lock().unwrap().take().expect("the job was queued");
        job();
        assert_eq!(string_on(&r.pb.get()).as_deref(), Some("before"), "the late write did not happen");
        assert!(r.timers.lock().unwrap().is_empty(), "and armed nothing");
        assert!(!r.clearer.at_exit(&r.pb.get()), "and left nothing pending");
    }
}
