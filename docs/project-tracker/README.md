# Project Tracker + Presentation Mode

The feature's own account: what it is, how it is built, and how it is checked. The plan of record is the fleet hub dev plan `937b3cac-84d0-46ff-974a-0c73b74a9487/promptflow/project-tracker-presentation-mode` (read it with `python3 ~/SPARC/.claude/skills/link-release-plan/hub.py dev-get <ref>`); its decisions are numbered D1–D20 there, and this document cites them by number.

## What it is

The window has three named panes: the **Focus Pane** (the left sidebar, unchanged), and the Main Pane split into the **Project Tracker** (top) and the **Outliner** (bottom). The tracker draws each project as a lane of stages and phase chevrons, derived from outline nodes the user promotes through a row's ⋯ menu. **Presentation Mode**, behind a Play button in the top bar, shows those lanes full-window. The desktop and the iPad get both; the iPhone gets no new UI and only carries the data safely.

## The mockup

`mockup/` holds the approved Claude Design canvas's source files, byte for byte (checked against the canvas on 2026-12-12): `pt.css` holds every size, colour and duration; `Main.dc.html` (the desktop three-pane layout), `Presentation.dc.html` (desktop Presentation Mode), `iPad.dc.html` (the iPad layout) and `States.dc.html` (chevrons, chips, labels, switches) hold the markup and the behaviour; `canvas.json` is the board layout. The canvas itself is https://claude.ai/artifact/2BERrTe4nkYYJmJefiYPWr. A mockup px value ÷ 14 is its em value in the app (D17).

## Sections still to be written as the phases land

- The data model: `tracker_role` on the node (D2), and the derivation's twin implementations (D3, D4).
- The outliner: the ⋯ menu entries (D7), the chips (D10), the automatic bold (D6).
- The pane: layout, per-window view state (D12), the divider, live data.
- Editing labels in the tracker (D13, D14).
- Presentation Mode (D11, D15, D16).
- The checks: the cargo and vitest suites, qa's *tracker* sections, and the simulator check.
