// @sparc-design-system component=toggles/toggle sha=6b76576 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/toggles/toggle, rev 3, SPARC_DESIGN_SYSTEM
// @ 6b76576 (the component unchanged since 3d02d33), configured On colour Blue, for Settings ▸
// Sync ▸ Live updates (Phase 14). Ported AS WRITTEN apart from what PromptFlow has to
// translate, each marked "PromptFlow:" below:
//   1. No Tailwind: the three elements the bare switch draws — the button, the track and the
//      thumb — wear `Toggle.css`'s classes instead of utilities, in em off the Settings panel's
//      13 px where the Design System's are rem off 16 (so at the panel's scale 1 the track is
//      its 36 × 20 px, the thumb 16 and the inset 2, and all of it rides ⌘+/⌘−). Only what
//      this app uses is translated: size "toggle", the plain track (no `trackLabel`) and On
//      colour Blue. `trackLabel`, the other on colours, the rail size, `labelInk` and the
//      glyphs stay below untouched and unused — their utilities would draw nothing here.
//   2. The button reset Tailwind's preflight gives a SPARC app is `Toggle.css`'s too
//      (`appearance`, border, background, font): PromptFlow resets only margin and padding.
//   3. Its four tokens (`exp-running`, `toggle-track-off`, `toggle-thumb-on`,
//      `toggle-thumb-off`) are PromptFlow's own colours, in `../sparc-tokens.css`.
// Its props are the Design System's exactly — no `className`: on mobile the 44 pt touch target
// attaches by selector (styles.css's `.touch-hit` lists). The behaviour, the props, the ARIA and
// the motion are the Design System's, unchanged. Update it from there, never by hand here.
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
// Two looks, both configurable:
//   trackLabel — nothing in the track (plain), ON / OFF printed in it ("words"),
//                or a check and a curvy ✕ ("glyphs"), cross-faded in the room the
//                thumb leaves.
//   onColour   — the ON track: the theme's neutral toggle grey (omitted), "blue",
//                "green" or "bright" (the text ink: off-white in a dark theme).
// Two sizes: "toggle" (this component, 36×20 plain) and "rail" (32×12, the Rail
// Switch's — skinnier and longer, to ride a 12px readout line).
//
// Every dimension is rem, so the switch scales with a host's interface size
// (SPARC CS → Settings → UI Style; SPARC Neptune zooms the whole webview, which
// rem follows too). Props-driven and stateless — the caller owns `checked`.
// Self-contained on purpose: its two glyphs are inlined below rather than imported.

import type { ReactNode, SVGProps } from "react";
// PromptFlow: the translation of the utilities below (see the header, translation 1).
import "./Toggle.css";

export type TrackLabel = "words" | "glyphs";
export type OnColour = "blue" | "green" | "bright";
export type SwitchSize = "toggle" | "rail";

/** How the track is drawn — the two configuration options every switch has. */
export type SwitchLook = {
  /** Print the state in the track: ON / OFF ("words") or a check and a ✕ ("glyphs"). Omit for a plain track. */
  trackLabel?: TrackLabel;
  /** The ON track's colour. Omit for the theme's neutral toggle grey. */
  onColour?: OnColour;
};

/** How a switch's label behaves — the With Label components' extra options. */
export type LabelLook = {
  /** The label is grey-light while OFF and off-white while ON. */
  dimWhenOff?: boolean;
  /** While ON, the label wears the track's on colour (no effect without `onColour`). */
  labelOnColour?: boolean;
  /** The label comes before the switch instead of after it. */
  labelFirst?: boolean;
};

// ⚠ THE THUMB'S COLOUR FOLLOWS THE ON COLOUR, AND THAT IS ABOUT CONTRAST, NOT TASTE.
// Dark themes' status-green is a near-white mint (#06FF9A); the usual light thumb
// (toggle-thumb-on, #E8E8E8) measures about 1.1:1 on it and all but disappears —
// which is what SPARC Neptune's settings switches drew. Green therefore takes
// `on-status`, the ink for a SOLID status fill, which is near-black in EVERY theme:
// a dark knob on the dark themes' lit mint and on Light's green alike.
// ⚠ NOT `grey-very-dark`, which green wore until 2026-11-21: that token is the
// page's near-black in a dark theme but goes LIGHT in a light one, and a light
// knob only works on a deep green. SPARC Neptune's Light green is a bright
// #00C46E, where Neptune's light grey-very-dark measured 1.86:1 and a white knob
// 2.30:1; near-black `on-status` measures 9.1:1 there and 5.0:1 on this system's
// deeper #00902C (Light's on-status is #000000: the ON word is TEXT, held to
// 4.5:1). Bright keeps `grey-very-dark` — its track is `off-white`, which inverts
// with the page, so the knob must invert with it. Blue is dark enough in every
// theme for the light thumb.
// `ink` is what is printed on the ON track (the word or the check): the thumb's own
// token, the one colour already chosen to stand off that track. `label` is what a
// With Label component's label wears while ON with `labelOnColour`.
const ON = {
  neutral: { track: "bg-toggle-track-on", thumb: "bg-toggle-thumb-on", ink: "text-toggle-thumb-on", label: "text-off-white" },
  blue: { track: "bg-exp-running", thumb: "bg-toggle-thumb-on", ink: "text-toggle-thumb-on", label: "text-exp-running" },
  green: { track: "bg-status-green", thumb: "bg-on-status", ink: "text-on-status", label: "text-status-green" },
  bright: { track: "bg-off-white", thumb: "bg-grey-very-dark", ink: "text-grey-very-dark", label: "text-off-white" },
} as const;

