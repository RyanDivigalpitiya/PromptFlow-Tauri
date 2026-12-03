/** One press, tracked to its end — the plumbing every pointer gesture shares (the glyph's
 * drill/toggle/reorder machine, the multi-select sweep, the focus pane's handle, the resize
 * grip). Phase 10 of the mobile plan: the MOUSE arms on `pointerdown`, and every other press
 * — a finger or a pen on the iPad, a left press made while a middle button is already down
 * (WebKit reports it as a pointermove, `button` 0 `buttons` 5, with no pointerdown —
 * measured; a side button would set bit 8 or 16 instead, unmeasured: Playwright presses only
 * left, middle and right), a press after a lost release — still reaches the same gesture
 * through the compat `mousedown`, so it behaves exactly as it always has until Phase 11 gives
 * touch a path of its own. (A left press after a RIGHT press does get a pointerdown when the
 * right's contextmenu ran its default, which resets WebKit's chord tracking — measured in
 * headless WebKit. On the Mac nothing prevents a contextmenu, and the native menu then takes
 * the mouse events that follow. On MOBILE MenuHost prevents a row's contextmenu (it opens
 * the in-app row menu instead), so there a left press under a held right gets NO
 * pointerdown — a pointermove `button` 0 `buttons` 3 plus the compat mousedown, as with a
 * middle; measured in headless WebKit, iPadOS unmeasured — and arrives through the compat
 * arm like any other; the open row menu closes on that mousedown too.)
 *
 * Phase 11 gives a FINGER its own path (`lib/touchPress.ts`, the touch arena): a finger press the
 * arena CLAIMS (a long-press, an early swipe) arms its gesture with a touch source —
 * `{pointerId, touch: true, captureTo}` — which has no compat-mouseup backstop and is captured to a
 * host that never unmounts; a finger's TAP still arrives through the compat mousedown, as before.
 *
 * The rules (CLAUDE.md ▸ Pointer gestures), and why each one:
 *   1. Only a `pointerType === "mouse"` pointerdown arms; anything else arrives through the
 *      compat mousedown ("mouse" source here) — except a finger press the touch arena claims,
 *      which arms with a touch source at its claim.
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
 *      compat events. A touch is captured at its claim (never at a pointerdown, so a tap's compat
 *      events are never retargeted), to its `captureTo` host, inside a `try`.
 *   5. A POINTER session filters by its `pointerId`, ends when the LEFT button goes up
 *      (whichever event WebKit reports that with — see `trackPress`), and a `pointercancel`
 *      ABORTS it: restore, never commit, never a still-click's action. A compat ("mouse")
 *      session ends at its first mouseup of any button, exactly as before Phase 10.
 *
 * One live press at a time (`claimLivePress`, Phase 10's review finding 5, landed in Phase 11):
 * arming ANY gesture aborts the live session of every other first — a stale press of one gesture
 * whose release was lost no longer survives another gesture's press to commit at the next
 * release. That slot makes this module STATEFUL, so it declines HMR (the footer): a hot update
 * would split the slot across two module instances and silently stop the cross-gesture abort. */

/** Who a press belongs to: a pointer (the mouse, armed at pointerdown; or a finger the touch
 * arena claimed — `touch`, with no compat-mouseup backstop, captured to `captureTo`), or the
 * compat mouse events of a press no pointerdown armed. */
export type PressSource = { pointerId: number; touch?: true; captureTo?: Element | null } | "mouse";

export interface PressHandlers {
  move(ev: MouseEvent): void;
  up(ev: MouseEvent): void;
  /** The press was taken away (a pointercancel): undo whatever the press showed, commit
   * nothing. */
  cancel(): void;
}

/** The primary (left) button's bit in `buttons`. */
const LEFT = 1;

