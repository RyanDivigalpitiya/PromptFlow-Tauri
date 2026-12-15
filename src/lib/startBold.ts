import { adjustRangesForEdit } from "./bold";

/**
 * D6's editor half (Project Tracker step 2.4): the first text typed into an EMPTY project, stage or
 * phase row starts bold. The store's half (Phase 1) bolds a node's whole text when a local gesture
 * makes it newly tracked, but an empty text gets no run, so the bold of a new, empty phase has to be
 * made where its text is: in the live editor, as that text goes in.
 *
 * The editor carries one of three states through a focus session (RowEditor's `startBold` ref):
 *
 * - `armed`, where every session starts: the next edit that puts text into an EMPTY row starts bold
 *   when the row is tracked; any other edit is the editor's usual one (`carry`: RowEditor's
 *   `adjustRangesAt`, the edit read where it was made).
 * - `held`: the text went in bold, and while the user goes on editing it stays bold END TO END. Since
 *   the editor's own rule became the macOS one (`adjustRangesForEdit`, Ryan's 2026-12-14 change: a
 *   character typed takes the style of the one before the caret, at offset 0 of the first, over a
 *   selection of the first replaced), every edit of an all-bold text comes out all bold without the
 *   hold too, so the hold changes no result; it stays as D6's own statement, which does not lean on
 *   that rule, and it still ends when the row stops being tracked.
 * - `declined`: a ⌘B pressed on the empty row (nothing to toggle) asks for plain text, so the next
 *   text goes in plain. That ⌘B is also the collapsed caret's pending typing style
 *   (`lib/typingStyle.ts`): its pending value is plain here, and a second ⌘B there flips the pending
 *   value to bold and re-arms the start bold (`afterBoldToggle`), so the two always agree and never
 *   toggle twice.
 *
 * Every route text takes into the editor ends in one of these edits — a typed key (native, or the
 * markdown prompt's model splice), a paste, an IME commit, dictation, the iPad's keyless `beforeinput`
 * claims, the iPhone toolbar's Paste, a drop — so the rule is applied to the edit, never to the key.
 * An edit that empties the text re-arms it: a role row emptied and typed into again starts bold again.
 * A ⌘B (`afterBoldToggle`) ends a hold, so ⌘B un-bolds as usual and it stays un-bolded; with the caret
 * collapsed it also sets the pending typing style (`lib/typingStyle.ts`), so the text typed next at that
 * caret is plain. A change the editor adopts from elsewhere (another window, another device, the
 * store's undo) re-arms it and is adopted as it came: a remote change never bolds anything.
 */
export type StartBold = "armed" | "held" | "declined";

/** One edit's bold runs, and the state after it. `tracked` answers whether the row is a project,
 * stage or phase on a page that draws tracker UI; it is asked only when it matters (an edit into an
 * empty text, or one made during a hold), so an ordinary keystroke asks nothing. `carry` is the
 * edit's usual adjustment of a run list, for an edit that is not one splice (a typed delimiter
 * wrapping a selection edits two places). */
export function boldAcrossEdit(
  state: StartBold,
  bold: number[],
  oldText: string,
  newText: string,
  tracked: () => boolean,
  carry: (ranges: number[]) => number[] = (r) => adjustRangesForEdit(r, oldText, newText),
): { state: StartBold; bold: number[] } {
  if (newText === "") return { state: "armed", bold: [] };
  const starts = state === "held" || (state === "armed" && oldText === "");
  if (starts && tracked()) return { state: "held", bold: [0, newText.length] };
  return { state: state === "held" ? "armed" : state, bold: carry(bold) };
}

/** The state after a ⌘B (the key, the iPad's Format ▸ Bold, the keyboard bar's B) over `text`: it
 * ends a hold, and on an empty row it follows the pending typing style the ⌘B left (`pendingBold`,
 * `lib/typingStyle.ts` — on an empty row the caret is always collapsed): plain declines the start
 * bold; bold arms it again (a tracked row then starts bold and holds it, as with no ⌘B at all; an
 * untracked one gets its bold from the pending value). With no pending value given, an empty row
 * declines, as a ⌘B there always did. */
export function afterBoldToggle(text: string, pendingBold?: boolean): StartBold {
  if (text !== "") return "armed";
  return pendingBold === true ? "armed" : "declined";
}
