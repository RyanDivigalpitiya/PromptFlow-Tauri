import { describe, expect, it, vi } from "vitest";

// The pure rules only: the recognizers' collaborators (the menus, the controller, the store
// mirror, the glyph's machine) reach Tauri at import, so they are stubbed.
vi.mock("./menus", () => ({ openRowMenu: vi.fn() }));
vi.mock("./controller", () => ({ dbg: vi.fn(), visibleRows: () => [] }));

const { classifyOutlineTouch, EDGE_ZONE_PX } = await import("./touchOutline");

/** The outline's ownership table (design-p11 §4.1.3, D11.8): what a finger press may become. */
describe("classifyOutlineTouch", () => {
  const base = { inEditable: false, inGlyph: false, rowNodeId: null as string | null, xFromLeading: 200 };

  it("gives an editable the system's long-press: no hold, no swipe — first, whatever else is true", () => {
    expect(classifyOutlineTouch({ ...base, inEditable: true })).toEqual({ hold: null, swipe: false });
    expect(classifyOutlineTouch({ ...base, inEditable: true, inGlyph: true, rowNodeId: "a", xFromLeading: 4 })).toEqual({ hold: null, swipe: false });
    expect(classifyOutlineTouch({ ...base, inEditable: true, rowNodeId: "a" })).toEqual({ hold: null, swipe: false });
  });

  it("lifts from a glyph (or a prompt's bar)", () => {
    expect(classifyOutlineTouch({ ...base, inGlyph: true, rowNodeId: "a" })).toEqual({ hold: "lift", swipe: false });
  });

  it("opens the row's menu from anywhere else on a row", () => {
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a" })).toEqual({ hold: "menu", swipe: false });
  });

  it("holds nothing on the outline's background, an add-child row or the bottom add", () => {
    expect(classifyOutlineTouch({ ...base })).toEqual({ hold: null, swipe: false });
  });

  it("allows the back swipe from the leading EDGE_ZONE_PX (20) on a glyph, a row or the background — inclusive", () => {
    expect(EDGE_ZONE_PX).toBe(20);
    expect(classifyOutlineTouch({ ...base, inGlyph: true, rowNodeId: "a", xFromLeading: 20 })).toEqual({ hold: "lift", swipe: true });
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", xFromLeading: 8 })).toEqual({ hold: "menu", swipe: true });
    expect(classifyOutlineTouch({ ...base, xFromLeading: 0 })).toEqual({ hold: null, swipe: true });
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", xFromLeading: 20.5 })).toEqual({ hold: "menu", swipe: false });
  });
});
