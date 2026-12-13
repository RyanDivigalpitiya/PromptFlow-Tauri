// @vitest-environment happy-dom
// Phase 15 (design-p15 D15.6): the outline's place across a change of the page's width — the pure
// rules, and the installed anchor driven as the iPhone Duo drives it (the rows rewrapping when the page
// narrows from 867 to 382, the width settling, a field focused or not). The phone-only gate is
// platform.test.ts's (`caps.outlineAnchor`); the real outline in WebKit is qa 27 A1's.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANCHOR_HOLD_MS, ANCHOR_SETTLE_MS, anchorScrollTop, anchorStats, installOutlineAnchor, mayRecord, topAnchor, type RowExtent } from "./outlineAnchor";

/** Rows of the given heights from a 12 px top inset (the virtualizer's paddingStart), keyed r0, r1, …. */
const rowsOf = (heights: number[]): RowExtent[] => {
  let y = 12;
  return heights.map((h, i) => {
    const r = { key: `r${i}`, start: y, end: y + h };
    y += h;
    return r;
  });
};

describe("the anchor's pure rules", () => {
  const rows = rowsOf([25, 25, 50, 25, 75, 25]);

  it("the top visible row is the first whose end is below scrollTop, and its offset is its top less scrollTop", () => {
    expect(topAnchor(rows, 0)).toEqual({ key: "r0", offset: 12 });
    expect(topAnchor(rows, 36), "r0 (12–37) has a pixel left").toEqual({ key: "r0", offset: -24 });
    expect(topAnchor(rows, 37), "r0 ends at 37: wholly above").toEqual({ key: "r1", offset: 0 });
    expect(topAnchor(rows, 38)).toEqual({ key: "r1", offset: -1 });
    expect(topAnchor(rows, 80), "r2 (62–112) partly above").toEqual({ key: "r2", offset: -18 });
    expect(topAnchor(rows, 500)).toBeNull();
    expect(topAnchor([], 0)).toBeNull();
  });

  it("the scrollTop that puts a row back at its offset, within the scroller's range", () => {
    expect(anchorScrollTop(400, -18, 10_000)).toBe(418);
    expect(anchorScrollTop(400, 30, 10_000)).toBe(370);
    expect(anchorScrollTop(12, 12, 10_000), "the first row at the top inset").toBe(0);
    expect(anchorScrollTop(5000, 0, 1200), "clamped to the range's end").toBe(1200);
    expect(anchorScrollTop(10, 40, 1200), "never above its start").toBe(0);
    expect(anchorScrollTop(400, 0, -5), "no range at all").toBe(0);
  });

  it("records only with no field focused, at the record's width, and never while it restores", () => {
    expect(mayRecord({ editing: false, width: 867, anchorWidth: null, restoring: false })).toBe(true);
    expect(mayRecord({ editing: false, width: 867, anchorWidth: 867, restoring: false })).toBe(true);
    expect(mayRecord({ editing: true, width: 867, anchorWidth: 867, restoring: false }), "a field focused: the caret follow's").toBe(false);
    expect(mayRecord({ editing: false, width: 382, anchorWidth: 867, restoring: false }), "a restore is pending: the layout scrolled, not the user").toBe(false);
    expect(mayRecord({ editing: false, width: 867, anchorWidth: 867, restoring: true })).toBe(false);
  });
});

