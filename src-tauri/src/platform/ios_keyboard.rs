//! The soft keyboard, native half (mobile plan 12.2; design-p12 §4.1, D12.1, D12.2): UIKit's
//! keyboard notifications observed, the keyboard's frame judged on the SCREEN
//! (`crate::keyboard_model`), and ONE `input://keyboard` event to the page per notification.
//!
//! D12.1 — the web view ends at the keyboard: for a docked SOFT keyboard (on the screen: touching
//! its bottom, ≥ 95 % of its width, at least `SOFT_KEYBOARD_MIN_PX` tall) the handler animates the
//! WKWebView's frame height to end at the keyboard's top, inside the keyboard's own animation
//! (its duration and curve), so the page's layout viewport IS the visible area and every surface
//! follows with no page-side geometry. A hardware keyboard's docked bar and a floating keyboard
//! never resize it (the page clears a bar itself: `--pf-kb-cover`). And at every page load
//! (`attach`) the web view's ROOT scroll view is locked (`scrollEnabled = NO`): WebKit's UI-side
//! reveal still subtracts the keyboard's whole height from the shortened bounds and re-enables the
//! root pan while a keyboard is docked, so without the lock a docked frame CHANGE (a rotation, a
//! keyboard switch) would pan the page; locked, `-_scrollToAndRevealSelectionIfNeeded` and
//! `-_scrollToRect:` return at their first line and nothing scrolls the root.
//!
//! (Phase 12's C1 measured first: the observer parsed, converted, traced and emitted with no frame
//! change and no lock, so the probes and the check's baseline, M12.0, ran before any of this.)
//!
//! Rules:
//! - The observer is registered in `platform::before_builder`, BEFORE `tauri::Builder` creates the
//!   config window's WKWebView, so before WebKit registers its own keyboard observers
//!   (`platform::tests::the_keyboard_observer_is_registered_before_the_builder`): the center calls
//!   its observers synchronously on the posting (main) thread, and ours has set the frame before
//!   WebKit's WillChangeFrame and WillShow handlers measure it (`vvh === innerHeight` at every show
//!   in the Phase 12 check). The queue is `None`, the documented synchronous form, but the queue is
//!   NOT what orders us first (review R15): a block on the MAIN queue, posted on the main thread,
//!   runs inline as well — a mutant registered on the main queue passed every avoid-frame step, so
//!   M12.1 is an equivalent mutant and `the_keyboard_observer_runs_on_the_posting_thread` is a
//!   style pin; the registration order is the one that matters.
//! - The handler never panics (no `unwrap`, the body under `catch_unwind`), and does nothing until
//!   the first page load has handed it the web view (`attach`). A panic inside the page's emit all
//!   the same never silences the page: the emit is a `keyboard_model::EmitSlot`, which takes a lock
//!   that panic poisoned back (review R9).
//! - In a DEBUG build, when the web view's autoresizing mask has no flexible height, the viewport
//!   hook (the spike harness's F8, Phase 2's check) owns its frame: the handler stands down. Only
//!   that flag counts (review R7), and a release build, which has no hook, never stands down.
//! - The keyboard is judged again (`rejudge`, review R3) when the WINDOW changes under it — tao's
//!   `Resized` (`platform::on_run_event`) for new bounds, the scene's `effectiveGeometry`
//!   (`SceneObserver`, KVO) for a move — from the last notification, kept in a release build too:
//!   idempotent, with no animation of its own, emitting only on a change, and never on a screen
//!   that changed since (a rotation is UIKit's own notification's).
//! - Every payload carries whether a HARDWARE keyboard is connected, as GameController has it
//!   (`ios_hw_keyboard`, gate 4's G4-1): the page ends an edit at the soft keyboard's own hide key
//!   only when none is, so the folio attached mid-edit — the same hide, as the page sees it — never
//!   ends one. GameController's connect and disconnect judge the keyboard again (`rejudge("hwkb")`),
//!   which re-sends the payload when that reading changed. And every payload carries `since`, the
//!   milliseconds since the previous one, measured here: the hide key's hide comes alone, iPadOS's
//!   own hides (a Stage Manager window dragged, the folio attached) right after a frame change.
//! - Every emit also carries `sinceResize` once the window's bounds have changed (Phase 15, D15.6):
//!   the milliseconds since they last did, from the bounds noted at every notification and every
//!   re-judgment (`note_window_bounds`, before either does anything else) — a turn of the open iPhone
//!   Duo posts the lone hide the page would take for the hide key about 1 ms after the bounds change
//!   tao reports, 49–133 ms before the page's own resize, so the page can only look back, and only
//!   native code can tell it how far.
//! - Nothing here touches the input assistant item, `inputAccessoryView`, the undo manager or the
//!   main menu (Phase 3's), and nothing reads or writes the page.
//!
//! In a DEBUG build only: ONE `[pf-kb]` trace line per notification (`trace`), and `nudge`, the
//! spike harness's `kb-nudge` — a synthetic docked frame CHANGE posted to UIKit's own center — and
//! its `kb-bar` / `kb-bar-off`, a synthetic docked bar too short to resize for, then gone; and
//! `hold`, its `kb-hold` / `kb-release`: the resize held off, so the root lock can be shown alone.

