import { useSyncExternalStore } from "react";
import { selectionOffsets } from "../lib/caret";
import { caps, onWidthClassChange } from "../lib/platform";
import { abortLivePress } from "../lib/pointerSession";
import { presentationTakesEscape } from "../lib/presentation";
import { askOpen } from "./ask";
import { pruneIfEmptyOnDefocus } from "./controller";
import { closeMenus, useMenus } from "./menus";
import { mirror, subscribeStructure } from "./mirror";
import { takesTyping } from "./paneDrawer";
import { useSelection } from "./selection";
import { useSettings } from "./settings";
import { templateEditorOpen } from "./templateEditor";
import { trackerPaneShownNow } from "./tracker";
import { setLabelsReadOnly } from "./trackerLabel";
import { type CaretIntent, type FocusField, useWindowState } from "./windowState";

/**
 * Presentation Mode, per window (the Project Tracker plan's D11, step 5.1): whether this window is
 * presenting, and what entering and leaving do. Session-only by construction — module state of this
 * window's page, never in `windowState`'s persisted payload, so it is neither remembered across a relaunch
 * nor seeded into a new window (D11).
 *
 * It presents only while the pane can be drawn (D9, `trackerPaneShownNow`: the desktop or a regular-width
 * iPad window, with a counting project) — Play shows exactly then (`TopBar`) — and leaves by itself when
 * that stops holding: the last project removed (by another window, a peer, the menu bar's Undo), or an iPad
 * window narrowed below 700 px. The top bar then shows everything again.
 *
 * Entering ends whatever was being edited, so nothing types behind the presentation (D13: in Presentation
 * Mode nothing edits): an outline row's edit — its caret noted first, and a row that leaving the edit would
 * prune (empty) exempted once, so the round trip can give it back — a node selection, an in-app menu, and a
 * tracker label's edit (`setLabelsReadOnly(true)`, the read-only switch Phase 4 left: every label read-only
 * until it leaves). Leaving by Play or Esc puts the caret back in the row it was in, at the offset noted
 * (a note's at its end, as a note always opens), without moving the outline; leaving by itself (the pane gone)
 * puts back nothing, and a kept empty row is pruned then as leaving it would have.
 *
 * Esc (`installPresentation`): a window BUBBLE listener, so every keyboard layer that owns an Escape has
 * run before it (the rule and its reasons: `lib/presentation.ts`); when it is Presentation Mode's, it is
 * prevented, so it never reaches anything else. While presenting App's window handler stands down as it
 * does under the template sheet (the font keys still scale the lanes, D17; ⌘Z / ⇧⌘Z are swallowed), and
 * the node-selection keys and the iPad menu bar's Undo / Redo stand down too (App.tsx). The Mac's menu bar
 * goes to the store directly (CLAUDE.md, M2), so a CLICKED Edit ▸ Undo / Redo there still acts while
 * presenting — the accepted gap the template sheet has, recorded on the hub (the Phase 5 review); only the key
 * equivalent is swallowed.
 */

interface NotedFocus {
  readonly id: string;
  readonly field: FocusField;
  readonly caret: CaretIntent;
}

let presenting = false;
let noted: NotedFocus | null = null;
const subs = new Set<() => void>();

/** Whether this window is presenting now. */
export function presentingNow(): boolean {
  return presenting;
}

export function subscribePresenting(cb: () => void): () => void {
  subs.add(cb);
  return () => {
    subs.delete(cb);
  };
}

/** Whether this window is presenting, as a React subscription (re-renders only when it flips). */
export function usePresenting(): boolean {
  return useSyncExternalStore(subscribePresenting, presentingNow);
}

function setPresenting(on: boolean): void {
  presenting = on;
  setLabelsReadOnly(on);
  for (const cb of [...subs]) cb();
}

/** The outline's focus as it stands: the focused row, its field, and the caret in it — the live editor's
 * selection end (a selection comes back as a caret at its end), or its end when the editor holds the DOM
 * focus with no selection (a note always opens at its end). A focused row whose editor is not live — the
 * desktop's outline scrolled it out of view and unmounted it — keeps the caret it would have taken back on
 * scrolling to it, the window's own `caretIntent` (the Phase 5 review). Null when no row is focused. */
