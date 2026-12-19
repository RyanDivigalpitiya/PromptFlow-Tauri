// @sparc-design-system icon=Arrows/Arrow-Up-Curved.svg sha=f8466db role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Arrows/Arrow-Up-Curved.svg: a rounded chevron
// pointing UP; the TopBar's Back and Forward in the desktop's left pill turn it a quarter each way
// at the call site (styles.css `.tb-ico-back` / `.tb-ico-fwd`; Ryan's 2026-12-19 toolbar mockup).
// Fill-only — its one hard-coded fill (#202020) is `currentColor`, so the button's colour paints
// it. The asset's own viewBox (9 × 6, NOT square: wider than tall) is kept and its `width` /
// `height` (px) dropped, so the caller sizes it as a rectangle; both `transform`s stay transforms
// (the path's own `rotate(360)` is a no-op, kept as the asset has it). Dropped: the `<title>` (an
// SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconArrowUpCurved(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 9 6" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" strokeWidth="1" fill="none" fillRule="evenodd">
        <g transform="translate(-771, -113)" fill="currentColor" fillRule="nonzero">
          <path
            d="M779.000383,116.186009 C779.478883,116.664509 779.478883,117.436846 779.000383,117.91461 C778.521884,118.393109 777.749547,118.393109 777.271783,117.91461 L776.223558,116.866385 C775.745059,116.387886 774.972721,116.387886 774.494958,116.866385 L773.446732,117.91461 C772.968233,118.393109 772.195896,118.393109 771.718132,117.91461 C771.239633,117.436111 771.239633,116.663773 771.718132,116.186009 L772.766357,115.137784 C773.005107,114.899035 774.062808,113.729545 775.359258,113.729545 C776.655708,113.729545 777.712409,114.898403 777.952158,115.137784 L779.000383,116.186009 Z"
            transform="translate(775.3593, 116.0015) rotate(360) translate(-775.3593, -116.0015)"
          />
        </g>
      </g>
    </svg>
  );
}
