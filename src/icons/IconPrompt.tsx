// @sparc-design-system icon=PromptFlow/Prompt.svg sha=b4598f4 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/PromptFlow/Prompt.svg: the TopBar's Templates
// button, a page with a folded corner, in the desktop's right pill (Ryan's 2026-12-19 toolbar
// mockup). Fill-only — its one hard-coded fill (#FFFFFF) is `currentColor`, and the group's baked
// `opacity="0.5"` (the mockup's resting grey) is dropped: the button's colour paints that grey, so
// hover can brighten it. The asset's own viewBox (13 × 15, NOT square) is kept and its `width` /
// `height` (px) dropped, so the caller sizes it as a rectangle; the group `transform` (a zero
// translate) stays a transform. Dropped: the `<title>` (an SVG title is text a label read would
// find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconPrompt(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 13 15" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" transform="translate(-0, 0)" fillRule="nonzero">
        <path
          d="M12.0235714,5.26785714 L12.0235714,14.1964286 C12.0235714,14.3938393 11.9454464,14.582875 11.8059286,14.722375 C11.6664107,14.861875 11.4773929,14.9407143 11.2799821,14.9407143 L0.862839286,14.9407143 C0.451982143,14.9407143 0.11925,14.6072857 0.11925,14.1964286 L0.11925,0.803571429 C0.11925,0.392714286 0.451982143,0.0592857143 0.862839286,0.0592857143 L6.81498214,0.0592857143 L6.81567982,4.52357143 C6.81567982,4.72098214 6.89380482,4.91071429 7.03332268,5.05021429 C7.17284054,5.18971429 7.36185839,5.26785714 7.55926911,5.26785714 L12.0235714,5.26785714 Z M8.30357143,0.495178571 L8.30357143,3.78 L11.5876786,3.78 L8.30357143,0.495178571 Z"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}
