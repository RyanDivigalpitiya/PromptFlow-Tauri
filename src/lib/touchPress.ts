import { api } from "./api";
import { caps, fingerEnded, fingerTouching, isPhantomPress, stampedBy } from "./platform";
import { claimLivePress, slotClaims, type PressSource } from "./pointerSession";

/** The touch ARENA (Phase 11.0, design-p11 §4.1.2): one module decides, per finger press, what
 * that press is. A press is a TAP (left to the compat mousedown path, exactly as before Phase
 * 11), a SCROLL (left to iOS), or it is CLAIMED by one recognizer — a long-press (`hold`) or an
 * early move (`move`), asked in a fixed order. Each gesture keeps its own machine (`armGlyph`,
 * `armHandle`, …); the arena only decides who gets the press, hands it a touch `PressSource`,
 * and owns what every claim shares: stopping the native scroll, swallowing the click, the
 * second-finger and pinch cancels, the listener ledger.
 *
 * The rules (CLAUDE.md ▸ Pointer gestures; Phase 10's five hold for every pointer event):
 *   - NO pointer event is ever `preventDefault`ed. A claim stops iOS's pan with a non-passive
 *     `touchmove` prevention on the TOUCHED node (touch events always go to the touchstart's
 *     target, even once it has left the document) and swallows the click with a `touchend`
 *     prevention — touch events, never pointer events — backed by the compat BELT
 *     (`installCompatBelt`), installed before React mounts so it is first among the window's
 *     capture listeners.
 *   - Before a claim nothing is prevented: a press that moves past `SLOP_PX`, or that iOS takes
 *     for a pan (`pointercancel`), is a scroll, and the arena lets go.
 *   - The claim is LIGHT: its timer task only flips the claim, installs the session's listeners
 *     (capture included, through the source), holds the host's scroll (the overflow lock) and arms
 *     the belt; everything visible runs in `claim.afterFrame`, and only while the press is still
 *     live when the frame comes (D11.22).
 *   - One press at a time: a second non-phantom pointerdown or a `gesturestart` cancels a live
 *     touch press, and every claim takes the one live-press slot (`claimLivePress`).
 *   - A Pencil is not a finger: only `pointerType === "touch"` is watched.
 *
 * Stateful (the live press, the belt, the trace subscribers): it declines HMR, as `state/` does. */

/** UIKit's `minimumPressDuration` (D11.2). */
export const LONG_PRESS_MS = 500;
/** How far a finger may drift and still hold (D11.2, D11.21): UIKit's `allowableMovement` is
 * 10 pt, but UIKit counts its pan threshold from the touch's START, so the slop the hold allows
 * eats the margin a lift has — it must stay under the threshold this build sees, `clamp(T − 4, 6,
 * 10)` from the touch check's P0c. The M11.0 run (2026-11-27, the debug build of the Phase 11
 * harness commit, iPad Pro 13-inch (M5) simulator, iOS 26.5) measured T = 9 pt (a finger moved 1 pt
 * every 50 ms straight down the outline was taken by the pan at 9.0 pt in all three runs; moved
 * rightward from the edge zone, never within 30 pt): clamp(5, 6, 10) = 6. */
export const SLOP_PX = 6;
/** The belt's window after a claimed press's pointerup, and its radius round the touch's last
 * point (iOS's tap approximation moves a click at most ~10 px per axis on a 264-ppi iPad, 13 on a
 * mini, plus the touch's last move). */
export const BELT_MS = 400;
export const BELT_PX = 32;
/** A press's node listeners outlive its pointerup by at most this, if no touchend ever comes. */
const SAFETY_MS = 1000;
/** …and a press whose pointer stream the arena left (a cancel, a let-go) — whose finger may stay on
 * the glass far longer: its node listeners wait for that touch's own touchend / touchcancel (or its
 * pointerup, then SAFETY_MS), and only a touch neither ever reaches is dropped after this (review R4,
 * R5: a 1 s bound from the cancel unguarded a cancelled claim's lift, and cut a long pan's touchend
 * off finger mode's book). */
const TOUCH_END_MS = 30_000;
/** A touchstart seen before its pointerdown binds that press's node only if this recent. */
const PENDING_MS = 100;

/** Where and when (`t` = `performance.now()` when the arena HANDLED the event — never
 * `e.timeStamp`: synthetic events built in one loop share one). */
export interface TouchPoint {
  x: number;
  y: number;
  t: number;
}

/** What a recognizer gets when it may take the press. */
export interface TouchClaim {
  pointerId: number;
  /** For the gesture's arm: `{pointerId, touch: true, captureTo: host}`. */
  source: PressSource;
  /** The touch's own target (touchstart's), where its touchmove / touchend go even once detached. */
  node: EventTarget | null;
  start: TouchPoint;
  /** This press stamped finger mode (the first finger after trackpad use): its pointerdown was
   * hit-tested before the finger-mode cells existed, so a recognizer that classifies by target
   * re-reads `document.elementFromPoint(start)` (D11.10). */
  stamped: boolean;
  /** Run fn in the next animation frame, and ONLY if the claim is still live then (D11.22): the
   * claim task itself stays light (D11.21). A dropped frame is traced `{claim: "late", reason}`. */
  afterFrame(fn: () => void): void;
  /** False from the first end of the press: the arena's own pointerup / pointercancel for it (a
   * followTouch claim ignores the pointercancel), its node's touchend / touchcancel, a cancel, the
   * orphan rule, or `end()`. The press stays CLAIMED after it: its touchmoves and touchend are
   * still prevented and the belt stays armed. */
  readonly live: boolean;
  /** The recognizer's session has ended, whatever ended it (its cleanup calls this): drops a
   * pending afterFrame. Idempotent. */
  end(): void;
  /** The claim lifted something (call it from afterFrame): the haptic tick at a lift
   * (`caps.hapticLift`, the iOS command `haptic_lift`), at most once per claim, and none once the
   * claim is not live. */
  lifted(): void;
}

