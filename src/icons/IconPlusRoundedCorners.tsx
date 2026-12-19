// @sparc-design-system icon=Plus Icons/Plus-rounded corners.svg sha=f6f41c9 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Plus Icons/Plus-rounded corners.svg: a row's +
// (Add node), first in the trailing pill (Ryan's 2026-12-19 mockup; NodeRow's TrailingCluster).
// Fill-only — its one hard-coded fill (#D6D6D6) is `currentColor`, so the button's colour paints it.
// The asset's own viewBox (32 × 32, square; the plus's arms reach all four edges) is kept and its
// `width` / `height` (px) dropped, so the caller sizes it (styles.css `.row-icon-add`); both group
// `transform`s stay transforms (the path is an ✕ turned 45° about its centre). Dropped: the
// `<title>` (an SVG title is text a label read would find) and Sketch's ids.
import type { SVGProps } from "react";

export function IconPlusRoundedCorners(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <g stroke="none" fill="none" fillRule="evenodd" strokeWidth="1">
        <g transform="translate(-588, -1952)" fill="currentColor" fillRule="nonzero">
          <path
            d="M611.372397,1970.13719 L614.255016,1973.01981 C615.570888,1974.33568 615.570888,1976.45961 614.255016,1977.77346 C612.939143,1979.08933 610.815214,1979.08933 609.501365,1977.77346 L606.618746,1974.89084 C605.302873,1973.57497 603.178944,1973.57497 601.865095,1974.89084 L598.982476,1977.77346 C597.666603,1979.08933 595.542674,1979.08933 594.228825,1977.77346 C592.912952,1976.45758 592.912952,1974.33366 594.228825,1973.01981 L597.111444,1970.13719 C598.427317,1968.82131 598.427317,1966.69739 597.111444,1965.38354 L594.228825,1962.50092 C592.912952,1961.18504 592.912952,1959.06112 594.228825,1957.74727 C595.544697,1956.43139 597.668626,1956.43139 598.982476,1957.74727 L601.865095,1960.62989 C603.180967,1961.94576 605.304896,1961.94576 606.618746,1960.62989 L609.501365,1957.74727 C610.817237,1956.43139 612.941166,1956.43139 614.255016,1957.74727 C615.570888,1959.06314 615.570888,1961.18707 614.255016,1962.50092 L611.372397,1965.38354 C610.056524,1966.69744 610.056524,1968.82334 611.372397,1970.13719 L611.372397,1970.13719 Z"
            transform="translate(604.2419, 1967.7604) rotate(45) translate(-604.2419, -1967.7604)"
          />
        </g>
      </g>
    </svg>
  );
}
