// @sparc-design-system icon=Eye-Visible.svg sha=8e9a321 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Eye-Visible.svg: the TopBar's hide-completed
// button while completed rows SHOW, in the desktop's right pill (Ryan's 2026-12-19 toolbar mockup;
// `IconEyeHidden` while they are hidden). Stroke-only — its hard-coded stroke (#B2B2B2) is
// `currentColor` and its fill `none`, so the button's colour paints it; the strokes' own widths and
// round caps and joins are kept. The asset's own viewBox (92 × 92, square, the ink 86 × 63 of it)
// is kept and its `width` / `height` (px) dropped, so the caller sizes it; the group `transform`
// stays a transform. Dropped: the `<title>` (an SVG title is text a label read would find) and
// Sketch's ids.
import type { SVGProps } from "react";

export function IconEyeVisible(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 92 92" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" fillRule="evenodd" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1">
        <g transform="translate(7.6667, 19.1667)" stroke="currentColor">
          <path
            d="M49.8333333,26.8333333 C49.8333333,33.184608 44.684608,38.3333333 38.3333333,38.3333333 C31.9820587,38.3333333 26.8333333,33.184608 26.8333333,26.8333333 C26.8333333,20.4820587 31.9820587,15.3333333 38.3333333,15.3333333 C44.684608,15.3333333 49.8333333,20.4820587 49.8333333,26.8333333"
            strokeWidth="9.58333333"
          />
          <path
            d="M1.27675648e-15,26.8333333 C6.13333333,11.1281667 20.4546667,0 38.3333333,0 C56.212,0 70.5333333,11.1281667 76.6666667,26.8333333 C70.5333333,42.5385 56.212,53.6666667 38.3333333,53.6666667 C20.4546667,53.6666667 6.13333333,42.5385 1.27675648e-15,26.8333333"
            strokeWidth="9.58333333"
          />
        </g>
      </g>
    </svg>
  );
}
