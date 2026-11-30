import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  askScale,
  fitScale,
  MENU_EDGE_PX,
  menuScale,
  SYNC_POPOVER_FIT_EM,
  syncPopoverScale,
  TOPBAR_BTN_EM,
  TOPBAR_BTN_GAP_PX,
  TOPBAR_GROUP_GAP_PX,
  TOPBAR_PAD_RIGHT_PX,
  topbarFitScale,
  TPL_ACTIONS_FIT_EM,
  tplSheetScale,
  UNDO_MIN_WIDTH,
  undoInTopbar,
} from "./chromeFit";

describe("the chrome's scale, capped by the window (M0)", () => {
  it("keeps the scale wherever there is room", () => {
    expect(askScale(1.5, 1024)).toBe(1.5);
    expect(menuScale(2.2, 1024)).toBe(2.2);
    expect(askScale(1, 375)).toBe(1);
  });

  it("caps it where the window is narrower than the surface needs", () => {
    // The ask at the font's cap (2.2) in a 375px window: 17.5em of 375px.
    expect(askScale(2.2, 375)).toBeCloseTo(375 / (17.5 * 16), 6);
    // The menu's 208px panel at that scale would be 458px: capped to the window less 16.
    expect(menuScale(2.2, 375) * 208).toBeCloseTo(375 - 16, 6);
    expect(menuScale(2.2, 390) * 208).toBeLessThanOrEqual(390 - 16);
  });

  it("caps nothing for a width or a need it cannot use", () => {
    expect(fitScale(2, 0, 13)).toBe(2);
    expect(fitScale(2, Number.NaN, 13)).toBe(2);
    expect(fitScale(2, 400, 0)).toBe(2);
  });
});

/** What a strip of `n` buttons at scale `s` needs across, built from the exported constants alone:
 * the buttons, the gaps inside the two groups, the two gaps between the three parts, and both insets. */
const stripNeeds = (s: number, n: number, padLeft: number) =>
  n * TOPBAR_BTN_EM * 16 * s + TOPBAR_BTN_GAP_PX * (n - 2) + 2 * TOPBAR_GROUP_GAP_PX + padLeft + TOPBAR_PAD_RIGHT_PX;

