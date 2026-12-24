import type { ReactNode, SVGProps } from "react";
import { IconArrowRightHeadSingle } from "../icons/IconArrowRightHeadSingle";
import { IconCheckmark } from "../icons/IconCheckmark";
import { IconCopy } from "../icons/IconCopy";
import { IconTrash } from "../icons/IconTrash";
import type { KIND_PICKER } from "../lib/menuModel";
import type { NodeKind } from "../lib/types";
import type { RowAction } from "./popover/RowActionsMenu";

/** The glyphs of the bottom bars (the keyboard toolbar, Phase 12.1; the selection bar, 12.3), drawn on
 * one 14-unit grid with a 1.1 stroke and round caps, so the bars read as one family; Move and Complete
 * are the SPARC Design System's own icons (`src/icons/`, adopted). Each fills the bars' 1.25em glyph
 * box (`.strip-glyph`, ActionStrip.css) and is `aria-hidden`: the button carries the label. */

/** One glyph's SVG on the 14-unit grid: stroked in the button's colour. */
function Grid({ children }: { children: ReactNode }) {
  return (
    <svg
      className="strip-glyph"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** Outdent (⇧Tab), ⇤-style: an arrow back to a rule at the left. */
export function OutdentGlyph() {
  return (
    <Grid>
      <path d="M2.4 3 V11" />
      <path d="M12 7 H5" />
      <path d="M7.8 4.2 L5 7 L7.8 9.8" />
    </Grid>
  );
}

/** Indent (Tab), ⇥-style: an arrow on to a rule at the right. */
export function IndentGlyph() {
  return (
    <Grid>
      <path d="M11.6 3 V11" />
      <path d="M2 7 H9" />
      <path d="M6.2 4.2 L9 7 L6.2 9.8" />
    </Grid>
  );
}

/** Move up / down (⌥↑ / ⌥↓): the SPARC Design System's single-headed arrow, which points right,
 * turned to point up or down inside the glyph box. */
export function MoveGlyph({ dir }: { dir: "up" | "down" }) {
  return (
    <span className={`strip-glyph strip-glyph-move strip-glyph-move-${dir}`} aria-hidden="true">
      <IconArrowRightHeadSingle />
    </span>
  );
}

/** Complete (⌘Enter): the SPARC Design System's check mark. */
export function CompleteGlyph() {
  return (
    <span className="strip-glyph strip-glyph-check" aria-hidden="true">
      <IconCheckmark />
    </span>
  );
}

/** The Kind button's glyph: the focused row's own kind, in the outline glyphs' shapes — a bullet's
 * dot, a checkbox's ring, a prompt's bar, a divider's rule. */
export function KindGlyph({ kind }: { kind: NodeKind | undefined }) {
  return <Grid>{kindShape(kind)}</Grid>;
}

const kindShape = (kind: NodeKind | undefined): ReactNode =>
  kind === "checkbox" ? (
    <circle cx="7" cy="7" r="4.4" strokeWidth="1.3" />
  ) : kind === "promptDraft" ? (
    <path d="M7 2.4 V11.6" strokeWidth="1.8" />
  ) : kind === "line" ? (
    <path d="M2.6 7 H11.4" strokeWidth="1.6" />
  ) : (
    <circle cx="7" cy="7" r="2.3" fill="currentColor" stroke="none" />
  );

/** A kind's glyph as a menu entry's icon (`RowAction.Icon`: the menu sizes and hides it), the very shape
 * the Kind button wears. */
const kindIcon = (kind: NodeKind) =>
  function KindIcon(props: SVGProps<SVGSVGElement>) {
    return (
      <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...props}>
        {kindShape(kind)}
      </svg>
    );
  };

/** The Kind picker's icons (Ryan, 2026-12-23), by its entries' actions (`KIND_PICKER`). */
export const KIND_ICONS: Readonly<Record<(typeof KIND_PICKER)[number]["action"], RowAction["Icon"]>> = {
  "kind-bulletPoint": kindIcon("bulletPoint"),
  "kind-checkbox": kindIcon("checkbox"),
  "kind-promptDraft": kindIcon("promptDraft"),
  "kind-line": kindIcon("line"),
};

/** Bold / Italic / Underline: the letters B, I, U in the system font, each styled as what it does.
 * The letter is trimmed to its cap band (the SPARC Design System's `.text-trim`), so its INK
 * centres in the glyph box. */
export function LetterGlyph({ letter }: { letter: "B" | "I" | "U" }) {
  return (
    <span className={`strip-glyph strip-letter strip-letter-${letter.toLowerCase()}`} aria-hidden="true">
      <span className="text-trim">{letter}</span>
    </span>
  );
}

/** Copy (the selection bar, 12.3): the SPARC Design System's two overlapping sheets. */
export function CopyGlyph() {
  return (
    <span className="strip-glyph strip-glyph-copy" aria-hidden="true">
      <IconCopy />
    </span>
  );
}

/** Delete (the selection bar, 12.3): the SPARC Design System's bin, inked by its button's tone. */
export function TrashGlyph() {
  return (
    <span className="strip-glyph strip-glyph-trash" aria-hidden="true">
      <IconTrash />
    </span>
  );
}

/** Fold into a prompt (the selection bar, 12.3; ⌘3 over a block): a prompt's bar beside the two
 * short lines it collects. */
export function FoldGlyph() {
  return (
    <Grid>
      <path d="M3 2.4 V11.6" strokeWidth="1.8" />
      <path d="M6.6 4.8 H11.6" />
      <path d="M6.6 9.2 H11.6" />
    </Grid>
  );
}

/** Zoom in (the iPhone's keyboard toolbar, 2026-12-04): the row's own zoom glyph — two text lines
 * feeding an L-shaped arrow — redrawn on the 14-unit grid. */
export function ZoomGlyph() {
  return (
    <Grid>
      <path d="M6.4 3.4 H12" />
      <path d="M6.4 6.2 H10" />
      <path d="M3 2.6 V7.4 A2.6 2.6 0 0 0 5.6 10 H10" />
      <path d="M9.6 7.8 L12.2 10 L9.6 12.2" />
    </Grid>
  );
}

/** Paste (the iPhone's keyboard toolbar, 2026-12-04): a clipboard — a board with its clip. */
export function PasteGlyph() {
  return (
    <Grid>
      <path d="M4.8 2.6 H3.4 V12.4 H10.6 V2.6 H9.2" />
      <path d="M5.2 1.6 H8.8 V3.6 H5.2 Z" />
      <path d="M5.4 7 H8.6" />
      <path d="M5.4 9.4 H7.8" />
    </Grid>
  );
}

/** Pin to Focus (the iPhone's keyboard toolbar): a push pin; filled while the row is pinned. */
export function PinGlyph({ pinned }: { pinned: boolean }) {
  return (
    <Grid>
      <path d="M5 1.8 H9 M5.8 1.8 V5.6 L3.6 8.2 H10.4 L8.2 5.6 V1.8" fill={pinned ? "currentColor" : "none"} />
      <path d="M7 8.2 V12.4" />
    </Grid>
  );
}

/** Add note (the iPhone's keyboard toolbar): a sheet with a folded corner and two lines. */
export function NoteGlyph() {
  return (
    <Grid>
      <path d="M3 1.8 H8.4 L11 4.4 V12.2 H3 Z" />
      <path d="M8.4 1.8 V4.4 H11" />
      <path d="M5 7 H9" />
      <path d="M5 9.6 H8" />
    </Grid>
  );
}

/** Undo (⌘Z): a hooked arrow back. Its INK is centred on the grid's middle (7): the strokes run
 * from y 2.8 to 11.2, so with the 1.1 round stroke the ink covers 2.25 to 11.75 — centred by ink,
 * not by the 14-unit box, as its neighbours are (Phase 12 review R1: drawn 0.6 lower, it sat about
 * a pixel below them). */
export function UndoGlyph() {
  return (
    <Grid>
      <path d="M5 2.8 L2.4 5.4 L5 8" />
      <path d="M2.4 5.4 H8.6 A2.9 2.9 0 0 1 8.6 11.2 H6.2" />
    </Grid>
  );
}

/** Redo (⇧⌘Z): a hooked arrow forward — Undo mirrored, its ink centred the same way. */
export function RedoGlyph() {
  return (
    <Grid>
      <path d="M9 2.8 L11.6 5.4 L9 8" />
      <path d="M11.6 5.4 H5.4 A2.9 2.9 0 0 0 5.4 11.2 H7.8" />
    </Grid>
  );
}

/** New line (⇧Enter; Phase 13, design-p13 §4.1.8): the return arrow — a stroke down from the top
 * right, then back to the left with its head. Its INK is centred on the grid's middle (7) both ways,
 * as Undo's is: the strokes run from x 3 to 11.2 and y 3.4 to 10.6. */
export function NewLineGlyph() {
  return (
    <Grid>
      <path d="M11.2 3.4 V8 H3" />
      <path d="M5.6 5.4 L3 8 L5.6 10.6" />
    </Grid>
  );
}

/** Hide keyboard (Dismiss): a keyboard's outline over a down chevron. */
export function HideKeyboardGlyph() {
  return (
    <Grid>
      <rect x="1.4" y="1.6" width="11.2" height="7" rx="1.3" />
      <path d="M3.7 4 H4.1 M6.8 4 H7.2 M9.9 4 H10.3" strokeWidth="1.2" />
      <path d="M4.8 6.4 H9.2" />
      <path d="M5 10.6 L7 12.4 L9 10.6" />
    </Grid>
  );
}
