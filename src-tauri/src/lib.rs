mod archive;
pub mod commands;
#[cfg(target_os = "ios")]
mod ios_keychain;
#[cfg(target_os = "ios")]
mod ios_sync;
#[cfg(target_os = "macos")]
mod macos_defaults;
#[cfg(target_os = "macos")]
mod pasteboard;
mod model;
mod persist;
pub mod pairing;
pub mod seed;
pub mod templates;
pub mod pacer;
pub mod store;
pub mod sync;

use std::sync::Mutex;
use tauri::{AppHandle, Manager};

// Desktop-only native surface: the menu bar, the ⌘N window builder, window effects and
// launch geometry. `desktop` / `mobile` are the cfg aliases tauri-build emits. The iOS
// build has one window (D5), no menu bar and no glass, so none of this exists there.
#[cfg(desktop)]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(desktop)]
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(desktop)]
use tauri::utils::config::WindowEffectsConfig;
#[cfg(desktop)]
use tauri::window::{Effect as WindowEffect, EffectState as WindowEffectState};
#[cfg(desktop)]
use tauri::{Emitter, TitleBarStyle, WebviewUrl, WebviewWindowBuilder};

use commands::StoreState;
use store::Store;

#[cfg(desktop)]
static WINDOW_SEQ: AtomicUsize = AtomicUsize::new(1);

/// Spawn an additional outline window (⌘N / File → New Window). Every window is a full
/// peer: same URL, own per-window view state, mirror synced by the store's delta events.
#[cfg(desktop)]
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
#[cfg(desktop)]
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
#[cfg(desktop)]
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

/// Where the store lives when nothing overrides it — and so, together with a release
/// build and no `PROMPTFLOW_STORE`, what makes a process the INSTALLED app for the
/// keychain's purposes (`sync::keychain::identity_for`).
fn default_store_path(app: &AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .expect("no app data dir")
        .join("promptflow.sqlite")
}

fn store_path(app: &AppHandle) -> std::path::PathBuf {
    resolve_store_path(
        std::env::var_os("PROMPTFLOW_STORE"),
        app.path().app_data_dir().ok(),
        || default_store_path(app),
    )
}

/// PROMPTFLOW_STORE overrides for dev/verify isolation (same convention as the SwiftUI
/// app): an absolute path is used as-is; a bare leaf lands in app-data. Read as an
/// `OsString`, never a `String`: a value that is not UTF-8 used to read as "unset" and
/// fall back to the DEFAULT store — Ryan's — under a namespaced keychain.
fn resolve_store_path(
    env: Option<std::ffi::OsString>,
    app_data: Option<std::path::PathBuf>,
    default: impl FnOnce() -> std::path::PathBuf,
) -> std::path::PathBuf {
    if let Some(p) = env {
        let pb = std::path::PathBuf::from(p);
        if pb.is_absolute() {
            return pb;
        }
        if let Some(dir) = app_data {
            return dir.join(pb);
        }
    }
    default()
}

/// On iOS a `PROMPTFLOW_STORE` must name a store INSIDE the app's own data directory (a
/// bare file name, normally): a simulator process can open host paths, and an absolute
/// path there could name the Mac's real store (attack-security m3). A `..` is refused
/// wherever it appears: `resolve_store_path` joins a RELATIVE value onto the data
/// directory, so `../../…/com.ryandiv.promptflow-tauri/promptflow.sqlite` climbed out of it
/// just as surely (the review's case; only absolute paths were judged). Elsewhere anything
/// goes.
fn store_env_allowed(
    env: Option<&std::ffi::OsStr>,
    app_data: Option<&std::path::Path>,
    ios: bool,
) -> Result<(), String> {
    let Some(p) = env.map(std::path::Path::new) else {
        return Ok(());
    };
    if !ios {
        return Ok(());
    }
    let climbs = p.components().any(|c| c == std::path::Component::ParentDir);
    let inside = !climbs && (!p.is_absolute() || app_data.is_some_and(|d| p.starts_with(d)));
    if inside {
        Ok(())
    } else {
        Err("PROMPTFLOW_STORE must be a file name inside the app's own data directory on iOS".into())
    }
}

