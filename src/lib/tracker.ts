import { compareSiblings, type NodeKind, type TrackerRole } from "./types";

/**
 * The Project Tracker's derivation (decisions D3, D4 and D5 of the Project Tracker plan): from
 * a node set, the projects → stages → phases that COUNT, with their numbers, and each node's
 * EFFECTIVE role. One pure function, `deriveTracker`, says all of it.
 *
 * The exact twin of `tracker::derive` in promptflow-core (`crates/promptflow-core/src/
 * tracker.rs`): same rules, same sibling order, same outputs. Both are pinned to one
 * language-neutral table, `crates/promptflow-core/fixtures/tracker_cases.json` — the Rust
 * table test and `tracker.test.ts` assert every case, tree and roles — so change both or
 * neither, and the fixture first.
 *
 * THE RULES (D3), read off a node's own flag (`trackerRole`), its kind and its place, never
 * enforced on a write:
 *   • a PROJECT is a ROOT node (`parent` null) flagged `project`;
 *   • a STAGE is a direct child of a project, flagged `stage`;
 *   • a PHASE is a direct child of a stage whose kind is not a divider (`line`) and whose flag
 *     is not `notPhase` — whatever other flag it carries: a `project` or `stage` flag on a
 *     stage's child is dormant there, and the node is a phase;
 *   • nothing else is anything. A phase's children are nothing, flagged or not.
 * A flag where its rule does not hold is DORMANT: it stays on the node, counts for nothing,
 * and counts again if the node moves back. Only a phase is limited by kind, so a divider
 * flagged `project` or `stage` counts.
 *
 * NUMBERING (D4): STAGE n is the stage's place among its project's stages, top to bottom;
 * PHASE n restarts at 1 in every stage; a child that is not a stage (or not a phase) takes no
 * number, so a demotion, a delete or a move closes the numbers up. Projects come in root
 * order, unnumbered. "Top to bottom" is `compareSiblings` (position, then id), and this sorts
 * every list it reads itself, so a source may hand them over in any order.
 *
 * COMPLETION (D5) is each phase's own `isCompleted`, carried as it is: nothing here hides a
 * completed node (the tracker ignores Hide Completed), and completion never changes a role or
 * a number.
 *
 * COST: it reads the roots list, each project's children and each stage's children — never
 * deeper, never a phase's subtree, never a plain root's: O(roots + the projects' and stages'
 * child lists), however many nodes sit below them. Callers re-derive on every structure bump
 * of the mirror (the chips, the pane), which is why that bound matters.
 */

/** What the derivation reads off a node — a `NodeRec` is one, and so is a fixture node. */
export interface TrackerNode {
  id: string;
  parent: string | null;
  position: number;
  kind: NodeKind;
  isCompleted: boolean;
  /** Absent reads as no role, as null does (the qa stub's records carry no key). */
  trackerRole?: TrackerRole | null;
}

/** What the derivation reads from: a node's record and a parent's child ids. The window's
 * `mirror` (`state/mirror.ts`) is one as it stands — `deriveTracker(mirror)` — and
 * `nodeSet` makes one from a list of records. */
export interface TrackerSource {
  /** The node's record, if it exists. */
  get(id: string): TrackerNode | undefined;
  /** The ids of exactly the nodes whose record names `parent` — the roots for null — in ANY
   * order: `deriveTracker` sorts them itself. */
  childrenOf(parent: string | null): readonly string[];
}

/** What a node IS in the tracker, as derived; a node that is none of the three — one with a
 * dormant flag included — has no entry. Spelled as the fixture's role entries are. */
export type EffectiveRole =
  | { role: "project" }
  /** STAGE `number` of `project`. */
  | { role: "stage"; project: string; number: number }
  /** PHASE `number` of `stage`, in `project`. */
  | { role: "phase"; project: string; stage: string; number: number };

/** A phase, numbered from 1 within its stage, and its own completion (D5). */
export interface TrackedPhase {
  id: string;
  number: number;
  isCompleted: boolean;
}

/** A stage, numbered from 1 within its project, with its phases in order. */
export interface TrackedStage {
  id: string;
  number: number;
  phases: TrackedPhase[];
}

/** A project, with its stages in order. */
export interface TrackedProject {
  id: string;
  stages: TrackedStage[];
}

/** `deriveTracker`'s answer: the tree, and every tracked node's effective role. */
export interface Tracker {
  /** The counting projects, in root order. Empty when none counts (D9: the pane is drawn only
   * while one does). */
  projects: TrackedProject[];
  /** Every project, stage and phase by id. A node absent here is nothing, dormant flags
   * included. */
  roles: ReadonlyMap<string, EffectiveRole>;
}

/** THE derivation (D3, D4, D5); the module comment states its rules and its cost. */
export function deriveTracker(src: TrackerSource): Tracker {
  const projects: TrackedProject[] = [];
  const roles = new Map<string, EffectiveRole>();
  for (const p of ordered(src, null)) {
    if (p.trackerRole !== "project") continue;
    roles.set(p.id, { role: "project" });
    const stages: TrackedStage[] = [];
    for (const s of ordered(src, p.id)) {
      if (s.trackerRole !== "stage") continue;
      const number = stages.length + 1;
      roles.set(s.id, { role: "stage", project: p.id, number });
      const phases: TrackedPhase[] = [];
      for (const ph of ordered(src, s.id)) {
        if (ph.kind === "line" || ph.trackerRole === "notPhase") continue;
        const n = phases.length + 1;
        roles.set(ph.id, { role: "phase", project: p.id, stage: s.id, number: n });
        phases.push({ id: ph.id, number: n, isCompleted: ph.isCompleted });
      }
      stages.push({ id: s.id, number, phases });
    }
    projects.push({ id: p.id, stages });
  }
  return { projects, roles };
}

/** `parent`'s children in sibling order (a listed id with no record is skipped). */
function ordered(src: TrackerSource, parent: string | null): TrackerNode[] {
  const out: TrackerNode[] = [];
  for (const id of src.childrenOf(parent)) {
    const n = src.get(id);
    if (n) out.push(n);
  }
  return out.sort(compareSiblings);
}

/** A plain source over a list of records, with a child index — the twin of `NodeSet`: for
 * the fixture, tests and any caller that has records but no mirror. A later record with the
 * same id replaces an earlier one. */
export function nodeSet(recs: Iterable<TrackerNode>): TrackerSource {
  const nodes = new Map<string, TrackerNode>();
  for (const r of recs) nodes.set(r.id, r);
  const children = new Map<string | null, string[]>();
  for (const r of nodes.values()) {
    const list = children.get(r.parent);
    if (list) list.push(r.id);
    else children.set(r.parent, [r.id]);
  }
  return {
    get: (id) => nodes.get(id),
    childrenOf: (parent) => children.get(parent) ?? [],
  };
}
