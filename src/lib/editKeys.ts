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
 * it). Measured for every code point to U+2FFFF and the tags, short and long. A code unit test:
 * every blank is a BMP character, so a surrogate is never one (vitest holds it to the regex's
 * `\p{Z}`, unit by unit). */
const isBlankUnit = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200b) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
/** What AppKit does not count as a word: a blank, or punctuation but `_`. */
const NON_WORD = /^(?:[\p{Z}\t\n\v\f\r\u0085​]|(?!_)\p{P})$/u;
const ND = /^\p{Nd}$/u;
/** Past this many UTF-16 units on the side it searches (before the caret for ⌥⌫, after it for
 * ⌥⌦), AppKit hands ICU a window of the text instead of the whole of it (traced: the switch is
 * between 256 and 257 units, whatever the text). */
const LONG = 256;
/** A guard, never reached by real text: AppKit's search steps over one non-word ICU segment at a
 * time, and stops here after this many in a row. */
const STEPS = 10000;

/** Word boundaries that hold in ANY text (ICU's word rules, root and Apple's: a rule joins only the
 * classes it names, so between these nothing can join, whatever precedes or follows). Measured
 * against every class on both sides — letters of each script, digits, kana, ideographs, Hangul,
 * Thai, `_` and the other connectors, every MID character, marks, joiners, format characters,
 * flags, emoji, blanks, lone surrogates — on Node's ICU and on the system ICU WebKit uses (vitest
 * and qa hold the table to it):
 *   - BREAK_BEFORE: Word_Break Other, not Extended_Pictographic, no dictionary script — nothing
 *     joins to it, so a boundary is always before it (and after it, but before a mark);
 *   - MID: MidLetter, MidNum, MidNumLet and the quotes — two of them never join, nor one after a
 *     BREAK_BEFORE character or after an ideograph, kana or Hangul syllable (IDEO: ICU's word rules
 *     take those out of the letters a MID character joins). */
const BREAK_BEFORE = 1;
const MID = 2;
const IDEO = 4;
const WB = new Uint8Array(0x10000);
for (const ch of "!#$%&()*+-/<=>?@[\\]^`{|}~¡¢£¤¥¦§«¬°±¶»¿×÷‐‑‒–—―‖‗†‡•‣‥…‰‱′″‴‵‶‷‸‹›※⁂⁃⁅⁆⁎⁏⁐⁑⁒⁓⁕⁖⁗⁘⁙⁚⁛⁜⁝⁞№←→−∙∞≈≠≤≥■□●○★☆♪€₩₹₽฿๏๚๛၊။।॥។៕៖៙៚؛؟٪٭۔、。〈〉《》「」『』【】〒〓〔〕〖〗〘〙〚〛〜〝〞〟〠・！（）？［］｛｝＃＄％＆＊＋－／＜＝＞＠＼＾｀｜～｟｠｡｢｣､﹙﹚﹝﹞")
  WB[ch.charCodeAt(0)] |= BREAK_BEFORE;
for (const ch of ".,;:'\"·’‘․﹒＇．，；;։،٬⁄︐︔﹐﹔·՟״‧︓：﹕") WB[ch.charCodeAt(0)] |= MID;
for (const [a, b] of [[0x3005, 0x3005], [0x3041, 0x3096], [0x30a1, 0x30fa], [0x30fc, 0x30fc], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xf900, 0xfaff], [0xac00, 0xd7a3], [0xff66, 0xff9d]])
  for (let c = a; c <= b; c++) WB[c] |= IDEO;

/** A dictionary script (ICU's word breaks there come from a dictionary run over the whole run, so
 * no boundary is local): the Line_Break SA scripts, Han, kana, Hangul syllables. A superset. */
const DICT = /[\p{sc=Thai}\p{sc=Lao}\p{sc=Myanmar}\p{sc=Khmer}\p{sc=Tai_Le}\p{sc=New_Tai_Lue}\p{sc=Tai_Tham}\p{sc=Tai_Viet}\p{sc=Ahom}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}〱-〵゛゜゠ーｰ가-힣]/u;
const DICT_BMP = new Uint8Array(0x10000); // 0 not yet asked, 1 no, 2 yes
const isDict = (c: number) => {
  if (c < 0x0e00) return false;
  if (c > 0xffff) return DICT.test(String.fromCodePoint(c));
  return (DICT_BMP[c] ||= DICT.test(String.fromCharCode(c)) ? 2 : 1) === 2;
};

