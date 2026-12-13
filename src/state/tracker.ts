import { caps } from "../lib/platform";
import { deriveTracker, type EffectiveRole, type Tracker } from "../lib/tracker";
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
 * through `trackerChipOf`, the row editor's start bold (step 2.4) through `isTrackedRow`; the pane
 * (Phase 3) will read `currentTracker()` itself.
 */
let derivedAt = -1;
let derived: Tracker | null = null;

/** The tracker for the mirror as it stands: the same object until the structure version moves. */
export function currentTracker(): Tracker {
  const v = mirror.structureVersion();
  if (derived === null || v !== derivedAt) {
    derived = deriveTracker(mirror);
    derivedAt = v;
  }
  return derived;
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

/** The chip node `id` draws on this page: none at all where the page draws no tracker UI (the
 * iPhone, D10 / D20: `caps.projectTracker` is false there, and nothing is derived), else its
 * effective role's. The one reader for the outline's rows and the drag ghost. */
export function trackerChipOf(id: string): TrackerChip | null {
  if (!caps.projectTracker) return null;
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

// Module-level state must never be split across HMR generations — a hot update that swapped this
// module would strand its readers on a fresh, empty cache. Decline hot updates so edits here
// trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