use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol};
use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly, Message};
use objc2_core_foundation::{CGRect, CGSize};
use objc2_foundation::{
    NSDictionary, NSKeyValueObservingOptions, NSNotification, NSNotificationCenter, NSNumber, NSObjectNSKeyValueObserverRegistration,
    NSString, NSValue,
};
use objc2_ui_kit::{
    NSValueUIGeometryExtensions, UIKeyboardAnimationCurveUserInfoKey, UIKeyboardAnimationDurationUserInfoKey,
    UIKeyboardFrameEndUserInfoKey, UIKeyboardIsLocalUserInfoKey, UIKeyboardWillChangeFrameNotification,
    UIKeyboardWillHideNotification, UIScrollView, UIView, UIViewAnimationOptions, UIViewAutoresizing,
};

use crate::keyboard_model::{self, BoundsClock, EmitSlot, Judged, KeyboardEmit, KeyboardPayload, Rect, KEYBOARD_EVENT};

thread_local! {
    /// The page's WKWebView (main thread only), handed over at each page load: a dev reload
    /// replaces it.
    static WEB: RefCell<Option<Retained<UIView>>> = const { RefCell::new(None) };
    /// The keyboard's on-screen height in the last payload, for the next one's phase.
    static LAST_HEIGHT: Cell<f64> = const { Cell::new(0.0) };
    /// The last notification the handler judged — its end frame, its animation, whether it is this
    /// app's, whether it was a WillHide, and the screen it was judged on — kept in a RELEASE build
    /// too (review R3): what `rejudge` judges again when the window changes under a keyboard that
    /// is already up. (In a debug build a harness's synthetic notification is one too: it is what
    /// the frame and the page then stand on.)
    static LAST: Cell<Option<Last>> = const { Cell::new(None) };
    /// What the page was last sent (`judge`'s answers in the last payload, and its hardware keyboard
    /// reading): a re-judgment emits only when one of them changed (`keyboard_model::must_tell`).
    static SENT: Cell<(Judged, Option<bool>)> = const { Cell::new((keyboard_model::NOTHING, None)) };
    /// When the last payload was sent, on the process's monotonic clock (`EPOCH`): the next
    /// payload's `since` (gate 4's G4-1).
    static SENT_AT: Cell<Option<std::time::Duration>> = const { Cell::new(None) };
    /// The window's bounds as last noted, and when they last changed, on the same clock (Phase 15,
    /// D15.6): the emit's `sinceResize` (`note_window_bounds`).
    static BOUNDS: Cell<Option<BoundsClock>> = const { Cell::new(None) };
    /// The last REAL notification's object and userInfo (debug): what `kb-nudge` grows and puts back.
    #[cfg(debug_assertions)]
    static LAST_REAL: RefCell<Option<(Option<Retained<AnyObject>>, Retained<NSDictionary>)>> = const { RefCell::new(None) };
    /// While `nudge` posts its own notification, the handler does not take it for a real one.
    #[cfg(debug_assertions)]
    static NUDGING: Cell<bool> = const { Cell::new(false) };
    /// The spike harness's `kb-hold` (debug): while set, the web view keeps the full container — the
    /// handler still judges, emits and traces every notification — as before D12.1 (C1's build).
    #[cfg(debug_assertions)]
    static HOLD: Cell<bool> = const { Cell::new(false) };
}

