import { invoke } from "@tauri-apps/api/core";
import { api } from "../lib/api";
import { confirmAction } from "../lib/confirm";
import { flattenDrillRoot, flattenRoots, type RenderRow } from "../lib/flatten";

/** Dev diagnostics to the terminal (see commands::log_msg). */
export function dbg(msg: string) {
  void invoke("log_msg", { msg }).catch(() => {});
}
import type { KeyDecision } from "../lib/keys";
import { DIVIDER_TRACKER_ACTIONS, trackerMenuRole } from "../lib/menuModel";
import { nodeCopy, rememberNodeCopy, type ClipNode } from "../lib/nodeClipboard";
import { toMarkdown } from "../lib/runs";
import { inheritableKind, type NodeKind, type Stage } from "../lib/types";
import { runCollapseAnim, runRowsAnim } from "./collapseAnim";
import { mirror, subscribeStructure } from "./mirror";
import { noteTrackerAction } from "./tracker";
import { markCompleting } from "./rowAnim";
import { useSelection, type SelectionResolved } from "./selection";
import { beginTouchSelection } from "./touchSelect";
import { useWindowState, windowLabel, type CaretIntent, type FocusField } from "./windowState";
import { caps } from "../lib/platform";
import { askOpen } from "./ask";
import { keyboardPutDown } from "./keyboard";
import { closeMenusFor, useMenus } from "./menus";
import { presentingNow } from "./presentation";
import { useSettings } from "./settings";
import { templateEditorOpen, useTemplateEditor } from "./templateEditor";
import { labelEdit, subscribeLabelEdit } from "./trackerLabel";

/** The outline's gesture semantics — the port of OutlineView's glue between key
 * decisions and store mutations. Module-level functions with stable identities (rows
 * are published by OutlineView each render), so row components never re-render from
 * callback churn. */

let currentRows: RenderRow[] = [];

export function publishRows(rows: RenderRow[]) {
  if (rows === currentRows) return;
  const prev = currentRows;
  currentRows = rows;
  noteRowsChanged(prev);
}

export function visibleRows(): RenderRow[] {
  return currentRows;
}

function ws() {
  return useWindowState.getState();
}

/** A row is being edited: it holds the focus, and its keyboard is not one he has just put away with its own
 * hide key (`keyboardPutDown`; never on the Mac). What every mobile route asks before it keeps a caret. */
export const editLive = (): boolean => ws().focusId !== null && !keyboardPutDown();

/** On mobile, the edit a gesture began in has been put down while the store was answering it (Dismiss right
 * after a Return). A caret placed now would start no keyboard and type nothing, and later gestures would
 * take it for an edit. */
const editEnded = (): boolean => !caps.caretMakes && !editLive();

function rowIndex(id: string): number {
  return currentRows.findIndex((r) => r.kind === "node" && r.nodeId === id);
}

/** The nearest FOCUSABLE node row before/after `id` in visible order. A divider has no
 * editor at all (NodeRow's `line` branch renders a rule, not a RowEditor), so focusing
 * one drops the caret out of the outline entirely and the next arrow press has nothing
 * to move from — the caret STEPS OVER a divider instead, and so do the other callers
 * that hand focus to a neighbour (backspace-on-empty, ⌘Enter's move-to-next). */
function neighborNode(id: string, dir: -1 | 1): RenderRow | null {
  const idx = rowIndex(id);
  if (idx < 0) return null;
  for (let i = idx + dir; i >= 0 && i < currentRows.length; i += dir) {
    const row = currentRows[i];
    if (row.kind !== "node") continue;
    if (mirror.get(row.nodeId)?.kind === "line") continue;
    return row;
  }
  return null;
}

/** `neighborNode` for a row about to be DELETED with its subtree: in `dir` = 1 the first
 * focusable row after the node's visible descendants, which go with it. */
function neighborPastSubtree(id: string, dir: -1 | 1): RenderRow | null {
  if (dir < 0) return neighborNode(id, -1);
  const idx = rowIndex(id);
  if (idx < 0) return null;
  const depth = currentRows[idx].depth;
  for (let i = idx + 1; i < currentRows.length; i++) {
    const row = currentRows[i];
    if (row.depth <= depth && row.kind === "node") {
      if (mirror.get(row.nodeId)?.kind === "line") continue;
      return row;
    }
  }
  return null;
}

async function applyOut(
  out: { newNode: string | null; expand: string[] },
  caret: CaretIntent = { type: "start" },
) {
  if (out.expand.length > 0) ws().expandMany(out.expand);
  if (out.newNode) ws().focusNode(out.newNode, "main", caret);
}

/** Client-side mirror of Store::indent's target rule (store.rs): the nearest previous
 * sibling, skipping completed ones under hide-completed; null when there is none or it
 * is a divider. Advisory only — the store stays authoritative; this exists so the
 * destination can be EXPANDED before the invoke. `expandMany(out.expand)` runs after
 * the awaited delta, and in between the moved row is absent from the flatten: React
 * unmounts it and remounts it as a brand-new row a commit later, which costs a
 * one-frame flash, the caret, and any glide. Same total work, one commit earlier. */
export function indentTargetParent(
  nodeId: string,
  hideCompleted: boolean,
): string | null {
  const rec = mirror.get(nodeId);
  if (!rec) return null;
  const sibs = mirror.childrenOf(rec.parent);
  let i = sibs.indexOf(nodeId) - 1;
  while (i >= 0 && hideCompleted && mirror.get(sibs[i])?.isCompleted) i--;
  if (i < 0) return null;
  return mirror.get(sibs[i])?.kind === "line" ? null : sibs[i];
}

// MARK: Key decisions

export async function performDecision(
  nodeId: string,
  decision: KeyDecision,
  selStart: number,
  selEnd: number,
  currentText: string,
) {
  switch (decision) {
    case "newNode": {
      const before = currentText.slice(0, selStart);
      const after = currentText.slice(selEnd);
      // Enter at line start leaves the source empty and moves on — an intentional
      // split, not abandonment; exempt it from the next defocus-prune.
      if (before === "") ws().setExemptPruneOnce(nodeId);
      // The drill root always splits into a first child, as its "+" does: its siblings are
      // not drawn, so a sibling — what a childless or window-collapsed root made — took the
      // caret out of sight.
      const isDrillRoot = ws().drill === nodeId;
      const out = await api.commitNewNode(
        nodeId,
        before,
        after,
        isDrillRoot || !ws().collapsed.has(nodeId),
        ws().hideCompleted,
        isDrillRoot,
      );
      await applyOut(editEnded() ? { ...out, newNode: null } : out);
      break;
    }
    case "toggleComplete":
      await toggleCompleted(nodeId, { spawnNext: true });
      break;
    case "indent": {
      const hide = ws().hideCompleted;
      const target = indentTargetParent(nodeId, hide);
      if (target) ws().expandMany([target]);
      const out = await api.indent(nodeId, hide);
      ws().expandMany(out.expand); // idempotent; usually a no-op after the above
      break;
    }
    case "outdent":
      await api.outdent(nodeId);
      break;
    case "deleteEmpty":
      await deleteAndFocusPrev(nodeId);
      break;
    case "arrowUp": {
      const prev = neighborNode(nodeId, -1);
      if (prev) ws().focusNode(prev.nodeId, "main", { type: "lastLineStart" });
      break;
    }
    case "arrowDown": {
      const next = neighborNode(nodeId, 1);
      if (next) ws().focusNode(next.nodeId, "main", { type: "start" });
      break;
    }
    case "extendSelectUp":
    case "extendSelectDown": {
      // ⇧↑/⇧↓ at a boundary line grows a NODE selection from the caret's node to its
      // nearest visible sibling; no visible sibling → stay native (no-op here).
      const node = mirror.get(nodeId);
      if (!node) break;
      const dir = decision === "extendSelectUp" ? -1 : 1;
      const sibs = mirror.childrenOf(node.parent);
      let i = sibs.indexOf(nodeId) + dir;
      while (
        i >= 0 &&
        i < sibs.length &&
        ws().hideCompleted &&
        mirror.get(sibs[i])?.isCompleted
      ) {
        i += dir;
      }
      if (i < 0 || i >= sibs.length) break;
      ws().clearFocus();
      (document.activeElement as HTMLElement | null)?.blur();
      useSelection.getState().start(nodeId, sibs[i]);
      break;
    }
    default:
      break;
  }
}

// MARK: Completion (the focused-node ⌘Enter path, with the spawn-a-sibling rule)

