//! iOS native input (mobile plan 3.1; design-p3 §3.2–§3.5): the native half of the key bridge —
//! the action target of the main menu's View commands (`pfNativeCommand:` on tao's app
//! delegate), the belt for UIKit's edit ACTIONS on the web view's class, the trackpad pinch's
//! recognizer on the web view's superview (`input://pinch`), and the debug build's read-back of
//! all three. Each turns what iPadOS will not hand the page as a key into ONE
//! `input://key` event (`native_keys::Payload`); the page dispatches ONE synthetic keydown where
//! a real one would have gone (`src/lib/nativeInput.ts`). Native code never calls page logic.
//!
//! Rules every install here obeys:
//! - The web view's class is taken FROM THE INSTANCE (`-class`), never by name: wry declares
//!   `WryWebView` with objc2's `define_class!` and no `#[name]`, so its runtime name is
//!   `wry::wkwebview::class::wry_web_view::WryWebView<version>` and a lookup by "WryWebView"
//!   finds nothing (attack-p3-0 A0-1).
//! - A selector already on the exact class is never added again (`add_if_absent`, the ONE
//!   `class_addMethod`): `class_addMethod` answers NO, silently, when the class itself already
//!   implements it — wry's class implements `inputAccessoryView`, say (R2: native-ios 11).
//! - Every IMP is `extern "C-unwind"`, uses no `unwrap`, never panics, and never sends a message
//!   its receiver may not implement — the action target sits at the end of every responder
//!   chain, so ANY object can arrive as its sender (R2: native-ios 7).
//! - Every install is READ BACK from the runtime for the debug trace, never echoed from the code
//!   path (`[pf-input] installed: …`, which the Phase 3 check judges).
//!
//! No iOS 26 API is used here (`platform::tests::every_ios_26_call_is_behind_the_availability_guard`
//! reads this file too): the main menu itself is `platform/ios.rs`'s.

use std::ffi::{c_void, CStr, CString};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, NSObject, ProtocolObject, Sel};
use objc2::{define_class, msg_send, sel, ClassType, MainThreadMarker, MainThreadOnly};
use objc2_foundation::{NSObjectProtocol, NSString};
use objc2_ui_kit::{
    UICommand, UIEvent, UIEventType, UIGestureRecognizer, UIGestureRecognizerDelegate, UIGestureRecognizerState,
    UIPinchGestureRecognizer, UIView,
};
use tauri::Emitter;

use crate::native_keys::{self, ActionMap, NativeKey, Payload, Pinch, KEY_EVENT, PINCH_EVENT};

/// The app, for the IMPs' emits (one window, D5: `emit`, not `emit_to`).
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Called from `ios::setup` before the main menu is installed.
pub(super) fn set_app(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

/// The key `key` to the page, by route `via` ("menu", "action" or "undo").
fn emit_key(key: NativeKey, via: &'static str) {
    if let Some(app) = APP.get() {
        let _ = app.emit(KEY_EVENT, Payload { key, via });
    }
}

/// The trackpad pinch to the page.
fn emit_pinch(p: Pinch) {
    if let Some(app) = APP.get() {
        let _ = app.emit(PINCH_EVENT, p);
    }
}

/// One debug trace line, written whole in ONE write (tauri's stderr reader can cut a line
/// between the pieces of an `eprintln!` with arguments into two unified-log entries).
#[cfg(debug_assertions)]
pub(super) fn trace(line: &str) {
    use std::io::Write;
    let mut s = String::with_capacity(line.len() + 1);
    s.push_str(line);
    s.push('\n');
    let _ = std::io::stderr().write_all(s.as_bytes());
}

// MARK: - Adding a method

/// What `add_if_absent` did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AddOutcome {
    Added,
    /// The class ITSELF already implements the selector: nothing was added.
    Present,
    Failed,
}

/// Add `imp` for `sel` to `cls` — unless that exact class already implements `sel` (its own
/// method list, `class_copyMethodList`, superclasses excluded), when `class_addMethod` would
/// answer NO and change nothing. The crate's ONE `class_addMethod`
/// (`platform::tests::no_selector_is_added_without_the_method_list_check`).
fn add_if_absent(cls: &AnyClass, sel: Sel, imp: Imp, types: &CStr) -> AddOutcome {
    if cls.instance_methods().iter().any(|m| m.name() == sel) {
        return AddOutcome::Present;
    }
    // SAFETY: `cls` is a registered class, `imp` an `extern "C-unwind"` function whose
    // signature `types` describes, and `types` a NUL-terminated type encoding.
    let added = unsafe { objc2::ffi::class_addMethod(cls as *const AnyClass as *mut AnyClass, sel, imp, types.as_ptr()) };
    if added.as_bool() {
        AddOutcome::Added
    } else {
        AddOutcome::Failed
    }
}

