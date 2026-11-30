# PromptFlow on the iPhone

The iPhone is the first PromptFlow device whose normal mode has no keyboard and which never has a menu bar. This page is Phase 13's account of the phone (design-p13 in the plan's phase specs); its first section, the route table, landed with step 13.1 (C5), and the rest — the page sizes, the sheets, the TopBar's fit, the portrait lock, the left drawer and the phone check — lands with C9.

## Every Mac route on a touch-only iPhone

Each key of Phase 3's parity matrix (`src/spike/matrix.ts`, 126 rows across the editing, selection, window, template-editor, menu and other layers) and each item of the Mac's menu bar (`build_menu` in `src-tauri/src/platform/desktop.rs`: PromptFlow, File, Edit, Window), and the route a finger has to it on the phone. Checked against both at C5 (design-p13 §4.1.8, D13.20); a row with no route says "none" and is in the list below it, not built. Phase 3's matrix stays the iPad's: a phone with a hardware keyboard is not a target.

| On the Mac | What it does | On the phone |
|---|---|---|
| ⌘[ / ⌘] (and ⌘⇧[ / ⌘⇧]) | Back / Forward | ‹ › in the TopBar; Back also by the swipe from the left edge (Phase 11) |
| ⌘E / ⌘D; ⌘↑ / ⌘↓ in a row | collapse / expand a node | its chevron, always visible on touch (Phase 11) |
| ⌘⇧E / ⌘⇧D | Collapse All / Expand All | none — decided, Q16 (per-node chevrons; drilling in) |
| ⌘= / ⌘− (and the keypad's ⌘+) | text size | the pinch (Phase 11, D11.11) |
| ⌘0 | Actual Text Size | none — decided, Q16 (the pinch back) |
| ⌥⇧F | the focus pane | the TopBar's focus button (the left drawer) |
| ⌘Z / ⇧⌘Z (the window's keys and Edit ▸ Undo / Redo) | undo / redo | the TopBar's Undo / Redo at every width (D13.3); the keyboard bar's; iOS's three-finger gestures |
| Enter (a bullet, a checkbox) | a new node | the soft keyboard's Return |
| ⌥Enter (any kind; a prompt's only new-node key) | a new node below, the text split at the caret | partly: the row's `+` (a new child) and Outdent; no split at the caret (in the list below) |
| ⇧Enter (a bullet, a checkbox) | a line break in the text | the keyboard bar's New line (C5) |
| ↑ / ↓ in a row | the previous / next row | a tap on that row |
| Tab / ⇧Tab, ⌥↑ / ⌥↓, ⌘Enter, ⌘1–⌘4 (⌘⇧1–⌘⇧4), ⌘B / ⌘I / ⌘U | indent, move, complete, kind, styles | the keyboard bar (Phase 12, D12.4); B / I / U also from the edit menu on a selection (12.4) |
| ⇧' ' \` ⇧9 [ ⇧[ over a selection (a row or the template body) | wrap the selection in a pair, or unwrap one | none known: the soft keyboard types the character, and whether it wraps a selection as the Mac's key does is unmeasured on a phone (in the list below) |
| Escape in a row | leave it (an empty one is pruned) | the keyboard bar's Dismiss |
| ⌘⇧F | pin to the focus pane | the row menu's Pin to Focus / Unpin from Focus, right after Select on every kind but a divider (C6; the iPad's in-app menu too); the empty pane says "Pin a node from its ⋯ menu to keep it here." |
| ⌘⇧N | a note | an existing note: a tap on it; a new one: the row menu's Add Note, offered while the note is empty (C6; the iPad's too) |
| ⌘⇧C | copy the row as markdown | the row menu's Copy Markdown (and Copy Raw) |
| ⌥⌫, ⌘⌫, ⌥⌦, ⌘⌦, ⌃D, ⌃H (a row and the template body) | word and line deletes | the soft keyboard's ⌫ (it repeats when held) |
| ⇧↑ / ⇧↓ | a node selection | long-press ▸ Select, then taps (Phase 12, 12.3) |
| on a selection: Tab / ⇧Tab, ⌘Enter, ⌘B, ⌘3 (fold), ⌘C, ⌫ / ⌦ | block actions | the selection bar: Indent, Outdent, Complete, Bold, Fold into a prompt, Copy, Delete (12.3) |
| on a selection: Escape, ↑ / ↓ | leave the selection | the selection bar's Done, or a tap outside it |
| on a selection: ⌘1–⌘3 (and ⌘⇧1–⌘⇧3) as a kind change, ⌥↑ / ⌥↓ | a block's kind; move a block | none on a block (the plan's 12.3 list); each row's own route stays (the keyboard bar's Kind, the glyph's drag) — in the list below |
| Escape during a glyph drag | cancel the reorder | release the row where it was picked up (put back, Phase 11), or a second finger |
| the Templates menu | open, edit, new | the TopBar's Templates |
| ⌘S, ⌘⇧S, ⌘Enter, ⌘⇧Enter in the template sheet | save and close | Save |
| Escape in the template sheet | close | Cancel and ✕ |
| ⌘Z / ⇧⌘Z in the template sheet | its own undo / redo | the keyboard bar's Undo / Redo (its `sheet` mode, Phase 12) |
| ⌥Enter in the template body; ⌃Enter in its name | a newline; on to the body | the soft keyboard's Return; a tap on the body |
| Tab / ⇧Tab in the template body | nest the touched list lines | typing or deleting the leading spaces (the model is leading spaces): slower, not lost |
| ⌘A / ⌘C / ⌘X / ⌘V (Edit ▸ Select All, Copy, Cut, Paste) | text editing | iOS's handles and edit menu (Phase 12, 12.4) |
| ⌘N, ⌘W, ⌘M, ⌘H, ⌥⌘H, ⌘Q, ⌃⌘F (File ▸ New Window, Close Window; Window ▸ Minimize, Full Screen; PromptFlow ▸ Hide, Hide Others, Quit) | windows and the app | iOS's own (an iPhone app has one window) |
| PromptFlow ▸ About, Services, Show All; Window ▸ Zoom (no keys) | the app's and the window's own | iOS's own |
| ⌘⌃⇧7, ⌘⌃⇧8 (DEV builds only) | seed a large tree; measure idle frames | none: developer tools, not routes |

**With no touch route on the phone, decided and not built** (Q16, read out at gate 5a): Collapse All, Expand All and Actual Text Size — the per-node chevrons, drilling in and the pinch cover the everyday need, and a View button would take from every phone's TopBar the room its drilled title needs; a prompt's ⌥Enter split at the caret; a block's kind change and a block's move from the selection bar; and a pair wrapped round a selection, whose soft-keyboard behaviour is unmeasured.
