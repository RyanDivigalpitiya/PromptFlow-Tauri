import { create } from "zustand";
import { MODIFIER_KEYS, type MenuAnchor, type RowAction } from "../components/popover/RowActionsMenu";
import { KIND_ICONS } from "../components/stripGlyphs";
import { api } from "../lib/api";
import { menuScale } from "../lib/chromeFit";
import { OutlineLayout } from "../lib/layout";
import { KIND_PICKER, kindPickerEntries, pointAnchor, toActions } from "../lib/menuModel";
import { dispatchKey, TOOLBAR_KEYS } from "../lib/nativeInput";
import { caps, isPhantomPress } from "../lib/platform";
import type { MenuEntry } from "../lib/types";
import { dbg, performRowMenuAction } from "./controller";
import { useSelection } from "./selection";
import { handleTemplatesMenuAction } from "./templateEditor";
import { useWindowState } from "./windowState";

/** The ⋯ row menu and the TopBar Templates menu — opened from here on every platform
 * (mobile plan 2.2). On the Mac (`caps.nativeMenus`) they are the native NSMenus, exactly
 * as before: the same `popup_row_menu` / `popup_templates_menu` calls, at the button's
 * bottom-left. Elsewhere they are in-app, following the SPARC Design System's Row Actions
 * Menu: ONE menu per window, drawn by `MenuHost` from `useMenus`, its rows read from the
 * same model the NSMenus are built from (`row_menu_spec` / `templates_menu_spec`).
 *
 * WHILE AN OPEN WAITS FOR ITS ROWS (M4, attack-p2-1 m7). The rows come from the store, whose
 * lock a large pull can hold for seconds. Decided: the open is CANCELLABLE, and after a beat
 * it SHOWS — never the menu built in the page from the mirror, which would be a second copy
 * of `menus.rs`'s model (D2.4: one model feeds both renderers) with the templates still
 * behind the lock. So:
 *  - until the rows arrive, the user's next press anywhere but the trigger, any key that is
 *    not a lone modifier, a scroll or a resize CANCELS the open (`watchPending`: window
 *    capture listeners that only record — nothing is prevented), and a second press on the
 *    same trigger cancels it too; a cancelled open's late answer is dropped, so the menu
 *    never pops up over whatever the user did next;
 *  - an open still waiting after `MENU_LOADING_AFTER_MS` shows the panel at once with one
 *    inert "Loading…" row (the Row Actions Menu's `unavailable` entry), so a ⋯ tapped during
 *    a pull says it heard; from then the panel's own dismissal rules apply, and the rows
 *    fill it in place when they come.
 * The menu also closes when the node it acts on is deleted — by a sync, an undo, another
 * window (M5; MenuHost's `mirror.onDeleted` hook).
 *
 * OPENED FROM THE KEYBOARD (attack-p2-1 m8) — Enter or Space on its focused trigger, a click
 * with no pointer behind it (`detail` 0) — the menu takes focus onto its first item, so the
 * keys walk it (RowActionsMenu, translation 11). Opened by a press, it takes no focus: the
 * caret stays in the row editor, which is the point of the whole design. Each trigger says it
 * opens a menu, and whether its menu is open (`aria-haspopup`, `aria-expanded`). */

export type OpenMenu = {
  /** Bumped per open, so a re-open remounts the panel and places it afresh. */
  id: number;
  anchor: MenuAnchor;
  align: "left" | "right";
  actions: RowAction[];
  /** The element that opened it: a press there does not dismiss it, and a second click
   * on it closes it (null for a point — a two-finger click). */
  trigger: Element | null;
  /** The chrome scale it rides (⌘+/⌘−), capped by the window (`menuScale`, M0). */
  scale: number;
  /** The node a row menu acts on (none for the Templates menu): its deletion closes it (M5). */
  nodeId?: string;
  /** Still waiting for its rows: `actions` is the one inert "Loading…" row (M4). */
  loading?: boolean;
  /** Opened from the keyboard: focus goes to its first item (m8). */
  focusFirst?: boolean;
};

/** How a menu was asked for. */
export type OpenVia = { keyboard?: boolean };

/** Whether a trigger's click came from the keyboard (m8): Enter or Space on the focused button
 * fires a click with no pointer behind it (`detail` 0), on the button that has focus. A press
 * never focuses either trigger (both prevent their mousedown), so a pointer's click is never
 * taken for one. */
export function keyboardClick(e: { detail: number; currentTarget: EventTarget | null }): boolean {
  return e.detail === 0 && e.currentTarget !== null && document.activeElement === e.currentTarget;
}

/** How long an open may wait for its rows before the panel shows a "Loading…" row (M4). Far
 * above an unlocked store's answer (a few ms), so a normal open never flashes it. */
