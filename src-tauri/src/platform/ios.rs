//! The iOS half of the platform seam (mobile plan 2.1): the WKWebView as the hardware
//! keyboard's first responder, the app's data kept out of backups, the launch clean-up of
//! an unpaired store's keychain items, the iOS lifecycle triggers of the sync loop (all
//! moved here from `lib.rs` verbatim), the iPadOS main menu (mobile plan 2.3), the
//! iPadOS window controls' measurement (mobile plan 2.4) and, in a debug build only, the
//! Phase 2 check's viewport hook (`spike_viewport`). The
//! keychain itself (`ios_keychain.rs`, behind `sync::keychain`) and the pairing pasteboard
//! stay where Phase 8 reviewed them.

use std::path::Path;
use std::ptr::NonNull;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::MainThreadMarker;
use objc2_foundation::{NSArray, NSString};
use objc2_ui_kit::{
    UIAction, UIMainMenuSystem, UIMainMenuSystemConfiguration, UIMenu, UIMenuBuilder, UIMenuEdit,
    UIMenuElement, UIMenuOptions, UIMenuSystemElementGroupPreference, UIMenuUndoRedo,
};

use tauri::Emitter;

use crate::store::Store;

/// Everything iOS starts once the store is managed: the sync loop's lifecycle and network
/// triggers (`ios_sync`), and the main menu — configured on the main thread, once.
pub(super) fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    crate::ios_sync::start();
    let handle = app.handle().clone();
    let for_menu = handle.clone();
    if let Err(e) = handle.run_on_main_thread(move || install_main_menu(for_menu)) {
        eprintln!("could not configure the main menu: {e}");
    }
    Ok(())
}

// MARK: - The main menu (mobile plan 2.3)
//
// iPadOS builds every app a default main menu — shown as the hold-⌘ list with a hardware
// keyboard since iPadOS 15 (`UIMenuSystem.mainSystem`, iOS 13+), and as the menu bar from
// iPadOS 26 — and tao declares no `buildMenuWithBuilder:`, so until this the iPad showed the
// system's: an Edit ▸ Undo / Redo that acted on WebKit's own undo stack (not the outline's
// store), a Format menu that ran WebKit's editing commands on the page's controlled editor,
// and File ▸ New Window into an app that is one window (D2.8).
//
// ONLY iPadOS 26 AND LATER GET THIS FIX (R2). What it uses — `UIMainMenuSystem`, its
// configuration and the element-group preferences — is iOS 26 API, behind the
// `objc2::available!` guard. iPadOS 16.4–18 (the deployment target admits them) keep the
// system's default menu, an accepted gap: Ryan's devices run 26 and later (design-p2
// §3.7). Were it ever needed there, the fix is a `buildMenuWithBuilder:` added to tao's app
// delegate class (`class_addMethod`) that removes `UIMenuFormat` and calls `undo_redo` —
// and on 26 that override would be skipped, as below.
//
// ⚠ THERE IS ONE MAIN-MENU CONFIGURATION PER APP, AND THIS IS IT. `setBuildConfiguration:
// buildHandler:` sets the configuration and the build handler every later rebuild uses, so
// a second call anywhere — a later phase configuring "its" menu — silently REPLACES this one
// (whichever runs last wins: UIMainMenuSystem.h; Phase 3's red team, attack-p3-1 B1). So:
//   - every configuration preference goes in `main_menu_configuration`, and
//   - every change to the menu's CONTENTS is a contributor function called from
//     `build_main_menu` — the EXTENSION POINT. Phase 3's key-command bridge (⌘= / ⌘− / ⌘0
//     while editing, …) adds its own contributor there (`view_commands(builder, app)`, say),
//     beside `undo_redo`.
// Two traps at that point (R7):
//   - with a build handler set, UIKit no longer calls `-buildMenuWithBuilder:` on iPadOS 26
//     (UIMainMenuSystem.h: the handler is used "instead of calling" it), so a responder's
//     override added later is silently SKIPPED, not merged: menu content goes in
//     `build_main_menu`, never in a responder;
//   - the "never a ⌘Z or ⌘N key input" pin reads THIS file only. A contributor must be
//     defined here (`platform::tests::every_menu_contributor_is_defined_in_ios_rs`), and
//     Phase 3, whose key table lives elsewhere (`native_keys::MENU`, attack-p3-1 B1), must
//     extend that pin to read its table too.
// `platform::tests::the_main_menu_is_configured_once` pins that `setBuildConfiguration`
// appears exactly once in the crate's source, here.

