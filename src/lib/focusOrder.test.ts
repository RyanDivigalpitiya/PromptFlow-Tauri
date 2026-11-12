import { describe, expect, it } from "vitest";
import { compareFocus, sortFocusMembers } from "./focusOrder";
import type { NodeRec } from "./types";

const rec = (id: string, focusPosition: number | null, created: number, extra: Partial<NodeRec> = {}): NodeRec => ({
  id,
  parent: null,
  position: 0,
  text: id,
  note: "",
  kind: "bulletPoint",
  isCompleted: false,
  isHighlighted: true,
  stage: "planning",
  prefersExecuting: false,
  focusPosition,
  isCollapsed: false,
  boldRanges: [],
  italicRanges: [],
  underlineRanges: [],
  createdAt: created,
  // Neither clock may decide anything: both run against creation order here.
  updatedAt: 9000 - created,
  structureUpdatedAt: 9000 - created,
  completedAt: null,
  ...extra,
});

describe("compareFocus — the twin of promptflow-core's focus_order", () => {
  it("orders positions first, then unpositioned pins by creation, then by id", () => {
    // The same six records, in the same scrambled order, as the Rust test
    // `focus_order_positions_first_then_creation_order_then_id`.
    const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
    const v = [
      rec(id(5), null, 300),
      rec(id(4), 2048, 1),
      rec(id(3), null, 100),
      rec(id(2), 1024, 1),
      rec(id(1), 1024, 1),
      rec(id(6), null, 100),
    ];
    expect(v.sort(compareFocus).map((r) => r.id)).toEqual([1, 2, 4, 3, 6, 5].map(id));
  });

  it("sorts only what is pinned", () => {
    const out = sortFocusMembers([
      rec("b", 2048, 1),
      rec("x", 1024, 1, { isHighlighted: false }),
      rec("a", 1024, 1),
    ]);
    expect(out.map((r) => r.id)).toEqual(["a", "b"]);
  });
});
