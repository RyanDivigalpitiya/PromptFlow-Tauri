import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Delta, DeltaOp, NodeRec, Snapshot } from "../lib/types";
import type { EffectiveRole } from "../lib/tracker";

// The chips' memo (Project Tracker step 2.3) over the real mirror and the real derivation, with a
// stubbed store (`api.snapshot` answers `snapshot`, the delta subscription keeps its callback, as in
// mirror.test.ts), a COUNTED `deriveTracker`, and a page whose `caps.projectTracker` a test sets.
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
const page = vi.hoisted(() => {
  const width = { now: "regular" };
  return { caps: { projectTracker: true, trackerChipsWhenWide: false }, width, widthClass: () => width.now };
});
vi.mock("../lib/platform", () => page);
vi.mock("../lib/tracker", async (original) => {
  const real = await original<typeof import("../lib/tracker")>();
  return { ...real, deriveTracker: vi.fn(real.deriveTracker) };
});

const { mirror, startMirror } = await import("./mirror");
const { deriveTracker } = await import("../lib/tracker");
const { ACTED_ON_MS, chipFor, currentTracker, isTrackedRow, keepUnchanged, noteTrackerAction, takeTrackerAction, trackerChipOf } = await import("./tracker");
const derives = vi.mocked(deriveTracker);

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

async function load(nodes: NodeRec[]) {
  snapshot = { rev: mirror.rev() + 10, nodes, canUndo: false, canRedo: false };
  await (mirror.isLoaded() ? mirror.resync() : startMirror());
}
function send(ops: DeltaOp[]) {
  deliver({ rev: mirror.rev() + 1, origin: "w1", ops, canUndo: true, canRedo: false });
}
const up = (node: NodeRec): DeltaOp => ({ type: "upsert", node });
const now = (id: string) => mirror.get(id)!;
const label = (id: string) => trackerChipOf(id)?.label ?? null;

/** p, a project › s1, s2 (stages) and plain › s1's a, b (phases), a divider and n (notPhase) ›
 * s2's c; a root flagged stage (dormant) and a plain root. */
beforeEach(async () => {
  page.caps.projectTracker = true;
  page.caps.trackerChipsWhenWide = false;
  page.width.now = "regular";
  await load([
    rec("p", null, 1024, { trackerRole: "project" }),
    rec("s1", "p", 1024, { trackerRole: "stage" }),
    rec("a", "s1", 1024),
    rec("b", "s1", 2048),
    rec("line", "s1", 3072, { kind: "line" }),
    rec("n", "s1", 4096, { trackerRole: "notPhase" }),
    rec("plain", "p", 2048),
    rec("s2", "p", 3072, { trackerRole: "stage" }),
    rec("c", "s2", 1024),
    rec("dormant", null, 2048, { trackerRole: "stage" }),
    rec("root", null, 3072),
  ]);
  derives.mockClear();
});

describe("the chips' tracker is derived once per structure version (step 2.3)", () => {
  it("asked any number of times while nothing structural changes, it derives once and answers the SAME object", () => {
    const t = currentTracker();
    expect(currentTracker()).toBe(t);
    for (const id of ["p", "s1", "a", "b", "c", "root"]) trackerChipOf(id);
    expect(currentTracker()).toBe(t);
    expect(derives).toHaveBeenCalledTimes(1);
  });

  it("a text keystroke (a non-structural upsert) derives nothing: the same object, the same chips", () => {
    const t = currentTracker();
    const before = trackerChipOf("a");
    derives.mockClear();
    const v = mirror.structureVersion();
    send([up({ ...now("a"), text: "a, retyped", updatedAt: 2 })]);
    expect(mirror.structureVersion()).toBe(v);
    expect(currentTracker()).toBe(t);
    expect(trackerChipOf("a")).toBe(before);
    expect(derives).not.toHaveBeenCalled();
  });

  it("a role change, a reorder and a delete each derive once more, and the numbers follow (D4)", () => {
    currentTracker();
    derives.mockClear();
    // Make Phase on n: it becomes PHASE 3 of STAGE 1.
    send([up({ ...now("n"), trackerRole: null, structureUpdatedAt: 2 })]);
    expect(label("n")).toBe("Phase 3");
    expect(derives).toHaveBeenCalledTimes(1);
    // ⌥↑ on b: b and a trade numbers.
    send([up({ ...now("b"), position: 512, structureUpdatedAt: 3 })]);
    expect([label("b"), label("a")]).toEqual(["Phase 1", "Phase 2"]);
    // s1 deleted with its subtree: s2 closes up to STAGE 1.
    send(["s1", "a", "b", "line", "n"].map((id) => ({ type: "delete", id }) as DeltaOp));
    expect(label("s2")).toBe("Stage 1");
    expect(label("a")).toBeNull();
    expect(derives).toHaveBeenCalledTimes(3);
  });
});

