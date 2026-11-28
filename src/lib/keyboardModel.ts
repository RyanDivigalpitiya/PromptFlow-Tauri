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
