//! The mobile half of the platform seam (mobile plan 2.1), shared by iOS and Android: the
//! page's platform stamp and the sync loop on its mobile schedule. What is iOS-only lives
//! in `ios.rs`.

/// Stamps `<html data-platform="mobile">` at document start, before any page script or
/// first paint, so the frontend's `lib/platform.ts` answers "mobile?" synchronously and
/// the CSS can key on it. Desktop registers nothing: the absent attribute is the desktop.
pub(super) fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("pf-platform")
        .js_init_script(r#"document.documentElement.dataset.platform = "mobile";"#)
        .build()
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
