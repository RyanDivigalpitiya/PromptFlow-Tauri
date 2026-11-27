//! iOS native input (mobile plan 3.1, 3.3 and 3.4; design-p3 §3.2–§3.5, §5.5, §6.3): the native
//! half of the key bridge — the action target of the main menu's View commands (`pfNativeCommand:`
//! on tao's app delegate), the belt for UIKit's edit ACTIONS on the web view's class, the trackpad
//! pinch's recognizer on the web view's superview (`input://pinch`), the web view's undo manager
//! (`PFUndoManager`: the three-finger gestures, UIKit's `undo:` / `redo:`, WebKit's own
//! `execCommand("undo")`) with WebKit's internal one capped and shake-to-edit off — and the
//! hardware keyboard's shortcuts bar hidden (the input assistant item moved onto a subclass whose
//! group setters store nothing), and the debug build's read-back of all of it. Each turns what
//! iPadOS will not hand the page as a key into ONE `input://key` event (`native_keys::Payload`);
//! the page dispatches ONE synthetic keydown where a real one would have gone
//! (`src/lib/nativeInput.ts`). Native code never calls page logic, and nothing here runs an undo
//! itself: the page's ⌘Z does (the store's one undo path, or the focused field's own history).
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
use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
use std::sync::{Mutex, OnceLock};

use objc2::rc::{Retained, Weak};
use objc2::runtime::{AnyClass, AnyObject, ClassBuilder, Imp, NSObject, ProtocolObject, Sel};
use objc2::{define_class, msg_send, sel, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_foundation::{NSArray, NSObjectProtocol, NSString, NSUndoManager};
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
/// send would) — the debug trace's read-back.
#[cfg(debug_assertions)]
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
    // (c) The undo manager and shake (3.3): `undoManager` answers PFUndoManager, WebKit's own
    // internal manager is capped, and shake-to-edit is off.
    if install_undo(cls, wk) == AddOutcome::Present {
        present.push(format!("undoManager=PRESENT({})", cls.name().to_string_lossy()));
    }
    // (d) The input assistant item (3.4): moved onto a subclass whose two group setters store
    // nothing, and emptied — fetched once now, so before any focus.
    if install_assistant(cls, wk) == AddOutcome::Present {
        present.push(format!("inputAssistantItem=PRESENT({})", cls.name().to_string_lossy()));
    }
    #[cfg(debug_assertions)]
    trace(&installed_line(&cls.name().to_string_lossy(), Some(cls), wk, &present));
    #[cfg(not(debug_assertions))]
    let _ = present;
}

