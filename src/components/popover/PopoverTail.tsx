// @sparc-design-system component=popups-menus/popover-tail sha=8c1ff77 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/popups-menus/popover-tail, rev 2,
// SPARC_DESIGN_SYSTEM @ 8c1ff77. Ported AS WRITTEN; PromptFlow has no Tailwind and no
// theme tokens, so exactly three things are translated, each marked "PromptFlow:" below:
//   · the tail's `className="absolute rotate-45"` → `.popover-tail` (PopoverTail.css:
//     `position: absolute; transform: rotate(45deg)`);
//   · the panel's `shadow-2xl` → `POPOVER_SHADOW` (Tailwind's value, as a CSS string);
//   · the two tokens the chrome names (`--color-grey-medium`, `--color-ink`) are defined
//     in `../sparc-tokens.css` (they were in PopoverTail.css until mobile Phase 2 gathered
//     every adopted component's tokens there), as PromptFlow's own values (its Settings
//     sheet's fill).
// The rest — the geometry, placement, the open-state hook, the motion — is the Design
// System's, unchanged. Update it from there, never by hand here.
//
// POPOVER TAIL — a SPARC UI Component (components/popups-menus/popover-tail).
//
// The house POPUP CONSTRUCTION KIT: everything a portaled popup, dropdown or menu
// needs to be built the SPARC Design System way, in one file so an adopting app
// drops it flat beside its other components. It holds:
//
//   · PopoverTail      — the bump that points back at the trigger, drawn in the
//                        panel's own fill and blur so it is part of the panel's
//                        SURFACE. No popup has a border or an outline (below);
//   · placePopover     — WHERE the panel opens and where its tail sits: one
//                        decision, made once, spent on the tail's edge, the
//                        animation's direction and which of top/bottom to set;
//   · POPOVER_*        — the panel's SURFACE (fill, blur, radius), the colour a
//                        menu rules its dividers in, and the animation length, as
//                        one set, so the panel and the tail growing out of it are
//                        one material;
//   · usePopoverPhase  — the `hidden | open | closing` open state;
//   · PopoverTail.css  — the 140ms grow-out-of-the-trigger keyframes and their
//                        reduced-motion block (imported below).
//
// BORN IN SPARC FLEET (the nav TERMINALS popup and the pieces extracted out of
// it). The code here is SPARC CS's port of it, which is a superset: frost sizing
// that survives a scaled root font-size, a `prefer` side and a centred alignment
// for placement, and theme-token chrome instead of FLEET's literals. CS kept those
// across three modules; they are merged here, and the phase hook is new (CS's
// eight popups each spelled it by hand). The outline path both apps draw is GONE
// (rev 2, under THE TAIL). NOTES.md → "Changed from SPARC FLEET's original".
//
// Self-contained on purpose — a SPARC UI Component never imports its host app.

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import "./PopoverTail.css";

// ===========================================================================
// THE TAIL
// ===========================================================================
//
// Three coupled facts (the rotated square's clip, the half-size offset, and the
// reach both share), and getting any one of them wrong produces something that
// still looks like a tail.
//
// ⚠ NO POPUP HAS A BORDER OR AN OUTLINE — the SPARC Design System's rule since
// 2026-11-10 (Ryan: "all popups in sparc design language should not have
// borders"). The panel's edge is its FILL — a step lighter than what it covers
// (POPOVER_FILL) — and the tail is that same fill and blur, so the bump is the
// panel's own surface with no seam to hide. Rev 1 drew a 1px outline as one SVG
// path detouring round the bump (a CSS border would rule a line across the bump's
// base); the path, its stroke and the measured height it needed are gone. The
// panel keeps `borderRadius`, which still clips the backdrop-filter's frost.
//
// BOTH SIDES. `side` is the panel EDGE the bump sits on, which is the opposite of
// the direction the panel opened: a panel ABOVE its trigger wears its tail on the
// BOTTOM, pointing down at it. `placePopover` returns that decision once, as
// `above`, and the consumer spends it twice rather than re-deriving it.

