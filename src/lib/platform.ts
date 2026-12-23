import { useSyncExternalStore } from "react";

/** The ONE place the frontend asks "which platform am I on?", "which pointer?" and "how
 * wide?" (mobile plan 2.1) — every other module asks this one, through `caps`, so there are
 * no scattered checks. `platform.test.ts` fails on any other module that reads the stamps.
 *
 * The answer is stamped by the Rust side before any page script runs: on mobile, the
 * `pf-platform` plugin's init script sets `<html data-platform="mobile" data-idiom="pad">`
 * (or `"phone"`) at document start (`src-tauri/src/platform/mobile.rs`). Nothing sets it on
 * the desktop or under `scripts/qa.mjs`'s desktop pages, so the absent attribute IS the
 * desktop, and the desktop renders exactly as it did before mobile existed. Read once: the
 * platform cannot change under a running page.
 *
 * Not the user agent: an iPad's WKWebView reports a desktop Mac UA by default.
 *
 * A phone page is laid out by its WIDTH (Phase 15, D15.2 — the iPhone Duo opens to 867 × 635 and
 * turns to 669 × 835), on two lines, each live from its own media query: the focus pane is the
 * overlay drawer below `REGULAR_MIN_WIDTH` (700, the iPad's own line) and the iPad's in-grid sidebar
 * from it (`phonePaneOverlay`); Settings and the template editor fill the page below
 * `PHONE_SHEET_MIN_WIDTH` (600) and are the iPad's popover and centred sheet from it
 * (`phoneFullSheets`). `caps.paneDrawer` and `caps.fullScreenSheets` keep meaning "this device MAY"
 * (the phone idiom); every use site asks the live answer. `PHONE_REGULAR_LAYOUT = false` restores
 * Phase 13's every-width phone layout (an iPhone compact at any width, its pane a drawer, its sheets
 * full-screen) in one line (D15.11).
 *
 * Pure rules (`widthClassFor`, `dockFor`, `pressKind`, `isPhantomPress`, and finger mode's
 * `fingerSeed`, `fingerClearAllowed`, `fingerSeen` / `fingerGone` / `sweepFingers`) live here beside
 * the stamps and load in node, so vitest pins them without a DOM. `data-finger` (Phase 11.1) is
 * one of the stamps: no other module reads or writes it — they ask `fingerMode()`. */

export type Platform = "desktop" | "mobile";
export type Idiom = "desktop" | "pad" | "phone";
export type WidthClass = "compact" | "regular";
export type PointerKind = "mouse" | "touch" | "pen";

const root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null;

/** `<html data-platform>`, read once. */
export const platform: Platform = root?.dataset.platform === "mobile" ? "mobile" : "desktop";

/** `<html data-idiom>` on mobile — "phone" on an iPhone, "pad" otherwise (and when the stamp
 * says nothing) — and "desktop" on the desktop. */
export const idiom: Idiom =
  platform === "mobile" ? (root?.dataset.idiom === "phone" ? "phone" : "pad") : "desktop";

const mobile = platform === "mobile";

/** What this platform does — the only thing call sites ask. Each is the answer to ONE
 * question, so a later platform (or a narrower iPad mode) can flip one without the others. */
