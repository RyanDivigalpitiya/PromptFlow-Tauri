import { describe, expect, it } from "vitest";
import { storedPaneHeight } from "./trackerView";
import {
  chevronPress,
  discIsTwoDigit,
  dragPaneHeight,
  paneDragCommits,
  paneHeightIn,
  TRACKER_COLUMN_FLOOR,
  TRACKER_OUTLINE_FLOOR,
  TRACKER_PANE_DEFAULT,
  TRACKER_PANE_MIN,
  trackerFontPx,
  trackerLabelOf,
  trackerPaneShown,
  trackerRowSize,
} from "./trackerPane";

// The Project Tracker pane's place and size (step 3.1). qa section 29 (L1–L8) reads the same rules off
// the drawn page; these pin the pure answers.

describe("trackerPaneShown (D9)", () => {
  it("draws the pane only on a page with tracker UI, in a regular-width window, while a project counts", () => {
    expect(trackerPaneShown({ tracker: true, width: "regular", projects: 1 })).toBe(true);
    expect(trackerPaneShown({ tracker: true, width: "regular", projects: 4 })).toBe(true);
    // No counting project: no pane (there is no show / hide control, D20).
    expect(trackerPaneShown({ tracker: true, width: "regular", projects: 0 })).toBe(false);
    // An iPad's compact window (the focus pane's top strip): none.
    expect(trackerPaneShown({ tracker: true, width: "compact", projects: 3 })).toBe(false);
    // The iPhone (caps.projectTracker false), at either width: none.
    expect(trackerPaneShown({ tracker: false, width: "regular", projects: 3 })).toBe(false);
    expect(trackerPaneShown({ tracker: false, width: "compact", projects: 3 })).toBe(false);
  });
});

describe("the pane's height", () => {
  it("defaults to the mockup's fixed 338 px, as both artboards draw it — the desktop's 856 px main column and the iPad's 980 — at any window tall enough for it (the Phase 3 review)", () => {
    expect(TRACKER_PANE_DEFAULT).toBe(338);
    expect(paneHeightIn(null, 856)).toBe(338);
    expect(paneHeightIn(null, 980)).toBe(338);
    expect(paneHeightIn(null, 1056)).toBe(338);
    expect(paneHeightIn(null, 1332)).toBe(338);
    expect(paneHeightIn(null, 596)).toBe(338);
    // Shorter than 338 + 216: the outline's floor clamps it.
    expect(paneHeightIn(null, 500)).toBe(284);
  });

  // Step 8.1 (Ryan, 2026-12-14): the divider drags the pane shut, so its floor is now the smallest OPEN
  // height, 64 px (it was 96, the mockup's drag floor, when the pane never collapsed), and the column floor
  // the top dock's strip leaves follows it (280, was 312).
  it("is clamped, OPEN, to at least 64 px and to the body less the outline's floor (216 px), the pane's floor winning", () => {
    expect(TRACKER_PANE_MIN).toBe(64);
    expect(TRACKER_OUTLINE_FLOOR).toBe(216);
    // The whole column floor the top dock's strip leaves: the pane's 64, the divider and the outline's 215.
    expect(TRACKER_COLUMN_FLOOR).toBe(280);
    // The mockup's own drag ceiling: 640 in its 856 px main column.
    expect(paneHeightIn(5000, 856)).toBe(640);
    expect(paneHeightIn(10, 856)).toBe(64);
    expect(paneHeightIn(412, 856)).toBe(412);
    // A short window: the default would leave the outline under its floor.
    expect(paneHeightIn(null, 356)).toBe(140);
    // Too short for both floors: an open pane keeps its 64.
    expect(paneHeightIn(null, 256)).toBe(64);
    expect(paneHeightIn(300, 256)).toBe(64);
    expect(paneHeightIn(null, 200)).toBe(64);
  });

  it("is 0 when stored 0 — the pane dragged shut (step 8.1) — at any window, never clamped up to its floor", () => {
    for (const col of [856, 980, 356, 256, 64, 0]) expect(paneHeightIn(0, col)).toBe(0);
    // Only an exact 0 is shut: a stored height under the floor is drawn at it (storedPaneHeight never keeps one).
    expect(paneHeightIn(1, 856)).toBe(64);
  });

  it("is drawn by the grid as one clamp() over the body's own height, the same rule as paneHeightIn", () => {
    expect(trackerRowSize(null)).toBe("clamp(64px, 338px, 100% - 216px)");
    expect(trackerRowSize(412)).toBe("clamp(64px, 412px, 100% - 216px)");
    // Shut: a 0 px row, no clamp (styles.css's top dock reads min(64px, row) as its floor, 0 here).
    expect(trackerRowSize(0)).toBe("0px");
  });
});

