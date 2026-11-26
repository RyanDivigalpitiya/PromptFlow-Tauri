// @vitest-environment happy-dom
// The Mac's modified deletes on mobile (design-p3 §5.2, §10.1): `mobileEditFor`'s full table and its
// nulls (⌫ ⌦ ⌃H ⌃D ⌘⌥⌫, composition); the Mac's word rule, judged against the DESKTOP's own results
// in parityFixtures.json (an emoji is a word there, where iOS's ICU word breaks skip it); the range
// a caret, a selection and a line edge give; a text control's edit; and that the desktop claims
// nothing.
import { describe, expect, it } from "vitest";
import PARITY from "../spike/parityFixtures.json";
import { claimControlDelete, deleteClaimFor, deleteInControl, editRange, macWordRange, mobileEditFor, type NativeEdit } from "./editKeys";

const ev = (key: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing", boolean>> = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  ...mods,
});

const WORD_BACK: NativeEdit = { dir: "backward", granularity: "word" };
const WORD_FWD: NativeEdit = { dir: "forward", granularity: "word" };
const LINE_BACK: NativeEdit = { dir: "backward", granularity: "lineboundary" };
const LINE_FWD: NativeEdit = { dir: "forward", granularity: "lineboundary" };

describe("mobileEditFor (the table)", () => {
  it("⌥⌫ word back, ⌘⌫ to the line start, ⌥⌦ word forward, ⌘⌦ to the line end", () => {
    expect(mobileEditFor(ev("Backspace", { altKey: true }))).toEqual(WORD_BACK);
    expect(mobileEditFor(ev("Backspace", { metaKey: true }))).toEqual(LINE_BACK);
    expect(mobileEditFor(ev("Delete", { altKey: true }))).toEqual(WORD_FWD);
    expect(mobileEditFor(ev("Delete", { metaKey: true }))).toEqual(LINE_FWD);
  });
  it("ignores shift, as deleteKind does", () => {
    expect(mobileEditFor(ev("Backspace", { altKey: true, shiftKey: true }))).toEqual(WORD_BACK);
    expect(mobileEditFor(ev("Delete", { metaKey: true, shiftKey: true }))).toEqual(LINE_FWD);
  });
  it("claims nothing else: ⌫ ⌦ ⌃H ⌃D ⌘⌥⌫ ⌘⌥⌦ ⌃⌥⌫ ⌘⌃⌫, any other key", () => {
    for (const e of [
      ev("Backspace"),
      ev("Delete"),
      ev("h", { ctrlKey: true }),
      ev("d", { ctrlKey: true }),
      ev("Backspace", { metaKey: true, altKey: true }),
      ev("Delete", { metaKey: true, altKey: true }),
      ev("Backspace", { ctrlKey: true, altKey: true }),
      ev("Backspace", { ctrlKey: true, metaKey: true }),
      ev("ArrowLeft", { altKey: true }),
      ev("a", { metaKey: true }),
    ])
      expect(mobileEditFor(e), JSON.stringify(e)).toBeNull();
  });
  it("is null during IME composition (A0-11)", () => {
    expect(mobileEditFor(ev("Backspace", { altKey: true, isComposing: true }))).toBeNull();
    expect(mobileEditFor(ev("Backspace", { metaKey: true, isComposing: true }))).toBeNull();
  });
  it("claims nothing on the desktop (caps.modifiedDeleteClaims is false there), and nothing in an empty field", () => {
    expect(deleteClaimFor(ev("Backspace", { altKey: true }), "hello world")).toBeNull();
    expect(deleteClaimFor(ev("Backspace", { altKey: true }), "")).toBeNull();
  });
});

/** The deletes fixtures (src/spike/parityFixtures.json), each `expect` the DESKTOP page's own result. */
const FIXTURES = PARITY.fixtures as { id: string; group: string; text: string; caret: number[]; keys: string | null; expect: { text: string; caret: number[] } }[];
const cut = (text: string, r: { from: number; to: number }) => ({ text: text.slice(0, r.from) + text.slice(r.to), caret: [r.from, r.from] });

describe("macWordRange: the Mac's word, not ICU's", () => {
  it("gives the desktop's own result for every ⌥⌫ fixture at a caret (the emoji one included)", () => {
    const wordBack = FIXTURES.filter((f) => f.group === "deletes" && f.keys === "alt+backspace" && f.caret[0] === f.caret[1] && f.id !== "del-md-cross");
    expect(wordBack.map((f) => f.id)).toEqual(expect.arrayContaining(["del-word", "del-punct", "del-hyphen", "del-accent", "del-emoji", "del-md-inline"]));
    for (const f of wordBack) expect(cut(f.text, macWordRange(f.text, f.caret[0], "backward")), f.id).toEqual(f.expect);
  });
  it("steps over spaces, newlines and punctuation, then takes the word; an emoji run is one word, its graphemes whole", () => {
    expect(macWordRange("foo, ", 5, "backward")).toEqual({ from: 0, to: 5 });
    expect(macWordRange("hello", 3, "backward")).toEqual({ from: 0, to: 3 });
    expect(macWordRange("a\n\nb", 4, "backward")).toEqual({ from: 3, to: 4 });
    expect(macWordRange("a\n\n", 3, "backward")).toEqual({ from: 0, to: 3 });
    expect(macWordRange("x 👍🏽👍🏽", 10, "backward")).toEqual({ from: 2, to: 10 });
    expect(macWordRange("go 🇨🇦", 7, "backward")).toEqual({ from: 3, to: 7 });
    expect(macWordRange("", 0, "backward")).toEqual({ from: 0, to: 0 });
  });
  it("forward is the mirror: ⌥⌦", () => {
    expect(macWordRange("hello world foo", 5, "forward")).toEqual({ from: 5, to: 11 });
    expect(macWordRange("foo, bar", 3, "forward")).toEqual({ from: 3, to: 8 });
    expect(macWordRange("x 😀😀 y", 1, "forward")).toEqual({ from: 1, to: 6 });
    expect(macWordRange("abc", 3, "forward")).toEqual({ from: 3, to: 3 });
  });
});

