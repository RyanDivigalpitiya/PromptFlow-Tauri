import { adjustRangesForEdit, insertionStyle, insertStyled } from "./bold";
import type { StyleWhich } from "./mobileInput";
import { afterBoldToggle, boldAcrossEdit, type StartBold } from "./startBold";

/**
 * The live editor's typing style (Ryan's 8.1 change, 2026-12-14: "if a character is bold before a
 * cursor, the next character i type should always be bold. And same goes for the other styles"), pure;
 * RowEditor holds the state and calls these.
 *
 * Text typed takes the style of the character before the caret (`adjustRangesForEdit`'s rule, as a
 * macOS text view's typing attributes): typing on at the end of a bold word stays bold. So that plain
 * text can still follow bold, a ⌘B / ⌘I / ⌘U with a COLLAPSED caret — nothing selected to toggle — sets a
 * one-shot PENDING typing style, as macOS does: for that style an explicit value, the opposite of what
 * the next character typed at that caret would otherwise get (`typedStyleAt`; D6's start bold included,
 * so on an EMPTY tracked row a ⌘B means plain and on an empty untracked row bold). Pressed again at the
 * same caret it flips back (`togglePending`). The next edit that inserts text AT that caret gives its
 * whole inserted span the pending value (`carryWithPending`), and every edit consumes it, so later
 * typing inherits from what was just typed — a plain word typed after a ⌘B at the end of a bold one goes
 * on plain. It is dropped when the caret moves elsewhere (`pendingAfterSelection`), on blur, and when the
 * editor adopts a change from elsewhere (RowEditor). Claude's addition in the spirit of the request (the
 * lead's decision under Ryan's standing latitude): without it, typing inherits always and plain text
 * could never follow bold. The tracker's labels make no styles (Phase 4), so their ⌘B stays a no-op.
 */

/** A pending typing style: the caret offset it was set at, and an explicit value per style toggled there
 * (a style never toggled there is absent: the rule decides it). */
export interface PendingTyping {
  readonly at: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
}

/** A row's three style-run lists. */
export interface StyleRuns {
  readonly bold: number[];
  readonly italic: number[];
  readonly underline: number[];
}

/** What a character typed at a collapsed caret `at` would get for one style with no pending value: the
 * rule's answer from `runs` (`insertionStyle`) — and, for bold on an EMPTY text, D6's start bold (bold
 * when the session's start bold is armed and the row is tracked; `tracked` is asked only then). */
export function typedStyleAt(which: StyleWhich, runs: number[], text: string, at: number, startBold: StartBold, tracked: () => boolean): boolean {
  if (which === "bold" && text === "") return startBold === "armed" && tracked();
  return insertionStyle(runs, text.length, at);
}

/** The pending value after a collapsed-caret toggle of `which` at `at`: the opposite of the value
 * already pending for it at that caret, else of what typing there would get (`would`). The other
 * styles' values pending at that caret are kept; a pending value at another caret is replaced. */
export function togglePending(pending: PendingTyping | null, which: StyleWhich, at: number, would: boolean): PendingTyping {
  const base: PendingTyping = pending !== null && pending.at === at ? pending : { at };
  const cur = base[which];
  return { ...base, [which]: cur === undefined ? !would : !cur };
}

/** The pending value after the selection changed to `sel` (null: no selection in the editor): kept only
 * while the selection is still the same collapsed caret. */
export function pendingAfterSelection(pending: PendingTyping | null, sel: { start: number; end: number } | null): PendingTyping | null {
  if (pending === null || sel === null) return null;
  return sel.start === sel.end && sel.start === pending.at ? pending : null;
}

/** How many units an edit inserted AT `at`: the edit must be a pure insertion that reads as one at that
 * offset — `newText` is `oldText` with that many units put in at `at` — else null. Read at the caret, not
 * by the runs' greedy diff, so "a" typed between two "a"s goes where the caret was. */
export function insertedAt(oldText: string, newText: string, at: number): number | null {
  const len = newText.length - oldText.length;
  if (len <= 0 || at < 0 || at > oldText.length) return null;
  if (newText.slice(0, at) !== oldText.slice(0, at) || newText.slice(at + len) !== oldText.slice(at)) return null;
  return len;
}

/** One style's carry across an edit under a pending value: when the edit inserted text at the pending
 * caret and the style has a value pending, the inserted span takes that value (`insertStyled`); every
 * other edit, and every style with nothing pending, is `carry`'s usual adjustment. */
export function carryWithPending(
  pending: PendingTyping | null,
  which: StyleWhich,
  oldText: string,
  newText: string,
  carry: (ranges: number[]) => number[],
): (ranges: number[]) => number[] {
  const value = pending?.[which];
  if (pending === null || value === undefined) return carry;
  const len = insertedAt(oldText, newText, pending.at);
  if (len === null) return carry;
  return (ranges) => insertStyled(ranges, oldText.length, pending.at, len, value);
}

/** A ⌘B / ⌘I / ⌘U with the caret COLLAPSED at `at` of `text`, as RowEditor runs it: the pending value
 * toggled (against what typing there would get, `typedStyleAt`), and for bold the start bold after it
 * (`afterBoldToggle` — it ends a hold, and on an empty row follows the pending value, so the two agree).
 * ⌘I and ⌘U leave the start bold as it was. */
export function toggleAtCaret(
  state: { pending: PendingTyping | null; startBold: StartBold },
  which: StyleWhich,
  runs: number[],
  text: string,
  at: number,
  tracked: () => boolean,
): { pending: PendingTyping; startBold: StartBold } {
  const would = typedStyleAt(which, runs, text, at, state.startBold, tracked);
  const pending = togglePending(state.pending, which, at, would);
  return { pending, startBold: which === "bold" ? afterBoldToggle(text, pending.bold) : state.startBold };
}

/** Every edit's style runs, as RowEditor carries them: the pending value consumed (applied to the span
 * the edit inserted at its caret, `carryWithPending`), bold through D6's start bold (`boldAcrossEdit`),
 * italic and underline through `carry` — the edit's usual adjustment (RowEditor's: `adjustRangesAt`, the
 * edit read where it was made; the default here, with no place to read, the greedy diff's), or a wrap's own
 * (`wrapRuns`). The pending value is always gone after an edit. */
export function runsAcrossEdit(
  state: { pending: PendingTyping | null; startBold: StartBold },
  runs: StyleRuns,
  oldText: string,
  newText: string,
  tracked: () => boolean,
  carry: (ranges: number[]) => number[] = (r) => adjustRangesForEdit(r, oldText, newText),
): { startBold: StartBold; runs: StyleRuns } {
  const { pending } = state;
  const b = boldAcrossEdit(state.startBold, runs.bold, oldText, newText, tracked, carryWithPending(pending, "bold", oldText, newText, carry));
  return {
    startBold: b.state,
    runs: {
      bold: b.bold,
      italic: carryWithPending(pending, "italic", oldText, newText, carry)(runs.italic),
      underline: carryWithPending(pending, "underline", oldText, newText, carry)(runs.underline),
    },
  };
}
