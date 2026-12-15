/**
 * A drag of Presentation Mode's current marker in progress (the Project Tracker plan's D15, step 5.8): one per
 * window, session-only, never persisted. While it runs the dragged project's marker is drawn under the phase
 * held here — live, under the chevron whose body is nearest the pointer (`lib/trackerMarker.ts`) — and the
 * window's view is untouched: only the release stores where it was dropped (`setMarker` through
 * `updateTracker`, D12). A cancel ends it with nothing stored, so the marker is drawn where the view puts it,
 * which is where it was. The press that drives it is `components/ProjectTracker.tsx`'s (`armMarker`).
 */

export interface MarkerDrag {
  /** The project whose marker is being dragged. */
  readonly projectId: string;
  /** The phase the marker is drawn under now. */
  readonly phaseId: string;
}

let current: MarkerDrag | null = null;
/** The live drag's abort (its press's own: it ends the session and comes back here through `endMarkerDrag`). */
let liveAbort: (() => void) | null = null;
const subs = new Set<() => void>();
const notify = () => {
  for (const cb of [...subs]) cb();
};

/** The drag in progress, or null — the snapshot the pane subscribes with (the same object until it moves). */
export function markerDrag(): MarkerDrag | null {
  return current;
}

/** A press of project `projectId`'s marker, which sits under `phaseId`, begins a drag; `abort` ends that
 * press. A drag still live is aborted first (one whose release was never heard: a new press ends it). */
export function startMarkerDrag(projectId: string, phaseId: string, abort: () => void): void {
  abortMarkerDrag();
  current = { projectId, phaseId };
  liveAbort = abort;
  notify();
}

/** The live drag's marker now sits under `phaseId` (no change, no notice). */
export function moveMarkerDrag(phaseId: string): void {
  if (current === null || current.phaseId === phaseId) return;
  current = { ...current, phaseId };
  notify();
}

/** The press whose abort is `abort` has ended: its drag is over, if it is still the live one (a stale
 * press's late end never ends a newer drag). */
export function endMarkerDrag(abort: () => void): void {
  if (liveAbort !== abort) return;
  liveAbort = null;
  current = null;
  notify();
}

/** End the live drag, if any, storing nothing: Presentation Mode ending, the pane going, a new press. */
export function abortMarkerDrag(): void {
  liveAbort?.();
}

export function subscribeMarkerDrag(cb: () => void): () => void {
  subs.add(cb);
  return () => {
    subs.delete(cb);
  };
}

// Module-level state must never be split across HMR generations — a hot update that swapped this module
// would strand its readers on a fresh, empty copy. Decline hot updates so edits here trigger a FULL reload.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
