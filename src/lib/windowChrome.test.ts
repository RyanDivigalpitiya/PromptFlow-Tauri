// @vitest-environment happy-dom
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { barPressKeepsCaret, keepCaretOnBarPress, RESIZE_SETTLE_MS, viewportHeightCss, viewportWidthCss, visibleBoxOf, wcLeftCss, wcLeftPx } from "./windowChrome";

// The window controls' measurement reaches Tauri: stubbed, answering whatever `insets` holds now.
const insets = vi.hoisted(() => ({ left: 72 as number }));
vi.mock("./api", () => ({ api: { windowChromeInsets: () => Promise.resolve({ left: insets.left, top_overlap: 0, raw: [0, 0, 0, 0] }) } }));

/** A press target that answers `closest` the way a DOM element would: `control` is the
 * selector-matching ancestor it sits in, if any. */
const at = (control: string | null) => ({
  closest: (selector: string) => (control !== null && selector.split(", ").includes(control) ? {} : null),
});

describe("a press on the bare strip (mobile: no drag region)", () => {
  it("keeps the caret for a primary press on the strip itself", () => {
    expect(barPressKeepsCaret({ button: 0, target: at(null) })).toBe(true);
  });

  it("leaves a press on a control inside the strip to the control", () => {
    for (const c of ["button", "input", "a", "[contenteditable]", "textarea", "select", "label"]) {
      expect(barPressKeepsCaret({ button: 0, target: at(c) })).toBe(false);
    }
  });

  it("leaves any other button's press alone (a right-click is the system's)", () => {
    expect(barPressKeepsCaret({ button: 2, target: at(null) })).toBe(false);
    expect(barPressKeepsCaret({ button: 1, target: at(null) })).toBe(false);
  });

  it("never prevents a press it cannot place", () => {
    expect(barPressKeepsCaret({ button: 0, target: null })).toBe(false);
    expect(barPressKeepsCaret({ button: 0, target: {} })).toBe(false);
  });

  it("prevents the mousedown's default exactly when it keeps the caret", () => {
    let prevented = 0;
    const press = (button: number, control: string | null) =>
      keepCaretOnBarPress({ button, target: at(control), preventDefault: () => void prevented++ });
    press(0, null);
    press(0, "button");
    press(2, null);
    expect(prevented).toBe(1);
  });
});

describe("the window controls' inset", () => {
  it("is the measured footprint in whole page px", () => {
    expect(wcLeftCss({ left: 72, top_overlap: 20, raw: [0, 24, 72, 44] })).toBe("72px");
    expect(wcLeftCss({ left: 71.6 })).toBe("72px");
  });

  it("is 0 for no controls, a negative or a non-number, and no answer", () => {
    expect(wcLeftPx({ left: 71.6 })).toBe(72);
    expect(wcLeftPx({ left: -5 })).toBe(0);
    expect(wcLeftPx(null)).toBe(0);
    expect(wcLeftCss({ left: 0 })).toBe("0px");
    expect(wcLeftCss({ left: -5 })).toBe("0px");
    expect(wcLeftCss({ left: Number.NaN })).toBe("0px");
    expect(wcLeftCss({})).toBe("0px");
    expect(wcLeftCss(null)).toBe("0px");
    expect(wcLeftCss(undefined)).toBe("0px");
  });

  it("is re-measured once a resize settles, not on every frame of it", () => {
    expect(RESIZE_SETTLE_MS).toBeGreaterThanOrEqual(100);
    expect(RESIZE_SETTLE_MS).toBeLessThanOrEqual(250);
  });
});

describe("the page's height (--pf-vh)", () => {
  it("is innerHeight in whole px", () => {
    expect(viewportHeightCss(1324)).toBe("1324px");
    expect(viewportHeightCss(667.5)).toBe("668px");
  });

  it("is 0 for a height that is not one, never NaN", () => {
    expect(viewportHeightCss(Number.NaN)).toBe("0px");
    expect(viewportHeightCss(-5)).toBe("0px");
  });
});

describe("the page's width (--pf-vw, Phase 15, D15.5)", () => {
  it("is innerWidth in whole px — the Duo's outer page 382 in its 466 pt window, its open page 867 in 951", () => {
    expect(viewportWidthCss(382)).toBe("382px");
    expect(viewportWidthCss(867)).toBe("867px");
    expect(viewportWidthCss(668.5)).toBe("669px");
  });

  it("is 0 for a width that is not one, never NaN", () => {
    expect(viewportWidthCss(Number.NaN)).toBe("0px");
    expect(viewportWidthCss(0)).toBe("0px");
    expect(viewportWidthCss(-1)).toBe("0px");
  });
});

