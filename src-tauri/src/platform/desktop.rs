//! The desktop half of the platform seam (mobile plan 2.1): the menu bar and its event
//! routing, the ⌘N window builder, window effects, launch geometry, the auto-archive sweep
//! and the desktop's sync loop. Moved here from `lib.rs` verbatim; the iOS build has one
//! window (D5), no menu bar and no glass, so none of this exists there. `desktop` /
//! `mobile` are the cfg aliases tauri-build emits.

use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::utils::config::WindowEffectsConfig;
use tauri::window::{Effect as WindowEffect, EffectState as WindowEffectState};
use tauri::{AppHandle, Emitter, Manager, TitleBarStyle, WebviewUrl, WebviewWindowBuilder};

use crate::commands::StoreState;

static WINDOW_SEQ: AtomicUsize = AtomicUsize::new(1);

/// Spawn an additional outline window (⌘N / File → New Window). Every window is a full
/// peer: same URL, own per-window view state, mirror synced by the store's delta events.
pub fn spawn_window(app: &AppHandle) -> tauri::Result<String> {
    let label = loop {
        let n = WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = format!("w{n}");
        if app.webview_windows().get(&candidate).is_none() {
            break candidate;
        }
    };
    // Cascade off the focused window so new windows don't stack exactly.
    let offset = app
        .webview_windows()
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .and_then(|w| w.outer_position().ok())
        .map(|p| (p.x as f64 + 28.0, p.y as f64 + 28.0));
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::default())
        .title("PromptFlow")
        .inner_size(1100.0, 760.0)
        .min_inner_size(480.0, 300.0)
        .transparent(true)
        .hidden_title(true)
        .title_bar_style(TitleBarStyle::Overlay)
        // y=24 centers the 12px lights at 22 — the midline of the 44px .topbar strip.
        // (tao's inset resizes the titlebar container to height y+12 and the buttons
        // keep an 8px bottom offset inside it, so button center lands at y-2 from top.)
        .traffic_light_position(tauri::LogicalPosition::new(18.0, 24.0))
        .theme(Some(tauri::Theme::Dark))
        // `Active`, never the NSVisualEffectView default (`FollowsWindowActiveState`,
        // which is also what `state: None` leaves it at): the glass is the app's whole
        // look, and following the active state swaps the material for a flat fill the
        // moment the window stops being key — so a background window read as OPAQUE. The
        // app's own wash (--bg-tint, 45% dark) is constant, so the blur behind it is the
        // only thing that was changing. Must match tauri.conf.json's main window.
        .effects(WindowEffectsConfig {
            effects: vec![WindowEffect::UnderWindowBackground],
            state: Some(WindowEffectState::Active),
            radius: None,
            color: None,
            // tauri-utils 2.10's field: Liquid Glass only (macOS 27+), so it is inert on
            // the UnderWindowBackground material — and `false` is what the config's main
            // window gets by default, keeping the two paths identical.
            interactive: false,
        });
    if let Some((x, y)) = offset {
        builder = builder.position(x, y);
    }
    builder.build()?;
    Ok(label)
}

/// Fraction of the screen's usable WIDTH the app opens at. Height is always the full
/// work area, and the window is centred horizontally in it.
const LAUNCH_WIDTH_FRACTION: f64 = 0.75;

/// Place the app's first window at its launch default: full work-area height, 75% of the
/// work-area width, centred horizontally.
///
/// It has to be code, not config: `tauri.conf.json` takes absolute px only, and the right
/// size depends on the display the app happens to open on. The config window is therefore
/// created `"visible": false` and shown once this has run — resizing a VISIBLE window
/// would make every launch jump from the placeholder rect to the real one.
///
/// The WORK AREA, never `monitor.size()`: on macOS the display bounds include the menu bar
/// and the Dock, so a full-display-height window gets shoved down by AppKit's own frame
/// constraining and hangs its bottom off the screen. Physical units end to end, because
/// that is what the work area is reported in — going through logical points would round
/// twice against the scale factor and leave a seam at the screen edge.
///
/// ⌘N peers deliberately keep their own cascade (see `spawn_window`): this is where the
/// app OPENS, not a rule imposed on every window.
fn place_launch_window(win: &tauri::WebviewWindow) {
    let Some(monitor) = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten())
    else {
        return; // no monitor to measure — leave the config's placeholder rect alone
    };
    let area = *monitor.work_area();
    let width = ((area.size.width as f64) * LAUNCH_WIDTH_FRACTION).round() as u32;
    let _ = win.set_size(tauri::PhysicalSize::new(
        width.max(1),
        area.size.height.max(1),
    ));
    let _ = win.set_position(tauri::PhysicalPosition::new(
        area.position.x + (area.size.width as i32 - width as i32) / 2,
        area.position.y,
    ));
}

