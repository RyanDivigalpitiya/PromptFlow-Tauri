import type React from "react";
import { caps, idiom, stampedBy } from "../lib/platform";
import { followTouch, followVelocity, watchTouchPress, type TouchRecognizer } from "../lib/touchPress";
import { endAnimNow, isAnimating } from "./collapseAnim";
import { dbg, navigate, visibleRows } from "./controller";
import { armGlyphHeld } from "./dragGesture";
import { openRowMenu } from "./menus";
import { mirror } from "./mirror";
import { selectionIds, useSelection } from "./selection";
import { beginTouchSelection, endTouchSelection, useTouchSelect } from "./touchSelect";
import { useWindowState } from "./windowState";

/** The outline's finger gestures (Phase 11, design-p11 §4.1.3): what a finger press on
 * `.outline-scroll` may become, and the recognizers the touch arena (`lib/touchPress.ts`) asks
 * for it. A press is a TAP (today's compat path), a SCROLL (iOS's), or a recognizer CLAIMS it:
 *   - a long-press on a glyph (or a prompt's bar) LIFTS it for reorder (`lift`, 11.2);
 *   - a long-press on a row (anywhere but its glyph or an editable) opens the row's menu — the
 *     SPARC Design System's Row Actions Menu, opened at the press point (`menu`, 11.1);
 *   - an early rightward move from the outline's leading EDGE_ZONE_PX is a back swipe (`swipe`,
 *     11.5): it follows its touch events and, at its end, goes back one level — through `navigate`,
 *     as ‹ and ⌘[ do, instantly — if it went far or fast enough. At depth 0 the swipe and the lift
 *     share the glyph's cell, separated by motion (a swipe moves early, a lift holds still).
 * Ownership is fixed here for Phase 12 too (D11.8): inside the LIVE editor (and on Phase 12's
 * bars) the system keeps its long-press; Phase 12 inserts its rows into the table above Phase 11's,
 * the editable row staying first. Phase 12.3's row: while a TOUCH selection is live
 * (`state/touchSelect.ts`), a TAP on a row extends it (`extend`, consumed, so no compat event
 * follows), a held MEMBER's glyph lifts the whole block, and nothing else on a row holds — no menu,
 * which would end the selection.
 *
 * Mobile only (`caps.touchGestures`): `outlineTouchDown` returns at once on the desktop, and for
 * anything but a finger (a Pencil keeps today's compat path, design-p11 §2.9). Stateless. */

export type OutlineTouchKind = { hold: "lift" | "menu" | null; swipe: boolean; tap: "extend" | null };

/** The outline's leading edge a back swipe starts in (11.5). */
export const EDGE_ZONE_PX = 20;

/** The system's long-press (text selection, the loupe, the edit menu — 12.4) and Phase 12's bars,
 * whose buttons are taps. */
const EDITABLE = ".node-editor, textarea, input, [contenteditable], [data-selection-bar], .kb-bar";
/** The drag handle (with its finger-mode cell, 11.3). */
const GLYPH = ".glyph-slot, .prompt-line-bullet";
const ROW = ".node-row[data-node-id]";

/** Pure: what a finger press on the outline may become — the ownership table (first match wins;
 * Phase 12 inserts its rows above Phase 11's, the editable row staying first):
 *
 * | target                                   | hold                          | swipe        | tap    |
 * |------------------------------------------|-------------------------------|--------------|--------|
 * | an editable, or a bottom bar             | none (the system's)           | no           | —      |
 * | a row, a touch selection live (12.3)     | `lift` on a MEMBER's glyph    | as below     | extend, unless on the row's own button |
 * | a glyph or a prompt's bar                | `lift`                        | edge zone    | —      |
 * | anywhere else on a row                   | `menu`                        | edge zone    | —      |
 * | the background, an add row, `.bottom-add`| none                          | edge zone    | —      |
 *
 * While a selection is live a still press of ANY length off a member's glyph is a tap (no
 * recognizer holds there, so no hold claims it) and extends like a quick one; a held member's glyph
 * lifts the whole block (`dragGesture` reads `selectionIds()` at the lift). */
export function classifyOutlineTouch(t: {
  /** In the live row editor, a note textarea, any input — or on Phase 12's bars. */
  inEditable: boolean;
  /** On a glyph or a prompt's bar (with their cells). */
  inGlyph: boolean;
  /** The row it is in (`.node-row[data-node-id]`), if any. */
  rowNodeId: string | null;
  /** clientX − `.outline-scroll`'s left edge. */
  xFromLeading: number;
  /** Phase 12.3: a touch selection is live, and whether this row is one of its members (its
   * `selectionIds()`). Absent: none live. */
  selection?: { live: boolean; member: boolean };
  /** On one of the row's own buttons — its chevron, +, zoom or ⋯ (Phase 11's cells make the touched
   * element the control itself). Absent: false. */
  inRowButton?: boolean;
}): OutlineTouchKind {
  if (t.inEditable) return { hold: null, swipe: false, tap: null };
  const swipe = t.xFromLeading <= EDGE_ZONE_PX;
  // Phase 12.3's row, directly after the editable one: while a touch selection is live a row's
  // long-press must never open the menu (opening it ends the selection), so it comes BEFORE
  // Phase 11's glyph and row rows.
  if (t.selection?.live && t.rowNodeId !== null) {
    return { hold: t.inGlyph && t.selection.member ? "lift" : null, swipe, tap: t.inRowButton ? null : "extend" };
  }
  if (t.inGlyph) return { hold: "lift", swipe, tap: null };
  if (t.rowNodeId !== null) return { hold: "menu", swipe, tap: null };
  return { hold: null, swipe, tap: null };
}

