/** The spike's self-running frame benchmark — Phase 1, step 1.6(c) of the mobile plan.
 *
 * It drives the app's OWN gesture paths (the controller wrappers and the store commands
 * the keyboard uses), so the animations measured are the shipping ones: the collapse
 * drawer, the glyph kind morph, the Tab glide, the ⌥↑/↓ reorder, and scrolling through
 * the ~11k-node demo outline. Each runs under a rAF sampler.
 *
 * rAF pacing measures MAIN-THREAD health: a frame that blows its budget is jank the
 * user sees, while a CSS transform/opacity animation composites off the main thread.
 * The same caveat as `state/perfMeter.ts`. A first idle sample reads the rAF ceiling
 * (60 or 120 Hz), so the budgets are judged against what the webview actually runs at.
 *
 * Every mutation it makes is put back (kind restored, outdent after indent, reorder
 * reversed, collapse re-opened), in the sandbox store only — never anywhere real. */

import { api } from "../lib/api";
import { mirror } from "../state/mirror";
import { setKindGuarded, toggleCollapse, visibleRows } from "../state/controller";
import { useWindowState } from "../state/windowState";
import type { NodeKind } from "../lib/types";
import { spikeLog, flush } from "./log";

export interface FrameStats {
  label: string;
  frames: number;
  ms: number;
  avg: number;
  p95: number;
  max: number;
  /** Frames over 1.5× the measured idle frame time — visibly late frames. */
  late: number;
  note?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sample rAF deltas while `drive` runs and for `ms` after it starts. */
async function sample(
  label: string,
  ms: number,
  idleFrame: number,
  drive?: () => unknown,
): Promise<FrameStats> {
  const deltas: number[] = [];
  let last = 0;
  const start = performance.now();
  await new Promise<void>((resolve) => {
    const tick = (now: number) => {
      if (last) deltas.push(now - last);
      last = now;
      if (now - start < ms) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
    if (drive) void Promise.resolve().then(drive);
  });
  // The first delta spans from the idle frame before the sample began: noise.
  const f = deltas.slice(1);
  const n = f.length || 1;
  const total = f.reduce((a, b) => a + b, 0);
  const sorted = [...f].sort((a, b) => a - b);
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const stats: FrameStats = {
    label,
    frames: f.length,
    ms: Math.round(total),
    avg: r1(total / n),
    p95: r1(sorted[Math.min(f.length - 1, Math.floor(f.length * 0.95))] ?? 0),
    max: r1(sorted[f.length - 1] ?? 0),
    late: f.filter((d) => d > idleFrame * 1.5).length,
  };
  spikeLog("bench", { ...stats });
  return stats;
}

/** Rows painted inside the scroller's viewport right now, with their flatten rows. */
function onScreenRows() {
  const scroller = document.querySelector(".outline-scroll") as HTMLElement | null;
  if (!scroller) return [];
  const view = scroller.getBoundingClientRect();
  const rows = visibleRows();
  const out: { nodeId: string; hasChildren: boolean; isCollapsed: boolean; depth: number }[] =
    [];
  for (const el of scroller.querySelectorAll<HTMLElement>(".vrow[data-index]")) {
    const r = el.getBoundingClientRect();
    if (r.top < view.top + 40 || r.bottom > view.bottom - 40) continue;
    const row = rows[Number(el.dataset.index)];
    if (row && row.kind === "node") out.push(row);
  }
  return out;
}

export async function runBench(onStep?: (s: FrameStats) => void): Promise<FrameStats[]> {
  const out: FrameStats[] = [];
  const push = (s: FrameStats) => {
    out.push(s);
    onStep?.(s);
  };
  spikeLog("bench-start", {
    nodes: mirror.nodeCount(),
    w: window.innerWidth,
    h: window.innerHeight,
    dpr: window.devicePixelRatio,
  });
  const hide = () => useWindowState.getState().hideCompleted;

  // The ceiling: what the webview's rAF runs at with nothing moving.
  const idle = await sample("idle", 1200, 1000 / 60);
  const idleFrame = Math.max(idle.avg, 1000 / 120);
  idle.note = `${Math.round(1000 / idleFrame)} Hz ceiling`;
  push(idle);

  const scroller = document.querySelector(".outline-scroll") as HTMLElement | null;

  // Collapse drawer: a single-node toggle on a visible parent, then open it again.
  const parent = onScreenRows().find((r) => r.hasChildren && !r.isCollapsed);
  if (parent) {
    push(await sample("collapse drawer", 700, idleFrame, () => toggleCollapse(parent.nodeId)));
    await sleep(200);
    push(await sample("expand drawer", 700, idleFrame, () => toggleCollapse(parent.nodeId)));
    await sleep(300);
  } else push({ ...(await sample("collapse drawer", 10, idleFrame)), note: "no parent on screen" });

  // Glyph kind morph: bullet ↔ checkbox scales, to/from a prompt cross-fades.
  const leaf = onScreenRows().find((r) => {
    const k = mirror.get(r.nodeId)?.kind;
    return !r.hasChildren && (k === "bulletPoint" || k === "checkbox");
  });
  if (leaf) {
    const orig = mirror.get(leaf.nodeId)!.kind as NodeKind;
    const other: NodeKind = orig === "checkbox" ? "bulletPoint" : "checkbox";
    push(await sample(`kind morph ${orig}→${other}`, 600, idleFrame, () => setKindGuarded(leaf.nodeId, other)));
    push(await sample(`kind morph ${other}→prompt`, 600, idleFrame, () => setKindGuarded(leaf.nodeId, "promptDraft")));
    push(await sample(`kind morph prompt→${orig}`, 600, idleFrame, () => setKindGuarded(leaf.nodeId, orig)));
    await sleep(300);
  }

  // Tab glide: indent a visible row under its previous sibling, then outdent it back.
  const rows = onScreenRows();
  const glide = rows.find((r, i) => {
    if (i === 0 || r.hasChildren) return false;
    const rec = mirror.get(r.nodeId);
    const sibs = mirror.childrenOf(rec?.parent ?? null);
    return sibs.indexOf(r.nodeId) > 0;
  });
  if (glide) {
    push(await sample("tab glide (indent)", 600, idleFrame, () => api.indent(glide.nodeId, hide())));
    await sleep(200);
    push(await sample("tab glide (outdent)", 600, idleFrame, () => api.outdent(glide.nodeId)));
    await sleep(300);
  }

  // ⌥↓ / ⌥↑ reorder: a one-row swap and back.
  const mover = onScreenRows().find((r) => {
    const rec = mirror.get(r.nodeId);
    const sibs = mirror.childrenOf(rec?.parent ?? null);
    const i = sibs.indexOf(r.nodeId);
    return i >= 0 && i < sibs.length - 1;
  });
  if (mover) {
    push(await sample("reorder ⌥↓", 450, idleFrame, () => api.moveBy(mover.nodeId, 1, hide())));
    await sleep(150);
    push(await sample("reorder ⌥↑", 450, idleFrame, () => api.moveBy(mover.nodeId, -1, hide())));
    await sleep(300);
  }

  // Scrolling. A steady programmatic scroll at a brisk trackpad speed, then jumps far
  // through the list (every jump mounts a fresh virtualizer window) — the main-thread
  // work a finger or trackpad scroll through 11k nodes makes.
  if (scroller) {
    const top0 = scroller.scrollTop;
    const speed = 3000; // px/s
    push(
      await sample("scroll 3000px/s", 3000, idleFrame, () => {
        const t0 = performance.now();
        const step = (now: number) => {
          scroller.scrollTop = top0 + ((now - t0) / 1000) * speed;
          if (now - t0 < 3000) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    );
    push(
      await sample("scroll jumps ×12", 2400, idleFrame, async () => {
        const max = scroller.scrollHeight - scroller.clientHeight;
        for (let i = 1; i <= 12; i++) {
          scroller.scrollTop = Math.round((max * ((i * 7) % 12)) / 12);
          await sleep(180);
        }
      }),
    );
    scroller.scrollTop = top0;
  }

  spikeLog("bench-end", { steps: out.length });
  await flush();
  return out;
}