/** One way a finger press can be taken; asked in the order given. Each returns the session's
 * ABORT when it takes the press (the arena runs it on a second finger, a pinch or the slot), or
 * null. */
export interface TouchRecognizer {
  /** Phase 11: "lift" | "menu" | "handle" | "swipe"; Phase 12 adds its own. */
  name: string;
  /** At LONG_PRESS_MS, the finger still within SLOP_PX of its start (a timer task, finger down). */
  hold?(at: TouchPoint, claim: TouchClaim): (() => void) | null;
  /** On the first move past SLOP_PX, before any claim — or, with `moveFromPx`, the first move at
   * least that far from the start. */
  move?(from: TouchPoint, at: TouchPoint, claim: TouchClaim): (() => void) | null;
  /** Ask my `move` only once the finger is this far from its start (Phase 13, D13.25 (c): the phone
   * drawer's `dismiss`, 10 px, so a tap that drifts a few points stays a tap). Until then the press
   * stays watched — nothing let go, nothing prevented — and every recognizer without the field is
   * asked at the slop as before; each recognizer is asked at most once, and the press is let go once
   * every `move` recognizer has been asked and none claimed. No Phase 11 or 12 recognizer sets it,
   * so their presses are decided exactly as before. */
  moveFromPx?: number;
  /** The press lifted unclaimed within SLOP_PX — a tap. true = consume it: its touchend is
   * prevented, so NO compat mousedown / click follows, and the belt is armed at the tap's point as
   * for a claim (an iOS that clicked anyway is caught there). Phase 12.3's tap-to-extend
   * (`touchOutline.ts`'s `extend`); Phase 11 registers none. */
  tap?(at: TouchPoint): boolean;
}

/** Why a live press was cancelled. `resize`: the phone page's layout switched under it (Phase 15,
 * design-p15 D15.4 — `lib/switchCancels.ts`). */
export type CancelReason = "second-pointer" | "pinch" | "slot" | "escape" | "resize";

/** One record per arena decision (spike / dev builds: the recorder logs them). */
export interface TouchTrace {
  id: number;
  claim: string;
  reason?: string;
  type?: string;
  d?: number;
}

type Listener = [EventTarget, string, EventListener, AddEventListenerOptions];
const PASSIVE: AddEventListenerOptions = { passive: true };
const ACTIVE: AddEventListenerOptions = { passive: false };
const CAPTURE_PASSIVE: AddEventListenerOptions = { capture: true, passive: true };

const now = () => performance.now();
const at = (e: { clientX: number; clientY: number }): TouchPoint => ({ x: e.clientX, y: e.clientY, t: now() });
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

function listen(list: Listener[], target: EventTarget, type: string, fn: EventListener, opts: AddEventListenerOptions) {
  target.addEventListener(type, fn, opts);
  list.push([target, type, fn, opts]);
}
function unlistenAll(list: Listener[]) {
  for (const [target, type, fn, opts] of list.splice(0)) target.removeEventListener(type, fn, opts);
}

// ---- the trace -------------------------------------------------------------------------------
const TRACE = caps.spikeHarness || import.meta.env.DEV;
const traceSubs = new Set<(r: TouchTrace) => void>();
function trace(r: TouchTrace) {
  if (!TRACE) return;
  for (const cb of [...traceSubs]) cb(r);
}
/** Spike / dev builds only: one record per arena decision. */
export function onTouchTrace(cb: (r: TouchTrace) => void): () => void {
  if (!TRACE) return () => {};
  traceSubs.add(cb);
  return () => {
    traceSubs.delete(cb);
  };
}

// ---- the press -------------------------------------------------------------------------------
interface Follow {
  h: { move(p: TouchPoint): void; end(p: TouchPoint): void; cancel(): void };
  done: boolean;
}

interface Press {
  pointerId: number;
  host: Element;
  recognizers: TouchRecognizer[];
  start: TouchPoint;
  /** Its pointerdown stamped finger mode from absent (`stampedBy`, read at that pointerdown). */
  stamped: boolean;
  last: TouchPoint;
  /** Recent points, for a follower's velocity (the last 80 ms are what anyone reads). */
  samples: TouchPoint[];
  node: EventTarget | null;
  timer: ReturnType<typeof setTimeout> | null;
  safety: ReturnType<typeof setTimeout> | null;
  /** Watching for a claim (false once it claimed, let go, was cancelled or lifted). */
  watching: boolean;
  /** The pointer stream ended (pointerup / pointercancel seen, or the press was cancelled). */
  pointerDone: boolean;
  claimed: boolean;
  claimName: string | null;
  claim: ClaimImpl | null;
  /** The session's abort, from the recognizer that claimed. */
  abort: (() => void) | null;
  /** The arena's own slot entry (only when the recognizer's arm took none itself). */
  releaseSlot: (() => void) | null;
  follow: Follow | null;
  /** A tap recognizer consumed the tap: the touchend is prevented. */
  consumedTap: boolean;
  /** The `move` recognizers already asked (each at most once, `moveFromPx`). */
  asked: Set<TouchRecognizer>;
  /** Moved past SLOP_PX while a `moveFromPx` recognizer was still short of its distance: no tap. */
  pastSlop: boolean;
  /** The press's own pointermove / pointerup / pointercancel on window. */
  pointerL: Listener[];
  /** The second-finger and pinch cancels on window (kept past a followTouch's pointercancel). */
  cancelL: Listener[];
  /** The node's touchmove / touchend / touchcancel. */
  nodeL: Listener[];
  /** The touch this press is (its binding touchstart's `identifier`; null when unknown): the node's
   * listeners hear only its events, never another finger's on the same node (review R6). */
  touchId: number | null;
  /** After a cancel or a let-go, the press's own pointerup on window (it starts SAFETY_MS). */
  endL: Listener[];
  /** The safety timer's bound (SAFETY_MS or TOUCH_END_MS), so a shorter one replaces a longer. */
  safetyMs: number;
  /** A followTouch session's Escape. */
  keyL: Listener[];
}