// OFF is drawn per SIZE, because the two sizes live on different ground.
// The toggle keeps SPARC CS's toggle tokens — a dark well under a dimmed knob.
// ⚠ THE RAIL CANNOT: it always rides a `grey-medium` plate, and `toggle-track-off`
// IS `grey-medium` in the Dark theme (#2A2A2A on #2A2A2A), so the OFF track
// vanished and only a knob floated on the plate. The rail's OFF is therefore a
// `grey` track — a tier that stands off grey-medium in all four themes — under an
// `off-white` knob, word and ✕, which read on `grey` in every theme (dark ink on
// Light's mid-grey, light ink on the dark themes'). Not `toggle-thumb-on` for the
// knob: High Contrast makes that green, and a green knob on an OFF switch says ON.
// SPARC Neptune's own rail switch made the same call for the same plate (grey-light).
// ⚠ THE TOGGLE'S OFF WORD AND ✕ WEAR `toggle-ink-off` (2026-11-21) — not `off-white`
// and `grey-light`, which they wore before. Light's OFF track had to darken to stand
// off a white panel AND SPARC Neptune's grey well at 3:1 or better
// (themes/light.json), and on a track that dark neither the near-black `off-white`
// (3.45:1 — under the 4.5:1 a 9px WORD needs) nor `grey-light` (1.35:1) read. So the
// OFF print has its own token: white in Light (4.63:1 on the track), and each other
// theme's own `off-white`, so the dark themes' OFF word does not move — only their
// ✕ brightens to match it, the rail's choice for the same reason.
const OFF = {
  toggle: { track: "bg-toggle-track-off", thumb: "bg-toggle-thumb-off", word: "text-toggle-ink-off", cross: "text-toggle-ink-off" },
  rail: { track: "bg-grey", thumb: "bg-off-white", word: "text-off-white", cross: "text-off-white" },
} as const;

// ⚠ THE TRACK WIDTH AND THE THUMB'S TRAVEL ARE ONE NUMBER, and they must stay one:
// the ON offset is always `track − thumb − inset`, so the thumb lands exactly
// `inset` from the right-hand end at any width. Each ON offset below is spelled
// out beside the subtraction it is.
//
// ⚠ AND THEY ARE WRITTEN AS LITERALS, never `calc(var(--w) − 1.125rem)` or
// Tailwind's var-based translate-x. WebKit — the macOS Tauri WebView — does not
// reliably transition a transform composed from a custom property, so a var()
// animates in Chromium and SNAPS in the packaged Mac app.
//
// ⚠ AND THEY ARE REM. A px offset stops matching a rem track the moment the host
// scales the root font-size: at 135% the ON thumb landed 6px short of flush.
//
// Toggle: 1.25rem tall, a 1rem thumb inset 0.125rem (20 / 16 / 2px at 100%). The
// track is as wide as what it prints needs — `glyphs` is 39px, Ryan's own edit of
// SPARC CS's frames (2026-10-07): narrower than `words` because a glyph needs less
// room than "OFF", wider than plain so neither glyph sits under the thumb.
// Rail: 0.75rem tall, a 0.625rem knob inset 0.0625rem (12 / 10 / 1px) — SPARC
// Neptune's Raw Units switch, whose 12px height is the readout rail's line and
// must not grow (Rail Switch's NOTES.md). One width fits all three looks.
const GEOMETRY = {
  toggle: {
    track: "h-5",
    width: { plain: "w-9", words: "w-[2.98rem]", glyphs: "w-[2.4375rem]" },
    thumb: "h-4 w-4",
    off: "[transform:translate(0.125rem,-50%)]",
    on: {
      plain: "[transform:translate(1.125rem,-50%)]", // 2.25rem − 1rem − 0.125rem
      words: "[transform:translate(1.855rem,-50%)]", // 2.98rem − 1rem − 0.125rem
      glyphs: "[transform:translate(1.3125rem,-50%)]", // 2.4375rem − 1rem − 0.125rem
    },
    word: "text-[0.5625rem] tracking-[0.05em]",
    check: "h-2 w-2.5",
    cross: "h-2 w-2",
  },
  rail: {
    track: "h-3",
    width: { plain: "w-8", words: "w-8", glyphs: "w-8" },
    thumb: "h-2.5 w-2.5",
    off: "[transform:translate(0.0625rem,-50%)]",
    on: {
      plain: "[transform:translate(1.3125rem,-50%)]", // 2rem − 0.625rem − 0.0625rem
      words: "[transform:translate(1.3125rem,-50%)]",
      glyphs: "[transform:translate(1.3125rem,-50%)]",
    },
    word: "text-[0.4375rem] tracking-[0.06em]",
    check: "h-1.5 w-[0.48rem]",
    cross: "h-1.5 w-1.5",
  },
} as const;