export async function toggleCompleted(
  nodeId: string,
  opts: { spawnNext: boolean } = { spawnNext: false },
) {
  const node = mirror.get(nodeId);
  if (!node || node.kind === "line") return;
  const completing = !node.isCompleted;
  // Play the check/pop the moment the user acts (before the store round-trip), so the
  // row is already flagged when its completed delta re-renders it.
  if (completing) markCompleting(nodeId);
  // Armed BEFORE the invoke. store://delta is emitted synchronously inside the Rust
  // command and can land before the invoke promise resolves, leaving a window where the
  // node is completed and NOT yet in keepVisible — the flatten drops it, so the row
  // unmounts and remounts a tick later. It is also load-bearing for the animation: with
  // the grace already armed, the completion delta produces an IDENTICAL flatten,
  // runRowsAnim declines, and the leave is owned solely by the grace timer. Pre-arming is
  // inert if the toggle fails, since keepVisible is only consulted for completed nodes.
  if (completing && ws().hideCompleted) holdVisible(nodeId);
  await api.toggleCompleted(nodeId);
  if (!completing) return;
  const s = ws();
  if (!opts.spawnNext || editEnded()) return;
  // Never spawn for the drill root — the sibling would render outside the drilled view.
  if (s.drill === nodeId) return;
  const sibs = mirror.childrenOf(node.parent);
  const isLast = sibs.length > 0 && sibs[sibs.length - 1] === nodeId;
  if (isLast) {
    const out = await api.insertSiblingAfter(nodeId, inheritableKind(node.kind));
    await applyOut(editEnded() ? { ...out, newNode: null } : out);
  } else {
    const next = neighborNode(nodeId, 1);
    if (next) s.focusNode(next.nodeId, "main", { type: "end" });
  }
}

// MARK: Deletion

/** Delete a row and put the caret on the row above it — or, with none above (the
 * outline's first row), on the row below it, past its subtree: the caret never vanishes
 * because there was nothing above (Ryan, 2026-12-18). On mobile the store's delta has done that by the
 * answer, if the caret was in the rows that went (`caretOnDeleted`, the same choice of row); a caret in
 * another row stays there, and with none, none is made. A blank row it went into is his own doing here, so
 * leaving that row prunes it as ever: `moveLiveCaret`'s sparing is taken back. */
export async function deleteAndFocusPrev(nodeId: string) {
  const prev = neighborNode(nodeId, -1);
  const next = prev ? null : neighborPastSubtree(nodeId, 1);
  const held = caretInSubtree(nodeId);
  await api.deleteNode(nodeId);
  const s = ws();
  if (caps.caretSameStep) {
    if (held && s.exemptPruneOnce === s.focusId) s.setExemptPruneOnce(null);
    return;
  }
  if (prev) s.focusNode(prev.nodeId, "main", { type: "end" });
  else if (next && mirror.get(next.nodeId)) s.focusNode(next.nodeId, "main", { type: "start" });
  else s.clearFocus();
}

/** ⌘4 on the row being edited: it becomes a divider, which has no editor, so the caret
 * moves to the row below — or, with none, the row above (Ryan, 2026-12-18) — rather than
 * leaving the outline. Only while the caret is still in that row when the kind lands: a
 * click elsewhere in between keeps its own focus. On mobile it has moved by then, to the same row, in the
 * commit of the store's delta that took the editor away (`keepCaretDrawn`). */
export async function convertToDivider(nodeId: string) {
  const node = mirror.get(nodeId);
  if (!node || node.kind === "line") return;
  const below = neighborNode(nodeId, 1);
  const above = below ? null : neighborNode(nodeId, -1);
  await api.setKind(nodeId, "line");
  if (caps.caretSameStep) return;
  const s = ws();
  if (s.focusId !== nodeId) return;
  if (below && mirror.get(below.nodeId)) s.focusNode(below.nodeId, "main", { type: "start" });
  else if (above && mirror.get(above.nodeId)) s.focusNode(above.nodeId, "main", { type: "end" });
  else s.clearFocus();
}

/** Delete a node's whole subtree, confirming when it's big (the
 * bulletDeleteWarningThreshold port). */
export async function confirmDelete(nodeId: string) {
  const rec = mirror.get(nodeId);
  if (!rec) return; // a blur-prune may have beaten this
  const count = mirror.descendantsCount(nodeId) - 1;
  if (count >= 10) {
    // ⌘Z undoes it, so on mobile this is the amber delete confirm (`state/ask.ts`); the
    // Mac's alert shows the message alone, as it always did.
    const ok = await confirmAction(
      `Delete this node and its ${count} nested items? (⌘Z undoes)`,
      { title: "Delete", confirmLabel: "Delete", tone: "delete", preview: rec.text },
    );
    if (!ok) return;
    // The question can stay up while another window (or a sync) deletes the node: deleting
    // it again would only fail into the debug log (attack-p2-0 N10).
    if (!mirror.get(nodeId)) return;
  }
  await deleteAndFocusPrev(nodeId);
}

// MARK: Multi-selection (what happens when a live block selection ENDS)

/** The nearest FOCUSABLE node row just outside a selection's whole visual span, in `dir`.
 *
 * The span is the members PLUS their visible descendants — everything `tint` covers —
 * because that is the block the user sees: stepping off the last MEMBER instead would
 * land the caret inside that member's own subtree, which is still highlighted. Row
 * indices, not sibling indices, so collapsed subtrees and hidden completed rows fall out
 * for free.
 *
 * Falls back to the block's own edge member when the outline has nothing beyond it, so
 * every caller has somewhere to put the caret at the very top or bottom of the document.
 * Callers that DELETE the block must re-check that id against the mirror afterwards. */
function nodeOutsideBlock(sel: SelectionResolved, dir: -1 | 1): string | null {
  const ids = new Set(sel.ids);
  let first = -1;
  let last = -1;
  for (let i = 0; i < currentRows.length; i++) {
    const row = currentRows[i];
    // A derived "+" placeholder carries its PARENT's id, so the tint test covers it too
    // and the span ends where the user actually sees it end.
    if (sel.tint.has(row.nodeId)) last = i;
    if (first < 0 && row.kind === "node" && ids.has(row.nodeId)) first = i;
  }
  if (first < 0) return null;
  const from = dir < 0 ? first : Math.max(last, first);
  for (let i = from + dir; i >= 0 && i < currentRows.length; i += dir) {
    const row = currentRows[i];
    if (row.kind !== "node") continue;
    if (mirror.get(row.nodeId)?.kind === "line") continue; // the caret steps over dividers
    return row.nodeId;
  }
  return dir < 0 ? sel.ids[0] : sel.ids[sel.ids.length - 1];
}

/** ↑/↓ while a node selection is live: drop the selection and put the caret on the
 * nearest focusable row just outside the block, so the arrows keep walking the outline.
 * Without this a selection was a dead end — nothing is first responder while one is live,
 * so a plain arrow fell through `handleSelectionKey` and did nothing at all.
 *
 * The caret intents are the SAME ones `performDecision`'s cross-node arrows use, so
 * collapsing a selection upward/downward lands the caret exactly where arrowing out of
 * the block's edge node would have. */
export function collapseSelectionToCaret(dir: -1 | 1) {
  const sel = useSelection.getState();
  const resolved = sel.resolved;
  if (!resolved || resolved.ids.length === 0) return;
  const target = nodeOutsideBlock(resolved, dir);
  sel.clear();
  if (!target) return;
  ws().focusNode(
    target,
    "main",
    dir < 0 ? { type: "lastLineStart" } : { type: "start" },
  );
}

/** ⌫ on a multi-selection: delete every member's subtree in ONE undo step, then land the
 * caret where the block was — the row above it, else the row below, else nothing.
 *
 * Both neighbours are resolved BEFORE the invoke, since the rows that name them are about
 * to stop existing, and re-checked against the mirror after it: `nodeOutsideBlock` falls
 * back to a MEMBER when the block runs to the end of the outline, and that member is
 * exactly what just went away. The old path focused nothing at all, which left the caret
 * gone with no key able to bring it back.
 *
 * `focus: false` (the touch selection bar's Delete, Phase 12) lands no caret: a focus made after
 * the await is outside the tap's user interaction, so iOS would show a caret with no keyboard. */
export async function deleteBlockAndFocus(ids: string[], opts: { focus?: boolean } = {}) {
  const resolved = useSelection.getState().resolved;
  const prev = resolved ? nodeOutsideBlock(resolved, -1) : null;
  const next = resolved ? nodeOutsideBlock(resolved, 1) : null;
  useSelection.getState().clear();
  await api.deleteBlock(ids);
  if (opts.focus === false) return;
  const s = ws();
  if (prev && mirror.get(prev)) s.focusNode(prev, "main", { type: "end" });
  else if (next && mirror.get(next)) s.focusNode(next, "main", { type: "start" });
  else s.clearFocus();
}

