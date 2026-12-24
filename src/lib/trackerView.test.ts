import { describe, expect, it } from "vitest";
import type { TrackedProject } from "./tracker";
import {
  chevronStatesOf,
  collapseProject,
  DEFAULT_TRACKER_VIEW,
  expandAlone,
  expandedPhasesFrom,
  expandedPhasesOf,
  firstIncompletePhase,
  isChevronTouched,
  isFolded,
  isStageShut,
  markerPhaseOf,
  pruneTrackerView,
  sanitizeTrackerView,
  setAllPresentHidden,
  setAutoCollapse,
  setChevron,
  setFolded,
  setMarker,
  setPaneHeight,
  setPresentHidden,
  setProjectChevrons,
  setShowMarker,
  setShowStageNumbers,
  setStageShut,
  shutStageKey,
  storedPaneHeight,
  toggleChevron,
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

describe("the default-expanded rule (D12), chevron by chevron, as the mockup's behaviour script has it", () => {
  it("an untouched project shows its first incomplete phase, across stages, and none when all are complete", () => {
    expect(firstIncompletePhase(apollo())).toBe("a2");
    expect(firstIncompletePhase(apollo(["a1", "a2", "a3", "a4"]))).toBe("b1");
    expect(firstIncompletePhase(apollo(["a1", "a2", "a3", "a4", "b1", "b2"]))).toBeNull();
    expect(firstIncompletePhase(project("empty", [["s", []]]))).toBeNull();
    expect(ids(expandedPhasesOf(DEFAULT_TRACKER_VIEW, apollo()))).toEqual(["a2"]);
    expect(ids(expandedPhasesOf(DEFAULT_TRACKER_VIEW, apollo(["a1", "a2", "a3", "a4", "b1", "b2"])))).toEqual([]);
    expect(chevronStatesOf(DEFAULT_TRACKER_VIEW, "apollo")).toBeUndefined();
    expect(isChevronTouched(DEFAULT_TRACKER_VIEW, "apollo", "a2")).toBe(false);
  });

  it("an unclicked chevron FOLLOWS that default live as phases complete — nothing stored moves", () => {
    const v = DEFAULT_TRACKER_VIEW;
    expect(ids(expandedPhasesOf(v, apollo(["a1"])))).toEqual(["a2"]);
    expect(ids(expandedPhasesOf(v, apollo(["a1", "a2"])))).toEqual(["a3"]);
    expect(ids(expandedPhasesOf(v, apollo(["a1", "a2", "a3", "a4"])))).toEqual(["b1"]);
    // An un-completion moves it back.
    expect(ids(expandedPhasesOf(v, apollo([])))).toEqual(["a1"]);
  });

  it("a click writes its own chevron and nothing else", () => {
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    expect(v.chevrons).toEqual({ apollo: { b1: true } });
    expect(isChevronTouched(v, "apollo", "b1")).toBe(true);
    expect(isChevronTouched(v, "apollo", "a2")).toBe(false);
    expect(ids(expandedPhasesOf(v, apollo()))).toEqual(["a2", "b1"]);
    // Closing the default's own chevron writes it shut, and only it.
    const shut = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a2");
    expect(shut.chevrons).toEqual({ apollo: { a2: false } });
    expect(ids(expandedPhasesOf(shut, apollo()))).toEqual([]);
  });

  it("a clicked chevron keeps what it was left at, whatever completes, while every chevron never clicked still follows the first incomplete phase (the Phase 3 review's cases)", () => {
    // A completed phase opened to read it, then closed: the default moves on when the open phase completes.
    let v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a1");
    v = toggleChevron(v, apollo(), "a1");
    expect(v.chevrons).toEqual({ apollo: { a1: false } });
    expect(ids(expandedPhasesOf(v, apollo(["a1"])))).toEqual(["a2"]);
    expect(ids(expandedPhasesOf(v, apollo(["a1", "a2"])))).toEqual(["a3"]);
    // Another chevron opened beside the default: the default moves on, the opened one stays.
    const beside = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a4");
    expect(ids(expandedPhasesOf(beside, apollo()))).toEqual(["a2", "a4"]);
    expect(ids(expandedPhasesOf(beside, apollo(["a1", "a2"])))).toEqual(["a3", "a4"]);
    // The default's own chevron closed: it stays shut once it completes, and the next phase opens.
    const shut = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a2");
    expect(ids(expandedPhasesOf(shut, apollo(["a1", "a2"])))).toEqual(["a3"]);
    // A completed phase stays expanded if the user left it so (D5: it keeps its chevron).
    expect(ids(expandedPhasesOf(beside, apollo(["a1", "a2", "a3", "a4"])))).toEqual(["a4", "b1"]);
    // A clicked chevron reopened on the default's phase is clicked open: it stays open after it completes.
    const reopened = toggleChevron(shut, apollo(), "a2");
    expect(reopened.chevrons).toEqual({ apollo: { a2: true } });
    expect(ids(expandedPhasesOf(reopened, apollo(["a1", "a2"])))).toEqual(["a2", "a3"]);
  });

  it("projects are independent: a click in one leaves another on its default", () => {
    const borealis = project("borealis", [["bs", [["c1", false], ["c2", false]]]]);
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "a3");
    expect(chevronStatesOf(v, "borealis")).toBeUndefined();
    expect(ids(expandedPhasesOf(v, borealis))).toEqual(["c1"]);
  });

  it("setChevron opens and closes exactly one, setProjectChevrons replaces a project's whole entry, and an edit that changes nothing returns the same view", () => {
    const v1 = setChevron(DEFAULT_TRACKER_VIEW, "apollo", "a3", true);
    expect(v1.chevrons).toEqual({ apollo: { a3: true } });
    expect(setChevron(v1, "apollo", "a3", true)).toBe(v1);
    const v3 = setChevron(v1, "apollo", "a2", false);
    expect(v3.chevrons).toEqual({ apollo: { a3: true, a2: false } });
    // Rewriting an entry keeps the others, and their order.
    expect(setChevron(v3, "apollo", "a3", false).chevrons).toEqual({ apollo: { a3: false, a2: false } });
    expect(JSON.stringify(setChevron(v3, "apollo", "a3", false).chevrons)).toBe('{"apollo":{"a3":false,"a2":false}}');
    expect(setProjectChevrons(v3, "apollo", { a2: false, a3: true })).toBe(v3);
    expect(setProjectChevrons(v3, "apollo", { b2: true }).chevrons).toEqual({ apollo: { b2: true } });
    // An empty entry leaves the project with none: every chevron on its default again.
    const none = setProjectChevrons(v3, "apollo", {});
    expect(none.chevrons).toEqual({});
    expect(ids(expandedPhasesOf(none, apollo()))).toEqual(["a2"]);
    expect(setProjectChevrons(DEFAULT_TRACKER_VIEW, "apollo", {})).toBe(DEFAULT_TRACKER_VIEW);
    // A click that sets what the chevron already showed still records it as clicked.
    const touched = setChevron(DEFAULT_TRACKER_VIEW, "apollo", "a2", true);
    expect(isChevronTouched(touched, "apollo", "a2")).toBe(true);
    expect(touched.chevrons).toEqual({ apollo: { a2: true } });
  });

  it("every edit shares the parts it did not change", () => {
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    expect(v.folded).toBe(DEFAULT_TRACKER_VIEW.folded);
    expect(v.present).toBe(DEFAULT_TRACKER_VIEW.present);
    const f = setFolded(v, "apollo", true);
    expect(f.chevrons).toBe(v.chevrons);
    expect(f.present).toBe(v.present);
  });

  it("a project's own entry (step 3.5, the pane's memo'd lane): undefined until a chevron of it is clicked, the SAME object through every edit of another project and every prune that spares it, and the rule over it is expandedPhasesOf's", () => {
    const borealis = project("borealis", [["bs", [["c1", false], ["c2", false]]]]);
    expect(chevronStatesOf(DEFAULT_TRACKER_VIEW, "apollo")).toBeUndefined();
    const v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    const own = chevronStatesOf(v, "apollo");
    expect(own).toEqual({ b1: true });
    // Another project clicked, folds, the height, a prune of nothing of apollo's: the same object.
    let w = toggleChevron(v, borealis, "c2");
    w = toggleChevron(w, borealis, "c1");
    w = setFolded(setPaneHeight(w, 300), "apollo", true);
    w = pruneTrackerView(w, new Set(["c2"]));
    expect(chevronStatesOf(w, "apollo")).toBe(own);
    expect(chevronStatesOf(w, "borealis")).toEqual({ c1: false });
    // An edit of apollo's own chevrons gives it a new one.
    expect(chevronStatesOf(toggleChevron(w, apollo(), "a3"), "apollo")).not.toBe(own);
    for (const view of [DEFAULT_TRACKER_VIEW, v, w]) {
      for (const p of [apollo(), apollo(["a1", "a2"]), borealis]) {
        expect(ids(expandedPhasesFrom(chevronStatesOf(view, p.id), p))).toEqual(ids(expandedPhasesOf(view, p)));
      }
    }
  });
});