/** The tail's box, before its 45° rotation. In CSS PIXELS — see `frost`. */
export const TAIL_SIZE = 8;
/** Half the tail's DIAGONAL — the rotated square's corner-to-centre distance, i.e.
 *  how far the bump reaches past the edge and to either side of its centre. */
export const TAIL_REACH = (TAIL_SIZE * Math.SQRT2) / 2;

/**
 * Keep only the half of the rotated square that shows.
 *
 * The clip is in the element's OWN coordinates, BEFORE the rotation. A 45°
 * clockwise turn sends the top-LEFT corner to the top apex and the bottom-RIGHT
 * corner to the bottom one, so each side keeps that corner and its two neighbours.
 * Without the clip the square's other half sits INSIDE the panel, frosting an
 * already-frosted surface — invisible at a fill of zero, a visibly darker diamond
 * at any other. `clip-path` is paint-only, so bounding-box assertions are
 * untouched.
 */
const CLIP = {
  top: "polygon(0 0, 100% 0, 0 100%)",
  bottom: "polygon(100% 0, 100% 100%, 0 100%)",
} as const;

export function PopoverTail({
  side,
  tailCx,
  fill,
  blur,
  tailTestId,
}: {
  /** The panel EDGE the bump sits on — the opposite of the direction it opened. */
  side: "top" | "bottom";
  /** The bump's centre, in panel-local px. */
  tailCx: number;
  /** The panel's own fill and blur, so the bump is the same SURFACE as the panel
   *  rather than a hole in it. Raw CSS strings, not Tailwind classes — so they
   *  must be theme-aware `rgb(var(--color-…) / a)` forms, never a literal hex or
   *  an `rgba(255,255,255,…)`, which would vanish on a light theme. */
  fill: string;
  blur: string;
  tailTestId?: string;
}) {
  const frost: CSSProperties = {
    // ⚠ SIZED IN THE STYLE OBJECT, NOT WITH `h-2 w-2` (FLEET's original did), and
    // it is not cosmetic. Tailwind's `h-2` is `0.5rem`, and an app that scales its
    // ROOT FONT SIZE (SPARC CS's interface-size setting) would paint the frost at
    // 10px at scale 1.25 while `TAIL_SIZE` keeps this offset — and `TAIL_REACH`,
    // which placement clamps the bump by — at 8.
    //
    // MUST stay in sync with `TAIL_SIZE` / `TAIL_REACH` above: one geometry.
    width: TAIL_SIZE,
    height: TAIL_SIZE,
    [side]: -TAIL_SIZE / 2,
    left: tailCx - TAIL_SIZE / 2,
    background: fill,
    backdropFilter: blur,
    WebkitBackdropFilter: blur,
    clipPath: CLIP[side],
  };
  // The tail's FROST — a square rotated 45°, half-overlapping the edge, clipped
  // to the half that shows. No border, and no outline anywhere (see above).
  // PromptFlow: `.popover-tail` is the Design System's `absolute rotate-45` (no Tailwind).
  return <span aria-hidden data-testid={tailTestId} className="popover-tail" style={frost} />;
}

// ===========================================================================
// PLACEMENT — where a portaled popover opens, and where its tail sits
// ===========================================================================
//
// WHY A POPOVER IS PORTALED, which is what makes this arithmetic necessary: a
// panel rendered inline is clipped by whichever ancestor scrolls or hides — a
// panel or modal shell that is `overflow-hidden`, a table that is an
// `overflow-auto` scroller. Portaling to `<body>` means the panel's position is no
// longer a layout fact, so it has to be computed.
//
// PURE, and deliberately dependency-free: no React, no DOM reads, no module
// state. Everything it needs arrives as numbers, so it can be reasoned about (and
// asserted from a headless check) without a browser.

export interface PopoverBox {
  left: number;
  /** Set when the panel opened BELOW its trigger. */
  top?: number;
  /** Set when the panel opened ABOVE it. */
  bottom?: number;
  maxH: number;
  /**
   * Which way it opened. Derived HERE and returned, rather than left for the
   * caller to re-derive from `bottom !== undefined` — the consumer spends this on
   * THREE things (the tail's edge, the animation's direction, and which of
   * `top`/`bottom` to set), and three hand-derivations of one fact is three places
   * for it to disagree.
   */
  above: boolean;
  /** The trigger's centre, PANEL-LOCAL, clamped clear of the rounded corners. */
  tailCx: number;
}

