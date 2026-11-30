/** The caret follow (Phase 12.2, design-p12 D12.6): on mobile, while a row is being edited, the
 * caret LINE — not the row — stays inside the outline's scroller, on every keyboard change,
 * scroller resize and selection change in the focused field, scrolled by the minimal delta and
 * instantly (the desktop's scroll-into-view is instant). The desktop's presence-gated focus effect
 * is untouched; this runs only behind `caps.keyboardAvoidance` (`OutlineView`).
 *
 * Under D12.1 the web view ends at the soft keyboard, so the scroller's `clientHeight` shrinks with
 * it and its maximum scroll grows by the overlap: the last rows CAN rise above the keyboard, and the
 * scroller's box IS the visible part of the outline (it ends above any bottom bar too, which the
 * shell clears). So the follow needs no keyboard geometry of its own — only the caret line and the
 * box.
 *
 * It keeps WATCHING once it has followed (gate 4's G4-2, `caps.caretFollowSettles`): the outline
 * can still move after the follow's scroll without the user. On iOS the virtualizer (TanStack
 * Virtual) holds back the scroll correction of every row it re-measures while a touch is down on
 * the outline and applies the sum later as ONE scroll to its own last-known offset plus the sum —
 * 150 ms after the touch's end, or once scrolling stops — and a quick two-finger pinch (the font's)
 * ends with no `touchend` reaching the page, so every correction since waits for the NEXT touch's
 * end: the tap that raises the keyboard. Its scroll then lands just after the follow's and undoes it
 * (Ryan's iPad: the outline 155 px and 2634 px the wrong way; the simulator, instrumented: the
 * follow's +356 px reverted 9 ms later). So for `FOLLOW_SETTLE_MS` after the last keyboard event,
 * resize of the box or field focus, the follow measures the caret line every frame and brings it
 * back when it has left the box, until the user's own hand ends the watch (`followHand`).
 *
 * A finger LIFTING never starts a watch (the review of G4-2): on iOS a tap's compat mousedown and
 * click come after its pointerup, in a later task (Ryan's log: a median 19 ms, p90 57 ms), and are
 * hit-tested when they are dispatched — so a follow run between the two acted on the OLD field and,
 * when its caret was out of the box, moved the outline under the finger: the click landed on
 * another row, or off a prompt's + onto the column beside it.
 *
 * Pure rules (`revealDelta`, `followAction`, `followHand`) and one DOM reading
 * (`caretLineRect`). */

import { caretTop, selectionPoints, serializeEditor } from "./caret";
import { isPhantomPress } from "./platform";

/** How long (ms) the follow keeps watching after the last keyboard event, resize of the outline's
 * box or field focus (G4-2): past the keyboard's own animation (383 ms on the iPad) and
 * the virtualizer's held-back correction, which lands 150 ms after the touch's end or 150 ms after
 * the follow's own scroll stops (its `isScrollingResetDelay`) — under 200 ms after the keyboard
 * event in Ryan's log and the simulator's. */
export const FOLLOW_SETTLE_MS = 600;

/** Pure: what the user's own hand on the page does to the follow's watch. A press (a finger's, a
 * pen's or the trackpad's `pointerdown`, never iPadOS's phantom press at (−1, −1)), a finger landing
 * (`touchstart`, which a finger's pan begins with) or a wheel (the trackpad's scroll) ENDS it, so
 * the follow never fights a pan, a fling or a tap elsewhere: whatever the hand does decides. Anything
 * else — a lift (`pointerup`), a cancelled pointer, a move, a key — null: a lift never arms it (the
 * header: the tap's click is still to come, hit-tested where the finger is). */
export function followHand(e: { type: string; pointerType?: string; target?: unknown; clientX?: number; clientY?: number }, docRoot?: unknown): "end" | null {
  if (e.type === "touchstart" || e.type === "wheel") return "end";
  if (e.type !== "pointerdown") return null;
  const p = { target: e.target, clientX: e.clientX ?? 0, clientY: e.clientY ?? 0 };
  return (docRoot === undefined ? isPhantomPress(p) : isPhantomPress(p, docRoot)) ? null : "end";
}

/** The window event the follow dispatches each time it scrolls (mobile only), for the spike
 * recorder's `follow` record — so a device re-check reads back what moved the outline and why. */
export const FOLLOW_EVENT = "pf:caret-follow";

