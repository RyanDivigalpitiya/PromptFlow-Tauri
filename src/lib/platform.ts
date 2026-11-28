import { useSyncExternalStore } from "react";

/** The ONE place the frontend asks "which platform am I on?", "which pointer?" and "how
 * wide?" (mobile plan 2.1) — every other module asks this one, through `caps`, so there are
 * no scattered checks. `platform.test.ts` fails on any other module that reads the stamps.
 *
 * The answer is stamped by the Rust side before any page script runs: on mobile, the
 * `pf-platform` plugin's init script sets `<html data-platform="mobile" data-idiom="pad">`
 * (or `"phone"`) at document start (`src-tauri/src/platform/mobile.rs`). Nothing sets it on
 * the desktop or under `scripts/qa.mjs`'s desktop pages, so the absent attribute IS the
 * desktop, and the desktop renders exactly as it did before mobile existed. Read once: the
 * platform cannot change under a running page.
 *
 * Not the user agent: an iPad's WKWebView reports a desktop Mac UA by default.
 *
 * Pure rules (`widthClassFor`, `dockFor`, `pressKind`, `isPhantomPress`) live here beside the
 * stamps and load in node, so vitest pins them without a DOM. */

export type Platform = "desktop" | "mobile";
export type Idiom = "desktop" | "pad" | "phone";
export type WidthClass = "compact" | "regular";
export type PointerKind = "mouse" | "touch" | "pen";

const root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null;

/** `<html data-platform>`, read once. */
export const platform: Platform = root?.dataset.platform === "mobile" ? "mobile" : "desktop";

/** `<html data-idiom>` on mobile — "phone" on an iPhone, "pad" otherwise (and when the stamp
 * says nothing) — and "desktop" on the desktop. */
export const idiom: Idiom =
  platform === "mobile" ? (root?.dataset.idiom === "phone" ? "phone" : "pad") : "desktop";

const mobile = platform === "mobile";

/** What this platform does — the only thing call sites ask. Each is the answer to ONE
 * question, so a later platform (or a narrower iPad mode) can flip one without the others. */
export const caps: Readonly<{
  /** ⋯ and Templates pop native NSMenus (`popup_row_menu`, `popup_templates_menu`). */
  nativeMenus: boolean;
  /** `confirmAction()` is the dialog plugin's native alert. */
  nativeConfirm: boolean;
  /** The TopBar and the template sheet's strip are `data-tauri-drag-region`s. */
  windowDrag: boolean;
  /** A solid `MOBILE_BACKGROUND`: no glass behind the window to tint. */
  solidBackground: boolean;
  /** Settings ▸ Data (export, import, auto-archive, clear completed, reveal). */
  dataSection: boolean;
  /** Settings ▸ UI Style ▸ Background dim (there is a wash to dim only over the glass). */
  backgroundDim: boolean;
  /** The focus pane's dock follows the window's width (`widthClass`), never a setting. */
  dockByWidth: boolean;
  /** The sync indicator is always there, a tap opens the sync popover, and the status is
   * primed at launch (D8.16). */
  syncPopover: boolean;
  /** An empty, unpaired store shows the pairing card in place of the outline (Phase 8.3). */
  pairingFirstRun: boolean;
  /** The spike's measuring harness (`src/spike/`) is fetched (a DEV build fetches it too). */
  spikeHarness: boolean;
  /** A two-finger click on a row opens the in-app row menu. */
  contextRowMenu: boolean;
  /** The TopBar clears the iPadOS window controls by a measured inset. */
  windowChromeInsets: boolean;
  /** `100vh` is not the page's height (iOS: it is the WKWebView's frame, safe-area insets
   * included), so `--pf-vh` on `<html>` carries the page's own (`innerHeight`). */
  layoutViewportHeight: boolean;
  /** The TopBar's Settings gear is drawn (an SVG on its neighbours' 14-unit grid), not the
   * ⚙ glyph: iOS draws a bare ⚙ as the colour emoji, and its text form falls back to a font
   * smaller and lower than the neighbour icons (V5). The Mac keeps its text ⚙. */
  drawnGear: boolean;
  /** `<html data-pointer>` follows the last press's pointer kind. */
  pointerWatch: boolean;
  /** The text surfaces carry the iOS keyboard's traits — smart punctuation, autocorrect,
   * auto-capitalisation and inline predictions off (`lib/textTraits.ts`, Phase 3.2). */
  keyboardTraits: boolean;
  /** The page takes native code's `input://key` (a View command, an edit action, UIKit's undo)
   * as one synthetic keydown, and claims the View commands' trusted keys (`lib/nativeInput.ts`,
   * Phase 3.1). */
  nativeKeyBridge: boolean;
  /** The page takes native code's `input://pinch` (the trackpad pinch, which iPadOS hands no
   * `gesture*` event, Phase 3.1), and every pinch route — that one and WebKit's finger
   * `gesture*` — stands down behind a question and closes an open in-app menu, as a key does. */
  nativePinch: boolean;
  /** The two controlled editors (a row's text and the template body) claim the keyless edits
   * iPadOS sends as `beforeinput` — the edit menu's Bold / Italic / Underline, its other formats
   * and lists, WebKit's own undo, a paragraph, a dictated newline — and route each through the
   * app's own code (`lib/mobileInput.ts`, Phase 3.3). */
  editCommandClaims: boolean;
  /** ⌥⌫ / ⌃⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ do what the Mac's do — a word (`macWordRange`, AppKit's word), back
   * to the visual line's start (WebCore's `modify(…, "lineboundary")`, read back), or for ⌘⌦
   * nothing — removed as each editor's own model splice, never `execCommand("delete")`, where
   * iPadOS deletes one character or nothing (`lib/editKeys.ts`, Phase 3.3). */
  modifiedDeleteClaims: boolean;
  /** The template sheet's NAME field keeps a model history (`TextHistory`) for its ⌘Z / ⇧⌘Z
   * instead of `execCommand("undo")`: on iOS WebKit's undo is UIKit's undo manager, which the
   * page's bridge turns back into a ⌘Z — an endless loop (Phase 3.3). */
  nameFieldHistory: boolean;
  /** A finger press is the touch arena's (`lib/touchPress.ts`, Phase 11): its recognizers (the
   * long-press menu, the glyph lift, the edge swipe, the pane's handle), the compat belt, the
   * tap-region responders, the grip's touch arm, a pan cancelling an animation. */
  touchGestures: boolean;
}> = Object.freeze({
  nativeMenus: !mobile,
  nativeConfirm: !mobile,
  windowDrag: !mobile,
  solidBackground: mobile,
  dataSection: !mobile,
  backgroundDim: !mobile,
  dockByWidth: mobile,
  syncPopover: mobile,
  pairingFirstRun: mobile,
  spikeHarness: mobile,
  contextRowMenu: mobile,
  windowChromeInsets: mobile,
  layoutViewportHeight: mobile,
  drawnGear: mobile,
  pointerWatch: mobile,
  keyboardTraits: mobile,
  nativeKeyBridge: mobile,
  nativePinch: mobile,
  editCommandClaims: mobile,
  modifiedDeleteClaims: mobile,
  nameFieldHistory: mobile,
  touchGestures: mobile,
});

