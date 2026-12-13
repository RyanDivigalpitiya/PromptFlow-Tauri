import { barModeFor, fieldFacts } from "./keyboardModel";
import { RESIZE_SETTLE_MS, subscribeWindowSize } from "./windowChrome";

/** The outline's place across a change of the page's width (Phase 15, design-p15 D15.6) — the phone
 * idiom only (`caps.outlineAnchor`; the Mac and the iPad scroll as they always have).
 *
 * The iPhone Duo's page changes width whenever the phone opens (382 → 867), closes (867 → 382) or turns
 * on its inner display (867 ↔ 669), and the outline's rows rewrap. Measured on its simulator (step
 * 15.1's spike, 3 of 3): closing the phone LOST the outline's place — the row about third from the
 * bottom of the inner page became the top row of the outer one — while opening and turning kept it.
 * WebKit's own scroll anchoring (Safari 27 turns it on) and the virtualizer's corrections for rows it
 * re-measures above the fold both move `scrollTop` while the rows rewrap, and nothing in the app said
 * which row the user was looking at.
 *
 * So, on the phone:
 * - with NO field focused, the top visible row (the first whose bottom is below the scroller's top)
 *   and its offset from the scroller's top are recorded at every scroll, and again when an edit ends
 *   (`topAnchor`) — never while the page's width is not the one the record was taken at (a restore is
 *   pending, and what scrolls then is the layout, not the user);
 * - when the page's width changes and SETTLES (the settled-size store, `windowChrome.ts`, its width
 *   unchanged for `ANCHOR_SETTLE_MS`), that row is put back at that offset (`anchorScrollTop`), and
 *   held there for `ANCHOR_HOLD_MS` while the virtualizer measures the rows the new scroll mounted —
 *   unless the user's hand moves the outline first;
 * - while a field is focused the anchor STANDS DOWN: G4-2's caret follow alone owns `scrollTop` (it
 *   keeps the caret line in view across the same resize), and the record is dropped, so the first
 *   scroll after the edit takes a fresh one;
 * - `.outline-scroll` has `overflow-anchor: none` on the phone (styles.css), so WebKit's own anchoring
 *   never fights this one.
 */

/** A row the outline is anchored to: its virtualizer key, its top's offset from the scroller's top
 * (px; negative when it is partly above), and the page's width when it was recorded. */
export interface Anchor {
  key: string;
  offset: number;
  width: number;
}

/** One row's extent in the outline's content (the virtualizer's measurement: start and end, px). */
export interface RowExtent {
  key: string | number | bigint;
  start: number;
  end: number;
}

/** How long the page's width must rest before the row is put back (ms): the settled store's own rest. */
export const ANCHOR_SETTLE_MS = RESIZE_SETTLE_MS;

/** How long the restored row is held at its offset while the virtualizer measures the rows the new
 * scroll mounted (ms). */
export const ANCHOR_HOLD_MS = 300;

/** Pure: the top visible row — the first (in content order) whose END is below `scrollTop` — and its
 * top's offset from the scroller's top; null for none. `items` sorted by start, as the virtualizer
 * keeps them. */
export function topAnchor(items: readonly RowExtent[], scrollTop: number): { key: string; offset: number } | null {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].end > scrollTop) hi = mid;
    else lo = mid + 1;
  }
  const it = items[lo];
  return it ? { key: String(it.key), offset: it.start - scrollTop } : null;
}

/** Pure: the `scrollTop` that puts a row starting at `start` (content px) at `offset` from the
 * scroller's top, within the scroller's range [0, maxScroll]. */
export function anchorScrollTop(start: number, offset: number, maxScroll: number): number {
  const t = start - offset;
  return Math.max(0, Math.min(Number.isFinite(maxScroll) ? Math.max(0, maxScroll) : 0, t));
}

/** Pure: whether a scroll may be recorded now — no field focused, and the page at the width the last
 * record was taken at (none yet: any width), and no restore under way. */
export function mayRecord(f: { editing: boolean; width: number; anchorWidth: number | null; restoring: boolean }): boolean {
  return !f.editing && !f.restoring && (f.anchorWidth === null || f.anchorWidth === f.width);
}

/** What the outline hands the anchor (`OutlineView`). */
export interface AnchorHost {
  /** The outline's scroller. */
  scrollEl: HTMLElement;
  /** Every row's extent, in content order (the virtualizer's `measurementsCache`). */
  items(): readonly RowExtent[];
  /** Whether a row is in edit (`focusId`) — a field focused anywhere counts too (`fieldFocused`). */
  editing(): boolean;
  /** The settled-size store's subscription (`subscribeWindowSize`; a test hands its own). */
  onSize?: (cb: () => void) => () => void;
}

/** Whether a text field is focused anywhere on the page (one the keyboard bar would serve). */
export function fieldFocused(): boolean {
  return barModeFor(fieldFacts(document.activeElement)) !== null;
}

