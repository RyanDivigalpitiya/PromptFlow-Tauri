import { create } from "zustand";
import type { MenuAnchor, RowAction } from "../components/popover/RowActionsMenu";
import { api } from "../lib/api";
import { OutlineLayout } from "../lib/layout";
import { pointAnchor, toActions } from "../lib/menuModel";
import { caps } from "../lib/platform";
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
 * same model the NSMenus are built from (`row_menu_spec` / `templates_menu_spec`). */

export type OpenMenu = {
  /** Bumped per open, so a re-open remounts the panel and places it afresh. */
  id: number;
  anchor: MenuAnchor;
  align: "left" | "right";
  actions: RowAction[];
  /** The element that opened it: a press there does not dismiss it, and a second click
   * on it closes it (null for a point — a two-finger click). */
  trigger: Element | null;
  /** The chrome scale it rides (⌘+/⌘−). */
  scale: number;
};

export const useMenus = create<{ open: OpenMenu | null }>(() => ({ open: null }));

let seq = 0;
/** The open request still waiting for its entries; an answer for any other is stale. */
let pending = 0;

/** Close whichever menu is open (and drop one still on its way). */
export function closeMenus(): void {
  pending = 0;
  if (useMenus.getState().open) useMenus.setState({ open: null });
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
): Promise<void> {
  // 1. The same trigger while its menu is open closes it.
  const cur = useMenus.getState().open;
  if (trigger && cur?.trigger === trigger) {
    closeMenus();
    return;
  }
  // 2. A live node selection ends: the menu acts on ONE node, and the selection's own
  //    Escape (App.tsx's capture listener, which runs before the menu's) would otherwise
  //    clear it AND close the menu with one press.
  useSelection.getState().clear();
  // 3. The anchor was read synchronously by the caller, before anything could move.
  const id = ++seq;
  pending = id;
  // 4. The entries, off the main thread on iOS (the commands are async).
  const list = await entries();
  // 5. A newer open (or a close) since then: drop this answer.
  if (pending !== id) return;
  pending = 0;
  // 6. Open.
  useMenus.setState({ open: { id, anchor, align, actions: toActions(list, run), trigger, scale } });
}

/** The ⋯ menu for `nodeId`, from its button (dropping from the button's bottom-left, as
 * the NSMenu does) or from a POINT (a two-finger click: the tail on the point). A point
 * has no route on the Mac, whose right-click is unchanged. */
export function openRowMenu(nodeId: string, at: Element | { x: number; y: number }): Promise<void> {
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
    () => api.rowMenuSpec(nodeId),
    run,
  );
}

/** The TopBar Templates menu, from its button — pinned to the button's right edge in-app
 * (the TopBar's right group), at the TopBar's own scale. */
export function openTemplatesMenu(at: Element, scale: number): Promise<void> {
  const r = at.getBoundingClientRect();
  if (caps.nativeMenus) return api.popupTemplatesMenu(r.left, r.bottom);
  const run = (action: string) =>
    void handleTemplatesMenuAction(action).catch((e) => dbg(`templates menu ${action} failed: ${String(e)}`));
  return openInApp(at, rectOf(at), "right", scale, () => api.templatesMenuSpec(), run);
}

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
