# CLAUDE.md

Guidance for AI agents working in this repo. (User-facing docs are in `README.md`.)

## What this is

PromptFlow-Tauri — the **Tauri v2 + React port** of the SwiftUI/SwiftData outliner archived at `~/Code/Archived/PromptFlow` (Workflowy-style infinite nesting + prompt drafting, dark "liquid glass"). A **Rust store** is the single source of truth; every window is a full peer synced by delta events — built for many nodes (verified smooth at ~11k) and many windows (4+ verified). Deliberately NOT ported: CloudKit/iCloud sync and the Apple-Intelligence "Improve prompt" action — do not reintroduce them. When porting further behavior, `~/Code/Archived/PromptFlow/CLAUDE.md` is the authoritative spec of the original's semantics; this file documents where this port matches it and where it deliberately diverges.

**iPad and iPhone are an iOS target of THIS app** (Ryan, 2026-11-11 — this replaces the old "the iPadOS target is deliberately NOT ported" rule, which was about the Swift app's own iPad target): one universal app built from this codebase with `tauri ios`, bundle ID `com.ryandiv.promptflow-mobile`, syncing through the hub below and never through iCloud. The Swift app's iPad target and its sync client are abandoned and archived with it. The plan of record is the fleet hub dev plan `937b3cac-84d0-46ff-974a-0c73b74a9487/promptflow/promptflow-mobile-apps` (read it with `python3 ~/SPARC/.claude/skills/link-release-plan/hub.py dev-get <ref>`); the work happens on branch `feat/mobile` and is merged into `dev` at the end of each phase once the desktop suites pass.

## Build / run / verify (CLI — no IDE needed)

```sh
npm install                  # once
scripts/dev.sh [store.sqlite]  # tauri dev against an ISOLATED store (default /tmp/promptflow-tauri-dev.sqlite)
scripts/build.sh             # release bundle -> src-tauri/target/release/bundle/macos/PromptFlow.app
scripts/verify.sh            # launch smoke test of the release build (throwaway store, polls for a window)
npm test                     # vitest: 16 suites / 189 tests (resolveKey, wrap, bold, runs, caret, mdLines, deleteRange, projectDrop, projectSelectionHead, rowBands, kindMorph, currentTask, textHistory, focusOrder, dataNotices, conflicts)
cd src-tauri && cargo test   # 204 tests (store mutations/undo, block bold + nested prompt merge, apply_template, archive round-trip + collect, the export/import template round trip + its restore rules, the templates table + its one-time seed + both menus' contents, template saves through the template outbox, stages + the stage-column migration, the sync phases + Seed / Join / Leave + their gates, the keychain names and launch identity, the panel's JSON shapes, the conflicts list + its edit marks, the pacer and the flush, the device report, the loop's own "go again") + 53 sync e2e against the real hub binary; it also builds examples/sync_playground.rs
cargo test --workspace       # from the repo root: promptflow-core (37 — the JSON fixtures, the merge, the template rules, FIELD_SET, the device report) + the hub (21 unit + 84 scenarios + 6 against the built binary)
scripts/sync-playground.sh check   # the Phase 5 check, unattended: a local hub, two playground stores, a scripted conflict (see Sync)
npx tsc --noEmit             # typecheck (strict; noUnusedLocals/Parameters)
npm run dev & node scripts/qa.mjs [outDir]   # headless visual QA in WebKit (see below)
```

- **Env vars**, and where each is read: `PROMPTFLOW_STORE` overrides the SQLite path (absolute used as-is; bare leaf joins app-data dir; default `app_data_dir()/promptflow.sqlite` = `~/Library/Application Support/com.ryandiv.promptflow-tauri/`) — `src-tauri/src/lib.rs`, at launch (the store path, and whether `keychain::launch_identity` sees a non-default store). `PROMPTFLOW_NO_SEED=1` skips the welcome seed on an empty store (which only a never-configured desktop store gets anyway — see *Sync ▸ Seed and Join*) — `lib.rs`, at launch. `PROMPTFLOW_KEYCHAIN_NS` names a non-production store's keychain namespace — `lib.rs`, at launch. `PROMPTFLOW_ALLOW_REMOTE_SYNC=1` lets a debug build or a `PROMPTFLOW_STORE` run reach a hub that is not on this Mac (see *Sync ▸ Secrets*) — `src-tauri/src/sync.rs`, `keychain::check_url`, at every check (the Settings save, the Seed / Join preflights, each cycle's start). `PROMPTFLOW_SYNC_POLL_SECS` (5..=600) overrides the sync loop's idle poll (see *Sync ▸ The triggers*) — `sync.rs`, `spawn_with`, once when the loop starts. The iOS launch switches are under *The iOS target* below (all `lib.rs`, at launch). **Never point a dev run at the real store** — `scripts/dev.sh` isolates by default.
- **⚠ A RELEASE bundle launched here is NOT isolated from Ryan's installed app — `PROMPTFLOW_STORE` isolates only the SQLite file.** The bundle carries the same identifier (`com.ryandiv.promptflow-tauri`) as `/Applications/PromptFlow.app`, so both use `~/Library/WebKit/com.ryandiv.promptflow-tauri/` and its LocalStorage, where the device-local state lives. A launch against a throwaway store writes its view state over his: any view-state change writes `pf.win.main` / `pf.lastWindowState` there, and a build from before the focus pane's order became node data (Ryan's installed app, until it is replaced) also runs a `reconcile()` that prunes and re-persists his real `pf.focusOrder` — which, until his store has migrated, exists nowhere else. (Current builds only READ that key, once, for the migration.) So `scripts/verify.sh` (and the by-hand release launch the glass entry below describes) must not be run on Ryan's Mac until the bundle can launch under a different identifier. `scripts/dev.sh` is safe: its unbundled debug binary keeps its WebKit data in `~/Library/WebKit/promptflow-tauri/`. Found 2026-11-11, before any harm.
- **The iOS target** (iPad + iPhone, bundle `com.ryandiv.promptflow-mobile`; see the mobile plan named at the top). Build for the simulator with `npx tauri ios build --debug --target aarch64-sim` (→ `src-tauri/gen/apple/build/arm64-sim/PromptFlow.app`), then `xcrun simctl install <udid> <app>` and `xcrun simctl launch <udid> com.ryandiv.promptflow-mobile`; env vars reach the app as `SIMCTL_CHILD_<NAME>`. Address simulators by UDID: several share a name across runtimes. A device build is `npx tauri ios build --target aarch64 --export-method debugging` with automatic signing (team `8CFYV5CWDL`), installed with `xcrun devicectl device install app`. What makes it run: `tauri.ios.conf.json` merge-patches the identifier, team and a plain window over `tauri.conf.json`; Info.plist keys go in `gen/apple/project.yml`, because `tauri ios build` regenerates the plist from it; the `UIApplicationSceneManifest` there is what puts `tao` on the scene lifecycle. Desktop-only native code is `cfg(desktop)` (`desktop_setup()` holds the menu bar, the auto-archive sweep and the sync loop), and the page learns it is on mobile from `<html data-platform="mobile">`, stamped at document start by the mobile-only `pf-platform` plugin; ask `src/lib/platform.ts`, never the user agent, which on an iPad claims to be a Mac. A mobile store starts EMPTY: no welcome outline is ever written there (it only ever joins — `store::welcome_seed_allowed`), so a simulator run that needs rows uses `PROMPTFLOW_DEMO_SEED=1`. **The WKWebView must be made first responder on load** (`ios_keyboard_focus`): without it iPadOS sends hardware keys nowhere until the first touch. Launch switches: `PROMPTFLOW_DEMO_SEED=1` (the ~11k tree, once per store), and the Phase 1 spike harness in `src/spike/` with `PROMPTFLOW_SPIKE=1|0`, `PROMPTFLOW_SPIKE_BENCH=1` and `PROMPTFLOW_SPIKE_FOCUS=1`, which logs to `spike.jsonl` beside the store. **Driving the simulator headlessly:** `scripts/simkeys.swift <udid> cmd+shift+f text:hello tap:0.6,0.5 …` types as a hardware keyboard and taps as a finger through SimulatorKit's own HID client (private API, Xcode 26.6; no focus stolen, no Accessibility permission; the touch envelope follows facebook/idb's `Indigo.h`), and `scripts/sim-shortcut-pass.py <udid>` runs the whole shortcut matrix with it — on a store launched with `PROMPTFLOW_DEMO_SEED=1`, since a mobile store starts empty and the harness's F12 needs a plain leaf row to focus (the script stops, saying so, when F12 found none). CGEvent clicks and AppleScript keystrokes do not reach a simulator app.
- **⌘⌃⇧7** in-app (dev hook in `App.tsx`) seeds `seed_demo(40, 25, 10)` ≈ 11k nodes for
  perf work. The flatten logs `flatten: N rows in Xms` to the dev terminal when it
  exceeds 8ms — treat any such log as a regression signal.
- **Frontend diagnostics reach the dev terminal**: the `error`/`unhandledrejection`
  window listeners (in `main.tsx`) and `dbg()` (in `controller.ts`) invoke the `log_msg`
  command, printed as `[js:<window label>] …`. A webview has no visible console — grep
  the tauri dev log.
- **UI driving** (`scripts/*.swift`, CGEvent-based): `clickwin.swift dx dy`,
  `dragwin.swift x1 y1 x2 y2 [steps]`, `scroll.swift dx dy delta reps`, `shot.sh out.png
  [needle]` (window screenshot), `winids.swift [needle]` (all windows + origins). All
  match windows by owner name, defaulting to `promptflow-tauri` — clickwin/dragwin/scroll
  override via env `PF_NEEDLE`; shot.sh and winids.swift take the needle as an argument
  instead. **The user's REAL SwiftUI PromptFlow app is often running with owner
  "PromptFlow"; never loosen the needle** or you will click into their daily driver.
  `PF_SHIFT=1` shift-clicks. The needle only matches the DEV binary: a release/installed
  bundle's window owner is "PromptFlow" (productName), indistinguishable from the SwiftUI
  app — that's why `verify.sh` matches by its child PID instead, and why release builds
  can't be driven with these scripts. **GOTCHA: synthetic modifier events can LATCH the HID shift
  state** (every later click acts shift-modified, keystrokes misroute) — if interactions
  go weird, run `scripts/clearmods.swift` and re-check `CGEventSource.flagsState`.
  A CGEvent hover/click also only lands while the dev window is FRONTMOST (AppKit routes
  mouse-moved to the key window) — so it steals the user's focus, and a hover that
  silently no-ops reads as a broken feature. Prefer the harness below.
- **Headless visual QA** (`scripts/qa.mjs`, Playwright WebKit = the WKWebView's engine):
  boots the Vite dev server with a STUBBED `window.__TAURI_INTERNALS__` (invoke answers
  `snapshot` from a fixture tree; mutations are recorded, never applied — the ONE
  exception is `toggle_completed`, which flips the local copy and broadcasts a real
  `store://delta` synchronously inside the invoke, as the Rust command does, because a
  completion ANIMATION has nothing to show unless the second state actually arrives
  through the mirror; `window.__PF_QA_DELTA(ops)` is that same escape hatch for a SECTION
  to drive — it lands ops on the tree and broadcasts them as if a peer window had, which
  is the only way to stage a live update the harness can't otherwise perform, and nothing
  in the app calls it), so the
  components, stylesheet and layout constants under test are the shipping ones. Asserts
  geometry + per-frame transition values, writes PNGs, reaches `:hover`/`:focus`, real
  keys and real mouse drags (it is how the multi-select sweep is covered), touches no
  window. Sections that need their own tree open a SECOND page with its own fixture
  (the completion, parent-glyph, focus-pane, prompt-fold, stage-selector and focus-dock sections each do) — the sweep
  tests anchor on "the last row" and on the
  empty background under the list, so growing the main fixture breaks them. Where a check
  can only see the INVOKE a gesture fires (⌘B / ⌘3 over a block), that is what it asserts,
  read back from the stub's `window.__PF_QA_CALLS` — the store semantics behind it are
  `cargo test`'s job, and the two halves meet at the command name + args. When the RESULT
  is what's in question, the section stages it through `__PF_QA_DELTA` with the literal a
  `cargo test` pins over the same tree (the prompt fold does this) — the two suites then
  meet at that string, and the rendering half gets checked in the engine that has to hold
  it: a fold's indent is LEADING WHITESPACE, which lives or dies on `white-space:
  pre-wrap`, and no Rust test can see that. Deterministic
  filmstrips come from clicking, then pausing `document.getAnimations()` and scrubbing
  `currentTime`; screenshotting in real time perturbs the timing it is sampling.
  Playwright resolves from the npx cache, NOT a project
  dependency (`npx playwright install webkit` once). Does NOT cover anything Rust-side
  (menus, store, deltas) or WebKit-in-Cocoa (macOS text substitution — see the RowEditor
  entry; `isControlledByAutomation()` disables it).

## Architecture (store → delta → mirror; keep this shape)

```
window "main" ── React + zustand mirror ──┐            ┌── window "w1" (⌘N peer) …
        invoke (commands) │  ▲ "store://delta" events  │
┌─────────────────────────▼──┴─────────────────────────▼───┐
│ Rust store (src-tauri/src/store.rs) — single source of   │
│ truth: in-memory tree + SQLite (WAL) + global undo       │
└──────────────────────────────────────────────────────────┘
```

- **Rust store** (`store.rs`): tree = `HashMap<Uuid, NodeRec>` + sibling index
  `HashMap<Option<Uuid>, Vec<Uuid>>` sorted by `(position, uuid-bytes)` — the same
  deterministic order the frontend mirrors. Gapped positions (`GAP = 1024`, midpoint
  insert, renumber only on gap exhaustion). Every mutation is one transaction:
  `begin() → edit()/insert_new()/delete_subtree() → commit()` — commit diffs
  before/after images, persists via ONE SQLite transaction (`persist::apply`), pushes an
  undo entry, clears redo, bumps `rev` by exactly 1, and yields the broadcast delta.
  **All writes go through `put()`/`drop_node()`** so the sibling index can never drift;
  never mutate `nodes` directly.
- **Undo** is global (one history for all windows, like the original's single
  `NSUndoManager`): state-image entries (`before`/`after` per touched node), cap 500,
  text/note coalescing 2000ms via `CoalesceKey::Text/Note` so a typing burst is one ⌘Z.
  ⌘Z/⇧⌘Z are CUSTOM menu items (`pf-undo`/`pf-redo`) routed to the store — NOT the
  predefined roles (those would trigger the textarea's native undo). **Non-undoable by
  design** (each calls `clear_history()`): the first-launch seed, `replace_all` (import),
  `delete_archived` (Clear Completed + auto-archive) — mirrors the SwiftUI app's
  detached-undo rules; don't "fix" them into undo.
- **Delta protocol**: every mutation broadcasts `store://delta` to EVERY window (caller
  included) — `{rev, origin, ops: [{type:"upsert",node}|{type:"delete",id}], canUndo,
  canRedo}`. `origin` = the mutating window's label (or `undo`/`redo`/`auto-archive`).
  Empty-ops deltas are never emitted. Per-gesture hints that must NOT sync (focus target,
  parents to expand) return only to the caller as `MutationOut {newNode, expand, moved}` —
  collapse is per-window, so an `expand` hint applied globally would be a bug.
- **Mirror** (`src/state/mirror.ts`): module-level Maps + two-grain React subscriptions —
  per-node (`subscribeNode`; a text keystroke re-renders exactly one row) and a structure
  version (`subscribeStructure`; the flatten recomputes only on shape changes). An upsert
  is "structural" when it inserts, reparents/repositions, or flips `isCompleted` (hide-
  completed visibility + parent wedges) or `isHighlighted` (the ancestor-breadcrumb walk);
  deletes always are. Parent ids are bumped too (chevron/ring). **Rev-gap ⇒ full snapshot
  resync** (`delta.rev !== rev+1 → reload()`); stale echoes (`rev <= current`) are
  dropped. A window can never silently drift — preserve that invariant.
