import { describe, expect, it } from "vitest";
import { adjustRangesForEdit, editSplice, mapOffsetThroughEdit, toggleBold } from "./bold";

describe("bold runs", () => {
  it("toggles bold on, merges adjacent runs, and toggles back off", () => {
    const text = "hello world";
    let r = toggleBold([], text.length, 0, 5);
    expect(r).toEqual([0, 5]);
    r = toggleBold(r, text.length, 5, 11);
    expect(r).toEqual([0, 11]);
    r = toggleBold(r, text.length, 0, 11);
    expect(r).toEqual([]);
  });

  it("unbolds only when the whole selection is bold", () => {
    // Half-bold selection → bolds the rest.
    const r = toggleBold([0, 3], 6, 0, 6);
    expect(r).toEqual([0, 6]);
  });

  it("shifts ranges across an insertion before the run", () => {
    // "abcdef" with bold "cd" → insert "XY" at 0.
    const r = adjustRangesForEdit([2, 2], "abcdef", "XYabcdef");
    expect(r).toEqual([4, 2]);
  });

  it("extends a run when typing inside it", () => {
    // bold "bcd" in "abcde", type X between c and d.
    const r = adjustRangesForEdit([1, 3], "abcde", "abcXde");
    expect(r).toEqual([1, 4]);
  });

  it("clips a run when its text is deleted", () => {
    // bold "cd" in "abcdef", delete "cd".
    const r = adjustRangesForEdit([2, 2], "abcdef", "abef");
    expect(r).toEqual([]);
  });

  it("never bolds an emoji typed just before a bold emoji — the diff reads code points (review R12, a desktop fix)", () => {
    // Bold 😀; 😁 typed before it: the run moves with 😀 and the new emoji stays plain.
    expect(adjustRangesForEdit([0, 2], "\u{1F600}abc", "\u{1F601}\u{1F600}abc")).toEqual([2, 2]);
    // Bold "😀 hi"; 👍 typed at 0.
    expect(adjustRangesForEdit([0, 5], "\u{1F600} hi", "\u{1F44D}\u{1F600} hi")).toEqual([2, 5]);
    // Typing INSIDE a run (between two bold emoji) still inherits it.
    expect(adjustRangesForEdit([0, 4], "\u{1F600}\u{1F680}", "\u{1F600}x\u{1F680}")).toEqual([0, 5]);
  });
});

/** A selection [lo, hi] carried through oldText → newText, as RowEditor's mobile adoption maps it
 * (Phase 12.4, D12.11): the smaller end with side `start`, the larger with `end`. */
const carry = (lo: number, hi: number, oldText: string, newText: string) => [
  mapOffsetThroughEdit(lo, oldText, newText, "start"),
  mapOffsetThroughEdit(hi, oldText, newText, "end"),
];

describe("editSplice — the one diff the runs and a carried selection share", () => {
  it("reads an insertion, a deletion and a replacement as one splice, the greedy prefix first", () => {
    expect(editSplice("hello world", "XYhello world")).toEqual({ p: 0, s: 11, e: 0, insertedLen: 2 });
    expect(editSplice("hello world", "hello")).toEqual({ p: 5, s: 0, e: 11, insertedLen: 0 });
    expect(editSplice("abc def", "XYZdef")).toEqual({ p: 0, s: 3, e: 4, insertedLen: 3 });
    // Ambiguous: "h" before "hello" is read as an insertion at 1 (the greedy prefix).
    expect(editSplice("hello", "hhello")).toEqual({ p: 1, s: 4, e: 1, insertedLen: 1 });
  });
  it("reads every edit on CODE-POINT boundaries: never a prefix ending, or a suffix starting, inside a surrogate pair (review R12)", () => {
    // 😁 typed before 😀: both start 0xD83D, so a prefix of code units would stop between 😀's halves.
    expect(editSplice("\u{1F600}abc", "\u{1F601}\u{1F600}abc")).toEqual({ p: 0, s: 5, e: 0, insertedLen: 2 });
    // 👍 typed before 😀 (0xD83D 0xDC4D before 0xD83D 0xDE00): the whole 👍 is the insertion, at 0.
    expect(editSplice("\u{1F600} hi", "\u{1F44D}\u{1F600} hi")).toEqual({ p: 0, s: 5, e: 0, insertedLen: 2 });
    // A suffix that would start on a low half: 😀 → 🈀 share only their LOW half (0xDE00).
    expect(editSplice("ab\u{1F600}", "\u{1F200}")).toEqual({ p: 0, s: 0, e: 4, insertedLen: 2 });
    // 😀 → 😁 in the middle: exactly the emoji is replaced.
    expect(editSplice("a\u{1F600}b", "a\u{1F601}b")).toEqual({ p: 1, s: 1, e: 3, insertedLen: 2 });
    // Every p, e and p + insertedLen lands on a boundary in both texts.
    const boundary = (t: string, i: number) => i <= 0 || i >= t.length || !(t.charCodeAt(i - 1) >= 0xd800 && t.charCodeAt(i - 1) <= 0xdbff);
    const E = ["", "a", "\u{1F600}", "\u{1F601}", "\u{1F44D}", "\u{1F200}", "\u{1F680}", "x\u{1F600}y"];
    for (const a of E) for (const b of E) for (const c of E) for (const d of E) {
      const o = a + b + c;
      const n = a + d + c;
      const { p, e, insertedLen } = editSplice(o, n);
      expect([boundary(o, p), boundary(o, e), boundary(n, p), boundary(n, p + insertedLen)], `${JSON.stringify(o)} → ${JSON.stringify(n)}`).toEqual([true, true, true, true]);
    }
  });
});