/// Whether `cls` answers `sel` with `imp` (looked up through its superclasses, as a message
/// send would) — the read-back.
fn answers_with(cls: &AnyClass, sel: Sel, imp: Imp) -> bool {
    cls.instance_method(sel).is_some_and(|m| m.implementation() as usize == imp as usize)
}

type ActionFn = extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject);

fn imp_of(f: ActionFn) -> Imp {
    // SAFETY: an IMP is called with the receiver, the selector and the method's arguments; the
    // runtime stores it as an untyped function pointer of the same size.
    unsafe { std::mem::transmute::<ActionFn, Imp>(f) }
}

/// The selector named by `name` ("increaseSize:").
fn sel_named(name: &str) -> Option<Sel> {
    CString::new(name).ok().map(|c| Sel::register(&c))
}

/// The debug trace's name for a sender: its class (`object_getClass`, which messages nothing),
/// or "nil".
#[cfg(debug_assertions)]
fn sender_name(sender: *mut AnyObject) -> String {
    // SAFETY: a non-null sender is a live object for the length of the action.
    match unsafe { sender.as_ref() } {
        Some(s) => s.class().name().to_string_lossy().into_owned(),
        None => "nil".to_string(),
    }
}

// MARK: - The View commands' target (piece 2)

/// The class UIKit's responder chain ends at: tao's app delegate (a `UIResponder`, the
/// application's next responder), which tao registers under exactly this name.
fn app_delegate_class() -> Option<&'static AnyClass> {
    AnyClass::get(c"AppDelegate")
}

/// `pfNativeCommand:` on tao's app delegate — the action of every View command in the main menu
/// (`platform/ios.rs` `view_commands`), reachable whatever is first responder. Added BEFORE the
/// main menu's configuration is set (`install_main_menu`, A0-14), through the one method-list
/// check. Answers whether it was added.
pub(super) fn install_command_target(_mtm: MainThreadMarker) -> bool {
    let Some(cls) = app_delegate_class() else {
        #[cfg(debug_assertions)]
        trace("[pf-input] command target: NO AppDelegate class");
        return false;
    };
    let Some(sel) = sel_named("pfNativeCommand:") else {
        return false;
    };
    let out = add_if_absent(cls, sel, imp_of(native_command), c"v@:@");
    #[cfg(debug_assertions)]
    trace(&format!(
        "[pf-input] command target: {}",
        match out {
            AddOutcome::Added => "added".to_string(),
            AddOutcome::Present => format!("pfNativeCommand:=PRESENT({})", cls.name().to_string_lossy()),
            AddOutcome::Failed => "FAILED".to_string(),
        }
    ));
    out == AddOutcome::Added
}

/// A View command ran (its key, the hold-⌘ list or the menu bar): ONE `input://key` with the
/// key it stands for, `via: "menu"`. Its sender is checked BEFORE anything is read from it:
/// `-propertyList` exists only on `UICommand`, and this action ends every responder chain, so
/// `sendAction(pfNativeCommand:, to: nil, from: X)` reaches it with any X — an unrecognized
/// selector here would unwind into UIKit and end the app (R2: native-ios 7).
extern "C-unwind" fn native_command(_this: &AnyObject, _cmd: Sel, sender: *mut AnyObject) {
    // SAFETY: a non-null sender is a live object for the length of the action.
    let Some(sender) = (unsafe { sender.as_ref() }) else {
        return;
    };
    // SAFETY: every object answers `isKindOfClass:` (NSObject protocol).
    let is_command: bool = unsafe { msg_send![sender, isKindOfClass: UICommand::class()] };
    if !is_command {
        return;
    }
    // SAFETY: checked just above — the sender is a UICommand.
    let command = unsafe { &*(sender as *const AnyObject as *const UICommand) };
    let Some(plist) = command.propertyList() else {
        return;
    };
    let Some(id) = plist.downcast_ref::<NSString>() else {
        return;
    };
    if let Some(c) = native_keys::menu_command(&id.to_string()) {
        emit_key(c.key, "menu");
    }
}

// MARK: - The web view (the belt, and the read-back)