describe("the installed anchor (the Duo closing: 867 → 382, the rows rewrapping)", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  /** A scroller (happy-dom lays nothing out: its range is given), 40 rows of 25 px at 867, each two
   * lines (50 px) at 382; the size store's subscription handed in. */
  const setup = (o: { editing?: () => boolean } = {}) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 867 });
    const el = document.createElement("div");
    document.body.appendChild(el);
    let items = rowsOf(Array.from({ length: 40 }, () => 25));
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => (items[items.length - 1]?.end ?? 0) + 70 });
    let top = 0;
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = Math.max(0, Math.min(v, el.scrollHeight - el.clientHeight));
        el.dispatchEvent(new Event("scroll"));
      },
    });
    let sizeCb: (() => void) | null = null;
    const off = installOutlineAnchor({
      scrollEl: el,
      items: () => items,
      editing: o.editing ?? (() => false),
      onSize: (cb) => {
        sizeCb = cb;
        return () => (sizeCb = null);
      },
    });
    /** The page at a new width: the rows rewrapped (each `h` tall), the store publishing it. WebKit's
     * own move of scrollTop at the rewrap is `drift`. */
    const resize = (w: number, h: number, drift = 0) => {
      window.innerWidth = w;
      items = rowsOf(Array.from({ length: 40 }, () => h));
      if (drift) el.scrollTop = top + drift;
      sizeCb?.();
    };
    const rowTop = (key: string) => (items.find((r) => r.key === key)?.start ?? NaN) - top;
    return { el, off, resize, rowTop, setItems: (f: (x: RowExtent[]) => RowExtent[]) => (items = f(items)) };
  };

  it("records the top row on scroll and puts it back at its offset once the narrower width settles", () => {
    const { el, off, resize, rowTop } = setup();
    el.scrollTop = 262; // r10 (262–287) at offset 0, r10's top at the scroller's top
    el.scrollTop = 270; // r10 partly above: offset −8
    expect(anchorStats().anchor).toEqual({ key: "r10", offset: -8, width: 867 });
    // Closing the phone: the rows rewrap to two lines, and the layout moves scrollTop (the measured
    // failure: a row near the inner page's bottom became the outer page's top row).
    resize(382, 50, 400);
    expect(anchorStats().anchor?.width, "nothing recorded while the width is not the record's").toBe(867);
    vi.advanceTimersByTime(ANCHOR_SETTLE_MS - 1);
    expect(anchorStats().restores, "not before the width has settled").toBe(0);
    vi.advanceTimersByTime(1);
    expect(rowTop("r10")).toBe(-8);
    expect(anchorStats()).toMatchObject({ restores: 1, stoodDown: 0, last: { key: "r10", offset: -8, width: 382 } });
    vi.advanceTimersByTime(ANCHOR_HOLD_MS + 50);
    expect(anchorStats().anchor).toEqual({ key: "r10", offset: -8, width: 382 });
    off();
  });

  it("holds the row while the virtualizer re-measures the rows the new scroll mounted, and the user's hand ends the hold", () => {
    const { el, off, resize, rowTop, setItems } = setup();
    el.scrollTop = 512; // r20 at 512
    resize(382, 50);
    vi.advanceTimersByTime(ANCHOR_SETTLE_MS);
    expect(rowTop("r20")).toBe(0);
    // A frame later the rows above r20 measure 10 px taller each, all 20 of them: r20's start moves 200.
    setItems((xs) => {
      let y = 12;
      return xs.map((r, i) => {
        const h = i < 20 ? 60 : 50;
        const out = { key: r.key, start: y, end: y + h };
        y += h;
        return out;
      });
    });
    vi.advanceTimersByTime(20);
    expect(rowTop("r20"), "held at its offset").toBe(0);
    // A finger lands: the hold ends there, and its scroll is the user's.
    window.dispatchEvent(new Event("touchstart"));
    el.scrollTop = 100;
    vi.advanceTimersByTime(ANCHOR_HOLD_MS);
    expect(el.scrollTop).toBe(100);
    expect(anchorStats().anchor?.key, "recorded from the user's scroll").toBe("r1");
    off();
  });

  it("stands down while a field is focused — the caret follow owns scrollTop — and records afresh once it is not", () => {
    let editing = false;
    const { el, off, resize } = setup({ editing: () => editing });
    el.scrollTop = 512;
    expect(anchorStats().anchor?.key).toBe("r20");
    editing = true;
    el.scrollTop = 700; // the caret follow's scroll: not recorded
    expect(anchorStats().anchor?.key).toBe("r20");
    resize(382, 50, 120);
    vi.advanceTimersByTime(ANCHOR_SETTLE_MS + ANCHOR_HOLD_MS);
    expect(el.scrollTop, "nothing put back").toBe(820);
    expect(anchorStats()).toMatchObject({ restores: 0, stoodDown: 1, anchor: null });
    editing = false;
    document.dispatchEvent(new Event("focusout"));
    vi.advanceTimersByTime(20);
    expect(anchorStats().anchor).toMatchObject({ width: 382 });
    off();
  });

  it("a text field focused anywhere (a sheet's, the pairing field) counts as a field focused", () => {
    const { el, off, resize } = setup();
    el.scrollTop = 512;
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    resize(382, 50, 300);
    vi.advanceTimersByTime(ANCHOR_SETTLE_MS + ANCHOR_HOLD_MS);
    expect(anchorStats()).toMatchObject({ restores: 0, stoodDown: 1 });
    off();
  });

  it("a height alone changing (the soft keyboard) is no width change: nothing to put back", () => {
    const { el, off } = setup();
    el.scrollTop = 512;
    off();
    expect(anchorStats().installed).toBe(false);
    // Installed again, the store's callback with the same width does nothing.
    const again = setup();
    again.el.scrollTop = 512;
    again.resize(867, 25);
    vi.advanceTimersByTime(ANCHOR_SETTLE_MS + ANCHOR_HOLD_MS);
    expect(anchorStats().restores).toBe(0);
    again.off();
  });
});
