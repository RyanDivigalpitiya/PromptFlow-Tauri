import { describe, expect, it, vi } from "vitest";
import { adjustRangesForEdit, toggleBold } from "./bold";
import { afterBoldToggle, boldAcrossEdit, type StartBold } from "./startBold";
import { runsAcrossEdit, toggleAtCaret, type PendingTyping } from "./typingStyle";

// D6's editor half (Project Tracker step 2.4): the first text typed into an empty project, stage or
// phase row starts bold. A session is replayed here as RowEditor runs it (since step 8.1 with its pending
// typing style, lib/typingStyle.ts): each edit through `runsAcrossEdit` (`boldAcrossEdit` and the pending
// value), each ⌘B over a selection through `toggleBold` and `afterBoldToggle`, each with the caret
// collapsed through `toggleAtCaret`. The session's `state` is the start bold; `pending` the typing style.
type Session = { state: StartBold; text: string; bold: number[]; pending?: PendingTyping | null };
const start = (text = "", bold: number[] = []): Session => ({ state: "armed", text, bold, pending: null });
function edit(s: Session, next: string, tracked = true): Session {
  const r = runsAcrossEdit({ pending: s.pending ?? null, startBold: s.state }, { bold: s.bold, italic: [], underline: [] }, s.text, next, () => tracked);
  return { state: r.startBold, text: next, bold: r.runs.bold, pending: null };
}
/** Typing `chars` one key at a time at the END, as WebKit's input events deliver them. */
function type(s: Session, chars: string, tracked = true): Session {
  for (const c of chars) s = edit(s, s.text + c, tracked);
  return s;
}
function cmdB(s: Session, selStart: number, selEnd: number, tracked = true): Session {
  if (selStart === selEnd) {
    const t = toggleAtCaret({ pending: s.pending ?? null, startBold: s.state }, "bold", s.bold, s.text, selStart, () => tracked);
    return { state: t.startBold, text: s.text, bold: s.bold, pending: t.pending };
  }
  return { state: afterBoldToggle(s.text), text: s.text, bold: toggleBold(s.bold, s.text.length, selStart, selEnd), pending: null };
}
/** The session as RowEditor holds it, its pending value left out (each test asserts that on its own). */
const held = (s: Session) => ({ state: s.state, text: s.text, bold: s.bold });

