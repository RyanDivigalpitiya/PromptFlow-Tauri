//! The iOS half of the sync triggers (Phase 8.4): where the lifecycle, the background task
//! and the network path come from. Every decision is `pacer.rs`'s (pure, host-tested); this
//! file only feeds it UIKit's and Network.framework's signals and holds the task.
//!
//! - **The lifecycle comes from UIApplication's notifications** (will-resign-active,
//!   did-enter-background, will-enter-foreground, did-become-active), observed on the main
//!   queue for the life of the process — not tao's window events, which never report
//!   did-enter-background and also report a key-window change as `Focused`
//!   (attack-platform M1). `pacer::lifecycle_step` turns each into a flush, a background or
//!   a foreground.
//! - **The background task** (`beginBackgroundTaskWithName:expirationHandler:`) is begun
//!   on the main thread for every flush and ended EXACTLY once — by the flush's `done` on
//!   the sync thread, or by the expiration handler, whichever comes first (`BgSlot`, a
//!   swap). `endBackgroundTask:` is NS_SWIFT_NONISOLATED, so the sync thread ends it
//!   directly through the cached shared application, without depending on the main run
//!   loop being serviced in the background.
//! - **The network path** (`nw_path_monitor`, raw FFI; `Network.framework` is listed in
//!   gen/apple/project.yml, since a Rust staticlib's `#[link]` does not reach Xcode's final
//!   link): its first callback is the baseline; a later usable path that differs nudges
//!   `NetworkChanged`.
//!
//! There is no `UIBackgroundModes` and no BGTask: nothing syncs while the app is closed.
#![cfg(target_os = "ios")]

use crate::pacer::{flush_budget, lifecycle_step, path_change_nudges, AppEvent, AppState, BgSlot, Flushed, LifecycleAction, PathKey};
use crate::sync::{self, Nudge};
use crate::sync_trace;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue, NSString};
use objc2_ui_kit::{
    UIApplication, UIApplicationDidBecomeActiveNotification, UIApplicationDidEnterBackgroundNotification,
    UIApplicationWillEnterForegroundNotification, UIApplicationWillResignActiveNotification,
    UIBackgroundTaskInvalid,
};
use std::ffi::{c_char, c_int, c_void};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Where the app is, as far as sync cares (`pacer::lifecycle_step`). A cold launch is
/// `Active`: its own will-enter-foreground is not a return from the background.
static STATE: Mutex<AppState> = Mutex::new(AppState::Active);
/// A flush (and its background task) is running — a did-enter-background that arrives
/// during the resign-active flush backgrounds the pacer without starting a second one.
static FLUSHING: AtomicBool = AtomicBool::new(false);
/// `UIApplication.sharedApplication`, cached on the main thread: the singleton is never
/// freed, and the sync thread ends the background task through it.
static APP: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());

/// Start observing the lifecycle and the network path. Call once, on the main thread
/// (`setup`).
pub fn start() {
    observe_lifecycle();
    start_network_watch();
}

fn observe_lifecycle() {
    let center = NSNotificationCenter::defaultCenter();
    let main = NSOperationQueue::mainQueue();
    // SAFETY: immutable NSString statics exported by UIKit.
    let names = unsafe {
        [
            (UIApplicationWillResignActiveNotification, AppEvent::WillResignActive),
            (UIApplicationDidEnterBackgroundNotification, AppEvent::DidEnterBackground),
            (UIApplicationWillEnterForegroundNotification, AppEvent::WillEnterForeground),
            (UIApplicationDidBecomeActiveNotification, AppEvent::DidBecomeActive),
        ]
    };
    for (name, event) in names {
        let block = RcBlock::new(move |_n: NonNull<NSNotification>| on_event(event));
        // SAFETY: the block is Send-safe (it touches only statics and thread-safe calls)
        // and is delivered on the main queue; no object filter.
        let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, Some(&main), &block) };
        // Observed for the life of the process: the token is never removed.
        std::mem::forget(token);
    }
}

fn on_event(event: AppEvent) {
    let action = {
        let mut state = STATE.lock().unwrap();
        lifecycle_step(&mut state, event)
    };
    sync_trace!("lifecycle {event:?} -> {action:?}");
    match action {
        Some(LifecycleAction::Flush) => begin_flush(false),
        Some(LifecycleAction::Background) if FLUSHING.load(Ordering::Acquire) => sync::nudge(Nudge::Backgrounded),
        Some(LifecycleAction::Background) => begin_flush(true),
        Some(LifecycleAction::Foreground) => sync::nudge(Nudge::Foreground),
        None => {}
    }
}

