import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isKeyboardPayload, isSoft, SOFT_KEYBOARD_MIN_PX } from "./keyboardModel";

/** The payload literal cargo pins (`keyboard_model::tests`) and qa sends (`kbShow`). */
const LITERAL = '{"phase":"show","overlap":400.0,"height":400.0,"duration":250.0,"curve":7,"docked":true,"local":true,"seq":1}';

describe("the soft keyboard's floor", () => {
  it("is 120 px: a docked frame of 119 is a hardware keyboard's bar, 120 is soft", () => {
    expect(SOFT_KEYBOARD_MIN_PX).toBe(120);
    expect(isSoft({ docked: true, height: 119 })).toBe(false);
    expect(isSoft({ docked: true, height: 120 })).toBe(true);
    expect(isSoft({ docked: true, height: 365 })).toBe(true);
  });

  it("is never soft undocked (a floating or split keyboard), however tall", () => {
    expect(isSoft({ docked: false, height: 400 })).toBe(false);
  });
});

describe("isKeyboardPayload", () => {
  it("accepts the literal qa sends", () => {
    expect(readFileSync(join(__dirname, "..", "..", "scripts", "qa.mjs"), "utf8")).toContain(LITERAL);
    expect(isKeyboardPayload(JSON.parse(LITERAL))).toBe(true);
    for (const phase of ["show", "change", "hide"]) expect(isKeyboardPayload({ ...JSON.parse(LITERAL), phase })).toBe(true);
  });

  it("rejects a missing seq, a fourth phase, a string overlap, a missing height, and the rest", () => {
    const ok = JSON.parse(LITERAL) as Record<string, unknown>;
    const without = (k: string) => Object.fromEntries(Object.entries(ok).filter(([key]) => key !== k));
    expect(isKeyboardPayload(without("seq"))).toBe(false);
    expect(isKeyboardPayload({ ...ok, phase: "float" })).toBe(false);
    expect(isKeyboardPayload({ ...ok, overlap: "400" })).toBe(false);
    expect(isKeyboardPayload(without("height"))).toBe(false);
    expect(isKeyboardPayload({ ...ok, duration: Number.NaN })).toBe(false);
    expect(isKeyboardPayload({ ...ok, curve: 7.5 })).toBe(false);
    expect(isKeyboardPayload({ ...ok, seq: 1.5 })).toBe(false);
    expect(isKeyboardPayload({ ...ok, docked: 1 })).toBe(false);
    expect(isKeyboardPayload({ ...ok, local: "true" })).toBe(false);
    expect(isKeyboardPayload(null)).toBe(false);
    expect(isKeyboardPayload("show")).toBe(false);
  });
});