describe("trackerFontPx (D17)", () => {
  it("is 14 px times the window's text scale, clamped to [1, 1.6]", () => {
    expect(trackerFontPx(14)).toBe(14);
    expect(trackerFontPx(9)).toBe(14);
    expect(trackerFontPx(13)).toBe(14);
    expect(trackerFontPx(20)).toBeCloseTo(20, 9);
    expect(trackerFontPx(22.4)).toBeCloseTo(22.4, 9);
    expect(trackerFontPx(28)).toBeCloseTo(22.4, 9);
    expect(trackerFontPx(40)).toBeCloseTo(22.4, 9);
  });

  it("presenting, grows with the text to its own maximum, 40 px (Ryan, 2026-12-23), and is the docked size up to 22.4", () => {
    for (const f of [9, 13, 14, 20, 22.4]) expect(trackerFontPx(f, true)).toBeCloseTo(trackerFontPx(f), 9);
    expect(trackerFontPx(28, true)).toBeCloseTo(28, 9);
    expect(trackerFontPx(40, true)).toBeCloseTo(40, 9);
  });
});

describe("what the pane draws (step 3.3)", () => {
  it("labels a node by its FIRST line (D14), the rest left out, an empty text empty", () => {
    expect(trackerLabelOf("Apollo")).toBe("Apollo");
    expect(trackerLabelOf("Apollo\nits second line\nand a third")).toBe("Apollo");
    expect(trackerLabelOf("\nonly a second line")).toBe("");
    expect(trackerLabelOf("")).toBe("");
    // Upper-casing is the stage name's CSS, never the label's: the characters are the node's own.
    expect(trackerLabelOf("alpha")).toBe("alpha");
  });

  it("draws a two-digit disc from 10 on (the mockup's .pt-d2)", () => {
    expect([1, 9, 10, 55, 99, 100].map(discIsTwoDigit)).toEqual([false, false, true, true, true, true]);
  });

  it("resolves a chevron's click per D13: collapsed expands, expanded collapses unless the title text was hit", () => {
    expect(chevronPress(false, false)).toBe("expand");
    // A collapsed chevron's title has no width, but a click that somehow names it still expands.
    expect(chevronPress(false, true)).toBe("expand");
    expect(chevronPress(true, false)).toBe("collapse");
    // The title text of an expanded chevron is the label's (Phase 4 edits it): never a collapse.
    expect(chevronPress(true, true)).toBe("label");
    expect(chevronPress(true, true, true)).toBe("label");
  });

  it("makes the title just more of the chevron while the labels are read-only (Presentation Mode, step 4.3)", () => {
    expect(chevronPress(true, true, false)).toBe("collapse");
    expect(chevronPress(true, false, false)).toBe("collapse");
    expect(chevronPress(false, true, false)).toBe("expand");
    expect(chevronPress(false, false, false)).toBe("expand");
  });
});

