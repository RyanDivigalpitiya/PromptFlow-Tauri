import { describe, expect, it } from "vitest";
import { adjustRangesAt, adjustRangesForEdit, adjustRangesForSplice, editSplice, insertionStyle, insertStyled, mapOffsetThroughEdit, spliceAtCaret, styledAt, toggleBold } from "./bold";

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

  it("never bolds an emoji typed just before a bold emoji after a plain character — the diff reads code points (review R12, a desktop fix)", () => {
    // R12's invariant: an emoji typed before another reads as an insertion at the code-point BOUNDARY, never one
    // unit inside the emoji (😀, 😁 and 👍 share the high half 0xD83D). Since Ryan's 2026-12-14 rule a typed
    // character takes the style BEFORE the caret, so the case that tells the two readings apart has a plain
    // character there: "x😀" with 😀 bold, 😁 typed between them, stays plain and the run moves with 😀. (Read
    // one unit inside, it would take 😀's own high half — bold.)
    expect(adjustRangesForEdit([1, 2], "x\u{1F600}abc", "x\u{1F601}\u{1F600}abc")).toEqual([3, 2]);
    expect(adjustRangesForEdit([1, 5], "x\u{1F600} hi", "x\u{1F44D}\u{1F600} hi")).toEqual([3, 5]);
    // At the very start the new rule takes the FIRST character's style: 😁 typed before a bold 😀 is bold — the
    // WHOLE emoji, both of its units (it was plain under the old rule: [2, 2]).
    expect(adjustRangesForEdit([0, 2], "\u{1F600}abc", "\u{1F601}\u{1F600}abc")).toEqual([0, 4]);
    expect(adjustRangesForEdit([0, 5], "\u{1F600} hi", "\u{1F44D}\u{1F600} hi")).toEqual([0, 7]);
    // Typing INSIDE a run (between two bold emoji) still inherits it.
    expect(adjustRangesForEdit([0, 4], "\u{1F600}\u{1F680}", "\u{1F600}x\u{1F680}")).toEqual([0, 5]);
    // A plain emoji typed after a bold one: the bold continues over the whole new emoji, never half of it.
    expect(adjustRangesForEdit([0, 2], "\u{1F600}", "\u{1F600}\u{1F601}")).toEqual([0, 4]);
  });
});

