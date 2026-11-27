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
 *     nextWordFromIndex:forward:]`, through WebCore's findNextWordFromIndex). `macWordRange`
 *     reproduces AppKit's answer, and `macWordBreaks.fixture.json` — AppKit's own answers for
 *     8,552 carets (scripts/mac-word-corpus.mjs), each also played on the desktop page — judges
 *     it; the one class it cannot reproduce is a named divergence (docs/mobile/ipad-parity.md);
 *   - a selection is just itself, as every delete key removes the selection and nothing more.
 * And it is removed by the editor's own model splice (a row's `commitText`, the template body's
 * `commit`) or, in a text control, by `setRangeText` and an `input` event its `onChange` takes —
 * never `execCommand("delete")`, which in iOS WebKit SMART-deletes (measured: every word or
 * selection it removed took a neighbouring space too: `hello world foo` → `hello world`).
 *
 * Not claimed: plain ⌫ / ⌦, ⌃H / ⌃D (the Mac's own aliases, native on the iPad too), ⌘⌥⌫, any
 * other ⌃ combination, a key during IME composition (A0-11), and an EMPTY field — an empty row's ⌥⌫ / ⌘⌫ is resolveKey's
 * `deleteEmpty` (its key map ignores modifiers), as on the Mac. The desktop claims nothing. */

import { selectionOffsets } from "./caret";
import { deleteRange, type DeleteKeyEvent } from "./deleteRange";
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
interface Segments {
  segment(text: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }>;
}
const Segmenter = (typeof Intl !== "undefined" ? (Intl as unknown as { Segmenter?: new (locale: undefined, o: { granularity: "word" | "grapheme" }) => Segments }).Segmenter : undefined);
const WORDS = Segmenter ? new Segmenter(undefined, { granularity: "word" }) : null;
const GRAPHEMES = Segmenter ? new Segmenter(undefined, { granularity: "grapheme" }) : null;

/** What AppKit skips before a word: whitespace and newlines, punctuation but `_`, and U+200B.
 * Everything else — letters, marks, numbers, symbols (`$`, `=`, `™`), emoji, format and
 * private-use characters — is a word character (measured: every code point to U+2FFFF, each
 * before " b", through scripts/mac-word-probe.swift). */
const NON_WORD = /^(?:[\p{Z}\t\n\v\f\r\u0085\u200b]|(?!_)\p{P})$/u;
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Whether UTF-16 unit `k` of `t` is a word character to AppKit, which reads code UNITS: a low
 * surrogate never is, a high surrogate is its code point's answer. */
function wordUnit(t: string, k: number): boolean {
  const c = t.charCodeAt(k);
  if (isLow(c)) return false;
  return !NON_WORD.test(isHigh(c) && isLow(t.charCodeAt(k + 1)) ? t.slice(k, k + 2) : t[k]);
}

/** AppKit's whitespace for the long-text rules: what it skips that is not punctuation. */
const BLANK = /^[\p{Z}\t\n\v\f\r\u0085\u200b]$/u;
const BLANK_THEN_MARK = /^[\p{Z}\t\n\v\f\r\u0085\u200b]+(?=[\p{M}\p{Cf}])/u;

/** ICU's word boundaries of `t.slice(from, to)`, as offsets into `t`, `from` and `to` included.
 * `long`: AppKit's answer for a text longer than LONG, where a mark or format character after
 * whitespace (U+00AD, U+0301, a variation selector) starts a word of its own instead of joining
 * the whitespace (ICU's rule WB4). */
function boundaries(t: string, from: number, to: number, long: boolean): number[] {
  const out = [from];
  for (const s of WORDS!.segment(t.slice(from, to))) {
    const blank = long ? BLANK_THEN_MARK.exec(s.segment) : null;
    if (blank) out.push(from + s.index + blank[0].length);
    out.push(from + s.index + s.segment.length);
  }
  return out;
}

/** Past this many UTF-16 units before the caret AppKit answers ⌥⌫ a little differently
 * (measured: the switch is between 256 and 257 units, whatever the text): see `boundaries` and
 * `wordStart`. */
const LONG = 256;

/** How much text either side of the caret is segmented at first: the word is looked for in a
 * window that ends (or starts) on a whitespace character, so its boundaries are the whole text's,
 * and widened only while everything in it was skipped. */
const WINDOW = 1024;
const SPACE = /\s/;

/** ⌥⌫'s word start, AppKit's way, on the text before `at`: step back over non-word code units;
 * then take the ICU boundary before that point (moved first to its code point's start, as ICU
 * does — which is why a caret after an astral emoji like 😀 lands one emoji further back); if that
 * boundary opens a non-word unit, go on from it; a decimal point directly before a digit belongs
 * to the number (`.5`). */
function wordStart(t: string, at: number): number {
  const long = at > LONG;
  const r = appKitWordStart(t, at, long);
  return long ? wholeGraphemes(t, r, at) : r;
}

/** WebKit deletes whole graphemes: an answer inside one (a mark split from the space before it,
 * above) moves to that grapheme's end, and when that leaves nothing, ⌥⌫ takes the grapheme before
 * the caret. Only a long text's answers can fall inside one. */
function wholeGraphemes(t: string, r: number, at: number): number {
  let from = Math.max(0, r - 64);
  while (from > 0 && !SPACE.test(t[from])) from--;
  let before = from;
  for (const g of GRAPHEMES!.segment(t.slice(from, at))) {
    const start = from + g.index;
    if (start >= r) return start < at ? start : before;
    before = start;
  }
  return before;
}

function appKitWordStart(t: string, at: number, long: boolean): number {
  let from = Math.max(0, at - WINDOW);
  for (;;) {
    while (from > 0 && !SPACE.test(t[from])) from--;
    const b = boundaries(t, from, at, long);
    let i = at;
    for (;;) {
      while (i > from && !wordUnit(t, i - 1)) i--;
      if (i === from) break;
      const astral = i < at && isLow(t.charCodeAt(i)) && isHigh(t.charCodeAt(i - 1));
      const j = astral ? i - 1 : i;
      // In a long text an astral character after whitespace, with no whitespace after it, is the
      // word itself (`… w 😀` takes the 😀; in a short text it takes `w 😀`).
      if (astral && long && j > 0 && BLANK.test(t[j - 1]) && !(j + 2 < at && BLANK.test(t[j + 2]))) return j;
      let p = from;
      for (const x of b) {
        if (x >= j) break;
        p = x;
      }
      if (wordUnit(t, p)) return p > 0 && /^\p{Nd}/u.test(t.slice(p, p + 2)) && (t[p - 1] === "." || t[p - 1] === "\u066b") ? p - 1 : p;
      i = p;
    }
    if (from === 0) return 0;
    from = Math.max(0, from - 4 * WINDOW);
  }
}

/** ⌥⌦'s word end, AppKit's way, on the text after `at`: step over non-word code units, then take
 * the ICU boundary after that point. */
function wordEnd(t: string, at: number): number {
  let to = Math.min(t.length, at + WINDOW);
  for (;;) {
    while (to < t.length && !SPACE.test(t[to])) to++;
    let i = at;
    while (i < to && !wordUnit(t, i)) i++;
    if (i < to) {
      for (const x of boundaries(t, at, to, false)) if (x > i) return x;
      return to;
    }
    if (to === t.length) return to;
    to = Math.min(t.length, to + 4 * WINDOW);
  }
}

/** The word ⌥⌫ (backward) or ⌥⌦ (forward) removes from a caret at `at`, as the Mac's does —
 * AppKit's answer (see `wordStart` / `wordEnd`), whole graphemes only. */
export function macWordRange(text: string, at: number, dir: NativeEdit["dir"]): { from: number; to: number } {
  if (!WORDS) return deleteRange(dir === "backward" ? "wordBack" : "wordForward", text, at, at);
  return dir === "backward" ? { from: wordStart(text, at), to: at } : { from: at, to: wordEnd(text, at) };
}

/** One grapheme before or after `at` (an emoji is never split). */
function graphemeStep(text: string, at: number, dir: NativeEdit["dir"]): { from: number; to: number } {
  if (!GRAPHEMES) return deleteRange(dir === "backward" ? "charBack" : "charForward", text, at, at);
  for (const g of GRAPHEMES.segment(text)) {
    const end = g.index + g.segment.length;
    if (dir === "backward" && end >= at) return { from: Math.min(g.index, at), to: at };
    if (dir === "forward" && end > at) return { from: at, to: end };
  }
  return { from: at, to: at };
}

/** The [from, to) `ed` removes from `text` with the selection [start, end): nothing for ⌘⌦ (the
 * Mac's leaves even a selection alone); the selection when there is one; a caret's word
 * (`macWordRange`); or the caret back to its VISUAL line's start, which `lineEdge` answers from
 * WebCore's own layout (null when it cannot) — and, when the caret is already there, one
 * grapheme, as WebKit's own ⌘⌫ takes the newline there. */
export function editRange(
  ed: NativeEdit,
  text: string,
  start: number,
  end: number,
  lineEdge: () => number | null,
): { from: number; to: number } {
  if (ed.granularity === "none") return { from: start, to: start };
  if (start !== end) return { from: Math.min(start, end), to: Math.max(start, end) };
  if (ed.granularity === "word") return macWordRange(text, start, ed.dir);
  const edge = lineEdge();
  if (edge === null || edge === start) return graphemeStep(text, start, ed.dir);
  return ed.dir === "backward" ? { from: Math.min(edge, start), to: start } : { from: start, to: Math.max(edge, start) };
}

/** The visual line's edge for a contenteditable editor: WebCore extends the live selection to it
 * (`Selection.modify`), and the editor's own offset mapping reads it back. */
export function editableLineEdge(el: HTMLElement, dir: NativeEdit["dir"], doc: Pick<Document, "getSelection"> = document): number | null {
  const s = doc.getSelection();
  if (!s || s.rangeCount === 0) return null;
  s.modify("extend", dir, "lineboundary");
  const o = selectionOffsets(el);
  return o ? (dir === "backward" ? o.start : o.end) : null;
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
  const r = editRange(ed, el.value, start, end, () => {
    const s = doc.getSelection();
    if (!s) return null;
    s.modify("extend", ed.dir, "lineboundary");
    return ed.dir === "backward" ? el.selectionStart : el.selectionEnd;
  });
  if (r.from === r.to) {
    el.setSelectionRange(start, end);
    return;
  }
  el.setRangeText("", r.from, r.to, "start");
  const unit = ed.granularity === "word" ? "Word" : "SoftLine";
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: `delete${unit}${ed.dir === "backward" ? "Backward" : "Forward"}` }));
}
