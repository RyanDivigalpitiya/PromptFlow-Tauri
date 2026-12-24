import { describe, expect, it } from "vitest";
import { MENU_EDGE_PX } from "./chromeFit";
import { projectsMenuAll, projectsMenuRows, projectsMenuScale, projectsPickLabel, PROJECTS_MENU_W, visibleProjectCount } from "./presentProjects";
import type { TrackedProject } from "./tracker";

// Step 5.3: PROJECTS (N VISIBLE) — its rows, its count, its words and its scale.
const project = (id: string): TrackedProject => ({ id, stages: [] });
const P = [project("a"), project("b"), project("c")];
const names = (id: string) => `name of ${id}`;

describe("projectsMenuRows", () => {
  it("lists every counting project once, in the lanes' order, each ticked while it is shown", () => {
    expect(projectsMenuRows(P, [], names)).toEqual([
      { id: "a", name: "name of a", visible: true },
      { id: "b", name: "name of b", visible: true },
      { id: "c", name: "name of c", visible: true },
    ]);
    expect(projectsMenuRows(P, ["b"], names).map((r) => [r.id, r.visible])).toEqual([
      ["a", true],
      ["b", false],
      ["c", true],
    ]);
  });

  it("draws no row for a hidden id that counts as no project now (a dormant flag's node), and keeps the hidden list's order out of it", () => {
    expect(projectsMenuRows(P, ["gone", "c", "a"], names).map((r) => [r.id, r.visible])).toEqual([
      ["a", false],
      ["b", true],
      ["c", false],
    ]);
    expect(projectsMenuRows([], ["a"], names)).toEqual([]);
  });

  it("takes each name from the caller (the node's first line), an empty one as it is", () => {
    expect(projectsMenuRows([project("a")], [], () => "")).toEqual([{ id: "a", name: "", visible: true }]);
  });
});

describe("visibleProjectCount", () => {
  it("counts the counting projects not hidden, never a hidden id that is no project", () => {
    expect(visibleProjectCount(P, [])).toBe(3);
    expect(visibleProjectCount(P, ["b"])).toBe(2);
    expect(visibleProjectCount(P, ["b", "gone", "b"])).toBe(2);
    expect(visibleProjectCount(P, ["a", "b", "c"])).toBe(0);
    expect(visibleProjectCount([], [])).toBe(0);
  });
});

describe("projectsPickLabel", () => {
  it("is the mockup's words, which CSS upper-cases", () => {
    expect(projectsPickLabel(3)).toBe("Projects (3 visible)");
    expect(projectsPickLabel(0)).toBe("Projects (0 visible)");
    expect(projectsPickLabel(12)).toBe("Projects (12 visible)");
  });
});

describe("projectsMenuAll (Ryan, 2026-12-23)", () => {
  it("is Unselect All while any project is shown, and Select All, the way back, with none", () => {
    expect(projectsMenuAll(P, [])).toEqual({ label: "Unselect All", hide: true });
    expect(projectsMenuAll(P, ["a", "c"])).toEqual({ label: "Unselect All", hide: true });
    expect(projectsMenuAll(P, ["c", "a", "b", "a dormant one"])).toEqual({ label: "Select All", hide: false });
  });
});

describe("projectsMenuScale", () => {
  it("is its trigger's em over 14 (D17: the text scale clamped to [1, 1.6]) where the window has room", () => {
    expect(projectsMenuScale(14, 1440)).toBe(1);
    expect(projectsMenuScale(20, 1440)).toBeCloseTo(20 / 14, 10);
    expect(projectsMenuScale(9, 1440)).toBe(1);
    expect(projectsMenuScale(40, 1440)).toBeCloseTo(1.6, 10);
  });

  it("is capped so the panel stays inside the window less 8 px a side", () => {
    const w = 300;
    const s = projectsMenuScale(40, w);
    expect(s).toBeCloseTo((w - 2 * MENU_EDGE_PX) / PROJECTS_MENU_W, 10);
    expect(PROJECTS_MENU_W * s).toBeLessThanOrEqual(w - 2 * MENU_EDGE_PX + 1e-9);
  });

  it("is 236 px wide at scale 1, the approved mockup's menu", () => {
    expect(PROJECTS_MENU_W).toBe(236);
  });
});
