// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrackedProject } from "../lib/tracker";
import { DEFAULT_TRACKER_VIEW, setFolded, setMarker, setPaneHeight, setPresentHidden, setShowMarker, setStageShut, toggleChevron, type TrackerView } from "../lib/trackerView";

// The window state's Project Tracker view (D12, step 3.2): persisted with the window's other state in
// `pf.win.<label>` and in the `pf.lastWindowState` seed a NEW window inherits, sanitized on load, pruned
// of deleted ids. Each test loads a fresh copy of the module over the localStorage it stages, as a
// window's launch does (the module reads its persisted state once, at load).
const win = vi.hoisted(() => ({ label: "main" }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: win.label }) }));

const apollo: TrackedProject = {
  id: "apollo",
  stages: [{ id: "sa", number: 1, phases: [{ id: "a1", number: 1, isCompleted: true }, { id: "a2", number: 2, isCompleted: false }, { id: "a3", number: 3, isCompleted: false }] }],
};

/** A view with every part set away from its default. */
const fullView = (): TrackerView => {
  let v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo, "a3");
  v = toggleChevron(v, apollo, "a2"); // apollo: {a3: true, a2: false}
  v = setFolded(v, "borealis", true);
  v = setStageShut(v, "sa", true);
  v = setPaneHeight(v, 420);
  v = setPresentHidden(v, "ceres", true);
  v = setShowMarker(v, false);
  v = setMarker(v, "apollo", "a3");
  return v;
};

const load = async (label = "main") => {
  win.label = label;
  vi.resetModules();
  return (await import("./windowState")).useWindowState;
};

const legacy = { collapsed: ["x"], hideCompleted: true, fontSize: 18, drill: null, focusPaneExpanded: true, focusPaneLayout: "sidebar", focusSidebarWidth: 300, focusTopHeight: "auto" };

