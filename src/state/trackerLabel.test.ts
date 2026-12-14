import { beforeEach, describe, expect, it, vi } from "vitest";
import { beginLabelEdit, endLabelEdit, labelEdit, labelEditOf, labelsReadOnly, setLabelsReadOnly, subscribeLabelEdit, subscribeLabelsReadOnly } from "./trackerLabel";

// Which tracker label a window is editing (Project Tracker steps 4.1 and 4.3): one at a time, and the
// read-only switch Presentation Mode flips (step 5.5).
beforeEach(() => {
  setLabelsReadOnly(false);
  const cur = labelEdit();
  if (cur) endLabelEdit(cur.id);
});

describe("the label being edited", () => {
  it("is one label at a time; a new begin takes over, an end of another label changes nothing", () => {
    expect(beginLabelEdit("a", "project", 2)).toBe(true);
    expect(labelEditOf("a")).toMatchObject({ id: "a", kind: "project", caret: 2 });
    expect(beginLabelEdit("b", "stage", 0)).toBe(true);
    expect(labelEditOf("a")).toBe(null);
    expect(labelEditOf("b")).toMatchObject({ id: "b", kind: "stage" });
    endLabelEdit("a");
    expect(labelEdit()?.id).toBe("b");
    endLabelEdit("b");
    expect(labelEdit()).toBe(null);
  });

  it("tells a label begun again so, by its seq", () => {
    beginLabelEdit("a", "phase", 1);
    const first = labelEditOf("a")!.seq;
    beginLabelEdit("a", "phase", 4);
    expect(labelEditOf("a")!.seq).toBeGreaterThan(first);
    expect(labelEditOf("a")!.caret).toBe(4);
  });
});

describe("read-only labels (Presentation Mode's switch)", () => {
  it("ends the edit in progress and refuses every new one until it is off", () => {
    const edits = vi.fn();
    const un = subscribeLabelEdit(edits);
    beginLabelEdit("a", "project", 0);
    expect(edits).toHaveBeenCalledTimes(1);
    setLabelsReadOnly(true);
    expect(labelsReadOnly()).toBe(true);
    expect(labelEdit()).toBe(null);
    expect(labelEditOf("a")).toBe(null);
    expect(edits).toHaveBeenCalledTimes(2);
    expect(beginLabelEdit("a", "project", 0)).toBe(false);
    expect(beginLabelEdit("b", "stage", 0)).toBe(false);
    expect(labelEdit()).toBe(null);
    expect(edits).toHaveBeenCalledTimes(2);
    setLabelsReadOnly(false);
    expect(beginLabelEdit("b", "stage", 3)).toBe(true);
    expect(labelEditOf("b")?.caret).toBe(3);
    un();
  });

  it("tells its subscribers only when it flips", () => {
    const flips = vi.fn();
    const un = subscribeLabelsReadOnly(flips);
    setLabelsReadOnly(false);
    expect(flips).not.toHaveBeenCalled();
    setLabelsReadOnly(true);
    setLabelsReadOnly(true);
    expect(flips).toHaveBeenCalledTimes(1);
    setLabelsReadOnly(false);
    expect(flips).toHaveBeenCalledTimes(2);
    un();
    setLabelsReadOnly(true);
    expect(flips).toHaveBeenCalledTimes(2);
  });

  it("switched on with no edit in progress notifies no label", () => {
    const edits = vi.fn();
    const un = subscribeLabelEdit(edits);
    setLabelsReadOnly(true);
    expect(edits).not.toHaveBeenCalled();
    un();
  });
});
