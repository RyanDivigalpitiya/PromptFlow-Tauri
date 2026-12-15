import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Delta, DeltaOp, NodeRec, Snapshot } from "../lib/types";
import type { TrackedProject, TrackerNode } from "../lib/tracker";

// The mirror over a stubbed store: `api.snapshot` answers the current `snapshot`, and the delta
// subscription keeps its callback so a test can hand it deltas, as the store's broadcast would.
let snapshot: Snapshot = { rev: 0, nodes: [], canUndo: false, canRedo: false };
let deliver: (d: Delta) => void = () => {
  throw new Error("the mirror never subscribed");
};
vi.mock("../lib/api", () => ({
  api: { snapshot: vi.fn(async () => snapshot) },
  onDelta: vi.fn(async (cb: (d: Delta) => void) => {
    deliver = cb;
    return () => {};
  }),
}));

const { mirror, nodeVersion, setStructureCommit, startMirror } = await import("./mirror");
const { deriveTracker } = await import("../lib/tracker");
type StructureChange = Parameters<Parameters<typeof setStructureCommit>[0]>[0];

/** A record as the qa stub's fixture trees write one: no `trackerRole` key at all. */
function rec(id: string, parent: string | null, position: number, extra: Partial<NodeRec> = {}): NodeRec {
  return {
    id,
    parent,
    position,
    text: id,
    note: "",
    kind: "bulletPoint",
    isCompleted: false,
    isHighlighted: false,
    stage: "planning",
    prefersExecuting: false,
    focusPosition: null,
    isCollapsed: false,
    boldRanges: [],
    italicRanges: [],
    underlineRanges: [],
    createdAt: 1,
    updatedAt: 1,
    structureUpdatedAt: 1,
    completedAt: null,
    ...extra,
  };
}

/** What the seam saw, one entry per structural (or kind-flip) delta. */
const seen: StructureChange[] = [];
setStructureCommit((c, publish) => {
  seen.push(c);
  publish();
});

/** Load `nodes` as a fresh snapshot (a full reload, as a rev-gap resync does). */
async function load(nodes: NodeRec[]) {
  snapshot = { rev: mirror.rev() + 10, nodes, canUndo: false, canRedo: false };
  await (mirror.isLoaded() ? mirror.resync() : startMirror());
}

/** Hand the mirror the next delta, and say how many times the structure version moved. */
function send(ops: DeltaOp[]): number {
  const v = mirror.structureVersion();
  deliver({ rev: mirror.rev() + 1, origin: "w1", ops, canUndo: true, canRedo: false });
  return mirror.structureVersion() - v;
}
const up = (node: NodeRec): DeltaOp => ({ type: "upsert", node });
const now = (id: string) => mirror.get(id)!;

/** p (a root) › s (its child) › x, y (s's children). */
beforeEach(async () => {
  await load([rec("p", null, 1024), rec("s", "p", 1024), rec("x", "s", 1024), rec("y", "s", 2048)]);
  seen.length = 0;
});

describe("the mirror: a trackerRole change is STRUCTURAL", () => {
  it("a role set, changed or cleared bumps the structure version once, and reaches the seam as a change that moves no row", () => {
    expect(send([up({ ...now("p"), trackerRole: "project" })])).toBe(1);
    expect(send([up({ ...now("s"), trackerRole: "project" })])).toBe(1);
    expect(send([up({ ...now("s"), trackerRole: "stage" })])).toBe(1);
    expect(send([up({ ...now("y"), trackerRole: "notPhase" })])).toBe(1);
    expect(send([up({ ...now("y"), trackerRole: null })])).toBe(1);
    expect(seen).toHaveLength(5);
    // Every list empty: the animation layer takes its "nothing moves" exit, as for a ⌘⇧F flip.
    for (const c of seen)
      expect([c.inserted, [...c.deleted], c.reparented, c.moved, c.completionFlips, c.kindFlips]).toStrictEqual([[], [], [], [], [], []]);
  });

  it("re-derives through it: after each bump the tracker read off the mirror is the new one", () => {
    send([up({ ...now("p"), trackerRole: "project" })]);
    expect(deriveTracker(mirror).projects).toStrictEqual([{ id: "p", stages: [] }]);
    send([up({ ...now("s"), trackerRole: "stage" })]);
    expect(deriveTracker(mirror).roles.get("y")).toStrictEqual({ role: "phase", project: "p", stage: "s", number: 2 });
    send([up({ ...now("x"), trackerRole: "notPhase" })]);
    expect(deriveTracker(mirror).roles.get("y")).toStrictEqual({ role: "phase", project: "p", stage: "s", number: 1 });
  });

  it("absent and null are the same no role: a record with no key answered by one with null (or the other way) is no change", () => {
    expect("trackerRole" in now("x")).toBe(false);
    expect(send([up({ ...now("x"), trackerRole: null })])).toBe(0);
    const { trackerRole: _dropped, ...bare } = now("x");
    void _dropped;
    expect(send([up(bare)])).toBe(0);
    expect(seen).toHaveLength(0);
  });

  it("a text-only change is still NOT structural: only the row repaints", () => {
    send([up({ ...now("x"), trackerRole: "stage" })]);
    seen.length = 0;
    const row = nodeVersion("x");
    expect(send([up({ ...now("x"), text: "typed", updatedAt: 2 })])).toBe(0);
    expect(nodeVersion("x")).toBe(row + 1);
    expect(seen).toHaveLength(0);
  });

  it("a flip into or out of a divider is structural (a stage's divider is no phase); another kind change is not, and reaches the seam as a kind flip either way", () => {
    send([up({ ...now("p"), trackerRole: "project" }), up({ ...now("s"), trackerRole: "stage" })]);
    seen.length = 0;
    expect(send([up({ ...now("x"), kind: "line" })])).toBe(1);
    expect(deriveTracker(mirror).roles.get("y")).toStrictEqual({ role: "phase", project: "p", stage: "s", number: 1 });
    expect(send([up({ ...now("x"), kind: "checkbox" })])).toBe(1);
    expect(deriveTracker(mirror).roles.get("y")).toStrictEqual({ role: "phase", project: "p", stage: "s", number: 2 });
    expect(send([up({ ...now("x"), kind: "promptDraft" })])).toBe(0);
    expect(seen.map((c) => c.kindFlips)).toStrictEqual([["x"], ["x"], ["x"]]);
  });
});

describe("the mirror is a tracker source", () => {
  const FILE = JSON.parse(
    readFileSync(join(__dirname, "../../crates/promptflow-core/fixtures/tracker_cases.json"), "utf8"),
  ) as { cases: { name: string; nodes: TrackerNode[]; expected: { projects: TrackedProject[] } }[] };

  it("every tracker_cases.json case, loaded as a snapshot, derives its expected tree through deriveTracker(mirror)", async () => {
    expect(FILE.cases.length).toBeGreaterThanOrEqual(19);
    for (const c of FILE.cases) {
      await load(c.nodes.map((n) => rec(n.id, n.parent, n.position, n)));
      const t = deriveTracker(mirror);
      expect(t.projects, c.name).toStrictEqual(c.expected.projects);
    }
  });
});
