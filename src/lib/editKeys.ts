/** The Mac's modified deletes on mobile (mobile plan 3.3; design-p3 §5.2). Stateless, so it needs
 * no HMR footer.
 *
 * On the Mac ⌥⌫ deletes the word before the caret, ⌘⌫ everything back to the start of the visual
 * line, and ⌥⌦ / ⌘⌦ the same forwards. iPadOS does not keep to that: at gate 1 on the folio ⌥⌫
 * deleted ONE character and ⌘⌫ nothing. So on mobile the editors claim the four keys on a
 * non-empty field, work out the Mac's range, and remove it as their own model edit.
 *
 * The range, measured in the 26.5 simulator (C6's probe), not assumed:
 *   - to a LINE edge it is WebCore's own `Selection.modify("extend", …, "lineboundary")`, read
 *     back: a soft-wrapped line's VISUAL start is layout, and iOS's agrees with the Mac's;
 *   - a WORD is worked out here (`macWordRange`): iOS's WebCore breaks words with ICU's rules,
 *     where an emoji is no word — its `modify(…, "word")` takes `x 😀😀` back to 0 — while the
 *     Mac's (AppKit's) treats it as one (`x `); everything else measured agreed;
 *   - a selection is just itself, as every delete key removes the selection and nothing more.
 * And it is removed by the editor's own model splice (a row's `commitText`, the template body's
 * `commit`) or, in a text control, by `setRangeText` and an `input` event its `onChange` takes —
 * never `execCommand("delete")`, which in iOS WebKit SMART-deletes (measured: every word or
 * selection it removed took a neighbouring space too: `hello world foo` → `hello world`).
 *
 * Not claimed: plain ⌫ / ⌦, ⌃H / ⌃D (the Mac's own aliases, native on the iPad too), ⌘⌥⌫, a key
 * during IME composition (A0-11), and an EMPTY field — an empty row's ⌥⌫ / ⌘⌫ is resolveKey's
 * `deleteEmpty` (its key map ignores modifiers), as on the Mac. The desktop claims nothing. */

import { selectionOffsets } from "./caret";
import { deleteRange, type DeleteKeyEvent } from "./deleteRange";
import { caps } from "./platform";

export interface NativeEdit {
  dir: "backward" | "forward";
  granularity: "word" | "lineboundary";
}

/** Mobile only: the Mac's modified deletes, which iPadOS turns into a one-char delete (⌥⌫) or
 * nothing (⌘⌫). Shift ignored, as in `deleteKind`. Null during IME composition (A0-11). */
export function mobileEditFor(e: DeleteKeyEvent & { isComposing: boolean }): NativeEdit | null {
  // Exactly one of ⌘ / ⌥: neither is a plain delete, both is ⌘⌥⌫; ⌃ is the Mac's ⌃H / ⌃D family.
  if (e.isComposing || e.ctrlKey || e.metaKey === e.altKey) return null;
  const back = e.key === "Backspace";
  if (!back && e.key !== "Delete") return null;
  return { dir: back ? "backward" : "forward", granularity: e.metaKey ? "lineboundary" : "word" };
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
/** An emoji (or a flag's regional indicators): a word to the Mac, never to ICU's `isWordLike`. */
const PICTOGRAPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

/** The word ⌥⌫ (backward) or ⌥⌦ (forward) removes from a caret at `at`, as the Mac's does: it
 * steps over any run of non-word characters — spaces, newlines, punctuation — and then takes the
 * word, whole graphemes only. A word is ICU's word-like segment or an emoji, and adjoining ones
 * are one word (`😀😀`). */
export function macWordRange(text: string, at: number, dir: NativeEdit["dir"]): { from: number; to: number } {
  if (!WORDS) return deleteRange(dir === "backward" ? "wordBack" : "wordForward", text, at, at);
  const segs = [...WORDS.segment(text)].map((s) => ({ start: s.index, end: s.index + s.segment.length, word: !!s.isWordLike || PICTOGRAPH.test(s.segment) }));
  if (dir === "backward") {
    let i = segs.length - 1;
    while (i >= 0 && segs[i].start >= at) i--;
    let from = at;
    while (i >= 0 && !segs[i].word) from = segs[i--].start;
    while (i >= 0 && segs[i].word) from = segs[i--].start;
    return { from, to: at };
  }
  let i = 0;
  while (i < segs.length && segs[i].end <= at) i++;
  let to = at;
  while (i < segs.length && !segs[i].word) to = segs[i++].end;
  while (i < segs.length && segs[i].word) to = segs[i++].end;
  return { from: at, to };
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

/** The [from, to) `ed` removes from `text` with the selection [start, end): the selection when
 * there is one; a caret's word (`macWordRange`); or the caret to its VISUAL line's edge, which
 * `lineEdge` answers from WebCore's own layout (null when it cannot) — and, when the caret is
 * already at that edge, one grapheme, as WebKit's own ⌘⌫ / ⌘⌦ take the newline there. */
export function editRange(
  ed: NativeEdit,
  text: string,
  start: number,
  end: number,
  lineEdge: () => number | null,
): { from: number; to: number } {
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