/** Each claim's press (a follower's velocity is read after the press stopped being the live one). */
const pressOf = new WeakMap<TouchClaim, Press>();

class ClaimImpl implements TouchClaim {
  pointerId: number;
  source: PressSource;
  node: EventTarget | null;
  start: TouchPoint;
  stamped: boolean;
  private alive = true;
  private ended = false;
  private didLift = false;
  /** What ended it, for a dropped frame's `late` trace. */
  deadReason: string | null = null;
  private press: Press;
  constructor(press: Press) {
    this.press = press;
    this.pointerId = press.pointerId;
    this.source = { pointerId: press.pointerId, touch: true, captureTo: press.host };
    this.node = press.node;
    this.start = press.start;
    this.stamped = press.stamped;
    pressOf.set(this, press);
  }
  get live() {
    return this.alive;
  }
  get isEnded() {
    return this.ended;
  }
  kill(reason: string) {
    if (!this.alive) return;
    this.alive = false;
    this.deadReason = reason;
    releaseHost(this.press);
  }
  afterFrame(fn: () => void) {
    requestAnimationFrame(() => {
      if (this.alive) fn();
      else trace({ id: this.pointerId, claim: "late", reason: this.deadReason ?? "ended" });
    });
  }
  end() {
    if (this.ended) return;
    this.ended = true;
    this.kill("end");
    sessionEnded(this.press);
  }
  lifted() {
    if (!this.alive || this.didLift) return;
    this.didLift = true;
    if (caps.hapticLift) void api.hapticLift();
  }
}

/** The one live touch press (the arena watches one finger at a time). */
let live: Press | null = null;
/** A host's touchstart that came BEFORE its pointerdown (whichever comes second binds the node). */
let pending: { target: EventTarget | null; t: number; touchId: number | null } | null = null;

/** From a pointerdown handler (records and installs listeners only — rule 3). Touch only; a
 * second watcher for the same pointerId appends its recognizers (capture-phase hosts first). */
export function watchTouchPress(e: PointerEvent, host: Element, recognizers: TouchRecognizer[]): void {
  if (!caps.touchGestures || e.pointerType !== "touch" || isPhantomPress(e)) return;
  if (live && live.pointerId === e.pointerId && live.watching) {
    const same = live;
    same.recognizers.push(...recognizers);
    if (same.timer === null && recognizers.some((r) => r.hold)) same.timer = setTimeout(() => onHold(same), LONG_PRESS_MS);
    return;
  }
  if (live) cancelPress(live, "second-pointer");
  const start = at(e);
  const press: Press = {
    pointerId: e.pointerId,
    host,
    recognizers: [...recognizers],
    start,
    // The platform's capture listener on window ran before any host's handler: it knows.
    stamped: stampedBy(e.pointerId),
    last: start,
    samples: [start],
    node: null,
    timer: null,
    safety: null,
    watching: true,
    pointerDone: false,
    claimed: false,
    claimName: null,
    claim: null,
    abort: null,
    releaseSlot: null,
    follow: null,
    consumedTap: false,
    asked: new Set(),
    pastSlop: false,
    pointerL: [],
    cancelL: [],
    nodeL: [],
    touchId: null,
    endL: [],
    safetyMs: 0,
    keyL: [],
  };
  live = press;
  const mine = (ev: Event) => (ev as PointerEvent).pointerId === press.pointerId;
  listen(press.pointerL, window, "pointermove", (ev) => mine(ev) && onMove(press, ev as PointerEvent), PASSIVE);
  listen(press.pointerL, window, "pointerup", (ev) => mine(ev) && onUp(press, ev as PointerEvent), PASSIVE);
  listen(press.pointerL, window, "pointercancel", (ev) => mine(ev) && onPointerCancel(press), PASSIVE);
  // A second finger: any non-phantom pointerdown with another id (capture: before any host).
  listen(
    press.cancelL,
    window,
    "pointerdown",
    (ev) => {
      const p = ev as PointerEvent;
      if (p.pointerId === press.pointerId || isPhantomPress(p)) return;
      cancelPress(press, "second-pointer");
    },
    CAPTURE_PASSIVE,
  );
  listen(press.cancelL, window, "gesturestart", () => cancelPress(press, "pinch"), PASSIVE);
  if (press.recognizers.some((r) => r.hold)) press.timer = setTimeout(() => onHold(press), LONG_PRESS_MS);
  if (pending && now() - pending.t <= PENDING_MS) bindNode(press, pending.target, pending.touchId);
  pending = null;
}

/** A host's passive touchstart: binds the touch's node listeners (whichever of pointerdown and
 * touchstart comes second does the binding — Playwright gives pointerdown first, iOS's order is
 * read from the device). */
