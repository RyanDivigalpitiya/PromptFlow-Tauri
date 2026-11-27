/** The Mac's modified deletes on mobile (mobile plan 3.3; design-p3 §5.2). Stateless, so it needs
 * no HMR footer.
 *
 * On the Mac ⌥⌫ (and ⌃⌥⌫, AppKit's other `deleteWordBackward:`) deletes the word before the caret,
 * ⌘⌫ everything back to the start of the visual line, ⌥⌦ the word after it — and ⌘⌦ nothing at
 * all: AppKit's key bindings give it no command (`noop:`; measured with interpretKeyEvents, and
 * the desktop page leaves the text and the selection as they were). iPadOS does not keep to that:
 * at gate 1 on the folio ⌥⌫ deleted ONE character and ⌘⌫ nothing. So on mobile the editors claim
 * these keys on a non-empty field, work out the Mac's range, and remove it as their own model
 * edit — for ⌘⌦, none: the key is claimed and nothing is removed. A markdown prompt's delete
 * across a line still runs first, on both platforms (`lib/deleteRange.ts`), so ⌘⌦ at a prompt
 * line's end joins the lines there as it does on the Mac.
 *
 * The range, measured, not assumed:
 *   - to a LINE edge it is WebCore's own `Selection.modify("extend", …, "lineboundary")`, read
 *     back: a soft-wrapped line's VISUAL start is layout, and iOS's agrees with the Mac's (the
 *     26.5 simulator, C6's probe);
 *   - a WORD is worked out here (`macWordRange`), because the two WebCores find it differently:
 *     iOS's with ICU's rules, the Mac's by asking AppKit (`-[NSAttributedString
 *     nextWordFromIndex:forward:]`, through WebCore's findNextWordFromIndex). `macWordRange` runs
 *     AppKit's own search (`appKitWord`, traced at its ICU calls: the text it hands ICU, and
 *     where) on the text WebKit hands it, and then WebKit's step from AppKit's answer to what it
 *     deletes, on the page's own caret positions. `macWordBreaks.fixture.json` — the Mac's answer
 *     for 12,279 carets (scripts/mac-word-corpus.mjs) — judges it, case by case, with no exception
 *     (docs/mobile/phase3/deletes-route.md, *The word, at scale*);
 *   - a selection is just itself, as every delete key removes the selection and nothing more.
 * A caret, a selection's ends and the word's end all sit where WebKit puts a caret: never inside a
 * surrogate pair or a cluster (`CaretStops`; the page's own positions, from `Selection.modify`).
 * The range is removed by the editor's own model splice (a row's `commitText`, the template body's
 * `commit`) or, in a text control, by `setRangeText` and an `input` event its `onChange` takes —
 * never `execCommand("delete")`, which in iOS WebKit SMART-deletes (measured: every word or
 * selection it removed took a neighbouring space too: `hello world foo` → `hello world`).
 *
 * Not claimed: plain ⌫ / ⌦, ⌃H / ⌃D (the Mac's own aliases, native on the iPad too), ⌘⌥⌫, any
 * other ⌃ combination, a key during IME composition (A0-11), and an EMPTY field — an empty row's ⌥⌫ / ⌘⌫ is resolveKey's
 * `deleteEmpty` (its key map ignores modifiers), as on the Mac. The desktop claims nothing. */

import { selectionOffsets, setSelectionOffsets, textRuns } from "./caret";
import { deleteRange, type DeleteKeyEvent } from "./deleteRange";
import { MAC_WORD_CONTEXT } from "./macWordContext";
import { caps } from "./platform";

export interface NativeEdit {
  dir: "backward" | "forward";
  /** `none`: the key is claimed and removes nothing (⌘⌦, which the Mac binds to no command). */
  granularity: "word" | "lineboundary" | "none";
}

/** Mobile only: the Mac's modified deletes, which iPadOS turns into a one-char delete (⌥⌫) or
 * nothing (⌘⌫). Shift ignored, as in `deleteKind`. Null during IME composition (A0-11). */
