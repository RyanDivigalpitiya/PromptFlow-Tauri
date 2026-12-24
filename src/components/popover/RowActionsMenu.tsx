// @sparc-design-system component=popups-menus/row-actions-menu sha=8c1ff77 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/popups-menus/row-actions-menu, rev 2,
// SPARC_DESIGN_SYSTEM @ 8c1ff77 (RowActionsMenu.tsx identical at 661641e), beside the
// popover tail already adopted at the same sha (./PopoverTail). Ported AS WRITTEN apart
// from what PromptFlow has to translate, each marked "PromptFlow:" below:
//   1. No Tailwind: every class is `RowActionsMenu.css`, in EM off the panel's inline
//      font-size (`16 × scale` px), so the menu rides ⌘+/⌘− with the chrome that opened it
//      (attack-p2-0 M2) — PromptFlow scales its chrome by an inline font-size, never by the
//      root's. At scale 1 every size is the Design System's rem. An item's `text-xs` sits on
//      its LABEL, so the item's `p-2` stays 0.5em of the panel: 8px at scale 1.
//   2. The panel is split out of the trigger as `RowActionsPanel`, driven by a HOST: one per
//      window (`MenuHost.tsx`), opened from a rect (⋯, Templates) or a point (a two-finger
//      click), because PromptFlow's rows are virtualized and memoized — a kebab per row is
//      the wrong owner. Its width is `208 × scale` (`panelWidth`). The Design System's own
//      kebab `RowActionsMenu` stays below, composing the panel, so a later update diffs
//      cleanly; PromptFlow does not use it.
//   3. The dismissing pointerdown IGNORES iPadOS's fake mouse press (`isPhantomPress`: a
//      pointerdown on <html> at (−1, −1), measured on the device before a finger tap that
//      follows trackpad use and as the press of a two-finger click — attack-p2-1 M1); it
//      would close the menu under the tap meant for an item. Still no `preventDefault` on
//      any pointer event (CLAUDE.md, *Pointer gestures*, rule 2).
//   4. Items prevent their MOUSEDOWN (never the pointerdown): pressing one must not blur the
//      row editor, which clears the outline's focus and prunes the empty prompt a template is
//      about to fill (NodeRow's ⋯ explains it).
//   5. `RowAction.key`: the React key is the caller's action, not the label (two templates
//      may share a name). (`JSX` is imported as a type: React 19's types have no global
//      JSX namespace.)
//   6. Keys while open: Escape closes it (in capture, stopped all three ways, as written);
//      any other non-modifier key closes it AND passes through (decision Q4).
//   7. A scroll INSIDE the panel (a long templates list) does not dismiss it; any other
//      scroll still does.
//   8. Hover: instant in, a 200ms fade out (PromptFlow's house rule for every row, list and
//      menu — decision Q12, overriding the Design System's 300ms), reduced motion drops the
//      fade, never the highlight.
//   9. Placement within the VISIBLE part of the page (`visibleViewport`, attack-p2-1 m2):
//      the iPadOS shortcuts bar and the soft keyboard cover the bottom of the page without
//      changing `innerHeight`, so a menu placed against the window put its last item —
//      Delete — under them. The anchor is taken into the visual viewport's frame, placed
//      there, and the box brought back; the visual viewport's resize closes it, as the
//      window's does.
//  10. The outside press is a `pointerdown` OR a compat `mousedown` (M3): on mobile MenuHost
//      prevents a row's contextmenu, so WebKit keeps tracking the chord, and a left press
//      made under a held right — like a press after a lost release — arrives with NO
//      pointerdown, only the compat mousedown. Closing is idempotent, so the mousedown of an
//      ordinary press that already closed it does nothing. Neither listener prevents
//      anything.
//  11. A menu opened from the KEYBOARD (`focusFirst`: Enter or Space on its focused trigger,
//      attack-p2-1 m8) puts focus on its first enabled item once its rows are in, and while
//      focus is inside it the keys walk it: ↓ / Tab and ↑ / ⇧Tab step through the enabled
//      items (round the ends), Home and End jump, Enter and Space are left to the focused
//      item's own activation, Escape closes it as ever and focus goes back to the trigger;
//      any other key still closes it (translation 6). A menu opened by a press takes no focus
//      — the caret stays in the row editor — so a press-opened menu keeps translation 6 as
//      written. The trigger itself says `aria-haspopup="menu"` and `aria-expanded` (NodeRow,
//      TopBar), as the Design System's kebab below does.
//  12. CHECKBOX entries (`RowAction.checked`, the Project Tracker plan's step 5.3 — Presentation
//      Mode's PROJECTS menu): `role="menuitemcheckbox"` with `aria-checked`, a box drawn in the
//      glyph's place (`.ram-check`, ticked with the adopted Checkmark, `icons/IconCheckmark`), and
//      a click that flips the entry WITHOUT closing the menu, so several rows can be ticked in one
//      visit; the outside press and Escape still close it. The keyboard walk (11) reaches them.
//  13. A host's shape for the panel: `align: "center"` (the Design System's own `placePopover`
//      already centres; only the prop's type was narrower), `baseWidth` (the panel's width at
//      scale 1, 208 unless given) and `className` (added to the panel's, for the host's own tokens —
//      the checkbox's ticked fill and tick, `--ram-check-on` / `--ram-check-tick`).
//  14. `fixedAnchor`: a trigger no scroll can carry (Presentation Mode's top area). A scroll of
//      anything that does not hold the trigger then leaves the panel open — it moved nothing the
//      panel was placed against; a scroll of the trigger's own scroller still closes it, as every
//      resize does. Without it every scroll closes the menu, as written.
//  15. `scrim`: a host's press-catcher under the open panel (the Project Tracker mockup's
//      `.pm-scrim`, Presentation Mode's PROJECTS menu) — a bare button over the whole window
//      (`.ram-scrim`, fixed, z 69 under the panel's 70, the trigger under it too), in the same
//      portal and only while the panel is open. A press on it is no outside press: its pointerdown
//      and compat mousedown close nothing, and its CLICK closes the menu, so the press ends on the
//      scrim and does nothing else — a chevron, a title row or Play under it is never pressed. A
//      press that never clicks (the pointer released outside the window) leaves the menu open.
//      Escape, any other key and a resize close it as before. `ref` lets the host make it a tap
//      region of its own. Without it the outside press closes the menu and goes on, as written.
//  16. `RowAction.keepOpen`: an action that acts on the menu's own checkbox entries (Presentation
//      Mode's Unselect All, 2026-12-23) leaves the menu open, as theirs do, so what it did is seen
//      and one of them can be ticked next.
// Everything else — placement on open, the portal, the tail, the scroller, the three
// phases, the capture-phase dismissal, inert and `aria-hidden` while closing, the focus
// guard, the tones, the disabled kinds and the QA hooks — is the Design System's,
// unchanged. Update it from there, never by hand here.
//
// ROW ACTIONS MENU — a SPARC UI Component (components/popups-menus/row-actions-menu).
//
// Per-row action menu: a kebab button that opens a small menu of the row's
// available actions (built by the caller). Portaled to <body> with fixed
// positioning so it is not clipped by the table's overflow-auto scroll container.
// Born in SPARC CS (the Data and Calumix Server tables' Actions column, and the
// Outbox panel), built on the house popup construction — popups-menus/popover-tail.
//
//   · the tail — the bump is part of the panel's OUTLINE, so there is NO CSS
//     border (a border would rule a line across the tail's base);
//   · three phases (`hidden | open | closing`), because the panel has an exit
//     animation and must outlive the dismissal that starts it;
//   · dismissal on CAPTURE-phase `pointerdown`, and Escape, also in capture;
//   · rows take the house instant-in / fade-out hover;
//   · placement flips above/below near the foot of a long table instead of always
//     opening downward off the bottom of the window;
//   · a per-action `disabled` + `title`, so a forbidden action can be shown greyed
//     with the reason rather than only dropped.
//
// ⚠ ESCAPE BINDS IN CAPTURE. A modal typically listens for Escape on `window` in
// BUBBLE and closes the topmost backdrop. A menu opened inside a modal must close
// ITSELF, not the dialog around it — capture runs first, and `stopPropagation`
// there keeps the modal's bubble listener from also firing. `preventDefault` +
// `stopPropagation` + `stopImmediatePropagation` say "topmost layer" all three
// ways; nothing in an app arbitrates layers for us.
//
// ⚠ THE POINTERDOWN LISTENER IS CAPTURE because it then cannot be suppressed by
// anything downstream, so a menu can never be left open by a handler that stopped
// the event on its way up.
//
// Props-driven and stateless with respect to the app: the caller builds `actions`
// per row. Self-contained on purpose — a SPARC UI Component never imports its host
// app, so its glyphs and the hover class string are written out here.
// (PromptFlow: three imports from the app — `isPhantomPress`, translation 3,
// `visibleViewport`, translation 9, and the adopted Checkmark, translation 12.)

