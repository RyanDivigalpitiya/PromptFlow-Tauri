# Phase 2 — the mobile shell in the iPad simulator

Screenshots from `scripts/sim-shell-check.sh --save-shots` (the Phase 2 check), taken of a debug build of `unknown` in the iPad Pro 13-inch (M5) simulator (iOS 26.5) on a throwaway demo-seeded store, at half size (1032 × 1376) as 128-colour palette PNGs, about 1 MB for the set. The full-resolution shots, the transcript and the evidence stay in `target/sim-shell-check/<ts>/`.

Shots 03 and 04 narrow the page inside a full-screen window with the spike harness's F8 (the debug-only `spike_viewport` hook), because iPadOS windowed mode can be neither entered nor resized unattended: the dark band to the right of the page is the window's background, not the app.

The SPIKE badge at the bottom right of every shot of the app is the debug harness's panel, folded. The bar at the bottom of 02, 03, 04, 06 and 08 (keyboard, B I U, arrows, dictation) is iPadOS's shortcuts bar over a focused editor, which Phase 3 hides.

- `01-launch.png` — the app at launch, full screen: the outline, the TopBar 14 px in from the left (no traffic lights; the window controls measured at 0 in full screen), no focus pane yet.
- `02-sidebar.png` — two rows pinned with ⌘⇧F and the focus pane opened with ⌥⇧F: the sidebar, 280 wide, the outline beside it, the caret still in its row.
- `03-top-699.png` — the page narrowed to 699 px: one under the threshold, so the pane is the top strip under the TopBar.
- `04-top-600.png` — the page at 600 px: still the strip.
- `05-templates-menu.png` — the TopBar's Templates menu, in-app (following the SPARC Design System's Row Actions Menu): the templates, a divider, New Template…, pinned to the button's right edge.
- `06-template-new.png` — New Template… opened the template sheet.
- `07-ask-delete-template.png` — a template's Delete… asks with the SPARC Design System's Hold To Confirm Button: nothing undoes a template delete.
- `08-row-menu.png` — a row's ⋯ menu, in-app: Zoom In, Copy, a divider, Delete in amber (⌘Z undoes it).
- `09-ask-delete-node.png` — ⋯ ▸ Delete on the first root (the demo's 275 below it, and the prompt S7 added) asks in-app; its delete button is amber, because ⌘Z undoes it.
- `10-settings.png` — Settings on mobile: UI Style (Highlight color, Indent guides) and Sync only.
- `11-home-icon.png` — the bottom of the home screen after ⌘H, cropped to the dock: PromptFlow's icon among the recent apps (the check itself compares the built app's icon files with `src-tauri/icons/ios`).