export function mobileEditFor(e: DeleteKeyEvent & { isComposing: boolean }): NativeEdit | null {
  if (e.isComposing) return null;
  const back = e.key === "Backspace";
  if (!back && e.key !== "Delete") return null;
  // ⌃⌥⌫ is the Mac's deleteWordBackward: as ⌥⌫ is; every other ⌃ combination is the ⌃H / ⌃D
  // family's or the system's.
  if (e.ctrlKey) return back && e.altKey && !e.metaKey ? { dir: "backward", granularity: "word" } : null;
  // Exactly one of ⌘ / ⌥: neither is a plain delete, both is ⌘⌥⌫.
  if (e.metaKey === e.altKey) return null;
  if (e.altKey) return { dir: back ? "backward" : "forward", granularity: "word" };
  return back ? { dir: "backward", granularity: "lineboundary" } : { dir: "forward", granularity: "none" };
}

/** The claim, asked at each call site: the edit when the platform claims modified deletes, the
 * field is not empty and the key is one of the four; otherwise null and the key goes on. */
export function deleteClaimFor(e: DeleteKeyEvent & { isComposing: boolean }, value: string): NativeEdit | null {
  return caps.modifiedDeleteClaims && value !== "" ? mobileEditFor(e) : null;
}

/** `Intl.Segmenter` (iOS 14.5+, every Safari this app runs in), typed here because the project's
 * lib is ES2020. */
interface Segment {
  segment: string;
  index: number;
}
interface Segments extends Iterable<Segment> {
  containing(index: number): Segment | undefined;
}
interface Segmenter {
  segment(text: string): Segments;
}
const SegmenterCtor = typeof Intl !== "undefined" ? (Intl as unknown as { Segmenter?: new (locale: undefined, o: { granularity: "word" | "grapheme" }) => Segmenter }).Segmenter : undefined;
const WORDS = SegmenterCtor ? new SegmenterCtor(undefined, { granularity: "word" }) : null;
const GRAPHEMES = SegmenterCtor ? new SegmenterCtor(undefined, { granularity: "grapheme" }) : null;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** The code point that starts at `k` / ends at `k` (a lone surrogate is its own). */
function cpAt(s: string, k: number): number {
  const c = s.charCodeAt(k);
  return isHigh(c) && isLow(s.charCodeAt(k + 1)) ? s.codePointAt(k)! : c;
}
function cpBefore(s: string, k: number): number {
  const c = s.charCodeAt(k - 1);
  return isLow(c) && k >= 2 && isHigh(s.charCodeAt(k - 2)) ? s.codePointAt(k - 2)! : c;
}

/** WebCore's `requiresContextForWordBoundary`: Line_Break SA, ID or CJ (`macWordContext.ts`). */
const CONTEXT: number[] = MAC_WORD_CONTEXT.split(",").flatMap((r) => {
  const [a, b] = r.split("-");
  return [parseInt(a, 16), parseInt(b ?? a, 16)];
});
function needsContext(c: number): boolean {
  let lo = 0;
  let hi = CONTEXT.length / 2 - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (c < CONTEXT[2 * m]) hi = m - 1;
    else if (c > CONTEXT[2 * m + 1]) lo = m + 1;
    else return true;
  }
  return false;
}

/** AppKit's blank: what its search skips before a word and, in a long text, where its window
 * ends — whitespace, newlines and U+200B (U+202F included, though ICU's word rules join across
 * it). Measured for every code point to U+2FFFF and the tags, short and long. */
const BLANK = /^[\p{Z}\t\n\v\f\r\u0085\u200b]$/u;
/** What AppKit does not count as a word: a blank, or punctuation but `_`. */
const NON_WORD = /^(?:[\p{Z}\t\n\v\f\r\u0085\u200b]|(?!_)\p{P})$/u;
const isBlank = (s: string, k: number) => BLANK.test(s[k]);
const ND = /^\p{Nd}$/u;
/** Past this many UTF-16 units on the side it searches (before the caret for ⌥⌫, after it for
 * ⌥⌦), AppKit hands ICU a window of the text instead of the whole of it (traced: the switch is
 * between 256 and 257 units, whatever the text). */
