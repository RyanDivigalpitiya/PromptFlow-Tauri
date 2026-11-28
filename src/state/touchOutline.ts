import type React from "react";
import { caps } from "../lib/platform";
import { followTouch, followVelocity, watchTouchPress, type TouchClaim, type TouchRecognizer } from "../lib/touchPress";
import { endAnimNow, isAnimating } from "./collapseAnim";
import { dbg, visibleRows } from "./controller";
import { armGlyphHeld } from "./dragGesture";
import { openRowMenu } from "./menus";
import { mirror } from "./mirror";
import { useWindowState } from "./windowState";

/** The outline's finger gestures (Phase 11, design-p11 §4.1.3): what a finger press on
 * `.outline-scroll` may become, and the recognizers the touch arena (`lib/touchPress.ts`) asks
 * for it. A press is a TAP (today's compat path), a SCROLL (iOS's), or a recognizer CLAIMS it:
 *   - a long-press on a glyph (or a prompt's bar) LIFTS it for reorder (`lift`, 11.2);
 *   - a long-press on a row (anywhere but its glyph or an editable) opens the row's menu — the
 *     SPARC Design System's Row Actions Menu, opened at the press point (`menu`, 11.1);
 *   - an early rightward move from the outline's leading EDGE_ZONE_PX is a back swipe (`swipe`,
 *     11.5): it follows its touch events and, at its end, goes back one level — `goBack()`, as ‹
 *     and ⌘[ do, instantly — if it went far or fast enough. At depth 0 the swipe and the lift share
 *     the glyph's cell, separated by motion (a swipe moves early, a lift holds still).
 * Ownership is fixed here for Phase 12 too (D11.8): inside the LIVE editor (and on Phase 12's
 * bars) the system keeps its long-press; Phase 12 inserts its rows into the table above Phase 11's,
 * the editable row staying first.
 *
 * Mobile only (`caps.touchGestures`): `outlineTouchDown` returns at once on the desktop, and for
 * anything but a finger (a Pencil keeps today's compat path, design-p11 §2.9). Stateless. */

export type OutlineTouchKind = { hold: "lift" | "menu" | null; swipe: boolean };

/** The outline's leading edge a back swipe starts in (11.5). */
export const EDGE_ZONE_PX = 20;

/** The system's long-press (text selection, the loupe, the edit menu — 12.4) and Phase 12's bars,
 * whose buttons are taps. */
const EDITABLE = ".node-editor, textarea, input, [contenteditable], [data-selection-bar], .kb-bar";
/** The drag handle (with its finger-mode cell, 11.3). */
const GLYPH = ".glyph-slot, .prompt-line-bullet";
const ROW = ".node-row[data-node-id]";

/** Pure: what a finger press on the outline may become — the ownership table (first match wins;
 * Phase 12 inserts its rows above Phase 11's, the editable row staying first). */
export function classifyOutlineTouch(t: {
  /** In the live row editor, a note textarea, any input — or on Phase 12's bars. */
  inEditable: boolean;
  /** On a glyph or a prompt's bar (with their cells). */
  inGlyph: boolean;
  /** The row it is in (`.node-row[data-node-id]`), if any. */
  rowNodeId: string | null;
  /** clientX − `.outline-scroll`'s left edge. */
  xFromLeading: number;
}): OutlineTouchKind {
  if (t.inEditable) return { hold: null, swipe: false };
  const swipe = t.xFromLeading <= EDGE_ZONE_PX;
  if (t.inGlyph) return { hold: "lift", swipe };
  if (t.rowNodeId !== null) return { hold: "menu", swipe };
  return { hold: null, swipe };
}

/** One press's classification, made at its FIRST decision (a hold or a move): from the
 * pointerdown's target — or, for the press that stamped finger mode (the first finger after
 * trackpad use), from `elementFromPoint(start)`, because its pointerdown was hit-tested before the
 * finger-mode cells existed (D11.10). */
interface Press {
  host: Element;
  target: EventTarget | null;
  decided: { kind: OutlineTouchKind; nodeId: string | null } | null;
}

function decide(p: Press, claim: TouchClaim): { kind: OutlineTouchKind; nodeId: string | null } {
  if (p.decided) return p.decided;
  const hit = claim.stamped ? document.elementFromPoint(claim.start.x, claim.start.y) : p.target;
  const el = hit instanceof Element ? hit : hit instanceof Node ? hit.parentElement : null;
  const nodeId = (el?.closest(ROW) as HTMLElement | null)?.dataset.nodeId ?? null;
  p.decided = {
    kind: classifyOutlineTouch({
      inEditable: !!el?.closest(EDITABLE),
      inGlyph: !!el?.closest(GLYPH),
      rowNodeId: nodeId,
      xFromLeading: claim.start.x - p.host.getBoundingClientRect().left,
    }),
    nodeId,
  };
  return p.decided;
}

/** Pure: whether a move claims the back swipe — the first move past the slop, rightward and at
 * least twice as far across as down (a mostly vertical start is the outline's scroll). */
export function swipeClaims(dx: number, dy: number): boolean {
  return dx > 0 && dx >= 2 * Math.abs(dy);
}

/** Pure: whether a claimed swipe's end goes back — 72 px or a fifth of the outline's width
 * (whichever is more) and no more vertical than horizontal, or a flick: 36 px at 0.45 px/ms or
 * faster over its last 80 ms (`vx`, the arena's samples). */
