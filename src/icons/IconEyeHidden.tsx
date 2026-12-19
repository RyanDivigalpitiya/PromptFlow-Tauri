// @sparc-design-system icon=Eye-Hidden.svg sha=8e9a321 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Eye-Hidden.svg: the TopBar's hide-completed
// button while completed rows are HIDDEN, in the desktop's right pill (Ryan's 2026-12-19 toolbar
// mockup; `IconEyeVisible` while they show). Fill-only — its one hard-coded fill (#9E9E9E) is
// `currentColor`, so the button's colour paints it. The asset's own viewBox (84 × 68, NOT square: a
// wide eye) is kept and its `width` / `height` (px) dropped, so the caller sizes it as a rectangle.
// Dropped: the `<title>` (an SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconEyeHidden(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 84 68" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" fillRule="evenodd">
        <path
          d="M14.65125,1.34875 C13.1798292,-0.0723957857 10.8409321,-0.0520714021 9.39443034,1.39443034 C7.9479286,2.84093209 7.92760421,5.17982917 9.34875,6.65125 L15.61125,12.9175 C9.1125,17.935 4.08375,24.7675 1.0125,32.635 C0.669494739,33.5126779 0.669494739,34.4873221 1.0125,35.365 C7.51125,52.0225 22.815,64 42,64 C49.25625,64 55.9875,62.27875 61.9125,59.215 L69.34875,66.65125 C70.8201708,68.0723958 73.1590679,68.0520714 74.6055697,66.6055697 C76.0520714,65.1590679 76.0723958,62.8201708 74.65125,61.34875 L65.2725,51.97 L65.13,51.8275 L52.65,39.3475 L52.60875,39.3025 L52.56375,39.26125 L36.73875,23.43625 L36.6525,23.35 L24.16875,10.8625 L24.02625,10.72375 L14.65125,1.34875 Z M31.845,29.15125 C29.7860459,33.4545278 30.6650252,38.5884955 34.0382649,41.9617351 C37.4115045,45.3349748 42.5454722,46.2139541 46.84875,44.155 L31.845,29.15125 Z M37.6725,11.75125 C39.08,11.58375 40.5225,11.5 42,11.5 C57.2775,11.5 69.675,20.66125 75.44625,34 C74.17125,36.95125 72.56625,39.7 70.68,42.19 C69.8707934,43.2577775 69.6927082,44.6761512 70.2128274,45.9108335 C70.7329466,47.1455157 71.8722517,48.0089288 73.2015774,48.1758335 C74.5309032,48.3427382 75.8482935,47.7877776 76.6575,46.72 C79.2832348,43.2451732 81.4159272,39.4239942 82.995,35.365 C83.3380053,34.4873221 83.3380053,33.5126779 82.995,32.635 C76.48875,15.9775 61.185,4 42,4 C40.2375,4 38.505,4.1 36.8025,4.3 C34.783475,4.58152136 33.3591655,6.42438849 33.5956967,8.44917717 C33.832228,10.4739658 35.64295,11.938924 37.6725,11.7475"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}
