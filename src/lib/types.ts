/** Raw kind strings match the SwiftUI app's `NodeKind` (and the export JSON). */
export type NodeKind = "bulletPoint" | "checkbox" | "promptDraft" | "line";

/** The focus pane's stage selector (`Stage` in promptflow-core). Every node carries one;
 * only a pinned (⌘⇧F) node shows it. A new node always starts at "planning". */
export type Stage = "planning" | "building" | "executing" | "testing" | "deploying";

/** The Project Tracker flag (`TrackerRole` in promptflow-core; decision D2): what the user
 * MADE a node through its ⋯ menu. There is no "phase" value: a phase is derived from where a
 * node sits, and "notPhase" keeps a stage's child out of its phases. What a flag MEANS
 * (counting, numbering) is derived, never stored. Not the focus pane's `Stage` above. */
export type TrackerRole = "project" | "stage" | "notPhase";

export interface StageOption {
  id: Stage;
  label: string;
  /** What the selector falls back to when the pane is too narrow for the full words (the
   * sidebar dock at its narrowest). */
  short: string;
}

/** The selector's four SLOTS in display order. A slot can hold more than one stage:
 * clicking the segment while it is lit steps to the next option (wrapping), and while the
 * node is ELSEWHERE the segment reads — and a click lands on — the option the node last
 * chose there (`slotRest`), its FIRST option until it has chosen. Only the second slot
 * uses this today — Building, or Executing — and the two are distinct stored values, so
 * the choice belongs to the node, synced and undoable like the stage itself. A slot is one
 * equal grid column whatever its label says, so the fill never changes width. */
export const STAGE_SLOTS: readonly (readonly StageOption[])[] = [
  [{ id: "planning", label: "Planning", short: "Plan" }],
  [
    { id: "building", label: "Building", short: "Build" },
    { id: "executing", label: "Executing", short: "Exec" },
  ],
  [{ id: "testing", label: "Testing", short: "Test" }],
  [{ id: "deploying", label: "Deploying", short: "Deploy" }],
];

/** Which slot `stage` sits in — 0 for anything unknown, matching the store's lenient
 * decode of an unknown raw string as "planning". */
export function stageSlot(stage: Stage): number {
  const i = STAGE_SLOTS.findIndex((slot) => slot.some((o) => o.id === stage));
  return Math.max(0, i);
}

/** What an UNLIT slot reads and where a click on it lands: the choice the node last made
 * in it, so Executing survives a trip to Testing and back. The store keeps that choice in
 * `prefersExecuting` (set by `set_stage` itself, in the same undo step); every other slot
 * holds one stage and reads it. */
export function slotRest(
  slot: readonly StageOption[],
  prefersExecuting: boolean,
): StageOption {
  return (prefersExecuting && slot.find((o) => o.id === "executing")) || slot[0];
}

/** One outline node — the flat record mirrored from the Rust store. */
export interface NodeRec {
  id: string;
  parent: string | null;
  position: number;
  text: string;
  note: string;
  kind: NodeKind;
  isCompleted: boolean;
  isHighlighted: boolean;
  stage: Stage;
  /** Which of Building/Executing the node last held — what the selector's second segment
   * reads while the node is at another stage. The store writes it; nothing here does. */
  prefersExecuting: boolean;
  /** The node's place in the focus pane while it is pinned (a gapped sort key; null when
   * not pinned, or pinned by a peer that predates the field). Store-owned and synced —
   * the pane's order is node data, not a per-device list. See lib/focusOrder.ts. */
  focusPosition: number | null;
  /** The Project Tracker flag (D2): what the user made the node through its ⋯ menu, or null.
   * The store always writes the key (`NodeRec`'s own serde, null when unset); it is OPTIONAL
   * here because the qa stub's fixture trees, and a record staged without it, carry no key —
   * so read it as `rec.trackerRole ?? null`, never `=== null`. Store-owned and synced (the
   * structure clock); the frontend writes it only through `api.setTrackerRole`. What a flag
   * MEANS where the node sits (counting, dormant, numbered) is `lib/tracker.ts`'s to say. */
  trackerRole?: TrackerRole | null;
  /** Import/export seed only — live collapse state is per-window. */
  isCollapsed: boolean;
  /** Flat [location, length, …] pairs over `text`. */
  boldRanges: number[];
  italicRanges: number[];
  underlineRanges: number[];
  createdAt: number;
  updatedAt: number;
  /** The STRUCTURE clock (parent, position, kind, completion, pin, stage, pane place, tracker
   * role). */
  structureUpdatedAt: number;
  completedAt: number | null;
}

/** Sibling order — the exact twin of `sibling_order` in promptflow-core
 * (`crates/promptflow-core/src/model.rs`); change both or neither. By `position`, then the
 * id: the store breaks a tie on the uuid's BYTES, and for the canonical lowercase hyphenated
 * strings the store sends, string order IS byte order. The mirror's sibling lists and the
 * Project Tracker's derivation (`lib/tracker.ts`) both sort with it. */
export function compareSiblings(
  a: { id: string; position: number },
  b: { id: string; position: number },
): number {
  if (a.position !== b.position) return a.position < b.position ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type DeltaOp =
  | { type: "upsert"; node: NodeRec }
  | { type: "delete"; id: string };

export interface Delta {
  rev: number;
  origin: string;
  ops: DeltaOp[];
  canUndo: boolean;
  canRedo: boolean;
}

export interface Snapshot {
  rev: number;
  nodes: NodeRec[];
  canUndo: boolean;
  canRedo: boolean;
}

/** Per-gesture hints returned to the CALLING window only. */
export interface MutationOut {
  newNode: string | null;
  expand: string[];
  moved: boolean;
}

/** The kind a new node spawned from this one inherits (a divider never propagates). */
export function inheritableKind(kind: NodeKind): NodeKind {
  return kind === "line" ? "bulletPoint" : kind;
}

/** One entry of a menu — `menus::MenuEntry` (src-tauri/src/menus.rs), the ONE model behind
 * both the Mac's NSMenus and the in-app menus mobile shows (`row_menu_spec`,
 * `templates_menu_spec`). Labels are RAW: "Discuss & Plan" as written. */
export type MenuEntry =
  | { kind: "item"; action: string; label: string; tone: "default" | "warning" }
  /** A submenu on the Mac; in-app, a divider-led run with no caption (decision Q2). */
  | { kind: "group"; label: string; items: MenuEntry[] }
  | { kind: "separator" };

/** The iPadOS window controls over the page — `platform::ios::ChromeInsets`: `left` is how
 * far the TopBar clears them (page px), `top_overlap` how far below the page's top they
 * reach, `raw` UIKit's own measurements `[safe.left, safe.top, adapted left, adapted top]`. */
export interface ChromeInsets {
  left: number;
  top_overlap: number;
  raw: number[];
}