/// Begin a background task and flush what is owed within the time iOS grants — staying in
/// the foreground (resign-active) or going to the background. The task is ended exactly
/// once, by the flush's `done` or by the expiration handler. The flush nudge is sent even
/// when no task could be begun (budget zero), so the pacer still learns where the app is.
fn begin_flush(background: bool) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let ui: Retained<UIApplication> = UIApplication::sharedApplication(mtm);
    APP.store(Retained::as_ptr(&ui) as *mut AnyObject, Ordering::Release);
    // SAFETY: an immutable UIKit static.
    let invalid = unsafe { UIBackgroundTaskInvalid };
    let slot = Arc::new(BgSlot::new(invalid));
    let end: Arc<dyn Fn(&'static str) + Send + Sync> = {
        let slot = slot.clone();
        Arc::new(move |why: &'static str| {
            if let Some(id) = slot.take() {
                let app = APP.load(Ordering::Acquire);
                // SAFETY: the shared application is never freed; endBackgroundTask: is
                // NS_SWIFT_NONISOLATED (callable from any thread).
                if let Some(app) = unsafe { app.as_ref() } {
                    let _: () = unsafe { objc2::msg_send![app, endBackgroundTask: id] };
                }
                FLUSHING.store(false, Ordering::Release);
                sync_trace!("task end {why}");
            }
        })
    };
    let on_expiry = end.clone();
    let expire = RcBlock::new(move || on_expiry("expired"));
    let id = ui.beginBackgroundTaskWithName_expirationHandler(Some(&NSString::from_str("pf-sync-flush")), Some(&*expire));
    slot.set(id);
    let budget = if id != invalid {
        FLUSHING.store(true, Ordering::Release);
        flush_budget(ui.backgroundTimeRemaining())
    } else {
        Duration::ZERO
    };
    sync_trace!("flush begin budget={}ms task={} background={background}", budget.as_millis(), id != invalid);
    let started = Instant::now();
    let done = move |r: Flushed| {
        sync_trace!("flush end {r:?} {}ms", started.elapsed().as_millis());
        end("done");
    };
    if background {
        sync::flush(started + budget, done);
    } else {
        sync::flush_in_foreground(started + budget, done);
    }
}

// MARK: - The network path (Network.framework, raw)

#[link(name = "Network", kind = "framework")]
extern "C" {
    fn nw_path_monitor_create() -> *mut c_void;
    fn nw_path_monitor_set_update_handler(monitor: *mut c_void, handler: &block2::DynBlock<dyn Fn(*mut c_void)>);
    fn nw_path_monitor_set_queue(monitor: *mut c_void, queue: *mut c_void);
    fn nw_path_monitor_start(monitor: *mut c_void);
    fn nw_path_get_status(path: *mut c_void) -> c_int;
    fn nw_path_uses_interface_type(path: *mut c_void, interface_type: c_int) -> bool;
}

extern "C" {
    fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> *mut c_void;
}

const NW_PATH_STATUS_SATISFIED: c_int = 1;
const NW_INTERFACE_WIFI: c_int = 1;
const NW_INTERFACE_CELLULAR: c_int = 2;
const NW_INTERFACE_WIRED: c_int = 3;

static LAST_PATH: Mutex<Option<PathKey>> = Mutex::new(None);

fn start_network_watch() {
    let handler = RcBlock::new(|path: *mut c_void| {
        if path.is_null() {
            return;
        }
        // SAFETY: `path` is the nw_path_t the monitor hands its handler, valid for the call.
        let next = unsafe {
            PathKey {
                satisfied: nw_path_get_status(path) == NW_PATH_STATUS_SATISFIED,
                wifi: nw_path_uses_interface_type(path, NW_INTERFACE_WIFI),
                cellular: nw_path_uses_interface_type(path, NW_INTERFACE_CELLULAR),
                wired: nw_path_uses_interface_type(path, NW_INTERFACE_WIRED),
            }
        };
        let prev = LAST_PATH.lock().unwrap().replace(next);
        let nudges = path_change_nudges(prev, next);
        if prev.is_none() {
            sync_trace!("net baseline {next:?}");
        } else {
            sync_trace!("net change {next:?} nudge={nudges}");
        }
        if nudges {
            sync::nudge(Nudge::NetworkChanged);
        }
    });
    // SAFETY: the monitor and its serial queue are created here and kept for the life of
    // the process (never released); the queue is set before the start, as the header asks;
    // the handler block is copied by the monitor and also kept alive below.
    unsafe {
        let monitor = nw_path_monitor_create();
        if monitor.is_null() {
            return;
        }
        let queue = dispatch_queue_create(c"pf.netwatch".as_ptr(), std::ptr::null());
        nw_path_monitor_set_update_handler(monitor, &handler);
        nw_path_monitor_set_queue(monitor, queue);
        nw_path_monitor_start(monitor);
    }
    std::mem::forget(handler);
}

// MARK: - The pasteboard a pairing code was pasted from (attack-security m6)

/// `UIPasteboard.generalPasteboard.changeCount` — read on the main thread (reading it
/// raises no paste banner). `None` when the main thread did not answer.
pub fn pasteboard_count(app: &tauri::AppHandle) -> Option<isize> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let pb = objc2_ui_kit::UIPasteboard::generalPasteboard();
        // SAFETY: on the main thread.
        let _ = tx.send(unsafe { pb.changeCount() });
    })
    .ok()?;
    rx.recv_timeout(Duration::from_secs(5)).ok()
}

/// Once paired, the code comes off the iPad's pasteboard — only if nothing was copied
/// since it was pasted: `count` is the one read when the code was pasted
/// (`commands::paste_mark`) and carried through the ask, never re-read at "Replace and
/// pair" — so whatever the user copied after the paste is left alone.
pub fn clear_pasteboard_if_unchanged(app: &tauri::AppHandle, count: isize) {
    let _ = app.run_on_main_thread(move || {
        let pb = objc2_ui_kit::UIPasteboard::generalPasteboard();
        // SAFETY: on the main thread; an empty item list is a valid one.
        unsafe {
            if pb.changeCount() == count {
                pb.setItems(&objc2_foundation::NSArray::new());
                sync_trace!("pasteboard cleared");
            }
        }
    });
}
