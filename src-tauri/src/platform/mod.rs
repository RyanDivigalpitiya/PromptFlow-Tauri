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
//!   C7; registered from `lib.rs`, hence `pub(crate)`), and where the main menu's View commands
//!   are contributed (Phase 3.1, `view_commands`). In a DEBUG build only, the Phase 2 check's
//!   viewport hook (`spike_viewport`, the spike harness's F8) and the Phase 3 check's action
//!   hook and input-state read (`spike_send_action`, `spike_input_state`).
//! - `ios_input.rs` (Phase 3.1, 3.3): the native half of the key bridge — the View commands'
//!   action target on tao's app delegate, the belt for UIKit's edit actions on the web view's
//!   class (taken from the instance), the trackpad pinch, and the web view's undo manager
//!   (`PFUndoManager`, with WebKit's internal one capped and shake-to-edit off), each turning
//!   what iPadOS will not hand the page as a key into ONE `input://key` (`native_keys`); the
//!   shortcuts bar hidden (Phase 3.4: the input assistant item moved onto a runtime subclass whose
//!   group setters store nothing); and the debug build's read-back of every install.
//! - `ios_keyboard.rs` (Phase 12.2): the soft keyboard — UIKit's keyboard notifications observed
//!   before the builder exists, the keyboard's frame judged on the screen (`keyboard_model`, pure and
//!   Mac-tested), and ONE `input://keyboard` event to the page per notification.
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
#[cfg(target_os = "ios")]
mod ios_hw_keyboard;
#[cfg(target_os = "ios")]
mod ios_input;
#[cfg(target_os = "ios")]
mod ios_keyboard;
#[cfg(mobile)]
mod mobile;

/// Before `tauri::Builder` exists. macOS: the text-substitution defaults — the builder
/// creates the config windows (and their WKWebViews) before `.setup()` runs, and WebKit
/// latches its TextChecker state once, in the WebProcessPool constructor, so registering
/// any later is a no-op. iOS: the keyboard observers (Phase 12.2, `ios_keyboard::observe`) — before
/// the builder creates the WKWebView, and so before WebKit registers its own, on the posting thread.
pub fn before_builder() {
    #[cfg(target_os = "macos")]
    crate::macos_defaults::register_text_substitution_defaults();
    #[cfg(target_os = "ios")]
    ios_keyboard::observe();
}

