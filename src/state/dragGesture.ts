import { api } from "../lib/api";
import { claimLivePress, PressMark, trackPress, type PressSource } from "../lib/pointerSession";
import type { TouchClaim, TouchPoint } from "../lib/touchPress";
import { OutlineLayout } from "../lib/layout";
import { caps } from "../lib/platform";
import type { NodeKind } from "../lib/types";
import { endAnimNow, isAnimating, suppressGlideOnce } from "./collapseAnim";
import { caretInSubtree, drillInto, toggleCompleted, visibleRows } from "./controller";
import { projectDrop, useDrag, type DropCandidate } from "./drag";
import { mirror } from "./mirror";
import { selectionIds, useSelection } from "./selection";
import { trackerChipOf } from "./tracker";
import { useWindowState } from "./windowState";

/** The glyph's press machine (see `armGlyph` below) and the edge auto-scroll and drag
 * geometry it shares with the multi-select sweep. */

const DRAG_THRESHOLD = 4;
const EDGE_BAND = 44;
const EDGE_SPEED = 14;

/** Published by OutlineView each render — the geometry the projection needs. */
export interface DragEnv {
  scrollEl: HTMLElement | null;
  /** minY/maxY (content space) for every flattened row id, node rows only. */
  getFrames: () => Map<string, { minY: number; maxY: number }>;
}

let env: DragEnv = { scrollEl: null, getFrames: () => new Map() };

export function publishDragEnv(e: DragEnv) {
  env = e;
}

/** The outline geometry both pointer gestures project against (reorder drag and
 * multi-select drag) — always the LIVE publication, never a captured copy. */
export function dragEnv(): DragEnv {
  return env;
}

export function contentY(clientY: number): number {
  const el = env.scrollEl;
  if (!el) return clientY;
  const rect = el.getBoundingClientRect();
  return clientY - rect.top + el.scrollTop;
}

/** Edge auto-scroll for a live pointer gesture: while the pointer sits in the scroller's
 * top/bottom band, scroll it and re-run the caller's projection (the pointer hasn't
 * moved, but the content under it has). The scroller is `el` — the focus pane's for its
 * handle (Phase 11.6) — or, by default, the outline's: `env.scrollEl` read at EVERY tick, so a
 * drag follows an OutlineView remount's republished scroller (never a captured copy). Its bands
 * are measured against the scroller's box, also per tick (Phase 12.2 clamps the bottom one under
 * the soft keyboard). Returns the stopper. */
export function startEdgeAutoScroll(
  getClientY: () => number,
  onScroll: () => void,
  scroller?: HTMLElement | null,
): () => void {
  const id = window.setInterval(() => {
    const el = scroller ?? env.scrollEl;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const y = getClientY();
    let delta = 0;
    if (y < rect.top + EDGE_BAND) delta = -EDGE_SPEED;
    else if (y > rect.bottom - EDGE_BAND) delta = EDGE_SPEED;
    if (delta !== 0) {
      el.scrollTop += delta;
      onScroll();
    }
  }, 16);
  return () => window.clearInterval(id);
}

function buildCandidates(subtree: Set<string>): DropCandidate[] {
  const frames = env.getFrames();
  const out: DropCandidate[] = [];
  for (const row of visibleRows()) {
    if (row.kind !== "node") continue;
    if (subtree.has(row.nodeId)) continue;
    const f = frames.get(row.id);
    const rec = mirror.get(row.nodeId);
    if (!f || !rec) continue;
    out.push({
      nodeId: row.nodeId,
      parent: rec.parent,
      kind: rec.kind,
      depth: row.depth,
      minY: f.minY,
      midY: (f.minY + f.maxY) / 2,
      maxY: f.maxY,
    });
  }
  return out;
}

/** The glyph's press machine — a MOUSE arms it at pointerdown, every other press at the
 * compat mousedown (`lib/pointerSession.ts`): a still press-and-release is a CLICK (bullet →
 * drill, checkbox → toggle complete); moving past a threshold becomes a DRAG driving the
 * drop projection. Dragging a member of the live multi-selection drags the BLOCK. Escape
 * and a pointercancel abort a drag (nothing commits, and a cancelled still press does
 * nothing either).
 *
 * A finger's long-press enters the same machine already LIFTED (`armGlyphHeld`, Phase 11.2): the
 * touch arena claimed the press at 500 ms, so it starts from the finger's position AT THE CLAIM,
 * its lift cue (the desktop's own drag visuals) comes in the claim's frame, and a lift released
 * where it was picked up is "put back" — nothing happens, never the still click's drill or
 * toggle. */