describe("mapOffsetThroughEdit (the mobile selection carry, design-p12 §4.6)", () => {
  const T = "hello world";
  it("leaves an offset before the splice alone and shifts one after it by the length change, on either side", () => {
    // "!!" replaces "o w" (old [4, 7)) — the selection [0, 2] is before it, [8, 11] after it.
    const N = "hell!!orld";
    expect(carry(0, 2, T, N)).toEqual([0, 2]);
    expect(carry(8, 11, T, N)).toEqual([7, 10]);
  });
  it("absorbs an edit the selection overlaps: a start inside it goes to the splice's start, an end inside to the inserted text's end", () => {
    // "!!" replaces "o w" (old [4, 7)); the selection [5, 9] begins inside the replaced span, [2, 5] ends inside it.
    const N = "hell!!orld";
    expect(mapOffsetThroughEdit(5, T, N, "start")).toBe(4);
    expect(mapOffsetThroughEdit(5, T, N, "end")).toBe(6);
    expect(carry(5, 9, T, N)).toEqual([4, 8]);
    expect(carry(2, 5, T, N)).toEqual([2, 6]);
  });
  it("THE BOUNDARIES: an insertion exactly at the start moves both ends, exactly at the end moves neither, strictly inside moves only the end", () => {
    expect(carry(0, 5, T, "XY" + T)).toEqual([2, 7]);
    expect(carry(0, 5, T, "helloXY world")).toEqual([0, 5]);
    expect(carry(0, 5, T, "heXYllo world")).toEqual([0, 7]);
  });
  it("leaves the selection's length alone for a replacement that starts where it ends, or ends where it starts", () => {
    // " world" (old [5, 11)) replaced by "!" — it starts where [0, 5] ends.
    expect(carry(0, 5, T, "hello!")).toEqual([0, 5]);
    // "abc " (old [0, 4)) replaced by "XYZ" — it ends where [4, 7] ("def") starts.
    expect(carry(4, 7, "abc def", "XYZdef")).toEqual([3, 6]);
  });
  it("collapses a selection whose text was deleted exactly", () => {
    expect(carry(0, 5, T, " world")).toEqual([0, 0]);
    expect(carry(6, 11, T, "hello ")).toEqual([6, 6]);
  });
  it("follows the GREEDY prefix where the diff is ambiguous (the stated limit): \"h\" before a selected \"hello\" grows it to \"hhello\"", () => {
    expect(carry(0, 5, "hello", "hhello")).toEqual([0, 6]);
  });
  it("maps nothing when the text did not change (a style-only delta)", () => {
    expect(carry(2, 7, T, T)).toEqual([2, 7]);
  });
  it("moves with a bold run through an edit before, inside and after the selection — one diff for both", () => {
    // "say hello now": "hello" bold ([4, 5]) and selected ([4, 9]).
    const S = "say hello now";
    for (const N of ["well, say hello now", "say helXlo now", "say hello now!"]) {
      const [lo, hi] = carry(4, 9, S, N);
      const run = adjustRangesForEdit([4, 5], S, N);
      expect([lo, hi - lo], N).toEqual(run);
    }
  });
  it("counts UTF-16 code units through emoji, and never leaves an end between a surrogate pair's halves", () => {
    // An emoji (two code units) inserted before a selected "hello": the selection moves by 2.
    expect(carry(3, 8, "\u{1F600} hello", "\u{1F389}\u{1F600} hello")).toEqual([5, 10]);
    // An emoji replaced by another that shares its HIGH half (😀 → 😁): still exactly the emoji.
    expect(carry(1, 3, "a\u{1F600}b", "a\u{1F601}b")).toEqual([1, 3]);
    // An edit whose units share a pair's half: a start absorbed there goes to the splice's start …
    expect(mapOffsetThroughEdit(2, "\u{1F600}x", "\u{1F601}", "start")).toBe(0);
    // … and an end absorbed where only the LOW half is shared goes past the inserted pair.
    expect(mapOffsetThroughEdit(2, "ab\u{1F600}", "\u{1F200}", "end")).toBe(2);
    // The result snap is the guard for an offset that ALREADY split a pair (the diff itself now
    // reads on code-point boundaries): it moves off the pair, to its start or past its end.
    expect(mapOffsetThroughEdit(1, "\u{1F600}x", "\u{1F600}xy", "start")).toBe(0);
    expect(mapOffsetThroughEdit(1, "\u{1F600}x", "\u{1F600}xy", "end")).toBe(2);
  });
  it("keeps a peer's emoji typed just before a selected emoji OUTSIDE the selection — the boundary rule, not the stated limit (review R12)", () => {
    // 😀 selected ([0, 2]); a peer types 👍 in front of it: the selection is still exactly 😀.
    expect(carry(0, 2, "\u{1F600} hi", "\u{1F44D}\u{1F600} hi")).toEqual([2, 4]);
    // 🚀 typed before a selected 😀 mid-row: [2, 4] → [4, 6], not grown to take 🚀 in.
    expect(carry(2, 4, "x \u{1F600}yo", "x \u{1F680}\u{1F600}yo")).toEqual([4, 6]);
    expect(carry(2, 6, "x \u{1F600}yo", "x \u{1F680}\u{1F600}yo")).toEqual([4, 8]);
    // …and the selection and the runs still read the edit the same way.
    const [lo, hi] = carry(0, 2, "\u{1F600} hi", "\u{1F44D}\u{1F600} hi");
    expect([lo, hi - lo]).toEqual(adjustRangesForEdit([0, 2], "\u{1F600} hi", "\u{1F44D}\u{1F600} hi"));
  });
});