/** One motion for the whole switch — track colour, thumb travel and colour, the
 *  printed state's cross-fade — so nothing arrives before anything else. */
const MOTION = "duration-200 ease-in-out";

/**
 * The switch itself — track, thumb and whatever the track prints — as an
 * `aria-hidden` span for a `role="switch"` button to hold. Every switch in the
 * family is a button around this.
 *
 * ⚠ NO `motion-reduce:` GUARD, DELIBERATELY — carried over from both apps' switches.
 * Windows reports reduced motion whenever "Animation effects" is off, the default
 * under "Adjust for best performance", which is how SPARC Neptune's Windows boxes
 * are set: a guard would snap every switch on the machines the app ships to, and
 * SPARC Neptune removed all of its guards for that reason (2026-08-31).
 */
export function SwitchTrack({ on, size = "toggle", trackLabel, onColour }: SwitchLook & { on: boolean; size?: SwitchSize }) {
  const g = GEOMETRY[size];
  const kind = trackLabel ?? "plain";
  const c = ON[onColour ?? "neutral"];
  const off = OFF[size];
  return (
    <span
      aria-hidden="true"
      data-switch-track={on ? "on" : "off"}
      // PromptFlow: Toggle.css's `.sds-switch-track`, its size and kind (`-toggle`, `-plain`),
      // and its state — `-off`, or `-on` with the on colour (`-on-blue`). Translated: the
      // toggle size, the plain kind and Blue (the header, translation 1).
      className={`sds-switch-track sds-switch-${size} sds-switch-${kind} ${
        on ? `sds-switch-on sds-switch-on-${onColour ?? "neutral"}` : "sds-switch-off"
      }`}
    >
      {/* ⚠ `left-0` IS LOAD-BEARING. Without a `left`, an absolutely positioned box
          falls back to its STATIC position — inside a button, subject to the
          inherited centred text alignment — and the translate is then measured from
          wherever that landed. SPARC Neptune's settings switch put its knob wholly
          outside its own track this way while still animating, so it read as a
          styling quirk rather than a bug. -50% Y with top-1/2 centres it. */}
      <span
        data-switch-thumb=""
        // PromptFlow: Toggle.css's `.sds-switch-thumb`; its offset and colour follow the track's
        // state classes above, as LITERAL translate()s (never a var() — the ⚠ above GEOMETRY).
        className="sds-switch-thumb"
      />
      {/* Two fixed slots at a third and two thirds of the track, cross-faded — so
          the printed state never moves and is never half under the thumb: ON in the
          slot the thumb has left, OFF in the one it is about to take.
          ⚠ The slots are PERCENTAGES OF THE TRACK. An em/rem offset here would
          resolve against the word's own tiny font-size and park it under the thumb.
          ⚠ `text-trim` is on the WORD itself, not inherited from a global `button`
          rule: that trims the button's own line boxes, and the word has its own.
          Without it an uppercase word sits ~1px high in the track. */}
      {trackLabel && (
        <>
          <Slot at="off" shown={!on} className={trackLabel === "words" ? `text-trim font-bold uppercase leading-none ${off.word} ${g.word}` : off.cross}>
            {trackLabel === "words" ? "Off" : <IconXCurvy className={g.cross} />}
          </Slot>
          <Slot at="on" shown={on} className={`${c.ink} ${trackLabel === "words" ? `text-trim font-bold uppercase leading-none ${g.word}` : ""}`}>
            {trackLabel === "words" ? "On" : <IconCheckmark className={g.check} />}
          </Slot>
        </>
      )}
    </span>
  );
}

