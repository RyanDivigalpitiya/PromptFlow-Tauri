import { useSyncExternalStore } from "react";
import { api } from "./api";
import { caps } from "./platform";
import type { ChromeInsets } from "./types";

/** The window's chrome on mobile (mobile plan 2.4): what the TopBar strip does where the
 * desktop has traffic lights and a drag handle.
 *
 * - **The iPadOS window controls.** In a resizable iPadOS 26 window the system draws its
 *   window controls over the page's top-left corner — over ‹ and ›. The page asks the app
 *   where they are (`window_chrome_insets`, measured by UIKit on the WKWebView) at load and
 *   once a resize settles, and keeps `--pf-wc-left` on `<html>` at their footprint in page
 *   px; the mobile `.topbar` pads its left edge by `max(14px, var(--pf-wc-left))`. A
 *   measurement, not a guess: in a full-screen window, or before iPadOS 26, it is 0 and the
 *   strip's left inset is its right one.
 * - **The page's height.** On iOS `100vh` is the WKWebView's FRAME, safe-area insets
 *   included — taller than the page they leave (the simulator's full screen: 1376 over a
 *   1324px page; the Phase 2 check found it). So `--pf-vh` on `<html>` carries the page's
 *   own height, `innerHeight`, set before the first render and again in every `resize`
 *   (before that frame's layout), and the mobile CSS that sizes by the window's height
 *   reads it (the focus pane's strip cap, the template sheet). A `resize` is not the last
 *   word: iOS can fire it mid-change with a height the frame then leaves (the Phase 2
 *   check caught a 1344 that settled at 1324 ~20 ms later, with no resize after it — V0),
 *   so the height is read AGAIN a frame after every resize and once the resize has rested
 *   (`RESIZE_SETTLE_MS`), and on the visual viewport's own resize and an orientation
 *   change — every read writes only a changed value.
 * - **The page's width** (Phase 15, D15.5). `100vw` is the WINDOW's width, not the page's, wherever
 *   the safe area has a side inset — the iPhone Duo's outer display: a 466 pt window whose page ends
 *   at 382, the status column taking the rest (measured, design-p15 §1); the open Duo: 951 against
 *   867. So `--pf-vw` on `<html>` carries the page's own width, `innerWidth`, from the same reads as
 *   `--pf-vh`, and every rule that can apply on mobile reads `var(--pf-vw, 100vw)` (mobileCss.test.ts
 *   bans a bare `vw` there). Unset on the desktop, where the fallback is the `100vw` it always was.
 * - **The visible part of the page.** The iPadOS shortcuts bar and the soft keyboard cover
 *   the bottom of the page without changing `innerHeight`: only the VISUAL viewport shrinks
 *   (attack-p2-1 m2). `visibleViewport()` answers it for placement in JS (the in-app menus),
 *   and `--pf-vv-top` / `--pf-vv-h` carry it for CSS (the ask's scrim), kept by the same
 *   reads.
 * - **The window's size, settled** (Phase 13, D13.2). The same re-reads also publish
 *   `{w: innerWidth, h: innerHeight}` to a store (`subscribeWindowSize` / `windowSizeNow`) whenever
 *   either changed, and `useWindowWidth` reads it — the TopBar's fit, the ask's and the template
 *   sheet's. Never a raw `resize` on its own: iOS can fire one mid-change with a width the page then
 *   leaves with no event after it (V0), and a cap read from it would stick at the passing width.
 *   `useChromeLeft` is the last `--pf-wc-left` answer in px, published beside the CSS property.
 *   Both hooks, asked with `false` (the desktop), subscribe to nothing and answer 0.
 * - **A press on the bare strip keeps the caret.** On the desktop tauri's drag.js claims a
 *   press on `data-tauri-drag-region` (it prevents the mousedown's default, which is what
 *   keeps the editor focused, then drags the window). Mobile has no window to drag and no
 *   drag region (`caps.windowDrag`), so the strip prevents that default itself —
 *   `keepCaretOnBarPress`, a MOUSEDOWN handler (Phase 10 rule 2: never a pointer event). */

