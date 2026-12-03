//! The soft keyboard's geometry (mobile plan 12.2; design-p12 §4.1, D12.1, D12.2): pure data and
//! arithmetic, NOT cfg-gated, so the Mac's `cargo test` pins what the iPad decides.
//!
//! `platform/ios_keyboard.rs` observes UIKit's keyboard notifications and hands this module the
//! keyboard's end frame, the screen and the web view's container — EVERY rect in SCREEN
//! coordinates, so the one translation (the container's `convertRect:toCoordinateSpace:` the
//! screen's space) is the caller's, and a Stage Manager window whose origin is not the screen's is
//! judged here (the conversion's effect is what `a_stage_manager_window_is_judged_in_screen_space`
//! pins). Three answers come out of it, all from ONE call the handler makes (`judge`, review R14):
//!
//! - **docked**: the end frame, clipped to the screen, touches the screen's bottom within
//!   `DOCK_BOTTOM_TOL` and covers `DOCK_MIN_WIDTH_FRAC` of its width — judged against the SCREEN,
//!   never the container, so a tiled half-width window under a screen-wide keyboard sees it docked;
//! - **soft**: docked and at least `SOFT_KEYBOARD_MIN_PX` tall on screen (a hardware keyboard's
//!   bar is docked and shorter);
//! - **overlap**: how much of the CONTAINER the docked keyboard covers, which only drives the
//!   resize (a window wholly above the keyboard has none, and still gets the toolbar).
//!
//! The page learns all of it from ONE event, `input://keyboard` (`KeyboardPayload`), emitted after
//! the web view's frame is set.

/// The one event the page learns the keyboard from (`src/lib/api.ts` `onKeyboard`).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const KEYBOARD_EVENT: &str = "input://keyboard";

/// The soft keyboard's floor, in page px: a docked frame shorter than this is a hardware
/// keyboard's bar (the iPad's emptied assistant bar is ~46 px; gate 1 measured 1148 → 1102).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const SOFT_KEYBOARD_MIN_PX: f64 = 120.0;

/// Docked tolerances (iOS 26's glass keyboard on the iPAD; re-read from the soft probe's raw frames,
/// the Phase 12 check's step 2 — no iPhone frame has been measured: review R8, Phase 13's item): the
/// points between the frame's bottom and the screen's…
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const DOCK_BOTTOM_TOL: f64 = 2.0;
/// …and the share of the screen's width the frame must cover.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const DOCK_MIN_WIDTH_FRAC: f64 = 0.95;

/// A rect in screen points, top-left origin (UIKit's).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
impl Rect {
    fn max_x(&self) -> f64 {
        self.x + self.w
    }
    fn max_y(&self) -> f64 {
        self.y + self.h
    }
    fn is_empty(&self) -> bool {
        !(self.w > 0.0 && self.h > 0.0)
    }
}

/// What the page receives on `input://keyboard` (`src/lib/keyboardModel.ts` `isKeyboardPayload`).
/// `overlap`, `height` and `duration` are numbers with a fraction on the wire (`400.0`), `curve`
/// and `seq` integers — the literal `the_payload_serializes_to_the_pinned_literal` holds is the
/// string qa sends, so the two suites meet there.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq)]
pub struct KeyboardPayload {
    /// "show" | "change" | "hide" (`phase`).
    pub phase: &'static str,
    /// The docked keyboard's overlap with the window's container, in points (0 when undocked).
    pub overlap: f64,
    /// The end frame's height on screen (0 when hidden).
    pub height: f64,
    /// The keyboard's animation, in ms.
    pub duration: f64,
    /// UIKit's raw animation curve (7, private, for the keyboard).
    pub curve: i64,
    pub docked: bool,
    /// `UIKeyboardIsLocalUserInfoKey`: false when the keyboard belongs to another app in
    /// multitasking (absent → true).
    pub local: bool,
    /// Whether a HARDWARE keyboard is connected (gate 4's G4-1), as GameController has it —
    /// `GCKeyboard.coalescedKeyboard`, or its last connect notification (`hardware_keyboard`) —
    /// read when the payload is built; `null` when GameController could not be asked. It is what
    /// tells the soft keyboard's own hide key (no hardware keyboard: the page ends the edit, as the
    /// toolbar's Dismiss does) from the folio attached mid-edit (one is: the edit goes on, typed on
    /// it), whose hides the page otherwise sees alike. A connect or disconnect while the keyboard
    /// is known sends the payload again (`must_tell`), so a late connect reaches the page.
    pub hardware: Option<bool>,
    /// Milliseconds since the previous payload the page was sent (`since_ms`; `null` for the first),
    /// measured here, where the notifications arrive, never across the IPC (gate 4's G4-1). The soft
    /// keyboard's own hide key posts its hide ALONE — on Ryan's iPad every lone hide came 237 ms or
    /// more after the last keyboard event, the hide key's 399 ms or more — while iPadOS's own hides
    /// that follow a frame change come straight after it, in the same
    /// transaction: a Stage Manager window dragged with the keyboard up (14–15 ms, and the keyboard
    /// shown again 1–1.5 s later, when the drag ends), the folio attached (24 ms), a leaving of Stage
    /// Manager (8 ms). The page ends an edit only at a hide that came alone.
    pub since: Option<f64>,
    /// A process-wide counter: the page drops a payload that is not newer than the last.
    pub seq: u64,
    /// DEBUG builds only (`None`, and so absent from the JSON, in a release build): UIKit's own
    /// hardware-keyboard mode at the payload, `+[UIKeyboard isInHardwareKeyboardMode]` (private,
    /// the trace's `hw=`), so a device re-check reads GameController's answer beside UIKit's.
    #[serde(rename = "uikitHw", skip_serializing_if = "Option::is_none")]
    pub uikit_hw: Option<bool>,
}

/// What is emitted on `input://keyboard` (Phase 15, D15.6): the pinned `KeyboardPayload`, and beside
/// it `sinceResize` — the milliseconds since the WINDOW's bounds last changed, as the keyboard handler
/// saw them (`since_resize_ms`), absent until a change has been seen. Kept apart from the payload so
/// its pinned literal (and qa's, which is the same string) stands as it is: with no change seen the
/// emit serializes to that literal byte for byte.
///
/// Why (G4-1 across a display move, measured on the iPhone Duo simulator, design-p15 §2b): a lone hide
/// the page would take for the hide key comes with every turn of the open Duo between wide and tall,
/// about 1 ms after the window's bounds change that native code sees (tao's `Resized`, 4–5 ms before
/// it) and 49–133 ms before the page's first resize — so the page can only look BACK, and native code
/// is where the bounds change is seen first. (On a close the lone hide comes BEFORE the bounds change —
/// the window is still 951 × 669 at it — and the page's own resize, 148–157 ms later, is what disarms
/// it: `state/keyboard.ts`.)
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq)]
pub struct KeyboardEmit {
    #[serde(flatten)]
    pub payload: KeyboardPayload,
    /// Milliseconds since the window's bounds last changed (`since_resize_ms`), to a tenth; `None` —
    /// and so absent — before any change was seen.
    #[serde(rename = "sinceResize", skip_serializing_if = "Option::is_none")]
    pub since_resize: Option<f64>,
}

/// The window's bounds as the keyboard handler last saw them, and when they last CHANGED, on the
/// handler's monotonic clock (Phase 15, D15.6): the emit's `sinceResize`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoundsClock {
    pub bounds: Rect,
    /// When the bounds last changed; `None` while they never have (the first sight is no change).
    pub changed_at: Option<std::time::Duration>,
}

/// Whether the window's bounds changed: an origin or a side moved by half a point or more (a turn of
/// the open Duo swaps the sides; a close or an open puts the app on the other display; a Stage Manager
/// window is resized). A re-layout at the same bounds — the container after the keyboard's own frame
/// change — is none.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn bounds_changed(then: Rect, now: Rect) -> bool {
    !((then.x - now.x).abs() < 0.5 && (then.y - now.y).abs() < 0.5 && (then.w - now.w).abs() < 0.5 && (then.h - now.h).abs() < 0.5)
}

/// The clock after the handler saw the window's bounds `now` at instant `at` (every keyboard
/// notification, every re-judgment): the first sight records the bounds with no change (a launch is no
/// display move); a change records them and moves `changed_at` to `at`; the same bounds again leave
/// the clock as it was.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn note_bounds(clock: Option<BoundsClock>, now: Rect, at: std::time::Duration) -> BoundsClock {
    match clock {
        None => BoundsClock { bounds: now, changed_at: None },
        Some(c) if bounds_changed(c.bounds, now) => BoundsClock { bounds: now, changed_at: Some(at) },
        Some(c) => c,
    }
}

