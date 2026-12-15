import { describe, expect, it } from "vitest";
import { applyWrap, wrapAction, wrapRuns } from "./wrap";

describe("wrap-selection", () => {
  it("wraps a plain selection and keeps the inner text selected", () => {
    const a = wrapAction("(", "say word now", 4, 8)!;
    expect(a.type).toBe("wrap");
    const r = applyWrap(a, "(", "say word now", 4, 8);
    expect(r.text).toBe("say (word) now");
    expect(r.text.slice(r.selStart, r.selEnd)).toBe("word");
  });

  it("unwraps one layer when the pair sits just outside the selection", () => {
    const text = "say (word) now";
    const a = wrapAction("(", text, 5, 9)!;
    expect(a.type).toBe("unwrapSurrounding");
    const r = applyWrap(a, "(", text, 5, 9);
    expect(r.text).toBe("say word now");
    expect(r.text.slice(r.selStart, r.selEnd)).toBe("word");
  });

  it("strips an inclusive pair when the selection spans it", () => {
    const text = 'a "quoted" b';
    const a = wrapAction('"', text, 2, 10)!;
    expect(a.type).toBe("unwrapInclusive");
    const r = applyWrap(a, '"', text, 2, 10);
    expect(r.text).toBe("a quoted b");
    expect(r.text.slice(r.selStart, r.selEnd)).toBe("quoted");
  });

  it("does nothing on an empty caret or a non-delimiter", () => {
    expect(wrapAction("(", "word", 2, 2)).toBeNull();
    expect(wrapAction("x", "word", 0, 4)).toBeNull();
  });
});

describe("wrapRuns: a wrap's style runs (8.1's review)", () => {
  /** A wrap of [a, z) of `text` by `ch` through the action wrapAction picks: the new text and one style's runs. */
  const wrap = (text: string, runs: number[], a: number, z: number, ch = "(") => {
    const action = wrapAction(ch, text, a, z)!;
    return { text: applyWrap(action, ch, text, a, z).text, runs: wrapRuns(runs, text.length, action, a, z) };
  };

  it("both delimiters take the first selected character's style: a bold word wrapped mid-sentence is bold delimiters and all", () => {
    // "x word y", "word" bold, wrapped: "(word)" bold. The per-key typing rule gave "(" the plain character
    // before it and ")" the bold "d" before it: [3, 5].
    expect(wrap("x word y", [2, 4], 2, 6)).toEqual({ text: "x (word) y", runs: [2, 6] });
    // A whole bold phase title, its last word wrapped: bold end to end.
    expect(wrap("Phase 1 — Build", [0, 15], 10, 15)).toEqual({ text: "Phase 1 — (Build)", runs: [0, 17] });
  });

  it("a plain word between bold ones keeps plain delimiters; the bold either side is untouched", () => {
    expect(wrap("AB cd EF", [0, 2, 6, 2], 3, 5, "[")).toEqual({ text: "AB [cd] EF", runs: [0, 2, 8, 2] });
  });

  it("a selection whose first character is bold and last plain: both delimiters bold, the text inside as it was", () => {
    expect(wrap("ab cd", [0, 1], 0, 2, "`")).toEqual({ text: "`ab` cd", runs: [0, 2, 3, 1] });
  });

  it("each list on its own, with nothing to carry nothing made", () => {
    expect(wrap("x word y", [], 2, 6)).toEqual({ text: "x (word) y", runs: [] });
    expect(wrap("x word y", [0, 8], 2, 6, '"')).toEqual({ text: 'x "word" y', runs: [0, 10] });
  });

  it("an unwrap removes the two delimiters and moves the rest with its text", () => {
    // The pair just outside the selection.
    expect(wrap("x (word) y", [2, 6], 3, 7)).toEqual({ text: "x word y", runs: [2, 4] });
    // The selection spanning the pair.
    expect(wrap("x (word) y", [3, 5], 2, 8)).toEqual({ text: "x word y", runs: [2, 4] });
    expect(wrap("(ab) cd", [5, 2], 0, 4)).toEqual({ text: "ab cd", runs: [3, 2] });
  });
});