export const caps: Readonly<{
  /** ⋯ and Templates pop native NSMenus (`popup_row_menu`, `popup_templates_menu`). */
  nativeMenus: boolean;
  /** `confirmAction()` is the dialog plugin's native alert. */
  nativeConfirm: boolean;
  /** The TopBar and the template sheet's strip are `data-tauri-drag-region`s. */
  windowDrag: boolean;
  /** A solid `MOBILE_BACKGROUND`: no glass behind the window to tint. */
  solidBackground: boolean;
  /** Settings ▸ Data (export, import, auto-archive, clear completed, reveal). */
  dataSection: boolean;
  /** Settings ▸ UI Style ▸ Background dim (there is a wash to dim only over the glass). */
  backgroundDim: boolean;
  /** The focus pane's dock follows the window's width (`widthClass`), never a setting. */
  dockByWidth: boolean;
  /** The sync indicator is always there, a tap opens the sync popover, and the status is
   * primed at launch (D8.16). */
  syncPopover: boolean;
  /** An empty, unpaired store shows the pairing card in place of the outline (Phase 8.3). */
  pairingFirstRun: boolean;
  /** The spike's measuring harness (`src/spike/`) is fetched (a DEV build fetches it too). */
  spikeHarness: boolean;
  /** The spike panel carries gate 4's printed checklist (design-p12 §9, `spike/gate4.ts`): Ryan's
   * gate runs on the iPad, so a desktop dev build's panel stays as it was, and the iPhone carries
   * gate 5's in its place (`gate5Checklist`). */
  gate4Checklist: boolean;
  /** The spike panel carries gate 5a's printed checklist (design-p13 §9, `spike/gate5.ts`): gate 5
   * runs on the iPhone, in the hand. The phone only; the iPad keeps gate 4's. */
  gate5Checklist: boolean;
  /** A two-finger click on a row opens the in-app row menu. */
  contextRowMenu: boolean;
  /** The TopBar clears the iPadOS window controls by a measured inset. */
  windowChromeInsets: boolean;
  /** `100vh` is not the page's height (iOS: it is the WKWebView's frame, safe-area insets
   * included), so `--pf-vh` on `<html>` carries the page's own (`innerHeight`). */
  layoutViewportHeight: boolean;
  /** `<html data-pointer>` follows the last press's pointer kind. */
  pointerWatch: boolean;
  /** The text surfaces carry the iOS keyboard's traits — smart punctuation, autocorrect,
   * auto-capitalisation and inline predictions off (`lib/textTraits.ts`, Phase 3.2). */
  keyboardTraits: boolean;
  /** The page takes native code's `input://key` (a View command, an edit action, UIKit's undo)
   * as one synthetic keydown, and claims the View commands' trusted keys (`lib/nativeInput.ts`,
   * Phase 3.1). */
  nativeKeyBridge: boolean;
  /** The page takes native code's `input://pinch` (the trackpad pinch, which iPadOS hands no
   * `gesture*` event, Phase 3.1), and every pinch route — that one and WebKit's finger
   * `gesture*` — stands down behind a question and closes an open in-app menu, as a key does. */
  nativePinch: boolean;
  /** The two controlled editors (a row's text and the template body) claim the keyless edits
   * iPadOS sends as `beforeinput` — the edit menu's Bold / Italic / Underline, its other formats
   * and lists, WebKit's own undo, a paragraph, a dictated newline — and route each through the
   * app's own code (`lib/mobileInput.ts`, Phase 3.3). */
  editCommandClaims: boolean;
  /** ⌥⌫ / ⌃⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ do what the Mac's do — a word (`macWordRange`, AppKit's word), back
   * to the visual line's start (WebCore's `modify(…, "lineboundary")`, read back), or for ⌘⌦
   * nothing — removed as each editor's own model splice, never `execCommand("delete")`, where
   * iPadOS deletes one character or nothing (`lib/editKeys.ts`, Phase 3.3). */
  modifiedDeleteClaims: boolean;
  /** The template sheet's NAME field keeps a model history (`TextHistory`) for its ⌘Z / ⇧⌘Z
   * instead of `execCommand("undo")`: on iOS WebKit's undo is UIKit's undo manager, which the
   * page's bridge turns back into a ⌘Z — an endless loop (Phase 3.3). */
  nameFieldHistory: boolean;
  /** A finger press is the touch arena's (`lib/touchPress.ts`, Phase 11): its recognizers (the
   * long-press menu, the glyph lift, the edge swipe, the pane's handle), the compat belt, the
   * tap-region responders, the grip's touch arm, a pan cancelling an animation. */
  touchGestures: boolean;
  /** `<html data-finger>` is stamped at a finger's (or a Pencil's) pointerdown and cleared only by
   * a real trackpad event once no finger has been down for `FINGER_QUIET_MS` (Phase 11.1): hover
   * reveals nothing for a finger, an unfocused row's hidden actions are inert, and the focused
   * row shows its +, zoom and ⋯ — that last on the STATIC stamp, so the folio's too. */
  fingerMode: boolean;
  /** A finger's lift (the glyph's, a focus pane handle's) asks native code for a haptic tick
   * (`haptic_lift`, an iOS command; Phase 11, D11.14) — a page cannot vibrate. */
  hapticLift: boolean;
  /** The soft keyboard (Phase 12.2, D12.1): native code ends the web view at a docked soft
   * keyboard's top and says so on `input://keyboard` (`state/keyboard.ts`), and the page keeps the
   * caret line in view, closes the focus pane's top strip while it is up and clears a hardware
   * keyboard's docked bar (`--pf-kb-cover`). */
  keyboardAvoidance: boolean;
  /** The toolbar above the soft keyboard (Phase 12.1, `KeyboardBar.tsx`): shown only above a docked
   * soft keyboard of this app's while a field is focused, its buttons the desktop's keys dispatched
   * at that field (`TOOLBAR_KEYS`, `via: "toolbar"`), with Undo / Redo and the one Dismiss. */
  keyboardToolbar: boolean;
  /** Undo and Redo in the TopBar (Phase 12.5, D12.8): two drawn buttons first in its right group,
   * `aria-disabled` from the store's history, refused behind a question or the template sheet as
   * the iPad menu bar's Undo is, and not rendered below 420 CSS px of window width unless
   * `undoAtEveryWidth` (the phone) — `undoInTopbar`, decided in TopBar's render (Phase 13, D13.3). */
  visibleUndo: boolean;
  /** Touch multi-select (Phase 12.3, D12.9): the row menu's "Select" enters a mode
   * (`state/touchSelect.ts`) in which a finger tap on a row extends the selection (the touch arena's
   * `extend`, consumed), the selection bar acts on the block (`SelectionBar.tsx`), iPadOS's phantom
   * press and the bar's own presses never end it, and the TopBar's Undo keeps it. */
  touchSelection: boolean;
  /** A live text selection survives the editor's adoption of a change it did not make (Phase 12.4,
   * D12.11): a peer's edit or the store's undo / redo is adopted AT ONCE, as everywhere, and the
   * focused editor's NON-collapsed selection is mapped through it (`bold.ts:mapOffsetThroughEdit`,
   * the runs' one diff) and restored in its own direction, where the desktop collapses it to a
   * caret at its old start. */
  carrySelection: boolean;
  /** The TopBar and its sync popover are capped by the window's width (Phase 13, D13.2, D13.4):
   * `topbarFitScale` over what the strip's two pills need and its left inset, and `syncPopoverScale`,
   * so at a large font the strip's buttons shrink just enough that the gear stays on screen. Mobile,
   * not phone: an iPad window in Slide Over or a narrow split is as narrow as a phone. The Mac keeps
   * the font's own scale (its traffic lights fix the strip's midline). */
  topbarFitsWindow: boolean;
  /** The TopBar's Undo / Redo show at every window width (Phase 13, D13.3; `undoInTopbar`): on a
   * phone they are the only VISIBLE undo while nothing is being edited. The iPad keeps Phase 12's
   * 420 px rule. */
  undoAtEveryWidth: boolean;
  /** Settings and the template editor MAY fill the page (Phase 13, D13.5, D13.6, D13.21): each a
   * full-screen sheet in the app's own #151515, its backdrop inert (a press beside Phase 12's floating
   * bar must not close it), the template sheet's actions row fitted to the width (`tplSheetScale`).
   * The phone only: the iPad keeps its popover and centred sheet. Whether they DO is the live sheet
   * line (Phase 15, D15.2): `phoneFullSheets` / `usePhoneFullSheets`, below 600 px. */
  fullScreenSheets: boolean;
  /** The keyboard bar's New line sits in its FIRST group, after Indent (Ryan, 2026-11-30, "yes move
   * it up": it was the 10th of 12 buttons, past the bar's right edge at rest on every phone), so it is
   * in view without a scroll at every phone width at every text size (`barGroupsFor` in
   * `lib/keyboardModel.ts` says why that slot). The phone only: the iPad keeps it after Underline. */
  newlineBesideIndent: boolean;
  /** A focused field in Settings, the template sheet or the pairing card is brought back into its
   * scroller when the page changes size (Phase 13, D13.19, `useFieldFollow`): WebKit reveals a field
   * once, at a fresh focus, never again after the soft keyboard shortens the page. Mobile. */
  fieldFollow: boolean;
  /** The focus pane is a LEFT DRAWER over the outline (Phase 13, D13.23–D13.27, Ryan's 13.1): docked
   * as the sidebar at every width (`dockFor`), drawn out of the grid over the outline with a scrim,
   * so the outline keeps its whole width and its scroll place. Closed at launch whatever the window
   * persisted; closed by a tap on the scrim, a leftward swipe on it, Escape when it is topmost, a
   * member's tap (which reveals that member's current task WITHOUT focusing it) and by any focus of
   * the outline; its opening dismisses the soft keyboard (a blur, `clearFocus`, the touch selection
   * ended) and is refused while the pairing card shows in the pane's place (`state/paneDrawer.ts`).
   * The phone only: the iPad keeps Phase 2's width rule (the sidebar from 700 px, the strip below).
   * This says the device MAY draw the drawer; whether it DOES is the live pane line (Phase 15, D15.2):
   * `phonePaneOverlay` / `usePhonePaneOverlay`, below 700 px — from 700 a phone page gets the iPad's
   * in-grid sidebar. A member's focus-free reveal stays on this cap (the idiom: a phone has no
   * hardware keyboard for the caret it would raise, D15.3). */
  paneDrawer: boolean;
  /** The in-app row menu offers the touch routes to the Mac's ⌘⇧F and ⌘⇧N (Phase 13, D13.13): Pin
   * to Focus / Unpin from Focus and Add Note, after Select. The menu itself is decided natively
   * (`menus::row_menu_for` reads the node's pin and note); this answers only what the page says
   * about it — the empty focus pane's text names the menu instead of ⌘⇧F. Mobile: an iPad off its
   * folio has no key for either. */
  menuPin: boolean;
  /** A row's + and zoom prevent their MOUSEDOWN, as its ⋯ does on every platform (gate 4's G4-3):
   * the caret stays, so a finger's tap on the focused row's + or zoom reaches its click — the
   * focused row's controls show only while the row is focused, and the mousedown's focus steal
   * hid them under the finger before its mouseup — and + moves the caret into the new row with
   * the soft keyboard still up. Since 2026-12-23 the "+" placeholders too, and the TopBar's ‹ › ⌂ while
   * a row is being edited (`editLive`). The Mac's mousedown defocuses, as it always has. */
  rowActionsKeepCaret: boolean;
  /** A row's +, zoom and ⋯ sit in ONE pill (Ryan's 2026-12-19 mockup): a fill a step lighter than
   * the page, fully rounded ends, each button its icon with equal padding (the pill's two ends a
   * little more), the buttons tiling it edge to edge — so a prompt's three run along its panel's top
   * edge in one pill rather than splitting down it. It shows and goes at once with the row's hover.
   * The desktop only: mobile keeps its slots (each `disclosureWidth`, or a finger pitch apart in a
   * regular-width iPad window) and the finger cells laid over them, and takes only the new icons —
   * the pill there waits for Ryan's word. */
  rowActionsPill: boolean;
  /** The trailing actions MAY sit a finger pitch apart (gate 4's G4-3): on the iPad
   * (`data-idiom="pad"`) — and then only in a regular-width window, which `useSpacedRowActions`
   * answers. When they do, +, zoom and ⋯, and a parent's chevron before them, sit 44 pt apart
   * centre to centre (`OutlineLayout.fingerPitch`), each in a slot of its own, and a prompt's three
   * run along its panel's top edge. The slots are reserved on EVERY row, focused or not, so nothing
   * reflows at a tap; that costs every row's text column about 105 px at the default font, which a
   * compact window cannot afford (the review of G4-3: deep rows squeezed to a letter a line, ⋯ past
   * the window's edge). So a compact iPad window (a narrow Stage Manager window, a third of a Split
   * View, Slide Over) and the iPhone keep Phase 11's 14 px slots, as the Mac does — the iPhone's
   * pitch is an open question for Ryan. Finger mode's hit cells follow whichever layout is drawn. */
  spacedRowActions: boolean;
  /** The soft keyboard's OWN hide key ends the edit, as the toolbar's Dismiss does (gate 4's G4-1,
   * `state/keyboard.ts`): iPadOS leaves the field focused after it, so the page blurs it — the
   * same blur, so the defocus prune removes an abandoned empty row — when a docked soft keyboard
   * went down with a field still focused and NO hardware keyboard connected (the payload's
   * `hardware`, GameController's reading), after a grace a folio's late connect can still cancel.
   * The folio attached mid-edit gives the same hide and never ends it. On for the iPhone too
   * (deliberately, Phase 13's review): a phone keyboard has no hide key, so there it can arm only on
   * iOS's own lone hide that leaves the field focused and does not bring the keyboard back within
   * `HIDE_END_GRACE_MS` — and that edit then ends as Dismiss would, the outcome
   * docs/mobile/soft-keyboard.md §11 accepts for such hides on the iPad. Gate 5a reads any such end
   * back from the phone's `kb-end` records (docs/mobile/iphone.md). */
  hideKeyEndsEdit: boolean;
  /** G4-1's hide-key end stands aside for a DISPLAY MOVE (Phase 15, D15.6, `state/keyboard.ts`): on a
   * phone, a hide that comes within `DISPLAY_MOVE_WINDOW_MS` of the window's bounds changing (the
   * payload's `sinceResize`, measured natively) never arms the end, and an armed end is disarmed by the
   * page's WIDTH changing inside the grace — so an edit, even on a new empty row, survives the iPhone
   * Duo opening, closing or turning. The phone only: the iPad's G4-1 is gate 4's exactly. */
  displayMoveKeepsEdit: boolean;
  /** The outline keeps its place across a change of the page's width (Phase 15, D15.6,
   * `lib/outlineAnchor.ts`): with no field focused, the top visible row and its offset are recorded on
   * every scroll and put back once a width change settles — the iPhone Duo opening, closing or turning
   * rewraps the rows, and closing it lost the top row (measured, 3 of 3) — and `.outline-scroll` has
   * `overflow-anchor: none` so WebKit's own anchoring never fights it. While a field is focused it
   * stands down: G4-2's caret follow alone owns `scrollTop`. The phone only: the Mac and the iPad
   * scroll as they always have. */
  outlineAnchor: boolean;
  /** The caret follow keeps WATCHING once it has followed (gate 4's G4-2, `lib/caretFollow.ts`):
   * for `FOLLOW_SETTLE_MS` after a keyboard event, a resize of the outline's box or a field taking
   * focus (never a finger lifting: the tap's click is still to come), it measures the caret line
   * every frame and brings it back when
   * something other than the user moved it out of the box — on iOS the virtualizer applies the
   * scroll corrections it held back during a touch as one late scroll from its own last-known
   * offset, which can land just after the follow's and undo it — and the user's own hand (a press, a
   * finger landing, a wheel) ends the watch. */
  caretFollowSettles: boolean;
  /** The Project Tracker's UI (Project Tracker plan, D9, D10, D20): the row ⋯ menu's Make / Remove
   * Project, Stage and Phase (D7 — the Mac's NSMenu always has them; the in-app menu asks
   * `row_menu_spec` for them with this answer, since the store cannot tell an iPad from an iPhone),
   * the outliner's PROJECT / STAGE n / PHASE n chips, and the tracker pane and Presentation Mode. The
   * desktop and the iPad, at any width; never the iPhone, which only carries the data (D20) but for the
   * chips alone on a wide page (`trackerChipsWhenWide`). Where the pane itself shows is narrower: on the iPad only in a regular-width window
   * (D9), decided at the pane. */
  projectTracker: boolean;
  /** A stage's line carries the minus that collapses the stage, and a stage's name stays in view while its
   * lane scrolls sideways (Ryan, 2026-12-22; `StageHead` in ProjectTracker.tsx). The desktop only, his
   * words: "hold off on mobile work" — the iPad keeps the plain head, its DOM unchanged. */
  trackerStageCollapse: boolean;
  /** The outliner's PROJECT / STAGE n / PHASE n chips ALONE, on a phone page in the regular width class
   * (Ryan, 2026-12-19: the iPhone Duo unfolded and held wide, 867 px): every other phone page is too
   * narrow to spend the width, and the rest of the tracker's UI stays off the phone (D20). This says
   * the device MAY; `trackerChipsShown` (state/tracker.ts) is the live answer, and OutlineView renders
   * again when the page crosses the line. */
  trackerChipsWhenWide: boolean;
  /** The caret rule may MAKE a caret where there is none (Ryan, 2026-12-18: "the caret always lives
   * somewhere"): after a zoom, Back, Forward or Home with nothing being edited, after an abandoned empty
   * row is pruned, and when Settings, the template editor or a tracker label edit closes. The Mac only.
   * On iOS a caret is also a keyboard: made inside a tap it raises one nobody asked for, made later it is
   * drawn nowhere and types nothing (both measured, 2026-12-22). So there a caret that was there is KEPT
   * (`caretSameStep`) and none is made; a bare ↑ / ↓ brings one back everywhere (`restoreCaret`, which
   * asks no cap). The same answer for the soft keyboard and a folio: the page cannot tell which one the
   * next letter comes from. */
  caretMakes: boolean;
  /** A caret whose row stops being drawn — a collapse, a tick under Hide Completed, a divider, a delete,
   * an undo, a change from elsewhere — moves to the row the caret rule names in the SAME commit that takes
   * its row away (`keepCaretDrawn`, `caretOnDeleted`), where the Mac waits a task or 40 ms. iOS ends the
   * input session of an editor that leaves the page with no other focused in the same task: a focus made
   * even a few ms later bounces the keyboard or leaves a caret that types nothing. Mobile only; the Mac
   * keeps its waits, which let a row that comes straight back keep its caret. */
  caretSameStep: boolean;
}> = Object.freeze({
  nativeMenus: !mobile,
  nativeConfirm: !mobile,
  windowDrag: !mobile,
  solidBackground: mobile,
  dataSection: !mobile,
  backgroundDim: !mobile,
  dockByWidth: mobile,
  syncPopover: mobile,
  pairingFirstRun: mobile,
  spikeHarness: mobile,
  gate4Checklist: mobile && idiom === "pad",
  gate5Checklist: mobile && idiom === "phone",
  contextRowMenu: mobile,
  windowChromeInsets: mobile,
  layoutViewportHeight: mobile,
  pointerWatch: mobile,
  keyboardTraits: mobile,
  nativeKeyBridge: mobile,
  nativePinch: mobile,
  editCommandClaims: mobile,
  modifiedDeleteClaims: mobile,
  nameFieldHistory: mobile,
  touchGestures: mobile,
  fingerMode: mobile,
  hapticLift: mobile,
  keyboardAvoidance: mobile,
  keyboardToolbar: mobile,
  visibleUndo: mobile,
  touchSelection: mobile,
  carrySelection: mobile,
  topbarFitsWindow: mobile,
  undoAtEveryWidth: idiom === "phone",
  fullScreenSheets: idiom === "phone",
  newlineBesideIndent: idiom === "phone",
  fieldFollow: mobile,
  paneDrawer: mobile && idiom === "phone",
  menuPin: mobile,
  rowActionsKeepCaret: mobile,
  rowActionsPill: !mobile,
  spacedRowActions: mobile && idiom === "pad",
  hideKeyEndsEdit: mobile,
  displayMoveKeepsEdit: mobile && idiom === "phone",
  outlineAnchor: mobile && idiom === "phone",
  caretFollowSettles: mobile,
  projectTracker: idiom !== "phone",
  trackerStageCollapse: !mobile,
  trackerChipsWhenWide: mobile && idiom === "phone",
  caretMakes: !mobile,
  caretSameStep: mobile,
});