/// The platform's plugins and page hooks. Mobile: the `pf-platform` stamp. iOS: the
/// WKWebView made first responder once the page has loaded, the native input installed on
/// it (Phase 3.1, `ios_input::install_on_webview`), and the keyboard observer handed it (Phase
/// 12.2, `ios_keyboard::attach`).
pub fn builder<R: tauri::Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    #[cfg(mobile)]
    let b = b.plugin(mobile::plugin());
    #[cfg(target_os = "ios")]
    let b = b.on_page_load(|webview, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Finished {
            ios::keyboard_focus(webview);
            ios_input::install_on_webview(webview);
            ios_keyboard::attach(webview);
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
/// quit, if untouched (attack-security m6) — the 120 s timer dies with the process. iOS: the
/// window's container has new bounds (tao's `Resized`, sent from its `layoutSubviews`), so the
/// soft keyboard's resize is judged again from its last notification (review R3,
/// `ios_keyboard::rejudge`; a MOVE, which changes no bounds, is the scene observer's).
pub fn on_run_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, ev: &tauri::RunEvent) {
    let _ = app;
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Exit = ev {
        crate::pasteboard::clear_on_exit();
    }
    #[cfg(target_os = "ios")]
    if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Resized(_), .. } = ev {
        ios_keyboard::window_resized(app);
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
    /// menu's ⌘Z did, until 5.2). And there is ONE undo path: the Mac's menu bar calls
    /// `commands::undo_local` / `redo_local`, exactly as the `undo` / `redo` commands do —
    /// once each, in `platform/desktop.rs` — never the store's own `undo()`; the iPad's main
    /// menu reaches them through the page (M2: `the_ios_menu_routes_undo_through_the_page`).
    /// Every needle is built with `concat!`, so this test's own text never matches it.
    #[test]
    fn no_platform_file_emits_a_delta_of_its_own() {
        let files = seam_files();
        let bare = concat!(".emit(\"store://", "delta\"");
        assert_eq!(count_in(&files, bare), vec![], "emit through commands::broadcast_local");
        let desktop = vec![("platform/desktop.rs".to_string(), 1)];
        assert_eq!(count_in(&files, concat!("commands::broadcast_", "local(")), desktop, "the sweep's broadcast, and nothing else");
        assert_eq!(count_in(&files, concat!("delta, \"auto-", "archive\")")), desktop);
        assert_eq!(count_in(&files, concat!("commands::undo_", "local(")), desktop, "the Mac menu bar's Undo (the iPad's goes through the page)");
        assert_eq!(count_in(&files, concat!("commands::redo_", "local(")), desktop, "the Mac menu bar's Redo (the iPad's goes through the page)");
        for direct in [concat!(".un", "do()"), concat!(".re", "do()")] {
            assert_eq!(count_in(&files, direct), vec![], "{direct} on a store: use commands::undo_local / redo_local");
        }
    }

    /// A source text without its `//` comments (doc comments included), so a pin counts
    /// CODE: the comments that explain a rule may name what it forbids.
    fn code_only(src: &str) -> String {
        src.lines().map(|l| l.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n")
    }

    /// The body of the function whose signature starts with `sig` — from its opening brace
    /// to the brace that closes it — in a comment-free source.
    fn fn_body<'a>(src: &'a str, sig: &str) -> &'a str {
        let at = src.find(sig).unwrap_or_else(|| panic!("no {sig}"));
        let open = at + src[at..].find('{').unwrap();
        let mut depth = 0usize;
        for (i, c) in src[open..].char_indices() {
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        return &src[open..=open + i];
                    }
                }
                _ => {}
            }
        }
        panic!("{sig} is not closed")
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

    /// The iPad's Edit ▸ Undo / Redo act on the outline's store THROUGH THE PAGE (M2): each
    /// emits `menu-undo-redo` to the page, which runs the one undo path (`api.undo` → the
    /// `undo` command → `commands::undo_local`) unless a question or the template sheet is up
    /// — so the menu bar never changes the outline behind a modal — and never a store's
    /// `undo()` directly. The text-formatting, new-scene, find and document groups are removed
    /// (the last two Phase 3.1's menu hygiene: their ⌘E and ⌘⇧S sat on the page's Collapse and
    /// the template sheet's save, though neither took its key — review V2 — so this pin and the
    /// Phase 3 check's collision rule are what hold them out), and no main-menu entry gives ⌘Z or
    /// ⌘N a key equivalent — ⌘Z is the page's
    /// (App.tsx claims it first, as on the Mac), and the app is one window. A `UIKeyCommand` is
    /// allowed (Phase 3's View commands): only a key input of "z" or "n" is not — and that check
    /// reads `platform/ios.rs` (R7: every contributor is defined there,
    /// `every_menu_contributor_is_defined_in_ios_rs`) AND the table Phase 3's contributor builds
    /// its key commands from (`native_keys::MENU`, attack-p3-1 B1 — extended, never weakened).
    /// Needles built with `concat!`, and split so this file's own text never matches the iOS 26
    /// needles of the availability pin below.
    #[test]
    fn the_ios_menu_routes_undo_through_the_page() {
        let ios = code_only(include_str!("ios.rs"));
        for needle in [
            concat!("emit(MENU_UNDO_REDO_", "EVENT, \"undo\")"),
            concat!("emit(MENU_UNDO_REDO_", "EVENT, \"redo\")"),
            concat!("setTextFormatting", "Preference(UIMenuSystemElement", "GroupPreference::Removed)"),
            concat!("setNewScene", "Preference(UIMenuSystemElement", "GroupPreference::Removed)"),
            concat!("setFinding", "Preference(UIMenuSystemElement", "GroupPreference::Removed)"),
            concat!("setDocument", "Preference(UIMenuSystemElement", "GroupPreference::Removed)"),
            concat!("undo_", "redo(builder, app)"),
            concat!("view_", "commands(builder)"),
        ] {
            assert_eq!(ios.matches(needle).count(), 1, "platform/ios.rs: {needle}");
        }
        assert!(ios.contains(concat!("MENU_UNDO_REDO_EVENT: &str = \"menu-undo-", "redo\"")), "the event's name");
        for direct in [concat!(".un", "do()"), concat!(".re", "do()"), concat!("commands::undo_", "local("), concat!("commands::redo_", "local(")] {
            assert!(!ios.contains(direct), "{direct} in ios.rs: the iPad's menu goes through the page");
        }
        for key in ["\"z\"", "\"Z\"", "\"n\"", "\"N\""] {
            assert!(!ios.contains(key), "no main-menu entry carries the key input {key} (⌘Z is the page's; there is no new window)");
        }
        // Phase 3's View commands are built from native_keys::MENU, so its inputs are read too.
        assert!(!crate::native_keys::MENU.is_empty());
        for c in crate::native_keys::MENU {
            assert!(!c.input.eq_ignore_ascii_case("z") && !c.input.eq_ignore_ascii_case("n"), "the View command {} carries the key input {:?}", c.id, c.input);
        }
        assert!(ios.contains(concat!("crate::native_keys::", "MENU")), "view_commands builds from native_keys::MENU");
        // The page's half: it listens for that event and refuses it behind a modal.
        let api = include_str!("../../../src/lib/api.ts");
        assert!(api.contains(concat!("\"menu-undo-", "redo\"")), "api.ts listens for the iPad menu's Undo / Redo");
        let app = include_str!("../../../src/App.tsx");
        let at = app.find(concat!("onMenuUndo", "Redo(")).expect("App.tsx runs the iPad menu's Undo / Redo");
        let gate = &app[at..at + app[at..].find("});").expect("its handler closes")];
        assert!(gate.contains("askOpen()") && gate.contains("templateEditorOpen()"), "refused while a question or the template sheet is up: {gate}");
    }

    /// R7: a main-menu contributor (each call in `build_main_menu` handed the builder) is
    /// defined in `platform/ios.rs`, so the key-input pin above sees its whole source. A
    /// contributor defined elsewhere fails here until its source is added to that scan.
    #[test]
    fn every_menu_contributor_is_defined_in_ios_rs() {
        let ios = code_only(include_str!("ios.rs"));
        let body = fn_body(&ios, concat!("fn build_main_", "menu("));
        let mut contributors = Vec::new();
        for (i, _) in body.match_indices("(builder") {
            let name: String = body[..i].chars().rev().take_while(|c| c.is_alphanumeric() || *c == '_').collect::<Vec<_>>().into_iter().rev().collect();
            contributors.push(name);
        }
        assert!(!contributors.is_empty(), "build_main_menu calls its contributors");
        for name in contributors {
            assert!(ios.contains(&format!("fn {name}(")), "the contributor {name} is not defined in platform/ios.rs, which the key-input pin reads");
        }
    }

    /// Phase 15 (design-p15 D15.9): the one iOS 27.1 call so far, `-[UITraitCollection
    /// verticalBarEdge]` (the `safe` record's), lives in ONE function whose FIRST statement is the
    /// `objc2::available!(ios = 27.1)` guard and which asks `respondsToSelector:` for it before it sends
    /// it — objc2 panics in a debug build on a message it cannot find, and the Air's and the iPad's
    /// builds run on systems that have none. No other seam file names it. (Step 15.4's region probe
    /// joins this list with its own calls.)
    #[test]
    fn every_ios_27_1_call_is_behind_its_guard() {
        let ios = code_only(include_str!("ios.rs"));
        let sig = concat!("fn vertical_bar_", "edge(");
        let body = fn_body(&ios, sig);
        let guard = concat!("if !objc2::available!(ios = ", "27.1) {");
        assert!(body[1..].trim_start().starts_with(guard), "the 27.1 guard is its first statement: {body}");
        let selector = concat!("vertical", "BarEdge");
        let ask = body.find(&format!("respondsToSelector: objc2::sel!({selector})")).expect("it asks respondsToSelector: first");
        let send = body.find(&format!("objc2::msg_send![tc, {selector}]")).expect("then sends it");
        assert!(body.find(guard).unwrap() < ask && ask < send, "guard, then the question, then the message: {body}");
        // The API's uses — its selector and its message — not the `safe` record's key that names it.
        let uses = [format!("sel!({selector})"), format!(", {selector}]")];
        for u in &uses {
            assert_eq!(ios.matches(u.as_str()).count(), body.matches(u.as_str()).count(), "{u} appears in ios.rs only inside {sig}");
        }
        let at = ios.find(sig).unwrap();
        assert!(ios[..at].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "and only in a debug build (the safe record is debug-only)");
        let module = include_str!("mod.rs");
        let module_code = code_only(&module[..module.find(concat!("#[cfg(test)]\nmod ", "tests")).expect("mod.rs has its tests")]);
        for (name, text) in seam_files() {
            let code = match name.as_str() {
                "platform/ios.rs" => continue,
                "platform/mod.rs" => module_code.clone(),
                _ => code_only(&text),
            };
            for u in &uses {
                assert!(!code.contains(u.as_str()), "{name} uses the iOS 27.1 API {selector}: it belongs behind the guard in ios.rs");
            }
        }
    }

    /// R1: the deployment target is iOS 16.4, and every iOS 26-only call — `UIMainMenuSystem`
    /// and its configuration, the element-group preferences, the corner-adapted layout
    /// regions, a menu leaf's repeat behaviour — resolves its class at run time and panics where
    /// it is missing, at every launch. So each is reached only behind `objc2::available!(ios =
    /// 26.0)`: that guard is the FIRST statement of `install_main_menu` and of
    /// `window_chrome_insets`; each such name appears in `platform/ios.rs` only inside those
    /// two, the two functions they alone call (`main_menu_configuration`, `measure_chrome`) and
    /// the View contributor (`view_commands`, run only from `build_main_menu`, which runs only
    /// from the build handler `install_main_menu` sets); and the preferences only inside the
    /// configuration. The needles are read over EVERY seam file (R2: native-ios 8 —
    /// `ios_input.rs`, which holds the belt, was scanned by no availability check): the other
    /// platform files and `lib.rs` contain none of them, and `mod.rs`'s code does not either (its
    /// tests name them, split with `concat!`, so the tests are left out). A new iOS 26 API joins
    /// the list in the commit that first uses it; one that is banned and never used is checked
    /// absent, never "used" (Revision 2's minor 3). Needles built with `concat!`.
    #[test]
    fn every_ios_26_call_is_behind_the_availability_guard() {
        let ios = code_only(include_str!("ios.rs"));
        let guard = concat!("if !objc2::available!(ios = ", "26.0)");
        let install = fn_body(&ios, concat!("fn install_main_", "menu("));
        let insets = fn_body(&ios, concat!("pub async fn window_chrome_", "insets("));
        for (name, body) in [("install_main_menu", install), ("window_chrome_insets", insets)] {
            assert!(body[1..].trim_start().starts_with(guard), "{name}: the iOS 26 guard is its first statement");
        }
        let config = fn_body(&ios, concat!("fn main_menu_", "configuration("));
        let measure = fn_body(&ios, concat!("fn measure_", "chrome("));
        let view = fn_body(&ios, concat!("fn view_", "commands("));
        let used: [(&str, &[&str]); 10] = [
            (concat!("UIMainMenuSystem", "::"), &[install, config]),
            (concat!("UIMainMenuSystemConfiguration", "::"), &[install, config]),
            (concat!("UIMenuSystemElementGroupPreference", "::"), &[config]),
            (concat!("UIViewLayoutRegion", "::"), &[measure]),
            (concat!("edgeInsetsFor", "LayoutRegion"), &[measure]),
            (concat!("setBuild", "Configuration"), &[install]),
            (concat!("UIMenuElementRepeatBehavior", "::"), &[view]),
            (concat!("setRepeat", "Behavior"), &[view]),
            (concat!("setFinding", "Preference"), &[config]),
            (concat!("setDocument", "Preference"), &[config]),
        ];
        let banned = [concat!("UIContextMenu", "System"), concat!("UIMenuNew", "Item")];
        for (api, bodies) in used {
            let total = ios.matches(api).count();
            let inside: usize = bodies.iter().map(|b| b.matches(api).count()).sum();
            assert!(total > 0, "{api} is used in ios.rs");
            assert_eq!(inside, total, "{api} is used outside its guarded functions");
        }
        for api in banned {
            assert_eq!(ios.matches(api).count(), 0, "{api} is not used (add it to the guarded list when it is)");
        }
        // Every other seam file holds none of them; mod.rs's code (its tests aside) neither.
        let module = include_str!("mod.rs");
        let module_code = code_only(&module[..module.find(concat!("#[cfg(test)]\nmod ", "tests")).expect("mod.rs has its tests")]);
        let needles: Vec<&str> = used.iter().map(|(a, _)| *a).chain(banned).collect();
        for (name, text) in seam_files() {
            let code = match name.as_str() {
                "platform/ios.rs" => continue,
                "platform/mod.rs" => module_code.clone(),
                _ => code_only(&text),
            };
            for api in &needles {
                assert!(!code.contains(api), "{name} uses the iOS 26 API {api}: it belongs in ios.rs, behind the guard");
            }
        }
        assert!(seam_files().iter().any(|(n, _)| n == "platform/ios_input.rs"), "the scan sees the native input");
        for (callee, caller, call) in [
            (concat!("main_menu_", "configuration("), install, concat!("main_menu_", "configuration(mtm)")),
            (concat!("measure_", "chrome("), insets, concat!("measure_", "chrome(")),
            (concat!("build_main_", "menu("), install, concat!("build_main_", "menu(builder, &app)")),
        ] {
            assert_eq!(ios.matches(callee).count(), 2, "{callee} is defined and called once");
            assert_eq!(caller.matches(call).count(), 1, "{callee} is called from its guarded caller");
        }
        let build = fn_body(&ios, concat!("fn build_main_", "menu("));
        assert_eq!(ios.matches(concat!("view_", "commands(")).count(), 2, "view_commands is defined and called once");
        assert_eq!(build.matches(concat!("view_", "commands(builder)")).count(), 1, "view_commands runs only from build_main_menu");
    }

    /// The View commands' action target (`pfNativeCommand:` on tao's app delegate) is added
    /// BEFORE the main menu's configuration is set, so the first build already finds a target
    /// (A0-14).
    #[test]
    fn the_command_target_is_added_before_the_configuration() {
        let ios = code_only(include_str!("ios.rs"));
        let install = fn_body(&ios, concat!("fn install_main_", "menu("));
        let target = install.find(concat!("install_command_", "target(")).expect("install_main_menu adds the command target");
        let config = install.find(concat!("setBuild", "Configuration")).expect("install_main_menu sets the configuration");
        assert!(target < config, "the command target goes in before the configuration is set");
        let input = code_only(include_str!("ios_input.rs"));
        assert!(input.contains(concat!("pub(super) fn install_command_", "target(")));
    }

    /// A0-1: wry declares its web view class with objc2's `define_class!` and no `#[name]`, so
    /// its runtime name carries the module path and the crate version, and a lookup by
    /// "WryWebView" finds nothing. The native input takes the class FROM THE INSTANCE (`-class`)
    /// and checks that `WKWebView` is among its superclasses. Needle built with `concat!`.
    #[test]
    fn the_webview_class_is_taken_from_the_instance() {
        let input = code_only(include_str!("ios_input.rs"));
        assert!(!input.contains(concat!("AnyClass::get(c\"Wry", "WebView\")")), "no by-name lookup of wry's class");
        assert!(!input.contains(concat!("c\"Wry", "WebView")), "no wry class name at all");
        let body = fn_body(&input, concat!("fn webview_", "class("));
        assert!(body.contains(concat!("msg_send![wk, ", "class]")), "the class comes from the instance: {body}");
        assert!(body.contains(concat!("c\"WKWeb", "View\"")) && body.contains(concat!(".super", "class()")), "the class is checked to descend from WKWebView");
        let install = fn_body(&input, concat!("fn ", "install("));
        assert!(install.contains(concat!("webview_", "class(wk)")), "install takes the class from webview_class");
    }

    /// The Phase 3 check's action hook and input-state read (spike F3 / F10) send UIKit actions
    /// and read native state, so they must never ship: registered only for a DEBUG iOS build,
    /// compiled only into one, answering only a store whose spike harness is on, and the hook
    /// sends only its whitelisted selectors from its four senders. As the viewport hook is.
    #[test]
    fn the_action_hook_is_debug_and_ios_only() {
        let block = handler_block();
        let ios = code_only(include_str!("ios.rs"));
        for name in ["spike_send_action", "spike_input_state"] {
            let entry = format!("platform::ios::{name},");
            assert_eq!(block.matches(&entry).count(), 1, "{name} is registered once");
            let at = block.find(&entry).unwrap();
            assert!(
                block[..at].trim_end().ends_with(concat!("#[cfg(all(target_os = \"ios\", ", "debug_assertions))]")),
                "{name}'s handler entry is #[cfg(all(target_os = \"ios\", debug_assertions))]"
            );
            let sig = format!("pub async fn {name}(");
            let def = ios.find(&sig).unwrap_or_else(|| panic!("ios.rs defines {name}"));
            let attrs: Vec<&str> = ios[..def].lines().rev().map(str::trim).skip_while(|l| l.is_empty()).take_while(|l| l.starts_with("#[")).collect();
            assert!(attrs.contains(&concat!("#[cfg(debug_", "assertions)]")), "{name} is compiled into a debug build only: {attrs:?}");
            let body = fn_body(&ios, &sig);
            assert!(body.contains(concat!("commands::spike_", "allowed(")), "{name} asks commands::spike_allowed");
            assert!(body.contains(concat!("get_setting(\"", "spike\")")), "{name} refuses a store whose spike harness is off");
        }
        let hook = fn_body(&ios, concat!("pub async fn spike_send_", "action("));
        assert!(hook.contains(concat!("native_keys::ACTION_", "HOOK.contains(")), "the hook checks its selector whitelist");
        assert!(hook.contains(concat!("native_keys::ACTION_HOOK_", "SENDERS.contains(")), "the hook checks its senders");
        let send = ios.find(concat!("fn send_", "action(")).expect("ios.rs sends in send_action");
        assert!(ios[..send].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "send_action is debug-only too");
        let input = code_only(include_str!("ios_input.rs"));
        let state = input.find(concat!("pub(super) fn input_", "state(")).expect("ios_input.rs reads the input state");
        assert!(input[..state].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "input_state is debug-only");
    }

    /// R2: native-ios 7 — `pfNativeCommand:` ends every responder chain, so any object can
    /// arrive as its sender, and `-propertyList` exists only on `UICommand`: the class check
    /// comes before the first `propertyList`.
    #[test]
    fn the_command_target_checks_its_sender() {
        let input = code_only(include_str!("ios_input.rs"));
        let body = fn_body(&input, concat!("fn native_", "command("));
        let check = body.find(concat!("isKind", "OfClass")).expect("native_command checks its sender's class");
        let plist = body.find(concat!("property", "List")).expect("native_command reads the property list");
        assert!(check < plist, "the sender's class is checked before propertyList is read");
        assert!(body[check..plist].contains("return"), "a sender that is not a UICommand returns before propertyList: {}", &body[check..plist]);
        assert!(body[..check].contains(concat!("sender.as_", "ref()")), "a nil sender returns first");
    }

    /// R2: native-ios 11 — `class_addMethod` answers NO, silently, when the class ITSELF
    /// already implements the selector. So the crate's one `class_addMethod` is inside
    /// `add_if_absent`, which reads the class's own method list first, and every install goes
    /// through it.
    #[test]
    fn no_selector_is_added_without_the_method_list_check() {
        let needle = concat!("class_add", "Method");
        let hits: Vec<(String, usize)> = crate_sources()
            .into_iter()
            .map(|(n, t)| {
                let c = code_only(&t).matches(needle).count();
                (n, c)
            })
            .filter(|(_, c)| *c > 0)
            .collect();
        assert_eq!(hits, vec![("platform/ios_input.rs".to_string(), 1)], "one class_add-Method, in ios_input.rs");
        let input = code_only(include_str!("ios_input.rs"));
        let body = fn_body(&input, concat!("fn add_if_", "absent("));
        let list = body.find(concat!("instance_", "methods()")).expect("add_if_absent reads the class's own method list");
        let add = body.find(needle).expect("the add is inside add_if_absent");
        assert!(list < add, "the method list is read before the add");
        assert!(input.contains("enum AddOutcome") && body.contains(concat!("AddOutcome::", "Present")));
        // The belt, the command target and the undo manager all go through it.
        for (f, sel) in [(concat!("pub(super) fn install_command_", "target("), "native_command"), (concat!("fn ", "install("), "belt_action")] {
            let b = fn_body(&input, f);
            assert!(b.contains(&format!("add_if_absent(cls, sel, imp_of({sel})")), "{f} installs {sel} through add_if_absent");
        }
        let undo = fn_body(&input, concat!("fn install_", "undo("));
        assert!(undo.contains(concat!("add_if_absent(cls, sel!(undoManager), getter_imp(undo_", "manager)")), "install_undo adds undoManager through add_if_absent");
        let assistant = fn_body(&input, concat!("fn install_", "assistant("));
        assert!(assistant.contains(concat!("add_if_absent(cls, sel!(inputAssistantItem), getter_imp(assistant_", "item)")), "install_assistant adds inputAssistantItem through add_if_absent");
    }

    /// Phase 3.4 (design-p3 §6.3, R2: native-ios 2): WebKit writes its chevrons and Done into the
    /// first responder's input assistant item through the item's own setters, so a getter that
    /// only cleared the groups was refilled. The item is MOVED (`object_setClass`) onto a runtime
    /// subclass — built with `ClassBuilder`, named `PFEmptyAssistantItem_<class>` — whose two group
    /// setters store an empty array; the getter is fetched once at install, so this happens before
    /// any focus. Revision 2's minor 5: the setters call the IMP of the class the subclass was
    /// BUILT over (`moved_over`, found from `object_getClass`), never a superclass worked out at
    /// call time through `-class` or `msg_send![super(…)]`, which a KVO subclass over ours would
    /// turn into our own; the item's class is compared BEFORE the move; and an item already under
    /// KVO is never moved. Minor 1: each setter traces what it was handed. Needles built with
    /// `concat!`.
    #[test]
    fn the_shortcuts_bar_item_is_moved_onto_an_empty_subclass() {
        let input = code_only(include_str!("ios_input.rs"));
        let install = fn_body(&input, concat!("fn ", "install("));
        assert!(install.contains(concat!("install_", "assistant(cls, wk)")), "install installs the assistant item");
        let pre = fn_body(&input, concat!("fn install_", "assistant("));
        assert!(pre.contains(concat!("msg_send![wk, input", "AssistantItem]")), "the item is fetched (and so moved) at install, before any focus");
        let getter = fn_body(&input, concat!("extern \"C-unwind\" fn assistant_", "item("));
        assert!(getter.contains(concat!("original_", "getter(cmd)")) && getter.contains(concat!("empty_assistant_", "item(i)")), "the getter calls WebKit's own and empties what it answers");
        let build = fn_body(&input, concat!("fn empty_item_", "class("));
        assert!(build.contains(concat!("ClassBuilder::", "new(")) && build.contains(concat!("EMPTY_", "ITEM")), "a runtime subclass named PFEmptyAssistantItem_<class>");
        for setter in [concat!("sel!(setLeading", "BarButtonGroups:)"), concat!("sel!(setTrailing", "BarButtonGroups:)")] {
            assert!(build.contains(setter), "the subclass overrides {setter}");
        }
        assert!(input.contains(concat!("const EMPTY_ITEM: &str = \"PFEmptyAssistant", "Item_\";")));
        let set = fn_body(&input, concat!("extern \"C-unwind\" fn set_groups_", "empty("));
        assert!(set.contains(concat!("moved_", "over(this)")) && set.contains(concat!("NSArray::<AnyObject>::", "new()")), "the setter stores an empty array through the class it was built over");
        assert!(!set.contains("super(") && !set.contains(concat!("msg_send![this, ", "class]")), "never a superclass worked out at call time");
        // R2: each write is traced AFTER the store, from a read-back — never an echo of what the
        // setter was handed — and a write it could not store says so.
        let store = set.find(concat!("f(this, cmd, Retained::as_ptr(", "&empty)")).expect("the setter stores the EMPTY array");
        let traced = set.find(concat!("stored={}\", ", "stored_now(this, side)")).expect("the write's trace reads the item back");
        assert!(store < traced, "traced after the store");
        assert_eq!(set.matches(concat!("stored=skipped", "(")).count(), 2, "both early returns are traced");
        assert!(!set.contains(concat!("f(this, cmd, ", "_groups")), "never what it was handed");
        let back = fn_body(&input, concat!("fn stored_", "now("));
        assert!(back.contains(concat!("original_get(&wk, sel!(input", "AssistantItem))")) && back.contains(concat!("group_", "counts(&item)")), "read through WebKit's ORIGINAL getter: {back}");
        let pre = fn_body(&input, concat!("fn install_", "assistant("));
        assert!(pre.find(concat!("ASSISTANT_WEBVIEW.", "store(")) < pre.find(concat!("msg_send![wk, input", "AssistantItem]")), "the read-back's web view is kept before the first fetch");
        let moved = fn_body(&input, concat!("fn moved_", "over("));
        assert!(moved.contains(concat!("item.", "class()")) && moved.contains(concat!(".super", "class()")), "the class chain from object_getClass");
        let empty = fn_body(&input, concat!("fn empty_assistant_", "item("));
        assert!(empty.contains(concat!("starts_with(\"NSKVONotifying_", "\")")), "an item under KVO is never moved");
        // R4: the move's guard is the class set_class answers, and a mismatch is undone and traced
        // (a second read of the item's class before the move could only equal the first).
        let mv = empty.find(concat!("let old = unsafe { AnyObject::set_", "class(item, ours) };")).expect("the item is moved with set_class, its old class kept");
        let cmp = empty.find(concat!("if old != ", "cur {")).expect("the class set_class answers is compared with the one read");
        let undo = empty.find(concat!("AnyObject::set_", "class(item, old)")).expect("a mismatch puts the old class back");
        assert!(mv < cmp && cmp < undo, "moved, compared, put back");
        assert!(!empty.contains(concat!("item.class() == ", "cur")), "no tautology");
        // …and the getter traces an item that HELD groups when asked (R2's oracle of its state).
        assert!(empty.contains(concat!("assistant item held leading=", "{l} trailing={t}")));
    }

    /// R3: the native pinch takes TRANSFORM events only (`native_keys::pinch_receives`, tested
    /// there), beside WebKit's recognizers, from the web view's SUPERVIEW, never cancelling its
    /// touches, and maps the recognizer's states through `native_keys::pinch_phase`; UIKit's
    /// values are held to the pure rules' at compile time.
    #[test]
    fn the_native_pinch_is_transform_only_on_the_superview() {
        let input = code_only(include_str!("ios_input.rs"));
        let squash = |b: &str| b.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(squash(fn_body(&input, concat!("fn should_receive_", "event("))), concat!("{ native_keys::pinch_", "receives(event.r#type().0) }"));
        assert_eq!(squash(fn_body(&input, concat!("fn simultan", "eously("))), "{ true }");
        let pinch = fn_body(&input, concat!("fn pinch(&self, recognizer: &UIPinch", "GestureRecognizer)"));
        assert!(pinch.contains(concat!("native_keys::pinch_phase(recognizer.state().0, ", "recognizer.scale())")) && pinch.contains(concat!("emit_", "pinch(p)")), "{pinch}");
        let install = fn_body(&input, concat!("fn install_", "pinch("));
        for needle in [concat!("view.super", "view()"), concat!("setCancelsTouchesIn", "View(false)"), concat!("setDelegate(Some(Protocol", "Object::from_ref(&*bridge)))"), concat!("superview.addGesture", "Recognizer(&recognizer)")] {
            assert!(install.contains(needle), "install_pinch: {needle}");
        }
        assert!(fn_body(&input, concat!("fn ", "install(")).contains(concat!("install_", "pinch(wk)")), "install installs the pinch");
        assert!(input.contains(concat!("assert!(UIEventType::Transform.0 == native_keys::TRANSFORM_", "EVENT)")), "the transform type held to UIKit's");
        assert!(input.contains(concat!("UIGestureRecognizerState::Failed.0 == native_keys::PINCH_", "FAILED")), "the states held to UIKit's");
    }

    /// Phase 3.3 (design-p3 §5.5): everything UIKit routes through the responder chain's
    /// `undoManager` — the three-finger gestures, `undo:` / `redo:`, WebKit's own
    /// `execCommand("undo")` — reaches the page as ONE bridged ⌘Z / ⇧⌘Z (`via: "undo"`) and runs
    /// nothing itself: the web view's class answers `PFUndoManager` (installed from `install`,
    /// through the method-list check), whose undo and redo emit the UNDO / REDO keys, which
    /// always can undo and redo, and which clears WebKit's CURRENT internal manager, re-fetched
    /// through WebKit's original getter and capped at one level on every query and every clear;
    /// and shake-to-edit is off, since a shake would otherwise raise the system's Undo alert.
    /// (The seam pin above already forbids a store undo here.) Needles built with `concat!`.
    #[test]
    fn the_system_undo_goes_to_the_page() {
        let input = code_only(include_str!("ios_input.rs"));
        let install = fn_body(&input, concat!("fn ", "install("));
        assert!(install.contains(concat!("install_", "undo(cls, wk)")), "install installs the undo manager");
        let undo = fn_body(&input, concat!("fn install_", "undo("));
        assert!(undo.contains(concat!("setApplicationSupportsShake", "ToEdit(false)")), "shake-to-edit is off");
        assert!(undo.contains(concat!("current_", "internal(wk)")), "WebKit's internal manager is capped at install");
        for (method, body_has) in [
            (concat!("fn system_", "undo("), concat!("emit_key(native_keys::UNDO, ", "\"undo\")")),
            (concat!("fn system_", "redo("), concat!("emit_key(native_keys::REDO, ", "\"undo\")")),
            (concat!("fn can_", "undo("), "true"),
            (concat!("fn can_", "redo("), "true"),
            (concat!("fn remove_all_", "actions("), concat!("current_", "internal(")),
            (concat!("fn remove_all_actions_with_", "target("), concat!("current_", "internal(")),
        ] {
            assert!(fn_body(&input, method).contains(body_has), "{method} has {body_has}");
        }
        for (sel, method) in [("undo", "system_undo"), ("redo", "system_redo"), ("canUndo", "can_undo"), ("canRedo", "can_redo")] {
            let at = input.find(&format!("#[unsafe(method({sel}))]")).unwrap_or_else(|| panic!("PFUndoManager implements {sel}"));
            assert!(input[at..].trim_start_matches(|c: char| c != '\n').trim_start().starts_with(&format!("fn {method}(")), "{sel} is {method}");
        }
        let getter = fn_body(&input, concat!("extern \"C-unwind\" fn undo_", "manager("));
        assert!(getter.contains(concat!("current_", "internal(this)")), "every query re-fetches and caps WebKit's internal manager");
        let fetch = fn_body(&input, concat!("fn current_", "internal("));
        assert!(fetch.contains(concat!("original_get(wk, sel!(undo", "Manager))")) && fetch.contains(concat!("setLevelsOf", "Undo(1)")), "re-fetched through WebKit's original getter, and capped");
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

    /// Phase 11's haptic tick at a finger's lift (design-p11 §6.2, D11.14) is an iOS command:
    /// registered for iOS alone; reaching UIKit only through `with_webview`, on the main thread;
    /// its iOS 17.5 constructor — the file's ONE `feedbackGeneratorWithStyle_forView` — behind
    /// `objc2::available!(ios = 17.5)`; the deprecated `initWithStyle` once, in that guard's else
    /// branch, under `#[allow(deprecated)]` with a `reason:` comment (the deployment target is 16.4);
    /// and no other UIKit feedback call anywhere in the crate. Needles built with `concat!`.
    #[test]
    fn the_haptic_is_ios_only_guarded_and_on_the_main_thread() {
        let block = handler_block();
        let entry = concat!("platform::ios::haptic_", "lift,");
        assert_eq!(block.matches(entry).count(), 1, "haptic_lift is registered once");
        let at = block.find(entry).unwrap();
        assert!(
            block[..at].trim_end().ends_with(concat!("#[cfg(target_os = ", "\"ios\")]")),
            "haptic_lift's handler entry is #[cfg(target_os = \"ios\")]"
        );
        let raw = include_str!("ios.rs");
        let ios = code_only(raw);
        let feedback = concat!("Feedback", "Generator");
        let cmd = fn_body(&ios, concat!("pub async fn haptic_", "lift("));
        assert!(cmd.contains(concat!(".with_", "webview(|pw| haptic_", "tick(pw.inner()))")), "haptic_lift reaches UIKit through with_webview: {cmd}");
        assert!(!cmd.contains(feedback), "…and only through it");
        let tick = fn_body(&ios, concat!("fn haptic_", "tick("));
        assert!(tick.contains(concat!("MainThreadMarker::", "new() else { return }")), "haptic_tick returns off the main thread");
        let modern = concat!("feedbackGeneratorWithStyle_", "forView(");
        assert_eq!(ios.matches(modern).count(), 1, "one forView: constructor in ios.rs");
        let guard = concat!("if objc2::available!(ios = ", "17.5) {");
        assert_eq!(ios.matches(guard).count(), 1, "one 17.5 guard in ios.rs");
        let g = tick.find(guard).expect("the 17.5 guard is in haptic_tick");
        let m = tick.find(modern).expect("the forView: constructor is in haptic_tick");
        let old = concat!("initWith", "Style(");
        assert_eq!(ios.matches(old).count(), 1, "initWithStyle is called once in ios.rs");
        let o = tick.find(old).expect("initWithStyle is in haptic_tick");
        let els = g + tick[g..].find("} else {").expect("the guard has an else branch");
        assert!(g < m && m < els && els < o, "the forView: constructor in the guard's branch, initWithStyle in its else");
        // The raw source (comments kept): the reason, then the allow, on the lines before the call.
        let lines: Vec<&str> = fn_body(raw, concat!("fn haptic_", "tick(")).lines().map(str::trim).collect();
        let i = lines.iter().position(|l| l.contains(old)).expect("the call's line");
        assert!(i >= 2 && lines[i - 1] == concat!("#[allow(", "deprecated)]") && lines[i - 2].starts_with("// reason: "), "initWithStyle under #[allow(deprecated)] and its reason: {:?}", &lines[i.saturating_sub(2)..=i]);
        // Every feedback generator in ios.rs is the haptic's (its command, the kept generator, the tick)…
        let from = ios.find(concat!("pub async fn haptic_", "lift(")).unwrap();
        let to = ios.find(tick).unwrap() + tick.len();
        assert_eq!(ios[from..to].matches(feedback).count(), ios.matches(feedback).count(), "a feedback generator outside the haptic's code in ios.rs");
        // …and no other file in the crate makes one.
        fn walk(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    out.push(p);
                }
            }
        }
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        walk(&src, &mut files);
        assert!(files.len() > 10, "the walk sees the crate");
        for f in files {
            if f.ends_with("platform/ios.rs") {
                continue;
            }
            let code = code_only(&std::fs::read_to_string(&f).unwrap());
            assert!(!code.contains(feedback), "{} makes a UIKit feedback call: only platform/ios.rs's haptic does", f.display());
        }
    }

    /// The Phase 2 check's viewport hook (spike F8, D2.11) resizes the WKWebView, so it must
    /// never ship: it is registered only for a DEBUG iOS build and compiled only into one, and
    /// even there it answers only a store whose spike harness is on — the `spike` setting is
    /// the gate that refuses. It asks `commands::spike_allowed` too, as D2.11 says, but in a
    /// debug-only function that always answers yes (R4); pinned only so it would bite if the
    /// hook were ever compiled into a release.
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
        assert!(body.contains(concat!("commands::spike_", "allowed(")), "spike_viewport asks commands::spike_allowed (vacuous in a debug build; bites only in a release)");
        assert!(body.contains(concat!("get_setting(\"", "spike\")")), "spike_viewport refuses a store whose spike harness is off — the real gate");
    }

    /// The Phase 13 check's safe-area read (`spike_safe`, design-p13 §4.6, §6.2) reads UIKit's
    /// orientation masks, the app delegate and the first responder, so it must never ship:
    /// registered only for a DEBUG iOS build, compiled only into one (its main-thread read too),
    /// answering only a store whose spike harness is on — as the viewport hook is. And it reads
    /// the app's mask by the TYPED binding and builds every probe's selector with `concat!`, so no
    /// code line spells the per-window orientation selector whole (C2's
    /// `nothing_widens_the_iphone_orientations` reads code lines for exactly that form).
    #[test]
    fn the_safe_hook_is_debug_and_ios_only() {
        let block = handler_block();
        let entry = concat!("platform::ios::spike_", "safe,");
        assert_eq!(block.matches(entry).count(), 1, "spike_safe is registered once");
        let at = block.find(entry).unwrap();
        assert!(
            block[..at].trim_end().ends_with(concat!("#[cfg(all(target_os = \"ios\", ", "debug_assertions))]")),
            "spike_safe's handler entry is #[cfg(all(target_os = \"ios\", debug_assertions))]"
        );
        let ios = code_only(include_str!("ios.rs"));
        let debug_only = |sig: &str| {
            let def = ios.find(sig).unwrap_or_else(|| panic!("ios.rs defines {sig}"));
            let attrs: Vec<&str> = ios[..def].lines().rev().map(str::trim).skip_while(|l| l.is_empty()).take_while(|l| l.starts_with("#[")).collect();
            assert!(attrs.contains(&concat!("#[cfg(debug_", "assertions)]")), "{sig} is compiled into a debug build only: {attrs:?}");
        };
        for sig in [concat!("pub async fn spike_", "safe("), concat!("fn safe_", "report("), concat!("fn safe_", "trace(")] {
            debug_only(sig);
        }
        let body = fn_body(&ios, concat!("pub async fn spike_", "safe("));
        assert!(body.contains(concat!("commands::spike_", "allowed(")), "spike_safe asks commands::spike_allowed (vacuous in a debug build; bites only in a release)");
        assert!(body.contains(concat!("get_setting(\"", "spike\")")), "spike_safe refuses a store whose spike harness is off — the real gate");
        let read = fn_body(&ios, concat!("fn safe_", "report("));
        assert!(read.contains(concat!(".supportedInterfaceOrientations", "ForWindow(")), "the app's mask by the typed binding");
        assert!(read.contains(concat!(".application_supportedInterfaceOrientations", "ForWindow(")), "the delegate's answer by its typed optional method");
        assert!(read.contains(concat!("respondsTo", "Selector(")), "asked only when the delegate answers to it");
        assert!(read.contains("concat!(\"application:\", \"supportedInterfaceOrientations\", \"ForWindow:\")"), "the delegate's selector assembled from pieces");
        assert!(read.contains("concat!(\"windowScene:\", \"supportedInterfaceOrientations\", \"ForWindow:\")"), "the scene delegate's twin assembled from pieces");
        let whole = concat!("supportedInterfaceOrientations", "ForWindow:");
        assert!(!ios.lines().any(|l| l.contains(whole) && !l.contains("concat!")), "no code line of ios.rs spells the per-window selector whole");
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
    /// no window to drag), no opener (nothing on mobile reveals or opens a file) and no
    /// dialog (R3: mobile's confirmations ask in-app, and the file dialogs live only in
    /// Settings ▸ Data, which mobile hides — `src/lib/dialogPlugin.test.ts` pins both). The
    /// two platform sets are disjoint, and between them they cover every target.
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
        assert_eq!(m, ["core:default"]);
        assert!(!m.iter().any(|p| p.contains("start-dragging") || p.starts_with("opener") || p.starts_with("dialog")));
        assert_ne!(desktop["identifier"], mobile["identifier"], "two capabilities, two names");
    }

    /// Phase 12.2 (design-p12 §4.1): the keyboard observers are registered BEFORE the builder
    /// creates the config window's WKWebView — `before_builder`'s code calls
    /// `ios_keyboard::observe()` under `#[cfg(target_os = "ios")]`, and `lib.rs` calls
    /// `platform::before_builder()` before `tauri::Builder::default()` — so ours run before
    /// WebKit's own handlers of the same notification.
    #[test]
    fn the_keyboard_observer_is_registered_before_the_builder() {
        let module = include_str!("mod.rs");
        let code = code_only(&module[..module.find(concat!("#[cfg(test)]\nmod ", "tests")).expect("mod.rs has its tests")]);
        let body = fn_body(&code, concat!("pub fn before_", "builder("));
        let call = concat!("ios_keyboard::", "observe();");
        let at = body.find(call).expect("before_builder calls ios_keyboard::observe()");
        assert!(body[..at].trim_end().ends_with(concat!("#[cfg(target_os = \"", "ios\")]")), "under #[cfg(target_os = \"ios\")]: {body}");
        assert_eq!(code.matches(call).count(), 1, "observed once, from before_builder");
        let lib = code_only(include_str!("../lib.rs"));
        let run = fn_body(&lib, concat!("pub fn ", "run("));
        let before = run.find(concat!("platform::before_", "builder();")).expect("run calls platform::before_builder()");
        let builder = run.find(concat!("tauri::Builder::", "default()")).expect("run builds tauri::Builder::default()");
        assert!(before < builder, "before_builder runs before tauri::Builder::default()");
        // And the web view is handed over at each page load, beside the first-responder hook.
        let hooks = fn_body(&code, concat!("pub fn ", "builder<"));
        assert!(hooks.contains(concat!("ios_keyboard::", "attach(webview);")), "on_page_load(Finished) attaches the web view");
    }

    /// A STYLE pin (review R15): the observer's queue is `None`, the documented form for "run
    /// synchronously on the posting thread". It is not what puts our handler ahead of WebKit's: a
    /// block on the main queue posted on the main thread runs inline too, and a mutant registered
    /// on the main queue passed every step of the Phase 12 check's avoid-frame (M12.1 is an
    /// equivalent mutant). The order comes from registering before WebKit does —
    /// `the_keyboard_observer_is_registered_before_the_builder` is the behavioural pin.
    #[test]
    fn the_keyboard_observer_runs_on_the_posting_thread() {
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let body = fn_body(&kb, concat!("pub(super) fn ", "observe("));
        let call = concat!("addObserverForName_object_", "queue_usingBlock(");
        assert_eq!(kb.matches(call).count(), 1, "one registration site");
        let args = &body[body.find(call).expect("observe registers the observers") + call.len()..];
        // The call's own arguments: up to the statement's end, less its closing parenthesis.
        let args = args[..args.find(';').unwrap()].trim_end().trim_end_matches(')').trim_end();
        let parts: Vec<&str> = args.split(',').map(str::trim).collect();
        assert_eq!(parts.len(), 4, "name, object, queue, block: {args}");
        assert_eq!(parts[2], "None", "the queue is None (the posting thread): {args}");
        assert!(!kb.contains(concat!("NSOperationQueue::", "mainQueue")), "no main queue anywhere in the keyboard observer");
        for name in [concat!("UIKeyboardWillChangeFrame", "Notification"), concat!("UIKeyboardWillHide", "Notification")] {
            assert!(body.contains(name), "observe observes {name}");
        }
    }

    /// `ios_keyboard.rs` is a seam file, so Phase 3's availability pin (every iOS 26 needle, over
    /// every seam file) and the no-delta / one-undo-path pins read it.
    #[test]
    fn ios_keyboard_holds_no_ios_26_call() {
        assert!(seam_files().iter().any(|(n, _)| n == "platform/ios_keyboard.rs"), "the scan sees the keyboard observer");
        let module = include_str!("mod.rs");
        assert!(module.contains(concat!("#[cfg(target_os = \"ios\")]\nmod ", "ios_keyboard;")), "ios_keyboard is compiled for iOS only");
    }

    /// The Phase 12 check's command channel (design-p12 §4.7) never ships: compiled into a DEBUG
    /// build only, installed only for a store whose spike harness is on, observing ONLY the names
    /// `keyboard_model::SPIKE_NOTIFY` lists (its callback dispatches by index into that list, so a
    /// name it does not list reaches nothing — M12.29), and `kb-nudge`'s poster is debug-only too.
    #[test]
    fn the_notify_bridge_is_debug_and_ios_only() {
        let ios = code_only(include_str!("ios.rs"));
        let debug_only = |sig: &str| {
            let def = ios.find(sig).unwrap_or_else(|| panic!("ios.rs defines {sig}"));
            let attrs: Vec<&str> = ios[..def].lines().rev().map(str::trim).skip_while(|l| l.is_empty()).take_while(|l| l.starts_with("#[")).collect();
            assert!(attrs.contains(&concat!("#[cfg(debug_", "assertions)]")), "{sig} is compiled into a debug build only: {attrs:?}");
        };
        for sig in [
            concat!("fn install_spike_", "notify("),
            concat!("extern \"C\" fn on_spike_", "notify("),
            concat!("fn run_spike_", "cmd("),
            concat!("fn kb_", "nudge("),
            concat!("static NOTIFY_", "APP:"),
        ] {
            debug_only(sig);
        }
        let setup = fn_body(&ios, concat!("pub(super) fn ", "setup("));
        let call = concat!("install_spike_", "notify(app);");
        let at = setup.find(call).expect("ios::setup installs the command channel");
        assert!(setup[..at].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "and only in a debug build");
        let install = fn_body(&ios, concat!("fn install_spike_", "notify("));
        assert!(install.contains(concat!("get_setting(\"", "spike\")")), "it refuses a store whose spike harness is off");
        assert!(install.contains(concat!("keyboard_model::SPIKE_", "NOTIFY.iter().enumerate()")), "it registers exactly SPIKE_NOTIFY's names");
        assert!(install.contains(concat!("keyboard_model::SPIKE_NOTIFY_", "PREFIX")), "each under the fixed prefix");
        assert_eq!(ios.matches(concat!("CFNotificationCenter", "AddObserver(")).count(), 1, "one registration site");
        assert!(!install.contains(concat!("std::ptr::null(), on_spike_", "notify")), "never a NULL name (every notification)");
        let cb = fn_body(&ios, concat!("extern \"C\" fn on_spike_", "notify("));
        assert!(cb.contains(concat!("keyboard_model::SPIKE_", "NOTIFY.get(i)")), "the callback runs only a listed command");
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let def = kb.find(concat!("pub(super) fn ", "nudge(")).expect("ios_keyboard.rs defines nudge");
        assert!(kb[..def].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "kb-nudge's poster is debug-only");
        // `kb-hold`: the resize held off only in a debug build — its flag, its setter, and the
        // handler's read of it (a release build's `held` is a constant false).
        let def = kb.find(concat!("pub(super) fn ", "hold(")).expect("ios_keyboard.rs defines hold");
        assert!(kb[..def].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "kb-hold's setter is debug-only");
        let flag = kb.find(concat!("static ", "HOLD:")).expect("the HOLD flag");
        assert!(kb[..flag].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "the HOLD flag is debug-only");
        let handler = fn_body(&kb, concat!("fn judge_and_", "apply("));
        assert!(handler.contains(concat!("#[cfg(not(debug_", "assertions))]\n    let held = false;")), "a release build never holds the resize: {handler}");
        // Review R4: the hold and its release each judge the last notification again at once, so
        // a release with the keyboard up puts the frame back there and then.
        let hold = fn_body(&kb, concat!("pub(super) fn ", "hold("));
        assert!(hold.contains(concat!("rejudge(if on { \"hold\" } else { \"", "release\" });")), "kb-hold and kb-release judge the keyboard again: {hold}");
        assert_eq!(kb.matches(concat!("postNotificationName_", "object_userInfo(")).count(), 1, "one synthetic post, in nudge");
    }

    /// The window-controls trace (`[pf-shell] chrome …`, the line Phase 2's check and the Phase 13
    /// check's `safe` group read) is ONE write, `ios_input::trace`, never an `eprintln!` with
    /// arguments, whose pieces tauri's stderr reader can cut into two unified-log entries: on the
    /// merge of gate 4 into Phase 13 the launch's line was cut on both phone-check runs (after
    /// `raw=[`, after `raw=[0.`), GameController's start sharing the first page load with it, and
    /// the `safe` group found no whole line. Debug-only, as before.
    #[test]
    fn the_chrome_trace_is_one_write() {
        let ios = code_only(include_str!("ios.rs"));
        let body = fn_body(&ios, concat!("pub async fn window_chrome_", "insets("));
        let fmt = concat!("\"[pf-shell] chrome left={} top_overlap={} ", "raw={:?}\"");
        let at = body.find(fmt).expect("window_chrome_insets traces the measurement");
        let head = body[..at].trim_end();
        assert!(head.ends_with(concat!("super::ios_input::trace(&", "format!(")), "it is written in one write: {head}");
        let attrs = head[..head.len() - concat!("super::ios_input::trace(&", "format!(").len()].trim_end();
        assert!(attrs.ends_with(concat!("#[cfg(debug_", "assertions)]")), "in a debug build only");
        assert!(!body.contains(concat!("eprint", "ln!")), "no eprintln! in it");
    }

    /// Review R9: the page's emit is held in `keyboard_model::EmitSlot` (which takes a poisoned lock
    /// back; its own test panics inside an emit), never a bare `Mutex` whose poisoning would
    /// silence the page for the rest of the process: the keyboard observer locks nothing itself.
    #[test]
    fn the_keyboard_emit_survives_a_panic_inside_it() {
        let kb = code_only(include_str!("ios_keyboard.rs"));
        // Since Phase 15 it carries the pinned payload with `sinceResize` beside it (`KeyboardEmit`).
        assert!(kb.contains(concat!("static EMIT: EmitSlot<KeyboardEmit> = ", "EmitSlot::new();")), "the emit is an EmitSlot");
        assert!(!kb.contains(concat!(".lo", "ck()")) && !kb.contains(concat!("Mut", "ex")), "no lock of its own in the keyboard observer");
        let attach = fn_body(&kb, concat!("pub(super) fn ", "attach<"));
        assert!(attach.contains(concat!("EMIT.", "set(")), "a page load hands over its emit");
        assert_eq!(kb.matches(concat!("EMIT.", "emit(")).count(), 1, "one emit site");
    }

    /// Phase 15 (design-p15 D15.6, §2b): every emit carries `sinceResize` — how long since the
    /// window's bounds last changed — from bounds noted at EVERY keyboard notification and EVERY
    /// re-judgment, before either judges anything: in `rejudge` before it asks for the last
    /// notification and before `judge_and_apply` can stand down on a changed screen (a turn of the open
    /// Duo: tao's `Resized` comes ~5 ms before the lone hide, and its re-judgment is skipped there), and
    /// in `on_keyboard` before the notification is judged. Read on the payload's own clock (`EPOCH`),
    /// through `keyboard_model`'s rule (its Duo fixtures pin the rule itself).
    #[test]
    fn every_keyboard_emit_carries_the_time_since_the_window_bounds_changed() {
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let note = fn_body(&kb, concat!("fn note_window_", "bounds("));
        assert!(note.contains(concat!("keyboard_model::note_", "bounds(c.get(), bounds, now)")), "the model's rule: {note}");
        assert!(note.contains(concat!("EPOCH.get_or_init(std::time::Instant::now).", "elapsed()")) && note.contains(concat!("rect_of(window.", "bounds())")), "the window's bounds, on the payload's clock: {note}");
        let rejudge = fn_body(&kb, concat!("pub(super) fn ", "rejudge("));
        let n = rejudge.find(concat!("note_window_", "bounds(&web);")).expect("rejudge notes the bounds");
        let last = rejudge.find(concat!("let Some(last) = ", "LAST.with")).expect("rejudge asks for the last notification");
        assert!(n < last, "the bounds are noted before anything can return early: {rejudge}");
        let on = fn_body(&kb, concat!("fn on_", "keyboard("));
        let n = on.find(concat!("note_window_", "bounds(&web);")).expect("on_keyboard notes the bounds");
        assert!(n < on.find(concat!("judge_and_", "apply(")).unwrap(), "before the notification is judged: {on}");
        assert_eq!(kb.matches(concat!("note_window_", "bounds(&web);")).count(), 2, "noted in those two places only");
        let apply = fn_body(&kb, concat!("fn judge_and_", "apply("));
        assert!(apply.contains(concat!("let since_resize = keyboard_model::since_resize_", "ms(BOUNDS.with(|c| c.get()), now);")), "read where the payload is built: {apply}");
        assert!(apply.contains(concat!("EMIT.emit(KeyboardEmit { payload, ", "since_resize });")), "and emitted beside it: {apply}");
    }

    /// Review R3: the soft keyboard's resize is judged again when the WINDOW changes under a
    /// keyboard that is already up — from tao's `Resized` on iOS (`on_run_event`, under
    /// `#[cfg(target_os = "ios")]`) and from a KVO observer on the window scene's `effectiveGeometry`
    /// for a move, which changes no bounds — from the last notification, which a RELEASE build keeps
    /// too. Both reach the one place the frame is set (`judge_and_apply`), which animates only for a
    /// notification, emits a re-judgment only when an answer the page was sent changed, and leaves a
    /// changed screen (a rotation) to UIKit's own notification. The model half — the cases, the
    /// idempotence, the screen test — is `keyboard_model`'s `a_window_resized_or_moved_…` test.
    #[test]
    fn the_keyboard_is_judged_again_when_the_window_changes() {
        let module = include_str!("mod.rs");
        let code = code_only(&module[..module.find(concat!("#[cfg(test)]\nmod ", "tests")).expect("mod.rs has its tests")]);
        let run = fn_body(&code, concat!("pub fn on_run_", "event<"));
        let arm = concat!("if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::", "Resized(_), .. } = ev {");
        let at = run.find(arm).expect("on_run_event takes the window's Resized");
        assert!(run[..at].trim_end().ends_with(concat!("#[cfg(target_os = \"", "ios\")]")), "under #[cfg(target_os = \"ios\")]: {run}");
        assert!(run[at..].trim_start_matches(arm).trim_start().starts_with(concat!("ios_keyboard::window_", "resized(app);")), "the Resized arm judges the keyboard again: {run}");
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let resized = fn_body(&kb, concat!("pub(super) fn window_", "resized<"));
        assert!(resized.contains(concat!("rejudge(\"", "resize\")")), "window_resized rejudges: {resized}");
        // The move: a KVO observer on the scene's effectiveGeometry, registered from attach, whose
        // callback rejudges.
        let observe = kb.find(concat!("#[unsafe(method(observeValueForKeyPath:ofObject:", "change:context:))]")).expect("the scene observer's KVO callback");
        let callback = fn_body(&kb[observe..], concat!("fn observe_", "value("));
        assert!(callback.contains(concat!("rejudge(\"", "geometry\")")), "the KVO callback rejudges: {callback}");
        let scene = fn_body(&kb, concat!("fn observe_", "scene("));
        assert!(scene.contains(concat!(".windowScene", "()")) && scene.contains(concat!("\"effective", "Geometry\"")), "observed on the window's scene, its effectiveGeometry: {scene}");
        assert!(scene.contains(concat!("addObserver_forKeyPath_options_", "context(")), "by KVO: {scene}");
        assert!(fn_body(&kb, concat!("pub(super) fn ", "attach<")).contains(concat!("observe_", "scene(web, mtm);")), "attach registers it");
        // The last notification, kept in a release build too (no cfg on it), set for a notification.
        let last = kb.find(concat!("static LAST: Cell<", "Option<Last>>")).expect("the last judged notification");
        let lines: Vec<&str> = kb[..last].lines().rev().map(str::trim).skip_while(|l| l.is_empty()).take_while(|l| l.starts_with("#[")).collect();
        assert!(lines.is_empty(), "LAST is kept in a release build too: {lines:?}");
        let rejudge = fn_body(&kb, concat!("pub(super) fn ", "rejudge("));
        assert!(rejudge.contains(concat!("judge_and_apply(&web, last, ", "Some(why), mtm);")), "rejudge goes through the one place: {rejudge}");
        let apply = fn_body(&kb, concat!("fn judge_and_", "apply("));
        assert!(apply.contains(concat!("LAST.with(|l| l.", "set(Some(last)));")), "a notification is kept to be judged again");
        assert!(apply.contains(concat!("if !keyboard_model::same_", "screen(last.screen, screen_r) {")), "a re-judgment only on the same screen");
        assert!(apply.contains(concat!("if why.is_", "none() {\n            let curve")), "only a notification animates the frame");
        assert!(apply.contains(concat!("set_frame.", "call(());")), "a re-judgment sets it at once");
        assert!(apply.contains(concat!("let emitted = why.is_none() || keyboard_model::", "must_tell(SENT.with(|c| c.get()), (j, hardware));")), "a re-judgment emits only on a change (an answer, or the hardware keyboard reading)");
        let on = fn_body(&kb, concat!("fn on_", "keyboard("));
        assert!(on.contains(concat!("judge_and_apply(&web, last, ", "None, mtm);")), "a notification goes through the one place");
    }

    /// Gate 4's G4-1: every keyboard payload carries whether a HARDWARE keyboard is connected, as
    /// GameController has it — read in the one place the payload is built, from `ios_hw_keyboard`'s
    /// `connected` (`keyboard_model::hardware_keyboard` over `GCKeyboard.coalescedKeyboard` and its
    /// last connect / disconnect notification), started at the first page load, its notifications
    /// observed on the MAIN queue and each judging the keyboard again (`rejudge`, which re-sends the
    /// payload when the reading changed: `keyboard_model::must_tell`). UIKit's private hardware mode
    /// goes into the payload in a DEBUG build only; the GameController module never asks it.
    #[test]
    fn every_keyboard_payload_carries_the_hardware_keyboard_reading() {
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let apply = fn_body(&kb, concat!("fn judge_and_", "apply("));
        assert!(apply.contains(concat!("let hardware = super::ios_hw_keyboard::", "connected();")), "the reading, where the payload is built: {apply}");
        let lit = concat!("KeyboardPayload ", "{");
        let at = apply.find(lit).expect("the handler builds the payload");
        let payload = &apply[at..at + apply[at..].find('}').unwrap()];
        assert!(payload.contains(" hardware,") && payload.contains(" uikit_hw "), "the payload carries both readings: {payload}");
        assert!(payload.contains(" since,") && apply.contains(concat!("keyboard_model::since_", "ms(SENT_AT.with(|c| c.replace(Some(now))), now)")), "and the gap since the previous payload, measured natively: {apply}");
        assert!(apply.contains(concat!("#[cfg(not(debug_", "assertions))]\n        let uikit_hw = None;")), "a release build sends no private reading: {apply}");
        let attach = fn_body(&kb, concat!("pub(super) fn ", "attach<"));
        assert!(attach.contains(concat!("super::ios_hw_keyboard::", "start();")), "the first page load starts the watch: {attach}");
        let hw = code_only(include_str!("ios_hw_keyboard.rs"));
        assert!(hw.contains(concat!("msg_send![cls, coalesced", "Keyboard]")), "GameController's coalesced keyboard is asked");
        for name in [concat!("c\"GCKeyboardDidConnect", "Notification\""), concat!("c\"GCKeyboardDidDisconnect", "Notification\"")] {
            assert!(hw.contains(name), "{name} is observed");
        }
        let start = fn_body(&hw, concat!("pub(super) fn ", "start("));
        assert!(start.contains(concat!("NSOperationQueue::", "mainQueue()")) && start.contains(concat!("Some(name), None, ", "Some(&main), &block")), "on the main queue: {start}");
        assert!(start.contains(concat!("let _now = ", "coalesced();")), "asked once at the start, so GameController's watch runs before any keyboard: {start}");
        let on = fn_body(&hw, concat!("fn on_keyboard_", "connection("));
        assert!(on.contains(concat!("super::ios_keyboard::", "rejudge(\"hwkb\");")), "a connect or disconnect judges the keyboard again: {on}");
        let connected = fn_body(&hw, concat!("pub(super) fn ", "connected("));
        assert!(connected.contains(concat!("keyboard_model::hardware_", "keyboard(coalesced(), noted)")), "the reading is the model's rule: {connected}");
        assert!(!hw.contains(concat!("isInHardware", "KeyboardMode")) && !hw.contains(concat!("UITextInput", "Context")), "no private mode and no input-context hint in the reading");
        // The harness's override (the simulator's GameController reports a keyboard in soft mode
        // too) is a DEBUG build's only: its flag, its setter and its read in `connected`.
        for sig in [concat!("static FORCE_", "NONE:"), concat!("pub(super) fn force_", "none(")] {
            let at = hw.find(sig).unwrap_or_else(|| panic!("ios_hw_keyboard.rs defines {sig}"));
            assert!(hw[..at].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "{sig} is debug-only");
        }
        assert!(connected.contains(concat!("#[cfg(debug_", "assertions)]\n    if FORCE_NONE.", "load(")), "the override is read in a debug build only: {connected}");
        let ios = code_only(include_str!("ios.rs"));
        for (cmd, on) in [("kb-gc-none", "true"), ("kb-gc-real", "false")] {
            assert!(ios.contains(&format!("\"{cmd}\" => return super::ios_hw_keyboard::force_none({on}),")), "run_spike_cmd runs {cmd}");
        }
    }

    /// Phase 12.2 (design-p12 §4.1 step 3): while the debug viewport hook (the spike harness's F8,
    /// Phase 2's check) has taken the web view's flexible height away, IT owns the frame — so the
    /// keyboard handler reads the mask, and stands down, BEFORE the one place it sets the frame.
    /// Review R7: the stand-down is compiled into a DEBUG build only (a release build has no hook,
    /// and must never lose the resize and the page's event to a mask), and asks
    /// `keyboard_model::viewport_hook_owns_frame`, whose test holds the flags that matter — never an
    /// exact comparison with wry's mask, which an extra flag would have failed.
    #[test]
    fn the_keyboard_resize_stands_down_under_the_viewport_hook() {
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let set = concat!(".set", "Frame(");
        assert_eq!(kb.matches(set).count(), 1, "one frame change, in the keyboard handler");
        let body = fn_body(&kb, concat!("fn judge_and_", "apply("));
        let ask = concat!("if keyboard_model::viewport_hook_owns_", "frame(web.autoresizingMask().0) {");
        let mask = body.find(ask).expect("the handler asks viewport_hook_owns_frame of the web view's mask");
        assert!(body[..mask].trim_end().ends_with(concat!("#[cfg(debug_", "assertions)]")), "the stand-down is debug-only: {body}");
        assert_eq!(kb.matches(concat!("autoresizing", "Mask()")).count(), 1, "the mask is read once, there");
        assert!(!kb.contains(concat!("!= (UIViewAutoresizing::", "FlexibleWidth")), "no exact comparison with wry's mask");
        let at = body.find(set).expect("the handler sets the web view's frame");
        assert!(mask < at, "the mask is read before the frame is set");
        let stand_down = &body[mask..at];
        assert!(stand_down.contains(concat!("stand down: viewport ", "hook")) && stand_down.contains("return;"), "the stand-down returns before the frame change: {stand_down}");
    }

    /// Phase 12.2 (design-p12 D12.1, parity attack M4): ONLY a soft keyboard resizes the web view —
    /// the handler's `web_height` takes `keyboard_model::judge`'s soft answer, and a docked 46 pt bar
    /// (a hardware keyboard's) gives the full container, so a focus and a blur with the folio
    /// attached never resize the page.
    ///
    /// Review R14 (M12.42's docked half, at the HANDLER): every answer the resize and the payload
    /// take comes from ONE `keyboard_model::judge(kb, container_s, screen_r, hiding)` call — the
    /// screen third, so docked and soft are judged on it (`judge`'s window-above test pins the rule)
    /// — and the payload's `docked`, `overlap` and `height` are that call's, never an answer worked
    /// out beside it (`is_docked(kb, container_s)` passed every suite before this pin).
    #[test]
    fn only_a_soft_keyboard_resizes_the_web_view() {
        use crate::keyboard_model::{is_docked, is_soft, overlap, web_height, Rect};
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let body = fn_body(&kb, concat!("fn judge_and_", "apply("));
        let judge = concat!("keyboard_model::", "judge(");
        assert_eq!(kb.matches(judge).count(), 1, "one judge call in the keyboard observer");
        assert!(body.contains(concat!("let j = keyboard_model::", "judge(kb, container_s, screen_r, hiding);")), "the handler's answers are judge's, the container second, the SCREEN third, and whether it is a WillHide: {body}");
        // Review R5: the phase is the judged height's alone, so a WillHide is a hide exactly when
        // judge says nothing is left on the screen (native code and the page agree on it).
        assert!(body.contains(concat!("let phase = keyboard_model::", "phase(prev, j.height);")), "the phase from judge's height: {body}");
        assert!(body.contains(concat!("LAST_HEIGHT.with(|c| c.", "replace(j.height))")), "the last height is judge's too: {body}");
        for direct in [concat!("keyboard_model::is_", "docked("), concat!("keyboard_model::is_", "soft("), concat!("keyboard_model::", "overlap("), concat!("keyboard_model::on_", "screen(")] {
            assert!(!body.contains(direct), "the handler takes no answer beside judge's: {direct}");
        }
        let lit = concat!("KeyboardPayload ", "{");
        let at = body.find(lit).expect("the handler builds the payload");
        let payload = &body[at..at + body[at..].find('}').unwrap()];
        for field in [concat!("overlap: ", "j.overlap"), concat!("height: ", "j.height"), concat!("docked: ", "j.docked")] {
            assert!(payload.contains(field), "the payload's {field}: {payload}");
        }
        let call = concat!("keyboard_model::web_", "height(");
        assert_eq!(body.matches(call).count(), 1, "one web_height call");
        let args = &body[body.find(call).unwrap() + call.len()..];
        let args = &args[..args.find(';').unwrap()];
        assert!(args.trim_end().trim_end_matches(')').trim_end().ends_with(", j.overlap, j.soft && !held"), "web_height takes judge's overlap and soft answer (and the debug harness's hold, false in a release build): {args}");
        let screen = Rect { x: 0.0, y: 0.0, w: 1032.0, h: 1376.0 };
        let bar = Rect { x: 0.0, y: 1330.0, w: 1032.0, h: 46.0 };
        assert!(is_docked(bar, screen) && !is_soft(bar, screen));
        assert_eq!(web_height(screen.h, 0.0, overlap(bar, screen, screen), is_soft(bar, screen)), screen.h, "a 46 pt bar: the full container");
    }

    /// Phase 12.2 (design-p12 D12.1, platform attack B1): the web view's ROOT scroll view is locked
    /// at every page load — `attach` (iOS only) sets `scrollEnabled = NO` — and nothing in the crate
    /// ever turns it back on, so WebKit's UI-side reveal and the root pan never move the page.
    #[test]
    fn the_root_scroll_view_never_scrolls_on_ios() {
        let kb = code_only(include_str!("ios_keyboard.rs"));
        let attach = fn_body(&kb, concat!("pub(super) fn ", "attach<"));
        assert!(attach.contains(concat!("root.setScroll", "Enabled(false);")), "attach locks the root scroll view: {attach}");
        assert!(attach.contains(concat!("msg_send![&**web, ", "scrollView]")), "the WKWebView's own root scroll view");
        let module = include_str!("mod.rs");
        assert!(module.contains(concat!("#[cfg(target_os = \"ios\")]\nmod ", "ios_keyboard;")), "under #[cfg(target_os = \"ios\")]");
        let on = concat!("setScroll", "Enabled(true)");
        let hits: Vec<String> = crate_sources().into_iter().filter(|(_, t)| code_only(t).replace(' ', "").contains(on)).map(|(n, _)| n).collect();
        assert!(hits.is_empty(), "nothing turns a scroll view's scrolling back on: {hits:?}");
        let any = concat!("setScroll", "Enabled(");
        let sites: usize = crate_sources().iter().map(|(_, t)| code_only(t).matches(any).count()).sum();
        assert_eq!(sites, 1, "one setScrollEnabled call in the crate, the lock");
    }

    /// The iOS window has no WebKit form-assistant bar (design-p12 D12.3, Phase 12.1): the ‹ › Done
    /// bar an iPhone shows above the keyboard for a focused field is switched off with tauri's own
    /// config knob (`WindowConfig::disable_input_accessory_view`, which tauri-runtime turns into an
    /// `inputAccessoryView` builder answering none, wry's `WryWebView` reading it), never a
    /// `class_addMethod` of `inputAccessoryView`; the page's keyboard toolbar is the bar instead, its
    /// Dismiss the iPhone's one way down. The desktop's config carries no such key.
    #[test]
    fn the_ios_window_disables_the_input_accessory_view() {
        let ios: serde_json::Value = serde_json::from_str(include_str!("../../tauri.ios.conf.json")).unwrap();
        assert_eq!(ios["app"]["windows"][0]["disableInputAccessoryView"], serde_json::Value::Bool(true), "tauri.ios.conf.json's window");
        assert_eq!(ios["app"]["windows"].as_array().map(|w| w.len()), Some(1), "one iOS window");
        let desk = include_str!("../../tauri.conf.json");
        let desk_json: serde_json::Value = serde_json::from_str(desk).unwrap();
        assert!(desk_json.is_object());
        for spelling in ["disableInputAccessoryView", "disable-input-accessory-view", "disable_input_accessory_view"] {
            assert!(!desk.contains(spelling), "the desktop's tauri.conf.json has no {spelling}");
        }
        let any = concat!("inputAccessory", "View");
        // A READ is allowed in exactly one place (Phase 13, design-p13 §4.6): the debug-only safe-area
        // read reports the first responder's accessory view through UIKit's typed getter — it neither
        // swizzles nor sets one. Every other mention, anywhere, still fails.
        let getter = concat!(".inputAccessory", "View()");
        let hits: Vec<String> = crate_sources().into_iter().filter(|(_, t)| code_only(t).replace(getter, "").contains(any)).map(|(n, _)| n).collect();
        assert!(hits.is_empty(), "no Rust source swizzles or sets the accessory view: {hits:?}");
        let readers: Vec<String> = crate_sources().into_iter().filter(|(_, t)| code_only(t).contains(getter)).map(|(n, _)| n).collect();
        assert!(readers.iter().all(|n| n == "platform/ios.rs"), "only ios.rs reads it: {readers:?}");
        let ios = code_only(include_str!("ios.rs"));
        let read = fn_body(&ios, concat!("fn safe_", "report("));
        assert_eq!(ios.matches(getter).count(), read.matches(getter).count(), "and only inside the debug-only safe_report");
    }
}
