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
  /** SHOW STAGE NUMBERS (Ryan, 2026-12-23): `STAGE 1:` in Presentation Mode, else `STAGE:`; on by default.
   * The docked tracker always numbers its stages. */
  readonly showStageNumbers: boolean;
  /** The dragged markers (D15): project id → the phase it was dropped under. A project with no entry
   * has its marker at its default (`markerPhaseOf`). */
  readonly markers: Readonly<Record<string, string>>;
}

/** One project's clicked chevrons: phase id → open (true) or shut (false). */
export type ChevronStates = Readonly<Record<string, boolean>>;

export interface TrackerView {
  /** The chevrons the user has opened or shut, PER PROJECT, by node id: project id → phase id → open.
   * A chevron with an entry shows exactly what it was left at, whatever completes; a chevron with
   * none — never clicked — is expanded exactly when it is its project's first incomplete phase, read
   * live, so the open chevron moves on to the next phase as phases complete (`expandedPhasesOf`).
   * That is the approved mockup's rule, chevron by chevron (its behaviour script:
   * `key in open ? !!open[key] : key === first`). Kept per project so a click re-renders only its
   * own lane (step 3.5); a project with no clicked chevron has no entry. */
  readonly chevrons: Readonly<Record<string, ChevronStates>>;
  /** The folded projects (their lane shut), by node id. */
  readonly folded: readonly string[];
  /** The collapsed STAGES (Ryan, 2026-12-22: the minus on a stage's line), by node id: a collapsed stage
   * draws only `STAGE 1: NAME` and its plus. Its phases keep their own state (`chevrons`) for when it opens
   * again. Only the desktop draws the button (`caps.trackerStageCollapse`), so elsewhere it is empty. */
  readonly shutStages: readonly string[];
  /** The pane's height as the user dragged it, in CSS px; null until dragged, which is the default:
   * the mockup's 338 px (`TRACKER_PANE_DEFAULT` in `lib/trackerPane.ts`). Either way it is drawn
   * clamped against the window (`trackerRowSize`). 0 is the pane dragged shut (step 8.1): hidden,
   * only its divider drawn, kept so across a relaunch like any height. */
  readonly paneHeight: number | null;
  readonly present: PresentView;
}

export const DEFAULT_PRESENT_VIEW: PresentView = Object.freeze({
  hidden: Object.freeze([]) as readonly string[],
  showMarker: true,
  autoCollapse: false,
  showStageNumbers: true,
  markers: Object.freeze({}) as Readonly<Record<string, string>>,
});

export const DEFAULT_TRACKER_VIEW: TrackerView = Object.freeze({
  chevrons: Object.freeze({}) as Readonly<Record<string, ChevronStates>>,
  folded: Object.freeze([]) as readonly string[],
  shutStages: Object.freeze([]) as readonly string[],
  paneHeight: null,
  present: DEFAULT_PRESENT_VIEW,
});

// ---- the pane's height as stored ---------------------------------------------------------------

/** A dragged height as stored: whole px, never below the pane's open floor (`TRACKER_PANE_MIN`) — but
 * 0 (or less) is the pane dragged shut (step 8.1) and stays 0; anything that is not a finite number is
 * the default (null). The window's own clamp is applied where it is drawn (`trackerRowSize`), so a
 * window made smaller later never strands a stored height. */
export function storedPaneHeight(h: number | null): number | null {
  if (h === null || typeof h !== "number" || !Number.isFinite(h)) return null;
  if (h <= 0) return 0; // the pane dragged shut (hidden), step 8.1
  return Math.max(TRACKER_PANE_MIN, Math.round(h));
}

// ---- reading it -----------------------------------------------------------------------------------

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** A project's first incomplete phase, walking its stages and their phases in order — the phase
 * shown expanded until its chevron is clicked (D12) and where the current marker sits by default
 * (D15). Null when every phase is complete, or there is none. */
export function firstIncompletePhase(project: TrackedProject): string | null {
  for (const s of project.stages) for (const p of s.phases) if (!p.isCompleted) return p.id;
  return null;
}

/** A project's own clicked chevrons — the SAME object until an edit of that project (every edit
 * shares the parts it does not change) — or undefined when none of its chevrons has been clicked. */