export function noteTouchStart(e: TouchEvent): void {
  const touchId = e.changedTouches?.[0]?.identifier ?? null;
  if (live && live.watching && live.node === null && live.nodeL.length === 0) {
    bindNode(live, e.target, touchId);
    return;
  }
  pending = { target: e.target, t: now(), touchId };
}

/** The press's own touch among a touch event's changed touches (any, when its identifier is
 * unknown), or null when the event is another finger's. */
function ownTouch(press: Press, te: TouchEvent): Touch | null {
  const list = te.changedTouches;
  if (!list || list.length === 0) return null;
  if (press.touchId === null) return list[0];
  for (let i = 0; i < list.length; i++) if (list[i].identifier === press.touchId) return list[i];
  return null;
}

function bindNode(press: Press, node: EventTarget | null, touchId: number | null = null) {
  if (!node) return;
  press.node = node;
  press.touchId = touchId;
  if (press.claim) press.claim.node = node;
  // Each listener hears only THIS press's touch (review R6): another finger whose touchstart hit
  // the same node sends its touchmove / touchend here too, and its lift must neither be prevented
  // for this press's claim nor end this press (unbinding it, and telling finger mode's book a
  // finger still down had lifted).
  listen(
    press.nodeL,
    node,
    "touchmove",
    (ev) => {
      const te = ev as TouchEvent;
      const t = ownTouch(press, te);
      if (!t) return;
      if (press.claimed && te.cancelable) te.preventDefault();
      // Finger mode's book: a touch still moving is a finger still down, through a pan that took
      // its pointer events (review R5).
      fingerTouching(press.pointerId);
      // A follower hears each new position once, from whichever of the pointermove and the
      // touchmove brings it (after iOS's pan took the pointer, only the touchmove does).
      if (press.follow && !press.follow.done && (t.clientX !== press.last.x || t.clientY !== press.last.y)) {
        const p = { x: t.clientX, y: t.clientY, t: now() };
        press.last = p;
        sample(press, p);
        press.follow.h.move(p);
      }
    },
    ACTIVE,
  );
  listen(
    press.nodeL,
    node,
    "touchend",
    (ev) => {
      const te = ev as TouchEvent;
      if (!ownTouch(press, te)) return;
      if ((press.claimed || press.consumedTap) && te.cancelable) te.preventDefault();
      touchEnded(press, "touchend");
    },
    ACTIVE,
  );
  listen(
    press.nodeL,
    node,
    "touchcancel",
    (ev) => {
      if (ownTouch(press, ev as TouchEvent)) touchEnded(press, "touchcancel");
    },
    PASSIVE,
  );
}

function sample(press: Press, p: TouchPoint) {
  press.samples.push(p);
  while (press.samples.length > 2 && p.t - press.samples[0].t > 200) press.samples.shift();
}

function onMove(press: Press, e: PointerEvent) {
  const p = at(e);
  const moved = p.x !== press.last.x || p.y !== press.last.y;
  press.last = p;
  sample(press, p);
  if (press.claimed) {
    beltFollow(press, p);
    if (press.follow && !press.follow.done && moved) press.follow.h.move(p);
    return;
  }
  const d = dist(press.start, p);
  if (!press.watching || d <= SLOP_PX) return;
  clearHold(press);
  press.pastSlop = true;
  // Each `move` recognizer is asked once: at the first move past the slop, or — with `moveFromPx` —
  // at the first move that reaches its distance; one still short of it keeps the press watched.
  let pending = false;
  for (const r of press.recognizers) {
    if (!r.move || press.asked.has(r)) continue;
    if (r.moveFromPx !== undefined && d < r.moveFromPx) {
      pending = true;
      continue;
    }
    press.asked.add(r);
    if (tryClaim(press, r, (c) => r.move!(press.start, p, c))) return;
  }
  if (!pending) letGo(press, "scroll");
}

function onHold(press: Press) {
  press.timer = null;
  if (live !== press || !press.watching || press.claimed) return;
  // Where the finger is now, at the timer's own clock.
  const here = { x: press.last.x, y: press.last.y, t: now() };
  for (const r of press.recognizers) {
    if (!r.hold) continue;
    if (tryClaim(press, r, (c) => r.hold!(here, c))) return;
  }
}

/** Ask one recognizer; a non-null answer is the claim. Kept light (D11.21): the claim flag, the
 * session (the recognizer's arm, in this same task), the slot, the belt — nothing visible. */
function tryClaim(press: Press, r: TouchRecognizer, ask: (c: ClaimImpl) => (() => void) | null): boolean {
  const claim = new ClaimImpl(press);
  const before = slotClaims();
  // The claim flag FIRST (§4.1.2 step 5): the recognizer's arm already sees a claimed press.
  press.claimed = true;
  press.claimName = r.name;
  const abort = ask(claim);
  if (!abort) {
    press.claimed = false;
    press.claimName = null;
    return false;
  }
  press.watching = false;
  press.claim = claim;
  press.abort = abort;
  clearHold(press);
  // The recognizer's arm took the one live-press slot itself (a gesture's own arm does); a
  // recognizer that arms no gesture (the menu, a follower) gets the arena's entry.
  if (slotClaims() === before) press.releaseSlot = claimLivePress(() => cancelPress(press, "slot"));
  holdHost(press);
  armBelt(press);
  trace({ id: press.pointerId, claim: r.name });
  return true;
}