/// The app's ONE main-menu configuration (mobile plan 2.3), set once, on the main thread,
/// from `setup`. `UIMainMenuSystem` and its configuration are iOS 26 API: before iPadOS 26
/// nothing is done by choice (the default main menu stays — see the MARK, R2), and the guard
/// must stay FIRST, because the deployment target (16.4) admits systems where the classes
/// are missing and resolving one panics at every launch
/// (`platform::tests::every_ios_26_call_is_behind_the_availability_guard`, R1).
fn install_main_menu(app: tauri::AppHandle) {
    if !objc2::available!(ios = 26.0) {
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let config = main_menu_configuration(mtm);
    let handler = RcBlock::new(move |builder: NonNull<ProtocolObject<dyn UIMenuBuilder>>| {
        // SAFETY: UIKit hands the build handler a live builder for the length of the call.
        let builder = unsafe { builder.as_ref() };
        build_main_menu(builder, &app);
    });
    UIMainMenuSystem::sharedSystem(mtm).setBuildConfiguration_buildHandler(&config, Some(&handler));
    #[cfg(debug_assertions)]
    eprintln!("[pf-shell] main menu configured: text formatting and new scene removed");
}

/// What the main menu INCLUDES — every preference, in one place (the extension point's
/// first half): the text-formatting group (Format ▸ Bold / Bigger / Smaller…, which ran
/// WebKit's editing commands on the outline's controlled editor) and the new-scene group
/// (File ▸ New Window: the app is one window) are removed. Cut, Copy, Paste and Select All
/// stay the system's — WebKit handles them and fires the DOM events the row editor takes.
fn main_menu_configuration(mtm: MainThreadMarker) -> Retained<UIMainMenuSystemConfiguration> {
    let config = UIMainMenuSystemConfiguration::new(mtm);
    config.setTextFormattingPreference(UIMenuSystemElementGroupPreference::Removed);
    config.setNewScenePreference(UIMenuSystemElementGroupPreference::Removed);
    config
}

/// The main menu's CONTENTS: run by UIKit on every (re)build of the ONE configuration above.
///
/// THE EXTENSION POINT. Each contributor edits the menu it is handed and nothing else; a
/// later phase adds its own contributor HERE — never a second `setBuildConfiguration` call,
/// which would silently replace this whole configuration (see the MARK above) — and defines
/// it in this file (R7). A contributor must never give ⌘Z or ⌘N a key equivalent: ⌘Z is
/// claimed by the page first (App.tsx; the template sheet's own fields claim theirs), and
/// there is no new window (`platform::tests::the_ios_menu_routes_undo_through_the_page`).
///
/// A debug build traces what was actually INSTALLED (R0): the simulator check requires
/// "undo/redo replaced", so a build where the Undo group moved or vanished fails there.
fn build_main_menu(builder: &ProtocolObject<dyn UIMenuBuilder>, app: &tauri::AppHandle) {
    let undo = undo_redo(builder, app);
    // Phase 3: the key-command bridge's contributor goes here.
    #[cfg(debug_assertions)]
    eprintln!("[pf-shell] main menu built: undo/redo {}", undo.trace());
    #[cfg(debug_assertions)]
    trace_menu_keys(builder);
    #[cfg(not(debug_assertions))]
    let _ = undo;
}

/// The Phase 3 check's key dump (debug builds only; behaviour-free): every `UIKeyCommand`
/// in the BUILT main menu, one short line each — `[pf-shell] menu key: <action> <input as
/// hex code points> <modifierFlags as decimal> <title>` — then `[pf-shell] menu keys:
/// <count>`, which the check requires along with that many key lines. Short lines, each
/// written whole in one write, because a unified-log entry can be cut between writes. The
/// check reads it for the View commands Phase 3 installs and for any OTHER key command on a
/// matrix signature (a collision with the page's shortcuts: the system's Find group's ⌘E,
/// say).
#[cfg(debug_assertions)]
fn trace_menu_keys(builder: &ProtocolObject<dyn UIMenuBuilder>) {
    use objc2_ui_kit::{UIKeyCommand, UIMenuRoot};
    use std::io::Write;
    fn walk(menu: &UIMenu, n: &mut usize) {
        for el in menu.children().iter() {
            if let Some(sub) = el.downcast_ref::<UIMenu>() {
                walk(sub, n);
            } else if let Some(k) = el.downcast_ref::<UIKeyCommand>() {
                let input = k.input().map(|s| s.to_string()).unwrap_or_default();
                let hex: Vec<String> = input.chars().map(|c| format!("{:04X}", c as u32)).collect();
                let hex = if hex.is_empty() { "-".to_string() } else { hex.join("+") };
                // SAFETY: reading a key command's selector has no precondition.
                let action = unsafe { k.action() }
                    .map(|s| s.name().to_string_lossy().into_owned())
                    .unwrap_or_else(|| "nil".to_string());
                // ONE write per line: `eprintln!` writes its pieces separately, and tauri's
                // stderr reader cut a line between two of them into two unified-log entries
                // (measured at C1: "findAndReplace: 0066 1572864" here, its title in the next).
                let line = format!("[pf-shell] menu key: {action} {hex} {} {}\n", k.modifierFlags().0, k.title());
                let _ = std::io::stderr().write_all(line.as_bytes());
                *n += 1;
            }
        }
    }
    // SAFETY: UIMenuRoot is UIKit's own identifier constant (iOS 13+).
    let root = unsafe { UIMenuRoot };
    let mut n = 0usize;
    if let Some(menu) = builder.menuForIdentifier(root) {
        walk(&menu, &mut n);
    }
    let line = format!("[pf-shell] menu keys: {n}\n");
    let _ = std::io::stderr().write_all(line.as_bytes());
}

/// What `undo_redo` did to the menu it was handed (R0).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UndoRedoInstall {
    /// The system's Undo group was replaced by the app's.
    Replaced,
    /// There was no Undo group: the app's went in at the start of Edit.
    InsertedAtEditStart,
    /// Nothing went in — no main thread, no Undo group and no Edit menu, or the menu did
    /// not hold the app's group afterwards.
    NotInstalled,
}

