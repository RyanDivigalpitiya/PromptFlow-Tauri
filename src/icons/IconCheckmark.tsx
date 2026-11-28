// @sparc-design-system icon=Checkmark.svg sha=09aa082 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Checkmark.svg: the keyboard toolbar's Complete
// (Phase 12.1, design-p12 §4.3; ⌘Enter at the focused row). Fill-only — its one hard-coded fill
// (#06FF9A) is `currentColor`, so the button's colour paints it. The asset's own viewBox (13 × 10,
// NOT square) is kept and its `width` / `height` (px) dropped, so the caller sizes it as a
// rectangle; the frame's `translate(-1893, -566)` stays a transform. Dropped: the `<title>` (an SVG
// title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconCheckmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 13 10" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" strokeWidth="1" fill="none" fillRule="evenodd">
        <g transform="translate(-1893, -566)" fill="currentColor">
          <polygon points="1903.82045 566 1897.57123 571.966851 1896.19214 570.80663 1895.03487 569.839794 1893 572.058932 1894.16689 573.025768 1896.63572 575.088383 1897.71584 576 1906 568.090166" />
        </g>
      </g>
    </svg>
  );
}
