import { create } from "zustand";
import { useSelection } from "./selection";
import { useWindowState } from "./windowState";

/** Touch multi-select (Phase 12.3, design-p12 §4.5): a MODE, entered from the row menu's "Select"
 * (`performRowMenuAction("select")` — the menu Phase 11's long-press opens, or the focused row's ⋯),
 * in which a finger tap on a row moves the selection's far end there (shift-click semantics: the
 * outline's touch arena takes the tap — `touchOutline.ts`'s `extend` recognizer — and consumes it,
 * so no compat mousedown, focus, drill or clear follows), and the selection bar (`SelectionBar.tsx`)
 * acts on the block. The selection itself is the desktop's (`state/selection.ts`, one contiguous
 * one-level range): this store only says whether the MODE is live.
 *
 * The mode ends with the selection, whatever ends it (Escape, ⌫, Delete, a fold, an outside press,
 * a committed back swipe — as the TopBar's ‹ ends it — `refresh()` resolving to nothing, an in-app
 * menu opening, Done), and a field taking focus while
 * it is live ends the selection — so nothing is focused while a touch selection is live, and the
 * keyboard toolbar and the selection bar never coexist (`installTouchSelection`).
 *
 * Mobile only (`caps.touchSelection`): `installTouchSelection` is called from App behind it, and
 * nothing else reaches `beginTouchSelection` on the Mac (its NSMenu has no Select). Stateful: it
 * declines HMR, as every `state/` module does. */
export interface TouchSelectState {
  live: boolean;
}

export const useTouchSelect = create<TouchSelectState>(() => ({ live: false }));

/** "Select" on `nodeId`'s row menu: in the desktop's order — every desktop start path blurs and
 * clears focus BEFORE it starts the range (`performDecision`'s ⇧↑/⇧↓, RowEditor's shift-click) —
 * so the soft keyboard goes down (a mode with no caret) and the two bars never coexist. A one-row
 * selection is legal. Select on an EMPTY focused row lets the defocus prune delete it; `refresh()`
 * then resolves nothing and the mode ends at once (an empty row is nothing to select). */
export function beginTouchSelection(nodeId: string): void {
  (document.activeElement as HTMLElement | null)?.blur();
  useWindowState.getState().clearFocus();
  useSelection.getState().start(nodeId, nodeId);
  useTouchSelect.setState({ live: useSelection.getState().isActive() });
}

/** Done: the mode and the selection end together. */
export function endTouchSelection(): void {
  useTouchSelect.setState({ live: false });
  useSelection.getState().clear();
}

/** The two rules that keep the mode honest, installed from App behind `caps.touchSelection` (never
 * at module scope, so the desktop installs nothing): the selection resolving to nothing ends the
 * mode, and a field taking focus while it is live clears the selection (which then ends the mode).
 * Returns the remover. */
export function installTouchSelection(): () => void {
  const offSel = useSelection.subscribe((s) => {
    if (s.resolved === null && useTouchSelect.getState().live) useTouchSelect.setState({ live: false });
  });
  const offFocus = useWindowState.subscribe((s, prev) => {
    if (s.focusId !== null && s.focusId !== prev.focusId && useTouchSelect.getState().live) useSelection.getState().clear();
  });
  return () => {
    offSel();
    offFocus();
  };
}

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
