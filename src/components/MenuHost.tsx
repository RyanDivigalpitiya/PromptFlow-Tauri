import { useEffect, useLayoutEffect, useState } from "react";
import { caps, idiom, isPhantomPress } from "../lib/platform";
import { dbg } from "../state/controller";
import { closeMenus, closeMenusFor, openRowMenu, useMenus, type OpenMenu } from "../state/menus";
import { mirror } from "../state/mirror";
import { usePopoverPhase } from "./popover/PopoverTail";
import { RowActionsPanel } from "./popover/RowActionsMenu";

/** Whether a press or a context menu landed in something the user types into — where the
 * system's own edit menu belongs (decision Q6), never the row menu. */
function inEditable(t: Element | null): boolean {
  return !!t?.closest(".node-editor, textarea, input, [contenteditable]");
}

function editableFocused(): boolean {
  const a = document.activeElement;
  return a instanceof HTMLElement && (a.isContentEditable || a.tagName === "INPUT" || a.tagName === "TEXTAREA");
}

/** The window's ONE in-app menu (mobile plan 2.2): the ⋯ row menu or the Templates menu,
 * whichever `state/menus.ts` opened last, drawn as the SPARC Design System's Row Actions
 * Menu panel. Mounted once in App.tsx; on the Mac it is idle — its menus are native, it
 * renders nothing and installs no listener.
 *
 * With `caps.contextRowMenu` (mobile) it also owns the two-finger click, in two window
 * CAPTURE listeners:
 *  - `contextmenu` on a row (outside its live editor) opens that row's menu at the point,
 *    and is prevented so the system's own menu does not open over it; inside the live
 *    editor, or any text field, it is left alone — the system edit menu (decision Q6);
 *  - a right-button `mousedown` outside an editor is prevented, so the press keeps the caret
 *    where it was (RowEditor's own mousedown ignores any button but the first, so the
 *    press's default would blur the editor). So is iPadOS's fake press at (−1, −1) on
 *    <html> while something editable has focus (attack-p2-1 M1): it is nobody's press, and
 *    its default would blur the editor and prune an empty node. Both are MOUSEDOWN
 *    handlers — no pointer event is ever cancelled (CLAUDE.md, *Pointer gestures*, rule 2).
 *    Preventing the row's contextmenu means WebKit keeps tracking the chord: a left press
 *    under a held right then arrives with no pointerdown, only its compat mousedown — the
 *    panel closes on that too (RowActionsMenu, translation 10; M3).
 *
 * A row menu whose node is deleted — by a sync, an undo, another window — closes, open or
 * still on its way (M5): its items would close it and do nothing, which reads as if they ran.
 */
export function MenuHost() {
  const open = useMenus((s) => s.open);
  const { phase, show, hide } = usePopoverPhase();
  // What the panel draws: the open menu, kept through its closing animation.
  const [shown, setShown] = useState<OpenMenu | null>(null);

  useLayoutEffect(() => {
    if (open) {
      setShown(open);
      show();
    } else {
      hide();
    }
  }, [open, show, hide]);

  // M5: the node a row menu acts on is gone.
  useEffect(() => {
    if (caps.nativeMenus) return;
    return mirror.onDeleted((ids) => closeMenusFor(ids));
  }, []);

  useEffect(() => {
    if (!caps.contextRowMenu) return;
    const onContext = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t || inEditable(t)) return;
      const row = t.closest<HTMLElement>(".node-row[data-node-id]");
      const id = row?.dataset.nodeId;
      if (!id) return;
      e.preventDefault();
      if (idiom === "phone") return; // the iPhone has no row menu (Ryan, 2026-12-04)
      void openRowMenu(id, { x: e.clientX, y: e.clientY }).catch((err) => dbg(`row menu failed: ${String(err)}`));
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (e.button === 2) {
        if (!inEditable(t)) e.preventDefault();
        return;
      }
      if (isPhantomPress(e) && editableFocused()) e.preventDefault();
    };
    window.addEventListener("contextmenu", onContext, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("contextmenu", onContext, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, []);

  if (!shown || phase === "hidden") return null;
  return (
    <RowActionsPanel
      key={shown.id}
      anchor={shown.anchor}
      align={shown.align}
      actions={shown.actions}
      phase={phase}
      hide={closeMenus}
      ignore={shown.trigger}
      scale={shown.scale}
      focusFirst={shown.focusFirst}
    />
  );
}