/// The install trace, every field READ BACK from the runtime: the class; how many belt actions
/// the class answers with OUR imp; whether the app delegate answers `pfNativeCommand:` with
/// ours; whether the web view's superview holds our pinch recognizer; whether the class answers
/// `undoManager` with ours; WebKit's internal undo manager, read through WebKit's ORIGINAL getter
/// (`capped(<class>)` when it keeps one level, `uncapped(<class>)` otherwise); shake-to-edit as
/// UIApplication reports it; and the input assistant item, read through WebKit's ORIGINAL getter
/// (which never empties it): `absent` unless the class answers `inputAssistantItem` with ours;
/// then `ok(<class>)` when the item was moved onto our subclass (its class read with
/// `object_getClass`, never `-class`) and both group lists are empty, else
/// `unemptied(<class>,<leading>/<trailing>)`. A selector found already on the class is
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
    let undo = if cls.is_some_and(|c| answers_with(c, sel!(undoManager), getter_imp(undo_manager))) { "ok" } else { "absent" };
    let internal = match original_get(wk, sel!(undoManager)) {
        Some(m) => {
            // SAFETY: WebKit's internal manager is an NSUndoManager, which answers `levelsOfUndo`.
            let levels: usize = unsafe { msg_send![&*m, levelsOfUndo] };
            format!("{}({})", if levels == 1 { "capped" } else { "uncapped" }, class_name(&m))
        }
        None => "absent".to_string(),
    };
    let ours = cls.is_some_and(|c| answers_with(c, sel!(inputAssistantItem), getter_imp(assistant_item)));
    let assistant = match original_get(wk, sel!(inputAssistantItem)) {
        Some(item) if ours => {
            let (l, t) = group_counts(&item);
            if moved_over(&item).is_some() && l == 0 && t == 0 {
                format!("ok({})", class_name(&item))
            } else {
                format!("unemptied({},{l}/{t})", class_name(&item))
            }
        }
        _ => "absent".to_string(),
    };
    let mut line = format!(
        "[pf-input] installed: class={class} belt={belt}/{} command={command} pinch={pinch} undo={undo} internal={internal} shake={} assistant={assistant}",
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
        /// stays with WebKit and its `gesture*` events (Phase 11.4's to tune). The rule is
        /// `native_keys::pinch_receives`, which cargo pins.
        #[unsafe(method(gestureRecognizer:shouldReceiveEvent:))]
        fn should_receive_event(&self, _recognizer: &UIGestureRecognizer, event: &UIEvent) -> bool {
            native_keys::pinch_receives(event.r#type().0)
        }

        /// Never in the way of WebKit's own recognizers.
        #[unsafe(method(gestureRecognizer:shouldRecognizeSimultaneouslyWithGestureRecognizer:))]
        fn simultaneously(&self, _recognizer: &UIGestureRecognizer, _other: &UIGestureRecognizer) -> bool {
            true
        }
    }

    impl PinchBridge {
        /// Began → `start`; Changed → `change` with the scale (cumulative from the start, as
        /// WebKit's `gesturechange`); Ended, Cancelled or Failed → `end`
        /// (`native_keys::pinch_phase`, which cargo pins).
        #[unsafe(method(pinch:))]
        fn pinch(&self, recognizer: &UIPinchGestureRecognizer) {
            if let Some(p) = native_keys::pinch_phase(recognizer.state().0, recognizer.scale()) {
                emit_pinch(p);
            }
        }
    }
);

// The pure rules above use UIKit's values; these hold them to objc2-ui-kit's, at compile time.
const _: () = assert!(UIEventType::Transform.0 == native_keys::TRANSFORM_EVENT);
const _: () = assert!(
    UIGestureRecognizerState::Began.0 == native_keys::PINCH_BEGAN
        && UIGestureRecognizerState::Changed.0 == native_keys::PINCH_CHANGED
        && UIGestureRecognizerState::Ended.0 == native_keys::PINCH_ENDED
        && UIGestureRecognizerState::Cancelled.0 == native_keys::PINCH_CANCELLED
        && UIGestureRecognizerState::Failed.0 == native_keys::PINCH_FAILED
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

// MARK: - System undo (3.3; design-p3 §5.5)
//
// UIKit routes every undo that is not a key through the responder chain's `undoManager`: the
// three-finger swipe and tap (`UIUndoGestureInteraction`: `[[firstResponder undoManager]
// canUndo]`, then `undo`), the `undo:` / `redo:` actions (`-[UIWindow undo:]`), and WebKit's own
// `execCommand("undo")` (`PageClientImpl::canUndoRedo` / `executeUndoRedo`, which ask
// `[contentView undoManager]`). WKContentView has no `undoManager` of its own, so the chain
// reaches `-[WKWebView undoManager]`, which answers WebKit's INTERNAL manager — the one WebKit
// registers its `WebUndoStep`s into, so an undo there unapplied WebKit's DOM edit behind the
// controlled editor (C5's history belt caught that as `historyUndo`). The web view's class now
// answers `PFUndoManager` instead: its undo and redo are ONE bridged ⌘Z / ⇧⌘Z (`via: "undo"`)
// at the focused element, exactly as the keys would be — the store's undo, the template body's
// or the name field's own history, nothing behind an ask. The menu bar's Edit ▸ Undo / Redo keep
// Phase 2's route (`menu-undo-redo`, `platform/ios.rs`), refused behind an ask or the sheet.

/// The leaked `PFUndoManager` the web view's `undoManager` answers (+0): one window (D5).
static PF_UNDO: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());

