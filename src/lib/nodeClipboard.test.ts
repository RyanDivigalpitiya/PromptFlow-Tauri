import { describe, expect, it } from "vitest";
import { clipKey, matchCopy, nodeCopy, type ClipSource } from "./nodeClipboard";
import type { NodeKind } from "./types";

type Rec = { text: string; note?: string; kind?: NodeKind; done?: boolean; bold?: number[]; kids?: string[] };

function source(recs: Record<string, Rec>): ClipSource {
  return {
    get: (id) => {
      const r = recs[id];
      if (!r) return undefined;
      return {
        text: r.text,
        note: r.note ?? "",
        kind: r.kind ?? "bulletPoint",
        isCompleted: r.done ?? false,
        boldRanges: r.bold ?? [],
        italicRanges: [],
        underlineRanges: [],
      };
    },
    childrenOf: (id) => recs[id]?.kids ?? [],
  };
}

describe("nodeCopy", () => {
  const src = source({
    a: { text: "Alpha", kind: "checkbox", bold: [0, 5], kids: ["a1", "line", "a2"] },
    a1: { text: "one", note: "a note", done: true },
    line: { text: "", kind: "line", kids: ["under"] },
    under: { text: "below the divider" },
    a2: { text: "two", kind: "promptDraft" },
    b: { text: "Beta" },
  });

  it("writes the indented bullet list the pasteboard always carried", () => {
    // A divider's own row is left out; its children keep their depth.
    expect(nodeCopy(["a", "b"], src).text).toBe(
      ["- Alpha", "  - one", "    a note", "    - below the divider", "  - two", "- Beta"].join("\n"),
    );
  });

  it("keeps the nodes themselves: kind, note, completion, runs and the subtree, in order", () => {
    const { trees } = nodeCopy(["a", "b"], src);
    expect(trees.map((t) => t.text)).toEqual(["Alpha", "Beta"]);
    const a = trees[0];
    expect(a.kind).toBe("checkbox");
    expect(a.boldRanges).toEqual([0, 5]);
    expect(a.children.map((c) => [c.text, c.kind])).toEqual([
      ["one", "bulletPoint"],
      ["", "line"],
      ["two", "promptDraft"],
    ]);
    expect(a.children[0]).toMatchObject({ note: "a note", isCompleted: true });
    expect(a.children[1].children.map((c) => c.text)).toEqual(["below the divider"]);
  });

  it("skips ids that are gone, and never walks a node twice", () => {
    const loop = source({ x: { text: "x", kids: ["y"] }, y: { text: "y", kids: ["x"] } });
    const { trees, text } = nodeCopy(["gone", "x"], loop);
    expect(trees).toHaveLength(1);
    expect(text).toBe("- x\n  - y");
  });
});

describe("matchCopy", () => {
  const copy = nodeCopy(["a"], source({ a: { text: "Alpha", kids: ["b"] }, b: { text: "Beta" } }));

  it("pastes nodes only while the pasteboard still holds this copy's text", () => {
    expect(matchCopy(copy, "- Alpha\n  - Beta")).toBe(copy.trees);
    expect(matchCopy(copy, "- Alpha\r\n  - Beta\r\n")).toBe(copy.trees);
    expect(matchCopy(copy, "something copied since")).toBeNull();
    expect(matchCopy(copy, "")).toBeNull();
    expect(matchCopy(null, "- Alpha\n  - Beta")).toBeNull();
    expect(matchCopy({ text: "", trees: [] }, "")).toBeNull();
  });

  it("compares line endings unified and trailing whitespace dropped", () => {
    expect(clipKey("a\r\nb\rc  \n\n")).toBe("a\nb\nc");
  });
});
