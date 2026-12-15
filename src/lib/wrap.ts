import { adjustRangesForSplice, insertStyled, styledAt } from "./bold";

/** Wrap-selection (the SwiftUI app's `EditorWrap`, shared by both editors there):
 * typing a delimiter while a non-empty selection exists WRAPS it (`word` → `(word)`)
 * instead of replacing; re-pressing the SAME delimiter over an already-wrapped
 * selection UNWRAPS one layer instead of nesting. No auto-pairing on an empty caret. */

const PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "(": ")",
  "[": "]",
  "{": "}",
};

export type WrapAction =
  | { type: "wrap" }
  /** The pair sits just OUTSIDE the selection — remove it, keep the inner selected. */
  | { type: "unwrapSurrounding" }
  /** The selection SPANS the pair — strip the first/last characters. */
  | { type: "unwrapInclusive" };

export function wrapAction(
  ch: string,
  text: string,
  selStart: number,
  selEnd: number,
): WrapAction | null {
  if (!(ch in PAIRS) || selStart >= selEnd) return null;
  const close = PAIRS[ch];
  const sel = text.slice(selStart, selEnd);
  if (sel.length >= 2 && sel.startsWith(ch) && sel.endsWith(close)) {
    return { type: "unwrapInclusive" };
  }
  if (
    selStart > 0 &&
    selEnd < text.length &&
    text[selStart - 1] === ch &&
    text[selEnd] === close
  ) {
    return { type: "unwrapSurrounding" };
  }
  return { type: "wrap" };
}

export interface WrapResult {
  text: string;
  selStart: number;
  selEnd: number;
  /** The text after ONLY the later-position edit — every wrap/unwrap is TWO
   * single-character splices (old→mid, then mid→text); the style runs follow them
   * through `wrapRuns`, which places both where the action makes them. */
  mid: string;
}

/** Apply the action; the inner text stays selected in every case. */
export function applyWrap(
  action: WrapAction,
  ch: string,
  text: string,
  selStart: number,
  selEnd: number,
): WrapResult {
  const close = PAIRS[ch];
  const sel = text.slice(selStart, selEnd);
  switch (action.type) {
    case "wrap": {
      const mid = text.slice(0, selEnd) + close + text.slice(selEnd);
      return {
        text: text.slice(0, selStart) + ch + sel + close + text.slice(selEnd),
        selStart: selStart + 1,
        selEnd: selEnd + 1,
        mid,
      };
    }
    case "unwrapSurrounding": {
      const mid = text.slice(0, selEnd) + text.slice(selEnd + 1);
      return {
        text: text.slice(0, selStart - 1) + sel + text.slice(selEnd + 1),
        selStart: selStart - 1,
        selEnd: selEnd - 1,
        mid,
      };
    }
    case "unwrapInclusive": {
      const mid = text.slice(0, selEnd - 1) + text.slice(selEnd);
      return {
        text: text.slice(0, selStart) + sel.slice(1, -1) + text.slice(selEnd),
        selStart,
        selEnd: selEnd - 2,
        mid,
      };
    }
  }
}

/**
 * One style's runs (bold, italic or underline) across `applyWrap` of [selStart, selEnd) in a text `len`
 * units long — the action's two single-character splices placed where it makes them, never read back by a
 * diff. A wrap's two delimiters BOTH take the style of the FIRST selected character, as text typed over a
 * selection does (`adjustRangesForSplice`): a bold word wrapped mid-sentence is bold delimiters and all, a
 * plain one plain, and the selected text keeps its own runs. (Under the per-key typing rule each delimiter
 * took the character before it, so a bold word's "(" came out plain and its ")" bold — 8.1's review; before
 * 8.1 both were plain.) An unwrap removes its two delimiters and moves the rest with its text.
 */
export function wrapRuns(ranges: number[], len: number, action: WrapAction, selStart: number, selEnd: number): number[] {
  switch (action.type) {
    case "wrap": {
      const value = styledAt(ranges, selStart);
      return insertStyled(insertStyled(ranges, len, selEnd, 1, value), len + 1, selStart, 1, value);
    }
    case "unwrapSurrounding":
      return adjustRangesForSplice(adjustRangesForSplice(ranges, len, selEnd, selEnd + 1, 0), len - 1, selStart - 1, selStart, 0);
    case "unwrapInclusive":
      return adjustRangesForSplice(adjustRangesForSplice(ranges, len, selEnd - 1, selEnd, 0), len - 1, selStart, selStart + 1, 0);
  }
}