- **Per-window view state** (`src/state/windowState.ts` — the original's `CollapseState`/`NavigationModel`/`OutlineFocus` split): collapsed set, drill + back/forward, focus (id/field/caretIntent/focusEpoch), fontSize, hideCompleted, keepVisible grace set, focusPaneExpanded. Only the subset `{collapsed, hideCompleted, fontSize, drill, focusPaneExpanded, focusStagesHidden}` persists (250ms debounce) to localStorage `pf.win.<label>` — focus, back/forward history, and keepVisible are session-only, and a new field does NOT persist unless added to `PersistedShape`. The same payload also writes `pf.lastWindowState`, the DEVICE seed a fresh ⌘N window inherits. Other device-local keys: `pf.appearance` (settings), `pf.focusOrder` (the focus-pane order BEFORE it became node data — now read once at launch for the store's one-time migration and never written again), `pf.focusDockSwitcher` (the hidden dock switcher's override — see DOCKING). The backend `settings` table is not the webview's to write: a window's `set_setting` takes only `autoArchive` — backend-stored because the sweep runs in Rust at launch with no frontend involvement (deferred ~4s so windows load first; they then receive its `auto-archive` delta) — and the spike harness's `spike*` flags (`commands::settable_from_webview`); every `sync.*` key and one-time flag belongs to the store, which caches the sync ones.
- **Focus pane** (`FocusPane.tsx` + `focusPane.ts`): the ⌘⇧F highlight SET lives on the
  nodes (shared store, synced by delta), and so does the pane's ORDER — see the order entry below.
  **A row is `title ▸ CURRENT TASK`, not a breadcrumb** — the ancestor chain said where a
  pinned node LIVES, which the outline already shows. The task (`lib/currentTask.ts`,
  pinned by `currentTask.test.ts`) is the first OPEN thing under the node that can BE one:
  descend the child lists taking the first child that is open work, and stop where nothing
  open is left below. So `Example > Parent 1 > Child 1` reads as `Child 1`, NOT as its
  first CHILD `Parent 1` — a parent is a container for work, not the work. A completed node
  is skipped WHOLESALE and never descended into (ticking one means its subtree is done), so
  the one case that stops on a non-leaf is a node whose children are ALL done while it is
  not: nothing is left under it, so it IS what remains. **Two kinds can never be the task,
  and the difference between them is the whole reason this BACKTRACKS**: a `line` is
  skipped outright (it renders no text and parents nothing, exactly as every caret path
  steps over one), but a `promptDraft` is stepped over and still DESCENDED INTO — a draft
  is something you write, not something you do, yet real work parented under one must not
  go invisible. A prompt with nothing open under it therefore can't stand as the answer,
  and the walk falls back out of it to the next sibling. No such descendant ⇒ no
  `.focus-task` ELEMENT at all (not an empty one), and the row is just its accent title —
  repeating the pinned node as its own task would say nothing. The whole row (disc,
  title, task line) reveals the TASK, falling back to the pinned node when there is none.
  **A pinned node with a NOTE gets a middle line between title and task** (`.focus-note`, dim at the outline's own 0.82em note size, one ellipsized line): the note's first NON-BLANK line, trimmed, so a note opening on an empty line still says something; a blank or whitespace-only note renders no element, exactly like a missing task. It reads `rec.note` off the row's own `useNodeRec`, so a note edit from any window repaints it with no extra subscription — a note change is never structural.
  **A pinned row ends in its STAGE selector** (`StageBar` in `FocusPane.tsx`; CSS `.focus-stages` / `.focus-stage-track` / `.focus-stage-thumb`; clock `--stage-anim-*`, 240ms ease-out): Planning ▸ Building ▸ Testing ▸ Deploying. **A segment is a SLOT, not a stage** (`STAGE_SLOTS` in `types.ts`): the second holds TWO stages, `building` (its default, what an unlit segment reads and a click lands on) and `executing`, and clicking the LIT segment steps to the slot's next stage — Building ⇄ Executing. They are two `Stage` values rather than a label preference so the choice belongs to the node like the stage does (synced, one undo step, exported). **The choice OUTLIVES the slot**: `NodeRec.prefers_executing` remembers which of the two the node last HELD, so an unlit second segment reads that choice and a click on it lands there (`slotRest` in `types.ts`) — Executing → Testing → back reads Executing; only choosing Building again forgets it. The STORE keeps it, not the UI: `set_stage` reads it off whichever end of the move sits in that slot, the new stage winning, in the same commit (so one ⌘Z restores both), and a move between two stages outside the slot leaves it alone. Reading the OUTGOING end is what keeps the choice of a node stored at Executing before the field existed — the first move out records it — so that needed no migration either. It is a structure-group field beside `stage` everywhere `stage` is (SQLite column, wire key `prefersExecuting`, export key), written only when true, never inherited, and the frontend never writes it. The flip moves nothing: same slot index, same transform, and every cell is one `minmax(0, 1fr)` column whatever its label, so the fill cannot change width (qa.mjs pins the boxes to 0.01px, and fails when the columns are `auto`). Buttons are keyed by SLOT, never by the label showing, so a flip doesn't remount one; `.current.cycles` gives the lit segment a pointer only where clicking it does something. Nodes set to `executing` before Building existed still read Executing — no migration. The stage lives ON THE NODE — `NodeRec.stage`, the `Stage` enum in promptflow-core, a SQLite column, a wire field and an export key — so a node keeps its stage while un-pinned and re-pinning shows it — unlike its pane PLACE (`focus_position`), which an un-pin clears. Every new node starts at `planning` and nothing inherits one (unlike the kind on an Enter split). It is a STRUCTURE-clock field beside `is_highlighted`, is never written when it is the default (so the wire and the export stay byte-identical for unstaged nodes), and decodes LENIENTLY — an unknown string reads as `planning` rather than failing the whole node. The mutation is `set_stage` (one undo step, a no-op when unchanged), and it is NOT structural in the mirror: the row's own `useNodeRec` repaints it. The lit fill is ONE element translated by multiples of its OWN size (`--stage-x`/`--stage-y` × 100%), so it needs no measuring at any width; the track's rounded `overflow: hidden` clip is what rounds its corners at the ends and squares them in between, and the buttons are `position: relative` or the positioned fill would paint over their labels. Driven by the VALUE, so a click, ⌘Z and a peer window all slide, while a mount (pane opening, a node being pinned) paints in place — and a click moves NOTHING until the delta comes back. Its mousedown `preventDefault`s so an outline editor keeps its caret. Widths are container queries on the outer `.focus-stages` (a query cannot restyle its own container, hence the inner track): ≥ 24em one row as in the mockup; < 24em a 2×2 grid with the full words, because the sidebar's DEFAULT 280px leaves the bar ~17em and four equal cells need 23.7em, or 17.6em even abbreviated; < 12em abbreviated; only the 180px dock floor ellipsizes. A width change re-shapes the grid under the fill, which is a computed-transform change, so `.resizing`/`.no-anim` on the shell turn the thumb's transition off: `.resizing` is load-bearing (measured — a drag slides the fill without it), `.no-anim` is insurance (this WebKit starts no transition across the dock-switch commit). The handle and disc sit in `.focus-lead`, a box exactly one TITLE line tall (`--focus-title-lh`, shared with the title's own `line-height`), so they centre on the name rather than on the whole row, which the bar made tall. qa.mjs section 10 pins all of it. **Clicking a row's numbered disc shows or hides THAT row's stage bar** (the disc used to reveal the task, which the text beside it still does). It is per WINDOW and persisted, like `collapsed` — `focusStagesHidden` in `windowState`/`PersistedShape`, kept across an un-pin so a re-pin looks the way it was left, pruned only on delete — because how much of a row a window shows is view state, not a fact about the node, so it is deliberately NOT on the node beside `stage`. The bar closes in `.focus-stages-drawer`, the grid-rows `0fr↔1fr` trick on `--focus-pane-anim-*` (a distance closing — the row, and the top-dock pane under it — so the pane's ease-in-out, not the fill's ease-out). The bar's top margin must stay INSIDE the `overflow: hidden` clip (a BFC, so it can't escape): on the drawer it sits outside the 0fr track and a hidden bar leaves its gap behind. The bar stays mounted while hidden (a mount has no from-value, so a row that arrives hidden paints shut rather than closing), goes `inert` the instant it hides, and the disc's mousedown `preventDefault`s so an outline caret survives the click. qa.mjs pins each of those, and each check was seen to fail with its clause removed.
  `useCurrentTask` subscribes to the walk's `visited` — precisely the records it READ, the
  ones it rejected as much as the ones it descended into, since a rejection is a decision
  (siblings PAST the answer are deliberately absent: nothing they do matters while the
  winner stands, and if it stops standing that is a change to a record already in the set).
  It has to be that and not the structure version, because the result turns on their `kind`
  and `isCompleted` and the display on the task's TEXT, and of those only `isCompleted` is
  structural — a `kind` flip deliberately isn't (the flatten is unchanged), so converting
  the task to a prompt is a repaint the structure subscription can't see at all.
  Two subscription grains, both load-bearing: (1) each `FocusRow` subscribes to ITS node
  via `subscribeNode` (`useNodeRec`) so a title tracks a live text
  edit — a highlight flip is structural but a keystroke is NOT, so the pane's own
  structure subscription alone left mirrored titles stale (shipped bug, fixed); (2) the members are derived from the mirror on the STRUCTURE version (`focusMembers()`), which a pin, an un-pin and a `focusPosition` change all bump.
  **The pane's order is node data** (since the mobile plan's Phase 4; it used to be the per-device LocalStorage list `pf.focusOrder`, which another device could never see): `NodeRec.focus_position`, a gapped sort key on each PINNED node, on the STRUCTURE clock beside the pin itself, so it syncs, undoes and exports like `stage`. The comparator is `focus_order` in promptflow-core and its exact twin `lib/focusOrder.ts` (pinned by `focusOrder.test.ts`; change both or neither): by position, then a pinned node WITHOUT one (an older peer's pin) after every positioned one by `createdAt` (immutable and synced — any clock would reshuffle the pane on a keystroke or a stage click), then the id. The store owns every write. A pin goes one GAP after the last positioned member; every un-pin (⌘⇧F off, completing by either path) clears the place in the same edit; `move_focus(node, after)` is one commit and one ⌘Z, and stamps as FEW nodes as it can, because every node it stamps re-sends its whole structure group and would revert another device's concurrent completion, stage click or move of that node: normally only the moved one (the midpoint of its new neighbours, or a GAP past an end); below an unpositioned pin, just the unpositioned run down to the drop; for a tie or a worn gap, only the smallest window around the drop that has room. Never the whole pane (an earlier draft renumbered every member and was caught doing exactly that revert; `a_pane_reorder_never_reverts_a_concurrent_completion_of_another_pin` pins it). The frontend never writes the order. `mirror.ts` treats a `focusPosition` change as STRUCTURAL; without that a reorder from another window or device would never repaint the pane, because it changes no flatten. **The one-time migration:** before its first render, every window hands its old `pf.focusOrder` (read-only, UUIDs only; a present-but-unreadable key skips the migration rather than recording it done) to `migrate_focus_order`, which runs once per STORE (a settings flag written in the same transaction), positions only the pins that have none (the old list's order first, then the rest), and moves NO clock and queues nothing: the positions ride each node's existing clock, so on a synced store they lose ties to the hub's copy and the device converges, while the planned path (migrate, then Seed an empty hub) carries them whole. No undo step can reach it. The handle drag paints a
  `.focus-drop-marker` at the nearest row gap (content-space y = `edge − paneTop +
  scrollTop`) and commits `move_focus(dragged, after)` on release, re-resolving from the CURRENT members by id — the order can change mid-drag (a reorder or a pin from another window or device), and a mousedown-time index would move a row the user never touched. ⌥⇧F opens/closes it as a
  DRAWER: `.focus-pane-shell` animates `grid-template-rows: 0fr↔1fr` (the CSS-only
  auto-height trick — interpolates in WebKit, no JS height measuring), with a `min-height:0;
  overflow:hidden` clip and the pane's 40% cap + internal scroll moved onto the shell.
  The pane stays MOUNTED while collapsed (an unmount would snap it shut, and the close
  animation needs the rows on screen) — `.open` is the only thing that toggles. Its own
  clock, `--focus-pane-anim-dur`/`-ease` (a plain ease-in-out), NOT the outline drawer's
  `--collapse-anim-*` (which gets dialled past 500ms to debug). The height animation is
  main-thread, but the pane is a few rows and the outline below only recomputes its virtual
  RANGE (rows stay absolutely positioned), so it holds. The numbered disc is `1.84em` = an
  ODD 17px at base font, so its centre is a pixel, not a seam.
  **The desktop app ships SIDEBAR-ONLY: the dock switcher is hidden, not deleted** (`FOCUS_DOCK_SWITCHER` in `windowState.ts`). The TopBar's focus button is the left-sidebar glyph (`DockGlyph`, where ★ used to be) and only shows/hides the pane; `focusPaneLayout` is forced to `sidebar` at launch whatever a window persisted, because a window left in the top dock would otherwise be stranded there with no way out, and `toggleFocusPaneLayout` no-ops. Everything below about the TOP dock is kept working on purpose — it is the reference for the iPadOS port — and the device-local key `pf.focusDockSwitcher` = `"1"` (read once at launch) brings back the old ★ + switcher pair. qa.mjs sets that key on the two pages that walk both docks (sections 7 and 10) and leaves it off in section 11, which pins the shipping default. Don't strip the top-dock code or its checks as dead without asking Ryan.
  DOCKING (`focusPaneLayout`, the TopBar switcher — hidden, see above): the pane + outline share the
  `.app-body` GRID, whose `grid-template-areas` restacks — `top` stacks them (strip above
  outline), `sidebar` puts them side by side (focus left, outline pushed right). Both stay
  mounted across a switch, so the outline never remounts. In `sidebar` the shell animates
  WIDTH (a known px from `--focus-sidebar-width`, so a plain `width` transition, NOT the
  grid-rows trick — that's for auto/content sizing) between 0 and the resizable width; the
  clipped pane holds that fixed width so it doesn't reflow as the drawer slides. A dock
  switch changes the shell's size discontinuously, so a `useLayoutEffect` pins `.no-anim`
  for one frame (before paint) so the reshape doesn't animate as a morph. The right-edge
  `.focus-resize-handle` (sidebar+open only) drags the width straight onto the shell's
  var with `.resizing` suppressing the transition for a 1:1 grab, committing to
  `setFocusSidebarWidth` (clamped [180,640], persisted per window) on release. The `.resizing`
  transition-off uses `!important` — the sidebar layout rule outweighs a bare 2-class
  selector, so a plain `transition:none` lost to it and the width lagged the pointer.
  In `top`, the SAME grip sits on the BOTTOM edge and drags the strip HEIGHT
  (`focusTopHeight`): "auto" is content-fit via the grid trick (bottom edge tracks the last
  pinned row, grows with pins); dragging within ~12px of that last-row bottom SNAPS back to
  "auto" (`.snapping` lights the grip), otherwise it commits a fixed px (`.fixed-top`, a
  height drawer like the sidebar's width). Layout, width, and height live in
  `windowState`/`PersistedShape` alongside `focusPaneExpanded`.
  The top cap is `max-height: 60vh`, NOT `60%` (shipped bug, fixed): a `%` max-height
  resolves against the shell's grid AREA — the `.app-body` `auto` focus track, i.e. the
  shell's own content — so `60%` computed 0.6×content and capped the pane BELOW its content
  (auto looked "very small", fixed rendered at 0.6×its px). `vh` resolves against the
  definite viewport. The JS drag clamps to `FOCUS_TOP_MAX_FRACTION`×app-body height.
- **One live editor** (`RowEditor.tsx`): unfocused rows are static spans; ONLY the
  focused row becomes a CONTROLLED contenteditable div (the MAIN row's textarea died with
  the rich-text upgrade — bold/italic/underline must render while editing; the NOTE field
  is still a plain `<textarea>`). Invariants:
  (1) the editor's children are IMPERATIVE (`buildRunDom`) and the two branches carry
  distinct React keys ("editor"/"static") — without them React appends the static
  span beside the leftover editor spans (shipped bug, fixed); (2) every input is serialized (`serializeEditor`: text nodes + `<br>`=\n) then re-rendered from the model with the caret restored (`selectionOffsets`/`setSelectionOffsets`). WHICH `<br>`s count is ONE rule — `zeroWidthBrs` in `caret.ts`, read by the serializer and by BOTH offset mappers, which must agree or the caret lands off by the newlines they don't. A `<br>` is zero-width when it is our sentinel (`data-pf-sentinel`, appended by `buildRunDom` when the text ends in \n) or when it is the LAST content-bearing node and the text before it already ends in \n (or is empty). Both stand in for the same missing line box: WebKit gives a trailing \n no line of its own (measured — `<span>a\n</span>` is 18px tall, `<span>a\n</span><br>` is 36), so it inserts its OWN placeholder the instant an edit empties the last line, and the raw DOM our handler sees is `<span>alpha\n<br></span>`. Counting that as a newline appended a phantom empty line to the MODEL on every delete-the-last-line — by backspace, forward-delete or selection, in any kind, and it then persisted to the store (shipped bug, fixed; `caret.test.ts` records the measured shapes). Deliberately narrow: a `<br>` carrying a newline of its OWN — text DROPPED into the editor, the one insertion path not intercepted — still serializes as \n, which is why the rule is not "every trailing `<br>`". The empty-text case is the same placeholder in an emptied editor, and skipping it is what keeps a just-emptied node reading as empty so Backspace still deletes it. `StaticText` renders the sentinel too: without it a row whose text ends in \n was a full line SHORTER unfocused than focused (measured 21.6px), so deleting the last line and clicking away snapped the row up and clicking back in grew it again — the original has no static/live split at all (one NSTextView per row, whose extra line fragment always draws that line), so parity IS the port. `node-note-static` does the same against the `.grow-wrap::after` mirror, which already gives the focused note textarea that line (17.7px); (3) ⌘B/I/U ALWAYS
  preventDefault (the browser's own rich-text engine must never touch the DOM), and
  paste/copy/cut are intercepted (plain text in, RAW text out; ⇧⌘C = markdown);
  (4) style refs seed in a LAYOUT effect declared before the run-DOM builder (a
  passive effect painted one frame unstyled); (5) IME: onKeyDown bails while
  composing (Enter commits the candidate, never splits); (6) macOS TEXT
  SUBSTITUTION (System Settings ▸ Keyboard ▸ Text Replacements, "->" ⇒ "→") needs
  TWO things, neither obvious. FIRST, `spellcheck` must NOT be false on either
  editing surface: in WebKit that attribute is a HARD GATE —
  `Editor::markAllMisspellingsAndBadGrammarInRanges` early-returns on
  `!isSpellCheckingEnabledFor()` BEFORE resolving which check types to run, so
  "false" kills substitution along with the squiggles (shipped bug, fixed). It costs
  no red underlines: continuous spell checking is a SEPARATE bit, read from the app's
  `WebContinuousSpellCheckingEnabled` default with a bare `boolForKey:` (absent ⇒ NO),
  and nothing sets it. SECOND, the run-DOM rebuild must be SKIPPED when it would
  change nothing (`domMatchesRuns` in `runs.ts`): on Cocoa `TypingCommand` dispatches
  `input` SYNCHRONOUSLY and runs `markMisspellingsAfterTyping` AFTER it, so a
  `replaceChildren` in our handler hands the substitution pass a DETACHED subtree and
  it silently does nothing — fixing only the attribute changes nothing observable.
  Same reason the caret restore is skipped when the selection is already correct: a
  redundant `removeAllRanges`/`addRange` fires `selectionchange` and unseats the
  pass. `domMatchesRuns` is deliberately STRICT (spans only, text nodes only, no
  extra attributes) — a false positive strands the editor on stray browser DOM,
  the exact failure the controlled-editor invariant exists to prevent. Smart
  quotes/dashes ride the SAME gate and default ON, which would corrupt prompt text,
  so they are pinned off in `macos_defaults.rs` (`registerDefaults:`, so it never
  writes the user's prefs to disk) — registered BEFORE `tauri::Builder`, because
  WebKit latches its TextChecker state once in the WebProcessPool constructor and
  tauri builds the windows before `.setup()` runs. `WebAutomaticTextReplacement-
  Enabled` is deliberately left UNSET so it inherits the user's System Settings
  choice. NOT verifiable headlessly: `WebEditorClient::isAutomaticTextReplacement-
  Enabled` returns false under `isControlledByAutomation()`, so Playwright can never
  reproduce this — it is a manual check. **Echo guard**
  (`pendingSent`): every `set_text` pushes the sent text; the adoption effect keys on
  the REC OBJECT (not `rec.text`) so style-only deltas (remote ⌘B, store ⌘Z of a
  style toggle) drain their echo and adopt — keying on text alone made the next
  keystroke silently clobber remote/undone styles (shipped bug, fixed).
- **Prompt markdown** (`lib/mdLines.ts` + the `md` path in `lib/runs.ts`; CSS `.md-line` / `.md-li` / `.md-mark` / `.md-body`): a `promptDraft`'s text renders `# ` headings bigger and `- ` / `1. ` lines as real list items. DISPLAY ONLY — the markers stay in the text, keep their offsets, and copy out verbatim; nothing here rewrites the model, and there is still no markdown PARSER in the repo (`toMarkdown` is a serializer). Gated on `kind === "promptDraft" && hasMarkdown(text)`: prompts only because a bullet's glyph slot is a fixed `OutlineLayout.lineHeight(fontSize)` tall and would ride visibly high beside a 32.4px first line, and only when a marker is actually present so an ordinary prose prompt keeps the FLAT one-span-per-run DOM byte-identical to before — which is what makes the text-substitution fast path provably untouched for it. **One block per LINE, and each line's own `\n` is the last character INSIDE its block** (measured in WebKit: a block whose text ends in `\n` is exactly one line tall, 21.59px, and so is a blank line's block holding only `\n`; the alternative — making the block boundary itself the newline — would mean teaching `serializeEditor`/`offsetOfPoint`/`pointAtOffset` a fourth concept, since `serializeEditor` emits NOTHING at an element boundary). Keeping the newline as a real character is also what keeps `textOffsetFromPoint` right: it sums TEXT-node lengths and ignores `<br>`s entirely, so a `<br>`-encoded newline would put click-to-place-caret off by every newline above it. A **list line HANGS its wrapped text** with `padding-left: var(--md-hang)` and a negative `text-indent` of the same amount: the padding opens a gutter the width of the marker and the indent pulls line 1 back out of it, so the first line starts where it always did and every wrapped line starts at the body's column. `--md-hang` is the marker's MEASURED width (`markerHang`, cached per font size and marker string, measured in a hidden box on `<body>`) — measured because it varies with `- ` vs `10. ` and with every level of leading indent (at fontSize 16 `"1. "` is 15.34px, while the obvious `3ch` guess is 29.3px). **It was first built as a two-column grid** (`grid-template-columns: auto 1fr`), which is exact and needs no measurement at all — a strictly better mechanism for LAYOUT and a worse one for EDITING, because a grid item is its own block box, so the marker/body boundary became a SECOND caret position at one model offset and an ArrowRight was silently swallowed at every marker (measured: 4 of 12 offsets diverged from the same text in a flat row). Two adjacent INLINE spans in one block share one caret position. Don't reintroduce it. The measurer must NOT carry `class="node-row"`, however convenient the cascade: it lives on `<body>` and anything doing `querySelectorAll(".node-row")` — qa.mjs does — would find a phantom row. Nesting comes from the leading spaces, which live INSIDE the marker cell — so ⌘3's fold output keeps the geometry qa.mjs section 8 already measures, and a fold's two-space CONTINUATION line (no marker) classifies plain by construction. Three things are load-bearing. (1) **Every decoration is an inline `style` property**, never a class or `data-*` on a RUN span: `domMatchesRuns`'s `attributes.length !== (style ? 1 : 0)` is the strictest line in `runs.ts` and stays verbatim; a wrapper span is checked separately, for its exact `class` and nothing else. (2) **`declFor` returns `undefined`, never `""`** for an unset property — React renders `style={{}}` as `style=""`, whose `getAttribute` is falsy while `attributes.length` is 1, so `domMatchesRuns` would return false forever, the editor would rebuild on every keystroke, and macOS text substitution would die with no visible symptom. The comparison also runs each value through the engine's own serializer (`canon`), because setting `#06FF9A` reads back as `rgb(6, 255, 154)`. (3) **A heading is `font-weight: 600`, not 700** — plain 400 → heading 600 → bold 700 stays strictly increasing, so ⌘B inside a heading is still visibly heavier and a highlighted row's own 600 wrapper is not outranked. Heading SIZES are `em` and declare no `line-height`, because `--row-line-height: 1.35` is a UNITLESS number and so re-multiplies against each descendant's font-size for free. `.node-text-static` gains `md-root` (`display: block`): it is one extra wrapper the live editor does not have, and an inline box holding block children is a block-in-inline split, i.e. a different box tree from the editor's — exactly the static/live metrics divergence this file has shipped bugs against twice. The honest substitution-rebuild set is "a keystroke that changes what a line IS, **plus the first character typed at a marker boundary**": `pointAtOffset` resolves an offset at the end of the marker to the marker's own text node, so WebKit types into it and the model disagrees. Both halves are pinned in qa.mjs by NODE IDENTITY, so the check discriminates instead of always passing. NOT covered, deliberately: markdown on non-prompt rows, inline `**bold**` (style runs own that), blockquotes/fences/tables/links, and hiding the markers (a caret could sit in unpainted text). The focus pane renders `rec.text` directly and stays plain.
- **Edits that cross a line boundary in a markdown prompt are taken over from WebKit** (`lib/deleteRange.ts` + `RowEditor.onKeyDown`): one block per line means WebKit treats each as a PARAGRAPH, and its paragraph logic does not agree with a flat string carrying literal newlines. Measured against the SAME text in a bullet row (markdown is prompt-only, so that is an exact control): a plain Backspace at a blank-line start took BOTH newlines, `^H` and ⌘⌫ lost one, ⌥⌫ ate an extra line, `^D` committed a phantom trailing newline, and typing at a blank-line start consumed that line's own newline. So a delete whose range CROSSES a newline is computed in the model and spliced, as is a printable key that replaces a multi-line selection or lands at a LINE START. Everything INSIDE a line stays native — that is where grapheme clusters (one Backspace deletes a whole emoji, which a code-unit splice would break), the revert-a-substitution behaviour, and macOS text substitution itself all live, and a line start has no preceding word for substitution to act on anyway. `resolveKey`'s empty-node `deleteEmpty` still runs first: an empty text has no boundary to cross. `deleteKind` claims macOS's own ctrl ALIASES (`^H` is `deleteBackward:`, `^D` is `deleteForward:`) because they issue the identical editor command and reach the identical merge, and `deleteRange`'s word rule steps back over any run of NON-WORD characters (punctuation included) before taking the word — matching what native ⌥⌫ was measured doing, and without which the markdown path diverged from every other row. `zeroWidthBrs` grew ONE clause for the same family: a `<br>` alone in an empty `.md-line` is a WebKit line-box placeholder, not a newline, because every model newline is a literal character. A dropped `<br>` still counts (a drop leaves text beside it), and a legitimately blank line is not empty — its block holds the `\n`. `pointAtOffset` grew the mirror-image rule: a LINE-START offset resolves into the NEXT line's block (its first text position), not to the end of the previous one, or the caret paints a line high and the next character typed lands before the newline. **The regression gate is qa.mjs's `md/flat` block**, which runs the same keystrokes at the same offsets against a bullet row holding the same string; a fuller sweep of every offset × five key sequences measured 60/60 identical.
- **The caret mirror is markdown-aware** (`caret.ts` `buildMirrorLines`): `caretTop` lays the prefix out in a hidden div to decide which VISUAL line an offset is on, so with mixed line heights it has to build the same blocks the editor does or ArrowUp/ArrowDown leave the row on the wrong line. Three details. Lines are classified from the FULL value and then truncated, never classified from the prefix — with the caret between `#` and its space the prefix alone reads as plain and the line would measure at body size. **No sentinel `<br>` is ever emitted there**: the mirror is measured, not edited, its trailing line box comes from the marker span the caller appends, and an extra `<br>` after content already ending in `\n` ADDS a box (18px vs 36px), putting every ArrowDown one line early. And `syncTypography`'s `m.style.font = cs.font` writes line-height as a px LENGTH, silently pinning the one property a heading depends on — it is re-asserted as the RATIO, unit-guarded, because a bare `isFinite` check cannot tell `"21.6px"` from `"1.35"` and would collapse the mirror to `line-height: 0.084` for EVERY kind. The zero-width marker span carries its own line's point size so its box top is the line box's top; left at body size inside a 1.5em heading it is baseline-aligned and `caretLineInfo`'s `y < lh*0.5` test loses most of its margin. It also carries each list line's `--md-hang`, since the hang changes where a line wraps. Passing no `md` flag is byte-identical to before, which keeps every non-prompt row on the unchanged path. (A collapsed `Range.getBoundingClientRect()` on the REAL element was measured as a possible replacement for the whole mirror — monotone, and correct at soft-wrap boundaries — but it returns a ZERO rect at an element position with no text, which is exactly the trailing-empty-line caret. Left as a future simplification.)
- **Virtualized outline** (`OutlineView.tsx`, TanStack Virtual): flatten → one
  virtualizer, `getItemKey` = row id, dynamic heights via `measureElement`.
  **`paddingStart: OutlineLayout.documentVInset`, never CSS padding-top** on the
  container — absolute rows position from the padding-box edge, so CSS padding shifts
  nothing and desynchronizes hit-testing (this bug shipped once; the fix is the
  virtualizer option).
- **Expand/collapse animation** (`collapseAnim.ts`; CSS `.rows-animating` /
  `.node-row.entering` / `.collapse-ghosts`): every MANUAL disclosure gesture (chevron,
  ⌘E/⌘D, ⌘⇧E/⌘⇧D, ⌘↑/⌘↓) routes through the controller wrappers
  `toggleCollapse`/`setCollapsed`/`setCollapsedAll` → `runCollapseAnim`, never
  `useWindowState.*Collapse*` directly (raw calls skip the animation). The one
  deliberate exception is `revealNode`'s `expandMany` (a focus-pane navigation jump,
  not a manual disclosure) — it stays un-animated, like the SwiftUI original.
  **A SINGLE-NODE toggle plays the DRAWER**; bulk ⌘⇧E/⌘⇧D pass NO roots (there's no
  single parent to hang a drawer off), so they get only the gated reflow slide plus, on
  expand, the `.node-row.entering` fade — never ghosts (`captureGhosts` returns early on
  empty roots). `.collapse-ghosts` has TWO owners: the single-node COLLAPSE fallback for
  when `buildDrawer` returns false, and the enter/leave path below, which clones every
  leaving row into it.
  The drawer is three raw-DOM layers appended to `.outline-inner` (React never sees
  them), built by `buildDrawer`: `.drawer-clip` (static, pinned at the parent's bottom
  edge B, `overflow:hidden`) ▸ `.drawer-sweep` (`overflow:hidden`, height H,
  `translateY(-H)→0`) ▸ `.drawer-content` (`translateY(H−CAP)→0` + opacity 0→1) holding
  `.vrow` clones positioned block-local. **The reveal edge is a CLIP boundary, not a
  content boundary** — that's the whole trick: the two clips intersect to exactly
  `[B, B+H·f]`, which is where the rows below now start, so drawer and below-content
  TILE EXACTLY at every instant for any easing. H is correctness; CAP
  (`DRAWER_PULL_PX`) is pure taste. **Do NOT "fix" CAP up to H**: a literal rigid
  drawer is geometrically forced to reveal the subtree BOTTOM-first (the band shows
  block-local `[H(1−f), H]`), needs rows the virtualizer never rendered, and at
  H≈1200px/190ms moves ~100px/frame (strobes). Movement and fade share ONE
  duration+curve — decoupling the fade's timing was tried and reads as jarring.
  Other GPU-composited parts, no per-frame React: (1) below-rows slide via
  a `transition: transform` GATED to a transient `.rows-animating` class on
  `.outline-inner` — an always-on transition makes plain SCROLLING lag (the virtualizer
  repositions every `.vrow` on each scroll tick), so `onWheel` calls `endAnimNow()` to
  bail mid-flight; (2) entering rows (expand) are `visibility:hidden` behind the drawer
  (never `display:none` — they must keep layout boxes so the ResizeObserver still
  measures them), or fade in via a keyframe on the bulk path; `isEntering` = a fresh row
  absent from `prevOrder` captured pre-toggle. **`runCollapseAnim` MUST keep its two
  separate `flushSync`es with a forced `offsetHeight` read between** — a transition needs
  its FROM value resolved as a SEPARATE style change, on an element already mounted at its
  old position, so batching the `.rows-animating` class in with the new positions leaves
  survivors with nothing to animate from and they SNAP (shipped bug, fixed). **NOTE the
  rule is NOT "a transition only starts if the previously resolved style already carried
  it"** — this file said that for a while and it is false: a transition takes its property
  and duration from the AFTER-change style, which is exactly why `startDrawer` can add
  `.drawer-anim` and the new transform together. Designing on the wrong version produced a
  Tab glide with literally 0px of travel (see the tab-glide entry). **The real rule also
  caps the animation at the VIRTUALIZER's window**, so `OutlineView`'s `rangeExtractor`
  unions the natural range with `mountBand()` — the ~one screenful of rows immediately
  after the toggled block — for the toggle's duration. `overscan` (14) alone reaches only ~14 rows past the
  viewport, so any taller subtree left the rows that must glide un-rendered at commit 1:
  on collapse they were created fresh in commit 2 wearing only their FINAL transform and
  snapped from a seam downward, and on expand they were UNMOUNTED instead, leaving a blank
  strip under the sweeping edge (one cause, two symptoms; shipped bug, fixed). The band is
  anchored to the block END, so it re-derives itself in whichever index space it's called
  in and costs nothing when the block is absent; it is bounded by the viewport, NOT by H —
  because the anchor's own y is already displaced by H. (The enter/leave paths anchor
  differently and have to earn that property another way; see their entry.)
  Its `useCallback` identity must change on the anim bump — at commit 1 `count` and the
  range are unchanged, so a stable identity gets memoized away and mounts nothing. Never
  extend the band ABOVE the natural window: virtual-core issues a real `scrollTo` the
  first time it measures a never-sized row starting above the scroll offset. Raising
  `overscan` globally is NOT the fix — it pays the mount cost on every scroll tick.
  The reflow transition is scoped to SURVIVORS (`:not(.entering-row)`) —
  an entering row has no old position and is placed with an ESTIMATED height until its
  ResizeObserver reports the real one, so transitioning it animated that correction and
  made a parent's FIRST expand visibly re-space its children (the size cache is empty
  only that once). **All timing lives in styles.css `:root`, never in JS**:
  `--collapse-anim-dur`/`-ease` is the shared clock, with five deliberate exceptions —
  `--reorder-anim-dur` (⌥↑/↓), `--glide-anim-dur` (Tab/⇧Tab, BOTH axes),
  `--wedge-anim-dur` (the progress pie), `--kind-anim-dur` (the glyph kind morph AND the
  row reflow its height change causes) and `--enter-fade-ease` (an entering row's opacity
  only).
  `animDurationMs()` reads the LIVE
  value for whichever is running so the teardown always tracks it; `COLLAPSE_ANIM_MS` is
  only a fallback (a hardcoded mirror desynced the moment the CSS was retuned and tore the
  ghost overlay out mid-fade). Each exception documents why it isn't the shared clock —
  don't "unify" them: the collapse var is routinely dialled past 500ms to eyeball a frame,
  which would drag every other animation into slow motion with it. **The webview's rAF is capped at 60Hz (WKWebView on
  macOS), but CSS `transform`/`opacity` animations are handed to Core Animation and
  composite at the display's native rate (120Hz on this ProMotion Mac) — so animate with
  CSS transitions, NEVER an rAF loop.** `perfMeter.ts` samples rAF deltas (auto-fires per
  toggle in dev, plus ⌘⌃⇧8 idle baseline) — because rAF is 60Hz-capped it measures
  MAIN-THREAD health (a steady ~16.7ms ⇒ no jank, the real cause of "choppy"), NOT the
  compositor's true fps; it can't read past 60.
- **Row enter / leave / reorder** (`runRowsAnim` in `collapseAnim.ts` + `lib/rowBands.ts`):
  creation, deletion, the hide-completed toggle, the just-completed grace expiry and
  ⌥↑/↓ all route through ONE entry point that adds **no new visual primitive** — it fires
  the bulk ⌘⇧E/⌘⇧D look from a FLATTEN DIFF instead of from a collapse gesture: entering
  rows get `.entering` (rowEnter), leaving rows are cloned into one `.collapse-ghosts`
  overlay, everyone else rides the `.rows-animating` reflow, which IS the row area
  opening/closing. So creation and deletion are the same two rules with the sign flipped.
  The diff runs over the FLATTEN, never the delta's ops: `add:<id>` placeholder rows are
  derived, so a first child mints TWO rows for ONE insert; a completion flip under
  hide-completed removes a whole subtree with no delete op at all; and the hide-completed
  toggle and grace expiry aren't deltas. A change that moves nothing (⌘⇧F, a completion
  flip while hide-completed is OFF) falls out as `firstChanged === -1`.
  **`drawerShowing` is always false here, deliberately**: a clip needs `visibility:hidden`
  on the real row, and in WebKit that element is not focusable — `el.focus()` silently
  no-ops and is never retried, so keystrokes into a freshly created node would be DROPPED,
  not merely delayed (every Enter lands the caret in a fresh entering row). The clip
  exists for the H≈1200px subtree case, which a creation never is.
  Two trigger kinds: DELTAS reach `mirror.ts`'s widened `setStructureCommit` seam, which
  now fires for EVERY structural delta and passes a classified `StructureChange` — so it
  must CLASSIFY before tearing anything down (an unconditional `endAnimNow()` would kill a
  live drawer on every ⌘⇧F). PER-WINDOW changes get a controller wrapper
  (`setHideCompleted`, `holdVisible`), same house rule as `toggleCollapse`: never call the
  `useWindowState` setter directly or it snaps. **The just-completed grace timer lives in
  the controller, not the store** — as a bare `set` it had no arming commit and the row
  vanished without animating. A delete's `nodes.delete`/`nodeVersions.delete` are DEFERRED
  into `publish()` while `removeFromParent` stays eager: the flatten taken at the seam is
  then exactly post-delta, while the leaving rows keep rendering through commit 1 (with
  the record already gone they would blank out mid-animation and re-trigger the
  ResizeObserver).
  A pure REORDER (⌥↑/↓ — nothing enters, nothing leaves) is the ONE case with its own
  clock: `.rows-reorder` retimes the same reflow transition to `--reorder-anim-dur` (170ms)
  / `--reorder-anim-ease` (linear). The shared ease-in-out exists to sell a distance being
  opened or closed; over a one-row swap it reads as hesitation at both ends, and linear
  keeps the two rows' speeds matched, which is what makes a swap read as a swap.
  `animDurationMs()` keys off the same flag so the teardown tracks it.
  `mountBand` anchors on a SURVIVING row here rather
  than skipping a parent's block — and WHICH survivor is load-bearing, because the band's
  reach is measured from the anchor's old y: an ENTER anchors just before the change
  (survivors move down), a LEAVE just past the removed block, so the removed height is
  already in the anchor's y and the reach scales with it. Anchor a leave above the block
  and every survivor more than ~2 viewports down snaps. A ghost overlay is never torn down
  mid-fade either (`detachGhosts`): it owns no live rows, so it is left to finish and
  self-remove — two leaves 100ms apart is an ordinary rhythm, and yanking the first would
  pop exactly where the overlay exists to prevent a pop.
- **DOM order is frozen while animating** (`rowRank` + the sort in `OutlineView`): every
  `.vrow` is absolutely positioned by its own transform, so DOM order carries no visual
  meaning — but it carries a fatal one for animation. When a change REORDERS rows (⌥↑/↓,
  an outdent past siblings, a drag), React's reconciler sees its keyed children in a new
  order and `insertBefore`s the ones that moved backwards; **a DOM move detaches and
  re-attaches the element, which CANCELS its running transition** (measured in WebKit: the
  moved element sat at its final y for all 22 frames while its partner interpolated).
  React moves only ONE of two swapped siblings, so ⌥↓ played as half a swap — the row you
  moved snapped while the row it passed glided (shipped bug, fixed). So while an animation
  is live the rows render in the order they had when it armed; rows created since sort
  last, and appending never moves a sibling. Surviving rows keeping their relative order
  is exactly the condition under which React performs no moves at all. At teardown the
  order reverts and React does reorder, but nothing is transitioning by then. Sorting only
  while animating also keeps DOM order equal to visual order at rest.
- **Tab glide** (the bottom of `collapseAnim.ts`; CSS `.node-row.gliding` / `.glide-arm`):
  Tab/⇧Tab slides the moved row into its new indent instead of snapping. Driven from the
  DELTA, not the gesture — `mirror.ts`'s `setStructureCommit` seam hands the animation
  layer any delta that changed a node's PARENT (a position-only change — ⌥↑/↓, a
  same-level drag — reaches the same seam but takes the reorder path, never the glide) — so ⌘Z and another window's edit glide with ONE implementation, and a
  no-op Tab emits no delta and arms nothing. THREE flushSync commits: flags → new depths
  + inverted offset (transition OFF) → release. **`paddingLeft` is never animated** (each
  intermediate value re-wraps text, changes row height, and makes the ResizeObserver
  reposition the list every frame); the row is laid out at its final indent and
  TRANSLATED back. The offset is a `--pf-glide-x` custom property on `.node-row` that
  inherits to `.row-inner` — never a transform on `.node-row` itself, whose
  `.indent-guide` children are a column shared with every other row and would visibly
  bend. **`.glide-arm` (transition: none for the invert commit) is load-bearing**: a
  transition takes its property/duration from the AFTER-change style, so applying the
  offset and its transition together starts a `none→offset` transition — the row never
  paints at the old position and the release cancels it at ~0ms, i.e. a snap (verified in
  WebKit). NOTE this means the rule this file USED to state for the collapse — "a
  transition only starts if the previously RESOLVED style already carried it" — is NOT the
  real CSS rule (that entry now states the correct one);
  what a transition needs is its FROM value resolved as a separate style change. The
  collapse's two-flushSync split is still required, but for that reason. The vertical
  half is free: `.rows-animating` is armed at commit 1 and `mountBand` (anchored on the
  moved node) keeps the rows it travels past mounted.
  **Both axes run on `--glide-anim-*`, never the collapse's clock** — `.rows-glide`
  (`isGliding()`, the twin of `.rows-reorder`) retimes the vertical half, and
  `animDurationMs()` reads the same var so the teardown tracks it. A glide is a row
  TRAVELLING, not a distance opening, and its travel is unbounded: ⇧Tab out of a list
  whose later siblings have children moves the row hundreds of px while the indent itself
  is 22px. `--collapse-anim-ease` peaks at 5.9x its average speed, so that outdent covered
  588px at 193px/FRAME — a teleport — while the 22px horizontal on the SAME curve still
  read as a glide: the reported "snaps downwards, then glides" was one gesture whose two
  axes disagreed because one curve was carrying two travel distances two orders of
  magnitude apart (shipped bug, fixed). The glide curve is linear with softened ends
  (peak 1.16x ⇒ 38px/frame), same family and same reasoning as `--reorder-anim-ease`.
  Keep the two axes on ONE duration and ONE curve or the row's path bends. NOT covered:
  when the destination lands wholly outside the viewport, `OutlineView`'s focus
  scroll-into-view effect still calls `endAnimNow()` and jump-scrolls, so both axes snap —
  following a >1-viewport travel needs an animated scroll, i.e. a design project.
- **Progress wedge** (`Glyphs.tsx` `Wedge`; CSS `.glyph-wedge` / `.glyph-tint`): the
  parent pie fills radially, clockwise from 12 o'clock, as children complete. Drawn as a
  STROKED circle — path radius R/2, `stroke-width` R, so the band covers radii [0,R]
  exactly, pixel-identical to the filled sector it replaced — with `pathLength=1` so the
  fraction is ONE interpolable number, `stroke-dashoffset`. The old `sectorPath` couldn't
  animate: its segment list changed shape across the fraction and the large-arc flag
  flipped at ½ (and React writes `d` as an attribute, where a CSS transition never
  reaches it). Driven by the fraction VALUE, never a "just changed" flag, so it covers
  remote windows / ⌘Z / block toggles / auto-archive — and because a transition needs a
  resolved previous value it can never self-start on mount, so a wedge scrolling back
  into view paints at its true fraction. Keep `Wedge` a COMPONENT: it and the check mark
  are two host `<path>`s over one circle, and React never reconciles a component element
  with a host one — the guard that stops a check's resolved dashoffset leaking into a
  wedge if a later edit puts them back at one child index. Timing is `--wedge-anim-dur` (320ms ease-out),
  deliberately NOT `--collapse-anim-dur` — that one gets dialled past 500ms to debug the
  drawer. Unlike everything else here it is a main-thread repaint (WebKit composites only
  transform/opacity/filter), which at 14×14px is free.
  The CHECKBOX's circle also GROWS on the same clock when the node gains its first child
  (leaf 11.5·s → parent 14·s) and shrinks when it loses its last — same family, so the
  circle, `.glyph-tint`'s border cross-fade and the wedge appearing all move together.
  It rides `r`, an SVG geometry property and so an ordinary animatable CSS length, written
  as a style DECLARATION (the attribute is unreachable, exactly as for the wedge's `d`);
  the svg's own box is held at the PARENT diameter in both states so the change is that
  one number and never a relayout, and the leaf-only check mark is merely re-centred in
  it. A wrapper `transform: scale` was the alternative and is wrong: it scales the 1.5px
  stroke, thinning every resting leaf checkbox by 19%. `.glyph-circle` carries the
  transition in BOTH states, and `.glyph-circle.glyph-tint` restates the union because
  `transition` is a SHORTHAND — `.glyph-tint`'s own `stroke, fill` reset it, so the GROW
  direction silently lost its `r` transition while the shrink kept it (shipped in this
  change, caught by measuring computed style, fixed). Bullets are NOT covered: a leaf dot
  is an HTML span and a parent ring an svg, so there is no single geometry to interpolate.
  **A BULLET parent's full pie is TRANSLUCENT green (`BULLET_WEDGE_DONE`), a checkbox
  parent's is opaque, and that is the only thing telling the two glyphs apart at full
  progress.** They used to be pixel-identical: a bullet parent's centre dot goes green at
  all-done too, so it vanished into its own fill and both glyphs painted one solid green
  disc — which made a bullet read as a checkbox you could tick off (shipped bug, fixed).
  The alpha is the SAME 0.45 the incomplete state already carried, so completing the last
  child is a pure hue change on a property that was already transitioning, and the opaque
  dot reads THROUGH the fill: an all-done bullet is a halo around its dot, an all-done
  checkbox a filled disc. It must be an alpha, not a pre-blended opaque green — the wash
  behind a row is `--bg-tint` over a transparent window, i.e. not a fixed colour. Pinned
  by `qa.mjs`'s parent-glyph section, which reads both resolved colours and fails if the
  two pies ever match again.
- **Completed-parent tick** (`Glyphs.tsx` checkbox branch; CSS `--check-anim-*` / `.wedge-checked`): a checkbox PARENT that is itself completed draws the same drawCheck-animated tick a leaf does — the pie tracks the CHILDREN, the tick tracks THIS node, so they are two independent child slots and never a ternary between them (which is also what keeps the `Wedge` component off the check's host `<path>` index). The tick is drawn against the node's OWN circle diameter and re-centred in the fixed box (`co = (box − d)/2`), so a parent's mark sits in its 16px ring exactly as a leaf's does in its 13px one — measured ink/diameter 0.46 in both (`qa.mjs`), at the same 1.6 stroke the 1.5 border gets. For a leaf `d === leaf`, i.e. byte-identical to before. The pie does not unmount when the tick appears — it stays mounted at `opacity: 0` (`suppressed`) purely so the swap can be a TRANSITION: unmounting takes a full green disc off the screen one frame before anything replaces it, and a transition with no resolved previous value never runs at all (the same rule the wedge's fraction relies on — which is also why a completed parent scrolling back into the virtualizer's window paints an empty circle instead of fading one in). It rides `--check-anim-*`, drawCheck's own clock and delay, NOT `--wedge-anim-*`: the fill being replaced by the tick is ONE event with the tick drawing, whereas the wedge clock times the pie tracking its children. Both are green, so the tick is invisible against the fill it draws into for the first third and emerges as the fill goes — the pie reads as CONDENSING into the check. The ring's own colour still means "all children done" (`allDone`) and is deliberately independent of the node's own completion, so a completed parent with work left under it looks exactly like a completed leaf, white ring and all. Un-checking drops the tick in one frame (exactly as a leaf's does — it has never had an exit animation) and runs the pie's transition backwards; moving the 50ms delay off that direction was measured as only 3 frames better and left un-done. NOT covered: a completed node gaining its first child (or losing its last) resizes the tick in one frame while the circle's `r` animates — the tick's `d` is an attribute, the same wall the wedge's own `d` hit; it was a full disappearance before this change, so it is strictly better, not a regression.
- **Glyph kind morph** (`lib/kindMorph.ts` truth table + `useKindMorph`/`Glyph` in
  `Glyphs.tsx`; CSS `.glyph-layer` / `.glyph-prompt-ghost` / `.prompt-panel-ghost`):
  ⌘1/⌘2/⌘3 cross-animate TWO
  layers over the glyph slot — bullet↔checkbox collapse/grow to a point at their shared
  centre (`morph-scale`), to/from a prompt cross-fade in place (`morph-fade`, because a
  full-height bar can't scale into a dot). Anything involving a DIVIDER still snaps: no
  design yet, not an impossibility. KEYFRAMES, not transitions — an incoming glyph has no
  resolved from-value, and `animation-fill-mode: both` needs none. Driven off the kind
  VALUE via a per-row ref, like the wedge, so ⌘Z, the ⌘1/2/3 block form, the ⋯ menu and a
  remote window all animate with one implementation and a row scrolling into view never
  self-starts. Three things here are load-bearing:
  (1) **the resting glyph IS the entering layer**, permanently mounted under the key
  `"glyph"` and merely GAINING/losing the animation classes — a shape that returned a
  bare `<GlyphInk>` at rest and a wrapper while morphing swapped a component element for a
  host one, which React never reconciles (the `Wedge` rule), remounting the glyph subtree
  at BOTH edges: measured in WebKit as `drawCheck` stroking itself a second time when a ⌘2
  landed inside `.just-completed`'s 440ms window. The LEAVING layer is the opposite case —
  recreated per morph, so it keys on the epoch, and that key is what restarts its keyframe.
  (2) `.glyph-layer.glyph-leave` declares `opacity: 0` **as a resting style**: it is
  invisible only by fill-mode, and both clone containers force `animation: none !important`,
  so without it a row cloned mid-morph painted BOTH glyphs at full opacity.
  (3) the prompt's real bar is an overlay on the PANEL, so a morph out of a prompt has no
  bar to fade — the leaving layer draws `.glyph-prompt-ghost` in its place, at the real
  bar's LAST MEASURED height (a fixed height truncated a 4-line prompt's bar by ~55px on
  frame 0) and offset `+1px` for the panel's border, the vertical twin of the `−1` NodeRow
  already applies to `promptBarLeft`.
  (4) a prompt is the one kind whose glyph is not the whole story — converting also raises
  a PANEL — so the panel materialises on the same `--kind-anim-*` clock: in, a `::before`
  fill layer grows from `scale(0.96)` and fades up (`.prompt-panel.kind-enter`); out, a
  `.prompt-panel-ghost` at the panel's LAST MEASURED box shrinks and fades, since the panel
  itself is unmounted the instant the kind changes (measured in the render that starts the
  morph, exactly like the bar's height, and relative to the row's BORDER box because that
  is what an absolutely-positioned child of `.node-row` positions against). What animates
  is the panel's CHROME, never the node's TEXT — the text is the same text the row already
  showed, and fading the panel whole blinks it out on the row ⌘3 was just pressed in, the
  exact failure `--enter-fade-ease` exists for; chrome-only also makes the two directions
  mirror images, since the leaving ghost has no text by construction. (ONE exception since
  prompt markdown: a `# `-leading node converted TO a prompt does change point size, in the
  same commit the FLIP translates it, because the markdown renderer is gated on the kind. A
  third accepted artifact beside the ghost overhang and the one-paint overlap; gating
  markdown on the morph having finished is the fix if it ever reads badly.) `transform-origin:
  0 50%` (the leading edge is the glyph column the bar sits on — the one thing that must
  not move) and 0.96 rather than anything bolder because a panel is ~25x wider than tall,
  so the factor that is 1px of vertical growth is ~36px of horizontal sweep.
  (5) the row's TEXT (and its note) GLIDES between the two positions rather than jumping
  the panel's inset — a prompt's text sits one border + one padding inside the panel, i.e.
  exactly (0.7em+1px, 0.5em+1px), 12.2×9px at fontSize 16. A FLIP, like the tab glide, and
  never `padding`/`margin` for the same reason (every intermediate value re-wraps the text
  and drives the ResizeObserver) — but as KEYFRAMES, so unlike the tab glide it needs no
  invert commit: `fill-mode: both` paints frame 0 without a resolved from-value. Two
  things are load-bearing. The distance lives in `--prompt-panel-pad-x/y`, which
  `.prompt-panel`'s padding ALSO uses, so the FLIP cannot drift from the layout it is
  undoing. And the offsets are `@property`-REGISTERED as `<length>`: an unregistered
  custom property is substituted as a token, so its `em` resolves at whatever element uses
  it, and the note — which renders at 0.82em of the row — slid 9.06px while its own text
  slid 12.2px (caught by measuring both transforms in the same frame). Registering makes
  the value compute once, at `.node-row`, and inherit as an absolute px.
  (6) the row's own HEIGHT change (~18px at fontSize 16) no longer snaps the rows BELOW it:
  `runKindReflow` slides them, retimed onto the morph's clock by `.rows-kind`. It is the
  simplest orchestration here — TWO commits, no invert — because the split a transition
  needs is free on this path: commit 1 arms the flags and resolves every row's current
  translateY, commit 2 applies the kind (which changes the row's DOM box but NOT any
  transform, since the flatten is byte-identical), and only then does the new height become
  new translateYs. Its trigger is invisible to `diffRows`, so it needs its own delta
  classification — `kindFlips` in `StructureChange`, and the mirror calls the seam for it
  WITHOUT setting `structural` (the flatten is unchanged, so a structure notify would
  recompute it for nothing). Commit 3 is not an invert but a
  `virtualizer.resizeItem` — waiting on the ResizeObserver instead costs two frames and the
  list visibly reacts late to the panel. It must be `resizeItem`, NOT `measureElement`:
  called without an observer entry the latter returns the CACHED size for an
  already-measured row (virtual-core's own guard), reads the old height straight back, and
  changes nothing.
  Two accepted artifacts, both the same trade the bar's ghost makes. The leaving box is
  taller than the row it leaves (~12px), so it overhangs the next row for the fade (a
  4.5%-white wash, and the next `.vrow` still paints over it). And the growing row reaches
  full height in ONE paint while the rows below take the animation to clear it, so a
  prompt's panel briefly overlaps them — which is exactly why this was once measured as
  WORSE than snapping and left undone. What changed is that the panel now fades up from
  nothing on the same clock, so the overlap happens while it is still near-transparent.
  Tiling it properly (clipping the growing row to `h0 + Δ·f`, the drawer's trick) needs Δ
  measured across the commit and a clip the ResizeObserver can't see; still a design
  project, and this is the cheap 90%.
- **Drag** (`drag.ts` + `dragGesture.ts`): `projectDrop` is the pure port of the Swift
  projection (gap by `midY <= pointerY`, depth band `[minDepth, prev.depth+1]`, divider
  can't parent, drill floor 1). Frames come from `virtualizer.measurementsCache`
  published via `publishDragEnv` — content space (y includes scrollTop), scroll-invariant.
  Glyph mousedown is a state machine: still click = drill (bullet/prompt) or toggle
  (checkbox); >4px = drag; dragging a selection member drags the whole block.
- **Selection** (`selection.ts`): contiguous sibling range (anchor→head resolved to one
  level), tint = members + descendants. Keys while active run in `handleSelectionKey`
  (CAPTURE-phase window listener) since nothing is focused then. `refresh()` re-resolves
  on every structural change (wired in `App.tsx`). THREE entry points, one range
  definition: boundary ⇧↑/⇧↓ (`resolveKey`), shift-click (`RowEditor`'s static branch),
  and the mouse sweep below — all of them land on `start(anchor, head)`.
- **Ending a selection** — a live selection used to be a state the app could get STUCK in, because nothing is first responder while one is up, so anything `handleSelectionKey` didn't claim reached no one. Three ways out, all added together. (1) **Any plain press outside it clears it** — `clearSelectionOnOutsidePress`, a window-level CAPTURE mousedown in `App.tsx`. The outline's own handlers only ever covered rows and blank background, so a press on a row's chevron/+/zoom/⋯, the TopBar, the focus pane or the settings popover left a tinted block with nothing acting on it. Capture, and on `window`, so it resolves before React's root listeners and therefore before `selectionMouseDown` reads the anchor. TWO exemptions: SHIFT (that press EXTENDS the range — both shift-click and the sweep resolve from the surviving anchor) and a `.glyph-slot`/`.prompt-line-bullet` press on a row already carrying `.selected` (that press DRAGS the block; `dragGesture` reads `selectionIds()` at its 4px threshold, long after this ran). Its modifier guard matches `selectionMouseDown`'s so "a plain press" has one definition. Test `Element`, never `HTMLElement` — half the glyph column is SVG. (2) **A bare ↑/↓ collapses it to a caret** (`collapseSelectionToCaret`), on the same caret intents `performDecision`'s cross-node arrows use, so it lands where arrowing out of the block's edge node would have. (3) **⌫ lands the caret where the block was** (`deleteBlockAndFocus`, which resolves both neighbours BEFORE the invoke and re-checks them against the mirror after, since the fallback below can name a member that just died). (2) and (3) share `nodeOutsideBlock`, the block twin of `neighborNode`: it steps off the whole TINTED span, not off the last MEMBER — the tint is what the user sees as the block, and a member's own visible descendants sit between the two. It walks ROWS (so collapsed subtrees and hidden completed rows fall out for free), skips dividers like every other caret path, and falls back to the block's own edge member at the ends of the document.
- **Block styling / folding**: ⌘B over a selection is `toggle_bold_block` — a UNIFORM toggle (any member not bold end-to-end ⇒ bold them all), the same all-or-nothing shape `toggle_completed_block` has, because per-member toggling turns a mixed selection into its own inverse and reads as nothing happening. Empty-text members are SKIPPED, not given a `[0,0]` run, or the block could never be un-bolded. ⌘3 over two-or-more NON-prompt members is `merge_into_prompt`, which FOLDS the block into its first member: that node becomes a `promptDraft` whose text is the block as an INDENTED `"- "` list, everything folded is deleted, and it is ONE transaction, so one ⌘Z puts the block back. **The block is not just the members.** A selection is a sibling range with every member's SUBTREE tinted, so what the user swept spans levels — and each descendant is its own bullet, two spaces deeper per level (`fold_lines` walks members at depth 0, pre-order, and the composition prefixes `INDENT.repeat(depth)`). That is the bullet-and-indent shape `copySubtree`/⌘C already write to the clipboard (`subtreeLines`), and the two agree exactly on any plain tree; they diverge only where the fold has to do more — it indents a node's OWN newlines to the bullet's text column, which the clipboard copy leaves flush, and it folds no notes, which the copy does write. Folding used to take the members' text only and drop every descendant on the floor with the nodes ("no non-arbitrary home for unmentioned children"); they are all mentioned now, which is why the HEAD's own children are deleted too — they are in its text, and leaving them nested under the new prompt would show every folded line twice. It keeps its note and position, but NOT its completion — the one place the fold diverges from `set_kind`/`set_kind_block`, which leave the flag alone. A kind change keeps the node; a fold makes a NEW document out of many, "done" described the one that no longer exists in that form, it would be arbitrary (whichever member was swept first decides), and it can be false on its face now that the merged text holds every unfinished line in the block — which is also a struck-through dimmed panel for the caller to focus you into. Ageing out into the auto-archive as a childless completed node is then one thing less that can happen to it, but that state is reachable plenty of other ways (delete a completed parent's children by any means), so it is not a fix for the sweep. A node's own multi-line text (⇧Enter) is folded line by line, later lines indented to the bullet's TEXT column, so a wrapped thought stays visibly part of its bullet. Style runs are carried across: each LINE lands at a known offset in the merged string, so its runs CLIP and shift by exactly that much (`push_clipped_ranges`, the mirror of `split_ranges` — it has to clip as well as shift because a member's lines no longer land as one piece, and a run spanning a newline comes out as two with the indent between them unstyled). Offsets are UTF-16 units (`utf16_len`), never `String::len()`. Notes are NOT folded in — a note is a second field rather than a line of the outline, and the head's own note survives as a note, so folding the others' in would put the same content in two different places depending on which member was swept first. Dividers are skipped for the same reason ⌘1/2/3 never converts one, so a top-level one neither counts toward the two nor gets folded, and a nested one contributes no line before going with its parent. The two-member floor counts MEMBERS, not folded lines: ⌘3 on ONE node, children or not, stays the ordinary "make this a prompt" conversion and must never silently eat its subtree. A range that already CONTAINS a prompt falls through to `set_kind_block` — the user is converting a mixed selection, not collecting one — and that test is member-level like the count, since a draft buried inside a member's subtree is content being collected, not a signal. `MutationOut.new_node` carries the head so the caller focuses it; the selection is dropped, since one surviving node is nothing left to act on.
- **Mouse multi-select** (`selectionDrag.ts`, the `MultiSelectMouseSession` port): armed
  from `.outline-scroll`'s `onMouseDownCapture` and deliberately PASSIVE at mousedown (no
  preventDefault, no stopPropagation), so every row handler underneath still runs and a
  press that never becomes a drag behaves exactly as before — capture is only how it sees
  presses the prompt row's `.tap-trailing` stops from bubbling. Entry matches the original:
  the press starts as ordinary TEXT selection inside the pressed row and converts to a NODE
  selection only when the pointer leaves that row's content-space band (the Swift edge-watch
  timer), so click-to-edit, caret placement and dragging out a text range in one node are
  untouched. A press with no node row under it (the "+" placeholder, the background below
  the list) has no band and converts on the 4px threshold, adopting the row `nodeRowAt`
  picks. `.glyph-slot`/`.prompt-line-bullet`/`button` are EXCLUDED — the glyph runs the
  reorder/drill machine. The head comes from `projectSelectionHead` in `selection.ts` (the
  pure `projectSelectionRange` port, pinned by `selection.test.ts`): a deeper hit row walks
  up to the anchor-level sibling containing it, and a hit outside the anchor's parent CLAMPS
  to the sibling list's near end, so the range can never collapse to nothing mid-sweep.
  Killing the native text selection takes TWO mechanisms and both are load-bearing:
  `.selecting-nodes` (`user-select: none`) stops a NEW one forming as the pointer crosses
  rows, and a `selectionchange` listener kills the one already IN FLIGHT when the press
  landed in a live editor or on the background — WebKit extends that one in the mousemove's
  DEFAULT action, i.e. AFTER our handler, so clearing it from the move handler always loses
  the race and strands a highlighted character (measured; `dropTextSelection`'s guard is
  what keeps the listener from recursing). Edge auto-scroll is shared with the reorder drag
  (`startEdgeAutoScroll`).
- **Export/import/archive** (`archive.rs`): the JSON is the SwiftUI app's EXACT `promptflow.outline` format (nested children, ISO-8601 UTC seconds, camelCase field names, kind raw strings) — outlines migrate in both directions; keep it byte-compatible. Import creates FRESH ids (file ids could collide with live nodes) and is not undoable. `collect()` takes whole completed units only (never slices a partial subtree; descends through incomplete nodes); un-stamped legacy completions are manual-only. Archives are backup-FIRST (write succeeds, then delete) into `<store dir>/Archive`. **PROMPT TEMPLATES round-trip too** (the Mobile Apps plan's Phase 4 check): `whole_store_document` — Settings ▸ Data ▸ Export (`export_json`) and the pre-join backup, never the archive paths (plain `document`: they hold deleted units, and archiving deletes no template) — adds a top-level `templates` array of `WireTemplate`s (`{id, name, body, createdAt, updatedAt}`, clocks in epoch ms — the sync wire's shape, the one the 4.2 backup always wrote), sorted by name and written only when non-empty, so a template-free document stays byte-identical to the SwiftUI format and the Swift decoder ignores the key. It decodes leniently (`lenient_templates`): an entry that is not a template is `TemplateEntry::Unreadable`, and not even a non-array value fails the file. `to_records` keeps each entry with an `is_safe_template_id` id whose name and body `validate` passes, in `validate`'s STORED form and under the FILE's id (a template's id is its identity on every device — a default's is its stem — so unlike a node's it is never re-minted; the first of a repeated id wins); the rest are `skipped_templates`. `Store::import` replaces the outline AND upserts those templates in ONE transaction (`commit_plan` puts them in the nodes' `ApplyPlan`, queued by the same `enqueues()` rule a save follows; refused with the outline while JoinPending): it NEVER deletes a template the file lacks; one whose name and body already are the stored row is `unchanged` (nothing written or queued); any other is stamped `max(now, held + 1)`, `held` being the stored row's clock or a queued delete's, because a restore must win exactly as a save must. The command answers `templates: {imported, unchanged, skipped}` and Settings says "Imported N nodes and K templates" (`lib/dataNotices.ts`, which also words the export's count). `archive.rs`'s tests pin the round trip — export, then import into a FRESH seeded store: the pane's order by `focus_members`, a stage, a custom template and an edited default by id, name and body — plus no key without templates, never-delete, and skip-and-count; making either the export or the import drop templates fails it. The FOCUS PANE round-trips through the file on the style-arrays precedent (keys written only when set, so pane-free documents stay byte-identical and the Swift decoder ignores them): `isHighlighted` per node, plus `focusRank` — the node's dense 0-based place in the pane, which the store writes from its own order (`document(.., with_focus_ranks: true)`) and which import turns back into gapped positions on the FRESH nodes, rank k → (k+1)·GAP (import mints fresh ids, so the file's dense rank is the format other builds and the SwiftUI app read; nothing else is handed back to the frontend). A rank is written, and on import honored, only WITH the highlight flag (both guards, exporter and `to_records`), so a hand-edited file cannot place a node that is not in the pane. EVERY pinned record gets a place: the ranked ones first, then any pinned without a rank (an older file, a Clear Completed archive) in document order — import mints fresh nodes, so placing them clobbers nothing. The archive paths (Clear Completed, auto-archive) write no ranks — a deleted unit has no pane place to keep. (Before the order was node data this needed four guards — a fresh LocalStorage read, an `adopt` broadcast to every window with a rev grace period, an index re-resolve mid-drag — all of which went with the per-device list.) A node's focus-pane `stage` rides the file too, as a `stage` key written only when it isn't `planning` — and, unlike `focusRank`, NOT gated on the highlight: an un-pinned node's stage is real data it keeps until it is pinned again. Its remembered Building/Executing choice rides beside it as `prefersExecuting`, written only when true.

- **Prompt templates** (`src-tauri/src/templates.rs` + `TemplateEditor.tsx` + `state/templateEditor.ts`; CSS `.tpl-*`): a prompt's ⋯ menu carries a **Prompt Templates** submenu that fills the panel from a scaffold, and the TopBar's **Templates** button (the page glyph, between hide-completed and ⚙) is where templates are made and edited. **They live in the store's SQLite file, in the `prompt_templates` table** (`id, name, body, created_at, updated_at`), and SYNC as the protocol's second record type (see *Sync* below — one clock over name and body, and a `template_outbox` row written in the same transaction as each save or delete while sync is on, and each delete while it is configured-but-off): not undoable, and no node links to one — applying COPIES the body. **An export and a pre-join backup carry every template, and Import Outline… restores them** — added or updated under their own ids and queued like a save, NEVER deleted, stamped to win over what is stored (see *Export/import/archive*). They used to be `.md` files in `<store dir>/Prompt Templates`, edited in a desktop markdown editor and picked up by a Settings Refresh; that folder is no longer read or written by anything and is left on disk as it was, and the Settings section (Open Folder / Refresh / rename) is gone. **`prompt-templates/` at the repo root is the SEED** — `build.rs` compiles it in as `DEFAULTS`, and `templates::seed` writes it ONCE per store, in one transaction with the `promptTemplatesSeeded` settings flag, so deleting every template stays deleted and an edited default is never overwritten (a default added to the repo later therefore never reaches an existing store). Every default is seeded at the FIXED `DEFAULT_TEMPLATE_CLOCK` (1), `createdAt` and `updatedAt` both, never `now`: every device's untouched copy is then the same record, which can never beat an edit of it or resurrect a delete of it on the hub (a folder-era rename is a user's edit and stamps only `updatedAt = now`). A seeded default's id is its file stem (`New-Feature-Plan`; the test pins every stem to `[A-Za-z0-9._-]`, and an unsafe stem is SKIPPED — never given a random id, which would make two devices' copies two templates), and its name is, in order: the folder era's rename from the `promptTemplateNames` settings row (read once, never written, left in place), else the body's first-line `# ` heading, else the stem made readable. Seeding runs at launch regardless of `PROMPTFLOW_NO_SEED`, which is about the welcome OUTLINE. **Ids are COLON-FREE by construction**: a seed's is a checked stem, a local one is a UUID minted by `Store::save_template` — never the caller's id — and one from the hub passed `promptflow_core::template::check` (a client skips any other), because ids reach menu item ids that `lib.rs` splits on `:` (`pf-row:<action>:<window>:<node>` with `splitn(4)`, so a colon would shift the window label and `emit_to` would silently no-op). `Store::save_template` with an id that is not in the table (deleted in another window, or on another device, while this one's editor was open) CREATES a fresh row rather than failing, so the edit is not lost. A save whose name and body ARE the stored row is `unchanged` (nothing written, nothing queued, no fresh clock), and the editor carries the `updatedAt` it opened on as the save's `base`: a stored row newer than that is a `conflict` and nothing is written — see the editor below. `validate` (in `promptflow_core::template`, because the hub enforces the same rules) is the backstop for what the editor already enforces: a trimmed non-empty name of at most 80 chars, a non-blank body of at most 256 KB, normalized by `normalize_body` (a BOM would stop a first-line `# ` being a heading, `\r` would reach text the renderer and caret offsets treat as `\n`-separated, a trailing newline would be a blank last line in every prompt it fills — only `\n` is trimmed, because `- ` waiting to be filled in means something). The list is sorted by name, case-insensitively. **The TopBar menu is a native NSMenu** (`popup_templates_menu`, popped under the button's leading edge exactly as the ⋯ one is): every template, a separator, then `New Template…`. Its contents are the pure `templates::topbar_menu_items` so `cargo test` pins them; item ids are `pf-tpl:<window>:<action>` with the action (`new` / `edit-<id>`) LAST, routed back to the opening window as `templates-menu-action`. The button `preventDefault`s its mousedown so dismissing the menu leaves the outline's caret where it was. Nothing broadcasts on a save or delete: both menus read the table when they open, so every window's next one is current (and a template arriving from another device is simply there the next time one opens). A save or delete never reaches `emit_delta`, so the two commands nudge the sync loop themselves. A name reaching AppKit has its `&` doubled (`templates::menu_label`), or muda eats it as a mnemonic marker and "Discuss & Plan" renders as "Discuss  Plan". **The editor is a modal sheet** (`TemplateEditorSheet`, keyed on the draft's epoch so every open starts from what is stored — `openEdit` re-reads the table rather than trusting the menu's copy). Its body (`MarkdownEditor`) is a CONTROLLED contenteditable that renders through the SAME `buildRunDom` as a prompt row, at the outline's own font size and `--row-line-height`, inside a box styled as the prompt panel's twin, so a template looks exactly like the prompt it becomes; qa.mjs compares the two DOMs line by line (class, measured hang, every run's text and resolved size/weight/colour) for the same string. It is a separate component from `RowEditor` on purpose — that one is bound to a node record (echo guard, style runs, the focus model, caret paths between nodes) — and shares everything BELOW the component: the renderer, the caret mapping and the editing rules (Enter through `resolveKey` so a bullet carries and an empty one ends the list, `deleteRange` for markdown deletes that cross a line, the line-start/multi-line printable splice, wrap-selection, plain-text paste/copy). Two deliberate differences: Tab/⇧Tab nest EVERY line the selection touches (`indentLines`), because there is no node for Tab to move; and ⌘B/I/U are swallowed, because a template has no style runs (`apply_template` clears them anyway). The same text-substitution rules hold — no `spellCheck={false}`, and `buildRunDom` skips a rebuild that changes nothing. **⌘Z in the sheet is the FIELD's, never the outline's**: the outline's undo is the native Edit ▸ Undo (`pf-undo`, the store's global history), and WKWebView only hands a key equivalent to the menu when the page did NOT `preventDefault` it — so every ⌘Z inside the modal must be claimed. The body keeps its own model-level history (`lib/textHistory.ts`, pinned by `textHistory.test.ts`: a typing burst under 1000ms is one step, a paste / bullet / indent always its own), because WebKit's native undo would replay mutations onto a DOM the controlled editor has rebuilt; the name field asks for its native undo with `execCommand`; and `App.tsx`'s window handler, while `templateEditorOpen()`, swallows ⌘Z, lets only ⌘=/⌘−/⌘0 through (they scale the editor too) and ignores everything else, as does the selection handler. qa.mjs asserts that no `undo` invoke ever leaves the sheet. Escape, Cancel, ✕ and a press on the backdrop all close it, asking first only when there are unsaved changes; ⌘S / ⌘Enter save (and close); Delete asks, then deletes. **Save with nothing changed just closes and sends nothing** — by the button, ⌘S or ⌘Enter, the natural ways to dismiss the sheet; re-saving the text it opened with would stamp it `now` and revert an edit made elsewhere while the sheet was up. When the store answers `conflict` (the row moved on past the sheet's `base` — an edit from another device, or from another window on this Mac), the sheet stays open with the edit in it and shows a calm `.tpl-notice`, "Changed elsewhere since you opened it — reopen to see it" (`role="status"`, amber, not an error). qa.mjs pins all of it through a stub whose every read serves the row at a newer clock and which answers `conflict` by the store's own rule (a `base` older than the stored clock), so a sheet that re-read the row before saving would fail both the base check and the conflict check. The backdrop covers the TopBar strip, so a transparent 44px `.tpl-drag-strip` with `data-tauri-drag-region` keeps the window draggable. The sheet is OPAQUE, unlike the Settings popover's 0.97 fill: over a page of rows, 3% of the outline's white read as a ghost of every row behind the body. Every padded box in it is equal on all four sides (qa.mjs reads the computed padding), as every box in the Settings panel has been since 4.2, `.mini-btn` included. **Applying** is unchanged: the menu action is `tpl-<id>`, the invoke argument the BARE id, and the mutation `Store::apply_template`, deliberately NOT `set_text`: it commits with `CoalesceKey` `None`, because `set_text` coalesces and a template applied within `COALESCE_MS` of typing would fold into the typing burst so one ⌘Z could never undo just the template. It also clears the three style-range arrays (UTF-16 offsets into text that no longer exists) and **clears `is_completed`/`completed_at`** — on `merge_into_prompt`'s precedent, not `set_kind`'s: a completed childless prompt with an old `completed_at` qualifies for `archive::collect`, so the launch sweep would archive and `delete_archived` it, and that path ends in `clear_history()`, i.e. the node the user just filled would be gone UN-UNDOABLY. `row_menu_items` is a pure function so `cargo test` can pin the menu's contents without an NSMenu, including that no action string for any kind contains a colon.

## Conventions & gotchas

- **Keyboard handling is split three ways — check all three before adding a shortcut**:
  (1) `RowEditor.onKeyDown` (focused editing: `resolveKey` routing — including Tab/⇧Tab,
  which nest the BULLET in a prompt's text when the caret touches a markdown list line
  and otherwise still indent the NODE, ⌘B/⌘1-3/⌘⇧F/⌘⇧N,
  ⌘B/⌘I/⌘U style toggles, ⌘4 → divider (single-node only, then clearFocus — a divider
  has no editor), ⇧⌘C markdown copy, ⌥↑/⌥↓ (move node), ⌘↑/⌘↓ collapse/expand the focused
  parent — childless falls through to the native caret jump, wrap-selection, Escape);
  (2) `App.tsx` window handler (⌥⇧F, ⌘=/− → `adjustFont`, ⌘0 → `resetFont`,
  pinch/ctrl-wheel → `setFont`, ⌘[/],
  ⌘E/⌘D collapse/expand focused, ⌘⇧E/⌘⇧D collapse/expand ALL, ⌘Z/⇧⌘Z fallback,
  ⌘⌃⇧7 seed, ⌘⌃⇧8 idle perf baseline); (3) `handleSelectionKey` capture-phase (block ops
  while a node selection is
  live — ⇧↑/⇧↓ extend, ⌥↑/⌥↓ move, Tab/⇧Tab, ⌘⏎, ⌘B block bold, ⌘1/2/3 (⌘3 FOLDS a
  non-prompt block into one prompt — see "Block styling / folding"), ⌘C, ⌫, bare ↑/↓ and
  Escape, the last two being the two ways OUT of a selection. While the TEMPLATE EDITOR
  is open, (2) and (3) stand down — see the templates entry: a modal must claim every ⌘Z;
  an open ⋯ menu is a modal NSMenu, so Escape closes IT and never reaches the
  webview — one layer per press, with no in-app guard). Plus native menu accelerators (⌘N/⌘Z/⇧⌘Z + clipboard roles —
  the predefined cut/copy/paste/select_all items are REQUIRED; a macOS webview gets no
  ⌘C/⌘V without them). The Window submenu is registered via
  `set_as_windows_menu_for_nsapp()` AFTER `app.set_menu(...)` — muda resolves the
  NSMenu from the INSTALLED main menu and silently no-ops if called earlier; the
  registration is what makes AppKit auto-append Fill/Center/Move & Resize/tiling/
  move-to-display and the open-window list.
- **`resolveKey` (`lib/keys.ts`) is the pure keyboard truth table** (same semantics as
  the Swift original: bullet/checkbox Enter=new node, ⇧Enter=newline; prompt Enter AND
  ⇧Enter=newline — a prompt's "new node" is ⌥Enter, not ⇧Enter; ⌘Enter completes any
  kind; boundary-line arrows cross nodes). ONE divergence from the original, added with
  prompt markdown: `ctx.listLine` routes Tab/⇧Tab in a prompt to `indentText`/
  `outdentText` — one level of `LIST_INDENT` (four spaces) added to, or up to one level
  removed from, every line the selection touches, via `indentLines`. That is WIDER than
  the two spaces ⌘3's fold writes per depth, so a folded list nests in smaller steps than
  a hand-tabbed one; nothing computes a level from the width (the renderer paints the
  leading whitespace the text carries), so the two mix without breaking. Align the Rust
  `INDENT` if they should ever match — that is a stored-text change pinned by
  `merge_into_prompt_nests_descendants_by_depth` and by qa.mjs's `FOLDED`, so both suites
  move in one commit.
  A prompt is a document you are writing and its list lives in its TEXT, so Tab there
  means what it means in every editor. **Enter on a prompt's BULLET line carries the
  bullet** the same way (`bulletAtCaret` → `newlineBullet`), repeating the line's own
  indent and bullet character verbatim so the new item lines up under the one it came
  from; on an EMPTY bullet it `endBullet`s instead — the marker goes and the caret stays
  on the blank line, which is the only way out of a list that is not backspacing a marker
  you did not type. ORDERED lists are deliberately excluded: continuing "1." means
  deciding the next number and renumbering everything below on every insert, which is a
  different feature. Null-and-fall-through when the caret is inside the marker (it is
  being edited, not extended) or when there is a selection (which line it belongs to is
  ambiguous). ⌥Enter and ⌘Enter resolve first and keep their meanings. Everywhere else in a prompt — a heading, a
  paragraph, an empty draft — and in every other kind, Tab still indents the NODE, so the
  outline gesture survives where it is the only sensible reading. ⇧Tab on a list already
  at the left margin is a NO-OP rather than falling through to a node outdent: Tab and
  ⇧Tab have to mean the same KIND of thing on the same line. It's pinned by `keys.test.ts` — change
  semantics there first, then the handler.
- **Stateful modules decline HMR** — every module in `src/state/` (tests excepted) ends
  with `import.meta.hot.accept(() => import.meta.hot?.invalidate())`. A hot swap of a module
  holding module-level state (the mirror's Maps, controller's rows) strands components
  on a fresh EMPTY instance — measured failure: blank outline until reload. Keep the
  footer on any new stateful module; force a full reload by touching `src/main.tsx`.
- **Capabilities must stay `"windows": ["*"]`** (`src-tauri/capabilities/default.json`).
  Tauri permissions are per-window; the template's `["main"]` made every invoke from a
  ⌘N-spawned `w*` window fail silently — blank second window. The list must also keep
  `core:window:allow-start-dragging`: `core:default` does NOT include it, and without it
  the title-bar drag region silently fails (the injected drag.js invoke is denied) —
  window can't be moved.
- **Launch geometry lives in `lib.rs`, not the config** (`place_launch_window`): the app opens at the FULL work-area height, 75% of its width, centred horizontally. Percentages can't be spelled in `tauri.conf.json` and the right rect depends on the display, so the config window ships `"visible": false` with its 1100×760 kept only as a fallback, and setup sizes it and then `show()`s it — resizing a VISIBLE window makes every launch jump from the placeholder rect to the real one. `show()` runs even when the placement bails, or a failed monitor query would mean no window at all. Use `monitor.work_area()`, never `monitor.size()`: on macOS the display bounds include the menu bar and the Dock, so a full-display-height window gets shoved down by AppKit's own frame constraining and hangs its bottom off-screen. Physical units end to end, since that is what the work area is reported in — converting through logical points would round twice against the scale factor. ⌘N peers keep their own cascade (`spawn_window`); this is where the app OPENS, not a rule for every window. Verified by measuring the live window's CGWindow bounds against `NSScreen.visibleFrame`, not by eyeballing (measured 1542×1290 at (257,39) on a 2056×1290 work area).
- **Chrome-less title bar is a three-part coupling — change all or none**: `.topbar`
  height 44px (styles.css) ⟷ `trafficLightPosition {x:18, y:24}` in BOTH
  `tauri.conf.json` (main window) and the ⌘N builder in `lib.rs`. On this macOS the
  traffic-light y-inset resolves to button center = y−2 from the window top (tao resizes
  the titlebar container to y+12 and the buttons keep an 8px top offset), so y=24
  centers the lights on the 44px strip's midline; derive a new y as `midline + 2` if the
  height changes. The strip is `data-tauri-drag-region="deep"` (whole subtree drags;
  `<button>`s still click). Alignment is verified by pixel-measuring screenshots, not
  eyeballing.
- **The glass is `windowEffects.state: "active"`, and BOTH window paths must say so** — `tauri.conf.json` (main) and the `.effects(...)` call in `lib.rs`'s ⌘N builder, where the field is `Some(WindowEffectState::Active)` and `None` is NOT a neutral default (window-vibrancy simply doesn't set the property, leaving NSVisualEffectView at its own default, which is `followsWindowActiveState` — the same wrong value the config used to spell out). Following the active state swaps the `underWindowBackground` material for a flat fill the instant the window stops being key, so an unfocused window read as OPAQUE while the focused one was translucent (shipped bug, fixed). Nothing in CSS was involved: the app's wash `--bg-tint` is a constant `rgba(10,10,14,0.45)` over a `transparent: true` window, so the blur behind it is the only variable, and it is macOS's to vary. `Active` is also what a multi-window app wants by definition — every ⌘N peer is a full peer, and only one of them can be key. **Window effects are NOT verifiable under `scripts/dev.sh`**: `tauri dev` runs the unbundled `target/debug/promptflow-tauri`, which shows no blur in EITHER focus state, so a dev window is opaque glass-less in both and proves nothing either way — check them on `scripts/build.sh`'s bundle. Nor headlessly (qa.mjs has no window at all). The measurement that settles it: launch the release binary with an isolated `PROMPTFLOW_STORE`, `screencapture -R` the same rect key and non-key, and diff — the body should come back byte-identical (mean abs channel diff 0.0) with a real gradient in the empty area below the last row (a flat inactive fill has none). Match the window by the launched child's PID, never by owner name: the release bundle's owner is "PromptFlow", identical to the user's real app.
- **Programmatic focus needs `e.preventDefault()` on mousedown** (static row, glyphs,
  buttons): the mousedown default action steals focus to body AFTER handlers run,
  blurring the editor the click just focused.
- **Chrome scales with ⌘+/⌘− via em units off an inline font-size** — rows set
  `fontSize` on `.node-row` (cluster/menu/prompt internals are em), the TopBar sets
  `16·clamp(scale,1,1.8)` (CAPPED: icons must never outgrow the fixed 44px strip or
  they'd break traffic-light alignment), SettingsPanel sets `13·clamp(scale,.9,2.2)`.
  New chrome CSS should be em, not px. The ⋯ menu is a NATIVE macOS NSMenu built in Rust
  (`popup_row_menu`) and popped at the button's bottom-left; the chosen item comes back to
  the OPENING window as a `row-menu-action` event and is replayed through the existing
  gestures by `performRowMenuAction` (controller.ts). AppKit owns dismissal, so it needs
  no CSS, no backdrop div and no in-app capture mousedown/Escape closer — don't reinstate
  any of them. (`.menu-backdrop` survives for the SETTINGS popover, which is still
  in-app.) The
  `.grow-wrap::after` mirror appends `\200B` (never a real space — that widened the
  editor and made the cluster jump on click-to-edit).
- **Column math**: `OutlineLayout` (`lib/layout.ts`) matches the Swift constants exactly
  (indent 22, hInset 18, glyph slot 18·s, gap 6; `guideX(level) = glyphCenterX(level−1)`).
  TWO deliberate divergences. (1) `lineHeight = fontSize × 1.35`, locked to CSS
  `--row-line-height: 1.35` — change both or neither. That CSS value is a **unitless
  number** and must stay one: it inherits as a number and re-multiplies against each
  descendant's own font-size, which is the only reason a prompt's 1.5em heading gets a
  proportionally taller line box without declaring one. Writing it as `1.35em` would
  compute once on `.node-row` and flatten every heading. (It reaches the caret mirror as a
  px LENGTH via the `font` shorthand, which `syncTypography` has to undo — see the mirror
  entry.) (2) **`indentAt(depth)` ROUNDS
  `depth · 22 · scale` to a whole CSS pixel**, and EVERY depth→x conversion must go
  through it — the row's paddingLeft, `glyphCenterX` (hence `guideX`),
  `contentLeadingInset`, and the tab glide's FLIP offset in OutlineView, which for the
  same reason is a DIFFERENCE of two `indentAt` columns rather than levels × step (a
  level is no longer a constant width to the pixel). The raw product is fractional at
  every font size that isn't a multiple of 14, which put the whole glyph column on a
  fractional DEVICE pixel at depth ≥ 1 (measured at fontSize 16, 2x: 91.29/141.57/191.86
  for depths 1/2/3, against a clean 41.0 at depth 0). That is invisible at rest, but the
  instant a kind morph composites the glyph layer (its keyframes touch transform/opacity)
  the layer's backing store snaps to whole device pixels and the glyph re-rasterizes at a
  new offset — so it jumped sideways when the animation armed and jumped back when it
  ended, only below the top level, and worst on the CHECKBOX because it and the parent
  ring are SVG (snapped as a unit) while a bullet leaf's dot is an HTML box (shipped bug,
  fixed). `dragGesture`'s `step` is deliberately NOT rounded: it is pointer-travel
  sensitivity per level, not a position. Indent guides anchor on the ROW
  element at `documentHInset + guideX(level)` (inside the indent gutter); drop-marker x
  comes from `bulletCenterInset` (sibling) / `contentLeadingInset` (first child).
- **Row interaction map** (matches the original): click bullet/prompt-line = drill;
  click checkbox = toggle complete; drag any glyph = reorder; drag anywhere ELSE in a row
  (text, its blank trailing area, the background) past the row's edge = multi-select
  sweep; chevron = per-window
  collapse; trailing ⋯ = Zoom In / Copy / Delete, built per kind in Rust — no Zoom In on
  a divider, and a prompt's copy item is Copy Markdown + Copy Raw (+ Copy Subtree when it
  has children) while a divider gets none (delete confirms at ≥10 descendants);
  a PROMPT also gets a **Prompt Templates** submenu when there are any templates (see
  the templates entry above); the ⋯ button itself `preventDefault`s its MOUSEDOWN, which
  deliberately contradicts the "pressing a row control defocuses" habit two lines up —
  without it the focus steal blurs the editor, `clearFocus()` runs, and the focus
  subscription's `setTimeout(…, 0)` prunes an EMPTY node before the menu selection ever
  arrives, so opening the menu on a blank prompt deleted it and `performRowMenuAction`'s
  `if (!rec) return` swallowed the failure;
  completing the LAST sibling via ⌘Enter spawns a fresh sibling (never for the drill
  root); an abandoned empty node is pruned on defocus (`exemptPruneOnce` protects
  Enter-at-line-start splits); dividers (`line`) never drill, never parent, never
  propagate their kind, ⌘1/2/3 never convert them, and the caret STEPS OVER one —
  `neighborNode` (controller.ts) skips `line` rows, since a divider renders no editor and
  focusing one dropped the caret out of the outline entirely (shipped bug, fixed; it
  covers ↑/↓, backspace-on-empty and ⌘Enter's move-to-next alike).
- **Trailing cluster placement is per KIND** (`TrailingCluster`'s `layout` prop picks the
  arrangement; WHICH buttons exist stays per-kind). `inline` = one run after the text.
  `prompt` = a column down the panel's trailing edge (`align-self: stretch` +
  `justify-content: space-between`), chevron + zoom + ⋯ at its top edge, "+" at its
  bottom, `align-items: flex-start` so the lone "+" hugs the panel instead of hanging
  under the ⋯; `.cluster-line` is 1.2em, NOT the 1.35em row line box — two of those
  overhang the panel's 2.5em min-height. A DIVIDER's actions sit BETWEEN the handle and
  the rule in a clip that is 0-wide at rest, so an unhovered divider is only its line,
  still reaching the row's leading edge; `.line-actions` animates `grid-template-columns:
  0fr ↔ 1fr` (the horizontal twin of the focus pane's auto-height trick — WebKit
  interpolates it), and the `flex: 1` rule gives up exactly that width, so the line
  shrinks from its LEFT end. Two traps: `overflow: hidden` + `min-width: 0` on the clipped
  child is load-bearing TWICE (it zeroes the grid item's automatic minimum size, without
  which the track never reaches 0, and it clips HIT-TESTING so a collapsed button can't be
  clicked); and the gap to the rule must hang on the INNER `.row-actions`, never on the
  clip — everything is `box-sizing: border-box`, so padding there is a floor the width
  can't go below, measured as a 7px stub of inset at rest.
  **The "+" is INK-centred, not line-box centred** (`.row-action-add`): `align-items:
  center` centres a text glyph's LINE BOX, and SF centres `+` on the MATH AXIS, which sits
  below the font's ascent/descent midpoint — so the bar rendered LOW, by a constant
  0.094em of the button's font (measured 1.33px at fontSize 16, 2.38px at 30). It shows on
  a DIVIDER, whose rule and handle are the row centre to within 0.05px. The correction is
  `padding-bottom` = TWICE the offset: on a border-box button that shrinks the content box
  from the bottom and the centred line box rises by half of it, leaving the outer box —
  and so the HIT AREA — untouched, which a transform or `position: relative` would not.
  The other two are left alone as sub-half-pixel: ⋯ is 0.024em low (same cause, a third of
  the offset) and the zoom SVG 0.033em (a different one — its artwork isn't centred in its
  own viewBox). Pinned by a qa.mjs check that derives the ink centre in-page (exact
  ascent/descent from a baseline strut in a `line-height: normal` block, glyph ink from a
  10× canvas rasterization, `lineBoxCentre = baseline − (A−D)/2`); it reads +1.14px with
  the rule removed, so it can actually fail.
- **Style runs (bold/italic/underline)**: three flat `[location, length, …]` arrays
  (UTF-16 code units) on every node; the editor adjusts each through every text change
  via `adjustRangesForEdit` (SINGLE-splice diff — a wrap/unwrap is TWO splices, so it
  adjusts old→`mid`→final using `applyWrap().mid`) and sends all three WITH each
  `set_text`. `commit_new_node` splits the arrays at the caret (`split_ranges`) so an
  Enter split keeps styling on both halves. Export writes `italicRanges`/
  `underlineRanges` ONLY when non-empty — style-free documents stay byte-identical to
  the SwiftUI format (whose decoder ignores the extra keys on styled ones).
- **The mutation surface is the Rust commands** (56 registered in `lib.rs`; typed wrappers in `src/lib/api.ts`). Never mutate the mirror locally — apply state only from deltas. New mutations follow the pattern: store method → command → `emit_delta` → `MutationOut` hints for the caller.
- After UI-affecting changes, verify in the running app (scripts above + screenshots),
  and re-run `npm test` + `cargo test`; both suites are fast.

## Sync (the hub, the wire, and this app's client)

The outline converges across devices through a hub Ryan runs himself — **no CloudKit,
no iCloud, no LAN discovery**. One URL (`https://pf-sync.ryan-div.com`, a Cloudflare
Named Tunnel to the office Mac Mini) works identically from the office, from home and
from cellular, which is precisely why there is no Bonjour, no `.local`, no ATS exception
and no Local Network permission anywhere in either app. The full design lives in
`sync-server-plan.md`; what follows is where it landed in the code.