/// The page's emit, through the app the first page load handed over (generic over the runtime,
/// so it is kept as a closure). An `EmitSlot`: a panic inside one emit, caught by the handler's
/// `catch_unwind`, never poisons it for the rest of the process (review R9). What it carries is the
/// pinned payload with `sinceResize` beside it (`KeyboardEmit`, Phase 15).
static EMIT: EmitSlot<KeyboardEmit> = EmitSlot::new();
/// The payload's `seq`: process-wide, so the page can drop one that is not newer.
static SEQ: AtomicU64 = AtomicU64::new(0);
/// The monotonic clock's origin for `SENT_AT` (the first payload's instant).
static EPOCH: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// Register the two keyboard observers on UIKit's default center — queue `None`, so each block
/// runs synchronously on the posting (main) thread — for the life of the process. Called from
/// `platform::before_builder`, before the builder creates the WKWebView.
pub(super) fn observe() {
    let center = NSNotificationCenter::defaultCenter();
    // SAFETY: immutable NSString statics exported by UIKit.
    let names = unsafe { [(UIKeyboardWillChangeFrameNotification, false), (UIKeyboardWillHideNotification, true)] };
    for (name, hiding) in names {
        let block = RcBlock::new(move |n: NonNull<NSNotification>| {
            // SAFETY: the center hands the block a live notification for the call's duration.
            let n = unsafe { n.as_ref() };
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| on_keyboard(n, hiding)));
        });
        // SAFETY: no object filter; queue None (the posting thread — UIKit posts keyboard
        // notifications on the main thread, and the handler checks it); the block touches only
        // main-thread state behind a MainThreadMarker check, and statics.
        let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block) };
        // Observed for the life of the process: the token is never removed.
        std::mem::forget(token);
    }
}

/// Hand the handler the page's WKWebView and the app's emit, and lock the web view's ROOT scroll
/// view — called at every page load (`platform::builder`'s `on_page_load(Finished)`, beside
/// `ios::keyboard_focus`); a dev reload replaces both and locks again.
///
/// The lock (D12.1, platform attack B1): `WKScrollView`'s `-setScrollEnabled:` records the client's
/// NO and ANDs it with WebKit's own flag, so `-isScrollEnabled` answers NO from here on — the root
/// pan never begins, and WebKit's UI-side reveal (`-_scrollToAndRevealSelectionIfNeeded`,
/// `-_scrollToRect:`) returns at its first line. Nothing in the page scrolls the root either (`body
/// { overflow: hidden }`); the outline, the focus pane, the template sheet and Settings are their
/// own child scroll views. Wry reaches the same scroll view the same way (its iOS `setBounces(false)`).
pub(super) fn attach<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    use tauri::{Emitter, Manager};
    let app = webview.app_handle().clone();
    EMIT.set(Box::new(move |p| {
        let _ = app.emit(KEYBOARD_EVENT, p);
    }));
    let _ = webview.with_webview(|pw| {
        // SAFETY: tauri hands `with_webview` the live WKWebView, a UIView, on the main thread.
        let view = unsafe { Retained::retain(pw.inner() as *mut UIView) };
        if let Some(web) = &view {
            // SAFETY: `-[WKWebView scrollView]` answers its root UIScrollView, on the main thread.
            let root: Option<Retained<UIScrollView>> = unsafe { msg_send![&**web, scrollView] };
            if let Some(root) = root {
                root.setScrollEnabled(false);
            }
        }
        if let (Some(web), Some(mtm)) = (&view, MainThreadMarker::new()) {
            observe_scene(web, mtm);
        }
        // Gate 4's G4-1: GameController's keyboard watch, started once, before any keyboard.
        super::ios_hw_keyboard::start();
        WEB.with(|w| *w.borrow_mut() = view);
    });
}

define_class!(
    /// The window scene's `effectiveGeometry` observer (KVO; iOS 16, KVO-observable): a window
    /// MOVED with the keyboard up (Stage Manager, iPadOS's windowed apps) changes no bounds, so tao
    /// sends no `Resized`, while the keyboard's overlap with the moved window has changed — this
    /// judges it again (`rejudge`, review R3). A resize and a rotation report here too, which
    /// `rejudge` takes as it takes tao's `Resized`. Deliberately leaked: observed for the life of the
    /// process (one scene: the app is one window, D2.8).
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "PFKeyboardSceneObserver"]
    struct SceneObserver;

    unsafe impl NSObjectProtocol for SceneObserver {}

    impl SceneObserver {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn observe_value(&self, _key_path: Option<&NSString>, _object: Option<&AnyObject>, _change: Option<&AnyObject>, _context: *mut c_void) {
            let _ = std::panic::catch_unwind(|| rejudge("geometry"));
        }
    }
);

/// Whether the scene's `effectiveGeometry` is observed (once per process).
static SCENE_OBSERVED: AtomicBool = AtomicBool::new(false);

