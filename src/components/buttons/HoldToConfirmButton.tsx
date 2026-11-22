// @sparc-design-system component=buttons/hold-to-confirm-button sha=8c1ff77 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/buttons/hold-to-confirm-button, rev 1,
// SPARC_DESIGN_SYSTEM @ 8c1ff77 (identical at 661641e). Ported AS WRITTEN apart from what
// PromptFlow has to translate, each marked "PromptFlow:" below:
//   1. No Tailwind: the classes are `HoldToConfirmButton.css`, in em off the dialog the
//      button sits in; the `text-sm` sits on each stacked label so the button's `p-3`
//      stays 0.75em of the dialog — the Design System's 12px at scale 1.
//   2. NO `setPointerCapture`. PromptFlow takes no pointer capture for a mouse (CLAUDE.md,
//      *Pointer gestures*, rule 4: it pins `:hover` to the pressed element and retargets
//      the compatibility events). The gesture keeps every guard without it: the hook's own
//      `pointerleave` — "the real cancel if capture was never granted", as its comment
//      below says — now IS the drag-away cancel, and `pointermove` still measures by hand.
//      Nothing here calls `preventDefault` on a pointer event (rule 2).
//   3. `-webkit-touch-callout: none` while it demands a hold: iOS's long-press callout
//      would otherwise land on a finger held for three seconds and cancel it.
// The gesture, its guards, the latch, the swallowed click, the stacked labels, the sweep
// and the live region are the Design System's, unchanged. Update it from there, never by
// hand here.
//
// HOLD TO CONFIRM BUTTON — a SPARC UI Component (components/buttons/hold-to-confirm-button).
//
// THE DESTRUCTIVE CONFIRM BUTTON — a press-and-hold-for-N-seconds confirm, or on
// request a plain click. Born in SPARC CS as `components/HoldToConfirmButton.tsx`
// over the hook `hooks/useHoldToConfirm.ts`; the two are one file here, because an
// adopting app receives every listed file flat into one folder. Both are exported:
// `useHoldToConfirm` owns the GESTURE (timing, pointer and keyboard rules) and a
// caller with its own markup (SPARC CS's transfer dialog, its Monitor's DELETE)
// uses it bare; `HoldToConfirmButton` owns what the gesture LOOKS like — the
// maroon sweep that IS the countdown, the three stacked labels, and the live
// region that announces it.
//
// This is a safety control. Every rule below was found the hard way, and a second
// hand-written copy would inherit the bugs rather than the fixes — so there is ONE
// implementation of the gesture, and every guard stays.
//
// ⚠ ONE ELEMENT, TWO BEHAVIOURS — `hold={false}` makes it a click WITHOUT changing
// the element, its box or its labels. A confirm whose verdict can land after it
// opens (SPARC CS's This Computer delete holds only while the server has no copy,
// and a fresh probe can flip that seconds later) flips between the two. A first
// cut rendered two different elements for the two shapes: React remounted the
// button under the operator's pointer, which dropped keyboard focus to <body>,
// changed the button's width by ~80px (the hold's box is sized by its widest
// ghost label, "Deleting in 3...", and a plain button was not) so Cancel slid
// sideways, and — worst — unmounted a hold IN PROGRESS with no abort, no hint and
// a release that did nothing, because a replaced pointerdown target gets the
// `pointerup` but never the `click` (measured in both engines). Now the same
// <button> swaps its handlers; the ghost labels keep the width in both modes; and
// the shape is LATCHED while a gesture is live (`hold || holding`), so a verdict
// landing mid-press lets the hold finish or abort on its own terms and only then
// re-derives the shape.
//
// ⚠ AND THE CLICK THAT FOLLOWS A HOLD GESTURE IS SWALLOWED. `setPointerCapture`
// retargets the compatibility `click` to this button, so every pointer hold —
// released early, dragged away, or completed — is followed by a `click`. While the
// shape is a hold that click has no handler and is harmless; but the release is
// what ENDS the latch, so a hold released early after the verdict flipped to
// "safe" re-derived the element to a click BEFORE its own trailing click arrived —
// which then fired `onComplete`. That is a delete from a release that was meant to
// abort one, and it happened (two experiments deleted on the dev machine,
// 2026-09-09, one per engine). Now `pressedAsHold` is set on every press made in
// hold mode and the click handler eats exactly one click while it is set; a press
// made in click mode clears it first, so a stale flag from a cancelled hold (no
// click follows a context-menu cancel) cannot swallow a real click later.
// (PromptFlow: without capture, a click follows a hold only when it is released ON the
// button; the guard is kept as written all the same.)
//
// ⚠ THE DOM SHAPE IS A CONTRACT that SPARC CS's headless checks read: the SHAPE as
// `data-hold-button` ("hold" | "click"), the hold's STATE on the caller-named
// `stateAttr` at rest, the sweep as the FIRST `span[aria-hidden]` child at 0
// width, the labels after it carrying no `aria-hidden` of their own, the live
// region OUTSIDE the button, and the button's width across the two shapes.

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import "./HoldToConfirmButton.css";

