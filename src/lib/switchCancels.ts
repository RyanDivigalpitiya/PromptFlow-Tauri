import { onPhoneSheetsChange, onWidthClassChange } from "./platform";
import { abortLivePress } from "./pointerSession";
import { cancelLiveTouch } from "./touchPress";

/** The cancels at a phone page's layout switch (Phase 15, design-p15 D15.4). The iPhone Duo moves the
 * app between its displays, and turns its inner one, mid-gesture: a press that began on one layout must
 * not act on the other — the row menu or a glyph lift from a long-press whose timer outlived the
 * switch, a reorder or a pane-handle drop resolved against rows that moved, a grip release committing
 * a width measured against the old cap. So at every crossing of either line (the pane's 700, the
 * sheets' 600) and at any resize that moves the page's WIDTH by more than `SWITCH_CANCEL_PX`, the
 * touch arena's live press is cancelled (`cancelLiveTouch("resize")`: its long-press timer cleared, a
 * claim aborted) and the one live-press slot's session aborted (`abortLivePress`: a mouse's or a
 * finger's drag, which puts back what it drew and commits nothing). A height-only resize — the soft
 * keyboard, Picture in Picture — cancels nothing. In-app menus, the row menu and the sync popover
 * already close on any resize; open sheets restyle in place.
 *
 * Installed from App behind `caps.paneDrawer` — the phone idiom, where the layout can switch by width
 * (the iPad's own width switch is Phase 2's, unchanged: D15.10). */

/** A width change of more than this many CSS px is a layout switch for the cancels. */
export const SWITCH_CANCEL_PX = 4;

/** Pure: whether a resize from width `prev` to `next` cancels the live presses. */
export function resizeCancels(prev: number, next: number): boolean {
  return Math.abs(next - prev) > SWITCH_CANCEL_PX;
}

/** Cancel the touch arena's live press and abort the live-press slot's session. */
export function cancelLivePresses(): void {
  cancelLiveTouch("resize");
  abortLivePress();
}

/** Install the cancels: a window `resize` listener (passive, recording nothing else) and a subscription
 * to each line. Returns the remover. */
export function installSwitchCancels(): () => void {
  let width = window.innerWidth;
  const onResize = () => {
    const next = window.innerWidth;
    const cancels = resizeCancels(width, next);
    width = next;
    if (cancels) cancelLivePresses();
  };
  window.addEventListener("resize", onResize, { passive: true });
  const offPane = onWidthClassChange(() => cancelLivePresses());
  const offSheets = onPhoneSheetsChange(() => cancelLivePresses());
  return () => {
    window.removeEventListener("resize", onResize);
    offPane();
    offSheets();
  };
}
