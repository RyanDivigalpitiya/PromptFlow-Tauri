// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TouchClaim, TouchPoint, TouchRecognizer, TouchTrace } from "./touchPress";

// The arena is mobile-only (`caps.touchGestures`); vitest is the desktop, so the platform module
// answers that one capability as a touch device would. Nothing else changes.
vi.mock("./platform", async (importOriginal) => {
  const m = await importOriginal<typeof import("./platform")>();
  // `fingerEnded` and `stampedBy` spied (finger mode, Phase 11.1): the arena's node listeners call
  // the first, and a press asks the second at its pointerdown. The haptic (Phase 11, C11) is asked
  // for as on iOS, through a spied `api.hapticLift`.
  return { ...m, caps: Object.freeze({ ...m.caps, touchGestures: true, hapticLift: true }), fingerEnded: vi.fn(m.fingerEnded), fingerTouching: vi.fn(m.fingerTouching), stampedBy: vi.fn(m.stampedBy) };
});
const hapticLift = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./api", () => ({ api: { hapticLift } }));

type Arena = typeof import("./touchPress");
type Session = typeof import("./pointerSession");

/** A FRESH arena per test (its module state — the live press, the belt — starts empty), with the
 * pointer-session module of the same generation. */
async function fresh(): Promise<{ T: Arena; P: Session }> {
  vi.resetModules();
  const T = await import("./touchPress");
  const P = await import("./pointerSession");
  return { T, P };
}

// A stubbed rAF: frames run only when the test flushes them.
let frames: FrameRequestCallback[] = [];
const flushFrames = () => {
  for (const cb of frames.splice(0)) cb(0);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  document.body.innerHTML = "";
  hapticLift.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A host (`.outline-scroll`'s stand-in) with a node inside, wired as the app wires a host: the
 * up-front guards, and a capture pointerdown handler that hands each touch press to the arena. */
function host(T: Arena, recognizers: () => TouchRecognizer[]) {
  const h = document.createElement("div");
  const node = document.createElement("span");
  h.appendChild(node);
  document.body.appendChild(h);
  const remove = T.installTouchHost(h);
  const onDown = (e: Event) => T.watchTouchPress(e as PointerEvent, h, recognizers());
  h.addEventListener("pointerdown", onDown, { capture: true });
  return { h, node, remove: () => (remove(), h.removeEventListener("pointerdown", onDown, { capture: true })) };
}

const touchOf = (node: EventTarget, id: number, x: number, y: number) => new Touch({ identifier: id, target: node as Element, clientX: x, clientY: y });
/** A finger, as iOS sends one: pointer events AND touch events (each returns whether a touch event
 * was prevented). */
const finger = {
  pointer(type: string, at: EventTarget, id: number, x: number, y: number, extra: PointerEventInit = {}) {
    return at.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: "touch", isPrimary: true, clientX: x, clientY: y, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1, bubbles: true, cancelable: true, ...extra }));
  },
  touch(type: string, node: EventTarget, id: number, x: number, y: number, cancelable = true) {
    const t = touchOf(node, id, x, y);
    const ended = type === "touchend" || type === "touchcancel";
    return !node.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable, touches: ended ? [] : [t], changedTouches: [t] }));
  },
  down(node: EventTarget, id = 7, x = 100, y = 100, order: "pointer-first" | "touch-first" = "pointer-first") {
    if (order === "touch-first") finger.touch("touchstart", node, id, x, y);
    finger.pointer("pointerdown", node, id, x, y);
    if (order === "pointer-first") finger.touch("touchstart", node, id, x, y);
  },
  move(node: EventTarget, id: number, x: number, y: number) {
    finger.pointer("pointermove", node, id, x, y);
    return finger.touch("touchmove", node, id, x, y);
  },
  up(node: EventTarget, id: number, x: number, y: number) {
    finger.pointer("pointerup", node, id, x, y);
    return finger.touch("touchend", node, id, x, y);
  },
};

/** A hold recognizer whose session is a trackPress on the claim's source (as the glyph's and the
 * handle's are), its visible half in `afterFrame`; every call is logged. */