describe("the divider's drag (step 3.4)", () => {
  it("follows the pointer 1:1 from the height drawn at the press, clamped as the grid clamps", () => {
    // From the mockup's 338 in its 856 px main column, a 100 px drag down and a 100 px drag up.
    expect(dragPaneHeight(338, 100, 856)).toBe(438);
    expect(dragPaneHeight(338, -100, 856)).toBe(238);
    expect(dragPaneHeight(338, 0, 856)).toBe(338);
    // The outline keeps its floor (856 − 216 = 640, the mockup's ceiling); dragged all the way up the pane
    // snaps shut (step 8.1 — it used to stop at its 96 px floor).
    expect(dragPaneHeight(338, 2000, 856)).toBe(640);
    expect(dragPaneHeight(338, -2000, 856)).toBe(0);
    // A window too short for both floors: an open pane's wins.
    expect(dragPaneHeight(64, 50, 280)).toBe(64);
    expect(dragPaneHeight(96, 50, 280)).toBe(64);
    // Back from past a clamp, it follows the pointer again from where the press began.
    expect(dragPaneHeight(338, 400, 856)).toBe(640);
    expect(dragPaneHeight(338, 250, 856)).toBe(588);
  });

  it("snaps the pane shut above its 64 px open floor, and opens it again past the floor (step 8.1)", () => {
    // From the default 338: up 274 is exactly 64, still open; anything under the floor (before the rounding to
    // whole px) is shut.
    expect(dragPaneHeight(338, -274, 856)).toBe(64);
    expect(dragPaneHeight(338, -274.4, 856)).toBe(0);
    expect(dragPaneHeight(338, -275, 856)).toBe(0);
    expect(dragPaneHeight(338, -338, 856)).toBe(0);
    // Back down in the same drag: open again from the floor, 1:1 with the pointer.
    expect(dragPaneHeight(338, -200, 856)).toBe(138);
    // From shut (drawn 0): nothing until the pointer has travelled past the floor, then the floor and on.
    expect(dragPaneHeight(0, 10, 856)).toBe(0);
    expect(dragPaneHeight(0, 63, 856)).toBe(0);
    expect(dragPaneHeight(0, 63.5, 856)).toBe(0);
    expect(dragPaneHeight(0, 64, 856)).toBe(64);
    expect(dragPaneHeight(0, 300, 856)).toBe(300);
    expect(dragPaneHeight(0, 2000, 856)).toBe(640);
    // Upward from shut stays shut.
    expect(dragPaneHeight(0, -40, 856)).toBe(0);
    // A window too short for both floors: past the floor it opens at the floor.
    expect(dragPaneHeight(0, 120, 200)).toBe(64);
    // Every answer is a stored form: 0 stays 0.
    for (const h of [0, 64, 138, 640]) expect(storedPaneHeight(h)).toBe(h);
  });

  it("draws whole px, the stored form, so the release commits exactly what it drew", () => {
    // The default clamped in a fractional column (500.4 − 216 = 284.4) is fractional: the drag (up from
    // that ceiling) rounds it.
    const start = paneHeightIn(null, 500.4);
    expect(Number.isInteger(start)).toBe(false);
    for (const dy of [-1, -7, -3, -120.4, -150.6]) {
      const h = dragPaneHeight(start, dy, 500.4);
      expect(Number.isInteger(h)).toBe(true);
      expect(Math.abs(h - (start + dy))).toBeLessThanOrEqual(0.5);
      expect(storedPaneHeight(h)).toBe(h);
    }
  });

  it("commits only a press that travelled past its slop: none for a mouse, the arena's for a finger", () => {
    // A mouse: any travel commits; a still click does not.
    expect(paneDragCommits(0, 0)).toBe(false);
    expect(paneDragCommits(1, 0)).toBe(true);
    expect(paneDragCommits(-1, 0)).toBe(true);
    // A finger (SLOP_PX 6): a tap's jitter does not, a drag does, either way.
    expect(paneDragCommits(6, 6)).toBe(false);
    expect(paneDragCommits(-6, 6)).toBe(false);
    expect(paneDragCommits(7, 6)).toBe(true);
    expect(paneDragCommits(-40, 6)).toBe(true);
  });
});
