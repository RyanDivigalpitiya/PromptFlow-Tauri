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
