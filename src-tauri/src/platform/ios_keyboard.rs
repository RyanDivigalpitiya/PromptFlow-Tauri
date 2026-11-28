//! The soft keyboard, native half (mobile plan 12.2; design-p12 §4.1, D12.1, D12.2): UIKit's
//! keyboard notifications observed, the keyboard's frame judged on the SCREEN
//! (`crate::keyboard_model`), and ONE `input://keyboard` event to the page per notification.
//!
//! Phase 12's C1 is the MEASUREMENT: the observer parses, converts, computes, traces and emits —
//! it does not yet change the web view's frame or lock its root scroll view, and nothing in the
//! page listens but the spike recorder — so the probes and the check's baseline (M12.0) run before
//! any product code depends on what they measure.
//!
//! Rules:
//! - The observer is registered in `platform::before_builder`, BEFORE `tauri::Builder` creates the
//!   config window's WKWebView (and so before WebKit registers its own keyboard observers), with
//!   queue `None`: the block runs synchronously on the posting (main) thread. A main-QUEUE block
//!   would run after WebKit's synchronous WillChangeFrame and WillShow handlers and leave WebKit
//!   measuring the tall frame (`platform::tests::the_keyboard_observer_runs_on_the_posting_thread`).
//! - The handler never panics (no `unwrap`, the body under `catch_unwind`), and does nothing until
//!   the first page load has handed it the web view (`attach`).
//! - When the web view's autoresizing mask is not flexible width and height, the debug viewport
//!   hook (the spike harness's F8, Phase 2's check) owns its frame: the handler stands down.
//! - Nothing here touches the input assistant item, `inputAccessoryView`, the undo manager or the
//!   main menu (Phase 3's), and nothing reads or writes the page.
//!
//! In a DEBUG build only: ONE `[pf-kb]` trace line per notification (`trace`), and `nudge`, the
//! spike harness's `kb-nudge` — a synthetic docked frame CHANGE posted to UIKit's own center.

use std::cell::{Cell, RefCell};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{msg_send, MainThreadMarker};
use objc2_core_foundation::CGRect;
use objc2_foundation::{NSDictionary, NSNotification, NSNotificationCenter, NSNumber, NSString, NSValue};
use objc2_ui_kit::{
    NSValueUIGeometryExtensions, UIKeyboardAnimationCurveUserInfoKey, UIKeyboardAnimationDurationUserInfoKey,
    UIKeyboardFrameEndUserInfoKey, UIKeyboardIsLocalUserInfoKey, UIKeyboardWillChangeFrameNotification,
    UIKeyboardWillHideNotification, UIView, UIViewAutoresizing,
};

use crate::keyboard_model::{self, KeyboardPayload, Rect, KEYBOARD_EVENT};

thread_local! {
    /// The page's WKWebView (main thread only), handed over at each page load: a dev reload
    /// replaces it.
    static WEB: RefCell<Option<Retained<UIView>>> = const { RefCell::new(None) };
    /// The keyboard's on-screen height at the last notification, for the payload's phase.
    static LAST_HEIGHT: Cell<f64> = const { Cell::new(0.0) };
    /// The last REAL notification's object and userInfo (debug): what `kb-nudge` grows and puts back.
    #[cfg(debug_assertions)]
    static LAST_REAL: RefCell<Option<(Option<Retained<AnyObject>>, Retained<NSDictionary>)>> = const { RefCell::new(None) };
    /// While `nudge` posts its own notification, the handler does not take it for a real one.
    #[cfg(debug_assertions)]
    static NUDGING: Cell<bool> = const { Cell::new(false) };
}

/// The page's emit, through the app the first page load handed over (generic over the runtime,
/// so it is kept as a closure).
type Emit = Box<dyn Fn(KeyboardPayload) + Send + Sync>;
static EMIT: Mutex<Option<Emit>> = Mutex::new(None);
/// The payload's `seq`: process-wide, so the page can drop one that is not newer.
static SEQ: AtomicU64 = AtomicU64::new(0);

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

/// Hand the handler the page's WKWebView and the app's emit — called at every page load
/// (`platform::builder`'s `on_page_load(Finished)`, beside `ios::keyboard_focus`); a dev reload
/// replaces both.
pub(super) fn attach<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    use tauri::{Emitter, Manager};
    let app = webview.app_handle().clone();
    if let Ok(mut e) = EMIT.lock() {
        *e = Some(Box::new(move |p| {
            let _ = app.emit(KEYBOARD_EVENT, p);
        }));
    }
    let _ = webview.with_webview(|pw| {
        // SAFETY: tauri hands `with_webview` the live WKWebView, a UIView, on the main thread.
        let view = unsafe { Retained::retain(pw.inner() as *mut UIView) };
        WEB.with(|w| *w.borrow_mut() = view);
    });
}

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

