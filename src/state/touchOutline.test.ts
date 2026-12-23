// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

// The pure rules only: the recognizers' collaborators (the menus, the controller, the store
// mirror, the glyph's machine) reach Tauri at import, so they are stubbed.
vi.mock("./menus", () => ({ openRowMenu: vi.fn() }));
vi.mock("./controller", () => ({ dbg: vi.fn(), navigate: vi.fn(), visibleRows: () => [] }));
vi.mock("./dragGesture", () => ({ armGlyphHeld: vi.fn() }));
vi.mock("./mirror", () => ({ mirror: { get: () => undefined } }));
vi.mock("./collapseAnim", () => ({ endAnimNow: vi.fn(), isAnimating: () => false }));
vi.mock("./windowState", () => ({ useWindowState: { getState: () => ({ goBack: vi.fn() }) } }));

const { classifyOutlineTouch, EDGE_ZONE_PX, paneSwipeClaims, selectingText, swipeClaims, swipeCommits, withKept } = await import("./touchOutline");

/** The outline's ownership table (design-p11 §4.1.3, D11.8): what a finger press may become. */
describe("classifyOutlineTouch", () => {
  const base = { inEditable: false, inGlyph: false, rowNodeId: null as string | null, xFromLeading: 200 };

  it("gives an editable the system's long-press: no hold, no swipe — first, whatever else is true", () => {
    expect(classifyOutlineTouch({ ...base, inEditable: true })).toEqual({ hold: null, swipe: false, tap: null });
    expect(classifyOutlineTouch({ ...base, inEditable: true, inGlyph: true, rowNodeId: "a", xFromLeading: 4 })).toEqual({ hold: null, swipe: false, tap: null });
    expect(classifyOutlineTouch({ ...base, inEditable: true, rowNodeId: "a" })).toEqual({ hold: null, swipe: false, tap: null });
  });

  it("lifts from a glyph (or a prompt's bar)", () => {
    expect(classifyOutlineTouch({ ...base, inGlyph: true, rowNodeId: "a" })).toEqual({ hold: "lift", swipe: false, tap: null });
  });

  it("opens the row's menu from anywhere else on a row", () => {
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a" })).toEqual({ hold: "menu", swipe: false, tap: null });
  });

  it("holds nothing on the outline's background, an add-child row or the bottom add", () => {
    expect(classifyOutlineTouch({ ...base })).toEqual({ hold: null, swipe: false, tap: null });
  });

  it("allows the back swipe from the leading EDGE_ZONE_PX (20) on a glyph, a row or the background — inclusive", () => {
    expect(EDGE_ZONE_PX).toBe(20);
    expect(classifyOutlineTouch({ ...base, inGlyph: true, rowNodeId: "a", xFromLeading: 20 })).toEqual({ hold: "lift", swipe: true, tap: null });
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", xFromLeading: 8 })).toEqual({ hold: "menu", swipe: true, tap: null });
    expect(classifyOutlineTouch({ ...base, xFromLeading: 0 })).toEqual({ hold: null, swipe: true, tap: null });
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", xFromLeading: 20.5 })).toEqual({ hold: "menu", swipe: false, tap: null });
  });

  // Phase 12.3's row (design-p12 §4.5), directly after the editable row: while a touch selection is
  // live a tap on a row EXTENDS it, a held MEMBER's glyph lifts the block, and nothing else holds.
  const live = (member: boolean) => ({ live: true, member });
  it("while a touch selection is live: a tap on a row's text extends, and holds nothing (no menu, which would end the selection)", () => {
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", selection: live(false) })).toEqual({ hold: null, swipe: false, tap: "extend" });
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", selection: live(true) })).toEqual({ hold: null, swipe: false, tap: "extend" });
  });

  it("…a MEMBER's glyph lifts the whole block when held, and extends when tapped", () => {
    expect(classifyOutlineTouch({ ...base, inGlyph: true, rowNodeId: "a", selection: live(true) })).toEqual({ hold: "lift", swipe: false, tap: "extend" });
  });

  it("…a NON-member's glyph holds nothing and extends when tapped", () => {
    expect(classifyOutlineTouch({ ...base, inGlyph: true, rowNodeId: "a", selection: live(false) })).toEqual({ hold: null, swipe: false, tap: "extend" });
  });

  it("…a row's own button (chevron, +, zoom, ⋯) is not consumed: tap null", () => {
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", inRowButton: true, selection: live(false) })).toEqual({ hold: null, swipe: false, tap: null });
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", inRowButton: true, selection: live(true) })).toEqual({ hold: null, swipe: false, tap: null });
  });

  it("…the edge swipe is Phase 11's, and the background (no row) is Phase 11's", () => {
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", xFromLeading: 8, selection: live(false) })).toEqual({ hold: null, swipe: true, tap: "extend" });
    expect(classifyOutlineTouch({ ...base, selection: live(false) })).toEqual({ hold: null, swipe: false, tap: null });
  });

  it("…the editable row stays FIRST", () => {
    expect(classifyOutlineTouch({ ...base, inEditable: true, inGlyph: true, rowNodeId: "a", selection: live(true) })).toEqual({ hold: null, swipe: false, tap: null });
  });

  it("not live: Phase 11's rows, unchanged, whatever the member and button facts say", () => {
    const off = { live: false, member: true };
    expect(classifyOutlineTouch({ ...base, inGlyph: true, rowNodeId: "a", selection: off })).toEqual({ hold: "lift", swipe: false, tap: null });
    expect(classifyOutlineTouch({ ...base, rowNodeId: "a", selection: off, inRowButton: true })).toEqual({ hold: "menu", swipe: false, tap: null });
    expect(classifyOutlineTouch({ ...base, selection: off })).toEqual({ hold: null, swipe: false, tap: null });
  });
});

