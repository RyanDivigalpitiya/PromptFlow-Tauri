import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ClipNode } from "./nodeClipboard";
import type { ChromeInsets, Delta, MenuEntry, MutationOut, NodeKind, Snapshot, Stage, TrackerRole } from "./types";

/** Typed wrappers over the Rust store commands. Every mutation's delta arrives back
 * through `onDelta` (broadcast to every window); the return value carries only the
 * per-gesture hints for the calling window (node to focus, parents to expand). */

export const api = {
  snapshot: () => invoke<Snapshot>("snapshot"),

  commitNewNode: (
    node: string,
    before: string,
    after: string,
    expandedInWindow: boolean,
    hideCompleted: boolean,
    forceChild = false,
  ) =>
    invoke<MutationOut>("commit_new_node", {
      node,
      before,
      after,
      expandedInWindow,
      hideCompleted,
      forceChild,
    }),

  /** ⌘V of copied nodes into the row `target` (`Store::paste_nodes`). */
  pasteNodes: (
    target: string,
    trees: ClipNode[],
    expandedInWindow: boolean,
    hideCompleted: boolean,
    forceChild: boolean,
  ) =>
    invoke<MutationOut>("paste_nodes", {
      target,
      trees,
      expandedInWindow,
      hideCompleted,
      forceChild,
    }),

  appendRoot: (kind?: NodeKind) => invoke<MutationOut>("append_root", { kind }),

  appendChild: (parent: string, kind?: NodeKind) =>
    invoke<MutationOut>("append_child", { parent, kind }),

  insertSiblingAfter: (node: string, kind: NodeKind) =>
    invoke<MutationOut>("insert_sibling_after", { node, kind }),

  insertNewNodeRelative: (
    node: string,
    forceChild: boolean,
    hideCompleted: boolean,
  ) =>
    invoke<MutationOut>("insert_new_node_relative", {
      node,
      forceChild,
      hideCompleted,
    }),

  indent: (node: string, hideCompleted: boolean) =>
    invoke<MutationOut>("indent_node", { node, hideCompleted }),

  outdent: (node: string) => invoke<MutationOut>("outdent_node", { node }),

  moveBy: (node: string, offset: number, hideCompleted: boolean) =>
    invoke<MutationOut>("move_node_by", { node, offset, hideCompleted }),

  moveTo: (node: string, newParent: string | null, after: string | null) =>
    invoke<MutationOut>("move_node_to", { node, newParent, after }),

  deleteNode: (node: string) => invoke<MutationOut>("delete_node", { node }),

  toggleCompleted: (node: string) =>
    invoke<MutationOut>("toggle_completed", { node }),

  setText: (
    node: string,
    text: string,
    boldRanges?: number[],
    italicRanges?: number[],
    underlineRanges?: number[],
  ) =>
    invoke<MutationOut>("set_text", {
      node,
      text,
      boldRanges,
      italicRanges,
      underlineRanges,
    }),

  setNote: (node: string, note: string) =>
    invoke<MutationOut>("set_note", { node, note }),

  setKind: (node: string, kind: NodeKind) =>
    invoke<MutationOut>("set_kind", { node, kind }),

  setHighlighted: (node: string, on: boolean) =>
    invoke<MutationOut>("set_highlighted", { node, on }),

  setStage: (node: string, stage: Stage) =>
    invoke<MutationOut>("set_stage", { node, stage }),
  /** The Project Tracker flag (D2, D7): Make Project / Make Stage set it, Remove Phase sets
   * "notPhase", and null clears it (Remove Project, Remove Stage, Make Phase). The store
   * refuses a node it does not fit — the promise rejects, and nothing changed — and bolds,
   * in the same undo step, whatever the change makes newly a project, stage or phase (D6). */
  setTrackerRole: (node: string, role: TrackerRole | null) =>
    invoke<MutationOut>("set_tracker_role", { node, role }),
  /** A haptic tick at a finger's lift (Phase 11, an iOS command; asked only behind
   * `caps.hapticLift`). Fire and forget: a failure is swallowed — the lift goes on without it. */
  hapticLift: () => invoke<void>("haptic_lift").catch(() => {}),
  /** The pasteboard's plain text, read natively (iOS only: the iPhone toolbar's Paste). */
  readPasteboardText: () => invoke<string | null>("read_pasteboard_text"),
  /** Reorder the focus pane: pinned `node` right after pinned `after` (null = top). */
  moveFocus: (node: string, after: string | null) =>
    invoke<MutationOut>("move_focus", { node, after }),
  /** The one-time hand-over of this device's old LocalStorage pane order to the store
   * (a no-op after the first call, from any window). */
  migrateFocusOrder: (order: string[]) => invoke<void>("migrate_focus_order", { order }),

  indentBlock: (ids: string[], hideCompleted: boolean) =>
    invoke<MutationOut>("indent_block", { ids, hideCompleted }),

  outdentBlock: (ids: string[]) => invoke<MutationOut>("outdent_block", { ids }),

  moveBlockBy: (ids: string[], offset: number, hideCompleted: boolean) =>
    invoke<MutationOut>("move_block_by", { ids, offset, hideCompleted }),

  moveBlockTo: (ids: string[], newParent: string | null, after: string | null) =>
    invoke<MutationOut>("move_block_to", { ids, newParent, after }),

  toggleCompletedBlock: (ids: string[]) =>
    invoke<MutationOut>("toggle_completed_block", { ids }),

  setKindBlock: (ids: string[], kind: NodeKind) =>
    invoke<MutationOut>("set_kind_block", { ids, kind }),

  toggleBoldBlock: (ids: string[]) =>
    invoke<MutationOut>("toggle_bold_block", { ids }),

  /** ⌘3 over a non-prompt block: fold it into its first member as a "- " list. The
   * returned `newNode` is that member (the node to focus), or null when the block had
   * fewer than two mergeable nodes and nothing happened. */
  mergeIntoPrompt: (ids: string[]) =>
    invoke<MutationOut>("merge_into_prompt", { ids }),

  deleteBlock: (ids: string[]) => invoke<MutationOut>("delete_block", { ids }),

  undo: () => invoke<void>("undo"),
  redo: () => invoke<void>("redo"),

  newWindow: () => invoke<string>("new_window"),

  seedDemo: (roots: number, children: number, grandchildren: number) =>
    invoke<number>("seed_demo", { roots, children, grandchildren }),

  /** The ⋯ menu's entries for `node` (`menus::row_menu`) — what the in-app menu shows on
   * mobile, from the same model as the Mac's NSMenu. `tracker`: whether it may offer the Project
   * Tracker entry (D7) — `caps.projectTracker`, which the store cannot answer itself. */
  rowMenuSpec: (node: string, tracker: boolean) => invoke<MenuEntry[]>("row_menu_spec", { node, tracker }),

  /** The TopBar Templates menu's entries (`menus::templates_menu`), for the in-app menu. */
  templatesMenuSpec: () => invoke<MenuEntry[]>("templates_menu_spec"),

  /** The iPadOS window controls' footprint over the page (`platform::ios::
   * window_chrome_insets`; iOS only — `lib/windowChrome.ts` asks). */
  windowChromeInsets: () => invoke<ChromeInsets>("window_chrome_insets"),

  /** Pop up the native row (⋯) context menu at (x, y) in window coordinates. */
  popupRowMenu: (node: string, x: number, y: number) =>
    invoke<void>("popup_row_menu", { node, x, y }),

  /** Fill a prompt from a template. `template` is the BARE id — the row menu's action is
   * `tpl-<id>` and the controller strips that prefix. Replaces the node's text as ONE undo
   * step (the store's `apply_template`, deliberately not `set_text`, which would coalesce
   * into a typing burst). */
  applyPromptTemplate: (node: string, template: string) =>
    invoke<MutationOut>("apply_prompt_template", { node, template }),

  /** Every template, sorted by name, bodies included. A table in the store's SQLite
   * file, synced as the protocol's second record type. */
  promptTemplates: () => invoke<PromptTemplate[]>("prompt_templates"),

  /** Create (`id` null, or one that no longer exists) or update a template. `base` is the
   * `updatedAt` the editor opened on: when the stored row has moved on since (an edit made
   * elsewhere meanwhile) the answer is `conflict` and nothing is written. Otherwise the row
   * as stored, with the id a NEW template was given. (The sheet closes on any answer but
   * `conflict`, so nothing re-saves through it today.) Rejects with a sentence when the
   * name or body is unusable. */
  savePromptTemplate: (id: string | null, name: string, body: string, base: number | null) =>
    invoke<SaveTemplateResult>("save_prompt_template", { id, name, body, base }),

  deletePromptTemplate: (id: string) =>
    invoke<void>("delete_prompt_template", { id }),

  /** The TopBar Templates dropdown — a native NSMenu popped at (x, y) in this window's
   * coordinates. Its selection comes back as `templates-menu-action`. */
  popupTemplatesMenu: (x: number, y: number) =>
    invoke<void>("popup_templates_menu", { x, y }),
};

