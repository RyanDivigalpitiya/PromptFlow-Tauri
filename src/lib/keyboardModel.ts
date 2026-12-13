/** The soft keyboard's page-side model (Phase 12, design-p12 D12.2): pure, so vitest pins it.
 *
 * The page learns the keyboard from ONE native event, `input://keyboard` (`api.ts` `onKeyboard`,
 * `src-tauri/src/keyboard_model.rs` `KeyboardPayload`), emitted once native code has set the web
 * view's frame — never from `visualViewport` (under D12.1 the visual viewport is the whole page) or
 * from key events. `docked` is judged natively against the SCREEN (the end frame touches its bottom
 * and covers ≥ 95 % of its width), `height` is the end frame's height on screen, `overlap` how much
 * of the window's container it covers (which only sizes the resize), `local` false when the keyboard
 * belongs to another app in multitasking, `hardware` whether a hardware keyboard is connected (gate
 * 4's G4-1: GameController's reading, `null` when it could not be asked). */

/** The soft keyboard's floor, in page px: a docked frame shorter than this is a hardware keyboard's
 * bar (`keyboard_model::SOFT_KEYBOARD_MIN_PX`; cargo pins this line). */
export const SOFT_KEYBOARD_MIN_PX = 120;

export type KeyboardPhase = "show" | "change" | "hide";

/** What `input://keyboard` carries. */
export interface KeyboardPayload {
  phase: KeyboardPhase;
  /** The docked keyboard's overlap with the window's container, px (0 when undocked or hidden). */
  overlap: number;
  /** The end frame's height on screen, px (0 when hidden). */
  height: number;
  /** The keyboard's animation, ms. */
  duration: number;
  /** UIKit's raw animation curve (7 for the keyboard). */
  curve: number;
  docked: boolean;
  /** False when the keyboard belongs to another app (multitasking). */
  local: boolean;
  /** Whether a HARDWARE keyboard is connected (gate 4's G4-1), as GameController has it when the
   * payload is built (`keyboard_model::hardware_keyboard`); `null` — or absent, from a build before
   * it — when it could not be asked. What tells the soft keyboard's own hide key (`false`: the page
   * ends the edit, `state/keyboard.ts`) from the folio attached mid-edit (`true`: the edit goes on).
   * Only `false` is ever acted on. */
  hardware?: boolean | null;
  /** Milliseconds since the previous payload, measured natively (gate 4's G4-1; `null` for the
   * first, absent from a build before it): the soft keyboard's own hide key posts its hide ALONE,
   * iPadOS's own hides (a Stage Manager window dragged with the keyboard up, the folio attached)
   * straight after a frame change of the same transaction. */
  since?: number | null;
  /** Milliseconds since the WINDOW's bounds last changed, measured natively where the change is seen
   * first (Phase 15, D15.6: `keyboard_model::KeyboardEmit`); absent before any change was seen, and
   * from a build before it. A turn of the open iPhone Duo posts the lone hide G4-1 would take for the
   * hide key about 1 ms after the bounds change native code sees and 49–133 ms BEFORE the page's own
   * resize, so the page can only look back — this is how far (`state/keyboard.ts`, the phone only). */
  sinceResize?: number | null;
  /** A process-wide counter: a payload that is not newer than the last is dropped. */
  seq: number;
  /** A DEBUG build's UIKit hardware-keyboard mode (private, `+[UIKeyboard isInHardwareKeyboardMode]`)
   * beside `hardware`, for the recorder; never read by the product, absent in a release build. */
  uikitHw?: boolean;
}

const PHASES: readonly string[] = ["show", "change", "hide"];

/** The payload's shape, guarded: a phase of the three, finite numbers for overlap, height and
 * duration, integers for curve and seq, booleans for docked and local; `hardware` a boolean, null or
 * absent (a build before G4-1), `since` and `sinceResize` each a finite number ≥ 0, null or absent,
 * `uikitHw` a boolean or absent. */