/// Observe the web view's window scene's `effectiveGeometry` (`SceneObserver`) — once, at the first
/// page load whose web view is in a window.
fn observe_scene(web: &UIView, mtm: MainThreadMarker) {
    if SCENE_OBSERVED.load(Ordering::SeqCst) {
        return;
    }
    let Some(scene) = web.window().and_then(|w| w.windowScene()) else { return };
    // SAFETY: a plain NSObject subclass's `init`, on the main thread.
    let observer: Retained<SceneObserver> = unsafe { msg_send![SceneObserver::alloc(mtm), init] };
    let key = NSString::from_str("effectiveGeometry");
    // SAFETY: the observer implements `observeValueForKeyPath:ofObject:change:context:` and is never
    // released (so never deallocated while registered); `effectiveGeometry` is a KVO-observable
    // property of UIWindowScene (iOS 16, within the deployment target); no context.
    unsafe {
        scene.addObserver_forKeyPath_options_context(&observer, &key, NSKeyValueObservingOptions::New, std::ptr::null_mut());
    }
    std::mem::forget(observer);
    SCENE_OBSERVED.store(true, Ordering::SeqCst);
    #[cfg(debug_assertions)]
    super::ios_input::trace("[pf-kb] scene observed: effectiveGeometry");
}

// The stand-down's rule (`keyboard_model::viewport_hook_owns_frame`) uses UIKit's values; this
// holds them to objc2-ui-kit's, at compile time.
const _: () = assert!(
    UIViewAutoresizing::FlexibleWidth.0 == keyboard_model::AUTORESIZE_FLEXIBLE_WIDTH
        && UIViewAutoresizing::FlexibleHeight.0 == keyboard_model::AUTORESIZE_FLEXIBLE_HEIGHT
);

/// What a notification's userInfo says (each missing value given UIKit's keyboard default).
struct Info {
    end: Option<Rect>,
    duration_ms: f64,
    curve: i64,
    local: bool,
}

fn rect_of(r: CGRect) -> Rect {
    Rect { x: r.origin.x, y: r.origin.y, w: r.size.width, h: r.size.height }
}

fn read_info(ui: Option<&NSDictionary>) -> Info {
    // SAFETY: immutable NSString statics exported by UIKit.
    let (end_k, dur_k, curve_k, local_k): (&NSString, &NSString, &NSString, &NSString) = unsafe {
        (UIKeyboardFrameEndUserInfoKey, UIKeyboardAnimationDurationUserInfoKey, UIKeyboardAnimationCurveUserInfoKey, UIKeyboardIsLocalUserInfoKey)
    };
    let get = |k: &NSString| -> Option<Retained<AnyObject>> { ui.and_then(|d| d.objectForKey(k.as_ref())) };
    let number = |k: &NSString| get(k).and_then(|o| o.downcast::<NSNumber>().ok());
    // SAFETY: an NSValue's CGRectValue on a value that holds a CGRect (UIKit's FrameEnd does).
    let end = get(end_k).and_then(|o| o.downcast::<NSValue>().ok()).map(|v| rect_of(unsafe { v.CGRectValue() }));
    Info {
        end: end.filter(|r| r.x.is_finite() && r.y.is_finite() && r.w.is_finite() && r.h.is_finite()),
        duration_ms: number(dur_k).map(|n| n.doubleValue() * 1000.0).filter(|d| d.is_finite() && *d >= 0.0).unwrap_or(250.0),
        curve: number(curve_k).map(|n| n.integerValue() as i64).unwrap_or(7),
        local: number(local_k).map(|n| n.boolValue()).unwrap_or(true),
    }
}

/// A judged notification's inputs, as `LAST` keeps them.
#[derive(Clone, Copy, Debug)]
struct Last {
    kb: Rect,
    duration_ms: f64,
    curve: i64,
    local: bool,
    hiding: bool,
    /// The screen's bounds when the notification was judged.
    screen: Rect,
}

/// One keyboard notification, on the main thread.
fn on_keyboard(n: &NSNotification, hiding: bool) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    // 1. No web view yet: before the first page load a notification does nothing.
    let Some(web) = WEB.with(|w| w.borrow().clone()) else { return };
    // Phase 15 (D15.6): the window's bounds, noted before anything is judged.
    note_window_bounds(&web);
    let ui = n.userInfo();
    #[cfg(debug_assertions)]
    if !NUDGING.with(|c| c.get()) {
        if let Some(ui) = &ui {
            LAST_REAL.with(|l| *l.borrow_mut() = Some((n.object(), ui.clone())));
        }
    }
    // 2. The keyboard's end frame (screen coordinates), its animation, whether it is this app's.
    let info = read_info(ui.as_deref());
    let Some(kb) = info.end else { return };
    let last = Last { kb, duration_ms: info.duration_ms, curve: info.curve, local: info.local, hiding, screen: Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 } };
    judge_and_apply(&web, last, None, mtm);
}