// Fake timers throughout: each loaded copy of the module persists on a 250 ms debounce, and a real
// timer left over from one test would write its window's blob into the next test's storage.
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("the tracker's view in the window state", () => {
  it("a window with nothing stored starts at the default view (marker on, auto-collapse off, the default height)", async () => {
    const ws = await load();
    expect(ws.getState().tracker).toEqual(DEFAULT_TRACKER_VIEW);
    expect(ws.getState().tracker.present.showMarker).toBe(true);
    expect(ws.getState().tracker.present.autoCollapse).toBe(false);
    expect(ws.getState().tracker.paneHeight).toBeNull();
  });

  it("a blob from before Phase 3 (no `tracker` key) keeps every other field and reads the default view", async () => {
    localStorage.setItem("pf.win.main", JSON.stringify(legacy));
    const s = (await load()).getState();
    expect(s.tracker).toEqual(DEFAULT_TRACKER_VIEW);
    expect([...s.collapsed]).toEqual(["x"]);
    expect(s.fontSize).toBe(18);
    expect(s.hideCompleted).toBe(true);
  });

  it("restores its own window's view, sanitized: a corrupt part costs only itself, and the rest of the window state is untouched", async () => {
    localStorage.setItem("pf.win.main", JSON.stringify({ ...legacy, tracker: { chevrons: { apollo: { a2: true, a3: 9 } }, folded: "apollo", paneHeight: 380, present: { showMarker: "no", markers: { apollo: "a3", x: 1 } } } }));
    const s = (await load()).getState();
    expect(s.tracker).toEqual({ chevrons: { apollo: { a2: true } }, folded: [], shutStages: [], paneHeight: 380, present: { hidden: [], showMarker: true, autoCollapse: false, showStageNumbers: true, markers: { apollo: "a3" } } });
    expect(s.fontSize).toBe(18);
    localStorage.setItem("pf.win.main", JSON.stringify({ ...legacy, tracker: "garbage" }));
    const t = (await load()).getState();
    expect(t.tracker).toEqual(DEFAULT_TRACKER_VIEW);
    expect([...t.collapsed]).toEqual(["x"]);
  });

  it("persists the view with the window's other state, to its own key AND to the seed a new window inherits", async () => {
    const ws = await load();
    const v = fullView();
    ws.getState().updateTracker(() => v);
    vi.advanceTimersByTime(300);
    const own = JSON.parse(localStorage.getItem("pf.win.main") ?? "null");
    const seed = JSON.parse(localStorage.getItem("pf.lastWindowState") ?? "null");
    expect(own.tracker).toEqual(v);
    expect(seed.tracker).toEqual(v);
    // …and the window's other fields still ride with it.
    expect(own.fontSize).toBe(ws.getState().fontSize);
  });

  it("the seed: a NEW window (nothing stored under its label) inherits the last window's view; one with its own keeps its own", async () => {
    const main = await load("main");
    main.getState().updateTracker(() => fullView());
    vi.advanceTimersByTime(300);
    const fresh = (await load("w1")).getState();
    expect(fresh.tracker).toEqual(fullView());
    localStorage.setItem("pf.win.w2", JSON.stringify({ ...legacy, tracker: { folded: ["apollo"] } }));
    const own = (await load("w2")).getState();
    expect(own.tracker.folded).toEqual(["apollo"]);
    expect(own.tracker.paneHeight).toBeNull();
  });

  it("a pane dragged shut (a stored 0, step 8.1) persists and comes back shut after a reload; the default (null) stays the default", async () => {
    const ws = await load();
    ws.getState().updateTracker((v) => setPaneHeight(v, 0));
    expect(ws.getState().tracker.paneHeight).toBe(0);
    vi.advanceTimersByTime(300);
    expect(JSON.parse(localStorage.getItem("pf.win.main") ?? "null").tracker.paneHeight).toBe(0);
    expect(JSON.parse(localStorage.getItem("pf.lastWindowState") ?? "null").tracker.paneHeight).toBe(0);
    // The relaunch: the module reads its key again, and 0 is kept, never raised to the open floor.
    expect((await load()).getState().tracker.paneHeight).toBe(0);
    // Dragged open again, it stores the height; a window with nothing stored still starts at the default.
    const again = await load();
    again.getState().updateTracker((v) => setPaneHeight(v, 200));
    vi.advanceTimersByTime(300);
    expect((await load()).getState().tracker.paneHeight).toBe(200);
    localStorage.clear();
    expect((await load()).getState().tracker.paneHeight).toBeNull();
  });

  it("updateTracker applies an edit, and an edit that changes nothing sets nothing", async () => {
    const ws = await load();
    const seen: TrackerView[] = [];
    const un = ws.subscribe((s) => seen.push(s.tracker));
    ws.getState().updateTracker((v) => setFolded(v, "apollo", true));
    expect(ws.getState().tracker.folded).toEqual(["apollo"]);
    const before = ws.getState();
    ws.getState().updateTracker((v) => setFolded(v, "apollo", true));
    expect(ws.getState()).toBe(before);
    expect(seen.length).toBe(1);
    un();
  });

  it("a delete prunes the deleted ids from the view, with collapse and the rest; ids that only moved stay", async () => {
    const ws = await load();
    ws.getState().updateTracker(() => fullView());
    ws.getState().setCollapsed("borealis", true);
    ws.getState().purgeDeleted(new Set(["borealis", "a3"]));
    const s = ws.getState();
    expect(s.tracker.folded).toEqual([]);
    expect(s.tracker.chevrons).toEqual({ apollo: { a2: false } });
    expect(s.tracker.present.markers).toEqual({});
    expect(s.tracker.present.hidden).toEqual(["ceres"]);
    expect(s.tracker.paneHeight).toBe(420);
    expect(s.collapsed.has("borealis")).toBe(false);
    // Nothing the view names: the same view.
    const kept = s.tracker;
    ws.getState().purgeDeleted(new Set(["unrelated"]));
    expect(ws.getState().tracker).toBe(kept);
  });
});