export function isKeyboardPayload(x: unknown): x is KeyboardPayload {
  if (typeof x !== "object" || x === null) return false;
  const p = x as Record<string, unknown>;
  const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  return (
    typeof p.phase === "string" &&
    PHASES.includes(p.phase) &&
    finite(p.overlap) &&
    finite(p.height) &&
    finite(p.duration) &&
    Number.isInteger(p.curve) &&
    Number.isInteger(p.seq) &&
    typeof p.docked === "boolean" &&
    typeof p.local === "boolean" &&
    (p.hardware === undefined || p.hardware === null || typeof p.hardware === "boolean") &&
    (p.since === undefined || p.since === null || (typeof p.since === "number" && Number.isFinite(p.since) && p.since >= 0)) &&
    (p.sinceResize === undefined || p.sinceResize === null || (typeof p.sinceResize === "number" && Number.isFinite(p.sinceResize) && p.sinceResize >= 0)) &&
    (p.uikitHw === undefined || typeof p.uikitHw === "boolean")
  );
}

/** The window event with which an armed hide of the soft keyboard ends (gate 4's G4-1,
 * `state/keyboard.ts` `installKeyboard`; the spike recorder writes it as a `kb-end` record):
 * `{seq, verdict, waited, hasFocus}` — the arming hide's `seq`, how it ended, the ms since it
 * armed, and `document.hasFocus()` then (a reading for the device re-check, never a condition). */
export const HIDE_END_EVENT = "pf:kb-hide-end";

/** How an armed hide ended: `ended` (the field blurred, as the toolbar's Dismiss does), `keyboard`
 * (a keyboard came back), `hardware` (a hardware keyboard connected, or GameController could not
 * say), `touched` (a finger touched the page: what it does decides), `moved` (focus left the field,
 * or the field the document), `hidden` (the page was hidden meanwhile), `resized` (the page's WIDTH
 * changed inside the grace — the iPhone Duo opening, closing or turning: Phase 15, D15.6, the phone
 * only). */
export type HideEndVerdict = "ended" | "keyboard" | "hardware" | "touched" | "moved" | "hidden" | "resized";

/** A SOFT keyboard: docked and at least `SOFT_KEYBOARD_MIN_PX` tall (a hardware keyboard's bar is
 * docked and shorter; a floating or split keyboard is not docked). */
export function isSoft(p: Pick<KeyboardPayload, "docked" | "height">): boolean {
  return p.docked && p.height >= SOFT_KEYBOARD_MIN_PX;
}

/** The toolbar above the soft keyboard may show (Phase 12.1, D12.2): a SOFT keyboard (docked and
 * at least `SOFT_KEYBOARD_MIN_PX` tall — a hardware keyboard's bar or a floating keyboard gets no
 * toolbar) that belongs to THIS app (`local`: another app's keyboard in multitasking never shows
 * it). Judged on the keyboard's own `height`, never its `overlap`: a window wholly above the
 * keyboard (overlap 0) still gets the bar, at its own bottom. */
export function barMayShow(p: Pick<KeyboardPayload, "docked" | "height" | "local">): boolean {
  return isSoft(p) && p.local !== false;
}

/** A CSS approximation of the keyboard's animation curve (UIKit's private curve 7), used only for
 * the toolbar's entrance riding the keyboard's top; the duration is the event's own. */
export const KB_EASE = "cubic-bezier(0.19, 0.85, 0.24, 1)";

/** The keyboard toolbar's mode — which buttons it offers (design-p12 §4.3):
 * - `outline`: the focused row's editor — the outline's actions, Undo / Redo, Dismiss;
 * - `note`: a row's note — Undo / Redo, Dismiss;
 * - `sheet`: the template sheet's body or name — Undo / Redo (their own histories), Dismiss;
 * - `field`: any other text field (the pairing field) — Dismiss only, the iPhone's only way to
 *   put the keyboard down once WebKit's ‹ › Done bar is switched off. */
export type BarMode = "outline" | "note" | "sheet" | "field";

/** What `barModeFor` reads of the focused element: its tag (lower case), its classes, whether it
 * is content-editable, and for an input its type and whether it is read-only or disabled. */
export interface FieldFacts {
  tag: string;
  classes: readonly string[];
  editable: boolean;
  type?: string | null;
  readOnly?: boolean;
}

/** The input types that take typed text (the others — a checkbox, a range, a colour — raise no
 * keyboard). */
const TEXT_INPUTS: ReadonlySet<string> = new Set(["", "text", "search", "url", "email", "password", "tel", "number"]);

/** The facts `barModeFor` needs, read off an element (`document.activeElement`); null for none. */
export function fieldFacts(el: Element | null | undefined): FieldFacts | null {
  if (!el) return null;
  const h = el as Partial<HTMLInputElement> & { isContentEditable?: boolean };
  return {
    tag: el.tagName.toLowerCase(),
    classes: [...el.classList],
    editable: h.isContentEditable === true,
    type: el.tagName === "INPUT" ? (el.getAttribute("type") ?? "").toLowerCase() : null,
    readOnly: h.readOnly === true || h.disabled === true,
  };
}