/** The anchor's state, for the harness's dump and qa (never read by the product). */
export interface AnchorStats {
  installed: boolean;
  anchor: Anchor | null;
  /** Restores made (each a settled width change with no field focused). */
  restores: number;
  /** Settled width changes it stood down at (a field focused). */
  stoodDown: number;
  /** The last restore: the row, the offset asked and the one reached after the hold. */
  last: { key: string; offset: number; reached: number | null; width: number } | null;
}

let stats: AnchorStats = { installed: false, anchor: null, restores: 0, stoodDown: 0, last: null };

/** The anchor's state now (a copy). */
export function anchorStats(): AnchorStats {
  return { ...stats, anchor: stats.anchor ? { ...stats.anchor } : null, last: stats.last ? { ...stats.last } : null };
}

/** Install the anchor on the outline (`OutlineView`, behind `caps.outlineAnchor`). Returns the
 * uninstall. */
export function installOutlineAnchor(host: AnchorHost): () => void {
  const { scrollEl } = host;
  // The page's width as the layout has it now (the store publishes it a moment later).
  const width = () => window.innerWidth;
  const busy = () => host.editing() || fieldFocused();
  let anchor: Anchor | null = null;
  let settle: ReturnType<typeof setTimeout> | null = null;
  /** Whether the page's width moved off the record's since it was taken (back to it counts too). */
  let moved = false;
  let holdUntil = 0;
  let raf = 0;
  stats = { installed: true, anchor: null, restores: 0, stoodDown: 0, last: null };
  const publish = () => {
    stats.anchor = anchor ? { ...anchor } : null;
  };
  const record = () => {
    if (moved || !mayRecord({ editing: busy(), width: width(), anchorWidth: anchor?.width ?? null, restoring: holdUntil > 0 })) return;
    const top = topAnchor(host.items(), scrollEl.scrollTop);
    anchor = top ? { ...top, width: width() } : null;
    publish();
  };
  const startOf = (key: string): number | null => {
    for (const it of host.items()) if (String(it.key) === key) return it.start;
    return null;
  };
  const place = (a: Anchor): number | null => {
    const start = startOf(a.key);
    if (start === null) return null;
    const want = anchorScrollTop(start, a.offset, scrollEl.scrollHeight - scrollEl.clientHeight);
    if (Math.abs(scrollEl.scrollTop - want) >= 1) scrollEl.scrollTop = want;
    return start - scrollEl.scrollTop;
  };
  const endHold = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    holdUntil = 0;
    record();
  };
  const hold = () => {
    raf = 0;
    if (!anchor || holdUntil === 0) return;
    const reached = place(anchor);
    if (stats.last) stats.last.reached = reached;
    if (performance.now() < holdUntil) raf = requestAnimationFrame(hold);
    else endHold();
  };
  const restore = () => {
    settle = null;
    const w = width();
    if (!anchor || !moved) return;
    moved = false;
    if (busy()) {
      // The caret follow owns scrollTop while a field is focused: drop the record; the first scroll
      // after the edit takes a fresh one.
      stats.stoodDown += 1;
      anchor = null;
      publish();
      return;
    }
    const a = anchor;
    anchor = { ...a, width: w };
    publish();
    stats.restores += 1;
    stats.last = { key: a.key, offset: a.offset, reached: null, width: w };
    holdUntil = performance.now() + ANCHOR_HOLD_MS;
    stats.last.reached = place(anchor);
    raf = requestAnimationFrame(hold);
  };
  const onSize = () => {
    if (anchor && (moved || anchor.width !== width())) {
      moved = true;
      if (settle !== null) clearTimeout(settle);
      settle = setTimeout(restore, ANCHOR_SETTLE_MS);
    }
  };
  // The user's own hand ends a hold at once (as it ends the caret follow's watch).
  const onHand = () => {
    if (holdUntil > 0) endHold();
  };
  const onScroll = () => {
    if (holdUntil === 0) record();
  };
  // An edit ending (focus leaving a field) records where the outline is now, a frame later.
  const onFocusOut = () => {
    requestAnimationFrame(() => {
      if (!busy()) record();
    });
  };
  scrollEl.addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("focusout", onFocusOut, true);
  const HAND = ["touchstart", "wheel", "pointerdown"] as const;
  for (const t of HAND) window.addEventListener(t, onHand, { capture: true, passive: true });
  const unSize = (host.onSize ?? subscribeWindowSize)(onSize);
  record();
  return () => {
    scrollEl.removeEventListener("scroll", onScroll);
    document.removeEventListener("focusout", onFocusOut, true);
    for (const t of HAND) window.removeEventListener(t, onHand, { capture: true });
    unSize();
    if (settle !== null) clearTimeout(settle);
    if (raf) cancelAnimationFrame(raf);
    stats = { installed: false, anchor: null, restores: 0, stoodDown: 0, last: null };
  };
}

// Module-level state (the stats) must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
