/** The soft keyboard's page-side model (Phase 12, design-p12 D12.2): pure, so vitest pins it.
 *
 * The page learns the keyboard from ONE native event, `input://keyboard` (`api.ts` `onKeyboard`,
 * `src-tauri/src/keyboard_model.rs` `KeyboardPayload`), emitted once native code has set the web
 * view's frame — never from `visualViewport` (under D12.1 the visual viewport is the whole page) or
 * from key events. `docked` is judged natively against the SCREEN (the end frame touches its bottom
 * and covers ≥ 95 % of its width), `height` is the end frame's height on screen, `overlap` how much
 * of the window's container it covers (which only sizes the resize), `local` false when the keyboard
 * belongs to another app in multitasking. */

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
  /** A process-wide counter: a payload that is not newer than the last is dropped. */
  seq: number;
}

const PHASES: readonly string[] = ["show", "change", "hide"];

/** The payload's shape, guarded: a phase of the three, finite numbers for overlap, height and
 * duration, integers for curve and seq, booleans for docked and local. */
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
    typeof p.local === "boolean"
  );
}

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