describe("collapseProject: every stage and phase of one project (Ryan, 2026-12-23)", () => {
  const other = project("other", [["so", [["o1", false]]]]);

  it("shuts all its stages and every chevron, the untouched default one too, and nothing else", () => {
    const v = setStageShut(setFolded(setChevron(setChevron(DEFAULT_TRACKER_VIEW, "apollo", "b2", true), "other", "o1", true), "other", true), "so", true);
    const out = collapseProject(v, apollo());
    expect(ids(expandedPhasesOf(out, apollo()))).toEqual([]);
    expect(["sa", "sb", "so"].map((s) => isStageShut(out, s))).toEqual([true, true, true]);
    expect([isFolded(out, "apollo"), isFolded(out, "other")]).toEqual([false, true]);
    expect(chevronStatesOf(out, "other")).toEqual({ o1: true });
    // A phase completed since then opens no other by default: each was shut itself.
    expect(ids(expandedPhasesOf(out, apollo(["a1", "a2"])))).toEqual([]);
    expect(ids(expandedPhasesOf(out, other))).toEqual(["o1"]);
  });

  it("keeps the state of a phase that has left the lane, and is the same view when all of it is collapsed already", () => {
    const once = collapseProject(setChevron(DEFAULT_TRACKER_VIEW, "apollo", "gone", true), apollo());
    expect(chevronStatesOf(once, "apollo")?.gone).toBe(true);
    expect(collapseProject(once, apollo())).toBe(once);
  });
});