/** One press's classification, made at its FIRST decision (a hold, a move or a tap): from the
 * pointerdown's target — or, for the press that stamped finger mode (the first finger after
 * trackpad use), from `elementFromPoint(start)`, because its pointerdown was hit-tested before the
 * finger-mode cells existed (D11.10). The pointerdown only RECORDS (rule 3): the target, the start
 * and whether it stamped; nothing is read from the layout until a decision needs it. */
interface Press {
  host: Element;
  target: EventTarget | null;
  /** The pointerdown's point and whether it stamped finger mode — what a claim carries, kept here
   * for a tap, which gets no claim. */
  start: { x: number; y: number };
  stamped: boolean;
  decided: { kind: OutlineTouchKind; nodeId: string | null } | null;
}

/** A row's own controls: its chevron, +, zoom and ⋯ (a tap on one is never consumed). */
const ROW_BUTTON = ".node-row[data-node-id] button";

function decide(p: Press, at: { stamped: boolean; start: { x: number; y: number } } = p): { kind: OutlineTouchKind; nodeId: string | null } {
  if (p.decided) return p.decided;
  const hit = at.stamped ? document.elementFromPoint(at.start.x, at.start.y) : p.target;
  const el = hit instanceof Element ? hit : hit instanceof Node ? hit.parentElement : null;
  const nodeId = (el?.closest(ROW) as HTMLElement | null)?.dataset.nodeId ?? null;
  const live = useTouchSelect.getState().live;
  p.decided = {
    kind: classifyOutlineTouch({
      inEditable: !!el?.closest(EDITABLE),
      inGlyph: !!el?.closest(GLYPH),
      rowNodeId: nodeId,
      xFromLeading: at.start.x - p.host.getBoundingClientRect().left,
      selection: { live, member: live && nodeId !== null && selectionIds().includes(nodeId) },
      inRowButton: !!el?.closest(ROW_BUTTON),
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

/** Pure: whether a move claims the phone drawer's swipe-to-close (Phase 13, D13.25 (c)) — the back
 * swipe's rule mirrored: LEFTWARD and at least twice as far across as down. The drawer's `dismiss`
 * recognizer (FocusPane) asks it once the finger is 10 px from its start. */
export function paneSwipeClaims(dx: number, dy: number): boolean {
  return swipeClaims(-dx, dy);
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
        // The iPhone has no row menu (Ryan, 2026-12-04): a long-press on a row is the menu's old
        // Select — the touch selection starts on that row.
        if (idiom === "phone") {
          beginTouchSelection(nodeId);
          return;
        }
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
 * something either route should do), then the same `navigate` as ‹ and ⌘[, which keeps a live edit's
 * caret in a row the level draws and does nothing with an empty back; a live touch selection (12.3)
 * ends first, as ‹ ends it, unless the back is empty. No visual until the end (the drill swap is
 * instant, as on the Mac); a touchcancel, a second finger, a pinch, the slot or Escape cancel it, doing
 * nothing. */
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
          const ws = useWindowState.getState();
          // A live touch selection ends with a committed swipe that goes back, as the TopBar's ‹
          // ends it (its compat press is outside the selection), so the bar never offers a block
          // Delete over rows the level change hid (Phase 12 review R11). With nothing to go back
          // to the swipe does nothing, so it ends nothing either.
          if (ws.back.length > 0 && useTouchSelect.getState().live) endTouchSelection();
          if (isAnimating()) endAnimNow();
          navigate(() => ws.goBack());
        },
        cancel() {},
      });
    },
  };
}

/** Tap-to-extend (12.3, D12.9): while a touch selection is live, a finger TAP on a row moves the
 * selection's far end there — `start(anchor, tapped)`, exactly RowEditor's shift-click branch with
 * the mode standing in for ⇧ — and is CONSUMED: the arena prevents its touchend, so no compat
 * mousedown, click, outside-press clear, focus, drill or toggle follows. The row is the one the
 * pointerdown named (iOS hit-tests a touch at the finger; only the synthetic click is ever
 * re-aimed, and it never comes). A tap is Phase 11's: lifted unclaimed within `SLOP_PX`, however
 * long it was held. Not live, or not a row (a row's own button, the background), it is not
 * consumed and takes the compat path as before. */
function extendRecognizer(p: Press): TouchRecognizer {
  return {
    name: "extend",
    tap() {
      if (!useTouchSelect.getState().live) return false;
      const d = decide(p);
      if (d.kind.tap !== "extend" || d.nodeId === null) return false;
      const s = useSelection.getState();
      if (!s.anchor) return false;
      s.start(s.anchor, d.nodeId);
      return true;
    },
  };
}

/** `.outline-scroll`'s capture-phase pointerdown, touch only (`caps.touchGestures`): hands the
 * press to the arena with the outline's recognizers. Records and installs listeners only (rule 3). */
export function outlineTouchDown(e: React.PointerEvent): void {
  if (!caps.touchGestures || e.pointerType !== "touch") return;
  const p: Press = { host: e.currentTarget, target: e.target, start: { x: e.clientX, y: e.clientY }, stamped: stampedBy(e.pointerId), decided: null };
  const recognizers = [liftRecognizer(p), menuRecognizer(p), swipeRecognizer(p)];
  if (caps.touchSelection) recognizers.push(extendRecognizer(p));
  watchTouchPress(e.nativeEvent, e.currentTarget, recognizers);
}