/// PFUndoManager's state: the web view, weakly, to re-fetch WebKit's internal manager from.
pub struct UndoIvars {
    webview: Weak<AnyObject>,
}

define_class!(
    /// The web view's undo manager as UIKit sees it (design-p3 §5.5). Its undo and redo send the
    /// page ONE bridged ⌘Z / ⇧⌘Z and run nothing themselves; it always CAN undo and redo
    /// (WebKit's own `WKNSKeyEventSimulatorUndoManager` answers YES too; an empty store undo is a
    /// no-op, and the page refuses one behind an ask), which is why shake-to-edit is off; it
    /// keeps one level, and holds nothing. Clearing it clears WebKit's CURRENT internal manager,
    /// re-fetched on every call, so `clearAllEditCommands` still reaches whichever manager WebKit
    /// registers its steps into.
    #[unsafe(super(NSUndoManager, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "PFUndoManager"]
    #[ivars = UndoIvars]
    struct PFUndoManager;

    unsafe impl NSObjectProtocol for PFUndoManager {}

    impl PFUndoManager {
        #[unsafe(method(undo))]
        fn system_undo(&self) {
            #[cfg(debug_assertions)]
            trace("[pf-input] system undo: undo");
            emit_key(native_keys::UNDO, "undo");
        }

        #[unsafe(method(redo))]
        fn system_redo(&self) {
            #[cfg(debug_assertions)]
            trace("[pf-input] system undo: redo");
            emit_key(native_keys::REDO, "undo");
        }

        #[unsafe(method(canUndo))]
        fn can_undo(&self) -> bool {
            true
        }

        #[unsafe(method(canRedo))]
        fn can_redo(&self) -> bool {
            true
        }

        #[unsafe(method(removeAllActions))]
        fn remove_all_actions(&self) {
            if let Some(m) = self.ivars().webview.load().and_then(|wk| current_internal(&wk)) {
                m.removeAllActions();
            }
        }

        #[unsafe(method(removeAllActionsWithTarget:))]
        fn remove_all_actions_with_target(&self, target: Option<&AnyObject>) {
            let Some(target) = target else { return };
            if let Some(m) = self.ivars().webview.load().and_then(|wk| current_internal(&wk)) {
                // SAFETY: `target` is a live object; NSUndoManager drops its actions on it.
                unsafe { m.removeAllActionsWithTarget(target) };
            }
        }
    }
);

impl PFUndoManager {
    fn new(webview: &AnyObject, mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(UndoIvars { webview: Weak::new(webview) });
        // SAFETY: NSUndoManager's designated initializer.
        let this: Retained<Self> = unsafe { msg_send![super(this), init] };
        this.setLevelsOfUndo(1);
        this
    }
}

type GetterFn = extern "C-unwind" fn(&AnyObject, Sel) -> *mut AnyObject;

fn getter_imp(f: GetterFn) -> Imp {
    // SAFETY: as `imp_of`: the runtime stores an IMP as an untyped function pointer.
    unsafe { std::mem::transmute::<GetterFn, Imp>(f) }
}

/// What WebKit's ORIGINAL `-[WKWebView <sel>]` answers for `wk` — called through WKWebView's own
/// IMP (or the one it inherits), so no override Phase 3 adds on the subclass can change what is
/// answered: the internal undo manager, re-fetched; the input assistant item, reported.
fn original_get(wk: &AnyObject, sel: Sel) -> Option<Retained<AnyObject>> {
    let base = AnyClass::get(c"WKWebView")?;
    let m = base.instance_method(sel)?;
    // SAFETY: an object-returning getter with no arguments, called on a WKWebView.
    let f = unsafe { std::mem::transmute::<Imp, GetterFn>(m.implementation()) };
    // SAFETY: the getter answers an object or nil, alive for this call; retained to keep it.
    unsafe { Retained::retain(f(wk, sel)) }
}