/** ⌘3 over a block of non-prompt nodes: fold it into ONE prompt whose text is the whole
 * selected block — members AND their subtrees — as an INDENTED "- " list, two spaces per
 * level: the bullet-and-indent shape `subtreeLines` below already writes to the clipboard.
 * The store does the folding in a single transaction (see `merge_into_prompt`, which is
 * also where the two part ways — notes and a node's own newlines), so this is only the
 * focus half.
 *
 * `ids` stays the MEMBER list: the store owns the tree and expands each member to its
 * subtree itself, so the caller never has to mirror the walk (and a descendant that
 * arrived from another window between the gesture and the invoke is still included).
 *
 * The selection is dropped and the caret goes into the resulting prompt — that panel is
 * what the user is about to type in, and a "selection" of the one surviving node would be
 * a state with nothing left to act on. `newNode` is null when the store found fewer than
 * two mergeable members, in which case nothing happened and the selection must survive
 * intact. `focus: false` (the touch selection bar's Fold) leaves the caret out, as
 * `deleteBlockAndFocus`'s does. */
export async function mergeSelectionIntoPrompt(ids: string[], opts: { focus?: boolean } = {}) {
  const out = await api.mergeIntoPrompt(ids);
  const sel = useSelection.getState();
  if (!out.newNode) {
    sel.refresh();
    return;
  }
  sel.clear();
  if (opts.focus === false) return;
  ws().focusNode(out.newNode, "main", { type: "end" });
}

// MARK: Block operations — ONE implementation for the selection keys and the touch selection bar

/* Each is a branch of App.tsx's `handleSelectionKey` moved here verbatim (Phase 12, D12.10), so
 * the keys and the bar (12.3) run the same code with the same side effects; the key handler keeps
 * its own preventDefault / stopPropagation / refresh order around each call. Pinned on the desktop
 * by qa's 22a S1, written and seen green on the code before the move. `ids` is the selection's
 * member list (`selectionIds()`), a contiguous one-level sibling range. */

/** Tab over a block. The destination is expanded BEFORE the invoke — the same reason as the
 * single-node Tab (see `indentTargetParent`); `ids[0]` is the block's first node in sibling order,
 * matching Rust's normalized_block. */
export function blockIndent(ids: string[]): Promise<void> {
  const s = ws();
  const target = indentTargetParent(ids[0], s.hideCompleted);
  if (target) s.expandMany([target]);
  return api.indentBlock(ids, s.hideCompleted).then((out) => {
    s.expandMany(out.expand);
    useSelection.getState().refresh();
  });
}

/** ⇧Tab over a block. */
export function blockOutdent(ids: string[]): Promise<void> {
  return api.outdentBlock(ids).then(() => useSelection.getState().refresh());
}

/** ⌘Enter over a block. Mirrors `toggleCompleted`: under hide-completed the grace is armed BEFORE
 * the invoke, as ONE hold, so the whole block waits and then leaves in a single animation. */
export function blockToggleComplete(ids: string[]): Promise<void> {
  if (ws().hideCompleted) {
    holdVisible(ids.filter((id) => !mirror.get(id)?.isCompleted));
  }
  return api.toggleCompletedBlock(ids).then(() => useSelection.getState().refresh());
}

/** ⌘B over a block: whole-text bold as a UNIFORM toggle (Store::toggle_bold_block). The
 * per-character ⌘B lives in RowEditor and needs a caret; nothing is first responder while a
 * selection is live. */
export function blockBold(ids: string[]): Promise<void> {
  return api.toggleBoldBlock(ids).then(() => useSelection.getState().refresh());
}

/** The members a ⌘3 FOLDS, or null when the block converts instead. ⌘3 over two-or-more
 * NON-prompt nodes folds them into a single prompt — the whole tinted block, members and their
 * subtrees alike, becomes its INDENTED "- " list and every folded node is deleted
 * (Store::merge_into_prompt) — rather than converting each into a prompt of its own. A prompt
 * already inside the range means the user is converting a mixed selection instead, so that falls
 * through to the per-node form. Dividers are inert to ⌘1/2/3, so they neither count toward the two
 * nor block it. The prompt test is MEMBER-level, like the count: a draft nested somewhere inside a
 * member's subtree is content being collected, not a sign the user meant to convert. */
export function blockFoldable(ids: string[]): string[] | null {
  const foldable = ids.filter((id) => {
    const k = mirror.get(id)?.kind;
    return k !== undefined && k !== "line";
  });
  return foldable.length > 1 && foldable.every((id) => mirror.get(id)?.kind !== "promptDraft") ? foldable : null;
}

/** ⌘3's fold over a block (`blockFoldable`), with `mergeSelectionIntoPrompt`'s focus option. false
 * = not foldable, and nothing ran: the key falls through to `setKindBlock`. */
export function blockFold(ids: string[], opts: { focus?: boolean } = {}): boolean {
  const foldable = blockFoldable(ids);
  if (!foldable) return false;
  void mergeSelectionIntoPrompt(foldable, opts);
  return true;
}

/** The row-menu action prefix for a Prompt Templates entry; the rest is the template id.
 * Pinned on the Rust side by `templates::menu_action` — the two suites meet on it. */
const TEMPLATE_ACTION_PREFIX = "tpl-";

/** Fill a prompt from a template, then put the caret at the START of it.
 *
 * Offset 0, deliberately. `focusNode` and the template's own delta race: if the delta
 * lands second, RowEditor's adoption effect overwrites the pending caret request with
 * `min(sel.start, rec.text.length)` — and 0 is a valid offset against BOTH the old text
 * and the new one, so the race has no wrong outcome. It also leaves the row's top edge
 * where it was, so the scroll-into-view effect has nothing to correct, and the top of a
 * freshly filled template is where you start reading anyway.
 *
 * Replacing the existing text is the point: the store makes it ONE undo entry that never
 * coalesces into a typing burst, so ⌘Z restores whatever was there.
 *
 * On mobile only while a row is still being edited at the answer: this focus is after an await, where a
 * live editor hands its keyboard on and a fresh one starts none. */
export async function applyTemplate(nodeId: string, templateId: string) {
  await api.applyPromptTemplate(nodeId, templateId);
  if (editEnded()) return;
  ws().focusNode(nodeId, "main", { type: "start" });
}

/** Run a native row-(⋯)-menu selection through the existing gesture handlers — the
 * same actions the old in-app dropdown fired, so behavior stays identical. */
export async function performRowMenuAction(action: string, nodeId: string) {
  const rec = mirror.get(nodeId);
  if (!rec) return;
  // The Prompt Templates submenu. Its items are `tpl-<id>`, and the id is colon-free by
  // construction (templates.rs) because platform/desktop.rs parses the item id with splitn(4, ':'). This
  // is a PREFIX branch rather than a switch case because the set is data, not code.
  if (action.startsWith(TEMPLATE_ACTION_PREFIX)) {
    await applyTemplate(nodeId, action.slice(TEMPLATE_ACTION_PREFIX.length));
    return;
  }
  // The Project Tracker entries (D7) — the Mac's NSMenu's and the iPad's in-app menu's alike: set
  // exactly the flag the item named at the menu's open (`TRACKER_MENU_ROLES`), never a toggle of the
  // node's state at the click, as Pin / Unpin do. A node that no longer fits by then — moved, or its
  // project or stage removed by another window or a sync while the menu was up — is refused by the
  // store with nothing committed; that is harmless, so it is logged and never thrown. A divider asks
  // only the removal of a project or stage flag that counts on it, the one entry its menu offers
  // (`DIVIDER_TRACKER_ACTIONS`); it is never made anything from the menu.
  const trackerRole = trackerMenuRole(action);
  if (trackerRole !== undefined) {
    if (rec.kind === "line" && !DIVIDER_TRACKER_ACTIONS.has(action)) return;
    // The row acted on: if the answer mounts the pane (the first project), the pane keeps this row in
    // view rather than letting it slide below the window with every other row (the Phase 3 review).
    noteTrackerAction(nodeId);
    try {
      await api.setTrackerRole(nodeId, trackerRole);
    } catch (e) {
      dbg(`row menu ${action}: refused, the node changed since the menu opened (${String(e)})`);
    }
    return;
  }
  switch (action) {
    case "zoom":
      drillInto(nodeId);
      break;
    case "copy":
    case "copy-subtree":
      await copySubtree(nodeId);
      break;
    case "copy-md":
      await navigator.clipboard.writeText(
        toMarkdown(rec.text, {
          bold: rec.boldRanges,
          italic: rec.italicRanges,
          underline: rec.underlineRanges,
        }),
      );
      break;
    case "copy-raw":
      await navigator.clipboard.writeText(rec.text);
      break;
    case "delete":
      await confirmDelete(nodeId);
      break;
    case "select":
      // Touch multi-select (Phase 12.3): the in-app menu's Select — mobile's only (the Mac's NSMenu
      // has none). Synchronous, inside the item's tap: its blur drops the soft keyboard.
      if (caps.touchSelection) beginTouchSelection(nodeId);
      break;
    // The touch routes to ⌘⇧F and ⌘⇧N (Phase 13, D13.13) — the in-app menu's only (`menus.rs` gives
    // the Mac's NSMenu none). A divider has neither, as on the Mac.
    case "pin":
    case "unpin":
      // What the LABEL said, never `toggleHighlight`'s flip of the mirror's state at the tap: a sync
      // or another window can change the pin while the menu is up (a row menu closes only on its
      // node's deletion, or on mobile when its row, being edited, is hidden), and Pin must never unpin.
      if (rec.kind === "line") return;
      await api.setHighlighted(nodeId, action === "pin");
      break;
    case "note":
      // The ⌘⇧N path, run synchronously inside the item's tap (before any await), so iOS may raise
      // the soft keyboard for the note's editor.
      if (rec.kind === "line") return;
      useWindowState.getState().focusNode(nodeId, "note", { type: "end" });
      break;
  }
}

