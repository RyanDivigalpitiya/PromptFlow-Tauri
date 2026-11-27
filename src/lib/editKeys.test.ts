// @vitest-environment happy-dom
// The Mac's modified deletes on mobile (design-p3 §5.2, §10.1): `mobileEditFor`'s full table and its
// nulls (⌫ ⌦ ⌃H ⌃D ⌘⌥⌫, composition), ⌃⌥⌫ as ⌥⌫ and ⌘⌦ as nothing; the Mac's word, judged case by case against AppKit's own
// answers (macWordBreaks.fixture.json, scripts/mac-word-corpus.mjs) and against the DESKTOP page's
// results in parityFixtures.json; the range a caret, a selection and a line edge give; a text
// control's edit; and that the desktop claims nothing.
import { describe, expect, it } from "vitest";
import PARITY from "../spike/parityFixtures.json";
import CORPUS from "./macWordBreaks.fixture.json";
import { deleteRange } from "./deleteRange";
import { claimControlDelete, deleteClaimFor, deleteInControl, editRange, macWordRange, mobileEditFor, type NativeEdit } from "./editKeys";
import { hasMarkdown } from "./mdLines";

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
const NOTHING: NativeEdit = { dir: "forward", granularity: "none" };

describe("mobileEditFor (the table)", () => {
  it("⌥⌫ and ⌃⌥⌫ word back (both the Mac's deleteWordBackward:), ⌘⌫ to the line start, ⌥⌦ word forward, ⌘⌦ claimed and nothing (the Mac's noop:)", () => {
    expect(mobileEditFor(ev("Backspace", { altKey: true }))).toEqual(WORD_BACK);
    expect(mobileEditFor(ev("Backspace", { ctrlKey: true, altKey: true }))).toEqual(WORD_BACK);
    expect(mobileEditFor(ev("Backspace", { metaKey: true }))).toEqual(LINE_BACK);
    expect(mobileEditFor(ev("Delete", { altKey: true }))).toEqual(WORD_FWD);
    expect(mobileEditFor(ev("Delete", { metaKey: true }))).toEqual(NOTHING);
  });
  it("ignores shift, as deleteKind does", () => {
    expect(mobileEditFor(ev("Backspace", { altKey: true, shiftKey: true }))).toEqual(WORD_BACK);
    expect(mobileEditFor(ev("Delete", { metaKey: true, shiftKey: true }))).toEqual(NOTHING);
  });
  it("claims nothing else: ⌫ ⌦ ⌃H ⌃D ⌘⌥⌫ ⌘⌥⌦ ⌃⌥⌦ ⌘⌃⌫ ⌃⌫, any other key", () => {
    for (const e of [
      ev("Backspace"),
      ev("Delete"),
      ev("h", { ctrlKey: true }),
      ev("d", { ctrlKey: true }),
      ev("Backspace", { metaKey: true, altKey: true }),
      ev("Delete", { metaKey: true, altKey: true }),
      ev("Delete", { ctrlKey: true, altKey: true }),
      ev("Backspace", { ctrlKey: true, metaKey: true }),
      ev("Backspace", { ctrlKey: true }),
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
const FIXTURES = PARITY.fixtures as { id: string; group: string; kind: string; text: string; caret: number[]; keys: string | null; expect: { text: string; caret: number[] } }[];
const cut = (text: string, r: { from: number; to: number }) => ({ text: text.slice(0, r.from) + text.slice(r.to), caret: [r.from, r.from] });

/** A word fixture the model path does not take: in a markdown prompt a range that crosses a newline
 * is `deleteRange`'s on both platforms (the md block runs first), so it never reaches the word. */
const viaWord = (f: (typeof FIXTURES)[number]) => {
  if (!(f.kind === "promptDraft" && hasMarkdown(f.text))) return true;
  const r = deleteRange(f.keys === "alt+backspace" ? "wordBack" : "wordForward", f.text, f.caret[0], f.caret[1]);
  return !f.text.slice(r.from, r.to).includes("\n");
};

describe("macWordRange: the Mac's word, not ICU's", () => {
  it("gives the desktop page's own result for every ⌥⌫ / ⌥⌦ fixture at a caret", () => {
    const back = (f: (typeof FIXTURES)[number]) => f.keys === "alt+backspace" || f.keys === "ctrl+alt+backspace";
    const word = FIXTURES.filter((f) => f.group === "deletes" && (back(f) || f.keys === "alt+delete") && f.caret[0] === f.caret[1] && viaWord(f));
    expect(word.map((f) => f.id)).toEqual(expect.arrayContaining(["del-word", "del-punct", "del-emoji", "del-emoji-one", "del-ja", "del-th", "del-fwd-ja", "del-fwd-emoji-mid", "del-fwd-word", "del-fwd-md-inline", "del-note-word", "del-note-fwd-word", "del-ctrl-alt"]));
    for (const f of word) expect(cut(f.text, macWordRange(f.text, f.caret[0], back(f) ? "backward" : "forward")), f.id).toEqual(f.expect);
  });
  it("steps over spaces, newlines and punctuation, then takes ONE word — a dictionary word of its own, never the run", () => {
    expect(macWordRange("foo, ", 5, "backward")).toEqual({ from: 0, to: 5 });
    expect(macWordRange("hello", 3, "backward")).toEqual({ from: 0, to: 3 });
    expect(macWordRange("a\n\nb", 4, "backward")).toEqual({ from: 3, to: 4 });
    expect(macWordRange("a\n\n", 3, "backward")).toEqual({ from: 0, to: 3 });
    expect(macWordRange("日本語のテキスト", 8, "backward")).toEqual({ from: 4, to: 8 });
    expect(macWordRange("สวัสดีครับ", 10, "backward")).toEqual({ from: 6, to: 10 });
    expect(macWordRange("", 0, "backward")).toEqual({ from: 0, to: 0 });
  });
  it("as AppKit has it: a symbol is a word, a lone emoji is skipped, an emoji run goes two at a time, a decimal point joins its digits", () => {
    expect(macWordRange("Brand™", 6, "backward")).toEqual({ from: 5, to: 6 });
    expect(macWordRange("x=y", 2, "backward")).toEqual({ from: 1, to: 2 });
    expect(macWordRange("x 😀", 4, "backward")).toEqual({ from: 0, to: 4 });
    expect(macWordRange("x 😀😀😀", 8, "backward")).toEqual({ from: 4, to: 8 });
    expect(macWordRange("x 👍🏽👍🏽", 10, "backward")).toEqual({ from: 6, to: 10 });
    expect(macWordRange("go 🇨🇦", 7, "backward")).toEqual({ from: 3, to: 7 });
    expect(macWordRange("x .5", 4, "backward")).toEqual({ from: 2, to: 4 });
  });
  it("forward: over the non-word, then one word — an emoji one at a time", () => {
    expect(macWordRange("hello world foo", 5, "forward")).toEqual({ from: 5, to: 11 });
    expect(macWordRange("foo, bar", 3, "forward")).toEqual({ from: 3, to: 8 });
    expect(macWordRange("x 😀😀 y", 1, "forward")).toEqual({ from: 1, to: 4 });
    expect(macWordRange("abc", 3, "forward")).toEqual({ from: 3, to: 3 });
  });
  it("in a text longer than 256 units before the caret, an astral character after whitespace is the word itself", () => {
    const pad = "lorem ".repeat(50);
    expect(macWordRange(`${pad}great job 😀`, pad.length + 12, "backward")).toEqual({ from: pad.length + 10, to: pad.length + 12 });
    expect(macWordRange("great job 😀", 12, "backward")).toEqual({ from: 6, to: 12 });
  });
  it("finds a word beyond its first window, and a long run with no word in it", () => {
    expect(macWordRange("word ".repeat(400) + "end", 2003, "backward")).toEqual({ from: 2000, to: 2003 });
    expect(macWordRange("x" + " ".repeat(3000), 3001, "backward")).toEqual({ from: 0, to: 3001 });
    expect(macWordRange(" ".repeat(3000) + "x", 0, "forward")).toEqual({ from: 0, to: 3001 });
    expect(macWordRange("a".repeat(3000), 3000, "backward")).toEqual({ from: 0, to: 3000 });
    expect(macWordRange("x".repeat(2000) + " y", 0, "forward")).toEqual({ from: 0, to: 2000 });
  });
});

/** The corpus: AppKit's own word for every grapheme boundary of a few hundred strings, short and
 * after (⌥⌫) or before (⌥⌦) a 300-unit filler — scripts/mac-word-corpus.mjs on a Mac, the call
 * macOS WebKit makes. Every case must match but the named divergence's (docs/mobile/ipad-parity.md,
 * *A Thai or CJK word in a long text*): a ⌥⌫ in a long text for which WebKit showed AppKit the run
 * of context characters AFTER the caret too (the third element, 1), which AppKit answers from its
 * own dictionary and macWordRange cannot see. Exactly which of those differ is pinned below, so a
 * change to either side is seen. */
const NAMED_DIVERGENCE = [
  "chinese 我今天去商店买东西 @8",
  "chinese 我爱你 @2",
  "japanese 東京タワーに行きました @4",
  "japanese 東京タワーに行きました @10",
  "japanese Reactのコンポーネント @12",
  "thai สวัสดีครับ @4",
  "thai ภาษาไทยง่ายนิดเดียว @7",
  "thai ภาษาไทยง่ายนิดเดียว @9",
  "thai ภาษาไทยง่ายนิดเดียว @11",
  "thai ประเทศไทย 123 @4",
  "thai ประเทศไทย 123 @5",
  "thai ประเทศไทย 123 @6",
  "thai ประเทศไทย 123 @8",
  "mixed .สวัสดีカタカナ:👍สวัสดี @5",
  "mixed .สวัสดีカタカナ:👍สวัสดี @18",
  "mixed \n[❤สวัสดี中文 @7",
  "mixed 🏴󠁧󠁢󠁳󠁣󠁴󠁿₂\"สวัสดีテキスト` @20",
];
interface CorpusString {
  cls: string;
  text: string;
  pad?: "before" | "after";
  backward?: number[][];
  forward?: number[][];
}
const WORD_CORPUS = CORPUS as unknown as { probe: { os: string }; cases: number; fill: string; strings: CorpusString[] };

describe(`macWordRange: AppKit's word, case by case (macWordBreaks.fixture.json, ${WORD_CORPUS.probe.os})`, () => {
  const all = WORD_CORPUS.strings.flatMap((s) => {
    const text = s.pad === "before" ? WORD_CORPUS.fill + s.text : s.pad === "after" ? s.text + WORD_CORPUS.fill : s.text;
    const shift = s.pad === "before" ? WORD_CORPUS.fill.length : 0;
    return [
      ...(s.backward ?? []).map(([at, from, ctx]) => ({ cls: s.cls, pad: s.pad ?? null, text, at, dir: "backward" as const, want: { from, to: at }, named: s.pad === "before" && ctx === 1, key: `${s.cls} ${s.text} @${at - shift}` })),
      ...(s.forward ?? []).map(([at, to]) => ({ cls: s.cls, pad: s.pad ?? null, text, at, dir: "forward" as const, want: { from: at, to }, named: false, key: `${s.cls} ${s.text} @${at}` })),
    ];
  });
  const differs = (c: (typeof all)[number]) => {
    const got = macWordRange(c.text, c.at, c.dir);
    return got.from !== c.want.from || got.to !== c.want.to;
  };
  it("holds at least 1,000 cases, short and long, both ways, in every class", () => {
    expect(all.length).toBe(WORD_CORPUS.cases);
    expect(all.length).toBeGreaterThanOrEqual(1000);
    const classes = new Set(WORD_CORPUS.strings.map((s) => s.cls));
    expect([...classes].sort()).toEqual(["apostrophe", "chinese", "digits", "emoji", "hyphen", "japanese", "korean", "latin", "mixed", "rtl", "symbols", "thai", "underscore", "urlPath", "whitespace"]);
    for (const pad of [null, "before", "after"]) expect(all.some((c) => c.pad === pad), String(pad)).toBe(true);
  });
  it("differs from AppKit only in the named divergence, on exactly the carets pinned here", () => {
    const named = all.filter((c) => c.named);
    expect(named.length).toBe(213);
    expect(named.filter(differs).map((c) => c.key)).toEqual(NAMED_DIVERGENCE);
  });
  for (const cls of [...new Set(WORD_CORPUS.strings.map((s) => s.cls))])
    it(`${cls}: every case outside the named divergence is AppKit's word`, () => {
      const off = all
        .filter((c) => c.cls === cls && !c.named)
        .map((c) => ({ ...c, got: macWordRange(c.text, c.at, c.dir) }))
        .filter((c) => c.got.from !== c.want.from || c.got.to !== c.want.to)
        .map((c) => `${c.dir} ${JSON.stringify(c.pad ? c.text.replace(WORD_CORPUS.fill, "<fill>") : c.text)} @${c.at}: AppKit ${JSON.stringify(c.want)}, got ${JSON.stringify(c.got)}`);
      expect(off).toEqual([]);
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
  it("is nothing for ⌘⌦, at a caret or over a selection, and asks no layout", () => {
    expect(editRange(NOTHING, "hello world", 5, 5, never)).toEqual({ from: 5, to: 5 });
    expect(editRange(NOTHING, "hello world", 0, 5, never)).toEqual({ from: 0, to: 0 });
  });
  it("a caret's word is macWordRange's, with no layout asked", () => {
    expect(editRange(WORD_BACK, "x 😀😀", 6, 6, never)).toEqual({ from: 2, to: 6 });
    expect(editRange(WORD_FWD, "x 😀😀 y", 1, 1, never)).toEqual({ from: 1, to: 4 });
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
  it("⌘⌦ changes nothing: the value, the selection kept, no input", () => {
    const { ta, inputs } = control("hello world", 0, 5);
    deleteInControl(NOTHING, ta);
    expect([ta.value, ta.selectionStart, ta.selectionEnd, inputs]).toEqual(["hello world", 0, 5, []]);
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
