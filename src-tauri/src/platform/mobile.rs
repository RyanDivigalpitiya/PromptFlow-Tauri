//! The mobile half of the platform seam (mobile plan 2.1), shared by iOS and Android: the
//! page's platform stamp and the sync loop on its mobile schedule. What is iOS-only lives
//! in `ios.rs`.

/// Stamps `<html data-platform="mobile" data-idiom="pad|phone">` at document start, before
/// any page script or first paint, so the frontend's `lib/platform.ts` answers "mobile?" and
/// "iPhone?" synchronously and the CSS can key on them (`platform::stamp_script`). Desktop
/// registers nothing: the absent attribute is the desktop. Built in `run()`, on the main
/// thread, which is where UIKit answers the idiom.
pub(super) fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("pf-platform")
        .js_init_script(super::stamp_script(idiom()))
        .build()
}

/// "phone" on an iPhone, "pad" otherwise.
fn idiom() -> &'static str {
    #[cfg(target_os = "ios")]
    return super::ios::idiom();
    // Android is not built; an idiom nobody measured reads as the iPad's.
    #[cfg(not(target_os = "ios"))]
    "pad"
}

/// Mobile runs none of the desktop half: no auto-archive (the Mac is the only archiver — a
/// mobile sweep is what mass-deleted the adopted outline in the August bootstrap), no menu
/// bar, and its window is shown by its own config. It runs the SAME sync loop on its own
/// schedule (Phase 8.4), woken by its lifecycle and network path (`ios_sync`) besides the
/// desktop's triggers.
pub(super) fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    crate::sync::spawn_with(app.handle().clone(), crate::sync::Schedule::MOBILE);
    #[cfg(target_os = "ios")]
    super::ios::setup(app)?;
    Ok(())
}