/// Once per process: a dev reload fires the page-load hook again.
static INSTALLED: AtomicBool = AtomicBool::new(false);

/// Everything Phase 3 installs on the web view, once its page has loaded (`platform::builder`'s
/// `on_page_load`, right after `ios::keyboard_focus`), on the main thread (`with_webview`).
pub(super) fn install_on_webview<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    if INSTALLED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = webview.with_webview(|pw| install(pw.inner()));
}

/// The web view's REAL class, from the instance — `-class`, which answers the real class even
/// while KVO has the object (wry may observe its title), where `object_getClass` would answer
/// the KVO subclass — and only if it is a subclass of `WKWebView` (looked up by name: right for
/// an Apple class) and not `WKWebView` itself. `Err` names what was refused.
fn webview_class(wk: &AnyObject) -> Result<&'static AnyClass, String> {
    // SAFETY: every object answers `-class`.
    let cls: &'static AnyClass = unsafe { msg_send![wk, class] };
    let Some(base) = AnyClass::get(c"WKWebView") else {
        return Err("no WKWebView class".to_string());
    };
    if cls == base {
        return Err(cls.name().to_string_lossy().into_owned());
    }
    let mut up = cls.superclass();
    while let Some(c) = up {
        if c == base {
            return Ok(cls);
        }
        up = c.superclass();
    }
    Err(cls.name().to_string_lossy().into_owned())
}

fn install(wk: *mut c_void) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    // SAFETY: tauri hands `with_webview` the live WKWebView, on the main thread.
    let Some(wk) = (unsafe { (wk as *const AnyObject).as_ref() }) else {
        return;
    };
    let cls = match webview_class(wk) {
        Ok(c) => c,
        Err(_name) => {
            // Nothing is installed on a class that is not a WKWebView subclass; the trace still
            // reads back what IS there (the command target went in at launch).
            #[cfg(debug_assertions)]
            trace(&installed_line(&format!("REFUSED({})", _name.replace(' ', "_")), None, wk, &[]));
            return;
        }
    };
    // (a) The belt: UIKit's edit actions, from ANY sender. `-[WKContentView increaseSize:]`
    // forwards to `[_webView increaseSize:]`, so a method on the web view's subclass shadows
    // WKWebView's own.
    let mut present: Vec<String> = Vec::new();
    for (name, _) in native_keys::ACTIONS {
        let Some(sel) = sel_named(name) else { continue };
        if add_if_absent(cls, sel, imp_of(belt_action), c"v@:@") == AddOutcome::Present {
            present.push(format!("{name}=PRESENT({})", cls.name().to_string_lossy()));
        }
    }
    // (b) The trackpad pinch: a recognizer on the web view's SUPERVIEW (tao's root view), not on
    // the web view — `-[WKContentView deferringGestureRecognizer:…]` defers recognizers on or
    // under the web view, and an ancestor still receives the event (A0-7).
    install_pinch(wk);
    // (c) the undo manager and shake (3.3) and (d) the input assistant item (3.4) join here.
    #[cfg(debug_assertions)]
    trace(&installed_line(&cls.name().to_string_lossy(), Some(cls), wk, &present));
    #[cfg(not(debug_assertions))]
    let _ = present;
}

/// The install trace, every field READ BACK from the runtime: the class; how many belt actions
/// the class answers with OUR imp; whether the app delegate answers `pfNativeCommand:` with
/// ours; whether the web view's superview holds our pinch recognizer; and, until the steps that
/// build them, `undo`, `internal` and `assistant` absent and shake as UIApplication reports it. A selector found already on the class is
/// named (`<selector>=PRESENT(<class>)`), which the check refuses.
#[cfg(debug_assertions)]
fn installed_line(class: &str, cls: Option<&AnyClass>, wk: &AnyObject, present: &[String]) -> String {
    let belt = native_keys::ACTIONS
        .iter()
        .filter(|(name, _)| cls.is_some_and(|c| sel_named(name).is_some_and(|s| answers_with(c, s, imp_of(belt_action)))))
        .count();
    let command = match (app_delegate_class(), sel_named("pfNativeCommand:")) {
        (Some(d), Some(s)) if answers_with(d, s, imp_of(native_command)) => "ok",
        _ => "absent",
    };
    let shake = MainThreadMarker::new()
        .map(|mtm| objc2_ui_kit::UIApplication::sharedApplication(mtm).applicationSupportsShakeToEdit())
        .unwrap_or(true);
    let pinch = if pinch_installed(wk) { "ok" } else { "absent" };
    let mut line = format!(
        "[pf-input] installed: class={class} belt={belt}/{} command={command} pinch={pinch} undo=absent internal=absent shake={} assistant=absent",
        native_keys::ACTIONS.len(),
        if shake { "on" } else { "off" },
    );
    for p in present {
        line.push(' ');
        line.push_str(p);
    }
    line
}

