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
  TOPBAR_GROUP_GAP_PX,
  TOPBAR_PAD_RIGHT_PX,
  TOPBAR_PILL,
  topbarFitScale,
  topbarPillsEm,
  topbarTouchScale,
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

/** The strips mobile draws (Play only where the tracker pane can be: an iPad window of 700 px and up). */
const PHONE = { present: false, undo: true, play: false, sync: true };
const PAD = { present: false, undo: true, play: true, sync: true };
const SLIM = { present: false, undo: false, play: false, sync: true };
const STRIPS = [PHONE, PAD, SLIM, { ...PHONE, sync: false }, { ...SLIM, sync: false }];
/** What a strip needs across at scale `s` in a window `w` wide, built from the exported constants alone. */
const stripNeeds = (s: number, w: number, strip: typeof PHONE, padLeft: number) =>
  topbarPillsEm(strip) * topbarTouchScale(w) * 16 * s + 2 * TOPBAR_GROUP_GAP_PX + padLeft + TOPBAR_PAD_RIGHT_PX;
const fit = (s: number, w: number, strip: typeof PHONE, padLeft = 14) => topbarFitScale(s, w, topbarPillsEm(strip) * topbarTouchScale(w), padLeft);

describe("the TopBar fits the window (Phase 13, D13.2; the pills, 2026-12-19)", () => {
  it("is never above the font's scale", () => {
    for (const s of [1, 1.2, 1.5, 1.8]) for (const w of [320, 375, 420, 1024, 1400]) for (const strip of STRIPS) expect(fit(s, w, strip)).toBeLessThanOrEqual(s);
  });

  it("leaves the default look alone: 1 at scale 1 for every phone width from 360, the iPad's windows from 320, and 40 px or more left for the drilled title on Ryan's phone", () => {
    for (let w = 360; w <= 1400; w += 1) expect(fit(1, w, PHONE)).toBe(1);
    for (let w = 320; w < 420; w += 1) expect(fit(1, w, SLIM)).toBe(1);
    for (let w = 700; w <= 1400; w += 5) expect(fit(1, w, PAD)).toBe(1);
    expect(382 - stripNeeds(1, 382, PHONE, 14)).toBeGreaterThanOrEqual(40); // the Duo's outer display
    expect(375 - stripNeeds(1, 375, PHONE, 14)).toBeGreaterThanOrEqual(40);
    expect(420 - stripNeeds(1, 420, PHONE, 14)).toBeGreaterThanOrEqual(40);
  });

  it("fits the pills and the insets for every width 320–1400 and scale 1–1.8, with or without the window controls", () => {
    for (let w = 320; w <= 1400; w += 4)
      for (const strip of STRIPS)
        for (const padLeft of [14, 72])
          for (let s = 1; s <= 1.8001; s += 0.05) expect(stripNeeds(fit(s, w, strip, padLeft), w, strip, padLeft)).toBeLessThanOrEqual(w + 1e-6);
  });

  it("grows with the font up to the same limit on either side of the line where the pills get larger", () => {
    const em = (w: number) => fit(1.8, w, PHONE) * topbarTouchScale(w);
    expect(em(420)).toBeGreaterThanOrEqual(em(419));
    expect(em(420) - em(419)).toBeLessThan(0.01);
  });

  it("is lowered by a wider left inset (the iPadOS window controls)", () => {
    expect(fit(1.8, 420, PHONE, 60)).toBeLessThan(fit(1.8, 420, PHONE, 14));
  });

  it("counts Play alone while presenting, whatever else the strip would show", () => {
    expect(topbarPillsEm({ ...PAD, present: true })).toBeCloseTo(2 * TOPBAR_PILL.end + TOPBAR_PILL.icon.play, 6);
  });

  it("its constants are styles.css's: the pills' paddings and icons, the strip's gap and its right inset, and the mobile strip's 14 px left floor", () => {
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
    const em = (v: string) => {
      expect(v).toMatch(/^-?[\d.]+em$/);
      return parseFloat(v);
    };
    const P = TOPBAR_PILL;
    expect(em(decl(".tb-pill", "--tb-end"))).toBe(P.end);
    expect(em(decl(".tb-pill", "--tb-pad-x"))).toBe(P.padRightPill);
    expect(em(decl(".topbar-left .tb-pill", "--tb-pad-x"))).toBe(P.padLeftPill);
    expect(em(decl(".topbar .tb-pill .tb-undo", "padding-right"))).toBe(P.undoPad);
    expect(decl(".topbar .tb-pill .tb-redo", "padding-inline").split(" ").map(em)).toEqual([P.undoPad, P.beforeRule]);
    expect(em(decl(".topbar .tb-pill .tb-rule + .bar-btn", "padding-left"))).toBe(P.afterRule);
    expect(decl(".topbar .tb-pill .sync-indicator", "padding-inline").split(" ").map(em)).toEqual([P.cloudBefore, P.cloudAfter]);
    // Each icon's box, its side margins (a trim) included, at either state of the ones that swap.
    const box = (sel: string) => {
      const b = body(sel);
      const m = /\n\s*margin:\s*0 (-?[\d.]+em)/.exec(b);
      return em(decl(sel, "width")) + 2 * (m ? parseFloat(m[1]) : 0);
    };
    const boxes: [string, number][] = [
      [".tb-ico-back,\n.tb-ico-fwd", P.icon.chevron],
      [".tb-ico-home", P.icon.home],
      [".tb-ico-undo", P.icon.undo],
      [".tb-ico-redo", P.icon.redo],
      [".tb-ico-play", P.icon.play],
      [".tb-ico-sidebar", P.icon.sidebar],
      [".tb-ico-sidebar-open", P.icon.sidebar],
      [".tb-ico-eye-hidden", P.icon.eye],
      [".tb-ico-eye", P.icon.eye],
      [".tb-ico-prompt", P.icon.prompt],
      [".tb-ico-cloud", P.icon.cloud],
      [".tb-ico-cloud-plain", P.icon.cloud],
      [".tb-ico-gear", P.icon.gear],
    ];
    for (const [sel, want] of boxes) expect(box(sel), sel).toBeCloseTo(want, 5);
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