export function chevronStatesOf(view: TrackerView, projectId: string): ChevronStates | undefined {
  return own(view.chevrons, projectId) ? view.chevrons[projectId] : undefined;
}

/** Whether the chevron of `phaseId` in `projectId` has been clicked: it then shows what it was left
 * at, and no longer follows the first incomplete phase. */
export function isChevronTouched(view: TrackerView, projectId: string, phaseId: string): boolean {
  const states = chevronStatesOf(view, projectId);
  return states !== undefined && own(states, phaseId);
}

/** The phases of `project` drawn expanded: each clicked chevron as it was left, and each other one
 * expanded exactly when it is the first incomplete phase of the project as it stands NOW (so the
 * open chevron follows completions live, chevron by chevron). */
export function expandedPhasesOf(view: TrackerView, project: TrackedProject): ReadonlySet<string> {
  return expandedPhasesFrom(chevronStatesOf(view, project.id), project);
}

/** `expandedPhasesOf` from the project's own clicked chevrons (`chevronStatesOf`) — what the pane's
 * memo'd lane reads, so it re-computes only when that entry or the derived project changes (step
 * 3.5). */
export function expandedPhasesFrom(states: ChevronStates | undefined, project: TrackedProject): ReadonlySet<string> {
  const first = firstIncompletePhase(project);
  const out = new Set<string>();
  for (const s of project.stages) {
    for (const p of s.phases) {
      const open = states !== undefined && own(states, p.id) ? states[p.id] : p.id === first;
      if (open) out.add(p.id);
    }
  }
  return out;
}

/** Whether `project` is folded. */
export function isFolded(view: TrackerView, projectId: string): boolean {
  return view.folded.includes(projectId);
}

/** Whether stage `stageId` is collapsed. */
export function isStageShut(view: TrackerView, stageId: string): boolean {
  return view.shutStages.includes(stageId);
}

/** `project`'s own collapsed stages, as one string of their ids — equal (by value) until one of ITS stages
 * collapses or opens, so a memo'd lane is not re-rendered by another project's (step 3.5's grain). */
export function shutStageKey(view: TrackerView, project: TrackedProject): string {
  return project.stages.filter((s) => isStageShut(view, s.id)).map((s) => s.id).join(" ");
}

/** Where `project`'s current marker sits (D15): on the phase it was dragged to while that phase is
 * still in its lane, else on its first incomplete phase; null when there is none. */
export function markerPhaseOf(view: TrackerView, project: TrackedProject): string | null {
  const dragged = own(view.present.markers, project.id) ? view.present.markers[project.id] : null;
  if (dragged !== null && project.stages.some((s) => s.phases.some((p) => p.id === dragged))) return dragged;
  return firstIncompletePhase(project);
}

// ---- writing it -----------------------------------------------------------------------------------

/** Set exactly which of project `projectId`'s chevrons are clicked open or shut, replacing its whole
 * entry (an empty one leaves the project with none, every chevron on its default). The same view when
 * the entry would not change. Presentation Mode's AUTO-COLLAPSE (D16, Phase 5) writes through it. */
export function setProjectChevrons(view: TrackerView, projectId: string, states: ChevronStates): TrackerView {
  const next = Object.entries(states).filter((e): e is [string, boolean] => typeof e[1] === "boolean");
  const cur = chevronStatesOf(view, projectId);
  const curEntries = cur === undefined ? [] : Object.entries(cur);
  if (curEntries.length === next.length && next.every(([k, v]) => cur !== undefined && own(cur, k) && cur[k] === v)) return view;
  const rest = Object.entries(view.chevrons).filter(([k]) => k !== projectId);
  // Rebuilt with `Object.fromEntries`, which defines every key as a plain own property — a
  // `__proto__` id included — and never sets a prototype.
  return { ...view, chevrons: Object.fromEntries(next.length === 0 ? rest : [...rest, [projectId, Object.fromEntries(next)]]) };
}

/** Open or close one chevron of project `projectId` — the one clicked, and only it: its entry is
 * written, every other chevron keeps its own (a clicked one as it was left, the rest on the default). */
