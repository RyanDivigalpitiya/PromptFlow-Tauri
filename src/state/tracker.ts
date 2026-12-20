import { caps, widthClass } from "../lib/platform";
import { deriveTracker, type EffectiveRole, type TrackedProject, type TrackedStage, type Tracker } from "../lib/tracker";
import { trackerPaneShown } from "../lib/trackerPane";
import { mirror } from "./mirror";

/**
 * The window's Project Tracker, derived from the mirror ONCE per structure version.
 *
 * `lib/tracker.ts` says what a flag means (D3, D4, D5); this module says WHEN it is asked:
 * `currentTracker()` re-derives only when `mirror.structureVersion()` has moved since the last
 * answer, and hands back the same object otherwise. Every input of the derivation moves that
 * version — a node inserted, deleted, reparented or repositioned, a completion, a `trackerRole`
 * change, a kind flip into or out of a divider (`mirror.ts`) — while typing does not, so a text
 * keystroke derives nothing and re-renders nothing but its own row. The chips (step 2.3) read it
 * through `trackerChipOf`, the row editor's start bold (step 2.4) through `isTrackedRow`, and the
 * pane (`components/ProjectTracker.tsx`) through `currentTracker()` itself.
 *
 * A re-derivation keeps what did not change (step 3.5, `keepUnchanged`): every stage and project
 * whose numbers, phases and completions are as they were is the SAME object as before, and when
 * nothing the tracker draws changed — a plain row typed into a new line, moved, completed or pinned,
 * which all move the structure version — the answer is the previous tracker itself. So the pane's
 * memo'd lanes re-render only where the derivation actually moved.
 */
let derivedAt = -1;
let derived: Tracker | null = null;

/** The tracker for the mirror as it stands: derived once per structure version, and the same object
 * until what it derives changes (`keepUnchanged`). */
export function currentTracker(): Tracker {
  const v = mirror.structureVersion();
  if (derived === null || v !== derivedAt) {
    derived = keepUnchanged(derived, deriveTracker(mirror));
    derivedAt = v;
  }
  return derived;
}

/** `next` with every stage and project that equals its namesake in `prev` (by id: the same number,
 * the same phases in the same order with the same numbers and completions, the same stages) replaced
 * by that earlier object — and `prev` itself when every project is kept, in the same order. The
 * roles are a function of the projects (every entry names a node of the tree, with its numbers), so
 * a kept tree keeps its roles too. Pure; the pane's memos (`TrackerProject`, `TrackerStage`) rely on
 * it, so a change to one project's lane re-renders that lane alone. */
export function keepUnchanged(prev: Tracker | null, next: Tracker): Tracker {
  if (prev === null) return next;
  const before = new Map(prev.projects.map((p) => [p.id, p]));
  const projects = next.projects.map((p) => keepProject(before.get(p.id), p));
  const same = projects.length === prev.projects.length && projects.every((p, i) => p === prev.projects[i]);
  return same ? prev : { projects, roles: next.roles };
}

function keepProject(old: TrackedProject | undefined, p: TrackedProject): TrackedProject {
  const before = new Map((old?.stages ?? []).map((s) => [s.id, s]));
  const stages = p.stages.map((s) => keepStage(before.get(s.id), s));
  if (old && old.stages.length === stages.length && stages.every((s, i) => s === old.stages[i])) return old;
  return { ...p, stages };
}

function keepStage(old: TrackedStage | undefined, s: TrackedStage): TrackedStage {
  if (!old || old.number !== s.number || old.phases.length !== s.phases.length) return s;
  for (let i = 0; i < s.phases.length; i++) {
    const a = old.phases[i];
    const b = s.phases[i];
    if (a.id !== b.id || a.number !== b.number || a.isCompleted !== b.isCompleted) return s;
  }
  return old;
}

/** A chip's two looks (pt.css): PROJECT and STAGE in the tracker's blue, PHASE in grey. */
export type TrackerChipTone = "key" | "phase";

/** What an outline row's chip says (D8: the words on screen are PROJECT, STAGE and PHASE): its
 * label as written ("Project", "Stage 2", "Phase 3" — CSS upper-cases it) and its tone. */
export interface TrackerChip {
  readonly label: string;
  readonly tone: TrackerChipTone;
}

/** Interned by label, so a row's chip is the SAME object from one derivation to the next while
 * its role and number stand, and the memo'd NodeRow re-renders only when its chip changes. */
