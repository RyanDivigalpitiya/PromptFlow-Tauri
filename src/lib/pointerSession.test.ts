// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimLivePress, PressMark, trackPress, type PressHandlers, type PressSource } from "./pointerSession";

/** What a press's handlers were called with, in order. */
function recorder() {
  const calls: string[] = [];
  const h: PressHandlers = {
    move: (ev) => calls.push(`move:${ev.type}:${ev.clientX}`),
    up: (ev) => calls.push(`up:${ev.type}`),
    cancel: () => calls.push("cancel"),
  };
  return { calls, h };
}

const fire = (type: string, init: PointerEventInit = {}) =>
  window.dispatchEvent(
    type.startsWith("pointer") || type === "lostpointercapture"
      ? new PointerEvent(type, { bubbles: true, ...init })
      : new MouseEvent(type, { bubbles: true, ...init }),
  );

const ends: (() => void)[] = [];
afterEach(() => {
  for (const e of ends.splice(0)) e();
});

/** A move with the left button held, as WebKit sends one mid-press (`button` -1: no change). */
const held = { button: -1, buttons: 1 };

describe("trackPress, a pointer source", () => {
  it("follows ONLY its own pointerId: a second pointer's move, up and cancel never reach it", () => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 1 }, h));
    // buttons 0 too, so a second pointer's moves could END the press if they were heard
    fire("pointermove", { pointerId: 2, clientX: 5 });
    fire("pointerup", { pointerId: 2 });
    fire("pointercancel", { pointerId: 2 });
    fire("pointermove", { pointerId: 1, clientX: 9, ...held });
    expect(calls).toEqual(["move:pointermove:9"]);
    fire("pointerup", { pointerId: 1 });
    expect(calls).toEqual(["move:pointermove:9", "up:pointerup"]);
  });

  // The chorded sequences below are WebKit's own, measured in Playwright's WebKit with a
  // setContent page logging every event (button / buttons per event). The press under test is
  // the LEFT's, armed by its pointerdown before the sequence starts.
  type Ev = [string, PointerEventInit];
  const replay = (evs: Ev[]) => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 1 }, h));
    for (const [type, init] of evs) fire(type, { pointerId: 1, ...init });
    return calls;
  };

  it("hears only the LEFT's compat mouseup: a mousemove is not its move, and another button's mouseup never ends it", () => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 1 }, h));
    fire("mousemove", { clientX: 3, buttons: 1 });
    // a middle's and a right's mouseup with the left still held
    fire("mouseup", { button: 1, buttons: 1 });
    fire("mouseup", { button: 2, buttons: 1 });
    expect(calls).toEqual([]);
    fire("pointerup", { pointerId: 1, button: 0, buttons: 0 });
    // the compat mouseup that follows the pointerup finds the press already ended
    fire("mouseup", { button: 0, buttons: 0 });
    expect(calls).toEqual(["up:pointerup"]);
  });

  it("ends at the left's compat MOUSEUP when WebKit created the release after the left was pressed again", () => {
    // WebKit fills `buttons` from the hardware when it CREATES the event, so a release created
    // after a quick re-press reads with the left down: measured in Playwright's WebKit by
    // sending the release with buttons 1 — pointermove b0 bs1, then mouseup b0 bs1; the
    // re-press then has no pointerdown (pointermove b0 bs1 + mousedown).
    const late = replay([
      ["pointermove", { ...held, clientX: 10 }],
      ["pointermove", { button: 0, buttons: 1, clientX: 20 }], // the release, created late
      ["mouseup", { button: 0, buttons: 1, clientX: 20 }],
      ["pointermove", { button: 0, buttons: 1, clientX: 20 }], // the re-press
      ["pointerup", { button: 0, buttons: 0, clientX: 40 }],
    ]);
    expect(late).toEqual(["move:pointermove:10", "move:pointermove:20", "up:mouseup"]);
    // …and after a contextmenu has reset chord tracking the same late release is a pointerup
    // with the left still in `buttons` (b0 bs3), which is only a move — the mouseup ends it
    const afterMenu = replay([
      ["pointermove", { button: 2, buttons: 3, clientX: 1 }],
      ["pointerup", { button: 0, buttons: 3, clientX: 2 }],
      ["mouseup", { button: 0, buttons: 3, clientX: 2 }],
    ]);
    expect(afterMenu).toEqual(["move:pointermove:1", "move:pointerup:2", "up:mouseup"]);
  });

  it("a pointerup from ANOTHER button ends the press once `buttons` lacks the left bit (the chord-release move never seen)", () => {
    expect(
      replay([
        ["pointermove", { button: 1, buttons: 5, clientX: 1 }],
        ["pointerup", { button: 1, buttons: 0, clientX: 2 }],
      ]),
    ).toEqual(["move:pointermove:1", "up:pointerup"]);
    expect(
      replay([
        ["pointermove", { button: 2, buttons: 3, clientX: 1 }],
        ["pointerup", { button: 2, buttons: 0, clientX: 2 }],
      ]),
    ).toEqual(["move:pointermove:1", "up:pointerup"]);
  });


  it("ends at the LEFT release when a middle button is still down: WebKit's pointermove (button 0, left bit gone) is the up", () => {
    // left down, middle down, LEFT up, a move with only the middle held, middle up
    const calls = replay([
      ["pointermove", { button: 1, buttons: 5, clientX: 1 }], // the middle pressed: a move
      ["pointermove", { button: 0, buttons: 4, clientX: 2 }], // the left released
      ["mouseup", { button: 0, buttons: 4 }],
      ["pointermove", { button: -1, buttons: 4, clientX: 3 }],
      ["pointerup", { button: 1, buttons: 0, clientX: 3 }], // only now the pointerup, for the middle
    ]);
    expect(calls).toEqual(["move:pointermove:1", "up:pointermove"]);
  });

  it("…and when the middle comes up FIRST, the press runs on until the left's own pointerup", () => {
    // left down, middle down, middle up, moves, left up
    const calls = replay([
      ["pointermove", { button: 1, buttons: 5, clientX: 1 }],
      ["pointermove", { button: 1, buttons: 1, clientX: 1 }], // the middle released
      ["mouseup", { button: 1, buttons: 1 }],
      ["pointermove", { button: 0, buttons: 1, clientX: 2 }], // measured: button 0, left still held
      ["pointermove", { button: -1, buttons: 1, clientX: 3 }],
      ["pointerup", { button: 0, buttons: 0, clientX: 3 }],
    ]);
    expect(calls).toEqual([
      "move:pointermove:1",
      "move:pointermove:1",
      "move:pointermove:2",
      "move:pointermove:3",
      "up:pointerup",
    ]);
  });

  it("with a RIGHT button (whose contextmenu resets WebKit's chord tracking): the right's pointerup is a move, the left's ends it — in either order", () => {
    // left down, right down, RIGHT up, a move, left up
    expect(
      replay([
        ["pointermove", { button: 2, buttons: 3, clientX: 1 }],
        ["pointerup", { button: 2, buttons: 1, clientX: 1 }], // the left is still down
        ["pointermove", { button: -1, buttons: 1, clientX: 2 }],
        ["pointerup", { button: 0, buttons: 0, clientX: 2 }],
      ]),
    ).toEqual(["move:pointermove:1", "move:pointerup:1", "move:pointermove:2", "up:pointerup"]);
    // left down, right down, LEFT up, a move, right up
    expect(
      replay([
        ["pointermove", { button: 2, buttons: 3, clientX: 1 }],
        ["pointerup", { button: 0, buttons: 2, clientX: 1 }],
        ["pointermove", { button: -1, buttons: 2, clientX: 2 }],
        ["pointerup", { button: 2, buttons: 0, clientX: 2 }],
      ]),
    ).toEqual(["move:pointermove:1", "up:pointerup"]);
    // RIGHT down first, then the left (its pointerdown arms the press: b=0 bs=3), LEFT up
    expect(
      replay([
        ["pointermove", { button: 0, buttons: 2, clientX: 1 }],
        ["pointermove", { button: -1, buttons: 2, clientX: 2 }],
        ["pointerup", { button: 2, buttons: 0, clientX: 2 }],
      ]),
    ).toEqual(["up:pointermove"]);
  });

  it("a plain move that reads the left as already up is ONLY a move — the release queued behind it ends the press", () => {
    // WebKit on macOS reads `buttons` from the hardware when the UI process takes the event,
    // so a move made just before the release, taken just after it, arrives as b=-1 bs=0 with
    // the real pointerup still queued behind it. Ending (or cancelling) there would lose a
    // drop the user made while still moving.
    const calls = replay([
      ["pointermove", { ...held, clientX: 1 }],
      ["pointermove", { button: -1, buttons: 0, clientX: 2 }],
      ["pointerup", { button: 0, buttons: 0, clientX: 2 }],
      ["pointermove", { ...held, clientX: 3 }],
    ]);
    expect(calls).toEqual(["move:pointermove:1", "move:pointermove:2", "up:pointerup"]);
  });

  it("…and under a held middle button the same stale move is a move, and the chord release still ends it", () => {
    const calls = replay([
      ["pointermove", { button: 1, buttons: 5, clientX: 1 }], // the middle pressed
      ["pointermove", { button: -1, buttons: 4, clientX: 2 }], // taken after the left came up
      ["pointermove", { button: 0, buttons: 4, clientX: 2 }], // the left's release
      ["pointerup", { button: 1, buttons: 0, clientX: 2 }],
    ]);
    expect(calls).toEqual(["move:pointermove:1", "move:pointermove:2", "up:pointermove"]);
  });

  it("routes a pointercancel to cancel(), never to up(), and stops listening first", () => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 1 }, h));
    fire("pointercancel", { pointerId: 1 });
    fire("pointermove", { pointerId: 1, clientX: 4 });
    fire("pointerup", { pointerId: 1 });
    fire("pointercancel", { pointerId: 1 });
    expect(calls).toEqual(["cancel"]);
  });

  it("removes its listeners BEFORE up() and cancel() run, so nothing a handler sets off reaches the ended press", () => {
    const seen: string[] = [];
    ends.push(
      trackPress(
        { pointerId: 1 },
        {
          move: () => seen.push("move"),
          // A handler whose work dispatches more events (a re-render, a focus change)
          up: () => {
            seen.push("up");
            fire("pointermove", { pointerId: 1 });
            fire("pointerup", { pointerId: 1 });
          },
          cancel: () => seen.push("cancel"),
        },
      ),
    );
    fire("pointerup", { pointerId: 1 });
    ends.push(
      trackPress(
        { pointerId: 1 },
        {
          move: () => seen.push("move 2"),
          up: () => seen.push("up 2"),
          cancel: () => {
            seen.push("cancel 2");
            fire("pointermove", { pointerId: 1 });
            fire("pointercancel", { pointerId: 1 });
          },
        },
      ),
    );
    fire("pointercancel", { pointerId: 1 });
    expect(seen).toEqual(["up", "cancel 2"]);
  });

  it("end() stops it without calling anything, and is safe to call twice", () => {
    const { calls, h } = recorder();
    const end = trackPress({ pointerId: 1 }, h);
    end();
    end();
    fire("pointermove", { pointerId: 1 });
    fire("pointerup", { pointerId: 1 });
    fire("pointercancel", { pointerId: 1 });
    expect(calls).toEqual([]);
  });
});