```
  Mac (this app)                                  iPad / iPhone (this app's iOS target)
  outbox table  ──push──┐                            ┌──push── outbox table (same sync.rs)
  cursor        ◄─pull──┤   promptflow-sync (hub)    ├──pull──► cursor
                        └── canonical replica ───────┘
                            + append-only oplog
```

- **`crates/promptflow-core`** is the shared crate: `NodeRec`, the `WireNode` wire format, the template record type (`WireTemplate`, and what a template IS in `template.rs`), and THE merge for both. `src-tauri` and the hub both depend on it, so they cannot disagree — and since the mobile app is an iOS build of `src-tauri`, it runs the very same client, so no client hand-mirrors the crate any more. (The abandoned Swift client did, pinned by the JSON fixtures in `crates/promptflow-core/fixtures/`; `cargo test` still runs them, and they remain the protocol's written record.) A protocol change edits the fixtures first, in one commit with the suites. The root `Cargo.toml` workspace holds core + the hub and **excludes `src-tauri`**, which keeps its own empty `[workspace]` table: the tauri CLI, `build.sh` and `verify.sh` all hardcode `src-tauri/target/...`, and folding it in would move that directory.
- **TWO merge clocks per node**, and which one a mutation moves IS the protocol.
  `updated_at` is CONTENT (text, note, the three style-range arrays); `structure_updated_at`
  is STRUCTURE (parent, position, kind, is_completed, completed_at, is_highlighted, stage, prefers_executing);
  creation stamps both. Use `stamp_content`/`stamp_structure`/`stamp_both` in `store.rs`
  rather than assigning `now_ms()`, and note that **the gap-exhaustion renumber paths
  stamp STRUCTURE** — unstamped, a renumbered sibling list loses every merge and the two
  devices silently disagree about order; stamped as content, a renumber sweeping a list
  would beat concurrent typing on any row in it (test T7). Getting the class wrong is
  invisible locally and shows up only as another device losing an edit, so
  `store.rs`'s stamping tests enumerate every mutation.
- **Undo/redo restamp the clock GROUP they restore** (`restamped` in `store.rs`). They restore whole node images verbatim, so without a restamp an undone node arrives carrying PRE-EDIT clocks, loses the next merge, and the undo un-undoes itself (T8) — and an undone DELETE could never out-clock the tombstone that killed it. But only the group whose fields actually differ between the restored image and the live node is stamped; a group the restore leaves as it is keeps the LIVE node's clock (never the image's older one), and a node that reappears gets both. Stamping both regardless, as this once did, let ⌘Z of a stage click, a completion or a pane reorder re-assert this device's stale TEXT over typing another device made in between (pinned by `undoing_a_reorder_never_overwrites_remote_typing` in the e2e suite, seen to fail with both stamped). Group membership is read through `WireNode::same_content` / `same_structure`, which are defined by `take_content` / `take_structure`, so a field added to a group is covered with no change here.
- **Tie policy: the hub is canonical.** Equal clock ⇒ stored wins on the hub, incoming
  wins on a client. A pusher that loses learns the winner from `results[].current` in the
  same round trip, so there is no tie-break state to persist anywhere. This applies to
  DELETES too, which is not obvious: a hub CASCADE tombstone stamps every live descendant
  with the PARENT's `deletedAt`, clocks it never compared against those children, so an
  exact tie is reachable and a strict `>` on the client left a node dead on the hub and
  alive on every device permanently.
