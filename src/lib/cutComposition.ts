/** A composition cut off on iOS: the row being edited changes while an accent or a Japanese word is still
 * open in it, and the commit that moves the caret takes that editor out of the page with no
 * `compositionend` (RowEditor saves its text). Two things outlive it there, both measured in the iPad
 * simulator with ⌥E and a tap on another row (2026-12-23):
 *
 * - WebKit still holds the composition in the text node that left. UIKit lets go of the marked text a moment
 *   later, WebKit SELECTS it to confirm it, and a range in a node outside the page clears the page's own
 *   selection: a focused row with no caret, whose keys type nothing. An empty node leaves it nothing to select.
 * - UIKit still holds the dead key, however long: the next key arrives as the accent and its letter ("´x"),
 *   and typed as it comes it accents the letter before the caret in the NEW row. The old row has kept the
 *   accent, so that key types its letter alone.
 *
 * The Mac's text input ends both with the selection change, so nothing here runs there. */

/** The one character left open, until the next key: a dead key's is always one. */
let open: string | null = null;

/** The editor `ed` left the page in mid-composition; `text` is what was being composed. Its row has read it.
 * A note's (null) keeps its text in a node of WebKit's own that no script reaches, so there the caret does go
 * and RowEditor puts it back. */
export function cutComposition(ed: HTMLElement | null, text: string): void {
  const walker = ed && document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
  while (walker?.nextNode()) (walker.currentNode as Text).data = "";
  open = [...text].length === 1 ? text : null;
}

/** A new composition has begun: the next key is its own. */
export function endCutComposition(): void {
  open = null;
}

/** What the first printing key after a cut-off accent should type, or null when it is as it says. A shortcut
 * and a named key (Shift, an arrow) type nothing and leave the dead key held. */
export function letterAfterCut(e: { key: string; code: string; metaKey: boolean; ctrlKey: boolean }): string | null {
  if (open === null || e.metaKey || e.ctrlKey || /^[A-Z][A-Za-z0-9]+$/.test(e.key)) return null;
  const accent = open;
  open = null;
  if (e.key === accent) return e.code === "Space" ? " " : null; // the accent and a space
  if (e.key.startsWith(accent)) return e.key.slice(accent.length);
  const [letter, ...marks] = e.key.normalize("NFD"); // "é", both as one character
  return marks.length > 0 && /^\p{M}+$/u.test(marks.join("")) ? letter : null;
}