function noteOutlineFocus(): NotedFocus | null {
  const s = useWindowState.getState();
  if (s.focusId === null) return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement && active.closest(`.node-row[data-node-id="${CSS.escape(s.focusId)}"]`))) {
    return { id: s.focusId, field: s.focusField, caret: s.caretIntent };
  }
  let offset: number | null = null;
  if (s.focusField === "main" && active.isContentEditable) offset = selectionOffsets(active)?.end ?? null;
  return { id: s.focusId, field: s.focusField, caret: offset === null ? { type: "end" } : { type: "at", offset } };
}

/** Start presenting (Play). Refused — answering false — when already presenting or when the pane cannot be
 * drawn (no Play shows then). */
export function enterPresentation(): boolean {
  if (presenting || !trackerPaneShownNow()) return false;
  // ⌘⇧P can come in the middle of a mouse's drag, as Play never could: a row's, the tracker handle's, a sweep.
  // It ends there, committing nothing behind the presentation.
  abortLivePress();
  noted = noteOutlineFocus();
  const ws = useWindowState.getState();
  if (noted !== null) {
    // An empty row would be pruned as its edit ends; the round trip gives it back instead (leaving by
    // itself prunes it then).
    const rec = mirror.get(noted.id);
    if (rec && rec.kind !== "line" && rec.text === "" && rec.note === "" && !mirror.hasChildren(noted.id)) ws.setExemptPruneOnce(noted.id);
  }
  // The row's (or the note's) own blur ends its edit, as any press away does; `clearFocus` too when its
  // editor did not hold the DOM focus.
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest(".app-body")) active.blur();
  if (ws.focusId !== null) ws.clearFocus();
  useSelection.getState().clear();
  closeMenus();
  setPresenting(true);
  return true;
}

/** Stop presenting. `restoreFocus` (Play, Esc): the noted row gets its caret back, if it still exists — with the
 * outline's scroll place kept (`keepScroll`: no reveal scroll, no caret follow until the user's own key or press), so
 * a round trip with the edited row scrolled out of view leaves the outline where it was (the Phase 5 review). */
export function leavePresentation(restoreFocus = true): void {
  if (!presenting) return;
  setPresenting(false);
  const n = noted;
  noted = null;
  if (n === null) return;
  const ws = useWindowState.getState();
  if (restoreFocus && ws.focusId === null && mirror.get(n.id)) ws.focusNode(n.id, n.field, n.caret, { keepScroll: true });
  else void pruneIfEmptyOnDefocus(n.id);
}

/** Play, or ⌘⇧P (App's window keys): in, or out. */
export function togglePresentation(): void {
  if (presenting) leavePresentation();
  else enterPresentation();
}

/** Esc, and leaving when the pane can no longer be drawn (App, behind `caps.projectTracker`). Returns the
 * remover. */
export function installPresentation(): () => void {
  const onKey = (e: KeyboardEvent) => {
    const take = presentationTakesEscape({
      presenting,
      key: e.key,
      modified: e.metaKey || e.ctrlKey || e.altKey || e.shiftKey,
      prevented: e.defaultPrevented,
      composing: e.isComposing,
      menu: useMenus.getState().open !== null,
      ask: askOpen(),
      sheet: templateEditorOpen(),
      settings: useSettings.getState().settingsOpen,
      field: takesTyping(document.activeElement as HTMLElement | null),
    });
    if (!take) return;
    e.preventDefault();
    leavePresentation();
  };
  window.addEventListener("keydown", onKey);
  const check = () => {
    if (presenting && !trackerPaneShownNow()) leavePresentation(false);
  };
  const offStructure = subscribeStructure(check);
  const offWidth = caps.dockByWidth ? onWidthClassChange(check) : () => {};
  return () => {
    window.removeEventListener("keydown", onKey);
    offStructure();
    offWidth();
  };
}

// Module-level state must never be split across HMR generations — a hot update that swapped this module
// would strand its readers on a fresh copy. Decline hot updates so edits here trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