function onUp(press: Press, e: PointerEvent) {
  const p = at(e);
  press.last = p;
  press.pointerDone = true;
  // The ARENA's pointerup listener was registered at the pointerdown and a claimed session's
  // at the claim, so this runs first: nothing here may assume the session has ended.
  if (press.claimed) {
    press.claim!.kill("pointerup");
    beltCountdown(press);
    if (press.follow && !press.follow.done) {
      endFollow(press, p);
      return;
    }
    // The finger is up: no second finger or pinch can cancel it any more.
    unlistenAll(press.pointerL);
    unlistenAll(press.cancelL);
    if (live === press) live = null;
    endClaimSoon(press);
    startSafety(press);
    return;
  }
  clearHold(press);
  press.watching = false;
  unlistenAll(press.pointerL);
  unlistenAll(press.cancelL);
  // Lifted while a `moveFromPx` recognizer was still pending: it moved past the slop, so it is no
  // arena tap — a let-go, nothing prevented (iOS's own tap still clicks it if its tolerance allows).
  if (press.pastSlop) {
    trace({ id: press.pointerId, claim: "scroll", reason: "lifted pending" });
    if (live === press) live = null;
    startSafety(press);
    return;
  }
  if (dist(press.start, p) <= SLOP_PX) {
    for (const r of press.recognizers) {
      if (r.tap?.(p)) {
        press.consumedTap = true;
        break;
      }
    }
    trace({ id: press.pointerId, claim: "tap", reason: press.consumedTap ? "consumed" : undefined });
    // A consumed tap's touchend is prevented (its node listener), which removes the compat events;
    // the belt backs that up exactly as for a claim (design-p12 §11 item 1), its window counted from
    // the touch's end.
    if (press.consumedTap) armBelt(press);
  }
  if (live === press) live = null;
  startSafety(press);
}

function onPointerCancel(press: Press) {
  press.pointerDone = true;
  if (press.claimed) {
    if (press.follow && !press.follow.done) {
      // A follower follows its TOUCH events past iOS's pan (D11.12): only the press's own
      // pointer listeners go; the second-finger and pinch cancels stay to its end.
      unlistenAll(press.pointerL);
      return;
    }
    press.claim!.kill("pointercancel");
    unlistenAll(press.pointerL);
    unlistenAll(press.cancelL);
    if (live === press) live = null;
    endClaimSoon(press);
    startSafety(press);
    return;
  }
  letGo(press, "scroll");
}

/** The pointer stream of a claimed press ended: its session (a trackPress on the same pointer)
 * ended in this same dispatch. A recognizer with no session of its own (the menu) is over now
 * too, so its claim is ended in the next task — releasing the arena's slot entry. */
function endClaimSoon(press: Press) {
  setTimeout(() => {
    if (press.claim && !press.claim.isEnded) press.claim.end();
  }, 0);
}

/** Unclaimed: iOS keeps the press (a pan); nothing was prevented. The node listeners stay to
 * its touchend, where they only listen — however long the pan (finger mode's book hears the real
 * lift there, review R5) — bounded by its pointerup if one comes (`awaitTouchEnd`). */
function letGo(press: Press, why: "scroll" | "orphan") {
  clearHold(press);
  press.watching = false;
  // A move past the slop lets go while the pointer is still live; a pointercancel ended it.
  const pointerLive = !press.pointerDone;
  press.pointerDone = true;
  unlistenAll(press.pointerL);
  unlistenAll(press.cancelL);
  if (live === press) live = null;
  if (why === "scroll") trace({ id: press.pointerId, claim: "scroll" });
  awaitTouchEnd(press, pointerLive);
}

/** A cancel (second finger, pinch, the slot, Escape): a live candidate is dropped, a live claim
 * aborted. A claimed press stays claimed — its touchmoves and touchend are still prevented. */
function cancelPress(press: Press, reason: CancelReason) {
  if (live !== press && !press.claimed) return;
  if (press.claimed && press.claim!.isEnded) {
    // Its session is over already: only the window's listeners are left to go.
    unlistenAll(press.pointerL);
    unlistenAll(press.cancelL);
    if (live === press) live = null;
    return;
  }
  trace({ id: press.pointerId, claim: "cancel", reason });
  clearHold(press);
  press.watching = false;
  const pointerLive = !press.pointerDone;
  press.pointerDone = true;
  unlistenAll(press.pointerL);
  unlistenAll(press.cancelL);
  if (live === press) live = null;
  if (press.claimed) {
    press.claim!.kill(reason);
    if (press.follow && !press.follow.done) {
      press.follow.done = true;
      unlistenAll(press.keyL);
      press.follow.h.cancel();
      press.claim!.end();
    } else {
      press.abort?.();
      if (!press.claim!.isEnded) press.claim!.end();
    }
  }
  // The finger is still down: its node listeners — the claim's touchmove and touchend prevention
  // included — stay to its own touchend, not a second past the cancel (review R4, spec step 8).
  awaitTouchEnd(press, pointerLive);
}

/** The node's touchend / touchcancel: the touch is over. After its pointerup on iOS (so the
 * touchend prevention above still ran); a touch event still reaches a node that has left the
 * document, where a pointer event reaches no window listener — so this is also where a press
 * whose pointer stream was lost with its node is found (the ORPHAN rule, below). */
