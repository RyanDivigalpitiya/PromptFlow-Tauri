import {
  memo,
  useMemo,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { OutlineLayout } from "../lib/layout";
import { caps, idiom, useSpacedRowActions } from "../lib/platform";
import { firstLineScale } from "../lib/runs";
import { tapRegionRef, tapRegionWith } from "../lib/touchPress";
import { addRelative, caretInSubtree, dbg, editLive, toggleCollapse, zoomFromRow } from "../state/controller";
import { glyphMouseDown, glyphPointerDown } from "../state/dragGesture";
import { keyboardClick, openRowMenu, useMenuOpenFrom } from "../state/menus";
import { mirror, nodeVersion, subscribeNode } from "../state/mirror";
import {
  completingVersion,
  isCompleting,
  subscribeCompleting,
} from "../state/rowAnim";
import type { TrackerChip as TrackerChipModel } from "../state/tracker";
import { useWindowState } from "../state/windowState";
import { Glyph, useKindMorph } from "./Glyphs";
import { COMPLETED_OPACITY, NoteEditor, pressRowText, RowEditor } from "./RowEditor";
import { TrackerChip } from "./TrackerChip";
import { Icon3DotLarge } from "../icons/Icon3DotLarge";
import { IconDotArrow } from "../icons/IconDotArrow";
import { IconPlusRoundedCorners } from "../icons/IconPlusRoundedCorners";

/** Chevron + hover-revealed "+" / zoom / ⋯ hugging the end of the text (the
 * RowTrailingCluster port). Reveal is pure CSS :hover on the first line — no JS
 * hover state, so pointer movement re-renders nothing (the RowHoverBox lesson,
 * solved at the platform level). Everything scales with the row font (⌘+/⌘−):
 * slots via disclosureWidth, the chevron via a scaled SVG size, the icons and the pill in em.
 * A LEAF renders no chevron slot at all (SwiftUI parity) so the hover actions
 * hug the last character without a phantom gap.
 *
 * `layout` picks the arrangement, never WHICH buttons exist (that stays per-kind):
 *   • "inline" — one horizontal run after the text (bullets, checkboxes, dividers).
 *   • "prompt" — on the desktop one run along the panel's TOP edge, the chevron and then the
 *     pill (`caps.rowActionsPill`), and a bare + flush with its BOTTOM (Ryan, 2026-12-23). On mobile split down the panel's trailing edge, chevron +
 *     zoom + ⋯ flush with its TOP edge and the "+" flush with its BOTTOM (the panel is many
 *     lines tall, so one centred run had nothing to hug); spread (`spread`: a regular-width
 *     iPad window, gate 4's G4-3) one run along the TOP edge instead, every slot a finger
 *     pitch apart.
 *
 * The +, zoom and ⋯ are the SPARC Design System's Plus-rounded corners, dot-arrow and 3-dot-large
 * icons (Ryan's 2026-12-19 mockup), sized in em by styles.css (`.row-icon-*`). On the desktop they sit
 * in ONE pill (`.row-actions.pill`): each button its icon with equal padding (the pill's two ends a
 * little more), the buttons tiling the pill edge to edge, so no slot width is set here. On mobile
 * each keeps its slot (`actionW`), which the finger cells are laid over. */
function TrailingCluster(p: {
  nodeId: string;
  hasChildren: boolean;
  isCollapsed: boolean;
  isLine: boolean;
  isDrillRoot: boolean;
  fontSize: number;
  layout?: "inline" | "prompt";
  /** The trailing actions a finger pitch apart (`useSpacedRowActions`, NodeRow's answer). */
  spread: boolean;
}) {
  const slot = OutlineLayout.disclosureWidth(p.fontSize);
  const icon = Math.round(10 * OutlineLayout.scale(p.fontSize));
  // The phone's chevron a little bigger (Ryan, 2026-12-03), in the same slot.
  const chevronIcon = idiom === "phone" ? Math.round(12.5 * OutlineLayout.scale(p.fontSize)) : icon;
  // Gate 4's G4-3 (b): in a regular-width iPad window each action's slot is a finger pitch (44 pt)
  // and a parent's chevron leaves the room that puts its centre a pitch from the +'s, so a finger
  // lands on the control it aims at (`useSpacedRowActions`; NodeRow publishes the same numbers to
  // CSS for the finger cells). The Mac, the iPhone and a compact iPad window keep the 14 px slots.
  const spread = p.spread;
  const actionW = spread ? OutlineLayout.spacedActionWidth(p.fontSize) : slot;
  const actionsStyle =
    spread && p.hasChildren
      ? { marginLeft: OutlineLayout.spacedChevronGap(p.fontSize) }
      : undefined;
  // A drilled-into node is always shown expanded and can't be collapsed (collapsing
  // your zoom root would empty the view) — its chevron is locked open.
  const collapsedDisplay = p.isCollapsed && !p.isDrillRoot;

  // No preventDefault on these buttons' mousedown: pressing ANY row control is
  // meant to defocus a node being edited (the natural focus steal does it). On mobile
  // + and zoom keep the caret as ⋯ does (`keepCaret`, below); the chevron still defocuses —
  // except the chevron of the row the caret is in or under: that press keeps the caret, and the
  // collapse moves it up to this row (Ryan, 2026-12-18; `noteRowsChanged`, on mobile
  // `keepCaretDrawn`). Not an edit whose soft keyboard he has just put away (`editLive`).
  const chevron = p.hasChildren ? (
    <button
      className={
        "chevron" +
        (collapsedDisplay ? " collapsed" : "") +
        (p.isDrillRoot ? " locked" : "")
      }
      style={{ width: slot }}
      tabIndex={-1}
      onMouseDown={(e) => {
        if (e.button === 0 && caretInSubtree(p.nodeId) && editLive()) e.preventDefault();
      }}
      onClick={p.isDrillRoot ? undefined : () => toggleCollapse(p.nodeId)}
      aria-label={
        p.isDrillRoot
          ? "Expanded (zoomed in)"
          : collapsedDisplay
            ? "Expand"
            : "Collapse"
      }
    >
      <svg width={chevronIcon} height={chevronIcon} viewBox="0 0 10 10">
        <path d="M2 3.5 L5 6.5 L8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  ) : null;

  // Gate 4's G4-3: on mobile the focused row's +, zoom and ⋯ show only while the row is
  // focused (Phase 11.1), so a finger's tap on + or zoom whose mousedown stole focus hid them
  // under the finger — the editor blurred, the row lost focus, and the mouseup and click landed
  // on the row behind (measured on the iPad: every such tap did nothing). So on mobile these two
  // keep the caret with a prevented MOUSEDOWN, as ⋯ does everywhere: the click reaches the
  // button, + moves the caret into its new row in the store delta's own commit (`addRow`; the soft
  // keyboard stays up, as Enter's new row keeps it), and zoom takes a live edit's caret into the
  // zoomed row (`drillInto`).
  // The Mac's DOM is unchanged (no handler).
  const keepCaret = caps.rowActionsKeepCaret
    ? (e: React.MouseEvent) => e.preventDefault()
    : undefined;

  // The desktop's pill sizes each button by its icon and padding; mobile's slots are a width.
  const pill = caps.rowActionsPill;
  const actionStyle = pill ? undefined : { width: actionW };
  const actionsClass = "row-actions" + (pill ? " pill" : "");

  const addBtn = (
    <button
      className="row-action row-action-add"
      style={actionStyle}
      tabIndex={-1}
      onMouseDown={keepCaret}
      onClick={() => void addRelative(p.nodeId)}
      aria-label="Add node"
    >
      <IconPlusRoundedCorners className="row-icon row-icon-add" />
    </button>
  );

  const zoomBtn = p.isLine ? null : (
    <button
      className="row-action"
      style={actionStyle}
      tabIndex={-1}
      onMouseDown={keepCaret}
      onClick={() => zoomFromRow(p.nodeId)}
      aria-label="Zoom in"
    >
      <IconDotArrow className="row-icon row-icon-zoom" />
    </button>
  );

  // m8: on mobile the ⋯ says it opens a menu, and whether THIS row's is open (its trigger is
  // this button); the Mac's native menu is modal, and its DOM stays as it was.
  const menuEl = useRef<HTMLButtonElement>(null);
  const menuOpen = useMenuOpenFrom(menuEl);
  const menuBtn = (
    <button
      ref={menuEl}
      className="row-action"
      style={actionStyle}
      tabIndex={-1}
      onMouseDown={(e) => {
        // Keep the caret where it is while the native menu is up. WITHOUT this, the
        // mousedown's default action steals focus to body AFTER the handler, which
        // blurs the editor -> onBlur -> clearFocus() -> the focus subscription's
        // setTimeout(0) (controller.ts) -> pruneIfEmptyOnDefocus DELETES an empty,
        // note-less, childless node before the menu selection ever arrives — and
        // performRowMenuAction's `if (!rec) return` then swallows it silently. That
        // is exactly the Prompt Templates flow ("make a prompt, hit ⋯, pick one"),
        // so an empty prompt used to disappear the moment you opened its menu.
        // The other row controls defocus on purpose; this one must not.
        e.preventDefault();
      }}
      onClick={(e) => {
        // On the Mac, the NATIVE row menu at the button, dropping down from its
        // bottom-left: Rust builds the items per node kind and routes the selection
        // back as a `row-menu-action` event (see controller). On mobile, the in-app
        // menu from the same model (state/menus.ts → MenuHost). A second click on the
        // same ⋯ closes the in-app one.
        void openRowMenu(p.nodeId, e.currentTarget, { keyboard: keyboardClick(e) }).catch((err) => dbg(`row menu failed: ${String(err)}`));
      }}
      aria-label="Node menu"
      aria-haspopup={caps.nativeMenus ? undefined : "menu"}
      aria-expanded={caps.nativeMenus ? undefined : menuOpen}
    >
      <Icon3DotLarge className="row-icon row-icon-menu" />
    </button>
  );

  // The iPhone draws no +, zoom or ⋯ (Ryan, 2026-12-04: "too little space for the row's text" on the
  // folded Duo): Zoom in, Pin, Add note and Delete live on the keyboard toolbar instead, and a
  // long-press on a row selects it. Only the chevron stays. The iPad and the Mac keep all three.
  const bare = idiom === "phone";

  // No inline height on the prompt form: the column STRETCHES to the panel (CSS
  // align-self), which is the whole point — each group's own height is the fixed
  // one CSS gives `.cluster-line`.
  if (p.layout === "prompt" && spread) {
    // On mobile a prompt's three run along the panel's top edge as an inline row's do (a + at
    // the bottom of a one-line panel sat 18 px under zoom), and the column below them is a tap
    // region of its own, so iOS never re-aims a tap there onto a button (`.cluster-rest`).
    return (
      <span className="trailing-cluster prompt-cluster spread">
        <span className="cluster-line">
          {chevron}
          {!bare && (
            <span className="row-actions" style={actionsStyle}>
              {addBtn}
              {zoomBtn}
              {menuBtn}
            </span>
          )}
        </span>
        <span ref={tapRegionRef} className="cluster-rest" />
      </span>
    );
  }

  // The desktop's prompt: the pill along the panel's top edge, after the chevron, and at the panel's
  // foot a + of its own — the icon alone, no pill round it (Ryan, 2026-12-23): under a long prompt the
  // pill is a screen away from where the next row goes.
  if (p.layout === "prompt" && pill) {
    return (
      <span className="trailing-cluster prompt-cluster">
        <span className="cluster-line">
          {chevron}
          <span className={actionsClass}>
            {addBtn}
            {zoomBtn}
            {menuBtn}
          </span>
        </span>
        <span className="cluster-line">
          <span className="row-actions foot">{addBtn}</span>
        </span>
      </span>
    );
  }

  if (p.layout === "prompt") {
    return (
      <span className="trailing-cluster prompt-cluster">
        <span className="cluster-line">
          {chevron}
          {!bare && (
            <span className="row-actions">
              {zoomBtn}
              {menuBtn}
            </span>
          )}
        </span>
        {!bare && (
          <span className="cluster-line">
            <span className="row-actions">{addBtn}</span>
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="trailing-cluster" style={{ height: OutlineLayout.lineHeight(p.fontSize) }}>
      {chevron}
      {!bare && (
        <span className={actionsClass} style={actionsStyle}>
          {addBtn}
          {zoomBtn}
          {menuBtn}
        </span>
      )}
    </span>
  );
}

/** Faint vertical guides — one per ancestor level at the ancestor's glyph column.
 * Anchored on the ROW element (guideX measures from the document's leading edge +
 * documentHInset), so every guide falls inside the row's empty indent gutter. A guide
 * "run" is the contiguous column of rows at ≥ that level; only the run's two END
 * segments get an inset, so the line reads as one solid stroke with clear air at its
 * top (below the parent's dot) and bottom (above the next node) — never dashed. */
function IndentGuides(p: {
  depth: number;
  /** Depth of the PREVIOUS rendered row (−1 if none) — a level's run STARTS on this
   * row when `level > prevDepth`, so that segment gets a top gap. */
  prevDepth: number;
  /** Depth of the NEXT rendered row (−1 if none) — a level's run ENDS on this row
   * when `level > nextDepth`, so that segment gets a bottom gap. */
  nextDepth: number;
  fontSize: number;
  color: string;
}) {
  // The 1px guide is CENTERED on the glyph column (left = column − ½·width), not
  // hung off its left edge — so it lines up with the prompt bar and the checkbox/
  // bullet glyphs, which are all centered on that same column. (The prompt bar is
  // 2/3px and the guide 1px; centering both on the column is the closest they can
  // sit given the odd/even widths.)
  const scale = OutlineLayout.scale(p.fontSize);
  const GUIDE_W = 1;
  const colLeft = (level: number) =>
    OutlineLayout.documentHInset + OutlineLayout.guideX(level, p.fontSize) - GUIDE_W / 2;
  const endGap = 9 * scale;
  const lines = [];
  for (let level = 1; level <= p.depth; level++) {
    lines.push(
      <span
        key={level}
        className="indent-guide"
        style={{
          left: colLeft(level),
          background: p.color,
          top: level > p.prevDepth ? endGap : undefined,
          bottom: level > p.nextDepth ? endGap : undefined,
        }}
      />,
    );
  }
  return <>{lines}</>;
}

export interface NodeRowProps {
  nodeId: string;
  depth: number;
  /** Depth of the prev/next rendered rows (−1 if none) — for indent-guide end gaps. */
  prevDepth: number;
  nextDepth: number;
  hasChildren: boolean;
  isCollapsed: boolean;
  isFocused: boolean;
  isNoteFocused: boolean;
  isDrillRoot: boolean;
  /** Newly revealed by the in-flight expand — plays the entrance fade. Passed in
   * (not read from the store here) so it clears when the animation ends: this
   * component is memo'd and would otherwise keep a stale class. */
  isEntering: boolean;
  /** Horizontal FLIP offset in px while a Tab/⇧Tab/undo reparent glides: the row is
   * already laid out at its NEW indent, and this shifts it back to where it was
   * painted so it can transition forward. null = not gliding. RENDERED, never written
   * imperatively — React stays the single owner of the row's style, so a stale offset
   * is impossible (the same reason `isEntering` is a prop). */
  glideX: number | null;
  /** True for the one commit that APPLIES that offset, where it must land with the
   * transition off (the FLIP's invert step). See isGlideArming. */
  glideArming: boolean;
  hasHighlightedDescendant: boolean;
  fontSize: number;
  showGuides: boolean;
  guideColor: string;
  highlightColor: string;
  /** Member of the live multi-selection. */
  isSelected: boolean;
  /** Descendant of a selected member (lighter tint). */
  isSelTinted: boolean;
  /** Part of the subtree being dragged (dimmed in place). */
  isDragDimmed: boolean;
  /** The Project Tracker's chip before the label (step 2.3) — PROJECT, STAGE n or PHASE n — or
   * null: a node that is none of the three (a dormant flag included) and every row on a page
   * that draws no chips. Read by OutlineView from `trackerChipOf` (state/tracker.ts), which
   * derives once per structure version and interns each chip, so a row re-renders only when its
   * own chip changes. */
  trackerChip: TrackerChipModel | null;
}

export const NodeRow = memo(function NodeRow(p: NodeRowProps) {
  // Memoized so React doesn't tear down and re-register the listener on every commit —
  // a fresh subscribeNode(id) closure per render forces that (matches FocusPane's
  // useNodeRec). Load-bearing here: fontSize is a prop on every row, so ⌘+/⌘− re-renders
  // the whole list, and the animation flags flip across flushSync commits.
  const subscribe = useMemo(() => subscribeNode(p.nodeId), [p.nodeId]);
  useSyncExternalStore(subscribe, () => nodeVersion(p.nodeId));
  useSyncExternalStore(subscribeCompleting, completingVersion);
  const rec = mirror.get(p.nodeId);
  // Above the early return — these hold hooks. A live ⌘1/⌘2/⌘3 kind change: the glyph
  // renders as two cross-animating layers, and (into a prompt) the panel's bar fades up.
  const morph = useKindMorph(rec?.kind);
  // Gate 4's G4-3 (b): the trailing actions a finger pitch apart — a regular-width iPad window only
  // (it changes at a resize, never at a tap).
  const spread = useSpacedRowActions();
  const promptBarRef = useRef<HTMLSpanElement>(null);
  const lastPromptBarH = useRef(0);
  const rowRef = useRef<HTMLDivElement>(null);
  const promptPanelRef = useRef<HTMLDivElement>(null);
  /** The panel's box relative to the ROW's border box, captured at the instant a morph
   * OUT of a prompt starts — the stand-in below is all that is left of the panel by the
   * time anything can animate. Same timing trick (and same reason) as the bar height
   * above. */
  const lastPanelBox = useRef<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  // How long the real prompt bar is, for the stand-in the leaving layer draws once the
  // panel has unmounted. Read HERE, in the render that starts the morph, because React
  // has not committed yet: the OLD tree is still in the document, so this is the bar's
  // true height at the instant the user pressed the key. (A layout effect recording it
  // every commit went stale instead — NodeRow is memo'd over props that carry no WIDTH,
  // so a window resize re-wraps the panel and re-measures the row without ever
  // re-rendering this component, and the ghost came out a whole line short.) Later
  // renders inside the same morph find the ref null and keep the cached value.
  // getBoundingClientRect, not offsetHeight: the bar is fractionally tall (0.3em
  // quantizes to 4.797px at fontSize 16) and rounding put the bottom cap a whole DEVICE
  // pixel off on a 2× display.
  if (morph?.from === "promptDraft" && promptBarRef.current) {
    lastPromptBarH.current = promptBarRef.current.getBoundingClientRect().height;
  }
  // Same instant, same reason, for the PANEL: a prompt's box is the thing the user sees
  // leave, and the row has already been re-rendered as a bullet/checkbox by the time any
  // animation could reference it. Measured against the row's BORDER box because that is
  // what an absolutely-positioned child of `.node-row` positions against — the row's
  // paddingLeft (the indent) is deliberately not subtracted out, exactly as
  // `.indent-guide` does it.
  if (morph?.from === "promptDraft" && promptPanelRef.current && rowRef.current) {
    const pr = promptPanelRef.current.getBoundingClientRect();
    const rr = rowRef.current.getBoundingClientRect();
    lastPanelBox.current = {
      left: pr.left - rr.left,
      top: pr.top - rr.top,
      width: pr.width,
      height: pr.height,
    };
  }
  if (!rec) return null;
  // Plays the check-draw/pop once, right after the user completes this node.
  const justCompleted = rec.isCompleted && isCompleting(p.nodeId);

  const scale = OutlineLayout.scale(p.fontSize);
  // Whole-pixel indent — see OutlineLayout.indentAt. A fractional column made the glyph
  // rasterize differently once a kind morph composited its layer.
  const indent = OutlineLayout.indentAt(p.depth, p.fontSize);
  const isPrompt = rec.kind === "promptDraft";
  const isLine = rec.kind === "line";
  const completedFraction = p.hasChildren
    ? mirror.completedChildFraction(p.nodeId)
    : 0;

  const glyph = (
    <span
      ref={tapRegionRef}
      className="glyph-slot"
      style={{
        width: OutlineLayout.bulletHitSize(p.fontSize),
        height: OutlineLayout.lineHeight(p.fontSize),
      }}
      onPointerDown={(e) => glyphPointerDown(e, p.nodeId, p.depth, rec.kind)}
      onMouseDown={(e) => glyphMouseDown(e, p.nodeId, p.depth, rec.kind)}
    >
      <Glyph
        kind={rec.kind}
        fontSize={p.fontSize}
        isParent={p.hasChildren}
        isCompleted={rec.isCompleted}
        completedFraction={completedFraction}
        isHighlighted={rec.isHighlighted}
        hasHighlightedDescendant={p.hasHighlightedDescendant}
        highlightColor={p.highlightColor}
        morph={morph}
        promptBarH={lastPromptBarH.current}
      />
    </span>
  );

  const cluster = (
    <TrailingCluster
      nodeId={p.nodeId}
      hasChildren={p.hasChildren}
      isCollapsed={p.isCollapsed}
      isLine={isLine}
      isDrillRoot={p.isDrillRoot}
      fontSize={p.fontSize}
      layout={isPrompt ? "prompt" : "inline"}
      spread={spread}
    />
  );

  // The prompt's leading bar sits ON the shared glyph column (bullet centers), not
  // hugging the panel edge — panel-relative offset back to the slot center.
  const promptBarWidth = Math.max(1, Math.round(2.5 * scale) - 1);
  // −1: the abs-positioned bar's containing block is the panel's PADDING box,
  // one border-px right of where the glyph-column math starts.
  const promptBarLeft =
    -(
      OutlineLayout.glyphGap * scale +
      OutlineLayout.bulletHitSize(p.fontSize) / 2 +
      promptBarWidth / 2
    ) - 1;

  // The Project Tracker's chip (step 2.3, D10): before the label, OUTSIDE the text — a sibling
  // of `.editor-hug`, never inside the static span or the contenteditable — so caret mapping,
  // serialization, click-to-caret and the selection sweep never meet it, and it is the same box
  // whether the row is being edited or not (focusing a row never moves its text). The slot holds
  // exactly one line of the row's font, so its baseline is the first line's, and the chip sits on
  // it raised so its cap band is centred on the text's (styles.css): no row grows. A prompt whose
  // first line is a markdown heading has a taller first line, and the slot's line follows it
  // (`--pf-chip-line`). A press on it is a press on the text's START (`pressRowText`): the
  // row focuses with the caret at 0, ⇧ extends a node selection; a divider's chip (a divider
  // flagged project or stage counts, D3) has nothing to focus and takes no press of its own.
  // On a prompt the slot sits inside the panel, whose own mousedown focuses at the END: the panel
  // exempts the slot (below), so the press stays a press at the start. A completed row's chip
  // fades with its label, as the mockup's `.ol-faded` first line does: the text's own completed
  // opacity (`COMPLETED_OPACITY`, RowEditor's `wrapperStyle`) on the same 0.3 s clock (styles.css).
  // No role, no element: a row with none renders exactly what it rendered before.
  const chipLine = p.trackerChip && isPrompt ? firstLineScale(rec.text) : 1;
  const chipStyle: CSSProperties | undefined =
    chipLine !== 1 || rec.isCompleted
      ? ({
          ...(chipLine !== 1 ? { "--pf-chip-line": chipLine } : null),
          ...(rec.isCompleted ? { opacity: COMPLETED_OPACITY } : null),
        } as CSSProperties)
      : undefined;
  const chip = p.trackerChip ? (
    <span
      ref={tapRegionRef}
      className="tracker-chip-slot"
      style={chipStyle}
      onMouseDown={isLine ? undefined : (e) => pressRowText(e, p.nodeId, () => ({ type: "start" }))}
    >
      <TrackerChip chip={p.trackerChip} />
    </span>
  ) : null;

  // A prompt's cluster sits OUTSIDE the panel at the row's right edge (SwiftUI
  // parity) — rendered by the prompt branch below, not inline after the text.
  const firstLine = (
    <div className={"firstline" + (isPrompt ? " prompt" : "")}>
      {chip}
      <div ref={tapRegionRef} className={"editor-hug" + (isPrompt ? " full" : "")}>
        <RowEditor
          nodeId={p.nodeId}
          isFocused={p.isFocused}
          isDrillRoot={p.isDrillRoot}
          highlightColor={p.highlightColor}
          fontSize={p.fontSize}
        />
      </div>
      {!isPrompt && cluster}
      <div
        ref={tapRegionRef}
        className="tap-trailing"
        onMouseDown={(e) => {
          e.preventDefault();
          // Prompt rows wrap this in a panel that ALSO focuses on empty-space
          // clicks — don't let this bubble up and double-fire the focus.
          e.stopPropagation();
          useWindowState.getState().focusNode(p.nodeId, "main", { type: "end" });
        }}
      />
    </div>
  );

  return (
    <div
      // On mobile the row, its glyph, its text, its trailing area and a prompt's panel and bar
      // are each a tap region of their own (lib/touchPress.ts `tapRegionRef`, Phase 11.3): iOS's
      // tap approximation then never re-aims a finger's tap onto a nearby button. The desktop's
      // refs are exactly as they were.
      ref={tapRegionWith(rowRef)}
      // The row's node, for the two-finger click's row menu on mobile (MenuHost). DOM
      // only: no CSS keys on it.
      data-node-id={p.nodeId}
      className={
        "node-row kind-" +
        rec.kind +
        (p.isSelected ? " selected" : p.isSelTinted ? " sel-tint" : "") +
        (justCompleted ? " just-completed" : "") +
        // The text half of the prompt morph — a FLIP over the panel's inset (see
        // styles.css). `morph.to` is always the current kind and `from !== to`, so at
        // most one of these can be set, and a bullet<->checkbox morph sets neither
        // (nothing moves).
        (morph && isPrompt ? " prompt-text-in" : "") +
        (morph?.from === "promptDraft" ? " prompt-text-out" : "") +
        (p.isEntering ? " entering" : "") +
        (p.glideX !== null ? " gliding" : "") +
        (p.glideX !== null && p.glideArming ? " glide-arm" : "") +
        // The focused row shows its +, zoom and ⋯ on mobile (Phase 11.1, D11.7): the reveal keys
        // on the STATIC stamp (styles.css), never on finger mode, which may only hide. The
        // desktop's class string is unchanged.
        (caps.fingerMode && (p.isFocused || p.isNoteFocused) ? " pf-focused" : "")
      }
      style={{
        position: "relative",
        paddingLeft: OutlineLayout.documentHInset + indent,
        paddingRight: OutlineLayout.documentHInset,
        fontSize: p.fontSize,
        opacity: p.isDragDimmed ? 0.35 : undefined,
        // A custom property, not `transform`: the transform has to land on .row-inner,
        // NOT on .node-row, whose absolutely-positioned .indent-guide children are a
        // column SHARED with every other row — translating the row would drag its
        // guides off that column and visibly bend the ruler against its static
        // neighbours for the whole animation. Custom properties inherit, so this one
        // inline style reaches .row-inner (and AddChildRow's button/hint) with no prop
        // plumbing, while the guides — which never reference the var — stay put.
        ...(p.glideX !== null
          ? ({ "--pf-glide-x": `${p.glideX}px` } as CSSProperties)
          : null),
        // Gate 4's G4-3 (b), a regular-width iPad window only: the spread cluster's numbers for
        // the finger cells (styles.css) — each action's slot, the chevron's slot and the room
        // after it (both 0 on a leaf) — the same `OutlineLayout` answers TrailingCluster lays the
        // buttons out by.
        ...(spread
          ? ({
              "--pf-act-w": `${OutlineLayout.spacedActionWidth(p.fontSize)}px`,
              "--pf-chev-w": `${p.hasChildren ? OutlineLayout.disclosureWidth(p.fontSize) : 0}px`,
              "--pf-act-gap": `${p.hasChildren ? OutlineLayout.spacedChevronGap(p.fontSize) : 0}px`,
            } as CSSProperties)
          : null),
      }}
    >
      {p.showGuides && (
        <IndentGuides
          depth={p.depth}
          prevDepth={p.prevDepth}
          nextDepth={p.nextDepth}
          fontSize={p.fontSize}
          color={p.guideColor}
        />
      )}
      {/* The leaving half of the prompt morph: the panel is gone from the tree by now,
          so its box is redrawn here at its last measured geometry and shrinks away. The
          twin of `.glyph-prompt-ghost`, which does the same for the leading bar. It is
          painted OVER the row's content rather than under it (`.row-inner` is static, so
          DOM order can't put a positioned box behind it) — the panel's fill is
          rgba(255,255,255,0.045), i.e. a 4.5% wash over text that is already there. */}
      {morph?.from === "promptDraft" && lastPanelBox.current && (
        <span
          className="prompt-panel-ghost"
          aria-hidden="true"
          style={lastPanelBox.current}
        />
      )}
      <div className="row-inner">
        {glyph}
        {isLine ? (
          // The actions come BEFORE the rule: they open between the handle and the
          // line, and the clip they sit in is 0-wide at rest, so an unhovered divider
          // is nothing but a rule reaching the row's leading edge (see .line-actions).
          <div className="content line-content">
            {chip}
            <span className="line-actions">{cluster}</span>
            <hr className="node-divider" />
          </div>
        ) : isPrompt ? (
          <div className="content">
            <div className="prompt-wrap">
            <div
              ref={tapRegionWith(promptPanelRef)}
              // Any live morph on a row that IS a prompt is one INTO a prompt (`morph.to`
              // is always the current kind), so `kind-enter` here is unambiguous — the
              // same test `.prompt-line-bullet` below already uses.
              className={
                "prompt-panel" +
                (rec.isHighlighted ? " highlighted" : "") +
                (morph ? " kind-enter" : "")
              }
              style={{
                borderColor: rec.isHighlighted ? p.highlightColor : undefined,
              }}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                // Clicking ANYWHERE in the panel focuses the editor — including the
                // editor's empty grown gutter and the panel's blank space below the
                // text. Only the text, note, leading bar and a tracker chip are exempt
                // (each owns its own click: caret placement, note focus, drill/drag,
                // the chip's press at the text's START — which this end-focus would
                // otherwise overwrite, and refocus under a ⇧-press's node selection).
                const t = e.target as HTMLElement;
                if (
                  t.closest(
                    ".node-text-wrap, .node-note-static, .note-wrap, .prompt-line-bullet, .tracker-chip-slot",
                  )
                )
                  return;
                e.preventDefault();
                useWindowState
                  .getState()
                  .focusNode(p.nodeId, "main", { type: "end" });
              }}
            >
              <span
                ref={tapRegionWith(promptBarRef)}
                // The prompt half of the kind morph. Any live morph on a row that IS a
                // prompt is one INTO a prompt (`morph.to` is always the current kind), so
                // the bar fades up from nothing while the old bullet/checkbox — drawn by
                // the glyph slot's leaving layer — fades away.
                className={"prompt-line-bullet" + (morph ? " kind-enter" : "")}
                style={{
                  left: promptBarLeft,
                  width: promptBarWidth,
                  background:
                    rec.isHighlighted || p.hasHighlightedDescendant
                      ? p.highlightColor
                      : "rgba(255,255,255,0.35)",
                }}
                onPointerDown={(e) =>
                  glyphPointerDown(e, p.nodeId, p.depth, rec.kind)
                }
                onMouseDown={(e) =>
                  glyphMouseDown(e, p.nodeId, p.depth, rec.kind)
                }
              />
              {firstLine}
              <NoteEditor nodeId={p.nodeId} isNoteFocused={p.isNoteFocused} />
            </div>
            {cluster}
            </div>
          </div>
        ) : (
          <div className="content">
            {firstLine}
            <NoteEditor nodeId={p.nodeId} isNoteFocused={p.isNoteFocused} />
          </div>
        )}
      </div>
    </div>
  );
});

/** The faint "+" placeholder at the bottom of an expanded child list, with the
 * "(All Completed — Hidden)" hint when hide-completed emptied the list. Renders
 * the SAME indent guides as node rows so a level's guide line never gaps here. */
export const AddChildRow = memo(function AddChildRow(p: {
  parentId: string;
  depth: number;
  prevDepth: number;
  nextDepth: number;
  fontSize: number;
  hiddenCount: number | null;
  showGuides: boolean;
  guideColor: string;
  /** A derived "+" row enters and leaves with its parent's child list — creating a FIRST
   * child mints two rows for one insert. The leave side already ghosts it (the diff is by
   * ROW id), so it has to play the entrance too or the two directions aren't mirrors. */
  isEntering: boolean;
  /** See NodeRowProps.glideX — a "+" placeholder rides with the subtree it belongs to. */
  glideX: number | null;
  glideArming: boolean;
  onAdd: (parentId: string) => void;
}) {
  const indent = OutlineLayout.indentAt(p.depth, p.fontSize);
  return (
    <div
      ref={tapRegionRef}
      className={
        "node-row add-child-row" +
        (p.isEntering ? " entering" : "") +
        (p.glideX !== null ? " gliding" : "") +
        (p.glideX !== null && p.glideArming ? " glide-arm" : "")
      }
      style={{
        position: "relative",
        paddingLeft: OutlineLayout.documentHInset + indent,
        fontSize: p.fontSize,
        ...(p.glideX !== null
          ? ({ "--pf-glide-x": `${p.glideX}px` } as CSSProperties)
          : null),
      }}
    >
      {p.showGuides && (
        <IndentGuides
          depth={p.depth}
          prevDepth={p.prevDepth}
          nextDepth={p.nextDepth}
          fontSize={p.fontSize}
          color={p.guideColor}
        />
      )}
      <button
        className="add-child-btn"
        style={{ width: OutlineLayout.bulletHitSize(p.fontSize) }}
        // Mobile: as the row's own + (`keepCaret`), so an edit under way hands its keyboard to the new row
        // in one commit; a press that blurred it first would bounce the keyboard. Nothing on the Mac.
        onMouseDown={caps.rowActionsKeepCaret ? (e) => e.preventDefault() : undefined}
        onClick={() => p.onAdd(p.parentId)}
        aria-label={
          p.hiddenCount != null
            ? `Add node (${p.hiddenCount} completed hidden)`
            : "Add node"
        }
      >
        +
      </button>
      {p.hiddenCount != null && (
        <span className="hidden-completed-hint">(All Completed — Hidden)</span>
      )}
    </div>
  );
});
