import { describe, expect, it } from "vitest";
import { type EscapeFacts, presentationTakesEscape } from "./presentation";

// D11 (step 5.1): Esc leaves Presentation Mode only when nothing else owns that Esc.
const plain: EscapeFacts = {
  presenting: true,
  key: "Escape",
  modified: false,
  prevented: false,
  composing: false,
  menu: false,
  ask: false,
  sheet: false,
  settings: false,
  field: false,
};

describe("presentationTakesEscape", () => {
  it("takes a plain Escape that reaches the window while presenting", () => {
    expect(presentationTakesEscape(plain)).toBe(true);
  });

  it("takes nothing while not presenting", () => {
    expect(presentationTakesEscape({ ...plain, presenting: false })).toBe(false);
  });

  it("takes only Escape, and only unmodified", () => {
    for (const key of ["Esc", "Enter", " ", "q", "Tab"]) expect(presentationTakesEscape({ ...plain, key })).toBe(false);
    expect(presentationTakesEscape({ ...plain, modified: true })).toBe(false);
  });

  it("leaves an Escape an earlier layer took (prevented), or an IME composition's, alone", () => {
    expect(presentationTakesEscape({ ...plain, prevented: true })).toBe(false);
    expect(presentationTakesEscape({ ...plain, composing: true })).toBe(false);
  });

  it("leaves it to whatever is up or focused: a menu, a question, the template sheet, Settings, a field", () => {
    for (const k of ["menu", "ask", "sheet", "settings", "field"] as const) {
      expect(presentationTakesEscape({ ...plain, [k]: true })).toBe(false);
    }
  });
});
