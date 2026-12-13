import { describe, expect, it } from "vitest";
import type { TrackedProject } from "./tracker";
import {
  DEFAULT_TRACKER_VIEW,
  expandedPhasesFrom,
  expandedPhasesOf,
  firstIncompletePhase,
  isFolded,
  isTouched,
  markerPhaseOf,
  pruneTrackerView,
  sanitizeTrackerView,
  setAutoCollapse,
  setChevron,
  setFolded,
  setMarker,
  setPaneHeight,
  setPresentHidden,
  setProjectExpanded,
  setShowMarker,
  storedPaneHeight,
  toggleChevron,
  touchedPhasesOf,
  type TrackerView,
} from "./trackerView";

// The Project Tracker's per-window view state (D12, step 3.2): the default-expanded rule, the edits,
// the pruning of deleted ids and the sanitizer a persisted copy goes through. `state/windowState.test.ts`
// pins where it is kept: persisted, seeded into a new window, pruned on a delete.

/** A project as `deriveTracker` hands it over: stages of phases, each with its completion. */
const project = (id: string, stages: [string, [string, boolean][]][]): TrackedProject => ({
  id,
  stages: stages.map(([sid, phases], si) => ({
    id: sid,
    number: si + 1,
    phases: phases.map(([pid, done], pi) => ({ id: pid, number: pi + 1, isCompleted: done })),
  })),
});
const ids = (s: ReadonlySet<string>) => [...s].sort();

/** Apollo: stage A with a done phase then three open ones, stage B with two open ones. */
const apollo = (done: string[] = ["a1"]) =>
  project("apollo", [
    ["sa", ["a1", "a2", "a3", "a4"].map((p) => [p, done.includes(p)] as [string, boolean])],
    ["sb", ["b1", "b2"].map((p) => [p, done.includes(p)] as [string, boolean])],
  ]);

