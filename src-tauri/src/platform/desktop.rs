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
use crate::menus::MenuEntry;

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

/// One NSMenu entry, ready to build: what `nsmenu_plan` turns a menu model into. Pure, so
/// `cargo test` pins the native menus' exact items, ids, titles and separators without
/// AppKit.
#[derive(Debug, Clone, PartialEq)]
pub enum NsItem {
    Item { id: String, title: String },
    Submenu { title: String, items: Vec<NsItem> },
    Separator,
}

/// A label as an NSMenu item title. On macOS muda treats a lone `&` as a mnemonic marker
/// and eats it, so it has to be doubled — and "Discuss & Plan" is exactly the kind of name
/// a template gets. The ONLY place `&` is escaped: the menu model (`menus.rs`) and the
/// in-app menus carry raw names.
pub fn nsmenu_label(name: &str) -> String {
    name.replace('&', "&&")
}

/// The NSMenu for a menu model: an item per `Item` (its id from `id(action)`), a submenu
/// per `Group`, a separator per `Separator` — every title through `nsmenu_label`.
pub fn nsmenu_plan(entries: &[MenuEntry], id: &dyn Fn(&str) -> String) -> Vec<NsItem> {
    entries
        .iter()
        .map(|e| match e {
            MenuEntry::Item { action, label, .. } => NsItem::Item { id: id(action), title: nsmenu_label(label) },
            MenuEntry::Group { label, items } => NsItem::Submenu { title: nsmenu_label(label), items: nsmenu_plan(items, id) },
            MenuEntry::Separator => NsItem::Separator,
        })
        .collect()
}

/// Build a plan as a native menu. Main thread only (AppKit menus are), so the popup
/// commands call it inside `run_on_main_thread`. A `Submenu` is an `IsMenuItem`, and its
/// children fire the SAME `app.on_menu_event` as any other item — so the `pf-row:` routing
/// in `setup` needs no knowledge that an item is nested.
pub fn render_nsmenu(app: &AppHandle, plan: &[NsItem]) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let mut b = MenuBuilder::new(app);
    for it in plan {
        b = match it {
            NsItem::Item { id, title } => b.text(id.as_str(), title),
            NsItem::Submenu { title, items } => b.item(&render_submenu(app, title, items)?),
            NsItem::Separator => b.separator(),
        };
    }
    b.build()
}