const chips = new Map<string, TrackerChip>();

/** The chip an effective role draws, or null for none (a node with no entry in the tracker's
 * `roles` — a plain node or a dormant flag — draws none). */
export function chipFor(role: EffectiveRole | undefined): TrackerChip | null {
  if (!role) return null;
  const label =
    role.role === "project" ? "Project" : role.role === "stage" ? `Stage ${role.number}` : `Phase ${role.number}`;
  let chip = chips.get(label);
  if (!chip) {
    chip = Object.freeze({ label, tone: role.role === "phase" ? "phase" : "key" });
    chips.set(label, chip);
  }
  return chip;
}

/** Whether this page draws the outliner's chips NOW: every page with the tracker's UI, and a phone page
 * while it is in the regular width class (700 px and up: the iPhone Duo unfolded and held wide; Ryan,
 * 2026-12-19) — narrower than that it has no width to spend on them. Live, from the media query the
 * layout itself reads; OutlineView renders again when the page crosses the line. */
export function trackerChipsShown(): boolean {
  return caps.projectTracker || (caps.trackerChipsWhenWide && widthClass() === "regular");
}

/** The chip node `id` draws on this page: none at all where the page draws no chips
 * (`trackerChipsShown`: the iPhone below the width line, D10 / D20 — nothing is derived there), else
 * its effective role's. The one reader for the outline's rows and the drag ghost. */
export function trackerChipOf(id: string): TrackerChip | null {
  if (!trackerChipsShown()) return null;
  return chipFor(currentTracker().roles.get(id));
}

/** Whether node `id` is a project, stage or phase — the rows D6's editor half bolds the first text
 * of (step 2.4, `lib/startBold.ts`). False for every node with no entry in the tracker's `roles` (a
 * dormant flag included), exactly as for the chips. On EVERY page, the iPhone's too: the start bold
 * is D6's data rule, not tracker UI (D20 takes the chips, the menu entries, the pane and Play off the
 * iPhone, and nothing else), and the store's half of D6 — a structural gesture's bold, a template
 * applied to an empty tracked row — already runs there, so the same empty phase must not end up bold
 * or plain by which device typed into it (Phase 2 review). The row editor asks it only on an edit
 * into an empty text or during a hold, and the derivation is the memoised one, so the iPhone derives
 * only when such an edit happens after a structure change. */
export function isTrackedRow(id: string): boolean {
  return currentTracker().roles.has(id);
}

/** D9, now: whether this window draws the pane — `trackerPaneShown` over this page's tracker UI, its width
 * class (the desktop's is always regular; an iPad's follows its width) and the memoised derivation's count of
 * counting projects. The same answer `useTrackerPaneShown` (components/ProjectTracker.tsx) renders by, read
 * outside React: Presentation Mode presents only while it holds (`state/presentation.ts`). On the iPhone it
 * derives nothing. */
export function trackerPaneShownNow(): boolean {
  return trackerPaneShown({
    tracker: caps.projectTracker,
    width: caps.projectTracker && caps.dockByWidth ? widthClass() : "regular",
    projects: caps.projectTracker ? currentTracker().projects.length : 0,
  });
}

// ---- the row a tracker gesture acted on (the Phase 3 review) --------------------------------------

/** How long a row menu's tracker entry stays the row the pane's mount keeps in view: the store's answer
 * comes back as a delta within milliseconds, so anything later is not that gesture's. */
export const ACTED_ON_MS = 2000;

let actedOn: { id: string; at: number } | null = null;

/** Note the row a row menu's tracker entry acted on (Make Project, …), so that if its answer mounts the
 * pane — the first project — the pane keeps that row in view (`components/ProjectTracker.tsx`). */
export function noteTrackerAction(id: string, now: number = performance.now()): void {
  actedOn = { id, at: now };
}

/** The row `noteTrackerAction` noted within the last `ACTED_ON_MS`, or null — taken once: the note is
 * cleared either way. */
export function takeTrackerAction(now: number = performance.now()): string | null {
  const a = actedOn;
  actedOn = null;
  return a !== null && now - a.at >= 0 && now - a.at <= ACTED_ON_MS ? a.id : null;
}

// Module-level state must never be split across HMR generations — a hot update that swapped this
// module would strand its readers on a fresh, empty cache. Decline hot updates so edits here
// trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