/** The app background on mobile: solid, no glass (Ryan's brief, 2026-11-11). The
 * desktop's is a translucent wash over the window's vibrancy instead. */
export const MOBILE_BACKGROUND = "#151515";

/** The narrowest the outline may get beside the focus-pane sidebar on the iPad and on a regular-width
 * phone page (a compact phone page's pane is a drawer over the outline, Phase 13, so it takes none of
 * the outline's width). */
export const OUTLINE_MIN = 420;

/** From this width up (CSS px) the window is "regular" and the focus pane docks as a
 * sidebar; below it, "compact", a strip on top. The default sidebar (280) plus
 * `OUTLINE_MIN`, which keeps a half-screen split of the iPad's 1600-px-class window a
 * sidebar. Tuned in the simulator (Phase 2's check, S2). A phone page's pane line too (Phase 15,
 * D15.2): below it the iPhone's overlay drawer, from it the iPad's in-grid sidebar — so the open
 * iPhone Duo held like a book (867) tiles, and turned tall (669) keeps the drawer, as Apple's own
 * `NavigationSplitView` declines to tile at 669 pt. */
export const REGULAR_MIN_WIDTH = 700;

/** Phase 15 (D15.2, D15.11): a phone page is laid out by its width — the pane by `REGULAR_MIN_WIDTH`,
 * the sheets by `PHONE_SHEET_MIN_WIDTH`. `false` restores Phase 13's every-width phone layout (13.1 /
 * Q17: the drawer "docked as the sidebar at every phone width", full-screen sheets, D13.1's "an iPhone
 * is always compact") in this one line; qa's Duo pins (section 27) flip with it. */
