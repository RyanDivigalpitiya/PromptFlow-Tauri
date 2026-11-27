//! The native key bridge's tables (mobile plan 3.1; design-p3 §3.2–§3.3): pure data, NOT
//! cfg-gated, so the Mac's `cargo test` pins what the iPad installs.
//!
//! On iPadOS some keys never reach the page as keys. An enabled key command in the main menu
//! takes its key before WebKit — in every context, editing included, unless the key is one of
//! the keyboard's own text-editing commands — so the View commands below (the hold-⌘ list and
//! the iPadOS 26 menu bar) arrive as a menu action; UIKit's edit ACTIONS (`increaseSize:` from a
//! system menu) never were keys. Native code (`platform/ios_input.rs`) turns each into ONE
//! `input://key` event carrying the key it stands for (`Payload`), and the page dispatches ONE
//! synthetic keydown where a real one would have gone (`src/lib/nativeInput.ts`), so the app's
//! own handlers run exactly as for the key.
//!
//! Principle 4: native code never sends a key whose meaning needs a trusted event or a browser
//! default (`NEVER_BRIDGED`: the clipboard, ⌘B/I/U, Enter, Tab, the arrows, the deletes, ⌘⇧N).

/// A key as the page's `KeyboardEvent` has it (`src/lib/nativeInput.ts` `NativeKey`). The letter
/// keys are LOWERCASE even with ⇧, as `src/spike/matrix.ts` and iOS's own delivery have them, so
/// a bridged and a native press look the same to every handler.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct NativeKey {
    pub key: &'static str,
    pub code: &'static str,
    pub meta: bool,
    pub shift: bool,
    pub alt: bool,
    pub ctrl: bool,
}

const fn key(key: &'static str, code: &'static str, meta: bool, shift: bool, alt: bool) -> NativeKey {
    NativeKey { key, code, meta, shift, alt, ctrl: false }
}

/// One View command: its menu entry (`title`, the `section` of the View group it sits in, the
/// key command's `input` and modifier flags) and the page key it becomes, with the matrix row it
/// stands for.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub struct MenuCommand {
    /// The `UIKeyCommand`'s `propertyList`: how `pfNativeCommand:` knows which command ran.
    pub id: &'static str,
    pub title: &'static str,
    /// 1 text size, 2 history, 3 outline, 4 focus pane — each an inline section of the group.
    pub section: u8,
    pub input: &'static str,
    pub cmd: bool,
    pub shift: bool,
    pub alt: bool,
    pub key: NativeKey,
    /// The matrix row (`src/spike/matrix.ts`) the key is — read by the tests that pin the two.
    #[cfg_attr(not(test), allow(dead_code))]
    pub matrix: &'static str,
    /// `Some(id)`: a HIDDEN key command — UIKit's `Hidden` attribute keeps it out of the hold-⌘
    /// list and the menu bar, and it still takes its key — standing for a second key of the shown
    /// command `id`, as the Mac's ⌘⇧[ / ⌘⇧] are ⌘[ / ⌘]'s (App.tsx's one `e.key === "["` branch).
    pub alias_of: Option<&'static str>,
}

/// ⌘= — the key `increaseSize:` stands for.
pub const EQUAL: NativeKey = key("=", "Equal", true, false, false);
/// ⌘− — the key `decreaseSize:` stands for.
pub const MINUS: NativeKey = key("-", "Minus", true, false, false);

