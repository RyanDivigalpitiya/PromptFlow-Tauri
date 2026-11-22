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

/** `--pf-wc-left` for a measurement: whole page px, never negative, and 0 for an answer
 * that is not one. Pure. */
export function wcLeftCss(insets: Partial<ChromeInsets> | null | undefined): string {
  const left = insets?.left;
  const px = typeof left === "number" && Number.isFinite(left) && left > 0 ? Math.round(left) : 0;
  return `${px}px`;
}

let installed = false;

/** Keep `--pf-wc-left` current, from `main.tsx` before the first render (mobile only:
 * `caps.windowChromeInsets`). The desktop gets no property and no listener. */
export function installWindowChrome(): void {
  if (installed || !caps.windowChromeInsets || typeof window === "undefined") return;
  installed = true;
  const root = document.documentElement;
  let asked = 0;
  const measure = () => {
    const mine = ++asked;
    api
      .windowChromeInsets()
      .then((insets) => {
        // A later question answers for a later window size.
        if (mine === asked) root.style.setProperty("--pf-wc-left", wcLeftCss(insets));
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