/** 11.5: when a move from the edge claims the back swipe, and when its end goes back. */
describe("swipeClaims", () => {
  it("claims a rightward first move at least twice as horizontal as vertical — 2:1 inclusive", () => {
    expect(swipeClaims(12, 0)).toBe(true);
    expect(swipeClaims(12, 6)).toBe(true);
    expect(swipeClaims(12, -6)).toBe(true);
    expect(swipeClaims(12, 6.5)).toBe(false);
    expect(swipeClaims(4, 12)).toBe(false);
  });

  it("never claims a leftward or a vertical move", () => {
    expect(swipeClaims(0, 0)).toBe(false);
    expect(swipeClaims(-12, 0)).toBe(false);
    expect(swipeClaims(0, 12)).toBe(false);
  });
});

/** The phone drawer's swipe-to-close (Phase 13, D13.25 (c)): the back swipe's rule mirrored. */
describe("paneSwipeClaims", () => {
  it("claims a LEFTWARD move at least twice as far across as down", () => {
    expect(paneSwipeClaims(-20, 5)).toBe(true);
    expect(paneSwipeClaims(-20, -10)).toBe(true);
    expect(paneSwipeClaims(-9, -6)).toBe(false);
  });

  it("never a rightward one, one less than twice as far across as down, or a vertical one", () => {
    expect(paneSwipeClaims(20, 5)).toBe(false);
    expect(paneSwipeClaims(-20, 15)).toBe(false);
    expect(paneSwipeClaims(0, -20)).toBe(false);
    expect(paneSwipeClaims(0, 0)).toBe(false);
  });
});

