import { describe, expect, it, vi } from "vitest";
import { adjustRangesAt, adjustRangesForEdit, toggleBold } from "./bold";
import type { StyleWhich } from "./mobileInput";
import { afterBoldToggle, type StartBold } from "./startBold";
import {
  carryWithPending,
  insertedAt,
  pendingAfterSelection,
  runsAcrossEdit,
  togglePending,
  toggleAtCaret,
  typedStyleAt,
  type PendingTyping,
  type StyleRuns,
} from "./typingStyle";

// The live editor's typing style (Ryan's 8.1 change, 2026-12-14, and its companion): typed text takes the
// style before the caret (`adjustRangesForEdit`), and a ⌘B / ⌘I / ⌘U with a COLLAPSED caret sets a one-shot
// pending typing style for the next text typed there. A session is replayed as RowEditor runs it: each edit
// through `runsAcrossEdit`, each style key over a selection through `toggleBold` (+ `afterBoldToggle` for
// bold), with the caret collapsed through `toggleAtCaret`, and a caret move through `pendingAfterSelection`.
// qa section 32 drives the real editor on the desktop and iPad pages.

type Session = { text: string; runs: StyleRuns; startBold: StartBold; pending: PendingTyping | null; caret: number };
const session = (text = "", runs: Partial<StyleRuns> = {}, caret = text.length): Session => ({
  text,
  runs: { bold: [], italic: [], underline: [], ...runs },
  startBold: "armed",
  pending: null,
  caret,
});
/** An edit of the whole text, its caret after it at `caret` — carried as RowEditor carries an edit WebKit made:
 * read at that caret (`adjustRangesAt`, 8.1's review). */
function edit(s: Session, next: string, caret: number, tracked = false): Session {
  const r = runsAcrossEdit({ pending: s.pending, startBold: s.startBold }, s.runs, s.text, next, () => tracked, (x) => adjustRangesAt(x, s.text, next, { caret }));
  return { text: next, runs: r.runs, startBold: r.startBold, pending: null, caret };
}
/** Keys typed one at a time at the caret. */
function type(s: Session, chars: string, tracked = false): Session {
  for (const c of chars) s = edit(s, s.text.slice(0, s.caret) + c + s.text.slice(s.caret), s.caret + c.length, tracked);
  return s;
}
/** ⌘B / ⌘I / ⌘U over [a, z) — collapsed when a === z. */
function key(s: Session, which: StyleWhich, a = s.caret, z = a, tracked = false): Session {
  if (a === z) {
    const t = toggleAtCaret({ pending: s.pending, startBold: s.startBold }, which, s.runs[which], s.text, a, () => tracked);
    return { ...s, pending: t.pending, startBold: t.startBold };
  }
  const runs = { ...s.runs, [which]: toggleBold(s.runs[which], s.text.length, a, z) };
  return { ...s, runs, pending: null, startBold: which === "bold" ? afterBoldToggle(s.text) : s.startBold };
}
/** The caret (or a selection) moved: the pending value survives only the same collapsed caret. */
const select = (s: Session, a: number, z = a): Session => ({ ...s, caret: z, pending: pendingAfterSelection(s.pending, { start: a, end: z }) });

