import type { TrackedProject } from "./tracker";
import { TRACKER_PANE_MIN } from "./trackerPane";

/**
 * The Project Tracker's per-window VIEW state (decision D12 of the Project Tracker plan), pure: its
 * shape, its defaults, the sanitizer a persisted copy goes through, the rules that read it and the
 * edits that write it. `state/windowState.ts` holds one `TrackerView` per window (`tracker`), persists
 * it with the window's other state (`pf.win.<label>`, and the `pf.lastWindowState` seed a new window
 * inherits) and prunes deleted ids from it; nothing here is synced or written to the store.
 *
 * Every edit returns a NEW view, sharing every part it did not change, or the SAME view when it
 * changes nothing — so a window-state selector of one part re-renders only when that part moves, and
 * a no-op edit writes nothing.
 *
 * The pane's size — its default height, its clamps and D17's em base — is `lib/trackerPane.ts`'s;
 * this holds only the height the user dragged.
 */

/** Presentation Mode's part of the view (D11, D15, D16): per window and persisted, like the rest —
 * only whether Presentation Mode is ON is not (D11), and that is not here. */
export interface PresentView {
  /** The projects PROJECTS (N VISIBLE) has unticked, by node id. */
  readonly hidden: readonly string[];
  /** SHOW CURRENT MARKER (D15): on by default. */
  readonly showMarker: boolean;
  /** AUTO-COLLAPSE OTHER CHEVRONS (D16): off by default. */
  readonly autoCollapse: boolean;
  /** The dragged markers (D15): project id → the phase it was dropped under. A project with no entry
   * has its marker at its default (`markerPhaseOf`). */
  readonly markers: Readonly<Record<string, string>>;
}

export interface TrackerView {
  /** Which chevrons are expanded, PER PROJECT, by node id. A project with an entry has been TOUCHED
   * (a chevron of it opened or closed by the user) and shows exactly the phases its entry lists; a
   * project with no entry is UNTOUCHED and shows its first incomplete phase expanded — read live, so
   * it moves on as phases complete (`expandedPhasesOf`). */
  readonly expanded: Readonly<Record<string, readonly string[]>>;
  /** The folded projects (their lane shut), by node id. */
  readonly folded: readonly string[];
  /** The pane's height as the user dragged it, in CSS px; null until dragged, which is the default:
   * a fixed share of the main column (`TRACKER_PANE_DEFAULT` in `lib/trackerPane.ts`), so it follows
   * the window. Either way it is drawn clamped against the window (`trackerRowSize`). */
  readonly paneHeight: number | null;
  readonly present: PresentView;
}

export const DEFAULT_PRESENT_VIEW: PresentView = Object.freeze({
  hidden: Object.freeze([]) as readonly string[],
  showMarker: true,
  autoCollapse: false,
  markers: Object.freeze({}) as Readonly<Record<string, string>>,
});

export const DEFAULT_TRACKER_VIEW: TrackerView = Object.freeze({
  expanded: Object.freeze({}) as Readonly<Record<string, readonly string[]>>,
  folded: Object.freeze([]) as readonly string[],
  paneHeight: null,
  present: DEFAULT_PRESENT_VIEW,
});

// ---- the pane's height as stored ---------------------------------------------------------------

/** A dragged height as stored: whole px, never below the pane's floor (`TRACKER_PANE_MIN`); anything
 * that is not a finite number is the default (null). The window's own clamp is applied where it is
 * drawn (`trackerRowSize`), so a window made smaller later never strands a stored height. */
export function storedPaneHeight(h: number | null): number | null {
  if (h === null || typeof h !== "number" || !Number.isFinite(h)) return null;
  return Math.max(TRACKER_PANE_MIN, Math.round(h));
}

// ---- reading it -----------------------------------------------------------------------------------

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** A project's first incomplete phase, walking its stages and their phases in order — the phase an
 * untouched project shows expanded (D12) and where its current marker sits by default (D15). Null
 * when every phase is complete, or there is none. */
export function firstIncompletePhase(project: TrackedProject): string | null {
  for (const s of project.stages) for (const p of s.phases) if (!p.isCompleted) return p.id;
  return null;
}

/** Whether `project` has been touched: its chevrons are then exactly what the user left. */
export function isTouched(view: TrackerView, projectId: string): boolean {
  return own(view.expanded, projectId);
}

/** The phases of `project` drawn expanded: a touched project's own list; an untouched one's first
 * incomplete phase, read from the project as it stands NOW (so it follows completions live), or
 * none when all are complete. */