describe("a re-derivation keeps what did not change (step 3.5, keepUnchanged)", () => {
  /** p (s1: a, b; s2: c) and q (t1: d), plus a plain root with a child. */
  const twoProjects = () =>
    load([
      rec("p", null, 1024, { trackerRole: "project" }),
      rec("s1", "p", 1024, { trackerRole: "stage" }),
      rec("a", "s1", 1024),
      rec("b", "s1", 2048),
      rec("s2", "p", 2048, { trackerRole: "stage" }),
      rec("c", "s2", 1024),
      rec("q", null, 2048, { trackerRole: "project" }),
      rec("t1", "q", 1024, { trackerRole: "stage" }),
      rec("d", "t1", 1024),
      rec("root", null, 3072),
      rec("leaf", "root", 1024),
    ]);
  const byId = (id: string) => currentTracker().projects.find((x) => x.id === id)!;

  it("a structural change the tracker does not read — a plain row inserted, moved, completed, pinned or deleted — derives once and answers the SAME tracker", async () => {
    await twoProjects();
    const t = currentTracker();
    derives.mockClear();
    const steps: DeltaOp[][] = [
      [up(rec("new", "root", 2048))],
      [up({ ...now("leaf"), position: 4096, structureUpdatedAt: 2 })],
      [up({ ...now("leaf"), isCompleted: true, structureUpdatedAt: 3 })],
      [up({ ...now("root"), isHighlighted: true, focusPosition: 1024, structureUpdatedAt: 4 })],
      [{ type: "delete", id: "new" }],
    ];
    for (const ops of steps) {
      const v = mirror.structureVersion();
      send(ops);
      expect(mirror.structureVersion()).toBeGreaterThan(v);
      expect(currentTracker()).toBe(t);
    }
    expect(derives).toHaveBeenCalledTimes(steps.length);
  });

  it("a change in one project keeps every other project, and in that project every other stage, as the SAME objects; the roles follow", async () => {
    await twoProjects();
    const [p0, q0] = [byId("p"), byId("q")];
    // ⌥↑ on b: s1 renumbers its phases, s2 and q are untouched.
    send([up({ ...now("b"), position: 512, structureUpdatedAt: 2 })]);
    const [p1, q1] = [byId("p"), byId("q")];
    expect(p1).not.toBe(p0);
    expect(q1).toBe(q0);
    expect(p1.stages[0]).not.toBe(p0.stages[0]);
    expect(p1.stages[1]).toBe(p0.stages[1]);
    expect(p1.stages[0].phases.map((ph) => [ph.id, ph.number])).toEqual([["b", 1], ["a", 2]]);
    expect([label("b"), label("a"), label("c"), label("d")]).toEqual(["Phase 1", "Phase 2", "Phase 1", "Phase 1"]);
    // A completion of d: a new q and t1, p kept.
    send([up({ ...now("d"), isCompleted: true, structureUpdatedAt: 3 })]);
    expect(byId("p")).toBe(p1);
    expect(byId("q")).not.toBe(q1);
    expect(byId("q").stages[0].phases[0].isCompleted).toBe(true);
    // Un-completed: a new q again, equal to the first — the tracker is a new object, p still kept.
    const t = currentTracker();
    send([up({ ...now("d"), isCompleted: false, structureUpdatedAt: 4 })]);
    expect(currentTracker()).not.toBe(t);
    expect(byId("q")).toEqual(q0);
    expect(byId("p")).toBe(p1);
  });

  it("a stage renumbered by a demotion above it, a project added, removed or moved among the roots: a new tracker, and every project left as it was is kept", async () => {
    await twoProjects();
    const [p0, q0] = [byId("p"), byId("q")];
    // Remove Stage on s1: s2 becomes STAGE 1 — a new object although its phases are as they were.
    send([up({ ...now("s1"), trackerRole: null, structureUpdatedAt: 2 })]);
    expect(byId("p").stages.map((s) => [s.id, s.number])).toEqual([["s2", 1]]);
    expect(byId("p").stages[0]).not.toBe(p0.stages[1]);
    expect(byId("q")).toBe(q0);
    // A project arriving from another device, between p and q.
    const p1 = byId("p");
    send([up(rec("r", null, 1536, { trackerRole: "project" }))]);
    expect(currentTracker().projects.map((x) => x.id)).toEqual(["p", "r", "q"]);
    expect([byId("p"), byId("q")]).toEqual([p1, q0]);
    expect(byId("p")).toBe(p1);
    expect(byId("q")).toBe(q0);
    // q moved above p: the same project objects in a new order, in a new tracker.
    const t = currentTracker();
    send([up({ ...now("q"), position: 512, structureUpdatedAt: 3 })]);
    expect(currentTracker()).not.toBe(t);
    expect(currentTracker().projects.map((x) => x.id)).toEqual(["q", "p", "r"]);
    expect(byId("q")).toBe(q0);
    // r removed.
    send([{ type: "delete", id: "r" }]);
    expect(currentTracker().projects.map((x) => x.id)).toEqual(["q", "p"]);
    expect(byId("p")).toBe(p1);
  });

  it("keepUnchanged itself: no earlier answer gives the new one; equal trees give the earlier one; an added, dropped or reordered phase is a new stage", () => {
    const stage = (id: string, number: number, phases: [string, boolean][]) => ({ id, number, phases: phases.map(([pid, done], i) => ({ id: pid, number: i + 1, isCompleted: done })) });
    const tracker = (stages: ReturnType<typeof stage>[]) => ({ projects: [{ id: "p", stages }], roles: new Map() });
    const a = tracker([stage("s", 1, [["x", false], ["y", false]])]);
    expect(keepUnchanged(null, a)).toBe(a);
    expect(keepUnchanged(a, tracker([stage("s", 1, [["x", false], ["y", false]])]))).toBe(a);
    for (const changed of [
      [stage("s", 1, [["x", false]])],
      [stage("s", 1, [["y", false], ["x", false]])],
      [stage("s", 1, [["x", true], ["y", false]])],
      [stage("s", 2, [["x", false], ["y", false]])],
      [stage("s", 1, [["x", false], ["y", false]]), stage("s2", 2, [])],
    ]) {
      const next = keepUnchanged(a, tracker(changed));
      expect(next).not.toBe(a);
      expect(next.projects[0]).not.toBe(a.projects[0]);
      expect(next.projects[0].stages.map((s) => s.phases.map((ph) => [ph.id, ph.number, ph.isCompleted]))).toEqual(changed.map((s) => s.phases.map((ph) => [ph.id, ph.number, ph.isCompleted])));
    }
  });
});

