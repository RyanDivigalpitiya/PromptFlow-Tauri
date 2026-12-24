import type { MenuAnchor, RowAction } from "../components/popover/RowActionsMenu";
import { POPOVER_RADIUS, TAIL_REACH } from "../components/popover/PopoverTail";
import type { MenuEntry, TrackerRole } from "./types";

/** The in-app menus' pure half (mobile plan 2.2) — no state, no DOM, so vitest loads it
 * in node (attack-p2-0 N2). `state/menus.ts` opens the menus; this turns the store's
 * model into what the SPARC Design System's Row Actions Menu draws. */

/** `entries` (`menus::row_menu` / `templates_menu`) as the menu's rows.
 *
 * An item becomes an action: its label RAW, its tone (`warning` stays amber), its React key
 * the ACTION (two templates may share a name), and its click `run(action)` — called
 * synchronously inside the click, which is what keeps a copy inside the tap's user
 * activation on iOS. A group contributes its items as a RUN set off by dividers, its
 * caption dropped (decision Q2: a submenu on the Mac, a divider-led run in-app). A
 * separator becomes the next row's `separatorBefore`; consecutive ones collapse into one,
 * and none leads or trails the menu. `icons`, by action, gives every entry its leading glyph (the Kind
 * picker's; a menu has all of them or none, `RowAction.Icon`). */
export function toActions(entries: MenuEntry[], run: (action: string) => void, icons?: Readonly<Record<string, RowAction["Icon"]>>): RowAction[] {
  const out: RowAction[] = [];
  let divider = false;
  const walk = (list: MenuEntry[]) => {
    for (const e of list) {
      if (e.kind === "separator") {
        divider = true;
      } else if (e.kind === "group") {
        divider = true;
        walk(e.items);
        divider = true;
      } else {
        const action = e.action;
        out.push({
          key: action,
          label: e.label,
          tone: e.tone === "warning" ? "warning" : "default",
          separatorBefore: divider && out.length > 0,
          onClick: () => run(action),
          ...(icons ? { Icon: icons[action] } : null),
        });
        divider = false;
      }
    }
  };
  walk(entries);
  return out;
}

/** How far in from the panel's left edge its tail sits when the panel is at its widest
 * clamp — the corner radius plus the bump's reach (`placePopover`'s `tailInset`). */
export const TAIL_INSET = POPOVER_RADIUS + TAIL_REACH;

/** A POINT (a two-finger click) as the anchor a left-aligned menu opens from: a zero-width
 * rect TAIL_INSET left of it, so the panel's tail — clamped to TAIL_INSET from the panel's
 * left edge — lands exactly on the point, and the panel opens to its right like a context
 * menu. */
export function pointAnchor(x: number, y: number): MenuAnchor {
  return { left: x - TAIL_INSET, right: x - TAIL_INSET, top: y, bottom: y };
}

/** The ⋯ menu's Project Tracker entries (the Project Tracker plan's D7, `menus::TrackerEntry`):
 * each item's action and the flag `performRowMenuAction` asks `set_tracker_role` for when it is
 * chosen — null clears the flag. The menu chose the entry by the node's state at its OPEN, so the
 * page performs exactly what the label said, never a toggle of whatever the node is by the click
 * (the Pin / Unpin precedent). `menus_fixture.json`'s `trackerItems` carries the same roles, which
 * cargo pins to `TrackerEntry::role` and `menuModel.test.ts` to this table. */
export const TRACKER_MENU_ROLES: Readonly<Record<string, TrackerRole | null>> = Object.freeze({
  "make-project": "project",
  "remove-project": null,
  "make-stage": "stage",
  "remove-stage": null,
  "remove-phase": "notPhase",
  "make-phase": null,
});

/** The two entries a DIVIDER's ⋯ menu can offer (`menus::tracker_entry`): the removal of a project
 * or stage flag that counts on it (D3 — a ⌘4 keeps the flag). A divider is never made anything from
 * the menu and is never a phase, so `performRowMenuAction` asks nothing for any other entry on one. */
export const DIVIDER_TRACKER_ACTIONS: ReadonlySet<string> = new Set(["remove-project", "remove-stage"]);

/** The flag a row-menu action asks for (`TRACKER_MENU_ROLES`), or `undefined` when the action is
 * not a Project Tracker entry. */
export function trackerMenuRole(action: string): TrackerRole | null | undefined {
  return Object.prototype.hasOwnProperty.call(TRACKER_MENU_ROLES, action) ? TRACKER_MENU_ROLES[action] : undefined;
}

/** The keyboard toolbar's Kind picker (Phase 12.1, design-p12 §4.3): Bullet, Checkbox, Prompt,
 * Divider, each the ⌘1–⌘4 key it stands for (`TOOLBAR_KEYS`), dispatched at the row's editor so
 * RowEditor's own `setKindGuarded` runs (⌘4 moves the caret to the row below, else above: a divider has
 * no editor). A PAGE-built model — which Phase 2 decided against for a menu with a Mac twin (attack-p2-1 m7);
 * this one has no NSMenu twin, so there is no second copy of `menus.rs` to drift. vitest pins it. */
export const KIND_PICKER = Object.freeze([
  { action: "kind-bulletPoint", label: "Bullet", key: "bullet" },
  { action: "kind-checkbox", label: "Checkbox", key: "checkbox" },
  { action: "kind-promptDraft", label: "Prompt", key: "prompt" },
  { action: "kind-line", label: "Divider", key: "divider" },
] as const);

/** `KIND_PICKER` as the in-app menu's entries (every item in the default tone). */
export function kindPickerEntries(): MenuEntry[] {
  return KIND_PICKER.map((k) => ({ kind: "item", action: k.action, label: k.label, tone: "default" }));
}