/// The emit's `sinceResize`: the milliseconds since the window's bounds last changed, to a tenth
/// (`since_ms`'s rounding); `None` before any change was seen.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn since_resize_ms(clock: Option<BoundsClock>, now: std::time::Duration) -> Option<f64> {
    since_ms(clock?.changed_at, now)
}

/// Whether a hardware keyboard is connected, for the payload's `hardware` (gate 4's G4-1), from
/// GameController's two readings: `coalesced` — whether `GCKeyboard.coalescedKeyboard` answered a
/// keyboard (`None`: GameController could not be loaded or asked) — and `noted`, its last
/// `GCKeyboardDidConnect` (`Some(true)`) or `…DidDisconnect` (`Some(false)`) notification. Either
/// saying a keyboard is there is enough: the answer the page acts on is "none", and a wrong "none"
/// ends an edit under the folio, while a wrong "one" only leaves the hide key as it was before. With
/// no answer from GameController the reading is `None`, which the page never acts on.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn hardware_keyboard(coalesced: Option<bool>, noted: Option<bool>) -> Option<bool> {
    coalesced.map(|c| c || noted == Some(true))
}

/// The payload's `since` (gate 4's G4-1): the milliseconds between the previous payload sent and
/// this one, to a tenth, from the two instants' offsets on one monotonic clock; `None` for the first
/// payload (no previous) and for an instant before the previous (never negative).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn since_ms(prev: Option<std::time::Duration>, now: std::time::Duration) -> Option<f64> {
    let d = now.checked_sub(prev?)?;
    Some((d.as_secs_f64() * 10_000.0).round() / 10.0)
}

/// Whether a re-judgment must be sent to the page (`ios_keyboard::rejudge`): an answer it was sent
/// changed (`differs`), or the hardware keyboard reading did (gate 4's G4-1: GameController's
/// connect or disconnect, which runs a re-judgment, so a keyboard that connects after the hide it
/// caused still reaches the page while it waits to end the edit).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn must_tell(sent: (Judged, Option<bool>), now: (Judged, Option<bool>)) -> bool {
    differs(sent.0, now.0) || sent.1 != now.1
}

/// UIKit's `UIViewAutoresizingFlexibleWidth` (1 << 1) and `UIViewAutoresizingFlexibleHeight`
/// (1 << 4); `ios_keyboard` holds them to objc2-ui-kit's values at compile time.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const AUTORESIZE_FLEXIBLE_WIDTH: usize = 1 << 1;
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const AUTORESIZE_FLEXIBLE_HEIGHT: usize = 1 << 4;

/// Whether the debug viewport hook (the spike harness's F8, Phase 2's check) owns the web view's
/// frame, from the web view's autoresizing mask (review R7): F8 sets `UIViewAutoresizingNone` and
/// gives flexible width and height back when it clears; wry sets exactly those two. ONLY a mask
/// without flexible HEIGHT says the hook holds the frame — the keyboard's resize is a height — so a
/// harmless extra flag a later wry or tao adds (a margin, say) leaves the handler at work. Asked in
/// a DEBUG build only: a release build has no viewport hook, so it never stands down, and never
/// loses the resize or the page's event to a mask.
#[cfg_attr(not(all(target_os = "ios", debug_assertions)), allow(dead_code))]
pub fn viewport_hook_owns_frame(mask: usize) -> bool {
    mask & AUTORESIZE_FLEXIBLE_HEIGHT == 0
}

/// The page's emit as the keyboard handler holds it (`ios_keyboard`'s `EMIT`): set at every page
/// load, called once per payload, under the handler's `catch_unwind`. A plain `Mutex` would be
/// POISONED by a panic inside one emit, and from then on every emit — and every later page load's
/// `set` — would be skipped for the life of the process, with no trace in a release build: the
/// resize still working, the page never hearing of the keyboard again (review R9). The slot takes a
/// poisoned lock back (`PoisonError::into_inner`: the closure it holds has no invariant a panic can
/// break), so the next payload still reaches the page. Platform-neutral, so the Mac's tests pin it.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub struct EmitSlot<T>(std::sync::Mutex<Option<Box<dyn Fn(T) + Send + Sync>>>);

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
impl<T> EmitSlot<T> {
    pub const fn new() -> Self {
        Self(std::sync::Mutex::new(None))
    }

    /// The emit from here on (a page load's).
    pub fn set(&self, emit: Box<dyn Fn(T) + Send + Sync>) {
        *self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(emit);
    }

    /// `p` to the emit, when one is set: whether it was.
    pub fn emit(&self, p: T) -> bool {
        let slot = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match slot.as_ref() {
            Some(emit) => {
                emit(p);
                true
            }
            None => false,
        }
    }
}

/// The end frame clipped to the screen. A hiding frame below the screen comes out EMPTY (0 × 0, at
/// the screen's bottom), as WebKit clips it.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn on_screen(kb: Rect, screen: Rect) -> Rect {
    let x = kb.x.max(screen.x);
    let y = kb.y.max(screen.y);
    let r = kb.max_x().min(screen.max_x());
    let b = kb.max_y().min(screen.max_y());
    if r > x && b > y && kb.w.is_finite() && kb.h.is_finite() {
        Rect { x, y, w: r - x, h: b - y }
    } else {
        Rect { x: kb.x.clamp(screen.x, screen.max_x()), y: screen.max_y(), w: 0.0, h: 0.0 }
    }
}

/// Docked: the on-screen frame touches the screen's bottom within `DOCK_BOTTOM_TOL` and covers
/// `DOCK_MIN_WIDTH_FRAC` of its width.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn is_docked(kb: Rect, screen: Rect) -> bool {
    let o = on_screen(kb, screen);
    !o.is_empty() && screen.max_y() - o.max_y() <= DOCK_BOTTOM_TOL && o.w >= DOCK_MIN_WIDTH_FRAC * screen.w
}

/// A soft keyboard: docked and at least `SOFT_KEYBOARD_MIN_PX` tall on screen.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn is_soft(kb: Rect, screen: Rect) -> bool {
    is_docked(kb, screen) && on_screen(kb, screen).h >= SOFT_KEYBOARD_MIN_PX
}

/// The on-screen frame's vertical overlap with the container (0 when hidden, undocked — a floating
/// or split keyboard covers nothing, as WebKit has it — or off the container), clamped to the
/// container's height. Both rects in screen coordinates.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn overlap(kb: Rect, container: Rect, screen: Rect) -> f64 {
    if !is_docked(kb, screen) {
        return 0.0;
    }
    let o = on_screen(kb, screen);
    let across = o.max_x().min(container.max_x()) - o.x.max(container.x);
    if !(across > 0.0) {
        return 0.0;
    }
    let covered = container.max_y() - o.y.max(container.y);
    if covered > 0.0 {
        covered.min(container.h.max(0.0))
    } else {
        0.0
    }
}

/// What the handler decides from one keyboard notification: `judge`'s four answers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Judged {
    /// Docked on the SCREEN (`is_docked`), never on the container.
    pub docked: bool,
    /// Docked and at least `SOFT_KEYBOARD_MIN_PX` tall on the screen (`is_soft`): the only keyboard
    /// the web view is resized for.
    pub soft: bool,
    /// The end frame's height on the screen (0: nothing on it).
    pub height: f64,
    /// How much of the CONTAINER the docked keyboard covers (`overlap`).
    pub overlap: f64,
}

/// The handler's answers for one end frame, from ONE call (review R14), so the rule that docked and
/// soft are judged against the SCREEN and only the overlap against the window's CONTAINER lives in
/// this Mac-tested code rather than in the iOS-only handler: `ios_keyboard` calls it once and builds
/// both the resize and the payload from what it answers (a cargo pin holds the call and its
/// argument order). Every rect in screen coordinates. A window wholly above a soft keyboard is the
/// case that tells the two rules apart: on the screen the keyboard is docked and soft, so the page
/// shows the toolbar; judged against that window it would not be on it at all.
///
/// `hiding` is a `UIKeyboardWillHideNotification` (review R5): native code and the page agree on
/// what it leaves, whatever its end frame. Nothing at a WillHide is soft — the resize and the
/// toolbar go — and only a docked frame still on the screen that is too short to be soft (a
/// hardware keyboard's bar, should UIKit ever end a soft-to-hardware switch with a WillHide that
/// carries it) is still reported as what it is, so the page keeps clearing it (`--pf-kb-cover`)
/// and the next soft keyboard arrives as the change it is. Anything else at a WillHide — the usual
/// frame below the screen, a floating keyboard's, or a soft-sized docked one — is NOTHING on the
/// screen, the page's "hide": no height, no overlap, not docked.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn judge(kb: Rect, container: Rect, screen: Rect, hiding: bool) -> Judged {
    let docked = is_docked(kb, screen);
    let soft = is_soft(kb, screen);
    if hiding && (soft || !docked) {
        return NOTHING;
    }
    Judged { docked, soft, height: on_screen(kb, screen).h, overlap: overlap(kb, container, screen) }
}

