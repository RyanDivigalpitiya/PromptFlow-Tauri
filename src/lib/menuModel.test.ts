import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KIND_ICONS } from "../components/stripGlyphs";
import { DIVIDER_TRACKER_ACTIONS, KIND_PICKER, kindPickerEntries, pointAnchor, TAIL_INSET, toActions, TRACKER_MENU_ROLES, trackerMenuRole } from "./menuModel";
import type { MenuEntry } from "./types";

/** The literal `menus_match_the_qa_fixture` (cargo) pins to `menus::row_menu` and
 * `templates_menu` — so these cases are the store's own answers. */
const FIXTURE = JSON.parse(
  readFileSync(join(__dirname, "../../src-tauri/src/menus_fixture.json"), "utf8"),
) as {
  rowMenu: { kind: string; hasChildren: boolean; templates: { id: string }[]; entries: MenuEntry[] }[];
  templatesMenu: { templates: { id: string }[]; entries: MenuEntry[] }[];
  trackerItems: Record<string, { role: string | null; entry: MenuEntry }>;
};
const rowCase = (kind: string, hasChildren: boolean, templates: number) =>
  FIXTURE.rowMenu.find((c) => c.kind === kind && c.hasChildren === hasChildren && c.templates.length === templates)!
    .entries;

/** The rows as a reader sees them: a divider as "—", then each label. */
const read = (entries: MenuEntry[]) =>
  toActions(entries, () => {}).flatMap((a) => (a.separatorBefore ? ["—", a.label] : [a.label]));

describe("the in-app menu's rows (toActions)", () => {
  it("a bullet: Zoom In, Copy, Select (touch multi-select, Phase 12.3), Pin to Focus and Add Note (Phase 13, the fixture's unpinned, note-less node), then Delete set off and amber", () => {
    const rows = toActions(rowCase("bulletPoint", false, 0), () => {});
    expect(read(rowCase("bulletPoint", false, 0))).toEqual(["Zoom In", "Copy", "Select", "Pin to Focus", "Add Note", "—", "Delete"]);
    expect(rows.map((r) => r.tone)).toEqual(["default", "default", "default", "default", "default", "warning"]);
  });

  it("a prompt with children and two templates: the templates are a divider-led run, no caption, raw names", () => {
    expect(read(rowCase("promptDraft", true, 2))).toEqual([
      "Zoom In",
      "Copy Markdown",
      "Copy Raw",
      "Copy Subtree",
      "Select",
      "Pin to Focus",
      "Add Note",
      "—",
      "New Feature: Discuss & Plan",
      "Other",
      "—",
      "Delete",
    ]);
  });

  it("a line: Select, then Delete set off — no Pin to Focus and no Add Note (a divider has neither, as on the Mac)", () => {
    expect(read(rowCase("line", true, 2))).toEqual(["Select", "—", "Delete"]);
  });

  it("every in-app row case but a line offers Pin to Focus then Add Note directly after Select, once each; a line neither (Phase 13, D13.13)", () => {
    for (const c of FIXTURE.rowMenu) {
      const actions = c.entries.map((e) => (e.kind === "item" ? e.action : e.kind));
      const at = actions.indexOf("select");
      const label = `${c.kind} children=${c.hasChildren} templates=${c.templates.length}`;
      if (c.kind === "line") {
        expect(actions.filter((a) => a === "pin" || a === "unpin" || a === "note"), label).toEqual([]);
        continue;
      }
      expect(actions.slice(at + 1, at + 3), label).toEqual(["pin", "note"]);
      expect(actions.filter((a) => a === "pin" || a === "unpin" || a === "note"), label).toEqual(["pin", "note"]);
      const labels = c.entries.flatMap((e) => (e.kind === "item" ? [e.label] : []));
      expect(labels.slice(at + 1, at + 3), label).toEqual(["Pin to Focus", "Add Note"]);
    }
  });

  it("every in-app row case offers Select ONCE, directly after its last copy item (first for a divider), Zoom In still first where it exists (design-p12 §6.1)", () => {
    expect(FIXTURE.rowMenu.length).toBeGreaterThan(20);
    for (const c of FIXTURE.rowMenu) {
      const actions = c.entries.map((e) => (e.kind === "item" ? e.action : e.kind));
      const at = actions.indexOf("select");
      const lastCopy = actions.reduce((n, a, i) => (a.startsWith("copy") ? i : n), -1);
      const label = `${c.kind} children=${c.hasChildren} templates=${c.templates.length}`;
      expect(actions.filter((a) => a === "select"), label).toHaveLength(1);
      expect(at, label).toBe(c.kind === "line" ? 0 : lastCopy + 1);
      if (c.kind !== "line") expect(actions[0], label).toBe("zoom");
    }
  });

  it("the Templates menu: the templates, then New Template… set off; New Template… alone when there are none", () => {
    const two = FIXTURE.templatesMenu.find((c) => c.templates.length === 2)!.entries;
    const none = FIXTURE.templatesMenu.find((c) => c.templates.length === 0)!.entries;
    expect(read(two)).toEqual(["New Feature: Discuss & Plan", "Other", "—", "New Template…"]);
    expect(read(none)).toEqual(["New Template…"]);
  });

  it("keys are the actions, not the labels — two templates may share a name", () => {
    const entries: MenuEntry[] = [
      { kind: "group", label: "Prompt Templates", items: [
        { kind: "item", action: "tpl-a", label: "Same", tone: "default" },
        { kind: "item", action: "tpl-b", label: "Same", tone: "default" },
      ] },
    ];
    expect(toActions(entries, () => {}).map((a) => a.key)).toEqual(["tpl-a", "tpl-b"]);
  });

  it("a click runs its own action, synchronously", () => {
    const ran: string[] = [];
    const rows = toActions(rowCase("promptDraft", false, 1), (a) => ran.push(a));
    rows.find((r) => r.label === "New Feature: Discuss & Plan")!.onClick();
    rows.find((r) => r.label === "Delete")!.onClick();
    expect(ran).toEqual(["tpl-New-Feature-Discuss-Plan", "delete"]);
  });

  it("separators collapse, none leads, none trails, and a group is set off on both sides", () => {
    const item = (action: string): MenuEntry => ({ kind: "item", action, label: action, tone: "default" });
    const entries: MenuEntry[] = [
      { kind: "separator" },
      item("a"),
      { kind: "separator" },
      { kind: "separator" },
      item("b"),
      { kind: "group", label: "G", items: [item("c"), { kind: "separator" }, item("d")] },
      item("e"),
      { kind: "separator" },
    ];
    expect(read(entries)).toEqual(["a", "—", "b", "—", "c", "—", "d", "—", "e"]);
  });
});