function holdRec(P: Session, log: string[], name = "lift") {
  let claim: TouchClaim | null = null;
  const r: TouchRecognizer = {
    name,
    hold(at, c) {
      claim = c;
      log.push(`hold@${Math.round(at.t)}`);
      const end = P.trackPress(c.source, {
        move: () => log.push("move"),
        up: () => {
          log.push("up");
          c.end();
        },
        cancel: () => {
          log.push("cancel");
          c.end();
        },
      });
      const release = P.claimLivePress(() => {
        log.push("slot-abort");
        end();
        c.end();
      });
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
  return { r, claim: () => claim };
}

function traces(T: Arena) {
  const out: TouchTrace[] = [];
  T.onTouchTrace((r) => out.push(r));
  return out;
}

describe("the arena: hold, move, order", () => {
  it("a still hold claims at 500 ms, not at 499", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(499);
    expect(log).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(log).toEqual(["hold@500"]);
    expect(T.liveTouch()).toEqual({ pointerId: 7, name: "lift", claimed: true });
  });

  it("a move past SLOP_PX before it cancels the hold and asks `move` once; with no taker the arena lets go and prevents nothing", async () => {
    const { T } = await fresh();
    const calls: string[] = [];
    const r: TouchRecognizer = { name: "x", hold: () => (calls.push("hold"), () => {}), move: () => (calls.push("move"), null) };
    const { node } = host(T, () => [r]);
    finger.down(node);
    expect(finger.move(node, 7, 100 + T.SLOP_PX, 100)).toBe(false); // inside the slop: nothing
    expect(calls).toEqual([]);
    expect(finger.move(node, 7, 100 + T.SLOP_PX + 1, 100)).toBe(false);
    expect(finger.move(node, 7, 140, 100)).toBe(false);
    vi.advanceTimersByTime(600);
    expect(calls).toEqual(["move"]);
    expect(T.liveTouch()).toBeNull();
    expect(finger.up(node, 7, 140, 100)).toBe(false);
  });

  it("asks recognizers in order; the first non-null answer wins", async () => {
    const { T } = await fresh();
    const calls: string[] = [];
    const a: TouchRecognizer = { name: "a", hold: () => (calls.push("a"), null) };
    const b: TouchRecognizer = { name: "b", hold: () => (calls.push("b"), () => {}) };
    const c: TouchRecognizer = { name: "c", hold: () => (calls.push("c"), () => {}) };
    const { node } = host(T, () => [a, b, c]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    expect(calls).toEqual(["a", "b"]);
    expect(T.liveTouch()?.name).toBe("b");
  });

  it("the claim flag comes first: each recognizer's arm already sees its press claimed, and one that declines leaves it unclaimed", async () => {
    const { T } = await fresh();
    const seen: unknown[] = [];
    const a: TouchRecognizer = { name: "a", hold: () => (seen.push(T.liveTouch()), null) };
    const b: TouchRecognizer = { name: "b", hold: () => (seen.push(T.liveTouch()), () => {}) };
    const { node } = host(T, () => [a, b]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    expect(seen).toEqual([
      { pointerId: 7, name: "a", claimed: true },
      { pointerId: 7, name: "b", claimed: true },
    ]);
    expect(T.liveTouch()).toEqual({ pointerId: 7, name: "b", claimed: true });
  });

  it("…and when every recognizer declines, the press stays unclaimed: its touchmove is not prevented", async () => {
    const { T } = await fresh();
    const { node } = host(T, () => [{ name: "a", hold: () => null }]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    expect(T.liveTouch()).toEqual({ pointerId: 7, name: null, claimed: false });
    expect(finger.move(node, 7, 101, 100)).toBe(false);
  });

  it("a pointercancel before the claim lets go: nothing prevented, the hold never fires", async () => {
    const { T } = await fresh();
    const calls: string[] = [];
    const { node } = host(T, () => [{ name: "x", hold: () => (calls.push("hold"), () => {}) }]);
    finger.down(node);
    finger.pointer("pointercancel", node, 7, 100, 100);
    expect(finger.touch("touchmove", node, 7, 100, 130, false)).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual([]);
    expect(finger.touch("touchend", node, 7, 100, 130)).toBe(false);
  });

  it("a claimed press prevents a cancelable touchmove and touchend at its node — even once the node has left the document; an unclaimed one prevents neither", async () => {
    const { T, P } = await fresh();
    const { r } = holdRec(P, []);
    const { node } = host(T, () => [r]);
    finger.down(node);
    expect(finger.touch("touchmove", node, 7, 101, 100)).toBe(false); // before the claim
    vi.advanceTimersByTime(500);
    expect(finger.touch("touchmove", node, 7, 102, 100)).toBe(true);
    node.remove();
    expect(finger.touch("touchmove", node, 7, 103, 100)).toBe(true);
    expect(finger.touch("touchend", node, 7, 103, 100)).toBe(true);
  });

  it("touchstart before pointerdown, and the reverse, both bind the node", async () => {
    for (const order of ["pointer-first", "touch-first"] as const) {
      const { T, P } = await fresh();
      const { r } = holdRec(P, []);
      const { node } = host(T, () => [r]);
      finger.down(node, 7, 100, 100, order);
      vi.advanceTimersByTime(500);
      expect(finger.touch("touchmove", node, 7, 101, 100), order).toBe(true);
    }
  });

  it("the clock is performance.now() at handling, not the events' timeStamp", async () => {
    const { T } = await fresh();
    let span: number | null = null;
    const r: TouchRecognizer = { name: "m", move: (from: TouchPoint, at: TouchPoint) => ((span = at.t - from.t), null) };
    const { node } = host(T, () => [r]);
    // Both events built now (one timeStamp), dispatched 300 ms apart.
    const down = new PointerEvent("pointerdown", { pointerId: 7, pointerType: "touch", clientX: 100, clientY: 100, bubbles: true });
    const move = new PointerEvent("pointermove", { pointerId: 7, pointerType: "touch", clientX: 140, clientY: 100, bubbles: true });
    expect(down.timeStamp).toBe(move.timeStamp);
    node.dispatchEvent(down);
    vi.advanceTimersByTime(300);
    node.dispatchEvent(move);
    expect(span).toBe(300);
  });
});

describe("the arena: cancels", () => {
  it("a second pointerdown with another id cancels the live press (the abort runs once); a phantom one does not", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    // iPadOS's phantom: a mouse pointerdown on <html> at (−1, −1)
    document.documentElement.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: -1, clientY: -1, bubbles: true }));
    expect(log).toEqual(["hold@500"]);
    finger.pointer("pointerdown", document.body, 8, 300, 300);
    expect(log).toEqual(["hold@500", "abort"]);
    finger.pointer("pointerdown", document.body, 9, 300, 300);
    expect(log).toEqual(["hold@500", "abort"]);
  });

  it("gesturestart (a pinch) cancels", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    window.dispatchEvent(new Event("gesturestart"));
    expect(log).toEqual(["hold@500", "abort"]);
  });

  it("once a claimed press has lifted, a new finger's pointerdown cancels nothing (the session ended normally)", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    flushFrames();
    finger.up(node, 7, 100, 100);
    finger.pointer("pointerdown", document.body, 8, 300, 300);
    vi.advanceTimersByTime(0);
    expect(log).toEqual(["hold@500", "frame", "up"]);
    expect(T.liveTouch()).toBeNull();
  });

  it("a candidate (unclaimed) dropped by a second finger never claims", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(200);
    window.dispatchEvent(new Event("gesturestart"));
    vi.advanceTimersByTime(800);
    expect(log).toEqual([]);
    expect(T.liveTouch()).toBeNull();
  });
});

