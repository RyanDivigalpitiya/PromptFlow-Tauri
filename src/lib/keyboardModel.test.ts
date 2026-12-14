import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { barGroupsFor, barMayShow, barModeFor, fieldFacts, isKeyboardPayload, isSoft, KB_EASE, SOFT_KEYBOARD_MIN_PX, type FieldFacts } from "./keyboardModel";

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
    // A Project Tracker label being edited (step 4.3): a one-line contenteditable span — Dismiss only.
    expect(barModeFor(f("span", ["tracker-pname", "tracker-editing"], true))).toBe("field");
    expect(barModeFor(f("span", ["tracker-title", "tracker-editing"], true))).toBe("field");
    // At rest it is no field at all.
    expect(barModeFor(f("span", ["tracker-sname"]))).toBe(null);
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

/** The toolbar's order (`barGroupsFor`): the iPad's is Phase 12's with New line after Underline;
 * the iPhone's (Ryan, 2026-12-04) carries the row actions its rows no longer draw — Outdent, Indent,
 * Zoom in, Paste, Kind | New line, Move up, Move down | Complete, Pin, Add note, Delete — and no
 * B / I / U (iOS's edit menu has them) or Undo / Redo (the top bar has them). The checks' own literals
 * are read here, so vitest, qa and the simulator checks meet at one order per idiom. */
describe("barGroupsFor (the toolbar's buttons, in order)", () => {
  const IPAD = [["outdent", "indent"], ["moveUp", "moveDown"], ["complete", "kind"], ["bold", "italic", "underline", "newline"], ["undo", "redo"]];
  const PHONE = [["outdent", "indent", "zoom", "paste", "kind"], ["newline", "moveUp", "moveDown"], ["complete", "pin", "note", "delete"]];
  const root = join(__dirname, "..", "..");
  /** A JSON array literal assigned to `name` in a script (`const NAME = [...]` or `NAME='[...]'`). */
  const literal = (file: string, re: RegExp): string[] => {
    const m = readFileSync(join(root, file), "utf8").match(re);
    expect(m, `${file}: ${re}`).not.toBeNull();
    return JSON.parse(m![1]);
  };
  it("the iPad's outline mode: New line after Underline (Phase 13's C5 order, unchanged)", () => {
    expect(barGroupsFor("outline", false)).toEqual(IPAD);
  });
  it("the iPhone's outline mode: Outdent, Indent, Zoom in, Paste, Kind first; the row's actions in; no B / I / U, Undo or Redo", () => {
    expect(barGroupsFor("outline", true)).toEqual(PHONE);
    expect(barGroupsFor("outline", true)[0].slice(0, 2)).toEqual(["outdent", "indent"]);
    const phone = barGroupsFor("outline", true).flat();
    const ipad = barGroupsFor("outline", false).flat();
    for (const gone of ["bold", "italic", "underline", "undo", "redo"]) expect(phone).not.toContain(gone);
    // Every other iPad button is still there, and the row's own actions are the iPhone's alone.
    expect(ipad.filter((a) => !["bold", "italic", "underline", "undo", "redo"].includes(a)).every((a) => phone.includes(a))).toBe(true);
    expect(phone.filter((a) => !ipad.includes(a))).toEqual(["zoom", "paste", "pin", "note", "delete"]);
  });
  it("note: Undo, Redo on the iPad, no group on the iPhone; sheet: Undo, Redo on both; field: no group (Dismiss alone) on both", () => {
    expect(barGroupsFor("note", false)).toEqual([["undo", "redo"]]);
    expect(barGroupsFor("note", true)).toEqual([]);
    for (const phone of [false, true]) {
      expect(barGroupsFor("sheet", phone)).toEqual([["undo", "redo"]]);
      expect(barGroupsFor("field", phone)).toEqual([]);
    }
  });
  it("is the order the checks read: qa 22c's KB_ACTIONS (the iPad) and KB_ACTIONS_PHONE, the iPad check's KB_ACTIONS and the phone check's KB_ACTIONS_PHONE, each with Dismiss last", () => {
    const flat = (phone: boolean) => [...barGroupsFor("outline", phone).flat(), "dismiss"];
    expect(literal("scripts/qa.mjs", /const KB_ACTIONS = (\[[^\]]*\]);/)).toEqual(flat(false));
    expect(literal("scripts/qa.mjs", /const KB_ACTIONS_PHONE = (\[[^\]]*\]);/)).toEqual(flat(true));
    expect(literal("scripts/sim-phase12-check.sh", /^KB_ACTIONS='(\[[^\]]*\])'$/m)).toEqual(flat(false));
    expect(literal("scripts/sim-phone-check.sh", /^KB_ACTIONS_PHONE='(\[[^\]]*\])'$/m)).toEqual(flat(true));
  });
});
