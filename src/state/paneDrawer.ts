import { onWidthClassChange, phonePaneOverlay, type WidthClass } from "../lib/platform";
import { askOpen } from "./ask";
import { dismissField, useKeyboard } from "./keyboard";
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
 * Since Phase 15 (design-p15 D15.2, D15.4) the drawer is the phone page's pane only BELOW the pane
 * line (700 px, `phonePaneOverlay`); from it the pane is the iPad's in-grid sidebar, which none of the
 * above applies to (a focus leaves it open, opening it blurs nothing, Escape is not its). So every
 * reaction and the Escape read the live answer at the moment they run — never a value cached at
 * install — and the module also owns the pane's state across the switch (`paneAtSwitch`):
 *
 *   - REGULAR → COMPACT: the open sidebar becomes the open drawer, EXCEPT while a field is focused or
 *     the soft keyboard is up, when it closes (D13.27: the drawer never shares the screen with the
 *     soft keyboard). No dismiss runs: the state did not open.
 *   - COMPACT → REGULAR: the sidebar shows if the drawer was open or the regular-width preference
 *     (`paneRegularOpen`, windowState) is open. The drawer's reactions are not asked (the page is
 *     regular by then), so a restored sidebar never ends the edit the phone opened on.
 *
 * Installed from App behind `caps.paneDrawer` — the phone idiom, at every width — never at module
 * scope, so the desktop and the iPad install nothing. Stateful (the mount flag): it declines HMR, as
 * every `state/` module does. */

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

/** Pure (Phase 15, D15.4): whether the pane is open just after the phone page crosses the pane line
 * `to` the given width class — `open` its state before, `regularOpen` the regular-width preference,
 * `editing` a field focused or the soft keyboard up. */
export function paneAtSwitch(to: WidthClass, s: { open: boolean; regularOpen: boolean; editing: boolean }): boolean {
  return to === "compact" ? s.open && !s.editing : s.open || s.regularOpen;
}

const TYPED_INPUTS = new Set(["text", "search", "url", "email", "password", "tel", "number"]);

/** Whether this element takes typing (so a soft keyboard is up, or rises, for it): a text field, a
 * textarea or an editable — not a checkbox, a colour well or a button. */
export function takesTyping(el: { tagName?: string; type?: string; isContentEditable?: boolean } | null | undefined): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA") return true;
  return el.tagName === "INPUT" && TYPED_INPUTS.has((el.type ?? "text").toLowerCase());
}

/** A field is focused or the soft keyboard is up, now (D13.27's test at the switch): an outline row
 * in edit, any typed field (Settings' pairing field, the template sheet's), or a soft keyboard of this
 * app's on screen. */
function editingNow(): boolean {
  if (useWindowState.getState().focusId !== null) return true;
  const k = useKeyboard.getState();
  if (k.soft && k.local !== false) return true;
  return typeof document !== "undefined" && takesTyping(document.activeElement as HTMLElement | null);
}

let mounted = false;

/** FocusPane's mount effect (under `caps.paneDrawer`): whether the pane is in the page — it is not
 * while the pairing card shows in its place. */
export function setPaneMounted(on: boolean): void {
  mounted = on;
}

/** The drawer's reactions and its Escape (App, behind `caps.paneDrawer`), each asking the live pane
 * line, and the pane's state across that line's switch. Returns the remover. */
export function installPaneDrawer(): () => void {
  const off = useWindowState.subscribe((next, prev) => {
    // The in-grid sidebar (a regular-width phone page) is not a drawer: nothing reacts.
    if (!phonePaneOverlay()) return;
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
      open: phonePaneOverlay() && useWindowState.getState().focusPaneExpanded,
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
  // The pane line crossed (D15.4): the state the other side of it starts in. The media query has
  // already changed when this runs, so the reactions above, asked by this set, read the NEW side.
  const offSwitch = onWidthClassChange((w) => {
    const s = useWindowState.getState();
    const open = paneAtSwitch(w, { open: s.focusPaneExpanded, regularOpen: s.paneRegularOpen, editing: editingNow() });
    if (open !== s.focusPaneExpanded) useWindowState.setState({ focusPaneExpanded: open });
  });
  return () => {
    off();
    offSwitch();
    window.removeEventListener("keydown", onKey, true);
  };
}

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
