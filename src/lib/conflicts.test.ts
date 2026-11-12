import { describe, expect, it } from "vitest";
import { causeLabel, copyText, preview } from "./conflicts";

describe("causeLabel", () => {
  it("names whose edit was lost, and how", () => {
    expect(causeLabel({ record: "node", cause: "replaced" })).toBe(
      "Your edit — replaced by a newer one from another device",
    );
    expect(causeLabel({ record: "node", cause: "deleted" })).toBe(
      "Your edit — the row was deleted on another device",
    );
    expect(causeLabel({ record: "node", cause: "overwritten" })).toBe(
      "Another device's edit — replaced by yours",
    );
  });

  it("says template for a template", () => {
    for (const cause of ["replaced", "deleted", "overwritten"] as const) {
      expect(causeLabel({ record: "template", cause })).toMatch(/template/);
      expect(causeLabel({ record: "node", cause })).not.toMatch(/template/);
    }
  });
});

describe("copyText", () => {
  it("is a node's text, then its note after a blank line", () => {
    expect(copyText({ record: "node", lostText: "line", lostNote: "" })).toBe("line");
    expect(copyText({ record: "node", lostText: "line", lostNote: "a note" })).toBe("line\n\na note");
  });

  it("is a template's body, never its name", () => {
    expect(copyText({ record: "template", lostText: "Plan", lostNote: "# Plan\n- one" })).toBe(
      "# Plan\n- one",
    );
  });

  it("keeps the text exactly — newlines and leading whitespace included", () => {
    const t = "  indented\n\nsecond paragraph  ";
    expect(copyText({ record: "node", lostText: t, lostNote: "" })).toBe(t);
  });
});

describe("preview", () => {
  it("leaves short text alone", () => {
    expect(preview("short", 280)).toBe("short");
    expect(preview("x".repeat(280), 280)).toBe("x".repeat(280));
  });

  it("cuts long text with an ellipsis", () => {
    expect(preview("x".repeat(281), 280)).toBe(`${"x".repeat(280)}…`);
  });

  it("never splits an emoji", () => {
    const s = "😀".repeat(5);
    expect(preview(s, 3)).toBe("😀😀😀…");
  });
});
