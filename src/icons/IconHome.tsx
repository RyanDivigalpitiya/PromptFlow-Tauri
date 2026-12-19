// @sparc-design-system icon=PromptFlow/Home.svg sha=b4598f4 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/PromptFlow/Home.svg: the TopBar's Home, last in
// the desktop's left pill (Ryan's 2026-12-19 toolbar mockup). Fill-only — its one hard-coded fill
// (#FFFFFF) is `currentColor`, and the group's baked `opacity="0.5"` (the mockup's resting grey) is
// dropped: the button's colour (styles.css `.tb-pill`) paints that grey, so hover can brighten it.
// The asset's own viewBox (15 × 15, square) is kept and its `width` / `height` (px) dropped, so the
// caller sizes it. Dropped: the `<title>` (an SVG title is text a label read would find) and
// Sketch's ids.
import type { SVGProps } from "react";

export function IconHome(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 15 15" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" fillRule="nonzero">
        <path
          d="M14.7027439,4.9847561 L7.8429878,0.24 C7.6714939,0.125670732 7.38567073,0.125670732 7.21417683,0.24 L0.354420732,4.9847561 C0.182926829,5.09908537 0.068597561,5.27057927 0.068597561,5.44207317 L0.068597561,14.8741463 L5.21341463,14.8741463 L5.21341463,11.8445122 C5.21341463,10.9870427 5.89939024,10.3010671 6.75685976,10.3010671 L8.30030488,10.3010671 C9.15777439,10.3010671 9.84375,10.9870427 9.84375,11.8445122 L9.84375,14.8741463 L14.9885671,14.8741463 L14.9885671,5.44207317 C14.9314024,5.27057927 14.8170732,5.09908537 14.7027439,4.9847561 Z"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}