impl UndoRedoInstall {
    /// The debug trace's words (the simulator check greps "undo/redo replaced").
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    fn trace(self) -> &'static str {
        match self {
            UndoRedoInstall::Replaced => "replaced",
            UndoRedoInstall::InsertedAtEditStart => "inserted at the start of Edit",
            UndoRedoInstall::NotInstalled => "NOT installed",
        }
    }
}

/// The identifier of the app's Undo / Redo group (re-queried after it goes in, R0).
const UNDO_REDO_GROUP: &str = "com.ryandiv.promptflow.undo-redo";

/// Edit ▸ Undo / Redo act on the OUTLINE's store — THROUGH THE PAGE (M2): each emits
/// `menu-undo-redo` ("undo" / "redo") to the page, which runs it through the one undo path
/// (`api.undo` → the `undo` command → `commands::undo_local`) unless a question or the
/// template sheet is up — then it is refused, so the menu bar can never change the outline
/// behind a modal (App.tsx). As two actions with NO key equivalents: ⌘Z and ⇧⌘Z stay the
/// page's, which sees them first and claims them (App.tsx), exactly as on the Mac. The
/// system's Undo group is replaced whole with an inline group of the two (attack-p2-1 m5:
/// replacing a menu needs no block that returns an array). Answers what it installed.
fn undo_redo(builder: &ProtocolObject<dyn UIMenuBuilder>, app: &tauri::AppHandle) -> UndoRedoInstall {
    let Some(mtm) = MainThreadMarker::new() else {
        return UndoRedoInstall::NotInstalled;
    };
    let undo_app = app.clone();
    let undo = store_action(mtm, "Undo", "com.ryandiv.promptflow.undo", move || {
        let _ = undo_app.emit(MENU_UNDO_REDO_EVENT, "undo");
    });
    let redo_app = app.clone();
    let redo = store_action(mtm, "Redo", "com.ryandiv.promptflow.redo", move || {
        let _ = redo_app.emit(MENU_UNDO_REDO_EVENT, "redo");
    });
    let children = NSArray::from_retained_slice(&[undo, redo]);
    let group_id = NSString::from_str(UNDO_REDO_GROUP);
    let group = UIMenu::menuWithTitle_image_identifier_options_children(
        &NSString::from_str(""),
        None,
        Some(&group_id),
        UIMenuOptions::DisplayInline,
        &children,
        mtm,
    );
    // SAFETY: UIMenuUndoRedo and UIMenuEdit are UIKit's own identifier constants (iOS 13+).
    let (undo_redo_id, edit_id) = unsafe { (UIMenuUndoRedo, UIMenuEdit) };
    let how = if builder.menuForIdentifier(undo_redo_id).is_some() {
        builder.replaceMenuForIdentifier_withMenu(undo_redo_id, &group);
        UndoRedoInstall::Replaced
    } else if builder.menuForIdentifier(edit_id).is_some() {
        builder.insertChildMenu_atStartOfMenuForIdentifier(&group, edit_id);
        UndoRedoInstall::InsertedAtEditStart
    } else {
        UndoRedoInstall::NotInstalled
    };
    if builder.menuForIdentifier(&group_id).is_none() {
        return UndoRedoInstall::NotInstalled;
    }
    how
}