/** Track ONE press to its end, on `window` in the bubble phase. A pointer source listens to
 * pointermove / pointerup / pointercancel carrying ITS pointerId, plus the compat mouseup as
 * a backstop (below); a "mouse" source to mousemove / mouseup (it has no cancel — a compat
 * press ends at its first mouseup, exactly as before Phase 10).
 *
 * A pointer press ends when its LEFT button goes up. Before Phase 10 every gesture ended at
 * its first mouseup — the left's, unless another button came up first. WebKit reports the
 * left's release in more than one shape (measured in WebKit; qa section 16's chord checks
 * pin each): a pointerup when no other button is down; a POINTERMOVE (`button` 0, the left
 * bit gone from `buttons`) while any other button is still down and no contextmenu has reset
 * WebKit's chord tracking since the left's pointerdown — a middle, or a RIGHT pressed before
 * the left — and the pointerup then waits for the LAST button; and, once a right press's
 * contextmenu has run its default (see the header), a pointerup for each button, so the
 * right's release is a pointerup with the left still in `buttons`. So the press ends (`up`):
 *   - at the first pointerup of this pointer whose `buttons` lacks the left bit — whichever
 *     button it reports, so a middle's last pointerup still ends a press whose chord-release
 *     move was never seen;
 *   - at a pointermove with `button` 0 whose `buttons` lacks the left bit — the chord
 *     release. (WebKit also stamps `button` 0 on the first plain move after ANOTHER button
 *     changed — `button` reports the event's own button whenever it differs from the last
 *     one — so under the stale `buttons` described below such a move can end the press one
 *     move early. Harmless: it commits at that point, where the user was letting go.)
 *   - at the compat MOUSEUP of the left (`button` 0), whatever its `buttons` says — the
 *     backstop. WebKit fills `buttons` from the hardware when it CREATES the event (below), so
 *     a release created after the left was already pressed again reads with the left still
 *     down: a pointermove `button` 0 `buttons` 1, or (after a contextmenu reset) a pointerup
 *     `button` 0 `buttons` 3. Neither ends the press by the rules above, and the re-press
 *     then arrives with no pointerdown of its own; the compat mouseup is the left's own
 *     release in every shape, and it is where the pre-Phase-10 listener ended. In every
 *     other case the pointerup or the chord-release move comes first and has already ended
 *     the press, so the backstop changes nothing there.
 * A pointerup with the left still down is only a move. (Ending at the pointerup alone, as
 * this first did, left a left released under a held middle button running until the middle
 * came up, and committed it there.)
 *
 * Any OTHER pointermove is only a move, even one whose `buttons` lacks the left bit
 * (`button` -1, or another button's change). WebKit on macOS fills `buttons` from the hardware
 * state (`[NSEvent pressedMouseButtons]`) when it creates the event — which, with a focused
 * editor, is only in the input method's completion handler — not from the event itself, so a
 * move the user made just before releasing, created after the release, reads with the left
 * already up while the real release is still queued behind it. Ending there (an earlier draft
 * cancelled at such a move, as "a release never heard") would snap back a drag the user
 * dropped while still moving. A release truly never heard (no pointerup and no mouseup)
 * therefore lingers, its moves still followed, until the next release of the mouse anywhere
 * ends it — an up: the glyph, the handle and the grip commit there, as the pre-Phase-10
 * mouseup listener did; the sweep just ends — or a new press of the SAME gesture aborts it
 * first (Phase 10's L1).
 *
 * `up` and `cancel` remove every listener BEFORE their handler runs. Returns `end()`, which
 * removes them without calling anything and may be called any number of times. */
export function trackPress(source: PressSource, h: PressHandlers): () => void {
  const pointer = source !== "mouse";
  // A TOUCH source (Phase 11, D11.5): no compat-mouseup backstop — a MouseEvent has no
  // pointerId, so during a live finger drag a trackpad click or another finger's tap would END
  // it as an up, and the glyph, the handle and the grip commit on up. The backstop exists only
  // for the Mac mouse's late-release shapes.
  const touch = pointer && source.touch === true;
  const mine = (ev: Event) =>
    source === "mouse" || (ev as PointerEvent).pointerId === source.pointerId;
  let live = true;
  const onMove = (ev: Event) => {
    if (!live || !mine(ev)) return;
    const m = ev as MouseEvent;
    if (pointer && m.button === 0 && !(m.buttons & LEFT)) {
      end();
      h.up(m);
      return;
    }
    h.move(m);
  };
  const onUp = (ev: Event) => {
    if (!live || !mine(ev)) return;
    const m = ev as MouseEvent;
    if (pointer && m.buttons & LEFT) {
      h.move(m);
      return;
    }
    end();
    h.up(m);
  };
  /** A pointer press's backstop: the left's own compat mouseup (a MouseEvent, no pointerId —
   * the mouse is one pointer). */
  const onLeftMouseUp = (ev: Event) => {
    if (!live || (ev as MouseEvent).button !== 0) return;
    end();
    h.up(ev as MouseEvent);
  };
  const onCancel = (ev: Event) => {
    if (!live || !mine(ev)) return;
    end();
    h.cancel();
  };
  /** Under explicit capture, losing it is the press taken away (D11.4) — heard only when the
   * capture was really taken: under implicit capture a re-render that detaches the pressed node
   * fires lostpointercapture too, and cancelling on that would kill a live drag. And only the HOST
   * losing it: taking capture moves a touch's implicit capture off the pressed node, which gets a
   * lostpointercapture of its own for the same pointer at the next pointer event — measured in the
   * iPad simulator (Phase 11 C5): a finger that moved inside the slop before its lift (so WebKit had
   * already made the glyph's implicit capture active) had its lift cancelled at its first move
   * after the claim, when the still hold's did not. At a normal end the pointerup is handled first
   * and removes this listener, so the lostpointercapture that follows it is never heard. */
  const onLostCapture = (ev: Event) => {
    if (!live || !mine(ev) || ev.target !== captured) return;
    end();
    h.cancel();
  };
  const moveType = pointer ? "pointermove" : "mousemove";
  const upType = pointer ? "pointerup" : "mouseup";
  let captured: Element | null = null;
  function end() {
    if (!live) return;
    live = false;
    window.removeEventListener(moveType, onMove);
    window.removeEventListener(upType, onUp);
    if (pointer) {
      if (!touch) window.removeEventListener("mouseup", onLeftMouseUp);
      window.removeEventListener("pointercancel", onCancel);
    }
    if (captured) {
      window.removeEventListener("lostpointercapture", onLostCapture);
      const host = captured;
      captured = null;
      try {
        if (host.hasPointerCapture(source !== "mouse" ? source.pointerId : -1)) host.releasePointerCapture(source !== "mouse" ? source.pointerId : -1);
      } catch {
        // the pointer is gone already
      }
    }
  }
  window.addEventListener(moveType, onMove);
  window.addEventListener(upType, onUp);
  if (pointer) {
    if (!touch) window.addEventListener("mouseup", onLeftMouseUp);
    window.addEventListener("pointercancel", onCancel);
  }
  if (touch && source.captureTo) {
    try {
      source.captureTo.setPointerCapture(source.pointerId);
      captured = source.captureTo;
    } catch {
      // A synthetic pointer (qa) throws NotFoundError: the session runs on window listeners alone.
    }
    // `if (captured)` is subsumed since Phase 11 C5 by onLostCapture's own `ev.target !== captured`
    // (no event's target is a null `captured`) — kept, the cheaper of the two. So Phase 11's mutation
    // M11.18, dropping this guard alone, is EQUIVALENT; its live form drops both (review R13), and
    // pointerSession.test's "a capture that throws …" and the implicit-capture case, and qa's T30, fail it.
    if (captured) window.addEventListener("lostpointercapture", onLostCapture);
  }
  return end;
}

