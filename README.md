# PromptFlow (Tauri)

A macOS port of [PromptFlow](../PromptFlow) — the SwiftUI + SwiftData outliner
(Workflowy-style infinite nesting + prompt drafting) — rebuilt on **Tauri v2** with a
**React** frontend and a **Rust** data core. Built for scale: virtualized rendering
that stays smooth past 10,000 nodes, and any number of windows (4+ verified) editing
one outline with live sync.

Deliberately **not** ported: iCloud/CloudKit sync and the Apple-Intelligence "Improve prompt" action. The iPad and iPhone app is an iOS target of this codebase, syncing through PromptFlow's own hub (see `CLAUDE.md`).

## Architecture

```
┌─ window "main" ─────────┐  ┌─ window "w1" ─┐  … (⌘N spawns peers)
│ React + zustand mirror  │  │ mirror        │
│ TanStack Virtual rows   │  │ …             │
└──────────┬──────────────┘  └──────┬────────┘
     invoke │  ▲ store://delta events │
┌───────────▼──┴───────────────────────────────┐
│ Rust store (single source of truth)          │
│  • tree in memory: HashMap + sorted sibling  │
│    lists, gapped positions (midpoint insert) │
│  • every mutation → SQLite (WAL) txn         │
│  • global undo/redo (state-image entries,    │
│    per-gesture grouping, typing coalescing)  │
│  • rev-stamped delta broadcast to EVERY      │
│    window; a gap triggers snapshot resync    │
└──────────────────────────────────────────────┘
```

- **The Rust store owns the data.** All mutations from `OutlineStore.swift` are ported:
  caret splits with Workflowy placement, kind inheritance (dividers never propagate),
  hide-completed-aware indent/move, multi-select block operations, cascade delete,
  gap compaction. Undo is one shared history across windows, like the original's
  single `NSUndoManager`.
- **Each window mirrors the store** and applies deltas at two grains: per-node
  subscriptions (a text keystroke re-renders exactly one row, in each window) and a
  structure version (the flatten recomputes only when the tree shape changes).
- **Per-window view state** (the `CollapseState` / `NavigationModel` / `OutlineFocus`
  split): collapse, drill history, focus, font size, hide-completed, focus-pane
  visibility. Persisted per window label; a fresh ⌘N window seeds from the device's
  last window state.
- **One live editor.** Unfocused rows are cheap static spans (bold runs, strikethrough,
  highlight); the focused row swaps in an auto-growing textarea — the same economy the
  original gets from AppKit first responder, and what keeps 10k+ rows cheap.
- **Virtualized outline** (TanStack Virtual) over the flattened row list, with the
  drop projection and drag marker running in the same content coordinate space.

## Development

```sh
npm install
scripts/dev.sh            # tauri dev against an isolated throwaway store
scripts/build.sh          # release bundle -> src-tauri/target/release/bundle/macos
scripts/verify.sh         # launch smoke test of the release build
npm test                  # frontend unit tests (key routing, wrap, bold, projection)
cd src-tauri && cargo test  # store tests (mutations, undo, archive round-trip)
```

- `PROMPTFLOW_STORE=<path>` isolates the SQLite store (default:
  `~/Library/Application Support/com.ryandiv.promptflow-tauri/promptflow.sqlite`).
- `PROMPTFLOW_NO_SEED=1` skips the welcome outline on an empty store.
- `⌘⌃⇧7` (dev) seeds a ~11k-node synthetic tree for performance testing.
- `scripts/shot.sh out.png` screenshots the app window; `clickwin.swift` /
  `dragwin.swift` / `scroll.swift` drive it for UI verification.

## Keyboard

