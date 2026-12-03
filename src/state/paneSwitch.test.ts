// @vitest-environment happy-dom
// The phone pane's state model across the pane line (Phase 15, design-p15 D15.4) and the drawer's
// reactions asking the LIVE line (D15.2): `paneAtSwitch` pure, then `installPaneDrawer` installed over a
// stand-in window state (the real one reads the Tauri window at load), a stand-in keyboard, and a pane
// line the test moves — the media query's `change`, as WebKit fires it, with the new side already read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";

const line = vi.hoisted(() => ({ overlay: true, subs: new Set<(w: "compact" | "regular") => void>() }));
vi.mock("../lib/platform", () => ({
  phonePaneOverlay: () => line.overlay,
  onWidthClassChange: (cb: (w: "compact" | "regular") => void) => {
    line.subs.add(cb);
    return () => line.subs.delete(cb);
  },
}));
const calls = vi.hoisted(() => [] as string[]);
vi.mock("./keyboard", async () => {
  const { create: mk } = await import("zustand");
  return {
    useKeyboard: mk(() => ({ soft: false, local: true })),
    dismissField: () => calls.push("dismissField"),
  };
});
vi.mock("./ask", () => ({ askOpen: () => false }));
vi.mock("./menus", () => ({ useMenus: { getState: () => ({ open: null }) } }));
vi.mock("./settings", () => ({ useSettings: { getState: () => ({ settingsOpen: false }) } }));
vi.mock("./templateEditor", () => ({ templateEditorOpen: () => false }));
vi.mock("./touchSelect", () => ({ endTouchSelection: () => calls.push("endTouchSelection") }));
interface WS {
  focusPaneExpanded: boolean;
  paneRegularOpen: boolean;
  focusId: string | null;
  focusEpoch: number;
  clearFocus(): void;
  closeFocusPane(): void;
  focusNode(id: string): void;
}
vi.mock("./windowState", () => ({
  useWindowState: create<WS>((set, get) => ({
    focusPaneExpanded: false,
    paneRegularOpen: false,
    focusId: null,
    focusEpoch: 0,
    clearFocus() {
      calls.push("clearFocus");
      set({ focusId: null });
    },
    closeFocusPane() {
      if (get().focusPaneExpanded) set({ focusPaneExpanded: false });
    },
    focusNode(id) {
      set({ focusId: id, focusEpoch: get().focusEpoch + 1 });
    },
  })),
}));

const { paneAtSwitch, takesTyping, installPaneDrawer, setPaneMounted } = await import("./paneDrawer");
const { useWindowState } = await import("./windowState");
const { useKeyboard } = await import("./keyboard");

/** Cross the pane line to `w`: the query's answer first, then its subscribers, as WebKit orders it. */
const cross = (w: "compact" | "regular") => {
  line.overlay = w === "compact";
  for (const cb of [...line.subs]) cb(w);
};

describe("paneAtSwitch (D15.4)", () => {
  const at = (open: boolean, regularOpen: boolean, editing: boolean) => ({ open, regularOpen, editing });
  it("regular → compact: an open sidebar becomes the open drawer — unless a field is focused or the soft keyboard is up (D13.27); a closed one stays closed", () => {
    expect(paneAtSwitch("compact", at(true, true, false))).toBe(true);
    expect(paneAtSwitch("compact", at(true, false, false))).toBe(true);
    expect(paneAtSwitch("compact", at(true, true, true))).toBe(false);
    expect(paneAtSwitch("compact", at(false, true, false))).toBe(false);
    expect(paneAtSwitch("compact", at(false, false, true))).toBe(false);
  });
  it("compact → regular: the sidebar shows if the drawer was open or the regular-width preference is open, whatever is being edited", () => {
    expect(paneAtSwitch("regular", at(true, false, false))).toBe(true);
    expect(paneAtSwitch("regular", at(false, true, false))).toBe(true);
    expect(paneAtSwitch("regular", at(false, true, true))).toBe(true);
    expect(paneAtSwitch("regular", at(false, false, true))).toBe(false);
    expect(paneAtSwitch("regular", at(false, false, false))).toBe(false);
  });
});