/** How long a live resize must rest before the controls are measured again. Each
 * measurement runs on the main thread, which is the thread animating a window drag
 * (attack-p2-1 m6), so it waits for the drag to settle rather than following every frame. */
export const RESIZE_SETTLE_MS = 150;

/** What a press on the strip lands on that must keep its own default: a control (it
 * clicks, focuses or edits). */
const BAR_CONTROL = "button, input, textarea, select, a, label, [contenteditable]";

/** Whether a press on a bare strip (the TopBar, the template sheet's top strip) must have its
 * default prevented to keep the caret where it is: a primary-button press on the strip
 * itself, not on a control inside it. Pure. */
export function barPressKeepsCaret(e: { button: number; target: unknown }): boolean {
  if (e.button !== 0) return false;
  const t = e.target as { closest?: (selector: string) => unknown } | null;
  if (!t || typeof t.closest !== "function") return false;
  return t.closest(BAR_CONTROL) == null;
}

/** The strip's onMouseDown where it is not a drag region (mobile). */
export function keepCaretOnBarPress(e: { button: number; target: unknown; preventDefault(): void }): void {
  if (barPressKeepsCaret(e)) e.preventDefault();
}

/** The window controls' footprint for a measurement: whole page px, never negative, and 0 for an
 * answer that is not one. Pure. */
export function wcLeftPx(insets: Partial<ChromeInsets> | null | undefined): number {
  const left = insets?.left;
  return typeof left === "number" && Number.isFinite(left) && left > 0 ? Math.round(left) : 0;
}

/** `--pf-wc-left` for a measurement (`wcLeftPx` in px). Pure. */
export function wcLeftCss(insets: Partial<ChromeInsets> | null | undefined): string {
  return `${wcLeftPx(insets)}px`;
}

/** The window's size as `installWindowChrome`'s settled re-reads last saw it (mobile only). */
export interface WindowSize {
  w: number;
  h: number;
}

let size: WindowSize | null = null;
const sizeSubs = new Set<() => void>();

/** Publish the window's size when either side changed — from `keepHeight`'s reads only: at the
 * event, a frame after it and once it has rested, never a raw `resize` alone (V0). */
function publishSize(w: number, h: number): void {
  if (size !== null && size.w === w && size.h === h) return;
  size = { w, h };
  for (const cb of [...sizeSubs]) cb();
}

/** Call `cb` whenever the published size changes. Returns the unsubscribe. */
export function subscribeWindowSize(cb: () => void): () => void {
  sizeSubs.add(cb);
  return () => {
    sizeSubs.delete(cb);
  };
}

/** The last published size: null until `installWindowChrome`'s first read, and always on the
 * desktop (which installs no reads). */
export function windowSizeNow(): WindowSize | null {
  return size;
}

let chromeLeft = 0;
const chromeLeftSubs = new Set<() => void>();

function publishChromeLeft(px: number): void {
  if (px === chromeLeft) return;
  chromeLeft = px;
  for (const cb of [...chromeLeftSubs]) cb();
}

function subscribeChromeLeft(cb: () => void): () => void {
  chromeLeftSubs.add(cb);
  return () => {
    chromeLeftSubs.delete(cb);
  };
}

const subscribeNothing = (): (() => void) => () => {};
const answerZero = (): number => 0;
// Before the first publish (a page whose chrome is not installed yet) the window's own width.
const widthNow = (): number => size?.w ?? (typeof window !== "undefined" ? window.innerWidth : 0);
const chromeLeftNow = (): number => chromeLeft;

/** The window's settled width, re-rendering when it changes — where `enabled` (a `caps` answer).
 * With `enabled` false it subscribes to nothing and answers 0, so the desktop registers nothing. */
export function useWindowWidth(enabled: boolean): number {
  return useSyncExternalStore(enabled ? subscribeWindowSize : subscribeNothing, enabled ? widthNow : answerZero);
}

