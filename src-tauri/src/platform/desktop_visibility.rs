//! "In the foreground", on the Mac (Phase 14, design-p14 D14.11, §4.2.5): some part of some
//! PromptFlow window is VISIBLE on screen — `NSApplication.occlusionState` contains
//! `NSApplicationOcclusionStateVisible` — so the gate's own scene works: the Mac and the iPad
//! side by side, Ryan typing on the iPad, the Mac's window visible but not frontmost.
//!
//! It gates ONLY live updates' waiter: it hands `sync::set_visible` a boolean, which nudges the
//! loop's live controller (`Nudge::Live`) and nothing else — never the pacer's foreground,
//! never the poll, never a cycle (the desktop has always polled while covered).
//!
//! Read at `setup`'s end (after the window is shown — it is created hidden), on AppKit's
//! occlusion notification, on every window focus (`platform::on_run_event`) and after every
//! cycle (`sync`'s hooks), so a lagging or a missed notification costs at most one poll. Beside
//! them, the workspace's sleep and wake: at will-sleep the gate closes (a held socket would not
//! survive the sleep), and at did-wake the state is read again. `VISIBLE` starts true.
//!
//! ⚠ Nothing in the suites EXECUTES this file (the GUI app reads the login Keychain, and no
//! test has AppKit): `visible_from` is unit-tested; the observer's first real run is an OWED,
//! ATTENDED check before deploy day (design-p14 §8.6 (a)–(b)), with `PROMPTFLOW_SYNC_TRACE=1`
//! reading the `live visible=… from=…` lines.

use crate::sync_trace;
use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSApplication, NSApplicationDidChangeOcclusionStateNotification, NSApplicationOcclusionState,
    NSWorkspace, NSWorkspaceDidWakeNotification, NSWorkspaceWillSleepNotification,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue};
use std::ptr::NonNull;

/// Whether an occlusion state says a window is visible — the Visible bit (`1 << 1`), and only
/// that bit. Pure, so an inverted mask fails `cargo test`.
pub fn visible_from(state: NSApplicationOcclusionState) -> bool {
    state.contains(NSApplicationOcclusionState::Visible)
}

/// Read the occlusion state now and hand it to the loop (main thread only; elsewhere nothing).
pub fn reread(from: &'static str) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let v = visible_from(NSApplication::sharedApplication(mtm).occlusionState());
    sync_trace!("live visible={} from={from}", u8::from(v));
    crate::sync::set_visible(v);
}

/// Called ONCE, as `platform::desktop::setup`'s last statement (after `main.show()`): one read,
/// then the observers, kept for the life of the process.
pub fn install(_mtm: MainThreadMarker) {
    reread("setup");
    let main = NSOperationQueue::mainQueue();
    let occlusion = RcBlock::new(|_n: NonNull<NSNotification>| reread("notify"));
    // SAFETY: an immutable AppKit static; the block touches only the main thread's AppKit
    // (it is delivered on the main queue) and the loop's thread-safe nudge.
    let token = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSApplicationDidChangeOcclusionStateNotification),
            None,
            Some(&main),
            &occlusion,
        )
    };
    std::mem::forget(token);
    // The workspace's own centre (NOT the default one) posts sleep and wake.
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let sleep = RcBlock::new(|_n: NonNull<NSNotification>| {
        sync_trace!("live visible=0 from=sleep");
        crate::sync::set_visible(false);
    });
    let wake = RcBlock::new(|_n: NonNull<NSNotification>| reread("wake"));
    // SAFETY: immutable AppKit statics; both blocks run on the main queue and touch only the
    // loop's thread-safe atomics and nudge (and, at wake, the main thread's AppKit).
    let tokens = unsafe {
        [
            center.addObserverForName_object_queue_usingBlock(Some(NSWorkspaceWillSleepNotification), None, Some(&main), &sleep),
            center.addObserverForName_object_queue_usingBlock(Some(NSWorkspaceDidWakeNotification), None, Some(&main), &wake),
        ]
    };
    std::mem::forget(tokens);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// M14.35: the Visible bit and only it — `0` → false, `2` → true, `3` → true, and every
    /// other single bit (and all of them together, less Visible) → false.
    #[test]
    fn visible_from_reads_the_visible_bit() {
        let s = |raw: usize| NSApplicationOcclusionState(raw as _);
        assert!(!visible_from(s(0)));
        assert!(visible_from(s(2)));
        assert!(visible_from(s(3)));
        for bit in (0..usize::BITS).filter(|b| *b != 1) {
            assert!(!visible_from(s(1usize << bit)), "bit {bit} alone is not Visible");
        }
        assert!(!visible_from(s(!2usize)), "every bit but Visible");
        assert!(visible_from(s(usize::MAX)));
    }

    /// The observer serves live updates ONLY: the file's code sends the loop nothing but the
    /// visibility (`set_visible`, i.e. `Nudge::Live`) — no `Now`, no `Foreground`, no cycle, no
    /// broadcast — so visibility can never move a cycle or the poll (M14.16); and `install` is
    /// the LAST call of `desktop::setup`, after the window is shown.
    #[test]
    fn the_mac_observes_visibility_only_for_live_updates() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/platform");
        let code = |f: &str| -> String {
            std::fs::read_to_string(src.join(f))
                .unwrap()
                .lines()
                .map(|l| l.split("//").next().unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let me = code("desktop_visibility.rs");
        let me = &me[..me.find(concat!("#[cfg(", "test)]")).unwrap()];
        for banned in [concat!("Nudge", "::"), concat!("nudge", "("), concat!("broadcast", "_local"), concat!(".em", "it(")] {
            assert!(!me.contains(banned), "desktop_visibility.rs names {banned}");
        }
        assert!(me.contains(concat!("sync::set_", "visible(")), "it hands the loop the visibility");
        let desktop = code("desktop.rs");
        let at = desktop.find(concat!("pub fn ", "setup(")).expect("desktop.rs has setup");
        let body = &desktop[at..];
        let end = body.find("\n}\n").expect("setup ends");
        let body = &body[..end];
        let show = body.find(concat!("main.", "show()")).expect("setup shows the window");
        let install = body.find(concat!("desktop_visibility::", "install(")).expect("setup installs the observer");
        assert!(install > show, "the observer is installed after the window is shown");
        let after: Vec<&str> = body[install..].lines().skip(1).map(str::trim).filter(|l| !l.is_empty()).collect();
        assert!(
            after.iter().all(|l| *l == "}" || *l == concat!("Ok(", "())")),
            "install is setup's last call; after it: {after:?}"
        );
    }
}
