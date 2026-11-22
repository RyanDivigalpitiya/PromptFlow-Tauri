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
//!   ONE configuration for the whole app, which later phases extend rather than replace.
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
mod ios;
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
    /// menu's ⌘Z did, until 5.2). And there is ONE undo path: the menu bar calls
    /// `commands::undo_local` / `redo_local`, exactly as the `undo` / `redo` commands do,
    /// never the store's own `undo()`. Every needle is built with `concat!`, so this test's
    /// own text never matches it. (The iOS main menu's half — the same two calls once each
    /// in `platform/ios.rs` — is pinned with the menu itself, Phase 2's C6.)
    #[test]
    fn no_platform_file_emits_a_delta_of_its_own() {
        let files = seam_files();
        let bare = concat!(".emit(\"store://", "delta\"");
        assert_eq!(count_in(&files, bare), vec![], "emit through commands::broadcast_local");
        let desktop = vec![("platform/desktop.rs".to_string(), 1)];
        assert_eq!(count_in(&files, concat!("commands::broadcast_", "local(")), desktop, "the sweep's broadcast, and nothing else");
        assert_eq!(count_in(&files, concat!("delta, \"auto-", "archive\")")), desktop);
        assert_eq!(count_in(&files, concat!("commands::undo_", "local(")), desktop, "the menu bar's Undo");
        assert_eq!(count_in(&files, concat!("commands::redo_", "local(")), desktop, "the menu bar's Redo");
        for direct in [concat!(".un", "do()"), concat!(".re", "do()")] {
            assert_eq!(count_in(&files, direct), vec![], "{direct} on a store: use commands::undo_local / redo_local");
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
    /// stub that refuses. (Phase 2's C9 adds the five data commands.)
    #[test]
    fn desktop_only_commands_are_not_registered_on_mobile() {
        let block = handler_block();
        for name in ["new_window", "popup_row_menu", "popup_templates_menu"] {
            let entry = format!("commands::{name},");
            assert_eq!(block.matches(&entry).count(), 1, "{name} is registered once");
            let at = block.find(&entry).unwrap();
            assert!(
                block[..at].trim_end().ends_with(concat!("#[cfg(", "desktop)]")),
                "{name}'s handler entry is not #[cfg(desktop)]"
            );
        }
        // …and only those: every other entry is registered everywhere.
        assert_eq!(block.matches(concat!("#[cfg(", "desktop)]")).count(), 3);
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
