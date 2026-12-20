// @sparc-design-system icon=Cloud/Cloud Successful.svg sha=648b7c2 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Cloud/Cloud Successful.svg: the sync indicator
// when this device is synced (Ryan's 2026-12-19 mobile toolbar mockup; `lib/syncIndicator.ts`).
// Fill-only: its hard-coded fill (#D6D6D6) is `currentColor`, so the button's colour paints it. The
// asset's own viewBox (62 × 32, NOT square) is kept and its `width` / `height` (px) dropped, so the
// caller sizes it as a rectangle. Dropped: the `<title>` (an SVG title is text a label read would
// find) and Sketch's ids. The tick is a hole in the cloud (`evenodd`), so it shows whatever is
// behind.
import type { SVGProps } from "react";

export function IconCloudSuccessful(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 62 32" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" strokeWidth="1" fill="none" fillRule="evenodd">
        <path
          d="M31.2947476,0.760492 C35.5089871,0.760492 39.274381,3.11558325 41.1249466,6.90317829 C41.4518917,7.57646074 42.2387616,7.87570053 42.9259321,7.59862638 C43.770993,7.26614166 44.657619,7.09435612 45.5775111,7.09435612 C49.5063988,7.09435612 52.7123673,10.2945083 52.7123673,14.2235379 L52.704055,14.4008631 C52.6957427,14.7832187 52.8453619,15.1517288 53.1141159,15.4232491 C53.3773303,15.7003162 53.7458333,15.8499361 54.1282032,15.8499361 C58.3590402,15.8471656 61.8,19.285647 61.8,23.5139306 C61.8,27.7337593 58.3586203,31.1751447 54.1387065,31.1751447 L8.46115731,31.1751447 C4.24138534,31.1751447 0.8,27.7339012 0.8,23.5139874 C0.8,19.2859166 4.24124348,15.8471556 8.46683172,15.8471556 C8.84918738,15.8471556 9.21216494,15.6975357 9.48091899,15.4204687 C9.74968014,15.1434016 9.89097994,14.7748915 9.8854403,14.3925501 L9.877128,14.2235379 C9.877128,10.2946501 13.0828127,7.09435612 17.0119842,7.09435612 C17.9346426,7.09435612 18.8212685,7.2633683 19.6635631,7.59862638 C20.3590112,7.87569344 21.137561,7.57646074 21.4645486,6.90317829 C23.315398,3.11565418 27.0835582,0.760492 31.2947476,0.760492 Z M37.3809787,10.9998864 L28.1513489,20.5468478 L26.1145405,18.6904944 L24.4053497,17.1435562 L21.4,20.6941773 L23.1234111,22.2411155 L26.7696846,25.5412995 L28.3649293,26.9998864 L40.6,14.3441518 L37.3809787,10.9998864 Z"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}