export function expandedPhasesOf(view: TrackerView, project: TrackedProject): ReadonlySet<string> {
  return expandedPhasesFrom(touchedPhasesOf(view, project.id), project);
}

/** A touched project's own list of expanded phases — the SAME array until an edit of that project
 * (every edit shares the parts it does not change) — or undefined for an untouched one. */
export function touchedPhasesOf(view: TrackerView, projectId: string): readonly string[] | undefined {
  return isTouched(view, projectId) ? view.expanded[projectId] : undefined;
}

/** `expandedPhasesOf` from the project's own entry (`touchedPhasesOf`) — what the pane's memo'd lane
 * reads, so it re-computes only when that entry or the derived project changes (step 3.5). */
export function expandedPhasesFrom(touched: readonly string[] | undefined, project: TrackedProject): ReadonlySet<string> {
  if (touched !== undefined) return new Set(touched);
  const first = firstIncompletePhase(project);
  return new Set(first === null ? [] : [first]);
}

/** Whether `project` is folded. */
export function isFolded(view: TrackerView, projectId: string): boolean {
  return view.folded.includes(projectId);
}

/** Where `project`'s current marker sits (D15): on the phase it was dragged to while that phase is
 * still in its lane, else on its first incomplete phase; null when there is none. */
export function markerPhaseOf(view: TrackerView, project: TrackedProject): string | null {
  const dragged = own(view.present.markers, project.id) ? view.present.markers[project.id] : null;
  if (dragged !== null && project.stages.some((s) => s.phases.some((p) => p.id === dragged))) return dragged;
  return firstIncompletePhase(project);
}

// ---- writing it -----------------------------------------------------------------------------------

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Set exactly which phases of project `projectId` are expanded, marking it touched. */
export function setProjectExpanded(view: TrackerView, projectId: string, ids: readonly string[]): TrackerView {
  const next = [...new Set(ids)];
  if (isTouched(view, projectId) && sameList(view.expanded[projectId], next)) return view;
  return { ...view, expanded: Object.fromEntries([...Object.entries(view.expanded).filter(([k]) => k !== projectId), [projectId, next]]) };
}

/** Open or close one chevron of `project`. The first touch of a project starts from what it showed
 * (its default), so a click changes only the chevron clicked, and from then on the project keeps
 * exactly what the user set. */
export function setChevron(view: TrackerView, project: TrackedProject, phaseId: string, open: boolean): TrackerView {
  const shown = expandedPhasesOf(view, project);
  const next = isTouched(view, project.id) ? [...view.expanded[project.id]] : [...shown];
  const at = next.indexOf(phaseId);
  if (open && at < 0) next.push(phaseId);
  if (!open && at >= 0) next.splice(at, 1);
  return setProjectExpanded(view, project.id, next);
}

/** Flip one chevron of `project` (see `setChevron`). */
export function toggleChevron(view: TrackerView, project: TrackedProject, phaseId: string): TrackerView {
  return setChevron(view, project, phaseId, !expandedPhasesOf(view, project).has(phaseId));
}

const withMember = (list: readonly string[], id: string, member: boolean): readonly string[] => {
  const has = list.includes(id);
  if (has === member) return list;
  return member ? [...list, id] : list.filter((x) => x !== id);
};

/** Fold or unfold a project. */
export function setFolded(view: TrackerView, projectId: string, folded: boolean): TrackerView {
  const next = withMember(view.folded, projectId, folded);
  return next === view.folded ? view : { ...view, folded: next };
}

/** Store a dragged pane height (`storedPaneHeight`), or null for the default. */
export function setPaneHeight(view: TrackerView, h: number | null): TrackerView {
  const next = storedPaneHeight(h);
  return next === view.paneHeight ? view : { ...view, paneHeight: next };
}

const withPresent = (view: TrackerView, present: PresentView): TrackerView =>
  present === view.present ? view : { ...view, present };

/** Hide or show a project in Presentation Mode (PROJECTS). */
export function setPresentHidden(view: TrackerView, projectId: string, hidden: boolean): TrackerView {
  const next = withMember(view.present.hidden, projectId, hidden);
  return next === view.present.hidden ? view : withPresent(view, { ...view.present, hidden: next });
}

/** SHOW CURRENT MARKER (D15). Switching it — either way — puts every marker back to its default, so
 * off and on again is a reset. */