describe("the default-expanded rule (D12)", () => {
  it("an untouched project shows its first incomplete phase, across stages, and none when all are complete", () => {
    expect(firstIncompletePhase(apollo())).toBe("a2");
    expect(firstIncompletePhase(apollo(["a1", "a2", "a3", "a4"]))).toBe("b1");
    expect(firstIncompletePhase(apollo(["a1", "a2", "a3", "a4", "b1", "b2"]))).toBeNull();
    expect(firstIncompletePhase(project("empty", [["s", []]]))).toBeNull();
    expect(ids(expandedPhasesOf(DEFAULT_TRACKER_VIEW, apollo()))).toEqual(["a2"]);
    expect(ids(expandedPhasesOf(DEFAULT_TRACKER_VIEW, apollo(["a1", "a2", "a3", "a4", "b1", "b2"])))).toEqual([]);
    expect(isTouched(DEFAULT_TRACKER_VIEW, "apollo")).toBe(false);
  });

  it("an untouched project FOLLOWS that default live as phases complete — nothing stored moves", () => {
    const v = DEFAULT_TRACKER_VIEW;
    expect(ids(expandedPhasesOf(v, apollo(["a1"])))).toEqual(["a2"]);
    expect(ids(expandedPhasesOf(v, apollo(["a1", "a2"])))).toEqual(["a3"]);
    expect(ids(expandedPhasesOf(v, apollo(["a1", "a2", "a3", "a4"])))).toEqual(["b1"]);
    // An un-completion moves it back.
    expect(ids(expandedPhasesOf(v, apollo([])))).toEqual(["a1"]);
  });

  it("the first touch starts from what was shown, so a click changes only its own chevron", () => {
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    expect(isTouched(v, "apollo")).toBe(true);
    expect(v.expanded.apollo).toEqual(["a2", "b1"]);
    expect(ids(expandedPhasesOf(v, apollo()))).toEqual(["a2", "b1"]);
    // Closing the default's own chevron touches the project with nothing open.
    const shut = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a2");
    expect(shut.expanded.apollo).toEqual([]);
    expect(ids(expandedPhasesOf(shut, apollo()))).toEqual([]);
  });

  it("a touched project keeps EXACTLY what the user set, whatever completes", () => {
    let v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a4");
    v = toggleChevron(v, apollo(), "a2"); // the default closed
    expect(v.expanded.apollo).toEqual(["a4"]);
    // a2 and a3 complete: the first incomplete phase is now a4's neighbour b1 — not opened.
    expect(ids(expandedPhasesOf(v, apollo(["a1", "a2", "a3"])))).toEqual(["a4"]);
    // A completed phase stays expanded if the user left it so (D5: it keeps its chevron).
    expect(ids(expandedPhasesOf(v, apollo(["a1", "a2", "a3", "a4"])))).toEqual(["a4"]);
    // A touched project with nothing open stays shut as phases complete.
    const shut = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a2");
    expect(ids(expandedPhasesOf(shut, apollo(["a1", "a2"])))).toEqual([]);
  });

  it("projects are independent: touching one leaves another on its default", () => {
    const borealis = project("borealis", [["bs", [["c1", false], ["c2", false]]]]);
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a3");
    expect(isTouched(v, "borealis")).toBe(false);
    expect(ids(expandedPhasesOf(v, borealis))).toEqual(["c1"]);
  });

  it("setChevron opens and closes exactly one, and an edit that changes nothing returns the same view", () => {
    const v1 = setChevron(DEFAULT_TRACKER_VIEW, apollo(), "a3", true);
    expect(v1.expanded.apollo).toEqual(["a2", "a3"]);
    const v2 = setChevron(v1, apollo(), "a3", true);
    expect(v2).toBe(v1);
    const v3 = setChevron(v1, apollo(), "a2", false);
    expect(v3.expanded.apollo).toEqual(["a3"]);
    expect(setProjectExpanded(v3, "apollo", ["a3"])).toBe(v3);
    expect(setProjectExpanded(v3, "apollo", ["a3", "a3", "b2"]).expanded.apollo).toEqual(["a3", "b2"]);
    // A first touch that sets what was already shown still marks the project touched.
    const touched = setChevron(DEFAULT_TRACKER_VIEW, apollo(), "a2", true);
    expect(isTouched(touched, "apollo")).toBe(true);
    expect(touched.expanded.apollo).toEqual(["a2"]);
  });

  it("every edit shares the parts it did not change", () => {
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    expect(v.folded).toBe(DEFAULT_TRACKER_VIEW.folded);
    expect(v.present).toBe(DEFAULT_TRACKER_VIEW.present);
    const f = setFolded(v, "apollo", true);
    expect(f.expanded).toBe(v.expanded);
    expect(f.present).toBe(v.present);
  });

  it("a project's own entry (step 3.5, the pane's memo'd lane): undefined while untouched, the SAME array through every edit of another project and every prune that spares it, and the rule over it is expandedPhasesOf's", () => {
    const borealis = project("borealis", [["bs", [["c1", false], ["c2", false]]]]);
    expect(touchedPhasesOf(DEFAULT_TRACKER_VIEW, "apollo")).toBeUndefined();
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    const own = touchedPhasesOf(v, "apollo");
    expect(own).toEqual(["a2", "b1"]);
    // Another project touched, folds, the height, a prune of nothing of apollo's: the same array.
    let w = toggleChevron(v, borealis, "c2");
    w = setFolded(setPaneHeight(w, 300), "apollo", true);
    w = pruneTrackerView(w, new Set(["c2"]));
    expect(touchedPhasesOf(w, "apollo")).toBe(own);
    expect(touchedPhasesOf(w, "borealis")).toEqual(["c1"]);
    // An edit of apollo's own chevrons gives it a new one.
    expect(touchedPhasesOf(toggleChevron(w, apollo(), "a3"), "apollo")).not.toBe(own);
    for (const view of [DEFAULT_TRACKER_VIEW, v, w]) {
      for (const p of [apollo(), apollo(["a1", "a2"]), borealis]) {
        expect(ids(expandedPhasesFrom(touchedPhasesOf(view, p.id), p))).toEqual(ids(expandedPhasesOf(view, p)));
      }
    }
  });
});