/// The View commands (design-p3 §3.2's table), in the order the menu lists them and
/// `src/lib/nativeInput.ts` `MENU_SIGS` names them (pinned below): the ten the hold-⌘ list and the
/// menu bar show, and two HIDDEN aliases, ⌘⇧[ and ⌘⇧] (Back's and Forward's second keys). The
/// aliases are here because iPadOS 26's `textFormattingPreference = Removed` (`platform/ios.rs`)
/// takes ⌘⇧[ / ⌘⇧] before the page in every context, with no key command in the built menu or
/// the responder chain to show for it; a key command of our own on them wins, as the shown ones
/// do (measured in the simulator, R10: `docs/mobile/phase3/cmd-shift-brackets.md`). None is ⌘Z
/// or ⌘N (`platform::tests::the_ios_menu_routes_undo_through_the_page` reads this table too).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const MENU: &[MenuCommand] = &[
    MenuCommand { id: "text-bigger", title: "Increase Text Size", section: 1, input: "=", cmd: true, shift: false, alt: false, key: EQUAL, matrix: "window:⌘Equal", alias_of: None },
    MenuCommand { id: "text-smaller", title: "Decrease Text Size", section: 1, input: "-", cmd: true, shift: false, alt: false, key: MINUS, matrix: "window:⌘Minus", alias_of: None },
    MenuCommand { id: "text-actual", title: "Actual Text Size", section: 1, input: "0", cmd: true, shift: false, alt: false, key: key("0", "Digit0", true, false, false), matrix: "window:⌘Digit0", alias_of: None },
    MenuCommand { id: "back", title: "Back", section: 2, input: "[", cmd: true, shift: false, alt: false, key: key("[", "BracketLeft", true, false, false), matrix: "window:⌘BracketLeft", alias_of: None },
    MenuCommand { id: "forward", title: "Forward", section: 2, input: "]", cmd: true, shift: false, alt: false, key: key("]", "BracketRight", true, false, false), matrix: "window:⌘BracketRight", alias_of: None },
    MenuCommand { id: "back-shifted", title: "Back", section: 2, input: "[", cmd: true, shift: true, alt: false, key: key("[", "BracketLeft", true, true, false), matrix: "window:⌘⇧BracketLeft", alias_of: Some("back") },
    MenuCommand { id: "forward-shifted", title: "Forward", section: 2, input: "]", cmd: true, shift: true, alt: false, key: key("]", "BracketRight", true, true, false), matrix: "window:⌘⇧BracketRight", alias_of: Some("forward") },
    MenuCommand { id: "collapse", title: "Collapse", section: 3, input: "e", cmd: true, shift: false, alt: false, key: key("e", "KeyE", true, false, false), matrix: "window:⌘KeyE", alias_of: None },
    MenuCommand { id: "expand", title: "Expand", section: 3, input: "d", cmd: true, shift: false, alt: false, key: key("d", "KeyD", true, false, false), matrix: "window:⌘KeyD", alias_of: None },
    MenuCommand { id: "collapse-all", title: "Collapse All", section: 3, input: "e", cmd: true, shift: true, alt: false, key: key("e", "KeyE", true, true, false), matrix: "window:⌘⇧KeyE", alias_of: None },
    MenuCommand { id: "expand-all", title: "Expand All", section: 3, input: "d", cmd: true, shift: true, alt: false, key: key("d", "KeyD", true, true, false), matrix: "window:⌘⇧KeyD", alias_of: None },
    MenuCommand { id: "focus-pane", title: "Focus Pane", section: 4, input: "f", cmd: false, shift: true, alt: true, key: key("Ï", "KeyF", false, true, true), matrix: "window:⌥⇧KeyF", alias_of: None },
];

/// The View command named `id` (a key command's `propertyList`).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn menu_command(id: &str) -> Option<&'static MenuCommand> {
    MENU.iter().find(|c| c.id == id)
}

/// What the belt does with a UIKit edit action on the web view's class, whatever its sender
/// (R2: parity-phase2 3): text size means one thing wherever it is asked for, so it becomes the
/// key; an "Align" from anywhere — an edit menu, a menu bar, a key — does what it does on the
/// Mac's controlled editor: nothing.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionMap {
    Key(NativeKey),
    Swallow,
}