/// Judge the window against the keyboard once more, from the last notification (review R3): the
/// window was resized (tao's `Resized`, sent from the container's `layoutSubviews` once it has its
/// new bounds: `window_resized`) or moved (the scene's `effectiveGeometry`: `SceneObserver`) — or,
/// in a debug build, the harness held or released the resize (`hold`). The keyboard has not moved,
/// so its end frame still stands; the container may have. IDEMPOTENT: it sets the frame only when
/// the height it judges differs from the web view's by half a point (so after the container's
/// layout that follows our own frame change it does nothing), adds no animation of its own, and
/// emits only when an answer the page was sent changed (`keyboard_model::differs`). A screen that
/// is no longer the one the notification was judged on (a rotation) is left to UIKit's own keyboard
/// notification for it. Main thread only; nothing before the first notification and page load.
pub(super) fn rejudge(why: &'static str) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let Some(web) = WEB.with(|w| w.borrow().clone()) else { return };
    // Phase 15 (D15.6): the window's bounds, noted FIRST — before the first notification, and on a
    // screen that changed (a turn, a display move), where the re-judgment itself stands down: tao's
    // `Resized` for a turn of the open Duo comes about 5 ms before the lone hide it causes.
    note_window_bounds(&web);
    let Some(last) = LAST.with(|l| l.get()) else { return };
    judge_and_apply(&web, last, Some(why), mtm);
}

/// The app's window has new bounds (tao's `Resized`, `platform::on_run_event`): `rejudge` on the
/// main thread — where tao's event loop already runs it; handed there otherwise.
pub(super) fn window_resized<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if MainThreadMarker::new().is_some() {
        rejudge("resize");
    } else {
        let _ = app.run_on_main_thread(|| rejudge("resize"));
    }
}

/// Note the web view's window's bounds now (Phase 15, D15.6) — at every keyboard notification and
/// every re-judgment (tao's `Resized`, the scene's `effectiveGeometry`), before either judges
/// anything: the clock `sinceResize` is read from (`keyboard_model::note_bounds`: the first sight is
/// no change; a change of half a point moves it). Main thread; nothing without a window.
fn note_window_bounds(web: &UIView) {
    let Some(window) = web.window() else { return };
    let now = EPOCH.get_or_init(std::time::Instant::now).elapsed();
    let bounds = rect_of(window.bounds());
    BOUNDS.with(|c| c.set(Some(keyboard_model::note_bounds(c.get(), bounds, now))));
}