| Keys | Action |
| --- | --- |
| Enter / ⇧Enter | New node / newline (inverted inside a prompt panel) |
| ⌥Enter | New node below (any kind) |
| ⌘Enter | Toggle complete (spawns a fresh sibling when completing the last item) |
| Tab / ⇧Tab | Indent / outdent (node or selected block) |
| ⌥↑ / ⌥↓ | Move node (or block) past the nearest visible sibling |
| ⌘1 / ⌘2 / ⌘3 | Bullet / checkbox / prompt panel |
| ⌘3 over a selected block | Fold it into ONE prompt: every selected node's TEXT — nested children included, indented to match — becomes a `- ` line, and the folded nodes are replaced by that prompt (one ⌘Z undoes it; dividers are left alone, and notes are not carried over) |
| ⌘B | Bold the selected text (stored as bold runs) |
| ⌘⇧F | Highlight (accent + focus-pane membership) |
| ⌘⇧N | Edit the node's note |
| ⌘↑ / ⌘↓ | Move the cursor to the first / last row of the list it is in |
| ⌘E / ⌘D | Collapse / expand the row the cursor is in |
| ⌥⇧F | Toggle the focus pane |
| ⌘⇧P | Enter / leave Presentation Mode |
| ⇧↑ / ⇧↓ at a boundary line | Grow a node selection; shift-click extends it |
| ⌘⇧D / ⌘⇧E | Expand all / collapse all (per window) |
| ⌘= / ⌘− / ⌘0 | Text size (per window) |
| ⌘[ / ⌘] | Drill back / forward (the cursor stays in its row when it is still in view, else lands in the row you came out of, else in the row you went into) |
| ⌘O / ⌘⇧O | Zoom into the row the cursor is in / zoom out one level |
| ⌘N | New window (live-synced peer) |
| ⌘Z / ⇧⌘Z | Undo / redo (one shared history) |
| Escape | Delete an empty node, else defocus (the only key that puts the cursor away); cancels a drag |
| ↑ / ↓ with no cursor | Bring the cursor back to where it last was |

Clicking a bullet drills in; clicking a checkbox toggles it; dragging any glyph
reorders (with depth choice on horizontal travel); the trailing ⋯ menu has Zoom
In / Copy / Delete.

## Project Tracker

On the Mac and the iPad, a pane above the outline draws your projects as lanes: each project's stages, and each stage's phases as a row of chevrons. It is built from rows of your outline, so there is nothing separate to keep up to date. The iPhone shows none of it, but keeps the projects safe as it syncs.

- **Make a project**: open the ⋯ menu of a top-level row and choose **Make Project**. Then open the ⋯ menu of one of its children and choose **Make Stage**. Every child of a stage (other than a divider line) is a phase from then on, numbered PHASE 1, 2, 3… in each stage. A row under a stage that should not be a phase: ⋯ ▸ **Remove Phase** (**Make Phase** puts it back). **Remove Project** and **Remove Stage** undo a promotion.
- **In the outline** a project, stage or phase row shows a small PROJECT, STAGE 2 or PHASE 3 tag before its text, and its text turns bold (one ⌘Z undoes the promotion and the bold together; ⌘B un-bolds it as usual). Move a row out of its project or stage and its tag goes; move it back and it returns.
- **The pane** shows whenever at least one project exists (on the iPad, in a window at least 700 points wide). Each project has its name and a caret that folds its lane away; each stage has its name; each phase is a chevron, green with a tick once its row is completed in the outline. Click a chevron to open it and read its title, and click it again (off the title) to close it. Click a project's name, a stage's name or an open phase's title to rename it right there; Enter or Esc finishes. Drag the handle under the pane to make it taller or shorter, all the way up to hide it; a double-click on the handle hides it at once, and dragging it down brings the pane back. Which chevrons are open, which projects are folded and the pane's height are remembered per window.
- **Presentation Mode**: the Play button in the top bar (or ⌘⇧P) fills the window with the lanes, for showing them to someone; nothing can be edited there. **PROJECTS (N VISIBLE)** at the top chooses which projects show, Unselect All hiding them all at once. A click on a project's title folds it; on the Mac the small arrows after its caret collapse all of its stages and phases. ⌘+ and ⌘− size the lanes. The three dots at the bottom open three switches (on the Mac when the pointer is on them): **SHOW CURRENT MARKER** draws an orange marker under each project's current phase (its first unfinished one), which you can drag to another phase, and **AUTO-COLLAPSE OTHER CHEVRONS** closes the other chevrons whenever you open one, and **SHOW STAGE NUMBERS** shows or hides the numbers in STAGE 1, STAGE 2. Play again, or Esc, leaves, and the outline is exactly as you left it.

## Data

- **Export / Import** (Settings → Data) speaks the SwiftUI app's exact
  `promptflow.outline` JSON — outlines migrate losslessly in both directions
  (import replaces the outline and is not undoable).
- **Clear Completed / auto-archive**: fully-completed subtrees are archived to timestamped JSON in `<store dir>/Archive` and then removed; the auto sweep runs at launch for units completed more than 3 days ago (toggle in Settings). The launch sweep never takes a completed Project Tracker stage or phase, so it keeps its place in its lane; a whole completed project still ages out, and Clear Completed takes stages and phases as it takes everything else.