/** Whether a word boundary is between the code units `prev` and `c` in any text. */
const boundaryBetween = (prev: number, c: number) => {
  const f = WB[c];
  if (f & BREAK_BEFORE) return true;
  return (f & MID) !== 0 && (WB[prev] & (BREAK_BEFORE | MID | IDEO)) !== 0;
};
/** Whether offset `x` of `text` is a word boundary in any text that holds `text[x - 1]` and
 * `text[x]` (exported for vitest and qa, which hold it to ICU). */
export function anyTextBoundary(text: string, x: number): boolean {
  return x > 0 && x < text.length && boundaryBetween(text.charCodeAt(x - 1), text.charCodeAt(x));
}

/** How far a window reaches once the answer is no longer near: past this, a window starts (⌥⌫) or
 * ends (⌥⌦) at the first boundary of any text — far enough that the punctuation steps of a run of
 * punctuation share it, near enough to cost nothing. */
const WIDE = 1024;
/** How far the search looks for AppKit's own window edge (a blank) or a boundary of any text before
 * a dictionary run is read in part (two windows, FAR and 2 × FAR units, their answers compared). */
const FAR = 4096;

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

/** The text WebKit hands AppKit: `text`'s [lo, hi), read in place — never copied whole — with an
 * unpaired surrogate read as U+FFFD, as WebKit replaces them (unpaired within [lo, hi): a pair a
 * window's edge splits stays a pair, as it did when the whole text was replaced first). */
class Handed {
  readonly length: number;
  constructor(
    private text: string,
    private lo: number,
    private hi: number,
  ) {
    this.length = hi - lo;
  }
  unit(k: number): number {
    const i = this.lo + k;
    const c = this.text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) return c;
    if (c <= 0xdbff) return i + 1 < this.hi && isLow(this.text.charCodeAt(i + 1)) ? c : 0xfffd;
    return i > this.lo && isHigh(this.text.charCodeAt(i - 1)) ? c : 0xfffd;
  }
  cpAt(k: number): number {
    const c = this.unit(k);
    return isHigh(c) ? this.text.codePointAt(this.lo + k)! : c;
  }
  cpBefore(k: number): number {
    const c = this.unit(k - 1);
    return isLow(c) ? this.text.codePointAt(this.lo + k - 2)! : c;
  }
  blank(k: number): boolean {
    return isBlankUnit(this.text.charCodeAt(this.lo + k));
  }
  /** `anyTextBoundary` at `k` (0 < k < length). */
  safe(k: number): boolean {
    return boundaryBetween(this.text.charCodeAt(this.lo + k - 1), this.text.charCodeAt(this.lo + k));
  }
  /** Whether [a, b) holds a dictionary-script character. */
  dict(a: number, b: number): boolean {
    for (let k = a; k < b; k++) if (this.text.charCodeAt(this.lo + k) >= 0x0e00 && isDict(this.cpAt(k))) return true;
    return false;
  }
  /** [a, b) as the string ICU is handed. */
  slice(a: number, b: number): string {
    const s = this.text.slice(this.lo + a, this.lo + b);
    if (!/[\ud800-\udfff]/.test(s)) return s;
    const u: number[] = [];
    for (let k = a; k < b; k++) u.push(this.unit(k));
    let out = "";
    for (let k = 0; k < u.length; k += 4096) out += String.fromCharCode(...u.slice(k, k + 4096));
    return out;
  }
}

/** One ICU window of the long search: [from, to) of the handed text, and whether its answers are
 * AppKit's own window's (`exact`) or two windows' agreed answer in a dictionary run. */
