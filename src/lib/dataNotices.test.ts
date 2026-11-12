import { describe, expect, it } from "vitest";
import { exportNotice, importNotice, type TemplateImport } from "./dataNotices";

const imported = (nodes: number, templates: Partial<TemplateImport> = {}) =>
  importNotice({
    imported: nodes,
    collapsed: [],
    templates: { imported: 0, unchanged: 0, skipped: 0, ...templates },
  });

describe("importNotice", () => {
  it("says only the nodes for a file with no templates (the SwiftUI app's, an archive)", () => {
    expect(imported(12)).toBe("Imported 12 nodes.");
    expect(imported(1)).toBe("Imported 1 node.");
  });

  it("says how many templates it wrote", () => {
    expect(imported(12, { imported: 3 })).toBe("Imported 12 nodes and 3 templates.");
    expect(imported(12, { imported: 1 })).toBe("Imported 12 nodes and 1 template.");
  });

  it("says when the rest were already here", () => {
    expect(imported(12, { imported: 2, unchanged: 5 })).toBe(
      "Imported 12 nodes and 2 templates (5 more already up to date).",
    );
    expect(imported(12, { unchanged: 5 })).toBe(
      "Imported 12 nodes; all 5 of its templates were already up to date.",
    );
    expect(imported(12, { unchanged: 1 })).toBe(
      "Imported 12 nodes; its template was already up to date.",
    );
  });

  it("counts what it skipped", () => {
    expect(imported(4, { imported: 1, skipped: 1 })).toBe(
      "Imported 4 nodes and 1 template. Skipped 1 unreadable or invalid template.",
    );
    expect(imported(4, { skipped: 3 })).toBe(
      "Imported 4 nodes. Skipped 3 unreadable or invalid templates.",
    );
  });
});

describe("exportNotice", () => {
  it("names the templates only when there are some", () => {
    expect(exportNotice({ nodes: 30, templates: 0 })).toBe("Exported 30 nodes.");
    expect(exportNotice({ nodes: 30, templates: 2 })).toBe("Exported 30 nodes and 2 templates.");
    expect(exportNotice({ nodes: 1, templates: 1 })).toBe("Exported 1 node and 1 template.");
  });
});