/// The event the iPad menu bar's Undo / Redo send to the page (App.tsx listens).
pub(crate) const MENU_UNDO_REDO_EVENT: &str = "menu-undo-redo";

/// A menu action with a title and an identifier and NO key equivalent (a `UIAction` carries
/// none), running `run` on the main thread when chosen.
fn store_action(
    mtm: MainThreadMarker,
    title: &str,
    id: &str,
    run: impl Fn() + 'static,
) -> Retained<UIMenuElement> {
    let handler = RcBlock::new(move |_action: NonNull<UIAction>| run());
    // SAFETY: the handler is a live block; UIAction copies it.
    let action = unsafe {
        UIAction::actionWithTitle_image_identifier_handler(
            &NSString::from_str(title),
            None,
            Some(&NSString::from_str(id)),
            RcBlock::as_ptr(&handler),
            mtm,
        )
    };
    Retained::into_super(action)
}

// MARK: - The window controls (mobile plan 2.4)

/// The iPadOS window controls over the page, as `window_chrome_insets` answers them:
/// `left` is how far the TopBar must clear them (`platform::chrome_left`), `top_overlap` how
/// far below the page's top they reach, and `raw` what UIKit measured on the WKWebView —
/// `[safe.left, safe.top, horizontally adapted left, vertically adapted top]`, in points —
/// for the Phase 2 check's evidence.
#[derive(serde::Serialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct ChromeInsets {
    left: f64,
    top_overlap: f64,
    raw: [f64; 4],
}

