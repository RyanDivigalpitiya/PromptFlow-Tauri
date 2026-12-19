// @sparc-design-system icon=PromptFlow/Sidebar-Closed.svg sha=b4598f4 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/PromptFlow/Sidebar-Closed.svg: the TopBar's
// focus-sidebar button while the pane is SHUT, in the desktop's right pill (Ryan's 2026-12-19
// toolbar mockup; `IconSidebarOpen` while it shows). Fill-only — its one hard-coded fill (#FFFFFF)
// is `currentColor`, so the button's colour paints it. The asset's own viewBox (16 × 16, square) is
// kept and its `width` / `height` (px) dropped, so the caller sizes it. Dropped: the `<title>` (an
// SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconSidebarClosed(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" fillRule="nonzero">
        <path
          d="M0,3.0054 C0,1.34524 1.34532,0 3.0054,0 L12.9936,0 C14.65454,0 15.9998,1.34532 15.9998,3.0054 L15.9998,12.9936 C15.9998,14.65454 14.65448,15.9998 12.9944,15.9998 L3.0054,15.9998 C1.34524,15.9998 0,14.65448 0,12.9944 L0,3.0054 Z M1.99998,3.0054 L1.99998,12.9936 C1.99998,13.54984 2.45,13.99984 3.00546,13.99984 L12.99366,13.99984 C13.5499,13.99984 13.9999,13.54984 13.9999,12.99438 L13.9999,3.00538 C13.9999,2.44992 13.5499,1.99992 12.99444,1.99992 L3.00544,1.99992 C2.44998,1.99992 1.99998,2.44992 1.99998,3.00538 L1.99998,3.0054 Z M5,1.99994 L7,1.99994 L7,13.99994 L5,13.99994 L5,1.99994 Z"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}