describe("the pending value's own rules", () => {
  it("a collapsed-caret toggle sets the OPPOSITE of what typing there would get; again at the same caret flips it back", () => {
    let p = togglePending(null, "bold", 4, true);
    expect(p).toEqual({ at: 4, bold: false });
    p = togglePending(p, "bold", 4, true);
    expect(p).toEqual({ at: 4, bold: true });
    p = togglePending(p, "bold", 4, true);
    expect(p).toEqual({ at: 4, bold: false });
    expect(togglePending(null, "italic", 0, false)).toEqual({ at: 0, italic: true });
  });

  it("each style is its own: ⌘I after ⌘B at the same caret keeps the bold value; at another caret, nothing is kept", () => {
    const p = togglePending(togglePending(null, "bold", 3, true), "italic", 3, false);
    expect(p).toEqual({ at: 3, bold: false, italic: true });
    expect(togglePending(p, "underline", 5, false)).toEqual({ at: 5, underline: true });
  });

  it("survives only the same collapsed caret: another offset, a range or no selection drops it", () => {
    const p: PendingTyping = { at: 3, bold: false };
    expect(pendingAfterSelection(p, { start: 3, end: 3 })).toBe(p);
    expect(pendingAfterSelection(p, { start: 2, end: 2 })).toBeNull();
    expect(pendingAfterSelection(p, { start: 3, end: 5 })).toBeNull();
    expect(pendingAfterSelection(p, null)).toBeNull();
    expect(pendingAfterSelection(null, { start: 3, end: 3 })).toBeNull();
  });

  it("reads an insertion AT the caret, not where the runs' greedy diff would put it", () => {
    expect(insertedAt("Ship it", "Ship it now", 7)).toBe(4);
    // "a" typed at 1 of "aaa": the greedy diff reads it at 3; at the caret it is 1.
    expect(insertedAt("aaa", "aaaa", 1)).toBe(1);
    expect(insertedAt("abc", "abXc", 1)).toBeNull();
    // A deletion, a replacement, no change: none.
    expect(insertedAt("abc", "ab", 2)).toBeNull();
    expect(insertedAt("abc", "aXc", 1)).toBeNull();
    expect(insertedAt("abc", "abc", 3)).toBeNull();
    expect(insertedAt("", "x", 0)).toBe(1);
  });

  it("an edit that is not an insertion at the pending caret is the usual carry, and a style with nothing pending too", () => {
    const carry = vi.fn((r: number[]) => r);
    const p: PendingTyping = { at: 2, bold: false };
    expect(carryWithPending(p, "bold", "ab", "abc", carry)([0, 2])).toEqual([0, 2]);
    expect(carry).not.toHaveBeenCalled();
    expect(carryWithPending(p, "bold", "ab", "a", carry)).toBe(carry);
    expect(carryWithPending(p, "italic", "ab", "abc", carry)).toBe(carry);
    expect(carryWithPending(null, "bold", "ab", "abc", carry)).toBe(carry);
  });

  it("what typing would get: the rule's answer, and for bold on an EMPTY row D6's start bold (asked only then)", () => {
    const tracked = vi.fn(() => true);
    expect(typedStyleAt("bold", [0, 4], "Ship", 4, "armed", tracked)).toBe(true);
    expect(typedStyleAt("bold", [0, 4], "Ship", 0, "armed", tracked)).toBe(true);
    expect(typedStyleAt("bold", [1, 3], "Ship", 1, "armed", tracked)).toBe(false);
    expect(typedStyleAt("italic", [], "", 0, "armed", tracked)).toBe(false);
    expect(tracked).not.toHaveBeenCalled();
    expect(typedStyleAt("bold", [], "", 0, "armed", tracked)).toBe(true);
    expect(typedStyleAt("bold", [], "", 0, "declined", tracked)).toBe(false);
    expect(typedStyleAt("bold", [], "", 0, "armed", () => false)).toBe(false);
  });
});

