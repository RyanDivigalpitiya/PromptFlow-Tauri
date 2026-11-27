/** The page's half of the native key bridge (mobile plan 3.1; design-p3 §3.4). Stateless but for
 * a WeakMap, so it needs no HMR footer.
 *
 * On iPadOS some keys never reach the page as keys. A View command in the main menu (⌘= ⌘− ⌘0
 * ⌘[ ⌘] ⌘E ⌘D ⌘⇧E ⌘⇧D ⌥⇧F — the hold-⌘ list and the menu bar — and ⌘⇧[ ⌘⇧], Back's and Forward's
 * hidden aliases, which iPadOS would otherwise take before the page) takes its key before WebKit, an
 * edit ACTION (`increaseSize:` from the system's own menus) never was a key, and UIKit's undo
 * (the three-finger swipe) goes through `undoManager`. Native code turns each into ONE event,
 * `input://key`, carrying the key it stands for; the page dispatches ONE untrusted keydown where
 * a real one would have gone (`dispatchKey`), and every layer the desktop already has — RowEditor,
 * App's window handlers, the template sheet's rules, AskHost's swallow, the in-app menus' capture
 * listeners — runs unchanged (principle 2). A synthetic keydown has no default action, so nothing
 * but the app's own handlers runs.
 *
 * Native code never bridges a key whose meaning needs a trusted event or a browser default
 * (principle 4: the clipboard, ⌘B/I/U, Enter, Tab, the arrows, the deletes — cargo pins
 * `native_keys::NEVER_BRIDGED`). The page itself synthesizes a key from a KEYLESS input event in
 * exactly the cases `PAGE_SYNTHESIZED` lists, and no others.
 *
 * The desktop never calls any of this: App installs it behind `caps.nativeKeyBridge`. */

import { onNativeKey } from "./api";
import { templateEditorOpen } from "../state/templateEditor";

/** A keydown's route into the page: `native` (the keyboard, trusted), `synthetic` (dispatched by
 * anything else), or the bridge's — `menu` (a View command), `action` (UIKit's edit action),
 * `undo` (UIKit's undo manager) from native code; `history` / `input` from the page's own
 * `beforeinput` claims. */
export type NativeVia = "native" | "synthetic" | "menu" | "action" | "undo" | "history" | "input";