describe("the node listeners outlive a cancel and a let-go to the touch's own end (review R4, R5, R6)", () => {
  // A cancel or a let-go leaves the finger on the glass: the node's listeners — a claimed press's
  // touchmove and touchend prevention, finger mode's book — wait for that touch's own end, or its
  // pointerup and then SAFETY_MS (spec step 8), not a second from the cancel.
  for (const [name, cancelIt] of [
    ["a gesturestart", () => window.dispatchEvent(new Event("gesturestart"))],
    ["a second finger (elsewhere)", () => (finger.pointer("pointerdown", document.body, 8, 300, 300), finger.pointer("pointercancel", document.body, 8, 300, 300))],
    ["cancelLiveTouch", (T: Arena) => T.cancelLiveTouch("escape")],
  ] as const) {
    it(`a claim cancelled by ${name} with its finger still down: its touchmoves and touchend are still prevented 1.1 s (and 20 s) later; its pointerup starts the 1 s bound`, async () => {
      const { T, P } = await fresh();
      const log: string[] = [];
      const { r } = holdRec(P, log);
      const { node } = host(T, () => [r]);
      finger.down(node);
      vi.advanceTimersByTime(500);
      flushFrames();
      cancelIt(T);
      expect(log).toContain("abort");
      vi.advanceTimersByTime(1100);
      expect(finger.touch("touchmove", node, 7, 101, 100)).toBe(true);
      vi.advanceTimersByTime(19_000);
      expect(finger.touch("touchmove", node, 7, 102, 100)).toBe(true);
      finger.pointer("pointerup", node, 7, 102, 100);
      vi.advanceTimersByTime(900);
      expect(finger.touch("touchmove", node, 7, 103, 100)).toBe(true);
      vi.advanceTimersByTime(200);
      // 1 s after the pointerup, with no touchend: the listeners are gone.
      expect(finger.touch("touchend", node, 7, 103, 100)).toBe(false);
    });
  }

  it("…and its touchend, whenever it comes, is still prevented and ends it", async () => {
    const { T, P } = await fresh();
    const { r } = holdRec(P, []);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    window.dispatchEvent(new Event("gesturestart"));
    vi.advanceTimersByTime(5000);
    expect(finger.touch("touchend", node, 7, 100, 100)).toBe(true);
    // Its listeners went with it: a stray touchend later is nobody's.
    expect(finger.touch("touchend", node, 7, 100, 100)).toBe(false);
  });

  it("a touch that never ends at all is dropped TOUCH_END_MS (30 s) after the cancel — every listener removed", async () => {
    const { T, P } = await fresh();
    const { r } = holdRec(P, []);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    window.dispatchEvent(new Event("gesturestart"));
    vi.advanceTimersByTime(29_900);
    expect(finger.touch("touchmove", node, 7, 101, 100)).toBe(true);
    vi.advanceTimersByTime(200);
    expect(finger.touch("touchmove", node, 7, 102, 100)).toBe(false);
  });

  it("a let-go press panned for 1.2 s and more (iOS's pointercancel at its start): its node's touchend still reaches fingerEnded, and its touchmoves keep the finger live in the book", async () => {
    const { T } = await fresh();
    const Pl = await import("./platform");
    const ended = Pl.fingerEnded as unknown as ReturnType<typeof vi.fn>;
    const touching = Pl.fingerTouching as unknown as ReturnType<typeof vi.fn>;
    ended.mockClear();
    const { node } = host(T, () => []);
    finger.down(node, 7);
    finger.move(node, 7, 100, 120);
    finger.pointer("pointercancel", node, 7, 100, 120);
    touching.mockClear();
    for (let k = 1; k <= 13; k++) {
      vi.advanceTimersByTime(100);
      expect(finger.touch("touchmove", node, 7, 100, 120 + k * 10, false)).toBe(false); // never prevented
    }
    expect(touching.mock.calls).toEqual(Array.from({ length: 13 }, () => [7]));
    expect(ended).not.toHaveBeenCalled();
    finger.touch("touchend", node, 7, 100, 250, false);
    expect(ended.mock.calls).toEqual([[7]]);
  });

  it("another finger's touch on the SAME node is not this press's: its touchend is not prevented and does not unbind the claim, whose own touchend still is", async () => {
    const { T, P } = await fresh();
    const Pl = await import("./platform");
    const ended = Pl.fingerEnded as unknown as ReturnType<typeof vi.fn>;
    const log: string[] = [];
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node, 7, 100, 100);
    vi.advanceTimersByTime(500);
    flushFrames();
    ended.mockClear();
    // Finger B lands on the same node 6 px right (its pointerdown cancels A's claim) and lifts first.
    finger.down(node, 8, 106, 100);
    expect(log).toContain("abort");
    expect(finger.touch("touchmove", node, 8, 107, 100)).toBe(false);
    finger.pointer("pointerup", node, 8, 107, 100);
    expect(finger.touch("touchend", node, 8, 107, 100)).toBe(false);
    expect(ended.mock.calls).toEqual([[8]]);
    // A is still bound and still claimed.
    expect(finger.touch("touchmove", node, 7, 101, 100)).toBe(true);
    expect(finger.touch("touchend", node, 7, 101, 100)).toBe(true);
    expect(ended.mock.calls).toEqual([[8], [7]]);
  });
});

describe("a touch session armed outside the arena (the grip, review R9)", () => {
  it("abortOnSecondTouch: another non-phantom pointerdown, or a gesturestart, aborts it once, traced; its own pointer, a phantom and a mouse source do nothing; the remover takes both listeners", async () => {
    const { T } = await fresh();
    const traces: TouchTrace[] = [];
    T.onTouchTrace((r) => traces.push(r));
    const phantom = () => document.documentElement.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: -1, clientY: -1, bubbles: true }));
    let aborts = 0;
    let off = T.abortOnSecondTouch({ pointerId: 7, touch: true, captureTo: null }, () => aborts++);
    finger.pointer("pointerdown", document.body, 7, 100, 100);
    phantom();
    expect(aborts).toBe(0);
    finger.pointer("pointerdown", document.body, 8, 300, 300);
    expect(aborts).toBe(1);
    finger.pointer("pointerdown", document.body, 9, 300, 300);
    window.dispatchEvent(new Event("gesturestart"));
    expect(aborts).toBe(1);
    off();
    expect(traces).toEqual([{ id: 7, claim: "cancel", reason: "second-pointer", type: "outside" }]);
    off = T.abortOnSecondTouch({ pointerId: 7, touch: true, captureTo: null }, () => aborts++);
    window.dispatchEvent(new Event("gesturestart"));
    expect(aborts).toBe(2);
    expect(traces[1]).toEqual({ id: 7, claim: "cancel", reason: "pinch", type: "outside" });
    off();
    // A remover run before any cancel leaves nothing behind.
    off = T.abortOnSecondTouch({ pointerId: 7, touch: true, captureTo: null }, () => aborts++);
    off();
    finger.pointer("pointerdown", document.body, 8, 300, 300);
    window.dispatchEvent(new Event("gesturestart"));
    expect(aborts).toBe(2);
    // A mouse's session, and a compat one, take none of it.
    for (const src of [{ pointerId: 1 }, "mouse" as const]) {
      off = T.abortOnSecondTouch(src, () => aborts++);
      finger.pointer("pointerdown", document.body, 8, 300, 300);
      window.dispatchEvent(new Event("gesturestart"));
      off();
    }
    expect(aborts).toBe(2);
  });

  it("eatGripCompat (a moved grip drag's ghost click, the phone drawer's and the tracker divider's): one compat mousedown, mouseup and click each, near the press's start or end, within BELT_MS — not farther, not later, never after a new press; its listeners all removed", async () => {
    const { T } = await fresh();
    const seen: string[] = [];
    const log = (e: Event) => seen.push(`${e.type}@${(e as MouseEvent).clientY}`);
    for (const t of ["mousedown", "mouseup", "click"]) document.body.addEventListener(t, log);
    const compat = (y: number, x = 100) => {
      for (const t of ["mousedown", "mouseup", "click"]) document.body.dispatchEvent(new MouseEvent(t, { clientX: x, clientY: y, bubbles: true, cancelable: true }));
    };
    const adds = vi.spyOn(window, "addEventListener");
    const removes = vi.spyOn(window, "removeEventListener");
    // A drag from y 500 to y 380: iOS's three compat events at the start are eaten, once each.
    T.eatGripCompat({ x: 100, y: 500 }, { x: 100, y: 380 });
    compat(500);
    expect(seen).toEqual([]);
    // …and a second set at the start is not (each type at most once).
    compat(500);
    expect(seen).toEqual(["mousedown@500", "mouseup@500", "click@500"]);
    // Every listener it added is gone once all three were eaten.
    const pairs = (spy: typeof adds) => spy.mock.calls.map((c) => `${String(c[0])}:${String(c[2])}`).sort();
    expect(pairs(removes)).toEqual(pairs(adds));
    // Each type at most once, even while the others are still to come: a second mousedown passes.
    seen.length = 0;
    T.eatGripCompat({ x: 100, y: 500 }, { x: 100, y: 380 });
    for (let i = 0; i < 2; i++) document.body.dispatchEvent(new MouseEvent("mousedown", { clientX: 100, clientY: 500, bubbles: true, cancelable: true }));
    expect(seen).toEqual(["mousedown@500"]);
    compat(500);
    expect(seen).toEqual(["mousedown@500", "mousedown@500"]);
    // Near the END too; but not 40 px from either.
    seen.length = 0;
    T.eatGripCompat({ x: 100, y: 500 }, { x: 100, y: 380 });
    compat(400);
    expect(seen).toEqual([]);
    T.eatGripCompat({ x: 100, y: 500 }, { x: 100, y: 380 });
    compat(540);
    expect(seen).toEqual(["mousedown@540", "mouseup@540", "click@540"]);
    // Not after BELT_MS, and not after a new (non-phantom) press.
    seen.length = 0;
    vi.advanceTimersByTime(T.BELT_MS + 1);
    compat(500);
    expect(seen).toEqual(["mousedown@500", "mouseup@500", "click@500"]);
    seen.length = 0;
    T.eatGripCompat({ x: 100, y: 500 }, { x: 100, y: 380 });
    finger.pointer("pointerdown", document.body, 8, 100, 500);
    compat(500);
    expect(seen).toEqual(["mousedown@500", "mouseup@500", "click@500"]);
    // An ended eat leaves nothing on the window, whatever ended it (all three eaten, its timer, a press).
    for (const [type, fn, opt] of adds.mock.calls) expect(removes.mock.calls.some((r) => r[0] === type && r[1] === fn && r[2] === opt)).toBe(true);
    adds.mockRestore();
    removes.mockRestore();
    for (const t of ["mousedown", "mouseup", "click"]) document.body.removeEventListener(t, log);
  });
});

