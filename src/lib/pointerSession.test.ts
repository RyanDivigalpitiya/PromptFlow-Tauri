// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { PressMark, trackPress, type PressHandlers } from "./pointerSession";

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
    type.startsWith("pointer")
      ? new PointerEvent(type, { bubbles: true, ...init })
      : new MouseEvent(type, { bubbles: true, ...init }),
  );

const ends: (() => void)[] = [];
afterEach(() => {
  for (const e of ends.splice(0)) e();
});

describe("trackPress, a pointer source", () => {
  it("follows ONLY its own pointerId: a second pointer's move, up and cancel never reach it", () => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 1 }, h));
    fire("pointermove", { pointerId: 2, clientX: 5 });
    fire("pointerup", { pointerId: 2 });
    fire("pointercancel", { pointerId: 2 });
    fire("pointermove", { pointerId: 1, clientX: 9 });
    expect(calls).toEqual(["move:pointermove:9"]);
    fire("pointerup", { pointerId: 1 });
    expect(calls).toEqual(["move:pointermove:9", "up:pointerup"]);
  });

  it("ignores the compat mouse events — a pointer press ends at its pointerup, once", () => {
    const { calls, h } = recorder();
    ends.push(trackPress({ pointerId: 1 }, h));
    fire("mousemove", { clientX: 3 });
    fire("mouseup");
    expect(calls).toEqual([]);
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

describe("trackPress, a compat (mouse) source", () => {
  it("follows mousemove and mouseup — and nothing a pointer sends, cancel included", () => {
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