describe("editRange", () => {
  const never = () => {
    throw new Error("no line edge wanted");
  };
  it("is the selection when there is one, whatever the key", () => {
    expect(editRange(WORD_BACK, "hello world", 0, 5, never)).toEqual({ from: 0, to: 5 });
    expect(editRange(LINE_FWD, "hello world", 5, 0, never)).toEqual({ from: 0, to: 5 });
  });
  it("a caret's word is macWordRange's, with no layout asked", () => {
    expect(editRange(WORD_BACK, "x 😀😀", 6, 6, never)).toEqual({ from: 2, to: 6 });
  });
  it("to a line edge it is the caret to the edge WebCore reports", () => {
    expect(editRange(LINE_BACK, "line one\nline two", 17, 17, () => 9)).toEqual({ from: 9, to: 17 });
    expect(editRange(LINE_FWD, "line one\nline two", 2, 2, () => 8)).toEqual({ from: 2, to: 8 });
  });
  it("already at the edge (or with no layout), one grapheme — the newline, never half an emoji", () => {
    expect(editRange(LINE_BACK, "a\nb", 2, 2, () => 2)).toEqual({ from: 1, to: 2 });
    expect(editRange(LINE_FWD, "a\nb", 1, 1, () => 1)).toEqual({ from: 1, to: 2 });
    expect(editRange(LINE_BACK, "x😀", 3, 3, () => null)).toEqual({ from: 1, to: 3 });
    expect(editRange(LINE_BACK, "abc", 0, 0, () => 0)).toEqual({ from: 0, to: 0 });
    expect(editRange(LINE_FWD, "abc", 3, 3, () => 3)).toEqual({ from: 3, to: 3 });
  });
});

describe("a text control's edit", () => {
  /** A textarea holding `value` with [start, end) selected, its `input` events counted. */
  function control(value: string, start: number, end = start) {
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    ta.value = value;
    ta.setSelectionRange(start, end);
    const inputs: string[] = [];
    ta.addEventListener("input", (e) => inputs.push((e as InputEvent).inputType));
    return { ta, inputs };
  }
  /** A selection whose `modify` moves the textarea's own caret to `edge`. */
  const lineTo = (ta: HTMLTextAreaElement, edge: number) => ({
    getSelection: () => ({ modify: (_a: string, dir: string) => (dir === "backward" ? ta.setSelectionRange(edge, ta.selectionEnd) : ta.setSelectionRange(ta.selectionStart, edge)) }) as unknown as Selection,
  });
  it("removes the word, leaves the caret at its start and sends one input", () => {
    const { ta, inputs } = control("abc def", 7);
    deleteInControl(WORD_BACK, ta);
    expect([ta.value, ta.selectionStart, ta.selectionEnd]).toEqual(["abc ", 4, 4]);
    expect(inputs).toEqual(["deleteWordBackward"]);
  });
  it("removes to the line edge WebCore moved the control's caret to", () => {
    const { ta, inputs } = control("one\ntwo three", 13);
    deleteInControl(LINE_BACK, ta, lineTo(ta, 4));
    expect([ta.value, ta.selectionStart]).toEqual(["one\n", 4]);
    expect(inputs).toEqual(["deleteSoftLineBackward"]);
  });
  it("removes a selection and nothing more; with nothing to remove it sends nothing", () => {
    const a = control("hello world", 0, 5);
    deleteInControl(WORD_BACK, a.ta);
    expect([a.ta.value, a.ta.selectionStart]).toEqual([" world", 0]);
    const b = control("abc", 3);
    deleteInControl(WORD_FWD, b.ta);
    expect([b.ta.value, b.ta.selectionStart, b.inputs]).toEqual(["abc", 3, []]);
  });
  it("claims nothing on the desktop", () => {
    const { ta, inputs } = control("abc def", 7);
    let prevented = false;
    expect(claimControlDelete({ nativeEvent: ev("Backspace", { altKey: true }), preventDefault: () => (prevented = true) }, ta)).toBe(false);
    expect([prevented, ta.value, inputs]).toEqual([false, "abc def", []]);
  });
});
