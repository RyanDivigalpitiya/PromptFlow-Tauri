import type { TrackerChip as Chip } from "../state/tracker";

/** The Project Tracker's chip (step 2.3; the mockup's `.ol-chip`): PROJECT, STAGE n or PHASE n,
 * the word in CSS-generated content (`.tracker-chip::before`, from `data-chip`) rather than a
 * text node, so it is never part of a row's text in any sense: no text selection can take it, no
 * copy carries it, a row's `textContent` is its node's words alone, and no caret walk can reach
 * it. Sized in em of its parent's font (styles.css), so a row's chip scales with ⌘+ / ⌘− and the
 * drag ghost's with the ghost's 12 px label. */
export function TrackerChip({ chip }: { chip: Chip }) {
  return <span className={"tracker-chip tracker-chip-" + chip.tone} data-chip={chip.label} />;
}