/** The last `--pf-wc-left` answer in px (0 until measured), re-rendering when it changes — where
 * `enabled`; with `enabled` false it subscribes to nothing and answers 0. */
export function useChromeLeft(enabled: boolean): number {
  return useSyncExternalStore(enabled ? subscribeChromeLeft : subscribeNothing, enabled ? chromeLeftNow : answerZero);
}

let installed = false;

/** `--pf-vh` for a page height: whole px. Pure. */
export function viewportHeightCss(innerHeight: number): string {
  return `${Number.isFinite(innerHeight) && innerHeight > 0 ? Math.round(innerHeight) : 0}px`;
}

/** `--pf-vw` for a page width (Phase 15, D15.5): whole px, 0 for a width that is not one. Pure. */
export function viewportWidthCss(innerWidth: number): string {
  return viewportHeightCss(innerWidth);
}

/** The part of the page the user can see, in the page's own (layout viewport) px: the
 * visual viewport where there is one — above the shortcuts bar or the soft keyboard on iOS —
 * else the whole window. */
export interface VisibleBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The visible box from a `visualViewport` (or none) and the window's size. Pure: a viewport
 * that answers nothing usable is the whole window. */
export function visibleBoxOf(
  vv: { offsetLeft: number; offsetTop: number; width: number; height: number } | null | undefined,
  innerWidth: number,
  innerHeight: number,
): VisibleBox {
  const whole = { left: 0, top: 0, width: innerWidth, height: innerHeight };
  if (!vv) return whole;
  const ok = [vv.offsetLeft, vv.offsetTop, vv.width, vv.height].every(Number.isFinite) && vv.width > 0 && vv.height > 0;
  return ok ? { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height } : whole;
}

/** The visible part of the page now (see `visibleBoxOf`). */
export function visibleViewport(): VisibleBox {
  if (typeof window === "undefined") return { left: 0, top: 0, width: 0, height: 0 };
  return visibleBoxOf(window.visualViewport, window.innerWidth, window.innerHeight);
}

/** Keep `--pf-vh`, `--pf-vw`, `--pf-vv-top` / `--pf-vv-h` and `--pf-wc-left` current, from `main.tsx`
 * before the first render (mobile only: `caps.layoutViewportHeight`,
 * `caps.windowChromeInsets`). The desktop gets no property and no listener. */
export function installWindowChrome(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const root = document.documentElement;
  if (caps.layoutViewportHeight) {
    const set = (name: string, value: string) => {
      if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
    };
    const keepHeight = () => {
      set("--pf-vh", viewportHeightCss(window.innerHeight));
      set("--pf-vw", viewportWidthCss(window.innerWidth));
      const v = visibleViewport();
      set("--pf-vv-top", `${Math.round(v.top)}px`);
      set("--pf-vv-h", viewportHeightCss(v.height));
      publishSize(window.innerWidth, window.innerHeight);
    };
    keepHeight();
    // Read again a frame after the resize and once it has rested (V0): a resize can report
    // a height the frame then leaves, with no resize after it.
    let frame = 0;
    let rest: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      keepHeight();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(keepHeight);
      if (rest !== null) clearTimeout(rest);
      rest = setTimeout(() => {
        rest = null;
        keepHeight();
      }, RESIZE_SETTLE_MS);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", keepHeight);
  }
  if (!caps.windowChromeInsets) return;
  let asked = 0;
  const measure = () => {
    const mine = ++asked;
    api
      .windowChromeInsets()
      .then((insets) => {
        // A later question answers for a later window size.
        if (mine !== asked) return;
        root.style.setProperty("--pf-wc-left", wcLeftCss(insets));
        publishChromeLeft(wcLeftPx(insets));
      })
      .catch((e: unknown) => console.warn(`window controls not measured: ${String(e)}`));
  };
  measure();
  let settle: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener("resize", () => {
    if (settle !== null) clearTimeout(settle);
    settle = setTimeout(() => {
      settle = null;
      measure();
    }, RESIZE_SETTLE_MS);
  });
}

// Module-level state (the size store, the controls' answer, the install flag) must never be split
// across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
