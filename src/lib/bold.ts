/** Bold runs over a node's text, stored as flat [location, length, …] pairs (the
 * BoldRuns port). The plain string stays the source of truth; these are decoration.
 * The editor keeps them in sync as text is edited (splice-diff adjustment) and ⌘B
 * toggles them over the selection. */

function toMarks(ranges: number[], len: number): boolean[] {
  const marks = new Array<boolean>(len).fill(false);
  for (let i = 0; i + 1 < ranges.length; i += 2) {
    const lo = Math.max(0, Math.min(ranges[i], len));
    const hi = Math.max(lo, Math.min(ranges[i] + ranges[i + 1], len));
    for (let j = lo; j < hi; j++) marks[j] = true;
  }
  return marks;
}

function toRanges(marks: boolean[]): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < marks.length) {
    if (marks[i]) {
      const start = i;
      while (i < marks.length && marks[i]) i++;
      out.push(start, i - start);
    } else {
      i++;
    }
  }
  return out;
}

/** ⌘B: if the whole (non-empty) selection is already bold, unbold it; else bold it. */
export function toggleBold(
  ranges: number[],
  textLen: number,
  selStart: number,
  selEnd: number,
): number[] {
  if (selStart >= selEnd) return ranges;
  const marks = toMarks(ranges, textLen);
  const lo = Math.max(0, selStart);
  const hi = Math.min(textLen, selEnd);
  let allBold = true;
  for (let i = lo; i < hi; i++) {
    if (!marks[i]) {
      allBold = false;
      break;
    }
  }
  for (let i = lo; i < hi; i++) marks[i] = !allBold;
  return toRanges(marks);
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** An edit read as ONE splice — the one diff the style runs (`adjustRangesForEdit`) and a
 * carried selection (`mapOffsetThroughEdit`) both follow: the common prefix `p`, found FIRST and
 * greedily, then the common suffix `s` with p + s ≤ min(oldLen, newLen). Old [p, e) — e = oldLen − s
 * — became new [p, p + insertedLen). UTF-16 code units, like the runs, but read on CODE-POINT
 * boundaries: a prefix that would end between a surrogate pair's halves gives the high half back
 * (every common emoji shares its high half with others — 😀, 👍 and 😁 all start 0xD83D — so an
 * emoji typed before another would otherwise read as an insertion one unit INSIDE it), and a suffix
 * that would start on a low half gives that back. Phase 12 review R12. */
export function editSplice(
  oldText: string,
  newText: string,
): { p: number; s: number; e: number; insertedLen: number } {
  let p = 0;
  const oldLen = oldText.length;
  const newLen = newText.length;
  const maxP = Math.min(oldLen, newLen);
  while (p < maxP && oldText[p] === newText[p]) p++;
  if (p > 0 && isHigh(oldText.charCodeAt(p - 1))) p--;
  let s = 0;
  while (
    s < Math.min(oldLen, newLen) - p &&
    oldText[oldLen - 1 - s] === newText[newLen - 1 - s]
  ) {
    s++;
  }
  if (s > 0 && isLow(oldText.charCodeAt(oldLen - s))) s--;
  return { p, s, e: oldLen - s, insertedLen: newLen - p - s };
}

/** The style text typed at `p` takes from the marks of the text it goes into — the one rule
 * `adjustRangesForEdit` and `insertionStyle` share: a replacement (`replaced`) takes the FIRST
 * replaced character's; a pure insertion the character's BEFORE the caret; at the very start of
 * the text, with nothing before the caret, the first character's; into an empty text, none. */
function typedMark(marks: boolean[], p: number, replaced: boolean): boolean {
  if (replaced) return marks[p] ?? false;
  if (p > 0) return marks[Math.min(p, marks.length) - 1] ?? false;
  return marks[0] ?? false;
}

/** Carry style marks (bold, italic or underline — one list at a time) across a text edit, modeled as
 * ONE splice (every textarea change is: common prefix + removed span → inserted span + common
 * suffix). Inserted characters take the style of the character BEFORE the caret, as a macOS text
 * view's typing attributes do (Ryan, 2026-12-14: "if a character is bold before a cursor, the next
 * character I type should always be bold. And same goes for the other styles"): typing at the end of
 * a bold run continues it. Typing over a selection takes the first replaced character's style; at the
 * very start of the text, with nothing before the caret, the first character's (`typedMark`). (It
 * used to join a run only when typed strictly INSIDE it, so text typed at a run's end — a whole bold
 * phase title, left and come back to — came out plain.) A collapsed-caret ⌘B / ⌘I / ⌘U overrides it
 * for the next text typed there (`lib/typingStyle.ts`, RowEditor's pending typing style).
 *
 * This reads the edit by the greedy diff alone, which cannot see the caret: text that repeats what follows
 * the caret is read as typed further on (a space typed after a bold word that a space follows lands after
 * that space, and takes its style). The live editors know where each edit was made and carry their runs
 * through `adjustRangesAt` instead (8.1's review); this stays the rule for an edit with no place to read. */
export function adjustRangesForEdit(
  ranges: number[],
  oldText: string,
  newText: string,
): number[] {
  if (ranges.length === 0) return ranges;
  if (oldText === newText) return ranges;
  const { p, e, insertedLen } = editSplice(oldText, newText);
  return adjustRangesForSplice(ranges, oldText.length, p, e, insertedLen);
}

/** Style marks across ONE known splice of a text `oldLen` units long: old [from, to) became `insLen` new
 * units at `from`. The inserted span takes the typing rule's style (`typedMark`: over a selection the first
 * replaced character's, else the one's before `from`, at offset 0 the first character's); the rest moves
 * with its text. `adjustRangesForEdit` is this over the greedy diff's splice; `adjustRangesAt` over the
 * splice an edit's maker knows. */
export function adjustRangesForSplice(ranges: number[], oldLen: number, from: number, to: number, insLen: number): number[] {
  if (ranges.length === 0) return ranges;
  const lo = Math.max(0, Math.min(from, oldLen));
  const hi = Math.max(lo, Math.min(to, oldLen));
  const marks = toMarks(ranges, oldLen);
  const inherit = insLen > 0 && typedMark(marks, lo, hi > lo);
  return toRanges([...marks.slice(0, lo), ...new Array<boolean>(Math.max(0, insLen)).fill(inherit), ...marks.slice(hi)]);
}

/** Where an edit was made, as its maker knows it: the CARET after it (`spliceAtCaret` reads the edit there
 * when it is a pure insertion ending at the caret or a pure deletion starting at it — a typed key, a paste,
 * an IME commit, dictation, a Backspace; null when there is no caret to read), or the exact splice a model
 * edit made, old [from, to) replaced by what the new text holds there (a paste, a typed key or a delete the
 * editor splices itself). */
export type EditPlace = { readonly caret: number | null } | { readonly from: number; readonly to: number };

/** The one splice `oldText` → `newText` made, read at the CARET after it where the caret can tell it: a pure
 * insertion whose text ENDS at `caret` (what typing, a paste, an IME commit or dictation leaves — the caret
 * after what went in) is that insertion, and a pure deletion STARTING at `caret` (a Backspace, a forward
 * Delete, a cut) is that deletion, wherever the greedy diff would put either. Any other edit (a replacement,
 * a substitution, two places at once), a caret the edit does not end at, a caret inside a surrogate pair, or
 * no caret is the greedy one splice (`editSplice`). The greedy diff alone misplaces an edit whose text
 * repeats what is next to it: a space typed at the end of a bold word followed by a space reads as one typed
 * AFTER that space, so it took the plain space's style, and every key after it inherited plain (8.1's
 * review: "Deploy" bold + " staging" before " to prod" came out plain). */
export function spliceAtCaret(oldText: string, newText: string, caret: number | null): { from: number; to: number; insLen: number } {
  const oldLen = oldText.length;
  const newLen = newText.length;
  if (caret !== null && oldText !== newText) {
    const splits = (t: string, i: number) => i > 0 && i < t.length && isHigh(t.charCodeAt(i - 1)) && isLow(t.charCodeAt(i));
    if (newLen > oldLen) {
      const len = newLen - oldLen;
      const at = caret - len;
      if (at >= 0 && at <= oldLen && !splits(oldText, at) && newText.slice(0, at) === oldText.slice(0, at) && newText.slice(caret) === oldText.slice(at)) {
        return { from: at, to: at, insLen: len };
      }
    } else if (newLen < oldLen) {
      const len = oldLen - newLen;
      if (caret >= 0 && caret <= newLen && !splits(oldText, caret) && !splits(oldText, caret + len) && newText.slice(0, caret) === oldText.slice(0, caret) && newText.slice(caret) === oldText.slice(caret + len)) {
        return { from: caret, to: caret + len, insLen: 0 };
      }
    }
  }
  const { p, e, insertedLen } = editSplice(oldText, newText);
  return { from: p, to: e, insLen: insertedLen };
}

/** Style marks across an edit read where its maker says it was made (`EditPlace`): at the caret after it
 * (`spliceAtCaret`), or at the exact splice a model edit made — checked against the two texts, and read by
 * the greedy diff should it not match them. The typing rule is `adjustRangesForSplice`'s. RowEditor carries
 * every edit's runs through this, and the tracker's label editor too (`labelSplice`). */
export function adjustRangesAt(ranges: number[], oldText: string, newText: string, place: EditPlace): number[] {
  if (ranges.length === 0 || oldText === newText) return ranges;
  const oldLen = oldText.length;
  if ("from" in place) {
    const from = Math.max(0, Math.min(place.from, oldLen));
    const to = Math.max(from, Math.min(place.to, oldLen));
    const insLen = newText.length - oldLen + (to - from);
    if (insLen >= 0 && newText.slice(0, from) === oldText.slice(0, from) && newText.slice(from + insLen) === oldText.slice(to)) {
      return adjustRangesForSplice(ranges, oldLen, from, to, insLen);
    }
    return adjustRangesForEdit(ranges, oldText, newText);
  }
  const s = spliceAtCaret(oldText, newText, place.caret);
  return adjustRangesForSplice(ranges, oldLen, s.from, s.to, s.insLen);
}

/** Whether the character at `i` carries the style of `ranges`. */
export function styledAt(ranges: number[], i: number): boolean {
  for (let k = 0; k + 1 < ranges.length; k += 2) if (ranges[k] <= i && i < ranges[k] + ranges[k + 1]) return true;
  return false;
}

/** Whether a character typed at a collapsed caret `at` of a text `textLen` units long takes the style
 * of `ranges` — the rule for a pure insertion there (`adjustRangesForSplice`, and `adjustRangesAt` for a
 * key typed there), read without an edit (what a collapsed-caret ⌘B flips, `lib/typingStyle.ts`). */
export function insertionStyle(ranges: number[], textLen: number, at: number): boolean {
  if (ranges.length === 0 || textLen <= 0) return false;
  return typedMark(toMarks(ranges, textLen), Math.max(0, Math.min(at, textLen)), false);
}

/** `ranges` across a pure insertion of `len` units at `at` (of a text `oldLen` units long), the
 * inserted span given `value` whatever the rule would give it — a pending typing style's insertion
 * (`lib/typingStyle.ts`). */
export function insertStyled(ranges: number[], oldLen: number, at: number, len: number, value: boolean): number[] {
  const marks = toMarks(ranges, oldLen);
  const lo = Math.max(0, Math.min(at, oldLen));
  return toRanges([...marks.slice(0, lo), ...new Array<boolean>(Math.max(0, len)).fill(value), ...marks.slice(lo)]);
}

/** One end of a live selection carried through a text change it did not make (a peer's edit, the
 * store's undo or redo — Phase 12.4, D12.11, mobile only: RowEditor's adoption under
 * `caps.carrySelection`), read through `editSplice`'s one diff, so the selection and the style runs
 * follow the SAME reading of an edit. The selection's smaller end maps with side `start`, its larger
 * with `end`; delta = newLen − oldLen.
 *
 *   start: offset ≥ e → offset + delta (tested FIRST); offset ≤ p → offset; inside → p.
 *   end:   offset ≤ p → offset (tested FIRST); offset ≥ e → offset + delta; inside → p + insertedLen.
 *
 * The order of the first two tests is the whole tie rule: an edit that only TOUCHES a boundary falls
 * outside the selection, one the selection overlaps is absorbed. A pure insertion exactly at the
 * start pushes the whole selection right ([0, 5] + "XY" at 0 → [2, 7]), one exactly at the end
 * leaves it ([0, 5] + "XY" at 5 → [0, 5]), one strictly inside grows it ([0, 5] + "XY" at 2 →
 * [0, 7]); a deletion of exactly the selection collapses it. Where the diff is ambiguous the GREEDY
 * prefix decides, exactly as for the runs: "h" inserted before a selected "hello" reads as an
 * insertion at 1, so the selection grows to "hhello".
 *
 * `editSplice` reads every edit on code-point boundaries, so an emoji typed just before a selected
 * emoji stays outside the selection (the stated limit applies only where whole characters repeat),
 * and a boundary offset maps to a boundary. A result that would still split a surrogate pair in the
 * new text — only an offset that already split one can — moves off it, to the pair's start for a
 * `start`, past its end for an `end`, so a carried selection never cuts an emoji in two. */
export function mapOffsetThroughEdit(
  offset: number,
  oldText: string,
  newText: string,
  side: "start" | "end",
): number {
  if (oldText === newText) return offset;
  const { p, e, insertedLen } = editSplice(oldText, newText);
  const delta = newText.length - oldText.length;
  let at: number;
  if (side === "start") at = offset >= e ? offset + delta : offset <= p ? offset : p;
  else at = offset <= p ? offset : offset >= e ? offset + delta : p + insertedLen;
  at = Math.max(0, Math.min(at, newText.length));
  if (at > 0 && at < newText.length && isHigh(newText.charCodeAt(at - 1)) && isLow(newText.charCodeAt(at))) {
    at += side === "start" ? -1 : 1;
  }
  return at;
}