function touchEnded(press: Press, type: "touchend" | "touchcancel") {
  // The finger is off the glass, whether or not its pointer events could still reach the window
  // (finger mode's book: a lost release must not pin the stamp — D11.6).
  fingerEnded(press.pointerId);
  beltCountdown(press);
  if (press.follow && !press.follow.done) {
    if (type === "touchend") endFollow(press, press.last);
    else {
      press.follow.done = true;
      press.claim!.kill("touchcancel");
      press.pointerDone = true;
      unlistenAll(press.keyL);
      unlistenAll(press.pointerL);
      unlistenAll(press.cancelL);
      if (live === press) live = null;
      trace({ id: press.pointerId, claim: "cancel", reason: "touchcancel" });
      press.follow.h.cancel();
      press.claim!.end();
    }
  } else if (press.claim) {
    press.claim.kill(type);
  }
  unlistenAll(press.nodeL);
  unlistenAll(press.endL);
  clearSafety(press);
  // The orphan rule (D11.4): a claimed session still live once its node's touch ended has lost
  // its pointer stream — abort it in the next task (a pointerup that comes second still ends it
  // normally first). An UNCLAIMED press in the same state is let go the same way, so its hold
  // timer can never claim a press that has lifted.
  setTimeout(() => {
    if (press.claimed) {
      // Its pointer stream was seen to end (or the session already ended): not an orphan.
      if (press.claim!.isEnded || press.pointerDone) return;
      trace({ id: press.pointerId, claim: "orphan" });
      press.pointerDone = true;
      unlistenAll(press.pointerL);
      unlistenAll(press.cancelL);
      if (live === press) live = null;
      press.abort?.();
      if (!press.claim!.isEnded) press.claim!.end();
      return;
    }
    if (!press.pointerDone) {
      trace({ id: press.pointerId, claim: "orphan", reason: "unclaimed" });
      letGo(press, "orphan");
      unlistenAll(press.nodeL);
      unlistenAll(press.endL);
      clearSafety(press);
    }
  }, 0);
}

/** The recognizer's session ended (its cleanup called `claim.end()`). */
function sessionEnded(press: Press) {
  press.releaseSlot?.();
  press.releaseSlot = null;
  if (press.pointerDone) {
    unlistenAll(press.pointerL);
    unlistenAll(press.cancelL);
    if (live === press) live = null;
  }
}

function clearHold(press: Press) {
  if (press.timer !== null) clearTimeout(press.timer);
  press.timer = null;
}
/** The node listeners' bound: SAFETY_MS after the press's pointerup (spec step 8), or `ms`. A
 * shorter bound replaces a longer one; a longer never extends a shorter. */
function startSafety(press: Press, ms = SAFETY_MS) {
  // No node bound: no touchend will tell the belt the finger lifted, so its window starts now
  // (else a claim cancelled before its lift would leave the belt armed for the next mouse press).
  if (press.nodeL.length === 0) beltCountdown(press);
  if (press.nodeL.length === 0) return;
  if (press.safety !== null) {
    if (press.safetyMs <= ms) return;
    clearTimeout(press.safety);
  }
  press.safetyMs = ms;
  press.safety = setTimeout(() => {
    press.safety = null;
    unlistenAll(press.nodeL);
    unlistenAll(press.endL);
    beltCountdown(press);
  }, ms);
}
function clearSafety(press: Press) {
  if (press.safety !== null) clearTimeout(press.safety);
  press.safety = null;
}
/** The arena left the press's pointer stream (a cancel, a let-go) while its finger may still be
 * down: the node listeners wait for that touch's own touchend / touchcancel (`touchEnded`). If the
 * pointer is still live its pointerup starts the usual SAFETY_MS; a touch that reaches neither is
 * dropped after TOUCH_END_MS. No node bound: the belt's window starts now, as startSafety's. */
function awaitTouchEnd(press: Press, pointerLive: boolean) {
  if (press.nodeL.length === 0) {
    beltCountdown(press);
    return;
  }
  if (pointerLive && press.endL.length === 0)
    listen(
      press.endL,
      window,
      "pointerup",
      (ev) => {
        if ((ev as PointerEvent).pointerId !== press.pointerId) return;
        unlistenAll(press.endL);
        startSafety(press);
      },
      PASSIVE,
    );
  startSafety(press, TOUCH_END_MS);
}

// ---- the overflow lock (D11.3) ----------------------------------------------------------------
/** The class a claimed press's host carries from the claim's task until the claim stops being
 * live (every end: the up, a pointercancel — not a follower's —, the node's touchend or
 * touchcancel, a cancel, the orphan rule, `end()`). CSS gives it `overflow-y: hidden` (mobile only):
 * WebKit turns the host's UIScrollView off at the next layer-tree commit, so iOS's pan cannot take a
 * finger that moves fast right after its lift — the claim's touchmove prevention alone can lose
 * that race once a fingertip's jitter has spent WebKit's first-touchmove deferral. Built by Phase
 * 11's C5 on its rule's evidence: in the iPad simulator 3 of 5 "fast" lifts (12 pt in one 8 ms step
 * right after the claim) got a touch pointercancel after their claim without it. A programmatic
 * scrollTop (the edge auto-scroll) still scrolls a hidden overflow. */
export const TOUCH_HELD = "touch-held";
let heldBy: Press | null = null;
function holdHost(press: Press) {
  if (heldBy && heldBy !== press) releaseHost(heldBy);
  heldBy = press;
  press.host.classList.add(TOUCH_HELD);
}
/** Only the press that holds it lets go: a late end of an older claim never frees a newer one's. */
function releaseHost(press: Press) {
  if (heldBy !== press) return;
  heldBy = null;
  press.host.classList.remove(TOUCH_HELD);
}

