// @vitest-environment happy-dom
// The cancels at a phone page's layout switch (Phase 15, design-p15 D15.4, `lib/switchCancels.ts`):
// the touch arena's live press and the live-press slot's session, at a resize that moves the page's
// width by more than a few px and at either line's crossing — over the REAL arena and pointer session
// (a fresh generation per test, touchPress.test's own scaffolding), the lines' subscriptions stood in.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TouchClaim, TouchRecognizer } from "./touchPress";

const lines = vi.hoisted(() => ({ pane: new Set<() => void>(), sheets: new Set<() => void>() }));
vi.mock("./platform", async (importOriginal) => {
  const m = await importOriginal<typeof import("./platform")>();
  return {
    ...m,
    caps: Object.freeze({ ...m.caps, touchGestures: true }),
    onWidthClassChange: (cb: () => void) => {
      lines.pane.add(cb);
      return () => lines.pane.delete(cb);
    },
    onPhoneSheetsChange: (cb: () => void) => {
      lines.sheets.add(cb);
      return () => lines.sheets.delete(cb);
    },
  };
});
vi.mock("./api", () => ({ api: { hapticLift: async () => {} } }));

type Arena = typeof import("./touchPress");
type Session = typeof import("./pointerSession");
type Cancels = typeof import("./switchCancels");

async function fresh(): Promise<{ T: Arena; P: Session; C: Cancels }> {
  vi.resetModules();
  const T = await import("./touchPress");
  const P = await import("./pointerSession");
  const C = await import("./switchCancels");
  return { T, P, C };
}

let frames: FrameRequestCallback[] = [];
const flushFrames = () => {
  for (const cb of frames.splice(0)) cb(0);
};
let width = 382;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  width = 382;
  Object.defineProperty(window, "innerWidth", { configurable: true, get: () => width });
  document.body.innerHTML = "";
  lines.pane.clear();
  lines.sheets.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as { innerWidth?: number }).innerWidth;
});

/** A host with a node, wired as the app wires the outline's scroller. */
function host(T: Arena, recognizers: () => TouchRecognizer[]) {
  const h = document.createElement("div");
  const node = document.createElement("span");
  h.appendChild(node);
  document.body.appendChild(h);
  T.installTouchHost(h);
  h.addEventListener("pointerdown", (e) => T.watchTouchPress(e as PointerEvent, h, recognizers()), { capture: true });
  return node;
}
const fingerDown = (node: EventTarget, id = 7, x = 100, y = 100) => {
  node.dispatchEvent(new PointerEvent("pointerdown", { pointerId: id, pointerType: "touch", isPrimary: true, clientX: x, clientY: y, button: 0, buttons: 1, bubbles: true, cancelable: true }));
  const t = new Touch({ identifier: id, target: node as Element, clientX: x, clientY: y });
  node.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [t], changedTouches: [t] }));
};
/** A hold recognizer — the row menu's or the glyph lift's shape — logging its hold, its frame and its abort. */
function holdRec(P: Session, log: string[]): TouchRecognizer {
  return {
    name: "lift",
    hold(_at, c: TouchClaim) {
      log.push("hold");
      const end = P.trackPress(c.source, { move: () => {}, up: () => (log.push("up"), c.end()), cancel: () => (log.push("cancel"), c.end()) });
      const release = P.claimLivePress(() => (log.push("slot-abort"), end(), c.end()));
      c.afterFrame(() => {
        log.push("frame");
        c.lifted();
      });
      return () => {
        log.push("abort");
        end();
        release();
        c.end();
      };
    },
  };
}
const resizeTo = (w: number) => {
  width = w;
  window.dispatchEvent(new Event("resize"));
};

describe("resizeCancels", () => {
  it("a width move of more than SWITCH_CANCEL_PX (4) cancels — the Duo's 382 ⇄ 867 ⇄ 669 — and nothing less, nor a height-only resize", async () => {
    const { C } = await fresh();
    expect(C.SWITCH_CANCEL_PX).toBe(4);
    expect(C.resizeCancels(382, 867)).toBe(true);
    expect(C.resizeCancels(867, 669)).toBe(true);
    expect(C.resizeCancels(669, 382)).toBe(true);
    expect(C.resizeCancels(382, 387)).toBe(true);
    expect(C.resizeCancels(382, 386)).toBe(false);
    expect(C.resizeCancels(382, 382)).toBe(false);
  });
});

describe("installSwitchCancels", () => {
  it("a long-press in progress when the phone opens never fires: the timer is cleared at the resize (no row menu, no lift)", async () => {
    const { T, P, C } = await fresh();
    C.installSwitchCancels();
    const log: string[] = [];
    const node = host(T, () => [holdRec(P, log)]);
    fingerDown(node);
    vi.advanceTimersByTime(200);
    resizeTo(867);
    vi.advanceTimersByTime(800);
    flushFrames();
    expect(log).toEqual([]);
    expect(T.liveTouch()).toBeNull();
  });

  it("a height-only resize (the soft keyboard, Picture in Picture) cancels nothing: the hold claims at 500 ms", async () => {
    const { T, P, C } = await fresh();
    C.installSwitchCancels();
    const log: string[] = [];
    const node = host(T, () => [holdRec(P, log)]);
    fingerDown(node);
    vi.advanceTimersByTime(200);
    resizeTo(382);
    resizeTo(384);
    vi.advanceTimersByTime(300);
    flushFrames();
    expect(log).toEqual(["hold", "frame"]);
  });

  it("a claimed lift (a reorder in progress) is aborted at the switch, before the layout changes under it", async () => {
    const { T, P, C } = await fresh();
    C.installSwitchCancels();
    const log: string[] = [];
    const node = host(T, () => [holdRec(P, log)]);
    fingerDown(node);
    vi.advanceTimersByTime(500);
    flushFrames();
    expect(log).toEqual(["hold", "frame"]);
    resizeTo(669);
    expect(log).toContain("abort");
    expect(T.liveTouch()).toBeNull();
  });

  it("a mouse's (or any) session holding the live-press slot — a grip resize, a sweep — is aborted at the switch", async () => {
    const { P, C } = await fresh();
    C.installSwitchCancels();
    const aborted: string[] = [];
    P.claimLivePress(() => aborted.push("grip"));
    resizeTo(867);
    expect(aborted).toEqual(["grip"]);
    // Nothing is left in the slot: the next switch aborts nothing.
    resizeTo(382);
    expect(aborted).toEqual(["grip"]);
  });

  it("either line crossed cancels too (the media query's change), and a removed install hears nothing", async () => {
    const { P, C } = await fresh();
    const off = C.installSwitchCancels();
    const aborted: string[] = [];
    P.claimLivePress(() => aborted.push("a"));
    for (const cb of [...lines.pane]) cb();
    P.claimLivePress(() => aborted.push("b"));
    for (const cb of [...lines.sheets]) cb();
    expect(aborted).toEqual(["a", "b"]);
    off();
    P.claimLivePress(() => aborted.push("c"));
    resizeTo(867);
    expect(lines.pane.size + lines.sheets.size).toBe(0);
    expect(aborted).toEqual(["a", "b"]);
  });
});