/// WebKit's CURRENT internal undo manager (`-[WKContentView undoManagerForWebView]` creates one
/// of two, lazily — a `WKNSUndoManager`, or a `WKNSKeyEventSimulatorUndoManager` for a hidden
/// contenteditable), read through WebKit's original getter, and capped: any instance that keeps
/// more than one level is set to one (traced once), so WebKit's `WebUndoStep`s — and the DOM
/// they retain — no longer pile up without bound now that nothing ever undoes them.
fn current_internal(wk: &AnyObject) -> Option<Retained<NSUndoManager>> {
    let m = original_get(wk, sel!(undoManager))?;
    if m.class() == PFUndoManager::class() {
        return None;
    }
    let m = m.downcast::<NSUndoManager>().ok()?;
    if m.levelsOfUndo() != 1 {
        m.setLevelsOfUndo(1);
        #[cfg(debug_assertions)]
        trace(&format!("[pf-input] internal undo manager capped: {}", m.class().name().to_string_lossy()));
    }
    Some(m)
}

/// `-[WryWebView undoManager]`: WebKit's internal manager re-fetched and capped, then
/// PFUndoManager (+0, leaked) — or, should it not exist yet, WebKit's own answer.
extern "C-unwind" fn undo_manager(this: &AnyObject, _cmd: Sel) -> *mut AnyObject {
    let internal = current_internal(this);
    let ours = PF_UNDO.load(Ordering::Acquire);
    if !ours.is_null() {
        return ours;
    }
    internal.map_or(std::ptr::null_mut(), |m| Retained::autorelease_ptr(m).cast::<AnyObject>())
}

/// The undo manager, once, through the one method-list check: PFUndoManager made (and leaked),
/// `undoManager` added to the web view's class, WebKit's internal manager capped now (nothing
/// is focused, so it is the `WKNSUndoManager`), and shake-to-edit off — with `canUndo` always
/// YES, a shake would raise the system's Undo alert on every shake; the Mac has no shake, and
/// ⌘Z and the three-finger gestures remain.
fn install_undo(cls: &AnyClass, wk: &AnyObject) -> AddOutcome {
    let Some(mtm) = MainThreadMarker::new() else {
        return AddOutcome::Failed;
    };
    if PF_UNDO.load(Ordering::Acquire).is_null() {
        let ours = PFUndoManager::new(wk, mtm);
        PF_UNDO.store(Retained::into_raw(ours).cast::<AnyObject>(), Ordering::Release);
    }
    let out = add_if_absent(cls, sel!(undoManager), getter_imp(undo_manager), c"@@:");
    let _ = current_internal(wk);
    objc2_ui_kit::UIApplication::sharedApplication(mtm).setApplicationSupportsShakeToEdit(false);
    out
}

// MARK: - The shortcuts bar (3.4; design-p3 §6.3)
//
// With a hardware keyboard, iPadOS draws the first responder's `inputAssistantItem` as the
// shortcuts bar under the edited row (undo / redo / paste, and WebKit's previous / next chevrons
// and Done), covering the bottom of the outline without changing `innerHeight`. The Mac has no
// such bar. `-[WKContentView inputAssistantItem]` forwards to the web view, so the first
// responder's item IS the web view's — and WebKit refills it: at the first editable focus
// `-[WKContentView formAccessoryView]` builds `WKFormAccessoryView` from the SAME item, reading
// its groups, adding its chevrons and Done, and writing them back through the item's two setters
// (R2: native-ios 2). A getter that only cleared the groups would be refilled behind its back.
// So the item is MOVED, once, onto a runtime subclass of its own class whose two setters store an
// EMPTY array whatever they are handed — every later write, WebKit's or UIKit's, stores nothing —
// and the getter empties it once more should anything have filled it before the move. The item is
// fetched once at install, so this happens before any focus. A direct ivar write would not be
// caught; none is known.
//
// The subclass adds no ivars (the instance's size is unchanged — the shape KVO itself uses), and
// its setters call the IMP of the class it was BUILT over, captured then: a KVO subclass laid over
// ours later answers `-class` with OUR class, so a superclass worked out at call time would be our
// own and the setter would call itself for ever (Revision 2's minor 5). An item that is ALREADY
// under KVO (`NSKVONotifying_…`) is never moved: KVO keeps its bookkeeping in its own class's
// indexed ivars, which a subclass of it would not have — the getter's emptying is all it gets, and
// the trace says so.