// MARK: - The trackpad pinch (3.1; design-p3 §3.5)

define_class!(
    /// The trackpad pinch's target and delegate: a `UIPinchGestureRecognizer` on the web view's
    /// SUPERVIEW sends `pinch:` here, and the page gets `input://pinch`. Deliberately leaked —
    /// a recognizer holds its delegate weakly and its target unretained.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "PFPinchBridge"]
    struct PinchBridge;

    unsafe impl NSObjectProtocol for PinchBridge {}

    unsafe impl UIGestureRecognizerDelegate for PinchBridge {
        /// Only a TRANSFORM event — a trackpad pinch, with indirect input on (Info.plist's
        /// `UIApplicationSupportsIndirectInputEvents`, pinned) — never touches: a finger pinch
        /// stays with WebKit and its `gesture*` events (Phase 11.4's to tune).
        #[unsafe(method(gestureRecognizer:shouldReceiveEvent:))]
        fn should_receive_event(&self, _recognizer: &UIGestureRecognizer, event: &UIEvent) -> bool {
            event.r#type() == UIEventType::Transform
        }

        /// Never in the way of WebKit's own recognizers.
        #[unsafe(method(gestureRecognizer:shouldRecognizeSimultaneouslyWithGestureRecognizer:))]
        fn simultaneously(&self, _recognizer: &UIGestureRecognizer, _other: &UIGestureRecognizer) -> bool {
            true
        }
    }

    impl PinchBridge {
        /// Began → `start`; Changed → `change` with the scale (cumulative from the start, as
        /// WebKit's `gesturechange`); Ended, Cancelled or Failed → `end`.
        #[unsafe(method(pinch:))]
        fn pinch(&self, recognizer: &UIPinchGestureRecognizer) {
            let p = match recognizer.state() {
                UIGestureRecognizerState::Began => Pinch { phase: "start", scale: None },
                UIGestureRecognizerState::Changed => Pinch { phase: "change", scale: Some(recognizer.scale()) },
                UIGestureRecognizerState::Ended | UIGestureRecognizerState::Cancelled | UIGestureRecognizerState::Failed => {
                    Pinch { phase: "end", scale: None }
                }
                _ => return,
            };
            emit_pinch(p);
        }
    }
);

/// The recognizer: `pinch:` to a (leaked) `PFPinchBridge`, which is also its delegate; touches
/// in the view are never cancelled.
fn install_pinch(wk: &AnyObject) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    // SAFETY: the WKWebView is a UIView.
    let view = unsafe { &*(wk as *const AnyObject as *const UIView) };
    let Some(superview) = view.superview() else {
        return;
    };
    let bridge: Retained<PinchBridge> = unsafe { msg_send![PinchBridge::alloc(mtm), init] };
    let target: &AnyObject = &bridge;
    // SAFETY: `pinch:` is implemented by the target's class, taking the recognizer.
    let recognizer = unsafe {
        UIPinchGestureRecognizer::initWithTarget_action(UIPinchGestureRecognizer::alloc(mtm), Some(target), Some(sel!(pinch:)))
    };
    recognizer.setCancelsTouchesInView(false);
    recognizer.setDelegate(Some(ProtocolObject::from_ref(&*bridge)));
    superview.addGestureRecognizer(&recognizer);
    // The recognizer holds its delegate weakly and its target unretained: the bridge lives as
    // long as the app.
    std::mem::forget(bridge);
}

/// The read-back: the web view's superview holds a pinch recognizer whose delegate is ours.
#[cfg(debug_assertions)]
fn pinch_installed(wk: &AnyObject) -> bool {
    // SAFETY: the WKWebView is a UIView.
    let view = unsafe { &*(wk as *const AnyObject as *const UIView) };
    let Some(recognizers) = view.superview().and_then(|s| s.gestureRecognizers()) else {
        return false;
    };
    recognizers.iter().any(|r| {
        r.downcast_ref::<UIPinchGestureRecognizer>().is_some()
            && r.delegate().is_some_and(|d| {
                let d: &AnyObject = d.as_ref();
                d.class() == PinchBridge::class()
            })
    })
}

