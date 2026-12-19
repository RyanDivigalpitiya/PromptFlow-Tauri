// @sparc-design-system icon=PromptFlow/Sidebar-Open.svg sha=b4598f4 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/PromptFlow/Sidebar-Open.svg: the TopBar's
// focus-sidebar button while the pane SHOWS — the closed frame with its left column filled (Ryan's
// 2026-12-19 toolbar mockup; `IconSidebarClosed` while it is shut). Fill-only — its one hard-coded
// fill (#FFFFFF, on the group) is `currentColor`, so the button's colour paints the frame and the
// column alike. The asset's own viewBox (16 × 17, NOT square: the frame sits half a unit down in
// it) is kept and its `width` / `height` (px) dropped, so the caller sizes it as a rectangle; the
// group `transform`s stay transforms. Dropped: the `<title>` (an SVG title is text a label read
// would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconSidebarOpen(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 16 17" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" strokeWidth="1" fill="none" fillRule="evenodd">
        <g transform="translate(-1813, -2420)" fill="currentColor">
          <g transform="translate(1813, 2420.5)">
            <path
              d="M0,3.00543757 C0,1.34525682 1.34533682,0 3.00543757,0 L12.9937624,0 C14.6547232,0 16,1.34533682 16,3.00543757 L16,12.9937624 C16,14.6547232 14.6546632,16 12.9945624,16 L3.00543757,16 C1.34525682,16 0,14.6546632 0,12.9945624 L0,3.00543757 Z M2.000005,3.00543757 L2.000005,12.9937624 C2.000005,13.5500094 2.45003063,14.000015 3.00549757,14.000015 L12.9938224,14.000015 C13.5500694,14.000015 14.000075,13.5500094 14.000075,12.9945424 L14.000075,3.00541757 C14.000075,2.44995062 13.5500694,1.999945 12.9946024,1.999945 L3.00547757,1.999945 C2.45001063,1.999945 2.000005,2.44995062 2.000005,3.00541757 L2.000005,3.00543757 Z M5.0000625,1.999965 L7.0000875,1.999965 L7.0000875,14.000115 L5.0000625,14.000115 L5.0000625,1.999965 Z"
              fillRule="nonzero"
            />
            <rect x="1.11340206" y="1.39175258" width="4" height="13" />
          </g>
        </g>
      </g>
    </svg>
  );
}
