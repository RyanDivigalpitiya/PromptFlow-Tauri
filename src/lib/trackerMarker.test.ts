import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chevronBodyCentre, CHEVRON_POINT_EM, markerDropCommits, nearestChevron } from "./trackerMarker";

// Presentation Mode's current marker (Project Tracker step 5.8, D15): where a drag snaps and whether its release
// stores anything. qa section 31's K checks drive the same rules through the pane.

describe("where the marker snaps", () => {
  it("centres under a chevron's body: the cell less its point", () => {
    expect(chevronBodyCentre(100, 64, 12)).toBe(126);
    expect(chevronBodyCentre(0, 252.58, 12)).toBeCloseTo(120.29, 2);
    // The point is the pane's 12 / 14 em, the same length the row under a chevron leaves out on its right.
    expect(CHEVRON_POINT_EM).toBe(12 / 14);
    const css = readFileSync(join(__dirname, "..", "components", "ProjectTracker.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const under = /\.tracker-under\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(under).toMatch(/padding-right:\s*calc\(12em \/ 14\)/);
  });

  it("is the chevron whose body centre is nearest the pointer, across only", () => {
    const centres = [26, 120, 214, 300];
    expect(nearestChevron(centres, 26)).toBe(0);
    expect(nearestChevron(centres, 72)).toBe(0);
    expect(nearestChevron(centres, 74)).toBe(1);
    expect(nearestChevron(centres, 256)).toBe(2);
    expect(nearestChevron(centres, 258)).toBe(3);
    // Beyond either end: the end chevron.
    expect(nearestChevron(centres, -500)).toBe(0);
    expect(nearestChevron(centres, 5000)).toBe(3);
  });

  it("takes the first of two equally near, and none when there is no chevron", () => {
    expect(nearestChevron([10, 30], 20)).toBe(0);
    expect(nearestChevron([10, 30, 30], 30)).toBe(1);
    expect(nearestChevron([], 0)).toBe(-1);
  });
});

describe("what a release stores", () => {
  it("stores only a press that travelled across further than the slop", () => {
    // A mouse: any travel across.
    expect(markerDropCommits(0, 0)).toBe(false);
    expect(markerDropCommits(0.5, 0)).toBe(true);
    expect(markerDropCommits(-1, 0)).toBe(true);
    // A finger: past the touch arena's slop.
    expect(markerDropCommits(6, 6)).toBe(false);
    expect(markerDropCommits(-6, 6)).toBe(false);
    expect(markerDropCommits(6.5, 6)).toBe(true);
    expect(markerDropCommits(-7, 6)).toBe(true);
  });
});