describe("the orphan rule", () => {
  it("a claimed session still live after its node's touchend (its pointerup lost) is aborted in the next task", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const tr = traces(T);
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    node.remove();
    finger.touch("touchend", node, 7, 100, 100);
    expect(log).toEqual(["hold@500"]);
    vi.advanceTimersByTime(0);
    expect(log).toEqual(["hold@500", "abort"]);
    expect(tr.map((t) => t.claim)).toContain("orphan");
  });

  it("…but one whose pointerup comes after the touchend (in the same dispatch) ends normally", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const tr = traces(T);
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    finger.touch("touchend", node, 7, 100, 100);
    finger.pointer("pointerup", node, 7, 100, 100);
    vi.advanceTimersByTime(0);
    expect(log).toEqual(["hold@500", "up"]);
    expect(tr.map((t) => t.claim)).not.toContain("orphan");
  });

  it("an UNCLAIMED press whose node's touchend came with no pointerup is let go in the next task, and its hold timer never fires", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const tr = traces(T);
    const { r } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(100);
    node.remove();
    finger.touch("touchend", node, 7, 100, 100);
    vi.advanceTimersByTime(0);
    expect(T.liveTouch()).toBeNull();
    expect(tr.find((t) => t.claim === "orphan")?.reason).toBe("unclaimed");
    vi.advanceTimersByTime(1000);
    expect(log).toEqual([]);
  });
});

describe("the overflow lock (D11.3, built by C5 on its rule's evidence)", () => {
  const ends: [string, (node: Element, T: Arena) => void][] = [
    ["the up", (node) => finger.up(node, 7, 100, 100)],
    ["a pointercancel", (node) => finger.pointer("pointercancel", node, 7, 100, 100)],
    ["a second finger", (node) => finger.pointer("pointerdown", node, 8, 300, 300)],
    ["the orphan rule (a touchend with no pointerup)", (node) => finger.touch("touchend", node, 7, 100, 100)],
    ["the session's own end (Escape, say)", (_node, T) => T.cancelLiveTouch("escape")],
  ];
  for (const [name, end] of ends) {
    it(`the host carries touch-held from the claim's task — not before — and loses it at ${name}`, async () => {
      const { T, P } = await fresh();
      const log: string[] = [];
      const { r } = holdRec(P, log);
      const { h, node } = host(T, () => [r]);
      finger.down(node);
      vi.advanceTimersByTime(499);
      expect(h.classList.contains(T.TOUCH_HELD)).toBe(false);
      vi.advanceTimersByTime(1);
      // In the claim's task itself: no frame flushed yet.
      expect(h.classList.contains(T.TOUCH_HELD)).toBe(true);
      end(node, T);
      vi.advanceTimersByTime(1);
      expect(h.classList.contains(T.TOUCH_HELD)).toBe(false);
    });
  }

  it("an unclaimed press (a tap, a scroll) never holds it", async () => {
    const { T } = await fresh();
    const { h, node } = host(T, () => [{ name: "none", hold: () => null }]);
    finger.down(node);
    vi.advanceTimersByTime(600);
    expect(h.classList.contains(T.TOUCH_HELD)).toBe(false);
    finger.up(node, 7, 100, 100);
  });
});

