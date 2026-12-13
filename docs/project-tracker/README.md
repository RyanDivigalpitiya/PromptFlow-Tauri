# Project Tracker + Presentation Mode

The feature's own account: what it is, how it is built, and how it is checked. The plan of record is the fleet hub dev plan `937b3cac-84d0-46ff-974a-0c73b74a9487/promptflow/project-tracker-presentation-mode` (read it with `python3 ~/SPARC/.claude/skills/link-release-plan/hub.py dev-get <ref>`); its decisions are numbered D1–D20 there, and this document cites them by number.

## What it is

The window has three named panes: the **Focus Pane** (the left sidebar, unchanged), and the Main Pane split into the **Project Tracker** (top) and the **Outliner** (bottom). The tracker draws each project as a lane of stages and phase chevrons, derived from outline nodes the user promotes through a row's ⋯ menu. **Presentation Mode**, behind a Play button in the top bar, shows those lanes full-window. The desktop and the iPad get both; the iPhone gets no new UI and only carries the data safely.

## The mockup

`mockup/` holds the approved Claude Design canvas's source files, byte for byte (checked against the canvas on 2026-12-12): `pt.css` holds every size, colour and duration; `Main.dc.html` (the desktop three-pane layout), `Presentation.dc.html` (desktop Presentation Mode), `iPad.dc.html` (the iPad layout) and `States.dc.html` (chevrons, chips, labels, switches) hold the markup and the behaviour; `canvas.json` is the board layout. The canvas itself is https://claude.ai/artifact/2BERrTe4nkYYJmJefiYPWr. A mockup px value ÷ 14 is its em value in the app (D17).

## The data model

**The protocol (step 1.2).** A node carries one new field, `tracker_role` (`TrackerRole` in `crates/promptflow-core/src/model.rs`: `project`, `stage` or `notPhase`; there is no phase value, because a phase is derived from where a node sits, D2). On the sync wire it is `trackerRole` on `WireNode`, a STRUCTURE-group field beside `stage`: `take_structure` copies it, both `From` conversions carry it, the structure clock decides it, and `NodeRec::new` never sets it, so nothing inherits one. It is written only when set, so every node without a role encodes byte-identically to before, and it decodes leniently: absent, `null` and an unknown string (a newer peer's role, or `"phase"`) all read as no role and never fail the node (`TrackerRole::lenient`, which `NodeRec`'s own serde uses too); a direct decode of a `TrackerRole`, such as a command argument, stays strict. `FIELD_SET` is 6: its history row adds `trackerRole`, and `TRACKER_ROLE_HISTORY` beside it pins the three values, so a new role must bump it as a new key does. Pinned by `fixtures/wire_nodes.json` (+6 cases: each role encodes, `null` reads as absent, an unknown string and `"phase"` read as absent; every earlier case unchanged) and `fixtures/merge_vectors.json` (+8 vectors: a role set and typing both survive; a stale structure write never reverts a newer role; an older client's typing keeps the role, because its structure clock ties and the hub's group stands; clearing a role beats an older set; the role travels with its structure group against a concurrent reorder, in both orders; a client adopts the hub's role, on an exact tie too). With the field dropped from `take_structure`, six of the eight vectors fail. Three model tests and one wire test pin the raw strings, the lenient `NodeRec` decode, no inheritance and the field's place in the structure group (so an undo of a role change restamps the structure clock). SQLite, the store and the export do not carry the role yet: `persist.rs` reads every node back with none until the column lands (step 1.4).

**The sync caveat.** A hub below FIELD_SET 6 drops `trackerRole` on its way through, so the hub must be redeployed before any synced client sets a role; Seed and Join already refuse a hub whose `fieldSet` is below the app's. An older CLIENT drops the key when it pulls, so its next structural edit of that node (a move, a completion, a pin) pushes the structure group without it at a newer clock and wipes the role everywhere; its typing moves only the content clock and leaves the role alone.

## Sections still to be written as the phases land

- The data model, continued: the derivation's twin implementations (D3, D4), the SQLite column, the store mutation and the export.
- The outliner: the ⋯ menu entries (D7), the chips (D10), the automatic bold (D6).
- The pane: layout, per-window view state (D12), the divider, live data.
- Editing labels in the tracker (D13, D14).
- Presentation Mode (D11, D15, D16).
- The checks: the cargo and vitest suites, qa's *tracker* sections, and the simulator check.