describe("trackerChipOf: the chip each row draws", () => {
  it("PROJECT on the project, STAGE n on its stages, PHASE n on their phases, restarting per stage; none on a divider, a notPhase child, a plain child, a dormant flag or a plain root", () => {
    const all = ["p", "s1", "a", "b", "line", "n", "plain", "s2", "c", "dormant", "root"].map((id) => [id, label(id)]);
    expect(Object.fromEntries(all)).toEqual({
      p: "Project",
      s1: "Stage 1",
      a: "Phase 1",
      b: "Phase 2",
      line: null,
      n: null,
      plain: null,
      s2: "Stage 2",
      c: "Phase 1",
      dormant: null,
      root: null,
    });
    expect([trackerChipOf("p")?.tone, trackerChipOf("s1")?.tone, trackerChipOf("a")?.tone]).toEqual(["key", "key", "phase"]);
  });

  it("a divider flagged project or stage counts (D3) and draws its chip", async () => {
    await load([rec("p", null, 1024, { trackerRole: "project", kind: "line" }), rec("s", "p", 1024, { trackerRole: "stage", kind: "line" })]);
    expect([label("p"), label("s")]).toEqual(["Project", "Stage 1"]);
  });

  it("on a page that draws no tracker UI (the iPhone, D10 / D20) every row gets null and nothing is derived", () => {
    page.caps.projectTracker = false;
    for (const id of ["p", "s1", "a", "c"]) expect(trackerChipOf(id)).toBeNull();
    expect(derives).not.toHaveBeenCalled();
  });

  it("on the iPhone the chips show while the page is wide (the Duo unfolded, held wide) and go the moment it is not (Ryan, 2026-12-19)", () => {
    page.caps.projectTracker = false;
    page.caps.trackerChipsWhenWide = true;
    page.width.now = "compact";
    for (const id of ["p", "s1", "a", "c"]) expect(trackerChipOf(id)).toBeNull();
    expect(derives).not.toHaveBeenCalled();
    page.width.now = "regular";
    expect(["p", "s1", "a", "plain", "dormant"].map(label)).toEqual(["Project", "Stage 1", "Phase 1", null, null]);
    page.width.now = "compact";
    expect(trackerChipOf("p")).toBeNull();
  });
});