// ---- following a claimed press by its touch events (the swipe) -------------------------------
/** A claimed press followed by its TOUCH events (the swipe): positions from the window
 * pointermove and the node's touchmove, the end at the node's touchend (or the pointerup,
 * whichever comes first); a pointercancel is ignored; touchcancel, a second finger, a pinch, the
 * slot or Escape cancel — after a pointercancel too: the arena then removes only the press's own
 * pointermove / pointerup / pointercancel and keeps its second-finger and pinch listeners. Returns
 * the session's abort. */
export function followTouch(claim: TouchClaim, h: Follow["h"]): () => void {
  const press = pressOf.get(claim);
  if (!press || press !== live) return () => {};
  const follow: Follow = { h, done: false };
  press.follow = follow;
  listen(
    press.keyL,
    window,
    "keydown",
    (ev) => {
      if ((ev as KeyboardEvent).key === "Escape") cancelPress(press, "escape");
    },
    { capture: true },
  );
  return () => {
    if (follow.done) return;
    follow.done = true;
    press.claim?.kill("abort");
    unlistenAll(press.keyL);
    h.cancel();
    press.claim?.end();
  };
}

function endFollow(press: Press, p: TouchPoint) {
  const f = press.follow!;
  f.done = true;
  press.claim!.kill("touchend");
  unlistenAll(press.keyL);
  unlistenAll(press.pointerL);
  unlistenAll(press.cancelL);
  if (live === press) live = null;
  f.h.end(p);
  press.claim!.end();
}

/** A claimed follower's velocity over its last 80 ms (px/ms, rightward positive). */
export function followVelocity(claim: TouchClaim): number {
  const s = pressOf.get(claim)?.samples ?? [];
  if (s.length < 2) return 0;
  const last = s[s.length - 1];
  const first = s.find((p) => last.t - p.t <= 80) ?? s[0];
  return last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
}

// ---- the hosts, the tap regions ------------------------------------------------------------
/** Installs the up-front guards on a stable host (mobile, once per mount): a passive touchstart →
 * noteTouchStart, and a NON-passive touchmove that prevents while a claim is live (a node binding
 * that missed). Returns the remover. */
export function installTouchHost(host: HTMLElement): () => void {
  if (!caps.touchGestures) return () => {};
  const onStart = (e: Event) => noteTouchStart(e as TouchEvent);
  const onMoveGuard = (e: Event) => {
    if (live?.claimed && e.cancelable) e.preventDefault();
  };
  host.addEventListener("touchstart", onStart, PASSIVE);
  host.addEventListener("touchmove", onMoveGuard, ACTIVE);
  return () => {
    host.removeEventListener("touchstart", onStart, PASSIVE);
    host.removeEventListener("touchmove", onMoveGuard, ACTIVE);
  };
}

const NOOP = () => {};
/** A ref callback that makes an element a tap responder of its own (D11.20): a no-op `mouseover`
 * listener (MouseMoveRelated qualifies a node for iOS's `nodeWillRespondToMouseEvents`, and the
 * content-change observer's actionable test reads only MouseClickRelated, so the region never
 * becomes "actionable"), so iOS's tap approximation never re-aims a tap in it onto a neighbour's
 * button. `undefined` on the desktop: React attaches nothing. */
export const tapRegionRef: ((el: HTMLElement | null) => void | (() => void)) | undefined = caps.touchGestures
  ? (el) => {
      if (!el) return;
      el.addEventListener("mouseover", NOOP);
      return () => el.removeEventListener("mouseover", NOOP);
    }
  : undefined;

const composedRegions = new WeakMap<object, (el: HTMLElement | null) => () => void>();
/** `tapRegionRef` for an element that already has a ref object: one callback that fills `ref` and
 * makes the element a tap region, the SAME function for that ref every render (kept per ref
 * object), so React never detaches and re-attaches it. On the desktop it is `ref` itself — the
 * element's ref exactly as it was. */
export function tapRegionWith<T extends HTMLElement>(ref: { current: T | null }): { current: T | null } | ((el: T | null) => () => void) {
  const region = tapRegionRef;
  if (!region) return ref;
  let cb = composedRegions.get(ref);
  if (!cb) {
    cb = (el) => {
      ref.current = el as T | null;
      const off = region(el);
      return () => {
        ref.current = null;
        if (off) off();
      };
    };
    composedRegions.set(ref, cb);
  }
  return cb;
}

/** A touch session armed OUTSIDE the arena — the focus pane's grip, which arms at its own finger
 * pointerdown (it is `touch-action: none`, so nothing competes for it) — takes the arena's two
 * cancels too (principle 5; Phase 11 review R9): another non-phantom pointerdown (window CAPTURE,
 * before any host) or a `gesturestart` runs `abort`, as either aborts every claimed press — so a
 * pinch whose first finger lands on the pane's edge never resizes the pane while the text scales.
 * Traced `{claim: "cancel", reason, type: "outside"}`. Nothing for a mouse or compat source.
 * Returns the remover (idempotent; the session calls it when it ends, whatever ended it). */
export function abortOnSecondTouch(src: PressSource, abort: () => void): () => void {
  if (src === "mouse" || src.touch !== true) return () => {};
  const id = src.pointerId;
  const list: Listener[] = [];
  const cancel = (reason: CancelReason) => {
    unlistenAll(list);
    trace({ id, claim: "cancel", reason, type: "outside" });
    abort();
  };
  listen(
    list,
    window,
    "pointerdown",
    (ev) => {
      const p = ev as PointerEvent;
      if (p.pointerId !== id && !isPhantomPress(p)) cancel("second-pointer");
    },
    CAPTURE_PASSIVE,
  );
  listen(list, window, "gesturestart", () => cancel("pinch"), PASSIVE);
  return () => unlistenAll(list);
}