let abortGlyph: (() => void) | null = null;
const glyphMark = new PressMark();

function armGlyph(
  src: PressSource,
  startClientX: number,
  startClientY: number,
  nodeId: string,
  depth: number,
  kind: NodeKind,
  held: { claim: TouchClaim } | null = null,
): () => void {
  // A live press here is stale (its release was lost): drop it, commit nothing. Then the one
  // live-press slot: a live session of any OTHER gesture is aborted too (Phase 11.0).
  abortGlyph?.();
  const releaseSlot = claimLivePress(() => abort());
  let dragging = false;
  /** A held press moved more than DRAG_THRESHOLD from the claim point (sticky): only then is its
   * release a drop. */
  let movedPastThreshold = false;
  let lastClientX = startClientX;
  let lastClientY = startClientY;
  let stopAutoScroll: (() => void) | null = null;

  const s = () => useWindowState.getState();

  const beginDrag = () => {
    dragging = true;
    const sel = selectionIds();
    const block = sel.includes(nodeId) ? sel : [nodeId];
    const subtree = new Set<string>();
    for (const b of block) for (const d of mirror.descendants(b)) subtree.add(d);
    const rec = mirror.get(nodeId);
    const ghost =
      block.length > 1
        ? `${block.length} items`
        : (rec?.text || "•").slice(0, 60);
    // A single node's ghost carries its tracker chip, as its row does (Project Tracker step 2.3);
    // a block's "N items" carries none.
    const chip = block.length > 1 ? null : trackerChipOf(nodeId);
    useDrag
      .getState()
      .begin(
        nodeId,
        depth,
        startClientX,
        contentY(startClientY),
        subtree,
        block,
        ghost,
        { touch: held !== null, chip },
      );
    stopAutoScroll = startEdgeAutoScroll(() => lastClientY, reproject);
  };

  const reproject = () => {
    const d = useDrag.getState();
    const fontSize = s().fontSize;
    const step = OutlineLayout.indentPerLevel * OutlineLayout.scale(fontSize);
    const projection = projectDrop(
      buildCandidates(d.subtree),
      contentY(lastClientY),
      lastClientX - startClientX,
      d.grabbedDepth,
      step,
      s().drill !== null,
      (id) => mirror.get(id)?.parent ?? null,
    );
    d.update(lastClientX, lastClientY, projection);
  };

  const onMove = (ev: MouseEvent) => {
    lastClientX = ev.clientX;
    lastClientY = ev.clientY;
    if (held) {
      // Lifted already: a move only records until the claim's frame has begun the drag (the
      // frame projects from the latest point), and then reprojects.
      if (Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) > DRAG_THRESHOLD) movedPastThreshold = true;
      if (dragging) reproject();
      return;
    }
    if (!dragging) {
      const dist = Math.hypot(
        ev.clientX - startClientX,
        ev.clientY - startClientY,
      );
      if (dist > DRAG_THRESHOLD) beginDrag();
    }
    if (dragging) reproject();
  };

  let endPress = () => {};
  const cleanup = () => {
    endPress();
    window.removeEventListener("keydown", onKey, true);
    stopAutoScroll?.();
    if (abortGlyph === abort) abortGlyph = null;
    releaseSlot();
    // Whatever ended the session, a claim's frame still pending is dropped (D11.22).
    held?.claim.end();
  };

  /** Escape, a pointercancel, or a new press while this one is still live: put the outline
   * back as it was, commit nothing — no drop, and no still-click action either. */
  const abort = () => {
    cleanup();
    if (dragging) useDrag.getState().reset();
  };

  const onKey = (ev: KeyboardEvent) => {
    // A held press takes Escape before its frame too (D11.22): it is lifted from the claim on.
    if (ev.key === "Escape" && (dragging || held)) {
      ev.preventDefault();
      ev.stopPropagation();
      abort();
    }
  };

  const onUp = () => {
    cleanup();
    if (held && (!dragging || !movedPastThreshold)) {
      // Put back (Q4): released where it was picked up — or before its frame lifted it at all —
      // so nothing happens: no drop, no drill, no toggle.
      if (dragging) useDrag.getState().reset();
      return;
    }
    if (!dragging) {
      // A still click: bullet/prompt → drill in; checkbox → toggle complete.
      if (kind === "checkbox") void toggleCompleted(nodeId);
      else if (kind !== "line") drillInto(nodeId);
      return;
    }
    const d = useDrag.getState();
    const proj = d.projection;
    const block = d.block;
    d.reset();
    if (!proj) return;
    // A drop already tells the whole story — marker, ghost, dimmed row — so the row
    // should simply BE at the projected spot when the drag ends, not fly there after.
    // Armed unconditionally: the seam now sees EVERY structural delta, so a same-parent
    // drop reaches it as a reorder and drains the suppression — it can no longer leak
    // into the next Tab. And it must be armed either way, or the settle would animate
    // and disagree with the drop marker, whose projection frames are un-animated.
    suppressGlideOnce();
    // Mobile: a row being edited inside the moved rows must stay drawn through the delta, or its editor is
    // gone before the answer's expand brings it back. The first-child drop is the one that names a parent.
    // A refused drop leaves that parent open.
    if (caps.caretSameStep && proj.parentId !== null && proj.afterId === null && block.some(caretInSubtree)) useWindowState.getState().expandMany([proj.parentId]);
    void (async () => {
      const out =
        block.length > 1
          ? await api.moveBlockTo(block, proj.parentId, proj.afterId)
          : await api.moveTo(nodeId, proj.parentId, proj.afterId);
      if (out.expand.length > 0) useWindowState.getState().expandMany(out.expand);
      useSelection.getState().refresh();
    })();
  };

  endPress = trackPress(src, { move: onMove, up: onUp, cancel: abort });
  window.addEventListener("keydown", onKey, true);
  abortGlyph = abort;
  if (held) {
    // The lift cue, in the claim's frame and only while its press is still live (D11.21, D11.22):
    // a running animation ended (the projection reads un-animated frames — touch gets no glyph
    // mousedown, where a mouse ends it), the desktop's own drag visuals (the subtree dimmed, the
    // ghost), the drop marker at once at the row's own place, then the claim told it lifted.
    held.claim.afterFrame(() => {
      if (isAnimating()) endAnimNow();
      beginDrag();
      reproject();
      held.claim.lifted();
    });
  }
  return abort;
}

