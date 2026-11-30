import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { barMayShow, barModeFor, fieldFacts, isKeyboardPayload, isSoft, KB_EASE, SOFT_KEYBOARD_MIN_PX, type FieldFacts } from "./keyboardModel";

/** The payload literal cargo pins (`keyboard_model::tests`) and qa sends (`kbShow`). */
const LITERAL = '{"phase":"show","overlap":400.0,"height":400.0,"duration":250.0,"curve":7,"docked":true,"local":true,"hardware":null,"since":null,"seq":1}';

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
    // Gate 4's G4-1: the hardware keyboard reading is a boolean, null (GameController could not
    // say) or absent (a build before it); a debug build's UIKit mode a boolean or absent.
    for (const hardware of [true, false, null, undefined]) expect(isKeyboardPayload({ ...ok, hardware })).toBe(true);
    expect(isKeyboardPayload(without("hardware"))).toBe(true);
    expect(isKeyboardPayload({ ...ok, hardware: "false" })).toBe(false);
    expect(isKeyboardPayload({ ...ok, hardware: 0 })).toBe(false);
    expect(isKeyboardPayload({ ...ok, hardware: false, uikitHw: true })).toBe(true);
    expect(isKeyboardPayload({ ...ok, uikitHw: null })).toBe(false);
    for (const since of [0, 14.2, 2322.4, null, undefined]) expect(isKeyboardPayload({ ...ok, since })).toBe(true);
    for (const since of [-1, Number.NaN, "14"]) expect(isKeyboardPayload({ ...ok, since })).toBe(false);
    expect(isKeyboardPayload(null)).toBe(false);
    expect(isKeyboardPayload("show")).toBe(false);
  });
});

describe("barMayShow (the toolbar, Phase 12.1)", () => {
  it("only above a SOFT keyboard that is this app's", () => {
    expect(barMayShow({ docked: true, height: 400, local: true })).toBe(true);
    expect(barMayShow({ docked: true, height: 120, local: true })).toBe(true);
    expect(barMayShow({ docked: true, height: 119, local: true })).toBe(false); // a hardware keyboard's bar
    expect(barMayShow({ docked: false, height: 400, local: true })).toBe(false); // floating / split
    expect(barMayShow({ docked: true, height: 400, local: false })).toBe(false); // another app's keyboard
  });
  it("is judged on the keyboard's height, never its overlap (a window wholly above it still gets the bar)", () => {
    // The payload's overlap is not even read: barMayShow takes docked, height and local only.
    expect(barMayShow({ docked: true, height: 400, local: true, ...({ overlap: 0 } as object) })).toBe(true);
  });
  it("rides the keyboard on a pinned CSS curve", () => {
    expect(KB_EASE).toBe("cubic-bezier(0.19, 0.85, 0.24, 1)");
  });
});

describe("barModeFor (the toolbar's mode)", () => {
  const f = (tag: string, classes: string[], editable = false, extra: Partial<FieldFacts> = {}): FieldFacts => ({ tag, classes, editable, type: tag === "input" ? "text" : null, readOnly: false, ...extra });
  it("names each focused field's mode", () => {
    expect(barModeFor(f("div", ["node-text-wrap", "node-editor"], true))).toBe("outline");
    expect(barModeFor(f("textarea", ["node-textarea", "note-textarea"]))).toBe("note");
    expect(barModeFor(f("div", ["tpl-editor"], true))).toBe("sheet");
    expect(barModeFor(f("input", ["tpl-name"]))).toBe("sheet");
    expect(barModeFor(f("input", ["pair-input"]))).toBe("field"); // [data-pair-field] input
    expect(barModeFor(f("textarea", []))).toBe("field");
    expect(barModeFor(f("div", [], true))).toBe("field");
  });
  it("gives nothing editable no bar", () => {
    expect(barModeFor(f("button", ["strip-btn"]))).toBe(null);
    expect(barModeFor(f("body", []))).toBe(null);
    expect(barModeFor(null)).toBe(null);
    expect(barModeFor(f("div", ["node-text-wrap"]))).toBe(null); // a static row
    expect(barModeFor(f("input", [], false, { type: "checkbox" }))).toBe(null);
    expect(barModeFor(f("input", [], false, { type: "range" }))).toBe(null);
    expect(barModeFor(f("input", [], false, { readOnly: true }))).toBe(null);
  });
  it("reads an element's facts (a stand-in with the DOM's shape)", () => {
    const el = (tagName: string, cls: string[], props: Record<string, unknown> = {}, attrs: Record<string, string> = {}) =>
      ({ tagName, classList: cls, getAttribute: (k: string) => attrs[k] ?? null, ...props }) as unknown as Element;
    expect(fieldFacts(null)).toBe(null);
    expect(barModeFor(fieldFacts(el("DIV", ["node-text-wrap", "node-editor"], { isContentEditable: true })))).toBe("outline");
    expect(barModeFor(fieldFacts(el("TEXTAREA", ["node-textarea", "note-textarea"])))).toBe("note");
    expect(barModeFor(fieldFacts(el("INPUT", ["pair-input"], {}, { type: "text" })))).toBe("field");
    expect(barModeFor(fieldFacts(el("INPUT", [], { disabled: true }, { type: "text" })))).toBe(null);
    expect(barModeFor(fieldFacts(el("BUTTON", ["strip-btn"])))).toBe(null);
  });
});