export const PHONE_REGULAR_LAYOUT = true;

/** From this width up (CSS px) a phone page's Settings and template editor are the iPad's popover and
 * centred sheet; below it they fill the page (Phase 15, D15.2): the iPhone Duo's outer display (382)
 * and its inner Split View keep the full-screen sheets, its inner display (669 tall, 867 wide — regular
 * × regular for UIKit in both orientations) gets the centred ones, as Apple's own sheets are there. */
export const PHONE_SHEET_MIN_WIDTH = 600;

/** The width rule, pure: regular from `REGULAR_MIN_WIDTH` up, compact below — a phone too while
 * `phoneByWidth` (`PHONE_REGULAR_LAYOUT`, Phase 15); with it off an iPhone is compact at any width. */
export function widthClassFor(width: number, idiom: Idiom, phoneByWidth: boolean = PHONE_REGULAR_LAYOUT): WidthClass {
  return classify(width >= REGULAR_MIN_WIDTH, idiom, phoneByWidth);
}

function classify(wide: boolean, idiom: Idiom, phoneByWidth: boolean = PHONE_REGULAR_LAYOUT): WidthClass {
  return wide && (idiom !== "phone" || phoneByWidth) ? "regular" : "compact";
}

/** Pure (Phase 15, D15.2): whether the focus pane is the iPhone's OVERLAY drawer — a phone page in the
 * compact width class (below `REGULAR_MIN_WIDTH`; every phone page with `phoneByWidth` off). Never
 * the iPad or the Mac. */
