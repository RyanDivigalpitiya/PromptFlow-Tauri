# ⌘⇧[ and ⌘⇧] — taken by iPadOS once text formatting is removed, now Back's and Forward's hidden aliases

⌘⇧[ and ⌘⇧] are the desktop's second keys for drill back and forward (`window:⌘⇧BracketLeft` / `window:⌘⇧BracketRight`: App.tsx's one `e.key === "["` / `"]"` branch, which RowEditor's ⌘ block lets through from a focused row). Until review R10 the Phase 3 check exempted them as a "simulator-only loss". That rested on a misread record, and the exemption is gone: the keys are now judged like every other key, and they reach the page in every context.

## What the record said

- **Phase 1's simulator** (the plan's 1.6(iii), commit `fab3648`, iPad Pro 13-inch (M5) simulator, iOS 26.5): with the caret in a row 62 of 70 signatures arrived, ⌘⇧[ ⌘⇧] among the lost; with nothing focused 65 arrived, and the lost were ⌘Z, ⇧⌘Z, ⌃Enter, ⌘⇧3 and ⌘⇧4 — so ⌘⇧[ and ⌘⇧] ARRIVED with nothing focused.
- **Gate 1 on the folio** (the plan's 1.7, 2026-11-12, the release build of `266a09e`): "Every window-level shortcut was handled: … ⌘⇧[ ⌘⇧]." Gate 1 pressed the window keys with nothing focused. So on the pre-Phase-2 build the simulator and the folio agreed.
- **M3.0** (`docs/mobile/phase3/m3.0/`, Phase 2's tree): both arrived 0× in every context, nothing focused included. The loss appeared between the two builds; it was never shown to be the simulator's.

## The bisect (2026-11-26)

Debug simulator builds of each commit in a throwaway worktree, on the iPad Pro 13-inch (M5) simulator (`90246A0F-7BF0-4713-A9A5-B542E2FFD926`, iOS 26.5, headless), each on a throwaway demo-seeded store. Each ran Phase 1's record-only loop (`simkeys <udid> f12|f11 sleep:150 <combo>`, as `scripts/sim-shortcut-pass.py` did at `fab3648`) with that commit's own `scripts/simkeys.swift` and spike recorder, every combo twice per context; the raw records are in `cmd-shift-brackets/bisect-<commit>.json` and the table in `cmd-shift-brackets/bisect.txt`.

| build | ⌘⇧[ / ⌘⇧] in a row | ⌘⇧[ / ⌘⇧] with nothing focused | the controls |
|---|---|---|---|
| `266a09e` (gate 1's build) | 0× | arrive, key `[` / `]`, prevented | ⌘= lost in a row, ⌘Z lost blurred — Phase 1's record exactly |
| `3733e41` (`05659f9`'s parent) | 0× | arrive, prevented | as `266a09e` |
| `05659f9` (the iPadOS main menu, mobile 2.3) | 0× | **0×** | ⌘= now arrives in a row and ⌘Z blurred |
| `9863a84` (Phase 2 merged) | 0× | **0×** | as `05659f9` |

So `05659f9` took the keys, and in a row Phase 1 already lost them (to the system Format menu's alignment commands, which an editing first responder enables [I]).

## Which part of the configuration

A probe build of `166851a` (this branch before the fix; never committed) read its main-menu preferences from a launch variable, so one build could be launched with each configuration (`cmd-shift-brackets/preferences.txt`):

| main-menu configuration | with nothing focused | in a row |
|---|---|---|
| no `setBuildConfiguration` call | arrive natively, prevented | 0× |
| a configuration with no group removed | arrive natively, prevented | 0× |
| `textFormattingPreference = Removed` alone | **0×** | 0× |
| `newScenePreference = Removed` alone | arrive natively, prevented | 0× |
| `findingPreference = Removed` alone | arrive natively, prevented | 0× |
| `documentPreference = Removed` alone | arrive natively, prevented | 0× |

Removing the text-formatting group — which Phase 2 did on purpose (Format ▸ Bold / Bigger / Smaller ran WebKit's editing commands on the controlled editor, and took ⌘= ⌘− in a row) — is what makes iPadOS take ⌘⇧[ and ⌘⇧] everywhere. Nothing shows the taker: the built menu's key dump has no key command on `[` or `]` with ⌘⇧ (21 key commands at `166851a`), and the responder chain from the first responder (`WKContentView`, `WKScrollView`, the web view, tao's view and controller, the window, the scene, `UIApplication`, the app delegate) answers one key command between them, UIApplication's `_unlockPointerLockState:` on Escape. That UIKit keeps the removed group's alignment shortcuts (⌘{ / ⌘} on the Mac) where no menu shows them is inferred, not measured.

## The fix

The same probe build tried three remedies with all four groups removed, in a row, with nothing focused and in the template sheet (`cmd-shift-brackets/preferences.txt`, the `a-` rows):

- ⌘⇧[ / ⌘⇧] as two more SHOWN key commands in the View group: each arrives once, through the menu, in all three contexts — but the hold-⌘ list and the menu bar would list Back and Forward twice.
- The same two key commands HIDDEN (`UIMenuElementAttributes::Hidden`): the same arrival, once, through the menu, in all three contexts.
- A `UICommandAlternate` (⇧, or ⌘⇧) on Back and on Forward: the alternate fires, but UIKit hands `pfNativeCommand:` the parent command, so the page gets ⌘[ / ⌘] — not the matrix's ⌘⇧[ / ⌘⇧].

The build takes the second: `native_keys::MENU` holds two HIDDEN aliases, `back-shifted` and `forward-shifted` (`alias_of: Some("back")` / `Some("forward")`), which `platform/ios.rs` builds with the `Hidden` attribute. They arrive exactly as the nine ⌘ View commands do — one bridged keydown, `via: "menu"`, the matrix row's own key (`[` / `]` with ⌘⇧, which is what iOS delivered natively at `266a09e`) — and the hold-⌘ list still shows ten commands. Pinned by cargo (`native_keys::tests::the_shifted_brackets_are_hidden_aliases_of_back_and_forward`), by the menu check's collision rule (both present once, as View key commands), by the expect file's `via` (vitest derives it from `MENU_SIGS`) and by the keys groups, which now judge both keys in every context. The green Phase 3 check the parity doc cites measured both once, through the menu, in a row (prevented), with nothing focused (prevented) and in the sheet (not prevented, as App.tsx's sheet branch lets every ⇧ key through on the desktop page).

## What gate 3 must show

Ryan presses ⌘⇧[ and ⌘⇧] in a row, in the template sheet's body and with nothing focused (`docs/mobile/ipad-parity.md`, *What gate 3 must still show*): each must reach the page once, `via: "menu"`, and in a row or with nothing focused drill back / forward. Holding ⌘ must list Back and Forward ONCE each — that the `Hidden` attribute keeps an alias off the hold-⌘ list and the menu bar is not measurable in the simulator, whose screenshots never show the list.
