import { create } from "zustand";
import { onKeyboard } from "../lib/api";
import { caps } from "../lib/platform";
import { barModeFor, fieldFacts, HIDE_END_EVENT, isKeyboardPayload, isSoft, type HideEndVerdict, type KeyboardPayload, type KeyboardPhase } from "../lib/keyboardModel";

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

/** The toolbar's Dismiss (D12.5): a BLUR of the focused field, never Escape — the row's onBlur
 * clears focus and the controller's defocus prune removes an abandoned empty row, exactly as a
 * click-away does on the Mac. The soft keyboard's own hide key ends an edit through this same call
 * (gate 4's G4-1, `installKeyboard`). */
export function dismissField(): void {
  (document.activeElement as HTMLElement | null)?.blur();
}

// ---- Gate 4's G4-1: the soft keyboard's own hide key ends the edit, as Dismiss does ----------
//
// On the iPad the keyboard's hide key (bottom right) puts the soft keyboard down and leaves the
// field focused — no page event before it, the row still in edit with no keyboard, and an empty new
// row (made by Return) never pruned. Attaching the folio mid-edit gives the page the very same
// sequence (a soft keyboard's hide, the editor focused, nothing docked) and must NOT end the edit:
// the payload's `hardware` (GameController's reading, native `ios_hw_keyboard`) is the one thing
// that tells them apart. iPadOS also hides the soft keyboard on its own with the field kept: while a
// Stage Manager window is dragged with the keyboard up (and shows it again when the drag ends, 1–1.5
// s later), at a rotation (shown again within 40 ms), on leaving Stage Manager — each of those hides
// straight after a frame change of the same transaction, where the hide key's comes ALONE (the
// payload's `since`, measured natively: 8–24 ms against 237 ms and more in Ryan's gate 4 log — the
// hide key's own 399 ms and more; the one at 237, after an unprompted show as the app resumed, most
// likely iPadOS's, and ending that edit is harmless: Dismiss's blur, no text lost). So a
// hide ARMS the end only when a docked soft keyboard of this app's went down, alone, while a field
// kept its focus with NO hardware keyboard connected (`hideArmsEnd`), and the edit ends —
// `dismissField`, the toolbar's own blur — after `HIDE_END_GRACE_MS`, unless inside it a payload
// says a keyboard is back or a hardware keyboard connected (`hideEndDisarmedBy`: a rotation's new
// keyboard; a folio whose GameController connect arrives after UIKit's hide), a finger touched the
// page (what it does then decides: a tap on the row keeps the edit, elsewhere moves or ends it), focus
// moved, or the page was hidden (`hideEndVerdict`: a hide on the way to the background is not the
// hide key). Each armed hide ends in ONE `pf:kb-hide-end` event, `{seq, verdict, waited, hasFocus}`,
// which the spike recorder writes as a `kb-end` record, so a device re-check reads what the page did
// and why.

/** How long an armed hide waits before it ends the edit, ms: past the keyboard's own hide (383 ms on
 * the iPad), so a hardware keyboard GameController reports a little after UIKit's hide still keeps
 * the edit. */
export const HIDE_END_GRACE_MS = 600;

/** How long a hide must come after the previous keyboard payload to be the hide key's (`since`, ms):
 * iPadOS's own hides that follow a frame change do so by 8–24 ms, and every lone hide in Ryan's gate 4
 * log came 237 ms or more after the last keyboard event (the hide key's 399 ms and more). */
export const HIDE_ALONE_MS = 100;

// ---- Phase 15 (design-p15 D15.6, §2b): G4-1 across a DISPLAY MOVE, the phone only ------------
//
// On the iPhone Duo (its simulator, measure-15.1.md §2) every turn of the open phone between wide and
// tall, and every close, arms G4-1 on a lone hide that leaves the field focused — iOS moving the app's
// window, not the user's hide key — and only a keyboard frame coming back inside the grace kept the
// edit: 501–553 ms into the 600 ms grace on a turn (a 47 ms margin under load), 22–28 ms on a close.
// So, on the phone (`caps.displayMoveKeepsEdit`):
// - a hide that comes within `DISPLAY_MOVE_WINDOW_MS` of the window's bounds changing never arms the
//   end (`hideAfterMove`): the payload's `sinceResize`, measured natively, because the turn's lone hide
//   comes ~1 ms after the bounds change native code sees and 49–133 ms BEFORE the page's own resize;
// - and an armed end is disarmed (`resized`) by the page's WIDTH changing inside the grace: a close's
//   lone hide comes while the window still has the inner display's bounds, 148–157 ms before the
//   page's first resize to the outer display's width. The width, never the height: the hide key's own
//   hide gives the page its height back inside the grace.
// The iPad's rule is gate 4's exactly (both off there).