describe("finger mode's book (Phase 11.1, D11.6)", () => {
  // The node's touchend / touchcancel tells the platform the finger is off the glass — even at a
  // node that has left the document, where the press's pointerup reaches no window listener.
  for (const [name, end] of [
    ["touchend", (node: EventTarget) => finger.touch("touchend", node, 7, 100, 100)],
    ["touchcancel", (node: EventTarget) => finger.touch("touchcancel", node, 7, 100, 100, false)],
  ] as const) {
    it(`the node's ${name} calls fingerEnded once with the press's pointerId — a detached node's included`, async () => {
      const { T } = await fresh();
      const Pl = await import("./platform");
      const spy = Pl.fingerEnded as unknown as ReturnType<typeof vi.fn>;
      spy.mockClear();
      const { node } = host(T, () => []);
      finger.down(node, 7);
      node.remove();
      end(node);
      expect(spy.mock.calls).toEqual([[7]]);
      // Once only: the node's listeners are gone with it.
      end(node);
      vi.advanceTimersByTime(2000);
      expect(spy.mock.calls).toEqual([[7]]);
    });
  }

  it("a claim carries whether its press stamped finger mode (stampedBy, asked at the pointerdown)", async () => {
    for (const stamped of [true, false]) {
      const { T, P } = await fresh();
      const Pl = await import("./platform");
      const spy = Pl.stampedBy as unknown as ReturnType<typeof vi.fn>;
      spy.mockImplementation((id: number) => stamped && id === 7);
      const log: string[] = [];
      const { r, claim } = holdRec(P, log);
      const { node } = host(T, () => [r]);
      finger.down(node);
      // Asked at the pointerdown, not later: a stamper reset at its up must not change the claim.
      spy.mockImplementation(() => false);
      vi.advanceTimersByTime(500);
      expect(claim()!.stamped).toBe(stamped);
      finger.up(node, 7, 100, 100);
      document.body.innerHTML = "";
    }
  });
});

describe("the claim's frame (D11.22)", () => {
  const ends: [string, (node: Element, T: Arena, claim: TouchClaim) => void][] = [
    ["the press's pointerup", (n) => finger.pointer("pointerup", n, 7, 100, 100)],
    ["a pointercancel", (n) => finger.pointer("pointercancel", n, 7, 100, 100)],
    ["the node's touchend", (n) => finger.touch("touchend", n, 7, 100, 100)],
    ["a touchcancel", (n) => finger.touch("touchcancel", n, 7, 100, 100, false)],
    ["a second finger", () => finger.pointer("pointerdown", document.body, 8, 300, 300)],
    ["a gesturestart", () => window.dispatchEvent(new Event("gesturestart"))],
    ["the slot (another gesture arms)", (_n, T) => void T],
    ["the orphan rule", (n) => (n.remove(), finger.touch("touchend", n, 7, 100, 100), vi.advanceTimersByTime(0))],
    ["claim.end()", (_n, _T, c) => c.end()],
  ];
  for (const [name, endIt] of ends) {
    it(`${name} after the claim and before its frame: the frame's work never runs, a late trace names it, the claim is dead — and the press stays claimed`, async () => {
      const { T, P } = await fresh();
      const log: string[] = [];
      const tr = traces(T);
      const { r, claim } = holdRec(P, log);
      const { node } = host(T, () => [r]);
      finger.down(node);
      vi.advanceTimersByTime(500);
      expect(claim()!.live).toBe(true);
      expect(log).toEqual(["hold@500"]); // claimed, the frame not yet
      if (name.startsWith("the slot")) P.claimLivePress(() => {});
      else endIt(node, T, claim()!);
      flushFrames();
      expect(log).not.toContain("frame");
      expect(claim()!.live).toBe(false);
      expect(tr.find((t) => t.claim === "late")?.reason).toBeTruthy();
      // …and a dead claim's lifted() asks for no haptic.
      claim()!.lifted();
      expect(hapticLift).not.toHaveBeenCalled();
      // still claimed: its node's touch events are still prevented, unless the touch already ended
      if (!["the node's touchend", "a touchcancel", "the orphan rule"].includes(name)) {
        expect(finger.touch("touchmove", node, 7, 101, 100)).toBe(true);
        expect(finger.touch("touchend", node, 7, 101, 100)).toBe(true);
      }
    });
  }

  it("a claim still live at its frame runs the frame's work, once — its lifted() one haptic tick", async () => {
    const { T, P } = await fresh();
    const log: string[] = [];
    const { r, claim } = holdRec(P, log);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    expect(hapticLift).not.toHaveBeenCalled();
    flushFrames();
    expect(log).toEqual(["hold@500", "frame"]);
    // The frame's lifted() asked for ONE haptic tick (caps.hapticLift); a second ask in the same
    // claim asks for none.
    expect(hapticLift).toHaveBeenCalledTimes(1);
    claim()!.lifted();
    expect(hapticLift).toHaveBeenCalledTimes(1);
    finger.up(node, 7, 100, 100);
    expect(log).toEqual(["hold@500", "frame", "up"]);
  });
});

describe("followTouch (the swipe)", () => {
  function swipeRec(T: Arena, log: string[]) {
    let claim: TouchClaim | null = null;
    const r: TouchRecognizer = {
      name: "swipe",
      move(_from, _at, c) {
        claim = c;
        c.afterFrame(() => log.push("frame"));
        return T.followTouch(c, {
          move: (p) => log.push(`m${Math.round(p.x)}`),
          end: (p) => log.push(`end${Math.round(p.x)}`),
          cancel: () => log.push("cancel"),
        });
      },
    };
    return { r, claim: () => claim };
  }

  it("a pointercancel after the claim does not end it: later touchmoves move it, its touchend ends it at the last touch point, and its frame still runs", async () => {
    const { T } = await fresh();
    const log: string[] = [];
    const { r, claim } = swipeRec(T, log);
    const { node } = host(T, () => [r]);
    finger.down(node, 7, 10, 100);
    finger.move(node, 7, 30, 100);
    finger.pointer("pointercancel", node, 7, 30, 100);
    expect(claim()!.live).toBe(true);
    flushFrames();
    finger.touch("touchmove", node, 7, 60, 100, false);
    finger.touch("touchmove", node, 7, 90, 100, false);
    finger.touch("touchend", node, 7, 90, 100, false);
    expect(log).toEqual(["frame", "m60", "m90", "end90"]);
  });

  it("its end can read the finger's velocity over the last 80 ms (the arena's samples)", async () => {
    const { T } = await fresh();
    let v: number | null = null;
    let claim: TouchClaim | null = null;
    const r: TouchRecognizer = {
      name: "swipe",
      move: (_f, _a, c) => ((claim = c), T.followTouch(c, { move: () => {}, end: () => (v = T.followVelocity(claim!)), cancel: () => {} })),
    };
    const { node } = host(T, () => [r]);
    finger.down(node, 7, 10, 100);
    for (let i = 1; i <= 5; i++) {
      vi.advanceTimersByTime(20);
      finger.move(node, 7, 10 + i * 20, 100);
    }
    finger.up(node, 7, 110, 100);
    expect(v).toBeCloseTo(1, 1); // 20 px per 20 ms
  });

  it("a touchcancel cancels it", async () => {
    const { T } = await fresh();
    const log: string[] = [];
    const { r } = swipeRec(T, log);
    const { node } = host(T, () => [r]);
    finger.down(node, 7, 10, 100);
    finger.move(node, 7, 30, 100);
    finger.touch("touchcancel", node, 7, 30, 100, false);
    expect(log).toEqual(["cancel"]);
  });

  for (const [name, cancel] of [
    ["a second finger", () => finger.pointer("pointerdown", document.body, 8, 300, 300)],
    ["a gesturestart", () => window.dispatchEvent(new Event("gesturestart"))],
  ] as const) {
    it(`after a pointercancel its second-finger and pinch cancels stay: ${name} cancels it, once`, async () => {
      const { T } = await fresh();
      const log: string[] = [];
      const { r } = swipeRec(T, log);
      const { node } = host(T, () => [r]);
      finger.down(node, 7, 10, 100);
      finger.move(node, 7, 30, 100);
      finger.pointer("pointercancel", node, 7, 30, 100);
      cancel();
      cancel();
      expect(log.filter((l) => l === "cancel")).toEqual(["cancel"]);
    });
  }

  it("Escape cancels it", async () => {
    const { T } = await fresh();
    const log: string[] = [];
    const { r } = swipeRec(T, log);
    const { node } = host(T, () => [r]);
    finger.down(node, 7, 10, 100);
    finger.move(node, 7, 30, 100);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(log).toEqual(["cancel"]);
  });
});