/// The belt's selectors (`platform/ios_input.rs` adds each to the web view's class).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const ACTIONS: &[(&str, ActionMap)] = &[
    ("increaseSize:", ActionMap::Key(EQUAL)),
    ("decreaseSize:", ActionMap::Key(MINUS)),
    ("alignLeft:", ActionMap::Swallow),
    ("alignRight:", ActionMap::Swallow),
    ("alignCenter:", ActionMap::Swallow),
    ("alignJustified:", ActionMap::Swallow),
];

/// What the belt does with `selector`.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn action_for(selector: &str) -> Option<ActionMap> {
    ACTIONS.iter().find(|(s, _)| *s == selector).map(|(_, a)| *a)
}

/// ⌘Z and ⇧⌘Z as the matrix has them (`window:⌘KeyZ`, `window:⌘⇧KeyZ`): what UIKit's undo
/// manager hands the page (step 3.3's `PFUndoManager`, which reads them).
#[allow(dead_code)]
pub const UNDO: NativeKey = key("z", "KeyZ", true, false, false);
#[allow(dead_code)]
pub const REDO: NativeKey = key("z", "KeyZ", true, true, false);

/// Principle 4: `(code, meta, shift, alt, ctrl)` that native code must never send — the
/// clipboard (⇧⌘C's `navigator.clipboard.writeText` needs the keydown's activation), ⌘B/I/U,
/// Enter (plain, ⌥, ⌘), Tab (plain, ⇧), the arrows, Backspace, Delete and ⌘⇧N.
#[cfg_attr(not(test), allow(dead_code))]
pub const NEVER_BRIDGED: &[(&str, bool, bool, bool, bool)] = &[
    ("KeyC", true, false, false, false),
    ("KeyX", true, false, false, false),
    ("KeyV", true, false, false, false),
    ("KeyC", true, true, false, false),
    ("KeyB", true, false, false, false),
    ("KeyI", true, false, false, false),
    ("KeyU", true, false, false, false),
    ("Enter", false, false, false, false),
    ("Enter", false, false, true, false),
    ("Enter", true, false, false, false),
    ("Tab", false, false, false, false),
    ("Tab", false, true, false, false),
    ("Backspace", false, false, false, false),
    ("Delete", false, false, false, false),
    ("ArrowUp", false, false, false, false),
    ("ArrowDown", false, false, false, false),
    ("ArrowLeft", false, false, false, false),
    ("ArrowRight", false, false, false, false),
    ("KeyN", true, true, false, false),
];

/// The page listens for these (`src/lib/api.ts` `onNativeKey` / `onNativePinch`).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const KEY_EVENT: &str = "input://key";
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const PINCH_EVENT: &str = "input://pinch";

/// What `input://key` carries: the key, and which native route sent it — `"menu"` (a View
/// command), `"action"` (the belt) or `"undo"` (UIKit's undo manager).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
#[derive(Clone, serde::Serialize)]
pub struct Payload {
    #[serde(flatten)]
    pub key: NativeKey,
    pub via: &'static str,
}

/// What `input://pinch` carries: `"start"`, `"change"` (with the scale, cumulative from the
/// start) or `"end"`.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Pinch {
    pub phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<f64>,
}

/// UIKit's `UIEventTypeTransform` (`UIEvent.h`): a trackpad pinch or rotation, with indirect input
/// on (`UIApplicationSupportsIndirectInputEvents`, pinned in `lib.rs`). `platform/ios_input.rs`
/// asserts at compile time that it is `UIEventType::Transform`.
pub const TRANSFORM_EVENT: isize = 14;

/// UIKit's `UIGestureRecognizerState`s the pinch reads (`UIGestureRecognizer.h`; asserted against
/// objc2-ui-kit's at compile time in `platform/ios_input.rs`).
pub const PINCH_BEGAN: isize = 1;
pub const PINCH_CHANGED: isize = 2;
pub const PINCH_ENDED: isize = 3;
pub const PINCH_CANCELLED: isize = 4;
pub const PINCH_FAILED: isize = 5;