describe("typing takes the style before the caret (Ryan, 2026-12-14: the macOS typing-attributes rule)", () => {
  it("continues a run at its END — Ryan's case: a bold phase title, left and come back to, typed on at its end", () => {
    // "Ship it" bold end to end, " now" typed at the end: bold all through (it came out plain under the old rule).
    expect(adjustRangesForEdit([0, 7], "Ship it", "Ship it now")).toEqual([0, 11]);
    expect(adjustRangesForEdit([0, 7], "Ship it", "Ship it ")).toEqual([0, 8]);
    // At a run's end mid-text: "abcde" with "bc" bold, X typed after c.
    expect(adjustRangesForEdit([1, 2], "abcde", "abcXde")).toEqual([1, 3]);
    // At a run's START the character before is plain: the new text is plain and the run moves.
    expect(adjustRangesForEdit([1, 2], "abcde", "aXbcde")).toEqual([2, 2]);
  });

  it("at offset 0 takes the FIRST character's style; into an empty text, none", () => {
    expect(adjustRangesForEdit([0, 4], "Solo", "!Solo")).toEqual([0, 5]);
    expect(adjustRangesForEdit([1, 3], "Solo", "!Solo")).toEqual([2, 3]);
    expect(adjustRangesForEdit([], "", "abc")).toEqual([]);
  });

  it("strictly inside a run still joins it, as before", () => {
    expect(adjustRangesForEdit([1, 3], "abcde", "abcXde")).toEqual([1, 4]);
  });

  it("a replacement takes the FIRST replaced character's style", () => {
    // "abcdef", "cd" bold: "cd" replaced by "XYZ" — bold.
    expect(adjustRangesForEdit([2, 2], "abcdef", "abXYZef")).toEqual([2, 3]);
    // "bc" replaced, b plain and c bold: plain, and the bold left of the run is gone with c.
    expect(adjustRangesForEdit([2, 2], "abcdef", "aXYdef")).toEqual([3, 1]);
    // "de" replaced, d bold and e plain: bold.
    expect(adjustRangesForEdit([2, 2], "abcdef", "abcXYf")).toEqual([2, 3]);
    // The whole text replaced: the first character's.
    expect(adjustRangesForEdit([0, 3], "abcdef", "XY")).toEqual([0, 2]);
    expect(adjustRangesForEdit([3, 3], "abcdef", "XY")).toEqual([]);
  });

  it("applies to each list on its own: bold, italic and underline each read their own character before the caret", () => {
    const old = "ab";
    const next = "abc";
    expect(adjustRangesForEdit([1, 1], old, next)).toEqual([1, 2]);
    expect(adjustRangesForEdit([0, 1], old, next)).toEqual([0, 1]);
  });

  it("insertionStyle reads the rule at a collapsed caret, the same answer as the edit gives, at every caret of every run layout", () => {
    const TEXTS = ["", "a", "ab", "abc", "aab", "a a", "a\u{1F600}b", "\u{1F600}\u{1F680}", "\u{1F600}\u{1F600}"];
    for (const t of TEXTS) {
      // Every run layout over t: each unit in or out.
      for (let mask = 0; mask < 1 << t.length; mask++) {
        const ranges: number[] = [];
        for (let i = 0; i < t.length; i++) if (mask & (1 << i)) ranges.push(i, 1);
        for (let at = 0; at <= t.length; at++) {
          if (at > 0 && at < t.length && t.charCodeAt(at - 1) >= 0xd800 && t.charCodeAt(at - 1) <= 0xdbff) continue;
          // A character that appears nowhere, and every character of the text itself — so the one typed is also
          // the one after the caret, where the greedy diff alone reads it typed further on (8.1's review).
          for (const c of new Set(["Z", ...t])) {
            const next = t.slice(0, at) + c + t.slice(at);
            const got = adjustRangesAt(ranges, t, next, { caret: at + c.length });
            const typed = [...Array(c.length).keys()].map((k) => styledAt(got, at + k));
            const where = `${JSON.stringify(t)} ${JSON.stringify(ranges)} ${JSON.stringify(c)} at ${at}`;
            expect(typed, where).toEqual(typed.map(() => insertionStyle(ranges, t.length, at)));
            // The rest of the text keeps its own style, moved past what went in.
            for (let i = 0; i < t.length; i++) expect(styledAt(got, i < at ? i : i + c.length), `${where}: unit ${i}`).toBe(styledAt(ranges, i));
          }
        }
      }
    }
  });

  it("adjustRangesForSplice: a known splice, the inserted span by the typing rule", () => {
    // A pure insertion at the end of "Phase 1" bold, mid-text: bold.
    expect(adjustRangesForSplice([0, 7], 15, 7, 7, 1)).toEqual([0, 8]);
    // A replacement of [2, 6) of "Ship it" ("ip i", its first character bold) by one unit: bold.
    expect(adjustRangesForSplice([0, 4], 7, 2, 6, 1)).toEqual([0, 3]);
    // A deletion: the run closes up.
    expect(adjustRangesForSplice([1, 3], 5, 2, 3, 0)).toEqual([1, 2]);
    // No runs: the same array back.
    const none: number[] = [];
    expect(adjustRangesForSplice(none, 5, 1, 1, 3)).toBe(none);
  });

  it("insertStyled gives an insertion at a caret the value asked for, the rest moved with the text", () => {
    expect(insertStyled([0, 7], 7, 7, 4, false)).toEqual([0, 7]);
    expect(insertStyled([0, 7], 7, 7, 4, true)).toEqual([0, 11]);
    expect(insertStyled([0, 7], 7, 3, 2, false)).toEqual([0, 3, 5, 4]);
    expect(insertStyled([], 0, 0, 3, true)).toEqual([0, 3]);
    expect(insertStyled([2, 2], 6, 0, 1, false)).toEqual([3, 2]);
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
    // …and the selection and the runs still read the edit the same way: both at the boundary before 😀, so a
    // run over 😀 alone, after a plain character, moves exactly as the selection does. (At offset 0 the runs now
    // take the FIRST character's style — Ryan's 2026-12-14 rule — so the old pair, 👍 typed at 0, no longer
    // compares a style rule with a selection; mid-row the two still meet on the boundary.)
    const [lo, hi] = carry(2, 4, "x \u{1F600}yo", "x \u{1F680}\u{1F600}yo");
    expect([lo, hi - lo]).toEqual(adjustRangesForEdit([2, 2], "x \u{1F600}yo", "x \u{1F680}\u{1F600}yo"));
  });
});