// ---------------------------------------------------------------------------
// The gesture — useHoldToConfirm
// ---------------------------------------------------------------------------
//
// ⚠ WHAT A CALLER OF THE BARE HOOK STILL OWES, because the hook cannot do it
// (HoldToConfirmButton below does all three):
//
//   * ONE PERMANENT `aria-live` REGION, not an `aria-live` that moves between the
//     labels as they swap. A live region must exist BEFORE its content changes for
//     the change to be announced at all; three regions each created already
//     holding their text announce nothing;
//   * the SWEEP must be driven by a CSS transition of exactly `seconds`, and it
//     must NOT be disabled under `prefers-reduced-motion`. Frozen, it jumps to
//     100% at press and reports the deed as done for the whole hold while nothing
//     has happened. The fill IS the countdown, not decoration;
//   * `disabled` has to be passed, not just applied to the button. A native
//     `disabled` attribute suppresses pointerdown, but not the keyboard path on
//     every browser, and a hold that arms while a request is in flight fires a
//     second one.
//
// ⚠ WHY EXPLICIT PER-SECOND TIMEOUTS AND NOT AN INTERVAL: so the label's 3→2→1 and
// the sweep's single N-second CSS transition stay in lockstep instead of drifting
// apart. And the fire is a plain timeout callback, NEVER a setState updater —
// StrictMode double-invokes updaters, which would run the action twice.

/** Why a hold ended without firing.
 *
 *  `"release"` is the quick press-and-release — somebody CLICKED a control that
 *  wants to be held. It is the only one of the three that means "you used this
 *  wrong", which is why a caller reveals its "Hold down button" hint on it alone:
 *  a drag-away is the deliberate escape hatch and a cancel is the OS taking the
 *  input, and printing an instruction at either reads as nagging.
 *
 *  ⚠ This cannot be recovered from an `onClick` on the caller's side.
 *  `setPointerCapture` retargets the compatibility click to the button, so a click
 *  ALSO fires after a drag-away and after a COMPLETED hold — which would print the
 *  hint at the instant the deed fired. */
export type HoldAbortReason = "release" | "dragaway" | "cancel";

export type HoldHandlers = {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onContextMenu: () => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
  onKeyUp: (e: ReactKeyboardEvent<HTMLElement>) => void;
  onBlur: () => void;
};

export type HoldToConfirm = {
  /** True from press until release or completion. Drives the sweep's width. */
  holding: boolean;
  /** Seconds remaining, `seconds` down to 1. Drives the countdown label. */
  count: number;
  /** Spread onto the button. */
  handlers: HoldHandlers;
};