const LONG = 256;
/** A guard, never reached by real text: AppKit's search steps over one non-word ICU segment at a
 * time, and stops here after this many in a row. */
const STEPS = 10000;

/** The segment containing offset `k` — asked at the LOW surrogate when `k` starts an astral
 * character: JavaScriptCore's `containing()` (Playwright's WebKit 26.5, measured) answers the
 * segment BEFORE when asked at an astral character's first unit, and the right one from its second. */
function segmentAt(segs: Segments, s: string, k: number): Segment | undefined {
  return segs.containing(isHigh(s.charCodeAt(k)) && isLow(s.charCodeAt(k + 1)) ? k + 1 : k);
}

/** ICU's word boundaries in one string, as AppKit's `ubrk_following` / `ubrk_preceding` see them:
 * an offset is first moved to the start of its code point; -1 is UBRK_DONE. */
class IcuWords {
  private segs: Segments;
  constructor(private s: string) {
    this.segs = WORDS!.segment(s);
  }
  private start(k: number): number {
    return k > 0 && k < this.s.length && isLow(this.s.charCodeAt(k)) && isHigh(this.s.charCodeAt(k - 1)) ? k - 1 : k;
  }
  following(k: number): number {
    k = this.start(k);
    if (k >= this.s.length) return -1;
    const g = segmentAt(this.segs, this.s, k)!;
    return g.index + g.segment.length;
  }
  preceding(k: number): number {
    if (k > this.s.length) return this.s.length;
    k = this.start(k);
    return k <= 0 ? -1 : segmentAt(this.segs, this.s, k - 1)!.index;
  }
}

/** AppKit's `-[NSAttributedString nextWordFromIndex:forward:]` on `s`, the text WebKit hands it,
 * from `index` — reproduced from its ICU calls (an interposed libicucore logged every text it set
 * and every `following` / `preceding`, for both regimes):
 *   ⌥⌦ steps over blanks, then (the code point there is astral) over ONE unit more — its high
 *   surrogate — and asks ICU for the boundary after that point; it stops there unless the code
 *   point before the boundary is punctuation, else goes on from the boundary. Up to 256 units
 *   after `index` ICU is handed everything from the current point; past that, only from that
 *   point to the next blank — so the window can start inside an astral letter (𝐇𝐞𝐥𝐥𝐨 loses only
 *   𝐇) and ends at U+202F, which ICU's word rules would join across.
 *   ⌥⌫ steps back over blanks and asks ICU for the boundary before that point (at a code point's
 *   start: after 😀 that is one emoji further back), and stops there unless the code point AT the
 *   boundary is a blank or punctuation; a digit after a decimal point takes the point too
 *   (`x .5` loses `.5`). Up to 256 units before `index` ICU is handed the text before `index`;
 *   past that, only the run back to the previous blank, plus ONE unit after the point — which
 *   is how a dictionary word of Thai, Lao, Khmer, Myanmar or CJK straddling the caret is seen
 *   (`…我今天去商店买东|西` loses `买东`), and why a mark after a blank starts a word of its own. */
