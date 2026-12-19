// @sparc-design-system icon=PromptFlow/Play.svg sha=b4598f4 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/PromptFlow/Play.svg: Presentation Mode's Play,
// first in the desktop's right pill (Ryan's 2026-12-19 toolbar mockup) — white at rest, #0055FF
// while presenting. Fill-only — its one hard-coded fill (#FFFFFF) is `currentColor`, so the
// button's colour paints it. The asset's own viewBox (13 × 16, NOT square: a triangle taller than
// wide) is kept and its `width` / `height` (px) dropped, so the caller sizes it as a rectangle; the
// group `transform` stays a transform. Dropped: the `<title>` (an SVG title is text a label read
// would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconPlay(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 13 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" transform="translate(0, 0.7073)" fillRule="nonzero">
        <path
          d="M12.1949512,6.14582927 L2.12978049,0.334512195 C1.24668415,-0.17515122 0.143158537,0.462085 0.143158537,1.48142927 L0.143158537,13.1040634 C0.143158537,14.1234061 1.24671585,14.7606122 2.12978049,14.2509805 L12.1949512,8.43966341 C13.0780476,7.93 13.0780476,6.65549268 12.1949512,6.14579756 L12.1949512,6.14582927 Z"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}
