import { adjustRangesAt, editSplice, mapOffsetThroughEdit, type EditPlace } from "./bold";
import { trackerLabelOf } from "./trackerPane";

/**
 * A tracker label's edit, pure (the Project Tracker plan's D14, steps 4.1 and 4.2;
 * `components/TrackerLabel.tsx` is the editor). A label — a project's name, a stage's name, a phase's
 * title — shows and edits its node's FIRST line and leaves every further line untouched: each edit is
 * sent as the node's whole text through the outliner's own `set_text` (same command, so the store's
 * undo coalescing is the outliner's), the first line spliced and the rest — the first "\n" and
 * everything after it — kept byte for byte, with the three style-range arrays carried through the
 * splice by the outliner's own helper (`adjustRangesForEdit`), never dropping a range that sits in a
 * later line. A label draws no style runs and makes none: an edit only carries the runs the text
 * already has (D6 is built; no new bold), and its ⌘B / ⌘I / ⌘U stay no-ops — no collapsed caret's
 * pending typing style either (`lib/typingStyle.ts` is the outliner's alone).
 */

/** The text and style runs a label's editor holds for its node — the node's WHOLE text, of which the
 * label shows and edits the first line. */
export interface LabelModel {
  readonly text: string;
  readonly bold: number[];
  readonly italic: number[];
  readonly underline: number[];
}

/** Where the first line ends in `text`: the index of its first "\n", or its length. */
export function firstLineEnd(text: string): number {
  const nl = text.indexOf("\n");
  return nl < 0 ? text.length : nl;
}

/**
 * `m` with its first line replaced by `nextFirst` (which holds no line break): the rest of the text
 * kept byte for byte, every run adjusted through the splice with `adjustRangesForEdit` — the one
 * diff the outliner's editor reads every edit with. That diff never reaches past the first line: the
 * kept rest starts with "\n", which no first line holds, so the common prefix stops inside the first
 * line and the common suffix covers the whole rest. Runs inside the rest move with it; text typed
 * keeps the outliner's rule (it takes the style of the character before the caret — at offset 0 the
 * first character's, over a selection the first replaced one's — Ryan's 2026-12-14 change; it used to
 * join a run only strictly inside it). The same object back when nothing changed.
 *
 * `place`, as the outliner's editor gives it (`adjustRangesAt`, 8.1's review): where the edit was made in
 * the first line — the caret after it, or the span a model edit replaced — so a key typed after a bold
 * word that a space follows is read there, not after that space. The first line starts the text, so its
 * offsets are the whole text's. Without one, the diff reads the edit alone.
 */
export function labelSplice(m: LabelModel, nextFirst: string, place?: EditPlace): LabelModel {
  const text = nextFirst + m.text.slice(firstLineEnd(m.text));
  if (text === m.text) return m;
  const carry = (r: number[]) => adjustRangesAt(r, m.text, text, place ?? { caret: null });
  return { text, bold: carry(m.bold), italic: carry(m.italic), underline: carry(m.underline) };
}

/** Every character JavaScript reads as a line terminator. */
const BREAK = /[\r\n\u2028\u2029]/;
const BREAKS_AT_ENDS = /^[\r\n\u2028\u2029]+|[\r\n\u2028\u2029]+$/g;
const BREAK_RUNS = /[\r\n\u2028\u2029]+/g;

/** Whether `s` holds a line break of any kind. */
export function hasBreak(s: string): boolean {
  return BREAK.test(s);
}

/**
 * Text going into a label, made one line (D14: a label is always one line): the line breaks at its
 * start and its end are dropped, and every run of them inside it — "\n", "\r\n", "\r", U+2028,
 * U+2029, any mix — becomes ONE space, so pasted lines read as one sentence. Nothing else changes:
 * the spaces round a break are kept as they were.
 */
export function oneLine(s: string): string {
  if (!hasBreak(s)) return s;
  return s.replace(BREAKS_AT_ENDS, "").replace(BREAK_RUNS, " ");
}