- **Prompt templates are the protocol's second record type** (FIELD_SET 3; the editor side is the *Prompt templates* entry above). Everything they add to the wire is a SIBLING key — `templateOps` on a push and on a changes page, `templateResults` on a push response, `templates` on a snapshot, `liveTemplates` / `templateTombstones` / `fieldSet` on health — never a new `WireOp` variant and never a template inside `Current`. Those two are closed: an older client would fail to read a whole page and be wedged, and an older hub would 400 the whole push, node ops included. Empty arrays are never written, so a node-only push and page stay byte-identical. `TemplateOp` itself is OPEN (`#[serde(other)] Unknown`, skipped on both sides), so the next template change cannot repeat that wedge. A `WireTemplate` has ONE clock, `updatedAt`, over name and body together, and its `createdAt` is the HUB's: the hub keeps its own and a client adopts the hub's whatever the clock says. The merge (`merge_template_upsert` / `merge_template_delete`, pinned by `fixtures/template_vectors.json`) compares the merged row with the INCOMING one first, so an identical re-push is `applied` with no `current` and no write — otherwise every re-offer would echo every full body back. What a template IS — the `[A-Za-z0-9._-]{1,128}` id alphabet, the 80-char name and 256 KB body limits, `normalize_body` — lives in `promptflow_core::template`, and both sides run its `check`: a template is valid when it is something a client COULD have stored (a safe id, a name and body `validate` leaves unchanged). The hub refuses anything else (`rejected/invalid`, no `current`) and a client skips it on apply. That holds only because `validate` is IDEMPOTENT — whatever it stores, `check` accepts — which an exhaustive property test pins; `normalize_body` stripping one leading BOM of two was the case that broke it (a saved template the hub then refused forever). A save AND a delete are stamped `max(now, stored + 1)`: the hub lets either win only over an older clock, so against a row from a fast-clocked peer a plain-`now` delete came back `rejected/stale` and its `current` silently put the template back. The hub keeps a `templates` table and files template rows in the SAME oplog under their own op strings (`template_upsert` / `template_delete`), so one seq, one cursor and one 410 path cover both types, and the tripwire's literal `op = 'delete'` never counts a template; its `decode_row` is explicit for every op string and SKIPS one it does not know rather than guessing it is a node (the v1 reader decoded anything that was not `"delete"` as a node upsert). The client keeps a sibling `template_outbox` table — `outbox` is keyed and read as node UUIDs everywhere, and a template row there would fail every node push — written by the same `ApplyPlan`, in the same transaction as the template row; deletes journal while configured-but-off, pending template deletes are this device's template tombstones, and switching sync back on (Seeded or Joined), the seed and the 410 path re-offer every template beside every node, while a Join adopts the hub's. Templates ship by ENCODED bytes (1 MiB a push, always at least one). A rejection with no `current` (clock skew, invalid) stays queued, is named in `SyncStatus.notice` (shown under the status line in Settings ▸ Sync), and moves to the BACK of the queue (`rotate_template_rows`, guarded by the `queued_at` it was read with) — kept at the head, a few large ones filled every push's window and starved every template behind them. A hub that answers no `templateResults` at all predates templates (redeploy it); the notice then counts every template still queued, not just the slice one push carried. The loop comes straight back for more templates only when a push cleared one, so a hub that cannot take them is retried at the idle poll, never in a tight loop. `pending` counts both outboxes.
- **Every body is bounded by BYTES, not rows.** A `/v1/changes` page ends after the row that crosses ~4 MB of payload (`MAX_PAGE_BYTES`, always at least one row, streamed rather than collected) or at 2000 rows; `latestSeq` is then the last row scanned and `hasMore` says whether rows remain past it (`scanned_max < latest`, so a cap hit on the log's very last row answers false), and the client pulls again at once while it is true, applying each page in its own transaction with its own cursor (the client — and the hub's scenario harness — stop if a page claims more without moving the cursor). Before this a device that fell behind (41 saves of a 256 KB template is ~10.7 MB) got one page past ureq's 10 MB read default and failed every cycle forever with its cursor stuck in front of it. The client reads every reply — a page, a snapshot, a push response, health — with a 64 MB limit (`MAX_REPLY_BYTES`; a snapshot is the whole outline in one body): never ureq's 10 MB default, and never unbounded, which `with_config()` without its `.limit()` would silently be (`every_reply_is_read_under_the_64_mb_limit` fails either way). The push route reads up to 32 MiB (`DefaultBodyLimit`; axum's default is 2 MB) and answers a rejected body with its REAL status — 413 over the limit, not "malformed push" 400 — and the client halves the request on a 413 (nodes first, as a parents-first prefix, never below one op) and retries in the same cycle. Health reports the hub binary's own `fieldSet`, so "this hub cannot hold templates" is distinguishable from "it holds none".
- **The outbox** (`outbox` table, same SQLite file as the nodes) is written INSIDE the same transaction as the change it describes — `persist::ApplyPlan` carries the node writes, the outbox rows, the sync cursor and the outbox clears in one `BEGIN`. Split across two files, a crash between them either loses an edit's sync forever or queues one for a change that never happened. It is coalesced per node (latest image wins; a delete replaces a queued upsert, and an upsert replaces a queued delete, which is what an undone deletion is). A row's `queued_at` only ever grows (`persist::next_queued_at`: max(now, newest row + 1), per outbox): the seed stamps its rows `start + i`, seconds into the future for a big outline, and a push clears each row under the stamp it was READ with, so an edit re-queued mid-push with a plain `now` used to fall under the guard and be cleared having reached nobody (a delete's `deletedAt` stays the wall clock). Three rules added after the 2026-08-12 incident (each pinned by a test; the full chain lives in the plan doc's §10.4): (1) **the queue drains parents before children ACROSS push batches** — `enqueue_all_live` seeds in pre-order with increasing `queued_at`, and `plan_push` (sync.rs) defers any upsert whose parent is pending behind the batch and sorts what ships parents-first, because the hub's own reorder sees one request at a time and its orphan repair flattens a stranded child PERMANENTLY (the repair keeps the structure clock, so the flat version wins every later tie — 167 nodes went that way during the first seed); (2) **deletes journal tombstones while sync is configured-but-OFF** (`journal_deletes` — the URL setting is the configuration mark, deliberately not the cursor), so re-enabling reconciles what stopped existing instead of resurrecting it — an import-replace while off used to leave the hub holding the entire old outline alive — and a JoinPending store queues EVERY commit whatever `enabled` says (it was just wiped, so every row is the user's own, and the push gate holds them); (3) **the hub's mass-delete tripwire weighs what would actually die** — cascade descendants count, every live → dead transition a device's pushes CAUSED in the last ten minutes counts (`oplog.cause_device`: its own deletes AND the cascades they set off, which are filed under "server"; before this, only rows filed under the pusher counted, so a 630-node outline was held after ~105 nodes deleted one by one, after 126–252 in the client's real uuid order, and never when the roots went first — now ~105 each way), and one confirmation covers the device for that window (`devices.confirmed_until`) rather than one request — and since 4.2 it is weighed ONLY for a push that kills a live node: a delete-free or template-only push is never held, and a pre-emptive tombstone (a delete of an id the hub never had) kills nothing and carries no cause, so neither a re-enable after an off period full of scratch nodes made and deleted nor a template save right after a Clear Completed whose kills had shrunk the threshold asks to confirm deletions nobody made (the August "link 4", and 4.4's M3).
- **`Store::apply_remote`** (with `apply_remote_with_templates` carrying the template half in the same transaction) is the whole remote side: merges with `Side::Client`, pushes NO undo entry, DROPS local undo/redo steps touching anything it changed (a step is a whole node image, so undoing across a remote change would restore fields that edit owns and then propagate the reversion), and queues nothing. It also reads the outbox's pending deletes as LOCAL TOMBSTONES — every cycle pulls before it pushes, so the hub still believes a just-deleted subtree is alive and sends it straight back; without that the rows reappear in the outline until a later cycle brings the tombstones round. EXCEPT a delete the same plan is clearing (its push was just answered, and its row not re-queued since — the `queued_at` guard decides): its answer is final. A delete that TIED on the hub loses there (strict `>`) and comes back with the live row as `current`; weighed against its own tombstone, resurrection's strictly-newer rule would refuse it, and the row would stay dead here and alive on the hub with nothing queued to reconcile them. The same rule holds for templates. **Every fallible read happens before the first change to the in-memory tree** (pending deletes, the whole template merge, the 410 path's template list): the node loop edits memory as it goes, and the only step after it is the one write, whose failure path rolls memory back — a read failing in between used to leave the node half in memory and nowhere on disk, and a retry then wrote nothing while the cursor moved. **The 410 path is `apply_snapshot`**, which re-offers every live node and every template in the SAME transaction as the snapshot's cursor (`ApplyPlan::reoffer`): split, a failure after the cursor committed left a cursor the hub could serve and nothing ever re-offered; together, a failure leaves nothing at all and the next cycle meets the 410 again.
- **The loop** (`src-tauri/src/sync.rs`) is a `std::thread` on the auto-archive precedent; WHEN it runs a cycle is decided entirely by `src-tauri/src/pacer.rs` (Phase 5.2, below): debounced 2 s after the last commit and polling 15 s idle. **Its load-bearing rule: no network I/O ever under the store mutex** — that mutex is what every keystroke's `set_text` waits on, so one hung request beneath it would freeze typing in every window for the timeout. Each cycle takes the lock only between requests — once per pulled page, once to read both outboxes, once to process the push results — and does its HTTP between them. **Each change is broadcast the moment it is committed**: `run_cycle_with` hands every delta to a callback right after its apply — each pulled page, the snapshot, the push's repairs — with the lock released, and the app's callback emits it. Holding them until the cycle ended, which with paging and 413 retries can be minutes, left windows showing the pre-page outline, where a keystroke on a remotely-changed node goes back as stale text with a fresh clock and wins. It deliberately takes no `AppHandle`, and reads its own cursor, epoch and server from the store under its first lock — the caller hands it only `Secrets`, the keychain's two values. It returns a `Cycle`: the notice, the page and 413-halving counts the tests read, `seeded` / `bootstrapped`, and `come_back_now`, which the loop answers with `nudge(Now)` (`wants_now`, with an abandoned cycle and a stale hold) — nothing inside a cycle nudges, so the mobile loop and a background flush run it as it is; `run_cycle` is the collecting wrapper that also returns the deltas. The loop itself is `drive`, free of the `AppHandle` (`run` hands it the app's cycle, flush and `nudge`), so `the_loop_goes_again_at_once_when_a_cycle_says_so` runs it with scripted cycles. That is what lets `src-tauri/tests/sync_e2e.rs` drive real stores against the real `promptflow-sync` binary. The thread's first cycle runs 3 s after launch. Around every run the thread reads (phase, epoch) under the lock before and after (`after_cycle`): a phase that moved emits `sync://config` whatever the outcome (a seed whose push then failed still announces itself), and a mass-delete hold weighed under an epoch that has since moved is not shown over the reset that configuration change made. A push body over 1 MiB whose connection is reset before a status is read is treated as a 413 and halved (`reset_means_too_large`): the hub closes on an over-limit body, often while the client is still sending, and the client sees a broken pipe, a reset, an abort — or, on macOS, an OS-level EINVAL (os error 22), which is what ureq's re-arming of the socket's send timeout gets on a socket the hub already reset (the e2e flake `a_413_halves_the_batch_and_still_syncs` was exactly that, 5 in ~100 loaded runs).
- **The triggers: `pacer.rs`** (Phase 5.2). A pure state machine — no tauri import, every `Instant` handed in — so it holds no `AppHandle` by construction and its whole behaviour is pinned by table tests with made-up instants. `Nudge` lives there (sync.rs re-exports it): `Commit`, `Now`, `ConfirmMassDelete`, and the mobile lifecycle Phase 8 will send — `Foreground` (iOS `Focused(true)` or `Resumed`; a Control Center peek gives no `Resumed`), `Background(Flush)`, `NetworkChanged`, `SetPoll`. `Schedule::DESKTOP` is a 3 s grace, a 2 s debounce and a **15 s** poll (Ryan's Q2, 2026-11-12: Phase 9's gate wants an iPad edit on the Mac within ~20 s; it was 30 s). The desktop rules are the loop's old ones exactly: a commit waits for quiet and each commit restarts the wait with no cap, `Now` and the confirmation cut it short (the confirmation for that ONE cycle), one cycle per message, the poll counted from the END of the previous cycle and OFF during a debounce. Mobile: in the background nothing runs and every trigger only marks a cycle owed (a confirmation pressed just before backgrounding is carried to the next foreground cycle), a foreground runs it on a fresh agent unless it lands within 2 s of the last cycle with nothing owed (the `Resumed` + `Focused(true)` pair). A `Flush` calls its `done` EXACTLY once — from `finish`, or from Drop with `NotRunning` — so an iOS background task waiting on it always ends; `sync::flush(deadline, done)` sends one, and `flush_loop` runs rounds of the ordinary `cycle` while this device may push and has a queue, stopping when a round says nothing more can go (it never re-uploads what the hub refuses). Every request of every round is bounded by the deadline ITSELF (`Net::until`): each is given only the time left (`timeout_global` per request) and none starts once it has passed (`OUT_OF_TIME`). An agent built with the time left at the start of a round did NOT bound the round — ureq 3's global timeout restarts with every request, so a slow pull let the push run a whole budget again (`a_slow_pull_and_a_black_holed_push_still_end_within_the_budget` saw 8.5 s for a 6 s budget that way). Only a flush that ran a cycle (`Sent`, `Failed`) counts as the last cycle's end (`Pacer::flushed`): an idle one, or one with no time to start, used to, and the foreground right after it then skipped its pull for up to a poll. `nudge` drops an undelivered nudge only after releasing the sender's lock, or a `done` that nudges would deadlock on a closed channel. `PROMPTFLOW_SYNC_POLL_SECS` (5..=600) overrides the poll — the dev and playground knob, never a user setting or a `sync.*` key. **`commands::broadcast_local` is the ONE way a local change is announced** — a command's, the menu bar's Undo / Redo, the auto-archive sweep's — and it nudges the loop; `lib.rs` is pinned (a source test whose needles are built with `concat!`, so it counts real calls and never its own text) to emit no delta of its own and to make exactly its three `broadcast_local` calls, because the menu's ⌘Z used to and reached the hub only at the next poll. The desktop sends none of the mobile triggers (window focus is not app foreground) and does not flush on ⌘Q (the outbox persists). Mobile still starts no loop until Phase 8.
- **The conflicts list** (D8, Phase 5.1). When a sync merge replaces text, the losing text is KEPT on the device, in `sync_conflicts` (device-local: never queued, exported or in a pre-join backup; kept by Seed, Join and Leave; capped at 100 entries and 8 MiB, oldest evicted, the newest always kept), written by the SAME `ApplyPlan` as the merge and the cursor, so a failed write keeps nothing and the retry keeps it once. Three causes, decided in `apply_remote_inner` / `merge_remote_templates` (`capture_node_upsert` / `capture_template_upsert`): **replaced** — a version replaces this device's own edit the hub never took (by a pull, or as the `current` of its own losing push, the push-answer race); **overwritten** — a version this device never saw, which its own edit (pending, or accepted but not yet pulled past) keeps out: when the OLDER edit reaches the hub first it is accepted there, and only the device whose newer edit overwrites it ever sees it again (Ryan's Q1: keep it on the winning device too); **deleted** — a remote delete (cascade tombstones included) of a node or template holding this device's unaccepted edit. Text and note only (template: name and body); a version whose text and note are the live ones keeps nothing, so a style-only race is silent. What "this device's edit" means lives in `sync_edit_marks`, NOT on the outbox row — a pending row is a whole node image, queued as readily for a completion, a move or a re-offer as for typing. One row per record with a local edit not yet settled: `base` (the newest clock seen from ELSEWHERE — adopted, kept for the list, or its own version settled), `local_at` (this device's newest edit, compared by IDENTITY, never by order, so an edit whose clock is behind a fast peer's is still recognised) and `accepted` ([clock, untilSeq] of its own versions the hub took). Local commits write it from the before/after images in memory (`content_edit`: one integer compare per keystroke) for every store with a mode, switched on OR off — an edit made while off is weighed exactly like any other once sync is back, with its true base. A push's answer records what the hub took (`sync::accepted_by`: `applied`, or a `current` with that very content at that very clock) BEFORE its repairs merge, so the echo of the user's own first draft (a partial merge: their text, another device's completion) is never kept as another device's while they type on; and a mark outlives its outbox row until a pull passes the push's sequence, so an older concurrent edit that reached the hub just before an accepted push is still kept when it arrives (the mirror of the push-answer race). Anything adopted or kept is "seen" from then on, so a second copy never keeps it twice nor brings a dismissed entry back. Seed and Join drop the marks. **Known limits** (design-accepted; each reproduced by a probe in the Phase 5 review): (1) **any push answer this device never READ** — a network error or a timeout after the hub committed, a cycle abandoned because the configuration moved, an answer naming no hub or another, a background flush cut off, a crash — leaves an edit the hub accepted looking unaccepted here (its mark records no `accepted` for it). Then another device's later SEQUENTIAL edit of that node, made on top of this device's text, is kept here as "replaced" ("Your edit — replaced by a newer one…", for text the newer version contains); and with more typing here before the next cycle, another device's structure-only change (a completion, a move, a stage) arrives carrying the accepted draft, which is kept as "overwritten" — the user's own draft listed as another device's (the crash after a partial merge is one instance of this). Nothing is lost; the entries are false, and nothing on the wire says whether the hub took an unread push (no `contentBase`, Q3), so the device cannot tell. (2) **A delete from a stale device can beat an edit the hub already accepted, and then nothing is kept on either device**: the editing device's "deleted" rule fires only for an edit the hub has not accepted, and the deleting device never captures — its pending delete keeps the incoming edit out while the node is gone from its tree. It is order-dependent: when the delete reaches the hub FIRST, the editing device keeps "deleted". (A manual delete on an offline or stale device does it; the auto-archive sweep cannot, since it never runs on a joiner.) D8 is text against text; this is outside it (design §D8). (3) **In a three-device race an "overwritten" entry can name this device's edit as the winner when that edit lost too**: an older edit from device A is kept out by this device's pending edit (kept as "overwritten", "Now:" this device's text), and then a newer edit from device B replaces this device's own (kept as "replaced") — in one pulled page, or across a pull and the push answer of the same cycle. Not fixed: retracting the "overwritten" entry once this device's edit loses would be cheap, but combined with (1) — this device's edit WAS accepted, it is the one that overwrote A's on the hub, and only this device keeps A's text — it would delete the only copy of a real loss, and nothing here tells the two apart; a relabel needs a cause of its own. When B's edit really did overwrite A's, B's device keeps A's text (Q1). The panel: Settings ▸ Sync lists them in any phase, newest first (cause, age, the text as typed, its note, "Now: …"), with Copy (the whole text, written synchronously inside the click — iOS WebKit allows a clipboard write only then) and Dismiss, and Dismiss all asks in-app and then dismisses only what the panel SHOWED: `sync_dismiss_conflicts(upTo)` with the newest id it rendered, `DELETE … WHERE id <= ?` (ids are AUTOINCREMENT, never reused). A pull page commits its captures at once, but the panel re-reads only when the cycle publishes (after the push — seconds, or minutes with 413 halving), and the blanket delete this replaced removed entries nobody had seen (`dismiss_all_keeps_an_entry_the_panel_never_showed`, and qa section 13 checks the invoke carries `upTo`); `SyncStatus.conflicts` and `conflictsRev` (re-read on the REV, since a dismiss plus a capture can leave the count unchanged) are published under the store lock at every cycle outcome and every dismiss, and `reset_status` keeps them; the TopBar shows a plain cloud with an amber dot when only the list has something (the slashed cloud plus the dot when sync is also failing) and opens Settings scrolled to it. qa.mjs section 13 pins the panel (computed padding, the instant-in / fade-out hover).
- **Devices report themselves** (Phase 5.3, client half): every changes, snapshot and push request — never `/v1/health`, whose Seed / Join preflights run under an id about to be re-minted — carries `promptflow_core::wire::DeviceReport` as QUERY PARAMETERS (`label`, `model`, `appVersion`, `fieldSet`, `queued`, `replaces`; pinned by `fixtures/device_report.json`): not a body key and not a stored wire key, so FIELD_SET does not move, and an older hub ignores all of it. The hub reads it leniently and NEVER refuses a request for it. Label: the `deviceLabel` setting, else "Mac" or "iPad" / "iPhone" from the model; model: `sysctlbyname` (`hw.model` on a Mac, "Mac17,6"; `hw.machine` on iOS; `SIMULATOR_MODEL_IDENTIFIER` in the simulator) — a hardware id, not a marketing name; app version: the crate's, pinned to `tauri.conf.json`'s. A push reports the queue LESS what it carries (recomputed at every 413 halving). A Seed or a Join re-mints the device id and records the old one in `deviceRetired` in the same transaction; it rides every report as `replaces` until a request carrying it has been answered, and the hub deletes those rows, so a device that left sync with deletes held and came back is not shown holding them forever.
- **The hub's status surface** (Phase 5.3; the contract FLEET builds to is *The status surface — contract v1* in the mobile plan — never rename a key or change a null rule without amending it there first). A second, tokenless, READ-ONLY listener inside `promptflow-sync` (`crates/pf-sync-server/src/status.rs`): `GET /health` (service, database + a fixed-phrase `database_error`, apps / `apps_newer` — a device seen in 30 days writing a newer field set — version, protocol, field_set, started_at) and `GET /stats` (database counts and bytes, `last_sync_at`, 14 `days` of `{date, syncs, conflicts}` in the mini's local time, `totals`, `devices` with label / model / app version / field set / last push and pull / behind / queued / held_deletes, `requests`, `integrity`). Counts and timings only: never node text, notes, template names or bodies, tokens or anything from the config — `StatusState` holds no `Config`, `status.rs` is source-scanned for `payload` / `Config` / `bearer`, and a canary test runs through the real binary. Reads never take the `Hub` mutex: a fresh read-only connection per request, one read transaction, a 2 s timeout. A request carrying `cf-ray` or an Access assertion gets 404. A SYNC is a successful push in which at least one op WROTE something or LOST an edit (a refused op re-sent every poll, an identical re-offer and a template the hub refuses are not syncs); a CONFLICT is such a push in which an edit lost to a newer one the hub already held whose losing clock the hub had NEVER accepted for that record (`seen`, over the oplog — which is why the oplog must never be truncated without replacing this rule), so "moved here, typed there" (a whole image's untouched group) is not one, and the count depends on arrival order exactly as the contract defines it (Q3: accepted; no `contentBase`). Conflicts ride the same statement as their sync, so a day's conflicts never exceed its syncs. `integrity` is all-time per database and counts every refusal (a row re-sent every poll counts each time); `requests.count` is every request the sync listener answered, health and refused ones included; `held_deletes` is the live nodes the device's last 428 would kill, cleared by its next successful push, a `queued=0` report or `replaces`. Config: `status_bind` (one address or several; default 127.0.0.1) and `status_port` (default 9274; 0 = off), interpreted leniently, each refusal a log line that never stops the hub — a refused ADDRESS (0.0.0.0, ::, anything but loopback or Tailscale 100.64.0.0/10 / fd7a:115c:a1e0::/48) drops that address's listener; a refused PORT (below 1024, 9000–9010, or the sync port) drops EVERY status listener, since they all share it. The port is resolved first, the default included, and only then judged: `port = 9274` with no status keys is refused like an explicit `status_port = 9274` (`--check-config` says 2), where it used to pass the check and leave a status listener retrying EADDRINUSE on the sync port forever. The key NAMES stay under `deny_unknown_fields`. Each listener binds after the sync port, retrying with backoff (Tailscale may come up later) and logging "status surface bound to …" — never the words "listening on", which the e2e harness waits for. **`promptflow-sync --check-config`** is parsed before anything else (the config load exits 0 on any error, which launchd reads as "stop restarting me"): 0 all good, 1 the hub would not start, 2 a status setting is refused; it never opens the database.
- **Seed and Join: the phases** (step 4.2; `store::SyncPhase`, derived from cached `sync.*` settings — `sync.mode` `seed`|`join`, `sync.seeded`, `sync.bootstrapped`, `sync.hub_id`, `sync.restore_gen`, `sync.epoch`, `sync.attention`). Unconfigured (no mode) → **SeedPending** → Seeded, or Unconfigured → **JoinPending** → Joined; a hub this device does not know → **NeedsAttention**; **Leave sync** returns any phase to Unconfigured (it clears the mode, the seed and bootstrap marks, the cursor, the hub id and generation and the attention; keeps the outline and the outbox journal; switches off). There is NO "enabled with no mode" phase any more: a pre-4.2 store — Ryan's included (`sync.enabled=0`) — reads as Unconfigured and syncs nothing until it seeds or joins, and `set_sync_enabled(true)` refuses a store with no mode. `Store::configure_sync(expected, Seed | Join | Leave)` is compare-and-set on the phase the caller showed ("changed in another window"); every configuration change — those three and a switch on or off — bumps the epoch, and `sync://config` tells every window to re-read. **Seed** (desktop only; refused until `focusOrderMigrated` is set, so the Mac's pane order cannot be skipped) queues nothing. The first cycle GETs `/v1/health` with no lock and refuses unless `latestSeq == 0` — an empty LOG: a tombstone-only hub stays refused, because its tombstones would come back as the `current` of the seeder's matching upserts and delete them — and `fieldSet >= FIELD_SET`, in words that NEVER suggest Join (a refused seed is exactly when a Join would wipe the only good copy); then `seed_for_hub`, in ONE transaction, purges both outboxes (Ryan's 2,306-row delete journal against a fresh hub would arrive as pre-emptive tombstones), deletes the stale cursor, re-mints the device id, records the hub's id, queues every live node parents-first and every template, and sets `seeded`, and the same cycle carries on as Seeded. The Settings button runs the same health check before configuring, so a refusal is said at once. **Join** (desktop or mobile) GETs health first and refuses a hub with no live nodes (which would also stop the Mac ever seeding it) or an older one; its confirmation, in-app and never `window.confirm`, states both counts, the templates and the backup path. The Join is tied to the hub its preflight weighed: `configure_join` hands the configure that hub's id, its restore generation and the URL it checked; the configure refuses if the saved server has moved since (touching nothing — not even a backup) and records that hub, and the bootstrap takes a snapshot from no other ("the hub changed while this device was joining"). Then BACKUP FIRST — the whole outline (every node: `backup_roots` adds a root for anything no root reaches) and every template to `<store dir>/Archive/pre-join-<ts>.json` (fsynced before the wipe commits), the same whole-store `promptflow.outline` document an export writes (`archive::whole_store_document`, outline plus `templates`), so Settings ▸ Data ▸ Import Outline… restores BOTH from it (templates added or updated, never deleted — see *Export/import/archive*) — aborting if that fails; then `persist::wipe_for_join` in ONE transaction, never through `commit` (with the URL set, a delete there journals every node as a junk tombstone): whole tables — nodes, both outboxes, templates, never a walk from the roots (bug #11) — every `sync.*` key but the URL and the Access client id, then the join mode, a fresh device id, the bumped epoch, `promptTemplatesSeeded=1` and `focusOrderMigrated=1`; memory and undo cleared, and a delta deleting every id. While JoinPending every commit queues, import is refused ("joining — waiting for the hub"), and the outline shows a joining banner. The first cycle fetches `/v1/snapshot` (no lock), `apply_bootstrap` merges it with the cursor, the hub id and `bootstrapped` in one transaction (delta origin `sync-bootstrap`; a snapshot that names no hub is refused), and the cycle returns `come_back_now` WITHOUT pushing — what was typed since the wipe goes up on the next one. A push needs a `PushPermit` that only `Store::may_push` mints (switched on, and Seeded or Joined); every lock after a cycle's first compares the epoch and abandons the cycle (`CycleError::Abandoned`) if it moved, so nothing fetched for the old configuration lands in the new one. The welcome outline is written only to an EMPTY store that was never configured (no mode AND no URL) and never on mobile; the auto-archive sweep never runs on a store in join mode (the seeding Mac is the only archiver); the server URL cannot change while a mode is set (`Store::set_server`). A store an older build left `sync.enabled=1` with no mode is made plain Unconfigured once, at open. Settings ▸ Sync offers Seed and Join only while its fields show the SAVED server (they act on it), drops unsaved fields and closes any open confirmation on every `sync://config`, and closes a confirmation whenever the phase it was asked in changes; a window's LAUNCH reads only the phase (`sync_phase`, no keychain), and the full config (`sync_get_config`, async) only when Settings opens. Known limits, by design or by scale: a template editor left open across a Join can still save afterwards — the save under a vanished id creates a fresh template, which is queued and reaches the hub (nothing typed is lost, though the Join's confirmation said this device's templates would be replaced); and two desktops seeding the same empty hub inside one cycle are not guarded hub-side (the empty-log check is the client's, across separate requests — only the Mac seeds, and Ryan has one).
- **The hub's identity and restore generation** (FIELD_SETs 4 and 5): the hub mints a random UUID into its `meta` table for a NEW database only — no id yet and an empty log; a database that held data before identities existed (the corrupt August one on the mini) keeps none, open after open, so nothing can seed or join it until it is reset — and names it, `hubId`, on health, a changes page, a snapshot and a push response, beside `restoreGen` (an integer in `meta`, absent = 0, read per answer) — sibling keys older peers ignore. The id lives in the FILE, so a restart, a redeploy or a database restored from a backup keeps it, and a reset (a fresh file) has a new one. **`promptflow-sync --mark-restored`, run on the stopped hub's restored database, is the MANDATORY last step of any restore from backup** (the procedure is written into `deploy/sync-backup.sh`): it gives the database a restore generation it has never had, because a restored log reuses sequence numbers and a device whose cursor it can still serve would otherwise pull on as if nothing had happened and never re-offer what the restore lost. The new generation is `max(stored + 1, now in ms)`, never just `stored + 1`: the generation lives in the restored file, so restoring the same backup twice handed out the first restore's generation again and a device that had recorded it carried on (clients compare generations for equality only, so any fresh value works; it is not a count). It refuses — exit 1, nothing created — a path with no database (opening it used to mint a fresh hub, a new `hubId`, turning a restore into a reset) or a file with no hub tables, and exits 1 rather than 0 on a config it cannot load (pinned by `restoring_the_same_backup_twice_*` in the scenarios and the e2e suite, `mark_restored_refuses_a_missing_database_and_creates_nothing`, and the binary test). A device records the id and the generation at seed and at bootstrap, and every answer is weighed (`weigh_answer`): the same id and generation carry on; the same id with ANOTHER generation is a restore — merge the snapshot and re-offer every node and template in one transaction with the cursor and the new generation, exactly as a same-hub 410 (which still means a restore too), for Seeded and Joined alike, which also catches a device served because another device re-offered first and regrew the log past its cursor; a DIFFERENT id is a reset — NeedsAttention (`sync.attention`: the reason and the way out — Leave sync, then seed again on an empty hub, or join again), a stop that pulls and pushes nothing until the user leaves, whether the new log 410s the cursor or can serve it; and an answer that names NO hub (an older build serving the same database, say) fails that cycle only — nothing sent, nothing recorded, and the next answer that names the right hub simply carries on (a stop an earlier build recorded for that is dropped at open). Not caught: a restore whose `--mark-restored` was skipped, where the restored log can still serve a device's cursor.
- **Secrets never touch the repo or the sqlite file.** The bearer token and the Cloudflare Access client secret live in the login Keychain, read through the `security` CLI, and every item name comes from ONE function, `sync::keychain::service(kind)` (the iOS Keychain, Phase 8.1, is to use the same names). Only the INSTALLED app — a release build on the computed default store path with no `PROMPTFLOW_STORE`, decided once at launch by `keychain::launch_identity` (tested whole; it compares computed paths and canonicalizes nothing for the installed app, and hashes the CANONICAL path of any other store; `PROMPTFLOW_STORE` is read with `var_os`, so a non-UTF-8 value is honoured rather than falling back to the default store) — uses the legacy names `pf-sync-bearer` / `pf-sync-access-client-secret`, the same items `scripts/sync-status.sh` reads; every other process — a debug build, a `PROMPTFLOW_STORE` run, a playground or a copied store — uses `<name>@<first 12 hex of sha256(canonical store path)>`, or `@$PROMPTFLOW_KEYCHAIN_NS`, so a dev run can neither read Ryan's bearer nor overwrite it, and its panel's "· set" describes its own item. Such a process also refuses a sync URL that is not on this Mac (localhost, 127.x, ::1) unless `PROMPTFLOW_ALLOW_REMOTE_SYNC=1` (`keychain::check_url`, in `sync_set_config`, the Seed / Join preflights and every cycle's start). Tests compute the names and never run `security` — under `cfg(test)` the keychain's read and write are stand-ins that fail the test that reached them. The URL and the Access client ID (not secret) live in the `settings` table.
- **Testing, three layers, deliberately — and a playground.** `crates/pf-sync-server/tests/scenarios.rs` drives the real router in-process through the T1–T25 matrix with fake devices (T19–T25 are templates and byte-capped pages; after them come the hub's identity, the tripwire's kills-only rule, and the status surface: device reports, syncs and conflicts per day, the `seen` rule, holds, the golden contract-v1 key sets, the secrets canary, a status read while a push holds the hub), and `tests/binary.rs` drives the BUILT binary (`--check-config` exit codes, a status address that does not exist, a held status port, the default status port on the sync port, `--mark-restored` on a missing database); `src-tauri/src/store.rs` covers what only exists on this side (outbox coalescing, undo dropping, clock classes, the template outbox and the save guards, the sync phases, Seed / Join / Leave and their gates); `src-tauri/tests/sync_e2e.rs` is the seam — real stores, real binary, real HTTP. Its `Device::new` writes the Seeded state directly (mode, seeded, the hub's id) so any number of devices can share one hub; `Device::fresh` is a never-configured store that goes through the real Seed or Join; `HubProcess` can `reset`, `save_db`, `restore_db` and `mark_restored` its database on the same port, and reach under it with `with_db_stopped`; `FakeHub` answers health as an older hub would. Its `HubProcess` also runs a status listener on a port of its own (chosen while holding both) and reads it tokenless (`stats()`, `status_health()`), so the conflicts-list races assert the hub's own `conflicts_14d` beside each device's list. The e2e suite is what found both merge bugs listed above, so treat a new sync behaviour as untested until it has a test THERE. **The playground** (`scripts/sync-playground.sh`, driving `src-tauri/examples/sync_playground.rs` one device per invocation) runs a local hub and isolated stores — never Ryan's store, keychain or hub: an absolute directory never under the real `~/Library`, a loopback hub on an allowed port, a keychain namespace nothing reads, `PROMPTFLOW_ALLOW_REMOTE_SYNC` refused. `check` is the Phase 5 check, unattended (a scripted conflict in both orders lands in the right device's list, a completion against a retype keeps nothing, the hub's view, the privacy grep; the transcript is kept under `target/sync-playground/`); `adopt` makes a COPY of a store a fresh playground device and `verify` compares the hub's snapshot with a store per id (Phase 6's dry run and 9.1's rehearsal); `gui DEV` is attended only.
- **Deploying the hub**: `scripts/sync-deploy.sh` (`--install` first time, `--status` to look). It builds here and ships the binary because the mini has no rust toolchain, and it scps to a TEMP name then `mv`s — never over the running binary, which on Apple Silicon kills the process on text-page invalidation. Before the move the NEW binary reads the live config with `--check-config` (1 aborts and removes the upload; 2 warns), and the binary it replaces is kept as `promptflow-sync.prev`, so a rollback never reaches back to August's (which names no hub identity, so every 4.2+ client refuses it). `--status` adds the status surface (9274: listening, loopback and each `status_bind` address) and the application firewall's state, read-only. **The status keys go in through the script, never by hand**: `--status-bind IP` / `--status-off` (status_port = 0 — the rollback for a status problem) pipe `deploy/set-status-key.sh` to the mini, which backs the config up, writes the key, runs the installed binary's `--check-config` and restarts only on 0 — a mistyped KEY exits the hub 0 and launchd never restarts a clean exit. **Deploy order** (Phase 6.2): deploy the new binary with NEITHER status key (an older binary exits 0 on a config holding one); check it (`/health` there answers `database: "error"`, "no hub identity", until the Phase 6.3 reset — expected); `--status-bind <tailnet IP>`; read 9274 from this Mac; on any rollback remove the keys FIRST. `scripts/sync-status.sh` asks through the tunnel, so a green answer proves the whole chain rather than just a live process, and then reads the tailnet status surface; `--stats URL` reads only a status surface (a playground's, say) and requires the URL. **The mini is shared production hardware running SPARC**: nothing in any of this may go near ports 9000–9010, Postgres, or `com.calumix.sparc.*`.
- **A new wire field needs a hub redeploy before any client syncs it.** The hub stores each node as JSON but round-trips every payload through its OWN `WireNode`, so an older hub binary silently DROPS a key it doesn't know — and the client then adopts the hub's stripped copy. Adding `stage` (structure group, written only when non-default, decoded leniently) is the live case: the hub running on the mini predates it, so redeploy it — after the §10.4 reset it already needs — before sync is turned back on. A new enum VALUE is the same trap one level down: the lenient decode means a hub that predates `building` reads it as `planning`, which is the default and so is not even written back — the node silently loses its stage on the round trip. `prefersExecuting` (structure group, written only when true) is the same case again, one key later. Templates are the same trap one level up: a hub that predates FIELD_SET 3 ignores `templateOps` (requests have no `deny_unknown_fields`), so the client's template rows stay queued — its notice says so — and that hub's snapshot carries none; and it 400s any push over its 2 MB default body limit. Since 4.2 the check is mechanical at the two moments that hand a hub everything at once: Seed and Join refuse a hub whose `fieldSet` is below the client's `FIELD_SET` (or that names no `hubId`) with "redeploy it first". A pre-4.2 database that holds data names no `hubId` even under a current binary — reset it first.

## Git

Default branch `main`, remote `git@github.com:RyanDivigalpitiya/PromptFlow-Tauri.git`;
per-phase commits, pushed to origin. End commit messages with the `Co-Authored-By`
trailer.