describe("isTrackedRow: the rows whose first text starts bold (step 2.4)", () => {
  it("true on a project, a stage and a phase; false on a divider, a notPhase child, a plain child, a dormant flag, a plain root and a missing node", () => {
    const all = ["p", "s1", "a", "b", "line", "n", "plain", "s2", "c", "dormant", "root", "gone"].map((id) => [id, isTrackedRow(id)]);
    expect(Object.fromEntries(all)).toEqual({
      p: true,
      s1: true,
      a: true,
      b: true,
      line: false,
      n: false,
      plain: false,
      s2: true,
      c: true,
      dormant: false,
      root: false,
      gone: false,
    });
  });

  it("follows the structure: Make Phase on a notPhase child makes it one, Remove Stage takes the stage and its phases", () => {
    send([up({ ...now("n"), trackerRole: null, structureUpdatedAt: 2 })]);
    expect(isTrackedRow("n")).toBe(true);
    send([up({ ...now("s1"), trackerRole: null, structureUpdatedAt: 3 })]);
    expect([isTrackedRow("s1"), isTrackedRow("a"), isTrackedRow("n"), isTrackedRow("s2")]).toEqual([false, false, false, true]);
  });

  it("on a page that draws no tracker UI (the iPhone) it answers exactly as everywhere else — D6's start bold is data, not UI — from the one memoised derivation, while the chips stay off", () => {
    page.caps.projectTracker = false;
    const all = ["p", "s1", "a", "b", "line", "n", "plain", "s2", "c", "dormant", "root"].map((id) => [id, isTrackedRow(id)]);
    expect(Object.fromEntries(all)).toEqual({ p: true, s1: true, a: true, b: true, line: false, n: false, plain: false, s2: true, c: true, dormant: false, root: false });
    expect(derives).toHaveBeenCalledTimes(1);
    for (const id of ["p", "s1", "a", "c"]) expect(trackerChipOf(id)).toBeNull();
  });
});

describe("chipFor", () => {
  it("says Project, Stage n or Phase n in the words drawn (CSS upper-cases them), blue for a project or stage and grey for a phase", () => {
    const cases: [EffectiveRole, string, string][] = [
      [{ role: "project" }, "Project", "key"],
      [{ role: "stage", project: "p", number: 4 }, "Stage 4", "key"],
      [{ role: "phase", project: "p", stage: "s", number: 12 }, "Phase 12", "phase"],
    ];
    for (const [role, l, tone] of cases) expect(chipFor(role)).toEqual({ label: l, tone });
    expect(chipFor(undefined)).toBeNull();
  });

  it("interns: the same words give the SAME frozen object, whichever project or stage they come from, so a memo'd row sees no change while its chip stands", () => {
    const a = chipFor({ role: "phase", project: "p", stage: "s1", number: 2 });
    const b = chipFor({ role: "phase", project: "q", stage: "s9", number: 2 });
    expect(b).toBe(a);
    expect(Object.isFrozen(a)).toBe(true);
    expect(chipFor({ role: "stage", project: "p", number: 2 })).not.toBe(a);
  });
});

describe("the row a tracker gesture acted on (the Phase 3 review: the pane's mount keeps it in view)", () => {
  it("is taken once, within ACTED_ON_MS of the note, and never after; the newest note wins", () => {
    expect(takeTrackerAction(0)).toBeNull();
    noteTrackerAction("p", 1000);
    expect(takeTrackerAction(1000 + ACTED_ON_MS)).toBe("p");
    expect(takeTrackerAction(1000 + ACTED_ON_MS)).toBeNull();
    noteTrackerAction("p", 1000);
    expect(takeTrackerAction(1001 + ACTED_ON_MS)).toBeNull();
    // A stale note is gone even after a later take within the window would have matched it.
    expect(takeTrackerAction(1001)).toBeNull();
    noteTrackerAction("a", 5000);
    noteTrackerAction("b", 5100);
    expect(takeTrackerAction(5200)).toBe("b");
  });
});
