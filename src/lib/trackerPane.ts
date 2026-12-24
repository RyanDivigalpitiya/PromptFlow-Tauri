import { OutlineLayout } from "./layout";
import type { WidthClass } from "./platform";

/**
 * The Project Tracker pane's place and size, pure (the Project Tracker plan's decisions D9 and D17,
 * step 3.1): when the pane is drawn, the grid row it takes, and its em base. Since step 3.3 also the
 * small rules of what it draws (D14's first-line label, the two-digit disc) and what a click on a
 * chevron means (D13); since step 3.4 what a drag of its divider draws and commits.
 *
 * The pane sits above the outliner in the main column of `.app-body` (`App.tsx`): with the pane
 * drawn, `.app-body.with-tracker` adds two grid rows — the pane's, sized by `trackerRowSize`, and its
 * 1 px divider's — above the outline's, beside the Focus Pane's sidebar, which spans all three. The
 * outline keeps its own grid area and its element, so the pane mounting or unmounting never remounts
 * it (or the Focus Pane).
 */

/** D9: whether the pane is drawn — on a page that draws tracker UI (`caps.projectTracker`: the
 * desktop and the iPad, never the iPhone), in a regular-width window (the desktop's always is; an
 * iPad's from 700 px, where the Focus Pane is a sidebar — never in the compact window's top strip),
 * and only while at least one project counts. */
export function trackerPaneShown(o: { tracker: boolean; width: WidthClass; projects: number }): boolean {
  return o.tracker && o.width === "regular" && o.projects > 0;
}

/** The pane's height at rest, before any drag: the approved mockup's 338 px, which both artboards that
 * draw the pane draw at their own window — the desktop's 1440 × 900 (an 856 px main column) and the
 * iPad's 1366 × 1024 (980 px) — so a fixed height, not a share of the column (the Phase 3 review),
 * clamped against the window like any height (`trackerRowSize`). */
export const TRACKER_PANE_DEFAULT = 338;
/** The smallest height the pane is drawn OPEN at. Below it a drag snaps the pane shut: a stored height of
 * 0 hides it completely (Ryan, 2026-12-14 — the divider drags all the way to the top), leaving only its
 * divider, whose handle drags it open again past this floor. */
export const TRACKER_PANE_MIN = 64;
/** What the pane always leaves below it: the 1 px divider and the outliner's own floor (215 px). The
 * mockup's drag ceiling, 640 px in its 856 px main column, is exactly this. When the window is too
 * short for both floors an OPEN pane's floor wins (`TRACKER_PANE_MIN`); only a drag shuts it (a
 * stored 0, Ryan's 8.1 change — before it the pane never collapsed to nothing). */
export const TRACKER_OUTLINE_FLOOR = 216;
/** The least a main column holds below the Focus Pane's top strip in the desktop's top dock (the
 * hidden switcher): the pane's floor, the divider and the outline's floor. The strip's cap leaves it
 * (styles.css), and so does its drag (`FocusPane`), so the outline is never pushed out of the window. */
export const TRACKER_COLUMN_FLOOR = TRACKER_PANE_MIN + TRACKER_OUTLINE_FLOOR;

/** The pane's grid row, as CSS (`.app-body.with-tracker`'s `--tracker-row`): a height in px — a
 * dragged one (step 3.2), or `TRACKER_PANE_DEFAULT` for null — clamped to [`TRACKER_PANE_MIN`, the
 * main column less `TRACKER_OUTLINE_FLOOR`] by a `clamp()` (`100%` is the `.app-body` grid's own
 * height), whose floor wins when the two cross. The grid sizes it from the body's live height, so a
 * window resize re-clamps it in the same layout: nothing is measured, nothing written. A stored 0 is
 * the pane dragged shut: a `0px` row (and `.tracker-collapsed` on `.app-body`, App.tsx). In the
 * desktop's top dock the Focus Pane's strip sits above the pane in the same column, and the grid
 * makes the pane yield to it (styles.css: the pane's row is `minmax(min(64px, this), this)` there,
 * the outline's floor reserved first). */
export function trackerRowSize(h: number | null): string {
  if (h === 0) return "0px";
  return `clamp(${TRACKER_PANE_MIN}px, ${h ?? TRACKER_PANE_DEFAULT}px, 100% - ${TRACKER_OUTLINE_FLOOR}px)`;
}