/// The one place the web view's frame is set and the page told: a notification's (`why` None —
/// the frame animated inside the keyboard's own animation, the payload always sent) or a
/// re-judgment's (`rejudge`: the frame set at once, the payload sent only on a change).
fn judge_and_apply(web: &UIView, mut last: Last, why: Option<&'static str>, mtm: MainThreadMarker) {
    // 3. The container, and every rect in SCREEN coordinates: the screen's bounds, and the
    //    container's bounds converted into the screen's coordinate space (no objc2-ui-kit binding
    //    exists for the UICoordinateSpace conversions, hence the msg_send).
    let Some(container) = web.superview() else { return };
    let Some(window) = container.window() else { return };
    let screen = window.screen();
    let screen_r = rect_of(screen.bounds());
    let space = screen.coordinateSpace();
    // SAFETY: `-[UIView convertRect:toCoordinateSpace:]` (iOS 8) with a CGRect and a coordinate
    // space, answering a CGRect, on the main thread.
    let container_s: CGRect = unsafe { msg_send![&*container, convertRect: container.bounds(), toCoordinateSpace: &*space] };
    let container_s = rect_of(container_s);
    // 4. A notification is kept to be judged again (release too, R3); a re-judgment is made only on
    //    the screen its notification was judged on.
    match why {
        None => {
            last.screen = screen_r;
            LAST.with(|l| l.set(Some(last)));
        }
        Some(_why) => {
            if !keyboard_model::same_screen(last.screen, screen_r) {
                #[cfg(debug_assertions)]
                super::ios_input::trace(&format!("[pf-kb] rejudge {_why} skipped: the screen changed"));
                return;
            }
        }
    }
    // 5. In a DEBUG build, while the viewport hook (F8) owns the frame — its mask has no flexible
    //    height (review R7: an extra flag is not the hook) — the handler stands down. A release
    //    build has no hook and never stands down.
    #[cfg(debug_assertions)]
    if keyboard_model::viewport_hook_owns_frame(web.autoresizingMask().0) {
        super::ios_input::trace("[pf-kb] stand down: viewport hook");
        return;
    }
    // 6. The keyboard_model's answers, from ONE pure call (review R14): docked and soft judged on
    //    the SCREEN, the overlap on the container; a WillHide leaves nothing but a docked bar (R5).
    let kb = last.kb;
    let hiding = last.hiding;
    let j = keyboard_model::judge(kb, container_s, screen_r, hiding);
    // 7. The soft keyboard's frame change (D12.1): the web view's bottom on the keyboard's top. For a
    //    notification, inside the keyboard's own animation — its duration and its curve (UIKit's raw
    //    curve, 7 for the keyboard, shifted into the options' curve bits), begun from the current
    //    state so a change mid-animation continues from where the last one is. For a re-judgment,
    //    set at once, with no animation of its own (inside an animation UIKit is running, it rides
    //    it). `h` is the full container for anything but a soft keyboard (a hardware keyboard's bar,
    //    a floating keyboard, a hide), and while the harness holds the resize off (debug), so those
    //    put the frame back, or leave it. The autoresizing mask stays flexible, so a window resize keeps the
    //    bottom margin until `rejudge` runs from tao's `Resized` (R3). Nothing in tauri resets the
    //    frame (config windows have no bounds, so its `Resized` handler never sets them).
    #[cfg(debug_assertions)]
    let held = HOLD.with(|c| c.get());
    #[cfg(not(debug_assertions))]
    let held = false;
    let frame = web.frame();
    let h = keyboard_model::web_height(container.bounds().size.height, frame.origin.y, j.overlap, j.soft && !held);
    let framed = (h - frame.size.height).abs() >= 0.5;
    if framed {
        let view = web.retain();
        let target = CGRect::new(frame.origin, CGSize::new(frame.size.width, h));
        let set_frame = RcBlock::new(move || view.setFrame(target));
        if why.is_none() {
            let curve = UIViewAnimationOptions((last.curve.clamp(0, 15) as usize) << 16);
            UIView::animateWithDuration_delay_options_animations_completion(
                last.duration_ms / 1000.0,
                0.0,
                curve | UIViewAnimationOptions::BeginFromCurrentState,
                &set_frame,
                None,
                mtm,
            );
        } else {
            set_frame.call(());
        }
    }
    // 8. The page's event: every notification's; a re-judgment's only when an answer changed, or
    //    the hardware keyboard reading did (G4-1: GameController's connect or disconnect).
    let hardware = super::ios_hw_keyboard::connected();
    let emitted = why.is_none() || keyboard_model::must_tell(SENT.with(|c| c.get()), (j, hardware));
    if emitted {
        SENT.with(|c| c.set((j, hardware)));
        let prev = LAST_HEIGHT.with(|c| c.replace(j.height));
        let phase = keyboard_model::phase(prev, j.height);
        let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        let duration = if why.is_none() { last.duration_ms } else { 0.0 };
        // G4-1: the gap since the previous payload, measured here (the hide key's hide comes alone).
        let now = EPOCH.get_or_init(std::time::Instant::now).elapsed();
        let since = keyboard_model::since_ms(SENT_AT.with(|c| c.replace(Some(now))), now);
        // UIKit's own hardware-keyboard mode beside GameController's reading, in a DEBUG build only
        // (private; a release build never asks it and never sends it).
        #[cfg(debug_assertions)]
        let uikit_hw = hardware_keyboard_mode();
        #[cfg(not(debug_assertions))]
        let uikit_hw = None;
        let payload = KeyboardPayload { phase, overlap: j.overlap, height: j.height, duration, curve: last.curve, docked: j.docked, local: last.local, hardware, since, seq, uikit_hw };
        // Phase 15 (D15.6): how long since the window's bounds last changed, on the same clock.
        let since_resize = keyboard_model::since_resize_ms(BOUNDS.with(|c| c.get()), now);
        EMIT.emit(KeyboardEmit { payload, since_resize });
        #[cfg(debug_assertions)]
        trace(web, &payload, since_resize, j.soft, hiding, kb, container_s, screen_r);
    }
    #[cfg(debug_assertions)]
    if let Some(why) = why {
        trace_rejudge(web, why, [framed, emitted, held], j.overlap, kb, container_s, screen_r);
    }
}

/// The debug build's line per re-judgment (review R3): what ran it, whether it set the frame,
/// emitted, or found the resize held, and the web view against the keyboard after it — `webMaxY`
/// and `kbTop` in the container's coordinates, as `trace` has them — with the container in screen
/// coordinates. Not a `show` / `change` / `hide` line: a re-judgment that emits writes one of those
/// too (`trace`).
#[cfg(debug_assertions)]
fn trace_rejudge(web: &UIView, why: &str, [framed, emitted, held]: [bool; 3], overlap: f64, kb: Rect, container_s: Rect, screen: Rect) {
    let f = web.frame();
    let on = keyboard_model::on_screen(kb, screen);
    let kb_top = if on.h > 0.0 { on.y - container_s.y } else { container_s.h };
    super::ios_input::trace(&format!(
        "[pf-kb] rejudge {why} framed={} emitted={} held={} web={} webMaxY={} kbTop={} overlap={} container={},{},{},{}",
        u8::from(framed),
        u8::from(emitted),
        u8::from(held),
        f.size.height,
        f.origin.y + f.size.height,
        kb_top,
        overlap,
        container_s.x,
        container_s.y,
        container_s.w,
        container_s.h,
    ));
}

