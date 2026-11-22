// @sparc-design-system component=buttons/action-buttons sha=8c1ff77 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/buttons/action-buttons, rev 1,
// SPARC_DESIGN_SYSTEM @ 8c1ff77 (identical at 661641e). PromptFlow takes ONE of its three
// exports, the one it uses (the delete confirm's button in `AskHost.tsx`), and translates
// it, each change marked "PromptFlow:":
//   1. No Tailwind: the constant names classes in `buttonStyles.css` instead of utilities.
//      Like the Design System's, it owns only the shared visual — the text size, and here
//      the label span (`text-trim` on a `block` span, as the Confirm Modal's buttons carry
//      theirs), stay at the call site.
//   2. `undoableDeleteButtonClass`: the same button in the WARNING tone, for a delete that
//      ⌘Z undoes (the outline's subtree delete). It is the Row Actions Menu's own tone rule
//      — amber for the reversible destruction, red for the irreversible one — applied to
//      the button the menu's Delete leads to (decision Q3; attack-p2-0 M3).
// Update it from there, never by hand here.
//
// ACTION BUTTONS — a SPARC UI Component (components/buttons/action-buttons).
//
// LABELS ARE TRIMMED TO THEIR CAP BAND, which is what lets 16px of padding be the
// whole visible gap on every side.

import "./buttonStyles.css";

/** Every destructive "Delete" button — one source so they cannot drift. No
 *  border, a translucent status-red fill that strengthens on hover (10% → 30%),
 *  solid status-red text in both states. `enabled:hover:` freezes the fill on a
 *  disabled button, which dims to 50%. Must stay on the `status-red` token: it is
 *  the app's one red. */
export const deleteButtonClass = "sds-btn-delete";

/** PromptFlow: the delete button for a delete that ⌘Z undoes — `deleteButtonClass` in the
 *  `warning-text` tone (amber), the Row Actions Menu's colour for the reversible
 *  destruction. Identical dimensions. */
export const undoableDeleteButtonClass = "sds-btn-delete sds-btn-delete-undoable";
