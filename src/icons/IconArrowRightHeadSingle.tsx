// @sparc-design-system icon=Arrows/Arrow-Right-Head-Single.svg sha=c5d56a9 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Arrows/Arrow-Right-Head-Single.svg: the keyboard
// toolbar's Move up and Move down (Phase 12.1, design-p12 §4.3), drawn ROTATED at the call site
// (`stripGlyphs.tsx`: −90° for up, 90° for down), since the asset points right. Fill-only — its one
// hard-coded fill (#0055FF) is `currentColor`, so the button's colour paints it. The asset's own
// viewBox (27 × 47, NOT square: a tall single-headed chevron) is kept and its `width` / `height`
// (px) dropped, so the caller sizes it as a rectangle; its group `transform` stays a transform.
// Dropped: the `<title>` (an SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconArrowRightHeadSingle(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 27 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" transform="translate(0.1626, 0.8838)" fillRule="evenodd">
        <polygon
          fill="currentColor"
          points="25.7386746 22.7727273 12.4938769 45.44453 0.443535511 45.44453 13.6720999 22.7727273 0.443535511 0.100924587 12.4938769 0.100924587"
        />
      </g>
    </svg>
  );
}