describe("takesTyping", () => {
  it("is a text field, a textarea or an editable — never a checkbox, a colour well or a button", () => {
    expect(takesTyping({ tagName: "INPUT", type: "text" })).toBe(true);
    expect(takesTyping({ tagName: "INPUT" })).toBe(true);
    expect(takesTyping({ tagName: "INPUT", type: "search" })).toBe(true);
    expect(takesTyping({ tagName: "TEXTAREA" })).toBe(true);
    expect(takesTyping({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(takesTyping({ tagName: "INPUT", type: "checkbox" })).toBe(false);
    expect(takesTyping({ tagName: "INPUT", type: "color" })).toBe(false);
    expect(takesTyping({ tagName: "BUTTON" })).toBe(false);
    expect(takesTyping({ tagName: "BODY" })).toBe(false);
    expect(takesTyping(null)).toBe(false);
  });
});

describe("installPaneDrawer across the pane line (D15.2, D15.4)", () => {
  let off: () => void;
  beforeEach(() => {
    line.overlay = true;
    calls.length = 0;
    useWindowState.setState({ focusPaneExpanded: false, paneRegularOpen: false, focusId: null, focusEpoch: 0 });
    useKeyboard.setState({ soft: false, local: true });
    setPaneMounted(true);
    off = installPaneDrawer();
  });
  afterEach(() => {
    off();
    (document.activeElement as HTMLElement | null)?.blur?.();
    document.body.innerHTML = "";
  });
  const ws = () => useWindowState.getState();

  it("compact: opening the drawer dismisses (blur, clearFocus, the touch selection ended) — Phase 13's rule, unchanged", () => {
    useWindowState.setState({ focusPaneExpanded: true });
    expect(calls).toEqual(["dismissField", "clearFocus", "endTouchSelection"]);
  });

  it("compact → regular with an edit in progress and the regular preference open: the sidebar shows and NOTHING dismisses — the edit the phone opened on survives", () => {
    useWindowState.setState({ paneRegularOpen: true, focusId: "row", focusEpoch: 3 });
    useKeyboard.setState({ soft: true });
    cross("regular");
    expect(ws().focusPaneExpanded).toBe(true);
    expect(ws().focusId).toBe("row");
    expect(calls).toEqual([]);
  });

  it("compact → regular with the drawer open: the open sidebar; with both closed: closed", () => {
    useWindowState.setState({ focusPaneExpanded: true });
    calls.length = 0;
    cross("regular");
    expect(ws().focusPaneExpanded).toBe(true);
    cross("compact");
    useWindowState.setState({ focusPaneExpanded: false });
    cross("regular");
    expect(ws().focusPaneExpanded).toBe(false);
    expect(ws().paneRegularOpen).toBe(false);
  });

  it("regular: a focus while the sidebar is open leaves it open, and Escape is not the drawer's", () => {
    cross("regular");
    useWindowState.setState({ focusPaneExpanded: true });
    expect(calls).toEqual([]);
    ws().focusNode("row");
    expect(ws().focusPaneExpanded).toBe(true);
    const e = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(ws().focusPaneExpanded).toBe(true);
  });

  it("regular → compact with the sidebar open and nothing edited: the open drawer, no dismiss; Escape then closes it", () => {
    cross("regular");
    useWindowState.setState({ focusPaneExpanded: true });
    cross("compact");
    expect(ws().focusPaneExpanded).toBe(true);
    expect(calls).toEqual([]);
    const e = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(ws().focusPaneExpanded).toBe(false);
  });

  it("regular → compact with the sidebar open while a row is edited, a typed field is focused, or the soft keyboard is up: it closes (D13.27), the edit untouched", () => {
    const back = () => {
      cross("regular");
      useWindowState.setState({ focusPaneExpanded: true });
    };
    back();
    useWindowState.setState({ focusId: "row" });
    cross("compact");
    expect([ws().focusPaneExpanded, ws().focusId]).toEqual([false, "row"]);
    useWindowState.setState({ focusId: null });
    back();
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    cross("compact");
    expect(ws().focusPaneExpanded).toBe(false);
    expect(document.activeElement).toBe(input);
    input.blur();
    back();
    useKeyboard.setState({ soft: true });
    cross("compact");
    expect(ws().focusPaneExpanded).toBe(false);
    expect(calls).toEqual([]);
  });

  it("the switch never writes the regular-width preference", () => {
    useWindowState.setState({ focusPaneExpanded: true, paneRegularOpen: false });
    cross("regular");
    cross("compact");
    cross("regular");
    expect(ws().paneRegularOpen).toBe(false);
  });

  it("removed, it hears no switch", () => {
    off();
    useWindowState.setState({ paneRegularOpen: true });
    cross("regular");
    expect(ws().focusPaneExpanded).toBe(false);
    off = () => {};
  });
});