export interface PopoverArgs {
  /** The trigger's viewport rect. */
  rect: { left: number; right: number; top: number; bottom: number };
  panelW: number;
  viewportW: number;
  viewportH: number;
  /**
   * Which edge of the trigger the panel lines up with — or `"center"`, the panel
   * centred over it. Every alignment is then clamped to the viewport the same way,
   * and the tail still points at the trigger's centre, so a clamped panel keeps
   * its tail over the trigger rather than over its own middle.
   */
  align: "left" | "right" | "center";
  /**
   * Which side to open on when BOTH have room.
   *
   * FLEET's original hard-codes above-first, because its first consumers were
   * popups on a FOOTER, where below is a sliver. A table row menu or a dropdown
   * wants the opposite: with a row mid-table and 400px each way, above-first opens
   * the menu UPWARD over the rows the operator was just reading. A row near the
   * bottom of a long table must still open upward, so this chooses a preference
   * rather than a side, and `flipAtLeast` is what overrides it when the preferred
   * side is genuinely too tight.
   */
  prefer?: "above" | "below";
  /** Least gap from any window edge. */
  edge?: number;
  /** Gap between the trigger and the panel. */
  gap?: number;
  minH?: number;
  /**
   * Keep the preferred side while it has at least this much room — flipping only
   * below it, and then only if the other side is genuinely roomier. Without the
   * cap a panel would flip on any 1px advantage and jitter as the page scrolls.
   */
  flipAtLeast?: number;
  /** The corner radius plus the bump's own reach — how far in from either end the
   *  tail's centre may sit before its base runs into a rounded corner. */
  tailInset?: number;
}

export function placePopover({
  rect,
  panelW,
  viewportW,
  viewportH,
  align,
  prefer = "below",
  edge = 8,
  gap = 8,
  minH = 96,
  flipAtLeast = 220,
  tailInset = 14,
}: PopoverArgs): PopoverBox {
  const wanted =
    align === "right"
      ? rect.right - panelW
      : align === "center"
        ? (rect.left + rect.right) / 2 - panelW / 2
        : rect.left;
  const left = Math.max(edge, Math.min(wanted, viewportW - panelW - edge));
  const roomAbove = rect.top - gap - edge;
  const roomBelow = viewportH - rect.bottom - gap - edge;
  // Panel-local, and clamped both ways. `Math.min` runs LAST so a panel narrower
  // than two insets collapses to its right-hand limit rather than reporting a
  // centre outside itself.
  const tailCx = Math.min(panelW - tailInset, Math.max(tailInset, (rect.left + rect.right) / 2 - left));
  // ONE expression, read from the preferred side's point of view, so the two
  // preferences cannot drift into different arithmetic: keep the preferred side
  // while it clears the flip threshold (or the other side is no better), else
  // flip. With `prefer: "above"` this is FLEET's original condition exactly.
  const preferred = prefer === "above" ? roomAbove : roomBelow;
  const other = prefer === "above" ? roomBelow : roomAbove;
  const keep = preferred >= Math.min(flipAtLeast, other) || preferred >= other;
  const above = prefer === "above" ? keep : !keep;
  if (above) {
    return {
      left,
      bottom: viewportH - rect.top + gap,
      maxH: Math.max(minH, roomAbove),
      above: true,
      tailCx,
    };
  }
  return {
    left,
    top: rect.bottom + gap,
    maxH: Math.max(minH, roomBelow),
    above: false,
    tailCx,
  };
}

// ===========================================================================
// CHROME — the panel's surface, as one set
// ===========================================================================
//
// ⚠ THESE ARE RAW CSS STRINGS, NOT TAILWIND CLASSES. `PopoverTail` feeds them to a
// `background` and a `backdropFilter`, and a menu its dividers' `backgroundColor`,
// none of which can take a class — so they are written as `rgb(var(--color-…) / a)` by hand, the same
// substitution Tailwind's token colours perform, so they track the live theme
// exactly as `bg-grey-medium` and `border-white/10` do.
//
// ⚠ NO `border` — no popup has one, nor an outline (see THE TAIL). The plain
// `borderRadius` stays because it still clips the backdrop-filter's frost;
// `POPOVER_RADIUS` is the same radius as a number, for placement to keep the bump
// clear of a rounded corner (`tailInset`). The pair below is hand-synced.

