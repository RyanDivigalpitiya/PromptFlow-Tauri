import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { caps } from "./platform";
import { subscribeWindowSize } from "./windowChrome";

/** A focused field brought back into its own scroller when the page changes size (Phase 13, D13.19;
 * `caps.fieldFollow`, mobile).
 *
 * WebKit reveals a field ONCE, at a fresh focus — on a phone before the soft keyboard rises. A
 * refocus (a field focused by `autoFocus`, then tapped) reveals nothing; nothing in WebCore reveals
 * again on a resize; and the UI process's own reveal scrolls only the root scroll view, which Phase
 * 12's lock holds. So once the keyboard shortens the page, the field being typed into can sit below
 * the visible part of Settings, the template sheet or the pairing card (measured: a tapped field at
 * 182–211 stayed outside a 0–132 sheet). `useFieldFollow(ref)`, mounted by those three containers,
 * runs a frame after the container's box changes size — a `ResizeObserver` on it, which sees Phase
 * 12's bar publishing `--pf-bottom-bar` as well as a resize — and after the window-size store's settled
 * re-reads (lib/windowChrome.ts): when the focused element is an input, a textarea or a
 * contenteditable inside the container, each scrollable box from the field up to the container is
 * scrolled by the least amount that puts the field (a contenteditable's caret) inside it. Never the
 * root (Phase 12 locks it) and never `.outline-scroll` (Phase 12's caret follow is the outline's).
 *
 * No module state: it needs no HMR footer. */

/** A vertical span in page px. */
export interface Span {
  top: number;
  bottom: number;
}

/** The least `scrollTop` change that puts `rect` inside `box`: 0 for a rect already inside, positive
 * to bring a rect below the box up, negative for one above it; a rect taller than the box has its
 * TOP aligned with the box's. Rounded OUTWARD — a `scrollTop` write is truncated to a whole px, so a
 * 58.4 px need written as 58.4 would leave the field 0.4 px short (measured): 59, and −3.2 → −4. Pure. */
export function revealDelta(rect: Span, box: Span): number {
  let need = 0;
  if (rect.bottom - rect.top > box.bottom - box.top || rect.top < box.top) need = rect.top - box.top;
  else if (rect.bottom > box.bottom) need = rect.bottom - box.bottom;
  if (Math.abs(need) < 1e-6) return 0;
  return need > 0 ? Math.ceil(need - 1e-6) : Math.floor(need + 1e-6);
}

/** What the user is typing into, if it is a field inside `container`: the element and whether it is
 * a contenteditable. */
function focusedField(container: HTMLElement): { el: HTMLElement; editable: boolean } | null {
  const a = document.activeElement;
  if (!(a instanceof HTMLElement) || !container.contains(a)) return null;
  if (a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement) return { el: a, editable: false };
  return a.isContentEditable ? { el: a, editable: true } : null;
}

/** The field's span: a contenteditable's CARET (a collapsed clone of the selection's range — its
 * focus end — and its first client rect; on a line with no text, the line block it sits in), else
 * the element's own rect. */
function fieldSpan(el: HTMLElement, editable: boolean): Span {
  if (editable) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && el.contains(sel.focusNode)) {
      const r = document.createRange();
      r.setStart(sel.focusNode as Node, sel.focusOffset);
      r.collapse(true);
      const q = [...r.getClientRects()].find((x) => x.height > 0);
      if (q) return { top: q.top, bottom: q.bottom };
      // A line with no text has no rect of its own: the line block the caret sits in.
      const n = sel.focusNode;
      const line = n instanceof Element ? n : n?.parentElement;
      if (line && line !== el && el.contains(line)) {
        const b = line.getBoundingClientRect();
        if (b.height > 0) return { top: b.top, bottom: b.bottom };
      }
    }
  }
  const b = el.getBoundingClientRect();
  return { top: b.top, bottom: b.bottom };
}

/** Whether a box scrolls vertically now. */
function scrolls(el: HTMLElement): boolean {
  const oy = getComputedStyle(el).overflowY;
  return (oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight;
}

/** Bring the focused field inside every scroller from it up to `container` (inclusive), innermost
 * first, carrying the field's span along each scroll that moved. */
export function followField(container: HTMLElement): void {
  const f = focusedField(container);
  if (!f) return;
  let span = fieldSpan(f.el, f.editable);
  const root = document.scrollingElement;
  for (let n: HTMLElement | null = f.editable ? f.el : f.el.parentElement; n; n = n.parentElement) {
    if (n === document.body || n === document.documentElement || n === root) break;
    if (!n.classList.contains("outline-scroll") && scrolls(n)) {
      const b = n.getBoundingClientRect();
      // The box starts below the scroller's own scroll padding: on the phone Settings' head is pinned
      // over its top (styles.css), and a field revealed upward must land below it, not under it.
      const top = b.top + n.clientTop;
      const pad = parseFloat(getComputedStyle(n).scrollPaddingTop) || 0;
      const d = revealDelta(span, { top: top + pad, bottom: top + n.clientHeight });
      if (d !== 0) {
        const before = n.scrollTop;
        n.scrollTop = before + d;
        const moved = n.scrollTop - before;
        span = { top: span.top - moved, bottom: span.bottom - moved };
      }
    }
    if (n === container) break;
  }
}

/** Keep the focused field inside `ref`'s scrollers when that box changes size or the window's settled
 * size changes (mobile, `caps.fieldFollow`; nothing on the desktop). The container may mount after the
 * hook's component (Settings renders nothing while closed), so the hook follows the element itself. */
export function useFieldFollow(ref: RefObject<HTMLElement | null>): void {
  const [el, setEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (caps.fieldFollow && ref.current !== el) setEl(ref.current);
  });
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => followField(el));
    };
    const ro = new ResizeObserver(later);
    ro.observe(el);
    const off = subscribeWindowSize(later);
    return () => {
      ro.disconnect();
      off();
      cancelAnimationFrame(frame);
    };
  }, [el]);
}