/** How long after the window's bounds change a hide is the display move's, never the hide key's (ms,
 * the phone only). The measured turn's lone hide comes 4–5 ms after the bounds change; every hide of
 * the move's own keyboard sequence within 553 ms of it on a turn (the keyboard back 501–553 ms after
 * the lone hide) and 81 ms of it on a close (the outer keyboard docked); 1500 is 2.7 times the longest
 * of those, for a device or a loaded simulator. The costs are not equal: a window too short ends an
 * edit the user did not end (an empty new row pruned), one too long only leaves the field focused if
 * the user hides the keyboard within 1.5 s of turning the phone — G4-1's world before gate 4, no text
 * lost, Dismiss a tap away. */
export const DISPLAY_MOVE_WINDOW_MS = 1500;

/** Pure: whether a payload comes within `DISPLAY_MOVE_WINDOW_MS` of the window's bounds changing
 * (`sinceResize`; none, never). */
export function hideAfterMove(p: Pick<KeyboardPayload, "sinceResize">): boolean {
  return typeof p.sinceResize === "number" && p.sinceResize < DISPLAY_MOVE_WINDOW_MS;
}

/** Pure: whether a payload arms the end of the edit — a hide of THIS app's (`local`), with NO
 * hardware keyboard connected (`hardware === false` exactly: `null`, unknown, never ends an edit),
 * ALONE (`since` at least `HIDE_ALONE_MS`: not iPadOS's own hide straight after a frame change; no
 * `since`, never), of a keyboard that was a docked SOFT one of this app's (`prev`, the state before
 * the payload; the second hide of UIKit's pair finds nothing soft and arms nothing) — and, with
 * `moves` (the phone, Phase 15), not within `DISPLAY_MOVE_WINDOW_MS` of a display move
 * (`hideAfterMove`). The caller adds the rest: a field focused, the page visible. */
export function hideArmsEnd(prev: Pick<KeyboardState, "soft" | "local">, p: Pick<KeyboardPayload, "phase" | "hardware" | "local" | "since" | "sinceResize">, moves: boolean = false): boolean {
  return (
    p.phase === "hide" &&
    p.hardware === false &&
    typeof p.since === "number" &&
    p.since >= HIDE_ALONE_MS &&
    p.local !== false &&
    prev.soft &&
    prev.local !== false &&
    !(moves && hideAfterMove(p))
  );
}

/** Pure: whether a payload that arrives while a hide is armed disarms it, and why — anything but a
 * hide is a keyboard back (`keyboard`); a hide whose reading is no longer exactly "none" is a
 * hardware keyboard connected, or no reading (`hardware`); another hide with none (UIKit's second
 * of the pair) leaves it armed (null). */
export function hideEndDisarmedBy(p: Pick<KeyboardPayload, "phase" | "hardware">): HideEndVerdict | null {
  if (p.phase !== "hide") return "keyboard";
  if (p.hardware !== false) return "hardware";
  return null;
}

/** Pure: the verdict when the grace runs out — the armed field must still be the focused one, and
 * the page visible throughout. */
export function hideEndVerdict(f: { sameField: boolean; visible: boolean; wasHidden: boolean }): HideEndVerdict {
  if (!f.sameField) return "moved";
  if (!f.visible || f.wasHidden) return "hidden";
  return "ended";
}

/** The hide key has put the keyboard away and nothing has brought it back since: the edit it left focused
 * is one he has put down, not one he is in. It outlives the finger that disarms the end above — that tap
 * is to decide what happens to the edit, and a ‹, a chevron or a bullet must then end it, as each did
 * before they kept a live caret (`editLive`, controller.ts), never keep it with no keyboard or bring the
 * keyboard back. Always false on the Mac, where `installKeyboard` never runs. */