/** A key as native code describes it — `native_keys::NativeKey`'s serde shape. */
export interface NativeKey {
  key: string;
  code: string;
  meta: boolean;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

/** What `input://key` carries: the key, and which native route sent it. */
export interface NativeKeyPayload extends NativeKey {
  via: "menu" | "action" | "undo";
}

/** The View commands' signatures, in `native_keys::MENU`'s order (cargo pins the two together:
 * `src-tauri/src/native_keys.rs`) — the ten the hold-⌘ list shows and the two hidden aliases,
 * ⌘⇧[ / ⌘⇧] (R10). */
export const MENU_SIGS = ["⌘Equal", "⌘Minus", "⌘Digit0", "⌘BracketLeft", "⌘BracketRight", "⌘⇧BracketLeft", "⌘⇧BracketRight", "⌘KeyE", "⌘KeyD", "⌘⇧KeyE", "⌘⇧KeyD", "⌥⇧KeyF"] as const;

const key = (k: string, code: string, m: Partial<Omit<NativeKey, "key" | "code">> = {}): NativeKey =>
  Object.freeze({ key: k, code, meta: !!m.meta, shift: !!m.shift, alt: !!m.alt, ctrl: !!m.ctrl });

/** ⌘Z and ⇧⌘Z as the matrix has them (`window:⌘KeyZ`, `window:⌘⇧KeyZ`). */
export const UNDO_KEY: NativeKey = key("z", "KeyZ", { meta: true });
export const REDO_KEY: NativeKey = key("z", "KeyZ", { meta: true, shift: true });
export const ENTER_KEY: NativeKey = key("Enter", "Enter");
export const SHIFT_ENTER_KEY: NativeKey = key("Enter", "Enter", { shift: true });

/** Principle 4's page-side exceptions — the ONLY keys the page synthesizes from a keyless input
 * event: a paragraph or a lone dictated newline is Enter, a line break ⇧Enter, WebKit's own
 * history steps ⌘Z / ⇧⌘Z. */
export const PAGE_SYNTHESIZED = Object.freeze({
  insertParagraph: ENTER_KEY,
  insertLineBreak: SHIFT_ENTER_KEY,
  newline: ENTER_KEY,
  historyUndo: UNDO_KEY,
  historyRedo: REDO_KEY,
} as const);

/** The recorder's signature form: ⌘⌃⌥⇧ then the code ("Unidentified" or none falls back to the
 * key — iOS reports forward delete with no code). */
export function keySig(e: { code: string; key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): string {
  const code = e.code && e.code !== "Unidentified" ? e.code : e.key;
  return `${e.metaKey ? "⌘" : ""}${e.ctrlKey ? "⌃" : ""}${e.altKey ? "⌥" : ""}${e.shiftKey ? "⇧" : ""}${code}`;
}

/** The route each bridged keydown came by, set BEFORE it is dispatched so every listener (the
 * spike recorder's included) can ask. */
const VIA = new WeakMap<object, NativeVia>();

/** Dispatch ONE untrusted keydown where a real one would have gone: at `target`, else the focused
 * element, else (nothing focused, or `<html>`) `document.body`. Answers whether a handler
 * prevented it. */
export function dispatchKey(k: NativeKey, via: NativeVia, target?: EventTarget | null): boolean {
  let at: EventTarget | null = target ?? document.activeElement;
  if (!at || at === document.documentElement) at = document.body;
  const ev = new KeyboardEvent("keydown", {
    key: k.key,
    code: k.code,
    metaKey: k.meta,
    shiftKey: k.shift,
    altKey: k.alt,
    ctrlKey: k.ctrl,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  VIA.set(ev, via);
  at.dispatchEvent(ev);
  return ev.defaultPrevented;
}

/** A keydown's route: the bridge's, when it dispatched it; otherwise `native` for a trusted event
 * and `synthetic` for any other. */
export function bridgedVia(e: Pick<Event, "isTrusted">): NativeVia {
  return VIA.get(e) ?? (e.isTrusted ? "native" : "synthetic");
}

/** What `input://pinch` carries (`native_keys::Pinch`): the trackpad pinch's phase and, while it
 * changes, its scale — cumulative from the start, as WebKit's `gesturechange` has it. */
export interface NativePinchPayload {
  phase: "start" | "change" | "end";
  scale?: number;
}

/** The shape guard for `input://pinch`: a known phase, and a finite scale on every change. */
export function isNativePinchPayload(p: unknown): p is NativePinchPayload {
  if (typeof p !== "object" || p === null) return false;
  const o = p as Record<string, unknown>;
  if (o.phase === "change") return typeof o.scale === "number" && Number.isFinite(o.scale) && o.scale > 0;
  return o.phase === "start" || o.phase === "end";
}

/** The shape guard for `input://key`: a key description with booleans for every modifier, sent by
 * one of the NATIVE routes. A page-only route (`history`, `input`) is never accepted from native
 * code. */
export function isNativeKeyPayload(p: unknown): p is NativeKeyPayload {
  if (typeof p !== "object" || p === null) return false;
  const o = p as Record<string, unknown>;
  return (
    typeof o.key === "string" &&
    o.key.length > 0 &&
    typeof o.code === "string" &&
    o.code.length > 0 &&
    typeof o.meta === "boolean" &&
    typeof o.shift === "boolean" &&
    typeof o.alt === "boolean" &&
    typeof o.ctrl === "boolean" &&
    (o.via === "menu" || o.via === "action" || o.via === "undo")
  );
}

const MENU_SET: ReadonlySet<string> = new Set(MENU_SIGS);

/** What `claimMenuKeys` asks of the page; injectable so vitest can stand in for a trusted event
 * (happy-dom cannot make one) and for the template sheet. */
export interface ClaimEnv {
  trusted: (e: Event) => boolean;
  sheetOpen: () => boolean;
}

const PAGE_ENV: ClaimEnv = { trusted: (e) => e.isTrusted, sheetOpen: templateEditorOpen };

function editable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;
}

/** Window BUBBLE listener, registered after App's shortcut handler: a TRUSTED keydown with a View
 * command's signature that nothing prevented is prevented here, so UIKit can never run the View
 * command a second time after the page took the key (A0-6) — insurance, not a route: in iPadOS
 * 26.5 an enabled View command takes its key before WebKit, so no trusted one arrives (R2:
 * native-ios 1; qa's M3.22 is its check). Exempt: ⌥⇧F while the template sheet is open and the
 * key is at an editable field, where the Mac types "Ï". Never stops propagation, never acts. */
export function claimMenuKeys(e: KeyboardEvent, env: ClaimEnv = PAGE_ENV): void {
  if (e.defaultPrevented || !env.trusted(e)) return;
  const sig = keySig(e);
  if (!MENU_SET.has(sig)) return;
  if (sig === "⌥⇧KeyF" && env.sheetOpen() && editable(e.target)) return;
  e.preventDefault();
}

/** Install the bridge (App, behind `caps.nativeKeyBridge`, in an effect declared after the
 * window-level shortcuts' so `claimMenuKeys` runs after App's handler): every `input://key` from
 * native code becomes one keydown at the focused element, and the View commands' trusted keys are
 * claimed. Returns the uninstall. */
export function installNativeInput(): () => void {
  const un = onNativeKey((p) => {
    if (isNativeKeyPayload(p)) dispatchKey(p, p.via);
  });
  const claim = (e: KeyboardEvent) => claimMenuKeys(e);
  window.addEventListener("keydown", claim);
  return () => {
    window.removeEventListener("keydown", claim);
    void un.then((f) => f());
  };
}
