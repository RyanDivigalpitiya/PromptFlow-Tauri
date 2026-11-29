// @sparc-design-system icon=Copy.svg sha=8e9a321 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Copy.svg: the touch selection bar's Copy (Phase
// 12.3, design-p12 §4.5; ⌘C over the selected block — every member's subtree as an indented "- "
// list). Fill-only — its one hard-coded fill (#6B7280) is `currentColor`, so the button's colour
// paints it. The asset's own viewBox (22 × 23, NOT quite square) is kept and its `width` / `height`
// (px) dropped, so the caller sizes it as a rectangle; Sketch's three nested group `transform`s stay
// transforms. Dropped: the `<title>` (an SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconCopy(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 22 23" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" strokeWidth="1" fill="none" fillRule="evenodd">
        <g transform="translate(-2057, -1232)" fill="currentColor">
          <g transform="translate(1252, 1183)">
            <g transform="translate(805, 49)" fillRule="nonzero">
              <path d="M2.74969792,8.45466448 L12.221625,8.45466448 C13.6301115,8.45466448 14.7830104,9.5869016 14.7830104,10.9699366 L14.7830104,20.271338 C14.7830104,21.6544671 13.6300156,22.7866101 12.221625,22.7866101 L2.74969792,22.7866101 C1.34121146,22.7866101 0.1883125,21.654373 0.1883125,20.271338 L0.1883125,10.9699366 C0.1883125,9.58680749 1.34130729,8.45466448 2.74969792,8.45466448 Z M9.78053125,0.214095745 L19.2524583,0.214095745 C20.6609448,0.214095745 21.8138437,1.34633286 21.8138437,2.72936784 L21.8138437,12.0307692 C21.8138437,13.4138983 20.660849,14.5460413 19.2524583,14.5460413 L16.776125,14.5460413 L16.776125,10.0850859 C16.776125,8.12112214 15.1392917,6.51368658 13.13925,6.51368658 L7.21986458,6.51368658 L7.21986458,2.72913257 C7.21986458,1.34600348 8.37285937,0.213860475 9.78125,0.213860475 L9.78053125,0.214095745 Z" />
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
}