export function useHoldToConfirm({
  seconds,
  onComplete,
  onAbort,
  disabled = false,
}: {
  seconds: number;
  /** Fired once, when the hold completes. Must be stable enough not to change
   *  every render for reasons unrelated to the gesture — the countdown effect
   *  deliberately does not depend on it (see below). */
  onComplete: () => void;
  /** Fired once per armed press that ended WITHOUT firing. Never fired after a
   *  completed hold. Optional — a caller that does not care passes nothing. */
  onAbort?: (reason: HoldAbortReason) => void;
  disabled?: boolean;
}): HoldToConfirm {
  const [holding, setHolding] = useState(false);
  const [count, setCount] = useState(seconds);

  // ⚠ REFS, NOT STATE: the handlers are rebuilt every render, so a press/release
  // pair landing inside one React batch would read a stale `holding` and report
  // nothing. `armed` is written synchronously in the handlers and is what makes
  // `end()` fire exactly once per press — releasing a captured pointer fires
  // `pointerup` and THEN `pointerleave`, and a drag-away has already disarmed
  // before its own `pointerup` arrives.
  const armed = useRef(false);
  const completed = useRef(false);
  // The caller's closure changes every render (it closes over dialog state), so
  // it is read through a ref for the reason `onComplete` is kept out of the
  // countdown effect's deps.
  const abortCb = useRef(onAbort);
  abortCb.current = onAbort;

  // Releasing flips `holding` false, which runs this cleanup and cancels every
  // timer — so a released hold can never fire late.
  //
  // `onComplete` is deliberately NOT a dependency. Callers re-create it every
  // render (it closes over dialog state), and depending on it would restart the
  // countdown on every re-render — on a page re-rendering per live data frame, a
  // countdown that never reaches zero.
  useEffect(() => {
    if (!holding) return;
    setCount(seconds);
    const timers = [
      ...Array.from({ length: seconds - 1 }, (_, i) =>
        window.setTimeout(() => setCount(seconds - 1 - i), (i + 1) * 1000),
      ),
      // ⚠ The flag is set BEFORE the action fires, because the release that
      // follows a completed hold still arrives at `end()` and must not be
      // reported as an abort.
      window.setTimeout(() => {
        completed.current = true;
        onComplete();
      }, seconds * 1000),
    ];
    return () => timers.forEach(window.clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holding, seconds]);

  // A disabled control must not be left mid-hold: the button can become disabled
  // *while* held (the request it started is now in flight), and a `holding` that
  // never clears leaves the sweep painted at full.
  useEffect(() => {
    if (disabled) {
      // Disarming here is what keeps the trailing pointerup quiet: this effect is
      // what runs on the `busy` flip a completed hold causes.
      armed.current = false;
      setHolding(false);
    }
  }, [disabled]);

  const arm = () => {
    armed.current = true;
    completed.current = false;
    setHolding(true);
  };

  const end = (reason: HoldAbortReason) => {
    if (!armed.current) return;
    armed.current = false;
    setHolding(false);
    if (!completed.current) abortCb.current?.(reason);
  };

  return {
    holding,
    count,
    handlers: {
      // Pointer events, not click: the gesture IS the guard. setPointerCapture
      // makes the release land here even if the cursor has wandered off.
      // (PromptFlow: no setPointerCapture — see the header, translation 2.)
      //
      // PRIMARY BUTTON ONLY. pointerdown fires for every button, so without this
      // a right-click arms the countdown — and the context menu that opens on top
      // of it swallows the pointerup that would have cancelled, so the action
      // fires with no left click at all. isPrimary keeps a second touch point
      // from re-entering mid-gesture.
      //
      // ctrlKey is the macOS half, and `button !== 0` does NOT cover it: a macOS
      // secondary click is Ctrl + LEFT, which reports button 0 with ctrlKey true
      // and raises the same context menu. Blocked on every platform rather than
      // sniffing for a Mac — Ctrl+click is not a hold gesture anywhere.
      onPointerDown: (e) => {
        if (disabled || e.button !== 0 || e.ctrlKey || !e.isPrimary) return;
        arm();
      },
      onPointerUp: () => end("release"),
      onPointerCancel: () => end("cancel"),
      // The catch-all for every way a context menu can appear over a hold in
      // progress — right-PRESSING mid-hold (the pointerdown guard above only
      // refuses to ARM), the keyboard Menu key, a trackpad two-finger tap.
      // Whichever raised it, the menu takes the input and the pointerup that
      // would have cancelled never arrives, so the menu itself has to cancel.
      onContextMenu: () => end("cancel"),
      // Drag-away-to-cancel — the escape hatch for "I didn't mean this". It has
      // to be measured BY HAND: while an element holds pointer capture the
      // pointer is treated as being over it at all times, so the boundary events
      // are suppressed and onPointerLeave does NOT fire until capture is
      // released. Without this, pressing and dragging off still fired at N s.
      onPointerMove: (e) => {
        if (!holding) return;
        const r = e.currentTarget.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
          end("dragaway");
        }
      },
      // Belt-and-braces: fires on capture release, and is the real cancel if
      // capture was never granted.
      onPointerLeave: () => end("cancel"),
      // Keyboard equivalent — a hold-only control that cannot be operated from
      // the keyboard is an action with no accessible path at all. e.repeat guards
      // the OS key-repeat storm from restarting the countdown every ~30 ms.
      onKeyDown: (e) => {
        if (disabled || e.repeat) return;
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          arm();
        }
      },
      onKeyUp: (e) => {
        if (e.key === " " || e.key === "Enter") end("release");
      },
      // Backstop for a keyboard hold that loses focus without a keyup —
      // alt-tabbing away mid-hold, say. By the time a pointer hold blurs,
      // `holding` is already false, so this cannot cut a legitimate gesture
      // short.
      onBlur: () => end("cancel"),
    },
  };
}

