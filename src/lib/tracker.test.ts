import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deriveTracker, nodeSet, type TrackedProject, type TrackerNode, type TrackerSource } from "./tracker";

/** `crates/promptflow-core/fixtures/tracker_cases.json` — the table `tracker::derive` in
 * promptflow-core answers in `fixtures.rs`'s `tracker_cases_match`. The two derivations meet
 * here and nowhere else, so every case is asserted exactly as the Rust table test does: the
 * whole tree, and a role entry for EVERY input node, in input order (null for a node that is
 * none of the three, so a twin that assigns too much fails too). */
interface RoleEntry {
  id: string;
  role: "project" | "stage" | "phase" | null;
  project?: string;
  stage?: string;
  number?: number;
}
interface TrackerCase {
  name: string;
  nodes: TrackerNode[];
  expected: { projects: TrackedProject[]; roles: RoleEntry[] };
}
const FILE = JSON.parse(
  readFileSync(join(__dirname, "../../crates/promptflow-core/fixtures/tracker_cases.json"), "utf8"),
) as { version: number; cases: TrackerCase[] };

/** One case through the twin: the tree, and each input node's role spelled as the fixture's
 * entries are (`fixtures.rs`'s `TrackerRoleEntry`). */
function run(nodes: readonly TrackerNode[]): TrackerCase["expected"] {
  const t = deriveTracker(nodeSet(nodes));
  return {
    projects: t.projects,
    roles: nodes.map((n) => ({ id: n.id, ...(t.roles.get(n.id) ?? { role: null }) })),
  };
}

describe("tracker_cases.json — the table the Rust derivation answers too", () => {
  it("is the Rust table: version 1, its 19 cases or more, unique names, the cases its own checks find by prefix", () => {
    expect(FILE.version).toBe(1);
    expect(FILE.cases.length).toBeGreaterThanOrEqual(19);
    const names = FILE.cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    // `the_checks_can_actually_fail` (fixtures.rs) and the tracker.rs unit tests find these.
    for (const prefix of ["dividers among phases", "sibling order: position first", "dormant:", "restored:"])
      expect(names.some((n) => n.startsWith(prefix)), prefix).toBe(true);
  });

  for (const c of FILE.cases) {
    it(c.name, () => {
      // A node listed twice would make the per-node roles ambiguous (the Rust runner refuses it).
      expect(new Set(c.nodes.map((n) => n.id)).size).toBe(c.nodes.length);
      const got = run(c.nodes);
      expect(got.projects).toStrictEqual(c.expected.projects);
      expect(got.roles).toStrictEqual(c.expected.roles);
    });
  }
});

describe("deriveTracker beyond the table", () => {
  it("reads a null role as no role, exactly as an absent key (the store sends null, the qa stub no key)", () => {
    for (const c of FILE.cases) {
      const nulled = c.nodes.map((n) => ({ ...n, trackerRole: n.trackerRole ?? null }));
      expect(run(nulled), c.name).toStrictEqual(c.expected);
    }
  });

  it("finds the order itself: every case answers the same with its nodes listed in reverse", () => {
    for (const c of FILE.cases) {
      const reversed = run([...c.nodes].reverse());
      expect(reversed.projects, c.name).toStrictEqual(c.expected.projects);
      expect(reversed.roles, c.name).toStrictEqual([...c.expected.roles].reverse());
    }
  });

  /** A source that records what the derivation asked it for. */
  function spy(nodes: TrackerNode[]) {
    const set = nodeSet(nodes);
    const read = new Set<string>();
    const lists = new Set<string | null>();
    const src: TrackerSource = {
      get: (id) => (read.add(id), set.get(id)),
      childrenOf: (parent) => (lists.add(parent), set.childrenOf(parent)),
    };
    return { src, read, lists };
  }

  const u = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  const node = (id: number, parent: number | null, position: number, extra: Partial<TrackerNode> = {}): TrackerNode => ({
    id: u(id),
    parent: parent === null ? null : u(parent),
    position,
    kind: "bulletPoint",
    isCompleted: false,
    ...extra,
  });

  /** The cost bound, as `tracker.rs` pins it over the same outline: the roots, each project's
   * children and each stage's children, and nothing else — not a plain root's subtree (here
   * 2,000 nodes, a stage flag on every other one), not a phase's children, not what sits under
   * a project's plain child. */
  it("reads only the roots, the projects' children and the stages' children", () => {
    const P = 0x100, S1 = 0x110, S2 = 0x120;
    const nodes = [
      node(P, null, 0, { trackerRole: "project" }),
      node(S1, P, 1024, { trackerRole: "stage" }),
      node(0x111, S1, 1024),
      node(0x112, S1, 2048),
      node(S2, P, 2048, { trackerRole: "stage" }),
      node(0x121, S2, 1024),
      node(0x130, P, 3072),
      node(0x131, 0x130, 1024),
      node(0x132, 0x130, 2048, { kind: "line" }),
      node(0x133, 0x130, 3072, { trackerRole: "notPhase" }),
      node(0x200, null, 1024),
      node(0x1110, 0x111, 0),
    ];
    for (let i = 0; i < 1000; i++) {
      nodes.push(node(0x10000 + i, 0x200, i));
      nodes.push(node(0x20000 + i, 0x10000 + i, 0, { trackerRole: "stage" }));
    }
    const { src, read, lists } = spy(nodes);
    const t = deriveTracker(src);
    expect(t.projects.map((p) => p.stages.map((s) => s.phases.length))).toStrictEqual([[2, 1]]);
    expect(lists).toStrictEqual(new Set([null, u(P), u(S1), u(S2)]));
    expect(read).toStrictEqual(new Set([P, 0x200, S1, S2, 0x130, 0x111, 0x112, 0x121].map(u)));
  });
});
