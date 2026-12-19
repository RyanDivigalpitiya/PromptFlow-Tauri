// @sparc-design-system icon=Elipses/3-dot-large.svg sha=f6f41c9 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Elipses/3-dot-large.svg: a row's ⋯ (Node menu),
// last in the trailing pill (Ryan's 2026-12-19 mockup; NodeRow's TrailingCluster) — three large
// filled dots, in place of the old text "⋯". Fill-only — its one hard-coded fill (#D6D6D6) is
// `currentColor`, so the button's colour paints it. The asset's own viewBox (49 × 14, NOT square: a
// wide strip, the ink 49 × 13.14 of it) is kept and its `width` / `height` (px) dropped, so the
// caller sizes it as a rectangle (styles.css `.row-icon-menu`); the group `transform` stays a
// transform. Dropped: the `<title>` (an SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function Icon3DotLarge(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 49 14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" transform="translate(0, 0.3182)" fillRule="evenodd" strokeWidth="1">
        <g fill="currentColor">
          <path
            d="M6.57101136,0 C3.00609432,0 0,3.00592727 0,6.57101136 C0,10.2469023 3.00592727,13.1420227 6.57101136,13.1420227 C10.2469023,13.1420227 13.1420227,10.1360955 13.1420227,6.57101136 C13.1420227,3.00609432 10.244842,0 6.57101136,0 Z"
            fillRule="nonzero"
          />
          <path
            d="M42.4289886,0 C38.7530977,0 35.8579773,3.00592727 35.8579773,6.57101136 C35.8579773,10.2469023 38.8639045,13.1420227 42.4289886,13.1420227 C45.9917341,13.1420227 49,10.2470136 49,6.57101136 C49,3.00609432 45.9940727,0 42.4289886,0 Z"
            fillRule="nonzero"
          />
          <path
            d="M24.8352045,0 C21.1593136,0 18.2641932,3.00592727 18.2641932,6.57101136 C18.2641932,10.2469023 21.2701205,13.1420227 24.8352045,13.1420227 C28.5110955,13.1420227 31.4062159,10.1360955 31.4062159,6.57101136 C31.404041,3.00609432 28.5090352,0 24.8352045,0 Z"
            fillRule="nonzero"
          />
        </g>
      </g>
    </svg>
  );
}
