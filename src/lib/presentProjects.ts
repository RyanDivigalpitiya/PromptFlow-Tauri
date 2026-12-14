import { fitScale, MENU_EDGE_PX } from "./chromeFit";
import type { TrackedProject } from "./tracker";
import { trackerFontPx, TRACKER_FONT_BASE } from "./trackerPane";

/**
 * Presentation Mode's PROJECTS (N VISIBLE) menu, pure (the Project Tracker plan's step 5.3; the menu is
 * `components/ProjectsMenu.tsx`, the hidden flags D12's `present.hidden` in `lib/trackerView.ts`).
 *
 * One checkbox row per counting project, in the lanes' order, ticked while the project is VISIBLE in
 * Presentation Mode — so a tick shows its lane and an untick hides it. The trigger counts the visible
 * ones. A hidden id that is not a counting project now (a dormant flag's node, kept by D12 until it is
 * deleted) is neither a row nor counted.
 */

/** The PROJECTS panel's width at scale 1: the approved mockup's `.pm-menu` (`min-width: 236px`), its
 * rows the SPARC Design System's Row Actions Menu's. */
export const PROJECTS_MENU_W = 236;

/** One row of the menu: the project, its name (its node's first line, D14) and whether it is ticked. */
export interface ProjectsMenuRow {
  readonly id: string;
  readonly name: string;
  readonly visible: boolean;
}

/** The menu's rows, one per counting project in its order; `names` maps a project's id to its name. */
export function projectsMenuRows(projects: readonly TrackedProject[], hidden: readonly string[], names: (id: string) => string): ProjectsMenuRow[] {
  const off = new Set(hidden);
  return projects.map((p) => ({ id: p.id, name: names(p.id), visible: !off.has(p.id) }));
}

/** How many of `projects` Presentation Mode shows (the N of PROJECTS (N VISIBLE)). */
export function visibleProjectCount(projects: readonly TrackedProject[], hidden: readonly string[]): number {
  const off = new Set(hidden);
  let n = 0;
  for (const p of projects) if (!off.has(p.id)) n += 1;
  return n;
}

/** The trigger's words, as the mockup writes them; CSS upper-cases them (PROJECTS (N VISIBLE)). */
export function projectsPickLabel(visible: number): string {
  return `Projects (${visible} visible)`;
}

/** The menu's scale: the tracker's own (D17 — 14 px × the text scale clamped to [1, 1.6], over 14), so it
 * rides ⌘+ / ⌘− with the lanes, capped so the panel stays inside a window `width` px wide less the 8 px
 * placement keeps from either edge (the in-app menus' M0 rule). */
export function projectsMenuScale(fontSize: number, width: number): number {
  return fitScale(trackerFontPx(fontSize) / TRACKER_FONT_BASE, width - 2 * MENU_EDGE_PX, PROJECTS_MENU_W / 16);
}
