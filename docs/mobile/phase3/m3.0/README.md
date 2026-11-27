# M3.0 — the Phase 3 baseline, judged on Phase 2's tree

The Phase 3 check (`scripts/sim-phase3-check.sh`) run on C1's debug simulator build — Phase 2's app plus the harness, no product change — with every group judged and none gating (design-p3 §11.1). iPad Pro 13-inch (M5) simulator, iOS 26.5, a throwaway demo-seeded store, 2026-11-22. A first run was thrown away for two harness faults, both fixed before this one: ⌃Return opens iPadOS's edit menu over an editable, which then took every key (the pass now dismisses it with Escape), and one context hook was dropped right after ⌘⇧3's screenshot (the pass now lets a screenshot settle and re-sends a dropped hook once, saying so). This run has no INCONCLUSIVE press or step.

Files: `m3.0-judgement.txt` (every group's failures), `summary.txt`, `keys.json` (the shortcut pass, every press with its context record), `effects.json` and `first-focus.json` (the effects pass), `menu-keys.txt` (the built main menu's key commands, as the debug build traced them).

## Expected to fail — and did (the discriminating checks)

- **menu**: no View commands in the build trace, PromptFlow's ten absent from the key dump.
- **keys:editor, keys:blurred, keys:sheet**: the nine ⌘ View commands arrive `native`, not `menu`, in all three contexts; ⌥⇧F arrives `native` blurred (wanted `menu`).
- **launch**: no `[pf-input] installed:` line.
- **actions, format**: every F3 step answers `Command spike_send_action not found`.
- **typing**: smart punctuation substituted (`"hi" it's -- ...` became `“Hi” it’s — …`), `teh ` became `The ` (an `insertReplacementText`), and `a` became `A` — auto-capitalisation reproduced in the simulator, so that row discriminates; the 200-character burst came out whole but capitalised after each full stop.
- **history**: F6's WebKit undo reverted the DOM (the store text came back through the editor's own input path) with no bridged ⌘Z; F3's `undo:` / `redo:` are not registered.
- **assistant**: `edit.native` is an error (no `spike_input_state` yet); late in the run the shortcuts bar is up (`vvh` 1273 < `ih` 1324).

## Expected to fail — and did NOT (non-discriminating: no mutation claimed, carried to gate 3's recorded pass)

- **deletes, ⌥⌫ / ⌘⌫'s word and line effects**: the simulator deletes a word with ⌥⌫ and to the line start with ⌘⌫ exactly as the desktop does (`del-word`, `del-line`, `del-punct`, `del-hyphen`, `del-accent`, both prompts). Gate 1's device losses (⌥⌫ one character, ⌘⌫ nothing) do not reproduce here. Two rows DO differ from the desktop: `x 😀😀`@6 ⌥⌫ empties the row (the desktop leaves `x `@2), and ⌘⌫ over the selection [0,5] of `hello world` also takes the following space (`world`, the desktop ` world`) — iOS's smart delete.
- **assistant, at the FIRST editable focus**: `vvh === ih` (1324) 600 ms after the first ⇧F12 — the bar does not appear at the very first focus since launch; it appears from the second focus on (1278, then 1273). So the first-focus `vvh` read cannot fail today; its item read (`edit.native.assistant`) is what C9 can judge there.

## Expected to pass (the guards) — and one did not

- Passed: ⌘= and ⌘0 arrive exactly once in a row; ⌘Z / ⇧⌘Z arrive blurred; every compared `prevented` equals the desktop page's truth in all three contexts (none failed — the capture / later-task logger reads what the simulator's recorder reads); ↑ / ↓ across rows; the mouse click on character k of a static row (caret at k); ⇧⌘C puts `**hello**` on the simulator's pasteboard; moves (⌥←, ⌘←, ⌥⇧←, ⌘↑) all equal the desktop — no `mobileMoveFor` is needed.
- **Failed: ⌘⇧[ and ⌘⇧] never reach the page, in any context** (`arrived 0×`), blurred included; nothing in the main menu's key dump binds them, so the system takes them before the app. They are judged on arrival today because the expect file does not list them as system-reserved.

## Recorded, never judged

- The double-space period fired (`word  x` → `Word. X`) — Q9; Text Replacement fired with autocorrect on (`omw ` → `On my way!`) — Q2 is decided only once C2 turns autocorrect off; Math Results inserted nothing (`12*3=`, `x = 2+2=`) — Q10 does not arise.
- Keydown-to-paint p50 15 ms over the 200-character burst. ⌘= held 1.5 s: 13 keydowns, 12 of them repeats, in a row and blurred. A finger tap on a static row focused it on the FIRST tap.
- The main menu's key commands on Phase 2's tree (`menu-keys.txt`): two sit on a page shortcut's signature — `useSelectionForFind:` on ⌘E (the system's Find group, which C3b's `findingPreference = Removed` takes out, so its mutation can be claimed) and `duplicate:` on ⌘⇧S (File ▸ Duplicate, over the template sheet's save-and-close; the key still reached the page in all three contexts, so nothing targets it, but the check's collision rule flags it).
- The hold-⌘ list did not show in the shot (`hold-cmd.png` in the run's evidence) with simkeys holding ⌘ for 1.5 s; the shortcuts bar shows in `editing.png`.
