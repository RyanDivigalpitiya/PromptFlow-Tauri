import { idiom } from "./platform";
/** Visual constants shared across the outline — a direct port of the SwiftUI app's
 * `OutlineLayout`. Glyph dimensions scale with the body font size (Cmd+=/Cmd+-) so
 * bullets, checkboxes and guides stay proportional to the text at any size. */
export const OutlineLayout = {
  indentPerLevel: 22,
  rowVerticalPadding: 3,
  /** Document margins around the flattened list. */
  documentHInset: 18,
  documentVInset: 12,
  /** 0 since the glyph/text vertical-alignment fix — the slot centers on the text's
   * first line box with no optical nudge (the 1px nudge read as misalignment). */
  glyphTopInset: 0,

  /** Font size the glyph base dimensions were tuned against (scale == 1 here). */
  baseFontSize: 14,
  minFontSize: 9,
  maxFontSize: 40,

  /** The note line renders at this fraction of the node's font size. */
  noteFontFactor: 0.82,

  /** The ONE horizontal gap in a row's leading run: glyph slot → content. */
  glyphGap: 6,

  scale(fontSize: number): number {
    return fontSize / OutlineLayout.baseFontSize;
  },

  clampFontSize(size: number): number {
    return Math.min(
      OutlineLayout.maxFontSize,
      Math.max(OutlineLayout.minFontSize, size),
    );
  },

  /** The leading glyph slot: reserved for EVERY kind so mixed-kind siblings share one
   * text column. */
  bulletHitSize(fontSize: number): number {
    return Math.round(18 * OutlineLayout.scale(fontSize));
  },

  /**
   * A row's leading indent, ROUNDED to a whole CSS pixel. Every depth→x conversion in the
   * app goes through this — the row's paddingLeft, the glyph column, the indent guides and
   * the drag drop-marker — so they cannot drift apart by a rounding step.
   *
   * The rounding is a DELIBERATE divergence from the Swift original (which lets the raw
   * 22·scale accumulate), and it is not cosmetic. `22 · fontSize/14` is fractional at every
   * font size that is not a multiple of 14, so at depth ≥ 1 the whole glyph column landed
   * on a fractional device pixel (measured at fontSize 16, 2x: 91.29 / 141.57 / 191.86 for
   * depths 1/2/3, against a clean 41.0 at depth 0). At rest WebKit paints the glyph inline
   * with sub-pixel positioning; the moment a kind morph starts, the glyph layer is
   * composited (its keyframes touch transform/opacity) and the layer's backing store snaps
   * to whole device pixels, so the SAME glyph rasterizes at a slightly different offset
   * while animating and snaps back when the layer is dropped. That is the reported
   * "checkbox jumps right before the animation and left after it" — and exactly why only
   * depth 0 was clean, and why the CHECKBOX shows it worst: it and the parent ring are SVG,
   * snapped as a unit, while a bullet leaf's dot is an HTML box that both paint paths
   * position the same way.
   *
   * Rounding per DEPTH rather than per level keeps the columns evenly spaced (a per-level
   * round would accumulate error), and a whole CSS px is a whole device px at both 1x and
   * the 2x this app ships on.
   */
  indentAt(depth: number, fontSize: number): number {
    return Math.round(
      depth * OutlineLayout.indentPerLevel * OutlineLayout.scale(fontSize),
    );
  },

  /** Side/diameter of a PARENT node's progress glyph (bullet ring / checkbox circle). */
  parentGlyphSize(fontSize: number): number {
    return 14 * OutlineLayout.scale(fontSize);
  },

  /** Width of the trailing cluster's fixed slots (chevron / + / zoom / ⋯). */
  disclosureWidth(fontSize: number): number {
    return Math.round(14 * OutlineLayout.scale(fontSize));
  },

  /** Apple's minimum touch target (the HIG's 44 pt; in the web view a CSS px is a point). */
  fingerPitch: 44,

  /** The phone's pitch (Ryan, 2026-12-03: "space out the 3 button cluster a bit" — the ~32 pt middle
   * pitch gate 5 accepted): the phone's rows spread at this pitch at every width. */
  phonePitch: 32,

  /** The pitch the spread slots use on this page. */
  pitch(): number {
    return idiom === "phone" ? OutlineLayout.phonePitch : OutlineLayout.fingerPitch;
  },

  /** Spread (a regular-width iPad window, `useSpacedRowActions`, gate 4's G4-3) the slot of each
   * trailing action — +, zoom and ⋯ — so neighbouring centres are a finger pitch apart: the pitch,
   * or the Mac's slot where that is wider (it never is: the slot reaches 40 px only at the largest
   * font). The Mac, the iPhone and a compact iPad window keep `disclosureWidth`. */
  spacedActionWidth(fontSize: number): number {
    return Math.max(
      OutlineLayout.pitch(),
      OutlineLayout.disclosureWidth(fontSize),
    );
  },

  /** …and the room a parent's chevron (its Mac slot) leaves before the first action, so the
   * chevron's centre is a pitch from the +'s too: whole px, rounded up, so never under it. */
  spacedChevronGap(fontSize: number): number {
    const slot = OutlineLayout.disclosureWidth(fontSize);
    return Math.max(
      0,
      Math.ceil(
        OutlineLayout.pitch() -
          slot / 2 -
          OutlineLayout.spacedActionWidth(fontSize) / 2,
      ),
    );
  },

  /** X (from a row's leading edge) of the glyph column's center at `depth`. */
  glyphCenterX(depth: number, fontSize: number): number {
    return (
      OutlineLayout.indentAt(depth, fontSize) +
      OutlineLayout.bulletHitSize(fontSize) / 2
    );
  },

  /** X of the vertical indent guide for nesting `level` (1-based) — the glyph column
   * of the ancestor at depth level−1. Falls strictly inside the row's empty leading
   * gutter, which is why the guides are unbroken. */
  guideX(level: number, fontSize: number): number {
    return OutlineLayout.glyphCenterX(level - 1, fontSize);
  },

  /** First-line height of the body font — matches the CSS `--row-line-height: 1.35`. */
  lineHeight(fontSize: number): number {
    return fontSize * 1.35;
  },

  /** Y (from a row's top) of the leading glyph's center — first-line optical center. */
  glyphCenterY(fontSize: number): number {
    return (
      OutlineLayout.rowVerticalPadding +
      OutlineLayout.glyphTopInset +
      OutlineLayout.lineHeight(fontSize) / 2
    );
  },

  /** Distance from the glyph slot's leading edge to the content's leading edge. */
  glyphSlotToContent(fontSize: number): number {
    return (
      OutlineLayout.bulletHitSize(fontSize) +
      OutlineLayout.glyphGap * OutlineLayout.scale(fontSize)
    );
  },

  /** X (in outline space) of the glyph column center at `depth` — the drop marker's
   * ball for a SIBLING drop. */
  bulletCenterInset(depth: number, fontSize: number): number {
    return (
      OutlineLayout.documentHInset + OutlineLayout.glyphCenterX(depth, fontSize)
    );
  },

  /** X (in outline space) of a row's content leading edge at `depth` — the drop
   * marker's ball for a CHILD drop. */
  contentLeadingInset(depth: number, fontSize: number): number {
    return (
      OutlineLayout.indentAt(depth, fontSize) +
      OutlineLayout.documentHInset +
      OutlineLayout.glyphSlotToContent(fontSize)
    );
  },
};

/** Theme constants (ported from AppTheme / HighlightTheme). */
export const Theme = {
  /** The ONE color completion speaks in. */
  completeColor: "#06FF9A",
  defaultHighlightHex: "#3B82F6",
  defaultIndentGuideHex: "#5B5B60",
  defaultBgTint: 0.45,
  maxBgTint: 0.95,
  /** A prompt's markdown MARKER ink ("# ", "- ", "1. " and their leading indent) — the
   * syntax stays on screen but recedes, so the line reads as a heading or a list item
   * rather than as punctuation.
   *
   * A literal, not `var(--text-faint)`, on purpose. It is written as an inline `color`,
   * and that inline style is compared character-for-character by `domMatchesRuns` — the
   * check that decides whether the editor rebuilds. Whether CSSOM round-trips a `var()`
   * reference back out of `node.style.color` as the same token text is an unverified
   * engine detail, and if it ever read back as "" the editor would rebuild on EVERY
   * keystroke, silently killing macOS text substitution. `Theme.completeColor` is set
   * inline the same way and for the same kind of reason. Mirrored by a comment in
   * styles.css next to --text-faint, whose value this matches. */
  mdMarkerColor: "rgba(255, 255, 255, 0.35)",
};