export function paneOverlayFor(width: number, forIdiom: Idiom, phoneByWidth: boolean = PHONE_REGULAR_LAYOUT): boolean {
  return forIdiom === "phone" && widthClassFor(width, forIdiom, phoneByWidth) === "compact";
}

/** Pure (Phase 15, D15.2): whether Settings and the template editor FILL the page — a phone page
 * narrower than `PHONE_SHEET_MIN_WIDTH` (every phone page with `phoneByWidth` off). Never the iPad or
 * the Mac. */
export function fullSheetsFor(width: number, forIdiom: Idiom, phoneByWidth: boolean = PHONE_REGULAR_LAYOUT): boolean {
  return forIdiom === "phone" && !(phoneByWidth && width >= PHONE_SHEET_MIN_WIDTH);
}

/** Where the focus pane docks for a width class: a sidebar when regular, the top strip when
 * compact (mobile; the desktop keeps its own rule in `state/windowState.ts`) — and on an iPhone the
 * sidebar in both classes (Phase 13, D13.23; Phase 15): the in-grid sidebar when regular, and when
 * compact the sidebar dock drawn as a drawer over the outline (`phonePaneOverlay`), so
 * `FocusPaneLayout` keeps its two values and a phone never shows the top strip. `forIdiom` defaults to
 * this page's idiom; the iPad's answers are Phase 2's exactly. */
export function dockFor(w: WidthClass, forIdiom: Idiom = idiom): "sidebar" | "top" {
  if (forIdiom === "phone") return "sidebar";
  return w === "regular" ? "sidebar" : "top";
}

let widthQuery: MediaQueryList | null | undefined;
function widthMedia(): MediaQueryList | null {
  if (widthQuery === undefined) {
    widthQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(`(min-width: ${REGULAR_MIN_WIDTH}px)`)
        : null;
  }
  return widthQuery;
}

/** The window's width class now — from the same media query CSS would use, so a fractional
 * width can never be "regular" here and narrow in a stylesheet. Outside a browser (vitest):
 * regular. */
export function widthClass(): WidthClass {
  const m = widthMedia();
  return classify(m ? m.matches : true, idiom);
}

const widthSubs = new Set<(w: WidthClass) => void>();
let widthWatched = false;
let widthLast: WidthClass | null = null;

/** Call `cb` whenever the width class CHANGES (a live window resize, a split view). The
 * media query is listened to only once something subscribes — on the desktop nothing does,
 * so it gets no listener. Returns the unsubscribe. */
export function onWidthClassChange(cb: (w: WidthClass) => void): () => void {
  widthSubs.add(cb);
  const m = widthMedia();
  if (m && !widthWatched) {
    widthWatched = true;
    widthLast = widthClass();
    m.addEventListener("change", () => {
      const w = widthClass();
      if (w === widthLast) return;
      widthLast = w;
      for (const sub of [...widthSubs]) sub(w);
    });
  }
  return () => {
    widthSubs.delete(cb);
  };
}

/** The width class as React state. */
export function useWidthClass(): WidthClass {
  return useSyncExternalStore(onWidthClassChange, widthClass);
}

// ---- Phase 15 (D15.2): the phone page's two lines, live ------------------------------------------

