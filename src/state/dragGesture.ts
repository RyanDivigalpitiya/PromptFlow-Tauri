import { api } from "../lib/api";
import { claimLivePress, PressMark, trackPress, type PressSource } from "../lib/pointerSession";
import { OutlineLayout } from "../lib/layout";
import type { NodeKind } from "../lib/types";
import { endAnimNow, isAnimating, suppressGlideOnce } from "./collapseAnim";
import { drillInto, toggleCompleted, visibleRows } from "./controller";
import { projectDrop, useDrag, type DropCandidate } from "./drag";
import { mirror } from "./mirror";
import { selectionIds, useSelection } from "./selection";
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

/** Edge auto-scroll for a live pointer gesture: while the pointer sits in the outline's
 * top/bottom band, scroll it and re-run the caller's projection (the pointer hasn't
 * moved, but the content under it has). Returns the stopper. */
export function startEdgeAutoScroll(
  getClientY: () => number,
  onScroll: () => void,
): () => void {
  const id = window.setInterval(() => {
    const el = env.scrollEl;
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
 * nothing either). */

let abortGlyph: (() => void) | null = null;
const glyphMark = new PressMark();

function armGlyph(
  src: PressSource,
  startClientX: number,
  startClientY: number,
  nodeId: string,
  depth: number,
  kind: NodeKind,
) {
  // A live press here is stale (its release was lost): drop it, commit nothing. Then the one
  // live-press slot: a live session of any OTHER gesture is aborted too (Phase 11.0).
  abortGlyph?.();
  const releaseSlot = claimLivePress(() => abort());
  let dragging = false;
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
  };

  /** Escape, a pointercancel, or a new press while this one is still live: put the outline
   * back as it was, commit nothing — no drop, and no still-click action either. */
  const abort = () => {
    cleanup();
    if (dragging) useDrag.getState().reset();
  };

  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && dragging) {
      ev.preventDefault();
      ev.stopPropagation();
      abort();
    }
  };

  const onUp = () => {
    cleanup();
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