/// Keep the app's data directory — the store, its pre-join backups, the spike log — out of
/// iCloud and computer backups. The keychain items are `ThisDeviceOnly` and never leave the
/// device; a store restored without them onto another device would sync under the same
/// device id as the original (attack-security M1 — `sync::pair_with` re-mints it for a
/// joined store that lost its bearer; this keeps the store from travelling at all).
#[cfg(target_os = "ios")]
fn exclude_from_backup(dir: &std::path::Path) -> Result<(), String> {
    use objc2_foundation::{NSNumber, NSString, NSURLIsExcludedFromBackupKey, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&dir.to_string_lossy()));
    let yes = NSNumber::new_bool(true);
    // SAFETY: the value for NSURLIsExcludedFromBackupKey is an NSNumber boolean.
    unsafe { url.setResourceValue_forKey_error(Some(&yes), NSURLIsExcludedFromBackupKey) }
        .map_err(|e| e.localizedDescription().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// attack-security m3: on iOS an absolute store path must lie inside the app's data
    /// directory, and no path may climb with `..`; a bare leaf (the normal case) and
    /// anything on the Mac pass.
    #[test]
    fn on_ios_an_absolute_store_outside_the_app_data_is_refused() {
        use std::ffi::OsStr;
        let data = PathBuf::from("/c/Library/Application Support/com.ryandiv.promptflow-mobile");
        let ok = |e: &str, ios| store_env_allowed(Some(OsStr::new(e)), Some(&data), ios).is_ok();
        assert!(ok("pf8-1.sqlite", true), "a bare leaf");
        assert!(ok("/c/Library/Application Support/com.ryandiv.promptflow-mobile/x.sqlite", true));
        assert!(!ok("/Users/me/Library/Application Support/com.ryandiv.promptflow-tauri/promptflow.sqlite", true));
        assert!(!ok("/c/Library/Application Support/com.ryandiv.promptflow-mobile/../../x.sqlite", true));
        // A RELATIVE `..` (the review's case): joined onto the data directory, it climbs out.
        let out = format!("{}Users/u/Library/Application Support/com.ryandiv.promptflow-tauri/promptflow.sqlite", "../".repeat(13));
        assert!(!ok(&out, true), "a relative climb out of the app's data");
        assert!(!ok("sub/../../x.sqlite", true));
        assert!(!ok("..", true));
        assert!(ok("sub/x.sqlite", true), "a relative path that stays inside");
        assert!(ok("./x.sqlite", true));
        assert!(ok("/tmp/anything.sqlite", false), "the Mac is unchanged");
        assert!(ok(&out, false), "…relative climbs included");
        assert!(store_env_allowed(None, Some(&data), true).is_ok());
        assert!(store_env_allowed(Some(OsStr::new("/x.sqlite")), None, true).is_err());
    }

    #[test]
    fn promptflow_store_is_honoured_even_when_it_is_not_utf8() {
        use std::os::unix::ffi::OsStringExt;
        let default = || PathBuf::from("/default/promptflow.sqlite");
        let odd = std::ffi::OsString::from_vec(b"/tmp/pf-\xff.sqlite".to_vec());
        assert_eq!(resolve_store_path(Some(odd.clone()), None, default), PathBuf::from(odd));
        assert_eq!(
            resolve_store_path(Some("leaf.sqlite".into()), Some("/data".into()), default),
            PathBuf::from("/data/leaf.sqlite")
        );
        assert_eq!(resolve_store_path(None, Some("/data".into()), default), default());
    }

    /// The playground's driver never touches a keychain: it names no keychain read or
    /// write and no way to the `security` CLI (attack-ops m-1). Its bearer comes from the
    /// playground's own file, and `check` runs it with no PATH as a second rail.
    #[test]
    fn the_playground_reads_no_keychain() {
        let src = include_str!("../examples/sync_playground.rs");
        for banned in [
            "from_keychain",
            "keychain::read",
            "keychain::write",
            "keychain::delete",
            "read_checked",
            "Secrets::load",
            "store_pair",
            "\"security\"",
            "Command::new",
        ] {
            assert!(!src.contains(banned), "the playground driver names {banned}");
        }
    }

    /// The e2e suite runs the library WITHOUT `cfg(test)`, so the real keychain is one call
    /// away: it must name no way to it — pairing's keychain is the `PairKeys` it injects.
    #[test]
    fn sync_e2e_never_names_the_keychain() {
        let src = include_str!("../tests/sync_e2e.rs");
        for banned in [
            "keychain::",
            "from_keychain",
            "Secrets::load",
            "read_checked",
            "store_pair",
            "\"security\"",
        ] {
            assert!(!src.contains(banned), "sync_e2e.rs names {banned}");
        }
    }

    /// No background mode anywhere the iOS build reads its Info.plist from (nothing syncs
    /// while the app is closed — only a finite background task), and Network.framework is
    /// linked (the network watch; a Rust staticlib's `#[link]` does not reach Xcode's link).
    #[test]
    fn the_mobile_build_declares_no_background_mode_and_links_network() {
        let yml = include_str!("../gen/apple/project.yml");
        let plist = include_str!("../gen/apple/promptflow-tauri_iOS/Info.plist");
        let merged = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/Info.ios.plist")).unwrap_or_default();
        for (name, text) in [("project.yml", yml), ("Info.plist", plist), ("Info.ios.plist", merged.as_str())] {
            assert!(!text.contains("UIBackgroundModes"), "{name} declares a background mode");
        }
        assert!(yml.lines().any(|l| l.trim() == "- sdk: Network.framework"), "project.yml links Network.framework");
    }

    /// The auto-archive sweep and the menu bar exist only inside the desktop half
    /// (`desktop_setup`): every call in this file lies within that function's body. The
    /// needles are built with `concat!`, so this test's own text never matches them, and
    /// the body is found by matching braces from its signature (attack-verify 12a).
    #[test]
    fn the_sweep_and_the_menu_bar_are_desktop_only() {
        let src = include_str!("lib.rs");
        let sig = concat!("#[cfg(desktop)]\nfn desktop_", "setup(");
        let start = src.find(sig).expect("desktop_setup is cfg(desktop)");
        let open = start + src[start..].find('{').unwrap();
        let mut depth = 0usize;
        let mut end = open;
        for (i, c) in src[open..].char_indices() {
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = open + i;
                        break;
                    }
                }
                _ => {}
            }
        }
        let body = &src[open..end];
        for needle in [concat!("archive::", "collect("), concat!(".set_", "menu("), concat!("on_menu_", "event(")] {
            let all = src.matches(needle).count();
            assert!(all > 0, "{needle} is there at all");
            assert_eq!(body.matches(needle).count(), all, "{needle} outside desktop_setup");
        }
    }

    /// Every local change this file announces — the menu bar's Undo / Redo, the
    /// auto-archive sweep — goes through `commands::broadcast_local`, which also nudges the
    /// sync loop. A bare emit here reaches every window and the hub only at the next poll
    /// (the menu's ⌘Z did, until 5.2). Every needle is built with `concat!`, so this test's
    /// own text never matches it: the count is of real calls, exactly three, one each.
    #[test]
    fn this_file_emits_no_delta_of_its_own() {
        let src = include_str!("lib.rs");
        let bare = concat!(".emit(\"store://", "delta\"");
        assert!(!src.contains(bare), "lib.rs emits a delta itself: use commands::broadcast_local");
        let call = concat!("commands::broadcast_", "local(");
        assert_eq!(src.matches(call).count(), 3, "undo, redo and the sweep — and nothing else");
        for origin in [concat!("delta, \"un", "do\")"), concat!("delta, \"re", "do\")"), concat!("delta, \"auto-", "archive\")")] {
            assert_eq!(src.matches(origin).count(), 1, "one broadcast ending {origin}");
        }
    }
}

