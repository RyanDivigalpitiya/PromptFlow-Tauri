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
import { appKitWord, claimControlDelete, controlCaretStops, deleteClaimFor, deleteInControl, editRange, graphemeStops, listStops, macCaretAtTrailingSeparator, macWordRange, mobileEditFor, placeCaretAfterDelete, plainStop, type NativeEdit } from "./editKeys";
import { hasMarkdown } from "./mdLines";
import { buildRunDom } from "./runs";
import { selectionOffsets, setSelectionOffsets, textRuns } from "./caret";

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
/** The fixtures whose caret after the splice is not the range's start, because that is no caret
 * position once the range is gone: a virama joined to the letter after the removed range (only a
 * page can say, `placeCaretAfterDelete`), a separator left ending the text (the Mac's rule,
 * `macCaretAtTrailingSeparator`, pinned in *CaretStops* on both platforms' walks). vitest judges
 * their text here; qa their caret, on both pages. */
const PAGE_CARET = new Set(["del-virama-fwd", "del-virama-flag", "del-virama-bn", "del-virama-kn", "del-note-virama", "del-trailing-ls", "del-trailing-ps"]);

/** A word fixture the model path does not take: in a markdown prompt a range that crosses a newline
 * is `deleteRange`'s on both platforms (the md block runs first), so it never reaches the word. */
const viaWord = (f: (typeof FIXTURES)[number]) => {
  if (!(f.kind === "promptDraft" && hasMarkdown(f.text))) return true;
  const r = deleteRange(f.keys === "alt+backspace" ? "wordBack" : "wordForward", f.text, f.caret[0], f.caret[1]);
  return !f.text.slice(r.from, r.to).includes("\n");
};

/** The corpus: the Mac's ⌥⌫ / ⌥⌦ for every UTF-16 offset of a few hundred strings, short and after
 * (⌥⌫) or before (⌥⌦) a 300-unit filler — scripts/mac-word-corpus.mjs on a Mac: AppKit's own answer
 * (the call macOS WebKit makes) and macOS WebKit's own caret positions. `inside` names the offsets
 * that are not caret positions; a third element is AppKit's answer when WebKit moved it. */
interface CorpusString {
  cls: string;
  text: string;
  pad?: "before" | "after";
  inside: number[];
  backward?: number[][];
  forward?: number[][];
}
const WORD_CORPUS = CORPUS as unknown as { probe: { os: string; webkit: string }; cases: number; fill: string; strings: CorpusString[] };
const fullText = (s: CorpusString) => (s.pad === "before" ? WORD_CORPUS.fill + s.text : s.pad === "after" ? s.text + WORD_CORPUS.fill : s.text);
/** A corpus string's caret positions: every offset but its `inside` ones. */
const stopsOf = (s: CorpusString) => {
  const inside = new Set(s.inside);
  const t = fullText(s);
  return Array.from({ length: t.length + 1 }, (_, k) => k).filter((k) => !inside.has(k));
};
/** The desktop's caret positions for a text the corpus has (short), else ICU's graphemes. */
const STOPS = new Map(WORD_CORPUS.strings.filter((s) => !s.pad).map((s) => [s.text, stopsOf(s)]));
const stopsFor = (text: string) => (STOPS.has(text) ? listStops(STOPS.get(text)!) : graphemeStops(text));