describe("the other parts of the view", () => {
  it("folds and unfolds projects, each once", () => {
    let v = setFolded(DEFAULT_TRACKER_VIEW, "apollo", true);
    expect(isFolded(v, "apollo")).toBe(true);
    expect(setFolded(v, "apollo", true)).toBe(v);
    v = setFolded(v, "borealis", true);
    expect(v.folded).toEqual(["apollo", "borealis"]);
    v = setFolded(v, "apollo", false);
    expect(v.folded).toEqual(["borealis"]);
    expect(isFolded(v, "apollo")).toBe(false);
  });

  it("stores a dragged pane height in whole px, never under the pane's floor; null is the default", () => {
    expect(storedPaneHeight(412.4)).toBe(412);
    expect(storedPaneHeight(20)).toBe(96);
    expect(storedPaneHeight(null)).toBeNull();
    expect(storedPaneHeight(Number.NaN)).toBeNull();
    expect(storedPaneHeight(Number.POSITIVE_INFINITY)).toBeNull();
    const v = setPaneHeight(DEFAULT_TRACKER_VIEW, 450.6);
    expect(v.paneHeight).toBe(451);
    expect(setPaneHeight(v, 451)).toBe(v);
    expect(setPaneHeight(v, null).paneHeight).toBeNull();
  });

  it("Presentation Mode's part: hidden projects, the two switches (marker on, auto-collapse off) and the dragged markers", () => {
    expect(DEFAULT_TRACKER_VIEW.present).toEqual({ hidden: [], showMarker: true, autoCollapse: false, markers: {} });
    let v = setPresentHidden(DEFAULT_TRACKER_VIEW, "apollo", true);
    expect(v.present.hidden).toEqual(["apollo"]);
    expect(setPresentHidden(v, "apollo", true)).toBe(v);
    v = setAutoCollapse(v, true);
    expect(v.present.autoCollapse).toBe(true);
    expect(setAutoCollapse(v, true)).toBe(v);
    v = setMarker(v, "apollo", "a4");
    expect(v.present.markers).toEqual({ apollo: "a4" });
    expect(setMarker(v, "apollo", "a4")).toBe(v);
    expect(setMarker(v, "apollo", null).present.markers).toEqual({});
    expect(setMarker(DEFAULT_TRACKER_VIEW, "apollo", null)).toBe(DEFAULT_TRACKER_VIEW);
  });

  it("D15: the marker sits on its dragged phase while that phase is in the lane, else on the first incomplete one; switching SHOW CURRENT MARKER puts every marker back", () => {
    expect(markerPhaseOf(DEFAULT_TRACKER_VIEW, apollo())).toBe("a2");
    let v = setMarker(DEFAULT_TRACKER_VIEW, "apollo", "b2");
    expect(markerPhaseOf(v, apollo())).toBe("b2");
    // b2 leaves the lane (moved out of the project, demoted, deleted): the default again.
    const without = project("apollo", [["sa", [["a1", true], ["a2", false]]]]);
    expect(markerPhaseOf(v, without)).toBe("a2");
    expect(markerPhaseOf(DEFAULT_TRACKER_VIEW, apollo(["a1", "a2", "a3", "a4", "b1", "b2"]))).toBeNull();
    v = setMarker(v, "borealis", "c1");
    const off = setShowMarker(v, false);
    expect(off.present.showMarker).toBe(false);
    expect(off.present.markers).toEqual({});
    const on = setShowMarker(off, true);
    expect(on.present.showMarker).toBe(true);
    expect(markerPhaseOf(on, apollo())).toBe("a2");
    expect(setShowMarker(on, true)).toBe(on);
  });
});

describe("pruneTrackerView (D12: deleted nodes are pruned)", () => {
  const full = (): TrackerView => {
    let v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1"); // apollo: [a2, b1]
    v = setProjectExpanded(v, "borealis", ["c1"]);
    v = setFolded(v, "apollo", true);
    v = setFolded(v, "borealis", true);
    v = setPresentHidden(v, "borealis", true);
    v = setMarker(v, "apollo", "b1");
    v = setMarker(v, "borealis", "c2");
    return setPaneHeight(v, 300);
  };

  it("drops a deleted project everywhere it is named", () => {
    const v = pruneTrackerView(full(), new Set(["borealis", "c1", "c2"]));
    expect(v.expanded).toEqual({ apollo: ["a2", "b1"] });
    expect(v.folded).toEqual(["apollo"]);
    expect(v.present.hidden).toEqual([]);
    expect(v.present.markers).toEqual({ apollo: "b1" });
    expect(v.paneHeight).toBe(300);
    expect(v.present.showMarker).toBe(true);
  });

  it("drops a deleted phase from every expanded list and as a marker's target", () => {
    const v = pruneTrackerView(full(), new Set(["b1"]));
    expect(v.expanded).toEqual({ apollo: ["a2"], borealis: ["c1"] });
    expect(v.present.markers).toEqual({ borealis: "c2" });
    expect(v.folded).toEqual(["apollo", "borealis"]);
    // The project stays touched: what is left is exactly what the user set, less the deleted phase.
    expect(isTouched(v, "apollo")).toBe(true);
  });

  it("returns the same view, and the same parts, when nothing it names was deleted", () => {
    const v = full();
    expect(pruneTrackerView(v, new Set(["somewhere-else", "lr7"]))).toBe(v);
    expect(pruneTrackerView(v, new Set())).toBe(v);
    const pruned = pruneTrackerView(v, new Set(["c1"]));
    expect(pruned.folded).toBe(v.folded);
    expect(pruned.present.hidden).toBe(v.present.hidden);
    expect(pruned.present.markers).toBe(v.present.markers);
  });
});

