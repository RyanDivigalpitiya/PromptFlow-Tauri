/** One press, tracked to its end — the plumbing every pointer gesture shares (the glyph's
 * drill/toggle/reorder machine, the multi-select sweep, the focus pane's handle, the resize
 * grip). Phase 10 of the mobile plan: the MOUSE arms on `pointerdown`, and every other press
 * — a finger or a pen on the iPad, a chorded button WebKit gives no pointerdown for, a press
 * after a lost release — still reaches the same gesture through the compat `mousedown`, so
 * it behaves exactly as it always has until Phase 11 gives touch a path of its own.
 *
 * The rules (CLAUDE.md ▸ Pointer gestures), and why each one:
 *   1. Only a `pointerType === "mouse"` pointerdown arms; anything else arrives through the
 *      compat mousedown ("mouse" source here).
 *   2. NEVER `preventDefault()` a pointer event. A cancelled pointerdown silences the compat
 *      mousedown/mousemove/mouseup (measured in WebKit) — starving the window's
 *      `clearSelectionOnOutsidePress`, every React `onMouseDown`, and tauri's drag region —
 *      and a cancelled pointermove stops native text-range extension. Caret-keeping
 *      `preventDefault`s stay on `onMouseDown`.
 *   3. A pointer handler only records and installs listeners: one that detaches its own
 *      target (a re-render that unmounts it) sends the compat mouse event to a node no longer
 *      in the document, so it reaches neither the window nor React — and the default still
 *      steals focus. Class toggles on a stable ancestor are fine.
 *   4. No `setPointerCapture` for a mouse: moves and the release outside the window reach
 *      `window` anyway, and capture would pin `:hover` to the pressed element and retarget the
 *      compat events.
 *   5. A session filters by its `pointerId`, and a `pointercancel` ABORTS it: restore, never
 *      commit, never a still-click's action.
 *
 * Stateless: every press gets its own closure, so this module needs no HMR footer. */

/** Who a press belongs to: a pointer (the mouse, armed at pointerdown), or the compat
 * mouse events of a press no pointerdown armed. */
export type PressSource = { pointerId: number } | "mouse";

export interface PressHandlers {
  move(ev: MouseEvent): void;
  up(ev: MouseEvent): void;
  /** The press was taken away (pointercancel): undo whatever the press showed, commit nothing. */
  cancel(): void;
}

/** Track ONE press to its end, on `window` in the bubble phase. A pointer source listens to
 * pointermove / pointerup / pointercancel carrying ITS pointerId; a "mouse" source to
 * mousemove / mouseup (it has no cancel — a compat press ends at its mouseup, as before).
 * No button filter on the release: WebKit sends a pointerup (and a mouseup) for the FIRST
 * button released, chorded or not, which is where a gesture has always ended. `up` and
 * `cancel` remove every listener BEFORE their handler runs. Returns `end()`, which removes
 * them without calling anything and may be called any number of times. */
export function trackPress(source: PressSource, h: PressHandlers): () => void {
  const pointer = source !== "mouse";
  const mine = (ev: Event) =>
    source === "mouse" || (ev as PointerEvent).pointerId === source.pointerId;
  let live = true;
  const onMove = (ev: Event) => {
    if (live && mine(ev)) h.move(ev as MouseEvent);
  };
  const onUp = (ev: Event) => {
    if (!live || !mine(ev)) return;
    end();
    h.up(ev as MouseEvent);
  };
  const onCancel = (ev: Event) => {
    if (!live || !mine(ev)) return;
    end();
    h.cancel();
  };
  const moveType = pointer ? "pointermove" : "mousemove";
  const upType = pointer ? "pointerup" : "mouseup";
  function end() {
    if (!live) return;
    live = false;
    window.removeEventListener(moveType, onMove);
    window.removeEventListener(upType, onUp);
    if (pointer) window.removeEventListener("pointercancel", onCancel);
  }
  window.addEventListener(moveType, onMove);
  window.addEventListener(upType, onUp);
  if (pointer) window.addEventListener("pointercancel", onCancel);
  return end;
}

/** Which press a gesture's pointerdown armed, so its compat mousedown can tell "the same
 * press, already armed" from "a press no pointerdown armed" (attack-webkit M-1: deciding by
 * "is a session live" sent a press after a lost release to the STALE session). WebKit sends
 * the compat mousedown to the very node it hit-tested for the pointerdown, so the target
 * identifies the press; a mark is consumed by the first mousedown that reads it. */
export class PressMark {
  private target: EventTarget | null = null;
  /** The pointerdown armed this press. */
  set(e: { target: EventTarget | null }) {
    this.target = e.target;
  }
  /** At the compat mousedown: did THIS press's pointerdown arm the gesture? Clears the mark. */
  take(e: { target: EventTarget | null }): boolean {
    const armed = this.target !== null && this.target === e.target;
    this.target = null;
    return armed;
  }
}