describe("a session: the style before the caret, and the collapsed caret's pending style", () => {
  it("typing at the end of a bold, italic or underlined text continues the style — each list on its own", () => {
    for (const which of ["bold", "italic", "underline"] as const) {
      const s = type(session("Ship it", { [which]: [0, 7] }), " now");
      expect(s.runs[which]).toEqual([0, 11]);
      for (const other of ["bold", "italic", "underline"] as const) if (other !== which) expect(s.runs[other]).toEqual([]);
    }
  });

  it("⌘B at the end of a bold text, then typing: plain, and it goes on plain; a second ⌘B there instead: bold again", () => {
    let s = key(session("Ship it", { bold: [0, 7] }), "bold");
    expect(s.pending).toEqual({ at: 7, bold: false });
    s = type(s, " now");
    expect(s.text).toBe("Ship it now");
    expect(s.runs.bold).toEqual([0, 7]);
    expect(s.pending).toBeNull();
    let t = key(key(session("Ship it", { bold: [0, 7] }), "bold"), "bold");
    expect(t.pending).toEqual({ at: 7, bold: true });
    t = type(t, " now");
    expect(t.runs.bold).toEqual([0, 11]);
  });

  it("⌘B in a PLAIN text bolds the text typed next, which then goes on bold", () => {
    const s = type(key(session("plain", {}), "bold"), " bold");
    expect(s.runs.bold).toEqual([5, 5]);
  });

  it("⌘I and ⌘U do the same for their own styles, together with ⌘B at one caret", () => {
    let s = key(key(key(session("Ship it", { bold: [0, 7] }), "italic"), "underline"), "bold");
    expect(s.pending).toEqual({ at: 7, italic: true, underline: true, bold: false });
    s = type(s, "!!");
    expect(s.runs).toEqual({ bold: [0, 7], italic: [7, 2], underline: [7, 2] });
  });

  it("the pending value is dropped when the caret moves elsewhere: typing there follows the rule", () => {
    let s = key(session("Ship it", { bold: [0, 7] }), "bold");
    s = select(s, 4);
    expect(s.pending).toBeNull();
    s = type(s, "X");
    expect(s.runs.bold).toEqual([0, 8]);
    // A range drops it too; the caret moved back to where it was does not bring it back.
    let t = key(session("Ship it", { bold: [0, 7] }), "bold");
    t = select(select(t, 0, 7), 7);
    expect(t.pending).toBeNull();
    t = type(t, "!");
    expect(t.runs.bold).toEqual([0, 8]);
  });

  it("is consumed by the first edit whatever it is: a Backspace after the ⌘B leaves typing to the rule", () => {
    let s = key(session("Ship it", { bold: [0, 7] }), "bold");
    s = edit(s, "Ship i", 6);
    expect(s.pending).toBeNull();
    s = type(s, "t");
    expect(s.runs.bold).toEqual([0, 7]);
  });

  it("a paste or an IME commit at the pending caret takes it for its whole span", () => {
    const s0 = key(session("Ship it", { bold: [0, 7] }), "bold");
    const pasted = edit(s0, "Ship it and more", 16);
    expect(pasted.runs.bold).toEqual([0, 7]);
    const s1 = key(session("ab", {}), "underline", 1);
    const ime = edit(s1, "a日本語b", 4);
    expect(ime.runs.underline).toEqual([1, 3]);
  });

  it("an insertion at the caret is placed at the caret, even where the greedy diff reads it elsewhere", () => {
    // "aaa" all bold, ⌘B at 1, "a" typed there: the plain "a" is the second one, not the last.
    const s = type(key(session("aaa", { bold: [0, 3] }, 1), "bold"), "a");
    expect(s.text).toBe("aaaa");
    expect(s.runs.bold).toEqual([0, 1, 2, 2]);
  });

  it("a key typed at the end of a bold word that a space follows is the word's: bold, key after key (8.1's review)", () => {
    // "Phase 1 — Build", "Phase 1" bold, the caret at 7: " a" goes in bold. (The greedy diff read the space as typed
    // after the existing one, and both keys came out plain.)
    const s = type(session("Phase 1 — Build", { bold: [0, 7] }, 7), " a");
    expect(s.text).toBe("Phase 1 a — Build");
    expect(s.runs.bold).toEqual([0, 9]);
    // "Deploy to prod" + " staging" at 6; "Note: call Sam" underlined "Note:" + " also" at 5.
    expect(type(session("Deploy to prod", { bold: [0, 6] }, 6), " staging").runs.bold).toEqual([0, 14]);
    expect(type(session("Note: call Sam", { underline: [0, 5] }, 5), " also").runs.underline).toEqual([0, 10]);
    // The reverse: after a plain word followed by a bold " Bold", " x" stays plain.
    expect(type(session("plain Bold", { bold: [5, 5] }, 5), " x").runs.bold).toEqual([7, 5]);
  });

  it("there, ONE ⌘B means plain: the pending value and the edit read the same caret (8.1's review)", () => {
    // insertionStyle at 7 is bold, so ⌘B pends plain; the space typed is read at 7 too, so it takes the pending value.
    const k = key(session("Phase 1 — Build", { bold: [0, 7] }, 7), "bold");
    expect(k.pending).toEqual({ at: 7, bold: false });
    const s = type(k, " a");
    expect(s.runs.bold).toEqual([0, 7]);
    // …and after a plain word followed by a bold " Bold", one ⌘B means bold.
    expect(type(key(session("plain Bold", { bold: [5, 5] }, 5), "bold"), " x").runs.bold).toEqual([5, 7]);
  });

  it("at offset 0 of a bold text typing is bold (the first character's style); after a ⌘B there, plain", () => {
    expect(type(session("Bold", { bold: [0, 4] }, 0), "X").runs.bold).toEqual([0, 5]);
    expect(type(key(session("Bold", { bold: [0, 4] }, 0), "bold"), "X").runs.bold).toEqual([1, 4]);
  });

  it("a replacement takes the first replaced character's style; with a range selected a style key toggles the range and leaves nothing pending", () => {
    const s = session("Ship it", { bold: [0, 4] });
    expect(edit(s, "Sail it", 2).runs.bold).toEqual([0, 4]);
    const k = key(s, "bold", 0, 4);
    expect(k.pending).toBeNull();
    expect(k.runs.bold).toEqual([]);
  });
});

