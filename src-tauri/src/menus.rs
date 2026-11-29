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
/// copies, so the first item stays Zoom In); on a prompt, "Prompt Templates" when there are any;
/// then a separator, if anything is above, and Delete, last and warning-toned.
///
/// `select` is the in-app menu's (`commands::row_menu_spec`, mobile: true) and never the Mac's
/// NSMenu (`popup_row_menu`: false), whose menu is unchanged.
pub fn row_menu(kind: NodeKind, has_children: bool, templates: &[Template], select: bool) -> Vec<MenuEntry> {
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
            group(&row_menu(NodeKind::PromptDraft, false, &list, false)),
            Some(&vec![item("tpl-New-Feature-Plan", "New Feature: Plan")])
        );
        for kind in [NodeKind::BulletPoint, NodeKind::Checkbox, NodeKind::Line] {
            assert_eq!(group(&row_menu(kind, false, &list, false)), None, "{kind:?} must not offer templates");
        }
    }

    /// No templates ⇒ no group at all, rather than an empty one to click into.
    #[test]
    fn an_empty_table_produces_no_group() {
        assert_eq!(group(&row_menu(NodeKind::PromptDraft, false, &[], false)), None);
    }

    /// The per-kind map the row-interaction spec records, unchanged by the model.
    #[test]
    fn the_existing_per_kind_items_are_untouched() {
        let acts = |k, c| actions(&row_menu(k, c, &[], false));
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
        assert_eq!(group(&row_menu(NodeKind::PromptDraft, false, &list, false)), Some(&vec![item("tpl-x", "Discuss & Plan")]));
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
                    let m = row_menu(kind, has_children, t, false);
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
        assert_eq!(row_menu(NodeKind::Line, false, &[], false), [MenuEntry::Item { action: "delete".into(), label: "Delete".into(), tone: Tone::Warning }]);
        assert_eq!(templates_menu(&[]), [item("new", "New Template…")]);
        let list = vec![tpl("a", "A")];
        for kind in KINDS {
            for has_children in [false, true] {
                for m in [row_menu(kind, has_children, &list, false), row_menu(kind, has_children, &[], false)] {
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
                    all.extend(actions(&row_menu(kind, has_children, &list, select)));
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
                    let acts = actions(&row_menu(kind, has_children, t, false));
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
                    let mac = row_menu(kind, has_children, t, false);
                    let m = row_menu(kind, has_children, t, true);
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

    /// Which caller asks for Select, read from the source: the two pins above test the model, and
    /// the qa stub serves the fixture, so only this sees `commands.rs` pass the wrong flag — the
    /// in-app menu's `row_menu_spec` (mobile) must pass `true`, the Mac's `popup_row_menu` `false`.
    #[test]
    fn only_the_in_app_menu_asks_for_select() {
        let src = include_str!("commands.rs");
        // The first `row_menu(` call line after each command's signature.
        let call = |name: &str| -> &str {
            let at = src.find(&format!("pub fn {name}(")).or_else(|| src.find(&format!("pub async fn {name}("))).unwrap_or_else(|| panic!("{name} not found"));
            src[at..].lines().find(|l| l.contains("crate::menus::row_menu(")).unwrap_or_else(|| panic!("{name} calls no row_menu")).trim()
        };
        assert!(call("row_menu_spec").contains("crate::menus::row_menu(kind, has_children, &store.templates(), true)"), "{}", call("row_menu_spec"));
        assert!(call("popup_row_menu").contains("crate::menus::row_menu(kind, has_children, &store.templates(), false)"), "{}", call("popup_row_menu"));
        assert_eq!(src.matches("crate::menus::row_menu(").count(), 2, "exactly the two callers");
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
    /// row cases are `row_menu(…, select: true)` (Phase 12.3).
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
                serde_json::to_value(row_menu(kind, has_children, &list, true)).unwrap(),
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