/** The one live press (Phase 10 review finding 5, landed in Phase 11.0): arming ANY gesture aborts
 * the live session of every other first — each arm calls this right after its own stale-press
 * abort and before installing its listeners. Returns the release, which the session calls when it
 * ends (idempotent; it releases only if it still owns the slot, so a stale session's late release
 * never frees a newer one's). */
let slot: (() => void) | null = null;
let claims = 0;
export function claimLivePress(abort: () => void): () => void {
  const stale = slot;
  slot = null;
  if (stale && stale !== abort) stale();
  slot = abort;
  claims += 1;
  return () => {
    if (slot === abort) slot = null;
  };
}

/** Abort whatever live session holds the slot, if one does (Phase 15, design-p15 D15.4): the phone
 * page's layout switched under it — the iPhone Duo opened, closed or turned — so a reorder, a grip
 * resize or a multi-select sweep from before the switch commits nothing after it. The session's own
 * abort runs (it puts back what it drew and releases the slot). */
export function abortLivePress(): void {
  const live = slot;
  slot = null;
  live?.();
}

/** How many times the slot has been claimed — the touch arena's way to see whether a
 * recognizer's arm took the slot itself (it then takes none of its own). */
export function slotClaims(): number {
  return claims;
}

/** Which press a gesture's pointerdown armed, so its compat mousedown can tell "the same
 * press, already armed" from "a press no pointerdown armed" (attack-webkit M-1: deciding by
 * "is a session live" sent a press after a lost release to the STALE session). WebKit sends
 * the compat mousedown to the very node it hit-tested for the pointerdown, so the target
 * identifies the press; a mark is consumed by the first mousedown that reads it. */
export class PressMark {
  private target: EventTarget | null = null;
  private token = 0;
  /** The pointerdown armed this press. Returns the mark's token (callers may ignore it). */
  set(e: { target: EventTarget | null }): number {
    this.target = e.target;
    this.token += 1;
    return this.token;
  }
  /** At the compat mousedown: did THIS press's pointerdown arm the gesture? Clears the mark. */
  take(e: { target: EventTarget | null }): boolean {
    const armed = this.target !== null && this.target === e.target;
    this.target = null;
    return armed;
  }
  /** Forget a mark whose press will get no compat mousedown (a moved or cancelled touch on the
   * grip) — else the next compat-only press on the same node is swallowed. With a token it clears
   * only that mark, so a delayed clear never wipes a newer press's mark on the same node. */
  clear(token?: number): void {
    if (token === undefined || token === this.token) this.target = null;
  }
}

// Module-level state (the live-press slot) must never be split across HMR generations — decline
// hot updates so an edit here triggers a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