describe("the visible part of the page (attack-p2-1 m2)", () => {
  it("is the visual viewport, above the shortcuts bar or the keyboard", () => {
    expect(visibleBoxOf({ offsetLeft: 0, offsetTop: 0, width: 1032, height: 1273 }, 1032, 1324)).toEqual({ left: 0, top: 0, width: 1032, height: 1273 });
    expect(visibleBoxOf({ offsetLeft: 0, offsetTop: 120, width: 1032, height: 700 }, 1032, 1324)).toEqual({ left: 0, top: 120, width: 1032, height: 700 });
  });

  it("is the whole window where there is no visual viewport, or it answers nothing usable", () => {
    const whole = { left: 0, top: 0, width: 800, height: 600 };
    expect(visibleBoxOf(null, 800, 600)).toEqual(whole);
    expect(visibleBoxOf(undefined, 800, 600)).toEqual(whole);
    expect(visibleBoxOf({ offsetLeft: 0, offsetTop: 0, width: 0, height: 600 }, 800, 600)).toEqual(whole);
    expect(visibleBoxOf({ offsetLeft: 0, offsetTop: Number.NaN, width: 800, height: 600 }, 800, 600)).toEqual(whole);
  });
});

/** Phase 13 (D13.2): the window's size as `installWindowChrome`'s settled re-reads publish it, and the
 * two hooks over it. `caps` is read once from the page's stamps, so this block loads a FRESH module
 * graph (React with it) under `<html data-platform="mobile">`; the pure tests above keep the desktop's. */
describe("the window's settled size and the controls' inset (Phase 13, D13.2)", () => {
  type WC = typeof import("./windowChrome");
  let wc: WC;
  let React: typeof import("react");
  let client: typeof import("react-dom/client");
  let width = 1000;
  const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  /** A component reading both hooks with `enabled`, counting its renders. */
  const probe = (enabled: boolean) => {
    const seen = { renders: 0, w: -1, left: -1 };
    function Probe() {
      seen.w = wc.useWindowWidth(enabled);
      seen.left = wc.useChromeLeft(enabled);
      seen.renders += 1;
      return null;
    }
    const root = client.createRoot(document.createElement("div"));
    return { seen, mount: () => React.act(() => root.render(React.createElement(Probe))), unmount: () => React.act(() => root.unmount()) };
  };

  beforeAll(async () => {
    vi.resetModules();
    document.documentElement.setAttribute("data-platform", "mobile");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => width });
    React = await import("react");
    client = await import("react-dom/client");
    wc = await import("./windowChrome");
  });
  afterAll(() => {
    document.documentElement.removeAttribute("data-platform");
    delete (window as { innerWidth?: number }).innerWidth;
    vi.resetModules();
  });

  it("useWindowWidth(false) and useChromeLeft(false) add no listener and answer 0 — and nothing they hear re-renders them", async () => {
    const spy = vi.spyOn(window, "addEventListener");
    const p = probe(false);
    await p.mount();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(p.seen).toMatchObject({ w: 0, left: 0 });
    const renders = p.seen.renders;
    // The store then publishes (the chrome installed, a resize, the controls measured): no re-render.
    wc.installWindowChrome();
    width = 640;
    window.dispatchEvent(new Event("resize"));
    await wait(RESIZE_SETTLE_MS + 60);
    expect(wc.windowSizeNow()?.w).toBe(640);
    expect(p.seen.renders).toBe(renders);
    expect(p.seen).toMatchObject({ w: 0, left: 0 });
    await p.unmount();
  });

  it("publishes from keepHeight's three reads — the event, a frame later, and once the resize has rested — so a width that arrives with no event after it is still seen", async () => {
    const got: number[] = [];
    const off = wc.subscribeWindowSize(() => got.push(wc.windowSizeNow()?.w ?? -1));
    width = 400;
    window.dispatchEvent(new Event("resize"));
    expect(got).toEqual([400]); // at the event
    width = 375; // no event: iOS's late width (V0)
    await frame();
    await frame();
    expect(got).toEqual([400, 375]); // a frame later
    width = 360; // and again, still no event
    await wait(RESIZE_SETTLE_MS + 60);
    expect(got).toEqual([400, 375, 360]); // once it has rested
    window.dispatchEvent(new Event("resize")); // the same size again: nothing published
    await wait(RESIZE_SETTLE_MS + 60);
    expect(got).toEqual([400, 375, 360]);
    // --pf-vw (D15.5) is written by the same reads: the late width, with no event of its own.
    expect(document.documentElement.style.getPropertyValue("--pf-vw")).toBe("360px");
    off();
  });

  it("useWindowWidth(true) follows the settled width, and useChromeLeft(true) the measured inset", async () => {
    const p = probe(true);
    await p.mount();
    expect(p.seen.w).toBe(360);
    expect(p.seen.left).toBe(72); // the install's measurement (the stub answers 72)
    insets.left = 0;
    width = 420;
    await React.act(async () => {
      window.dispatchEvent(new Event("resize"));
      await wait(RESIZE_SETTLE_MS + 60);
    });
    expect(p.seen.w).toBe(420);
    expect(p.seen.left).toBe(0); // re-measured once the resize settled
    await p.unmount();
  });
});