/** Whether the focus pane is the overlay drawer NOW (the pane line): a phone page in the compact width
 * class — the same media query `data-width` and the CSS read, so the drawer CSS and this answer agree
 * in every frame. False on the iPad and the Mac. Event-time: ask it inside a handler, never cache it. */
export function phonePaneOverlay(): boolean {
  return idiom === "phone" && widthClass() === "compact";
}

let sheetQuery: MediaQueryList | null | undefined;
function sheetMedia(): MediaQueryList | null {
  if (sheetQuery === undefined) {
    sheetQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(`(min-width: ${PHONE_SHEET_MIN_WIDTH}px)`)
        : null;
  }
  return sheetQuery;
}

/** Whether Settings and the template editor fill the page NOW (the sheet line): a phone page narrower
 * than `PHONE_SHEET_MIN_WIDTH`, from its own media query (the one `data-sheet-width` and the CSS
 * read). False on the iPad and the Mac; true at every phone width with `PHONE_REGULAR_LAYOUT` off.
 * Outside a browser (vitest) a phone page reads as wide. Event-time: ask it inside a handler. */
export function phoneFullSheets(): boolean {
  if (idiom !== "phone") return false;
  if (!PHONE_REGULAR_LAYOUT) return true;
  const m = sheetMedia();
  return !(m ? m.matches : true);
}

const sheetSubs = new Set<(full: boolean) => void>();
let sheetWatched = false;
let sheetLast: boolean | null = null;

/** Call `cb` whenever the sheet line is crossed (a phone page only: elsewhere the answer never
 * changes, and nothing is listened to). Returns the unsubscribe. */
export function onPhoneSheetsChange(cb: (full: boolean) => void): () => void {
  sheetSubs.add(cb);
  const m = idiom === "phone" && PHONE_REGULAR_LAYOUT ? sheetMedia() : null;
  if (m && !sheetWatched) {
    sheetWatched = true;
    sheetLast = phoneFullSheets();
    m.addEventListener("change", () => {
      const full = phoneFullSheets();
      if (full === sheetLast) return;
      sheetLast = full;
      for (const sub of [...sheetSubs]) sub(full);
    });
  }
  return () => {
    sheetSubs.delete(cb);
  };
}

const phonePaneSub = idiom === "phone" ? onWidthClassChange : () => () => {};
const phoneSheetSub = idiom === "phone" && PHONE_REGULAR_LAYOUT ? onPhoneSheetsChange : () => () => {};

/** `phonePaneOverlay` as React state: it changes only when the page crosses the pane line. The iPad
 * and the Mac subscribe to nothing (the desktop's media query stays unwatched). */
export function usePhonePaneOverlay(): boolean {
  return useSyncExternalStore(phonePaneSub, phonePaneOverlay);
}

/** `phoneFullSheets` as React state: it changes only when the page crosses the sheet line. The iPad
 * and the Mac subscribe to nothing. */
export function usePhoneFullSheets(): boolean {
  return useSyncExternalStore(phoneSheetSub, phoneFullSheets);
}

/** Pure: whether the trailing actions sit a finger pitch apart (gate 4's G4-3 and its review) —
 * only where the platform may spread them (`caps.spacedRowActions`: the iPad) AND the window is
 * regular-width (`REGULAR_MIN_WIDTH` and up, the width the focus pane docks as a sidebar from). */
export function spreadFor(capable: boolean, w: WidthClass): boolean {
  return capable && w === "regular";
}

const noWidthSub = () => () => {};
const spreadNow = () => spreadFor(true, widthClass());
const spreadNever = () => false;
const spreadAlways = () => true;

/** `spreadFor` as React state, for the outline's rows. It follows the width class, which changes
 * only when the window is resized, never at a tap, so Phase 11's rule that nothing moves under a
 * finger's tap holds. Where the platform never spreads (the desktop, the iPhone) it subscribes to
 * nothing: the desktop's media query stays unwatched. */
export function useSpacedRowActions(): boolean {
  const capable = caps.spacedRowActions;
  // The phone spreads at every width, at its own pitch (`OutlineLayout.pitch`; Ryan, 2026-12-03).
  if (idiom === "phone") return useSyncExternalStore(noWidthSub, spreadAlways);
  return useSyncExternalStore(capable ? onWidthClassChange : noWidthSub, capable ? spreadNow : spreadNever);
}

/** A press's pointer kind: "touch" and "pen" as named, anything else (a mouse, the iPad's
 * trackpad, an unknown kind) "mouse". */
export function pressKind(e: { pointerType: string }): PointerKind {
  return e.pointerType === "touch" || e.pointerType === "pen" ? e.pointerType : "mouse";
}

/** iPadOS WebKit's fake mouse press: a `pointerdown` (mouse, button 0) on `<html>` at
 * (−1, −1), measured on the device at gate 1 (attack-p2-1 M1) — 4–5 ms before a finger
 * touch that follows trackpad use, and as the only press of some two-finger clicks. A press
 * outside the page that nobody made at a place: an outside-press dismissal must not treat
 * it as one. Pure; `root` is the page's `<html>`. */
export function isPhantomPress(
  e: { target: unknown; clientX: number; clientY: number },
  docRoot: unknown = root,
): boolean {
  return docRoot != null && e.target === docRoot && e.clientX < 0 && e.clientY < 0;
}

let pointerNow: PointerKind = "mouse";
const pointerSubs = new Set<() => void>();

/** The last press's pointer kind ("mouse" on the desktop, which does not watch). */
export function lastPointerKind(): PointerKind {
  return pointerNow;
}

function onPointerKind(cb: () => void): () => void {
  pointerSubs.add(cb);
  return () => {
    pointerSubs.delete(cb);
  };
}

/** The last press's pointer kind as React state. Nothing in Phase 2 lays anything out by
 * it: the gestures keep testing each event's own `pointerType` (Phase 10). */
export function usePointerKind(): PointerKind {
  return useSyncExternalStore(onPointerKind, lastPointerKind);
}

/** A finger has been gone this long before a trackpad event may clear `data-finger` (D11.6): an
 * iPad with the folio attached reports a stray mouse event around a finger's tap. */