function appKit(s: string, index: number, forward: boolean): number {
  const len = s.length;
  const long = forward ? len - index > LONG : index > LONG;
  const windows = new Map<string, IcuWords>();
  const icu = (from: number, to: number) => {
    const key = `${from}:${to}`;
    let w = windows.get(key);
    if (!w) windows.set(key, (w = new IcuWords(s.slice(from, to))));
    return w;
  };
  let pos = index;
  for (let step = 0; step < STEPS; step++) {
    if (forward) {
      if (pos >= len) return len;
      let st = pos;
      while (st < len && isBlank(s, st)) st++;
      if (st >= len) return len;
      if (isHigh(s.charCodeAt(st))) st++;
      let from = pos;
      let to = len;
      if (long) {
        from = st;
        to = st + 1;
        while (to < len && !isBlank(s, to)) to++;
      }
      const b = icu(from, to).following(st - from);
      const r = b < 0 ? to : from + b;
      const c = cpBefore(s, r);
      if (c === 0x202f || !NON_WORD.test(String.fromCodePoint(c))) return r;
      pos = r;
    } else {
      if (pos <= 0) return 0;
      let p = pos;
      while (p > 0 && isBlank(s, p - 1)) p--;
      if (p === 0) return 0;
      // The point ICU is asked about: after an astral character, its low surrogate — or, when
      // blanks were stepped over, its high one (ICU moves either to the code point's start).
      let q = p;
      if (isLow(s.charCodeAt(p - 1))) q = p === pos ? p - 1 : p - 2;
      let from = 0;
      let to = index;
      if (long) {
        to = Math.min(q + 1, len);
        from = Math.max(0, q - 1);
        while (from > 0 && !isBlank(s, from - 1)) from--;
      }
      const w = icu(from, to);
      const b = w.preceding(q - from);
      const r = b < 0 ? from : from + b;
      if (!NON_WORD.test(String.fromCodePoint(cpAt(s, r)))) {
        if (r > from && ND.test(String.fromCodePoint(cpAt(s, r))) && (s[r - 1] === "." || s[r - 1] === "\u066b")) {
          const b2 = w.preceding(r - from);
          return b2 < 0 ? from : from + b2;
        }
        return r;
      }
      pos = r;
    }
  }
  return pos;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** Whether every code point of `s` needs context (WebCore's word-boundary context run). */
function allContext(s: string): boolean {
  for (let k = 0; k < s.length; ) {
    const c = cpAt(s, k);
    if (!needsContext(c)) return false;
    k += c > 0xffff ? 2 : 1;
  }
  return true;
}

/** The Mac's AppKit answer for ⌥⌫ (`backward`) or ⌥⌦ from the caret `at` of `text` — an offset
 * into `text`, before WebKit moves it to a caret position. It is `appKit` on what WebKit's word
 * search hands AppKit (VisibleUnits.cpp: previousBoundary / nextBoundary):
 *   - the text before the caret for ⌥⌫ — with, when the character before the caret needs context
 *     (Line_Break SA / ID / CJ), the run of such characters after it — or the text after the
 *     caret for ⌥⌦; unpaired surrogates become U+FFFD, as WebKit replaces them;
 *   - but a text node at a time, as WebKit's text iterators gather it: the caret's own node first
 *     (`runs`: where the editor's text nodes begin — a formatting run, a markdown line; measured:
 *     after a 300-unit node, `x 1 234` in a node of its own loses `1 234` on the Mac, where the
 *     one-node text loses `234`), then the node before (⌥⌫: while AppKit's answer is within the
 *     node's first unit, or the node's text before the caret is all context characters) or after
 *     (⌥⌦: while the answer is the node's end, or its text is all context characters). */
export function appKitWord(text: string, at: number, dir: NativeEdit["dir"], runs: readonly number[] = [0]): number {
  const clean = (s: string) => (LONE_SURROGATE.test(s) ? s.replace(new RegExp(LONE_SURROGATE.source, "g"), "\ufffd") : s);
  const len = text.length;
  if (dir === "forward") {
    const after = (x: number) => runs.find((r) => r > x) ?? len;
    let end = after(at);
    for (;;) {
      const s = text.slice(at, end);
      if (end < len && allContext(s)) {
        end = after(end);
        continue;
      }
      const next = appKit(clean(s), 0, true);
      if (next !== s.length || end >= len) return at + next;
      end = after(end);
    }
  }
  let suffix = at;
  if (at > 0 && needsContext(cpBefore(text, at)))
    while (suffix < len && needsContext(cpAt(text, suffix))) suffix += cpAt(text, suffix) > 0xffff ? 2 : 1;
  const before = (x: number) => [...runs].reverse().find((r) => r < x) ?? 0;
  let start = before(at);
  for (;;) {
    if (start > 0 && allContext(text.slice(start, at))) {
      start = before(start);
      continue;
    }
    const next = appKit(clean(text.slice(start, suffix)), at - start, false);
    if (next > 1 || start === 0) return start + next;
    start = before(start);
  }
}

/** WebKit's caret positions in a text: where it puts a caret asked for at an offset — never inside
 * a surrogate pair or a cluster (CoreFoundation's composed character clusters, through WebCore's
 * caret iterator; Myanmar's kinzi and `လာ` are one each, as ICU's grapheme rules do not make them). */
export interface CaretStops {
  /** The caret WebKit puts at offset `x`: `x` at a caret position, else the next one (past the
   * last one, the last) — WebCore's VisiblePosition::canonicalPosition. */
  snap(x: number): number;
  /** The caret position before / after the caret position `x` (one `modify(…, "character")`). */
  before(x: number): number;
  after(x: number): number;
}

/** CaretStops from a sorted list of positions (0 first; the text's end last unless the text ends in
 * a line or paragraph separator, after which WebKit has none). */
export function listStops(list: readonly number[]): CaretStops {
  const last = list[list.length - 1];
  return {
    snap: (x) => list.find((p) => p >= x) ?? last,
    before: (x) => [...list].reverse().find((p) => p < x) ?? 0,
    after: (x) => list.find((p) => p > x) ?? last,
  };
}

/** The pure stand-in for a page's caret positions, where no element can be asked: ICU's grapheme
 * boundaries (`Intl.Segmenter`, asked around the offset only) — WebKit's but for a few scripts'
 * clusters (Myanmar's, above); code points where there is no segmenter. */
export function graphemeStops(text: string): CaretStops {
  const segs = GRAPHEMES ? GRAPHEMES.segment(text) : null;
  const n = text.length;
  const around = (x: number): [number, number] => {
    const g = segs ? segmentAt(segs, text, x) : undefined;
    if (g) return [g.index, g.index + g.segment.length];
    const a = x > 0 && isLow(text.charCodeAt(x)) && isHigh(text.charCodeAt(x - 1)) ? x - 1 : x;
    return [a, a + (isHigh(text.charCodeAt(a)) && isLow(text.charCodeAt(a + 1)) ? 2 : 1)];
  };
  return {
    snap: (x) => (x <= 0 ? 0 : x >= n ? n : around(x)[0] === x ? x : around(x)[1]),
    before: (x) => (x <= 0 ? 0 : around(Math.min(x, n) - 1)[0]),
    after: (x) => (x >= n ? n : around(x)[1]),
  };
}

/** The code points that may continue the cluster before them, and those that may take the next
 * one into theirs: marks, format characters (ZWJ, tags, the BOM), modifiers, Thai and Lao AM,
 * halfwidth voiced marks, Hangul jamo, regional indicators, and the Prepend letters. Between two
 * code points that are neither, WebKit always has a caret position, and a page need not be asked. */
const JOINS_BACK = /[\p{M}\p{Cf}\p{Sk}\u0e33\u0eb3\uff9e\uff9f\u1160-\u11ff\ud7b0-\ud7ff\u{1f1e6}-\u{1f1ff}\u{e0020}-\u{e007f}]/u;
const JOINS_ON = /[\p{M}\p{Cf}\r\u1100-\u115f\ua960-\ua97f\u{1f1e6}-\u{1f1ff}\u0d4e\u{111c2}\u{111c3}\u{113d1}\u{1193f}\u{11941}\u{11a3a}\u{11a84}-\u{11a89}\u{11d46}\u{11f02}]/u;
/** Whether offset `x` of `text` is certainly a WebKit caret position. */
export function plainStop(text: string, x: number): boolean {
  if (x <= 0) return true;
  if (x >= text.length) return x === text.length && !/[\u2028\u2029]$/.test(text);
  if (isLow(text.charCodeAt(x)) && isHigh(text.charCodeAt(x - 1))) return false;
  return !JOINS_BACK.test(String.fromCodePoint(cpAt(text, x))) && !JOINS_ON.test(String.fromCodePoint(cpBefore(text, x)));
}

/** CaretStops asked of a live editor: WebKit's own caret positions, read by moving the selection
 * with `Selection.modify("move", …, "character")` — iOS WebCore's clusters on the iPad. An offset
 * that `plainStop` settles is not asked. `touched`: the selection was moved (the caller puts it
 * back, or replaces it with the edit's). */
export interface LiveStops extends CaretStops {
  touched: boolean;
}
function liveStops(text: string, place: (x: number) => void, read: () => number | null, doc: Pick<Document, "getSelection">): LiveStops {
  let fallback: CaretStops | null = null;
  const pure = () => (fallback ??= graphemeStops(text));
  const self: LiveStops = {
    touched: false,
    snap(x) {
      if (plainStop(text, x)) return x;
      return ask(x, ["backward", "forward"]) ?? pure().snap(x);
    },
    before(x) {
      if (x > 0 && !isLow(text.charCodeAt(x - 1)) && plainStop(text, x - 1)) return x - 1;
      return ask(x, ["backward"]) ?? pure().before(x);
    },
    after(x) {
      if (x < text.length && !isHigh(text.charCodeAt(x)) && plainStop(text, x + 1)) return x + 1;
      return ask(x, ["forward"]) ?? pure().after(x);
    },
  };
  const ask = (x: number, moves: ("backward" | "forward")[]) => {
    const s = doc.getSelection();
    if (!s || typeof s.modify !== "function") return null;
    self.touched = true;
    place(x);
    for (const m of moves) s.modify("move", m, "character");
    return read();
  };
  return self;
}

/** A contenteditable editor's caret positions (the row, the template body). */
export function editableCaretStops(el: HTMLElement, text: string, doc: Pick<Document, "getSelection"> = document): LiveStops {
  return liveStops(
    text,
    (x) => setSelectionOffsets(el, x, x),
    () => selectionOffsets(el)?.start ?? null,
    doc,
  );
}

/** A text control's caret positions (the note, the template name). */
export function controlCaretStops(el: HTMLInputElement | HTMLTextAreaElement, doc: Pick<Document, "getSelection"> = document): LiveStops {
  return liveStops(
    el.value,
    (x) => el.setSelectionRange(x, x),
    () => el.selectionStart,
    doc,
  );
}

/** The range ⌥⌫ (backward) or ⌥⌦ (forward) removes from a caret at `at`, as the Mac's does: the
 * caret where WebKit puts it, AppKit's answer from there (`appKitWord`), moved to a caret position
 * as WebKit moves it, and — when that leaves nothing — one caret position (TypingCommand's
 * `modify(extend, …, character)` for a kill-ring delete). `stops`: the page's caret positions;
 * `runs`: where the editor's text nodes begin (`appKitWord`). */
export function macWordRange(text: string, at: number, dir: NativeEdit["dir"], stops: CaretStops = graphemeStops(text), runs: readonly number[] = [0]): { from: number; to: number } {
  if (!WORDS) return deleteRange(dir === "backward" ? "wordBack" : "wordForward", text, at, at);
  const a = stops.snap(at);
  let r = stops.snap(appKitWord(text, a, dir, runs));
  if (dir === "backward") {
    if (r >= a) r = stops.before(a);
    return { from: Math.min(r, a), to: a };
  }
  if (r <= a) r = stops.after(a);
  return { from: a, to: Math.max(r, a) };
}

/** The [from, to) `ed` removes from `text` with the selection [start, end): nothing for ⌘⌦ (the
 * Mac's leaves even a selection alone); the selection when there is one (its ends where WebKit
 * puts them); a caret's word (`macWordRange`); or the caret back to its VISUAL line's start,
 * which `lineEdge` answers from WebCore's own layout, from the caret `from` (null when it
 * cannot) — and, when the caret is already there, one caret position, as WebKit's own ⌘⌫ takes
 * the newline there. */
export function editRange(
  ed: NativeEdit,
  text: string,
  start: number,
  end: number,
  lineEdge: (from: number) => number | null,
  stops: CaretStops = graphemeStops(text),
  runs: readonly number[] = [0],
): { from: number; to: number } {
  if (ed.granularity === "none") return { from: start, to: start };
  const a = stops.snap(Math.min(start, end));
  const b = start === end ? a : stops.snap(Math.max(start, end));
  if (a !== b) return { from: a, to: b };
  if (ed.granularity === "word") return macWordRange(text, a, ed.dir, stops, runs);
  const edge = lineEdge(a);
  if (edge === null || edge === a) return ed.dir === "backward" ? { from: stops.before(a), to: a } : { from: a, to: stops.after(a) };
  return ed.dir === "backward" ? { from: Math.min(edge, a), to: a } : { from: a, to: Math.max(edge, a) };
}

/** The visual line's edge for a contenteditable editor: WebCore extends the live selection to it
 * (`Selection.modify`) — from the caret `from` when the selection is no longer there — and the
 * editor's own offset mapping reads it back. */
export function editableLineEdge(el: HTMLElement, dir: NativeEdit["dir"], doc: Pick<Document, "getSelection"> = document, from?: number): number | null {
  const s = doc.getSelection();
  if (!s || s.rangeCount === 0) return null;
  if (from !== undefined) setSelectionOffsets(el, from, from);
  s.modify("extend", dir, "lineboundary");
  const o = selectionOffsets(el);
  return o ? (dir === "backward" ? o.start : o.end) : null;
}

/** A contenteditable editor's claimed range (the row, the template body): `editRange` on the
 * page's own caret positions and line edge. When nothing is removed, the selection is left as it
 * was. The caller splices the range out. */
export function editableDeleteRange(ed: NativeEdit, el: HTMLElement, text: string, start: number, end: number, doc: Pick<Document, "getSelection"> = document): { from: number; to: number } {
  const stops = editableCaretStops(el, text, doc);
  // The line edge is read from the live selection, as the user left it (its affinity at a soft
  // wrap included) unless the caret positions had to be asked, which moved it.
  const r = editRange(ed, text, start, end, (from) => editableLineEdge(el, ed.dir, doc, stops.touched || from !== start ? from : undefined), stops, textRuns(el));
  if (r.from === r.to && stops.touched) setSelectionOffsets(el, start, end);
  return r;
}

/** The note (a textarea) and the template name (an input): claim the key, remove the Mac's range
 * with `setRangeText` (the caret left at its start) and send the `input` event a typed edit
 * sends, so the field's React `onChange` takes the new value as it takes any edit. Answers
 * whether it claimed the key. */
export function claimControlDelete(
  e: { nativeEvent: DeleteKeyEvent & { isComposing: boolean }; preventDefault(): void },
  el: HTMLInputElement | HTMLTextAreaElement | null,
  doc: Pick<Document, "getSelection"> = document,
): boolean {
  if (!el) return false;
  const ed = deleteClaimFor(e.nativeEvent, el.value);
  if (!ed) return false;
  e.preventDefault();
  deleteInControl(ed, el, doc);
  return true;
}

/** `claimControlDelete`'s edit, once claimed (exported for vitest). */
export function deleteInControl(ed: NativeEdit, el: HTMLInputElement | HTMLTextAreaElement, doc: Pick<Document, "getSelection"> = document): void {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  const stops = controlCaretStops(el, doc);
  const r = editRange(
    ed,
    el.value,
    start,
    end,
    (from) => {
      const s = doc.getSelection();
      if (!s) return null;
      if (stops.touched || from !== start) el.setSelectionRange(from, from);
      s.modify("extend", ed.dir, "lineboundary");
      return ed.dir === "backward" ? el.selectionStart : el.selectionEnd;
    },
    stops,
  );
  if (r.from === r.to) {
    el.setSelectionRange(start, end);
    return;
  }
  el.setRangeText("", r.from, r.to, "start");
  const unit = ed.granularity === "word" ? "Word" : "SoftLine";
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: `delete${unit}${ed.dir === "backward" ? "Backward" : "Forward"}` }));
}