fn build_menu(
    app: &AppHandle,
) -> tauri::Result<(tauri::menu::Menu<tauri::Wry>, tauri::menu::Submenu<tauri::Wry>)> {
    let app_menu = SubmenuBuilder::new(app, "PromptFlow")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let new_window = MenuItemBuilder::with_id("pf-new-window", "New Window")
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&new_window)
        .separator()
        .close_window()
        .build()?;
    // Undo/redo are CUSTOM items routed to the store's global undo (one history shared
    // by every window, like the SwiftUI app's single UndoManager). The clipboard items
    // are the predefined roles — without them a macOS webview gets no ⌘C/⌘V/⌘X.
    let undo = MenuItemBuilder::with_id("pf-undo", "Undo")
        .accelerator("CmdOrCtrl+Z")
        .build(app)?;
    let redo = MenuItemBuilder::with_id("pf-redo", "Redo")
        .accelerator("CmdOrCtrl+Shift+Z")
        .build(app)?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .item(&undo)
        .item(&redo)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .build()?;
    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &window_menu])
        .build()?;
    Ok((menu, window_menu))
}

/// The desktop half of `setup`: the auto-archive sweep, the sync loop, the menu bar and
/// its event routing, and the first window's launch geometry.
pub fn setup(app: &mut tauri::App, path: std::path::PathBuf) -> tauri::Result<()> {
    // Auto-archive sweep (deferred a few seconds so windows can load first):
    // completed units older than the retention age out to a JSON archive, then
    // delete. Gated by the "autoArchive" setting (default on), and never on a joiner.
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(4));
        let Some(state) = handle.try_state::<StoreState>() else {
            return;
        };
        let mut store = state.lock().unwrap();
        // The user's toggle, and never on a store that JOINED: the seeding Mac is the
        // only archiver (a joiner's sweep mass-deleted the adopted outline in August).
        if !store.auto_archive_allowed_here() {
            return;
        }
        let cutoff = crate::model::now_ms() - crate::archive::RETENTION_MS;
        let units = crate::archive::collect(&store, Some(cutoff));
        if units.is_empty() {
            return;
        }
        let dir = crate::archive::archive_dir(&path);
        let doc = crate::archive::document(&store, &units, &Default::default(), false);
        let Ok(_) = crate::archive::write_archive(&dir, &doc) else {
            return; // backup failed ⇒ delete nothing
        };
        if let Ok(delta) = store.delete_archived(&units) {
            // A local change like any other: broadcast, and the loop pushes it ~2 s later.
            crate::commands::broadcast_local(&handle, delta, "auto-archive");
        }
    });

    // The sync loop: its own thread, its own 3 s grace before the first cycle,
    // and — the rule that matters — no network I/O ever under the store mutex.
    crate::sync::spawn(app.handle().clone());

    let (menu, window_menu) = build_menu(app.handle())?;
    app.set_menu(menu)?;
    // Must come AFTER set_menu: muda resolves the submenu's NSMenu from
    // the INSTALLED main menu and silently no-ops if it isn't there yet.
    // Registration makes AppKit auto-append the system window-management
    // items (Fill / Center / Move & Resize / Full Screen Tile / Move to
    // <display> / Bring All to Front + the open-window list) — the same
    // set the SwiftUI original gets for free.
    #[cfg(target_os = "macos")]
    window_menu.set_as_windows_menu_for_nsapp()?;
    #[cfg(not(target_os = "macos"))]
    let _ = &window_menu;
    app.on_menu_event(|app, event| match event.id().0.as_str() {
        // Native row (⋯) menu selection: id = pf-row:<action>:<window>:<node>.
        // Route it back to the window that opened the menu so the frontend runs
        // its own drill/copy/delete logic on the right node.
        s if s.starts_with("pf-row:") => {
            let mut parts = s.splitn(4, ':');
            let _ = parts.next(); // "pf-row"
            if let (Some(action), Some(label), Some(node)) =
                (parts.next(), parts.next(), parts.next())
            {
                #[derive(Clone, serde::Serialize)]
                struct RowMenuAction<'a> {
                    action: &'a str,
                    node: &'a str,
                }
                let _ = app.emit_to(
                    tauri::EventTarget::webview_window(label),
                    "row-menu-action",
                    RowMenuAction { action, node },
                );
            }
        }
        // The TopBar Templates menu: id = pf-tpl:<window>:<action>, where the
        // action is `new` or `edit-<template id>`. The action is LAST, so the
        // splitn(3) leaves it whole.
        s if s.starts_with("pf-tpl:") => {
            let mut parts = s.splitn(3, ':');
            let _ = parts.next(); // "pf-tpl"
            if let (Some(label), Some(action)) = (parts.next(), parts.next()) {
                #[derive(Clone, serde::Serialize)]
                struct TemplatesMenuAction<'a> {
                    action: &'a str,
                }
                let _ = app.emit_to(
                    tauri::EventTarget::webview_window(label),
                    "templates-menu-action",
                    TemplatesMenuAction { action },
                );
            }
        }
        "pf-new-window" => {
            let _ = spawn_window(app);
        }
        // The store's ONE undo path, shared with the `undo` command and the iOS main menu.
        "pf-undo" => {
            let _ = crate::commands::undo_local(app);
        }
        "pf-redo" => {
            let _ = crate::commands::redo_local(app);
        }
        _ => {}
    });

    // Last in setup, so the window appears with the menu already installed. `show`
    // runs even if the placement bailed: the config keeps the window hidden purely
    // so the resize can't be seen, and a window that never appears at all is far
    // worse than one at the placeholder size.
    if let Some(main) = app.get_webview_window("main") {
        place_launch_window(&main);
        let _ = main.show();
    }
    Ok(())
}
