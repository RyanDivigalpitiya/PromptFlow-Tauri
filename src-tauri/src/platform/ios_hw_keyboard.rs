//! A hardware keyboard, as GameController sees it (gate 4's G4-1): the `hardware` reading every
//! `input://keyboard` payload carries (`ios_keyboard::judge_and_apply`).
//!
//! Why it is needed. On the iPad the soft keyboard's own hide key (bottom right) puts the keyboard
//! down and leaves the row's editor focused, with no page event before it, and attaching the folio
//! while a row is being edited does exactly the same as the page sees it: a soft keyboard's hide
//! (a WillChangeFrame below the screen and a WillHide), the editor still focused, nothing docked.
//! Ryan's gate 4 log has both (the hide key at t 1402727; the folio at t 8397843 and 8437788). The
//! first should end the edit, as the toolbar's Dismiss does; the second must not — he goes on
//! typing on the folio. The keyboard's frame cannot tell them apart, so the page is told whether a
//! hardware keyboard is connected, and ends the edit only when none is (`src/state/keyboard.ts`).
//!
//! The signal, and why this one (the iOS 26.5 SDK's headers and Apple's documentation):
//! - `GCKeyboard.coalescedKeyboard` (GameController, iOS 14; `GCKeyboard.h`: "Keyboard object that
//!   represents all keyboards connected to the device"; nil when none is) and its
//!   `GCKeyboardDidConnectNotification` / `GCKeyboardDidDisconnectNotification` ("delivered once
//!   until last keyboard disconnects"). Public, documented as "the keyboard currently connected to
//!   the device", and a CONNECTION reading — the folio's keyboard is there from the moment it
//!   attaches, before a key is pressed.
//! - Not `UITextInputContext.current.isHardwareKeyboardInputExpected` (UIKit, iOS 16.4): it is a
//!   hint an app SETS, and as read it changes only at the first key press after a keyboard attaches
//!   (a developer's report on the Apple forums, thread 758096), so at the folio's hide it would
//!   still say "none" — the one wrong answer that ends an edit under the folio.
//! - Not the keyboard notifications' userInfo: UIKit's documented keys are the frames, the
//!   animation and `UIKeyboardIsLocalUserInfoKey` (`UIWindow.h`); none says why the keyboard went.
//! - Not `+[UIKeyboard isInHardwareKeyboardMode]`: private. A DEBUG build reads it beside
//!   GameController's answer (the payload's `uikitHw`, the trace's `hw=`), so a device re-check can
//!   see whether the two agree at the folio's hide; a release build never sends it.
//!
//! What is not known until the device says (gate 4's re-check): whether GameController reports the
//! folio's keyboard before UIKit posts the hide it causes. The page therefore waits a grace before
//! it ends the edit (`HIDE_END_GRACE_MS`), and a connect inside it reaches the page at once: the
//! notification runs `ios_keyboard::rejudge`, which re-sends the payload when the reading changed
//! (`keyboard_model::must_tell`). Every reading is recorded (the `kb` record's `hw`), so the order
//! is on record either way. A Smart Keyboard Folio folded back is reported as connected (another
//! developer's report): the hide key then leaves the editor focused, as before this fix — the safe
//! side.
//!
//! The simulator cannot answer it: there GameController reports a keyboard ALWAYS — in soft mode
//! too (`simkeys hwkb:off`, a soft keyboard up, UIKit's own mode 0, `gc=1`), the simulator's HID
//! keyboard being attached whatever UIKit makes of it (measured in the Phase 12 check's `hidekey`
//! group, iOS 26.5). So a DEBUG build has the spike harness's `kb-gc-none` / `kb-gc-real`
//! (`force_none`): the reading forced to "none", so the check drives the real hide key through the
//! page's end of the edit, and given back. A release build has no override.
//!
//! GameController is loaded at run time (`dlopen` of the system framework's binary): the Xcode
//! project links no framework for it, and the class and its two notification names are looked up
//! in it. It is started at the first page load (`start`, from `ios_keyboard::attach`), well before
//! any keyboard, by asking `coalescedKeyboard` once, so GameController's own watch is running when
//! the first keyboard notification asks again.

use std::ffi::{c_void, CStr};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU8, Ordering};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject};
use objc2::msg_send;
use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue, NSString};

use crate::keyboard_model;

/// GameController's binary: a public system framework, loaded at run time.
const FRAMEWORK: &CStr = c"/System/Library/Frameworks/GameController.framework/GameController";

/// The framework's handle once loaded (null until then, or when it would not load).
static HANDLE: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
/// `start` ran (once per process).
static STARTED: AtomicBool = AtomicBool::new(false);
/// GameController's last keyboard notification: 0 none yet, 1 a connect, 2 a disconnect.
static NOTED: AtomicU8 = AtomicU8::new(0);
/// DEBUG builds only: the spike harness's `kb-gc-none` — the reading forced to "none" (`force_none`).
#[cfg(debug_assertions)]
static FORCE_NONE: AtomicBool = AtomicBool::new(false);