/** Prune an abandoned empty node when focus leaves it (the OutlineFocus.onDefocus
 * port). Split sources are exempt once; the drill root is never pruned. */
export async function pruneIfEmptyOnDefocus(nodeId: string) {
  const s = ws();
  if (s.exemptPruneOnce === nodeId) {
    s.setExemptPruneOnce(null);
    return;
  }
  if (s.focusId === nodeId) return; // focus came back (e.g. re-click)
  if (s.drill === nodeId) return;
  const node = mirror.get(nodeId);
  if (!node) return;
  if (node.text !== "" || node.note !== "" || mirror.hasChildren(nodeId)) return;
  if (node.kind === "line") return; // a divider is legitimately empty
  // Where the caret goes if the focus went NOWHERE — a click on the outline's blank
  // background or the chrome, never another row or field (Ryan, 2026-12-18: "the cursor
  // should move up"): the row above, else the row below. Resolved before the row goes. Not on mobile
  // (`caps.caretMakes`): there this is a finger putting the keyboard down, and a caret would bring it back.
  const above = neighborNode(nodeId, -1);
  const fallback = above ?? neighborNode(nodeId, 1);
  await api.deleteNode(nodeId);
  if (caps.caretMakes && fallback && caretIsNowhere() && rowIndex(fallback.nodeId) >= 0) {
    ws().focusNode(fallback.nodeId, "main", fallback === above ? { type: "end" } : { type: "start" });
  }
}

/** Nothing holds the caret or the keys: no row focused, no node selection, no field of any
 * kind focused (Settings, the template sheet, a tracker label, an ask), no menu, no
 * Presentation Mode. The state a caret is put back into — by the prune above, and by ↑ / ↓
 * (`restoreCaret`). */
function caretIsNowhere(): boolean {
  if (ws().focusId !== null) return false;
  if (useSelection.getState().isActive()) return false;
  if (askOpen() || templateEditorOpen() || presentingNow() || labelEdit() !== null) return false;
  if (useSettings.getState().settingsOpen || useMenus.getState().open !== null) return false;
  return !fieldHasFocus();
}

/** A text field or editor has the keyboard focus, or a control that walks its own items with the
 * arrows (an in-app menu, a dialog). A plain button a press left the focus on does not hold the
 * caret: ↑ / ↓ bring it back whatever took it (Ryan, 2026-12-18). */
function fieldHasFocus(): boolean {
  const a = document.activeElement;
  if (!a || a === document.body || a === document.documentElement) return false;
  if (a instanceof HTMLElement && (a.isContentEditable || a.matches("input, textarea, select"))) return true;
  return a.closest('[role="menu"], [role="dialog"], [role="listbox"]') !== null;
}

// MARK: Row affordances

/** The "+" presses whose answer has not come yet (mobile), each with the row its delta gave the caret. */
const adding: { id: string | null }[] = [];

/** A row made by a "+". On the Mac the caret goes into it at the store's answer, as ever. On iOS that is too
 * late with nothing being edited: a focus made after an await starts no keyboard, and the row could not be
 * typed into. The store's own delta comes first, through a Tauri event listener, and a focus made there
 * does: so the row takes the caret in the commit that draws it (`caretOnInserted`), and the answer only
 * expands. With a row being edited that commit also ends its edit, so a keyboard already up never moves. */
async function addRow(make: () => Promise<{ newNode: string | null; expand: string[] }>) {
  if (!caps.caretSameStep) return applyOut(await make());
  const mine: { id: string | null } = { id: null };
  adding.push(mine);
  try {
    const out = await make();
    if (out.newNode !== null && out.newNode === mine.id) ws().expandMany(out.expand);
    else await applyOut(out); // the answer outran its delta, or the delta was another gesture's row
  } finally {
    adding.splice(adding.indexOf(mine), 1);
  }
}

/** A delta inserted `ids` (`mirror.onInserted`): the one row a waiting "+" of THIS window asked for. */
export function caretOnInserted(ids: readonly string[], origin: string) {
  if (origin !== windowLabel || ids.length !== 1) return;
  const next = adding.find((a) => a.id === null);
  if (!next) return;
  next.id = ids[0];
  ws().focusNode(ids[0], "main", { type: "start" });
}

/** The row's trailing "+" — first child for an EXPANDED parent, sibling below for a
 * leaf or a COLLAPSED parent (adding into a closed list you can't see would be
 * disorienting); the DRILL ROOT forces the child branch (its siblings aren't
 * rendered). */
export async function addRelative(nodeId: string) {
  const s = ws();
  const node = mirror.get(nodeId);
  // The click that revealed this + may have BLUR-pruned the node it belongs to.
  if (!node) return;
  const isDrillRoot = s.drill === nodeId;
  if (
    node &&
    !isDrillRoot &&
    mirror.hasChildren(nodeId) &&
    s.collapsed.has(nodeId)
  ) {
    await addRow(() => api.insertSiblingAfter(nodeId, inheritableKind(node.kind)));
    return;
  }
  await addRow(() => api.insertNewNodeRelative(nodeId, isDrillRoot, s.hideCompleted));
}

/** `parent`'s children (the roots for null) as this window draws them: the flatten's own rule, a completed
 * one hidden under Hide Completed unless it is kept visible. */
function drawnChildren(parent: string | null): string[] {
  const s = ws();
  return mirror.childrenOf(parent).filter((id) => {
    const n = mirror.get(id);
    return n !== undefined && !(s.hideCompleted && n.isCompleted && !s.keepVisible.has(id));
  });
}

/** The kind a "+" at the END of `parent`'s list makes (Ryan, 2026-12-23): the last row of that list he can
 * SEE, a divider giving a bullet as everywhere (`inheritableKind`). With none to see it is the parent's own
 * kind — never a hidden row's, the store's rule for a new top child (`top_child_kind`) — and a bullet in an
 * empty outline. */
function listEndKind(parent: string | null): NodeKind {
  const model = drawnChildren(parent).pop() ?? parent;
  const node = model === null ? undefined : mirror.get(model);
  return node ? inheritableKind(node.kind) : "bulletPoint";
}

/** The per-level "+" placeholder at the bottom of an expanded child list. */
export async function appendChildAt(parentId: string) {
  await addRow(() => api.appendChild(parentId, listEndKind(parentId)));
}

/** The bottom-of-list "+" placeholder: append a root (or a child of the drill root). */
export async function addAtBottom() {
  const { drill } = ws();
  const kind = listEndKind(drill);
  await addRow(() => (drill ? api.appendChild(drill, kind) : api.appendRoot(kind)));
}

/** ⌘↑ / ⌘↓ in a row (Ryan, 2026-12-23): the caret to the FIRST row of the list `nodeId` is in, at its start,
 * or to the LAST, at its end — its own siblings as this window draws them, a divider stepped over (it has no
 * editor). False when there is nowhere to go — the row is that one already, or it is the drill root, whose
 * siblings are not drawn — so the key stays WebKit's: the start or the end of the row's own text. */
export function focusListEnd(nodeId: string, dir: -1 | 1): boolean {
  const node = mirror.get(nodeId);
  if (!node || ws().drill === nodeId) return false;
  const rows = drawnChildren(node.parent).filter((id) => mirror.get(id)?.kind !== "line");
  const target: string | undefined = rows[dir < 0 ? 0 : rows.length - 1];
  if (target === undefined || target === nodeId) return false;
  ws().focusNode(target, "main", dir < 0 ? { type: "start" } : { type: "end" });
  return true;
}

export async function setKindGuarded(nodeId: string, kind: NodeKind) {
  const node = mirror.get(nodeId);
  if (!node || node.kind === "line") return; // ⌘1/2/3 never converts a divider
  if (node.kind === kind) return;
  await api.setKind(nodeId, kind);
}

export async function toggleHighlight(nodeId: string) {
  const node = mirror.get(nodeId);
  if (!node || node.kind === "line") return;
  await api.setHighlighted(nodeId, !node.isHighlighted);
}

/** The focus pane's stage selector. Re-selecting the current stage is a no-op here as
 * well as in the store, so a click on the lit segment never costs an invoke. */
