// @vitest-environment happy-dom
// Presentation Mode's state (the Project Tracker plan's D11, step 5.1; `state/presentation.ts`): entering
// and leaving, what each ends and gives back, Esc at the window's bubble phase, and leaving by itself when
// the pane can no longer be drawn — over stand-ins for the window state (the real one reads the Tauri
// window at load), the mirror, the menus and the pane's D9 answer, with the real read-only switch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";

const env = vi.hoisted(() => ({
  shown: true,
  menu: null as unknown,
  ask: false,
  sheet: false,
  settings: false,
  recs: new Map<string, { text: string; note: string; kind: string }>(),
  kids: new Set<string>(),
  structureSubs: new Set<() => void>(),
  widthSubs: new Set<(w: "compact" | "regular") => void>(),
  calls: [] as string[],
  offset: 3 as number | null,
  /** The options of the last `focusNode` (the Phase 5 review: an edit given back keeps the scroll place). */
  focusOpts: null as unknown,
}));
vi.mock("../lib/platform", () => ({
  caps: { dockByWidth: true },
  onWidthClassChange: (cb: (w: "compact" | "regular") => void) => {
    env.widthSubs.add(cb);
    return () => env.widthSubs.delete(cb);
  },
}));
vi.mock("../lib/caret", () => ({ selectionOffsets: () => (env.offset === null ? null : { start: env.offset, end: env.offset }) }));
vi.mock("./tracker", () => ({ trackerPaneShownNow: () => env.shown }));
vi.mock("./ask", () => ({ askOpen: () => env.ask }));
vi.mock("./templateEditor", () => ({ templateEditorOpen: () => env.sheet }));
vi.mock("./settings", () => ({ useSettings: { getState: () => ({ settingsOpen: env.settings }) } }));
vi.mock("./menus", () => ({
  useMenus: { getState: () => ({ open: env.menu }) },
  closeMenus: () => env.calls.push("closeMenus"),
}));
vi.mock("./selection", () => ({ useSelection: { getState: () => ({ clear: () => env.calls.push("selection.clear") }) } }));
vi.mock("./controller", () => ({ pruneIfEmptyOnDefocus: async (id: string) => void env.calls.push(`prune ${id}`) }));
vi.mock("./paneDrawer", () => ({
  takesTyping: (el: { tagName?: string; isContentEditable?: boolean } | null) => !!el && (el.isContentEditable === true || el.tagName === "INPUT" || el.tagName === "TEXTAREA"),
}));
vi.mock("./mirror", () => ({
  mirror: { get: (id: string) => env.recs.get(id), hasChildren: (id: string) => env.kids.has(id) },
  subscribeStructure: (cb: () => void) => {
    env.structureSubs.add(cb);
    return () => env.structureSubs.delete(cb);
  },
}));
interface WS {
  focusId: string | null;
  focusField: "main" | "note";
  caretIntent: unknown;
  exemptPruneOnce: string | null;
  /** D12's view state, which nothing here may write (step 5.9). */
  tracker: unknown;
  clearFocus(): void;
  setExemptPruneOnce(id: string | null): void;
  focusNode(id: string, field?: "main" | "note", caret?: unknown, opts?: unknown): void;
}
vi.mock("./windowState", () => ({
  useWindowState: create<WS>((set) => ({
    focusId: null,
    focusField: "main",
    caretIntent: { type: "end" },
    exemptPruneOnce: null,
    tracker: null,
    clearFocus() {
      env.calls.push("clearFocus");
      set({ focusId: null, focusField: "main" });
    },
    setExemptPruneOnce(id) {
      set({ exemptPruneOnce: id });
    },
    focusNode(id, field = "main", caret = { type: "end" }, opts) {
      env.calls.push(`focusNode ${id} ${field} ${JSON.stringify(caret)}`);
      env.focusOpts = opts ?? null;
      set({ focusId: id, focusField: field, caretIntent: caret });
    },
  })),
}));

const P = await import("./presentation");
const { labelsReadOnly, beginLabelEdit, labelEdit, setLabelsReadOnly } = await import("./trackerLabel");
const { useWindowState } = await import("./windowState");

/** An outline row being edited: its node, its row element and its live editor, focused. */
function editRow(id: string, text = "Hello", field: "main" | "note" = "main"): HTMLElement {
  env.recs.set(id, { text, note: "", kind: "bulletPoint" });
  const body = document.createElement("div");
  body.className = "app-body";
  const row = document.createElement("div");
  row.className = "node-row";
  row.dataset.nodeId = id;
  const ed = document.createElement(field === "main" ? "div" : "textarea");
  if (field === "main") ed.setAttribute("contenteditable", "true");
  ed.tabIndex = 0;
  row.append(ed);
  body.append(row);
  document.body.append(body);
  ed.focus();
  useWindowState.setState({ focusId: id, focusField: field });
  return ed;
}

