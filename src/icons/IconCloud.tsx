// @sparc-design-system icon=Cloud/Cloud.svg sha=8435801 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Cloud/Cloud.svg: the sync indicator with nothing
// to claim: sync off, not paired, or not synced yet since launch (`lib/syncIndicator.ts`).
// Fill-only: its hard-coded fill (#D6D6D6) is `currentColor`, so the button's colour paints it. The
// asset's own viewBox (36 × 18, NOT square) is kept and its `width` / `height` (px) dropped, so the
// caller sizes it as a rectangle. Dropped: the `<title>` (an SVG title is text a label read would
// find) and Sketch's ids. The group's `transform` stays a transform.
import type { SVGProps } from "react";

export function IconCloud(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 36 18" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" strokeWidth="1" fill="none" fillRule="evenodd">
        <g transform="translate(-335, -1067)" fill="currentColor">
          <path d="M370.200077,1080.592 C370.200077,1082.97168 368.25936,1084.9124 365.8796,1084.9124 L340.1204,1084.9124 C337.74072,1084.9124 335.8,1082.97176 335.8,1080.592 C335.8,1078.20764 337.74064,1076.2684 340.1236,1076.2684 C340.339224,1076.2684 340.54392,1076.18402 340.69548,1076.02778 C340.847044,1075.87153 340.926728,1075.66371 340.923604,1075.4481 L340.918916,1075.35278 C340.918916,1073.13714 342.726716,1071.33238 344.942516,1071.33238 C345.462836,1071.33238 345.962836,1071.4277 346.437836,1071.61676 C346.830024,1071.77301 347.269076,1071.60426 347.453476,1071.22457 C348.497236,1069.08865 350.622236,1067.76049 352.997076,1067.76049 C355.373636,1067.76049 357.497076,1069.08861 358.540676,1071.22457 C358.725052,1071.60426 359.168796,1071.77301 359.556316,1071.61676 C360.032876,1071.42926 360.532876,1071.33238 361.051636,1071.33238 C363.267276,1071.33238 365.075236,1073.13706 365.075236,1075.35278 L365.070549,1075.45278 C365.065861,1075.66841 365.150237,1075.87622 365.301797,1076.02934 C365.450233,1076.18559 365.658045,1076.26997 365.873677,1076.26997 C368.259597,1076.26841 370.200077,1078.20749 370.200077,1080.59197 L370.200077,1080.592 Z" />
        </g>
      </g>
    </svg>
  );
}
