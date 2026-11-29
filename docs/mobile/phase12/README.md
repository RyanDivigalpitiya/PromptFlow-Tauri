# Phase 12 — the soft keyboard, in the iPad simulator

Screenshots from `scripts/sim-phase12-check.sh --save-shots` (the Phase 12 check), taken of a debug build of `1e81d48` on a simulator device the check created for itself (the iPad Pro 13-inch (M5)'s type and runtime) on a throwaway demo-seeded store, at half size as 128-colour palette PNGs. The full-resolution shots, the transcript and the evidence stay in `target/sim-phase12-check/<ts>/`.

- `01-soft-keyboard-outline.png` — the last row being edited at the bottom of the outline, above the soft keyboard and the toolbar riding it.
- `02-kind-menu.png` — the keyboard toolbar's Kind picker open.
- `03-toolbar-after-bold.png` — the toolbar's Bold over a selected word.
- `04-selection-bar.png` — a touch selection of one row and the selection bar.
- `05-text-selection.png` — a word selected by the system's double tap in the live editor, before anything else changes it: WebKit's handles and the system's edit menu (on the last row iOS draws it below the word, over the toolbar's Outdent … Underline: the B / I / U the double tap has just made live are under it; a named gate-4 item, docs/mobile/soft-keyboard.md §10).
- `05b-selection-carried.png` — the same selection after a remote edit inserted two characters before it: carried, not collapsed, the handles redrawn (restoring it programmatically dismissed the edit menu).
- `06-topbar-undo.png` — after the TopBar's Undo: the row's text put back, and Redo now live beside Undo.
- `07-sheet-over-keyboard.png` — the template sheet's body being edited above the keyboard, the toolbar in its sheet mode.

No `08-pane-strip-closed.png`: the check's device launched at the regular size, where the focus pane is the sidebar dock and has no top strip (qa A5 pins the strip's close at the compact size).