export async function setStage(nodeId: string, stage: Stage) {
  const node = mirror.get(nodeId);
  if (!node || node.stage === stage) return;
  await api.setStage(nodeId, stage);
}

export async function moveFocused(nodeId: string, offset: -1 | 1) {
  await api.moveBy(nodeId, offset, ws().hideCompleted);
}

/** Zoom into a node — its zoom button, its bullet, ⋯ ▸ Zoom In, ⌘O — and put the caret in it
 * (Ryan, 2026-12-18): where it is (or was last) in that row, else at its end; `caret` names it
 * outright. On mobile only an edit under way moves so, its keyboard up throughout: a zoom while reading
 * only zooms (`caps.caretMakes`). */
export function drillInto(nodeId: string, caret?: CaretIntent) {
  const node = mirror.get(nodeId);
  if (!node || node.kind === "line") return; // a divider is not drillable
  const s = ws();
  if (!caps.caretMakes && !editLive()) {
    s.clearFocus();
    s.drillIn(nodeId);
    return;
  }
  // ⌘O from the row's note keeps the caret in the note.
  const field: FocusField = s.focusId === nodeId ? s.focusField : "main";
  const at = caret ?? caretFor(nodeId, field);
  s.drillIn(nodeId);
  s.focusNode(nodeId, field, at);
}

/** ⌘⇧O: zoom out one level — to the zoomed row's parent, or Home from a top-level one (a step in
 * the history, as a zoom is). The caret lands as `navigate` puts it: in the row it is in, else the
 * row just zoomed out of. */
export function zoomOut() {
  const s = ws();
  if (s.drill === null) return;
  const parent = mirror.get(s.drill)?.parent ?? null;
  navigate(() => s.drillIn(parent));
}

/** A move between zoom levels — Back, Forward, Home, ⌘⇧O, a finger's back swipe — that leaves the caret
 * somewhere (Ryan, 2026-12-18: "back/forward should put the cursor somewhere"): in the row it is in, or
 * was last in, when that row is still in view; else in the level it came OUT of — the old zoomed row, or
 * its nearest row in view (Back to the parent lands on the row you were zoomed into); else at the new
 * level's zoomed row (Forward, or Back into a zoom); else the first row. Resolved against the new
 * view's rows before they render (`previewRows`), so the focus effect brings the row on screen.
 *
 * On mobile only when a row was being edited BEFORE the move (`editLive`; ‹ › ⌂ prevent their press for
 * it): with nothing edited, or a keyboard he has just put away, no caret is made and none is left behind on
 * a row the new view hides — which used to raise the keyboard by itself when a later Forward showed it. */
export function navigate(move: () => void) {
  const from = ws().drill;
  const editing = editLive();
  move();
  const s = ws();
  // A live node selection is where the user is; it keeps the keys, and no caret joins it.
  if (s.drill === from || useSelection.getState().isActive()) return;
  if (!editing && !caps.caretMakes) {
    s.clearFocus();
    return;
  }
  const next = previewRows({});
  const drawn = drawnIds(next);
  const here = s.focusId ?? lastCaret?.id ?? null;
  if (here !== null && drawn.has(here)) {
    const field = s.focusId === here ? s.focusField : lastCaret?.field ?? "main";
    s.focusNode(here, field, caretFor(here, field));
    return;
  }
  const out = from !== null ? nearestDrawn(from, drawn, true) : null;
  const target = out ?? (s.drill !== null && drawn.has(s.drill) ? s.drill : null);
  if (target !== null) {
    s.focusNode(target, "main", { type: "end" });
    return;
  }
  const first = next.find((r) => r.kind === "node" && drawn.has(r.nodeId));
  if (first) s.focusNode(first.nodeId, "main", { type: "start" });
}

/** A row's zoom button. On the Mac its mousedown blurs a row being edited, so the defocus prune
 * removes an abandoned EMPTY row before the click — which then lands on nothing: no drill. On
 * mobile zoom keeps the caret (`caps.rowActionsKeepCaret`, gate 4's G4-3 (a)), so the click
 * arrived with the row still focused, drilled, and the prune that then ran found it the drill root
 * — exempt — and left the empty row behind for good (the review). So there a tap on the edited
 * row's zoom, when leaving the edit would prune the row, leaves the edit (the prune removes it) and
 * drills nothing, as on the Mac; any other row drills as before. */
export function zoomFromRow(nodeId: string) {
  const s = ws();
  const node = mirror.get(nodeId);
  if (
    caps.rowActionsKeepCaret &&
    node &&
    s.focusId === nodeId &&
    s.drill !== nodeId &&
    s.exemptPruneOnce !== nodeId &&
    node.kind !== "line" &&
    node.text === "" &&
    node.note === "" &&
    !mirror.hasChildren(nodeId)
  ) {
    s.clearFocus();
    return;
  }
  drillInto(nodeId);
}

/** Whether the caret is in node `id`'s row or anywhere under it (its row's chevron then keeps the
 * caret through the press, and the collapse moves it to `id` — `noteRowsChanged`, `keepCaretDrawn`). */
export function caretInSubtree(id: string): boolean {
  const f = ws().focusId;
  if (f === null) return false;
  return f === id || mirror.ancestors(f).includes(id);
}

/** Animated collapse toggle — the chevron click and any programmatic single-node
 * toggle route here so the reveal/hide slides instead of snapping. */
export function toggleCollapse(id: string) {
  const s = ws();
  const willCollapse = !s.collapsed.has(id);
  // The root is passed for BOTH directions — the drawer hangs off it either way.
  runCollapseAnim(
    willCollapse ? "collapse" : "expand",
    [id],
    visibleRows(),
    () => s.toggleCollapse(id),
  );
}

/** Animated set-collapsed — ⌘E/⌘D on a focused parent. No-op if unchanged. */
export function setCollapsed(id: string, value: boolean) {
  const s = ws();
  // The drill root is always shown expanded and can't be collapsed (the chevron locks
  // it; the keyboard paths must honor the same rule, or flattenDrillRoot ignores the
  // collapse and we paint phantom ghosts over unchanged rows + poison the collapsed set).
  if (value && s.drill === id) return;
  if (s.collapsed.has(id) === value) return;
  runCollapseAnim(
    value ? "collapse" : "expand",
    [id],
    visibleRows(),
    () => s.setCollapsed(id, value),
  );
}

/** ⌘⇧D expand-all / ⌘⇧E collapse-all — per window. */
export function setCollapsedAll(collapsed: boolean) {
  const s = ws();
  const apply = () => {
    if (!collapsed) {
      s.expandAll();
      return;
    }
    // Collapse-all fills the window's set with every parent's id.
    const parents: string[] = [];
    const stack = [...mirror.roots()];
    while (stack.length > 0) {
      const id = stack.pop()!;
      const kids = mirror.childrenOf(id);
      if (kids.length > 0) {
        parents.push(id);
        for (const k of kids) stack.push(k);
      }
    }
    s.collapseAll(parents);
  };
  // Bulk op: animate the below-row slide (and, on expand, the entrance fade) but skip
  // per-row ghosts — a whole-tree fade would be visual noise. Empty roots ⇒ no ghosts.
  runCollapseAnim(collapsed ? "collapse" : "expand", [], visibleRows(), apply);
}

/** The rows a PER-WINDOW change is about to produce, computed WITHOUT applying it. The
 * flatten is pure over (mirror, collapsed, hideCompleted, keepVisible, drill), so the
 * animation can diff the exact next rows up front. One extra flatten per gesture (<8ms
 * even at 11k rows — see OutlineView's dbg threshold): a one-shot cost, not per-frame. */
function previewRows(over: {
  hideCompleted?: boolean;
  keepVisible?: ReadonlySet<string>;
}): RenderRow[] {
  const s = ws();
  const hide = over.hideCompleted ?? s.hideCompleted;
  const keep = over.keepVisible ?? s.keepVisible;
  return s.drill
    ? flattenDrillRoot(s.drill, s.collapsed, hide, keep)
    : flattenRoots(s.collapsed, hide, keep);
}

function animatedApply(nextRows: RenderRow[], apply: () => void, label: string) {
  if (!runRowsAnim(visibleRows(), nextRows, apply, label)) apply();
}

/** Animated hide-completed toggle. Same house rule as toggleCollapse: NEVER call
 * `useWindowState.setHideCompleted` directly, or the change snaps. (Subscribing to
 * zustand inside collapseAnim instead is not an option — a store listener fires AFTER
 * the state object is swapped, so a flushSync from it would render `.rows-animating`
 * and the new `rows` in ONE commit, which is the snap this whole dance exists to
 * avoid.) Call sites: TopBar, SettingsPanel. */
export function setHideCompleted(on: boolean) {
  const s = ws();
  if (s.hideCompleted === on) return;
  animatedApply(
    previewRows({ hideCompleted: on }),
    () => s.setHideCompleted(on),
    `hideCompleted:${on}`,
  );
}