const last = () => env.calls[env.calls.length - 1];

const esc = (init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(e);
  return e;
};

let uninstall: () => void = () => {};
beforeEach(() => {
  env.shown = true;
  env.menu = null;
  env.ask = false;
  env.sheet = false;
  env.settings = false;
  env.recs.clear();
  env.kids.clear();
  env.calls.length = 0;
  env.offset = 3;
  env.focusOpts = null;
  useWindowState.setState({ focusId: null, focusField: "main", caretIntent: { type: "end" }, exemptPruneOnce: null });
  uninstall = P.installPresentation();
});
afterEach(() => {
  P.leavePresentation(false);
  uninstall();
  document.body.innerHTML = "";
  setLabelsReadOnly(false);
});

describe("entering and leaving", () => {
  it("starts off, and Play turns it on and off again, telling its subscribers each time", () => {
    expect(P.presentingNow()).toBe(false);
    const seen: boolean[] = [];
    const off = P.subscribePresenting(() => seen.push(P.presentingNow()));
    P.togglePresentation();
    expect(P.presentingNow()).toBe(true);
    P.togglePresentation();
    expect(P.presentingNow()).toBe(false);
    off();
    expect(seen).toEqual([true, false]);
  });

  it("is refused where the pane cannot be drawn (no Play shows there)", () => {
    env.shown = false;
    expect(P.enterPresentation()).toBe(false);
    expect(P.presentingNow()).toBe(false);
    expect(labelsReadOnly()).toBe(false);
  });

  it("makes every label read-only while on, ending a label's edit, and editable again after (D13)", () => {
    beginLabelEdit("proj", "project", 0);
    expect(P.enterPresentation()).toBe(true);
    expect(labelsReadOnly()).toBe(true);
    expect(labelEdit()).toBeNull();
    expect(beginLabelEdit("proj", "project", 0)).toBe(false);
    P.leavePresentation();
    expect(labelsReadOnly()).toBe(false);
    expect(beginLabelEdit("proj", "project", 0)).toBe(true);
  });

  it("ends a node selection and closes the in-app menus as it enters", () => {
    P.enterPresentation();
    expect(env.calls).toEqual(expect.arrayContaining(["selection.clear", "closeMenus"]));
  });

  it("ends the outline's edit — the editor blurred, the focus cleared — and gives the caret back where it was on leaving", () => {
    const ed = editRow("r1");
    P.enterPresentation();
    expect(document.activeElement).not.toBe(ed);
    expect(useWindowState.getState().focusId).toBeNull();
    // A non-empty row is not exempted from the defocus prune: it has nothing to prune.
    expect(useWindowState.getState().exemptPruneOnce).toBeNull();
    P.leavePresentation();
    expect(last()).toBe(`focusNode r1 main {"type":"at","offset":3}`);
    expect(useWindowState.getState().focusId).toBe("r1");
  });

  it("gives the edit back without moving the outline: the focus keeps the scroll place (the Phase 5 review)", () => {
    editRow("r1");
    P.enterPresentation();
    P.leavePresentation();
    expect(env.focusOpts).toEqual({ keepScroll: true });
  });

  it("a focused row whose editor is not live (scrolled out of view) gets back the caret it would have taken, the window's caretIntent", () => {
    // The desktop's outline unmounts a row scrolled far out of view: the window keeps it focused, with no live editor.
    env.recs.set("r1", { text: "Hello there", note: "", kind: "bulletPoint" });
    useWindowState.setState({ focusId: "r1", focusField: "main", caretIntent: { type: "at", offset: 6 } });
    P.enterPresentation();
    expect(useWindowState.getState().focusId).toBeNull();
    P.leavePresentation();
    expect(last()).toBe(`focusNode r1 main {"type":"at","offset":6}`);
    expect(env.focusOpts).toEqual({ keepScroll: true });
  });

  it("gives a note its caret back too (at the note's end, as a note opens)", () => {
    editRow("r1", "Hello", "note");
    P.enterPresentation();
    P.leavePresentation();
    expect(last()).toBe(`focusNode r1 note {"type":"end"}`);
  });

  it("puts the caret at the row's end when its editor did not hold the selection", () => {
    env.offset = null;
    editRow("r1");
    P.enterPresentation();
    P.leavePresentation();
    expect(last()).toBe(`focusNode r1 main {"type":"end"}`);
  });

  it("exempts an EMPTY row from the prune its edit's end would run, so the round trip gives it back", () => {
    editRow("r1", "");
    P.enterPresentation();
    expect(useWindowState.getState().exemptPruneOnce).toBe("r1");
    P.leavePresentation();
    expect(last()).toBe(`focusNode r1 main {"type":"at","offset":3}`);
  });

  it("gives nothing back to a row deleted meanwhile, and nothing when nothing was being edited", () => {
    editRow("r1");
    P.enterPresentation();
    env.recs.delete("r1");
    P.leavePresentation();
    expect(env.calls.filter((c) => c.startsWith("focusNode"))).toEqual([]);
    env.calls.length = 0;
    P.enterPresentation();
    P.leavePresentation();
    expect(env.calls.filter((c) => c.startsWith("focusNode") || c.startsWith("prune"))).toEqual([]);
  });
});