/// Whether the native pinch recognizer takes an event of UIKit type `event_type`
/// (`gestureRecognizer:shouldReceiveEvent:`): a TRANSFORM only. A finger's touches stay with
/// WebKit and its `gesture*` events, so a two-finger touch pinch never drives both routes at once
/// (review R3; how a finger pinch FEELS is Phase 11.4's).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn pinch_receives(event_type: isize) -> bool {
    event_type == TRANSFORM_EVENT
}

/// The `input://pinch` the recognizer sends in UIKit state `state`: Began → `start`, Changed →
/// `change` with the scale (cumulative from the start, as WebKit's `gesturechange`), Ended,
/// Cancelled or Failed → `end`, anything else (Possible) → nothing.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn pinch_phase(state: isize, scale: f64) -> Option<Pinch> {
    match state {
        PINCH_BEGAN => Some(Pinch { phase: "start", scale: None }),
        PINCH_CHANGED => Some(Pinch { phase: "change", scale: Some(scale) }),
        PINCH_ENDED | PINCH_CANCELLED | PINCH_FAILED => Some(Pinch { phase: "end", scale: None }),
        _ => None,
    }
}

/// The debug action hook's whitelist (§9.2): the only selectors `spike_send_action` will send
/// (read only by a DEBUG iOS build).
#[cfg_attr(not(all(target_os = "ios", debug_assertions)), allow(dead_code))]
pub const ACTION_HOOK: &[&str] = &[
    "increaseSize:",
    "decreaseSize:",
    "alignLeft:",
    "alignRight:",
    "alignCenter:",
    "toggleBoldface:",
    "toggleItalics:",
    "toggleUnderline:",
    "undo:",
    "redo:",
    "pfNativeCommand:",
];

