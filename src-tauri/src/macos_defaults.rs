//! WebKit text-substitution defaults for the embedded WKWebView.
//!
//! The editors deliberately leave the `spellcheck` attribute ENABLED, because in
//! WebKit that attribute gates the entire text-checking pipeline — including macOS
//! TEXT SUBSTITUTION (System Settings ▸ Keyboard ▸ Text Replacements, e.g. "->" ⇒
//! "→"). `spellcheck="false"` made `Editor::markAllMisspellingsAndBadGrammarInRanges`
//! early-return before it ever resolved which check types to run, so replacements
//! silently never fired. See the comment in `RowEditor.tsx`.
//!
//! Opening that gate un-gates the OTHER substitutions too, and they default to the
//! user's system setting (ON). Smart quotes turning `"` into `“ ”` and smart dashes
//! turning `--` into `—` inside PROMPT text is a corruption, not a nicety, so they
//! are turned off here.
//!
//! Three things are deliberately NOT registered:
//!   * `WebAutomaticTextReplacementEnabled` — absent means WebKit falls back to
//!     `[NSSpellChecker isAutomaticTextReplacementEnabled]`, i.e. the user's own
//!     System Settings choice. That inheritance IS the feature; forcing it would
//!     override a user who deliberately turned replacements off.
//!   * `WebContinuousSpellCheckingEnabled` — read with a bare `boolForKey:`, so an
//!     absent key already means NO. Writing it buys nothing: leaving the element
//!     gate open costs no red squiggles.
//!   * `WebAutomaticLinkDetectionEnabled` — same bare `boolForKey:`, absent ⇒ NO.
//!
//! THESE ARE ONLY DEFAULTS. `install_text_menus` puts the Mac's own Edit ▸ Spelling and
//! Grammar and Edit ▸ Substitutions submenus in the menu bar, wired with nil targets to the
//! standard AppKit actions, so the focused WKWebView answers them itself: it draws the
//! checkmarks, applies a toggle to every window at once (one TextChecker state per
//! process pool) and saves it in the app's own defaults domain, which outranks the
//! `registerDefaults:` values below. So everything here starts off, and turning on
//! autocorrect (or spell checking, or smart quotes) is the user's choice, kept across
//! launches.
//!
//! TIMING IS LOAD-BEARING: WebKit's `TextChecker::state()` is a Meyers singleton,
//! latched once by the `WebProcessPool` constructor and then snapshotted into each
//! web process. Tauri builds the config windows (and their WKWebViews) BEFORE it
//! invokes the `.setup()` closure, so registering there would be too late — this
//! must run before `tauri::Builder`.

use std::ffi::CStr;

use objc2::runtime::{AnyObject, Sel};
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
use objc2_foundation::{NSDictionary, NSNumber, NSString, NSUserDefaults};

/// Register the WebKit substitution defaults. Idempotent; safe to call once at
/// startup, before any webview exists.
pub fn register_text_substitution_defaults() {
    let off = NSNumber::new_bool(false);
    let value: &AnyObject = off.as_ref();

    let keys = [
        // Straight quotes must stay straight in prompt text.
        NSString::from_str("WebAutomaticQuoteSubstitutionEnabled"),
        // "--" must stay "--", not become an em dash.
        NSString::from_str("WebAutomaticDashSubstitutionEnabled"),
        // Autocorrect. Reachable only once Check Spelling While Typing is on too
        // (WebKit gates Correction behind spelling, which is off by default), but
        // WebKit's `shouldAutomaticSpellingCorrectionBeEnabled()` falls back to
        // `isAutomaticTextReplacementEnabled` — a copy-paste slip in the engine that
        // would otherwise let this ride in on the very setting we depend on. Pinned
        // off so nothing rewrites prompt text until the user turns it on in the menu.
        NSString::from_str("WebAutomaticSpellingCorrectionEnabled"),
        // Grammar. Inert while spell checking is off (it runs only "with spelling"), but
        // WebKit's own default is ON: Edit ▸ Spelling and Grammar showed it checked on a
        // fresh install, and turning spell checking on for autocorrect would have brought
        // grammar underlines nobody asked for. Off, like the rest, until chosen.
        NSString::from_str("WebGrammarCheckingEnabled"),
    ];
    let key_refs: Vec<&NSString> = keys.iter().map(|k| k.as_ref()).collect();
    let values = [value; 4];

    let dict = NSDictionary::<NSString, AnyObject>::from_slices(&key_refs, &values);
    // SAFETY: the dictionary is NSString -> NSNumber, the type registerDefaults:
    // documents. Registered defaults live in NSRegistrationDomain: process-local,
    // never written to disk, and outranked by anything the user sets themselves.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&dict) };
}

