// @sparc-design-system icon=Notes.svg sha=8e9a321 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there, then re-adopt; do not edit this copy in place.
// Converted from SPARC_DESIGN_SYSTEM/assets/Icons/Notes.svg: the focus pane's note line — the glyph
// before a pinned node's first note line, under its project and phase chips (Ryan's 2026-12-15
// mockup). Fill-only — its one path already paints `currentColor`, so the note line's dim colour
// paints it. The asset's own viewBox (24 × 24, square; the glyph's three bars span 3–21 × 6–18) is
// kept and its `width` / `height` (32) dropped, so the caller sizes it. Dropped: the attribution
// comment (the Design System keeps it beside the asset).
import type { SVGProps } from "react";

export function IconNotes(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <path
        fill="currentColor"
        d="M20 11H4c-.55 0-1 .45-1 1s.45 1 1 1h16c.55 0 1-.45 1-1s-.45-1-1-1M4 18h10c.55 0 1-.45 1-1s-.45-1-1-1H4c-.55 0-1 .45-1 1s.45 1 1 1M20 6H4c-.55 0-1 .45-1 1v.01c0 .55.45 1 1 1h16c.55 0 1-.45 1-1V7c0-.55-.45-1-1-1"
      />
    </svg>
  );
}