import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
  type SVGProps,
} from "react";
import { createPortal } from "react-dom";
import { IconCheckmark } from "../../icons/IconCheckmark";
import { isPhantomPress } from "../../lib/platform";
import { visibleViewport } from "../../lib/windowChrome";
import {
  POPOVER_BLUR,
  POPOVER_DIVIDER,
  POPOVER_FILL,
  POPOVER_RADIUS,
  POPOVER_SHADOW,
  POPOVER_STYLE,
  PopoverTail,
  TAIL_REACH,
  placePopover,
  usePopoverPhase,
  type PopoverBox,
  type PopoverPhase,
} from "./PopoverTail";
import "./RowActionsMenu.css";

/** The row-hover rule: the highlight arrives INSTANTLY and leaves on a 300ms FADE
 *  (SPARC CS's value). The duration sits on the resting state, so it governs the
 *  leave; `hover:duration-0` (higher specificity than `duration-300`) collapses the
 *  arrival. Reduced motion drops the fade, never the highlight. Keep both halves.
 *  PromptFlow: `.ram-hover` in RowActionsMenu.css, with the house 200ms (translation 8). */
const HOVER_INSTANT_FADE_OUT = "ram-hover";

/**
 * What an entry MEANS, painted rather than written.
 *
 * `warning` is the reversible destruction (a soft delete: the row stops being
 * listed, the archive stays and can be brought back); `danger` is the
 * irreversible one. They are deliberately two colours and not one, because the
 * menu is the last place an operator reads before the dialog and "Remove" and
 * "Delete Permanently" are one row apart.
 *
 * ⚠ THE TONE IS DROPPED WHEN THE ENTRY IS REFUSED. A greyed amber reads as an
 * amber the theme got wrong; a refused entry is grey, wears the padlock, and says
 * why in its tooltip — which is the whole of what it has to communicate.
 */