/// The belt (piece 3): `increaseSize:` / `decreaseSize:` become ⌘= / ⌘− (`via: "action"`), and
/// every `align…:` is swallowed — whoever sends it (R2: parity-phase2 3). It never messages the
/// sender; a debug build traces what it did, so a swallow is told apart from a belt that never
/// ran (WebKit's own `alignLeft:` would also send no key, only a `""` beforeinput).
extern "C-unwind" fn belt_action(_this: &AnyObject, cmd: Sel, _sender: *mut AnyObject) {
    let name = cmd.name().to_str().unwrap_or("");
    let _what = match native_keys::action_for(name) {
        Some(ActionMap::Key(k)) => {
            emit_key(k, "action");
            "emitted"
        }
        Some(ActionMap::Swallow) => "swallowed",
        None => "unknown",
    };
    #[cfg(debug_assertions)]
    trace(&format!("[pf-input] belt {name} {_what} sender={}", sender_name(_sender)));
}

// MARK: - The debug build's read of the input state (spike F10's `edit.native`)

/// What WebKit's ORIGINAL `-[WKWebView <sel>]` answers for `wk` — called through WKWebView's own
/// IMP, so no override Phase 3 adds on the subclass can change what is reported.
#[cfg(debug_assertions)]
fn original_get(wk: &AnyObject, sel: Sel) -> Option<&AnyObject> {
    let base = AnyClass::get(c"WKWebView")?;
    let m = base.instance_method(sel)?;
    type Getter = extern "C-unwind" fn(&AnyObject, Sel) -> *mut AnyObject;
    // SAFETY: an object-returning getter with no arguments, called on a WKWebView.
    let f = unsafe { std::mem::transmute::<Imp, Getter>(m.implementation()) };
    // SAFETY: the getter answers an object or nil; it lives while the main thread runs this call.
    unsafe { f(wk, sel).as_ref() }
}

#[cfg(debug_assertions)]
fn class_name(o: &AnyObject) -> String {
    o.class().name().to_string_lossy().into_owned()
}

/// `spike_input_state`'s answer (design-p3 §3.3), read on the main thread WITHOUT any getter
/// Phase 3 overrides: the input assistant item WebKit's original getter answers (its class and
/// its two group counts), WebKit's internal undo manager (its class and levels), the responder
/// chain's undo manager's class, and whether shake-to-edit is on.
#[cfg(debug_assertions)]
pub(super) fn input_state(wk: *mut c_void) -> serde_json::Value {
    use serde_json::json;
    let Some(mtm) = MainThreadMarker::new() else {
        return json!({ "error": "not on the main thread" });
    };
    // SAFETY: tauri hands `with_webview` the live WKWebView, on the main thread.
    let Some(wk) = (unsafe { (wk as *const AnyObject).as_ref() }) else {
        return json!({ "error": "no webview" });
    };
    // SAFETY: a non-null array is an NSArray, which answers `count`.
    let count = |arr: *mut AnyObject| -> Option<usize> { unsafe { arr.as_ref() }.map(|a| unsafe { msg_send![a, count] }) };
    let assistant = match original_get(wk, sel!(inputAssistantItem)) {
        Some(item) => {
            // SAFETY: a UITextInputAssistantItem's two group properties answer an NSArray.
            let (leading, trailing): (*mut AnyObject, *mut AnyObject) =
                unsafe { (msg_send![item, leadingBarButtonGroups], msg_send![item, trailingBarButtonGroups]) };
            json!({ "class": class_name(item), "leading": count(leading), "trailing": count(trailing) })
        }
        None => json!(null),
    };
    let internal = match original_get(wk, sel!(undoManager)) {
        Some(m) => {
            // SAFETY: an NSUndoManager answers `levelsOfUndo` (an NSUInteger).
            let levels: usize = unsafe { msg_send![m, levelsOfUndo] };
            json!({ "class": class_name(m), "levels": levels })
        }
        None => json!(null),
    };
    // SAFETY: every UIResponder answers `undoManager` (an NSUndoManager or nil).
    let chain: *mut AnyObject = unsafe { msg_send![wk, undoManager] };
    // SAFETY: a non-null answer is a live object.
    let chain = unsafe { chain.as_ref() }.map(class_name);
    json!({
        "assistant": assistant,
        "internalUndo": internal,
        "undoManager": chain,
        "shakeToEdit": objc2_ui_kit::UIApplication::sharedApplication(mtm).applicationSupportsShakeToEdit(),
    })
}