/**
 * The panel's fill.
 *
 * ⚠ `grey-medium`, NOT `panel`, AND THE DIFFERENCE IS THE WHOLE CONTROL. SPARC
 * CS's first port used `bg-panel` — exactly the colour of the table the menu
 * opens on top of, so the panel was invisible and the items read as ghost text
 * floating over the rows. Caught by looking at the screenshot; every assertion
 * passed. A portaled surface has to be a step lighter than whatever it covers, or
 * it is not a surface at all.
 *
 * 0.97 rather than opaque so the blur below is not purely decorative, and so the
 * tail — which wears this same fill — reads as the panel's own material.
 */
export const POPOVER_FILL = "rgb(var(--color-grey-medium) / 0.97)";
export const POPOVER_BLUR = "blur(8px)";
/** The colour a menu rules the DIVIDERS between its rows in — INK at 18%, so it
 *  flips to near-black on the light themes. A divider inside the panel, never an
 *  edge round it: popups have no border (see THE TAIL). Rev 1 called this
 *  `POPOVER_BORDER`, when it was the outline's stroke too. */
export const POPOVER_DIVIDER = "rgb(var(--color-ink) / 0.18)";
/** `rounded-lg` (8px), as a NUMBER — see above. MUST equal the px value of
 *  `borderRadius` in `POPOVER_STYLE` below. */
export const POPOVER_RADIUS = 8;

/** PromptFlow: Tailwind's `shadow-2xl`, which the Design System's panels wear under the
 *  fill (NOTES.md step 3), as the CSS it compiles to. */
export const POPOVER_SHADOW = "0 25px 50px -12px rgb(0 0 0 / 0.25)";

export const POPOVER_STYLE: CSSProperties = {
  backgroundColor: POPOVER_FILL,
  borderRadius: POPOVER_RADIUS,
  backdropFilter: POPOVER_BLUR,
  WebkitBackdropFilter: POPOVER_BLUR,
};

/**
 * The panel's enter/exit animation length, in ms.
 *
 * ⚠ MUST match the `.popover-{in,out}-{above,below}-right` animations in
 * PopoverTail.css — the exit timer that unmounts the panel is waiting on the
 * animation's END, so a constant shorter than the CSS cuts the fade off mid-way
 * and one longer leaves a dead panel swallowing clicks. FLEET carries three
 * hand-copies of this number and they have drifted (140 / 150 / 150); keep ONE.
 */
export const POPOVER_ANIM_MS = 140;

// ===========================================================================
// THE OPEN STATE — three phases, not a boolean
// ===========================================================================

export type PopoverPhase = "hidden" | "open" | "closing";

/**
 * A popup's open state: `hidden | open | closing`. The panel has an exit
 * animation, so it must outlive the dismissal that starts it — `closing` keeps it
 * mounted while the OUT animation plays, and a timer of `POPOVER_ANIM_MS` ends it.
 *
 * `show` and `hide` are stable across renders, so a dismissal effect keyed on
 * `[phase]` can call them without re-subscribing its listeners every render.
 */
export function usePopoverPhase() {
  const [phase, setPhase] = useState<PopoverPhase>("hidden");
  const timer = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  // Clearing FIRST is what stops a re-open stranding in `closing`: without it the
  // previous dismissal's pending timer fires ~140ms into the new open and hides
  // the panel again, which reads as the button having missed the click.
  const show = useCallback(() => {
    clearTimer();
    setPhase("open");
  }, [clearTimer]);

  const hide = useCallback(() => {
    clearTimer();
    setPhase((p) => (p === "hidden" ? "hidden" : "closing"));
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setPhase("hidden");
    }, POPOVER_ANIM_MS);
  }, [clearTimer]);

  // A timer left running past unmount would setState on a dead component.
  useEffect(() => clearTimer, [clearTimer]);

  return { phase, show, hide };
}