/**
 * A label's text after an input (`raw`, what the editor holds now; `cur`, its first line before the
 * input): only what the input PUT IN is made one line — the edit read as the one splice the runs and the
 * caret follow (`editSplice`), its inserted text through `oneLine`, as a paste's is — and everything the
 * input did not touch is left as it was (D14). Only "\n" ends a first line (`trackerLabelOf`), so a CR,
 * U+2028 or U+2029 the first line already holds (a raw paste in the outliner put it there) is the label's
 * own text, which the outliner's editor sends unchanged and a label edit must too (the Phase 4 review,
 * P4-ONELINE-REWRITES-UNTOUCHED). A drop of lines lands as a paste of them would: "x\ny" as "x y", a lone
 * break as nothing.
 */
export function labelInput(cur: string, raw: string): string {
  if (raw === cur || !hasBreak(raw)) return raw;
  const { p, insertedLen } = editSplice(cur, raw);
  const ins = raw.slice(p, p + insertedLen);
  if (!hasBreak(ins)) return raw;
  return raw.slice(0, p) + oneLine(ins) + raw.slice(p + insertedLen);
}

/** A node record's text and runs, as far as a label reads them. */
export interface LabelRec {
  readonly text: string;
  readonly boldRanges: number[];
  readonly italicRanges: number[];
  readonly underlineRanges: number[];
}

const sameRuns = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** What a label being edited does with a record the mirror hands it (RowEditor's adoption, keyed on
 * the record object, with its echo guard `pending` — the whole texts sent and not yet echoed):
 *   echo   — the store's answer to one of this label's own edits: drop the `drain` oldest sent texts;
 *   wait   — an edit of this label is still on its way, and its answer will come after this one;
 *   same   — nothing a label holds changed (another field of the node did);
 *   adopt  — a change made elsewhere (another window, a sync, the store's ⌘Z): take its text and runs,
 *            and, when its first line differs (`firstChanged`), what the label shows. */
export type LabelAdoption =
  | { kind: "echo"; drain: number }
  | { kind: "wait" }
  | { kind: "same" }
  | { kind: "adopt"; firstChanged: boolean };

export function labelAdoption(pending: readonly string[], model: LabelModel, rec: LabelRec): LabelAdoption {
  const idx = pending.indexOf(rec.text);
  if (idx >= 0) return { kind: "echo", drain: idx + 1 };
  if (pending.length !== 0) return { kind: "wait" };
  if (rec.text === model.text && sameRuns(rec.boldRanges, model.bold) && sameRuns(rec.italicRanges, model.italic) && sameRuns(rec.underlineRanges, model.underline)) {
    return { kind: "same" };
  }
  return { kind: "adopt", firstChanged: trackerLabelOf(rec.text) !== trackerLabelOf(model.text) };
}

/**
 * A label's selection carried through a change of its first line made elsewhere (`oldFirst` →
 * `newFirst`), in its own direction — the outliner's `mapOffsetThroughEdit`, the style runs' one
 * diff: a range's smaller end maps as a `start`, its larger as an `end`, so an edit that only touches
 * the range stays outside it. A caret maps as a `start`: it keeps its place in the text round it, and
 * text put back AT it (the store's redo of the typing it undid) ends where the caret now stands.
 */
export function carryLabelSelection(
  anchor: number,
  focus: number,
  oldFirst: string,
  newFirst: string,
): { anchor: number; focus: number } {
  if (anchor === focus) {
    const at = mapOffsetThroughEdit(anchor, oldFirst, newFirst, "start");
    return { anchor: at, focus: at };
  }
  const lo = mapOffsetThroughEdit(Math.min(anchor, focus), oldFirst, newFirst, "start");
  const hi = mapOffsetThroughEdit(Math.max(anchor, focus), oldFirst, newFirst, "end");
  return focus < anchor ? { anchor: hi, focus: lo } : { anchor: lo, focus: hi };
}