describe("sanitizeTrackerView (a persisted copy, untrusted)", () => {
  it("anything that is not an object is the default view", () => {
    for (const raw of [undefined, null, 5, "x", true, [], [1, 2]]) expect(sanitizeTrackerView(raw)).toEqual(DEFAULT_TRACKER_VIEW);
  });

  it("a well-formed view round-trips through JSON unchanged", () => {
    let v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    v = setFolded(v, "apollo", true);
    v = setPaneHeight(v, 420);
    v = setPresentHidden(v, "borealis", true);
    v = setShowMarker(v, false);
    v = setAutoCollapse(v, true);
    v = setMarker(v, "apollo", "a3");
    expect(sanitizeTrackerView(JSON.parse(JSON.stringify(v)))).toEqual(v);
  });

  it("drops wrong types and ids that are not strings, part by part, and keeps each id once", () => {
    const v = sanitizeTrackerView({
      expanded: { apollo: ["a2", 3, null, "a2", { id: "x" }, "b1"], borealis: "c1", ceres: 7, dione: [] },
      folded: ["apollo", 1, "apollo", null, "borealis"],
      paneHeight: "tall",
      present: { hidden: "borealis", showMarker: "yes", autoCollapse: 1, markers: { apollo: "a3", borealis: 4, ceres: null } },
    });
    expect(v.expanded).toEqual({ apollo: ["a2", "b1"], dione: [] });
    expect(v.folded).toEqual(["apollo", "borealis"]);
    expect(v.paneHeight).toBeNull();
    expect(v.present).toEqual({ hidden: [], showMarker: true, autoCollapse: false, markers: { apollo: "a3" } });
  });

  it("each part falls back alone: a bad part costs only itself", () => {
    const v = sanitizeTrackerView({ expanded: [["apollo", ["a2"]]], folded: ["apollo"], paneHeight: 300, present: 7 });
    expect(v.expanded).toEqual({});
    expect(v.folded).toEqual(["apollo"]);
    expect(v.paneHeight).toBe(300);
    expect(v.present).toEqual(DEFAULT_TRACKER_VIEW.present);
    const w = sanitizeTrackerView({ present: { showMarker: false } });
    expect(w.present).toEqual({ hidden: [], showMarker: false, autoCollapse: false, markers: {} });
  });

  it("a height is stored as whole px over the floor; NaN, Infinity and non-numbers are the default", () => {
    expect(sanitizeTrackerView({ paneHeight: 250.7 }).paneHeight).toBe(251);
    expect(sanitizeTrackerView({ paneHeight: 12 }).paneHeight).toBe(96);
    expect(sanitizeTrackerView({ paneHeight: -40 }).paneHeight).toBe(96);
    for (const h of [Number.NaN, Number.POSITIVE_INFINITY, "300", null, true, {}]) expect(sanitizeTrackerView({ paneHeight: h }).paneHeight).toBeNull();
  });

  it("a `__proto__` key stays a plain own key, never the prototype", () => {
    const v = sanitizeTrackerView(JSON.parse('{"expanded":{"__proto__":["a2"]},"present":{"markers":{"__proto__":"a3"}}}'));
    expect(Object.getPrototypeOf(v.expanded)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(v.expanded, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(v.present.markers)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(v.present.markers, "__proto__")).toBe(true);
    // An inherited name is never read as a touched project or a marker.
    expect(isTouched(DEFAULT_TRACKER_VIEW, "constructor")).toBe(false);
    expect(markerPhaseOf(DEFAULT_TRACKER_VIEW, project("toString", [["s", [["p", false]]]]))).toBe("p");
  });
});