/** `trackerRowSize`'s answer in px for a main column `columnH` px tall — the same rule in script, for
 * the divider's drag, which must commit what it draws (step 3.4, `dragPaneHeight`), and for the
 * checks. In the top dock the column is the body less the Focus Pane's strip above the pane. */
export function paneHeightIn(h: number | null, columnH: number): number {
  if (h === 0) return 0;
  return Math.max(TRACKER_PANE_MIN, Math.min(h ?? TRACKER_PANE_DEFAULT, columnH - TRACKER_OUTLINE_FLOOR));
}

/** The pane's height while its divider is dragged (step 3.4): the height it was DRAWN at when the press
 * began, plus the pointer's travel since, 1:1 — clamped by `paneHeightIn` (the pane's 64 px open floor,
 * the outline's 216 px below it, in a main column `columnH` px tall) and rounded to whole px, the stored
 * form (`storedPaneHeight`), so the release commits exactly the height the drag drew. Dragged above
 * that open floor it is 0, the pane shut (Ryan, 2026-12-14, step 8.1); a drag from shut opens it once
 * the pointer has travelled past the floor. */
export function dragPaneHeight(startH: number, dy: number, columnH: number): number {
  const raw = startH + dy;
  // Dragged above the open floor, the pane snaps shut (0, hidden); dragged back past it, it opens.
  if (raw < TRACKER_PANE_MIN) return 0;
  return Math.round(paneHeightIn(raw, columnH));
}

/** Whether a release of the divider commits a height (step 3.4): only a press that travelled further than
 * `slop` — 0 for a mouse, so a still click writes nothing, and the touch arena's `SLOP_PX` for a finger,
 * so a tap or a jitter on the handle never turns the default (a null height) into a stored one. A press that does not commit puts back what was drawn, as a cancel does. */
export function paneDragCommits(dy: number, slop: number): boolean {
  return Math.abs(dy) > slop;
}

/** D17: the tracker's em base — 14 px × the window's text scale (its font size over the default,
 * `OutlineLayout.scale`, as the TopBar's and Settings' scales are), clamped to [1, 1.6], so ⌘+ / ⌘−
 * scale it with the outline from the default size up, and a mockup px value ÷ 14 is its em value.
 * Presenting, the pane has the whole window, so there it goes on growing for as long as the text does
 * (Ryan, 2026-12-23: a bigger maximum zoom): 40 px, 2.86 times the default, where docked it stops at 1.6. */
export const TRACKER_FONT_BASE = 14;
export function trackerFontPx(fontSize: number, presenting: boolean = false): number {
  const max = presenting ? OutlineLayout.scale(OutlineLayout.maxFontSize) : 1.6;
  return TRACKER_FONT_BASE * Math.min(max, Math.max(1, OutlineLayout.scale(fontSize)));
}

// ---- what the pane draws and what a press on it means (step 3.3) ----------------------------------

/** D14: a tracker label — a project's name, a stage's name, a phase's title — shows its node's FIRST
 * line, whatever follows it; an empty text is an empty label. A stage's name is upper-cased by CSS
 * only (`.tracker-sname`), never here, so the label is the node's own characters. */
export function trackerLabelOf(text: string): string {
  const nl = text.indexOf("\n");
  return nl < 0 ? text : text.slice(0, nl);
}

/** A chevron's number disc holds one digit at the mockup's 11 px and two or more at its 10 px
 * (`.tracker-d2`), in the same circle. */
export function discIsTwoDigit(n: number): boolean {
  return n > 9;
}

/** What a click on a phase chevron does (D13): a collapsed chevron's click expands it (never an
 * edit — its title has no width, and a click that somehow names it still expands); an expanded
 * chevron's click on its title text is the label's (`pressLabel`: the title is edited, Phase 4), and
 * anywhere else collapses it. A completed chevron behaves the same. With the labels read-only
 * (`editable` false: Presentation Mode, "nothing edits") the title is just more of the chevron, and
 * its click collapses it too. */
export type ChevronPress = "expand" | "collapse" | "label";
export function chevronPress(open: boolean, onTitle: boolean, editable: boolean = true): ChevronPress {
  if (!open) return "expand";
  return onTitle && editable ? "label" : "collapse";
}