/** The app background on mobile: solid, no glass (Ryan's brief, 2026-11-11). The
 * desktop's is a translucent wash over the window's vibrancy instead. */
export const MOBILE_BACKGROUND = "#151515";

/** The narrowest the outline may get beside the focus-pane sidebar on mobile. */
export const OUTLINE_MIN = 420;

/** From this width up (CSS px) the window is "regular" and the focus pane docks as a
 * sidebar; below it, "compact", a strip on top. The default sidebar (280) plus
 * `OUTLINE_MIN`, which keeps a half-screen split of the iPad's 1600-px-class window a
 * sidebar. Tuned in the simulator (Phase 2's check, S2). */
export const REGULAR_MIN_WIDTH = 700;

/** The width rule, pure: an iPhone is always compact; anything else is regular from
 * `REGULAR_MIN_WIDTH` up. */
export function widthClassFor(width: number, idiom: Idiom): WidthClass {
  return classify(width >= REGULAR_MIN_WIDTH, idiom);
}

function classify(wide: boolean, idiom: Idiom): WidthClass {
  return idiom !== "phone" && wide ? "regular" : "compact";
}

/** Where the focus pane docks for a width class: a sidebar when regular, the top strip when
 * compact (mobile; the desktop keeps its own rule in `state/windowState.ts`). */
export function dockFor(w: WidthClass): "sidebar" | "top" {
  return w === "regular" ? "sidebar" : "top";
}

let widthQuery: MediaQueryList | null | undefined;
function widthMedia(): MediaQueryList | null {
  if (widthQuery === undefined) {
    widthQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(`(min-width: ${REGULAR_MIN_WIDTH}px)`)
        : null;
  }
  return widthQuery;
}

/** The window's width class now — from the same media query CSS would use, so a fractional
 * width can never be "regular" here and narrow in a stylesheet. Outside a browser (vitest):
 * regular. */
export function widthClass(): WidthClass {
  const m = widthMedia();
  return classify(m ? m.matches : true, idiom);
}

const widthSubs = new Set<(w: WidthClass) => void>();
let widthWatched = false;
let widthLast: WidthClass | null = null;