describe("macWordRange: the Mac's word, not ICU's", () => {
  it("gives the desktop page's own result for every ⌥⌫ / ⌥⌦ fixture at a caret", () => {
    const back = (f: (typeof FIXTURES)[number]) => f.keys === "alt+backspace" || f.keys === "ctrl+alt+backspace";
    const word = FIXTURES.filter((f) => f.group === "deletes" && (back(f) || f.keys === "alt+delete") && f.caret[0] === f.caret[1] && viaWord(f));
    expect(word.map((f) => f.id)).toEqual(expect.arrayContaining(["del-word", "del-punct", "del-emoji", "del-emoji-one", "del-ja", "del-th", "del-fwd-ja", "del-fwd-emoji-mid", "del-fwd-word", "del-fwd-md-inline", "del-note-word", "del-note-fwd-word", "del-ctrl-alt", "del-long-astral-fwd", "del-long-nnbsp", "del-long-nnbsp-fwd", "del-long-zh", "del-long-th", "del-long-km", "del-long-lo", "del-my-kinzi", "del-my-end", "del-my-fwd", "del-pair-caret", ...PAGE_CARET]));
    // A markdown prompt's runs are its editor's: one text node per line and mark (buildRunDom).
    const runsOf = (f: (typeof FIXTURES)[number]) => {
      if (!(f.kind === "promptDraft" && hasMarkdown(f.text))) return [0];
      const el = document.createElement("div");
      buildRunDom(el, f.text, { bold: [], italic: [], underline: [] }, true);
      return textRuns(el);
    };
    for (const f of word) {
      const got = cut(f.text, macWordRange(f.text, f.caret[0], back(f) ? "backward" : "forward", stopsFor(f.text), runsOf(f)));
      if (PAGE_CARET.has(f.id)) expect([got.text, got.caret[0] === f.expect.caret[0]], f.id).toEqual([f.expect.text, false]);
      else expect(got, f.id).toEqual(f.expect);
    }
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
  it("forward: over the non-word, then one word — an emoji one at a time; a segment ending in a mark or U+202F is a word", () => {
    expect(macWordRange("hello world foo", 5, "forward")).toEqual({ from: 5, to: 11 });
    expect(macWordRange("foo, bar", 3, "forward")).toEqual({ from: 3, to: 8 });
    expect(macWordRange("x 😀😀 y", 1, "forward")).toEqual({ from: 1, to: 4 });
    expect(macWordRange("abc", 3, "forward")).toEqual({ from: 3, to: 3 });
    expect(macWordRange("#️⃣ tag", 0, "forward")).toEqual({ from: 0, to: 3 });
    expect(macWordRange("Bonjour !", 0, "forward")).toEqual({ from: 0, to: 8 });
    expect(macWordRange("a‿ x", 0, "forward")).toEqual({ from: 0, to: 4 });
  });
  it("past 256 units AppKit searches a window: from inside an astral letter (⌥⌦ takes ONE), to U+202F (both ways), and an astral character after a blank is the word itself", () => {
    const pad = "lorem ".repeat(50);
    // ⌥⌦: 𝐇𝐞𝐥𝐥𝐨 loses 𝐇 alone once more than 256 units follow; in a short text the word.
    expect(macWordRange(`𝐇𝐞𝐥𝐥𝐨 ${pad}`, 0, "forward")).toEqual({ from: 0, to: 2 });
    expect(macWordRange("𝐇𝐞𝐥𝐥𝐨 x", 0, "forward")).toEqual({ from: 0, to: 10 });
    // U+202F ends the window, though ICU's word rules join across it.
    expect(macWordRange(`1 234 567 ${pad}`, 0, "forward")).toEqual({ from: 0, to: 1 });
    expect(macWordRange(`${pad}1 234 567`, pad.length + 9, "backward")).toEqual({ from: pad.length + 6, to: pad.length + 9 });
    expect(macWordRange("1 234 567", 9, "backward")).toEqual({ from: 0, to: 9 });
    expect(macWordRange(`${pad}great job 😀`, pad.length + 12, "backward")).toEqual({ from: pad.length + 10, to: pad.length + 12 });
    expect(macWordRange("great job 😀", 12, "backward")).toEqual({ from: 6, to: 12 });
    // The switch is between 256 and 257 units on the searched side.
    expect(macWordRange(`abc def ${"a".repeat(248)}`, 0, "forward")).toEqual({ from: 0, to: 7 });
    expect(macWordRange(`abc def ${"a".repeat(249)}`, 0, "forward")).toEqual({ from: 0, to: 3 });
  });
  it("past 256 units AppKit's window takes ONE unit after the caret: a dictionary word straddling it is seen whole", () => {
    const pad = "lorem ".repeat(50);
    expect(macWordRange(`${pad}我今天去商店买东西`, pad.length + 8, "backward")).toEqual({ from: pad.length + 6, to: pad.length + 8 });
    expect(macWordRange(`${pad}สวัสดีครับ`, pad.length + 4, "backward")).toEqual({ from: pad.length + 1, to: pad.length + 4 });
    expect(macWordRange(`${pad}ພາສາລາວ`, pad.length + 4, "backward")).toEqual({ from: pad.length + 2, to: pad.length + 4 });
    // …and without the context run (a short text) the word before the caret only.
    expect(macWordRange("我今天去商店买东西", 8, "backward")).toEqual({ from: 7, to: 8 });
  });
  it("a window is the run between blanks, however long — and a BOM is no blank", () => {
    expect(macWordRange("x".repeat(10) + "﻿" + "y".repeat(1100), 1111, "backward")).toEqual({ from: 0, to: 1111 });
    expect(macWordRange("x".repeat(10) + "﻿" + "y".repeat(1100), 0, "forward")).toEqual({ from: 0, to: 1111 });
    expect(macWordRange("word ".repeat(400) + "end", 2003, "backward")).toEqual({ from: 2000, to: 2003 });
    expect(macWordRange("x" + " ".repeat(3000), 3001, "backward")).toEqual({ from: 0, to: 3001 });
    expect(macWordRange(" ".repeat(3000) + "x", 0, "forward")).toEqual({ from: 0, to: 3001 });
    expect(macWordRange("a".repeat(3000), 3000, "backward")).toEqual({ from: 0, to: 3000 });
    expect(macWordRange("x".repeat(2000) + " y", 0, "forward")).toEqual({ from: 0, to: 2000 });
    expect(macWordRange("y " + "-".repeat(3000) + "abc" + "-".repeat(3000), 6005, "backward")).toEqual({ from: 3002, to: 6005 });
  });
  it("hands AppKit the caret's own text node first, as WebKit's iterators do (a formatting run, a markdown line) — measured on the desktop page", () => {
    const fill = "lorem ipsum dolor sit amet ".repeat(12).slice(0, 300) + " ";
    const g = graphemeStops;
    // In a node of its own `x 1 234` is short: ICU joins the number, where the one-node long text stops at U+202F.
    const t1 = `${fill}x 1\u202f234`;
    expect(macWordRange(t1, t1.length, "backward", g(t1), [0, fill.length])).toEqual({ from: t1.length - 5, to: t1.length });
    expect(macWordRange(t1, t1.length, "backward", g(t1))).toEqual({ from: t1.length - 3, to: t1.length });
    // A node that is all ideographs before the caret needs more context: the node before is added.
    const t2 = `${fill}我今天去商店买东西`;
    expect(macWordRange(t2, fill.length + 8, "backward", g(t2), [0, fill.length])).toEqual({ from: fill.length + 6, to: fill.length + 8 });
    // ⌥⌦: a short node first; the next is added only while AppKit's answer is the node's end.
    const t3 = `𝐇𝐞𝐥𝐥𝐨 x ${fill}`;
    expect(macWordRange(t3, 0, "forward", g(t3), [0, 13])).toEqual({ from: 0, to: 10 });
    expect(macWordRange(t3, 0, "forward", g(t3))).toEqual({ from: 0, to: 2 });
    const t4 = `𝐇𝐞𝐥𝐥𝐨 ${fill}`;
    expect(macWordRange(t4, 0, "forward", g(t4), [0, 10])).toEqual({ from: 0, to: 2 });
  });
  it("snaps to WebKit's caret positions: a caret inside a pair or a cluster first, then AppKit's answer; nothing left, one position", () => {
    // 🏃🏼 is one caret position wide: a caret at 1 is WebKit's at 4.
    expect(macWordRange("🏃🏼 run", 1, "backward")).toEqual({ from: 0, to: 4 });
    expect(macWordRange("🏃🏼 run", 1, "forward")).toEqual({ from: 4, to: 8 });
    // Myanmar: WebKit's clusters are [0,1,5,7,9…] (`လာ` is one, ICU's graphemes split it): AppKit's
    // answer inside the kinzi is moved to 5, the caret itself, so ⌥⌫ takes the cluster before it;
    // at 22 the page's positions give the Mac's ပါ where ICU's would leave half of it.
    const my = "မင်္ဂလာပါ ကျေးဇူးတင်ပါတယ် ရန်ကုန်မြို့";
    expect(STOPS.get(my)!.slice(0, 5)).toEqual([0, 1, 5, 7, 9]);
    expect(macWordRange(my, 5, "backward", stopsFor(my))).toEqual({ from: 1, to: 5 });
    expect(macWordRange(my, 6, "backward", stopsFor(my))).toEqual({ from: 0, to: 7 });
    expect(macWordRange(my, 22, "backward", stopsFor(my))).toEqual({ from: 18, to: 22 });
    expect(macWordRange(my, 22, "backward", graphemeStops(my))).toEqual({ from: 20, to: 22 });
  });
});

describe(`macWordRange: the Mac's ⌥⌫ / ⌥⌦, case by case (macWordBreaks.fixture.json, ${WORD_CORPUS.probe.os}, ${WORD_CORPUS.probe.webkit})`, () => {
  const all = WORD_CORPUS.strings.flatMap((s) => {
    const text = fullText(s);
    const stops = listStops(stopsOf(s));
    const shift = s.pad === "before" ? WORD_CORPUS.fill.length : 0;
    const one = (dir: "backward" | "forward") => ([at, end, raw]: number[]) => ({ cls: s.cls, pad: s.pad ?? null, text, stops, at, dir, want: dir === "backward" ? { from: end, to: stops.snap(at) } : { from: stops.snap(at), to: end }, raw: raw ?? end, inside: s.inside.includes(at), key: `${s.cls} ${dir} ${JSON.stringify(s.text)} @${at - shift}` });
    return [...(s.backward ?? []).map(one("backward")), ...(s.forward ?? []).map(one("forward"))];
  });
  const off = (c: (typeof all)[number]) => {
    const got = macWordRange(c.text, c.at, c.dir, c.stops);
    return got.from === c.want.from && got.to === c.want.to ? null : `${c.key}${c.pad ? ` (${c.pad} the filler)` : ""}: the Mac ${JSON.stringify(c.want)}, got ${JSON.stringify(got)}`;
  };
  it("holds over 10,000 cases, short and long, both ways, from inside clusters too, in every class", () => {
    expect(all.length).toBe(WORD_CORPUS.cases);
    expect(all.length).toBeGreaterThan(10000);
    expect([...new Set(WORD_CORPUS.strings.map((s) => s.cls))].sort()).toEqual(["apostrophe", "astral", "chinese", "digits", "emoji", "hyphen", "japanese", "korean", "latin", "mixed", "nnbsp", "rtl", "sa", "symbols", "thai", "underscore", "urlPath", "whitespace"]);
    for (const pad of [null, "before", "after"]) expect(all.some((c) => c.pad === pad), String(pad)).toBe(true);
    expect(all.filter((c) => c.inside).length).toBeGreaterThan(1000);
    expect(all.filter((c) => c.raw !== (c.dir === "backward" ? c.want.from : c.want.to)).length).toBeGreaterThan(100);
  });
  for (const cls of [...new Set(WORD_CORPUS.strings.map((s) => s.cls))])
    it(`${cls}: every case is the Mac's`, () => {
      expect(all.filter((c) => c.cls === cls).map(off).filter(Boolean)).toEqual([]);
    });
  it("AppKit's own answer, before WebKit moves it, is appKitWord's from the caret WebKit puts there", () => {
    expect(all.filter((c) => appKitWord(c.text, c.stops.snap(c.at), c.dir) !== c.raw).map((c) => `${c.key}: AppKit ${c.raw}, got ${appKitWord(c.text, c.stops.snap(c.at), c.dir)}`)).toEqual([]);
  });
  it("pins the classes the review found (R6 round 2): each is in the corpus and is the Mac's", () => {
    const cases = (re: RegExp, pad: string | null, dir?: string) => all.filter((c) => c.pad === pad && (!dir || c.dir === dir) && re.test(c.text));
    // ⌥⌦ over astral letters in a long text; U+202F in a long text, both ways; ⌥⌫ inside an SA or
    // ID word in a long text (Thai, CJK, Khmer, Lao, Myanmar); Myanmar's clusters; a caret inside a pair.
    const groups = [
      cases(/^[\u{1d400}-\u{1d7ff}\u{10330}-\u{1034f}\u{10400}-\u{1044f}\u{1e900}-\u{1e95f}\u{13000}-\u{1342f}]/u, "after", "forward"),
      cases(/ /, "after", "forward"),
      cases(/ /, "before", "backward"),
      cases(/[฀-๿一-鿿ក-៿຀-໿က-႟]/, "before", "backward"),
      all.filter((c) => /[က-႟]/.test(c.text) && c.pad === null),
      all.filter((c) => c.inside && /[\ud800-\udbff]/.test(c.text[c.at - 1] ?? "")),
    ];
    for (const g of groups) {
      expect(g.length).toBeGreaterThan(40);
      expect(g.map(off).filter(Boolean)).toEqual([]);
    }
  });
});

describe("CaretStops", () => {
  it("listStops: the next position at or after an offset (past the last, the last), and its neighbours", () => {
    const s = listStops([0, 1, 5, 7]);
    expect([0, 1, 2, 4, 5, 6, 7, 9].map(s.snap)).toEqual([0, 1, 5, 5, 5, 7, 7, 7]);
    expect([s.before(5), s.before(1), s.before(0), s.after(1), s.after(7)]).toEqual([1, 0, 0, 5, 7]);
  });
  it("graphemeStops: ICU's graphemes, never inside a pair", () => {
    const s = graphemeStops("a👍🏽b");
    expect([0, 1, 2, 3, 4, 5, 6].map(s.snap)).toEqual([0, 1, 5, 5, 5, 5, 6]);
    expect([s.before(5), s.after(1), s.after(6)]).toEqual([1, 5, 6]);
  });
  it("plainStop: a page is asked only next to a mark, a format character, a joiner, a modifier, a pair, jamo or a flag", () => {
    for (const [t, x] of [["hello", 2], ["a b", 1], ["日本", 1], ["x😀", 1], ["😀😀", 2], ["ab\n", 3]] as const) expect(plainStop(t, x), `${t}@${x}`).toBe(true);
    for (const [t, x] of [["é", 1], ["😀", 1], ["👍🏽", 2], ["a‍b", 2], ["🇯🇵", 2], ["가", 1], ["क्ष", 2], ["x ", 2]] as const) expect(plainStop(t, x), `${t}@${x}`).toBe(false);
  });
  /** A text control on a stand-in WebKit: `modify("move", …, "character")` moves the control's caret
   * from its canonical position (the next of `stops`) to the neighbouring one. */
  function onWebKit(value: string, stops: number[]) {
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    ta.value = value;
    const st = listStops(stops);
    const moves: string[] = [];
    const doc = {
      getSelection: () =>
        ({
          modify: (alter: string, dir: string, gran: string) => {
            moves.push(`${alter} ${dir} ${gran}`);
            const c = st.snap(ta.selectionStart ?? 0);
            const n = dir === "backward" ? st.before(c) : st.after(c);
            ta.setSelectionRange(n, n);
          },
        }) as unknown as Selection,
    };
    return { ta, doc, moves };
  }
  it("controlCaretStops reads WebKit's own positions by moving the caret, only where plainStop cannot say", () => {
    const my = "မင်္ဂလာပါ ကျေးဇူးတင်ပါတယ် ရန်ကုန်မြို့";
    const { ta, doc, moves } = onWebKit(my, STOPS.get(my)!);
    const s = controlCaretStops(ta, doc);
    expect([s.snap(2), s.snap(4), s.snap(5), s.before(5), s.after(1)]).toEqual([5, 5, 5, 1, 5]);
    expect(moves.every((m) => /^move (backward|forward) character$/.test(m))).toBe(true);
    expect(s.touched).toBe(true);
    const plain = controlCaretStops(onWebKit("hello world", [...Array(12).keys()]).ta, doc);
    expect([plain.snap(3), plain.before(3), plain.after(3), plain.touched]).toEqual([3, 2, 4, false]);
  });
  /** A contenteditable on a stand-in WebKit whose caret positions are `stopsOf(its text)`. */
  function editableOnWebKit(text: string, stopsOf: (t: string) => number[]) {
    const el = document.createElement("div");
    el.contentEditable = "true";
    document.body.appendChild(el);
    el.textContent = text;
    const moves: string[] = [];
    const doc = {
      getSelection: () =>
        ({
          modify: (alter: string, dir: string, gran: string) => {
            moves.push(`${alter} ${dir} ${gran}`);
            const st = listStops(stopsOf(el.textContent ?? ""));
            const c = st.snap(selectionOffsets(el)?.start ?? 0);
            setSelectionOffsets(el, dir === "backward" ? st.before(c) : st.after(c));
          },
        }) as unknown as Selection,
    };
    return { el, doc, moves };
  }
  // WebKit's caret positions (CoreFoundation's clusters, walked on the desktop page; the iPad
  // simulator's check gave the same caret on every virama fixture): a virama joins the letter after it.
  const WEBKIT_STOPS: Record<string, number[]> = {
    "महान्a end": [0, 1, 3, 6, 7, 8, 9, 10],
    "महान्😀a end": [0, 1, 3, 5, 7, 8, 9, 10, 11, 12],
    "one end": [0, 1, 2, 3, 4, 5, 6, 7],
  };
  it("after its splice an editor puts the caret where WebKit's own delete leaves it: the next caret position, asking the page only where the characters cannot say", () => {
    const a = editableOnWebKit("महान्a end", (t) => WEBKIT_STOPS[t]);
    setSelectionOffsets(a.el, 5);
    placeCaretAfterDelete(a.el, "महान्a end", 5, a.doc);
    expect([selectionOffsets(a.el), a.moves]).toEqual([{ start: 6, end: 6 }, ["move backward character", "move forward character"]]);
    // A caret position: left as it is, nothing asked.
    const c = editableOnWebKit("one end", (t) => WEBKIT_STOPS[t]);
    setSelectionOffsets(c.el, 4);
    placeCaretAfterDelete(c.el, "one end", 4, c.doc);
    expect([selectionOffsets(c.el), c.moves]).toEqual([{ start: 4, end: 4 }, []]);
  });
  // After a separator that ends the text macOS WebKit has no caret position (MAC_WALK, walked on
  // the desktop page) and iOS WebKit's walk has one (IOS_WALK): the iPad simulator's check
  // (target/sim-phase3-check/20261127-075953) left the caret there, at 4 of `one` + U+2028, when
  // the claim placed it by the page's walk.
  const SEP_TEXTS = ["one\u2028", "one\u2029", "one\u2028two", "one\u2029two"];
  const MAC_WALK: Record<string, number[]> = Object.fromEntries(SEP_TEXTS.map((t) => [t, [...Array(t.length + 1).keys()].filter((x) => x < t.length || !/[\u2028\u2029]$/.test(t))]));
  const IOS_WALK: Record<string, number[]> = Object.fromEntries(SEP_TEXTS.map((t) => [t, [...Array(t.length + 1).keys()]]));
  it("after a delete that leaves a U+2028 / U+2029 ending the text, the caret goes before it, as the Mac's does — by the Mac's rule, never asked of the page, so on iOS WebKit's walk too", () => {
    expect([MAC_WALK["one\u2028"], IOS_WALK["one\u2028"], MAC_WALK["one\u2028two"]]).toEqual([[0, 1, 2, 3], [0, 1, 2, 3, 4], [0, 1, 2, 3, 4, 5, 6, 7]]);
    for (const [walk, stopsOf] of [["ios", IOS_WALK], ["mac", MAC_WALK]] as const) {
      for (const sep of ["\u2028", "\u2029"]) {
        // A row / the template body: the claim's splice left `one` + sep, the caret at 4.
        const e = editableOnWebKit(`one${sep}`, (t) => stopsOf[t]);
        setSelectionOffsets(e.el, 4);
        placeCaretAfterDelete(e.el, `one${sep}`, 4, e.doc);
        expect([selectionOffsets(e.el), e.moves], `${walk} editable U+${sep.charCodeAt(0).toString(16)}`).toEqual([{ start: 3, end: 3 }, []]);
        // The note / the template name: ⌥⌫ at the end, and ⌥⌦ from after the separator (measured on
        // the desktop page, a textarea and an input alike: `one` + sep, the caret at 3).
        for (const [ed, at] of [[WORD_BACK, 7], [WORD_FWD, 4]] as const) {
          const ta = document.createElement("textarea");
          document.body.appendChild(ta);
          ta.value = `one${sep}two`;
          const doc = {
            getSelection: () =>
              ({
                modify: (_a: string, dir: string) => {
                  const st = listStops(stopsOf[ta.value]);
                  const c = st.snap(ta.selectionStart ?? 0);
                  const n = dir === "backward" ? st.before(c) : st.after(c);
                  ta.setSelectionRange(n, n);
                },
              }) as unknown as Selection,
          };
          ta.setSelectionRange(at, at);
          deleteInControl(ed, ta, doc);
          expect([ta.value, ta.selectionStart, ta.selectionEnd], `${walk} control ${ed.dir} U+${sep.charCodeAt(0).toString(16)}`).toEqual([`one${sep}`, 3, 3]);
        }
      }
    }
    // Only the very end of a text that ends in one: anywhere else the page's walk says.
    expect([macCaretAtTrailingSeparator("one\u2028", 4), macCaretAtTrailingSeparator("\u2029", 1), macCaretAtTrailingSeparator("one\u2028\u2028", 5)]).toEqual([3, 0, 4]);
    expect([macCaretAtTrailingSeparator("one\u2028two", 4), macCaretAtTrailingSeparator("one\u2028", 3), macCaretAtTrailingSeparator("one\n", 4), macCaretAtTrailingSeparator("", 0)]).toEqual([null, null, null, null]);
  });
  it("a text control's ⌥⌦ leaves the caret where WebKit's does too: `महान्😀a end` at 5 loses 😀, the caret at 6 (else the next character would go between the virama and `a`)", () => {
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    ta.value = "महान्😀a end";
    const doc = {
      getSelection: () =>
        ({
          modify: (_a: string, dir: string) => {
            const st = listStops(WEBKIT_STOPS[ta.value]);
            const c = st.snap(ta.selectionStart ?? 0);
            const n = dir === "backward" ? st.before(c) : st.after(c);
            ta.setSelectionRange(n, n);
          },
        }) as unknown as Selection,
    };
    ta.setSelectionRange(5, 5);
    deleteInControl(WORD_FWD, ta, doc);
    expect([ta.value, ta.selectionStart, ta.selectionEnd]).toEqual(["महान्a end", 6, 6]);
  });
  it("a text control's ⌥⌫ on WebKit's positions: Myanmar's kinzi goes whole, `ပါ` too (ICU's graphemes would leave half), and a caret inside 🏃🏼 deletes it whole", () => {
    const my = "မင်္ဂလာပါ ကျေးဇူးတင်ပါတယ် ရန်ကုန်မြို့";
    const a = onWebKit(my, STOPS.get(my)!);
    a.ta.setSelectionRange(5, 5);
    deleteInControl(WORD_BACK, a.ta, a.doc);
    expect([a.ta.value, a.ta.selectionStart]).toEqual([my.slice(0, 1) + my.slice(5), 1]);
    const c = onWebKit(my, STOPS.get(my)!);
    c.ta.setSelectionRange(22, 22);
    deleteInControl(WORD_BACK, c.ta, c.doc);
    expect([c.ta.value, c.ta.selectionStart]).toEqual([my.slice(0, 18) + my.slice(22), 18]);
    const b = onWebKit("🏃🏼 run", [0, 4, 5, 6, 7, 8]);
    b.ta.setSelectionRange(1, 1);
    deleteInControl(WORD_BACK, b.ta, b.doc);
    expect([b.ta.value, b.ta.selectionStart]).toEqual([" run", 0]);
  });
});

describe("editRange", () => {
  const never = () => {
    throw new Error("no line edge wanted");
  };
  it("is the selection when there is one, whatever the key — its ends where WebKit puts them", () => {
    expect(editRange(WORD_BACK, "hello world", 0, 5, never)).toEqual({ from: 0, to: 5 });
    expect(editRange(LINE_FWD, "hello world", 5, 0, never)).toEqual({ from: 0, to: 5 });
    // Measured on the desktop page: [1,5] in 😀abc def removes abc; [1,3] in ab😀cd removes b😀.
    expect(editRange(WORD_BACK, "😀abc def", 1, 5, never)).toEqual({ from: 2, to: 5 });
    expect(editRange(WORD_BACK, "ab😀cd", 1, 3, never)).toEqual({ from: 1, to: 4 });
  });
  it("is nothing for ⌘⌦, at a caret or over a selection, and asks no layout", () => {
    expect(editRange(NOTHING, "hello world", 5, 5, never)).toEqual({ from: 5, to: 5 });
    expect(editRange(NOTHING, "hello world", 0, 5, never)).toEqual({ from: 0, to: 0 });
  });
  it("a caret's word is macWordRange's, with no layout asked", () => {
    expect(editRange(WORD_BACK, "x 😀😀", 6, 6, never)).toEqual({ from: 2, to: 6 });
    expect(editRange(WORD_FWD, "x 😀😀 y", 1, 1, never)).toEqual({ from: 1, to: 4 });
  });
  it("to a line edge it is the caret — where WebKit puts it — to the edge WebCore reports", () => {
    expect(editRange(LINE_BACK, "line one\nline two", 17, 17, () => 9)).toEqual({ from: 9, to: 17 });
    expect(editRange(LINE_FWD, "line one\nline two", 2, 2, () => 8)).toEqual({ from: 2, to: 8 });
    const asked: number[] = [];
    expect(editRange(LINE_BACK, "😀abc", 1, 1, (from) => (asked.push(from), 0))).toEqual({ from: 0, to: 2 });
    expect(asked).toEqual([2]);
  });
  it("already at the edge (or with no layout), one caret position — the newline, never half an emoji", () => {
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