describe("swipeCommits", () => {
  it("goes back at 72 px when a fifth of the width is less (width 300: 72 yes, 71 no)", () => {
    expect(swipeCommits(72, 0, 0, 300)).toBe(true);
    expect(swipeCommits(71, 0, 0, 300)).toBe(false);
  });

  it("goes back at a fifth of the width when that is more (width 600: 120 yes, 119 no)", () => {
    expect(swipeCommits(120, 0, 0, 600)).toBe(true);
    expect(swipeCommits(119, 0, 0, 600)).toBe(false);
  });

  it("allows as much vertical as horizontal travel, and no more (dy = dx yes, dy = dx + 1 no)", () => {
    expect(swipeCommits(100, 100, 0, 300)).toBe(true);
    expect(swipeCommits(100, -100, 0, 300)).toBe(true);
    expect(swipeCommits(100, 101, 0, 300)).toBe(false);
  });

  it("goes back on a flick: 36 px at 0.45 px/ms over the last 80 ms (35 px or 0.44 px/ms: no)", () => {
    expect(swipeCommits(36, 0, 0.45, 1024)).toBe(true);
    expect(swipeCommits(35, 0, 0.45, 1024)).toBe(false);
    expect(swipeCommits(36, 0, 0.44, 1024)).toBe(false);
    expect(swipeCommits(50, 0, 0.125, 1024)).toBe(false);
  });

  it("never goes back leftward", () => {
    expect(swipeCommits(-200, 0, 1, 300)).toBe(false);
  });
});

/** D11.19: the grabbed row's index merged into the virtualizer's window. */
describe("withKept", () => {
  it("leaves the indexes as they are with nothing kept, or the kept one already in them", () => {
    const w = [4, 5, 6, 7];
    expect(withKept(w, null)).toBe(w);
    expect(withKept(w, 5)).toBe(w);
  });

  it("puts a kept index below, inside a gap of, or above the window in order, once", () => {
    expect(withKept([4, 5, 6], 1)).toEqual([1, 4, 5, 6]);
    expect(withKept([4, 5, 9, 10], 7)).toEqual([4, 5, 7, 9, 10]);
    expect(withKept([4, 5, 6], 40)).toEqual([4, 5, 6, 40]);
    expect(withKept([], 3)).toEqual([3]);
  });
});

/** The swipe stands down while a NON-collapsed text selection is live in the focused editable
 * (§4.1.3, design-p12 A8: the system's selection handles can sit near the leading edge). Review R8. */
describe("selectingText", () => {
  const reset = () => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    document.getSelection()?.removeAllRanges();
    document.body.innerHTML = "";
  };

  it("a textarea or an input with a range selected: true; a collapsed caret in one: false", () => {
    for (const tag of ["textarea", "input"] as const) {
      reset();
      const el = document.createElement(tag);
      el.value = "some words here";
      document.body.appendChild(el);
      el.focus();
      el.setSelectionRange(5, 10);
      expect(selectingText(), tag).toBe(true);
      el.setSelectionRange(5, 5);
      expect(selectingText(), tag).toBe(false);
    }
  });

  it("a contenteditable with a range inside it: true; collapsed, or a range anchored outside it: false", () => {
    reset();
    const ed = document.createElement("div");
    ed.contentEditable = "true";
    ed.textContent = "child of the prompt";
    const outside = document.createElement("p");
    outside.textContent = "elsewhere";
    document.body.append(ed, outside);
    ed.focus();
    const sel = document.getSelection()!;
    const range = (node: Node, a: number, b: number) => {
      const r = document.createRange();
      r.setStart(node, a);
      r.setEnd(node, b);
      sel.removeAllRanges();
      sel.addRange(r);
    };
    range(ed.firstChild!, 6, 8);
    expect(selectingText()).toBe(true);
    range(ed.firstChild!, 6, 6);
    expect(selectingText()).toBe(false);
    range(outside.firstChild!, 0, 4);
    expect(selectingText()).toBe(false);
  });

  it("nothing focused, or a plain element focused: false", () => {
    reset();
    expect(selectingText()).toBe(false);
    const b = document.createElement("button");
    document.body.appendChild(b);
    b.focus();
    expect(selectingText()).toBe(false);
  });
});
