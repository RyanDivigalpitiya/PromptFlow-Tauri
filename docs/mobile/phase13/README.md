# Phase 13 — the iPhone, in the simulator

Screenshots from `scripts/sim-phone-check.sh --save-shots` (the Phase 13 check), taken of a debug build of `446e68d` on an iPhone Air simulator device the check created for itself (iOS 26.5), on a throwaway demo-seeded store, at half size as 128-colour palette PNGs. The run (`20261129-221734`) PASSED with every group gating. The full-resolution shots, the transcript and the evidence stay in `target/sim-phone-check/<ts>/`. The "SPIKE" pill at the bottom right is the debug harness's, not the app's; `docs/mobile/iphone.md` is the account of what each shot shows.

- `01-portrait-outline.png` — the outline in portrait at launch: the status bar's light glyphs over the app's dark band, the TopBar below the Dynamic Island with ‹ ›, Undo, Redo, the focus button, the eye, Templates, the sync indicator and the gear.
- `02-keyboard.png` — a row (`p12-39`) being edited above the soft keyboard, Phase 12's toolbar riding it in its outline mode, its row wider than its box (scrolled sideways in the check), Dismiss at its right end.
- `03-settings-sheet.png` — Settings as a full-screen sheet at the largest text size, in the app's `#151515` up to the status bar with no seam, the pairing field shown on the unconfigured store.
- `04-template-sheet-keyboard.png` — the template sheet full-screen at the base font, its body's last line being edited above the keyboard (the caret followed into the body's own scroller), Delete…, Cancel and Save on one row, the toolbar in its sheet mode (Undo, Redo, Dismiss).
- `05-topbar-font-cap-drilled.png` — drilled into a row at the largest text size: the TopBar's buttons scaled down to the window, every one of them on the page, the gear included, the drilled title given way.
- `06-pair-keyboard.png` — the first-run pairing card on an empty store, its field focused above the keyboard, the toolbar showing Dismiss alone.
- `07-drawer-open.png` — the focus pane open as a left drawer over the outline (280 px of the Air's 420), two pinned members with their stage bars, the outline unmoved and dimmed 40 % beside it, the focus button lit.