describe("the TopBar fits the window (Phase 13, D13.2)", () => {
  it("is never above the font's scale", () => {
    for (const s of [1, 1.2, 1.5, 1.8]) for (const w of [320, 375, 420, 1024, 1400]) for (const n of [7, 8, 9, 10]) expect(topbarFitScale(s, w, n, 14)).toBeLessThanOrEqual(s);
  });

  it("leaves the default look alone: 1 at scale 1, 7–10 buttons and a 14 px inset, from 375 to 1400", () => {
    for (let w = 375; w <= 1400; w += 5) for (const n of [7, 8, 9, 10]) expect(topbarFitScale(1, w, n, 14)).toBe(1);
  });

  it("at scale 1.8 with 10 buttons it is 1.15 / 1.21 / 1.25 / 1.32 / 1.40 at 375 / 390 / 402 / 420 / 440 (the phones, M C)", () => {
    const want: [number, number][] = [
      [375, 1.15],
      [390, 1.21],
      [402, 1.25],
      [420, 1.32],
      [440, 1.4],
    ];
    for (const [w, v] of want) expect(Math.abs(topbarFitScale(1.8, w, 10, 14) - v)).toBeLessThanOrEqual(0.005);
  });

  it("is 0.94 in a 320 px window even at the default font (where the gear was 2 px past the edge)", () => {
    expect(Math.abs(topbarFitScale(1, 320, 10, 14) - 0.94)).toBeLessThanOrEqual(0.005);
  });

  it("fits the buttons, their gaps and the insets for every width 320–1400, n 7–10 and scale 1–1.8", () => {
    for (let w = 320; w <= 1400; w += 4)
      for (const n of [7, 8, 9, 10])
        for (let s = 1; s <= 1.8001; s += 0.05) {
          const fit = topbarFitScale(s, w, n, 14);
          expect(stripNeeds(fit, n, 14)).toBeLessThanOrEqual(w + 1e-6);
        }
  });

  it("is lowered by a wider left inset (the iPadOS window controls)", () => {
    expect(topbarFitScale(1.8, 420, 10, 60)).toBeLessThan(topbarFitScale(1.8, 420, 10, 14));
    expect(stripNeeds(topbarFitScale(1.8, 420, 10, 60), 10, 60)).toBeLessThanOrEqual(420 + 1e-6);
  });

  it("its constants are styles.css's: .bar-btn's width, the groups' gap, the strip's gap and its right inset, and the mobile strip's 14 px left floor", () => {
    const css = readFileSync(join(__dirname, "..", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const body = (selector: string) => {
      const at = css.indexOf(`\n${selector} {`);
      expect(at, `no "${selector}" rule in styles.css`).toBeGreaterThanOrEqual(0);
      return css.slice(at, css.indexOf("}", at));
    };
    const decl = (selector: string, prop: string) => {
      const m = new RegExp(`\\n\\s*${prop}\\s*:\\s*([^;]+);`).exec(body(selector));
      expect(m, `${selector} declares no ${prop}`).not.toBeNull();
      return (m as RegExpExecArray)[1].trim();
    };
    expect(decl(".bar-btn", "width")).toBe(`${TOPBAR_BTN_EM}em`);
    expect(decl(".topbar-left,\n.topbar-right", "gap")).toBe(`${TOPBAR_BTN_GAP_PX}px`);
    expect(decl(".topbar", "gap")).toBe(`${TOPBAR_GROUP_GAP_PX}px`);
    // `padding: 0 <right> 0 <left>` — the right is the strip's right inset on every platform.
    expect(decl(".topbar", "padding").split(/\s+/)[1]).toBe(`${TOPBAR_PAD_RIGHT_PX}px`);
    // The mobile strip's left inset is max(14px, --pf-wc-left): TopBar passes max(14, wcLeft).
    expect(decl(':root[data-platform="mobile"] .topbar', "padding-left")).toBe("max(14px, var(--pf-wc-left, 0px))");
  });
});

describe("Undo / Redo in the TopBar (Phase 13, D13.3)", () => {
  it("keeps Phase 12's 420 px rule without everyWidth: 419 → hidden, 420 → shown", () => {
    expect(UNDO_MIN_WIDTH).toBe(420);
    expect(undoInTopbar(419, false)).toBe(false);
    expect(undoInTopbar(419.98, false)).toBe(false);
    expect(undoInTopbar(420, false)).toBe(true);
    expect(undoInTopbar(1024, false)).toBe(true);
  });

  it("shows them at every width on the phone (everyWidth)", () => {
    for (const w of [0, 320, 375, 402, 419, 420, 1100]) expect(undoInTopbar(w, true)).toBe(true);
  });
});

describe("the sync popover fits (Phase 13, D13.4)", () => {
  it("is never wider than the window less 8 px a side at the font's cap", () => {
    expect(SYNC_POPOVER_FIT_EM * 16).toBe(300);
    for (let w = 320; w <= 1400; w += 4) expect(300 * syncPopoverScale(1.8, w)).toBeLessThanOrEqual(w - 2 * MENU_EDGE_PX + 1e-6);
  });

  it("is unchanged at scale 1 from 316 px up", () => {
    for (let w = 316; w <= 1400; w += 4) expect(syncPopoverScale(1, w)).toBe(1);
  });
});

describe("the template sheet's actions row fits the phone (Phase 13, D13.21)", () => {
  it("is min(ss, width / 204): 1.838 at 375, 1.912 at 390, 2.059 at 420, and ss itself at 1032 (an iPad width)", () => {
    expect(TPL_ACTIONS_FIT_EM * 16).toBe(204);
    const want: [number, number][] = [
      [375, 1.838],
      [390, 1.912],
      [420, 2.059],
    ];
    for (const [w, v] of want) expect(Math.abs(tplSheetScale(2.2, w) - v)).toBeLessThanOrEqual(0.005);
    expect(tplSheetScale(2.2, 1032)).toBe(2.2);
    expect(tplSheetScale(1, 375)).toBe(1);
  });
});