export function setChevron(view: TrackerView, projectId: string, phaseId: string, open: boolean): TrackerView {
  const states = chevronStatesOf(view, projectId);
  if (states !== undefined && own(states, phaseId) && states[phaseId] === open) return view;
  const entries = Object.entries(states ?? {});
  const at = entries.findIndex(([k]) => k === phaseId);
  if (at >= 0) entries[at] = [phaseId, open];
  else entries.push([phaseId, open]);
  const rest = Object.entries(view.chevrons);
  const pos = rest.findIndex(([k]) => k === projectId);
  const nextStates = Object.fromEntries(entries);
  if (pos >= 0) rest[pos] = [projectId, nextStates];
  else rest.push([projectId, nextStates]);
  return { ...view, chevrons: Object.fromEntries(rest) };
}

/**
 * AUTO-COLLAPSE OTHER CHEVRONS (D16) at an expand: phase `phaseId` of project `projectId` opened, and every
 * other chevron of every project Presentation Mode shows shut — across every visible project, as the approved
 * mockup's behaviour script does with `auto` on (Presentation.dc.html `toggle`: every chevron written shut, the
 * clicked one open), so a chevron this shut stays shut when the phase before it completes. A project PROJECTS has
 * hidden (`present.hidden`) is left exactly as it was; a folded one is visible, and its chevrons shut with the
 * rest. Each project's entry keeps whatever it holds for a phase no longer in its lane (a phase moved out keeps
 * its state, as the prune keeps a moved id's), and is rebuilt only where it changes (`setProjectChevrons`), so a
 * lane that was already so re-renders nothing. The same view when nothing changes. Only the expand is the
 * switch's: a collapse with it on closes just its own chevron (`setChevron`).
 */
export function expandAlone(view: TrackerView, projects: readonly TrackedProject[], projectId: string, phaseId: string): TrackerView {
  let next = view;
  let clicked = false;
  for (const p of projects) {
    if (p.id !== projectId && view.present.hidden.includes(p.id)) continue;
    const cur = chevronStatesOf(view, p.id);
    // A Map, so an id is only ever a key (never a property set on a record).
    const states = new Map<string, boolean>(cur === undefined ? [] : Object.entries(cur));
    for (const s of p.stages) for (const ph of s.phases) states.set(ph.id, false);
    if (p.id === projectId) {
      states.set(phaseId, true);
      clicked = true;
    }
    next = setProjectChevrons(next, p.id, Object.fromEntries(states));
  }
  // A project the derivation no longer holds (gone between the render and the click): its chevron alone.
  return clicked ? next : setChevron(next, projectId, phaseId, true);
}

/** Flip one chevron of `project` (see `setChevron`). */
export function toggleChevron(view: TrackerView, project: TrackedProject, phaseId: string): TrackerView {
  return setChevron(view, project.id, phaseId, !expandedPhasesOf(view, project).has(phaseId));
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

/** Collapse or expand a stage. */
export function setStageShut(view: TrackerView, stageId: string, shut: boolean): TrackerView {
  const next = withMember(view.shutStages, stageId, shut);
  return next === view.shutStages ? view : { ...view, shutStages: next };
}

/** Collapse every stage and every phase chevron of `project` (Ryan, 2026-12-23: the button in its title row;
 * there is no expand all). Its fold is its own, and so is every other project. The same view when all of it
 * is collapsed already. */
export function collapseProject(view: TrackerView, project: TrackedProject): TrackerView {
  const states = new Map<string, boolean>(Object.entries(chevronStatesOf(view, project.id) ?? {}));
  for (const s of project.stages) for (const ph of s.phases) states.set(ph.id, false);
  const shut = setProjectChevrons(view, project.id, Object.fromEntries(states));
  return project.stages.reduce((v, s) => setStageShut(v, s.id, true), shut);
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

/** Hide or show every one of `projectIds` (PROJECTS' Unselect All). A hidden id that is none of them — a
 * dormant project's — is left as it is. */
export function setAllPresentHidden(view: TrackerView, projectIds: readonly string[], hidden: boolean): TrackerView {
  return projectIds.reduce((v, id) => setPresentHidden(v, id, hidden), view);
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

/** SHOW STAGE NUMBERS. */
export function setShowStageNumbers(view: TrackerView, on: boolean): TrackerView {
  return view.present.showStageNumbers === on ? view : withPresent(view, { ...view.present, showStageNumbers: on });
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
 * marker; a deleted stage's collapse; a deleted phase's chevron from every project and as a marker's target (a project left with
 * no clicked chevron has no entry). Ids that only MOVED stay (a dormant project keeps its view state
 * and has it back when it counts again). The same view when nothing referred to them. */
export function pruneTrackerView(view: TrackerView, deleted: ReadonlySet<string>): TrackerView {
  if (deleted.size === 0) return view;
  const keep = (list: readonly string[]): readonly string[] => (list.some((id) => deleted.has(id)) ? list.filter((id) => !deleted.has(id)) : list);
  let chevrons = view.chevrons;
  if (Object.entries(chevrons).some(([k, st]) => deleted.has(k) || Object.keys(st).some((id) => deleted.has(id)))) {
    const kept: [string, ChevronStates][] = [];
    for (const [k, st] of Object.entries(chevrons)) {
      if (deleted.has(k)) continue;
      const left = Object.keys(st).some((id) => deleted.has(id)) ? Object.fromEntries(Object.entries(st).filter(([id]) => !deleted.has(id))) : st;
      if (Object.keys(left).length > 0) kept.push([k, left]);
    }
    chevrons = Object.fromEntries(kept);
  }
  const folded = keep(view.folded);
  const shutStages = keep(view.shutStages);
  const hidden = keep(view.present.hidden);
  let markers = view.present.markers;
  if (Object.entries(markers).some(([k, v]) => deleted.has(k) || deleted.has(v))) {
    markers = Object.fromEntries(Object.entries(markers).filter(([k, v]) => !deleted.has(k) && !deleted.has(v)));
  }
  if (chevrons === view.chevrons && folded === view.folded && shutStages === view.shutStages && hidden === view.present.hidden && markers === view.present.markers) return view;
  const present = hidden === view.present.hidden && markers === view.present.markers ? view.present : { ...view.present, hidden, markers };
  return { ...view, chevrons, folded, shutStages, present };
}

// ---- the persisted copy ---------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** The strings of an array, each once, in order; anything that is not an array is empty. */
const idList = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))] : []);