/// The Edit menu's text-checking submenus: (submenu title, [(item title, AppKit action)]).
/// Titles and order are AppKit's own (TextEdit's, Safari's); each action is a standard
/// `NSResponder` toggle that WKWebView implements and validates, so the item is checked
/// from WebKit's live state and disabled where WebKit says it does not apply (the
/// autocorrect and substitution items need the caret in an editable field, as in Safari).
///
/// Deliberately left out of the standard set: Show Spelling and Grammar and Check Document
/// Now (they act on the whole page, and ⌘: / ⌘; would join the app's own shortcuts); Smart
/// Copy/Paste (the editors handle paste themselves); Smart Links and Data Detectors (they
/// wrap text in elements the editor's run model has no place for); Show Substitutions.
pub const TEXT_MENUS: &[(&str, &[(&str, &CStr)])] = &[
    (
        "Spelling and Grammar",
        &[
            ("Check Spelling While Typing", c"toggleContinuousSpellChecking:"),
            ("Check Grammar With Spelling", c"toggleGrammarChecking:"),
            ("Correct Spelling Automatically", c"toggleAutomaticSpellingCorrection:"),
        ],
    ),
    (
        "Substitutions",
        &[
            ("Smart Quotes", c"toggleAutomaticQuoteSubstitution:"),
            ("Smart Dashes", c"toggleAutomaticDashSubstitution:"),
            ("Text Replacement", c"toggleAutomaticTextReplacement:"),
        ],
    ),
];

/// Insert `TEXT_MENUS` into the installed menu bar's Edit menu, after a separator below
/// Select All — above AppKit's own Writing Tools / AutoFill / Start Dictation / Emoji &
/// Symbols group, as in any Mac app. Call it on the main thread once `set_menu` has
/// installed the bar (in `.setup()` that call is synchronous). A missing Edit menu, or a
/// call off the main thread, adds nothing.
pub fn install_text_menus() {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let Some(bar) = NSApplication::sharedApplication(mtm).mainMenu() else { return };
    let Some(edit) = bar.itemWithTitle(&NSString::from_str("Edit")).and_then(|i| i.submenu()) else {
        return;
    };
    // Straight after Select All, where every Mac app has them. By now AppKit has already
    // appended its own group (Writing Tools, AutoFill, Start Dictation, Emoji & Symbols),
    // so an append would land below it.
    let mut at = match edit.indexOfItemWithTitle(&NSString::from_str("Select All")) {
        -1 => edit.numberOfItems(),
        i => i + 1,
    };
    let mut put = |item: &NSMenuItem| {
        edit.insertItem_atIndex(item, at);
        at += 1;
    };
    let empty = NSString::new();
    put(&NSMenuItem::separatorItem(mtm));
    for (title, items) in TEXT_MENUS {
        let title = NSString::from_str(title);
        let sub = NSMenu::initWithTitle(NSMenu::alloc(mtm), &title);
        for (label, action) in *items {
            // SAFETY: a nil-target item sends `action` up the responder chain, where only
            // a responder that implements it (the WKWebView) is offered it; AppKit
            // disables the item when none does.
            let item = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    NSMenuItem::alloc(mtm),
                    &NSString::from_str(label),
                    Some(Sel::register(action)),
                    &empty,
                )
            };
            sub.addItem(&item);
        }
        // SAFETY: a parent item with no action, only a submenu.
        let parent = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm), &title, None, &empty)
        };
        parent.setSubmenu(Some(&sub));
        put(&parent);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::runtime::AnyClass;

    /// A misspelt action is a menu item that is silently greyed out forever: AppKit finds no
    /// responder for it. So every action must be one WKWebView's instances answer.
    #[test]
    fn every_text_menu_action_is_one_wkwebview_answers() {
        // The test binary may not have WebKit loaded yet; the app always has.
        let path = c"/System/Library/Frameworks/WebKit.framework/WebKit";
        assert!(!unsafe { libc::dlopen(path.as_ptr(), libc::RTLD_LAZY) }.is_null(), "dlopen WebKit");
        let wk = AnyClass::get(c"WKWebView").expect("WKWebView class");
        for (_, items) in TEXT_MENUS {
            for (label, action) in *items {
                assert!(wk.responds_to(Sel::register(action)), "{label}: WKWebView does not answer {action:?}");
            }
        }
        // And the check itself can fail: a selector WKWebView does not have.
        assert!(!wk.responds_to(Sel::register(c"toggleAutomaticSpellingCorection:")));
    }

    /// The submenus and items are AppKit's standard titles, in AppKit's order.
    #[test]
    fn the_text_menus_are_the_standard_ones() {
        let shape: Vec<(&str, Vec<&str>)> =
            TEXT_MENUS.iter().map(|(t, items)| (*t, items.iter().map(|(l, _)| *l).collect())).collect();
        assert_eq!(
            shape,
            vec![
                (
                    "Spelling and Grammar",
                    vec!["Check Spelling While Typing", "Check Grammar With Spelling", "Correct Spelling Automatically"]
                ),
                ("Substitutions", vec!["Smart Quotes", "Smart Dashes", "Text Replacement"]),
            ]
        );
    }
}
