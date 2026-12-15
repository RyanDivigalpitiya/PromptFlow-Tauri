/**
 * Presentation Mode's pure rules (the Project Tracker plan's D11, step 5.1; the state and its effects are
 * `state/presentation.ts`, the button `components/TopBar.tsx`).
 *
 * D11: Play or Esc leaves Presentation Mode. Esc leaves it only when nothing else owns that Esc — the app's
 * keyboard is split five ways (CLAUDE.md ▸ Conventions & gotchas), and every layer that takes an Escape
 * runs before Presentation Mode's listener, which is a window BUBBLE listener: an in-app menu, the sync
 * popover and an ask take it in window capture and stop it; a node selection's (capture), a row editor's,
 * a tracker label's and the template sheet's (React's, at the root) prevent it. So the rule reads what is
 * left by then — whether the press was prevented — and, as a belt, whether a menu, an ask, the template
 * sheet or Settings is up, or a field that takes typing has the focus (its Esc is the field's), or an IME
 * composition is open. A modified Escape (⌘, ⌃, ⌥ or ⇧ held) is not Esc.
 */

/** What an Escape keydown meets at the window's bubble phase, while Presentation Mode may be on. */
export interface EscapeFacts {
  /** Presentation Mode is on in this window. */
  presenting: boolean;
  /** `KeyboardEvent.key`. */
  key: string;
  /** ⌘, ⌃, ⌥ or ⇧ held. */
  modified: boolean;
  /** An earlier layer took the press (`defaultPrevented`). */
  prevented: boolean;
  /** Inside an IME composition, whose own Escape it is. */
  composing: boolean;
  /** An in-app menu is up. */
  menu: boolean;
  /** A question is up (`askOpen()`). */
  ask: boolean;
  /** The template sheet is up. */
  sheet: boolean;
  /** Settings is open. */
  settings: boolean;
  /** A field that takes typing has the focus (`takesTyping`). */
  field: boolean;
}

/** Whether this Escape is Presentation Mode's: it is on, the key is a plain Escape, no earlier layer took it
 * and nothing that owns an Escape is up or focused. */
export function presentationTakesEscape(f: EscapeFacts): boolean {
  return f.presenting && f.key === "Escape" && !f.modified && !f.prevented && !f.composing && !f.menu && !f.ask && !f.sheet && !f.settings && !f.field;
}