describe("with D6's start bold (held / declined / armed; tracked and untracked; empty and not)", () => {
  it("an EMPTY tracked row: ⌘B means plain — the start bold declined and the pending value plain agree", () => {
    let s = key(session(), "bold", 0, 0, true);
    expect(s.startBold).toBe("declined");
    expect(s.pending).toEqual({ at: 0, bold: false });
    s = type(s, "plain", true);
    expect(s.runs.bold).toEqual([]);
  });

  it("an EMPTY tracked row, ⌘B twice: bold again — the start bold re-armed and the pending value bold, never toggled twice", () => {
    let s = key(key(session(), "bold", 0, 0, true), "bold", 0, 0, true);
    expect(s.startBold).toBe("armed");
    expect(s.pending).toEqual({ at: 0, bold: true });
    s = type(s, "Ship it", true);
    expect(s.startBold).toBe("held");
    expect(s.runs.bold).toEqual([0, 7]);
  });

  it("an EMPTY untracked row: ⌘B means bold — the pending value gives it; ⌘B twice plain", () => {
    let s = key(session(), "bold", 0, 0, false);
    expect(s.pending).toEqual({ at: 0, bold: true });
    expect(s.startBold).toBe("armed");
    s = type(s, "words", false);
    expect(s.runs.bold).toEqual([0, 5]);
    expect(s.startBold).toBe("armed");
    let t = key(key(session(), "bold", 0, 0, false), "bold", 0, 0, false);
    expect(t.pending).toEqual({ at: 0, bold: false });
    t = type(t, "words", false);
    expect(t.runs.bold).toEqual([]);
  });

  it("an empty tracked row with no ⌘B starts bold and holds it (armed → held); ⌘I there leaves the hold and pends italic", () => {
    expect(type(session(), "Ship it", true)).toMatchObject({ startBold: "held", runs: { bold: [0, 7] } });
    const s = type(key(session(), "italic", 0, 0, true), "Ship it", true);
    expect(s).toMatchObject({ startBold: "held", runs: { bold: [0, 7], italic: [0, 7], underline: [] } });
  });

  it("a NON-empty held row: ⌘B at the caret ends the hold and pends plain; ⌘B twice pends bold, the hold still ended", () => {
    let s = type(session(), "Ab", true);
    expect(s.startBold).toBe("held");
    const once = key(s, "bold", 2, 2, true);
    expect(once).toMatchObject({ startBold: "armed", pending: { at: 2, bold: false } });
    expect(type(once, "c", true).runs.bold).toEqual([0, 2]);
    s = key(once, "bold", 2, 2, true);
    expect(s).toMatchObject({ startBold: "armed", pending: { at: 2, bold: true } });
    expect(type(s, "c", true).runs.bold).toEqual([0, 3]);
  });

  it("a NON-empty untracked or un-bolded tracked row: the start bold is never asked, ⌘B pends from the runs alone", () => {
    const tracked = vi.fn(() => true);
    const t = toggleAtCaret({ pending: null, startBold: "armed" }, "bold", [], "Typed plain", 11, tracked);
    expect(t).toEqual({ pending: { at: 11, bold: true }, startBold: "armed" });
    expect(tracked).not.toHaveBeenCalled();
  });

  it("a row emptied after a ⌘B starts bold again on a tracked row (the edit consumes the pending value and re-arms)", () => {
    let s = key(type(session(), "Ab", true), "bold", 2, 2, true);
    s = edit(s, "", 0, true);
    expect(s).toMatchObject({ startBold: "armed", pending: null });
    s = type(s, "Z", true);
    expect(s.runs.bold).toEqual([0, 1]);
  });

  it("a wrap's own two-splice carry is used for an edit that is not an insertion at the caret", () => {
    const carry = vi.fn((r: number[]) => adjustRangesForEdit(adjustRangesForEdit(r, "ab", "(ab"), "(ab", "(ab)"));
    const r = runsAcrossEdit({ pending: { at: 2, bold: false }, startBold: "armed" }, { bold: [0, 2], italic: [], underline: [] }, "ab", "(ab)", () => false, carry);
    expect(r.runs.bold).toEqual([0, 4]);
    expect(carry).toHaveBeenCalled();
  });
});
