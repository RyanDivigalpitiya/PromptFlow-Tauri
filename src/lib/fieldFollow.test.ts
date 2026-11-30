// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { followField, revealDelta } from "./fieldFollow";

describe("revealDelta — the least scroll that puts a field inside its box (Phase 13, D13.19)", () => {
  const box = { top: 0, bottom: 132 };
  it("is 0 for a field already inside", () => {
    expect(revealDelta({ top: 10, bottom: 40 }, box)).toBe(0);
    expect(revealDelta({ top: 0, bottom: 132 }, box)).toBe(0);
  });

  it("is positive to bring a field below the box up, negative for one above it", () => {
    expect(revealDelta({ top: 182, bottom: 211 }, box)).toBe(79);
    expect(revealDelta({ top: -30, bottom: -2 }, box)).toBe(-30);
  });

  it("rounds OUTWARD — a scrollTop write is truncated, so 58.4 must write 59 and −3.2 must write −4", () => {
    expect(revealDelta({ top: 150, bottom: 190.4 }, box)).toBe(59);
    expect(revealDelta({ top: -3.2, bottom: 20 }, box)).toBe(-4);
  });

  it("aligns the TOP of a field taller than the box", () => {
    expect(revealDelta({ top: 50, bottom: 400 }, box)).toBe(50);
    expect(revealDelta({ top: -80, bottom: 300 }, box)).toBe(-80);
  });
});

describe("followField", () => {
  it("followField leaves a field with no scroller round it, and anything not focused, alone (happy-dom: no layout, so nothing scrolls)", () => {
    const c = document.createElement("div");
    const input = document.createElement("input");
    c.appendChild(input);
    document.body.appendChild(c);
    expect(() => followField(c)).not.toThrow();
    input.focus();
    expect(() => followField(c)).not.toThrow();
    c.remove();
  });
});