describe("an edit read where it was made (adjustRangesAt, spliceAtCaret — 8.1's review)", () => {
  it("a key typed at the end of a styled word that a SPACE follows takes the word's style, not the space's", () => {
    // "Phase 1 — Build", "Phase 1" bold, " " typed at 7: the greedy diff reads it after the space (at 8) and gives
    // it the space's plain style; read at the caret it is the word's.
    expect(adjustRangesForEdit([0, 7], "Phase 1 — Build", "Phase 1  — Build")).toEqual([0, 7]);
    expect(adjustRangesAt([0, 7], "Phase 1 — Build", "Phase 1  — Build", { caret: 8 })).toEqual([0, 8]);
    // …and "a" after it inherits the bold space.
    expect(adjustRangesAt([0, 8], "Phase 1  — Build", "Phase 1 a — Build", { caret: 9 })).toEqual([0, 9]);
  });

  it("the review's cases, key by key: \"Deploy\" bold + \" staging\", \"Note:\" underlined + \" also\", and the reverse", () => {
    const typeAt = (ranges: number[], text: string, at: number, keys: string) => {
      for (const k of keys) {
        const next = text.slice(0, at) + k + text.slice(at);
        ranges = adjustRangesAt(ranges, text, next, { caret: at + k.length });
        text = next;
        at += k.length;
      }
      return { text, ranges };
    };
    expect(typeAt([0, 6], "Deploy to prod", 6, " staging")).toEqual({ text: "Deploy staging to prod", ranges: [0, 14] });
    expect(typeAt([0, 5], "Note: call Sam", 5, " also")).toEqual({ text: "Note: also call Sam", ranges: [0, 10] });
    // A plain word followed by a bold " Bold": " x" typed after "plain" stays plain (the greedy diff made it bold).
    expect(typeAt([5, 5], "plain Bold", 5, " x")).toEqual({ text: "plain x Bold", ranges: [7, 5] });
    // The greedy diff alone, for the record: each came out the other way.
    expect(adjustRangesForEdit([0, 6], "Deploy to prod", "Deploy  to prod")).toEqual([0, 6]);
    expect(adjustRangesForEdit([5, 5], "plain Bold", "plain  Bold")).toEqual([5, 6]);
  });

  it("a deletion is read at the caret too: the character removed is the one the caret was after", () => {
    // "aab", the second "a" bold; the FIRST "a" Backspaced (the caret left at 0): the bold "a" stays bold. The
    // greedy diff reads the second one gone.
    expect(adjustRangesAt([1, 1], "aab", "ab", { caret: 0 })).toEqual([0, 1]);
    expect(adjustRangesForEdit([1, 1], "aab", "ab")).toEqual([]);
    // The second "a" removed (the caret at 1): gone with it.
    expect(adjustRangesAt([1, 1], "aab", "ab", { caret: 1 })).toEqual([]);
  });

  it("an edit the caret does not explain — a replacement, a caret elsewhere, no caret, a split surrogate pair — is the greedy one splice", () => {
    expect(spliceAtCaret("abcdef", "abXYZef", 5)).toEqual({ from: 2, to: 4, insLen: 3 });
    // An insertion the caret is not at the end of.
    expect(spliceAtCaret("Ship it", "Ship it now", 3)).toEqual(spliceAtCaret("Ship it", "Ship it now", null));
    expect(spliceAtCaret("Ship it", "Ship it now", null)).toEqual({ from: 7, to: 7, insLen: 4 });
    // A caret that would read the insertion one unit inside an emoji (a "Y" between 😀's two halves): the diff's
    // code-point reading instead, the whole emoji replaced.
    expect(spliceAtCaret("x\u{1F600}", "x\uD83DY\uDE00", 3)).toEqual({ from: 1, to: 3, insLen: 3 });
    // An emoji typed before another, the caret after it: at the boundary.
    expect(spliceAtCaret("x\u{1F600}", "x\u{1F601}\u{1F600}", 3)).toEqual({ from: 1, to: 1, insLen: 2 });
    // The same text: an empty splice.
    expect(adjustRangesAt([0, 2], "ab", "ab", { caret: 1 })).toEqual([0, 2]);
  });

  it("an exact splice: a paste over a selection takes the first replaced character's style for all of it", () => {
    // "abd" bold [0, 1] wholly replaced by "abc": the greedy diff keeps "ab" char by char; the splice gives all
    // three the first replaced character's bold.
    expect(adjustRangesForEdit([0, 1], "abd", "abc")).toEqual([0, 1]);
    expect(adjustRangesAt([0, 1], "abd", "abc", { from: 0, to: 3 })).toEqual([0, 3]);
    // A splice that does not match the texts falls back to the diff.
    expect(adjustRangesAt([0, 1], "abd", "abc", { from: 1, to: 1 })).toEqual(adjustRangesForEdit([0, 1], "abd", "abc"));
  });
});