describe("the compat belt", () => {
  /** Every window listener added, by type and phase, minus every one removed. */
  function windowLedger() {
    const live = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    const key = (type: string, o: unknown) => ((typeof o === "boolean" ? o : !!(o as EventListenerOptions | undefined)?.capture) ? `${type} (capture)` : type);
    window.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
      const k = key(type, o);
      if (!live.has(k)) live.set(k, new Set());
      live.get(k)!.add(fn);
      add(type, fn, o as AddEventListenerOptions);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
      live.get(key(type, o))?.delete(fn);
      remove(type, fn, o as EventListenerOptions);
    }) as typeof window.removeEventListener;
    return {
      left: () => [...live].filter(([, s]) => s.size > 0).map(([t, s]) => `${t}×${s.size}`).sort(),
      restore: () => {
        window.addEventListener = add;
        window.removeEventListener = remove;
      },
    };
  }
  const mouse = (type: string, x: number, y: number) => {
    const ev = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev);
    return ev.defaultPrevented;
  };

  it("installs its four window listeners once; a claim adds no mousedown / mouseup / click listener", async () => {
    const { T, P } = await fresh();
    const l = windowLedger();
    try {
      T.installCompatBelt();
      T.installCompatBelt();
      expect(l.left()).toEqual(["click (capture)×1", "mousedown (capture)×1", "mouseup (capture)×1", "pointerdown (capture)×1"]);
      const { r } = holdRec(P, []);
      const { node } = host(T, () => [r]);
      finger.down(node);
      vi.advanceTimersByTime(500);
      expect(l.left().filter((k) => /^(mousedown|mouseup|click)/.test(k))).toEqual(["click (capture)×1", "mousedown (capture)×1", "mouseup (capture)×1"]);
    } finally {
      l.restore();
    }
  });

  it("armed by a claim, it eats one compat mousedown, mouseup and click within 32 px and 400 ms of the claimed press's pointerup — not 40 px away, not 450 ms later", async () => {
    const { T, P } = await fresh();
    T.installCompatBelt();
    const tr = traces(T);
    const { r } = holdRec(P, []);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    finger.up(node, 7, 100, 100);
    expect(mouse("mousedown", 140, 100)).toBe(false); // 40 px away
    expect(mouse("mousedown", 120, 100)).toBe(true);
    expect(mouse("mousedown", 120, 100)).toBe(false); // each type once
    expect(mouse("mouseup", 100, 120)).toBe(true);
    vi.advanceTimersByTime(399);
    expect(mouse("click", 100, 100)).toBe(true);
    expect(tr.filter((t) => t.claim === "belt").map((t) => t.type)).toEqual(["mousedown", "mouseup", "click"]);
  });

  it("a CONSUMED tap (a `tap` recognizer answering true — Phase 12.3's tap-to-extend) prevents its touchend and arms the belt as a claim does; an unconsumed tap does neither", async () => {
    for (const consume of [true, false]) {
      const { T } = await fresh();
      T.installCompatBelt();
      const tr = traces(T);
      const taps: number[] = [];
      const { node } = host(T, () => [{ name: "extend", tap: (at: TouchPoint) => (taps.push(Math.round(at.x)), consume) }]);
      finger.down(node, 7, 100, 100);
      vi.advanceTimersByTime(80);
      const prevented = finger.up(node, 7, 102, 100);
      expect(taps, String(consume)).toEqual([102]);
      expect(prevented, String(consume)).toBe(consume);
      expect(tr.find((t) => t.claim === "tap")?.reason, String(consume)).toBe(consume ? "consumed" : undefined);
      // An iOS that sent its compat events anyway: the belt eats the first of each type near the tap.
      expect(mouse("mousedown", 110, 100), String(consume)).toBe(consume);
      expect(mouse("click", 104, 100), String(consume)).toBe(consume);
      vi.advanceTimersByTime(450);
      expect(mouse("mouseup", 100, 100), String(consume)).toBe(false);
    }
  });

  it("…and nothing 450 ms after the pointerup", async () => {
    const { T, P } = await fresh();
    T.installCompatBelt();
    const { r } = holdRec(P, []);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    finger.up(node, 7, 100, 100);
    vi.advanceTimersByTime(450);
    expect(mouse("mousedown", 100, 100)).toBe(false);
  });

  it("a touch pointerdown of another press disarms it at once (a quick tap on the menu's first item is never eaten)", async () => {
    const { T, P } = await fresh();
    T.installCompatBelt();
    const { r } = holdRec(P, []);
    const { node } = host(T, () => [r]);
    finger.down(node);
    vi.advanceTimersByTime(500);
    finger.up(node, 7, 100, 100);
    vi.advanceTimersByTime(150);
    finger.pointer("pointerdown", document.body, 8, 110, 110);
    expect(mouse("mousedown", 110, 110)).toBe(false);
  });

  it("…and so does a TRACKPAD click (a mouse pointerdown): its mousedown 20 px from the press point is not eaten — but iPadOS's phantom press disarms nothing (review R12)", async () => {
    for (const phase of ["live", "lifted"] as const) {
      const { T, P } = await fresh();
      T.installCompatBelt();
      const { r } = holdRec(P, []);
      const { node } = host(T, () => [r]);
      finger.down(node);
      vi.advanceTimersByTime(500);
      flushFrames();
      if (phase === "lifted") finger.up(node, 7, 100, 100);
      vi.advanceTimersByTime(150);
      // The phantom: a mouse pointerdown on <html> at (−1, −1) — the belt stays armed.
      document.documentElement.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: -1, clientY: -1, bubbles: true }));
      expect(mouse("mousedown", 120, 100), phase).toBe(true);
      // A real trackpad press: its own pointerdown, then its mouseup and click — none eaten.
      document.body.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: 100, clientY: 120, button: 0, buttons: 1, bubbles: true }));
      expect(mouse("mouseup", 100, 120), phase).toBe(false);
      expect(mouse("click", 100, 120), phase).toBe(false);
      document.body.innerHTML = "";
    }
  });

  it("a claim whose touch never reached its node, cancelled before its lift, keeps the belt armed BELT_MS and no longer", async () => {
    const { T, P } = await fresh();
    T.installCompatBelt();
    const { r } = holdRec(P, []);
    const { node } = host(T, () => [r]);
    finger.pointer("pointerdown", node, 7, 100, 100); // no touchstart: the node is never bound
    vi.advanceTimersByTime(500);
    expect(T.liveTouch()?.claimed).toBe(true);
    T.cancelLiveTouch("escape");
    vi.advanceTimersByTime(100);
    expect(mouse("mousedown", 100, 100)).toBe(true);
    vi.advanceTimersByTime(350);
    expect(mouse("mouseup", 100, 100)).toBe(false); // no touchend will ever come: the window ran from the cancel
  });

  it("an unclaimed press (a tap) arms nothing", async () => {
    const { T } = await fresh();
    T.installCompatBelt();
    const { node } = host(T, () => [{ name: "x", hold: () => () => {} }]);
    finger.down(node);
    vi.advanceTimersByTime(100);
    finger.up(node, 7, 100, 100);
    expect(mouse("mousedown", 100, 100)).toBe(false);
  });
});

