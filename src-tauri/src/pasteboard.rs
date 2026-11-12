//! The Mac's half of pairing's transport (design D8.8): the code goes onto the general
//! pasteboard FROM RUST — it is never returned to the webview, whose renderer has no
//! business holding a bearer (the `SyncConfigOut` rule) — and comes off it again.
//!
//! - The string goes out with the empty `org.nspasteboard.ConcealedType` and `TransientType`
//!   markers (clipboard managers and the system's clipboard history skip such items).
//!   `CurrentHostOnly` is NOT set: Universal Clipboard is how the code reaches the iPad.
//! - 120 s later it is cleared — only if the pasteboard's `changeCount` is still the one
//!   this write produced (anything copied since is the user's, and is left alone), and the
//!   pasteboard is never read back. The wait is on the WALL clock, so a Mac that slept
//!   through it still clears on waking; and a quit before then clears it at exit
//!   (attack-security m6).
//!
//! NSPasteboard is not main-thread-only, but every call on the GENERAL pasteboard is made
//! through `run_on_main_thread` anyway; the unit test works on a private, uniquely named one.
#![cfg(target_os = "macos")]

use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
use objc2_foundation::{NSData, NSString};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

pub const CONCEALED: &str = "org.nspasteboard.ConcealedType";
pub const TRANSIENT: &str = "org.nspasteboard.TransientType";
/// How long a copied code stays on the pasteboard if nothing replaces it (Q8-10).
pub const CLEAR_AFTER: Duration = Duration::from_secs(120);

/// Put `text` on `pb` as a concealed, transient string; the `changeCount` it left.
pub fn put_secret(pb: &NSPasteboard, text: &str) -> isize {
    pb.clearContents();
    // SAFETY: an immutable AppKit static.
    let string_type = unsafe { NSPasteboardTypeString };
    pb.setString_forType(&NSString::from_str(text), string_type);
    let empty = NSData::new();
    pb.setData_forType(Some(&empty), &NSString::from_str(CONCEALED));
    pb.setData_forType(Some(&empty), &NSString::from_str(TRANSIENT));
    pb.changeCount()
}

/// Clear `pb` only if nothing has been put on it since `count`. Whether it cleared.
pub fn clear_if_unchanged(pb: &NSPasteboard, count: isize) -> bool {
    if pb.changeCount() != count {
        return false;
    }
    pb.clearContents();
    true
}

/// The general pasteboard's count our last code left, until it is cleared.
static PENDING: Mutex<Option<isize>> = Mutex::new(None);

/// Put a pairing code on the GENERAL pasteboard (on the main thread, waited for), then
/// clear it after `CLEAR_AFTER` if untouched. Call from a background thread.
pub fn put_and_clear_later(app: &tauri::AppHandle, code: String) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let pb = NSPasteboard::generalPasteboard();
        let _ = tx.send(put_secret(&pb, &code));
    })
    .map_err(|e| e.to_string())?;
    let count = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| "the pasteboard did not answer".to_string())?;
    *PENDING.lock().unwrap() = Some(count);
    let app = app.clone();
    std::thread::spawn(move || {
        let due = SystemTime::now() + CLEAR_AFTER;
        while SystemTime::now() < due {
            std::thread::sleep(Duration::from_secs(1));
        }
        if PENDING.lock().unwrap().take() == Some(count) {
            let _ = app.run_on_main_thread(move || {
                clear_if_unchanged(&NSPasteboard::generalPasteboard(), count);
            });
        }
    });
    Ok(())
}

/// At exit (`RunEvent::Exit`, on the main thread): a code still pending is cleared if
/// untouched — a quit inside the two minutes must not leave it behind.
pub fn clear_on_exit() {
    if let Some(count) = PENDING.lock().unwrap().take() {
        clear_if_unchanged(&NSPasteboard::generalPasteboard(), count);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A private, uniquely named pasteboard — never the general one — released afterwards
    /// (`releaseGlobally` is `oneway`, so objc2-app-kit has no binding for it).
    #[test]
    fn a_pairing_code_goes_out_concealed_and_transient_and_is_cleared_only_if_untouched() {
        let pb = NSPasteboard::pasteboardWithUniqueName();
        // SAFETY: an immutable AppKit static.
        let string_type = unsafe { NSPasteboardTypeString };
        let count = put_secret(&pb, "pfpair1-test");
        assert_eq!(pb.stringForType(string_type).map(|s| s.to_string()).as_deref(), Some("pfpair1-test"));
        let types: Vec<String> = pb.types().map(|a| a.iter().map(|t| t.to_string()).collect()).unwrap_or_default();
        for want in [CONCEALED, TRANSIENT] {
            assert!(types.iter().any(|t| t == want), "{want} missing from {types:?}");
        }
        // Something else copied since: left alone.
        pb.clearContents();
        pb.setString_forType(&NSString::from_str("the user's own"), string_type);
        assert!(!clear_if_unchanged(&pb, count));
        assert_eq!(pb.stringForType(string_type).map(|s| s.to_string()).as_deref(), Some("the user's own"));
        // Untouched: cleared.
        let count = put_secret(&pb, "pfpair1-again");
        assert!(clear_if_unchanged(&pb, count));
        assert_eq!(pb.stringForType(string_type), None);
        // SAFETY: a pasteboard this test created; released once.
        let _: () = unsafe { objc2::msg_send![&*pb, releaseGlobally] };
    }
}