describe("Esc (D11)", () => {
  it("leaves on a plain Escape that reaches the window, preventing it", () => {
    P.enterPresentation();
    const e = esc();
    expect(P.presentingNow()).toBe(false);
    expect(e.defaultPrevented).toBe(true);
  });

  it("does nothing while not presenting (the Escape is left as it came)", () => {
    const e = esc();
    expect(e.defaultPrevented).toBe(false);
    expect(P.presentingNow()).toBe(false);
  });

  it("leaves an Escape alone that an earlier layer prevented, that is modified, or that an IME composition owns", () => {
    P.enterPresentation();
    const taken = (e: KeyboardEvent) => e.preventDefault();
    window.addEventListener("keydown", taken, true);
    esc();
    window.removeEventListener("keydown", taken, true);
    expect(P.presentingNow()).toBe(true);
    esc({ shiftKey: true });
    esc({ metaKey: true });
    esc({ isComposing: true });
    expect(P.presentingNow()).toBe(true);
  });

  it("leaves it to an open menu, a question, the template sheet, Settings or a focused field", () => {
    P.enterPresentation();
    for (const set of [() => (env.menu = {}), () => (env.ask = true), () => (env.sheet = true), () => (env.settings = true)]) {
      set();
      esc();
      expect(P.presentingNow()).toBe(true);
      env.menu = null;
      env.ask = env.sheet = env.settings = false;
    }
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    esc();
    expect(P.presentingNow()).toBe(true);
    input.blur();
    esc();
    expect(P.presentingNow()).toBe(false);
  });

  it("is removed with its installer", () => {
    P.enterPresentation();
    uninstall();
    esc();
    expect(P.presentingNow()).toBe(true);
    uninstall = P.installPresentation();
  });
});

describe("leaving by itself (D9)", () => {
  it("leaves when the last project goes (a structure change), putting no caret back and pruning a kept empty row", () => {
    editRow("r1", "");
    P.enterPresentation();
    env.shown = false;
    for (const cb of [...env.structureSubs]) cb();
    expect(P.presentingNow()).toBe(false);
    expect(labelsReadOnly()).toBe(false);
    expect(env.calls.filter((c) => c.startsWith("focusNode"))).toEqual([]);
    expect(last()).toBe("prune r1");
  });

  it("leaves when an iPad window narrows below 700 px (its width class), and stays while the pane can be drawn", () => {
    P.enterPresentation();
    for (const cb of [...env.structureSubs]) cb();
    expect(P.presentingNow()).toBe(true);
    env.shown = false;
    for (const cb of [...env.widthSubs]) cb("compact");
    expect(P.presentingNow()).toBe(false);
  });
});

describe("a round trip changes no view state (D12, step 5.9)", () => {
  it("entering and leaving — by Play, by Esc and by itself — write only the outline's focus in the window state, never its tracker view", () => {
    // Every part of D12's view set away from its default: clicked chevrons, a fold, a collapsed stage, a height, a hidden project,
    // both switches flipped and a dragged marker.
    const view = { chevrons: { pa: { a1: false, a2: true } }, folded: ["pb"], shutStages: ["sb"], paneHeight: 260, present: { hidden: ["pc"], showMarker: false, autoCollapse: true, showStageNumbers: true, markers: { pa: "a2" } } };
    useWindowState.setState({ tracker: view });
    const json = JSON.stringify(view);
    editRow("r1");
    const changed = new Set<string>();
    const off = useWindowState.subscribe((s, prev) => {
      for (const k of Object.keys(s) as (keyof WS)[]) if (s[k] !== prev[k]) changed.add(k);
    });
    P.togglePresentation();
    P.togglePresentation();
    P.enterPresentation();
    esc();
    P.enterPresentation();
    env.shown = false;
    for (const cb of [...env.structureSubs]) cb();
    off();
    expect(P.presentingNow()).toBe(false);
    expect(useWindowState.getState().tracker).toBe(view);
    expect(JSON.stringify(useWindowState.getState().tracker)).toBe(json);
    expect([...changed].every((k) => ["focusId", "focusField", "caretIntent", "exemptPruneOnce"].includes(k))).toBe(true);
    expect(changed.has("focusId")).toBe(true);
  });
});