/** Coerce an untrusted parsed blob — a window's persisted `tracker`, possibly hand-edited, corrupt
 * or from another build — into a safe view: every part defended on its own, so one bad part costs
 * only itself. Wrong types fall back to the default; an id that is not a string is dropped (from a
 * list, as a key's value, or a whole marker); a chevron's state that is not a boolean is dropped, and
 * a project left with none with it; a list keeps each id once; the height is a stored height
 * (`storedPaneHeight`) or the default. Records are rebuilt with `Object.fromEntries`, which defines a
 * `__proto__` key as a plain own property and never as the prototype. A blob from before the Phase 3
 * review kept per-project LISTS under `expanded`, a key read no more: its chevrons start on their
 * defaults. */
export function sanitizeTrackerView(raw: unknown): TrackerView {
  if (!isRecord(raw)) return DEFAULT_TRACKER_VIEW;
  const chevrons = isRecord(raw.chevrons)
    ? Object.fromEntries(
        Object.entries(raw.chevrons)
          .filter((e): e is [string, Record<string, unknown>] => isRecord(e[1]))
          .map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter((e): e is [string, boolean] => typeof e[1] === "boolean"))] as [string, ChevronStates])
          .filter(([, st]) => Object.keys(st).length > 0),
      )
    : DEFAULT_TRACKER_VIEW.chevrons;
  const p = isRecord(raw.present) ? raw.present : {};
  const present: PresentView = {
    hidden: idList(p.hidden),
    showMarker: typeof p.showMarker === "boolean" ? p.showMarker : DEFAULT_PRESENT_VIEW.showMarker,
    autoCollapse: typeof p.autoCollapse === "boolean" ? p.autoCollapse : DEFAULT_PRESENT_VIEW.autoCollapse,
    showStageNumbers: typeof p.showStageNumbers === "boolean" ? p.showStageNumbers : DEFAULT_PRESENT_VIEW.showStageNumbers,
    markers: isRecord(p.markers)
      ? Object.fromEntries(Object.entries(p.markers).filter((e): e is [string, string] => typeof e[1] === "string"))
      : DEFAULT_PRESENT_VIEW.markers,
  };
  return {
    chevrons,
    folded: idList(raw.folded),
    shutStages: idList(raw.shutStages),
    paneHeight: storedPaneHeight(typeof raw.paneHeight === "number" ? raw.paneHeight : null),
    present,
  };
}