export const FINGER_QUIET_MS = 400;
/** A finger entry no pointer event has refreshed for this long is dropped (`sweepFingers`): a
 * press whose release never reached the window must not pin finger mode. */
export const FINGER_STALE_MS = 1000;

/** Pure: whether a page starts in finger mode — iff no hovering pointer is connected
 * (`(any-hover: none)`: no trackpad, no mouse). */
export function fingerSeed(m: { anyHoverNone: boolean }): boolean {
  return m.anyHoverNone;
}

/** Pure: whether a MOUSE event may clear `data-finger` (D11.6). Not iPadOS's phantom press; not
 * at negative coordinates (`WKMouseInteraction` reports (−1, −1) whenever its pointer touch is
 * cancelled or has exited — exactly as a finger lands after trackpad use); no finger press live;
 * and at least `FINGER_QUIET_MS` since the last finger lifted or was cancelled. `liveFingers` is
 * the count AFTER `sweepFingers`. */
export function fingerClearAllowed(e: {
  phantom: boolean;
  clientX: number;
  clientY: number;
  liveFingers: number;
  msSinceFingerEnd: number;
}): boolean {
  return !e.phantom && e.clientX >= 0 && e.clientY >= 0 && e.liveFingers === 0 && e.msSinceFingerEnd >= FINGER_QUIET_MS;
}

/** The finger book: each finger's (or pen's) pointerId → `performance.now()` at its last pointer
 * event, and when the last one ended. Pure helpers below; `installPlatformWatches` keeps one. */
export interface FingerBook {
  live: ReadonlyMap<number, number>;
  endAt: number;
}

/** Pure: a finger's pointer event at `t` (its pointerdown, or a pointermove: refreshes it). */
export function fingerSeen(b: FingerBook, id: number, t: number): FingerBook {
  const live = new Map(b.live);
  live.set(id, t);
  return { live, endAt: b.endAt };
}

/** Pure: a finger ended at `t` (its pointerup or pointercancel, or the arena's `fingerEnded`):
 * removed, and `endAt` moved to `t` — never backwards. */
export function fingerGone(b: FingerBook, id: number, t: number): FingerBook {
  if (!b.live.has(id)) return { live: b.live, endAt: Math.max(b.endAt, t) };
  const live = new Map(b.live);
  live.delete(id);
  return { live, endAt: Math.max(b.endAt, t) };
}

/** Pure: drop every entry silent for `FINGER_STALE_MS` (a press whose release was lost outside
 * the arena's hosts); each drop moves `endAt` to that entry's last event, never backwards. */
export function sweepFingers(b: FingerBook, now: number): FingerBook {
  let live: Map<number, number> | null = null;
  let endAt = b.endAt;
  for (const [id, last] of b.live) {
    if (now - last < FINGER_STALE_MS) continue;
    live ??= new Map(b.live);
    live.delete(id);
    endAt = Math.max(endAt, last);
  }
  return live ? { live, endAt } : b;
}

let fingers: FingerBook = { live: new Map(), endAt: -Infinity };
/** Bumped at every finger or pen pointerdown: a clear scheduled before it is void (D11.6). */
let fingerGen = 0;
/** The pointerId whose pointerdown set `data-finger` from absent (until its up or cancel). */
let stamper: number | null = null;
const fingerSubs = new Set<() => void>();

/** Whether `<html data-finger>` is set now (false on the desktop, which never sets it). */
export function fingerMode(): boolean {
  return root !== null && "finger" in root.dataset;
}

function onFingerMode(cb: () => void): () => void {
  fingerSubs.add(cb);
  return () => {
    fingerSubs.delete(cb);
  };
}

/** Finger mode as React state — told in a frame AFTER the attribute changes, never inside the
 * pointerdown that stamps it (a pointer handler only records: CLAUDE.md, rule 3). Nothing in
 * Phase 11 renders by it; Phase 12's bars may. */
export function useFingerMode(): boolean {
  return useSyncExternalStore(onFingerMode, fingerMode);
}

function tellFingerMode() {
  requestAnimationFrame(() => {
    for (const cb of [...fingerSubs]) cb();
  });
}

/** Whether THAT press's pointerdown set `data-finger` from absent — the first finger after
 * trackpad use, whose pointerdown was hit-tested before the finger-mode cells existed (the touch
 * arena's `claim.stamped`, D11.10). */
export function stampedBy(pointerId: number): boolean {
  return stamper === pointerId;
}

/** A finger's touch ended where its pointer events could not tell the window — the touch arena's
 * node `touchend` / `touchcancel`, which still reaches a node that has left the document (a
 * pointer event dispatched there reaches no window listener). */
export function fingerEnded(pointerId: number): void {
  fingers = fingerGone(fingers, pointerId, performance.now());
  if (stamper === pointerId) stamper = null;
}

/** A finger's touch MOVED where its pointer events may no longer reach the window — the touch
 * arena's node `touchmove`, which keeps coming after iOS's pan has taken the pointer (whose
 * pointercancel ended the finger in the book at the pan's START): the finger is still down, so the
 * book counts it live again until that touch's own end (`fingerEnded`) or the sweep (review R5: a
 * stray trackpad move mid-pan, or just after a long pan's lift, must not clear finger mode). */
export function fingerTouching(pointerId: number): void {
  fingers = fingerSeen(fingers, pointerId, performance.now());
}

let installed = false;