// ---------------------------------------------------------------------------
// The button — HoldToConfirmButton
// ---------------------------------------------------------------------------

type Props = {
  seconds: number;
  onComplete: () => void;
  /** Fired once per armed press that ended WITHOUT firing — `"release"` is the
   *  quick click on a control that wants to be held, which is what a caller
   *  reveals its "Hold down button" hint on. Never fired in click mode. */
  onAbort?: (reason: HoldAbortReason) => void;
  /** The whole disabled condition — the gate not met, the request in flight.
   *  Passed to the hook AND the element: a native `disabled` suppresses
   *  pointerdown but not the keyboard path on every browser. */
  disabled: boolean;
  /** The request is in flight: shows `busyLabel`. */
  busy: boolean;
  restLabel: string;
  holdLabel: (count: number) => string;
  busyLabel: string;
  /** The hold's accessible name ("Hold for N seconds to …"). In click mode the
   *  visible label is the name, as for any button. */
  ariaLabel: string;
  /** The `data-*` attribute that publishes the hold's STATE — `"idle"` at rest,
   *  the countdown while held; absent in click mode. Named per call site
   *  (`data-hard-delete-hold`, `data-delete-hold`) because each is a test anchor.
   *  The SHAPE is published separately as `data-hold-button`. */
  stateAttr: `data-${string}`;
  /** `true` (the default) demands the hold; `false` fires `onComplete` on a
   *  plain click. See the header for why the two are one element. */
  hold?: boolean;
};