export interface PromptTemplate {
  id: string;
  name: string;
  body: string;
  /** The row's clock — what the editor carries back as a save's `base`. */
  updatedAt: number;
}

/** `templates::SaveOutcome`. `unchanged` = the name and body already were the stored row,
 * so nothing was written (and no fresh clock could beat an edit made elsewhere). */
export type SaveTemplateResult =
  | { status: "saved" | "unchanged"; template: PromptTemplate }
  | { status: "conflict" };

export function onDelta(cb: (delta: Delta) => void): Promise<UnlistenFn> {
  return listen<Delta>("store://delta", (e) => cb(e.payload));
}

/** Selection from the native row (⋯) menu, routed back to THIS window from Rust. */
export function onRowMenuAction(
  cb: (action: string, node: string) => void,
): Promise<UnlistenFn> {
  return listen<{ action: string; node: string }>("row-menu-action", (e) =>
    cb(e.payload.action, e.payload.node),
  );
}

/** Selection from the TopBar Templates menu, routed back to THIS window from Rust:
 * `new`, or `edit-<template id>`. */
export function onTemplatesMenuAction(
  cb: (action: string) => void,
): Promise<UnlistenFn> {
  return listen<{ action: string }>("templates-menu-action", (e) =>
    cb(e.payload.action),
  );
}

