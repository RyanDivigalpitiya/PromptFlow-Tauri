# Phase 11 — fingers on the outline, in the iPad simulator

Screenshots from `scripts/sim-touch-check.sh --save-shots` (the Phase 11 check), taken of a debug build of `fd83679` in the iPad Pro 13-inch (M5) simulator (iOS 26.5) on a throwaway demo-seeded store, at half size as 128-colour palette PNGs — except `04-lift.png` and `05-drag.png`, re-taken of `dd3c2a4` (the Phase 11 review's fix round) because the drag ghost they show changed: its label is trimmed to the cap band, so its equal padding reads as equal ink. The full-resolution shots, the transcript and the evidence stay in `target/sim-touch-check/<ts>/`.

- `01-focused-row-controls.png` — one finger tap on an unfocused row's text focused it; the focused row shows its +, zoom and ⋯.
- `02-row-menu-first-tap.png` — ONE tap on that row's ⋯ opened the row menu.
- `03-long-press-menu.png` — a 700 ms hold on a row's text opened the SPARC Design System's Row Actions Menu at the press point, its tail on the finger.
- `09-editor-long-press.png` — a hold inside the live editor: no in-app menu (the system's long-press).
- `04-lift.png` — a 500 ms hold on a note's glyph lifted it: the row dimmed, the ghost above-right of the finger, the drop marker.
- `05-drag.png` — the lifted note dragged three rows down, the marker following.
- `06-after-swipe-back.png` — after a rightward swipe from the outline's leading edge: back one level.
- `07-pane-lift.png` — a focus pane member lifted by a hold on its handle, dragged up, the marker at its gap.
- `08-grip-resize.png` — a finger on the grip's cell widening the sidebar, the resizing look on.
- `10-folio-first-tap.png` — with the simulator's mouse hovering another row (the folio), ONE finger tap on the focused row's ⋯ opened its menu.
