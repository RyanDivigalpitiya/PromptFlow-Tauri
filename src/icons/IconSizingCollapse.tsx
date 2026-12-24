// @sparc-design-system icon=Sizing-Collapse.svg sha=8e9a321 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Sizing-Collapse.svg: Presentation Mode's collapse of
// every stage and phase of a project, right of its title's chevron (Ryan, 2026-12-23; ProjectTracker's
// `ProjectHead`) — two solid triangles pointing at each other. The asset stands upright (one above the
// other); the caller lays it on its side (ProjectTracker.css `.tracker-pall svg`), as he asked, so this
// copy keeps the asset's drawing. Fill-only — its one hard-coded fill (#494949) is `currentColor`, so the
// button's colour paints it. The asset's own viewBox (87 × 148, NOT square) is kept and its `width` /
// `height` (px) dropped, so the caller sizes it as a rectangle; the group `transform`s stay transforms.
// Dropped: the `<title>` (an SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

const TRIANGLE =
  "M83.3660392,43.4215686 C83.7678447,43.4215686 84.1301239,43.1844447 84.288229,42.8023855 C84.4463173,42.4203431 84.3475117,41.9987745 84.0708514,41.7221243 L42.8886553,0.539928235 C42.6910408,0.342313725 42.4275604,0.236921569 42.1904365,0.236921569 C41.9533125,0.236921569 41.670069,0.335727137 41.4922176,0.539928235 L0.323511765,41.701889 C0.0402682353,41.9653694 -0.0585305882,42.4001078 0.106134118,42.8019133 C0.264222353,43.1839557 0.626501569,43.4210965 1.02832392,43.4210965 L83.3660392,43.4215686 Z";

export function IconSizingCollapse(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 87 148" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" strokeWidth="1" fill="none" fillRule="evenodd">
        <g transform="translate(-740, -1358)" fill="currentColor">
          <g transform="translate(740.1923, 1358)">
            <g transform="translate(43, 21.9216) rotate(180) translate(-43, -21.9216)translate(0, 0)">
              <path d={TRIANGLE} />
            </g>
            <g transform="translate(43, 125.9216) rotate(360) translate(-43, -125.9216)translate(0, 104)">
              <path d={TRIANGLE} />
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
}