export type RowActionTone = "default" | "warning" | "danger";

export type RowAction = {
  /** PromptFlow: the React key (the caller's action). Falls back to `label`, which must
   *  then be unique within the menu, as the Design System has it (translation 5). */
  key?: string;
  label: string;
  onClick: () => void;
  /**
   * Leading glyph, `currentColor`-driven so it inherits the row's tone.
   *
   * ⚠ IT MUST CARRY NO `<title>` AND NO TEXT. An SVG `<title>` lands straight in
   * the menu's `textContent`, so a titled icon breaks any check that reads the
   * labels. The component stamps `aria-hidden` here so a call site cannot forget.
   *
   * Every glyph is drawn into the SAME 16px square regardless of its own viewBox,
   * and the letterboxing is the point: a wide, short glyph (three chevrons), a
   * tall narrow one (a trash can) and a squat one (a warning triangle) share a
   * column and an optical weight without sharing a shape.
   *
   * ⚠ WHICH MAKES THE BOX AN ASSET-SIDE CONTRACT: a glyph whose ink fills its own
   * canvas edge-to-edge gets none of that letterboxing and lands in the column at
   * roughly twice the ink of its neighbours, so it must carry its own padding (a
   * wider viewBox round the same drawing). Fix such a glyph in its own viewBox
   * and NOT with a smaller class here: the 16px square is what aligns every
   * label's left edge and what sets the row's height, so a smaller box shortens
   * that one row (measured: 28px against its neighbours' 32px) or steps its label
   * left.
   */
  Icon?: (props: SVGProps<SVGSVGElement>) => JSX.Element;
  /** Default when omitted. See `RowActionTone`. */
  tone?: RowActionTone;
  /**
   * Rule a divider in above this entry.
   *
   * ⚠ THE DIVIDER IS NOT A MENU ITEM. It is an `aria-hidden` line with no role, so
   * `[role="menuitem"]` counts and `textContent` joins are unaffected — and a
   * `separator` role would announce itself as a third thing in a menu of two
   * actions. (This menu has no roving-tabindex arrow-key path to be a stop on;
   * every item is a real focusable button and Tab walks them.) (PromptFlow: the
   * keyboard path of translation 11 walks the items only, never a divider.)
   */
  separatorBefore?: boolean;
  /**
   * WHY the entry is inert, and therefore what it looks like. Ignored unless
   * `disabled`.
   *
   * `"refused"` (the default) — the signed-in role lacks the grant. The padlock
   * replaces the entry's own glyph and the tone drops to neutral, so a wholly
   * refused menu reads as a column of locks.
   *
   * `"unavailable"` — not a permission question at all: the action is permitted
   * and its destination does not exist (yet, or on this machine) — a fact about
   * the INSTALL, where no grant an administrator can tick would change the
   * answer. It keeps its own glyph and dims less far, because in a menu of
   * padlocks it has to read as the one entry that is not about a grant; a
   * padlock promises that somebody could unlock it.
   */
  disabledKind?: "refused" | "unavailable";
  /**
   * Render the item greyed and inert instead of dropping it.
   *
   * ⚠ THE CHOICE BETWEEN THIS AND OMITTING THE ACTION IS THE CALLER'S, AND BOTH
   * ARE CORRECT IN DIFFERENT PLACES. Disable when the action is real and the
   * operator could be granted it; drop when the action would not make sense for
   * this row at all (SPARC CS drops "Attempt Upload" for a Guest rather than
   * padlocking it: a Guest has no role to grant).
   */
  disabled?: boolean;
  /** Why it is disabled — a native tooltip, and the accessible name's suffix.
   *  Name the grant an operator can actually be GIVEN, not the internal check: a
   *  message naming a permission that does not exist sends them hunting for a
   *  checkbox nobody can tick. */
  title?: string;
  /** PromptFlow: a CHECKBOX entry (translation 12) — ticked or not. Its box takes the glyph's
   *  place (`Icon` is not drawn), it is a `menuitemcheckbox`, and its click runs `onClick`
   *  (which flips whatever it stands for) and leaves the menu OPEN. Undefined: an action. */
  checked?: boolean;
  /** PromptFlow: an action whose click leaves the menu OPEN, as a checkbox entry's does (translation 16). */
  keepOpen?: boolean;
};