/** Per-id token of the MOST RECENT hold. A hold's expiry timer releases an id only if
 * it still owns that id's token — so a later, longer hold (revealNode's 60s) or a
 * re-completion supersedes an earlier short timer, which would otherwise fire first and
 * release the id ~1.4s in, cutting the newer grace off mid-animation (the untracked-timer
 * bug). windowState.holdVisible is a no-op when the id is already held, so the token — not
 * the set — is what carries ownership across overlapping holds. */
let holdSeq = 0;
const holdTokens = new Map<string, number>();

/** Hold just-completed nodes on screen, then animate them away. The timer lives HERE and
 * not in windowState: the store's old inline setTimeout was a bare `set` with no arming
 * commit — the exact analogue of calling setCollapsed directly — so the row vanished
 * without animating. A BLOCK is released in ONE apply, so N rows leave together instead
 * of N animations tearing each other down. Also serves revealNode's 60s reveal holds. */
export function holdVisible(ids: string | readonly string[], ms = 1400) {
  const list = typeof ids === "string" ? [ids] : [...ids];
  if (list.length === 0) return;
  const tokens = new Map<string, number>();
  for (const id of list) {
    ws().holdVisible(id);
    const t = ++holdSeq;
    holdTokens.set(id, t);
    tokens.set(id, t);
  }
  setTimeout(() => {
    const s = ws();
    // Only ids this timer still owns — a newer hold bumped the token of any it superseded,
    // and THAT hold's (later) timer will release those.
    const owned = list.filter((id) => holdTokens.get(id) === tokens.get(id));
    for (const id of owned) holdTokens.delete(id);
    const live = owned.filter((id) => s.keepVisible.has(id));
    if (live.length === 0) return; // un-completed, deleted, or superseded meanwhile
    const keep = new Set(s.keepVisible);
    for (const id of live) keep.delete(id);
    // If the nodes were un-completed or hide-completed was switched off meanwhile the
    // flatten is unchanged, runRowsAnim declines, and the release still happens.
    animatedApply(
      previewRows({ keepVisible: keep }),
      () => s.releaseVisible(live),
      "graceExpiry",
    );
  }, ms);
}

/** Reveal a node from the focus pane: go Home if it's outside the current drill,
 * expand its collapsed ancestors, un-hide completed ancestors transiently (the
 * revealKeep semantics), then focus it — the presence-gated scroll effect lands it
 * on screen after the structural changes settle.
 *
 * `{focus: false}` (Phase 13, D13.25 (d); only the phone drawer's member tap passes it): the same
 * reveal WITHOUT the focus — `revealRow` asks OutlineView for the focus effect's own presence-gated
 * scroll — so the row comes on screen where the Mac's reveal would put it and no soft keyboard
 * rises. Every other caller passes nothing and reveals and focuses exactly as before. */
export function revealNode(nodeId: string, opts?: { focus?: boolean }) {
  const s = ws();
  const node = mirror.get(nodeId);
  if (!node) return;
  const ancestors = mirror.ancestors(nodeId);
  if (s.drill && s.drill !== nodeId && !ancestors.includes(s.drill)) {
    s.goHome();
  }
  s.expandMany(ancestors);
  if (s.hideCompleted) {
    // ONE hold, so the whole revealed chain leaves together in a single animation when
    // the (long) reveal grace expires.
    const held = ancestors.filter((a) => mirror.get(a)?.isCompleted);
    if (node.isCompleted) held.push(nodeId);
    holdVisible(held, 60_000);
  }
  if (opts?.focus === false) s.revealRow(nodeId);
  else s.focusNode(nodeId, "main", { type: "end" });
}

/** Copy nodes: the pasteboard gets their indented "- " bullet list — what a prompt's text
 * panel and every other app paste — and this device keeps the nodes themselves, so a paste
 * into a row of PromptFlow makes them again (`lib/nodeClipboard.ts`, `pasteNodesBelow`).
 * Kept BEFORE the write, which stays the first await: iOS takes a clipboard write only
 * inside the tap. */
async function copyNodes(ids: readonly string[]) {
  const copy = nodeCopy(ids, mirror);
  rememberNodeCopy(copy);
  await navigator.clipboard.writeText(copy.text);
}

/** Copy a node's whole subtree (⋯ ▸ Copy / Copy Subtree). */
export async function copySubtree(nodeId: string) {
  await copyNodes([nodeId]);
}

/** ⌘C on a multi-selection: every member's full subtree, collapsed included. */
export async function copyBlock(ids: string[]) {
  await copyNodes(ids);
}

/** ⌘V of copied nodes into the row being edited (not a prompt — a prompt's panel pastes the
 * list as text): where Enter from that row would put a new node — its first children when it
 * is an expanded parent or the drill root, else its next siblings — and an EMPTY row is
 * replaced (`Store::paste_nodes`). The caret goes to the end of the last pasted row drawn;
 * when none is drawn it stays, and if its row was the replaced one, it goes to the row above
 * (or below) as a prune's would. `focus: false` (the iPhone toolbar's Paste whose editor closed
 * meanwhile) leaves the caret alone, as `deleteBlockAndFocus`'s does; so does an edit that ended on mobile
 * before the answer (a focus made now would start no keyboard). */
export async function pasteNodesBelow(nodeId: string, trees: ClipNode[], opts: { focus?: boolean } = {}) {
  const s = ws();
  if (!mirror.get(nodeId)) return;
  const isDrillRoot = s.drill === nodeId;
  const above = neighborNode(nodeId, -1);
  const fallback = above ?? neighborNode(nodeId, 1);
  const out = await api.pasteNodes(
    nodeId,
    trees,
    isDrillRoot || !s.collapsed.has(nodeId),
    s.hideCompleted,
    isDrillRoot,
  );
  if (opts.focus === false || editEnded()) {
    if (out.expand.length > 0) ws().expandMany(out.expand);
    return;
  }
  await applyOut(out, { type: "end" });
  if (!out.newNode && !mirror.get(nodeId) && fallback && mirror.get(fallback.nodeId)) {
    ws().focusNode(fallback.nodeId, "main", fallback === above ? { type: "end" } : { type: "start" });
  }
}

// MARK: Bringing the caret back (↑ / ↓ with nothing focused)

/** Where the caret is, or was last: its row, field and offset. Kept live while a row is edited
 * (RowEditor notes every caret move, `noteCaret`) and across Escape, a click away and the rest, so
 * ↑ / ↓ — and a zoom, Back / Forward, a closed sheet — can put it back exactly there. Moved to the
 * row the caret would go to when its own row is deleted (`caretOnDeleted`). */
let lastCaret: { id: string; field: FocusField; offset: number | null } | null = null;

/** RowEditor's and the note editor's note of the caret's offset — as it moves, and as it leaves
 * (Escape, a blur). */
export function noteCaret(id: string, offset: number | null, field: FocusField = "main") {
  lastCaret = { id, field, offset };
}

/** The same note, made as the caret leaves its field (Escape, a blur). */
export function noteCaretLeaving(id: string, offset: number | null, field: FocusField = "main") {
  noteCaret(id, offset, field);
}

/** The caret intent that puts the caret back where it last was in `id`'s `field`, else at its end. */
function caretFor(id: string, field: FocusField): CaretIntent {
  const c = lastCaret;
  return c !== null && c.id === id && c.field === field && c.offset !== null ? { type: "at", offset: c.offset } : { type: "end" };
}

/** The focusable node rows of a flatten, as a set (a divider has no editor). */
function drawnIds(rows: readonly RenderRow[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) if (r.kind === "node" && mirror.get(r.nodeId)?.kind !== "line") out.add(r.nodeId);
  return out;
}

/** `id` itself when drawn (unless `ancestorsOnly`), else its nearest drawn ancestor, else null. */
function nearestDrawn(id: string, drawn: ReadonlySet<string>, self = true): string | null {
  if (self && drawn.has(id)) return id;
  if (!mirror.get(id)) return null;
  const chain = mirror.ancestors(id);
  for (let i = chain.length - 1; i >= 0; i--) if (drawn.has(chain[i])) return chain[i];
  return null;
}

/** Put the caret in `id`'s row — where it last was there — or, when that row is not drawn (a
 * collapse, a zoom or Hide Completed hid it), its nearest drawn ancestor; else a row on screen
 * (the first for `dir` 1, the last for −1). False when the outline has no row to take it. */
function placeCaretNear(id: string | null, field: FocusField, dir: -1 | 1): boolean {
  const s = ws();
  const drawn = drawnIds(currentRows);
  if (id !== null && mirror.get(id)) {
    if (drawn.has(id)) {
      s.focusNode(id, field, caretFor(id, field));
      return true;
    }
    const a = nearestDrawn(id, drawn, false);
    if (a !== null) {
      s.focusNode(a, "main", { type: "end" });
      return true;
    }
  }
  const target = rowOnScreen(dir);
  if (!target) return false;
  s.focusNode(target, "main", dir > 0 ? { type: "start" } : { type: "end" });
  return true;
}