/** After a finger's MOVED drag on a `touch-action: none` grip, iOS can still send that press's compat
 * mousedown, mouseup and click — at the press's START point, about 35 ms after the lift (measured on the
 * iPhone's drawer grip: C5a's phone check, a 36 pt narrowing drag from x 316 got all three at 316, by
 * then over the scrim, which closed the drawer; a widening drag's would land inside the pane, on a stage
 * segment or a member's title). No pan cancels them, since the grip takes none. Eaten here, each type at
 * most once, within BELT_PX of the press's start or its end, until BELT_MS after the lift (the compat
 * belt's numbers); any new press that is not iPadOS's phantom ends it at once, so a real tap that follows
 * is never eaten. Window capture: before React's handlers. Called by the phone drawer's grip
 * (`FocusPane`) and by the Project Tracker's divider (`ProjectTracker`, step 3.4), whose drag moves the
 * divider away from the press's start, so the start lands on a chevron or an outline row. */
export function eatGripCompat(start: { x: number; y: number }, end: { x: number; y: number }): void {
  const until = performance.now() + BELT_MS;
  const types = ["mousedown", "mouseup", "click"];
  const eaten = new Set<string>();
  const near = (m: MouseEvent, p: { x: number; y: number }) => Math.hypot(m.clientX - p.x, m.clientY - p.y) <= BELT_PX;
  const eat = (e: Event) => {
    const m = e as MouseEvent;
    if (performance.now() > until) return off();
    if (eaten.has(e.type) || !(near(m, start) || near(m, end))) return;
    eaten.add(e.type);
    e.preventDefault();
    e.stopImmediatePropagation();
    if (eaten.size === types.length) off();
  };
  const onDown = (e: Event) => {
    if (!isPhantomPress(e as PointerEvent)) off();
  };
  const timer = window.setTimeout(() => off(), BELT_MS);
  function off() {
    window.clearTimeout(timer);
    for (const t of types) window.removeEventListener(t, eat, true);
    window.removeEventListener("pointerdown", onDown, true);
  }
  for (const t of types) window.addEventListener(t, eat, true);
  window.addEventListener("pointerdown", onDown, true);
}

/** The live touch press, for the spike's F10 and Phase 12's recognizers: its pointer, the
 * recognizer that claimed it (null before a claim) and whether it is claimed. */
export function liveTouch(): { pointerId: number; name: string | null; claimed: boolean } | null {
  if (!live) return null;
  return { pointerId: live.pointerId, name: live.claimName, claimed: live.claimed };
}

export function cancelLiveTouch(reason: CancelReason): void {
  if (live) cancelPress(live, reason);
}

// ---- the compat belt ---------------------------------------------------------------------------
interface Belt {
  owner: Press;
  x: number;
  y: number;
  until: number | null;
  eaten: Set<string>;
}
let belt: Belt | null = null;
let beltInstalled = false;

function armBelt(press: Press) {
  belt = { owner: press, x: press.last.x, y: press.last.y, until: null, eaten: new Set() };
}
function beltFollow(press: Press, p: TouchPoint) {
  if (belt?.owner === press) [belt.x, belt.y] = [p.x, p.y];
}
function beltCountdown(press: Press) {
  if (belt?.owner === press && belt.until === null) belt.until = now() + BELT_MS;
}

/** The compat belt, installed ONCE from main.tsx right after installPlatformWatches(), before
 * React mounts (D11.18) — so its window CAPTURE listeners run before every other one: the menu's
 * dismissal, `watchPending`, MenuHost's and `clearSelectionOnOutsidePress`, all registered at a
 * mount or later. Armed by a claim (or a consumed tap, Phase 12.3) at the touch's last point; while armed, the first compat
 * `mousedown`, `mouseup` and `click` within BELT_PX of it are prevented and stopped (each at most
 * once) and traced — compat MOUSE events, never pointer events. It disarms BELT_MS after the
 * claimed press's pointerup (or its touch's end), or at once at any new pointerdown that is not
 * iPadOS's phantom — a finger's, a pen's or the trackpad's: a new press is never eaten (a quick tap
 * or a trackpad click on the long-press menu's first item, within 32 px of the press point, must
 * reach the item). `touchend.preventDefault` is the primary suppression;
 * the belt covers an iOS that clicks anyway. */
export function installCompatBelt(): void {
  if (!caps.touchGestures || beltInstalled || typeof window === "undefined") return;
  beltInstalled = true;
  const eat = (e: Event) => {
    if (!belt) return;
    if (belt.until !== null && now() > belt.until) {
      belt = null;
      return;
    }
    const m = e as MouseEvent;
    if (belt.eaten.has(e.type)) return;
    const d = Math.hypot(m.clientX - belt.x, m.clientY - belt.y);
    if (d > BELT_PX) return;
    belt.eaten.add(e.type);
    e.preventDefault();
    e.stopImmediatePropagation();
    trace({ id: belt.owner.pointerId, claim: "belt", type: e.type, d: Math.round(d * 10) / 10 });
  };
  for (const type of ["mousedown", "mouseup", "click"]) window.addEventListener(type, eat, { capture: true, passive: false });
  // Any NEW press disarms it — a finger's, a pen's and a trackpad click's alike (review R12: on the
  // folio a click on the long-press menu's first item, within 32 px of the finger, was eaten). Never
  // iPadOS's phantom press, and a compat event has no pointerdown of its own.
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (!isPhantomPress(e)) belt = null;
    },
    CAPTURE_PASSIVE,
  );
}

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