export function swipeCommits(dx: number, dy: number, vx: number, width: number): boolean {
  return (dx >= Math.max(72, 0.2 * width) && Math.abs(dy) <= dx) || (dx >= 36 && vx >= 0.45);
}

/** A non-collapsed text selection live in the focused editable: its handles are the system's
 * (12.4) and can sit near the leading edge, so the swipe stands down (§4.1.3, design-p12 A8;
 * pinned by vitest and qa T68). Exported for its tests. */
export function selectingText(): boolean {
  const a = document.activeElement;
  if (a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement) {
    try {
      return a.selectionStart !== null && a.selectionStart !== a.selectionEnd;
    } catch {
      return false;
    }
  }
  if (!(a instanceof HTMLElement) || !a.isContentEditable) return false;
  const s = document.getSelection();
  return !!s && !s.isCollapsed && !!s.anchorNode && a.contains(s.anchorNode);
}

/** Pure: the virtualizer's indexes with one KEPT index merged in — ascending, no duplicate (D11.19:
 * a finger's grabbed row stays mounted). `keep` null leaves them as they are. */
export function withKept(indexes: number[], keep: number | null): number[] {
  if (keep === null || indexes.includes(keep)) return indexes;
  const at = indexes.findIndex((i) => i > keep);
  return at < 0 ? [...indexes, keep] : [...indexes.slice(0, at), keep, ...indexes.slice(at)];
}

/** The glyph lift (11.2): at the hold, the glyph's own press machine entered already lifted
 * (`armGlyphHeld`) — its session installed in this task, its lift cue in the claim's frame — on the
 * claim's touch source. The row's depth is its rendered row's; its kind the store's. */
function liftRecognizer(p: Press): TouchRecognizer {
  return {
    name: "lift",
    hold(at, claim) {
      const d = decide(p, claim);
      if (d.kind.hold !== "lift" || d.nodeId === null) return null;
      const id = d.nodeId;
      const rec = mirror.get(id);
      const row = visibleRows().find((r) => r.kind === "node" && r.nodeId === id);
      if (!rec || !row) return null;
      return armGlyphHeld(claim, at, id, row.depth, rec.kind);
    },
  };
}

/** The long-press row menu (11.1): at the hold, the row's menu opens at the press point — Phase 2's
 * point route, its tail on the finger, `trigger: null`, the node selection cleared at the open —
 * in the claim's FRAME (the claim task stays light, D11.21), and only while the press is still live
 * then (D11.22). Nothing reacts to the lift: the press is consumed — no scroll after it (a scroll
 * would close the panel) and no click at the lift (the touchend prevention, and the compat belt
 * installed before the panel's own dismissal). */
function menuRecognizer(p: Press): TouchRecognizer {
  return {
    name: "menu",
    hold(at, claim) {
      const d = decide(p, claim);
      if (d.kind.hold !== "menu" || d.nodeId === null) return null;
      const nodeId = d.nodeId;
      claim.afterFrame(() => {
        void openRowMenu(nodeId, { x: at.x, y: at.y }).catch((err) => dbg(`row menu failed: ${String(err)}`));
      });
      // Nothing to abort: the menu, once open, has its own dismissal.
      return () => {};
    },
  };
}

/** The back swipe (11.5): the first move past the slop, from the leading EDGE_ZONE_PX, rightward
 * and twice as horizontal as vertical, claims the press; from then on it follows the touch — its
 * touchmoves are prevented (a vertical drift does not scroll while that holds), and a late
 * pointercancel (iOS's pan winning the race anyway) does not end it: the touch's own events carry
 * it to its end (`followTouch`, D11.12). At the end it goes back one level if `swipeCommits` says
 * so — `endAnimNow()` first when an animation runs (a drill swap under a running glide is not
 * something either route should do), then the same `goBack()` as ‹ and ⌘[, which keeps the focus
 * and does nothing with an empty back. No visual until the end (the drill swap is instant, as on
 * the Mac); a touchcancel, a second finger, a pinch, the slot or Escape cancel it, doing nothing. */
function swipeRecognizer(p: Press): TouchRecognizer {
  return {
    name: "swipe",
    move(from, at, claim) {
      if (!decide(p, claim).kind.swipe || !swipeClaims(at.x - from.x, at.y - from.y) || selectingText()) return null;
      const width = p.host.getBoundingClientRect().width;
      return followTouch(claim, {
        move() {},
        end(q) {
          if (!swipeCommits(q.x - claim.start.x, q.y - claim.start.y, followVelocity(claim), width)) return;
          if (isAnimating()) endAnimNow();
          useWindowState.getState().goBack();
        },
        cancel() {},
      });
    },
  };
}

/** `.outline-scroll`'s capture-phase pointerdown, touch only (`caps.touchGestures`): hands the
 * press to the arena with the outline's recognizers. Records and installs listeners only (rule 3). */
export function outlineTouchDown(e: React.PointerEvent): void {
  if (!caps.touchGestures || e.pointerType !== "touch") return;
  const p: Press = { host: e.currentTarget, target: e.target, decided: null };
  watchTouchPress(e.nativeEvent, e.currentTarget, [liftRecognizer(p), menuRecognizer(p), swipeRecognizer(p)]);
}