/** A capture host whose setPointerCapture SUCCEEDS (happy-dom's synthetic pointers would not,
 * as qa's do not), recording what it was asked. */
function capturingHost() {
  const el = document.createElement("div");
  const held = new Set<number>();
  el.setPointerCapture = (id: number) => void held.add(id);
  el.releasePointerCapture = (id: number) => void held.delete(id);
  el.hasPointerCapture = (id: number) => held.has(id);
  return Object.assign(el, { held });
}

describe("trackPress, a TOUCH source (Phase 11)", () => {
  it("has no compat-mouseup backstop: another finger's tap (a mouseup with no pointerId) never ends it", () => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 7, touch: true }, h));
    fire("mouseup", { button: 0, buttons: 0 });
    fire("pointermove", { pointerId: 7, clientX: 4, button: -1, buttons: 1 });
    expect(calls).toEqual(["move:pointermove:4"]);
    fire("pointerup", { pointerId: 7, buttons: 0 });
    expect(calls).toEqual(["move:pointermove:4", "up:pointerup"]);
  });

  it("captures to its host at the start, and the HOST losing that capture while live is a cancel", () => {
    const host = capturingHost();
    document.body.appendChild(host);
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 7, touch: true, captureTo: host }, h));
    expect([...host.held]).toEqual([7]);
    host.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 8 }));
    expect(calls).toEqual([]);
    host.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 7 }));
    expect(calls).toEqual(["cancel"]);
    host.remove();
  });

  // Measured in the iPad simulator (C5): a finger that moved before its claim had made the pressed
  // glyph's implicit capture active, and taking capture to the host fired lostpointercapture AT THE
  // GLYPH for the same pointer at its next move — which cancelled the lift.
  it("…but the pressed node losing its implicit capture to the host is not a cancel (another element's lostpointercapture for the same pointer)", () => {
    const host = capturingHost();
    const glyph = document.createElement("span");
    host.appendChild(glyph);
    document.body.appendChild(host);
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 7, touch: true, captureTo: host }, h));
    glyph.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 7 }));
    fire("lostpointercapture", { pointerId: 7 });
    fire("pointermove", { pointerId: 7, clientX: 9, button: -1, buttons: 1 });
    fire("pointerup", { pointerId: 7, buttons: 0 });
    expect(calls).toEqual(["move:pointermove:9", "up:pointerup"]);
    host.remove();
  });

  it("…but after its pointerup a lostpointercapture is never heard", () => {
    const host = capturingHost();
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 7, touch: true, captureTo: host }, h));
    fire("pointerup", { pointerId: 7, buttons: 0 });
    fire("lostpointercapture", { pointerId: 7 });
    expect(calls).toEqual(["up:pointerup"]);
  });

  it("a capture that throws (a synthetic pointer) leaves the session on window listeners alone — and a lostpointercapture then cancels NOTHING", () => {
    const host = document.createElement("div");
    host.setPointerCapture = () => {
      throw new DOMException("no such pointer", "NotFoundError");
    };
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 7, touch: true, captureTo: host }, h));
    fire("lostpointercapture", { pointerId: 7 });
    fire("pointermove", { pointerId: 7, clientX: 9, button: -1, buttons: 1 });
    fire("pointerup", { pointerId: 7, buttons: 0 });
    expect(calls).toEqual(["move:pointermove:9", "up:pointerup"]);
  });

  it("an end() while the finger is still down gives the capture back", () => {
    const host = capturingHost();
    const end = trackPress({ pointerId: 7, touch: true, captureTo: host }, recorder().h);
    end();
    expect([...host.held]).toEqual([]);
  });

  it("a MOUSE pointer source is unchanged: no capture, the backstop kept", () => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 1 }, h));
    fire("mouseup", { button: 0, buttons: 0 });
    expect(calls).toEqual(["up:mouseup"]);
  });
});