interface Window {
  from: number;
  to: number;
  w: IcuWords;
  exact: boolean;
  /** Whether it holds a dictionary-script character — a boundary there may be a dictionary's, not
   * a rule's (asked only when a step would keep the window). */
  dict: () => boolean;
  /** ⌥⌦: the window ends at AppKit's own end (a blank, the text's end); else one past `lastSafe`,
   * a boundary of any text. */
  toExact: boolean;
  lastSafe: number;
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
 *   (`…我今天去商店买东|西` loses `买东`), and why a mark after a blank starts a word of its own.
 *
 * `s` is `text`'s [lo, hi), read in place (`Handed`). Past 256 units its cost is bounded by what
 * the answer needs, not by the run AppKit hands ICU: ICU gives the same boundaries from a boundary
 * of any text (`anyTextBoundary`) as from the run's start, and to one past one as to the run's
 * end, so a window reaches at most to the first such boundary WIDE units away, and the
 * punctuation steps of one run share one window while it still gives AppKit's answer. Only two
 * shapes are read further: a run with no such boundary and no dictionary script (one word,
 * however long — AppKit's answer is its edge, and it is read to there, as AppKit reads it), and a
 * dictionary run longer than FAR with neither a blank nor such a boundary, which is read FAR and
 * 2 × FAR units back (⌥⌫) or on (⌥⌦) and the two answers compared — kept when they agree, the
 * windows doubled until they do or the run's edge is reached. */
function appKit(text: string, lo: number, hi: number, index: number, forward: boolean): number {
  const s = new Handed(text, lo, hi);
  const len = s.length;
  const long = forward ? len - index > LONG : index > LONG;
  const windows = new Map<string, IcuWords>();
  const icu = (from: number, to: number) => {
    const key = `${from}:${to}`;
    let w = windows.get(key);
    if (!w) windows.set(key, (w = new IcuWords(s.slice(from, to))));
    return w;
  };
  // ⌥⌫'s ICU answer at q (K: q moved to its code point's start) in the window [X, to).
  const precedingIn = (w: IcuWords, X: number, q: number) => {
    const b = w.preceding(q - X);
    return b < 0 ? X : X + b;
  };
  // ⌥⌦'s, from st, in the window [st0, to).
  const followingIn = (w: IcuWords, st0: number, st: number, to: number) => {
    const b = w.following(st - st0);
    return b < 0 ? to : st0 + b;
  };
  /** ⌥⌫'s long window for the point q (K its code point's start) — AppKit's own [from, to), from
   * the run's start (the largest offset ≤ q - 1 at 0 or after a blank), or the part of it from a
   * boundary of any text before K; in a long dictionary run, two windows' agreed answer. */
  const dictIn = (a: number, b: number) => {
    let d: boolean | undefined;
    return () => (d ??= s.dict(a, b));
  };
  const backWindow = (q: number, K: number, to: number): Window => {
    const make = (X: number, exact: boolean): Window => ({ from: X, to, w: icu(X, to), exact, dict: dictIn(X, to), toExact: true, lastSafe: -1 });
    let far = -1;
    let f = Math.max(0, q - 1);
    for (; ; f--) {
      if (f <= 0 || s.blank(f - 1)) return make(Math.max(f, 0), true);
      if (f <= K - 1 && s.safe(f)) {
        far = f;
        if (q - f >= WIDE) return make(f, true);
      }
      if (q - f > FAR) break;
    }
    if (far >= 0) return make(far, true);
    if (!s.dict(f, to)) {
      for (; ; f--) if (f <= 0 || s.blank(f - 1) || (f <= K - 1 && s.safe(f))) return make(Math.max(f, 0), true);
    }
    // A dictionary run with neither: FAR and 2 × FAR units back, doubled until the two agree.
    const edge = (x: number) => (x > 0 && isLow(s.unit(x)) ? x - 1 : x);
    let x1 = edge(q - FAR);
    let span = FAR;
    for (;;) {
      let x2 = -1;
      for (f = x1 - 1; f > x1 - 1 - span; f--)
        if (f <= 0 || s.blank(f - 1) || (f <= K - 1 && s.safe(f))) {
          x2 = Math.max(f, 0);
          break;
        }
      if (x2 >= 0) return make(x2, true);
      x2 = edge(x1 - span);
      const a1 = precedingIn(icu(x1, to), x1, q);
      const a2 = precedingIn(icu(x2, to), x2, q);
      if (a1 === a2 && a1 > x1) return make(x2, false);
      x1 = x2;
      span *= 2;
    }
  };
  /** ⌥⌦'s long window from st — AppKit's own [st, E), E the next blank or the end, or the part of
   * it to one past a boundary of any text after st; in a long dictionary run, two windows' agreed
   * answer. */
  const fwdWindow = (st: number): Window => {
    const make = (to: number, toExact: boolean, lastSafe: number, exact = true): Window => ({ from: st, to, w: icu(st, to), exact, dict: dictIn(st, to), toExact, lastSafe });
    let far = -1;
    let y = st + 1;
    for (; ; y++) {
      if (y >= len || s.blank(y)) return make(y, true, -1);
      if (s.safe(y)) {
        far = y;
        if (y - st >= WIDE) return make(y + 1, false, y);
      }
      if (y - st > FAR) break;
    }
    if (far >= 0) return make(far + 1, false, far);
    if (!s.dict(st, y)) {
      for (; ; y++) {
        if (y >= len || s.blank(y)) return make(y, true, -1);
        if (s.safe(y)) return make(y + 1, false, y);
      }
    }
    const edge = (x: number) => (x < len && isLow(s.unit(x)) ? x + 1 : x);
    let y1 = edge(st + FAR);
    let span = FAR;
    for (;;) {
      let y2 = -1;
      let safe2 = false;
      for (y = y1; y < y1 + span; y++) {
        if (y >= len || s.blank(y)) {
          y2 = y;
          break;
        }
        if (s.safe(y)) {
          y2 = y + 1;
          safe2 = true;
          break;
        }
      }
      if (y2 >= 0) return make(y2, !safe2, safe2 ? y2 - 1 : -1);
      y2 = edge(y1 + span);
      const a1 = followingIn(icu(st, y1), st, st, y1);
      const a2 = followingIn(icu(st, y2), st, st, y2);
      if (a1 === a2 && a1 < y1) return make(y2, false, -1, false);
      y1 = y2;
      span *= 2;
    }
  };
  let cur: Window | null = null;
  let pos = index;
  for (let step = 0; step < STEPS; step++) {
    if (forward) {
      if (pos >= len) return len;
      let st = pos;
      while (st < len && s.blank(st)) st++;
      if (st >= len) return len;
      if (isHigh(s.unit(st))) st++;
      let r: number;
      if (!long) r = followingIn(icu(pos, len), pos, st, len);
      else {
        // The step's own window [st, E) gives what the last one gives from st when st is a rule
        // boundary there (a dictionary-free window, or a boundary of any text) and ICU's match
        // from st ends inside it.
        const c = cur;
        const keep = c !== null && c.exact && st === pos && st > c.from && st < c.to && (c.toExact || st + 1 <= c.lastSafe) && (s.safe(st) || (WB[s.unit(st - 1)] & BREAK_BEFORE) !== 0 || !c.dict());
        if (!keep) cur = fwdWindow(st);
        r = followingIn(cur!.w, cur!.from, st, cur!.to);
      }
      const c = s.cpBefore(r);
      if (c === 0x202f || !NON_WORD.test(String.fromCodePoint(c))) return r;
      pos = r;
    } else {
      if (pos <= 0) return 0;
      let p = pos;
      while (p > 0 && s.blank(p - 1)) p--;
      if (p === 0) return 0;
      // The point ICU is asked about: after an astral character, its low surrogate — or, when
      // blanks were stepped over, its high one (ICU moves either to the code point's start).
      let q = p;
      if (isLow(s.unit(p - 1))) q = p === pos ? p - 1 : p - 2;
      let from = 0;
      let w: IcuWords;
      if (!long) w = icu(0, index);
      else {
        const to = Math.min(q + 1, len);
        const K = q < to && q >= 1 && isLow(s.unit(q)) ? q - 1 : q;
        // The step's window ends one unit past q, inside the last one: up to the boundary pos the
        // last one found, the two have the same boundaries when pos is a rule boundary there.
        const c = cur;
        const keep = c !== null && c.exact && p === pos && c.from <= K - 1 && to <= c.to && (s.safe(pos) || !c.dict());
        if (!keep) cur = backWindow(q, K, to);
        from = cur!.from;
        w = cur!.w;
      }
      const r = precedingIn(w, from, q);
      if (!NON_WORD.test(String.fromCodePoint(s.cpAt(r)))) {
        if (r > from && ND.test(String.fromCodePoint(s.cpAt(r))) && (s.unit(r - 1) === 0x2e || s.unit(r - 1) === 0x66b)) return precedingIn(w, from, r);
        return r;
      }
      pos = r;
    }
  }
  return pos;
}

/** Whether every code point of `text`'s [a, b) needs context (WebCore's word-boundary context
 * run), asked from `fromEnd`'s side: the answer is the same, and the first that does not is
 * found near the caret. */
function allContext(text: string, a: number, b: number, fromEnd: boolean): boolean {
  if (fromEnd) {
    for (let k = b; k > a; ) {
      const c = text.charCodeAt(k - 1);
      const pair = isLow(c) && k - 2 >= a && isHigh(text.charCodeAt(k - 2));
      if (!needsContext(pair ? text.codePointAt(k - 2)! : c)) return false;
      k -= pair ? 2 : 1;
    }
    return true;
  }
  for (let k = a; k < b; ) {
    const c = text.charCodeAt(k);
    const pair = isHigh(c) && k + 1 < b && isLow(text.charCodeAt(k + 1));
    if (!needsContext(pair ? text.codePointAt(k)! : c)) return false;
    k += pair ? 2 : 1;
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
 *     (⌥⌦: while the answer is the node's end, or its text is all context characters).
 * Of the context run after the caret AppKit's search reads one unit (its long window's last), so
 * two are gathered — the second only to tell whether the first is half of a pair. */
export function appKitWord(text: string, at: number, dir: NativeEdit["dir"], runs: readonly number[] = [0]): number {
  const len = text.length;
  if (dir === "forward") {
    const after = (x: number) => runs.find((r) => r > x) ?? len;
    let end = after(at);
    for (;;) {
      if (end < len && allContext(text, at, end, false)) {
        end = after(end);
        continue;
      }
      const next = appKit(text, at, end, 0, true);
      if (next !== end - at || end >= len) return at + next;
      end = after(end);
    }
  }
  let suffix = at;
  if (at > 0 && needsContext(cpBefore(text, at)))
    while (suffix < len && suffix < at + 2 && needsContext(cpAt(text, suffix))) suffix += cpAt(text, suffix) > 0xffff ? 2 : 1;
  const before = (x: number) => {
    for (let i = runs.length - 1; i >= 0; i--) if (runs[i] < x) return runs[i];
    return 0;
  };
  let start = before(at);
  for (;;) {
    if (start > 0 && allContext(text, start, at, true)) {
      start = before(start);
      continue;
    }
    const next = appKit(text, start, suffix, at - start, false);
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
 * a line or paragraph separator, after which macOS WebKit has none — iOS WebKit has one,
 * `macCaretAtTrailingSeparator`). */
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
/** Whether offset `x` of `text` is certainly a WebKit caret position, on macOS and iOS alike (the
 * end of a text ending in a U+2028 / U+2029 is one on iOS only, so it is asked). */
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

/** The Mac's caret for a delete that leaves it at the very end of a `text` ending in U+2028 /
 * U+2029: before the separator (null anywhere else). macOS WebKit has no caret position after a
 * separator that ends the text — measured on the desktop page in a contenteditable, a textarea and
 * an input, after ⌥⌫ at the end and ⌥⌦ from after the separator alike (`one` + U+2028 + `two`:
 * `one` + U+2028, the caret at 3). iOS WebKit's caret walk DOES have one there: the iPad
 * simulator's check (`target/sim-phase3-check/20261127-075953`) left that caret at 4 when the
 * page's walk placed it. So this is the Mac's rule, applied as a rule, never asked of the page. */
export function macCaretAtTrailingSeparator(text: string, at: number): number | null {
  return at > 0 && at === text.length && /[\u2028\u2029]$/.test(text) ? at - 1 : null;
}

/** Where the Mac's own delete leaves the caret: at `at` of the edited `text` when that is a caret
 * position, else the next one (VisiblePosition::canonicalPosition, as `snap`). The removed range's
 * start can fall inside one of WebKit's clusters once its two sides join — a virama before a letter
 * (measured on the desktop page: `महान्😀a end` with ⌥⌦ at 5 leaves `महान्a end` and the caret
 * at 6, past the cluster `न्a`; Bengali and Kannada too). There macOS and iOS WebKit have the same
 * caret positions (the iPad simulator's check gave the Mac's caret on every virama fixture), so the
 * editors put the caret where the page's own positions say (and `deleteInControl` in a text
 * control, where the next character goes where the selection says). The one place the two
 * platforms' positions were measured to differ is the end of a text that now ends in a U+2028 / U+2029: there the
 * Mac's rule puts it before the separator (`macCaretAtTrailingSeparator`), whatever the page says. */
export function placeCaretAfterDelete(el: HTMLElement, text: string, at: number, doc: Pick<Document, "getSelection"> = document): void {
  const mac = macCaretAtTrailingSeparator(text, at);
  if (mac !== null) {
    setSelectionOffsets(el, mac, mac);
    return;
  }
  const stops = editableCaretStops(el, text, doc);
  const x = stops.snap(at);
  if (x !== at || stops.touched) setSelectionOffsets(el, x, x);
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
 * with `setRangeText` (the caret left at its start — moved on to the next caret position when that
 * start is none, and before a U+2028 / U+2029 left ending the text, as `placeCaretAfterDelete`: in
 * a text control the next character goes where the selection says, so a caret left inside `न्a`
 * would type between the virama and the letter) and send the `input` event a typed edit sends, so
 * the field's React `onChange` takes the new value as it takes any edit. Answers whether it claimed
 * the key. */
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
  const mac = macCaretAtTrailingSeparator(el.value, r.from);
  if (mac !== null) el.setSelectionRange(mac, mac);
  else {
    const after = controlCaretStops(el, doc);
    const x = after.snap(r.from);
    if (x !== r.from || after.touched) el.setSelectionRange(x, x);
  }
  const unit = ed.granularity === "word" ? "Word" : "SoftLine";
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: `delete${unit}${ed.dir === "backward" ? "Backward" : "Forward"}` }));
}
