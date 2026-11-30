// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

// `revealNode` (controller.ts) over the real window state, with what reaches Tauri stubbed: the
// window's label, the invoke bridge, the store API and the animation modules. The mirror is a small
// stand-in tree: r1 › a › b (the node to reveal, b, two levels down), and a sibling root r2.
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: "main" }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("../lib/api", () => ({ api: {} }));
vi.mock("../lib/confirm", () => ({ confirmAction: vi.fn(async () => false) }));
vi.mock("./collapseAnim", () => ({ runCollapseAnim: vi.fn(), runRowsAnim: vi.fn(), endAnimNow: vi.fn(), isAnimating: () => false }));
vi.mock("./rowAnim", () => ({ markCompleting: vi.fn() }));
vi.mock("./mirror", () => {
  const recs: Record<string, { id: string; parent: string | null; isCompleted: boolean }> = {
    r1: { id: "r1", parent: null, isCompleted: false },
    a: { id: "a", parent: "r1", isCompleted: false },
    b: { id: "b", parent: "a", isCompleted: false },
    r2: { id: "r2", parent: null, isCompleted: false },
  };
  const ancestors = (id: string) => {
    const out: string[] = [];
    for (let p = recs[id]?.parent ?? null; p; p = recs[p]?.parent ?? null) out.push(p);
    return out;
  };
  return { mirror: { get: (id: string) => recs[id], ancestors, childrenOf: () => [] } };
});

const { revealNode } = await import("./controller");
const { useWindowState } = await import("./windowState");

beforeEach(() => {
  useWindowState.setState({ collapsed: new Set(["r1", "a"]), drill: "r2", back: [], forward: [], focusId: null, focusEpoch: 0, revealId: null, revealEpoch: 0, hideCompleted: false });
});

/** The phone drawer's member tap (design-p13 D13.25 (d)): the reveal without the focus. */
describe("revealNode", () => {
  it("{focus: false}: goes Home from an unrelated drill, expands the ancestors, leaves the focus alone and asks for a focus-free reveal (the epoch bumped)", () => {
    revealNode("b", { focus: false });
    const s = useWindowState.getState();
    expect(s.drill).toBeNull();
    expect(s.collapsed.has("r1") || s.collapsed.has("a")).toBe(false);
    expect(s.focusId).toBeNull();
    expect(s.focusEpoch).toBe(0);
    expect(s.revealId).toBe("b");
    expect(s.revealEpoch).toBe(1);
    revealNode("b", { focus: false });
    expect(useWindowState.getState().revealEpoch).toBe(2);
  });

  it("with no options it still focuses (every caller but the phone drawer): focusId the node, the epoch bumped, no reveal asked", () => {
    revealNode("b");
    const s = useWindowState.getState();
    expect(s.drill).toBeNull();
    expect(s.collapsed.has("r1") || s.collapsed.has("a")).toBe(false);
    expect(s.focusId).toBe("b");
    expect(s.focusEpoch).toBe(1);
    expect(s.revealId).toBeNull();
    expect(s.revealEpoch).toBe(0);
  });

  it("revealRow(null) clears the ask and keeps the epoch", () => {
    revealNode("b", { focus: false });
    useWindowState.getState().revealRow(null);
    expect(useWindowState.getState().revealId).toBeNull();
    expect(useWindowState.getState().revealEpoch).toBe(1);
  });
});
