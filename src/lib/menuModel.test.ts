import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KIND_PICKER, kindPickerEntries, pointAnchor, TAIL_INSET, toActions } from "./menuModel";
import type { MenuEntry } from "./types";

/** The literal `menus_match_the_qa_fixture` (cargo) pins to `menus::row_menu` and
 * `templates_menu` — so these cases are the store's own answers. */
const FIXTURE = JSON.parse(
  readFileSync(join(__dirname, "../../src-tauri/src/menus_fixture.json"), "utf8"),
) as {
  rowMenu: { kind: string; hasChildren: boolean; templates: { id: string }[]; entries: MenuEntry[] }[];
  templatesMenu: { templates: { id: string }[]; entries: MenuEntry[] }[];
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
});
