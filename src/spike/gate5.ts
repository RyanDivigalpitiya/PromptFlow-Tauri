/** Gate 5a's printed checklist — design-p13 §9 ("Gate 5 — Ryan, about 15 minutes, in the hand";
 * 5a, the phone in the hand, a debug build on a scratch store), which promises "the checklist is
 * printed in the spike panel, folded until he opens it", as gate 4's is (`gate4.ts`). The spike
 * panel draws it on the iPhone only (`caps.gate5Checklist`, `SpikePanel.tsx`; the iPad keeps gate
 * 4's); a tap on a line ticks it, or takes the tick back, and writes one `gate5` record
 * (`recorder.ts` `gate5Record`: `{item, done, t}`) to `spike.jsonl`, so the session that reads the
 * log back afterwards knows which lines he covered and when.
 *
 * §9's nine 5a items in order, numbered, in Ryan's words — the spec's review tags, open-question
 * numbers and Opus's own staging left out — and one line ("+") after the ninth: the open question
 * gate 4's fix round (its G4-3) left for the iPhone and this gate, whether a row's trailing buttons
 * should sit a finger's pitch apart on the phone as they do in a wide iPad window. 5b is a release
 * build with no harness, so it has no list. `id` is only the record's; Ryan reads `text`.
 *
 * The ticks live here, outside the panel's React tree, as gate 4's do: folding the list or hiding
 * the panel keeps them, and so does the harness's Reset. They last as long as the launch; the log is
 * what outlives it. */

import { create } from "zustand";
import { recordGate5 } from "./recorder";
import { nextTicks, type Gate4Item } from "./gate4";

/** A line of the list: gate 4's shape (`n` is §9's number, `null` for a line added beside it). */
export type Gate5Item = Gate4Item;

export const GATE5_ITEMS: readonly Gate5Item[] = Object.freeze([
  {
    id: "navigate",
    n: 1,
    text: "Navigate, in portrait: scroll the outline, tap a chevron, tap a glyph to drill in, then come back with ‹ and with a swipe from the left edge. Scroll down and tap the status bar: on an iPhone that usually jumps a list to its top, and here it does nothing — do you want it to?",
  },
  { id: "turn", n: 2, text: "Turn the phone to landscape and back: the app stays upright in portrait, and so does the status bar" },
  {
    id: "write",
    n: 3,
    text: "Write: tap a row near the bottom — the keyboard rises with the toolbar riding it, and the row stays above both; type a few lines; put a line break inside a bullet with the toolbar's New line (third from the left, just after Indent, in view without scrolling); Tab and ⇧Tab from it; scroll the toolbar sideways; complete a row; change a row's kind; Dismiss",
  },
  { id: "undo", n: 4, text: "Undo, then Redo, from the TopBar" },
  {
    id: "select",
    n: 5,
    text: "Select: long-press a row ▸ Select, tap two more rows, indent them from the bar, Done; then long-press a glyph and move a row",
  },
  {
    id: "drawer",
    n: 6,
    text: "The focus pane: first pin seven or eight rows from their ⋯ menus, so it has something to scroll. Open it from the TopBar's focus button — look at its width and the dimmed outline beside it; scroll it; long-press a handle and move a row; find its right edge and drag it wider, then narrower: did you find the grip without being told where it is? Tap the dimmed outline to close it; open it and swipe it closed to the left; open it and tap a stage segment with a slightly sliding finger — it should still set the stage; open it and tap a pinned row's title — the drawer closes and the row it points at (its next open task, or the row itself) comes on screen with the keyboard down: can you find it, and is not typing yet right? With a row being edited, tap the focus button — the keyboard goes down and the drawer opens (a brand-new empty row would be removed); unpin a row from its ⋯ menu; add a note to a row that has none from its ⋯ menu",
  },
  {
    id: "settings",
    n: 7,
    text: "Settings: open it — it fills the screen, and at this text size has nothing to scroll; change the highlight colour, close Settings and look: the colour shows once Settings closes, not live beside the outline as on the iPad; turn the indent guides on and open their colour well (a small target of its own); then Templates ▸ New Template…: write two lines with the keyboard up, then Cancel",
  },
  {
    id: "largest-text",
    n: 8,
    text: "Largest text: pinch the outline's text bigger, all the way; look at the TopBar; tap a row and look at the keyboard toolbar and the rows left above it, Dismiss; then, the text still at its largest, open Settings and tap its pairing field — the keyboard rises and the field stays in sight above it, and Settings now scrolls: scroll it, Dismiss, close Settings; pinch the text back",
  },
  {
    id: "judge",
    n: 9,
    text: "Judge: does it feel like the Mac app in the hand? What would you change? Did you reach for Collapse All, Expand All or Actual Text Size, which have no touch route on the phone? The left drawer — its width, the dim, the swipe, starting closed, a pinned row's reveal, the grip, opening it mid-edit?",
  },
  {
    id: "row-buttons",
    n: null,
    text: "The buttons at a row's end (+, zoom, ⋯) sit as close together as on the Mac: easy enough to hit with a finger, or worth spacing out even if every row's text gets narrower?",
  },
]);

/** The line under the open list's head. */
export const GATE5_HINT =
  "Portrait Orientation Lock off in Control Centre before you start, fingers only. Tap a line when it's done, again to untick. Never relaunch from the home screen: that opens the app without this test's outline and its log.";

interface Gate5State {
  /** Item id → ticked. */
  ticks: Record<string, true>;
  /** A tap on a line: tick or untick it, and write its ONE `gate5` record. */
  tap(id: string): void;
}

export const useGate5 = create<Gate5State>((set, get) => ({
  ticks: {},
  tap(id) {
    const { ticks, done } = nextTicks(get().ticks, id);
    set({ ticks });
    recordGate5(id, done);
  },
}));

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