/** Panel width at UI scale 1. A number rather than a class because `placePopover`
 *  does the viewport arithmetic in px.
 *
 *  ⚠ 208 is a FIT, not a preference: the entries carry a 16px leading glyph and an
 *  8px gutter, and the longest label in SPARC CS ("Delete Permanently") does not
 *  fit a narrower box — a menu that wraps its own entries onto two lines reads as
 *  broken rather than as narrow. The failure is invisible at UI scale 1 and
 *  appears only at the larger scales. */
const PANEL_W_BASE = 208;

/** The leading-glyph box: 16px square, `flex-none` so a wide glyph cannot stretch
 *  it. A menu gives its entries either all icons or none, so the labels line up by
 *  construction — this does NOT reserve a column for an entry that has no glyph,
 *  and a menu that mixed the two would step its labels. If one ever needs to, give
 *  the icon slot a placeholder rather than widening this. */
const ICON_CLASS = "ram-icon";

/** Tone → the colour of BOTH the label and its glyph (the glyph is
 *  `currentColor`).
 *
 *  ⚠ `warning-text`, NOT `warning`. The design canvas drew Remove at #F09837,
 *  almost exactly `warning` — and that token is the FILL/border base, tuned to sit
 *  UNDER text. On the light themes it is a pale peach against this panel's fill:
 *  about 1.4:1, an entry nobody can read. `warning-text` is the pair's text half,
 *  tuned per theme for exactly this. */
const TONE_CLASS: Record<RowActionTone, string> = {
  default: "ram-tone-default",
  warning: "ram-tone-warning",
  danger: "ram-tone-danger",
};

/**
 * The panel's width in real CSS pixels, at the CURRENT interface scale.
 *
 * ⚠ THE PANEL IS SIZED IN PX AND EVERYTHING INSIDE IT IS REM, so without this they
 * disagree the moment the app scales its root font size (SPARC CS's interface-size
 * setting, 0.85–1.35): the items' `p-2` and `text-xs` grow while a fixed panel
 * does not, and at the larger scales the menu's own labels no longer fit the panel
 * holding them. Placement and the tail's clamp work in px against whatever this
 * returns, so they follow.
 *
 * PromptFlow: its chrome scales by an inline font-size, not the root's, so the scale is
 * handed in — the same one the panel's `16 × scale` font-size uses (translation 1).
 */
function panelWidth(scale: number, base = PANEL_W_BASE): number {
  return Number.isFinite(scale) && scale > 0 ? Math.round(base * scale) : base;
}

/** A trigger's viewport rect, or a point as a zero-width one. */
export type MenuAnchor = { left: number; right: number; top: number; bottom: number };

/**
 * PromptFlow: the Design System's panel, driven by a host (translation 2). The host owns
 * the open state (`usePopoverPhase`) and passes its `phase`; `hide` asks it to close.
 * `anchor` is read once, at open; `ignore` is the trigger, whose press must not dismiss
 * (a second click on it toggles the menu shut).
 */