/// The debug build's ONE line per notification (design-p12 §4.1 step 7): `webMaxY` and `kbTop` in
/// the container's coordinates, `safeTop` the web view's safe-area top, `root` whether its root
/// scroll view scrolls, `hw` UIKit's own hardware-keyboard mode, `gc` the payload's hardware keyboard
/// reading (GameController's, gate 4's G4-1: `1`, `0`, `?` for none), `notif` which notification it was
/// (`frame`, a WillChangeFrame, or `hide`, a WillHide — a WillHide that leaves a docked bar is a
/// `change`, review R5, so the phase alone does not say), the raw end frame and the screen; LAST, `sr`
/// the emit's `sinceResize` (Phase 15: `none` before the window's bounds have changed).
#[cfg(debug_assertions)]
#[allow(clippy::too_many_arguments)]
fn trace(web: &UIView, p: &KeyboardPayload, since_resize: Option<f64>, soft: bool, hiding: bool, kb: Rect, container_s: Rect, screen: Rect) {
    let b = |v: bool| if v { 1 } else { 0 };
    let on = keyboard_model::on_screen(kb, screen);
    let f = web.frame();
    let web_max_y = f.origin.y + f.size.height;
    let kb_top = if on.h > 0.0 { on.y - container_s.y } else { container_s.h };
    let safe_top = web.safeAreaInsets().top;
    // SAFETY: `-[WKWebView scrollView]` answers its root UIScrollView (wry reads it the same way).
    let sv: Option<Retained<objc2_ui_kit::UIScrollView>> = unsafe { msg_send![web, scrollView] };
    let root = match sv {
        Some(sv) if !sv.isScrollEnabled() => "locked",
        Some(_) => "unlocked",
        None => "none",
    };
    let hw = match hardware_keyboard_mode() {
        Some(true) => "1",
        Some(false) => "0",
        None => "?",
    };
    super::ios_input::trace(&format!(
        "[pf-kb] {} h={} overlap={} docked={} soft={} local={} dur={} curve={} web={} webMaxY={} kbTop={} safeTop={} root={} hw={} gc={} notif={} raw={},{},{},{} screen={},{} seq={} sr={}",
        p.phase,
        p.height,
        p.overlap,
        b(p.docked),
        b(soft),
        b(p.local),
        p.duration,
        p.curve,
        f.size.height,
        web_max_y,
        kb_top,
        safe_top,
        root,
        hw,
        super::ios_hw_keyboard::flag(p.hardware),
        if hiding { "hide" } else { "frame" },
        kb.x,
        kb.y,
        kb.w,
        kb.h,
        screen.w,
        screen.h,
        p.seq,
        since_resize.map(|v| v.to_string()).unwrap_or_else(|| "none".to_string()),
    ));
}

/// `+[UIKeyboard isInHardwareKeyboardMode]`, when the class answers it (private; debug only).
#[cfg(debug_assertions)]
fn hardware_keyboard_mode() -> Option<bool> {
    let cls = objc2::runtime::AnyClass::get(c"UIKeyboard")?;
    let sel = objc2::sel!(isInHardwareKeyboardMode);
    // SAFETY: `respondsToSelector:` sent to the class object asks for a CLASS method.
    let answers: bool = unsafe { msg_send![cls, respondsToSelector: sel] };
    if !answers {
        return None;
    }
    // SAFETY: the class answers the selector, which takes nothing and returns a BOOL.
    Some(unsafe { msg_send![cls, isInHardwareKeyboardMode] })
}

/// The spike harness's `kb-hold` / `kb-release` (debug only; the Phase 12 check's `avoid-frame`
/// group, C9): hold the soft keyboard's resize off, or give it back. Under D12.1 a soft keyboard
/// leaves the web view no overlap, so UIKit gives the root scroll view nothing to pan into and the
/// root lock (`attach`) has nothing to stand against: with the lock dropped, nothing panned (C2's
/// M12.31 run). Held off, the keyboard overlaps the web view as it did at C1, where a finger pan
/// from the TopBar moved the root 37 pt — so the check can show the LOCK alone keeping it still.
/// Held, the web view keeps the full container. Either way the last notification is judged again
/// at once (`rejudge`, review R4), so the frame follows the hold whether the keyboard is up or down:
/// released with the keyboard up, the web view ends at the keyboard again there and then (before,
/// only the flag was cleared, and the web view stayed full height until the next keyboard event).
#[cfg(debug_assertions)]
pub(super) fn hold(on: bool) {
    HOLD.with(|c| c.set(on));
    super::ios_input::trace(&format!("[pf-kb] hold {}", if on { "on" } else { "off" }));
    rejudge(if on { "hold" } else { "release" });
}