export function setShowMarker(view: TrackerView, on: boolean): TrackerView {
  if (view.present.showMarker === on) return view;
  return withPresent(view, { ...view.present, showMarker: on, markers: DEFAULT_PRESENT_VIEW.markers });
}

/** AUTO-COLLAPSE OTHER CHEVRONS (D16). */
export function setAutoCollapse(view: TrackerView, on: boolean): TrackerView {
  return view.present.autoCollapse === on ? view : withPresent(view, { ...view.present, autoCollapse: on });
}

/** Store where `projectId`'s marker was dropped (D15), or null to put it back to its default. */
export function setMarker(view: TrackerView, projectId: string, phaseId: string | null): TrackerView {
  const has = own(view.present.markers, projectId);
  if (phaseId === null ? !has : has && view.present.markers[projectId] === phaseId) return view;
  const rest = Object.entries(view.present.markers).filter(([k]) => k !== projectId);
  const markers = Object.fromEntries(phaseId === null ? rest : [...rest, [projectId, phaseId]]);
  return withPresent(view, { ...view.present, markers });
}

/** Drop every reference to a deleted node (D12): a deleted project's chevrons, fold, hidden tick and
 * marker; a deleted phase from every expanded list and as a marker's target. Ids that only MOVED stay
 * (a dormant project keeps its view state and has it back when it counts again). The same view when
 * nothing referred to them. */
export function pruneTrackerView(view: TrackerView, deleted: ReadonlySet<string>): TrackerView {
  if (deleted.size === 0) return view;
  const keep = (list: readonly string[]): readonly string[] => (list.some((id) => deleted.has(id)) ? list.filter((id) => !deleted.has(id)) : list);
  let expanded = view.expanded;
  if (Object.entries(view.expanded).some(([k, ids]) => deleted.has(k) || ids.some((id) => deleted.has(id)))) {
    expanded = Object.fromEntries(Object.entries(view.expanded).filter(([k]) => !deleted.has(k)).map(([k, ids]) => [k, keep(ids)]));
  }
  const folded = keep(view.folded);
  const hidden = keep(view.present.hidden);
  let markers = view.present.markers;
  if (Object.entries(markers).some(([k, v]) => deleted.has(k) || deleted.has(v))) {
    markers = Object.fromEntries(Object.entries(markers).filter(([k, v]) => !deleted.has(k) && !deleted.has(v)));
  }
  if (expanded === view.expanded && folded === view.folded && hidden === view.present.hidden && markers === view.present.markers) return view;
  const present = hidden === view.present.hidden && markers === view.present.markers ? view.present : { ...view.present, hidden, markers };
  return { ...view, expanded, folded, present };
}

// ---- the persisted copy ---------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** The strings of an array, each once, in order; anything that is not an array is empty. */
const idList = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))] : []);

/** Coerce an untrusted parsed blob — a window's persisted `tracker`, possibly hand-edited, corrupt
 * or from another build — into a safe view: every part defended on its own, so one bad part costs
 * only itself. Wrong types fall back to the default; an id that is not a string is dropped (from a
 * list, as a key's value, or a whole marker); a list keeps each id once; the height is a stored
 * height (`storedPaneHeight`) or the default. Records are rebuilt with `Object.fromEntries`, which
 * defines a `__proto__` key as a plain own property and never as the prototype. */
export function sanitizeTrackerView(raw: unknown): TrackerView {
  if (!isRecord(raw)) return DEFAULT_TRACKER_VIEW;
  const expanded = isRecord(raw.expanded)
    ? Object.fromEntries(Object.entries(raw.expanded).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, idList(v)]))
    : DEFAULT_TRACKER_VIEW.expanded;
  const p = isRecord(raw.present) ? raw.present : {};
  const present: PresentView = {
    hidden: idList(p.hidden),
    showMarker: typeof p.showMarker === "boolean" ? p.showMarker : DEFAULT_PRESENT_VIEW.showMarker,
    autoCollapse: typeof p.autoCollapse === "boolean" ? p.autoCollapse : DEFAULT_PRESENT_VIEW.autoCollapse,
    markers: isRecord(p.markers)
      ? Object.fromEntries(Object.entries(p.markers).filter((e): e is [string, string] => typeof e[1] === "string"))
      : DEFAULT_PRESENT_VIEW.markers,
  };
  return {
    expanded,
    folded: idList(raw.folded),
    paneHeight: storedPaneHeight(typeof raw.paneHeight === "number" ? raw.paneHeight : null),
    present,
  };
}
