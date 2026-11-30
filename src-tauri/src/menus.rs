//! The ⋯ row menu's and the TopBar Templates menu's CONTENTS — pure and platform-neutral
//! (mobile plan 2.2, D2.4). One model feeds both renderers: the desktop's NSMenus
//! (`platform::desktop::nsmenu_plan` → `render_nsmenu`, popped by `popup_row_menu` /
//! `popup_templates_menu`) and the in-app menus on mobile, which read the same list over
//! `row_menu_spec` / `templates_menu_spec`.
//!
//! Everything a menu shows is decided HERE, Delete and every separator included — not in a
//! renderer — so the two can never disagree about what a menu holds. Labels carry RAW
//! names: only the NSMenu renderer doubles `&` (muda eats a lone one as a mnemonic marker),
//! and an in-app menu shows "Discuss & Plan" as written.
//!
//! Every action is colon-free: the desktop's item ids embed it (`pf-row:<action>:<window>:
//! <node>`, parsed with `splitn(4, ':')`), and a colon would shift the window label so the
//! selection silently reached no window. Template ids are colon-free by construction (see
//! `templates::Template`).
//!
//! `menus_fixture.json` is the literal `scripts/qa.mjs` serves for these lists, and
//! `menus_match_the_qa_fixture` pins it to this module: the two suites meet there.

use crate::model::NodeKind;
use crate::templates::Template;

/// One entry of a menu. Serialized for the in-app menus as `{"kind": "item" | "group" |
/// "separator", …}` (`src/lib/types.ts`'s `MenuEntry`).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MenuEntry {
    Item { action: String, label: String, tone: Tone },
    /// A submenu on the desktop; in-app, a divider-led run with no caption (decision Q2).
    Group { label: String, items: Vec<MenuEntry> },
    Separator,
}

/// How an item reads. `Warning` (amber) is a destructive step that ⌘Z undoes — the row
/// menu's Delete.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Tone {
    Default,
    Warning,
}

fn item(action: impl Into<String>, label: impl Into<String>) -> MenuEntry {
    MenuEntry::Item { action: action.into(), label: label.into(), tone: Tone::Default }
}

