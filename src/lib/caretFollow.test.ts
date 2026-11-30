import { describe, expect, it } from "vitest";
import { FOLLOW_SETTLE_MS, followAction, followHand, revealDelta } from "./caretFollow";

const box = { top: 44, bottom: 944 };
const line = (top: number, h = 22) => ({ top, bottom: top + h });

describe("revealDelta (the caret follow's scroll)", () => {
  it("is 0 when the caret line is inside the box — a visible caret is never moved", () => {
    expect(revealDelta(line(400), box, 11)).toBe(0);
    expect(revealDelta(line(44), box, 11)).toBe(0);
    expect(revealDelta(line(922), box, 11)).toBe(0);
  });

  it("below the box: the smallest positive scroll, the margin kept under the line", () => {
    expect(revealDelta(line(1000), box, 11)).toBe(1000 + 22 + 11 - 944);
    expect(revealDelta(line(930), box, 0)).toBe(930 + 22 - 944);
  });

  it("above the box: the smallest negative scroll, the margin kept above the line", () => {
    expect(revealDelta(line(10), box, 11)).toBe(10 - 11 - 44);
    expect(revealDelta(line(40), box, 0)).toBe(40 - 44);
  });

  it("a line taller than the box (with its margins): the top wins", () => {
    expect(revealDelta({ top: 1000, bottom: 2000 }, box, 11)).toBe(1000 - 11 - 44);
    expect(revealDelta({ top: 0, bottom: 1000 }, box, 11)).toBe(0 - 11 - 44);
    expect(revealDelta({ top: 900, bottom: 1000 }, { top: 0, bottom: 110 }, 6)).toBe(900 - 6);
  });

  it("applies the margin on both sides", () => {
    const m = 20;
    const down = revealDelta(line(950), box, m);
    const up = revealDelta(line(20), box, m);
    expect(950 + 22 - down).toBe(box.bottom - m);
    expect(20 - up).toBe(box.top + m);
  });
});

describe("followAction", () => {
  it("inside → none, animating or not", () => {
    expect(followAction(line(400), box, false)).toBe("none");
    expect(followAction(line(400), box, true)).toBe("none");
  });

  it("not animating, outside → scroll", () => {
    expect(followAction(line(1000), box, false)).toBe("scroll");
    expect(followAction(line(935), box, false)).toBe("scroll");
  });

  it("animating and WHOLLY outside → end the animation, then scroll", () => {
    expect(followAction(line(944), box, true)).toBe("end-then-scroll");
    expect(followAction(line(1200), box, true)).toBe("end-then-scroll");
    expect(followAction(line(10), box, true)).toBe("end-then-scroll");
  });

  it("animating and PARTLY visible → wait for the teardown", () => {
    expect(followAction(line(935), box, true)).toBe("after-teardown");
    expect(followAction(line(30), box, true)).toBe("after-teardown");
  });
});

/** Gate 4's G4-2: the follow's watch after the outline can still move without the user. */
describe("the follow's watch (G4-2)", () => {
  it("lasts past the keyboard's 383 ms and the virtualizer's 150 ms after the follow's scroll", () => {
    expect(FOLLOW_SETTLE_MS).toBe(600);
    expect(FOLLOW_SETTLE_MS).toBeGreaterThan(383 + 150);
  });

  it("the user's own hand ends it: a press, a finger landing, a wheel", () => {
    const html = {};
    const div = {};
    expect(followHand({ type: "pointerdown", target: div, clientX: 40, clientY: 60 }, html)).toBe("end");
    expect(followHand({ type: "touchstart" }, html)).toBe("end");
    expect(followHand({ type: "wheel" }, html)).toBe("end");
  });

  it("iPadOS's phantom press at (−1, −1) on <html> is no hand", () => {
    const html = {};
    expect(followHand({ type: "pointerdown", target: html, clientX: -1, clientY: -1 }, html)).toBeNull();
    expect(followHand({ type: "pointerdown", target: html, clientX: 10, clientY: 10 }, html)).toBe("end");
  });

  it("a finger or a pen lifting arms it (a touch's end releases the virtualizer's held-back corrections); the trackpad's does not", () => {
    expect(followHand({ type: "pointerup", pointerType: "touch" })).toBe("arm");
    expect(followHand({ type: "pointerup", pointerType: "pen" })).toBe("arm");
    expect(followHand({ type: "pointerup", pointerType: "mouse" })).toBeNull();
  });

  it("anything else leaves it alone — a cancelled pointer (a pan's), a move, a key", () => {
    for (const type of ["pointercancel", "pointermove", "touchmove", "touchend", "keydown", "scroll"]) expect(followHand({ type, pointerType: "touch" })).toBeNull();
  });
});