let putDown = false;
export const keyboardPutDown = (): boolean => putDown;

/** Listen for the keyboard (mobile: `App.tsx`, behind `caps.keyboardAvoidance`). A payload whose
 * shape is wrong or whose `seq` is not newer is dropped; otherwise the two properties are written
 * on `<html>` and then the state set, so a subscriber that reads layout reads it with the cover in
 * place. With `hideEnds` (`caps.hideKeyEndsEdit`) the soft keyboard's own hide key ends the edit
 * (gate 4's G4-1, above); with `moves` too (`caps.displayMoveKeepsEdit`, the phone) a display move
 * never does (Phase 15, above). Returns the unlisten. */
export function installKeyboard(hideEnds: boolean = caps.hideKeyEndsEdit, moves: boolean = caps.displayMoveKeepsEdit): () => void {
  const root = document.documentElement;
  let armed: { field: HTMLElement; seq: number; at: number; width: number; wasHidden: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
  const report = (a: NonNullable<typeof armed>, verdict: HideEndVerdict) =>
    window.dispatchEvent(new CustomEvent(HIDE_END_EVENT, { detail: { seq: a.seq, verdict, waited: Math.round(performance.now() - a.at), hasFocus: document.hasFocus() } }));
  const disarm = (verdict: HideEndVerdict) => {
    const a = armed;
    if (!a) return;
    armed = null;
    clearTimeout(a.timer);
    report(a, verdict);
  };
  const fire = () => {
    const a = armed;
    if (!a) return;
    armed = null;
    const verdict = hideEndVerdict({ sameField: document.activeElement === a.field && a.field.isConnected, visible: document.visibilityState === "visible", wasHidden: a.wasHidden });
    if (verdict === "ended") dismissField();
    // Hidden meanwhile, the page kept the edit and its keyboard is still down; else the edit is over.
    if (verdict !== "hidden") putDown = false;
    report(a, verdict);
  };
  const onVisibility = () => {
    if (armed && document.visibilityState !== "visible") armed.wasHidden = true;
  };
  // A finger on the page inside the grace: its tap decides (the row again keeps the edit, another
  // row or the background moves or ends it), never the timer under it. `putDown` stays: it is what the
  // tap asks.
  const onTouch = (e: PointerEvent) => {
    if (armed && e.pointerType !== "mouse") disarm("touched");
  };
  // Phase 15 (the phone): the page's WIDTH changing inside the grace is a display move — a close's
  // lone hide comes before the window has moved. Its height alone changing is the keyboard's own.
  const onResize = () => {
    if (armed && Math.abs(window.innerWidth - armed.width) >= 1) {
      putDown = false;
      disarm("resized");
    }
  };
  // A field taking the focus is a new edit. (With a folio attached since, no payload need say a keyboard
  // is back.)
  const onFocusIn = () => {
    putDown = false;
  };
  if (hideEnds) {
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onTouch, true);
    if (moves) window.addEventListener("resize", onResize);
  }
  const un = onKeyboard((raw) => {
    if (!isKeyboardPayload(raw)) return;
    const prev = useKeyboard.getState();
    const next = nextKeyboard(prev, raw);
    if (!next) return;
    root.style.setProperty("--pf-kb-dur", `${Math.round(next.duration)}ms`);
    root.style.setProperty("--pf-kb-cover", `${coverPx(next)}px`);
    useKeyboard.setState(next);
    if (!hideEnds) return;
    const why = hideEndDisarmedBy(raw);
    if (why) {
      putDown = false;
      disarm(why);
    }
    if (!armed && hideArmsEnd(prev, raw, moves) && document.visibilityState === "visible") {
      const field = document.activeElement;
      if (field instanceof HTMLElement && barModeFor(fieldFacts(field)) !== null) {
        armed = { field, seq: raw.seq, at: performance.now(), width: window.innerWidth, wasHidden: false, timer: setTimeout(fire, HIDE_END_GRACE_MS) };
        putDown = true;
      }
    }
  });
  return () => {
    if (armed) clearTimeout(armed.timer);
    armed = null;
    putDown = false;
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pointerdown", onTouch, true);
    window.removeEventListener("resize", onResize);
    void un.then((f) => f());
  };
}

// Module-level state (the store) must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
