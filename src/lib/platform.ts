/** The ONE place the frontend asks "which platform am I on?" — every other module asks
 * this one, so there are no scattered checks.
 *
 * The answer is stamped by the Rust side before any page script runs: on mobile, the
 * `pf-platform` plugin's init script sets `<html data-platform="mobile">` at document
 * start (see `mobile_platform_plugin` in `src-tauri/src/lib.rs`). Nothing sets it on the
 * desktop or under `scripts/qa.mjs`, so the absent attribute IS the desktop, and the
 * desktop renders exactly as it did before mobile existed. Read once: the platform
 * cannot change under a running page.
 *
 * Not the user agent: an iPad's WKWebView reports a desktop Mac UA by default. */

export const isMobile: boolean =
  typeof document !== "undefined" &&
  document.documentElement.dataset.platform === "mobile";

/** The app background on mobile: solid, no glass (Ryan's brief, 2026-11-11). The
 * desktop's is a translucent wash over the window's vibrancy instead. */
export const MOBILE_BACKGROUND = "#151515";