/** A glyph LIFTED by a finger's long-press (Phase 11.2): the same machine as `armGlyph`, entered
 * already dragging. Called from the touch arena's `lift` recognizer in its claim's timer task,
 * finger down: this task only installs the session (its `trackPress` on the claim's touch source,
 * the Escape listener, the live-press slot); the lift cue runs in `claim.afterFrame`. `at` is the
 * finger's position at the claim, so the slop it drifted during the hold never becomes a depth
 * change. Returns the session's abort (the arena runs it on a second finger, a pinch or the slot;
 * Escape, a pointercancel, a lost capture and the orphan rule reach it too). */
export function armGlyphHeld(claim: TouchClaim, at: TouchPoint, nodeId: string, depth: number, kind: NodeKind): () => void {
  return armGlyph(claim.source, at.x, at.y, nodeId, depth, kind, { claim });
}

/** The glyph's pointerdown: a MOUSE arms the machine here. Records and listens only — it
 * never `preventDefault`s (that would silence the compat mousedown below, and with it the
 * window's outside-press clear) and never touches the DOM (a re-render that detached the
 * glyph would send the mousedown to a node no longer in the document). */
export function glyphPointerDown(
  e: React.PointerEvent,
  nodeId: string,
  depth: number,
  kind: NodeKind,
) {
  if (e.button !== 0 || e.pointerType !== "mouse") return;
  glyphMark.set(e);
  armGlyph({ pointerId: e.pointerId }, e.clientX, e.clientY, nodeId, depth, kind);
}

/** The compat mousedown (a mouse press gets one right after its pointerdown; a finger's tap
 * only once it lifts): keeps the caret and starts no native text selection
 * (`preventDefault`), ends a running animation, and arms the machine for a press no
 * pointerdown armed — a finger's tap on the iPad, a left press under a held middle button,
 * a press after a lost release. `endAnimNow()` stays HERE and not in the pointerdown: it
 * flushes a teardown, and a pointerdown handler must never risk detaching the node it was
 * pressed on. */
export function glyphMouseDown(
  e: React.MouseEvent,
  nodeId: string,
  depth: number,
  kind: NodeKind,
) {
  if (e.button !== 0) return;
  e.preventDefault();
  // The drop projection reads the virtualizer's (un-animated) frames, so never let a
  // gesture start against rows that are still mid-glide.
  if (isAnimating()) endAnimNow();
  if (!glyphMark.take(e)) armGlyph("mouse", e.clientX, e.clientY, nodeId, depth, kind);
}

// Module-level state must never be split across HMR generations — a hot update that
// swapped this module would strand components on a fresh empty instance. Decline hot
// updates so edits here trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