describe("the one live press (claimLivePress)", () => {
  it("arming B aborts A once; A's late release does not free B's slot", () => {
    const log: string[] = [];
    const a = () => log.push("abort A");
    const b = () => log.push("abort B");
    const releaseA = claimLivePress(a);
    claimLivePress(b);
    expect(log).toEqual(["abort A"]);
    releaseA(); // A's session ends late
    claimLivePress(() => log.push("abort C"));
    expect(log).toEqual(["abort A", "abort B"]); // B still held the slot, so C aborted it
  });

  it("a released slot aborts nothing at the next arm", () => {
    const log: string[] = [];
    const release = claimLivePress(() => log.push("abort A"));
    release();
    release();
    claimLivePress(() => log.push("abort B"));
    expect(log).toEqual([]);
  });

  it("pointerSession.ts declines HMR now that it holds the slot", () => {
    const src = readFileSync(join(__dirname, "pointerSession.ts"), "utf8");
    expect(src.trimEnd().endsWith("if (import.meta.hot) {\n  import.meta.hot.accept(() => import.meta.hot?.invalidate());\n}")).toBe(true);
    expect(src).not.toMatch(/needs no HMR footer/);
  });
});

describe("trackPress leaves no listener behind", () => {
  /** Every listener `trackPress` puts on `window`, by type AND capture flag, minus every one
   * it takes off — matched by the SAME function, so a removal that names a different handler,
   * the wrong type or the other phase still counts as a leak (the DOM matches a removal on
   * type, function and capture; happy-dom ignores the flag, so only this bookkeeping can tell).
   * The `live` guard makes a leaked listener silent, which is why only the bookkeeping can see
   * one. */
  function ledger() {
    const live = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    const key = (type: string, o: unknown) =>
      (typeof o === "boolean" ? o : !!(o as EventListenerOptions | undefined)?.capture)
        ? `${type} (capture)`
        : type;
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
    const restore = () => {
      window.addEventListener = add;
      window.removeEventListener = remove;
    };
    const left = () => [...live].filter(([, s]) => s.size > 0).map(([t, s]) => `${t}×${s.size}`);
    return { left, restore };
  }

  // In the document, so its lostpointercapture bubbles to the session's window listener.
  const lostHost = document.body.appendChild(capturingHost());
  const endings: [string, PressSource, () => void][] = [
    ["a pointer press ended by its pointerup", { pointerId: 1 }, () => fire("pointerup", { pointerId: 1 })],
    ["a pointer press ended by a chord release", { pointerId: 1 }, () => fire("pointermove", { pointerId: 1, button: 0, buttons: 4 })],
    ["a pointer press ended by the left's compat mouseup", { pointerId: 1 }, () => fire("mouseup", { button: 0, buttons: 1 })],
    ["a pointer press ended by a pointercancel", { pointerId: 1 }, () => fire("pointercancel", { pointerId: 1 })],
    ["a pointer press ended by end()", { pointerId: 1 }, () => {}],
    ["a compat press ended by its mouseup", "mouse", () => fire("mouseup")],
    ["a compat press ended by end()", "mouse", () => {}],
    ["a touch press ended by its pointerup", { pointerId: 7, touch: true }, () => fire("pointerup", { pointerId: 7 })],
    ["a touch press ended by a pointercancel", { pointerId: 7, touch: true }, () => fire("pointercancel", { pointerId: 7 })],
    ["a captured touch press ended by its pointerup", { pointerId: 7, touch: true, captureTo: capturingHost() }, () => fire("pointerup", { pointerId: 7 })],
    ["a captured touch press ended by its host losing its capture", { pointerId: 7, touch: true, captureTo: lostHost }, () => lostHost.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 7 }))],
    ["a captured touch press ended by end()", { pointerId: 7, touch: true, captureTo: capturingHost() }, () => {}],
  ];
  for (const [name, source, finish] of endings) {
    it(`${name}: every listener it added is gone`, () => {
      const l = ledger();
      try {
        const end = trackPress(source, recorder().h);
        expect(l.left().length).toBeGreaterThan(0); // it did listen
        finish();
        end(); // a no-op after an up or a cancel; THE ending for the end() rows
        expect(l.left()).toEqual([]);
      } finally {
        l.restore();
      }
    });
  }
});