/// What `nudge` posts (debug only).
#[cfg(debug_assertions)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Nudge {
    /// `kb-nudge`: the last real end frame grown by `KB_NUDGE_PT`, its bottom kept.
    Grow,
    /// `kb-nudge`'s put-back, 400 ms later: the last real end frame unchanged.
    Restore,
    /// `kb-bar`: a docked bar `KB_BAR_PT` tall across the screen's bottom (`keyboard_model::bar_frame`).
    Bar,
    /// `kb-bar-off`: that bar moved just below the screen (`keyboard_model::bar_gone`), a hide.
    BarOff,
}

/// The spike harness's `kb-nudge` (design-p12 §4.7; debug only): post a synthetic
/// `UIKeyboardWillChangeFrameNotification` to UIKit's default center whose userInfo is the last
/// REAL one with its end frame GROWN by `KB_NUDGE_PT` with its bottom kept (`keyboard_model::
/// nudged`, so it stays docked) and duration 0 — our observer, registered first, and WebKit's own
/// both see a docked frame CHANGE — and answer whether it could (a real keyboard notification must
/// have come first). `Restore` posts the last real one back unchanged, duration 0.
///
/// `Bar` / `BarOff` (the Phase 12 check's `hard` group, C9): the same post with the end frame a
/// docked bar `KB_BAR_PT` tall across the SCREEN's bottom, and then that bar below the screen (the
/// end frame alone, as `kb-nudge`: the centre and bounds keys are deprecated). Our handler sees a
/// docked frame too short to be soft — no resize — and the page clears its overlap
/// (`--pf-kb-cover`): it is the check's COVER test, nothing more. WebKit's visual viewport takes the
/// bar in, but UIKit gives the root scroll view no inset for a synthetic notification, so a pan
/// under it is no test of the root lock: with the lock dropped it moved nothing either (C9, review
/// R23). The lock's own test is `hold` (`kb-hold`: the soft keyboard over an unresized web view,
/// where the dropped lock let the root pan 37 pt).
#[cfg(debug_assertions)]
pub(super) fn nudge(what: Nudge) -> bool {
    use objc2_core_foundation::CGPoint;
    use objc2_foundation::NSMutableDictionary;
    let Some(mtm) = MainThreadMarker::new() else { return false };
    let _ = mtm;
    let Some((object, ui)) = LAST_REAL.with(|l| l.borrow().clone()) else { return false };
    let info = read_info(Some(&ui));
    let Some(kb) = info.end else { return false };
    let end = match what {
        Nudge::Grow => keyboard_model::nudged(kb),
        Nudge::Restore => kb,
        Nudge::Bar | Nudge::BarOff => {
            let Some(screen) = WEB.with(|w| w.borrow().as_ref().and_then(|v| v.window())).map(|w| rect_of(w.screen().bounds())) else { return false };
            if what == Nudge::Bar {
                keyboard_model::bar_frame(screen)
            } else {
                keyboard_model::bar_gone(screen)
            }
        }
    };
    let grown: Retained<NSMutableDictionary> = NSMutableDictionary::dictionaryWithDictionary(&ui);
    let r = CGRect::new(CGPoint::new(end.x, end.y), CGSize::new(end.w, end.h));
    // SAFETY: UIKit's keys and values of the types UIKit itself puts there.
    unsafe {
        let v = NSValue::valueWithCGRect(r);
        let zero = NSNumber::new_f64(0.0);
        grown.setObject_forKey(&v, objc2::runtime::ProtocolObject::from_ref(UIKeyboardFrameEndUserInfoKey));
        grown.setObject_forKey(&zero, objc2::runtime::ProtocolObject::from_ref(UIKeyboardAnimationDurationUserInfoKey));
    }
    let label = match what {
        Nudge::Grow => "grow",
        Nudge::Restore => "restore",
        Nudge::Bar => "bar",
        Nudge::BarOff => "bar-off",
    };
    super::ios_input::trace(&format!("[pf-kb] nudge {label} raw={},{},{},{}", end.x, end.y, end.w, end.h));
    NUDGING.with(|c| c.set(true));
    let center = NSNotificationCenter::defaultCenter();
    // SAFETY: UIKit's notification name, the original notification's object, a userInfo of UIKit's own shape.
    unsafe {
        center.postNotificationName_object_userInfo(UIKeyboardWillChangeFrameNotification, object.as_deref(), Some(&grown));
    }
    NUDGING.with(|c| c.set(false));
    true
}
