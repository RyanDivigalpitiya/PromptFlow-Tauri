// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

// `performRowMenuAction` (controller.ts) for the ⋯ menu's Project Tracker entries (the Project
// Tracker plan's D7), the Mac's NSMenu's and the iPad's in-app menu's alike, with what reaches Tauri
// stubbed: the window's label, the invoke bridge, the store API (`setTrackerRole` recorded, or
// refusing as the store does for a node that no longer fits) and the animation modules. The mirror
// is a small stand-in tree: a project root, a stage under it, a phase and a divider in the stage.
const calls: { node: string; role: string | null }[] = [];
let refuse = false;
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: "main" }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("../lib/api", () => ({
  api: {
    setTrackerRole: vi.fn(async (node: string, role: string | null) => {
      calls.push({ node, role });
      if (refuse) throw "node p1 cannot be flagged stage: a stage must be a direct child of a project";
      return { newNode: null, expand: [], moved: false };
    }),
    setHighlighted: vi.fn(async () => ({ newNode: null, expand: [], moved: false })),
  },
}));
vi.mock("../lib/confirm", () => ({ confirmAction: vi.fn(async () => false) }));
vi.mock("./collapseAnim", () => ({ runCollapseAnim: vi.fn(), runRowsAnim: vi.fn(), endAnimNow: vi.fn(), isAnimating: () => false }));
vi.mock("./rowAnim", () => ({ markCompleting: vi.fn() }));
vi.mock("./mirror", () => {
  const recs: Record<string, { id: string; parent: string | null; kind: string; trackerRole: string | null }> = {
    p: { id: "p", parent: null, kind: "bulletPoint", trackerRole: "project" },
    s: { id: "s", parent: "p", kind: "checkbox", trackerRole: "stage" },
    p1: { id: "p1", parent: "s", kind: "promptDraft", trackerRole: null },
    d: { id: "d", parent: "s", kind: "line", trackerRole: null },
  };
  return { mirror: { get: (id: string) => recs[id], ancestors: () => [], childrenOf: () => [] } };
});

const { performRowMenuAction } = await import("./controller");
const { TRACKER_MENU_ROLES } = await import("../lib/menuModel");

beforeEach(() => {
  calls.length = 0;
  refuse = false;
});

describe("performRowMenuAction's Project Tracker entries (D7)", () => {
  it("each entry asks set_tracker_role for exactly the flag its label named — once, on the node the menu was opened for", async () => {
    for (const [action, role] of Object.entries(TRACKER_MENU_ROLES)) {
      calls.length = 0;
      await performRowMenuAction(action, "p1");
      expect(calls, action).toEqual([{ node: "p1", role }]);
    }
  });

  it("never a toggle of the node's state at the click: Make Project on a node that already is one still sets project, Make Phase on a phase still clears, Remove Phase on a node flagged notPhase still sets notPhase", async () => {
    await performRowMenuAction("make-project", "p");
    await performRowMenuAction("make-phase", "p1");
    await performRowMenuAction("remove-stage", "p");
    expect(calls).toEqual([
      { node: "p", role: "project" },
      { node: "p1", role: null },
      { node: "p", role: null },
    ]);
  });

  it("a refusal — the node changed between the open and the click — is harmless: the action resolves, nothing thrown", async () => {
    refuse = true;
    await expect(performRowMenuAction("make-stage", "p1")).resolves.toBeUndefined();
    expect(calls).toEqual([{ node: "p1", role: "stage" }]);
  });

  it("a divider asks only the removal of a project or stage flag (the one entry its menu can offer, Phase 2 review): Remove Project and Remove Stage clear it; a Make or a phase entry asks nothing", async () => {
    for (const action of Object.keys(TRACKER_MENU_ROLES)) await performRowMenuAction(action, "d");
    expect(calls).toEqual([
      { node: "d", role: null },
      { node: "d", role: null },
    ]);
    calls.length = 0;
    await performRowMenuAction("remove-stage", "d");
    await performRowMenuAction("make-stage", "d");
    await performRowMenuAction("make-phase", "d");
    await performRowMenuAction("remove-project", "d");
    await performRowMenuAction("make-project", "d");
    await performRowMenuAction("remove-phase", "d");
    expect(calls).toEqual([
      { node: "d", role: null },
      { node: "d", role: null },
    ]);
  });

  it("a node that is gone asks nothing; an action that is no tracker entry asks nothing of set_tracker_role", async () => {
    await performRowMenuAction("make-project", "missing");
    await performRowMenuAction("pin", "p1");
    await performRowMenuAction("toString", "p1");
    expect(calls).toEqual([]);
  });
});