/** Install the mobile watches, once, from `main.tsx` before the first render. On mobile:
 * `<html data-width>` follows the width class (on a phone page, the pane line: `compact` is the
 * drawer), on a phone page `<html data-sheet-width>` follows the sheet line (`compact`: the sheets fill
 * the page; Phase 15, D15.2), `<html data-pointer>` (with `caps.pointerWatch`)
 * follows the last press's pointer kind, and `<html data-finger>` (with `caps.fingerMode`) marks
 * finger mode. The desktop gets no attributes and no listeners.
 *
 * The watches keep Phase 10's rules (CLAUDE.md, *Pointer gestures*): every listener is PASSIVE —
 * none calls `preventDefault` (rule 2). Their pointerdown listener records, and writes exactly
 * ONE attribute, synchronously: `data-finger`, on `<html>` (a stable ancestor, rule 3). The two
 * pointer attributes differ in timing, and a future feature picks by what it does:
 *   - `data-pointer` is PUBLISHED — the attribute set and subscribers told — in a
 *     `requestAnimationFrame` scheduled from the same pointer's pointerup or pointercancel, so it
 *     can never move layout between a mouse's pointerdown and its compat mousedown. (A finger's
 *     compat mousedown comes AFTER its pointerup on iOS, so CSS keyed on it must still not move
 *     what a tap lands on; nothing keys layout on it.)
 *   - `data-finger` is stamped SYNCHRONOUSLY at a finger's or pen's pointerdown — before its
 *     touchstart, any claim, its compat events and the synthetic click's hit test — and cleared
 *     only in a frame after a real trackpad event (`fingerClearAllowed`). What keys on it may
 *     ONLY hide (opacity 0, a closed clip), make inert (`pointer-events: none`), recolour to rest
 *     and size invisible hit cells — never make a button, an editable or anything holding one
 *     visible: iOS's content-change observer watches from a tap's touchstart to its synthetic
 *     mousemove and takes anything actionable that becomes visible in that window for a hover,
 *     dropping the tap (design-p11 §2.2, D11.6). What a finger must SEE keys on the static
 *     `data-platform` stamp. */
export function installPlatformWatches(): void {
  if (installed || !mobile || !root || typeof window === "undefined") return;
  installed = true;
  const el = root;

  el.dataset.width = widthClass();
  onWidthClassChange((w) => {
    el.dataset.width = w;
  });
  if (idiom === "phone") {
    el.dataset.sheetWidth = phoneFullSheets() ? "compact" : "regular";
    onPhoneSheetsChange((full) => {
      el.dataset.sheetWidth = full ? "compact" : "regular";
    });
  }

  const opts: AddEventListenerOptions = { capture: true, passive: true };
  if (caps.fingerMode) installFingerWatch(el, opts);
  if (!caps.pointerWatch) return;
  // The seed, before any press: a fine pointer anywhere (the folio's trackpad) reads as a
  // mouse until a finger proves otherwise.
  pointerNow = window.matchMedia?.("(any-pointer: fine)").matches === false ? "touch" : "mouse";
  el.dataset.pointer = pointerNow;
  const pressed = new Map<number, PointerKind>();
  window.addEventListener(
    "pointerdown",
    (e) => {
      pressed.set(e.pointerId, pressKind(e));
    },
    opts,
  );
  const publish = (e: PointerEvent) => {
    const kind = pressed.get(e.pointerId);
    if (kind === undefined) return;
    pressed.delete(e.pointerId);
    requestAnimationFrame(() => {
      if (kind === pointerNow) return;
      pointerNow = kind;
      el.dataset.pointer = kind;
      for (const cb of [...pointerSubs]) cb();
    });
  };
  window.addEventListener("pointerup", publish, opts);
  window.addEventListener("pointercancel", publish, opts);
}

/** Finger mode (Phase 11.1, D11.6): the seed, the synchronous stamp at a finger's or pen's
 * pointerdown, the finger book, and the clear — a frame after a real trackpad event, only while
 * the book allows it and no finger pointerdown came in between (the generation). */
function installFingerWatch(el: HTMLElement, opts: AddEventListenerOptions) {
  const media = window.matchMedia?.("(any-hover: none)");
  if (media && fingerSeed({ anyHoverNone: media.matches })) el.dataset.finger = "";
  // A trackpad detached: finger mode. (Attaching one clears nothing — only its own events do.)
  media?.addEventListener?.("change", (e) => {
    if (!e.matches || "finger" in el.dataset) return;
    el.dataset.finger = "";
    tellFingerMode();
  });
  const isFinger = (e: PointerEvent) => {
    const k = pressKind(e);
    return k === "touch" || k === "pen";
  };
  window.addEventListener(
    "pointerdown",
    (e) => {
      const t = performance.now();
      if (!isPhantomPress(e)) fingers = sweepFingers(fingers, t);
      if (isFinger(e)) {
        fingerGen++;
        fingers = fingerSeen(fingers, e.pointerId, t);
        if (!("finger" in el.dataset)) {
          stamper = e.pointerId;
          el.dataset.finger = "";
          tellFingerMode();
        }
        return;
      }
      mouseClear(e);
    },
    opts,
  );
  window.addEventListener(
    "pointermove",
    (e) => {
      if (isFinger(e)) fingers = fingerSeen(fingers, e.pointerId, performance.now());
      else mouseClear(e);
    },
    opts,
  );
  const ended = (e: PointerEvent) => {
    if (!isFinger(e)) return;
    fingers = fingerGone(fingers, e.pointerId, performance.now());
    if (stamper === e.pointerId) stamper = null;
  };
  window.addEventListener("pointerup", ended, opts);
  window.addEventListener("pointercancel", ended, opts);

  /** A mouse pointermove or pointerdown: clear `data-finger` in the next frame, if allowed — never
   * synchronously, so a change keyed on it never lands between a mouse's pointerdown and its
   * compat mousedown — and only if no finger pressed since (the generation). */
  function mouseClear(e: PointerEvent) {
    if (!("finger" in el.dataset)) return;
    const t = performance.now();
    fingers = sweepFingers(fingers, t);
    const allowed = fingerClearAllowed({
      phantom: isPhantomPress(e),
      clientX: e.clientX,
      clientY: e.clientY,
      liveFingers: fingers.live.size,
      msSinceFingerEnd: t - fingers.endAt,
    });
    if (!allowed) return;
    const gen = fingerGen;
    requestAnimationFrame(() => {
      if (gen !== fingerGen || !("finger" in el.dataset)) return;
      delete el.dataset.finger;
      tellFingerMode();
    });
  }
}

// Module-level state — the watches' install flag, the last pointer kind, and finger mode's book,
// generation and stamper (Phase 11.1) — must never be split across HMR generations: a hot update
// would leave the window listeners writing one instance's book while `stampedBy` and the clear read
// another's. Decline hot updates, so an edit here triggers a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