export const MENU_LOADING_AFTER_MS = 150;

/** The one row a waiting menu shows: inert, its own glyph-less "unavailable" look. */
const LOADING_ROW: RowAction = { key: "pf-loading", label: "Loading…", onClick: () => {}, disabled: true, disabledKind: "unavailable" };

export const useMenus = create<{ open: OpenMenu | null }>(() => ({ open: null }));

let seq = 0;
/** The open request still waiting for its entries; an answer for any other is stale. */
let pending = 0;
/** The element that asked for it (a second press there cancels it), and the node it is for. */
let pendingTrigger: Element | null = null;
let pendingNode: string | null = null;
/** Stops `watchPending`'s listeners and the loading timer. */
let stopPending: (() => void) | null = null;

function cancelPending(): void {
  pending = 0;
  pendingTrigger = null;
  pendingNode = null;
  stopPending?.();
  stopPending = null;
}

/** Close whichever menu is open (and drop one still on its way). */
export function closeMenus(): void {
  cancelPending();
  if (useMenus.getState().open) useMenus.setState({ open: null });
}

/** While an open waits for its rows (M4): the user's next press outside `trigger`, key, scroll
 * or resize cancels it. Window CAPTURE listeners that only record — nothing is prevented, no
 * pointer event's default touched (CLAUDE.md, *Pointer gestures*, rule 2). A press is a
 * pointerdown or a mousedown (a press no pointerdown armed — a left under a held right, a
 * press after a lost release — arrives as the compat mousedown alone); iPadOS's fake
 * (−1, −1) press is nobody's. Returns the remover. */