/// Measure the iPadOS window controls' footprint over the page (mobile plan 2.4). tao
/// hard-codes the scene's windowing-control style to `minimalStyle`, whose controls sit in
/// the window's top-left corner — over the TopBar's ‹ › in a resizable window. UIKit says
/// where through the iPadOS 26 layout regions adapted round that corner
/// (`safeAreaLayoutRegionWithCornerAdaptation:`), read on the WKWebView on the main
/// thread. Before iPadOS 26 there are no such controls (and no such regions): nothing to
/// clear. The page asks at load and once a resize settles (`lib/windowChrome.ts`); qa stubs
/// the answer. Off the main thread for the store's sake like every async command, it waits
/// at most a second for the main thread.
///
/// The availability guard stays FIRST: the regions are iOS 26 API, and the deployment target
/// (16.4) admits systems without them (R1).
#[tauri::command]
pub async fn window_chrome_insets(webview: tauri::Webview) -> Result<ChromeInsets, String> {
    if !objc2::available!(ios = 26.0) {
        return Ok(ChromeInsets::default());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = std::sync::mpsc::channel();
        webview
            .with_webview(move |pw| {
                let _ = tx.send(measure_chrome(pw.inner()));
            })
            .map_err(|e| e.to_string())?;
        let insets = rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .map_err(|_| "the window controls could not be measured".to_string())?;
        #[cfg(debug_assertions)]
        eprintln!(
            "[pf-shell] chrome left={} top_overlap={} raw={:?}",
            insets.left, insets.top_overlap, insets.raw
        );
        Ok(insets)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// UIKit's measurements of the WKWebView, on the main thread (`with_webview` runs there).
/// The layout regions are iOS 26 API: reached only from `window_chrome_insets`, behind its
/// availability guard (R1).
fn measure_chrome(wk: *mut std::ffi::c_void) -> ChromeInsets {
    use objc2_ui_kit::{UIView, UIViewLayoutRegion, UIViewLayoutRegionAdaptivityAxis};
    if MainThreadMarker::new().is_none() {
        return ChromeInsets::default();
    }
    // SAFETY: tauri hands `with_webview` the live WKWebView, a UIView, on the main thread.
    let Some(view) = (unsafe { (wk as *const UIView).as_ref() }) else {
        return ChromeInsets::default();
    };
    let safe = view.safeAreaInsets();
    let adapted = |axis| view.edgeInsetsForLayoutRegion(&UIViewLayoutRegion::safeAreaLayoutRegionWithCornerAdaptation(axis));
    let h = adapted(UIViewLayoutRegionAdaptivityAxis::Horizontal);
    let v = adapted(UIViewLayoutRegionAdaptivityAxis::Vertical);
    ChromeInsets {
        left: super::chrome_left(h.left, safe.left, v.top, safe.top),
        top_overlap: (v.top - safe.top).max(0.0),
        raw: [safe.left, safe.top, h.left, v.top],
    }
}

// MARK: - The debug viewport hook (the Phase 2 check, D2.11)

/// The spike harness's F8 (`src/spike/index.tsx`, driven by `scripts/sim-shell-check.sh`):
/// narrow the page inside its full-screen window, because iPadOS windowed mode can be neither
/// entered nor resized unattended (`simkeys` only taps and types; a CGEvent never reaches a
/// simulator app). It sets the WKWebView's frame to `width` × `height` points from the
/// window's top-left corner, each clamped to its superview (a `height` of 0, or none, keeps
/// the full height), and stops the frame following the window; with no `width` it puts the
/// frame back on the superview's bounds and its flexible width and height. What the page gets
/// is real iOS WebKit layout at that size and real `resize` and `matchMedia` events. It
/// answers the frame's size as set.
///
/// A DEBUG build only — not even compiled into a release — and only for a store whose spike
/// harness is on: the `spike` setting a `PROMPTFLOW_SPIKE=1` launch writes is the real gate.
/// `commands::spike_allowed` is asked too, as D2.11 says, but in a debug-only function it
/// always answers yes (the policy keeps the harness in debug builds — R4); it would only
/// bite if the hook were ever compiled into a release. `platform::tests::
/// the_viewport_hook_is_debug_and_ios_only` pins the cfg and both calls.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn spike_viewport(
    webview: tauri::Webview,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<[f64; 2], String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        {
            let state = webview.app_handle().state::<crate::commands::StoreState>();
            let store = state.lock().unwrap();
            let harness_on = store.get_setting("spike").as_deref() == Some("1");
            // Always allowed here (a debug build); `harness_on` is the gate that refuses (R4).
            if !crate::commands::spike_allowed(!cfg!(debug_assertions), store.sync_mode().is_some()) || !harness_on {
                return Err("the viewport hook answers only the spike harness".to_string());
            }
        }
        let (tx, rx) = std::sync::mpsc::channel();
        webview
            .with_webview(move |pw| {
                let _ = tx.send(set_viewport(pw.inner(), width, height));
            })
            .map_err(|e| e.to_string())?;
        let size = rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .map_err(|_| "the viewport could not be set".to_string())??;
        eprintln!("[pf-shell] viewport {}x{}", size[0], size[1]);
        Ok(size)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The F8 frame change itself, on the main thread (`with_webview` runs there).
#[cfg(debug_assertions)]
fn set_viewport(wk: *mut std::ffi::c_void, width: Option<f64>, height: Option<f64>) -> Result<[f64; 2], String> {
    use objc2_ui_kit::{UIView, UIViewAutoresizing};
    if MainThreadMarker::new().is_none() {
        return Err("not on the main thread".to_string());
    }
    // SAFETY: tauri hands `with_webview` the live WKWebView, a UIView, on the main thread.
    let Some(view) = (unsafe { (wk as *const UIView).as_ref() }) else {
        return Err("no webview".to_string());
    };
    let Some(window_view) = view.superview() else {
        return Err("the webview is not in a view".to_string());
    };
    let full = window_view.bounds();
    let mut frame = full;
    match width {
        Some(w) => {
            frame.size.width = w.clamp(1.0, full.size.width);
            frame.size.height = match height {
                Some(h) if h > 0.0 => h.min(full.size.height),
                _ => full.size.height,
            };
            view.setAutoresizingMask(UIViewAutoresizing::None);
        }
        None => view.setAutoresizingMask(UIViewAutoresizing::FlexibleWidth | UIViewAutoresizing::FlexibleHeight),
    }
    view.setFrame(frame);
    Ok([frame.size.width, frame.size.height])
}

/// What iOS does as soon as the store is open, before anything can read a secret.
pub(super) fn after_store_open(store: &Store, app_data: Option<&Path>) {
    if let Some(dir) = app_data {
        if let Err(e) = exclude_from_backup(dir) {
            eprintln!("could not keep the app's data out of backups: {e}");
        }
    }
    // A store that is not paired and names no server holds no credentials:
    // whatever items this namespace still has — a pairing that failed after the
    // keychain write, a Leave, an earlier install — go (attack-security m5). The
    // trace says how many went: the Phase 8 check clears its own runs' items this
    // way, and reads it.
    if store.sync_phase() == crate::store::SyncPhase::Unconfigured
        && store
            .get_setting(crate::sync::URL_KEY)
            .is_none_or(|u| u.trim().is_empty())
    {
        let mut removed = 0;
        for k in [crate::sync::keychain::Kind::Bearer, crate::sync::keychain::Kind::AccessSecret] {
            if matches!(crate::sync::keychain::delete(k), Ok(true)) {
                removed += 1;
            }
        }
        crate::sync_trace!("launch keychain cleanup removed={removed}");
    }
}

/// Keep the app's data directory — the store, its pre-join backups, the spike log — out of
/// iCloud and computer backups. The keychain items are `ThisDeviceOnly` and never leave the
/// device; a store restored without them onto another device would sync under the same
/// device id as the original (attack-security M1 — `sync::pair_with` re-mints it for a
/// joined store that lost its bearer; this keeps the store from travelling at all).
fn exclude_from_backup(dir: &Path) -> Result<(), String> {
    use objc2_foundation::{NSNumber, NSString, NSURLIsExcludedFromBackupKey, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&dir.to_string_lossy()));
    let yes = NSNumber::new_bool(true);
    // SAFETY: the value for NSURLIsExcludedFromBackupKey is an NSNumber boolean.
    unsafe { url.setResourceValue_forKey_error(Some(&yes), NSURLIsExcludedFromBackupKey) }
        .map_err(|e| e.localizedDescription().to_string())
}

/// The device's idiom for the page's stamp: "phone" on an iPhone, "pad" otherwise (an iPad,
/// a Mac running the iPad app). Off the main thread UIKit cannot be asked, and the answer
/// falls back to "pad".
pub(super) fn idiom() -> &'static str {
    use objc2_ui_kit::{UIDevice, UIUserInterfaceIdiom};
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return "pad";
    };
    if UIDevice::currentDevice(mtm).userInterfaceIdiom() == UIUserInterfaceIdiom::Phone {
        "phone"
    } else {
        "pad"
    }
}

/// Make the page's WKWebView the first responder, so a hardware keyboard reaches the page
/// from launch — as on the Mac, where the window is key and every shortcut works before
/// anything is clicked. Without it iPadOS routes keys to nothing until the first touch
/// or trackpad click (measured in the spike: a programmatic `focus()` gave the editor DOM
/// focus while `document.hasFocus()` stayed false and no keydown arrived). It does not
/// raise the on-screen keyboard: no editor is focused when the page loads.
pub(super) fn keyboard_focus<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let _ = webview.with_webview(|pw| {
        let wk = pw.inner() as *mut objc2::runtime::AnyObject;
        if let Some(wk) = unsafe { wk.as_ref() } {
            let _: bool = unsafe { objc2::msg_send![wk, becomeFirstResponder] };
        }
    });
}