function Slot({ at, shown, className, children }: { at: "on" | "off"; shown: boolean; className: string; children: ReactNode }) {
  return (
    <span
      data-switch-print={at}
      className={`pointer-events-none absolute top-1/2 z-0 flex transition-opacity ${MOTION} [transform:translate(-50%,-50%)] ${
        at === "on" ? "left-1/3" : "left-2/3"
      } ${shown ? "opacity-100" : "opacity-0"} ${className}`}
    >
      {children}
    </span>
  );
}

/**
 * The ink of a With Label component's label. Off-white, unless the label dims
 * while OFF (`dimWhenOff` → grey-light) or wears the track's on colour while ON
 * (`labelOnColour`; with no `onColour` the neutral grey track has no colour worth
 * wearing, so the label stays off-white).
 */
export function labelInk(on: boolean, { onColour, dimWhenOff, labelOnColour }: SwitchLook & LabelLook): string {
  if (on) return labelOnColour ? ON[onColour ?? "neutral"].label : "text-off-white";
  return dimWhenOff ? "text-grey-light" : "text-off-white";
}

/** The label's colour change keeps the same pace as the switch beside it. */
export const LABEL_MOTION = `transition-colors ${MOTION}`;

export type ToggleProps = SwitchLook & {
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
};

export function Toggle({ checked, onChange, ariaLabel, disabled, title, trackLabel, onColour, testId }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      data-testid={testId}
      aria-checked={checked}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      // PromptFlow: Toggle.css's `.sds-toggle` (the utilities, and the button reset — the
      // header, translations 1 and 2).
      className="sds-toggle"
    >
      <SwitchTrack on={checked} trackLabel={trackLabel} onColour={onColour} />
    </button>
  );
}

// Glyph: SPARC CS src/icons/IconCheckmark.tsx — raw/Checkmark.svg (Sketch export),
// its hard-coded fill swapped to currentColor and the artboard translate(-82, -172)
// kept, so the polygon lands inside the 28×22 viewBox. Not square: sized as a
// rectangle (h-2 w-2.5 on the toggle, h-1.5 on the rail).
function IconCheckmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 22" fill="currentColor" {...props}>
      <g transform="translate(-82, -172)">
        <polygon points="105.305594 171.99975 91.8457171 185.126822 88.8753715 182.574336 86.3828017 180.447296 82 185.3294 84.5133079 187.45644 89.8307901 191.994193 92.1571886 193.99975 110 176.598115" />
      </g>
    </svg>
  );
}

// Glyph: SPARC CS src/icons/IconXCurvy.tsx — SPARC_DESIGN_SYSTEM/assets/Icons/
// X Icons/X-rounded-thick-curvy.svg, its hard-coded fill swapped to currentColor and
// the artboard translate(-1483, -1895) kept, so the path lands inside the 15×15 viewBox.
function IconXCurvy(props: SVGProps<SVGSVGElement>) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 15 15" fill="currentColor" {...props}>
      <path
        transform="translate(-1483, -1895)"
        d="M1496.67453,1896.02795 C1497.5119,1896.86532 1497.5119,1898.21691 1496.67453,1899.053 L1494.84014,1900.88739 C1494.00276,1901.72351 1494.00276,1903.07636 1494.84014,1903.91245 L1496.67453,1905.74684 C1497.5119,1906.58421 1497.5119,1907.9358 1496.67453,1908.77189 C1495.83716,1909.60926 1494.48557,1909.60926 1493.64948,1908.77189 L1491.81509,1906.9375 C1490.97771,1906.10012 1489.62612,1906.10012 1488.79003,1906.9375 L1486.95564,1908.77189 C1486.11827,1909.60926 1484.76668,1909.60926 1483.93059,1908.77189 C1483.09322,1907.93452 1483.09322,1906.58293 1483.93059,1905.74684 L1485.76498,1903.91245 C1486.60236,1903.07507 1486.60236,1901.72348 1485.76498,1900.88739 L1483.93059,1899.053 C1483.09322,1898.21563 1483.09322,1896.86404 1483.93059,1896.02795 C1484.76796,1895.19058 1486.11955,1895.19058 1486.95564,1896.02795 L1488.79003,1897.86234 C1489.62741,1898.69972 1490.979,1898.69972 1491.81509,1897.86234 L1493.64948,1896.02795 C1494.48685,1895.19058 1495.83844,1895.19058 1496.67453,1896.02795 Z"
      />
    </svg>
  );
}