/** The iPad main menu's Edit ▸ Undo / Redo (`platform::ios::undo_redo`, M2): "undo" or
 * "redo", for the page to run through the one undo path — or refuse behind a modal. */
export function onMenuUndoRedo(cb: (which: "undo" | "redo") => void): Promise<UnlistenFn> {
  return listen<string>("menu-undo-redo", (e) => {
    if (e.payload === "undo" || e.payload === "redo") cb(e.payload);
  });
}

/** iOS: a key native code could not let reach the page as a key — a View command, an edit
 * action, UIKit's undo (`native_keys::KEY_EVENT`, Phase 3.1). The payload is unchecked here;
 * `lib/nativeInput.ts` guards its shape before it dispatches anything. */
export function onNativeKey(cb: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>("input://key", (e) => cb(e.payload));
}

/** iOS: the keyboard, from UIKit's keyboard notifications (`keyboard_model::KEYBOARD_EVENT`, Phase
 * 12.2): `{phase, overlap, height, duration, curve, docked, local, seq}`, emitted once native code
 * has set the web view's frame. The payload is unchecked here; `state/keyboard.ts` guards its shape
 * (`lib/keyboardModel.ts` `isKeyboardPayload`) before it acts on it. */
export function onKeyboard(cb: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>("input://keyboard", (e) => cb(e.payload));
}

/** iOS: the trackpad pinch, from a native recognizer (`native_keys::PINCH_EVENT`, Phase 3.1):
 * `{phase: "start" | "change" | "end", scale?}`, the scale cumulative from the start. */
export function onNativePinch(cb: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>("input://pinch", (e) => cb(e.payload));
}


/** Which pinned rows of the focus pane hide their stage bar — ONE set for every window,
 * broadcast by the window whose disc click changed it, with the stamp every window weighs
 * it by (see `lib/paneSync.ts`). The pane's ORDER needs no broadcast: it is node data. */
export interface FocusPaneSync {
  stagesHidden: string[];
  at: number;
  from: string;
}

export function emitFocusPaneSync(s: FocusPaneSync): Promise<void> {
  return emit("focus-pane-sync", s);
}

export function onFocusPaneSync(
  cb: (s: FocusPaneSync) => void,
): Promise<UnlistenFn> {
  return listen<FocusPaneSync>("focus-pane-sync", (e) => cb(e.payload));
}
