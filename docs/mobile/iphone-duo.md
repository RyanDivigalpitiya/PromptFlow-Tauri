# PromptFlow on the iPhone Duo

The iPhone Duo (Apple's foldable iPhone, October 2026, iOS 27.1+) runs the same universal iOS app as the iPad and the iPhone Air (bundle `com.ryandiv.promptflow-mobile`). This is Phase 15's account of it, written when the mobile release plan closed on 2026-12-12 after a week of real use on the Duo, the iPad and the Mac. The design, the measurements and the review behind it are in the workspace's `Claude/working-memory/phase-specs/phase15/` (on Ryan's Mac only) and the archived hub dev plan. Apple's own Duo material, sourced 2026-12-02, is at `~/SPARC/SPARC_SHARED_RESOURCES/SPARC_DESIGN_SYSTEM_IOS/docs/apple/`.

## Toolchain

- **Duo builds come from Xcode 27.3 beta 2** (`/Applications/Xcode-beta.app`) through `scripts/ios-x27.sh`. Xcode 26.6 could not install onto the Duo at all (its developer disk image has no variant for the Duo's chip), and an app built with an iOS 26 SDK runs letterboxed in compatibility mode. `ios-x27.sh` refuses an app linked against an SDK older than 27.1.
- **Tauri's CLI ignores `DEVELOPER_DIR`**: cargo-mobile2 runs `xcodebuild` with a stripped environment, so the build silently comes out of the `xcode-select` Xcode. `ios-x27.sh` puts an `xcodebuild` shim first on PATH instead, builds into its own cargo dir (`src-tauri/target/xcode27`), and prints the SDK proof read back from the built app. Never trust the environment: prove the SDK from the app (`plutil -extract DTSDKName raw …/Info.plist`).
- **The Mac's default Xcode became 27.2** on 2026-12-03 (the App Store auto-updated Xcode 26.6 away). The iPad's and the Mac's builds come from it; an Xcode 27.2 build of the shipped code passed every simulator check and the Mac's suites. `simkeys.swift` finds SimulatorKit in the active Xcode (Xcode 27 keeps it under `Contents/SharedFrameworks`).
- **Install and launch** (the phone unlocked): `scripts/ios-x27.sh --device --release`, then `DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer xcrun devicectl device install app --device <UDID> <app>` and `… device process launch --terminate-existing --device <UDID> com.ryandiv.promptflow-mobile`. Pass `DEVELOPER_DIR` on every `devicectl` call. A launch with `--environment-variables '{"PROMPTFLOW_STORE":"<leaf>.sqlite","PROMPTFLOW_DEMO_SEED":"1","PROMPTFLOW_SPIKE":"1"}'` runs on a scratch demo store with the recorder; relaunch with no environment afterwards so the app is back on its real store.

## The Duo, measured

Measured on the simulator (iOS 27.3) and confirmed on the device. `viewport-fit` is `auto`, and `env(safe-area-inset-*)` is 0 in every pose:

| Pose | Window (pt) | Insets t/l/b/r | Page (CSS px) | Layout |
|---|---|---|---|---|
| Closed (the outer display) | 466 × 678 | 0 / 0 / 34 / 84 | 382 × 644 | the iPhone's: the focus pane a drawer, full-screen sheets |
| Open, held like a book (wide) | 951 × 669 | 0 / 0 / 34 / 84 | 867 × 635 | the iPad's: the pane in the grid as a sidebar, Settings' popover, the centred template sheet |
| Open, turned tall | 669 × 951 | 82 / 0 / 34 / 0 | 669 × 835 | the drawer, centred sheets |
| Partly folded | as open | as open | as open (no resize) | as open |

- **The status bar is a column on the outer display's right edge** (84 pt). WebKit keeps the page clear of it, but `100vw` is the WINDOW's width (466 against a 382 page), so mobile CSS takes the page's width from `--pf-vw` instead and `mobileCss.test.ts` bans a bare `100vw` in any rule that can apply on mobile.
- **The inner display ignores the iPhone's portrait-only plist**, as Apple says it does; the outer display honours it.
- The app resizes in place as the phone opens and closes, with no reload.

## Layout by width

A phone page is laid out by its width, live (`src/lib/platform.ts`). Below **700 px** the focus pane is the iPhone's overlay drawer, and from 700 it is the iPad's in-grid sidebar. Below **600 px** Settings and the template editor are full-screen, and from 600 they use the iPad's popover and centred sheet. So the open Duo turned tall (669) keeps the drawer, as Apple's own split view does at that width, but has centred sheets. `PHONE_REGULAR_LAYOUT = false` reverts to the iPhone layout at every width. The pane's open state at regular width is the persisted preference; the drawer's is session-only, and an open sidebar becomes an open drawer when the phone closes, except while editing. What stays with the phone idiom whatever the width: Undo at every width, the keyboard toolbar's order, the hide key ending an edit, the hidden shortcut hint, and the row actions (since 2026-12-04 the phone's rows have no +, zoom or ⋯ — their actions are on the keyboard toolbar, and holding a row starts Select).