export function HoldToConfirmButton({
  seconds,
  onComplete,
  onAbort,
  disabled,
  busy,
  restLabel,
  holdLabel,
  busyLabel,
  ariaLabel,
  stateAttr,
  hold = true,
}: Props) {
  const { holding, count, handlers } = useHoldToConfirm({
    seconds,
    onComplete,
    onAbort,
    disabled,
  });
  // The latch: a gesture that is live keeps the hold's handlers whatever the
  // caller now says, so a verdict landing mid-press cannot strand it.
  const holdActive = hold || holding;
  // See the header: the click that trails a hold gesture must not fire the deed.
  // A ref, written synchronously in the handlers — the trailing click is
  // dispatched in the same task as the release, before any re-render.
  const pressedAsHold = useRef(false);
  const onClick = () => {
    if (pressedAsHold.current) {
      pressedAsHold.current = false;
      return;
    }
    if (!holdActive) onComplete();
  };
  const elementHandlers = holdActive
    ? {
        ...handlers,
        onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
          pressedAsHold.current = true;
          handlers.onPointerDown(e);
        },
        onClick,
      }
    : {
        onPointerDown: () => {
          pressedAsHold.current = false;
        },
        onClick,
      };

  return (
    <>
      <button
        type="button"
        {...elementHandlers}
        disabled={disabled}
        aria-label={holdActive ? ariaLabel : undefined}
        data-hold-button={holdActive ? "hold" : "click"}
        {...(holdActive ? { [stateAttr]: holding ? String(count) : "idle" } : {})}
        // The destructive vocabulary of the Action Buttons' `deleteButtonClass`,
        // spelled out here because this button needs `relative overflow-hidden`
        // for the sweep and an equal `p-3`. `relative overflow-hidden` clips the
        // sweep to the button; the labels share one grid cell so the box is as
        // wide as its widest state and never resizes mid-gesture — nor between
        // the two modes.
        //
        // ⚠ THE LABEL GOES OFF-WHITE WHILE HELD, AND THAT IS NOT A FLOURISH. The
        // first cut swept `status-red/40` under `text-status-red` text: measured,
        // that is 2.62:1 of red-on-red, so the fill erased the words it passed
        // under — on the countdown for an action nothing can undo. Off-white over
        // the maroon reads 10.4:1, and over the unswept ground 13.2:1, so the label
        // is legible for the whole hold instead of only the part the bar has not
        // reached.
        // PromptFlow: HoldToConfirmButton.css (`.sds-hold`, `-armed`, `-holding`).
        className={`sds-hold${holdActive ? " sds-hold-armed" : ""}${holding ? " sds-hold-holding" : ""}`}
      >
        {/* ⚠ FIRST CHILD, and it must stay first (see the header). No `inset-0`
            and no grid placement — an absolutely positioned child of a grid
            container that is itself grid-placed resolves a percentage width
            against its GRID AREA, which stops 16px short of each end. Rendered
            in click mode too, at 0 width: the element must not change shape
            between the modes.

            ⚠ NOT disabled under prefers-reduced-motion. Frozen, it jumps to 100%
            at press and reports the deed as done for the whole hold while
            nothing has happened. The fill IS the countdown.

            ⚠ `delete-hold`, THE TOKEN FOR THIS EXACT THING — the maroon a
            hold-to-delete sweeps. It exists rather than being `status-red` at
            some alpha because the alpha that reads as destroying data over a
            near-black panel is nowhere near the one that works over a white one,
            and it is tuned per theme. */}
        <span
          aria-hidden
          className="sds-hold-sweep"
          style={{
            width: holding ? "100%" : "0%",
            transitionProperty: "width",
            // Snaps back fast on release; an N-second reverse would read as
            // "still deleting".
            transitionDuration: holding ? `${seconds}s` : "180ms",
          }}
        />
        {/* ⚠ EVERY LABEL IS RENDERED, IN ONE GRID CELL, so the button is as wide
            as its widest state at rest and NEVER changes width when pressed
            (Ryan, 2026-09-03) — and, since the hold label is rendered in click
            mode too, the box is the same whichever mode the button is in.
            `invisible` rather than `hidden`: a `visibility: hidden` element still
            occupies its cell — which is the whole mechanism — and is excluded
            from both `innerText` and the accessibility tree, so the ghosts cost
            nothing to a reader or to a check reading the label. Each label is a
            grid item, so its `text-trim` is not inert. */}
        {[
          { key: "rest", text: restLabel, live: !busy && !holding },
          { key: "hold", text: holdLabel(count), live: !busy && holding },
          { key: "busy", text: busyLabel, live: busy },
        ].map((l) => (
          <span key={l.key} className={`text-trim sds-hold-label${l.live ? "" : " sds-invisible"}`}>
            {l.text}
          </span>
        ))}
      </button>
      {/* ⚠ ONE PERMANENT LIVE REGION, OUTSIDE THE BUTTON. A live region must
          EXIST before its content changes for the change to be announced at
          all, so an `aria-live` that migrates between the three labels above is
          three regions each created already holding their text — silent. And it
          sits out here rather than inside because `sr-only` hides an element
          visually while leaving it RENDERED: inside, its words join the button's
          `innerText` and double every label a check reads. */}
      <span className="sds-sr-only" aria-live="polite">
        {busy ? busyLabel : holding ? holdLabel(count) : ""}
      </span>
    </>
  );
}
