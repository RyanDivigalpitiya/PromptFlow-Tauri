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
mod keyboard_model;
pub mod menus;
mod model;
mod native_keys;
mod persist;
pub mod pairing;
mod platform;
pub mod seed;
pub mod templates;
pub mod pacer;
pub mod store;
pub mod sync;

use std::sync::Mutex;
use tauri::{AppHandle, Manager};

use commands::StoreState;
use store::Store;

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

    /// The iOS app is dark whatever the device's appearance (mobile plan 2.4). The key is in
    /// `project.yml` (the spec xcodegen writes the plist from) AND in the committed plist,
    /// which is what the build reads: `tauri ios build` did not regenerate it here (measured
    /// at Phase 2's C7 — the built app's Info.plist is the committed one), so a key in
    /// `project.yml` alone never reaches the app (attack-p2-1 m3). It sits where xcodegen
    /// would put it (keys sorted), so a regeneration leaves it in place.
    #[test]
    fn the_ios_app_is_dark() {
        let yml = include_str!("../gen/apple/project.yml");
        let plist = include_str!("../gen/apple/promptflow-tauri_iOS/Info.plist");
        assert!(yml.lines().any(|l| l.trim() == "UIUserInterfaceStyle: Dark"), "project.yml says Dark");
        let at = plist.find("<key>UIUserInterfaceStyle</key>").expect("the committed Info.plist names the style");
        assert!(plist[at..].lines().nth(1).is_some_and(|l| l.trim() == "<string>Dark</string>"), "…as Dark");
    }

    /// The iPhone's orientations: `UISupportedInterfaceOrientations` (the iPhone's key) and the iPad's
    /// `~ipad` key, as `project.yml` states them (block style, one `- ` item a line) and as the
    /// committed Info.plist does — each occurrence of the key with the items that follow it.
    fn yml_orientations(yml: &str, key: &str) -> Vec<Vec<String>> {
        let head = format!("{key}:");
        let lines: Vec<&str> = yml.lines().collect();
        let mut out = Vec::new();
        for (i, line) in lines.iter().enumerate() {
            if line.trim() != head {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            let mut items = Vec::new();
            for next in &lines[i + 1..] {
                let t = next.trim();
                if t.is_empty() || t.starts_with('#') {
                    continue;
                }
                let deeper = next.len() - next.trim_start().len() > indent;
                match t.strip_prefix("- ") {
                    Some(item) if deeper => items.push(item.trim().trim_matches('"').to_string()),
                    _ => break,
                }
            }
            out.push(items);
        }
        out
    }
    fn plist_orientations(plist: &str, key: &str) -> Vec<Vec<String>> {
        let entry = format!("<key>{key}</key>");
        let mut out = Vec::new();
        let mut rest = plist;
        while let Some(at) = rest.find(&entry) {
            rest = &rest[at + entry.len()..];
            let body = rest.trim_start();
            let items = match body.strip_prefix("<array>").and_then(|b| b.find("</array>").map(|end| &b[..end])) {
                Some(array) => array
                    .split("<string>")
                    .skip(1)
                    .map(|s| s.split("</string>").next().unwrap_or_default().trim().to_string())
                    .collect(),
                None => vec![format!("(not an array: {})", body.lines().next().unwrap_or_default())],
            };
            out.push(items);
        }
        out
    }

    /// The iPhone is PORTRAIT ONLY and the iPad keeps every orientation (Ryan, 2026-11-28; Phase 13.2,
    /// design-p13 D13.29). The iPhone's orientations come from `UISupportedInterfaceOrientations` —
    /// tauri-cli's template default was Portrait and both landscapes, never a decision — and the
    /// iPad's from its `~ipad` key, all four (iPad multitasking requires them). Upside-down stays out
    /// of the iPhone key (a Home-button SE would honour it). Stated in `project.yml` AND in the
    /// committed Info.plist, which is what the build reads and writes back (`tauri ios build` merges
    /// its overlays into it and never regenerates it from `project.yml`), so the key is pinned in
    /// both: each key named exactly once, the iPhone's exactly [Portrait], the iPad's exactly the four
    /// in their order, and neither file naming a `~iphone` key (UIKit prefers it on a phone) or
    /// `UIRequiresFullScreen`. The built app's plist is read by the phone check's `plist` group and
    /// the mask UIKit loaded by its `safe` group (`app:2`).
    #[test]
    fn the_iphone_is_portrait_only() {
        let yml = include_str!("../gen/apple/project.yml");
        let plist = include_str!("../gen/apple/promptflow-tauri_iOS/Info.plist");
        let key = concat!("UISupportedInterface", "Orientations");
        let ipad_key = format!("{key}~ipad");
        let portrait = vec!["UIInterfaceOrientationPortrait".to_string()];
        let ipad: Vec<String> = ["Portrait", "PortraitUpsideDown", "LandscapeLeft", "LandscapeRight"].iter().map(|o| format!("UIInterfaceOrientation{o}")).collect();
        assert_eq!(yml.matches(&format!("{key}:")).count(), 1, "project.yml names the iPhone key once");
        assert_eq!(yml.matches(&format!("{ipad_key}:")).count(), 1, "project.yml names the iPad key once");
        assert_eq!(yml_orientations(yml, key), vec![portrait.clone()], "project.yml: the iPhone is portrait only");
        assert_eq!(yml_orientations(yml, &ipad_key), vec![ipad.clone()], "project.yml: the iPad keeps all four, in order");
        assert_eq!(plist.matches(&format!("<key>{key}</key>")).count(), 1, "Info.plist names the iPhone key once");
        assert_eq!(plist.matches(&format!("<key>{ipad_key}</key>")).count(), 1, "Info.plist names the iPad key once");
        assert_eq!(plist_orientations(plist, key), vec![portrait], "Info.plist: the iPhone is portrait only");
        assert_eq!(plist_orientations(plist, &ipad_key), vec![ipad], "Info.plist: the iPad keeps all four, in order");
        for (name, text) in [("project.yml", yml), ("Info.plist", plist)] {
            assert!(!text.contains(&format!("{key}~iphone")), "{name} names a ~iphone orientation key, which UIKit prefers on a phone");
            assert!(!text.contains(concat!("UIRequires", "FullScreen")), "{name} names UIRequiresFullScreen");
        }
    }

    /// Nothing merged over the committed Info.plist at build time can give the iPhone its landscapes
    /// back (D13.29): tauri-cli merges `src-tauri/Info.plist`, `src-tauri/Info.ios.plist` and a
    /// `bundle.iOS.infoPlist` file over the committed plist, key by key, and writes the result back,
    /// and a generated plist (`GENERATE_INFOPLIST_FILE`) or an `INFOPLIST_KEY_` build setting would
    /// state the orientations from the pbxproj instead. So the two overlay files are absent or name
    /// neither orientation key nor `UIRequiresFullScreen`, neither config names an iOS `infoPlist`, and
    /// the pbxproj generates no plist and sets no orientation key.
    #[test]
    fn no_overlay_changes_the_orientations() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let key = concat!("UISupportedInterface", "Orientations");
        for leaf in ["Info.plist", "Info.ios.plist"] {
            let text = std::fs::read_to_string(root.join(leaf)).unwrap_or_default();
            assert!(!text.contains(key), "src-tauri/{leaf} merges an orientation key over the committed plist");
            assert!(!text.contains(concat!("UIRequires", "FullScreen")), "src-tauri/{leaf} merges UIRequiresFullScreen");
        }
        for conf in ["tauri.conf.json", "tauri.ios.conf.json"] {
            let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(root.join(conf)).unwrap()).unwrap();
            for name in ["infoPlist", "info-plist"] {
                assert!(v["bundle"]["iOS"].get(name).is_none(), "{conf} names bundle.iOS.{name}, a plist merged over the committed one");
            }
        }
        let pbx = include_str!("../gen/apple/promptflow-tauri.xcodeproj/project.pbxproj");
        assert!(!pbx.contains(&format!("INFOPLIST_KEY_{key}")), "the pbxproj sets an orientation key");
        assert!(!pbx.contains(concat!("GENERATE_INFOPLIST_FILE", " = YES")), "the pbxproj generates its plist");
    }

    /// No code widens the iPhone's orientations at runtime (D13.29). An app delegate implementing the
    /// per-window orientation method would REPLACE the plist's answer (UIKit asks the application only
    /// when its delegate has none), and so would iOS 27's scene-delegate twin; implementing either
    /// needs the selector in its colon form, which every way of writing it in Rust spells out — a
    /// `sel!`, a `#[unsafe(method(…))]`, a C string — so a CODE line naming the selector with its
    /// colon is the hit, while `spike_safe`'s typed read of the application's own mask (no colon) and
    /// its probes (assembled with `concat!`) are not. A line whose trimmed start is `//` — a comment or
    /// a doc comment — is skipped. Nor may code set tao's valid orientations, the controller's
    /// supported ones, or ask for a geometry update. And tao stays at the version whose app delegate
    /// and scene delegate were read for an orientation method (0.37.2: neither has one, and its
    /// controller answers all but upside-down on a phone, which the plist narrows). Every needle is
    /// assembled with `concat!`, so this test is not its own hit.
    #[test]
    fn nothing_widens_the_iphone_orientations() {
        let needles = [
            concat!("supportedInterface", "OrientationsForWindow:"),
            concat!("setSupportedInterface", "Orientations"),
            concat!("set_valid_", "orientations"),
            concat!("with_valid_", "orientations"),
            concat!("requestGeometry", "Update"),
        ];
        let mut hits = Vec::new();
        let mut scanned = 0;
        let mut stack = vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let p = entry.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().is_some_and(|e| e == "rs") {
                    scanned += 1;
                    for (n, line) in std::fs::read_to_string(&p).unwrap().lines().enumerate() {
                        if line.trim_start().starts_with("//") {
                            continue;
                        }
                        for needle in needles {
                            if line.contains(needle) {
                                hits.push(format!("{}:{} ({needle})", p.display(), n + 1));
                            }
                        }
                    }
                }
            }
        }
        assert!(scanned > 20, "the walk read the crate's sources ({scanned} files)");
        assert!(hits.is_empty(), "code that can widen the iPhone's orientations: {hits:?}");
        let lock = include_str!("../Cargo.lock");
        let tao: Vec<&str> = lock
            .split("[[package]]")
            .filter(|p| p.lines().any(|l| l.trim() == "name = \"tao\""))
            .filter_map(|p| p.lines().find_map(|l| l.trim().strip_prefix("version = ")))
            .collect();
        assert_eq!(
            tao,
            ["\"0.37.2\""],
            "tao moved: re-read its app delegate (platform_impl/ios/view.rs) and scene delegate (platform_impl/ios/scene.rs) for an orientation method before the bump, then move this pin"
        );
    }

    /// The iOS deployment target is 16.4 (mobile plan 2.7) — what the page's CSS already
    /// needs (`@property`, `color-mix`, container queries) — in all three places that say it.
    /// The committed `project.pbxproj` is the one the build reads (`IPHONEOS_DEPLOYMENT_TARGET`
    /// sets the binary's minos and the bundle's MinimumOSVersion; measured at Phase 2's C10:
    /// a `tauri ios build` rewrites neither it nor the plist); `project.yml` and
    /// `tauri.ios.conf.json`'s `minimumSystemVersion` are what a regeneration and a
    /// `tauri ios init` write it from (attack-p2-1 m3).
    #[test]
    fn the_ios_deployment_target_is_16_4() {
        let yml = include_str!("../gen/apple/project.yml");
        let pbx = include_str!("../gen/apple/promptflow-tauri.xcodeproj/project.pbxproj");
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.ios.conf.json")).unwrap();
        let yml_target: Vec<&str> = yml.lines().map(str::trim).filter(|l| l.starts_with("iOS: ")).collect();
        assert_eq!(yml_target, ["iOS: 16.4"], "project.yml's deploymentTarget");
        let pbx_targets: Vec<&str> = pbx.lines().map(str::trim).filter(|l| l.starts_with("IPHONEOS_DEPLOYMENT_TARGET")).collect();
        assert!(!pbx_targets.is_empty(), "the pbxproj names its deployment target");
        assert!(pbx_targets.iter().all(|l| *l == "IPHONEOS_DEPLOYMENT_TARGET = 16.4;"), "{pbx_targets:?}");
        assert_eq!(conf["bundle"]["iOS"]["minimumSystemVersion"], "16.4");
    }

    /// The iOS app is on the scene lifecycle as TN3187 counts it (Phase 13.3, design-p13 D13.16):
    /// the manifest names ONE scene configuration for the application role — "Default
    /// Configuration", delegate class `TaoSceneDelegate`, the runtime name tao 0.37.2 registers
    /// (`platform_impl/ios/scene.rs`; `nothing_widens_the_iphone_orientations` holds tao's version
    /// and says to re-read its delegates before a bump) — beside `UIApplicationSupportsMultipleScenes`
    /// false (one window, plan D5). An app built with the iOS 27 SDK whose manifest names no
    /// configuration is stopped at launch; tao answers every connection with its own delegate class
    /// whatever the plist says, so on the 26.5 SDK nothing a simulator can see depends on the entry —
    /// this text pin is its check (a misspelled class still launches; the phone check's `launch` reads
    /// the scene lines as a guard). Stated in `project.yml` AND in the committed Info.plist, which is
    /// what the build reads: each file names the manifest once and states exactly this, nothing more.
    #[test]
    fn the_ios_app_runs_on_the_scene_lifecycle() {
        let yml = include_str!("../gen/apple/project.yml");
        let plist = include_str!("../gen/apple/promptflow-tauri_iOS/Info.plist");
        let manifest = concat!("UIApplication", "SceneManifest");
        // project.yml: the manifest's block — every non-comment line deeper than its key, with its
        // depth below the key, so a second configuration, a second role or a moved key fails too.
        let lines: Vec<&str> = yml.lines().collect();
        let depth = |l: &str| l.len() - l.trim_start().len();
        let at: Vec<usize> = lines.iter().enumerate().filter(|(_, l)| l.trim() == format!("{manifest}:")).map(|(i, _)| i).collect();
        assert_eq!(at.len(), 1, "project.yml names the scene manifest once");
        let base = depth(lines[at[0]]);
        let block: Vec<(usize, &str)> = lines[at[0] + 1..]
            .iter()
            .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
            .take_while(|l| depth(l) > base)
            .map(|l| (depth(l) - base, l.trim()))
            .collect();
        assert_eq!(
            block,
            [
                (2, "UIApplicationSupportsMultipleScenes: false"),
                (2, "UISceneConfigurations:"),
                (4, "UIWindowSceneSessionRoleApplication:"),
                (6, "- UISceneConfigurationName: Default Configuration"),
                (8, "UISceneDelegateClassName: TaoSceneDelegate"),
            ],
            "project.yml's scene manifest: one application-role configuration, TaoSceneDelegate"
        );
        // The committed Info.plist: the manifest's dict, its whitespace between tags dropped, is
        // exactly this, followed by the next top-level key.
        let entry = format!("<key>{manifest}</key>");
        assert_eq!(plist.matches(&entry).count(), 1, "the committed Info.plist names the scene manifest once");
        let after = &plist[plist.find(&entry).unwrap() + entry.len()..];
        let tokens: String = after
            .split('<')
            .skip(1)
            .map(|p| match p.split_once('>') {
                Some((tag, text)) => format!("<{tag}>{}", text.trim()),
                None => format!("<{p}"),
            })
            .collect();
        let want = concat!(
            "<dict>",
            "<key>UIApplicationSupportsMultipleScenes</key><false/>",
            "<key>UISceneConfigurations</key><dict>",
            "<key>UIWindowSceneSessionRoleApplication</key><array><dict>",
            "<key>UISceneConfigurationName</key><string>Default Configuration</string>",
            "<key>UISceneDelegateClassName</key><string>TaoSceneDelegate</string>",
            "</dict></array>",
            "</dict>",
            "</dict><key>",
        );
        assert!(tokens.starts_with(want), "the committed Info.plist's scene manifest: one application-role configuration, TaoSceneDelegate — it reads {}", &tokens[..tokens.len().min(want.len() + 40)]);
    }

    /// A trackpad pinch reaches the app as ONE transform event, never two touches, only while
    /// indirect input is on: UIKit 26.5 answers YES with no key for an app linked on iOS 17 or
    /// later, but a later SDK's default — or a `false` here — would turn the pinch back into
    /// touches that the native recognizer's transform-only filter drops silently, and would
    /// change Phase 10's pointer path (R2: native-ios 10). So the key is stated, true, once in
    /// project.yml and once in the committed Info.plist (which `tauri ios build` does not
    /// regenerate).
    #[test]
    fn the_trackpad_pinch_is_a_transform_event() {
        let yml = include_str!("../gen/apple/project.yml");
        let plist = include_str!("../gen/apple/promptflow-tauri_iOS/Info.plist");
        let key = concat!("UIApplicationSupportsIndirect", "InputEvents");
        let yml_lines: Vec<&str> = yml.lines().map(str::trim).filter(|l| l.starts_with(key)).collect();
        assert_eq!(yml_lines, [format!("{key}: true").as_str()], "project.yml states the key, true");
        let entry = format!("<key>{key}</key>");
        assert_eq!(plist.matches(&entry).count(), 1, "the committed Info.plist names the key once");
        let after = &plist[plist.find(&entry).unwrap() + entry.len()..];
        assert!(after.trim_start().starts_with("<true/>"), "…and it is true");
    }

    /// Page zoom stays off on iOS (Phase 11.4): the viewport meta forbids it (`user-scalable=no`,
    /// `maximum-scale=1.0` — vitest's viewport.test pins both), and WKWebView's property that
    /// ignores the viewport's scale limits would override that from native code. So no Rust source
    /// names it — the getter or the setter, in any case (the needle is built with `concat!`, and
    /// this comment never spells it, so the test is not its own hit).
    #[test]
    fn no_page_zoom_override() {
        let needle = concat!("ignoresviewport", "scalelimits");
        let mut hits = Vec::new();
        let mut scanned = 0;
        let mut stack = vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let p = entry.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().is_some_and(|e| e == "rs") {
                    scanned += 1;
                    let text = std::fs::read_to_string(&p).unwrap().to_lowercase();
                    if text.contains(needle) {
                        hits.push(p.display().to_string());
                    }
                }
            }
        }
        assert!(scanned > 20, "the walk read the crate's sources ({scanned} files)");
        assert!(hits.is_empty(), "the page's zoom limits are overridden natively in {hits:?}");
    }

    /// The home screen shows PromptFlow's own icon (mobile plan 2.8), not the Tauri logo
    /// `tauri ios init` left: every file the app icon set's Contents.json names is
    /// byte-for-byte the one in `icons/ios` (the SwiftUI app's icon). And none carries an
    /// alpha channel — an App Store or TestFlight upload rejects an app icon with one
    /// (ITMS-90717; attack-p2-1 m4): PNG colour type 2, truecolour, and no tRNS chunk.
    #[test]
    fn the_ios_icon_is_promptflows() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let set = root.join("gen/apple/Assets.xcassets/AppIcon.appiconset");
        let contents: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(set.join("Contents.json")).unwrap()).unwrap();
        let mut names: Vec<String> = contents["images"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["filename"].as_str().map(str::to_string))
            .collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), 18, "the set names 18 files");
        for name in &names {
            let shipped = std::fs::read(set.join(name)).unwrap();
            let ours = std::fs::read(root.join("icons/ios").join(name)).unwrap();
            assert!(shipped == ours, "{name} is not PromptFlow's icon (icons/ios/{name})");
            assert_eq!(&shipped[12..16], b"IHDR", "{name} is a PNG");
            assert_eq!(shipped[25], 2, "{name} is truecolour with no alpha channel");
            assert!(!shipped.windows(4).any(|w| w == b"tRNS"), "{name} has no transparency chunk");
        }
    }

    /// No white (or black) flash before the page paints (mobile plan 2.8): the launch screen
    /// is the app's own background, #151515 in sRGB — the colour the webview and the page are
    /// (tauri.ios.conf.json's backgroundColor, lib/platform.ts's MOBILE_BACKGROUND) — never
    /// systemBackgroundColor, which a dark app shows as #000 and a light device as white.
    #[test]
    fn the_launch_screen_is_the_app_background() {
        let sb = include_str!("../gen/apple/LaunchScreen.storyboard");
        assert!(!sb.contains("systemBackgroundColor"), "no system background colour");
        let line = sb
            .lines()
            .find(|l| l.contains(r#"<color key="backgroundColor""#))
            .expect("the launch view names its background");
        assert!(line.contains(r#"customColorSpace="sRGB""#), "sRGB: {line}");
        for channel in ["red", "green", "blue"] {
            let at = line.find(&format!("{channel}=\"")).unwrap_or_else(|| panic!("{channel} in {line}")) + channel.len() + 2;
            let value: f64 = line[at..].split('"').next().unwrap().parse().unwrap();
            assert_eq!((value * 255.0).round(), 21.0, "{channel} is 0x15: {line}");
        }
        assert!(line.contains(r#"alpha="1""#), "opaque: {line}");
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.ios.conf.json")).unwrap();
        assert_eq!(conf["app"]["windows"][0]["backgroundColor"], "#151515", "the webview's");
        assert!(include_str!("../../src/lib/platform.ts").contains(r##"MOBILE_BACKGROUND = "#151515""##), "the page's");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // BEFORE tauri::Builder, which creates the config windows (and their WKWebViews)
    // before the .setup() closure runs (see `platform::before_builder`).
    platform::before_builder();

    let builder = platform::builder(
        tauri::Builder::default()
            .plugin(tauri_plugin_opener::init())
            .plugin(tauri_plugin_dialog::init()),
    );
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
            // iOS: the app's data kept out of backups, and an unpaired store's leftover
            // keychain items removed (`platform::after_store_open`).
            platform::after_store_open(&store, app_data.as_deref());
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

            // The desktop half (the auto-archive sweep, the menu bar, the sync loop, launch
            // geometry) or the mobile one (the same sync loop on its own schedule, woken by
            // its lifecycle and network path) — `platform::setup`.
            platform::setup(app, path)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::snapshot,
            commands::commit_new_node,
            commands::paste_nodes,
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
            commands::set_tracker_role,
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
            #[cfg(desktop)]
            commands::new_window,
            commands::seed_demo,
            commands::node_count,
            commands::log_msg,
            #[cfg(desktop)]
            commands::export_to_file,
            #[cfg(desktop)]
            commands::import_from_file,
            #[cfg(desktop)]
            commands::completed_units_info,
            #[cfg(desktop)]
            commands::clear_completed,
            #[cfg(desktop)]
            commands::archive_dir_path,
            commands::get_setting,
            commands::set_setting,
            #[cfg(desktop)]
            commands::popup_row_menu,
            commands::apply_prompt_template,
            commands::prompt_templates,
            commands::save_prompt_template,
            commands::delete_prompt_template,
            #[cfg(desktop)]
            commands::popup_templates_menu,
            commands::row_menu_spec,
            commands::templates_menu_spec,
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
            #[cfg(target_os = "ios")]
            platform::ios::window_chrome_insets,
            #[cfg(target_os = "ios")]
            platform::ios::haptic_lift,
            #[cfg(target_os = "ios")]
            platform::ios::read_pasteboard_text,
            #[cfg(all(target_os = "ios", debug_assertions))]
            platform::ios::spike_viewport,
            #[cfg(all(target_os = "ios", debug_assertions))]
            platform::ios::spike_send_action,
            #[cfg(all(target_os = "ios", debug_assertions))]
            platform::ios::spike_input_state,
            #[cfg(all(target_os = "ios", debug_assertions))]
            platform::ios::spike_safe,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| platform::on_run_event(app, &event));
}