/// …and the only senders it will build: none, a `UIKeyCommand`, a plain `NSObject` (the sender
/// that would crash a `pfNativeCommand:` that read `propertyList` unchecked, R2: native-ios 7),
/// or the View command `command` names.
#[cfg_attr(not(all(target_os = "ios", debug_assertions)), allow(dead_code))]
pub const ACTION_HOOK_SENDERS: &[&str] = &["nil", "key", "object", "menu"];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const MATRIX_TS: &str = include_str!("../../src/spike/matrix.ts");

    /// The row of `src/spike/matrix.ts` whose id is `id`, as its source text.
    fn matrix_row(id: &str) -> &'static str {
        let needle = format!("id: \"{id}\",");
        let at = MATRIX_TS.find(&needle).unwrap_or_else(|| panic!("matrix.ts has no row {id}"));
        let end = at + MATRIX_TS[at..].find('\n').unwrap_or(MATRIX_TS.len() - at);
        &MATRIX_TS[at..end]
    }

    fn string_field(row: &str, name: &str) -> String {
        let needle = format!(" {name}: \"");
        let at = row.find(&needle).unwrap_or_else(|| panic!("no {name} in {row}")) + needle.len();
        let mut out = String::new();
        let mut chars = row[at..].chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => out.push(chars.next().unwrap()),
                '"' => return out,
                c => out.push(c),
            }
        }
        panic!("{name} is not closed in {row}")
    }

    fn bool_field(row: &str, name: &str) -> bool {
        let needle = format!(" {name}: ");
        let at = row.find(&needle).unwrap_or_else(|| panic!("no {name} in {row}")) + needle.len();
        if row[at..].starts_with("true") {
            true
        } else if row[at..].starts_with("false") {
            false
        } else {
            panic!("{name} is not a boolean in {row}")
        }
    }

    /// The matrix row's key, exactly as the page sees it.
    fn row_key(id: &str) -> (String, String, bool, bool, bool, bool) {
        let r = matrix_row(id);
        (string_field(r, "key"), string_field(r, "code"), bool_field(r, "meta"), bool_field(r, "shift"), bool_field(r, "alt"), bool_field(r, "ctrl"))
    }

    fn as_tuple(k: &NativeKey) -> (String, String, bool, bool, bool, bool) {
        (k.key.to_string(), k.code.to_string(), k.meta, k.shift, k.alt, k.ctrl)
    }

    /// The recorder's signature form (`src/lib/nativeInput.ts` `keySig`): ⌘⌃⌥⇧ then the code.
    fn sig(k: &NativeKey) -> String {
        format!("{}{}{}{}{}", if k.meta { "⌘" } else { "" }, if k.ctrl { "⌃" } else { "" }, if k.alt { "⌥" } else { "" }, if k.shift { "⇧" } else { "" }, k.code)
    }

    #[test]
    fn the_view_commands_are_unique_and_in_four_sections() {
        let shown: Vec<_> = MENU.iter().filter(|c| c.alias_of.is_none()).collect();
        let ids: HashSet<_> = MENU.iter().map(|c| c.id).collect();
        let titles: HashSet<_> = shown.iter().map(|c| c.title).collect();
        let inputs: HashSet<_> = MENU.iter().map(|c| (c.input, c.cmd, c.shift, c.alt)).collect();
        assert_eq!(MENU.len(), 12, "the ten shown View commands and two hidden aliases");
        assert_eq!(shown.len(), 10, "the ten the hold-⌘ list shows");
        assert_eq!(ids.len(), MENU.len(), "unique ids");
        assert_eq!(titles.len(), shown.len(), "unique titles among the shown");
        assert_eq!(inputs.len(), MENU.len(), "unique (input, flags)");
        for s in 1..=4u8 {
            assert!(MENU.iter().any(|c| c.section == s), "section {s} is not empty");
        }
        assert!(MENU.iter().all(|c| (1..=4).contains(&c.section)), "sections are 1..=4");
        // The sections run in order, so the menu lists them as the table does.
        assert!(MENU.windows(2).all(|w| w[0].section <= w[1].section));
        for c in MENU {
            // A key command's flags are the page key's modifiers, and its input the key's
            // lowercase character (the focus pane's ⌥⇧F types "Ï" on the page, not "f").
            assert_eq!((c.cmd, c.shift, c.alt, false), (c.key.meta, c.key.shift, c.key.alt, c.key.ctrl), "{}", c.id);
            assert_eq!(c.input, c.input.to_lowercase(), "{}: a lowercase input", c.id);
            assert_eq!(menu_command(c.id).map(|m| m.matrix), Some(c.matrix));
        }
        assert!(menu_command("nope").is_none());
    }

    /// R10: iPadOS takes ⌘⇧[ / ⌘⇧] before the page once text formatting is removed, so each is a
    /// HIDDEN alias of the shown command whose key it shares but for ⇧ — in that command's section,
    /// under its title, bridged as the matrix row's own key (iOS delivered "[" / "]" natively at
    /// Phase 1, 266a09e); no other command is an alias.
    #[test]
    fn the_shifted_brackets_are_hidden_aliases_of_back_and_forward() {
        let aliases: Vec<_> = MENU.iter().filter(|c| c.alias_of.is_some()).map(|c| (c.matrix, c.alias_of.unwrap())).collect();
        assert_eq!(aliases, [("window:⌘⇧BracketLeft", "back"), ("window:⌘⇧BracketRight", "forward")]);
        for c in MENU.iter().filter(|c| c.alias_of.is_some()) {
            let of = menu_command(c.alias_of.unwrap()).expect("an alias names a command");
            assert!(of.alias_of.is_none(), "{}: an alias of a shown command", c.id);
            assert_eq!((c.title, c.section, c.input, c.cmd, c.alt), (of.title, of.section, of.input, of.cmd, of.alt), "{}", c.id);
            assert!(c.shift && !of.shift, "{}: the same key with ⇧", c.id);
            assert_eq!((c.key.key, c.key.code), (of.key.key, of.key.code), "{}: the key iOS itself delivers", c.id);
        }
        // platform/ios.rs builds an alias HIDDEN — the hold-⌘ list shows the ten.
        let ios = include_str!("platform/ios.rs");
        let body = &ios[ios.find("fn view_key_command(").expect("view_key_command")..];
        let body = &body[..body.find("\n}\n").unwrap()];
        assert!(body.contains("if c.alias_of.is_some() {") && body.contains("setAttributes(UIMenuElementAttributes::Hidden)"), "{body}");
    }

    #[test]
    fn no_bridged_key_is_one_native_code_must_never_send() {
        let never: HashSet<_> = NEVER_BRIDGED.iter().copied().collect();
        assert_eq!(never.len(), NEVER_BRIDGED.len());
        let bridged = MENU
            .iter()
            .map(|c| c.key)
            .chain(ACTIONS.iter().filter_map(|(_, a)| match a {
                ActionMap::Key(k) => Some(*k),
                ActionMap::Swallow => None,
            }))
            .chain([UNDO, REDO]);
        for k in bridged {
            assert!(!never.contains(&(k.code, k.meta, k.shift, k.alt, k.ctrl)), "{} is never bridged (principle 4)", sig(&k));
        }
    }

    /// Each View command's matrix row exists and IS its page key — key, code and modifiers —
    /// which is what makes the lowercase `e` / `d` of ⌘⇧E / ⌘⇧D mandatory.
    #[test]
    fn every_view_command_is_its_matrix_row() {
        for c in MENU {
            assert!(MATRIX_TS.contains(&format!("id: \"{}\"", c.matrix)), "{}", c.matrix);
            assert_eq!(as_tuple(&c.key), row_key(c.matrix), "{} is {}", c.id, c.matrix);
        }
    }

    #[test]
    fn the_belt_maps_text_size_to_its_keys_and_swallows_every_align() {
        assert_eq!(ACTIONS.len(), 6);
        assert_eq!(action_for("increaseSize:"), Some(ActionMap::Key(EQUAL)));
        assert_eq!(action_for("decreaseSize:"), Some(ActionMap::Key(MINUS)));
        assert_eq!(as_tuple(&EQUAL), row_key("window:⌘Equal"));
        assert_eq!(as_tuple(&MINUS), row_key("window:⌘Minus"));
        let aligns: Vec<_> = ACTIONS.iter().filter(|(s, _)| s.starts_with("align")).collect();
        assert_eq!(aligns.len(), 4);
        for (s, a) in aligns {
            assert_eq!(*a, ActionMap::Swallow, "{s} is swallowed from every sender (R2: parity-phase2 3)");
        }
        assert_eq!(action_for("toggleBoldface:"), None);
        assert_eq!(as_tuple(&UNDO), row_key("window:⌘KeyZ"));
        assert_eq!(as_tuple(&REDO), row_key("window:⌘⇧KeyZ"));
    }

    /// The payload's wire form, verbatim — and qa sends that exact literal, so the two suites
    /// meet at the string.
    #[test]
    fn the_payload_is_the_literal_qa_sends() {
        let literal = r#"{"key":"=","code":"Equal","meta":true,"shift":false,"alt":false,"ctrl":false,"via":"menu"}"#;
        assert_eq!(serde_json::to_string(&Payload { key: EQUAL, via: "menu" }).unwrap(), literal);
        assert!(include_str!("../../scripts/qa.mjs").contains(literal), "scripts/qa.mjs sends the cargo literal");
        assert!(include_str!("../../src/lib/nativeInput.test.ts").contains(literal), "nativeInput.test.ts accepts the cargo literal");
        assert_eq!(serde_json::to_string(&Pinch { phase: "change", scale: Some(1.5) }).unwrap(), r#"{"phase":"change","scale":1.5}"#);
        assert_eq!(serde_json::to_string(&Pinch { phase: "end", scale: None }).unwrap(), r#"{"phase":"end"}"#);
    }

    /// The page's `MENU_SIGS` (`src/lib/nativeInput.ts`, which the claim and vitest's `via`
    /// derivation read) are these commands' signatures, in this order; and the page listens for
    /// the two events native code emits.
    #[test]
    fn the_page_reads_the_same_table_and_events() {
        let ts = include_str!("../../src/lib/nativeInput.ts");
        let start = ts.find("export const MENU_SIGS = [").expect("nativeInput.ts declares MENU_SIGS") + "export const MENU_SIGS = [".len();
        let end = start + ts[start..].find(']').unwrap();
        let sigs: Vec<String> = ts[start..end].split(',').map(|s| s.trim().trim_matches('"').to_string()).filter(|s| !s.is_empty()).collect();
        let ours: Vec<String> = MENU.iter().map(|c| sig(&c.key)).collect();
        assert_eq!(sigs, ours, "MENU_SIGS is native_keys::MENU's signatures, in order");
        let api = include_str!("../../src/lib/api.ts");
        for ev in [KEY_EVENT, PINCH_EVENT] {
            assert!(api.contains(&format!("\"{ev}\"")), "api.ts listens for {ev}");
        }
    }

    /// R3: the native pinch takes TRANSFORM events only — never a finger's touches, presses,
    /// scrolls or hovers — and maps the recognizer's states to start / change / end exactly.
    #[test]
    fn the_native_pinch_takes_transforms_only_and_maps_its_states() {
        assert!(pinch_receives(TRANSFORM_EVENT));
        // UIEventType: Touches 0, Motion 1, RemoteControl 2, Presses 3, Scroll 10, Hover 11.
        for other in [0, 1, 2, 3, 10, 11] {
            assert!(!pinch_receives(other), "event type {other}");
        }
        assert_eq!(pinch_phase(0, 1.0), None, "Possible sends nothing");
        assert_eq!(pinch_phase(PINCH_BEGAN, 1.0), Some(Pinch { phase: "start", scale: None }));
        assert_eq!(pinch_phase(PINCH_CHANGED, 1.25), Some(Pinch { phase: "change", scale: Some(1.25) }));
        for end in [PINCH_ENDED, PINCH_CANCELLED, PINCH_FAILED] {
            assert_eq!(pinch_phase(end, 2.0), Some(Pinch { phase: "end", scale: None }), "state {end}");
        }
        assert_eq!((PINCH_BEGAN, PINCH_CHANGED, PINCH_ENDED, PINCH_CANCELLED, PINCH_FAILED), (1, 2, 3, 4, 5));
        // …and what the page's `isNativePinchPayload` accepts is what it serializes to.
        assert_eq!(serde_json::to_string(&pinch_phase(PINCH_BEGAN, 1.0).unwrap()).unwrap(), r#"{"phase":"start"}"#);
    }

    #[test]
    fn the_action_hook_sends_only_known_selectors_from_its_four_senders() {
        let others = ["toggleBoldface:", "toggleItalics:", "toggleUnderline:", "undo:", "redo:", "pfNativeCommand:"];
        for a in ACTION_HOOK {
            assert!(action_for(a).is_some() || others.contains(a), "{a} is a belt action or one of the others named");
        }
        for o in others {
            assert!(ACTION_HOOK.contains(&o), "{o}");
        }
        assert_eq!(ACTION_HOOK_SENDERS, ["nil", "key", "object", "menu"]);
        // …and the fixtures' action steps ask for nothing else.
        let fx: serde_json::Value = serde_json::from_str(include_str!("../../src/spike/parityFixtures.json")).unwrap();
        for s in fx["actionSteps"].as_array().unwrap() {
            let (a, from) = (s["action"].as_str().unwrap(), s["sender"].as_str().unwrap());
            assert!(ACTION_HOOK.contains(&a) && ACTION_HOOK_SENDERS.contains(&from), "{s}");
            if from == "menu" {
                assert!(menu_command(s["command"].as_str().unwrap()).is_some(), "{s}");
            }
        }
    }
}
