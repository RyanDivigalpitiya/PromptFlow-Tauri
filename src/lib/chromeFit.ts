/** The chrome's scale, capped by the room the window gives it (M0). The ask and the in-app
 * menus are sized in em off a scale that rides ⌘+/⌘− up to 2.2 (attack-p2-0 M2); nothing
 * capped that scale by the WINDOW, so in a narrow one (Slide Over, an iPhone) a large font
 * pushed the ask's Cancel and ✕ out of the dialog and the ⋯ menu past the screen's edge.
 * Each surface states how many of its ems it needs across, and its scale never exceeds what
 * the window can hold — the font a user asked for wherever there is room, the largest that
 * fits where there is not. Pure. */

/** `scale`, capped so `emNeeded` ems of it (16px each at scale 1) fit across `width` px. A
 * width or a need that is not a positive number caps nothing. */
export function fitScale(scale: number, width: number, emNeeded: number): number {
  if (!(width > 0) || !(emNeeded > 0)) return scale;
  return Math.min(scale, width / (emNeeded * 16));
}

/** The ask (AskHost): Cancel and the hold side by side (12.97em: Cancel 4.77, the gap 0.5,
 * the hold at its widest label 7.7 — measured in WebKit), inside the body's 1.25em each side
 * and the scrim's 1em each side. So its answers never wrap apart at the cap, and the title's
 * longest word ("TEMPLATE") stays whole beside the ✕. */
export const ASK_FIT_EM = 17.5;

/** An in-app menu panel (RowActionsMenu's 208px at scale 1 is 13em), between the 8px edges
 * placement keeps from either side of the window. */
export const MENU_FIT_EM = 13;
export const MENU_EDGE_PX = 8;

/** The ask's scale in a window `width` px wide. */
export function askScale(scale: number, width: number): number {
  return fitScale(scale, width, ASK_FIT_EM);
}

/** An in-app menu's scale in a window `width` px wide: its panel never wider than the window
 * less both edges. */
export function menuScale(scale: number, width: number): number {
  return fitScale(scale, width - 2 * MENU_EDGE_PX, MENU_FIT_EM);
}

/** The TopBar's fixed px and per-button ems — styles.css `.bar-btn`'s width, the gap inside
 * `.topbar-left` / `.topbar-right`, `.topbar`'s gap between its three parts, and the strip's right
 * inset (the desktop's and the mobile strip's alike). Keep in step: chromeFit.test.ts reads each one
 * back out of styles.css. */
export const TOPBAR_BTN_EM = 1.625;
export const TOPBAR_BTN_GAP_PX = 4;
export const TOPBAR_GROUP_GAP_PX = 8;
export const TOPBAR_PAD_RIGHT_PX = 14;

/** The TopBar's scale, capped so `buttons` bar buttons (both groups), their gaps and the strip's
 * insets fit across `width` (Phase 13, D13.2). The title (`flex: 1; min-width: 0`) gives way first,
 * so nothing is reserved for it: at the default font the cap never binds on any phone, and where it
 * binds the drilled title is the first thing to go. `padLeft` is the strip's left inset —
 * `max(14px, --pf-wc-left)` on mobile. */
export function topbarFitScale(scale: number, width: number, buttons: number, padLeft: number): number {
  const fixed = padLeft + TOPBAR_PAD_RIGHT_PX + 2 * TOPBAR_GROUP_GAP_PX + TOPBAR_BTN_GAP_PX * Math.max(0, buttons - 2);
  return fitScale(scale, width - fixed, buttons * TOPBAR_BTN_EM);
}

/** Phase 12's width rule for the TopBar's Undo / Redo, decided in JS so the fit's count and the
 * visibility read ONE width (D13.3): shown from 420 CSS px, or at any width where `everyWidth` (the
 * phone, whose TopBar pair is its only visible undo while nothing is being edited). */
export const UNDO_MIN_WIDTH = 420;
export function undoInTopbar(width: number, everyWidth: boolean): boolean {
  return everyWidth || width >= UNDO_MIN_WIDTH;
}

/** The sync popover (300px at scale 1 = 18.75em), never wider than the window less the placement's
 * 8px a side (D13.4). */
export const SYNC_POPOVER_FIT_EM = 18.75;
export function syncPopoverScale(scale: number, width: number): number {
  return fitScale(scale, width - 2 * MENU_EDGE_PX, SYNC_POPOVER_FIT_EM);
}

/** The template sheet's actions row on a phone page below the sheet line (Phase 15, D15.2: where the
 * sheet fills the page; TemplateEditor asks `usePhoneFullSheets`) — Edit's Delete…, Cancel, Save, two gaps and the
 * sheet's padding on both sides, with the hint out of the flow: 15.69em of the sheet's 13px font,
 * measured in WebKit 26.5 — in 16px ems at scale 1 (D13.21). */
export const TPL_ACTIONS_FIT_EM = 12.75;
export function tplSheetScale(ss: number, width: number): number {
  return fitScale(ss, width, TPL_ACTIONS_FIT_EM);
}