/** ↑ / ↓ when nothing holds the caret (Ryan, 2026-12-18: Escape is the one way to put the caret
 * away, and an arrow ALWAYS brings it back to the last place it was, whatever took it). True when
 * it put the caret somewhere, so the caller takes the key; false leaves the key alone (it scrolls,
 * as before).
 *
 * Where: the row the caret was last in, in the field it was in, at its old offset, when that row is
 * still drawn; else that row's nearest drawn ancestor (a collapse or a drill hid it); else the first
 * row on screen for ↓, the last for ↑. The focus effect scrolls it into view. */
export function restoreCaret(dir: -1 | 1): boolean {
  if (!caretIsNowhere() && !focusedRowUndrawn()) return false;
  const s = ws();
  const id = s.focusId ?? lastCaret?.id ?? null;
  const field = s.focusId !== null ? s.focusField : lastCaret?.field ?? "main";
  return placeCaretNear(id, field, dir);
}

// MARK: The caret's row going away (Ryan, 2026-12-18: the caret always lives somewhere)

/** How long a lost row is given to come back before the caret moves: a store answer's `expand`
 * (a drop into a collapsed parent) lands a task or two after the delta that briefly hid the row. */
const REHOME_SETTLE_MS = 40;
let rehomeTimer: ReturnType<typeof setTimeout> | null = null;
/** The rows the lost row was last drawn in — the order its neighbours are read from. */
let rehomeFrom: RenderRow[] | null = null;

/** OutlineView published new rows: if the row being edited is no longer among them — a collapse of
 * a row it is under (its chevron, ⌘⇧E), Hide Completed after it was ticked, a move from another
 * window — the caret moves, a moment later, to where `lostRowTarget` says. Deletes are
 * `caretOnDeleted`'s. On mobile `keepCaretDrawn` has moved it before these rows were drawn; a row hidden
 * by something it does not hear ends the edit (`endUndrawnFocus`: its editor and its keyboard are gone). */
function noteRowsChanged(prev: RenderRow[]) {
  const id = ws().focusId;
  if (id === null || rowIndex(id) >= 0) return;
  if (!prev.some((r) => r.kind === "node" && r.nodeId === id)) return; // never drawn: a focus ahead of its row
  if (caps.caretSameStep) {
    endUndrawnFocus(0); // a timer: this runs inside OutlineView's render
    return;
  }
  if (rehomeFrom === null) rehomeFrom = prev;
  if (rehomeTimer !== null) return;
  rehomeTimer = setTimeout(() => {
    const from = rehomeFrom;
    rehomeTimer = null;
    rehomeFrom = null;
    const s = ws();
    if (from === null || s.focusId !== id || rowIndex(id) >= 0 || !mirror.get(id)) return;
    const t = lostRowTarget(id, from, drawnIds(currentRows));
    if (t) s.focusNode(t.id, "main", t.caret);
    else s.clearFocus();
  }, REHOME_SETTLE_MS);
}

/** Mobile (`caps.caretSameStep`): called INSIDE the change that may stop drawing the row being edited,
 * after the state that hides it is set and before React renders it (`installCaretKeeper`'s hooks). The rows
 * on screen (`currentRows`) are still the old ones and the old editor is still live, so the commit under
 * way takes the old row away and focuses the new one together, and iOS keeps its input session and the
 * keyboard. Where: the Mac's own answers — beside a new divider as `convertToDivider`, else
 * `lostRowTarget`. Deletes are `caretOnDeleted`'s, a zoom or Back `navigate`'s. One flatten a call, only
 * while a row is edited (0.6 ms at 11,000 rows, 2026-12-23), beside the two a structural change costs. */
export function keepCaretDrawn(): void {
  const id = ws().focusId;
  if (id === null || rowIndex(id) < 0) return; // not on screen yet: a focus ahead of its row
  const next = previewRows({});
  const still = next.some((r) => r.kind === "node" && r.nodeId === id);
  if (still && mirror.get(id)?.kind !== "line") return;
  const drawn = drawnIds(next);
  moveLiveCaret(id, still ? besideRule(id, drawn) : lostRowTarget(id, currentRows, drawn));
}

/** ⌘4's rule (`convertToDivider`): the row below at its start, else the row above at its end. */
function besideRule(id: string, drawn: ReadonlySet<string>): { id: string; caret: CaretIntent } | null {
  const below = neighborNode(id, 1);
  if (below && drawn.has(below.nodeId)) return { id: below.nodeId, caret: { type: "start" } };
  const above = neighborNode(id, -1);
  return above && drawn.has(above.nodeId) ? { id: above.nodeId, caret: { type: "end" } } : null;
}

/** The one place a live caret changes rows on mobile. No row to take it, or a keyboard he has just put away
 * (`editLive`): the focus is cleared, never left on a row that is gone. A menu opened for that row closes
 * with it — the Kind menu sends its key to whatever editor is focused, which is another row now. A BLANK
 * row put under the caret so is spared the prune as it leaves: he never went there, and a delete he did not
 * ask for would sync and empty Redo. (⌫ into one is his: `deleteAndFocusPrev` takes the sparing back.) */
function moveLiveCaret(gone: string, to: { id: string; caret: CaretIntent } | null): void {
  closeMenusFor(new Set([gone]));
  if (to === null || !editLive()) {
    ws().clearFocus();
    return;
  }
  const rec = mirror.get(to.id);
  if (rec?.text === "" && rec.note === "" && !mirror.hasChildren(to.id)) ws().setExemptPruneOnce(to.id);
  ws().focusNode(to.id, "main", to.caret);
}

/** How long a focus may name a row not drawn YET: a store answer can outrun its own delta. */
const FOCUS_AHEAD_MS = 1000;
let undrawnTimer: ReturnType<typeof setTimeout> | null = null;
/** Mobile's last resort: a focus whose row is still not drawn after `ms` ends, so `focusId` never keeps
 * naming a row nobody draws (which raised the keyboard by itself when the row came back). */
function endUndrawnFocus(ms: number) {
  if (undrawnTimer !== null) clearTimeout(undrawnTimer);
  undrawnTimer = setTimeout(() => {
    undrawnTimer = null;
    const id = ws().focusId;
    if (id !== null && rowIndex(id) < 0) ws().clearFocus();
  }, ms);
}

/** Where the caret goes when its row `id` (still in the outline) stops being drawn. A row hidden
 * because it, or a row it is under, was completed under Hide Completed: the next row, as ⌘Enter
 * does (Ryan's case 4). Only rows BELOW the zoomed one count: that row is always drawn and those
 * above it are never asked, so their completion hides nothing. Any other hide — a collapse (case 3),
 * a move out of view: its nearest drawn ancestor, the row that was collapsed. Else the row above it,
 * else below. `from` is the rows it was last drawn in, `drawn` the focusable rows of the view without
 * it. */
function lostRowTarget(id: string, from: readonly RenderRow[], drawn: ReadonlySet<string>): { id: string; caret: CaretIntent } | null {
  const s = ws();
  const at = from.findIndex((r) => r.kind === "node" && r.nodeId === id);
  const scan = (dir: -1 | 1): string | null => {
    for (let i = at + dir; at >= 0 && i >= 0 && i < from.length; i += dir) {
      const r = from[i];
      if (r.kind === "node" && drawn.has(r.nodeId)) return r.nodeId;
    }
    return null;
  };
  const done = (n: string) => mirror.get(n)?.isCompleted === true && !s.keepVisible.has(n);
  const chain = mirror.ancestors(id); // outermost first
  const under = s.drill === null ? chain : chain.slice(chain.indexOf(s.drill) + 1);
  const hiddenByDone = s.hideCompleted && (done(id) || under.some(done));
  if (hiddenByDone) {
    const next = scan(1);
    if (next) return { id: next, caret: { type: "end" } };
  }
  const anc = nearestDrawn(id, drawn, false);
  if (anc) return { id: anc, caret: { type: "end" } };
  const up = scan(-1);
  if (up) return { id: up, caret: { type: "end" } };
  const down = scan(1);
  return down ? { id: down, caret: { type: "start" } } : null;
}

/** A delta deleted `ids` — called by App BEFORE the window state forgets them. When the caret's row
 * is among them (⌘Z of the Enter that made it, another window, a sync, Clear Completed), the caret
 * goes to the row above it that survives — the row an undo of a split or a paste came back to —
 * else the row below (Ryan's case 5); when the caret is away, that is where ↑ / ↓ will bring it.
 * In a row whose text the same delta grew from what it was (an undone split), the caret goes to
 * the join, where the Enter was. `prior` is the texts the delta replaced. */