#[cfg(desktop)]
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // BEFORE tauri::Builder: it creates the config windows (and their WKWebViews)
    // before the .setup() closure runs, and WebKit latches its TextChecker state
    // once, in the WebProcessPool constructor. Registering later is a no-op.
    #[cfg(target_os = "macos")]
    macos_defaults::register_text_substitution_defaults();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    #[cfg(mobile)]
    let builder = builder.plugin(mobile_platform_plugin());
    #[cfg(target_os = "ios")]
    let builder = builder.on_page_load(|webview, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Finished {
            ios_keyboard_focus(webview);
        }
    });
    builder
        .setup(|app| {
            let app_data = app.path().app_data_dir().ok();
            store_env_allowed(
                std::env::var_os("PROMPTFLOW_STORE").as_deref(),
                app_data.as_deref(),
                cfg!(target_os = "ios"),
            )
            .map_err(std::io::Error::other)?;
            let path = store_path(app.handle());
            let mut store = Store::open(&path).map_err(std::io::Error::other)?;
            // Whose keychain items this process may touch — decided once, before anything
            // can read one (`keychain::launch_identity`, which the tests pin whole): only a
            // release build on the computed default path with no `PROMPTFLOW_STORE` keeps
            // the legacy names; every dev, playground or rehearsal store gets a namespace
            // of its own, hashed from the canonical path of the store it opened — on iOS
            // from its path RELATIVE to the app's data directory, with no
            // PROMPTFLOW_KEYCHAIN_NS (`keychain::ios_launch_identity`).
            let release = !cfg!(debug_assertions);
            let store_env_set = std::env::var_os("PROMPTFLOW_STORE").is_some();
            let default_path = default_store_path(app.handle());
            let identity = if cfg!(target_os = "ios") {
                sync::keychain::ios_launch_identity(
                    release,
                    store_env_set,
                    &path,
                    &default_path,
                    &app_data.clone().unwrap_or_default(),
                )
            } else {
                sync::keychain::launch_identity(
                    release,
                    store_env_set,
                    &path,
                    &default_path,
                    std::env::var("PROMPTFLOW_KEYCHAIN_NS").ok().as_deref(),
                    &|p| std::fs::canonicalize(p).ok(),
                )
            };
            sync::keychain::init(identity);
            #[cfg(target_os = "ios")]
            {
                if let Some(dir) = &app_data {
                    if let Err(e) = exclude_from_backup(dir) {
                        eprintln!("could not keep the app's data out of backups: {e}");
                    }
                }
                // A store that is not paired and names no server holds no credentials:
                // whatever items this namespace still has — a pairing that failed after the
                // keychain write, a Leave, an earlier install — go (attack-security m5). The
                // trace says how many went: the Phase 8 check clears its own runs' items this
                // way, and reads it.
                if store.sync_phase() == store::SyncPhase::Unconfigured
                    && store
                        .get_setting(sync::URL_KEY)
                        .is_none_or(|u| u.trim().is_empty())
                {
                    let mut removed = 0;
                    for k in [sync::keychain::Kind::Bearer, sync::keychain::Kind::AccessSecret] {
                        if matches!(sync::keychain::delete(k), Ok(true)) {
                            removed += 1;
                        }
                    }
                    sync_trace!("launch keychain cleanup removed={removed}");
                }
            }
            // The welcome seed runs only on a store that was NEVER configured (no sync
            // mode and no server URL), and never on mobile: an empty store with a hub
            // behind it is a device waiting to be filled, not a first launch, and seeding
            // it would push a second copy of the welcome outline at everyone.
            if store.welcome_seed_allowed_here() && std::env::var("PROMPTFLOW_NO_SEED").is_err()
            {
                let _ = store.insert_tree(seed::welcome_tree());
                store.clear_history(); // the seed is not an undoable user action
            }
            // The shipped prompt templates, written once per store (never again, so an
            // emptied table stays empty). Not gated on PROMPTFLOW_NO_SEED, which is about
            // the welcome OUTLINE: a dev store with no templates has nothing to test.
            // A failure costs the menus their templates, and nothing else.
            if let Err(e) = store.seed_templates() {
                eprintln!("prompt templates: {e}");
            }
            // PROMPTFLOW_DEMO_SEED=1 adds the ~11k-node perf tree (`seed_demo(40, 25,
            // 10)`, what ⌘⌃⇧7 adds in-app) at launch, once per store: a store already
            // that big is left alone. For devices, where the dev hotkey may never reach
            // the page — pass it through `simctl launch` / `devicectl … process launch`.
            //
            // Never on a store set up to sync (attack-security M4): with a loop running —
            // mobile's too, since Phase 8 — the tree would be pushed into the real outline
            // on every device. The same rail holds PROMPTFLOW_SPIKE_BENCH below.
            let dev_seeds = store.dev_seed_allowed_here();
            if std::env::var("PROMPTFLOW_DEMO_SEED").is_ok() && store.node_count() < 1000 {
                if dev_seeds {
                    let _ = store.insert_tree(seed::demo_tree(40, 25, 10));
                    store.clear_history();
                } else {
                    eprintln!("PROMPTFLOW_DEMO_SEED ignored: this store is set up to sync");
                }
            }
            // The mobile spike's measuring panel (`src/spike/`): PROMPTFLOW_SPIKE=1 turns
            // it on for this store and =0 off. It is a stored setting so that a later
            // launch from the home screen, which carries no environment, keeps it.
            // PROMPTFLOW_SPIKE_BENCH=1 asks the next page load to run the frame
            // benchmark once; the page clears the flag when it starts.
            //
            // Never on a RELEASE build of a store set up to sync (attack-security M3): the
            // harness logs every key and input, and shows the last ones on screen — on a
            // paired device, the user's real typing. Such a store has it switched off here,
            // whatever the variable says.
            let spike_ok = commands::spike_allowed(!cfg!(debug_assertions), store.sync_mode().is_some());
            if let Ok(v) = std::env::var("PROMPTFLOW_SPIKE") {
                let _ = store.set_setting("spike", if v == "0" || !spike_ok { "0" } else { "1" });
            }
            if !spike_ok && store.get_setting("spike").as_deref() == Some("1") {
                let _ = store.set_setting("spike", "0");
            }
            if std::env::var("PROMPTFLOW_SPIKE_BENCH").is_ok() {
                if dev_seeds {
                    let _ = store.set_setting("spikeBench", "1");
                } else {
                    eprintln!("PROMPTFLOW_SPIKE_BENCH ignored: this store is set up to sync");
                }
            }
            // PROMPTFLOW_SPIKE_FOCUS=1: the next page load focuses the first visible
            // row's editor through the app's own focus path, with no touch — whether a
            // hardware keyboard then reaches the page is itself a spike question.
            if std::env::var("PROMPTFLOW_SPIKE_FOCUS").is_ok() {
                let _ = store.set_setting("spikeFocus", "1");
            }
            // The status a window reads at launch knows "off" and "stopped" from the store
            // alone (D8.18) — no keychain, nothing emitted.
            sync::prime_status(
                store.sync_enabled() && store.sync_mode().is_some(),
                store.sync_attention().map(str::to_string),
            );
            app.manage(Mutex::new(store) as StoreState);
            app.manage(commands::AppPaths(path.clone()));

            // Mobile runs none of the desktop half: no auto-archive (the Mac is the only
            // archiver — a mobile sweep is what mass-deleted the adopted outline in the
            // August bootstrap), no menu bar, and its window is shown by its own config.
            // It runs the SAME sync loop on its own schedule (Phase 8.4), woken by its
            // lifecycle and network path (`ios_sync`) besides the desktop's triggers.
            #[cfg(desktop)]
            desktop_setup(app, path)?;
            #[cfg(mobile)]
            sync::spawn_with(app.handle().clone(), sync::Schedule::MOBILE);
            #[cfg(target_os = "ios")]
            ios_sync::start();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::snapshot,
            commands::commit_new_node,
            commands::append_root,
            commands::append_child,
            commands::insert_sibling_after,
            commands::insert_new_node_relative,
            commands::indent_node,
            commands::outdent_node,
            commands::move_node_by,
            commands::move_node_to,
            commands::delete_node,
            commands::toggle_completed,
            commands::set_text,
            commands::set_note,
            commands::set_kind,
            commands::set_highlighted,
            commands::set_stage,
            commands::move_focus,
            commands::migrate_focus_order,
            commands::indent_block,
            commands::outdent_block,
            commands::move_block_by,
            commands::move_block_to,
            commands::toggle_completed_block,
            commands::set_kind_block,
            commands::toggle_bold_block,
            commands::merge_into_prompt,
            commands::delete_block,
            commands::undo,
            commands::redo,
            commands::new_window,
            commands::seed_demo,
            commands::node_count,
            commands::log_msg,
            commands::export_to_file,
            commands::import_from_file,
            commands::completed_units_info,
            commands::clear_completed,
            commands::archive_dir_path,
            commands::get_setting,
            commands::set_setting,
            commands::popup_row_menu,
            commands::apply_prompt_template,
            commands::prompt_templates,
            commands::save_prompt_template,
            commands::delete_prompt_template,
            commands::popup_templates_menu,
            commands::sync_get_config,
            commands::sync_phase,
            commands::sync_set_config,
            commands::sync_configure,
            commands::sync_join_preview,
            commands::sync_pair,
            commands::sync_copy_pairing_code,
            commands::take_join_fold,
            commands::sync_status,
            commands::sync_conflicts,
            commands::sync_dismiss_conflict,
            commands::sync_dismiss_conflicts,
            commands::sync_now,
            commands::sync_confirm_mass_delete,
            commands::spike_log,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, _event| {
            // A pairing code still on the Mac's pasteboard comes off it at quit, if untouched
            // (attack-security m6): the 120 s timer dies with the process.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Exit = _event {
                pasteboard::clear_on_exit();
            }
        });
}