describe("the first text typed into an empty tracked row starts bold (D6, step 2.4)", () => {
  it("typed one key at a time, the whole text stays bold end to end, not only its first character", () => {
    const s = type(start(), "Ship it");
    expect(held(s)).toEqual({ state: "held", text: "Ship it", bold: [0, 7] });
    // Since Ryan's 2026-12-14 rule the editor's own adjustment gives the same: a key typed at the end of a bold
    // run continues it (it used to leave every later key plain, [0, 1], which is why the hold was needed).
    expect(adjustRangesForEdit([0, 1], "S", "Sh")).toEqual([0, 2]);
  });

  it("a paste, an IME commit or dictation (one edit of many characters) starts bold too, in UTF-16 units", () => {
    expect(edit(start(), "pasted\nlines").bold).toEqual([0, 12]);
    expect(edit(start(), "日本語").bold).toEqual([0, 3]);
    expect(edit(start(), "🚀 launch").bold).toEqual([0, 9]);
  });

  it("while held, an edit anywhere keeps the text bold end to end: a key at the start, a replaced middle, a deletion", () => {
    let s = type(start(), "abc");
    s = edit(s, "Xabc");
    expect(s.bold).toEqual([0, 4]);
    s = edit(s, "Xa—c");
    expect(s.bold).toEqual([0, 4]);
    s = edit(s, "Xa");
    expect(held(s)).toEqual({ state: "held", text: "Xa", bold: [0, 2] });
  });

  it("a row with no role is unchanged: its first text goes in plain, as every edit did before", () => {
    const s = type(start(), "plain words", false);
    expect(held(s)).toEqual({ state: "armed", text: "plain words", bold: [] });
  });

  it("asks whether the row is tracked only when it matters: never for an edit of a non-empty text outside a hold", () => {
    const tracked = vi.fn(() => true);
    boldAcrossEdit("armed", [], "abc", "abcd", tracked);
    boldAcrossEdit("declined", [], "", "a", tracked);
    expect(tracked).not.toHaveBeenCalled();
    boldAcrossEdit("armed", [], "", "a", tracked);
    boldAcrossEdit("held", [0, 1], "a", "ab", tracked);
    expect(tracked).toHaveBeenCalledTimes(2);
  });

  it("text that was already there is the editor's usual edit: typing at the end of an un-bolded phase stays plain, inside a bold run joins it, at the end of a bold one continues it", () => {
    expect(held(edit(start("Typed plain"), "Typed plain!"))).toEqual({ state: "armed", text: "Typed plain!", bold: [] });
    expect(edit(start("abcde", [1, 3]), "abcXde").bold).toEqual([1, 4]);
    // Ryan's case (8.1): a phase bold end to end from an earlier session, typed on at its end, stays bold.
    expect(held(type(start("Ship it", [0, 7]), " now"))).toEqual({ state: "armed", text: "Ship it now", bold: [0, 11] });
  });

  it("⌘B un-bolds as usual and it stays: the hold ends, and text typed after it at the end is plain", () => {
    let s = type(start(), "Bold");
    s = cmdB(s, 0, 4);
    expect(held(s)).toEqual({ state: "armed", text: "Bold", bold: [] });
    s = type(s, " more");
    expect(held(s)).toEqual({ state: "armed", text: "Bold more", bold: [] });
  });

  it("a ⌘B with the caret collapsed toggles nothing but ends the hold: the text typed next is plain", () => {
    let s = type(start(), "Ab");
    s = cmdB(s, 2, 2);
    // No run changes; the hold ends, and the caret's pending typing style is plain (8.1's companion: without it,
    // "c" would now take the bold of the "b" before it).
    expect(held(s)).toEqual({ state: "armed", text: "Ab", bold: [0, 2] });
    expect(s.pending).toEqual({ at: 2, bold: false });
    s = type(s, "c");
    expect(s.bold).toEqual([0, 2]);
    // …and the text typed after it goes on plain: it inherits from the plain "c".
    s = type(s, "de");
    expect(s.bold).toEqual([0, 2]);
  });

  it("a ⌘B pressed on the empty row itself declines the bold: the first text goes in plain", () => {
    let s = cmdB(start(), 0, 0);
    expect(s.state).toBe("declined");
    expect(s.pending).toEqual({ at: 0, bold: false });
    s = type(s, "plain");
    expect(held(s)).toEqual({ state: "declined", text: "plain", bold: [] });
  });

  it("a role row emptied and typed into again starts bold again — after a hold, after a ⌘B un-bold, and after a declined start", () => {
    let s = type(start(), "abc");
    for (let i = 0; i < 3; i++) s = edit(s, s.text.slice(0, -1));
    expect(held(s)).toEqual({ state: "armed", text: "", bold: [] });
    s = type(s, "Z");
    expect(held(s)).toEqual({ state: "held", text: "Z", bold: [0, 1] });

    s = cmdB(type(start(), "Ab"), 0, 2);
    s = edit(s, "");
    s = type(s, "Q");
    expect(s.bold).toEqual([0, 1]);

    s = type(cmdB(start(), 0, 0), "x");
    s = edit(s, "");
    s = type(s, "y");
    expect(held(s)).toEqual({ state: "held", text: "y", bold: [0, 1] });
  });

  it("a hold on a row that stops being tracked (demoted mid-edit) ends, and the edit is the usual one", () => {
    let s = type(start(), "abc");
    s = edit(s, "abcd", false);
    // The hold ends (armed); the edit is the editor's usual one, which since 2026-12-14 continues the bold
    // before the caret ([0, 4]; it was [0, 3] under the old rule) — the same as adjustRangesForEdit gives.
    expect(held(s)).toEqual({ state: "armed", text: "abcd", bold: adjustRangesForEdit([0, 3], "abc", "abcd") });
    expect(s.bold).toEqual([0, 4]);
  });

  it("an edit that is not one splice (a typed delimiter wrapping a selection) brings its own adjustment, used outside a hold", () => {
    const carry = vi.fn((r: number[]) => r.map((v) => v + 1));
    expect(boldAcrossEdit("armed", [0, 2], "ab", "*ab*", () => true, carry)).toEqual({ state: "armed", bold: [1, 3] });
    expect(boldAcrossEdit("held", [0, 2], "ab", "*ab*", () => true, carry)).toEqual({ state: "held", bold: [0, 4] });
    expect(carry).toHaveBeenCalledTimes(1);
  });
});