/** A keyboard toolbar button inside its scrolling group row (`data-kb-action`); Dismiss is drawn
 * after the row, in a cell of its own, and is not one of these. */
export type BarAction = "outdent" | "indent" | "moveUp" | "moveDown" | "complete" | "kind" | "bold" | "italic" | "underline" | "newline" | "undo" | "redo" | "zoom" | "paste" | "pin" | "note" | "delete";

/** The iPad's `outline` groups (Phase 12's order, New line after Underline since Phase 13's C5). */
const OUTLINE_GROUPS: readonly (readonly BarAction[])[] = [["outdent", "indent"], ["moveUp", "moveDown"], ["complete", "kind"], ["bold", "italic", "underline", "newline"], ["undo", "redo"]];

/** The iPhone's `outline` groups (`caps.newlineBesideIndent`; Ryan, 2026-11-30: "yes move it up"):
 * New line is the first group's third button, after Indent, and every other button keeps the
 * iPad's order. Why there and nowhere else: the group row shows `W − 2 − 4.25em` px at rest (the
 * capsule's 0.5em margins, its 1 px borders and 0.25em padding, Dismiss's 2.75em cell), and its
 * k-th button (from 0) in the first group ends at `0.25em + (k + 1) × 2.25em + k × 0.75em`; a divider
 * adds 0.75em + 1 px before the next group. At the bar's largest text (16 × topbarScale's cap 1.8 =
 * 28.8 px a em) on the narrowest phone (375 pt) the row shows 250.6 px: the first group's third
 * button ends at 244.8, a third button after a divider at 267.4 — so the first group's third slot
 * is the only one in view at rest on every phone at every text size that leaves Outdent and Indent
 * where they were. It belongs there: New line is ⇧Enter, a key of the line being typed, as Indent
 * (Tab) and Outdent (⇧Tab) are, and live at the caret, where B / I / U are inert until text is
 * selected. qa's 24 I39 measures it at every phone page at the default and the largest text size. */
//
// Ryan, 2026-12-04: the iPhone's rows lost their +, zoom and ⋯, so the row actions he uses live here
// (Zoom in, Pin to Focus, Add note, Delete), and B / I / U (iOS's own edit menu has them) and
// Undo / Redo (the top bar has them) are gone.
// Ryan, 2026-12-04 (later): Outdent, Indent, Zoom in and Kind lead, then the rest in their order —
// so New line is no longer the first group's third slot the paragraph above argues for.
const OUTLINE_GROUPS_PHONE: readonly (readonly BarAction[])[] = [["outdent", "indent", "zoom", "paste", "kind"], ["newline", "moveUp", "moveDown"], ["complete", "pin", "note", "delete"]];

/** Pure: the toolbar's buttons for a mode, as groups left to right (a divider between two), with
 * Dismiss after them; `newlineBesideIndent` is `caps.newlineBesideIndent` (the iPhone). */
export function barGroupsFor(mode: BarMode, newlineBesideIndent: boolean): readonly (readonly BarAction[])[] {
  if (mode === "outline") return newlineBesideIndent ? OUTLINE_GROUPS_PHONE : OUTLINE_GROUPS;
  // The iPhone's note bar has no Undo / Redo either (the top bar has them); the sheet keeps its own.
  if (mode === "note") return newlineBesideIndent ? [] : [["undo", "redo"]];
  if (mode === "sheet") return [["undo", "redo"]];
  return [];
}

/** Pure: the toolbar's mode for the focused element's facts, or null (nothing editable — no bar). */
export function barModeFor(f: FieldFacts | null): BarMode | null {
  if (!f) return null;
  const has = (c: string) => f.classes.includes(c);
  if (f.editable && has("node-editor")) return "outline";
  if (f.tag === "textarea" && has("note-textarea")) return "note";
  if (has("tpl-editor") || has("tpl-name")) return "sheet";
  if (f.tag === "input") return TEXT_INPUTS.has(f.type ?? "") && !f.readOnly ? "field" : null;
  if (f.tag === "textarea") return f.readOnly ? null : "field";
  return f.editable ? "field" : null;
}