describe("trackPress, a compat (mouse) source", () => {
  it("follows mousemove and mouseup — and nothing a pointer sends, cancel included; `buttons` decides nothing here (its first mouseup ends it, as before Phase 10)", () => {
    const { calls, h } = recorder();
    ends.push(trackPress("mouse", h));
    fire("pointermove", { pointerId: 1, clientX: 1 });
    fire("pointercancel", { pointerId: 1 });
    fire("pointerup", { pointerId: 1 });
    fire("mousemove", { clientX: 7 });
    expect(calls).toEqual(["move:mousemove:7"]);
    fire("mouseup");
    fire("mouseup");
    expect(calls).toEqual(["move:mousemove:7", "up:mouseup"]);
  });
});

describe("PressMark", () => {
  it("clear() forgets a mark; clear(token) only its own — a newer set on the same node survives it", () => {
    const grip = document.createElement("div");
    const m = new PressMark();
    m.set({ target: grip });
    m.clear();
    expect(m.take({ target: grip })).toBe(false);
    const old = m.set({ target: grip });
    const newer = m.set({ target: grip });
    expect(newer).not.toBe(old);
    m.clear(old);
    expect(m.take({ target: grip })).toBe(true);
    const t = m.set({ target: grip });
    m.clear(t);
    expect(m.take({ target: grip })).toBe(false);
  });

  it("says the compat mousedown of the press its pointerdown armed is that same press, once", () => {
    const glyph = document.createElement("span");
    const m = new PressMark();
    m.set({ target: glyph });
    expect(m.take({ target: glyph })).toBe(true);
    // consumed: the NEXT press on the same node, with no pointerdown of its own, is new
    expect(m.take({ target: glyph })).toBe(false);
  });

  it("never claims a press on another node, and clears itself either way", () => {
    const a = document.createElement("span");
    const b = document.createElement("span");
    const m = new PressMark();
    m.set({ target: a });
    expect(m.take({ target: b })).toBe(false);
    expect(m.take({ target: a })).toBe(false);
    expect(new PressMark().take({ target: a })).toBe(false);
  });
});
