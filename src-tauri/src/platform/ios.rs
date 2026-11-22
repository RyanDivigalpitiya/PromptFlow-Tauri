//! The iOS half of the platform seam (mobile plan 2.1): the WKWebView as the hardware
//! keyboard's first responder, the app's data kept out of backups, the launch clean-up of
//! an unpaired store's keychain items, and the iOS lifecycle triggers of the sync loop.
//! Moved here from `lib.rs` verbatim. The keychain itself (`ios_keychain.rs`, behind
//! `sync::keychain`) and the pairing pasteboard stay where Phase 8 reviewed them.

use std::path::Path;

use crate::store::Store;

/// Everything iOS starts once the store is managed: the sync loop's lifecycle and network
/// triggers (`ios_sync`).
pub(super) fn setup(_app: &mut tauri::App) -> tauri::Result<()> {
    crate::ios_sync::start();
    Ok(())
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
