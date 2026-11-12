import type { NodeRec } from "./types";

/** The focus pane's order over PINNED nodes — the exact mirror of `focus_order` in
 * promptflow-core (`crates/promptflow-core/src/model.rs`); change both or neither.
 *
 * By `focusPosition`, a gapped sort key the store keeps on each pinned node (it rides
 * the structure clock and syncs like the pin itself). A pinned node with no position —
 * pinned by a peer that predates the field — sorts after every positioned one, by
 * `createdAt` (immutable and synced, so the fallback is the same everywhere and never
 * moves; a clock would reshuffle the pane on every keystroke or stage click). The id is
 * the last word, so two devices that pinned onto the same position agree: for canonical
 * lowercase hyphenated UUIDs, string order IS byte order. */
export function compareFocus(a: NodeRec, b: NodeRec): number {
  const pa = a.focusPosition;
  const pb = b.focusPosition;
  let c: number;
  if (pa != null && pb != null) c = pa - pb;
  else if (pa != null) c = -1;
  else if (pb != null) c = 1;
  else c = (a.createdAt ?? 0) - (b.createdAt ?? 0);
  if (c !== 0) return c < 0 ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The pinned records, in pane order. */
export function sortFocusMembers(recs: NodeRec[]): NodeRec[] {
  return recs.filter((r) => r.isHighlighted).sort(compareFocus);
}