/// The ⋯ menu for a node of `kind`: "Zoom In" unless it is a line; its copy actions (a
/// prompt's Markdown / Raw, and Subtree when it has children; nothing for a line; "Copy"
/// otherwise); with `select`, "Select" (mobile's touch multi-select, Phase 12.3 — after the
/// copies, so the first item stays Zoom In); then, on every kind but a line, the touch routes to
/// the Mac's ⌘⇧F and ⌘⇧N (Phase 13, D13.13): `pinned` `Some(false)` → "Pin to Focus", `Some(true)`
/// → "Unpin from Focus", and `note_empty` `Some(true)` → "Add Note"; on a prompt, "Prompt
/// Templates" when there are any; then a separator, if anything is above, and Delete, last and
/// warning-toned.
///
/// `select`, `pinned` and `note_empty` are the in-app menu's (`commands::row_menu_spec`, mobile,
/// through `row_menu_for`) and never the Mac's NSMenu (`popup_row_menu`: false, None, None), whose
/// menu is unchanged. The pin and note items are MOBILE-ONLY because the Mac has its keys for them
/// on the row (`RowEditor`'s ⌘⇧F and ⌘⇧N) and a touch-only iPhone or an iPad off its folio has
/// none: no key, no toolbar button, and a node with no note renders no note to tap. A line has
/// neither, as on the Mac (a divider has no editor, and `toggleHighlight` returns on one).
pub fn row_menu(
    kind: NodeKind,
    has_children: bool,
    templates: &[Template],
    select: bool,
    pinned: Option<bool>,
    note_empty: Option<bool>,
) -> Vec<MenuEntry> {
    let mut out = Vec::new();
    if kind != NodeKind::Line {
        out.push(item("zoom", "Zoom In"));
    }
    match kind {
        NodeKind::PromptDraft => {
            out.push(item("copy-md", "Copy Markdown"));
            out.push(item("copy-raw", "Copy Raw"));
            if has_children {
                out.push(item("copy-subtree", "Copy Subtree"));
            }
        }
        NodeKind::Line => {}
        _ => out.push(item("copy", "Copy")),
    }
    if select {
        out.push(item("select", "Select"));
    }
    // The touch routes (Phase 13, D13.13), right after Select: each says what it will DO, read from
    // the node's state at the menu's open (`row_menu_for`), and the page performs exactly that —
    // `set_highlighted(node, true)` for Pin, `false` for Unpin — never a toggle of whatever the
    // state has become by the tap.
    if kind != NodeKind::Line {
        match pinned {
            Some(false) => out.push(item("pin", "Pin to Focus")),
            Some(true) => out.push(item("unpin", "Unpin from Focus")),
            None => {}
        }
        if note_empty == Some(true) {
            out.push(item("note", "Add Note"));
        }
    }
    // Prompts only: a template fills the prompt's panel, and the other kinds have no panel.
    // A template on a bullet would silently convert the node, which is not what an item
    // called "New Feature: Plan" says it does. No templates ⇒ no group at all, rather than
    // an empty one to click into.
    if kind == NodeKind::PromptDraft && !templates.is_empty() {
        out.push(MenuEntry::Group {
            label: "Prompt Templates".into(),
            items: templates
                .iter()
                .map(|t| item(crate::templates::menu_action(&t.id), t.name.clone()))
                .collect(),
        });
    }
    if !out.is_empty() {
        out.push(MenuEntry::Separator);
    }
    out.push(MenuEntry::Item { action: "delete".into(), label: "Delete".into(), tone: Tone::Warning });
    out
}

/// The in-app ⋯ menu for `node` as the store holds it now — the ONE place its state is read
/// (Phase 13, D13.13): the kind, whether it has children, whether it is pinned and whether its note
/// is empty, and the templates. `None` when the node does not exist. `commands::row_menu_spec`
/// (mobile) is its only caller; the Mac's `popup_row_menu` calls `row_menu` with `false, None,
/// None`.
pub fn row_menu_for(store: &crate::store::Store, node: uuid::Uuid) -> Option<Vec<MenuEntry>> {
    let rec = store.get(node)?;
    let has_children = !store.ordered_children(node).is_empty();
    Some(row_menu(rec.kind, has_children, &store.templates(), true, Some(rec.is_highlighted), Some(rec.note.is_empty())))
}