export function RowActionsPanel({
  anchor,
  align,
  actions,
  phase,
  hide: hideHost,
  ignore,
  scale = 1,
  focusFirst = false,
  baseWidth,
  className,
  fixedAnchor = false,
  scrim,
}: {
  anchor: MenuAnchor;
  /** PromptFlow: `"center"` too (translation 13). */
  align: "left" | "right" | "center";
  actions: RowAction[];
  phase: PopoverPhase;
  hide: () => void;
  ignore?: Element | null;
  scale?: number;
  /** PromptFlow: opened from the keyboard — focus to the first enabled item (translation 11). */
  focusFirst?: boolean;
  /** PromptFlow: the panel's width at scale 1 (translation 13); 208 when not given. */
  baseWidth?: number;
  /** PromptFlow: the host's own class on the panel, for its tokens (translation 13). */
  className?: string;
  /** PromptFlow: the trigger sits where no scroll can carry it (translation 14). */
  fixedAnchor?: boolean;
  /** PromptFlow: a scrim under the open panel that takes the outside press (translation 15) —
   *  its accessible name, and a ref the host adds (a tap region). */
  scrim?: { label: string; ref?: (el: HTMLElement | null) => void | (() => void) };
}) {
  const [box, setBox] = useState<PopoverBox | null>(null);
  const panelW = panelWidth(scale, baseWidth);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusedFirst = useRef(false);
  // PromptFlow: the scrim's element, read by the dismissal at each press, and the host's ref
  // composed into one stable callback, so React never detaches and re-attaches it (translation 15).
  const scrimRef = useRef<HTMLButtonElement | null>(null);
  const scrimHostRef = scrim?.ref;
  const setScrimEl = useMemo(
    () => (el: HTMLButtonElement | null) => {
      scrimRef.current = el;
      const off = el ? scrimHostRef?.(el) : undefined;
      return () => {
        scrimRef.current = null;
        if (typeof off === "function") off();
      };
    },
    [scrimHostRef],
  );

  /** PromptFlow: the items the keyboard can reach — every enabled one, a checkbox entry too
   *  (translations 11, 12). */
  const enabledItems = (): HTMLElement[] =>
    Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([aria-disabled="true"])') ?? []);

  const hide = () => {
    // ⚠ TAKE FOCUS OUT BEFORE `aria-hidden` GOES ON. The closing panel is stamped
    // `aria-hidden`, and on the keyboard path the item that was just activated is
    // still `document.activeElement` — an `aria-hidden` ancestor of the focused
    // element is a state Chrome refuses to honour (and warns about), while engines
    // that DO honour it hide a focused control from assistive tech. Returning
    // focus to the trigger is also the correct behaviour for a menu that closed.
    const active = document.activeElement;
    if (active instanceof HTMLElement && menuRef.current?.contains(active)) {
      if (ignore instanceof HTMLElement) ignore.focus();
      else active.blur();
    }
    hideHost();
  };

  // Place it before first paint — a fixed element with no coordinates defaults to
  // the viewport's top-left corner, which is one frame of the menu in the wrong
  // place on every open.
  //
  // ⚠ `!== "open"`, NOT `=== "hidden"`. Guarding on `hidden` let this re-run on the
  // transition INTO `closing` and re-anchor the panel to the trigger's CURRENT
  // rect — which on the scroll-dismiss path is a different position, and can be a
  // different side, so the panel teleported (or flipped) at the instant it began
  // fading out. A panel on its way out is finished moving.
  useLayoutEffect(() => {
    if (phase !== "open") return;
    // PromptFlow: placed in the visible part of the page, then brought back to the layout
    // viewport a fixed panel is positioned in (translation 9).
    const vv = visibleViewport();
    const local = placePopover({
      rect: { left: anchor.left - vv.left, right: anchor.right - vv.left, top: anchor.top - vv.top, bottom: anchor.bottom - vv.top },
      panelW,
      viewportW: vv.width,
      viewportH: vv.height,
      // PromptFlow: the host says which edge — the ⋯ menu drops from the button's
      // bottom-left as the Mac's NSMenu does; Templates, in the TopBar's right group,
      // is pinned to its right edge.
      align,
      // A row menu opens DOWNWARD by default and only flips near the foot of a
      // long table — opening upward would cover the rows the operator was
      // just reading.
      prefer: "below",
      // The corner the bump must not run into, plus its own reach.
      tailInset: POPOVER_RADIUS + TAIL_REACH,
    });
    setBox({
      ...local,
      left: local.left + vv.left,
      top: local.top === undefined ? undefined : local.top + vv.top,
      bottom: local.bottom === undefined ? undefined : local.bottom + (window.innerHeight - (vv.top + vv.height)),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // PromptFlow: a keyboard open puts focus on the first enabled item, once — after placement,
  // and after a "Loading…" panel (whose one row is inert) has been filled (translation 11).
  useEffect(() => {
    if (!focusFirst || focusedFirst.current || phase !== "open" || !box) return;
    const first = enabledItems()[0];
    if (first) {
      first.focus();
      focusedFirst.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusFirst, phase, box, actions]);

  // Dismissal. See the two capture notes in the header.
  useEffect(() => {
    if (phase !== "open") return undefined;
    const onDown = (e: PointerEvent | MouseEvent) => {
      // PromptFlow: iPadOS's fake press is nobody's press (translation 3).
      if (isPhantomPress(e)) return;
      const t = e.target as Node | null;
      if (!t) return;
      if (ignore?.contains(t) || menuRef.current?.contains(t)) return;
      // PromptFlow: a press on the scrim is the scrim's; its click closes the menu (translation 15).
      if (scrimRef.current?.contains(t)) return;
      hide();
    };
    const onKey = (e: KeyboardEvent) => {
      // PromptFlow: with focus inside the menu (a keyboard open), the keys walk it
      // (translation 11). Each is this layer's alone, said all three ways as Escape is.
      const active = document.activeElement;
      if (e.key !== "Escape" && active instanceof HTMLElement && menuRef.current?.contains(active)) {
        if (e.key === "Enter" || e.key === " ") {
          // The focused item's own activation runs it (its click hides the menu first).
          e.stopPropagation();
          e.stopImmediatePropagation();
          return;
        }
        const items = enabledItems();
        const at = items.indexOf(active);
        const n = items.length;
        const to =
          e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)
            ? (at + 1) % n
            : e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)
              ? (at - 1 + n) % n
              : e.key === "Home"
                ? 0
                : e.key === "End"
                  ? n - 1
                  : null;
        if (to !== null && n > 0) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          items[to].focus();
          return;
        }
      }
      if (e.key !== "Escape") {
        // PromptFlow: any other key closes the menu and goes on to whatever has focus
        // (decision Q4). A modifier alone is not a key yet.
        if (!MODIFIER_KEYS.has(e.key)) hide();
        return;
      }
      // Topmost layer: say so all three ways. `stopPropagation` alone does not
      // suppress a SIBLING capture listener on the same target.
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      hide();
    };
    // A scroll would detach a fixed panel from its row. Re-placing instead of
    // closing is the wrong trade here: a row menu's anchor genuinely leaves the
    // viewport.
    const onScrollResize = (e: Event) => {
      // PromptFlow: the panel's own scroller is not the anchor moving (translation 7).
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      // PromptFlow: nor, for a trigger no scroll can carry, a scroll of anything that does not
      // hold it (translation 14). A resize is no scroll: it still closes the panel.
      if (fixedAnchor && e.type === "scroll" && ignore && !(e.target instanceof Node && e.target.contains(ignore))) return;
      hide();
    };
    window.addEventListener("pointerdown", onDown, true);
    // PromptFlow: a press with no pointerdown arrives as its compat mousedown (translation 10).
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    // capture=true so scrolls inside the table's overflow container close it too.
    window.addEventListener("scroll", onScrollResize, true);
    window.addEventListener("resize", onScrollResize);
    // PromptFlow: the visible part of the page changing size (the keyboard, the shortcuts
    // bar) moves what the panel was placed against (translation 9).
    const vv = window.visualViewport;
    vv?.addEventListener("resize", onScrollResize);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScrollResize, true);
      window.removeEventListener("resize", onScrollResize);
      vv?.removeEventListener("resize", onScrollResize);
    };
    // `phase` alone: `hide` is a fresh closure each render but reads only refs and
    // the stable `hidePhase`, so re-subscribing on it would churn listeners for
    // nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  if (phase === "hidden" || !box || actions.length === 0) return null;

  const anim = box.above
    ? phase === "closing"
      ? "popover-out-above-right"
      : "popover-in-above-right"
    : phase === "closing"
      ? "popover-out-below-right"
      : "popover-in-below-right";

  const panel = (
    <div
      ref={menuRef}
      role="menu"
      data-row-actions-menu={box.above ? "above" : "below"}
      // ⚠ A CLOSING PANEL IS INERT — measured, not defensive. The exit
      // animation keeps this mounted for its own length AFTER the click that
      // dismissed it, and it is portaled to <body> at z-70 while a modal
      // typically renders at z-50 — so during that window it paints ON TOP
      // of any dialog the click just opened, with live buttons on it. A
      // second click landing there would hit a menu item instead of the
      // dialog underneath. Nothing about a panel that is animating away
      // should be clickable.
      //
      // `aria-hidden` for the same reason: it is on its way out, so it must
      // not be announced as a live menu.
      aria-hidden={phase === "closing" || undefined}
      style={{
        position: "fixed",
        left: box.left,
        top: box.top,
        bottom: box.bottom,
        width: panelW,
        // PromptFlow: the em base everything inside is sized off (translation 1).
        fontSize: 16 * scale,
        pointerEvents: phase === "closing" ? "none" : undefined,
        ...POPOVER_STYLE,
        boxShadow: POPOVER_SHADOW,
      }}
      // ⚠ NO `border` and no outline — no SPARC popup has either
      // (popover-tail → NOTES.md); the edge is the fill. The SHADOW stays,
      // and is not the same thing: without it this panel
      // sits one token-step from the table underneath and reads as part of
      // it.
      //
      // z must clear 50, the modal backdrops, or a menu opened inside a
      // dialog paints underneath it. (PromptFlow: `.ram-panel` is z 70; a host's
      // own class follows, translation 13.)
      className={`ram-panel ${anim}${className ? ` ${className}` : ""}`}
    >
      <PopoverTail
        // The bump sits on the edge FACING the trigger, which is the
        // opposite of the direction the panel opened. ONE decision
        // (`box.above`), spent here and on the animation above.
        side={box.above ? "bottom" : "top"}
        tailCx={box.tailCx}
        fill={POPOVER_FILL}
        blur={POPOVER_BLUR}
      />
      {/* ⚠ THE SCROLLER AND ITS max-height GO ON THIS INNER DIV, NEVER THE
          PANEL. `overflow-y-auto` clips its own absolutely-positioned
          children, and the tail sits ~4px OUTSIDE the panel's edge — put it
          one level up and the bump silently disappears, which reads as "the
          tail didn't render" rather than as a clipping bug. */}
      <div className="ram-scroller" style={{ maxHeight: box.maxH }}>
        {actions.map((a) => {
          // ⚠ THE PADLOCK REPLACES THE ENTRY'S OWN GLYPH — it does not sit
          // beside it. A refused menu reads as a COLUMN OF LOCKS, which
          // states the fact before a single label is read; an extra badge
          // next to a greyed glyph says the same thing twice and costs the
          // icon column its alignment. Decided here rather than at the call
          // site so a caller cannot ship a refused entry still wearing its
          // action glyph.
          const refused = a.disabled && a.disabledKind !== "unavailable";
          const Glyph = refused ? IconLock : a.Icon;
          // PromptFlow: a checkbox entry (translation 12).
          const isCheck = a.checked !== undefined;
          return (
            // A Fragment, not a `display: contents` wrapper — the panel is
            // measured, and an extra box in the flow is one more thing that
            // can pick up a selector meant for a menu item.
            <Fragment key={a.key ?? a.label}>
              {a.separatorBefore && (
                // Ruled in `POPOVER_DIVIDER`, ink at 18%. `my-1` matches the
                // scroller's own `p-1` inset, so the gaps above and below it
                // are equal. `mx-[0.5rem]` (8px at 100%, rem so it scales
                // with the menu) insets it 8px further than the entries at
                // each end — Ryan's call.
                <div
                  aria-hidden
                  data-row-actions-divider
                  className="ram-divider"
                  style={{ backgroundColor: POPOVER_DIVIDER }}
                />
              )}
              <button
                type="button"
                // PromptFlow: a checkbox entry says so, and whether it is ticked (translation 12).
                role={isCheck ? "menuitemcheckbox" : "menuitem"}
                aria-checked={isCheck ? a.checked : undefined}
                // ⚠ `aria-disabled`, NOT the `disabled` attribute, and the
                // difference is the whole feature. Chrome suppresses the
                // native tooltip on a disabled form control — so a greyed
                // item with a `title` explaining WHY would be an item the
                // operator cannot hover to find out why, which is worse than
                // dropping it. This keeps the element hoverable and
                // focusable, announces the state to a screen reader, and the
                // click guard below is what makes it genuinely inert.
                aria-disabled={a.disabled || undefined}
                // ⚠ WHY it is inert, published. `aria-disabled` is set for
                // both kinds, so nothing in the DOM would tell a refusal from
                // an absent destination — and the only difference on screen
                // is an opacity. The design rule is that those two must
                // never read the same; this is how a check can hold it to
                // that.
                data-row-action-disabled={a.disabled ? (refused ? "refused" : "unavailable") : undefined}
                title={a.title}
                aria-label={a.title ? `${a.label} — ${a.title}` : undefined}
                // PromptFlow: the press never takes focus from the row editor (translation 4).
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  // stopPropagation here too, and NOT for the reason the DOM
                  // suggests. This menu is portaled to <body>, so it is
                  // outside the <tr> in the DOM — but React dispatches
                  // synthetic events through the REACT tree, where the portal
                  // is still a child of the row's cell. So a menu-item click
                  // bubbles into the row's onClick, and a row that navigates
                  // unmounts the page before the action's modal can paint.
                  e.stopPropagation();
                  // The teeth behind `aria-disabled` — it is an announcement,
                  // not an enforcement. Return BEFORE `hide()` so a
                  // misdirected click leaves the menu open with the reason
                  // still on screen, rather than dismissing it and looking
                  // like the action ran.
                  if (a.disabled) return;
                  // PromptFlow: a checkbox entry flips and the menu stays open (translation 12), as it
                  // does for an entry that acts on those checkboxes (16).
                  if (!isCheck && !a.keepOpen) hide();
                  a.onClick();
                }}
                // `p-2`, equal on all four sides, per the house padding rule:
                // the label is trimmed to its cap band, so the padding IS the
                // whole visible gap and an asymmetric `px-3 py-2` reads
                // squashed. The disabled look hangs off `aria-disabled`
                // rather than `:disabled`, since the attribute is
                // deliberately not set. The highlight is dropped too — a row
                // that lights up under the pointer reads as clickable.
                //
                // ⚠ THE TONE IS OVERRIDDEN BACK TO NEUTRAL WHEN REFUSED, and
                // it has to be a class rather than the `opacity-40` alone:
                // amber at 40% is a washed-out amber, not a grey.
                //
                // ⚠ THE INERT LOOK STAYS ON `aria-disabled:` VARIANTS, NOT ON
                // A BARE CLASS, and that is a specificity fact rather than a
                // style. `hover:bg-transparent` and `hover:bg-white/5` are the
                // same property at the same specificity, so which one wins is
                // decided by Tailwind's output ORDER, not by the order they
                // appear in this string — the `aria-disabled:` prefix adds an
                // attribute selector and settles it. Only the OPACITY differs
                // by kind: a refusal goes to 40%, an absent destination to
                // 60%, because in a menu of padlocks that entry has to read as
                // the one that is not about a grant.
                className={`ram-item ${refused ? "ram-tone-default" : TONE_CLASS[a.tone ?? "default"]} ${
                  refused ? "ram-refused" : "ram-unavailable"
                } ${HOVER_INSTANT_FADE_OUT}`}
              >
                {/* `aria-hidden` is stamped HERE, not asked of the call site
                    — see the `Icon` doc comment. */}
                {isCheck ? (
                  // PromptFlow: the checkbox's box, in the glyph's place (translation 12).
                  <span className={"ram-check" + (a.checked ? " ram-checked" : "")} aria-hidden>
                    <IconCheckmark />
                  </span>
                ) : (
                  Glyph && <Glyph className={ICON_CLASS} aria-hidden />
                )}
                {/* `min-w-0` so a long label truncates inside the panel
                    instead of pushing the flex row wider than the box that
                    clips it.
                    ⚠ `text-trim` HAS TO BE ON THIS SPAN: the item is a flex
                    container, so it has no line box of its own to trim, and
                    without it the label stands on its full 16px line-height
                    and the padding silently grows by ~3.7px on each side.
                    ⚠ `py-1 -my-1` IS CLIP HEADROOM, NOT PADDING. `truncate`
                    is `overflow: hidden`, and a text-trimmed box is exactly
                    the cap band, so the overflow region has no room for a
                    descender: the 'p' in "Duplicate" and the 'y' in
                    "Permanently" were being shaved off. The padding gives the
                    clip 4px of headroom and the negative margin takes the
                    layout back, so the box is unchanged and only the clipping
                    rectangle grows. (The SPARC Design System's
                    `text-trim-clip` with its cancelling margin is the same
                    idiom.) */}
                <span className="text-trim ram-label">{a.label}</span>
              </button>
            </Fragment>
          );
        })}
      </div>
    </div>
  );

  // PromptFlow: the host's scrim under the open panel — it takes the outside press, and its click
  // alone closes the menu (translation 15). Gone the moment the panel starts closing, so a press
  // after the close reaches what is under it.
  // One shape whether or not the scrim shows, so the panel is never remounted as it goes.
  return createPortal(
    <>
      {scrim && phase === "open" ? (
        <button
          ref={setScrimEl}
          type="button"
          className="ram-scrim"
          tabIndex={-1}
          aria-label={scrim.label}
          // Its press keeps the focus where it is, as the trigger's does.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            // Through the React tree the portal is the host's child: the click goes no further.
            e.stopPropagation();
            hide();
          }}
        />
      ) : null}
      {panel}
    </>,
    document.body,
  );
}