/// `judge`'s answer for nothing on the screen.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub const NOTHING: Judged = Judged { docked: false, soft: false, height: 0.0, overlap: 0.0 };

/// Whether the page must hear a re-judgment (review R3: `ios_keyboard::rejudge`, after the window
/// was resized or moved with the keyboard up): only when an answer it was sent changed — docked,
/// soft, or the height or the overlap by half a point or more. A re-judgment of what did not change
/// emits nothing, so it is idempotent (and the frame's own 0.5 pt test leaves the frame alone).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn differs(sent: Judged, now: Judged) -> bool {
    sent.docked != now.docked || sent.soft != now.soft || !((sent.height - now.height).abs() < 0.5) || !((sent.overlap - now.overlap).abs() < 0.5)
}

/// Whether the screen is still the one the last notification was judged on (review R3): a
/// re-judgment from that notification's end frame is made only then. After a rotation the frame
/// belongs to the old screen's geometry — judged against the new one it would read as a sliver,
/// undocked — and UIKit posts a keyboard notification of its own for the rotation.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn same_screen(then: Rect, now: Rect) -> bool {
    (then.x - now.x).abs() < 0.5 && (then.y - now.y).abs() < 0.5 && (then.w - now.w).abs() < 0.5 && (then.h - now.h).abs() < 0.5
}

/// The web view's height: the container below the web view's top, less the overlap only for a
/// SOFT keyboard (a hardware keyboard's bar is cleared by the page, `--pf-kb-cover`), at least 1.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn web_height(container_h: f64, web_top: f64, overlap: f64, soft: bool) -> f64 {
    let h = container_h - web_top - if soft { overlap } else { 0.0 };
    if h.is_finite() {
        h.max(1.0)
    } else {
        1.0
    }
}

/// The payload's phase from the keyboard's on-screen height before and after, as `judge` answers
/// it: nothing on the screen is "hide" (a WillHide is one unless it leaves a docked bar: `judge`,
/// review R5); something where there was nothing, "show"; else "change".
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn phase(prev_height: f64, next_height: f64) -> &'static str {
    if !(next_height > 0.0) {
        "hide"
    } else if !(prev_height > 0.0) {
        "show"
    } else {
        "change"
    }
}

/// The Darwin notify commands the debug harness accepts (design-p12 §4.7, gate 4's G4-1 adding its two
/// at their end; Phase 13's twelve, design-p13 §4.6, after them), exactly:
/// `com.ryandiv.promptflow-mobile.spike.<cmd>` (`platform/ios.rs` `install_spike_notify`). Each but
/// the `NATIVE_NOTIFY` ones, which native code runs itself, becomes `spike://cmd {cmd}` for the
/// page's harness (`src/spike/index.tsx`). A key would do, but a HID key event may switch the simulator into
/// hardware-keyboard mode, which is the one thing the soft-keyboard check must not do.
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub const SPIKE_NOTIFY: &[&str] = &[
    "dump",
    "fold",
    "unfold",
    "stage-bottom",
    "stage-prompt",
    "stage-select",
    "stage-note",
    "stage-sheet",
    "stage-nudge",
    "stage-sibling",
    "control-input",
    "blur",
    "reset",
    "remote-edit",
    "kb-nudge",
    "p4-enter",
    "p4-backspace-empty",
    "p4-tab",
    "p4-alt-down",
    "p4-cmd2",
    "p4-drill",
    "p4-back",
    "p4-buttons",
    "kb-bar",
    "kb-bar-off",
    "kb-hold",
    "kb-release",
    "kb-gc-none",
    "kb-gc-real",
    // The Phase 13 check (`scripts/sim-phone-check.sh`, design-p13 §4.6): every one the page's.
    "safe",
    "font-cap",
    "font-reset",
    "drill-deep",
    "stage-calibrate",
    "unstage",
    "viewport-375",
    "viewport-restore",
    "pane-close",
    "pin-members",
    "pin-more",
    "unpin-members",
];

/// The `SPIKE_NOTIFY` commands native code runs itself (`platform/ios.rs` `run_spike_cmd`): three
/// synthetic keyboard notifications through UIKit's own center (`ios_keyboard::nudge`) — `kb-nudge`
/// (a docked frame CHANGE, then put back), `kb-bar` / `kb-bar-off` (a docked bar shorter than the
/// soft floor, then gone: the Phase 12 check's `hard` group, C9) — and `kb-hold` / `kb-release`
/// (`ios_keyboard::hold`: the soft keyboard's resize held off and given back, so the check can show
/// the root lock on its own, as the web view stood before D12.1: its `avoid-frame` group, C9) — and
/// `kb-gc-none` / `kb-gc-real` (`ios_hw_keyboard::force_none`: the hardware keyboard reading forced
/// to "none" and given back, as the simulator's GameController reports a keyboard even in soft mode:
/// its `hidekey` group, gate 4's G4-1).
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub const NATIVE_NOTIFY: &[&str] = &["kb-nudge", "kb-bar", "kb-bar-off", "kb-hold", "kb-release", "kb-gc-none", "kb-gc-real"];

/// The notification name prefix of every `SPIKE_NOTIFY` command.
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub const SPIKE_NOTIFY_PREFIX: &str = "com.ryandiv.promptflow-mobile.spike.";

/// `kb-nudge`'s growth of the keyboard's frame, in pt (design-p12 §4.7): the frame grown by this
/// with its BOTTOM kept, so it stays docked; the page's `stage-nudge` stages against the same value.
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub const KB_NUDGE_PT: f64 = 60.0;

/// `kb-nudge`'s frame: `kb` grown by `KB_NUDGE_PT` upward, its bottom kept.
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub fn nudged(kb: Rect) -> Rect {
    Rect { x: kb.x, y: kb.y - KB_NUDGE_PT, w: kb.w, h: kb.h + KB_NUDGE_PT }
}

/// `kb-bar`'s height, in pt (the Phase 12 check's `hard` group, C9): a docked bar shorter than
/// `SOFT_KEYBOARD_MIN_PX`, as a hardware keyboard's would be where nothing empties it — so the web
/// view is NOT resized and the page clears it (`--pf-kb-cover`): the check's cover test. It is no
/// test of the root lock — UIKit gives the root scroll view no inset for a synthetic notification,
/// so a pan under it moved nothing with the lock dropped too (C9, review R23); `kb-hold` is the
/// lock's. 100, not the emptied bar's 46: the outline's `.bottom-add` leaves about 70 pt under the
/// last row's caret, so a 46 pt bar covers no caret (qa A11's reason).
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub const KB_BAR_PT: f64 = 100.0;

/// `kb-bar`'s frame on `screen`: `KB_BAR_PT` tall, the screen's width, its bottom on the screen's.
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub fn bar_frame(screen: Rect) -> Rect {
    Rect { x: screen.x, y: screen.max_y() - KB_BAR_PT, w: screen.w, h: KB_BAR_PT }
}

