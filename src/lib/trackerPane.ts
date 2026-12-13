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

/** The pane's height at rest, before any drag: the approved mockup's 338 px in its 1440 × 900 window,
 * whose main column (the window less the 44 px TopBar) is 856 px tall — kept as that SHARE of the
 * main column, so a taller or shorter window gets a proportionally taller or shorter pane. */
export const TRACKER_PANE_DEFAULT = Object.freeze({ px: 338, of: 856 });
/** The pane is never drawn shorter than this (the mockup's drag floor, 96 px). */
export const TRACKER_PANE_MIN = 96;
/** What the pane always leaves below it: the 1 px divider and the outliner's own floor (215 px). The
 * mockup's drag ceiling, 640 px in its 856 px main column, is exactly this. When the window is too
 * short for both floors the pane's wins (`TRACKER_PANE_MIN`), so it never collapses to nothing. */
export const TRACKER_OUTLINE_FLOOR = 216;

/** The pane's grid row, as CSS (`.app-body.with-tracker`'s `--tracker-row`): a height in px (a
 * dragged one, step 3.2), or null for the default share of the main column (`100%` is the
 * `.app-body` grid's own height) — clamped to [`TRACKER_PANE_MIN`, the main column less
 * `TRACKER_OUTLINE_FLOOR`] by a `clamp()`, whose floor wins when the two cross. The grid sizes it from
 * the body's live height, so a window resize re-clamps it in the same layout: nothing is measured,
 * nothing written. */
export function trackerRowSize(h: number | null): string {
  const want = h === null ? `100% * ${TRACKER_PANE_DEFAULT.px} / ${TRACKER_PANE_DEFAULT.of}` : `${h}px`;
  return `clamp(${TRACKER_PANE_MIN}px, ${want}, 100% - ${TRACKER_OUTLINE_FLOOR}px)`;
}

/** `trackerRowSize`'s answer in px for a main column `bodyH` px tall — the same rule in script, for the
 * divider's drag, which must commit what it draws (step 3.4, `dragPaneHeight`), and for the checks. */
export function paneHeightIn(h: number | null, bodyH: number): number {
  const want = h === null ? (bodyH * TRACKER_PANE_DEFAULT.px) / TRACKER_PANE_DEFAULT.of : h;
  return Math.max(TRACKER_PANE_MIN, Math.min(want, bodyH - TRACKER_OUTLINE_FLOOR));
}

/** The pane's height while its divider is dragged (step 3.4): the height it was DRAWN at when the press
 * began, plus the pointer's travel since, 1:1 — clamped by `paneHeightIn` (the pane's 96 px floor, the
 * outline's 216 px below it) and rounded to whole px, the stored form (`storedPaneHeight`), so the
 * release commits exactly the height the drag drew. */
export function dragPaneHeight(startH: number, dy: number, bodyH: number): number {
  return Math.round(paneHeightIn(startH + dy, bodyH));
}

/** Whether a release of the divider commits a height (step 3.4): only a press that travelled further than
 * `slop` — 0 for a mouse, so a still click writes nothing, and the touch arena's `SLOP_PX` for a finger,
 * so a tap or a jitter on the handle never turns the default share (a null height, which follows the
 * window) into a fixed one. A press that does not commit puts back what was drawn, as a cancel does. */
export function paneDragCommits(dy: number, slop: number): boolean {
  return Math.abs(dy) > slop;
}

/** D17: the tracker's em base — 14 px × the window's text scale (its font size over the default,
 * `OutlineLayout.scale`, as the TopBar's and Settings' scales are), clamped to [1, 1.6], so ⌘+ / ⌘−
 * scale it with the outline from the default size up, and a mockup px value ÷ 14 is its em value. */
export const TRACKER_FONT_BASE = 14;
export function trackerFontPx(fontSize: number): number {
  return TRACKER_FONT_BASE * Math.min(1.6, Math.max(1, OutlineLayout.scale(fontSize)));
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

/** What a click on a phase chevron in the docked tracker does (D13): a collapsed chevron's click
 * expands it; an expanded chevron's click on its title text is the label's (editing, Phase 4 — until
 * then it does nothing), and anywhere else collapses it. A completed chevron behaves the same. */
export type ChevronPress = "expand" | "collapse" | "label";
export function chevronPress(open: boolean, onTitle: boolean): ChevronPress {
  if (!open) return "expand";
  return onTitle ? "label" : "collapse";
}