/// Each runtime subclass, with the class it was built over.
static EMPTY_ITEM_CLASSES: Mutex<Vec<(&'static AnyClass, &'static AnyClass)>> = Mutex::new(Vec::new());

/// The runtime subclasses' name prefix (`PFEmptyAssistantItem_<the class built over>`).
const EMPTY_ITEM: &str = "PFEmptyAssistantItem_";

/// An item already under KVO is traced once, not on every query.
#[cfg(debug_assertions)]
static KVO_TRACED: AtomicBool = AtomicBool::new(false);

/// The class our subclass in `item`'s class chain was built over — found from `object_getClass`
/// (a KVO subclass over ours included), never `-class`. None when the item was never moved.
fn moved_over(item: &AnyObject) -> Option<&'static AnyClass> {
    let classes = EMPTY_ITEM_CLASSES.lock().ok()?;
    let mut c = Some(item.class());
    while let Some(k) = c {
        if let Some((_, over)) = classes.iter().find(|(ours, _)| *ours == k) {
            return Some(over);
        }
        c = k.superclass();
    }
    None
}

type SetterFn = extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject);

/// The web view, weakly, for the setter's read-back (a debug build only): set once at install and
/// leaked, as `PF_UNDO` is (one window, D5).
#[cfg(debug_assertions)]
static ASSISTANT_WEBVIEW: AtomicPtr<Weak<AnyObject>> = AtomicPtr::new(std::ptr::null_mut());

/// `setLeadingBarButtonGroups:` / `setTrailingBarButtonGroups:` on a moved item: the class it was
/// moved from stores an EMPTY array, whatever this was handed. A debug build traces each write
/// AFTER the store — `[pf-input] assistant write <side> handed=<n> stored=<k>`, `k` read back
/// through WebKit's ORIGINAL `inputAssistantItem` getter, never echoed — so the check sees
/// WebKit's own write caught AND what the item then holds (Revision 2's minor 1; review R2), and
/// a write this setter could not store says `stored=skipped(…)`.
extern "C-unwind" fn set_groups_empty(this: &AnyObject, cmd: Sel, _groups: *mut AnyObject) {
    #[cfg(debug_assertions)]
    let side = if cmd == sel!(setLeadingBarButtonGroups:) { "leading" } else { "trailing" };
    // SAFETY: a non-null argument is the NSArray handed to the setter.
    #[cfg(debug_assertions)]
    let handed: usize = unsafe { _groups.as_ref() }.map_or(0, |a| unsafe { msg_send![a, count] });
    let Some(over) = moved_over(this) else {
        #[cfg(debug_assertions)]
        trace(&format!("[pf-input] assistant write {side} handed={handed} stored=skipped(not moved)"));
        return;
    };
    let Some(m) = over.instance_method(cmd) else {
        #[cfg(debug_assertions)]
        trace(&format!("[pf-input] assistant write {side} handed={handed} stored=skipped(no setter)"));
        return;
    };
    // SAFETY: the original setter of the class the item was moved from: (self, _cmd, NSArray).
    let f = unsafe { std::mem::transmute::<Imp, SetterFn>(m.implementation()) };
    let empty = NSArray::<AnyObject>::new();
    f(this, cmd, Retained::as_ptr(&empty) as *mut AnyObject);
    #[cfg(debug_assertions)]
    trace(&format!("[pf-input] assistant write {side} handed={handed} stored={}", stored_now(this, side)));
}

