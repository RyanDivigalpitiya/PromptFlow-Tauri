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
 * Pure rules (`revealDelta`, `followAction`) and one DOM reading (`caretLineRect`). */

import { caretTop, selectionPoints, serializeEditor } from "./caret";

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
