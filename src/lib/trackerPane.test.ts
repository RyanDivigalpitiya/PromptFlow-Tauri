import { describe, expect, it } from "vitest";
import {
  paneHeightIn,
  TRACKER_OUTLINE_FLOOR,
  TRACKER_PANE_DEFAULT,
  TRACKER_PANE_MIN,
  trackerFontPx,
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
  it("defaults to the mockup's 338 px of an 856 px main column, as a share of it", () => {
    expect(TRACKER_PANE_DEFAULT).toEqual({ px: 338, of: 856 });
    expect(paneHeightIn(null, 856)).toBe(338);
    expect(paneHeightIn(null, 1056)).toBeCloseTo((1056 * 338) / 856, 9);
    expect(paneHeightIn(null, 596)).toBeCloseTo((596 * 338) / 856, 9);
  });

  it("is clamped to at least 96 px and to the body less the outline's floor (216 px), the pane's floor winning", () => {
    expect(TRACKER_PANE_MIN).toBe(96);
    expect(TRACKER_OUTLINE_FLOOR).toBe(216);
    // The mockup's own drag ceiling: 640 in its 856 px main column.
    expect(paneHeightIn(5000, 856)).toBe(640);
    expect(paneHeightIn(10, 856)).toBe(96);
    expect(paneHeightIn(412, 856)).toBe(412);
    // A short window: the default share would leave the outline under its floor.
    expect(paneHeightIn(null, 356)).toBe(140);
    // Too short for both floors: the pane keeps its 96.
    expect(paneHeightIn(null, 256)).toBe(96);
    expect(paneHeightIn(300, 256)).toBe(96);
  });

  it("is drawn by the grid as one clamp() over the body's own height, the same rule as paneHeightIn", () => {
    expect(trackerRowSize(null)).toBe("clamp(96px, 100% * 338 / 856, 100% - 216px)");
    expect(trackerRowSize(412)).toBe("clamp(96px, 412px, 100% - 216px)");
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
});