describe("tapRegionRef and installTouchHost", () => {
  it("tapRegionRef gives an element one no-op mouseover listener and takes it away", async () => {
    const { T } = await fresh();
    const el = document.createElement("div");
    const added: string[] = [];
    const removed: string[] = [];
    el.addEventListener = ((t: string) => added.push(t)) as typeof el.addEventListener;
    el.removeEventListener = ((t: string) => removed.push(t)) as typeof el.removeEventListener;
    const cleanup = T.tapRegionRef!(el);
    expect(added).toEqual(["mouseover"]);
    (cleanup as () => void)();
    expect(removed).toEqual(["mouseover"]);
    expect(T.tapRegionRef!(null)).toBeUndefined();
  });

  it("tapRegionWith fills the element's own ref and makes it a tap region — one stable callback per ref, cleared on detach", async () => {
    const { T } = await fresh();
    const ref: { current: HTMLDivElement | null } = { current: null };
    const cb = T.tapRegionWith(ref);
    expect(typeof cb).toBe("function");
    expect(T.tapRegionWith(ref)).toBe(cb);
    expect(T.tapRegionWith({ current: null })).not.toBe(cb);
    const el = document.createElement("div");
    const added: string[] = [];
    const removed: string[] = [];
    el.addEventListener = ((t: string) => added.push(t)) as typeof el.addEventListener;
    el.removeEventListener = ((t: string) => removed.push(t)) as typeof el.removeEventListener;
    const cleanup = (cb as (el: HTMLDivElement | null) => () => void)(el);
    expect(ref.current).toBe(el);
    expect(added).toEqual(["mouseover"]);
    cleanup();
    expect(ref.current).toBeNull();
    expect(removed).toEqual(["mouseover"]);
  });

  it("on the desktop tapRegionRef is undefined and tapRegionWith hands back the ref itself", async () => {
    vi.resetModules();
    vi.doMock("./platform", async (importOriginal) => {
      const m = await importOriginal<typeof import("./platform")>();
      return { ...m, caps: Object.freeze({ ...m.caps, touchGestures: false }) };
    });
    try {
      const T = await import("./touchPress");
      const ref = { current: null };
      expect(T.tapRegionRef).toBeUndefined();
      expect(T.tapRegionWith(ref)).toBe(ref);
    } finally {
      // Back to this file's touch-device platform (its hoisted mock) for the tests after this one.
      vi.doMock("./platform", async (importOriginal) => {
        const m = await importOriginal<typeof import("./platform")>();
        return { ...m, caps: Object.freeze({ ...m.caps, touchGestures: true }), fingerEnded: vi.fn(m.fingerEnded), stampedBy: vi.fn(m.stampedBy) };
      });
      vi.resetModules();
    }
  });

  it("the host's touchmove guard prevents only while a claim is live", async () => {
    const { T, P } = await fresh();
    const { r } = holdRec(P, []);
    const { h, node } = host(T, () => [r]);
    const other = document.createElement("i");
    h.appendChild(other);
    finger.down(node);
    expect(finger.touch("touchmove", other, 7, 100, 101)).toBe(false);
    vi.advanceTimersByTime(500);
    expect(finger.touch("touchmove", other, 7, 100, 101)).toBe(true);
  });
});

