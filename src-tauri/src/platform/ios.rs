//! The iOS half of the platform seam (mobile plan 2.1): the WKWebView as the hardware
//! keyboard's first responder, the app's data kept out of backups, the launch clean-up of
//! an unpaired store's keychain items, the iOS lifecycle triggers of the sync loop (all
//! moved here from `lib.rs` verbatim), and the iPadOS main menu (mobile plan 2.3). The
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
// iPadOS 26 gives every app a menu bar (and the hold-⌘ list) built from a default main
// menu, and tao declares no `buildMenuWithBuilder:`, so until this the iPad showed the
// system's: an Edit ▸ Undo / Redo that acted on WebKit's own undo stack (not the outline's
// store), a Format menu that ran WebKit's editing commands on the page's controlled editor,
// and File ▸ New Window into an app that is one window (D2.8).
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
// `platform::tests::the_main_menu_is_configured_once` pins that `setBuildConfiguration`
// appears exactly once in the crate's source, here.

/// The app's ONE main-menu configuration (mobile plan 2.3), set once, on the main thread,
/// from `setup`. Before iPadOS 26 there is no such system and nothing is done (the
/// deployment target is below 26, where calling it would fault).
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
/// which would silently replace this whole configuration (see the MARK above). A contributor
/// must never give ⌘Z or ⌘N a key equivalent: ⌘Z is claimed by the page first (App.tsx; the
/// template sheet's own fields claim theirs), and there is no new window (`platform::tests::
/// the_ios_menu_routes_undo_through_the_store`).
fn build_main_menu(builder: &ProtocolObject<dyn UIMenuBuilder>, app: &tauri::AppHandle) {
    undo_redo(builder, app);
    // Phase 3: the key-command bridge's contributor goes here.
    #[cfg(debug_assertions)]
    eprintln!("[pf-shell] main menu built: undo/redo → store");
}

/// Edit ▸ Undo / Redo act on the OUTLINE's store — `commands::undo_local` / `redo_local`,
/// the one undo path the `undo` / `redo` commands and the Mac's Edit menu also take — as two
/// actions with NO key equivalents: ⌘Z and ⇧⌘Z stay the page's, which sees them first and
/// claims them (App.tsx), exactly as on the Mac. The system's Undo group is replaced whole
/// with an inline group of the two (attack-p2-1 m5: replacing a menu needs no block that
/// returns an array). Each runs off the main thread: the store's lock can be held by a
/// large pull.
fn undo_redo(builder: &ProtocolObject<dyn UIMenuBuilder>, app: &tauri::AppHandle) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let undo_app = app.clone();
    let undo = store_action(mtm, "Undo", "com.ryandiv.promptflow.undo", move || {
        let app = undo_app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = crate::commands::undo_local(&app);
        });
    });
    let redo_app = app.clone();
    let redo = store_action(mtm, "Redo", "com.ryandiv.promptflow.redo", move || {
        let app = redo_app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = crate::commands::redo_local(&app);
        });
    });
    let children = NSArray::from_retained_slice(&[undo, redo]);
    let group = UIMenu::menuWithTitle_image_identifier_options_children(
        &NSString::from_str(""),
        None,
        Some(&NSString::from_str("com.ryandiv.promptflow.undo-redo")),
        UIMenuOptions::DisplayInline,
        &children,
        mtm,
    );
    // SAFETY: UIMenuUndoRedo and UIMenuEdit are UIKit's own identifier constants (iOS 13+).
    let (undo_redo_id, edit_id) = unsafe { (UIMenuUndoRedo, UIMenuEdit) };
    if builder.menuForIdentifier(undo_redo_id).is_some() {
        builder.replaceMenuForIdentifier_withMenu(undo_redo_id, &group);
    } else if builder.menuForIdentifier(edit_id).is_some() {
        builder.insertChildMenu_atStartOfMenuForIdentifier(&group, edit_id);
    }
}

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