/** Call `cb` whenever the width class CHANGES (a live window resize, a split view). The
 * media query is listened to only once something subscribes — on the desktop nothing does,
 * so it gets no listener. Returns the unsubscribe. */
export function onWidthClassChange(cb: (w: WidthClass) => void): () => void {
  widthSubs.add(cb);
  const m = widthMedia();
  if (m && !widthWatched) {
    widthWatched = true;
    widthLast = widthClass();
    m.addEventListener("change", () => {
      const w = widthClass();
      if (w === widthLast) return;
      widthLast = w;
      for (const sub of [...widthSubs]) sub(w);
    });
  }
  return () => {
    widthSubs.delete(cb);
  };
}

/** The width class as React state. */
export function useWidthClass(): WidthClass {
  return useSyncExternalStore(onWidthClassChange, widthClass);
}

/** A press's pointer kind: "touch" and "pen" as named, anything else (a mouse, the iPad's
 * trackpad, an unknown kind) "mouse". */
export function pressKind(e: { pointerType: string }): PointerKind {
  return e.pointerType === "touch" || e.pointerType === "pen" ? e.pointerType : "mouse";
}

/** iPadOS WebKit's fake mouse press: a `pointerdown` (mouse, button 0) on `<html>` at
 * (−1, −1), measured on the device at gate 1 (attack-p2-1 M1) — 4–5 ms before a finger
 * touch that follows trackpad use, and as the only press of some two-finger clicks. A press
 * outside the page that nobody made at a place: an outside-press dismissal must not treat
 * it as one. Pure; `root` is the page's `<html>`. */
export function isPhantomPress(
  e: { target: unknown; clientX: number; clientY: number },
  docRoot: unknown = root,
): boolean {
  return docRoot != null && e.target === docRoot && e.clientX < 0 && e.clientY < 0;
}

let pointerNow: PointerKind = "mouse";
const pointerSubs = new Set<() => void>();

/** The last press's pointer kind ("mouse" on the desktop, which does not watch). */
export function lastPointerKind(): PointerKind {
  return pointerNow;
}

function onPointerKind(cb: () => void): () => void {
  pointerSubs.add(cb);
  return () => {
    pointerSubs.delete(cb);
  };
}

/** The last press's pointer kind as React state. Nothing in Phase 2 lays anything out by
 * it: the gestures keep testing each event's own `pointerType` (Phase 10). */
export function usePointerKind(): PointerKind {
  return useSyncExternalStore(onPointerKind, lastPointerKind);
}

let installed = false;

/** Install the mobile watches, once, from `main.tsx` before the first render. On mobile:
 * `<html data-width>` follows the width class, and (with `caps.pointerWatch`)
 * `<html data-pointer>` follows the last press's pointer kind. The desktop gets no
 * attributes and no listeners.
 *
 * The pointer watch keeps Phase 10's rules (CLAUDE.md, *Pointer gestures*): its pointerdown
 * listener is PASSIVE and only RECORDS — it never calls `preventDefault` (rule 2) and never
 * touches the DOM (rule 3). The kind is PUBLISHED — the attribute set and subscribers told —
 * in a `requestAnimationFrame` scheduled from the same pointer's pointerup or pointercancel,
 * so a change can never move layout between a mouse's pointerdown and its compat
 * mousedown. (A finger's compat mousedown comes AFTER its pointerup on iOS, so CSS that
 * keys layout on `data-pointer` must still not move what a tap lands on; Phase 2 keys
 * nothing on it.) */
export function installPlatformWatches(): void {
  if (installed || !mobile || !root || typeof window === "undefined") return;
  installed = true;
  const el = root;

  el.dataset.width = widthClass();
  onWidthClassChange((w) => {
    el.dataset.width = w;
  });

  if (!caps.pointerWatch) return;
  // The seed, before any press: a fine pointer anywhere (the folio's trackpad) reads as a
  // mouse until a finger proves otherwise.
  pointerNow = window.matchMedia?.("(any-pointer: fine)").matches === false ? "touch" : "mouse";
  el.dataset.pointer = pointerNow;
  const pressed = new Map<number, PointerKind>();
  const opts: AddEventListenerOptions = { capture: true, passive: true };
  window.addEventListener(
    "pointerdown",
    (e) => {
      pressed.set(e.pointerId, pressKind(e));
    },
    opts,
  );
  const publish = (e: PointerEvent) => {
    const kind = pressed.get(e.pointerId);
    if (kind === undefined) return;
    pressed.delete(e.pointerId);
    requestAnimationFrame(() => {
      if (kind === pointerNow) return;
      pointerNow = kind;
      el.dataset.pointer = kind;
      for (const cb of [...pointerSubs]) cb();
    });
  };
  window.addEventListener("pointerup", publish, opts);
  window.addEventListener("pointercancel", publish, opts);
}