fn render_submenu(app: &AppHandle, title: &str, plan: &[NsItem]) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    let mut b = SubmenuBuilder::new(app, title);
    for it in plan {
        b = match it {
            NsItem::Item { id, title } => b.text(id.as_str(), title),
            NsItem::Submenu { title, items } => b.item(&render_submenu(app, title, items)?),
            NsItem::Separator => b.separator(),
        };
    }
    b.build()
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
    // Edit ▸ Spelling and Grammar / Substitutions: native items muda has no predefined
    // kind for, added to the installed bar for the same reason (see macos_defaults.rs).
    #[cfg(target_os = "macos")]
    crate::macos_defaults::install_text_menus();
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
        // The store's ONE undo path, shared with the `undo` command and the iOS main menu. A CLICK
        // here goes to the store directly, whatever the page shows (M2): behind the template sheet
        // and while a window presents (the Project Tracker's D13) it is the accepted gap, recorded
        // on the hub — only the key equivalent, which the page swallows there, is refused.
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::menus::{row_menu, templates_menu, TrackerEntry};
    use crate::model::NodeKind;
    use crate::templates::Template;

    fn tpl(id: &str, name: &str) -> Template {
        Template { id: id.into(), name: name.into(), body: "x".into(), updated_at: 7 }
    }

    const NODE: &str = "0b7e2a8c-1f0e-4f43-9a51-3f8e0c2d9b11";

    /// `popup_row_menu`'s ids: `pf-row:<action>:<window>:<node>`.
    fn row_ids(a: &str) -> String {
        format!("pf-row:{a}:w3:{NODE}")
    }

    fn it(action: &str, title: &str) -> NsItem {
        NsItem::Item { id: row_ids(action), title: title.into() }
    }

    /// The ⋯ NSMenu is exactly what it was before the menu model existed: the per-kind
    /// items, the "Prompt Templates" submenu on a prompt (titles `&`-doubled), a separator
    /// iff anything is above, and Delete — written out here, item for item, for every kind.
    #[test]
    fn the_row_nsmenu_is_unchanged() {
        let plan = |k, c, t: &[Template]| nsmenu_plan(&row_menu(k, c, t, false, None, None, None), &row_ids);
        let tpls = vec![tpl("x", "Discuss & Plan"), tpl("y", "Other")];
        let del = it("delete", "Delete");
        assert_eq!(plan(NodeKind::BulletPoint, false, &tpls), [it("zoom", "Zoom In"), it("copy", "Copy"), NsItem::Separator, del.clone()]);
        assert_eq!(plan(NodeKind::Checkbox, true, &[]), [it("zoom", "Zoom In"), it("copy", "Copy"), NsItem::Separator, del.clone()]);
        assert_eq!(plan(NodeKind::Line, false, &tpls), [del.clone()]);
        assert_eq!(
            plan(NodeKind::PromptDraft, false, &[]),
            [it("zoom", "Zoom In"), it("copy-md", "Copy Markdown"), it("copy-raw", "Copy Raw"), NsItem::Separator, del.clone()]
        );
        assert_eq!(
            plan(NodeKind::PromptDraft, true, &tpls),
            [
                it("zoom", "Zoom In"),
                it("copy-md", "Copy Markdown"),
                it("copy-raw", "Copy Raw"),
                it("copy-subtree", "Copy Subtree"),
                NsItem::Submenu {
                    title: "Prompt Templates".into(),
                    items: vec![it("tpl-x", "Discuss && Plan"), it("tpl-y", "Other")],
                },
                NsItem::Separator,
                del,
            ]
        );
    }

    /// The Project Tracker's entries on the Mac's ⋯ NSMenu (D7): each its own item, titled what it
    /// will do, with the id `pf-row:<action>:<window>:<node>` the menu route parses, after the copies
    /// and before the "Prompt Templates" submenu and the separator — the unchanged menu above with
    /// one item added. A divider whose project or stage flag counts gets its removal (Phase 2 review:
    /// `menus::tracker_entry` names no other on a line), drawn before a separator and Delete.
    #[test]
    fn the_row_nsmenu_offers_the_tracker_entries() {
        let plan = |k, c, t: &[Template], e| nsmenu_plan(&row_menu(k, c, t, false, None, None, Some(e)), &row_ids);
        let tpls = vec![tpl("x", "Discuss & Plan")];
        let del = it("delete", "Delete");
        assert_eq!(
            plan(NodeKind::BulletPoint, false, &tpls, TrackerEntry::MakeProject),
            [it("zoom", "Zoom In"), it("copy", "Copy"), it("make-project", "Make Project"), NsItem::Separator, del.clone()]
        );
        assert_eq!(
            plan(NodeKind::Checkbox, true, &[], TrackerEntry::RemoveStage),
            [it("zoom", "Zoom In"), it("copy", "Copy"), it("remove-stage", "Remove Stage"), NsItem::Separator, del.clone()]
        );
        assert_eq!(
            plan(NodeKind::PromptDraft, true, &tpls, TrackerEntry::RemovePhase),
            [
                it("zoom", "Zoom In"),
                it("copy-md", "Copy Markdown"),
                it("copy-raw", "Copy Raw"),
                it("copy-subtree", "Copy Subtree"),
                it("remove-phase", "Remove Phase"),
                NsItem::Submenu { title: "Prompt Templates".into(), items: vec![it("tpl-x", "Discuss && Plan")] },
                NsItem::Separator,
                del.clone(),
            ]
        );
        for e in [TrackerEntry::RemoveProject, TrackerEntry::RemoveStage] {
            assert_eq!(plan(NodeKind::Line, false, &tpls, e), [it(e.action(), e.label()), NsItem::Separator, del.clone()], "{e:?} on a divider");
        }
        for e in TrackerEntry::ALL {
            let p = plan(NodeKind::BulletPoint, false, &[], e);
            assert_eq!(p[2], it(e.action(), e.label()), "{e:?}");
        }
    }

    /// The Templates NSMenu: every template (`edit-<id>`, title `&`-doubled), a separator,
    /// "New Template…" — and "New Template…" alone for an empty table. Ids are
    /// `pf-tpl:<window>:<action>`.
    #[test]
    fn the_templates_nsmenu_is_unchanged() {
        let ids = |a: &str| format!("pf-tpl:w3:{a}");
        let item = |a: &str, t: &str| NsItem::Item { id: ids(a), title: t.into() };
        let tpls = vec![tpl("0b9c6f1e-1111-4111-8111-111111111111", "A & B"), tpl("New-Feature-Plan", "New Feature: Plan")];
        assert_eq!(
            nsmenu_plan(&templates_menu(&tpls), &ids),
            [
                item("edit-0b9c6f1e-1111-4111-8111-111111111111", "A && B"),
                item("edit-New-Feature-Plan", "New Feature: Plan"),
                NsItem::Separator,
                item("new", "New Template…"),
            ]
        );
        assert_eq!(nsmenu_plan(&templates_menu(&[]), &ids), [item("new", "New Template…")]);
    }

    /// A `&` in a template's name must reach AppKit doubled, or muda eats it as a
    /// mnemonic marker and "Discuss & Plan" renders as "Discuss  Plan". The model keeps it
    /// raw (`menus::tests::row_menu_keeps_raw_names`); the renderer doubles it.
    #[test]
    fn a_template_name_keeps_its_ampersand() {
        let plan = nsmenu_plan(&row_menu(NodeKind::PromptDraft, false, &[tpl("x", "Discuss & Plan")], false, None, None, None), &row_ids);
        let sub = plan.iter().find_map(|i| match i {
            NsItem::Submenu { items, .. } => Some(items.clone()),
            _ => None,
        });
        assert_eq!(sub, Some(vec![it("tpl-x", "Discuss && Plan")]));
    }

    /// muda eats a lone `&` as a mnemonic marker on macOS.
    #[test]
    fn menu_labels_double_the_ampersand() {
        assert_eq!(nsmenu_label("Context & Problem"), "Context && Problem");
        assert_eq!(nsmenu_label("plain"), "plain");
        assert_eq!(nsmenu_label("A & B & C"), "A && B && C");
    }

    /// Every item comes back out of `setup`'s parse of its id intact — the action, the
    /// window and the node — or the selection would reach a window that does not exist and
    /// nothing would happen. (A NAME may hold a colon; only the id reaches the item id.)
    #[test]
    fn every_nsmenu_item_survives_the_menu_route() {
        fn flat(plan: &[NsItem], out: &mut Vec<String>) {
            for i in plan {
                match i {
                    NsItem::Item { id, .. } => out.push(id.clone()),
                    NsItem::Submenu { items, .. } => flat(items, out),
                    NsItem::Separator => {}
                }
            }
        }
        let tpls = vec![tpl("0b9c6f1e-2222-4222-8222-222222222222", "a:b"), tpl("A-B_c.1", "x")];
        let mut ids = Vec::new();
        for kind in [NodeKind::BulletPoint, NodeKind::Checkbox, NodeKind::PromptDraft, NodeKind::Line] {
            flat(&nsmenu_plan(&row_menu(kind, true, &tpls, false, None, None, None), &row_ids), &mut ids);
            // The Project Tracker entries (D7) ride the same route.
            for e in TrackerEntry::ALL {
                flat(&nsmenu_plan(&row_menu(kind, true, &tpls, false, None, None, Some(e)), &row_ids), &mut ids);
            }
        }
        for id in &ids {
            let parts: Vec<&str> = id.splitn(4, ':').collect();
            assert_eq!((parts[0], parts[2], parts[3]), ("pf-row", "w3", NODE), "{id}");
        }
        for e in TrackerEntry::ALL {
            let id = row_ids(e.action());
            assert!(ids.contains(&id), "{id} reached the check");
            assert_eq!(id.splitn(4, ':').nth(1), Some(e.action()), "{e:?}: the action comes back whole");
        }
        let mut tids = Vec::new();
        flat(&nsmenu_plan(&templates_menu(&tpls), &|a| format!("pf-tpl:w12:{a}")), &mut tids);
        for id in &tids {
            let parts: Vec<&str> = id.splitn(3, ':').collect();
            assert_eq!(parts[..2], ["pf-tpl", "w12"], "{id}");
            assert!(!parts[2].contains(':'), "{id}");
        }
        assert_eq!(tids.len(), 3);
    }
}
