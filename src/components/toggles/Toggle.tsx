// @sparc-design-system component=toggles/toggle sha=3d02d33 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/toggles/toggle, rev 3, SPARC_DESIGN_SYSTEM @
// 3d02d33 (the newest commit of the component), for Presentation Mode's two switches (the Project
// Tracker plan's step 5.7). Configuration: none ticked — the PLAIN track (no Track label) with NO On
// colour, the theme's neutral toggle grey, at the toggle size. Only that is ported: the printed ON / OFF
// and ✓ / ✕ looks with their two glyphs, the Blue / Green / Bright on colours, the rail size (the Rail
// Switch's) and the With Label components' `labelInk` / `LABEL_MOTION` are left out, as the
// adopt procedure leaves out what was not ticked; adopting one of them later is a re-port from the
// Design System. Ported AS WRITTEN apart from what PromptFlow has to translate, each marked
// "PromptFlow:" below:
//   1. No Tailwind: every class is `Toggle.css`, in EM off the switch's own font-size, which its host
//      sets to the Design System's root size — 16 px at scale 1, the tracker's 16 / 14 em in
//      Presentation Mode (D17) — so every size is the Design System's rem: a 2.25 × 1.25 em track (36 ×
//      20 px), a 1 em thumb inset 0.125 em, the ON offset 1.125 em. PromptFlow scales its chrome by an
//      inline font-size, never by the root's. The offsets stay literal translates, as the Design System
//      insists (WebKit does not reliably transition a transform built from a custom property).
//   2. Colours: the four `toggle-*` tokens are `../sparc-tokens.css`'s, read as `rgb(var(--color-…))`
//      the way Tailwind compiles a token colour: the Design System's Dark theme at 3d02d33, as the
//      approved mockup draws them (track off #2A2A2A, on #3A3A3A; thumb off #5A5A5A, on #E8E8E8).
//   3. Motion: `duration-200 ease-in-out` is Tailwind's — 200 ms of cubic-bezier(0.4, 0, 0.2, 1), its
//      `ease-in-out` — on the track's colour, the thumb's travel and its colour. (The mockup's pt.css
//      wrote the CSS keyword `ease-in-out`; the Design System's switch runs Tailwind's curve.)
//   4. `tabIndex`, passed to the button: a host that takes no keyboard navigation (the tracker, D20)
//      keeps the switch off the Tab order.
//   5. The button reset Tailwind's preflight gives a SPARC app (no border, padding, margin or fill, the
//      font and colour inherited, the pointer; `:disabled` the default cursor) is `Toggle.css`'s too.
// The structure — the button around `SwitchTrack`, the `aria-hidden` track and its thumb, the
// `data-switch-track` / `data-switch-thumb` hooks, `left: 0` on the thumb, no motion-reduce guard — is
// the Design System's, unchanged. Update it from there, never by hand here.
//
// TOGGLE — a SPARC UI Component (components/toggles/toggle).
//
// THE SPARC switch: a thumb sliding along a track, flipping one setting on or off.
// It replaces nine subtly different switches SPARC CS and SPARC Neptune grew
// separately (NOTES.md → Replaces), and it is the ENGINE of the whole switch
// family — Toggle With Label, Rail Switch and Rail Switch With Label import
// `SwitchTrack` and `labelInk` from here, so the four can never drift apart the
// way the nine did. Change a colour, a duration or a glyph HERE and all four move.
//
// Every dimension is rem, so the switch scales with a host's interface size
// (SPARC CS → Settings → UI Style; SPARC Neptune zooms the whole webview, which
// rem follows too). Props-driven and stateless — the caller owns `checked`.
// (PromptFlow: em, translation 1.)

import "./Toggle.css";

// ⚠ THE TRACK WIDTH AND THE THUMB'S TRAVEL ARE ONE NUMBER, and they must stay one:
// the ON offset is always `track − thumb − inset`, so the thumb lands exactly
// `inset` from the right-hand end at any width. (PromptFlow: in Toggle.css —
// 2.25em − 1em − 0.125em = 1.125em.)
//
// ⚠ AND THEY ARE WRITTEN AS LITERALS, never `calc(var(--w) − 1.125rem)` or
// Tailwind's var-based translate-x. WebKit — the macOS Tauri WebView — does not
// reliably transition a transform composed from a custom property, so a var()
// animates in Chromium and SNAPS in the packaged Mac app.

/**
 * The switch itself — track and thumb — as an `aria-hidden` span for a `role="switch"` button to hold.
 * Every switch in the family is a button around this. (PromptFlow: the plain track with no on colour at
 * the toggle size, the only look ported; ON keys `Toggle.css` off `data-switch-track`.)
 *
 * ⚠ NO `motion-reduce:` GUARD, DELIBERATELY — carried over from both apps' switches.
 * Windows reports reduced motion whenever "Animation effects" is off, the default
 * under "Adjust for best performance", which is how SPARC Neptune's Windows boxes
 * are set: a guard would snap every switch on the machines the app ships to, and
 * SPARC Neptune removed all of its guards for that reason (2026-08-31).
 */
export function SwitchTrack({ on }: { on: boolean }) {
  return (
    <span aria-hidden="true" data-switch-track={on ? "on" : "off"} className="sds-switch-track">
      {/* ⚠ `left-0` IS LOAD-BEARING. Without a `left`, an absolutely positioned box
          falls back to its STATIC position — inside a button, subject to the
          inherited centred text alignment — and the translate is then measured from
          wherever that landed. SPARC Neptune's settings switch put its knob wholly
          outside its own track this way while still animating, so it read as a
          styling quirk rather than a bug. -50% Y with top-1/2 centres it. */}
      <span data-switch-thumb="" className="sds-switch-thumb" />
    </span>
  );
}

export type ToggleProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** The switch has no visible label of its own, so it must be named. */
  ariaLabel: string;
  /** Holds the switch still — e.g. while a request it started is in flight, so a
   *  second click cannot race the first. The host's `button:disabled` rule covers
   *  the cursor. */
  disabled?: boolean;
  title?: string;
  /** Rendered as `data-testid`, for an app's test harness to find the switch by
   *  (promoted from SPARC Neptune, whose harnesses find every switch that way). */
  testId?: string;
  /** PromptFlow (translation 4): the button's `tabIndex`, so a host with no keyboard navigation keeps it
   *  off the Tab order. Omitted, the button's own. */
  tabIndex?: number;
};

export function Toggle({ checked, onChange, ariaLabel, disabled, title, testId, tabIndex }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      data-testid={testId}
      aria-checked={checked}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      tabIndex={tabIndex}
      onClick={() => onChange(!checked)}
      className="sds-toggle"
    >
      <SwitchTrack on={checked} />
    </button>
  );
}
