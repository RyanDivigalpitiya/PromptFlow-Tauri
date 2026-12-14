/**
 * Presentation Mode's current marker, pure (the Project Tracker plan's D15, step 5.8): where a dragged marker
 * snaps and whether its release stores anything. The marker's place at rest is the window's view
 * (`markerPhaseOf` in `lib/trackerView.ts`: the phase it was dropped under while that phase is still in its
 * lane, else the project's first incomplete phase); a drag in progress is `state/trackerMarker.ts`; the press
 * itself is `components/ProjectTracker.tsx`'s.
 */

/** The chevron's point, in the tracker's em: pt.css's 12 px (D17). The marker centres under the chevron's
 * BODY — the cell less its point (pt.css `.pt-under`'s right padding) — and that is where it snaps. */
export const CHEVRON_POINT_EM = 12 / 14;

/** Where a chevron's body centres across the lane: its cell's left edge plus half of the width left once
 * its `point` (px) is taken off — the approved mockup's dragMove, `r.left + (r.width - 12) / 2`. */
export function chevronBodyCentre(left: number, width: number, point: number): number {
  return left + (width - point) / 2;
}

/** Which chevron the marker snaps under while it is dragged (the mockup's dragMove): of the chevrons'
 * body centres, in lane order, the one nearest the pointer at `x` — across only, as the marker runs along
 * its lane — the first of two equally near; -1 when there is none. */
export function nearestChevron(centres: readonly number[], x: number): number {
  let best = -1;
  let dist = Infinity;
  for (let i = 0; i < centres.length; i += 1) {
    const d = Math.abs(x - centres[i]);
    if (d < dist) {
      dist = d;
      best = i;
    }
  }
  return best;
}

/** Whether a release of the marker stores where it was dropped (D15): only a press that travelled across
 * further than `slop` — 0 for a mouse and the touch arena's `SLOP_PX` for a finger — as the divider's drag
 * commits (`paneDragCommits`). A still click or tap stores nothing, so it never pins a marker that is still
 * on its default to the phase it happens to sit under; a drag that ends where it began stores that phase,
 * as the mockup's script does. */
export function markerDropCommits(dx: number, slop: number): boolean {
  return Math.abs(dx) > slop;
}
