import { askOpen } from "./ask";
import { dismissField } from "./keyboard";
import { useMenus } from "./menus";
import { useSettings } from "./settings";
import { templateEditorOpen } from "./templateEditor";
import { endTouchSelection } from "./touchSelect";
import { useWindowState } from "./windowState";

/** The phone's focus pane as a left drawer (Phase 13, design-p13 D13.25–D13.27; `caps.paneDrawer`,
 * the iPhone only): what keeps the drawer and the soft keyboard off the screen together, and its
 * Escape. The drawer itself is the sidebar dock drawn over the outline (FocusPane, styles.css);
 * this module only reacts to the window state's TRANSITIONS, so nothing is ever forced and
 * `focusPaneExpanded` stays the only state (Phase 12's strip force-close, `data-forced`, is the
 * iPad's top strip's and never runs here: the phone's dock is the sidebar).
 *
 *   - OPENING (false → true) with the pane mounted DISMISSES: a blur of the active element (Phase
 *     12's Dismiss — never Escape, D12.5), then `clearFocus()`, then the touch selection ended, in
 *     the order a touch selection starts (`beginTouchSelection`), so neither the keyboard bar nor the
 *     selection bar is left acting on rows under the scrim. A brand-new empty row is pruned by the
 *     controller's defocus prune, as the bar's Dismiss prunes one.
 *   - OPENING with the pane NOT mounted (the pairing card shows in its place) is REFUSED: put back
 *     to closed in the same task, nothing blurred — a joined outline never starts under an open
 *     drawer.
 *   - A FOCUS while it is open — `focusId` becoming a node, or `focusEpoch` bumped with one focused
 *     — CLOSES it (a hardware key's route, anything). A member's tap focuses nothing: it closes the
 *     drawer itself (FocusPane).
 *   - ESCAPE from a hardware keyboard closes it when it is the topmost surface — no Settings,
 *     template sheet, in-app menu or ask over it (the SPARC Design System Modal's "Escape closes the
 *     topmost" rule).
 *
 * Installed from App behind `caps.paneDrawer` (never at module scope, so the desktop and the iPad
 * install nothing). Stateful (the mount flag): it declines HMR, as every `state/` module does. */

/** What the drawer's transitions read from the window state. */
export interface DrawerFacts {
  focusPaneExpanded: boolean;
  focusId: string | null;
  focusEpoch: number;
}

export type DrawerReaction = "dismiss" | "refuse" | "close" | null;

/** Pure: what one window-state change asks of the drawer. Opening wins over a focus set in the same
 * update (the dismiss clears that focus). */
export function drawerReaction(prev: DrawerFacts, next: DrawerFacts, mounted: boolean): DrawerReaction {
  if (!prev.focusPaneExpanded && next.focusPaneExpanded) return mounted ? "dismiss" : "refuse";
  if (prev.focusPaneExpanded && next.focusPaneExpanded && next.focusId !== null && (next.focusId !== prev.focusId || next.focusEpoch !== prev.focusEpoch)) return "close";
  return null;
}

/** Pure: whether Escape is the drawer's — it is open and nothing is over it. */
export function drawerTakesEscape(s: { open: boolean; settings: boolean; sheet: boolean; menu: boolean; ask: boolean }): boolean {
  return s.open && !s.settings && !s.sheet && !s.menu && !s.ask;
}

let mounted = false;

/** FocusPane's mount effect (under `caps.paneDrawer`): whether the pane is in the page — it is not
 * while the pairing card shows in its place. */
export function setPaneMounted(on: boolean): void {
  mounted = on;
}

/** The drawer's reactions and its Escape (App, behind `caps.paneDrawer`). Returns the remover. */
export function installPaneDrawer(): () => void {
  const off = useWindowState.subscribe((next, prev) => {
    const r = drawerReaction(prev, next, mounted);
    if (r === "dismiss") {
      // Phase 12's Dismiss itself (the toolbar's, and G4-1's hide-key end): one definition of the action.
      dismissField();
      useWindowState.getState().clearFocus();
      endTouchSelection();
    } else if (r === "refuse" || r === "close") {
      useWindowState.getState().closeFocusPane();
    }
  });
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const take = drawerTakesEscape({
      open: useWindowState.getState().focusPaneExpanded,
      settings: useSettings.getState().settingsOpen,
      sheet: templateEditorOpen(),
      menu: useMenus.getState().open !== null,
      ask: askOpen(),
    });
    if (!take) return;
    e.preventDefault();
    useWindowState.getState().closeFocusPane();
  };
  window.addEventListener("keydown", onKey, true);
  return () => {
    off();
    window.removeEventListener("keydown", onKey, true);
  };
}

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
