//! The native platform seam (mobile plan 2.1). `lib.rs` and `commands.rs` call these and
//! carry no platform cfg of their own beyond command registration (`generate_handler!`'s
//! `#[cfg(desktop)]` entries, which take a desktop-only command off mobile altogether
//! rather than leaving a stub that refuses).
//!
//! - `desktop.rs`: the menu bar and its event routing, the ⌘N window builder, window
//!   effects, launch geometry, the auto-archive sweep and the desktop's sync loop.
//! - `mobile.rs`: the page's platform stamp (`pf-platform`) and the sync loop on its mobile
//!   schedule.
//! - `ios.rs`: the WKWebView as first responder, backups, the launch keychain clean-up and
//!   the lifecycle triggers. It is where the iOS main menu is configured (Phase 2's C6) —
//!   ONE configuration for the whole app, which later phases extend rather than replace —
//!   and where the iPadOS window controls are measured (`window_chrome_insets`, Phase 2's
//!   C7; registered from `lib.rs`, hence `pub(crate)`). In a DEBUG build only, the Phase 2
//!   check's viewport hook (`spike_viewport`, the spike harness's F8).
//!
//! Policy rules written as `cfg!` (commands::sync_get_config's can_seed / can_pair /
//! can_copy_pairing, store.rs's seed refusals, sync.rs's timeouts and model label,
//! pairing.rs, archive.rs) stay beside their tests. Seams that already exist and stay put
//! (Phase 8, security-reviewed — moving them buys no behaviour and puts that review's
//! surface at risk): secrets — `sync::keychain` over `ios_keychain.rs` / the `security`
//! CLI; the pairing pasteboard — `pasteboard.rs` and `commands::sync_copy_pairing_code`;
//! file dialogs — the frontend's plugin-dialog / plugin-opener, reachable only from
//! Settings ▸ Data, which mobile does not show.

#[cfg(desktop)]
mod desktop;
#[cfg(desktop)]
pub use desktop::{nsmenu_plan, render_nsmenu, spawn_window};
#[cfg(target_os = "ios")]
pub(crate) mod ios;
#[cfg(mobile)]
mod mobile;

/// Before `tauri::Builder` exists. macOS: the text-substitution defaults — the builder
/// creates the config windows (and their WKWebViews) before `.setup()` runs, and WebKit
/// latches its TextChecker state once, in the WebProcessPool constructor, so registering
/// any later is a no-op.
pub fn before_builder() {
    #[cfg(target_os = "macos")]
    crate::macos_defaults::register_text_substitution_defaults();
}

/// The platform's plugins and page hooks. Mobile: the `pf-platform` stamp. iOS: the
/// WKWebView made first responder once the page has loaded.
pub fn builder<R: tauri::Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    #[cfg(mobile)]
    let b = b.plugin(mobile::plugin());
    #[cfg(target_os = "ios")]
    let b = b.on_page_load(|webview, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Finished {
            ios::keyboard_focus(webview);
        }
    });
    b
}

/// Right after the store opens and the keychain identity is decided, before anything can
/// read a secret. iOS: the app's data kept out of backups, and an unpaired store's
/// leftover keychain items removed.
pub fn after_store_open(store: &crate::store::Store, app_data: Option<&std::path::Path>) {
    #[cfg(target_os = "ios")]
    ios::after_store_open(store, app_data);
    #[cfg(not(target_os = "ios"))]
    let _ = (store, app_data);
}

/// The platform's half of `setup`, once the store is managed. Desktop: `desktop::setup`.
/// Mobile: the sync loop on its own schedule (and on iOS its lifecycle triggers).
pub fn setup(app: &mut tauri::App, path: std::path::PathBuf) -> tauri::Result<()> {
    #[cfg(desktop)]
    return desktop::setup(app, path);
    #[cfg(mobile)]
    {
        let _ = path;
        mobile::setup(app)
    }
}

/// The page's platform stamp, run at document start by mobile's `pf-platform` plugin:
/// `<html data-platform="mobile" data-idiom="…">`. `src/lib/platform.ts` is the only reader
/// (`the_page_stamp_is_what_platform_ts_reads`).
#[cfg_attr(not(mobile), allow(dead_code))]
pub(crate) fn stamp_script(idiom: &str) -> String {
    format!(
        "document.documentElement.dataset.platform = \"mobile\"; document.documentElement.dataset.idiom = \"{idiom}\";"
    )
}

