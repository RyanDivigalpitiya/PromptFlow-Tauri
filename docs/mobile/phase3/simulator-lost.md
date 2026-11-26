# ⌘⇧[ and ⌘⇧] — lost in the simulator only

The Phase 3 check sends every matrix signature in three contexts and requires each to reach the page exactly once (`scripts/sim-shortcut-pass.py`). Two never do in the iPad simulator, and both reached the page on Ryan's real iPad. They are a **simulator-only loss**: `docs/mobile/ipad-parity.expect.json` lists them under `simulatorLost`, so the check sends them, records what arrived and judges nothing about them, and they are never marked system-reserved. Their folio column reads "arrived at gate 1; re-check at gate 3".

| signature | desktop action | simulator 26.5 | folio |
|---|---|---|---|
| ⌘⇧[ (`window:⌘⇧BracketLeft`) | drill back (an alias of ⌘[) | arrives 0× in a row, in the template sheet and with nothing focused | arrived at gate 1; re-check at gate 3 |
| ⌘⇧] (`window:⌘⇧BracketRight`) | drill forward (an alias of ⌘]) | arrives 0× in a row, in the template sheet and with nothing focused | arrived at gate 1; re-check at gate 3 |

## The evidence

- **The simulator, M3.0** (`docs/mobile/phase3/m3.0/`, C1's build, Phase 2's tree): `keys:editor`, `keys:blurred` and `keys:sheet` each failed `⌘⇧BracketLeft` and `⌘⇧BracketRight` with "arrived 0× (want exactly once)" (`m3.0-judgement.txt`), and nothing in the built main menu's key dump binds either (`menu-keys.txt`: no key command on `[` or `]`). The system takes them before the app, blurred included. Phase 1's simulator pass (the plan's 1.6) lost them in a row too.
- **The folio, gate 1** (the hub dev plan `937b3cac-84d0-46ff-974a-0c73b74a9487/promptflow/promptflow-mobile-apps`, rev 56, *Where the work stands* ▸ 1.7, the gate 1 verdict of 2026-11-12, Ryan on the iPad Pro with the Magic Keyboard Folio, the release build from `266a09e`, `spike.jsonl` read back with `devicectl`): "Every window-level shortcut was handled: ⌘= ⌘− ⌘0, ⌘[ ⌘], ⌘E/⌘D, ⌘⇧E/⌘⇧D, ⌘Z/⇧⌘Z, ⌥⇧F, ⌘⇧[ ⌘⇧]." — with nothing focused, the only context gate 1 pressed them in.
- **The decision** (the lead, 2026-11-26, recorded in the plan's *Where the work stands* ▸ the outage note): a simulator-only loss — exempt from the simulator's keys gating with this evidence, never system-reserved, re-checked at gate 3 (§13.3 item 1 presses every window key in a row, in the sheet and blurred).

## What gate 3 must show

Ryan presses ⌘⇧[ and ⌘⇧] in a row, in the template sheet's body and with nothing focused. Each must reach the page once (`keydown` records with `via: "native"`). If one does not, it becomes a named divergence in `docs/mobile/ipad-parity.md` and the bridge question is reopened — it is not silently left exempt.
