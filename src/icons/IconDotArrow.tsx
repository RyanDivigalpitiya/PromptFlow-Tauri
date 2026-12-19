// @sparc-design-system icon=Arrows/dot-arrow.svg sha=f6f41c9 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Arrows/dot-arrow.svg: a row's zoom (Zoom in),
// second in the trailing pill (Ryan's 2026-12-19 mockup; NodeRow's TrailingCluster) — a dot above an
// L-shaped corner, in place of the old inline reproduction of SF Symbols' `text.line.2.summary`.
// Fill-only — its one hard-coded fill (#D6D6D6) is `currentColor`, so the button's colour paints it.
// The asset's own viewBox (29 × 30, NOT square: a touch taller than wide, the ink 28 × 28.55 of it)
// is kept and its `width` / `height` (px) dropped, so the caller sizes it as a rectangle
// (styles.css `.row-icon-zoom`); the group `transform`s stay transforms. Dropped: the `<title>`
// (an SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconDotArrow(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 29 30" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" fillRule="evenodd" strokeWidth="1">
        <g transform="translate(-638, -1947)" fill="currentColor">
          <g transform="translate(638.0624, 1947.6263)">
            <path
              d="M28,22.3915519 L28,13.5217866 C28,11.8306611 26.6098197,10.4404808 24.9186942,10.4404808 C23.2275687,10.4404808 21.8373883,11.8306611 21.8373883,13.5217866 L21.8373883,22.3915519 L12.967623,22.3915519 C11.2764975,22.3915519 9.88631716,23.7817323 9.88631716,25.4728578 C9.88631716,27.1639833 11.2764975,28.5541636 12.967623,28.5541636 L21.8373883,28.5541636 L24,28.5541636 C26.209139,28.5541636 28,26.7633026 28,24.5541636 L28,22.3915519 Z"
              fillRule="nonzero"
            />
            <circle cx="7" cy="7" r="7" />
          </g>
        </g>
      </g>
    </svg>
  );
}