/** What scheduled a follow run: a keyboard event, a resize of the box, a selection change in the
 * field, a field taking focus, the watch's next frame, or an animation's teardown. */
export type FollowWhy = "keyboard" | "resize" | "selection" | "focus" | "watch" | "teardown";

/** `FOLLOW_EVENT`'s detail: the trigger, the scroll (px, positive down), the caret line and the box
 * it was judged against (client px), and the scroller's offset before the scroll. */
export interface FollowDetail {
  why: FollowWhy;
  d: number;
  caret: Span;
  box: Span;
  scrollTop: number;
}

/** A vertical extent in client px. */
export interface Span {
  top: number;
  bottom: number;
}

/** Sub-pixel slack for "inside": rects and the box are fractional. */
const EDGE_PX = 0.5;

function inside(caret: Span, box: Span): boolean {
  return caret.top >= box.top - EDGE_PX && caret.bottom <= box.bottom + EDGE_PX;
}

/** Pure: the scroll (px; positive scrolls down) that keeps the caret line in the box. 0 when the
 * line is already inside — a visible caret is never moved. Otherwise the smallest scroll that brings
 * `[top − margin, bottom + margin]` inside, the TOP winning when that span is taller than the box. */
export function revealDelta(caret: Span, box: Span, margin: number): number {
  if (inside(caret, box)) return 0;
  const top = caret.top - margin;
  const bottom = caret.bottom + margin;
  if (bottom - top >= box.bottom - box.top || top < box.top) return top - box.top;
  return bottom - box.bottom;
}

export type FollowAction = "none" | "scroll" | "end-then-scroll" | "after-teardown";

/** Pure: what the follow does now. `none` when the caret line is inside; while an outline
 * animation runs, `end-then-scroll` only when the line lies WHOLLY outside the box (it is hidden,
 * so the animation is ended and the line brought in) and `after-teardown` when it is partly
 * visible (the animation finishes, as the desktop's focus effect leaves a partly visible row alone,
 * and the follow runs again after its teardown); otherwise `scroll`. */
export function followAction(caret: Span, box: Span, animating: boolean): FollowAction {
  if (inside(caret, box)) return "none";
  if (!animating) return "scroll";
  const wholly = caret.bottom <= box.top || caret.top >= box.bottom;
  return wholly ? "end-then-scroll" : "after-teardown";
}

/** The caret LINE of a focused field, in client px, or null when it has no selection.
 *
 * - A contenteditable (a row's editor): a CLONE of the selection's range, collapsed to its FOCUS
 *   end — the live selection is never touched, so a handle selection survives and no
 *   `selectionchange` echoes back — and its first client rect. When that rect is empty (WebKit's
 *   zero rect at an element position with no text: a prompt's trailing empty line), the caret
 *   mirror's answer instead: the field's content-box top plus `caretTop` at the focus offset, one
 *   line tall.
 * - The note `<textarea>`: the same mirror over its value up to the selection's focus end (a
 *   textarea's caret has no range to measure), so the LINE, not the element, is followed. */
export function caretLineRect(el: HTMLElement, opts: { md?: boolean; fontSize?: number } = {}): Span | null {
  if (el instanceof HTMLTextAreaElement) {
    const at = el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd;
    return mirrorLine(el, el.value, at ?? el.value.length, false, opts.fontSize);
  }
  if (!el.isContentEditable) return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.focusNode || !el.contains(sel.focusNode)) return null;
  const r = sel.getRangeAt(0).cloneRange();
  r.setStart(sel.focusNode, sel.focusOffset);
  r.collapse(true);
  const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
  if (rect && rect.height > 0) return { top: rect.top, bottom: rect.bottom };
  const pts = selectionPoints(el);
  if (!pts) return null;
  return mirrorLine(el, serializeEditor(el), pts.focus, opts.md ?? false, opts.fontSize);
}

/** The line at `offset` by the caret mirror: the field's content-box top (less its own scroll) plus
 * `caretTop`, one computed line height tall. */
function mirrorLine(el: HTMLElement, value: string, offset: number, md: boolean, fontSize = 16): Span {
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const top = r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0) - el.scrollTop + caretTop(el, value, offset, md, fontSize);
  const line = parseFloat(cs.lineHeight) || fontSize * 1.35;
  return { top, bottom: top + line };
}
