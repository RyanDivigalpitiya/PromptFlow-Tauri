import { create } from "zustand";
import { onKeyboard } from "../lib/api";
import { caps } from "../lib/platform";
import { isKeyboardPayload, isSoft, type KeyboardPayload, type KeyboardPhase } from "../lib/keyboardModel";

/** The keyboard as this window last heard of it (Phase 12.2, design-p12 §4.2): one native event,
 * `input://keyboard`, emitted once native code has set the web view's frame (D12.1, D12.2). Mobile
 * only — `installKeyboard()` is called from `App.tsx` behind `caps.keyboardAvoidance`, so the desktop
 * never listens and this stays at rest there.
 *
 * Beside the state it writes two properties on `<html>`:
 * - `--pf-kb-dur` — the last keyboard animation's duration (ms), for whatever rides the keyboard;
 * - `--pf-kb-cover` — the overlap of a docked keyboard that is NOT soft (a hardware keyboard's bar,
 *   which D12.1 leaves unresized), else `0px`. With the root scroll view locked, WebKit can no
 *   longer pan a caret out from under such a bar, so the shell clears it (styles.css). */
export interface KeyboardState {
  /** The docked keyboard's overlap with the window, px (0 undocked, hidden, or none yet). */
  overlap: number;
  /** Its height on screen, px. */
  height: number;
  docked: boolean;
  local: boolean;
  /** Docked and at least `SOFT_KEYBOARD_MIN_PX` tall, and not hiding. */
  soft: boolean;
  /** The last payload's phase; "none" before the first. */
  phase: KeyboardPhase | "none";
  /** The last payload's animation, ms. */
  duration: number;
  /** The last payload's `seq` (0 before the first): an older or equal one is dropped. */
  seq: number;
  /** The focus pane's TOP strip opened by hand while the keyboard holds it shut (D12.7): set by a
   * TopBar focus-button tap (`openStripForKeyboard`), cleared at every hide. Never persisted. */
  stripOverride: boolean;
}

export const KEYBOARD_REST: Readonly<KeyboardState> = Object.freeze({
  overlap: 0,
  height: 0,
  docked: false,
  local: true,
  soft: false,
  phase: "none",
  duration: 0,
  seq: 0,
  stripOverride: false,
});

export const useKeyboard = create<KeyboardState>(() => ({ ...KEYBOARD_REST }));

/** Pure: the state a payload moves this window to, or null when its `seq` is not newer than the
 * last one's (a stale or repeated event). A hide is never soft. */
export function nextKeyboard(prev: Pick<KeyboardState, "seq" | "stripOverride">, p: KeyboardPayload): KeyboardState | null {
  if (p.seq <= prev.seq) return null;
  return {
    overlap: p.overlap,
    height: p.height,
    docked: p.docked,
    local: p.local,
    soft: p.phase !== "hide" && isSoft(p),
    phase: p.phase,
    duration: p.duration,
    seq: p.seq,
    stripOverride: p.phase !== "hide" && prev.stripOverride,
  };
}

/** Pure: `--pf-kb-cover`, px — a docked keyboard that is NOT soft (a hardware keyboard's bar, which
 * native code does not resize the web view for) covers its overlap; anything else covers nothing (a
 * soft keyboard has already shortened the page, a floating one covers nothing, a hide nothing). */
export function coverPx(s: Pick<KeyboardState, "docked" | "soft" | "phase" | "overlap">): number {
  return s.phase !== "hide" && s.docked && !s.soft ? Math.max(0, s.overlap) : 0;
}

/** Pure: whether the soft keyboard holds the focus pane's TOP strip shut (D12.7) — on mobile, while
 * a soft keyboard of THIS app's is up (`local`, as the toolbar's `barMayShow` has it: another app's
 * keyboard in multitasking leaves the strip alone — Phase 12 review R6), in the top dock, unless a
 * tap on the TopBar's focus button opened it for this keyboard session. `focusPaneExpanded` is never
 * touched: the shell renders `expanded && !shut`, so the strip's own drawer animation plays, and it
 * reopens when the keyboard goes down. The sidebar dock is unaffected; on the desktop (`avoid`
 * false) never. */
export function stripForcedShut(k: Pick<KeyboardState, "soft" | "local" | "stripOverride">, dock: "top" | "sidebar", avoid: boolean = caps.keyboardAvoidance): boolean {
  return avoid && k.soft && k.local !== false && dock === "top" && !k.stripOverride;
}

/** `stripForcedShut` for this window, as React state. */
export function useStripForcedShut(dock: "top" | "sidebar"): boolean {
  return useKeyboard((k) => stripForcedShut(k, dock));
}

/** The TopBar's focus button tapped while the keyboard holds the strip shut: open it for the rest of
 * this keyboard session (cleared at the next hide). */
export function openStripForKeyboard(): void {
  useKeyboard.setState({ stripOverride: true });
}

/** Listen for the keyboard (mobile: `App.tsx`, behind `caps.keyboardAvoidance`). A payload whose
 * shape is wrong or whose `seq` is not newer is dropped; otherwise the two properties are written
 * on `<html>` and then the state set, so a subscriber that reads layout reads it with the cover in
 * place. Returns the unlisten. */
export function installKeyboard(): () => void {
  const root = document.documentElement;
  const un = onKeyboard((raw) => {
    if (!isKeyboardPayload(raw)) return;
    const next = nextKeyboard(useKeyboard.getState(), raw);
    if (!next) return;
    root.style.setProperty("--pf-kb-dur", `${Math.round(next.duration)}ms`);
    root.style.setProperty("--pf-kb-cover", `${coverPx(next)}px`);
    useKeyboard.setState(next);
  });
  return () => {
    void un.then((f) => f());
  };
}

// Module-level state (the store) must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