describe("the ledger: every way a press ends removes every listener it added (window and node)", () => {
  /** The listeners on window and on the node, by type and phase. */
  function ledger(node: Element) {
    const live = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const restores: (() => void)[] = [];
    for (const [name, target] of [["window", window], ["node", node]] as const) {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      const key = (type: string, o: unknown) => `${name}:${type}${(typeof o === "boolean" ? o : !!(o as EventListenerOptions | undefined)?.capture) ? " (capture)" : ""}`;
      target.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
        const k = key(type, o);
        if (!live.has(k)) live.set(k, new Set());
        live.get(k)!.add(fn);
        add(type, fn, o as AddEventListenerOptions);
      }) as typeof target.addEventListener;
      target.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
        live.get(key(type, o))?.delete(fn);
        remove(type, fn, o as EventListenerOptions);
      }) as typeof target.removeEventListener;
      restores.push(() => {
        target.addEventListener = add;
        target.removeEventListener = remove;
      });
    }
    return { left: () => [...live].filter(([, s]) => s.size > 0).map(([t, s]) => `${t}×${s.size}`), restore: () => restores.forEach((f) => f()) };
  }

  type Kind = "hold" | "swipe";
  const endings: [string, Kind, (node: Element, P: Session) => void][] = [
    ["a tap", "hold", (n) => (vi.advanceTimersByTime(100), finger.up(n, 7, 100, 100))],
    ["a scroll (a move past the slop, then iOS's pointercancel, then its touchend)", "hold", (n) => (finger.move(n, 7, 100, 150), finger.pointer("pointercancel", n, 7, 100, 150), finger.touch("touchend", n, 7, 100, 150, false))],
    ["a claim and its pointerup", "hold", (n) => (vi.advanceTimersByTime(500), flushFrames(), finger.up(n, 7, 100, 100))],
    ["a claim and a pointercancel", "hold", (n) => (vi.advanceTimersByTime(500), finger.pointer("pointercancel", n, 7, 100, 100), finger.touch("touchend", n, 7, 100, 100, false))],
    ["a claim ended before its frame", "hold", (n) => (vi.advanceTimersByTime(500), finger.up(n, 7, 100, 100), flushFrames())],
    ["a second finger", "hold", (n) => (vi.advanceTimersByTime(500), finger.pointer("pointerdown", document.body, 8, 1, 1), finger.pointer("pointercancel", document.body, 8, 1, 1), finger.up(n, 7, 100, 100))],
    ["a pinch", "hold", (n) => (vi.advanceTimersByTime(500), window.dispatchEvent(new Event("gesturestart")), finger.up(n, 7, 100, 100))],
    ["the orphan rule", "hold", (n) => (vi.advanceTimersByTime(500), n.remove(), finger.touch("touchend", n, 7, 100, 100))],
    ["followTouch's end", "swipe", (n) => (finger.move(n, 7, 140, 100), finger.up(n, 7, 200, 100))],
    ["followTouch's cancel", "swipe", (n) => (finger.move(n, 7, 140, 100), finger.touch("touchcancel", n, 7, 140, 100, false))],
    ["followTouch after a pointercancel", "swipe", (n) => (finger.move(n, 7, 140, 100), finger.pointer("pointercancel", n, 7, 140, 100), finger.touch("touchmove", n, 7, 180, 100, false), finger.touch("touchend", n, 7, 200, 100, false))],
    ["the safety timeout (no touchend ever)", "hold", (n) => (vi.advanceTimersByTime(500), finger.pointer("pointerup", n, 7, 100, 100))],
  ];
  for (const [name, kind, endIt] of endings) {
    it(`${name}`, async () => {
      const { T, P } = await fresh();
      const node = document.createElement("span");
      const h = document.createElement("div");
      h.appendChild(node);
      document.body.appendChild(h);
      const l = ledger(node);
      try {
        const r: TouchRecognizer =
          kind === "hold"
            ? holdRec(P, []).r
            : { name: "swipe", move: (_f, at, c) => (at.x > 100 ? T.followTouch(c, { move: () => {}, end: () => {}, cancel: () => {} }) : null) };
        const removeHost = T.installTouchHost(h);
        const onDown = (e: Event) => T.watchTouchPress(e as PointerEvent, h, [r]);
        h.addEventListener("pointerdown", onDown, { capture: true });
        finger.down(node);
        h.removeEventListener("pointerdown", onDown, { capture: true });
        expect(l.left().some((k) => k.startsWith("window:"))).toBe(true); // it did listen…
        expect(l.left().some((k) => k.startsWith("node:"))).toBe(true); // …on both
        endIt(node, P);
        vi.advanceTimersByTime(1500);
        removeHost();
        expect(l.left()).toEqual([]);
      } finally {
        l.restore();
      }
    });
  }
});

/** Phase 13 (design-p13 D13.25 (c)): a recognizer's own claim distance, `moveFromPx` — the phone
 * drawer's `dismiss` asks only from 10 px, so a tap that drifts a few points stays a tap. Additive:
 * with no recognizer setting it, every case above stands. */
describe("the arena: a recognizer's own claim distance (moveFromPx, Phase 13)", () => {
  const far = (calls: string[], claims = false): TouchRecognizer => ({
    name: "far",
    moveFromPx: 10,
    move: (_from, at) => (calls.push(`far@${Math.round(at.x - 100)}`), claims ? () => {} : null),
  });

  it("a 7 px move leaves the press watched — nothing let go, nothing prevented — and a lift there is no tap and prevents no touchend", async () => {
    const { T } = await fresh();
    const tr = traces(T);
    const calls: string[] = [];
    const { node } = host(T, () => [far(calls)]);
    finger.down(node);
    expect(finger.move(node, 7, 107, 100)).toBe(false);
    expect(calls).toEqual([]);
    expect(T.liveTouch()).toEqual({ pointerId: 7, name: null, claimed: false });
    expect(tr.map((r) => r.claim)).toEqual([]);
    expect(finger.up(node, 7, 107, 100)).toBe(false);
    expect(calls).toEqual([]);
    expect(tr.map((r) => r.claim)).toEqual(["scroll"]);
    expect(T.liveTouch()).toBeNull();
  });

  it("the first move that reaches 10 px asks it, once, and it claims; its moves are prevented from then on", async () => {
    const { T } = await fresh();
    const calls: string[] = [];
    const { node } = host(T, () => [far(calls, true)]);
    finger.down(node);
    expect(finger.move(node, 7, 107, 100)).toBe(false);
    expect(finger.move(node, 7, 109, 100)).toBe(false);
    expect(calls).toEqual([]);
    finger.move(node, 7, 110, 100);
    expect(calls).toEqual(["far@10"]);
    expect(T.liveTouch()).toEqual({ pointerId: 7, name: "far", claimed: true });
    expect(finger.move(node, 7, 130, 100)).toBe(true);
    expect(calls).toEqual(["far@10"]);
  });

  it("a recognizer without the field is asked at the slop, first, and never twice; the press is let go once every move recognizer has been asked and none claimed", async () => {
    const { T } = await fresh();
    const tr = traces(T);
    const calls: string[] = [];
    const near: TouchRecognizer = { name: "near", move: () => (calls.push("near"), null) };
    const { node } = host(T, () => [far(calls), near]);
    finger.down(node);
    finger.move(node, 7, 107, 100);
    expect(calls).toEqual(["near"]);
    expect(T.liveTouch()).toEqual({ pointerId: 7, name: null, claimed: false });
    finger.move(node, 7, 108, 100);
    expect(calls).toEqual(["near"]);
    expect(tr.map((r) => r.claim)).toEqual([]);
    expect(finger.move(node, 7, 111, 100)).toBe(false);
    expect(calls).toEqual(["near", "far@11"]);
    expect(tr.map((r) => r.claim)).toEqual(["scroll"]);
    expect(T.liveTouch()).toBeNull();
    expect(finger.up(node, 7, 111, 100)).toBe(false);
  });

  it("a recognizer without the field that claims at the slop wins: the pending one is never asked", async () => {
    const { T } = await fresh();
    const calls: string[] = [];
    const near: TouchRecognizer = { name: "near", move: () => (calls.push("near"), () => {}) };
    const { node } = host(T, () => [far(calls), near]);
    finger.down(node);
    finger.move(node, 7, 107, 100);
    finger.move(node, 7, 120, 100);
    expect(calls).toEqual(["near"]);
    expect(T.liveTouch()?.name).toBe("near");
  });
});