export function caretOnDeleted(ids: ReadonlySet<string>, prior?: ReadonlyMap<string, string>) {
  const s = ws();
  const live = s.focusId !== null && ids.has(s.focusId) ? s.focusId : null;
  const id = live ?? (lastCaret !== null && ids.has(lastCaret.id) ? lastCaret.id : null);
  if (id === null) {
    if (resumeTo !== null && ids.has(resumeTo)) resumeTo = null;
    return;
  }
  // The rows on screen are still the ones the deleted row was drawn in: OutlineView renders after.
  const at = rowIndex(id);
  const ok = (r: RenderRow) => r.kind === "node" && !ids.has(r.nodeId) && mirror.get(r.nodeId) !== undefined && mirror.get(r.nodeId)?.kind !== "line";
  let target: string | null = null;
  let caret: CaretIntent = { type: "end" };
  for (let i = at - 1; at >= 0 && i >= 0; i--) {
    if (ok(currentRows[i])) {
      target = currentRows[i].nodeId;
      break;
    }
  }
  if (target === null) {
    for (let i = at + 1; at >= 0 && i < currentRows.length; i++) {
      if (ok(currentRows[i])) {
        target = currentRows[i].nodeId;
        caret = { type: "start" };
        break;
      }
    }
  }
  if (target === null && live !== null && at >= 0 && caps.caretSameStep) {
    // No other row on screen could take it, but this same delta may have put some there: nodes pasted over
    // the only row in view, or that paste undone. In its commit the first of them does; a focus at the
    // command's answer would find no edit left, and start no keyboard.
    target = previewRows({}).find(ok)?.nodeId ?? null;
  }
  if (target === null) {
    lastCaret = null;
    return;
  }
  const was = prior?.get(target);
  const now = mirror.get(target)?.text;
  if (was !== undefined && now !== undefined && now.length > was.length && now.startsWith(was)) {
    caret = { type: "at", offset: was.length };
  }
  lastCaret = { id: target, field: "main", offset: caret.type === "at" ? caret.offset : null };
  // A sheet open over it (Clear Completed in Settings) gives the caret back to the neighbour.
  if (resumeTo !== null && ids.has(resumeTo)) resumeTo = target;
  if (live === null) return;
  if (caps.caretSameStep) {
    // Here and now, before the window state forgets the row: the commit that takes it away focuses its
    // neighbour, and a gesture that awaited this delete finds the caret there. A paste over an empty row
    // moves it on to the pasted one (`pasteNodesBelow`).
    moveLiveCaret(live, { id: target, caret });
    return;
  }
  const to = target;
  const intent = caret;
  // After the window state drops the deleted focus and the outline renders: a gesture that awaited
  // the same delete (Backspace on an empty row, a paste replacing the row) may place the caret
  // itself first, and then this stands down.
  setTimeout(() => {
    if (caretIsNowhere() && mirror.get(to)) ws().focusNode(to, "main", intent);
  }, 0);
}

// MARK: A sheet or a field elsewhere taking the caret, and giving it back (Ryan's case 6)

/** The row the caret was in at the last press, so a sheet a CLICK opened knows the row its press
 * took the caret from (the press blurs the row before the click opens anything). Noted by App's one
 * window capture mousedown (`notePress`) — no listener of its own, since qa's TD4 pins the desktop
 * window's press listeners. */
let pressFocus: { id: string; t: number } | null = null;
const PRESS_OPENS_MS = 1500;

/** A press began (App's window capture mousedown, before the press moves the focus). */
export function notePress() {
  const id = ws().focusId;
  pressFocus = id !== null ? { id, t: performance.now() } : null;
}
/** The row Settings, the template editor or a tracker label edit took the caret from. */
let resumeTo: string | null = null;

function asideOpen(): boolean {
  return useSettings.getState().settingsOpen || templateEditorOpen() || labelEdit() !== null;
}

function asideOpened() {
  if (resumeTo !== null) return; // a second one over the first: the first's row stands
  // A click opened it: its press took the caret from the row a moment ago.
  const recent = pressFocus !== null && performance.now() - pressFocus.t < PRESS_OPENS_MS ? pressFocus.id : null;
  resumeTo = ws().focusId ?? recent;
}

function asideClosed() {
  if (asideOpen()) return;
  const id = resumeTo;
  resumeTo = null;
  if (id === null || !caps.caretMakes) return;
  // After the close's own press and blur have run: a press that closed it ON a row keeps that row.
  setTimeout(() => {
    if (caretIsNowhere()) placeCaretNear(id, lastCaret?.id === id ? lastCaret.field : "main", 1);
  }, 0);
}

/** App's one install of the caret's keeper: the three sheets' open / close and, on mobile
 * (`caps.caretSameStep`), the two places a row can stop being drawn — this window's collapse and Hide
 * Completed, and the outline's structure — and the row a "+" is waiting for. A zoom is not among them: `navigate` and `drillInto` place the
 * caret themselves in the same run, and a hook would move it first and hand them the wrong row. Returns
 * the uninstall. */
export function installCaretKeeper(): () => void {
  let was = asideOpen();
  const check = () => {
    const now = asideOpen();
    if (now === was) return;
    was = now;
    if (now) asideOpened();
    else asideClosed();
  };
  const un = [
    useSettings.subscribe(check),
    useTemplateEditor.subscribe(check),
    subscribeLabelEdit(check),
  ];
  if (caps.caretSameStep) {
    un.push(
      useWindowState.subscribe((s, prev) => {
        if (s.collapsed !== prev.collapsed || s.hideCompleted !== prev.hideCompleted || s.keepVisible !== prev.keepVisible) keepCaretDrawn();
        if (s.focusId !== prev.focusId && s.focusId !== null && rowIndex(s.focusId) < 0) endUndrawnFocus(FOCUS_AHEAD_MS);
      }),
      subscribeStructure(keepCaretDrawn),
      mirror.onInserted(caretOnInserted),
    );
  }
  return () => {
    for (const u of un) u();
  };
}

/** The focus names a row, but no field has the keys: its row hidden by a collapse, a drill or
 * hide-completed, scrolled out of the rendered window, or its editor no longer the document's
 * focus. ↑ / ↓ then put the caret back in it (or where `restoreCaret` falls back to). */
function focusedRowUndrawn(): boolean {
  const id = ws().focusId;
  if (id === null) return false;
  if (useSelection.getState().isActive() || fieldHasFocus()) return false;
  if (askOpen() || templateEditorOpen() || presentingNow() || labelEdit() !== null) return false;
  if (useSettings.getState().settingsOpen || useMenus.getState().open !== null) return false;
  return true;
}

/** The first (↓) or last (↑) focusable row whose box is inside the outline's viewport,
 * falling back to the first or last focusable row of the outline. */
function rowOnScreen(dir: -1 | 1): string | null {
  const sc = document.querySelector(".outline-scroll");
  const box = sc?.getBoundingClientRect();
  const ids: string[] = [];
  if (sc && box) {
    for (const el of sc.querySelectorAll<HTMLElement>(".node-row[data-node-id]")) {
      const r = el.getBoundingClientRect();
      if (r.bottom > box.top && r.top < box.bottom) ids.push(el.dataset.nodeId!);
    }
  }
  // Node rows only: a "+" placeholder carries its parent's id.
  const order = new Map<string, number>();
  currentRows.forEach((r, i) => {
    if (r.kind === "node") order.set(r.nodeId, i);
  });
  const ok = (id: string) => mirror.get(id) !== undefined && mirror.get(id)?.kind !== "line" && order.has(id);
  const seen = ids.filter(ok).sort((a, b) => order.get(a)! - order.get(b)!);
  if (seen.length > 0) return dir > 0 ? seen[0] : seen[seen.length - 1];
  const all = currentRows.filter((r) => r.kind === "node" && ok(r.nodeId));
  if (all.length === 0) return null;
  return (dir > 0 ? all[0] : all[all.length - 1]).nodeId;
}

// Prune abandoned empty nodes on ANY focus change. The editor's onBlur alone can't
// do it: focusing another row unmounts the editor without a blur event (browsers
// fire no blur when a focused element is removed), so the prune must key off the
// focus STATE, not the DOM event.
let lastFocusId: string | null = useWindowState.getState().focusId;
useWindowState.subscribe((s) => {
  const prev = lastFocusId;
  if (s.focusId !== prev) {
    lastFocusId = s.focusId;
    if (prev) setTimeout(() => void pruneIfEmptyOnDefocus(prev), 0);
  }
  // The row and field the caret is now in are where ↑ / ↓ bring it back to; RowEditor notes the
  // offset as the caret moves.
  if (s.focusId !== null && (lastCaret === null || lastCaret.id !== s.focusId || lastCaret.field !== s.focusField)) {
    lastCaret = { id: s.focusId, field: s.focusField, offset: null };
  }
});

// Module-level state must never be split across HMR generations — a hot update that
// swapped this module would strand components on a fresh empty instance. Decline hot
// updates so edits here trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