/// `kb-bar-off`'s frame: the bar moved just below the screen (on screen: nothing — a hide).
#[cfg_attr(any(not(target_os = "ios"), not(debug_assertions)), allow(dead_code))]
pub fn bar_gone(screen: Rect) -> Rect {
    Rect { x: screen.x, y: screen.max_y(), w: screen.w, h: KB_BAR_PT }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The iPad Pro 13-inch (M5) in points, portrait.
    const SCREEN: Rect = Rect { x: 0.0, y: 0.0, w: 1032.0, h: 1376.0 };
    const FULL: Rect = SCREEN;
    /// A docked soft keyboard, 400 pt, full width.
    const KB: Rect = Rect { x: 0.0, y: 976.0, w: 1032.0, h: 400.0 };

    #[test]
    fn a_full_width_bottom_keyboard_over_a_full_screen_window_is_docked_soft_and_covers_its_height() {
        assert!(is_docked(KB, SCREEN));
        assert!(is_soft(KB, SCREEN));
        assert_eq!(on_screen(KB, SCREEN).h, 400.0);
        assert_eq!(overlap(KB, FULL, SCREEN), 400.0);
        assert_eq!(web_height(FULL.h, 0.0, overlap(KB, FULL, SCREEN), true), 976.0);
    }

    #[test]
    fn a_floating_keyboard_is_not_docked_and_covers_nothing() {
        let floating = Rect { x: 300.0, y: 700.0, w: 320.0, h: 260.0 };
        assert!(!is_docked(floating, SCREEN));
        assert!(!is_soft(floating, SCREEN));
        assert_eq!(overlap(floating, FULL, SCREEN), 0.0);
        // A full-width frame lifted off the bottom (a keyboard moved up at the same height) is not
        // docked either — which is why `kb-nudge` GROWS the frame instead.
        let lifted = Rect { y: KB.y - 60.0, ..KB };
        assert!(!is_docked(lifted, SCREEN));
        assert!(is_docked(nudged(KB), SCREEN));
        assert_eq!(nudged(KB), Rect { x: 0.0, y: 916.0, w: 1032.0, h: 460.0 });
    }

    /// `kb-bar` (the check's `hard` group): a docked bar that is NOT soft, so the web view keeps its
    /// height and the page clears the overlap; `kb-bar-off` covers nothing and is a hide.
    #[test]
    fn the_harness_bar_is_docked_not_soft_and_never_resizes() {
        let bar = bar_frame(SCREEN);
        assert_eq!(bar, Rect { x: 0.0, y: 1276.0, w: 1032.0, h: 100.0 });
        assert!(KB_BAR_PT < SOFT_KEYBOARD_MIN_PX);
        assert!(is_docked(bar, SCREEN));
        assert!(!is_soft(bar, SCREEN));
        assert_eq!(overlap(bar, FULL, SCREEN), KB_BAR_PT);
        assert_eq!(web_height(FULL.h, 0.0, overlap(bar, FULL, SCREEN), is_soft(bar, SCREEN)), FULL.h);
        let gone = bar_gone(SCREEN);
        assert_eq!(on_screen(gone, SCREEN).h, 0.0);
        assert!(!is_docked(gone, SCREEN));
        assert_eq!(overlap(gone, FULL, SCREEN), 0.0);
        assert_eq!(phase(KB_BAR_PT, on_screen(gone, SCREEN).h), "hide");
        assert_eq!(phase(0.0, on_screen(bar, SCREEN).h), "show");
    }

    #[test]
    fn a_hiding_frame_below_the_screen_is_empty_on_screen_and_hides() {
        let gone = Rect { x: 0.0, y: 1376.0, w: 1032.0, h: 400.0 };
        let o = on_screen(gone, SCREEN);
        assert_eq!((o.w, o.h), (0.0, 0.0));
        assert!(!is_docked(gone, SCREEN));
        assert_eq!(overlap(gone, FULL, SCREEN), 0.0);
        assert_eq!(phase(400.0, o.h), "hide");
        assert_eq!(judge(gone, FULL, SCREEN, true), NOTHING, "the usual WillHide: its frame below the screen");
        assert_eq!(web_height(FULL.h, 0.0, 0.0, false), FULL.h);
    }

    #[test]
    fn a_46_pt_docked_bar_is_docked_but_not_soft_and_never_resizes() {
        let bar = Rect { x: 0.0, y: 1330.0, w: 1032.0, h: 46.0 };
        assert!(is_docked(bar, SCREEN));
        assert!(!is_soft(bar, SCREEN));
        let o = overlap(bar, FULL, SCREEN);
        assert_eq!(o, 46.0, "the bar still covers the container — the page's --pf-kb-cover");
        assert_eq!(web_height(FULL.h, 0.0, o, is_soft(bar, SCREEN)), FULL.h, "the full container");
        // The floor, exactly.
        let at = |h: f64| Rect { x: 0.0, y: 1376.0 - h, w: 1032.0, h };
        assert!(!is_soft(at(119.0), SCREEN));
        assert!(is_soft(at(120.0), SCREEN));
    }

    /// Review R8 (for Phase 13): the docked rule on an iPHONE's screen. No iPhone keyboard frame has
    /// ever been measured — C4's iPhone step was refused, and Apple publishes no keyboard geometry —
    /// so this case holds only the RULE on the iPhone 17 Pro's screen, 402 × 874 pt (derived from the
    /// simulator's own device type: 1206 × 2622 px at 3×), for a keyboard of the shape the iPad
    /// measured (the screen's full width, its bottom on the screen's): docked and soft at any height
    /// from the floor up, still docked 2 pt above the bottom or 20 pt narrower in all (95 % of 402 is
    /// 381.9), and no further. Those are the lines Phase 13's measured iPhone frame is read against:
    /// the Air's portrait keyboard is the next case (the iPhone is portrait only, so no landscape
    /// frame exists, and a phone with a hardware keyboard is not a target); this case stays the rule
    /// for the phones no check simulates. With
    /// WebKit's ‹ › Done bar switched off, a phone keyboard this rule judged undocked would get no
    /// toolbar, and so no on-screen way down.
    #[test]
    fn an_iphone_screen_is_judged_by_the_same_rule_its_keyboard_unmeasured() {
        let phone = Rect { x: 0.0, y: 0.0, w: 402.0, h: 874.0 };
        let at = |h: f64| Rect { x: 0.0, y: phone.h - h, w: phone.w, h };
        for h in [SOFT_KEYBOARD_MIN_PX, 200.0, 300.0, 400.0] {
            assert_eq!(judge(at(h), phone, phone, false), Judged { docked: true, soft: true, height: h, overlap: h }, "a full-width {h} pt keyboard on the phone");
            assert_eq!(web_height(phone.h, 0.0, h, true), phone.h - h);
        }
        let kb = at(300.0);
        assert!(is_docked(Rect { y: kb.y - 2.0, ..kb }, phone) && !is_docked(Rect { y: kb.y - 2.5, ..kb }, phone), "2 pt above the bottom, and no more");
        assert!(is_docked(Rect { x: 10.0, w: 381.9, ..kb }, phone) && !is_docked(Rect { x: 10.5, w: 381.0, ..kb }, phone), "20 pt narrower in all, and no more");
        // A hardware keyboard's bar on the phone is docked and not soft, as on the iPad.
        assert_eq!(judge(at(46.0), phone, phone, false), Judged { docked: true, soft: false, height: 46.0, overlap: 46.0 });
        // Landscape, 874 × 402: the same rule, the width now 874 (830.3 at 95 %).
        let wide = Rect { x: 0.0, y: 0.0, w: 874.0, h: 402.0 };
        let kb = Rect { x: 0.0, y: 202.0, w: 874.0, h: 200.0 };
        assert!(is_soft(kb, wide) && is_docked(Rect { x: 40.0, w: 830.3, ..kb }, wide) && !is_docked(Rect { x: 44.0, w: 830.0, ..kb }, wide));
    }

    /// Review R8's fixture, MEASURED (Phase 13, design-p13 P13-9): the iPhone Air simulator's portrait
    /// soft keyboard on iOS 26.5, as the phone check's `keyboard` group read it at C1, C2, C5a and C9
    /// — `[pf-kb] show h=318 … raw=0,594,420,318 screen=420,912`, with `webMaxY = kbTop = 594`. Full
    /// width and on the screen's bottom, so it docks well inside the 2 pt and 95 % tolerances the iPad
    /// measured, and the web view ends at its top. The iPhone is portrait only (Phase 13, D13.29), and
    /// a phone with a hardware keyboard is not a target, so this one frame is the phone's whole case;
    /// the 402 pt case above stays the RULE for the phones no check simulates.
    #[test]
    fn the_iphone_airs_measured_portrait_keyboard_docks() {
        let air = Rect { x: 0.0, y: 0.0, w: 420.0, h: 912.0 };
        let kb = Rect { x: 0.0, y: 594.0, w: 420.0, h: 318.0 };
        assert_eq!(judge(kb, air, air, false), Judged { docked: true, soft: true, height: 318.0, overlap: 318.0 });
        assert_eq!(web_height(air.h, 0.0, 318.0, true), 594.0, "the web view ends at the keyboard's top (webMaxY = kbTop)");
        assert_eq!(phase(0.0, 318.0), "show");
    }

    #[test]
    fn the_docked_tolerances_hold_at_their_edges() {
        let up = |d: f64| Rect { y: KB.y - d, ..KB };
        assert!(is_docked(up(2.0), SCREEN), "2 pt above the bottom is docked");
        assert!(!is_docked(up(2.5), SCREEN), "2.5 pt is not");
        let narrow = |w: f64| Rect { w, ..KB };
        assert!(is_docked(narrow(1032.0 * 0.95), SCREEN));
        assert!(!is_docked(narrow(1032.0 * 0.94), SCREEN));
        // A frame wider than the screen (iOS 26's glass keyboard overhangs) is clipped first.
        assert!(is_docked(Rect { x: -8.0, y: 976.0, w: 1048.0, h: 408.0 }, SCREEN));
    }

    /// The conversion's effect (M12.3): a Stage Manager window whose SCREEN origin is (200, 150),
    /// 600 × 900 — its bottom at 1050 — under a 400 pt keyboard whose top is at 976: the keyboard
    /// covers its bottom 74 pt. Passed at its own origin (0, 0), as a container's bounds are, the
    /// same window's bottom reads 900, above the keyboard, and the answer is wrong.
    #[test]
    fn a_stage_manager_window_is_judged_in_screen_space() {
        let win = Rect { x: 200.0, y: 150.0, w: 600.0, h: 900.0 };
        assert!(is_soft(KB, SCREEN));
        assert_eq!(overlap(KB, win, SCREEN), 74.0);
        assert_eq!(web_height(win.h, 0.0, overlap(KB, win, SCREEN), true), 826.0);
        let unconverted = Rect { x: 0.0, y: 0.0, ..win };
        assert_ne!(overlap(KB, unconverted, SCREEN), 74.0, "the container must be in screen coordinates");
        assert_eq!(overlap(KB, unconverted, SCREEN), 0.0);
    }

    /// A tiled window's overlap. (Docked against the screen, never the container, is told apart by
    /// the window-above case: here both rules answer docked.)
    #[test]
    fn a_tiled_half_width_window_under_a_screen_wide_keyboard_is_docked_soft_and_covered_in_part() {
        let left = Rect { x: 0.0, y: 0.0, w: 512.0, h: 1376.0 };
        let right = Rect { x: 520.0, y: 0.0, w: 512.0, h: 1376.0 };
        assert!(is_docked(KB, SCREEN), "docked is judged against the screen, never the container");
        assert!(is_soft(KB, SCREEN));
        assert_eq!(overlap(KB, left, SCREEN), 400.0);
        assert_eq!(overlap(KB, right, SCREEN), 400.0);
        // A window tiled to the top half ends at 688, above the keyboard's top (976): none.
        let top_half = Rect { x: 0.0, y: 0.0, w: 1032.0, h: 688.0 };
        assert_eq!(overlap(KB, top_half, SCREEN), 0.0);
    }

    #[test]
    fn a_window_wholly_above_the_keyboard_is_soft_with_no_overlap_and_keeps_its_height() {
        let above = Rect { x: 100.0, y: 100.0, w: 700.0, h: 800.0 };
        assert!(is_soft(KB, SCREEN), "it still gets the toolbar");
        assert_eq!(overlap(KB, above, SCREEN), 0.0);
        assert_eq!(web_height(above.h, 0.0, 0.0, true), above.h);
    }

    /// Review R14 (M12.42's docked half): the handler's answers are `judge`'s, docked and soft
    /// judged on the SCREEN. A window wholly above the keyboard is the case that tells that rule
    /// from judging against the CONTAINER: on the screen the keyboard is docked and soft, so the
    /// page shows the toolbar at the window's bottom; against the window it is not even on it, so
    /// the payload would say undocked and the page's `isSoft` would hide the toolbar. The tiled
    /// half-width case cannot tell the two apart (`is_docked` clips to its second argument, and a
    /// half-width window has the keyboard across its whole bottom), which is why it is checked here.
    #[test]
    fn a_window_wholly_above_the_keyboard_is_judged_docked_on_the_screen_never_the_container() {
        let above = Rect { x: 100.0, y: 100.0, w: 700.0, h: 800.0 };
        assert_eq!(judge(KB, above, SCREEN, false), Judged { docked: true, soft: true, height: 400.0, overlap: 0.0 });
        assert!(!is_docked(KB, above) && !is_soft(KB, above), "judged against the container the same keyboard reads undocked: the rule judge must not take");
        assert_eq!(judge(KB, FULL, SCREEN, false), Judged { docked: true, soft: true, height: 400.0, overlap: 400.0 });
        // The tiled half-width window: both rules answer docked, so it cannot catch the slip.
        let left = Rect { x: 0.0, y: 0.0, w: 512.0, h: 1376.0 };
        assert!(is_docked(KB, left) && is_docked(KB, SCREEN));
        assert_eq!(judge(KB, left, SCREEN, false), Judged { docked: true, soft: true, height: 400.0, overlap: 400.0 });
        // A Stage Manager window the keyboard covers in part, and a hardware keyboard's bar.
        let win = Rect { x: 200.0, y: 150.0, w: 600.0, h: 900.0 };
        assert_eq!(judge(KB, win, SCREEN, false), Judged { docked: true, soft: true, height: 400.0, overlap: 74.0 });
        let bar = Rect { x: 0.0, y: 1330.0, w: 1032.0, h: 46.0 };
        assert_eq!(judge(bar, FULL, SCREEN, false), Judged { docked: true, soft: false, height: 46.0, overlap: 46.0 });
        let floating = Rect { x: 300.0, y: 700.0, w: 320.0, h: 260.0 };
        assert_eq!(judge(floating, FULL, SCREEN, false), Judged { docked: false, soft: false, height: 260.0, overlap: 0.0 });
    }

    #[test]
    fn an_overlap_larger_than_the_container_is_clamped_and_the_web_view_never_goes_below_1() {
        let low = Rect { x: 0.0, y: 1100.0, w: 1032.0, h: 200.0 };
        assert_eq!(overlap(KB, low, SCREEN), 200.0, "clamped to the container's height");
        assert_eq!(web_height(low.h, 0.0, overlap(KB, low, SCREEN), true), 1.0);
        assert_eq!(web_height(100.0, 0.0, 500.0, true), 1.0);
        assert_eq!(web_height(100.0, 20.0, 0.0, false), 80.0, "less the web view's top");
        assert_eq!(web_height(f64::NAN, 0.0, 0.0, false), 1.0);
    }

    #[test]
    fn the_phase_runs_show_change_hide() {
        assert_eq!(phase(0.0, 400.0), "show");
        assert_eq!(phase(400.0, 460.0), "change");
        assert_eq!(phase(460.0, 400.0), "change");
        assert_eq!(phase(400.0, 0.0), "hide");
        assert_eq!(phase(0.0, 46.0), "show", "a hardware keyboard's bar shows too");
    }

    /// Review R5: a WillHide whose end frame is still on the screen. Native code and the page agree
    /// on it: the page takes any "hide" as nothing on the screen (`state/keyboard.ts`: no cover, not
    /// soft), so native code never sends a "hide" that leaves something there, and never keeps a
    /// height or a resize the page has thrown away. A soft-sized docked frame at a WillHide is
    /// nothing (the resize and the toolbar go, the next keyboard is a "show" with its entrance); a
    /// docked bar too short to be soft — what UIKit might end a soft-to-hardware switch with — is
    /// reported as the bar it is: a "change" from the soft keyboard, whose overlap the page clears.
    #[test]
    fn a_will_hide_leaves_nothing_on_the_screen_but_a_docked_bar() {
        // A soft-sized docked frame at a WillHide: nothing, so the web view goes back to the full
        // container and the page's state (cover 0, not soft) is native code's too.
        assert_eq!(judge(KB, FULL, SCREEN, true), NOTHING);
        assert_eq!(phase(400.0, judge(KB, FULL, SCREEN, true).height), "hide");
        assert_eq!(web_height(FULL.h, 0.0, NOTHING.overlap, NOTHING.soft), FULL.h);
        // The next soft keyboard after it is a "show" (the toolbar's entrance plays), not a change.
        assert_eq!(phase(judge(KB, FULL, SCREEN, true).height, judge(KB, FULL, SCREEN, false).height), "show");
        // A floating keyboard's frame at a WillHide: nothing either.
        let floating = Rect { x: 300.0, y: 700.0, w: 320.0, h: 260.0 };
        assert_eq!(judge(floating, FULL, SCREEN, true), NOTHING);
        // A docked 46 pt bar at a WillHide: still the bar, not soft, so no resize; a change from the
        // soft keyboard, whose overlap the page's cover clears.
        let bar = Rect { x: 0.0, y: 1330.0, w: 1032.0, h: 46.0 };
        let j = judge(bar, FULL, SCREEN, true);
        assert_eq!(j, Judged { docked: true, soft: false, height: 46.0, overlap: 46.0 });
        assert_eq!(phase(400.0, j.height), "change", "never a hide that leaves the bar on the screen uncovered");
        assert_eq!(web_height(FULL.h, 0.0, j.overlap, j.soft), FULL.h);
        // Every WillHide answer is either nothing or something the page covers: never soft.
        for kb in [KB, bar, floating, Rect { x: 0.0, y: 1376.0, w: 1032.0, h: 400.0 }, nudged(KB), bar_frame(SCREEN)] {
            let j = judge(kb, FULL, SCREEN, true);
            assert!(!j.soft, "nothing at a WillHide is soft: {kb:?}");
            assert!(j == NOTHING || (j.docked && j.height > 0.0 && j.height < SOFT_KEYBOARD_MIN_PX), "nothing, or a docked bar: {kb:?} -> {j:?}");
        }
    }

    /// Review R3: the keyboard stays where it is while the WINDOW changes under it — a Stage Manager
    /// window dragged taller from its bottom corner, shorter, or moved — so the last notification's
    /// end frame is judged again against the container as it is now. Each case's new overlap and web
    /// view height; the same inputs again answer the same (nothing to emit, nothing to set: the
    /// re-judgment is idempotent); and a rotation (the screen itself changed) is left to UIKit's own
    /// keyboard notification.
    #[test]
    fn a_window_resized_or_moved_under_the_keyboard_is_judged_again() {
        // The 365 pt keyboard the simulator measured, on its 1032 × 1376 screen.
        let kb = Rect { x: 0.0, y: 1011.0, w: 1032.0, h: 365.0 };
        let win = Rect { x: 200.0, y: 150.0, w: 600.0, h: 900.0 };
        let sent = judge(kb, win, SCREEN, false);
        assert_eq!(sent, Judged { docked: true, soft: true, height: 365.0, overlap: 39.0 });
        assert_eq!(web_height(win.h, 0.0, sent.overlap, sent.soft), 861.0);
        // Nothing changed: nothing to send, the same height to set.
        assert!(!differs(sent, judge(kb, win, SCREEN, false)), "a re-judgment of what did not change emits nothing");
        // Dragged 200 pt taller from its bottom corner: its foot now 239 pt under the keyboard.
        let taller = Rect { h: 1100.0, ..win };
        let j = judge(kb, taller, SCREEN, false);
        assert!(differs(sent, j));
        assert_eq!((j.overlap, web_height(taller.h, 0.0, j.overlap, j.soft)), (239.0, 861.0), "the web view still ends at the keyboard's top");
        // Shorter, wholly above the keyboard: no overlap, the whole window, and still the toolbar.
        let shorter = Rect { h: 700.0, ..win };
        let j = judge(kb, shorter, SCREEN, false);
        assert_eq!((j.overlap, j.soft, web_height(shorter.h, 0.0, j.overlap, j.soft)), (0.0, true, 700.0));
        // Moved 250 pt down at the same size (no bounds change, so tao sends no Resized: the scene's
        // effectiveGeometry is what reports it).
        let moved = Rect { y: 400.0, ..win };
        let j = judge(kb, moved, SCREEN, false);
        assert!(differs(sent, j));
        assert_eq!((j.overlap, web_height(moved.h, 0.0, j.overlap, j.soft)), (289.0, 611.0));
        // A hardware keyboard's bar under a moved window: the page's cover follows the overlap.
        let bar = Rect { x: 0.0, y: 1330.0, w: 1032.0, h: 46.0 };
        let low = Rect { y: 476.0, ..win };
        assert_eq!(judge(bar, low, SCREEN, false).overlap, 46.0);
        assert_eq!(judge(bar, win, SCREEN, false).overlap, 0.0);
        // Half a point is not a change; a docked or soft flip always is.
        assert!(!differs(sent, Judged { overlap: 39.4, ..sent }));
        assert!(differs(sent, Judged { overlap: 39.5, ..sent }));
        assert!(differs(sent, Judged { docked: false, ..sent }) && differs(sent, Judged { soft: false, ..sent }));
        assert!(differs(sent, Judged { overlap: f64::NAN, ..sent }), "a measurement that is not a number is never taken for no change");
        // Rotated: the screen is landscape now, and the portrait frame judged against it reads as a
        // 21 pt sliver, undocked — which is why a re-judgment waits for UIKit's own notification.
        let landscape = Rect { x: 0.0, y: 0.0, w: 1376.0, h: 1032.0 };
        assert!(same_screen(SCREEN, SCREEN) && same_screen(SCREEN, Rect { w: 1032.3, ..SCREEN }));
        assert!(!same_screen(SCREEN, landscape));
        assert_eq!(judge(kb, landscape, landscape, false), Judged { docked: false, soft: false, height: 21.0, overlap: 0.0 });
    }

    /// Review R7: the flags that matter to the viewport hook's stand-down. F8's `None` and anything
    /// without flexible height stand down; wry's flexible width and height, with any margin flag
    /// added, never do (an exact comparison with wry's mask stood down for those too, and in a
    /// release build — dropping the resize and the page's event).
    #[test]
    fn only_a_mask_without_flexible_height_is_the_viewport_hook() {
        assert_eq!((AUTORESIZE_FLEXIBLE_WIDTH, AUTORESIZE_FLEXIBLE_HEIGHT), (2, 16), "UIView.h's values");
        let (left, w, right, top, h, bottom) = (1 << 0, AUTORESIZE_FLEXIBLE_WIDTH, 1 << 2, 1 << 3, AUTORESIZE_FLEXIBLE_HEIGHT, 1 << 5);
        assert!(viewport_hook_owns_frame(0), "F8's UIViewAutoresizingNone");
        assert!(!viewport_hook_owns_frame(w | h), "wry's mask, and F8's when it clears");
        for extra in [left, right, top, bottom, left | right | top | bottom] {
            assert!(!viewport_hook_owns_frame(w | h | extra), "an extra flag ({extra:#b}) is not the hook");
        }
        assert!(!viewport_hook_owns_frame(h), "flexible height alone is not the hook");
        assert!(viewport_hook_owns_frame(w), "flexible width without height is");
        assert!(viewport_hook_owns_frame(w | top | bottom), "margins without flexible height are");
    }

    /// Review R9: a panic inside one emit (the handler's `catch_unwind` catches it) never silences
    /// the next, and a page load can still hand over a new emit.
    #[test]
    fn a_panic_inside_the_emit_never_silences_the_page() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Arc;
        let slot: EmitSlot<u64> = EmitSlot::new();
        assert!(!slot.emit(0), "nothing set yet: nothing emitted");
        let seen = Arc::new(AtomicU64::new(0));
        let s = seen.clone();
        slot.set(Box::new(move |n| {
            assert!(n != 1, "the emit's own panic, as the handler's catch_unwind would see it");
            s.store(n, Ordering::SeqCst);
        }));
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| slot.emit(1))).is_err());
        assert!(slot.0.is_poisoned(), "the panic poisoned the lock, as it does in the handler");
        assert!(slot.emit(2), "the next payload still reaches the page");
        assert_eq!(seen.load(Ordering::SeqCst), 2);
        // A later page load's emit replaces it, poisoned lock or not.
        let s = seen.clone();
        slot.set(Box::new(move |n| s.store(n * 10, Ordering::SeqCst)));
        assert!(slot.emit(3));
        assert_eq!(seen.load(Ordering::SeqCst), 30);
    }

    #[test]
    fn the_payload_serializes_to_the_pinned_literal() {
        let p = KeyboardPayload { phase: "show", overlap: 400.0, height: 400.0, duration: 250.0, curve: 7, docked: true, local: true, hardware: None, since: None, seq: 1, uikit_hw: None };
        assert_eq!(
            serde_json::to_string(&p).unwrap(),
            r#"{"phase":"show","overlap":400.0,"height":400.0,"duration":250.0,"curve":7,"docked":true,"local":true,"hardware":null,"since":null,"seq":1}"#
        );
        assert_eq!(KEYBOARD_EVENT, "input://keyboard");
        // Gate 4's G4-1: GameController's reading as a boolean, and UIKit's own mode only when a
        // debug build read it (a release build's `None` leaves the key out).
        let hide = KeyboardPayload { phase: "hide", overlap: 0.0, height: 0.0, hardware: Some(false), since: Some(2322.4), seq: 2, ..p };
        assert_eq!(
            serde_json::to_string(&hide).unwrap(),
            r#"{"phase":"hide","overlap":0.0,"height":0.0,"duration":250.0,"curve":7,"docked":true,"local":true,"hardware":false,"since":2322.4,"seq":2}"#
        );
        let debug = KeyboardPayload { hardware: Some(true), uikit_hw: Some(true), ..hide };
        assert!(serde_json::to_string(&debug).unwrap().ends_with(r#""hardware":true,"since":2322.4,"seq":2,"uikitHw":true}"#));
    }

    /// Gate 4's G4-1: the hardware keyboard reading. GameController's coalesced keyboard OR its
    /// last connect notification saying a keyboard is there is a keyboard (a wrong "none" would end
    /// an edit under the folio; a wrong "one" only leaves the hide key as it was); GameController
    /// unanswered is no reading at all, whatever a notification said.
    #[test]
    fn a_hardware_keyboard_is_there_when_either_gamecontroller_reading_says_so() {
        assert_eq!(hardware_keyboard(Some(false), None), Some(false), "no keyboard, no notification yet");
        assert_eq!(hardware_keyboard(Some(false), Some(false)), Some(false), "none, and the last notification a disconnect");
        assert_eq!(hardware_keyboard(Some(true), None), Some(true));
        assert_eq!(hardware_keyboard(Some(true), Some(false)), Some(true), "the coalesced keyboard outranks a stale disconnect");
        assert_eq!(hardware_keyboard(Some(false), Some(true)), Some(true), "a connect notification outranks a coalesced keyboard not yet there");
        assert_eq!(hardware_keyboard(None, Some(true)), None, "no GameController: no reading");
        assert_eq!(hardware_keyboard(None, None), None);
    }

    /// Gate 4's G4-1: `since`, the gap the page tells the hide key's lone hide from iPadOS's own hides
    /// by — on one monotonic clock, to a tenth of a millisecond, none for the first payload or an
    /// instant before the previous.
    #[test]
    fn since_is_the_gap_to_the_previous_payload() {
        use std::time::Duration;
        let ms = |m: u64| Duration::from_micros(m);
        assert_eq!(since_ms(None, ms(5_000_000)), None, "the first payload");
        assert_eq!(since_ms(Some(ms(1_000_000)), ms(1_014_049)), Some(14.0), "a frame change and its hide, 14 ms apart (a Stage Manager drag)");
        assert_eq!(since_ms(Some(ms(1_000_000)), ms(3_322_440)), Some(2322.4), "the hide key's hide, alone");
        assert_eq!(since_ms(Some(ms(2_000_000)), ms(1_000_000)), None, "never negative");
        assert_eq!(since_ms(Some(ms(7)), ms(7)), Some(0.0));
    }

    /// Gate 4's G4-1: a re-judgment is sent when the hardware keyboard reading changed, though the
    /// keyboard's frame did not — GameController's connect after the folio's hide must reach the
    /// page — and only then (the same reading and answers send nothing).
    #[test]
    fn a_changed_hardware_reading_is_told_again() {
        let up = Judged { docked: true, soft: true, height: 365.0, overlap: 365.0 };
        assert!(!must_tell((NOTHING, Some(false)), (NOTHING, Some(false))), "nothing changed");
        assert!(must_tell((NOTHING, Some(false)), (NOTHING, Some(true))), "the folio's keyboard connected after its hide");
        assert!(must_tell((NOTHING, Some(true)), (NOTHING, Some(false))), "and disconnected");
        assert!(must_tell((NOTHING, None), (NOTHING, Some(false))), "GameController answered at last");
        assert!(must_tell((up, Some(false)), (NOTHING, Some(false))), "an answer changed");
        assert!(!must_tell((up, None), (Judged { overlap: 365.4, ..up }, None)), "half a point is still no change");
    }

    // ---- Phase 15 (design-p15 D15.6, §2b): the iPhone Duo, measured on its simulator (measure-15.1.md)

    /// µs on the handler's monotonic clock, as the measurement's `mono` ms × 1000.
    fn at(us: u64) -> std::time::Duration {
        std::time::Duration::from_micros(us)
    }
    const DUO_WIDE: Rect = Rect { x: 0.0, y: 0.0, w: 951.0, h: 669.0 };
    const DUO_TALL: Rect = Rect { x: 0.0, y: 0.0, w: 669.0, h: 951.0 };
    const DUO_OUTER: Rect = Rect { x: 0.0, y: 0.0, w: 466.0, h: 678.0 };

    /// A turn of the open Duo with an edit and the soft keyboard up (step b05): the window's bounds go
    /// 951 × 669 → 669 × 951, seen at tao's `Resized` (mono 1029787.8 ms), and the lone hide the page
    /// would take for the hide key comes 4.2 ms later (1029792.0) — its `sinceResize` says so, which
    /// is what keeps it from arming (the page's 1500 ms window). The keyboard's own re-layouts after
    /// it, at the same bounds, never restart the clock.
    #[test]
    fn a_turn_of_the_open_duo_changes_the_bounds_and_its_lone_hide_carries_since_resize() {
        let launch = note_bounds(None, DUO_WIDE, at(600_000_000));
        let before = note_bounds(Some(launch), DUO_WIDE, at(1_014_000_000));
        assert_eq!(since_resize_ms(Some(before), at(1_029_700_000)), None, "no change seen yet: nothing to say");
        let turned = note_bounds(Some(before), DUO_TALL, at(1_029_787_800));
        assert_eq!(turned, BoundsClock { bounds: DUO_TALL, changed_at: Some(at(1_029_787_800)) });
        assert_eq!(since_resize_ms(Some(turned), at(1_029_792_000)), Some(4.2), "the lone hide, 4.2 ms after the bounds changed");
        let relaid = note_bounds(Some(turned), DUO_TALL, at(1_029_909_400));
        assert_eq!(relaid, turned, "a re-layout at the same bounds is no change");
        assert_eq!(since_resize_ms(Some(relaid), at(1_030_290_500)), Some(502.7), "the keyboard back, 502.7 ms after the turn");
        // And back: tall → wide is a change too.
        let back = note_bounds(Some(relaid), DUO_WIDE, at(1_050_000_000));
        assert_eq!(back.changed_at, Some(at(1_050_000_000)));
    }

    /// A close of the Duo with an edit on a new empty row (step k10): the lone hide comes while the
    /// window is STILL 951 × 669 (mono 706999.2 ms), so its `sinceResize` reaches back to the previous
    /// change (the open, ~22 s before) and says nothing of the close — the page's own resize, 148–157
    /// ms later, is what disarms it. The outer display's bounds, 466 × 678, are first seen at tao's
    /// `Resized` (707041.3), and the hides after them carry the close (5.0 ms).
    #[test]
    fn a_close_of_the_duo_changes_the_bounds_only_after_its_lone_hide() {
        let opened = note_bounds(Some(note_bounds(None, DUO_OUTER, at(600_000_000))), DUO_WIDE, at(685_000_000));
        let at_hide = note_bounds(Some(opened), DUO_WIDE, at(706_999_200));
        assert_eq!(since_resize_ms(Some(at_hide), at(706_999_200)), Some(21_999.2), "the close's lone hide: the window has not moved yet");
        let closed = note_bounds(Some(at_hide), DUO_OUTER, at(707_041_300));
        assert_eq!(closed.changed_at, Some(at(707_041_300)));
        assert_eq!(since_resize_ms(Some(closed), at(707_046_300)), Some(5.0), "the hides on the outer display, after it");
    }

    /// The first sight of the bounds is no change (a launch is no display move), and an origin or a
    /// side moved by less than half a point is none either; by half a point it is.
    #[test]
    fn the_first_sight_is_no_change_and_half_a_point_is_the_line() {
        let first = note_bounds(None, DUO_OUTER, at(5_000_000));
        assert_eq!(first, BoundsClock { bounds: DUO_OUTER, changed_at: None });
        assert_eq!(since_resize_ms(Some(first), at(9_000_000)), None);
        assert_eq!(since_resize_ms(None, at(9_000_000)), None, "nothing seen at all");
        assert!(!bounds_changed(DUO_OUTER, Rect { w: 466.4, ..DUO_OUTER }));
        assert!(bounds_changed(DUO_OUTER, Rect { w: 466.5, ..DUO_OUTER }));
        assert!(bounds_changed(DUO_OUTER, Rect { x: 0.5, ..DUO_OUTER }), "a moved window is a change");
        assert!(bounds_changed(DUO_WIDE, DUO_TALL), "a turn swaps the sides");
        assert!(bounds_changed(DUO_OUTER, Rect { w: f64::NAN, ..DUO_OUTER }), "a reading that is not a number is never taken for the same bounds");
        assert_eq!(since_resize_ms(Some(note_bounds(Some(first), DUO_WIDE, at(9_000_000))), at(8_000_000)), None, "never negative");
    }

    /// What `input://keyboard` carries: with no bounds change seen, EXACTLY the pinned literal (the
    /// iPad, the Air, the Duo before its first move — the page and qa unchanged); with one, the same
    /// literal and `sinceResize` beside it.
    #[test]
    fn the_emit_is_the_pinned_payload_with_since_resize_beside_it() {
        let literal = r#"{"phase":"show","overlap":400.0,"height":400.0,"duration":250.0,"curve":7,"docked":true,"local":true,"hardware":null,"since":null,"seq":1}"#;
        let p = KeyboardPayload { phase: "show", overlap: 400.0, height: 400.0, duration: 250.0, curve: 7, docked: true, local: true, hardware: None, since: None, seq: 1, uikit_hw: None };
        assert_eq!(serde_json::to_string(&KeyboardEmit { payload: p, since_resize: None }).unwrap(), literal);
        let hide = KeyboardPayload { phase: "hide", overlap: 0.0, height: 0.0, duration: 0.0, hardware: Some(false), since: Some(14729.0), seq: 75, ..p };
        assert_eq!(
            serde_json::to_string(&KeyboardEmit { payload: hide, since_resize: Some(4.2) }).unwrap(),
            r#"{"phase":"hide","overlap":0.0,"height":0.0,"duration":0.0,"curve":7,"docked":true,"local":true,"hardware":false,"since":14729.0,"seq":75,"sinceResize":4.2}"#
        );
        let debug = KeyboardPayload { uikit_hw: Some(false), ..hide };
        assert!(serde_json::to_string(&KeyboardEmit { payload: debug, since_resize: Some(0.0) }).unwrap().ends_with(r#""seq":75,"uikitHw":false,"sinceResize":0.0}"#));
    }

    /// D15.6's docked rule, settled by the measurement (no change): each display's soft keyboard spans
    /// its whole screen — the outer one the 84 pt status column too — and sits on its bottom, so it is
    /// docked and soft judged against the SCREEN, and the web view ends at its top (the measured web
    /// view heights: 413, 442, 640). With iOS 27.3's slide-to-type card over it the inner one read
    /// 230 tall, docked as well.
    #[test]
    fn the_duos_measured_keyboards_dock_on_each_display() {
        for (name, screen, kb, web) in [
            ("outer (closed)", DUO_OUTER, Rect { x: 0.0, y: 413.0, w: 466.0, h: 265.0 }, 413.0),
            ("outer, a fresh show", DUO_OUTER, Rect { x: 0.0, y: 416.0, w: 466.0, h: 262.0 }, 416.0),
            ("inner, wide", DUO_WIDE, Rect { x: 0.0, y: 442.0, w: 951.0, h: 227.0 }, 442.0),
            ("inner, wide, under the slide-to-type card", DUO_WIDE, Rect { x: 0.0, y: 439.0, w: 951.0, h: 230.0 }, 439.0),
            ("inner, tall", DUO_TALL, Rect { x: 0.0, y: 640.0, w: 669.0, h: 311.0 }, 640.0),
        ] {
            let j = judge(kb, screen, screen, false);
            assert_eq!(j, Judged { docked: true, soft: true, height: kb.h, overlap: kb.h }, "{name}");
            assert_eq!(web_height(screen.h, 0.0, j.overlap, j.soft), web, "{name}: the web view ends at the keyboard");
        }
    }

    /// The frames UIKit posts on the way across a close and an open (k10, k11): judged as they come,
    /// none of the passing ones is docked — the close's 476.95-wide frame sits 9 pt above the outer
    /// screen's bottom, its 221.67-wide one is narrow, the open's wide frame judged on a transient tall
    /// screen ends 282 pt above its bottom, and the open's hides are off the screen — so the web view
    /// keeps the full container until the keyboard docks on the new display.
    #[test]
    fn the_duos_display_move_transients_are_not_docked() {
        let full = |screen: Rect| web_height(screen.h, 0.0, 0.0, false);
        let close_wide = Rect { x: 0.0, y: 456.2776, w: 476.9527, h: 212.7224 };
        assert!(!is_docked(close_wide, DUO_OUTER));
        let j = judge(close_wide, DUO_OUTER, DUO_OUTER, false);
        assert!(!j.soft && j.overlap == 0.0 && (j.height - 212.7224).abs() < 1e-9 && phase(0.0, j.height) == "show", "a show, not docked: {j:?}");
        assert_eq!(web_height(DUO_OUTER.h, 0.0, j.overlap, j.soft), full(DUO_OUTER));
        let close_narrow = Rect { x: 0.0, y: 201.0, w: 221.6667, h: 477.0 };
        assert!(!is_docked(close_narrow, DUO_OUTER) && judge(close_narrow, DUO_OUTER, DUO_OUTER, false).overlap == 0.0);
        assert!(is_soft(Rect { x: 0.0, y: 363.0, w: 466.0, h: 315.0 }, DUO_OUTER), "then the outer keyboard docks, 315 and 265 tall");
        let open_on_tall = Rect { x: 0.0, y: 442.0, w: 951.0, h: 227.0 };
        assert!(!is_docked(open_on_tall, DUO_TALL), "the wide frame judged on the transient tall screen");
        for hide in [Rect { x: 273.0, y: -17.7309, w: 324.5979, h: 0.0 }, Rect { x: 273.0, y: -496.2691, w: 16.7175, h: 472.2691 }] {
            assert_eq!(judge(hide, DUO_WIDE, DUO_WIDE, false), NOTHING, "the open's hide frames, off the screen: {hide:?}");
        }
    }

    #[test]
    fn spike_notify_is_exactly_the_harness_list() {
        assert_eq!(
            SPIKE_NOTIFY,
            &[
                "dump", "fold", "unfold", "stage-bottom", "stage-prompt", "stage-select", "stage-note", "stage-sheet",
                "stage-nudge", "stage-sibling", "control-input", "blur", "reset", "remote-edit", "kb-nudge", "p4-enter",
                "p4-backspace-empty", "p4-tab", "p4-alt-down", "p4-cmd2", "p4-drill", "p4-back", "p4-buttons",
                "kb-bar", "kb-bar-off", "kb-hold", "kb-release", "kb-gc-none", "kb-gc-real", "safe", "font-cap",
                "font-reset", "drill-deep", "stage-calibrate", "unstage", "viewport-375", "viewport-restore", "pane-close",
                "pin-members", "pin-more", "unpin-members",
            ]
        );
        assert_eq!(SPIKE_NOTIFY.len(), 41, "Phase 12's 27, gate 4's two and Phase 13's twelve");
        assert_eq!(NATIVE_NOTIFY, &["kb-nudge", "kb-bar", "kb-bar-off", "kb-hold", "kb-release", "kb-gc-none", "kb-gc-real"]);
        for c in NATIVE_NOTIFY {
            assert!(SPIKE_NOTIFY.contains(c), "{c} is a listed command");
        }
        assert_eq!(SPIKE_NOTIFY_PREFIX, "com.ryandiv.promptflow-mobile.spike.");
        for c in SPIKE_NOTIFY {
            assert!(c.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'), "{c}: a plain name");
        }
    }

    /// The page and qa meet the payload and the floor (Phase 3's pattern: the two suites meet at a
    /// string). qa sends the pinned payload literal (`kbShow` builds every emulated keyboard from
    /// it), the page listens on `KEYBOARD_EVENT` (`api.ts` `onKeyboard`), and the page's soft floor is
    /// this one (`keyboardModel.ts`).
    #[test]
    fn the_page_and_qa_take_the_same_event_payload_and_floor() {
        let literal = r#"{"phase":"show","overlap":400.0,"height":400.0,"duration":250.0,"curve":7,"docked":true,"local":true,"hardware":null,"since":null,"seq":1}"#;
        let p = KeyboardPayload { phase: "show", overlap: 400.0, height: 400.0, duration: 250.0, curve: 7, docked: true, local: true, hardware: None, since: None, seq: 1, uikit_hw: None };
        assert_eq!(serde_json::to_string(&p).unwrap(), literal);
        assert!(include_str!("../../scripts/qa.mjs").contains(literal), "qa.mjs sends the pinned payload literal");
        assert!(include_str!("../../src/lib/api.ts").contains(&format!("listen<unknown>(\"{KEYBOARD_EVENT}\"")), "api.ts listens on KEYBOARD_EVENT");
        let floor = format!("export const SOFT_KEYBOARD_MIN_PX = {};", SOFT_KEYBOARD_MIN_PX as i64);
        assert!(include_str!("../../src/lib/keyboardModel.ts").contains(&floor), "keyboardModel.ts says {floor}");
    }

    /// The page's harness answers every command native code hands it (all but `NATIVE_NOTIFY`'s,
    /// which native code runs itself), and stages `stage-nudge` against the same nudge.
    #[test]
    fn the_page_harness_handles_every_notify_command_and_the_same_nudge() {
        let page = include_str!("../../src/spike/index.tsx");
        assert!(page.contains(&format!("const KB_NUDGE_PT = {};", KB_NUDGE_PT as i64)), "index.tsx stages against KB_NUDGE_PT");
        for c in SPIKE_NOTIFY.iter().filter(|c| !NATIVE_NOTIFY.contains(c)) {
            assert!(page.contains(&format!("case \"{c}\":")), "the page's harness has no branch for {c}");
        }
        for c in NATIVE_NOTIFY {
            assert!(!page.contains(&format!("case \"{c}\":")), "{c} is native code's own");
        }
        let ios = include_str!("platform/ios.rs");
        for c in NATIVE_NOTIFY {
            assert!(ios.contains(&format!("\"{c}\" =>")), "run_spike_cmd runs {c} itself");
        }
    }
}