function watchPending(trigger: Element | null): () => void {
  const onPress = (e: Event) => {
    if (isPhantomPress(e as MouseEvent)) return;
    const t = e.target instanceof Node ? e.target : null;
    if (trigger && t && trigger.contains(t)) return; // its own trigger: the click decides
    cancelPending();
  };
  const onKey = (e: KeyboardEvent) => {
    if (!MODIFIER_KEYS.has(e.key)) cancelPending();
  };
  const onMove = () => cancelPending();
  window.addEventListener("pointerdown", onPress, true);
  window.addEventListener("mousedown", onPress, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("scroll", onMove, true);
  window.addEventListener("resize", onMove);
  return () => {
    window.removeEventListener("pointerdown", onPress, true);
    window.removeEventListener("mousedown", onPress, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onMove, true);
    window.removeEventListener("resize", onMove);
  };
}

function rectOf(el: Element): MenuAnchor {
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
}

/** The row menu's scale: the outline's font size, clamped the way the template sheet and
 * Settings clamp their chrome, so a tiny outline still gets a readable menu. */
function rowMenuScale(): number {
  return Math.min(Math.max(OutlineLayout.scale(useWindowState.getState().fontSize), 0.9), 2.2);
}

async function openInApp(
  trigger: Element | null,
  anchor: MenuAnchor,
  align: "left" | "right",
  scale: number,
  entries: () => Promise<MenuEntry[]>,
  run: (action: string) => void,
  nodeId: string | undefined,
  via: OpenVia,
  icons?: Readonly<Record<string, RowAction["Icon"]>>,
): Promise<void> {
  // 1. The same trigger while its menu is open — or still on its way — closes it.
  const cur = useMenus.getState().open;
  if (trigger && (cur?.trigger === trigger || pendingTrigger === trigger)) {
    closeMenus();
    return;
  }
  // 2. A live node selection ends: the menu acts on ONE node, and the selection's own
  //    Escape (App.tsx's capture listener, which runs before the menu's) would otherwise
  //    clear it AND close the menu with one press.
  useSelection.getState().clear();
  // 3. The anchor was read synchronously by the caller, before anything could move. The
  //    scale is capped by the window, so the panel is never wider than it (M0).
  const id = ++seq;
  const fit = menuScale(scale, window.innerWidth);
  // A newer open replaces one still waiting (and any menu up).
  closeMenus();
  pending = id;
  pendingTrigger = trigger;
  pendingNode = nodeId ?? null;
  // 4. Until the rows arrive, the user's next move cancels it; after a beat, it shows.
  const unwatch = watchPending(trigger);
  const loading = window.setTimeout(() => {
    if (pending !== id) return;
    unwatch();
    // From here the open panel's own dismissal rules apply (any of them closes the menu,
    // and closeMenus drops the rows still on their way).
    useMenus.setState({ open: { id, anchor, align, actions: [LOADING_ROW], trigger, scale: fit, nodeId, loading: true, focusFirst: via.keyboard } });
  }, MENU_LOADING_AFTER_MS);
  stopPending = () => {
    unwatch();
    window.clearTimeout(loading);
  };
  // 5. The entries, off the main thread on iOS (the commands are async).
  let list: MenuEntry[];
  try {
    list = await entries();
  } catch (e) {
    if (pending === id) closeMenus();
    throw e;
  }
  // 6. A newer open (or a cancel, or a close) since then: drop this answer.
  if (pending !== id) return;
  cancelPending();
  // 7. Open — or fill the panel already showing "Loading…", in place (same id).
  useMenus.setState({ open: { id, anchor, align, actions: toActions(list, run, icons), trigger, scale: fit, nodeId, focusFirst: via.keyboard } });
}

/** The ⋯ menu for `nodeId`, from its button (dropping from the button's bottom-left, as
 * the NSMenu does) or from a POINT (a two-finger click: the tail on the point). A point
 * has no route on the Mac, whose right-click is unchanged. */
export function openRowMenu(nodeId: string, at: Element | { x: number; y: number }, via: OpenVia = {}): Promise<void> {
  if (caps.nativeMenus) {
    if (!(at instanceof Element)) return Promise.resolve();
    const r = at.getBoundingClientRect();
    return api.popupRowMenu(nodeId, r.left, r.bottom);
  }
  const isEl = at instanceof Element;
  // The action runs INSIDE the item's click: `performRowMenuAction` reaches the clipboard
  // before its first await, so a Copy stays within the tap's user activation, which iOS
  // WebKit requires of a clipboard write.
  const run = (action: string) =>
    void performRowMenuAction(action, nodeId).catch((e) => dbg(`row menu ${action} failed: ${String(e)}`));
  return openInApp(
    isEl ? at : null,
    isEl ? rectOf(at) : pointAnchor(at.x, at.y),
    "left",
    rowMenuScale(),
    // The tracker entry (D7) on the iPad, never on the iPhone (D20): the page says which it is.
    () => api.rowMenuSpec(nodeId, caps.projectTracker),
    run,
    nodeId,
    via,
  );
}

/** Whether the menu up is the one opened from `ref`'s element (its trigger's `aria-expanded`,
 * m8). The ref is read when the menus change, so a row re-renders only when its own answer
 * flips — and mounting one costs no extra render. */
export function useMenuOpenFrom(ref: { readonly current: Element | null }): boolean {
  return useMenus((s) => s.open !== null && s.open.trigger !== null && s.open.trigger === ref.current);
}

/** Close the row menu acting on any of `ids` — open, or still on its way (M5). */
export function closeMenusFor(ids: Set<string>): void {
  const o = useMenus.getState().open;
  if ((o?.nodeId && ids.has(o.nodeId)) || (pending !== 0 && pendingNode !== null && ids.has(pendingNode))) closeMenus();
}

/** The keyboard toolbar's Kind picker (Phase 12.1, design-p12 §4.3), from its Kind button: the
 * Row Actions Menu with Bullet, Checkbox, Prompt and Divider (`KIND_PICKER`, a page-built list —
 * this menu has no NSMenu twin), each behind its kind's own glyph (`KIND_ICONS`; Ryan, 2026-12-23), pinned to the button's right edge at the row menu's scale, and
 * flipping up near the foot of the page as every in-app menu does. `nodeId` is passed, so the menu
 * closes when the row is deleted (M5). A choice dispatches its ⌘1–⌘4 (`TOOLBAR_KEYS`,
 * `via: "toolbar"`) at the editor that was focused when it opened — the items prevent their
 * mousedown, so that editor, its caret and the soft keyboard are still there — and RowEditor's own
 * key handling does the rest. Mobile only: the toolbar is never shown on the Mac. */
export function openKindMenu(trigger: Element, nodeId: string, via: OpenVia = {}): Promise<void> {
  const editor = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const run = (action: string) => {
    const k = KIND_PICKER.find((x) => x.action === action);
    if (!k) return;
    dispatchKey(TOOLBAR_KEYS[k.key], "toolbar", editor?.isConnected ? editor : document.activeElement);
  };
  return openInApp(trigger, rectOf(trigger), "right", rowMenuScale(), () => Promise.resolve(kindPickerEntries()), run, nodeId, via, KIND_ICONS);
}

/** The TopBar Templates menu, from its button — pinned to the button's right edge in-app
 * (the TopBar's right group), at the TopBar's own scale. */
export function openTemplatesMenu(at: Element, scale: number, via: OpenVia = {}): Promise<void> {
  const r = at.getBoundingClientRect();
  if (caps.nativeMenus) return api.popupTemplatesMenu(r.left, r.bottom);
  const run = (action: string) =>
    void handleTemplatesMenuAction(action).catch((e) => dbg(`templates menu ${action} failed: ${String(e)}`));
  return openInApp(at, rectOf(at), "right", scale, () => api.templatesMenuSpec(), run, undefined, via);
}

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