**The outliner's PROJECT / STAGE / PHASE chips** show from that same 700 px line (Ryan, 2026-12-19): with the phone unfolded and held wide, and only then. They appear and go as the phone turns or folds, with no reload (`trackerChipsShown`, `src/state/tracker.ts`). Nothing else of the Project Tracker comes with them.

## Nothing lost across a fold

- **The outline keeps its place** when the width changes (phone only; it stands down while a field is focused, when the caret follow owns scrolling).
- **An edit survives the phone opening and closing**, even on a new empty row. The native keyboard payload carries `sinceResize`, so a keyboard hide within 1500 ms of a window-bounds change never arms gate 4's G4-1 end, and an armed end is disarmed by the page's width changing inside its grace. A close's lone hide comes 30–40 ms before the window moves, so the width rule catches closes; the look-back catches turns and opens.
- The keyboards span their screens (the outer one covers the status column too), and UIKit re-posts the keyboard for the new screen, so the keyboard model needed no change.

## The checks

`scripts/sim-duo-check.sh` makes its own Duo simulator device, installs an `ios-x27.sh --sim` app and gates `sdk`, `launch`, `safe-outer`, `open-wide`, `turned-tall`, `close-layout`, `keep-state` and `keyboard-inner` (`docs/mobile/phase15-gating.json`, pinned by `src/spike/duoCheck.test.ts`). `scripts/sim-duo-pose.sh` sets the simulator's pose headlessly through a UI test (`scripts/duo-pose/`, `XCUIDevice.shared.hinge`, angles in radians; reach 0 and π from at least 10° away). `simkeys` reaches the outer display with `SIMKEYS_SCREEN_ID=1` (its default target reaches only the inner display). Screenshots need `--display=<id>`, and the TVOut, CarPlay and Resizable ports hang, so time-limit each. qa section 27 holds the Duo's pages and a live resize sweep.

**A known intermittent in `keyboard-inner`** (one run of three on 2026-12-19, the same app each time): on the turn, iOS sometimes hides the keyboard about 27 ms BEFORE the window's bounds change rather than just after. G4-1's end is then armed, and disarmed by the keyboard coming back (`kb-end` reads `["keyboard"]`, 34 ms later); the edit was kept every time. The check still says the turn must arm nothing, so it reads FAILED. Re-run it only when the FAIL line shows exactly that verdict and the step after it, the edit kept across the turn, is ok; a `kb-end` of `ended` is a real failure.

## Not done, carried to a later release

- **Partly folded layout (15.4).** Nothing keeps controls off the crease yet. Measured: the book pose's crease band is page x 455.5–495.5 (UIKit reports it through `-[UIView reservedRegionsOfKind:options:]`, iOS 27.1+, and re-runs `layoutSubviews` when it changes), and the keyboard toolbar's buttons can sit in it. Held tall, the fold is horizontal at page y 373.5–413.5. The simulator cannot reach the tabletop pose headlessly. A working DEBUG reader is on the unpushed branch `wip/p15-measure` (`b135651`).
- **Edge-swipe for the focus pane** (shelved by Ryan, 2026-12-03): swipe in from the left edge to open it and swipe it closed at every width. Today the left-edge swipe is Phase 11's back swipe, and the swipe-to-close is the compact drawer's only.
- **Live updates (Phase 14)** are built on `feat/mobile-p14` but were never merged or deployed: the 30-second poll has served three devices without complaint.
- **Found at the close-out, not fixed:** the empty focus pane on a phone still says "Pin a node from its ⋯ menu", though the phone's rows no longer have ⋯; `sim-phone-check.sh`'s gating `touch` group still drives the phone's row menu and will fail until it is rewritten for the toolbar; on touch, the focus pane's handle and disc tap areas reach only 12 px into the 24 px gaps between rows; in `src-tauri/src/platform/ios.rs`, `read_pasteboard_text` sits under `haptic_lift`'s doc comment.
- The Duo sync rehearsal against a local hub was never built; the Duo paired with the real hub directly and has synced for a week.