/** PromptFlow: keys that are only a modifier — pressed alone, they do not close the menu (nor
 *  cancel one still on its way, `state/menus.ts`). */
export const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "FnLock", "Hyper", "Super", "OS"]);

/** The Design System's kebab, composing the panel as it was written. PromptFlow does not
 *  use it (its host opens the panel; translation 2); it is kept so a Design System update
 *  diffs cleanly against this file. */
export function RowActionsMenu({
  actions,
  disabled,
}: {
  actions: RowAction[];
  disabled?: boolean;
}) {
  // THREE phases, not a boolean: the panel has an exit animation, so it must
  // outlive the dismissal that starts it.
  const { phase, show, hide } = usePopoverPhase();
  const btnRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);

  if (actions.length === 0) return null;

  const toggle = (e: ReactMouseEvent) => {
    // A table whose whole ROW is a navigate handler would otherwise also open the
    // row when the menu opens. The menu ITEMS need the same guard for a less
    // obvious reason — see the comment on their handler below.
    e.stopPropagation();
    if (phase === "open") hide();
    else {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) setAnchor({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      show();
    }
  };

  const open = phase === "open";

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label="Row actions"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={toggle}
        className="ram-kebab"
      >
        <IconEllipsis className="ram-icon" />
      </button>
      {anchor && (
        <RowActionsPanel anchor={anchor} align="right" actions={actions} phase={phase} hide={hide} ignore={btnRef.current} />
      )}
    </>
  );
}