/// Stamps `<html data-platform="mobile">` at document start, before any page script or
/// first paint, so the frontend's `lib/platform.ts` answers "mobile?" synchronously and
/// the CSS can key on it. Desktop registers nothing: the absent attribute is the desktop.
#[cfg(mobile)]
fn mobile_platform_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("pf-platform")
        .js_init_script(r#"document.documentElement.dataset.platform = "mobile";"#)
        .build()
}

/// Make the page's WKWebView the first responder, so a hardware keyboard reaches the page
/// from launch — as on the Mac, where the window is key and every shortcut works before
/// anything is clicked. Without it iPadOS routes keys to nothing until the first touch
/// or trackpad click (measured in the spike: a programmatic `focus()` gave the editor DOM
/// focus while `document.hasFocus()` stayed false and no keydown arrived). It does not
/// raise the on-screen keyboard: no editor is focused when the page loads.
#[cfg(target_os = "ios")]
fn ios_keyboard_focus<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let _ = webview.with_webview(|pw| {
        let wk = pw.inner() as *mut objc2::runtime::AnyObject;
        if let Some(wk) = unsafe { wk.as_ref() } {
            let _: bool = unsafe { objc2::msg_send![wk, becomeFirstResponder] };
        }
    });
}

/// The desktop half of `setup`: the auto-archive sweep, the sync loop, the menu bar and
/// its event routing, and the first window's launch geometry.
#[cfg(desktop)]
fn desktop_setup(app: &mut tauri::App, path: std::path::PathBuf) -> tauri::Result<()> {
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
        let cutoff = model::now_ms() - archive::RETENTION_MS;
        let units = archive::collect(&store, Some(cutoff));
        if units.is_empty() {
            return;
        }
        let dir = archive::archive_dir(&path);
        let doc = archive::document(&store, &units, &Default::default(), false);
        let Ok(_) = archive::write_archive(&dir, &doc) else {
            return; // backup failed ⇒ delete nothing
        };
        if let Ok(delta) = store.delete_archived(&units) {
            // A local change like any other: broadcast, and the loop pushes it ~2 s later.
            commands::broadcast_local(&handle, delta, "auto-archive");
        }
    });

    // The sync loop: its own thread, its own 3 s grace before the first cycle,
    // and — the rule that matters — no network I/O ever under the store mutex.
    sync::spawn(app.handle().clone());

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
        "pf-undo" => {
            if let Some(state) = app.try_state::<StoreState>() {
                if let Ok(delta) = state.lock().unwrap().undo() {
                    commands::broadcast_local(app, delta, "undo");
                }
            }
        }
        "pf-redo" => {
            if let Some(state) = app.try_state::<StoreState>() {
                if let Ok(delta) = state.lock().unwrap().redo() {
                    commands::broadcast_local(app, delta, "redo");
                }
            }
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
