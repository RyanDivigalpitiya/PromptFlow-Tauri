// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TouchClaim, TouchPoint } from "../lib/touchPress";

// The glyph's machine reaches Tauri and the store only through these; stubbed so the module loads
// in happy-dom and a drop has nothing real to call.
vi.mock("../lib/api", () => ({ api: { moveTo: vi.fn(async () => ({ expand: [] })), moveBlockTo: vi.fn(async () => ({ expand: [] })) } }));
vi.mock("./controller", () => ({ drillInto: vi.fn(), toggleCompleted: vi.fn(), visibleRows: () => [] }));
vi.mock("./windowState", () => ({ useWindowState: { getState: () => ({ fontSize: 16, drill: null, expandMany: vi.fn() }) } }));
vi.mock("./selection", () => ({ selectionIds: () => [], useSelection: { getState: () => ({ refresh: vi.fn() }) } }));
vi.mock("./mirror", () => ({ mirror: { descendants: (id: string) => [id], get: () => undefined } }));
vi.mock("./collapseAnim", () => ({ endAnimNow: vi.fn(), isAnimating: () => false, suppressGlideOnce: vi.fn() }));
// The ghost's tracker chip (Project Tracker step 2.3) reads the tracker derived from the mirror,
// which the stub above does not carry: these presses' nodes are no project, stage or phase.
vi.mock("./tracker", () => ({ trackerChipOf: () => null }));

type G = typeof import("./dragGesture");
type D = typeof import("./drag");

async function fresh(): Promise<{ G: G; D: D }> {
  vi.resetModules();
  const G = await import("./dragGesture");
  const D = await import("./drag");
  return { G, D };
}

/** A scroller 0..200 tall: its edge bands are y < 44 and y > 156. */
function scroller(): HTMLElement {
  const el = document.createElement("div");
  el.getBoundingClientRect = () => ({ top: 0, bottom: 200, left: 0, right: 300, width: 300, height: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.useRealTimers();
});

describe("startEdgeAutoScroll", () => {
  it("without an element, scrolls the scroller published at each TICK — never a copy captured at the call", async () => {
    const { G } = await fresh();
    const a = scroller();
    const b = scroller();
    G.publishDragEnv({ scrollEl: a, getFrames: () => new Map() });
    const stop = G.startEdgeAutoScroll(() => 190, () => {});
    G.publishDragEnv({ scrollEl: b, getFrames: () => new Map() });
    vi.advanceTimersByTime(16);
    expect(b.scrollTop).toBeGreaterThan(0);
    expect(a.scrollTop).toBe(0);
    stop();
  });

  it("with an element, scrolls that element", async () => {
    const { G } = await fresh();
    const a = scroller();
    const pane = scroller();
    G.publishDragEnv({ scrollEl: a, getFrames: () => new Map() });
    const stop = G.startEdgeAutoScroll(() => 190, () => {}, pane);
    vi.advanceTimersByTime(16);
    expect(pane.scrollTop).toBeGreaterThan(0);
    expect(a.scrollTop).toBe(0);
    stop();
  });
});

/** A claim as the arena makes one: `afterFrame` queues its function and runs it at `flush()` only
 * while the claim is still live; `end()` makes it not live. */
function stubClaim() {
  let live = true;
  const queued: (() => void)[] = [];
  const end = vi.fn(() => {
    live = false;
  });
  const lifted = vi.fn();
  const claim: TouchClaim = {
    pointerId: 7,
    source: { pointerId: 7, touch: true, captureTo: null },
    node: null,
    start: { x: 50, y: 190, t: 0 },
    stamped: false,
    afterFrame: (fn) => void queued.push(fn),
    get live() {
      return live;
    },
    end,
    lifted,
  };
  const flush = () => {
    for (const fn of queued.splice(0)) if (live) fn();
  };
  return { claim, end, lifted, flush };
}

const pointer = (type: string, id: number, x: number, y: number, pointerType = "touch") =>
  window.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType, clientX: x, clientY: y, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1, bubbles: true }));

describe("a held glyph whose press ends before its claim's frame (D11.22)", () => {
  const AT: TouchPoint = { x: 50, y: 190, t: 0 }; // inside the scroller's bottom edge band
  const ends: [string, () => void][] = [
    ["a pointerup", () => pointer("pointerup", 7, 50, 190)],
    ["a pointercancel", () => pointer("pointercancel", 7, 50, 190)],
    ["an Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))],
  ];
  for (const [name, endIt] of ends) {
    it(`${name}: the frame never lifts — no ghost, no dim, no edge-scroll interval, the scroller still, lifted never told, the claim ended once`, async () => {
      const { G, D } = await fresh();
      const el = scroller();
      G.publishDragEnv({ scrollEl: el, getFrames: () => new Map() });
      const timers0 = vi.getTimerCount();
      const c = stubClaim();
      G.armGlyphHeld(c.claim, AT, "n1", 0, "bulletPoint");
      endIt();
      c.flush();
      vi.advanceTimersByTime(200);
      expect(D.useDrag.getState().nodeId).toBeNull();
      expect(D.useDrag.getState().subtree.size).toBe(0);
      expect(vi.getTimerCount()).toBe(timers0);
      expect(el.scrollTop).toBe(0);
      expect(c.lifted).not.toHaveBeenCalled();
      expect(c.end).toHaveBeenCalledTimes(1);
      // Nothing stranded: a mouse press afterwards arms and drags normally.
      const target = document.createElement("span");
      el.appendChild(target);
      G.glyphPointerDown({ button: 0, pointerType: "mouse", pointerId: 1, clientX: 60, clientY: 100, target } as unknown as React.PointerEvent, "n2", 0, "bulletPoint");
      pointer("pointermove", 1, 60, 130, "mouse");
      expect(D.useDrag.getState().nodeId).toBe("n2");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(D.useDrag.getState().nodeId).toBeNull();
    });
  }

  it("a claim still live at its frame lifts (the drag begun, the drop marker's projection made, lifted told once) — and an Escape after the frame still aborts it", async () => {
    const { G, D } = await fresh();
    const el = scroller();
    G.publishDragEnv({ scrollEl: el, getFrames: () => new Map() });
    const timers0 = vi.getTimerCount();
    const c = stubClaim();
    G.armGlyphHeld(c.claim, { x: 50, y: 100, t: 0 }, "n1", 0, "bulletPoint");
    c.flush();
    expect(D.useDrag.getState().nodeId).toBe("n1");
    expect(D.useDrag.getState().touch).toBe(true);
    expect(c.lifted).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(timers0 + 1); // the edge auto-scroll's interval
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(D.useDrag.getState().nodeId).toBeNull();
    expect(vi.getTimerCount()).toBe(timers0);
    expect(c.end).toHaveBeenCalledTimes(1);
  });
});