// Glyph: SPARC CS src/icons/IconEllipsis.tsx — the vertical ellipsis (kebab), the
// per-row action-menu trigger. Filled dots in currentColor.
function IconEllipsis(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" {...props}>
      <circle cx="8" cy="3" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="8" cy="13" r="1.4" />
    </svg>
  );
}

// Glyph: SPARC CS src/icons/IconLock.tsx (converted from SPARC_DESIGN_SYSTEM/
// assets/Icons/Lock.svg) — a solid padlock, body plus shackle. It marks an entry
// the signed-in role may not use, replacing that entry's own glyph, so a locked
// menu reads as a list of locks. Sketch's #494949 fill became currentColor: the
// entry is already dimmed by `aria-disabled` opacity, and a baked grey would
// double the dimming on a light theme. The three nested artboard translates fold
// to the one residual offset that lands the ink inside the 19×22 box.
function IconLock(props: SVGProps<SVGSVGElement>) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 19 22" fill="currentColor" {...props}>
      <g transform="translate(0.176, 0)">
        {/* Body. */}
        <path d="M16.2239541,9.77089423 L2.22395409,9.77089423 C0.994780755,9.77089423 -0.00313924545,10.6142697 0,11.6508829 L0,19.8926934 C0,20.9293066 1,21.7708942 2.22918075,21.7708942 L16.0905141,21.7638664 C17.3196874,21.7638664 18.3176074,20.9231558 18.3144682,19.8856655 L18.3144682,11.642056 C18.3144682,10.6458557 17.3894474,9.83150239 16.2238474,9.77089423 L16.2239541,9.77089423 Z" />
        {/* Shackle. */}
        <path d="M4.19675409,8.77493423 C4.67488742,8.77493423 5.06238075,8.3874409 5.06134075,7.90930756 L5.06029915,6.4874409 C5.05925729,4.22909423 6.89571249,2.39170756 9.15309915,2.3906409 C11.4114458,2.3895993 13.2488325,4.22605423 13.2498992,6.4834409 L13.2509408,7.91157423 C13.2519826,8.38866756 13.6384341,8.7761609 14.1155274,8.7761609 L14.7759541,8.7761609 C15.2540874,8.7761609 15.6415808,8.38866756 15.6405428,7.91053423 L15.6394992,6.4824009 C15.6384576,2.9064009 12.7280325,-0.00186576858 9.15203249,0 C5.57603249,0.00208409809 2.66883249,2.91253423 2.66963232,6.48853423 L2.67067409,7.9114409 C2.67171595,8.38853423 3.05816742,8.77602756 3.53526075,8.77602756 L4.19675409,8.77493423 Z" />
      </g>
    </svg>
  );
}
