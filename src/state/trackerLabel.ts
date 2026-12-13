/**
 * Which tracker label this window is editing (the Project Tracker plan's D13 and D14, step 4.1): at
 * most one — a project's name, a stage's name or a phase's title, named by its node's id (a node is
 * one of the three, so the id names the label) — and where its caret goes when the edit begins.
 *
 * A click on a label begins its edit here (`pressLabel` in `components/ProjectTracker.tsx`, the caret
 * at the click); the label's own component (`components/TrackerLabel.tsx`) subscribes to whether it
 * is the one, becomes editable in place, takes the focus and places the caret, and ends the edit when
 * it loses the focus (D14: Enter, Esc or leaving the label ends it). Session-only and per window:
 * nothing here is persisted, synced or written to the store.
 */

export type TrackerLabelKind = "project" | "stage" | "phase";

export interface LabelEdit {
  readonly id: string;
  readonly kind: TrackerLabelKind;
  /** The caret's offset in the label's text when the edit begins (UTF-16 units of the first line). */
  readonly caret: number;
  /** Moves at every begin, so a label begun again is told so. */
  readonly seq: number;
}

let current: LabelEdit | null = null;
let seq = 0;
const subs = new Set<() => void>();
const notify = () => {
  for (const cb of [...subs]) cb();
};

/** The label being edited, or null. */
export function labelEdit(): LabelEdit | null {
  return current;
}

/** The edit of node `id`'s label, or null — the snapshot a label subscribes with, so only the label
 * whose answer changes re-renders. */
export function labelEditOf(id: string): LabelEdit | null {
  return current !== null && current.id === id ? current : null;
}

/** Begin editing node `id`'s label with the caret at `caret` (any edit in progress gives way). */
export function beginLabelEdit(id: string, kind: TrackerLabelKind, caret: number): void {
  current = { id, kind, caret, seq: ++seq };
  notify();
}

/** End the edit of node `id`'s label, if it is the one being edited. */
export function endLabelEdit(id: string): void {
  if (current === null || current.id !== id) return;
  current = null;
  notify();
}

export function subscribeLabelEdit(cb: () => void): () => void {
  subs.add(cb);
  return () => {
    subs.delete(cb);
  };
}

// Module-level state must never be split across HMR generations — a hot update that swapped this
// module would strand its readers on a fresh, empty copy. Decline hot updates so edits here
// trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
