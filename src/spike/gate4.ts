/** Gate 4's printed checklist — design-p12 §9 ("Gate 4 — Ryan, about 20 minutes, the iPad OFF the
 * folio"), whose every item is "one line on a printed checklist the build shows in the spike panel
 * (folded until he opens it)". The spike panel draws it on mobile only (`caps.gate4Checklist`,
 * `SpikePanel.tsx`); a tap on a line ticks it, or takes the tick back, and writes one `gate4` record
 * (`recorder.ts` `gate4Record`: `{item, done, t}`) to `spike.jsonl`, so the session that reads the
 * log back afterwards knows which lines he covered and when.
 *
 * §9's eleven items in order, each one short line, and the three `docs/mobile/soft-keyboard.md` §10
 * added from the Phase 12 review beside the item each belongs with: the edit menu over the toolbar
 * after item 3 (Write, where a double-tapped word is bolded from the bar), a Stage Manager window
 * resized, moved and rotated with the keyboard up after item 8, and the folio's keyboard switch
 * after item 11. A line names no review id: Ryan reads it; `id` is only the record's.
 *
 * The ticks live here, outside the panel's React tree, as the gate-1 checklist's do in the
 * recorder's store: folding the list or hiding the panel keeps them, and so does the harness's
 * Reset (which clears the recorder's arrivals and counts). Like gate 1's, they last as long as the
 * launch, and the log — kept only while the store's `spike` setting is on — is what outlives it. */

import { create } from "zustand";
import { recordGate4 } from "./recorder";

export interface Gate4Item {
  /** The record's `item`: stable, never shown. */
  id: string;
  /** §9's number, printed; `null` for a line soft-keyboard.md §10 added beside the item above it. */
  n: number | null;
  /** The line Ryan reads. */
  text: string;
}

export const GATE4_ITEMS: readonly Gate4Item[] = Object.freeze([
  { id: "navigate", n: 1, text: "Navigate: scroll, tap chevrons, tap a glyph to drill in, then back with the edge swipe and with ‹" },
  { id: "reorder", n: 2, text: "Reorder: long-press a glyph and drag a row under a new parent; long-press a pane handle and reorder the pane" },
  {
    id: "write",
    n: 3,
    text: "Write: tap a row near the bottom — it stays above the keyboard and the toolbar; type a few lines (Return makes rows); from the bar: Tab and ⇧Tab, complete one, change a kind, bold a double-tapped word",
  },
  {
    id: "edit-menu",
    n: null,
    text: "Edit menu and toolbar: double-tap a word on the last row, then mid-screen — where does the menu land, does it cover B I U? Bold it from the bar; again on the last row while Opus holds the resize off; after an Undo with a word selected, how does the menu come back?",
  },
  { id: "undo", n: 4, text: "Undo from the bar, then from the TopBar; then redo" },
  { id: "dismiss", n: 5, text: "Dismiss the keyboard from the bar; on an empty new row, Dismiss removes the row" },
  {
    id: "select",
    n: 6,
    text: "Select: long-press a row ▸ Select, tap two more, indent from the bar, TopBar Undo once (the selection stays); fold three bullets into a prompt; copy a block, paste it into a row; delete a block, undo it from the TopBar",
  },
  {
    id: "text-selection",
    n: 7,
    text: "Text selection: in a row you're editing, double-tap a word (or long-press ▸ Select) and drag the handles; Copy and Bold from the edit menu",
  },
  {
    id: "keyboard-up",
    n: 8,
    text: "With the keyboard up: rotate the iPad, split the screen narrow, use a Stage Manager window, float the keyboard (pinch it) — what do the toolbar and the outline do?",
  },
  {
    id: "window",
    n: null,
    text: "A Stage Manager window, keyboard up: drag it taller, then shorter; move it up and down; rotate — do the toolbar and the line you're typing stay above the keyboard? Does a band open at the bottom?",
  },
  { id: "writing-tools", n: 9, text: "Writing Tools on a selection, once — what did it do to the row?" },
  { id: "judge", n: 10, text: "Judge: does it feel like the Mac app under a finger? What would you change?" },
  {
    id: "folio",
    n: 11,
    text: "Last, the folio: attach it, tap a row, type a word (no toolbar, no jump); scroll to the end, tap the last row, type two lines (they stay in view); detach it — the toolbar is back at the next tap",
  },
  { id: "folio-switch", n: null, text: "Attach and detach the folio while a row is being edited, so the keyboard's switch is on record" },
]);

/** The line under the open list's head. */
export const GATE4_HINT =
  "The iPad off the folio until the last line, fingers only. Tap a line when it's done, again to untick. Never relaunch from the home screen: that opens your real outline.";

/** The ticks after a tap on `id`: ticked if it was not, untick if it was. Pure. */
export function nextTicks(ticks: Readonly<Record<string, true>>, id: string): { ticks: Record<string, true>; done: boolean } {
  const next = { ...ticks };
  const done = !next[id];
  if (done) next[id] = true;
  else delete next[id];
  return { ticks: next, done };
}

interface Gate4State {
  /** Item id → ticked. */
  ticks: Record<string, true>;
  /** A tap on a line: tick or untick it, and write its ONE `gate4` record. */
  tap(id: string): void;
}

export const useGate4 = create<Gate4State>((set, get) => ({
  ticks: {},
  tap(id) {
    const { ticks, done } = nextTicks(get().ticks, id);
    set({ ticks });
    recordGate4(id, done);
  },
}));

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