/// The framework's handle, loading it the first time (main thread: `start` and the keyboard
/// handler both run there).
fn handle() -> Option<NonNull<c_void>> {
    if let Some(h) = NonNull::new(HANDLE.load(Ordering::Acquire)) {
        return Some(h);
    }
    // SAFETY: dlopen of a system framework's binary by its absolute path; RTLD_LAZY. A failure is a
    // null handle, which the caller takes as "GameController could not be asked".
    let h = unsafe { libc::dlopen(FRAMEWORK.as_ptr(), libc::RTLD_LAZY) };
    HANDLE.store(h, Ordering::Release);
    NonNull::new(h)
}

/// `GCKeyboard.coalescedKeyboard`: `Some(true)` when it answers a keyboard, `Some(false)` when it
/// answers none, `None` when GameController could not be loaded or has no `GCKeyboard`.
fn coalesced() -> Option<bool> {
    handle()?;
    let cls = AnyClass::get(c"GCKeyboard")?;
    // SAFETY: `+[GCKeyboard coalescedKeyboard]` (iOS 14, within the deployment target) takes
    // nothing and answers a nullable GCKeyboard.
    let kb: Option<Retained<AnyObject>> = unsafe { msg_send![cls, coalescedKeyboard] };
    Some(kb.is_some())
}

/// The payload's `hardware`: GameController's two readings (`keyboard_model::hardware_keyboard`) —
/// or, in a DEBUG build while the harness forces it (`force_none`), "none".
pub(super) fn connected() -> Option<bool> {
    #[cfg(debug_assertions)]
    if FORCE_NONE.load(Ordering::Acquire) {
        return Some(false);
    }
    let noted = match NOTED.load(Ordering::Acquire) {
        1 => Some(true),
        2 => Some(false),
        _ => None,
    };
    keyboard_model::hardware_keyboard(coalesced(), noted)
}

/// Start watching for a hardware keyboard — once, at the first page load (`ios_keyboard::attach`),
/// on the main thread: GameController loaded, its keyboard connect and disconnect observed on the
/// MAIN queue (each runs `ios_keyboard::rejudge`, main thread only, which re-sends the payload when
/// the reading changed), and `coalescedKeyboard` asked once so its watch is already running.
pub(super) fn start() {
    if STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    let Some(h) = handle() else {
        #[cfg(debug_assertions)]
        super::ios_input::trace("[pf-kb] gc unavailable: GameController did not load");
        return;
    };
    let center = NSNotificationCenter::defaultCenter();
    let main = NSOperationQueue::mainQueue();
    for (symbol, connect) in [(c"GCKeyboardDidConnectNotification", true), (c"GCKeyboardDidDisconnectNotification", false)] {
        // SAFETY: dlsym in a loaded image's handle; the symbol is an exported `NSString *const`, so
        // the address found holds the string's pointer (null checked at both steps).
        let name: Option<&NSString> = unsafe {
            let at = libc::dlsym(h.as_ptr(), symbol.as_ptr()) as *const *const NSString;
            if at.is_null() {
                None
            } else {
                (*at).as_ref()
            }
        };
        let Some(name) = name else { continue };
        let block = RcBlock::new(move |_n: NonNull<NSNotification>| {
            let _ = std::panic::catch_unwind(|| on_keyboard_connection(connect));
        });
        // SAFETY: the block touches statics and main-thread state, and is delivered on the main
        // queue; no object filter (the notification's object is the GCKeyboard).
        let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, Some(&main), &block) };
        // Observed for the life of the process: the token is never removed.
        std::mem::forget(token);
    }
    let _now = coalesced();
    #[cfg(debug_assertions)]
    super::ios_input::trace(&format!("[pf-kb] gc start coalesced={}", flag(_now)));
}

/// GameController's keyboard connected (`true`) or the last one disconnected: kept, and the
/// keyboard judged again so a changed reading reaches the page (`keyboard_model::must_tell`).
fn on_keyboard_connection(connect: bool) {
    NOTED.store(if connect { 1 } else { 2 }, Ordering::Release);
    #[cfg(debug_assertions)]
    super::ios_input::trace(&format!("[pf-kb] gc {} coalesced={}", if connect { "connect" } else { "disconnect" }, flag(coalesced())));
    super::ios_keyboard::rejudge("hwkb");
}

/// The spike harness's `kb-gc-none` (`on`) and `kb-gc-real` (DEBUG builds only; the Phase 12 check's
/// `hidekey` group): GameController's reading forced to "none", or given back — the simulator's
/// GameController reports a keyboard even in soft mode, so without it the check could not drive the
/// hide key through the page's end of the edit. The keyboard is judged again at once, so the page
/// hears the new reading.
#[cfg(debug_assertions)]
pub(super) fn force_none(on: bool) {
    FORCE_NONE.store(on, Ordering::Release);
    super::ios_input::trace(&format!("[pf-kb] gc override {}", if on { "none" } else { "real" }));
    super::ios_keyboard::rejudge("hwkb");
}

/// A reading in a trace line: `1`, `0`, or `?` for none.
#[cfg(debug_assertions)]
pub(super) fn flag(v: Option<bool>) -> &'static str {
    match v {
        Some(true) => "1",
        Some(false) => "0",
        None => "?",
    }
}