/// One keyboard notification, on the main thread.
fn on_keyboard(n: &NSNotification, hiding: bool) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    // 1. No web view yet: before the first page load a notification does nothing.
    let Some(web) = WEB.with(|w| w.borrow().clone()) else { return };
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
    // 3. The container; the debug viewport hook (F8) owns the frame while the mask is not flexible.
    let Some(container) = web.superview() else { return };
    if web.autoresizingMask() != (UIViewAutoresizing::FlexibleWidth | UIViewAutoresizing::FlexibleHeight) {
        #[cfg(debug_assertions)]
        super::ios_input::trace("[pf-kb] stand down: viewport hook");
        return;
    }
    // 4. Every rect in SCREEN coordinates: the screen's bounds, and the container's bounds
    //    converted into the screen's coordinate space (no objc2-ui-kit binding exists for the
    //    UICoordinateSpace conversions, hence the msg_send).
    let Some(window) = container.window() else { return };
    let screen = window.screen();
    let screen_r = rect_of(screen.bounds());
    let space = screen.coordinateSpace();
    // SAFETY: `-[UIView convertRect:toCoordinateSpace:]` (iOS 8) with a CGRect and a coordinate
    // space, answering a CGRect, on the main thread.
    let container_s: CGRect = unsafe { msg_send![&*container, convertRect: container.bounds(), toCoordinateSpace: &*space] };
    let container_s = rect_of(container_s);
    // 5. The keyboard_model answers.
    let docked = keyboard_model::is_docked(kb, screen_r);
    let soft = keyboard_model::is_soft(kb, screen_r);
    let on = keyboard_model::on_screen(kb, screen_r);
    let height = on.h;
    let overlap = keyboard_model::overlap(kb, container_s, screen_r);
    let frame = web.frame();
    let h = keyboard_model::web_height(container.bounds().size.height, frame.origin.y, overlap, soft);
    // 6. (C2) the soft keyboard's frame change. C1 measures: `h` is traced, never applied.
    let _ = h;
    // 7. The page's event.
    let prev = LAST_HEIGHT.with(|c| c.replace(height));
    let phase = keyboard_model::phase(prev, height, hiding);
    let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let payload = KeyboardPayload { phase, overlap, height, duration: info.duration_ms, curve: info.curve, docked, local: info.local, seq };
    if let Ok(e) = EMIT.lock() {
        if let Some(emit) = e.as_ref() {
            emit(payload);
        }
    }
    #[cfg(debug_assertions)]
    trace(&web, &payload, soft, kb, container_s, screen_r, on);
}

/// The debug build's ONE line per notification (design-p12 §4.1 step 7): `webMaxY` and `kbTop` in
/// the container's coordinates, `safeTop` the web view's safe-area top, `root` whether its root
/// scroll view scrolls, `hw` UIKit's own hardware-keyboard mode, the raw end frame and the screen.
#[cfg(debug_assertions)]
fn trace(web: &UIView, p: &KeyboardPayload, soft: bool, kb: Rect, container_s: Rect, screen: Rect, on: Rect) {
    let b = |v: bool| if v { 1 } else { 0 };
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
        "[pf-kb] {} h={} overlap={} docked={} soft={} local={} dur={} curve={} web={} webMaxY={} kbTop={} safeTop={} root={} hw={} raw={},{},{},{} screen={},{} seq={}",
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
        kb.x,
        kb.y,
        kb.w,
        kb.h,
        screen.w,
        screen.h,
        p.seq,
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

/// The spike harness's `kb-nudge` (design-p12 §4.7; debug only): post a synthetic
/// `UIKeyboardWillChangeFrameNotification` to UIKit's default center whose userInfo is the last
/// REAL one with its end frame GROWN by `KB_NUDGE_PT` with its bottom kept (`keyboard_model::
/// nudged`, so it stays docked) and duration 0 — our observer, registered first, and WebKit's own
/// both see a docked frame CHANGE — and answer whether it could (a real keyboard notification must
/// have come first). `restore` posts the last real one back unchanged, duration 0.
#[cfg(debug_assertions)]
pub(super) fn nudge(restore: bool) -> bool {
    use objc2_foundation::NSMutableDictionary;
    let Some(mtm) = MainThreadMarker::new() else { return false };
    let _ = mtm;
    let Some((object, ui)) = LAST_REAL.with(|l| l.borrow().clone()) else { return false };
    let info = read_info(Some(&ui));
    let Some(kb) = info.end else { return false };
    let end = if restore { kb } else { keyboard_model::nudged(kb) };
    let grown: Retained<NSMutableDictionary> = NSMutableDictionary::dictionaryWithDictionary(&ui);
    let r = CGRect::new(objc2_core_foundation::CGPoint::new(end.x, end.y), objc2_core_foundation::CGSize::new(end.w, end.h));
    // SAFETY: UIKit's keys and values of the types UIKit itself puts there.
    unsafe {
        let v = NSValue::valueWithCGRect(r);
        let zero = NSNumber::new_f64(0.0);
        grown.setObject_forKey(&v, objc2::runtime::ProtocolObject::from_ref(UIKeyboardFrameEndUserInfoKey));
        grown.setObject_forKey(&zero, objc2::runtime::ProtocolObject::from_ref(UIKeyboardAnimationDurationUserInfoKey));
    }
    super::ios_input::trace(&format!("[pf-kb] nudge {} raw={},{},{},{}", if restore { "restore" } else { "grow" }, end.x, end.y, end.w, end.h));
    NUDGING.with(|c| c.set(true));
    let center = NSNotificationCenter::defaultCenter();
    // SAFETY: UIKit's notification name, the original notification's object, a userInfo of UIKit's own shape.
    unsafe {
        center.postNotificationName_object_userInfo(UIKeyboardWillChangeFrameNotification, object.as_deref(), Some(&grown));
    }
    NUDGING.with(|c| c.set(false));
    true
}
