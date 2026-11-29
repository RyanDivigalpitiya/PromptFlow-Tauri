// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";

// A small tree (three sibling bullets under a root) for the selection's resolve, and a window state
// with only what the mode reads: the real windowState module reads the Tauri window at load.
vi.mock("./mirror", () => {
  const parents: Record<string, string | null> = { r: null, a: "r", b: "r", c: "r" };
  return {
    mirror: {
      get: (id: string) => (id in parents ? { id, parent: parents[id] } : undefined),
      ancestors: (id: string) => {
        const out: string[] = [];
        for (let p = parents[id]; p; p = parents[p]) out.push(p);
        return out;
      },
      childrenOf: (p: string | null) => Object.keys(parents).filter((k) => parents[k] === p),
      descendants: (id: string) => [id],
    },
  };
});
const order: string[] = [];
vi.mock("./windowState", () => ({
  useWindowState: create<{ focusId: string | null; clearFocus(): void; focusNode(id: string): void }>((set) => ({
    focusId: null,
    clearFocus() {
      order.push("clearFocus");
      set({ focusId: null });
    },
    focusNode(id) {
      set({ focusId: id });
    },
  })),
}));

const { useSelection } = await import("./selection");
const { useWindowState } = await import("./windowState");
const { beginTouchSelection, endTouchSelection, installTouchSelection, useTouchSelect } = await import("./touchSelect");

beforeEach(() => {
  order.length = 0;
  useSelection.getState().clear();
  useTouchSelect.setState({ live: false });
  useWindowState.setState({ focusId: null });
});

describe("beginTouchSelection (design-p12 §4.5, D12.9)", () => {
  it("blurs the focused editor and clears focus BEFORE it starts the one-row range, then the mode is live", () => {
    const ed = document.createElement("div");
    ed.contentEditable = "true";
    ed.tabIndex = 0;
    document.body.appendChild(ed);
    ed.focus();
    useWindowState.setState({ focusId: "a" });
    ed.addEventListener("blur", () => order.push("blur"));
    const start = useSelection.getState().start;
    useSelection.setState({ start: (x, y) => (order.push("start"), start(x, y)) });
    beginTouchSelection("b");
    useSelection.setState({ start });
    expect(order).toEqual(["blur", "clearFocus", "start"]);
    expect(document.activeElement).not.toBe(ed);
    expect(useWindowState.getState().focusId).toBeNull();
    expect(useSelection.getState().resolved?.ids).toEqual(["b"]);
    expect(useTouchSelect.getState().live).toBe(true);
    ed.remove();
  });

  it("a node that resolves to nothing leaves the mode off", () => {
    beginTouchSelection("gone");
    expect(useSelection.getState().resolved).toBeNull();
    expect(useTouchSelect.getState().live).toBe(false);
  });

  it("endTouchSelection ends the mode and the selection together", () => {
    beginTouchSelection("a");
    endTouchSelection();
    expect(useTouchSelect.getState().live).toBe(false);
    expect(useSelection.getState().resolved).toBeNull();
  });
});

describe("installTouchSelection", () => {
  it("adds nothing until it is called: the selection clearing leaves the mode as it was", () => {
    beginTouchSelection("a");
    useSelection.getState().clear();
    expect(useTouchSelect.getState().live).toBe(true);
  });

  it("ends the mode when the selection clears, and clears the selection when a field takes focus", () => {
    const off = installTouchSelection();
    beginTouchSelection("a");
    useSelection.getState().start("a", "c");
    expect(useTouchSelect.getState().live).toBe(true);
    useSelection.getState().clear();
    expect(useTouchSelect.getState().live).toBe(false);

    beginTouchSelection("a");
    expect(useTouchSelect.getState().live).toBe(true);
    useWindowState.getState().focusNode("b");
    expect(useSelection.getState().resolved).toBeNull();
    expect(useTouchSelect.getState().live).toBe(false);

    off();
    beginTouchSelection("a");
    useSelection.getState().clear();
    expect(useTouchSelect.getState().live).toBe(true);
  });
});