/// What the item holds on `side` NOW (a debug build's read-back): its group count, read through
/// WebKit's ORIGINAL `inputAssistantItem` getter (which never empties it, unlike ours) and the
/// item's own getter (our subclass overrides only the setters) — or `other-item` when WebKit's
/// getter answers another item, `no-webview` / `no-item` when there is nothing to read.
#[cfg(debug_assertions)]
fn stored_now(this: &AnyObject, side: &str) -> String {
    // SAFETY: set once at install from a leaked Box, never freed.
    let Some(wk) = unsafe { ASSISTANT_WEBVIEW.load(Ordering::Acquire).as_ref() }.and_then(|w| w.load()) else {
        return "no-webview".to_string();
    };
    let Some(item) = original_get(&wk, sel!(inputAssistantItem)) else {
        return "no-item".to_string();
    };
    if !std::ptr::eq::<AnyObject>(&*item, this) {
        return "other-item".to_string();
    }
    let (l, t) = group_counts(&item);
    (if side == "leading" { l } else { t }).to_string()
}

/// Our subclass of `over`, built and registered once.
fn empty_item_class(over: &'static AnyClass) -> Option<&'static AnyClass> {
    let mut classes = EMPTY_ITEM_CLASSES.lock().ok()?;
    if let Some((ours, _)) = classes.iter().find(|(_, o)| *o == over) {
        return Some(ours);
    }
    let name = CString::new(format!("{EMPTY_ITEM}{}", over.name().to_string_lossy())).ok()?;
    let mut b = ClassBuilder::new(&name, over)?;
    // SAFETY: both setters take (self, _cmd, NSArray) and return nothing, as `set_groups_empty`.
    unsafe {
        b.add_method(sel!(setLeadingBarButtonGroups:), set_groups_empty as extern "C-unwind" fn(_, _, _));
        b.add_method(sel!(setTrailingBarButtonGroups:), set_groups_empty as extern "C-unwind" fn(_, _, _));
    }
    let ours = b.register();
    classes.push((ours, over));
    Some(ours)
}

/// The two group counts of an assistant item.
fn group_counts(item: &AnyObject) -> (usize, usize) {
    // SAFETY: a UITextInputAssistantItem's two group properties answer an NSArray (or nil).
    let (l, t): (*mut AnyObject, *mut AnyObject) =
        unsafe { (msg_send![item, leadingBarButtonGroups], msg_send![item, trailingBarButtonGroups]) };
    // SAFETY: a non-null answer is an NSArray.
    let n = |a: *mut AnyObject| unsafe { a.as_ref() }.map_or(0, |a| unsafe { msg_send![a, count] });
    (n(l), n(t))
}

/// Move `item` onto our subclass (once), then empty its groups if anything filled them.
fn empty_assistant_item(item: &AnyObject) {
    if moved_over(item).is_none() {
        let cur = item.class();
        let name = cur.name().to_string_lossy().into_owned();
        if name.starts_with("NSKVONotifying_") {
            #[cfg(debug_assertions)]
            if !KVO_TRACED.swap(true, Ordering::SeqCst) {
                trace(&format!("[pf-input] assistant item not moved: {name} is under KVO"));
            }
        } else if let Some(ours) = empty_item_class(cur) {
            // SAFETY: `ours` is a subclass of the item's own class that adds no ivars.
            let old = unsafe { AnyObject::set_class(item, ours) };
            // `object_setClass` swaps the isa and answers the class it REPLACED: anything but the
            // one read above means the isa changed between the read and the move, so the item goes
            // back to what it had, unmoved, and the trace says so (Revision 2's minor 5; review R4 —
            // a second read of `item.class()` before the move could only ever equal the first).
            if old != cur {
                // SAFETY: `old` is the class the item had an instant ago.
                let _ = unsafe { AnyObject::set_class(item, old) };
                #[cfg(debug_assertions)]
                trace(&format!("[pf-input] assistant item not moved: its class became {}", old.name().to_string_lossy()));
            }
        }
    }
    let (l, t) = group_counts(item);
    if l > 0 || t > 0 {
        // The item HELD groups when asked for (a debug build's trace, read from the item itself):
        // at install, UIKit's own; after it, only what a write our setters did not empty left —
        // the check's oracle for a moved item that still stores what it is handed (review R2).
        #[cfg(debug_assertions)]
        trace(&format!("[pf-input] assistant item held leading={l} trailing={t}"));
        let empty = NSArray::<AnyObject>::new();
        // SAFETY: both setters take an NSArray of UIBarButtonItemGroup; an empty one is that.
        unsafe {
            let _: () = msg_send![item, setLeadingBarButtonGroups: &*empty];
            let _: () = msg_send![item, setTrailingBarButtonGroups: &*empty];
        }
    }
}

/// WebKit's ORIGINAL `-[WKWebView <sel>]` getter, to call.
fn original_getter(sel: Sel) -> Option<GetterFn> {
    let m = AnyClass::get(c"WKWebView")?.instance_method(sel)?;
    // SAFETY: an object-returning getter with no arguments.
    Some(unsafe { std::mem::transmute::<Imp, GetterFn>(m.implementation()) })
}

/// `-[WryWebView inputAssistantItem]`: WebKit's own item, moved and emptied.
extern "C-unwind" fn assistant_item(this: &AnyObject, cmd: Sel) -> *mut AnyObject {
    let Some(orig) = original_getter(cmd) else { return std::ptr::null_mut() };
    let item = orig(this, cmd);
    // SAFETY: the getter answers a live item or nil.
    if let Some(i) = unsafe { item.as_ref() } {
        empty_assistant_item(i);
    }
    item
}

/// The input assistant item, once, through the one method-list check, then fetched through the
/// web view so it is moved and empty BEFORE any focus.
fn install_assistant(cls: &AnyClass, wk: &AnyObject) -> AddOutcome {
    #[cfg(debug_assertions)]
    if ASSISTANT_WEBVIEW.load(Ordering::Acquire).is_null() {
        ASSISTANT_WEBVIEW.store(Box::into_raw(Box::new(Weak::new(wk))), Ordering::Release);
    }
    let out = add_if_absent(cls, sel!(inputAssistantItem), getter_imp(assistant_item), c"@@:");
    // SAFETY: every UIResponder answers `inputAssistantItem`.
    let _: *mut AnyObject = unsafe { msg_send![wk, inputAssistantItem] };
    out
}

// MARK: - The debug build's read of the input state (spike F10's `edit.native`)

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
    // The item's class as `object_getClass` answers it (a KVO subclass laid over ours shows as
    // `NSKVONotifying_PFEmptyAssistantItem_…`), and the class our subclass was built over.
    let assistant = match original_get(wk, sel!(inputAssistantItem)) {
        Some(item) => {
            // SAFETY: a UITextInputAssistantItem's two group properties answer an NSArray.
            let (leading, trailing): (*mut AnyObject, *mut AnyObject) =
                unsafe { (msg_send![&*item, leadingBarButtonGroups], msg_send![&*item, trailingBarButtonGroups]) };
            let over = moved_over(&item).map(|c| c.name().to_string_lossy().into_owned());
            json!({ "class": class_name(&item), "movedFrom": over, "leading": count(leading), "trailing": count(trailing) })
        }
        None => json!(null),
    };
    let internal = match original_get(wk, sel!(undoManager)) {
        Some(m) => {
            // SAFETY: an NSUndoManager answers `levelsOfUndo` (an NSUInteger).
            let levels: usize = unsafe { msg_send![&*m, levelsOfUndo] };
            json!({ "class": class_name(&m), "levels": levels })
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