/** The Project Tracker entries (the Project Tracker plan's D7). The page's half: which flag each
 * action asks `set_tracker_role` for, and the rows an in-app menu shows with one — the store's half
 * (which node gets which entry, the Mac's and the iPad's menus agreeing, the iPhone getting none) is
 * cargo's `menus::tests`. */
describe("the ⋯ menu's Project Tracker entries", () => {
  it("each action asks for the flag the fixture's trackerItems names — the roles cargo pins to TrackerEntry::role, so the two suites meet here", () => {
    expect(Object.keys(FIXTURE.trackerItems).sort()).toEqual(Object.keys(TRACKER_MENU_ROLES).sort());
    for (const [action, item] of Object.entries(FIXTURE.trackerItems)) {
      expect(TRACKER_MENU_ROLES[action], action).toBe(item.role);
      expect(item.entry, action).toEqual({ kind: "item", action, label: item.entry.kind === "item" ? item.entry.label : "", tone: "default" });
    }
    expect(Object.isFrozen(TRACKER_MENU_ROLES)).toBe(true);
  });

  it("says what it will do: Make Project and Make Stage set their flag, Remove Phase sets notPhase, and Remove Project, Remove Stage and Make Phase clear the flag", () => {
    expect(Object.entries(TRACKER_MENU_ROLES)).toEqual([
      ["make-project", "project"],
      ["remove-project", null],
      ["make-stage", "stage"],
      ["remove-stage", null],
      ["remove-phase", "notPhase"],
      ["make-phase", null],
    ]);
    const labels = Object.fromEntries(Object.entries(FIXTURE.trackerItems).map(([a, i]) => [a, i.entry.kind === "item" ? i.entry.label : ""]));
    expect(labels).toEqual({
      "make-project": "Make Project",
      "remove-project": "Remove Project",
      "make-stage": "Make Stage",
      "remove-stage": "Remove Stage",
      "remove-phase": "Remove Phase",
      "make-phase": "Make Phase",
    });
  });

  it("trackerMenuRole answers only its own six actions — undefined for every other action, an Object.prototype name included", () => {
    for (const [action, role] of Object.entries(TRACKER_MENU_ROLES)) expect(trackerMenuRole(action)).toBe(role);
    for (const other of ["zoom", "copy", "select", "pin", "unpin", "note", "delete", "tpl-make-project", "make-projects", "", "toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(trackerMenuRole(other), other).toBeUndefined();
    }
  });

  it("the in-app ⋯ asks row_menu_spec with the page's caps.projectTracker — the store cannot tell the iPad (entries) from the iPhone (none, D20) — and api.rowMenuSpec sends it as `tracker` (read from the source: no unit runs the in-app open against the stub)", () => {
    const menus = readFileSync(join(__dirname, "../state/menus.ts"), "utf8");
    const api = readFileSync(join(__dirname, "api.ts"), "utf8");
    expect(menus.match(/api\.rowMenuSpec\(/g)).toHaveLength(1);
    expect(menus).toContain("api.rowMenuSpec(nodeId, caps.projectTracker)");
    expect(api).toContain('rowMenuSpec: (node: string, tracker: boolean) => invoke<MenuEntry[]>("row_menu_spec", { node, tracker })');
  });

  it("every tracker action is colon-free, so the Mac's item id pf-row:<action>:<window>:<node> parses back to it", () => {
    for (const action of Object.keys(TRACKER_MENU_ROLES)) {
      expect(action).not.toContain(":");
      expect(`pf-row:${action}:w3:0b7e2a8c-1f0e-4f43-9a51-3f8e0c2d9b11`.split(":")[1]).toBe(action);
    }
  });

  it("an iPad's root reads Zoom In, Copy, Select, Pin to Focus, Add Note, Make Project, then Delete set off; a phase that is a prompt with two templates reads Remove Phase before the templates' run — the entry inserted as qa's stub inserts it (before the first group or separator), the rule cargo pins against the model", () => {
    const withEntry = (entries: MenuEntry[], action: string) => {
      const at = entries.findIndex((e) => e.kind === "group" || e.kind === "separator");
      return [...entries.slice(0, at), FIXTURE.trackerItems[action].entry, ...entries.slice(at)];
    };
    expect(read(withEntry(rowCase("bulletPoint", false, 0), "make-project"))).toEqual(["Zoom In", "Copy", "Select", "Pin to Focus", "Add Note", "Make Project", "—", "Delete"]);
    expect(read(withEntry(rowCase("promptDraft", true, 2), "remove-phase"))).toEqual([
      "Zoom In",
      "Copy Markdown",
      "Copy Raw",
      "Copy Subtree",
      "Select",
      "Pin to Focus",
      "Add Note",
      "Remove Phase",
      "—",
      "New Feature: Discuss & Plan",
      "Other",
      "—",
      "Delete",
    ]);
    const ran: string[] = [];
    const rows = toActions(withEntry(rowCase("checkbox", true, 1), "make-stage"), (a) => ran.push(a));
    const row = rows.find((r) => r.label === "Make Stage")!;
    expect([row.tone, row.separatorBefore]).toEqual(["default", false]);
    row.onClick();
    expect(ran).toEqual(["make-stage"]);
    // A divider that counts as a stage (Phase 2 review): Select, Remove Stage, then Delete set off.
    expect(read(withEntry(rowCase("line", false, 0), "remove-stage"))).toEqual(["Select", "Remove Stage", "—", "Delete"]);
  });

  it("a divider's entries are the two removals, each clearing its flag — the only ones performRowMenuAction asks on a divider (Phase 2 review)", () => {
    expect([...DIVIDER_TRACKER_ACTIONS].sort()).toEqual(["remove-project", "remove-stage"]);
    for (const action of DIVIDER_TRACKER_ACTIONS) expect(trackerMenuRole(action), action).toBeNull();
  });
});

describe("a point as a menu's anchor", () => {
  it("puts the left-aligned panel's clamped tail exactly on the point", () => {
    const a = pointAnchor(300, 120);
    expect(a).toEqual({ left: 300 - TAIL_INSET, right: 300 - TAIL_INSET, top: 120, bottom: 120 });
    // placePopover: left = rect.left; the tail is clamped to TAIL_INSET from it.
    expect(a.left + TAIL_INSET).toBe(300);
  });
});

describe("the keyboard toolbar's Kind picker (Phase 12.1, a page-built model)", () => {
  it("is Bullet, Checkbox, Prompt, Divider — each item's action and the toolbar key it dispatches", () => {
    expect(KIND_PICKER.map((k) => [k.action, k.label, k.key])).toEqual([
      ["kind-bulletPoint", "Bullet", "bullet"],
      ["kind-checkbox", "Checkbox", "checkbox"],
      ["kind-promptDraft", "Prompt", "prompt"],
      ["kind-line", "Divider", "divider"],
    ]);
    expect(Object.isFrozen(KIND_PICKER)).toBe(true);
  });
  it("draws as four rows in the default tone, no divider", () => {
    const run: string[] = [];
    const rows = toActions(kindPickerEntries(), (a) => run.push(a));
    expect(read(kindPickerEntries())).toEqual(["Bullet", "Checkbox", "Prompt", "Divider"]);
    expect(rows.map((r) => r.tone)).toEqual(["default", "default", "default", "default"]);
    rows[3].onClick();
    expect(run).toEqual(["kind-line"]);
  });
  it("every entry has its kind's glyph (Ryan, 2026-12-23), and a menu given none has none", () => {
    expect(Object.keys(KIND_ICONS).sort()).toEqual(KIND_PICKER.map((k) => k.action).sort());
    expect(toActions(kindPickerEntries(), () => {}, KIND_ICONS).map((r) => r.Icon)).toEqual(KIND_PICKER.map((k) => KIND_ICONS[k.action]));
    expect(toActions(kindPickerEntries(), () => {}).some((r) => "Icon" in r)).toBe(false);
  });
});