/// The TopBar Templates menu: every template (choosing one opens it in the editor), then —
/// set off from the list it adds to — "New Template…". An empty table still offers a way
/// to make one.
pub fn templates_menu(templates: &[Template]) -> Vec<MenuEntry> {
    let mut out: Vec<MenuEntry> =
        templates.iter().map(|t| item(format!("edit-{}", t.id), t.name.clone())).collect();
    if !out.is_empty() {
        out.push(MenuEntry::Separator);
    }
    out.push(item("new", "New Template…"));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tpl(id: &str, name: &str) -> Template {
        Template { id: id.into(), name: name.into(), body: "x".into(), updated_at: 7 }
    }

    const KINDS: [NodeKind; 4] = [NodeKind::BulletPoint, NodeKind::Checkbox, NodeKind::PromptDraft, NodeKind::Line];

    /// Every action, a group's included.
    fn actions(entries: &[MenuEntry]) -> Vec<String> {
        let mut out = Vec::new();
        for e in entries {
            match e {
                MenuEntry::Item { action, .. } => out.push(action.clone()),
                MenuEntry::Group { items, .. } => out.extend(actions(items)),
                MenuEntry::Separator => {}
            }
        }
        out
    }

    fn group(entries: &[MenuEntry]) -> Option<&Vec<MenuEntry>> {
        entries.iter().find_map(|e| match e {
            MenuEntry::Group { items, .. } => Some(items),
            _ => None,
        })
    }

    #[test]
    fn only_a_prompt_gets_the_templates_group() {
        let list = vec![tpl("New-Feature-Plan", "New Feature: Plan")];
        assert_eq!(
            group(&row_menu(NodeKind::PromptDraft, false, &list, false, None, None)),
            Some(&vec![item("tpl-New-Feature-Plan", "New Feature: Plan")])
        );
        for kind in [NodeKind::BulletPoint, NodeKind::Checkbox, NodeKind::Line] {
            assert_eq!(group(&row_menu(kind, false, &list, false, None, None)), None, "{kind:?} must not offer templates");
        }
    }

    /// No templates ⇒ no group at all, rather than an empty one to click into.
    #[test]
    fn an_empty_table_produces_no_group() {
        assert_eq!(group(&row_menu(NodeKind::PromptDraft, false, &[], false, None, None)), None);
    }

    /// The per-kind map the row-interaction spec records, unchanged by the model.
    #[test]
    fn the_existing_per_kind_items_are_untouched() {
        let acts = |k, c| actions(&row_menu(k, c, &[], false, None, None));
        assert_eq!(acts(NodeKind::Line, false), ["delete"]);
        assert_eq!(acts(NodeKind::BulletPoint, false), ["zoom", "copy", "delete"]);
        assert_eq!(acts(NodeKind::Checkbox, true), ["zoom", "copy", "delete"]);
        assert_eq!(acts(NodeKind::PromptDraft, false), ["zoom", "copy-md", "copy-raw", "delete"]);
        assert_eq!(acts(NodeKind::PromptDraft, true), ["zoom", "copy-md", "copy-raw", "copy-subtree", "delete"]);
    }

    /// The in-app menu shows a template's name as written: only the NSMenu renderer
    /// doubles `&` (`platform::desktop::tests::a_template_name_keeps_its_ampersand`).
    #[test]
    fn row_menu_keeps_raw_names() {
        let list = vec![tpl("x", "Discuss & Plan")];
        assert_eq!(group(&row_menu(NodeKind::PromptDraft, false, &list, false, None, None)), Some(&vec![item("tpl-x", "Discuss & Plan")]));
        assert_eq!(templates_menu(&list)[0], item("edit-x", "Discuss & Plan"));
    }

    /// Delete closes every row menu, amber (⌘Z undoes it), whatever the kind.
    #[test]
    fn delete_is_last_and_warning_toned() {
        let list = vec![tpl("a", "A")];
        let none: Vec<Template> = Vec::new();
        for kind in KINDS {
            for has_children in [false, true] {
                for t in [&list[..], &none[..]] {
                    let m = row_menu(kind, has_children, t, false, None, None);
                    assert_eq!(
                        m.last(),
                        Some(&MenuEntry::Item { action: "delete".into(), label: "Delete".into(), tone: Tone::Warning }),
                        "{kind:?}"
                    );
                    assert_eq!(actions(&m).iter().filter(|a| *a == "delete").count(), 1);
                }
            }
        }
    }

    /// A separator sets Delete (or New Template…) off from what is above it — and only when
    /// something is: a line's menu is Delete alone, and an empty table's Templates menu is
    /// New Template… alone. Never two in a row, never one first.
    #[test]
    fn separator_only_when_something_is_above() {
        assert_eq!(row_menu(NodeKind::Line, false, &[], false, None, None), [MenuEntry::Item { action: "delete".into(), label: "Delete".into(), tone: Tone::Warning }]);
        assert_eq!(templates_menu(&[]), [item("new", "New Template…")]);
        let list = vec![tpl("a", "A")];
        for kind in KINDS {
            for has_children in [false, true] {
                for m in [row_menu(kind, has_children, &list, false, None, None), row_menu(kind, has_children, &[], false, None, None)] {
                    let seps: Vec<usize> = m.iter().enumerate().filter(|(_, e)| **e == MenuEntry::Separator).map(|(i, _)| i).collect();
                    let want = if m.len() > 1 { vec![m.len() - 2] } else { vec![] };
                    assert_eq!(seps, want, "{kind:?}: one separator, right before Delete");
                }
            }
        }
        let t = templates_menu(&list);
        assert_eq!(t, [item("edit-a", "A"), MenuEntry::Separator, item("new", "New Template…")]);
    }

    /// The failure mode is a SILENTLY misrouted event: `platform/desktop.rs` splits a row
    /// item's id with `splitn(4, ':')`, so a colon in an action shifts the window label and
    /// `emit_to` no-ops on a label that does not exist. Nothing would appear to happen.
    /// (A NAME may hold a colon; only the id reaches the action.)
    #[test]
    fn no_action_contains_a_colon() {
        let list = vec![
            tpl("A-B_c.1", "A & B"),
            tpl("0b7e2a8c-1f0e-4f43-9a51-3f8e0c2d9b11", "Made in the app: a:b"),
        ];
        let mut all = actions(&templates_menu(&list));
        for kind in KINDS {
            for has_children in [false, true] {
                for select in [false, true] {
                    for (pinned, note_empty) in [(None, None), (Some(false), Some(true)), (Some(true), Some(false))] {
                        all.extend(actions(&row_menu(kind, has_children, &list, select, pinned, note_empty)));
                    }
                }
            }
        }
        assert!(all.len() > 20);
        for action in all {
            assert!(!action.contains(':'), "action `{action}` has a colon");
            let id = format!("pf-row:{action}:w12:0b7e2a8c-1f0e-4f43-9a51-3f8e0c2d9b11");
            let parts: Vec<&str> = id.splitn(4, ':').collect();
            assert_eq!(parts[1], action, "the action survives the desktop's parse");
            assert_eq!(parts[2], "w12");
        }
    }

    /// The Mac's NSMenu (`popup_row_menu`) never offers Select: touch multi-select is mobile's
    /// (Phase 12.3), and the Mac's menu stays exactly what it was.
    #[test]
    fn the_mac_row_menu_has_no_select() {
        let list = vec![tpl("a", "A")];
        for kind in KINDS {
            for has_children in [false, true] {
                for t in [&list[..], &[][..]] {
                    let acts = actions(&row_menu(kind, has_children, t, false, None, None));
                    assert!(!acts.iter().any(|a| a == "select"), "{kind:?}: {acts:?}");
                }
            }
        }
    }

    /// The in-app menu (mobile's `row_menu_spec`) offers Select DIRECTLY after the last copy item
    /// — first, before the separator, for a divider, which has none — and Zoom In stays first
    /// wherever it exists (so a ⋯ opened from the folio's keyboard still focuses Zoom In). Nothing
    /// else moves: the menu is the Mac's with Select inserted, plus, for a divider, the separator
    /// that now has something above Delete.
    #[test]
    fn the_mobile_row_menu_has_select_after_the_copies() {
        let list = vec![tpl("a", "A")];
        let sel = item("select", "Select");
        for kind in KINDS {
            for has_children in [false, true] {
                for t in [&list[..], &[][..]] {
                    let mac = row_menu(kind, has_children, t, false, None, None);
                    let m = row_menu(kind, has_children, t, true, None, None);
                    assert_eq!(m.iter().filter(|e| **e == sel).count(), 1, "{kind:?}: one Select");
                    let at = m.iter().position(|e| *e == sel).unwrap();
                    let copies = mac.iter().filter(|e| matches!(e, MenuEntry::Item { action, .. } if action.starts_with("copy"))).count();
                    if kind == NodeKind::Line {
                        assert_eq!(m, [sel.clone(), MenuEntry::Separator, mac[0].clone()], "a divider: Select, then Delete set off");
                    } else {
                        assert_eq!(m[0], item("zoom", "Zoom In"), "{kind:?}: Zoom In stays first");
                        assert_eq!(at, 1 + copies, "{kind:?}: Select right after the copies");
                        let mut without = m.clone();
                        without.remove(at);
                        assert_eq!(without, mac, "{kind:?}: nothing else changes");
                    }
                }
            }
        }
    }

    /// Which caller asks for what, read from the source: the pins above test the model, and the qa
    /// stub serves the fixture, so only this sees `commands.rs` pass the wrong arguments — the in-app
    /// menu's `row_menu_spec` (mobile) reads the node through `row_menu_for` (Select, and the pin and
    /// the note from the node's state, Phase 13), the Mac's `popup_row_menu` asks for none of them.
    #[test]
    fn only_the_in_app_menu_asks_for_select() {
        let src = include_str!("commands.rs");
        // The first line naming `crate::menus::row_menu` after each command's signature.
        let call = |name: &str| -> &str {
            let at = src.find(&format!("pub fn {name}(")).or_else(|| src.find(&format!("pub async fn {name}("))).unwrap_or_else(|| panic!("{name} not found"));
            src[at..].lines().find(|l| l.contains("crate::menus::row_menu")).unwrap_or_else(|| panic!("{name} calls no row_menu")).trim()
        };
        assert!(call("row_menu_spec").contains("crate::menus::row_menu_for(&store, node)"), "{}", call("row_menu_spec"));
        assert!(call("popup_row_menu").contains("crate::menus::row_menu(kind, has_children, &store.templates(), false, None, None)"), "{}", call("popup_row_menu"));
        assert_eq!(src.matches("crate::menus::row_menu(").count(), 1, "the Mac's one caller");
        assert_eq!(src.matches("crate::menus::row_menu_for(").count(), 1, "the in-app menu's one reader");
    }

    /// The Mac's NSMenu never offers Pin, Unpin or Add Note (Phase 13, D13.13): ⌘⇧F and ⌘⇧N are its
    /// routes, and its menu stays exactly what it was. The model asked with `None, None` has none of
    /// the three, for every kind; and every desktop call passes `None, None` — read from the source,
    /// since no test runs the NSMenu path: `commands.rs`'s `popup_row_menu` (the menu the Mac pops)
    /// and every call in `platform/desktop.rs` (its renderer's pins).
    #[test]
    fn the_mac_row_menu_has_no_pin() {
        let list = vec![tpl("a", "A")];
        for kind in KINDS {
            for has_children in [false, true] {
                for t in [&list[..], &[][..]] {
                    let acts = actions(&row_menu(kind, has_children, t, false, None, None));
                    assert!(!acts.iter().any(|a| a == "pin" || a == "unpin" || a == "note"), "{kind:?}: {acts:?}");
                }
            }
        }
        let commands = include_str!("commands.rs");
        let at = commands.find("pub fn popup_row_menu(").expect("popup_row_menu");
        let mac = commands[at..].lines().find(|l| l.contains("crate::menus::row_menu(")).expect("popup_row_menu calls row_menu");
        assert!(mac.contains("false, None, None)"), "the Mac's menu asks for Select, a pin or a note: {}", mac.trim());
        let desktop = include_str!("platform/desktop.rs");
        let calls: Vec<&str> = desktop.lines().filter(|l| l.contains("row_menu(")).collect();
        assert!(!calls.is_empty(), "platform/desktop.rs calls row_menu");
        for l in calls {
            assert!(l.contains(", false, None, None)"), "a desktop call asks for Select, a pin or a note: {}", l.trim());
        }
    }

    /// The in-app menu's touch routes (Phase 13, D13.13): on every kind but a line, right after
    /// Select, "Pin to Focus" (`pin`) for an unpinned node or "Unpin from Focus" (`unpin`) for a
    /// pinned one — the label following `pinned` — then "Add Note" (`note`) only while the note is
    /// empty. Nothing else moves: without the two items the menu is Phase 12's. A line has none of
    /// the three, whatever it is asked.
    #[test]
    fn the_mobile_row_menu_offers_pin_and_note_after_select() {
        let list = vec![tpl("a", "A")];
        let sel = item("select", "Select");
        let pin = item("pin", "Pin to Focus");
        let unpin = item("unpin", "Unpin from Focus");
        let note = item("note", "Add Note");
        for kind in KINDS {
            for has_children in [false, true] {
                for t in [&list[..], &[][..]] {
                    let p12 = row_menu(kind, has_children, t, true, None, None);
                    for pinned in [false, true] {
                        for note_empty in [false, true] {
                            let m = row_menu(kind, has_children, t, true, Some(pinned), Some(note_empty));
                            if kind == NodeKind::Line {
                                assert_eq!(m, p12, "a divider: no pin and no note ({pinned}, {note_empty})");
                                continue;
                            }
                            let at = m.iter().position(|e| *e == sel).expect("Select");
                            let mut want = vec![if pinned { unpin.clone() } else { pin.clone() }];
                            if note_empty {
                                want.push(note.clone());
                            }
                            assert_eq!(m[at + 1..at + 1 + want.len()], want[..], "{kind:?} pinned={pinned} note_empty={note_empty}: right after Select");
                            let acts = actions(&m);
                            assert_eq!(acts.iter().filter(|a| *a == "pin" || *a == "unpin").count(), 1, "{kind:?}: one pin item");
                            assert!(!acts.iter().any(|a| a == if pinned { "pin" } else { "unpin" }), "{kind:?}: the label follows `pinned`");
                            assert_eq!(acts.iter().any(|a| a == "note"), note_empty, "{kind:?}: Add Note only for an empty note");
                            let mut without = m.clone();
                            without.drain(at + 1..at + 1 + want.len());
                            assert_eq!(without, p12, "{kind:?}: nothing else changes");
                        }
                    }
                }
            }
        }
    }

    /// `row_menu_for` reads the node as the store holds it NOW — the in-app menu's one state reader
    /// (Phase 13, D13.13): an unpinned bullet with no note offers Pin to Focus and Add Note; pinned,
    /// Unpin from Focus; given a note, no Add Note; a line neither; a prompt with a child its Copy
    /// Subtree; a node that does not exist, nothing.
    #[test]
    fn row_menu_for_reads_the_node() {
        let mut s = crate::store::Store::open_in_memory_for_tests();
        let new = |s: &mut crate::store::Store, kind| s.append_root(kind).unwrap().1.new_node.unwrap();
        let a = new(&mut s, NodeKind::BulletPoint);
        let tpls = s.templates();
        let acts = |s: &crate::store::Store, id| actions(&row_menu_for(s, id).expect("the node's menu"));
        assert_eq!(row_menu_for(&s, a), Some(row_menu(NodeKind::BulletPoint, false, &tpls, true, Some(false), Some(true))));
        assert_eq!(acts(&s, a), ["zoom", "copy", "select", "pin", "note", "delete"]);
        s.set_highlighted(a, true).unwrap();
        assert_eq!(acts(&s, a), ["zoom", "copy", "select", "unpin", "note", "delete"], "pinned: Unpin from Focus");
        s.set_note(a, "a note".into()).unwrap();
        assert_eq!(acts(&s, a), ["zoom", "copy", "select", "unpin", "delete"], "noted: no Add Note");
        s.set_highlighted(a, false).unwrap();
        assert_eq!(acts(&s, a), ["zoom", "copy", "select", "pin", "delete"], "unpinned again: Pin to Focus");
        let line = new(&mut s, NodeKind::Line);
        assert_eq!(acts(&s, line), ["select", "delete"], "a divider: neither");
        let prompt = new(&mut s, NodeKind::PromptDraft);
        s.append_child(prompt, NodeKind::BulletPoint).unwrap();
        assert_eq!(row_menu_for(&s, prompt), Some(row_menu(NodeKind::PromptDraft, true, &tpls, true, Some(false), Some(true))), "a prompt with a child");
        assert_eq!(row_menu_for(&s, uuid::Uuid::new_v4()), None, "no such node");
    }

    /// The JSON the in-app menus read (`src/lib/types.ts`'s `MenuEntry`), variant by variant.
    #[test]
    fn the_wire_shape() {
        use serde_json::json;
        assert_eq!(
            serde_json::to_value(item("zoom", "Zoom In")).unwrap(),
            json!({"kind": "item", "action": "zoom", "label": "Zoom In", "tone": "default"})
        );
        assert_eq!(
            serde_json::to_value(MenuEntry::Item { action: "delete".into(), label: "Delete".into(), tone: Tone::Warning }).unwrap(),
            json!({"kind": "item", "action": "delete", "label": "Delete", "tone": "warning"})
        );
        assert_eq!(
            serde_json::to_value(MenuEntry::Group { label: "Prompt Templates".into(), items: vec![item("tpl-x", "X & Y")] }).unwrap(),
            json!({"kind": "group", "label": "Prompt Templates", "items": [{"kind": "item", "action": "tpl-x", "label": "X & Y", "tone": "default"}]})
        );
        assert_eq!(serde_json::to_value(MenuEntry::Separator).unwrap(), json!({"kind": "separator"}));
    }

    /// `menus_fixture.json` is what `scripts/qa.mjs`'s stub answers `row_menu_spec` and
    /// `templates_menu_spec` with — so every case in it must be exactly what these functions
    /// produce, and it must cover every kind, with and without children, and the template
    /// sets qa's pages use. The fixture is the IN-APP menu's (mobile's `row_menu_spec`), so its
    /// row cases are `row_menu(…, select: true)` (Phase 12.3) for an UNPINNED node with NO NOTE
    /// (`Some(false), Some(true)`, Phase 13): qa's stub maps a pinned or noted node's case itself.
    #[test]
    fn menus_match_the_qa_fixture() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!("menus_fixture.json")).unwrap();
        let templates = |case: &serde_json::Value| -> Vec<Template> {
            case["templates"]
                .as_array()
                .expect("templates")
                .iter()
                .map(|t| tpl(t["id"].as_str().unwrap(), t["name"].as_str().unwrap()))
                .collect()
        };
        let rows = fixture["rowMenu"].as_array().expect("rowMenu");
        let mut covered = std::collections::HashSet::new();
        for case in rows {
            let kind: NodeKind = serde_json::from_value(case["kind"].clone()).expect("kind");
            let has_children = case["hasChildren"].as_bool().expect("hasChildren");
            let list = templates(case);
            assert_eq!(
                serde_json::to_value(row_menu(kind, has_children, &list, true, Some(false), Some(true))).unwrap(),
                case["entries"],
                "row menu case {kind:?} children={has_children} templates={}",
                list.len()
            );
            covered.insert((format!("{kind:?}"), has_children, list.len()));
        }
        for kind in KINDS {
            for has_children in [false, true] {
                for n in [0, 1, 2] {
                    assert!(covered.contains(&(format!("{kind:?}"), has_children, n)), "the fixture lacks {kind:?} children={has_children} with {n} templates");
                }
            }
        }
        let menus = fixture["templatesMenu"].as_array().expect("templatesMenu");
        let mut sizes = Vec::new();
        for case in menus {
            let list = templates(case);
            assert_eq!(serde_json::to_value(templates_menu(&list)).unwrap(), case["entries"], "templates menu with {}", list.len());
            sizes.push(list.len());
        }
        sizes.sort();
        assert_eq!(sizes, [0, 1, 2]);
    }
}