/// How far the iPadOS window controls reach over the page's top-left corner, in page px
/// (mobile plan 2.4) — pure and platform-neutral, so the Mac's tests pin it; `ios.rs` feeds
/// it UIKit's measurements of the WKWebView (`window_chrome_insets`).
///
/// The page is laid out inside the safe area (`viewport-fit` stays `auto`), so its top-left
/// corner is the safe area's. The controls sit in the window's top-left corner. When they
/// reach no lower than the safe area's top — the region adapted VERTICALLY round the
/// corner insets its top no further than the plain safe area does — the page's top strip
/// is clear of them and nothing is needed. Otherwise the strip clears them by how much
/// further the region adapted HORIZONTALLY round the corner insets its left edge than the
/// plain safe area does. Never negative, and a measurement that is not a number is none.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn chrome_left(adapted_h_left: f64, safe_left: f64, adapted_v_top: f64, safe_top: f64) -> f64 {
    let overlaps = adapted_v_top - safe_top > 0.0;
    let left = adapted_h_left - safe_left;
    if overlaps && left.is_finite() && left > 0.0 {
        left
    } else {
        0.0
    }
}

/// The app's run events. macOS: a pairing code still on the pasteboard comes off it at
/// quit, if untouched (attack-security m6) — the 120 s timer dies with the process.
pub fn on_run_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, ev: &tauri::RunEvent) {
    let _ = app;
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Exit = ev {
        crate::pasteboard::clear_on_exit();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = ev;
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    /// `lib.rs` and every file of this module, by name — read from disk, so a file added
    /// here later is covered without being listed.
    fn seam_files() -> Vec<(String, String)> {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut out = vec![("lib.rs".to_string(), std::fs::read_to_string(src.join("lib.rs")).unwrap())];
        let mut names: Vec<_> = std::fs::read_dir(src.join("platform"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".rs"))
            .collect();
        names.sort();
        for n in names {
            let text = std::fs::read_to_string(src.join("platform").join(&n)).unwrap();
            out.push((format!("platform/{n}"), text));
        }
        assert!(out.iter().any(|(n, _)| n == "platform/desktop.rs"), "the scan sees the desktop half");
        assert!(out.iter().any(|(n, _)| n == "platform/ios.rs"), "the scan sees the iOS half");
        out
    }

    fn count_in(files: &[(String, String)], needle: &str) -> Vec<(String, usize)> {
        files
            .iter()
            .map(|(n, t)| (n.clone(), t.matches(needle).count()))
            .filter(|(_, c)| *c > 0)
            .collect()
    }

    /// The auto-archive sweep and the menu bar exist only in the desktop half: across
    /// `lib.rs` and every platform file, each needle occurs in `platform/desktop.rs` alone,
    /// and that file is compiled only for the desktop. The needles are built with `concat!`,
    /// so this test's own text never matches them.
    #[test]
    fn the_sweep_and_the_menu_bar_are_desktop_only() {
        let files = seam_files();
        let module = include_str!("mod.rs");
        let gate = module
            .split(concat!("#[cfg(", "desktop)]"))
            .skip(1)
            .any(|after| after.trim_start().starts_with(concat!("mod ", "desktop;")));
        assert!(gate, "platform/mod.rs declares the desktop half under #[cfg(desktop)]");
        for needle in [
            concat!("archive::", "collect("),
            concat!("archive::", "RETENTION_MS"),
            concat!(".set_", "menu("),
            concat!("on_menu_", "event("),
        ] {
            assert_eq!(
                count_in(&files, needle),
                vec![("platform/desktop.rs".to_string(), 1)],
                "{needle} lives once, in the desktop half"
            );
        }
    }

    /// Every local change the seam announces — the menu bar's Undo / Redo, the
    /// auto-archive sweep — goes through `commands::broadcast_local`, which also nudges the
    /// sync loop; a bare emit reaches every window and the hub only at the next poll (the
    /// menu's ⌘Z did, until 5.2). And there is ONE undo path: the Mac's menu bar and the
    /// iPad's main menu call `commands::undo_local` / `redo_local`, exactly as the `undo` /
    /// `redo` commands do — once each in `platform/desktop.rs` and once each in
    /// `platform/ios.rs` — never the store's own `undo()`. Every needle is built with
    /// `concat!`, so this test's own text never matches it.
    #[test]
    fn no_platform_file_emits_a_delta_of_its_own() {
        let files = seam_files();
        let bare = concat!(".emit(\"store://", "delta\"");
        assert_eq!(count_in(&files, bare), vec![], "emit through commands::broadcast_local");
        let desktop = vec![("platform/desktop.rs".to_string(), 1)];
        let both = vec![("platform/desktop.rs".to_string(), 1), ("platform/ios.rs".to_string(), 1)];
        assert_eq!(count_in(&files, concat!("commands::broadcast_", "local(")), desktop, "the sweep's broadcast, and nothing else");
        assert_eq!(count_in(&files, concat!("delta, \"auto-", "archive\")")), desktop);
        assert_eq!(count_in(&files, concat!("commands::undo_", "local(")), both, "the menu bar's Undo, on the Mac and the iPad");
        assert_eq!(count_in(&files, concat!("commands::redo_", "local(")), both, "the menu bar's Redo, on the Mac and the iPad");
        for direct in [concat!(".un", "do()"), concat!(".re", "do()")] {
            assert_eq!(count_in(&files, direct), vec![], "{direct} on a store: use commands::undo_local / redo_local");
        }
    }

    /// A source text without its `//` comments (doc comments included), so a pin counts
    /// CODE: the comments that explain a rule may name what it forbids.
    fn code_only(src: &str) -> String {
        src.lines().map(|l| l.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n")
    }

    /// Every `.rs` file under `src/`, by path relative to it.
    fn crate_sources() -> Vec<(String, String)> {
        fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, String)>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, base, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    let rel = p.strip_prefix(base).unwrap().to_string_lossy().to_string();
                    out.push((rel, std::fs::read_to_string(&p).unwrap()));
                }
            }
        }
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut out = Vec::new();
        walk(&src, &src, &mut out);
        out.sort();
        out
    }

    /// There is ONE main-menu configuration per app (`setBuildConfiguration:buildHandler:`
    /// sets the configuration every later rebuild uses, so a second call anywhere silently
    /// replaces the first — attack-p3-1 B1). It is made once, in `platform/ios.rs`, and
    /// whatever a later phase adds to the iPad's menu goes into that one build handler
    /// (`build_main_menu`, the extension point), never a configuration of its own.
    #[test]
    fn the_main_menu_is_configured_once() {
        let needle = concat!("setBuild", "Configuration");
        let hits: Vec<(String, usize)> = crate_sources()
            .into_iter()
            .map(|(n, t)| {
                let c = code_only(&t).matches(needle).count();
                (n, c)
            })
            .filter(|(_, c)| *c > 0)
            .collect();
        assert_eq!(hits, vec![("platform/ios.rs".to_string(), 1)], "one main-menu configuration, in platform/ios.rs");
        let ios = code_only(include_str!("ios.rs"));
        assert_eq!(ios.matches(concat!("fn build_main_", "menu(")).count(), 1, "one build handler body");
        assert_eq!(ios.matches(concat!("build_main_", "menu(builder, &app)")).count(), 1, "the handler runs the extension point");
    }

    /// The iPad's Edit ▸ Undo / Redo act on the outline's store, through the one undo path
    /// (`commands::undo_local` / `redo_local`, never a store's `undo()`), the text-formatting
    /// and new-scene groups are removed, and no main-menu entry gives ⌘Z or ⌘N a key
    /// equivalent — ⌘Z is the page's (App.tsx claims it first, as on the Mac), and the app is
    /// one window. A `UIKeyCommand` is allowed (Phase 3's bridge adds some): only a key input
    /// of "z" or "n" is not. Needles built with `concat!`.
    #[test]
    fn the_ios_menu_routes_undo_through_the_store() {
        let ios = code_only(include_str!("ios.rs"));
        for needle in [
            concat!("commands::undo_", "local("),
            concat!("commands::redo_", "local("),
            concat!("setTextFormatting", "Preference(UIMenuSystemElementGroupPreference::Removed)"),
            concat!("setNewScene", "Preference(UIMenuSystemElementGroupPreference::Removed)"),
            concat!("undo_", "redo(builder, app)"),
        ] {
            assert_eq!(ios.matches(needle).count(), 1, "platform/ios.rs: {needle}");
        }
        for direct in [concat!(".un", "do()"), concat!(".re", "do()")] {
            assert!(!ios.contains(direct), "{direct} on a store: use commands::undo_local / redo_local");
        }
        for key in ["\"z\"", "\"Z\"", "\"n\"", "\"N\""] {
            assert!(!ios.contains(key), "no main-menu entry carries the key input {key} (⌘Z is the page's; there is no new window)");
        }
    }

    /// The text of `lib.rs`'s `generate_handler![ … ]` — brackets matched, since the
    /// `#[cfg(…)]` attributes inside it carry brackets of their own.
    fn handler_block() -> String {
        let src = include_str!("../lib.rs");
        let start = src.find(concat!("generate_", "handler![")).expect("lib.rs registers its commands") ;
        let open = start + src[start..].find('[').unwrap();
        let mut depth = 0usize;
        for (i, c) in src[open..].char_indices() {
            match c {
                '[' => depth += 1,
                ']' => {
                    depth -= 1;
                    if depth == 0 {
                        return src[open..open + i + 1].to_string();
                    }
                }
                _ => {}
            }
        }
        panic!("generate_handler! is not closed");
    }

    /// D2.3: a desktop-only command does not exist on mobile — its handler entry carries
    /// `#[cfg(desktop)]`, which tauri-macros copies onto its match arm, rather than a mobile
    /// stub that refuses. The window and the native menus (C2), and the five data commands
    /// (C9): Settings ▸ Data is the desktop's alone — export and import go through the Mac,
    /// and the Mac is the only archiver, so a mobile `clear_completed` (archive, then delete,
    /// on a joined device) must not even be callable.
    #[test]
    fn desktop_only_commands_are_not_registered_on_mobile() {
        let block = handler_block();
        for name in [
            "new_window",
            "popup_row_menu",
            "popup_templates_menu",
            "export_to_file",
            "import_from_file",
            "completed_units_info",
            "clear_completed",
            "archive_dir_path",
        ] {
            let entry = format!("commands::{name},");
            assert_eq!(block.matches(&entry).count(), 1, "{name} is registered once");
            let at = block.find(&entry).unwrap();
            assert!(
                block[..at].trim_end().ends_with(concat!("#[cfg(", "desktop)]")),
                "{name}'s handler entry is not #[cfg(desktop)]"
            );
        }
        // …and only those: every other entry is registered everywhere.
        assert_eq!(block.matches(concat!("#[cfg(", "desktop)]")).count(), 8);
    }

    /// The window-controls measurement is an iOS command, registered on iOS alone — there are
    /// no iPadOS window controls anywhere else (the Mac's traffic lights are cleared by the
    /// TopBar's fixed 84px, a three-part coupling of its own).
    #[test]
    fn the_window_controls_are_measured_on_ios_only() {
        let block = handler_block();
        let entry = concat!("platform::ios::window_chrome_", "insets,");
        assert_eq!(block.matches(entry).count(), 1, "window_chrome_insets is registered once");
        let at = block.find(entry).unwrap();
        assert!(
            block[..at].trim_end().ends_with(concat!("#[cfg(target_os = ", "\"ios\")]")),
            "window_chrome_insets' handler entry is #[cfg(target_os = \"ios\")]"
        );
        let ios = code_only(include_str!("ios.rs"));
        assert_eq!(ios.matches(concat!("pub async fn window_chrome_", "insets(")).count(), 1);
        assert!(ios.contains(concat!("super::chrome_", "left(")), "ios.rs measures through the tested rule");
    }

    /// The Phase 2 check's viewport hook (spike F8, D2.11) resizes the WKWebView, so it must
    /// never ship: it is registered only for a DEBUG iOS build and compiled only into one, and
    /// even there it answers only a store whose spike harness is on.
    #[test]
    fn the_viewport_hook_is_debug_and_ios_only() {
        let block = handler_block();
        let entry = concat!("platform::ios::spike_", "viewport,");
        assert_eq!(block.matches(entry).count(), 1, "spike_viewport is registered once");
        let at = block.find(entry).unwrap();
        assert!(
            block[..at].trim_end().ends_with(concat!("#[cfg(all(target_os = \"ios\", ", "debug_assertions))]")),
            "spike_viewport's handler entry is #[cfg(all(target_os = \"ios\", debug_assertions))]"
        );
        let ios = code_only(include_str!("ios.rs"));
        let def = ios.find(concat!("pub async fn spike_", "viewport(")).expect("ios.rs defines spike_viewport");
        let attrs: Vec<&str> = ios[..def].lines().rev().map(str::trim).skip_while(|l| l.is_empty()).take_while(|l| l.starts_with("#[")).collect();
        assert!(attrs.contains(&concat!("#[cfg(debug_", "assertions)]")), "spike_viewport is compiled into a debug build only: {attrs:?}");
        let set = ios.find(concat!("fn set_", "viewport(")).expect("ios.rs sets the frame in set_viewport");
        assert!(ios[..set].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "set_viewport is debug-only too");
        let body = &ios[def..set];
        assert!(body.contains(concat!("commands::spike_", "allowed(")), "spike_viewport asks commands::spike_allowed");
        assert!(body.contains(concat!("get_setting(\"", "spike\")")), "spike_viewport needs the spike harness on");
    }

    /// The controls' footprint (mobile plan 2.4): nothing when they stay above the page's
    /// top; otherwise how much further the horizontally adapted left inset reaches than the
    /// plain one — never negative, and never a NaN reaching the page.
    #[test]
    fn chrome_left_clears_the_controls_only_where_they_overlap_the_page() {
        use super::chrome_left;
        // The controls in a strip of their own above the page: no vertical overlap.
        assert_eq!(chrome_left(80.0, 0.0, 24.0, 24.0), 0.0);
        assert_eq!(chrome_left(80.0, 0.0, 20.0, 24.0), 0.0);
        // Over the page's top-left: clear their reach past the plain safe area.
        assert_eq!(chrome_left(82.0, 0.0, 50.0, 24.0), 82.0);
        assert_eq!(chrome_left(100.0, 20.0, 40.0, 24.0), 80.0);
        // Never negative; nothing measured, nothing cleared.
        assert_eq!(chrome_left(10.0, 20.0, 40.0, 24.0), 0.0);
        assert_eq!(chrome_left(0.0, 0.0, 0.0, 0.0), 0.0);
        assert_eq!(chrome_left(f64::NAN, 0.0, 40.0, 0.0), 0.0);
        assert_eq!(chrome_left(80.0, 0.0, f64::NAN, 0.0), 0.0);
    }

    /// The stamp mobile writes is exactly what `src/lib/platform.ts` reads: the platform
    /// "mobile", and the idiom "phone" or "pad" — the frontend tests `dataset.idiom ===
    /// "phone"`, so a renamed attribute or value would leave an iPhone docking like an iPad.
    #[test]
    fn the_page_stamp_is_what_platform_ts_reads() {
        assert_eq!(
            super::stamp_script("phone"),
            r#"document.documentElement.dataset.platform = "mobile"; document.documentElement.dataset.idiom = "phone";"#
        );
        let ts = include_str!("../../../src/lib/platform.ts");
        assert!(ts.contains(r#"dataset.platform === "mobile""#), "platform.ts reads the platform");
        assert!(ts.contains(r#"dataset.idiom === "phone""#), "platform.ts reads the idiom");
        let ios = include_str!("ios.rs");
        assert!(ios.contains(r#""phone""#) && ios.contains(r#""pad""#), "ios.rs answers phone or pad");
    }

    /// The capabilities split by platform: the desktop's permissions exactly as before, on
    /// the desktop only; mobile's on iOS and Android only, with no window dragging (there is
    /// no window to drag) and no opener (nothing on mobile reveals or opens a file). The two
    /// platform sets are disjoint, and between them they cover every target.
    #[test]
    fn the_capabilities_split_by_platform() {
        let read = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let desktop = read(include_str!("../../capabilities/default.json"));
        let mobile = read(include_str!("../../capabilities/mobile.json"));
        let strings = |v: &serde_json::Value, key: &str| -> Vec<String> {
            v[key].as_array().unwrap_or_else(|| panic!("{key}")).iter().map(|s| s.as_str().unwrap().to_string()).collect()
        };
        assert_eq!(strings(&desktop, "platforms"), ["macOS", "windows", "linux"]);
        assert_eq!(strings(&mobile, "platforms"), ["iOS", "android"]);
        assert_eq!(
            strings(&desktop, "permissions"),
            ["core:default", "core:window:allow-start-dragging", "opener:default", "dialog:default"],
            "the desktop's permissions are unchanged"
        );
        // Every window, ⌘N peers included (CLAUDE.md: a ["main"] list blanked a second window).
        assert_eq!(strings(&desktop, "windows"), ["*"]);
        assert_eq!(strings(&mobile, "windows"), ["*"]);
        let m = strings(&mobile, "permissions");
        assert_eq!(m, ["core:default", "dialog:default"]);
        assert!(!m.iter().any(|p| p.contains("start-dragging") || p.starts_with("opener")));
        assert_ne!(desktop["identifier"], mobile["identifier"], "two capabilities, two names");
    }
}