describe("setAllPresentHidden: PROJECTS' Unselect All (Ryan, 2026-12-23)", () => {
  it("hides or shows every project named and leaves a hidden one it is not told of as it is", () => {
    const v = setPresentHidden(setPresentHidden(DEFAULT_TRACKER_VIEW, "dormant", true), "b", true);
    const none = setAllPresentHidden(v, ["a", "b", "c"], true);
    expect(ids(new Set(none.present.hidden))).toEqual(["a", "b", "c", "dormant"]);
    expect(setAllPresentHidden(none, ["a", "b", "c"], true)).toBe(none);
    expect(setAllPresentHidden(none, ["a", "b", "c"], false).present.hidden).toEqual(["dormant"]);
  });
});

describe("expandAlone: AUTO-COLLAPSE OTHER CHEVRONS at an expand (D16, step 5.5)", () => {
  const borealis = (done: string[] = []) => project("borealis", [["bs", ["c1", "c2"].map((p) => [p, done.includes(p)] as [string, boolean])]]);
  const ceres = project("ceres", [["cs", [["d1", false], ["d2", false], ["d3", false]]]]);

  it("opens the chevron clicked and shuts every other one of every visible project, as the mockup writes them all (a shut one stays shut when the phase before it completes)", () => {
    let v = setChevron(DEFAULT_TRACKER_VIEW, "apollo", "b1", true);
    v = setChevron(v, "ceres", "d3", true);
    const out = expandAlone(v, [apollo(), borealis(), ceres], "apollo", "a4");
    expect(ids(expandedPhasesOf(out, apollo()))).toEqual(["a4"]);
    expect(ids(expandedPhasesOf(out, borealis()))).toEqual([]);
    expect(ids(expandedPhasesOf(out, ceres))).toEqual([]);
    expect(out.chevrons).toEqual({
      apollo: { b1: false, a1: false, a2: false, a3: false, a4: true, b2: false },
      borealis: { c1: false, c2: false },
      ceres: { d3: false, d1: false, d2: false },
    });
    // Every chevron is now written: the next phase to come first stays shut.
    expect(ids(expandedPhasesOf(out, borealis(["c1"])))).toEqual([]);
    expect(ids(expandedPhasesOf(out, apollo(["a1", "a2", "a3"])))).toEqual(["a4"]);
    // The other parts of the view are shared.
    expect(out.folded).toBe(v.folded);
    expect(out.present).toBe(v.present);
  });

  it("leaves a project PROJECTS has hidden exactly as it was (D16: across every VISIBLE project); a folded one is visible and shuts with the rest", () => {
    let v = setPresentHidden(DEFAULT_TRACKER_VIEW, "ceres", true);
    v = setChevron(v, "ceres", "d2", true);
    v = setFolded(v, "borealis", true);
    const own = chevronStatesOf(v, "ceres");
    const out = expandAlone(v, [apollo(), borealis(), ceres], "apollo", "a3");
    expect(chevronStatesOf(out, "ceres")).toBe(own);
    // Its own default (d1, the first incomplete) and its clicked d2, untouched.
    expect(ids(expandedPhasesOf(out, ceres))).toEqual(["d1", "d2"]);
    expect(ids(expandedPhasesOf(out, borealis()))).toEqual([]);
    expect(ids(expandedPhasesOf(out, apollo()))).toEqual(["a3"]);
  });

  it("keeps what an entry holds for a phase no longer in its lane, rebuilds only the entries it changes, and returns the same view when nothing changes", () => {
    // "gone" was a phase of apollo's once (moved out, dormant): its state stays.
    const v = setProjectChevrons(DEFAULT_TRACKER_VIEW, "apollo", { gone: true, a2: true });
    const once = expandAlone(v, [apollo(), borealis()], "apollo", "a2");
    expect(chevronStatesOf(once, "apollo")).toEqual({ gone: true, a2: true, a1: false, a3: false, a4: false, b1: false, b2: false });
    // Already so: the same view, and borealis's entry the same object through another project's expand.
    expect(expandAlone(once, [apollo(), borealis()], "apollo", "a2")).toBe(once);
    const next = expandAlone(once, [apollo(), borealis()], "apollo", "a3");
    expect(chevronStatesOf(next, "borealis")).toBe(chevronStatesOf(once, "borealis"));
    expect(ids(expandedPhasesOf(next, apollo()))).toEqual(["a3"]);
  });

  it("a project the derivation no longer holds gets its clicked chevron alone", () => {
    const out = expandAlone(DEFAULT_TRACKER_VIEW, [borealis()], "apollo", "a3");
    expect(out.chevrons).toEqual({ borealis: { c1: false, c2: false }, apollo: { a3: true } });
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

  it("collapses and expands stages, each once, touching neither the project's fold nor any chevron (Ryan, 2026-12-22)", () => {
    const before = toggleChevron(setFolded(DEFAULT_TRACKER_VIEW, "borealis", true), apollo(), "b1");
    expect(isStageShut(before, "sa")).toBe(false);
    let v = setStageShut(before, "sa", true);
    expect(isStageShut(v, "sa")).toBe(true);
    expect(isStageShut(v, "sb")).toBe(false);
    expect(setStageShut(v, "sa", true)).toBe(v);
    expect(v.chevrons).toBe(before.chevrons);
    expect(v.folded).toBe(before.folded);
    expect(v.present).toBe(before.present);
    // Its phases keep their state for when it opens again.
    expect(ids(expandedPhasesOf(v, apollo()))).toEqual(["a2", "b1"]);
    v = setStageShut(v, "sb", true);
    expect(v.shutStages).toEqual(["sa", "sb"]);
    // A lane's own key: its stages in lane order, and untouched by another project's stage.
    expect(shutStageKey(DEFAULT_TRACKER_VIEW, apollo())).toBe("");
    expect(shutStageKey(setStageShut(v, "elsewhere", true), apollo())).toBe("sa sb");
    v = setStageShut(v, "sa", false);
    expect(v.shutStages).toEqual(["sb"]);
    expect(setStageShut(v, "sa", false)).toBe(v);
  });

  it("stores a dragged pane height in whole px, never under the pane's floor; null is the default", () => {
    expect(storedPaneHeight(412.4)).toBe(412);
    // Under the open floor: the floor, 64 since step 8.1 (it was 96) …
    expect(storedPaneHeight(20)).toBe(64);
    expect(storedPaneHeight(0.4)).toBe(64);
    // … but 0 is the pane dragged shut, kept as 0 (step 8.1).
    expect(storedPaneHeight(0)).toBe(0);
    expect(storedPaneHeight(null)).toBeNull();
    expect(storedPaneHeight(Number.NaN)).toBeNull();
    expect(storedPaneHeight(Number.POSITIVE_INFINITY)).toBeNull();
    const v = setPaneHeight(DEFAULT_TRACKER_VIEW, 450.6);
    expect(v.paneHeight).toBe(451);
    // Dragged shut (step 8.1): stored as 0, a change of the view like any height.
    expect(setPaneHeight(v, 0).paneHeight).toBe(0);
    expect(setPaneHeight(v, 451)).toBe(v);
    expect(setPaneHeight(v, null).paneHeight).toBeNull();
  });

  it("Presentation Mode's part: hidden projects, the three switches (marker on, auto-collapse off, stage numbers on) and the dragged markers", () => {
    expect(DEFAULT_TRACKER_VIEW.present).toEqual({ hidden: [], showMarker: true, autoCollapse: false, showStageNumbers: true, markers: {} });
    let v = setPresentHidden(DEFAULT_TRACKER_VIEW, "apollo", true);
    expect(v.present.hidden).toEqual(["apollo"]);
    expect(setPresentHidden(v, "apollo", true)).toBe(v);
    v = setAutoCollapse(v, true);
    expect(v.present.autoCollapse).toBe(true);
    expect(setAutoCollapse(v, true)).toBe(v);
    v = setShowStageNumbers(v, false);
    expect([v.present.showStageNumbers, v.present.autoCollapse]).toEqual([false, true]);
    expect(setShowStageNumbers(v, false)).toBe(v);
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

  it("D15 as amended (2026-12-14, the Phase 5 review): a stored marker whose phase left the lane keeps its id, and is on that phase again when it comes back (an undo of Remove Phase, say) — only a deletion prunes it", () => {
    const v = setMarker(DEFAULT_TRACKER_VIEW, "apollo", "b2");
    const without = project("apollo", [["sa", [["a1", true], ["a2", false]]]]);
    // Away: drawn at the default, the stored id untouched (nothing writes the view for it).
    expect(markerPhaseOf(v, without)).toBe("a2");
    expect(v.present.markers).toEqual({ apollo: "b2" });
    // Back in the lane: on it again.
    expect(markerPhaseOf(v, apollo())).toBe("b2");
    // A deletion is what ends it (D12's prune).
    const pruned = pruneTrackerView(v, new Set(["b2"]));
    expect(pruned.present.markers).toEqual({});
    expect(markerPhaseOf(pruned, apollo())).toBe("a2");
  });
});

describe("pruneTrackerView (D12: deleted nodes are pruned)", () => {
  const full = (): TrackerView => {
    let v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1"); // apollo: {b1: true}
    v = toggleChevron(v, apollo(), "a2"); // apollo: {b1: true, a2: false}
    v = setProjectChevrons(v, "borealis", { c1: true });
    v = setFolded(v, "apollo", true);
    v = setFolded(v, "borealis", true);
    v = setStageShut(v, "sa", true);
    v = setStageShut(v, "sb", true);
    v = setPresentHidden(v, "borealis", true);
    v = setMarker(v, "apollo", "b1");
    v = setMarker(v, "borealis", "c2");
    return setPaneHeight(v, 300);
  };

  it("drops a deleted project everywhere it is named", () => {
    const v = pruneTrackerView(full(), new Set(["borealis", "c1", "c2"]));
    expect(v.chevrons).toEqual({ apollo: { b1: true, a2: false } });
    expect(v.folded).toEqual(["apollo"]);
    expect(v.present.hidden).toEqual([]);
    expect(v.present.markers).toEqual({ apollo: "b1" });
    expect(v.paneHeight).toBe(300);
    expect(v.present.showMarker).toBe(true);
  });

  it("drops a deleted project's dragged marker by its KEY, even when the phase it was dropped under still exists (moved to another project)", () => {
    const v = setMarker(setMarker(DEFAULT_TRACKER_VIEW, "p", "x"), "q", "y");
    const pruned = pruneTrackerView(v, new Set(["p"]));
    expect(pruned.present.markers).toEqual({ q: "y" });
    expect(Object.prototype.hasOwnProperty.call(pruned.present.markers, "p")).toBe(false);
    // …and by its value: the phase deleted, the project kept.
    expect(pruneTrackerView(v, new Set(["y"])).present.markers).toEqual({ p: "x" });
  });

  it("drops a deleted phase's chevron from every project and as a marker's target, and a project left with no clicked chevron has no entry", () => {
    const v = pruneTrackerView(full(), new Set(["b1"]));
    expect(v.chevrons).toEqual({ apollo: { a2: false }, borealis: { c1: true } });
    expect(v.present.markers).toEqual({ borealis: "c2" });
    expect(v.folded).toEqual(["apollo", "borealis"]);
    // What is left is exactly what the user clicked, less the deleted phase.
    expect(isChevronTouched(v, "apollo", "a2")).toBe(true);
    const w = pruneTrackerView(full(), new Set(["c1"]));
    expect(w.chevrons).toEqual({ apollo: { b1: true, a2: false } });
    expect(chevronStatesOf(w, "borealis")).toBeUndefined();
  });

  it("drops a deleted stage's collapse, and only it", () => {
    const f = full();
    const v = pruneTrackerView(f, new Set(["sa"]));
    expect(v.shutStages).toEqual(["sb"]);
    expect(v.chevrons).toBe(f.chevrons);
    expect(v.folded).toBe(f.folded);
    expect(v.present).toBe(f.present);
  });

  it("returns the same view, and the same parts, when nothing it names was deleted", () => {
    const v = full();
    expect(pruneTrackerView(v, new Set(["somewhere-else", "lr7"]))).toBe(v);
    expect(pruneTrackerView(v, new Set())).toBe(v);
    const pruned = pruneTrackerView(v, new Set(["c1"]));
    expect(pruned.folded).toBe(v.folded);
    expect(pruned.shutStages).toBe(v.shutStages);
    expect(pruned.present.hidden).toBe(v.present.hidden);
    expect(pruned.present.markers).toBe(v.present.markers);
    expect(chevronStatesOf(pruned, "apollo")).toBe(chevronStatesOf(v, "apollo"));
  });
});

describe("sanitizeTrackerView (a persisted copy, untrusted)", () => {
  it("anything that is not an object is the default view", () => {
    for (const raw of [undefined, null, 5, "x", true, [], [1, 2]]) expect(sanitizeTrackerView(raw)).toEqual(DEFAULT_TRACKER_VIEW);
  });

  it("a well-formed view round-trips through JSON unchanged", () => {
    let v = toggleChevron(DEFAULT_TRACKER_VIEW, apollo(), "b1");
    v = toggleChevron(v, apollo(), "a2");
    v = setFolded(v, "apollo", true);
    v = setStageShut(v, "sb", true);
    v = setPaneHeight(v, 420);
    v = setPresentHidden(v, "borealis", true);
    v = setShowMarker(v, false);
    v = setAutoCollapse(v, true);
    v = setMarker(v, "apollo", "a3");
    expect(sanitizeTrackerView(JSON.parse(JSON.stringify(v)))).toEqual(v);
  });

  it("drops wrong types and ids that are not strings, part by part, and keeps each id once", () => {
    const v = sanitizeTrackerView({
      chevrons: { apollo: { a2: true, a3: "yes", a4: 0, b1: false, b2: null }, borealis: ["c1"], ceres: 7, dione: {}, europa: { e1: { open: true } } },
      folded: ["apollo", 1, "apollo", null, "borealis"],
      shutStages: ["sa", {}, "sa", 4, "sb"],
      paneHeight: "tall",
      present: { hidden: "borealis", showMarker: "yes", autoCollapse: 1, showStageNumbers: "no", markers: { apollo: "a3", borealis: 4, ceres: null } },
    });
    expect(v.chevrons).toEqual({ apollo: { a2: true, b1: false } });
    expect(v.folded).toEqual(["apollo", "borealis"]);
    expect(v.shutStages).toEqual(["sa", "sb"]);
    expect(v.paneHeight).toBeNull();
    expect(v.present).toEqual({ hidden: [], showMarker: true, autoCollapse: false, showStageNumbers: true, markers: { apollo: "a3" } });
  });

  it("a window's copy from before SHOW STAGE NUMBERS (2026-12-23) shows them", () => {
    expect(sanitizeTrackerView({ present: { hidden: [], showMarker: false, autoCollapse: true, markers: {} } }).present).toEqual({ hidden: [], showMarker: false, autoCollapse: true, showStageNumbers: true, markers: {} });
  });

  it("each part falls back alone: a bad part costs only itself; the per-project lists of the build before the Phase 3 review are read no more", () => {
    const v = sanitizeTrackerView({ chevrons: [["apollo", { a2: true }]], folded: ["apollo"], paneHeight: 300, present: 7 });
    expect(v.chevrons).toEqual({});
    expect(v.folded).toEqual(["apollo"]);
    expect(v.paneHeight).toBe(300);
    expect(v.present).toEqual(DEFAULT_TRACKER_VIEW.present);
    const w = sanitizeTrackerView({ present: { showMarker: false } });
    expect(w.present).toEqual({ hidden: [], showMarker: false, autoCollapse: false, showStageNumbers: true, markers: {} });
    // A blob from before a stage could collapse has none collapsed, and a bad list is none.
    expect(v.shutStages).toEqual([]);
    expect(sanitizeTrackerView({ shutStages: "sa", folded: ["apollo"] })).toMatchObject({ shutStages: [], folded: ["apollo"] });
    const old = sanitizeTrackerView({ expanded: { apollo: ["a2", "b1"] }, folded: ["apollo"] });
    expect(old.chevrons).toEqual({});
    expect(Object.prototype.hasOwnProperty.call(old, "expanded")).toBe(false);
    expect(old.folded).toEqual(["apollo"]);
  });

  it("a height is stored as whole px over the floor; NaN, Infinity and non-numbers are the default", () => {
    expect(sanitizeTrackerView({ paneHeight: 250.7 }).paneHeight).toBe(251);
    // Under the open floor: the floor, 64 since step 8.1 (it was 96).
    expect(sanitizeTrackerView({ paneHeight: 12 }).paneHeight).toBe(64);
    // 0 is the pane dragged shut (step 8.1) and survives a reload; a negative height (no drag writes
    // one) reads as shut too, rather than as the floor it was before the pane could be shut.
    expect(sanitizeTrackerView({ paneHeight: 0 }).paneHeight).toBe(0);
    expect(sanitizeTrackerView({ paneHeight: -40 }).paneHeight).toBe(0);
    for (const h of [Number.NaN, Number.POSITIVE_INFINITY, "300", null, true, {}]) expect(sanitizeTrackerView({ paneHeight: h }).paneHeight).toBeNull();
  });

  it("a `__proto__` key stays a plain own key, never the prototype", () => {
    const v = sanitizeTrackerView(JSON.parse('{"chevrons":{"__proto__":{"__proto__":true}},"present":{"markers":{"__proto__":"a3"}}}'));
    expect(Object.getPrototypeOf(v.chevrons)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(v.chevrons, "__proto__")).toBe(true);
    const states = chevronStatesOf(v, "__proto__");
    expect(states && Object.getPrototypeOf(states)).toBe(Object.prototype);
    expect(states && Object.prototype.hasOwnProperty.call(states, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(v.present.markers)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(v.present.markers, "__proto__")).toBe(true);
    // The edits write such a key as an own key too.
    const w = setChevron(DEFAULT_TRACKER_VIEW, "__proto__", "__proto__", true);
    expect(Object.getPrototypeOf(w.chevrons)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(w.chevrons, "__proto__")).toBe(true);
    // An inherited name is never read as a clicked chevron or a marker.
    expect(chevronStatesOf(DEFAULT_TRACKER_VIEW, "constructor")).toBeUndefined();
    expect(isChevronTouched(w, "__proto__", "constructor")).toBe(false);
    expect(markerPhaseOf(DEFAULT_TRACKER_VIEW, project("toString", [["s", [["p", false]]]]))).toBe("p");
  });
});
