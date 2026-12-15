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
 * for the next text typed there (`lib/typingStyle.ts`, RowEditor's pending typing style). */
export function adjustRangesForEdit(
  ranges: number[],
  oldText: string,
  newText: string,
): number[] {
  if (ranges.length === 0) return ranges;
  if (oldText === newText) return ranges;
  const oldLen = oldText.length;
  const { p, s, insertedLen } = editSplice(oldText, newText);
  const marks = toMarks(ranges, oldLen);
  const before = marks.slice(0, p);
  const after = s > 0 ? marks.slice(oldLen - s) : [];
  const inherit = insertedLen > 0 && typedMark(marks, p, oldLen - p - s > 0);
  const inserted = new Array<boolean>(insertedLen).fill(inherit);
  return toRanges([...before, ...inserted, ...after]);
}

/** Whether a character typed at a collapsed caret `at` of a text `textLen` units long takes the style
 * of `ranges` — `adjustRangesForEdit`'s rule for a pure insertion there, read without an edit (what a
 * collapsed-caret ⌘B flips, `lib/typingStyle.ts`). */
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
