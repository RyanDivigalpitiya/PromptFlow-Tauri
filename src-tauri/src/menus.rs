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
//!
//! The ⋯ menu's per-node state — the pin, the note, the Project Tracker entry — is read in ONE
//! place, `row_menu_for`, for both renderers: the Mac's NSMenu asks it as `RowMenuHost::Mac`,
//! the in-app menu as `RowMenuHost::InApp`, so the two can never disagree about what a node is.

use crate::model::{NodeKind, TrackerRole};
use crate::templates::Template;
use promptflow_core::tracker::{self, RoleKind, TrackerSource};

/// The Project Tracker entry a row's ⋯ menu offers (the Project Tracker plan's D7), chosen by the
/// node's eligibility at the menu's OPEN (`tracker_entry`). Each one says what it will DO, and the
/// page performs exactly that — `set_tracker_role(node, role())` — never a toggle of whatever the
/// node has become by the click (the Pin / Unpin precedent, D13.13): a node that no longer fits
/// by then is refused by the store, harmlessly (nothing committed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrackerEntry {
    /// A root node that is not a project (never a divider).
    MakeProject,
    /// A root node that is a project — a divider too (D3: a divider flagged project counts).
    RemoveProject,
    /// A direct child of a project (one that counts) that is not a stage (never a divider).
    MakeStage,
    /// A stage: a direct child of a counting project, flagged `stage` — a divider too (D3).
    RemoveStage,
    /// A phase: a direct child of a counting stage, not a divider, not flagged `notPhase`.
    RemovePhase,
    /// A direct child of a counting stage flagged `notPhase` (not a divider).
    MakePhase,
}

impl TrackerEntry {
    /// Every entry, in the order D7 names them.
    pub const ALL: [TrackerEntry; 6] = [
        TrackerEntry::MakeProject,
        TrackerEntry::RemoveProject,
        TrackerEntry::MakeStage,
        TrackerEntry::RemoveStage,
        TrackerEntry::RemovePhase,
        TrackerEntry::MakePhase,
    ];

    /// The item's action — colon-free, like every action here (the Mac's ids embed it), and the
    /// key the page's `performRowMenuAction` reads its role by (`TRACKER_MENU_ROLES`).
    pub fn action(self) -> &'static str {
        match self {
            Self::MakeProject => "make-project",
            Self::RemoveProject => "remove-project",
            Self::MakeStage => "make-stage",
            Self::RemoveStage => "remove-stage",
            Self::RemovePhase => "remove-phase",
            Self::MakePhase => "make-phase",
        }
    }

    /// The item's label: what it will do, in the words D7 uses.
    pub fn label(self) -> &'static str {
        match self {
            Self::MakeProject => "Make Project",
            Self::RemoveProject => "Remove Project",
            Self::MakeStage => "Make Stage",
            Self::RemoveStage => "Remove Stage",
            Self::RemovePhase => "Remove Phase",
            Self::MakePhase => "Make Phase",
        }
    }

    /// The flag the page asks `set_tracker_role` to set when the item is chosen: `None` clears it
    /// (Remove Project, Remove Stage, and Make Phase, which clears a `notPhase`), and Remove Phase
    /// sets `notPhase` — a phase is never stored, it is derived (D2).
    pub fn role(self) -> Option<TrackerRole> {
        match self {
            Self::MakeProject => Some(TrackerRole::Project),
            Self::MakeStage => Some(TrackerRole::Stage),
            Self::RemovePhase => Some(TrackerRole::NotPhase),
            Self::RemoveProject | Self::RemoveStage | Self::MakePhase => None,
        }
    }
}

/// The ONE reader of a node's Project Tracker eligibility for the ⋯ menu (D7), by Phase 1's
/// derivation's notion of counting (`tracker::derive`, D3): a ROOT gets Make Project, or Remove
/// Project when it is a project; a direct child of a project that counts gets Make Stage, or
/// Remove Stage when it is a stage; a direct child of a stage that counts gets Remove Phase when
/// it is a phase, or Make Phase when its flag is `notPhase`. A divider (`line`) is never MADE
/// anything from the menu and is never a phase, but one whose flag COUNTS — a root divider that is
/// a project, a project's divider that is a stage (D3; a ⌘4 keeps the flag, and ⌘1/2/3 never turn a
/// divider back) — offers that flag's removal, or nothing in the app could clear it (Phase 2
/// review). Nothing else for a divider, nothing for a node any deeper, for a child of a dormant
/// project or stage, or for a node that does not exist. A dormant flag never offers its own
/// removal: a stage flag on a root offers Make Project, which replaces it, a project flag on a
/// project's child Make Stage. Every entry it returns is one `Store::set_tracker_role` accepts for
/// that node as it stands.
pub fn tracker_entry<S: TrackerSource + ?Sized>(src: &S, node: uuid::Uuid) -> Option<TrackerEntry> {
    let rec = src.node(node)?;
    let t = tracker::derive(src);
    let is = |id, kind| t.role(id).map(tracker::EffectiveRole::kind) == Some(kind);
    if rec.kind == NodeKind::Line {
        return match rec.parent {
            None if is(node, RoleKind::Project) => Some(TrackerEntry::RemoveProject),
            Some(p) if is(p, RoleKind::Project) && is(node, RoleKind::Stage) => Some(TrackerEntry::RemoveStage),
            _ => None,
        };
    }
    match rec.parent {
        None if is(node, RoleKind::Project) => Some(TrackerEntry::RemoveProject),
        None => Some(TrackerEntry::MakeProject),
        Some(p) if is(p, RoleKind::Project) => {
            Some(if is(node, RoleKind::Stage) { TrackerEntry::RemoveStage } else { TrackerEntry::MakeStage })
        }
        Some(p) if is(p, RoleKind::Stage) => {
            if is(node, RoleKind::Phase) {
                Some(TrackerEntry::RemovePhase)
            } else if rec.tracker_role == Some(TrackerRole::NotPhase) {
                Some(TrackerEntry::MakePhase)
            } else {
                None
            }
        }
        Some(_) => None,
    }
}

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
/// → "Unpin from Focus", and `note_empty` `Some(true)` → "Add Note"; then the Project Tracker entry
/// `tracker` names (D7: "Make Project", "Remove Stage", …) — on a line too, where `tracker_entry`
/// only ever names Remove Project or Remove Stage; on a prompt, "Prompt Templates" when there are
/// any; then a separator, if anything is above, and Delete, last and warning-toned.
///
/// `select`, `pinned` and `note_empty` are the in-app menu's (`commands::row_menu_spec`, mobile,
/// through `row_menu_for`) and never the Mac's NSMenu (`RowMenuHost::Mac`: false, None, None), whose
/// menu is otherwise unchanged. The pin and note items are MOBILE-ONLY because the Mac has its keys
/// for them on the row (`RowEditor`'s ⌘⇧F and ⌘⇧N) and a touch-only iPhone or an iPad off its folio
/// has none: no key, no toolbar button, and a node with no note renders no note to tap. A line has
/// neither, as on the Mac (a divider has no editor, and `toggleHighlight` returns on one).
///
/// `tracker` is BOTH menus' — the Mac's and the iPad's — and never the iPhone's (`row_menu_for`
/// reads it; D7, D20). It sits after the touch routes and before the templates, so Zoom In stays
/// first and Delete last, the run above the one separator stays one run, and an in-app menu never
/// shows it inside the templates' divider-led run, where it would read as a template's name.
pub fn row_menu(
    kind: NodeKind,
    has_children: bool,
    templates: &[Template],
    select: bool,
    pinned: Option<bool>,
    note_empty: Option<bool>,
    tracker: Option<TrackerEntry>,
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
    // The Project Tracker entry (D7), read at the open by `tracker_entry`: what it will DO, and the
    // page asks `set_tracker_role` for exactly that (`TrackerEntry::role`). A divider's is only ever
    // the removal of a flag that counts on it (Phase 2 review).
    if let Some(t) = tracker {
        out.push(item(t.action(), t.label()));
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

/// Which renderer a ⋯ menu is read for — the two that draw the one model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowMenuHost {
    /// The Mac's NSMenu (`commands::popup_row_menu`): no Select, no Pin / Unpin, no Add Note —
    /// its keys for those are on the row — and always the Project Tracker entry (D7).
    Mac,
    /// The in-app menu (`commands::row_menu_spec`, mobile): Select and the touch routes read from
    /// the node, and the Project Tracker entry only when `tracker` — the page's
    /// `caps.projectTracker`, true on the iPad and false on the iPhone, which gets no tracker UI
    /// (D20). The page says it because the store cannot tell the two apart.
    InApp { tracker: bool },
}

/// The ⋯ menu for `node` as the store holds it now — the ONE place its state is read, for both
/// renderers (Phase 13's D13.13; the Project Tracker's D7): the kind, whether it has children,
/// whether it is pinned and whether its note is empty (in-app only), its Project Tracker entry
/// (`tracker_entry`), and the templates. `None` when the node does not exist. The Mac's
/// `popup_row_menu` asks it as `RowMenuHost::Mac`, mobile's `row_menu_spec` as
/// `RowMenuHost::InApp`, so the Mac and the iPad agree on every tracker entry by construction.
pub fn row_menu_for(store: &crate::store::Store, node: uuid::Uuid, host: RowMenuHost) -> Option<Vec<MenuEntry>> {
    let rec = store.get(node)?;
    let has_children = !store.ordered_children(node).is_empty();
    let templates = store.templates();
    Some(match host {
        RowMenuHost::Mac => row_menu(rec.kind, has_children, &templates, false, None, None, tracker_entry(store, node)),
        RowMenuHost::InApp { tracker } => row_menu(
            rec.kind,
            has_children,
            &templates,
            true,
            Some(rec.is_highlighted),
            Some(rec.note.is_empty()),
            if tracker { tracker_entry(store, node) } else { None },
        ),
    })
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
            group(&row_menu(NodeKind::PromptDraft, false, &list, false, None, None, None)),
            Some(&vec![item("tpl-New-Feature-Plan", "New Feature: Plan")])
        );
        for kind in [NodeKind::BulletPoint, NodeKind::Checkbox, NodeKind::Line] {
            assert_eq!(group(&row_menu(kind, false, &list, false, None, None, None)), None, "{kind:?} must not offer templates");
        }
    }

    /// No templates ⇒ no group at all, rather than an empty one to click into.
    #[test]
    fn an_empty_table_produces_no_group() {
        assert_eq!(group(&row_menu(NodeKind::PromptDraft, false, &[], false, None, None, None)), None);
    }

    /// The per-kind map the row-interaction spec records, unchanged by the model.
    #[test]
    fn the_existing_per_kind_items_are_untouched() {
        let acts = |k, c| actions(&row_menu(k, c, &[], false, None, None, None));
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
        assert_eq!(group(&row_menu(NodeKind::PromptDraft, false, &list, false, None, None, None)), Some(&vec![item("tpl-x", "Discuss & Plan")]));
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
                    let m = row_menu(kind, has_children, t, false, None, None, None);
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
        assert_eq!(row_menu(NodeKind::Line, false, &[], false, None, None, None), [MenuEntry::Item { action: "delete".into(), label: "Delete".into(), tone: Tone::Warning }]);
        assert_eq!(templates_menu(&[]), [item("new", "New Template…")]);
        let list = vec![tpl("a", "A")];
        for kind in KINDS {
            for has_children in [false, true] {
                for m in [row_menu(kind, has_children, &list, false, None, None, None), row_menu(kind, has_children, &[], false, None, None, None)] {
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
                        // Every Project Tracker entry too (D7): the Mac's ids embed it as well.
                        for tracker in std::iter::once(None).chain(TrackerEntry::ALL.map(Some)) {
                            all.extend(actions(&row_menu(kind, has_children, &list, select, pinned, note_empty, tracker)));
                        }
                    }
                }
            }
        }
        assert!(all.len() > 20);
        for e in TrackerEntry::ALL {
            assert!(all.iter().any(|a| a == e.action()), "{e:?} reached the check");
        }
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
                    let acts = actions(&row_menu(kind, has_children, t, false, None, None, None));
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
                    let mac = row_menu(kind, has_children, t, false, None, None, None);
                    let m = row_menu(kind, has_children, t, true, None, None, None);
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
    /// stub serves the fixture, so only this sees `commands.rs` pass the wrong arguments. Since the
    /// Project Tracker's D7 BOTH commands read the node through `row_menu_for`, the one reader of its
    /// state — the in-app menu's `row_menu_spec` (mobile) as `RowMenuHost::InApp { tracker }` (Select,
    /// the pin and the note from the node, Phase 13, and the tracker entry when the page says so), the
    /// Mac's `popup_row_menu` as `RowMenuHost::Mac` (none of those three, and the tracker entry) — so
    /// neither calls the model directly any more. (Until D7 the Mac called
    /// `row_menu(kind, has_children, &store.templates(), false, None, None)` itself; its tracker entry
    /// must come from the same reader as the iPad's, so the two can never disagree.)
    #[test]
    fn only_the_in_app_menu_asks_for_select() {
        let src = include_str!("commands.rs");
        // The first line naming `crate::menus::row_menu` after each command's signature.
        let call = |name: &str| -> &str {
            let at = src.find(&format!("pub fn {name}(")).or_else(|| src.find(&format!("pub async fn {name}("))).unwrap_or_else(|| panic!("{name} not found"));
            src[at..].lines().find(|l| l.contains("crate::menus::row_menu")).unwrap_or_else(|| panic!("{name} calls no row_menu")).trim()
        };
        assert!(call("row_menu_spec").contains("crate::menus::row_menu_for(&store, node, crate::menus::RowMenuHost::InApp { tracker })"), "{}", call("row_menu_spec"));
        assert!(call("popup_row_menu").contains("crate::menus::row_menu_for(&store, node, crate::menus::RowMenuHost::Mac)"), "{}", call("popup_row_menu"));
        assert_eq!(src.matches("crate::menus::row_menu(").count(), 0, "no command builds the model past the one reader");
        assert_eq!(src.matches("crate::menus::row_menu_for(").count(), 2, "the Mac's and the in-app menu's one reader");
        assert_eq!(src.matches("RowMenuHost::Mac").count(), 1, "the Mac's one caller");
    }

    /// The Mac's NSMenu never offers Select, Pin, Unpin or Add Note (Phase 12.3; Phase 13, D13.13):
    /// ⌘⇧F and ⌘⇧N are its routes, and its menu stays what it was but for the Project Tracker entry
    /// (D7), which it shares with the iPad. The model asked with `false, None, None` has none of the
    /// four, for every kind and whatever tracker entry it is given; `row_menu_for` as
    /// `RowMenuHost::Mac` has none of them for a node in any state (pinned or not, noted or not); the
    /// one Mac caller asks as `RowMenuHost::Mac` (read from the source, since no test runs the NSMenu
    /// path: `only_the_in_app_menu_asks_for_select`); and every call in `platform/desktop.rs` (its
    /// renderer's pins) passes `false, None, None` before its tracker argument. (Until D7 the pin read
    /// `false, None, None)` at the END of the Mac's call; the tracker argument now follows those
    /// three, and is the Mac's as much as the iPad's.)
    #[test]
    fn the_mac_row_menu_has_no_pin() {
        let list = vec![tpl("a", "A")];
        let trackers = std::iter::once(None).chain(TrackerEntry::ALL.map(Some));
        for tracker in trackers {
            for kind in KINDS {
                for has_children in [false, true] {
                    for t in [&list[..], &[][..]] {
                        let acts = actions(&row_menu(kind, has_children, t, false, None, None, tracker));
                        assert!(!acts.iter().any(|a| a == "select" || a == "pin" || a == "unpin" || a == "note"), "{kind:?} {tracker:?}: {acts:?}");
                    }
                }
            }
        }
        let mut s = crate::store::Store::open_in_memory_for_tests();
        let a = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        let mac = |s: &crate::store::Store| actions(&row_menu_for(s, a, RowMenuHost::Mac).expect("the node's menu"));
        assert_eq!(mac(&s), ["zoom", "copy", "make-project", "delete"], "unpinned, no note");
        s.set_highlighted(a, true).unwrap();
        assert_eq!(mac(&s), ["zoom", "copy", "make-project", "delete"], "pinned: still no Unpin");
        s.set_note(a, "a note".into()).unwrap();
        s.set_highlighted(a, false).unwrap();
        assert_eq!(mac(&s), ["zoom", "copy", "make-project", "delete"], "noted");
        let desktop = include_str!("platform/desktop.rs");
        let calls: Vec<&str> = desktop.lines().filter(|l| l.contains("row_menu(")).collect();
        assert!(!calls.is_empty(), "platform/desktop.rs calls row_menu");
        for l in calls {
            assert!(l.contains(", false, None, None, "), "a desktop call asks for Select, a pin or a note: {}", l.trim());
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
                    let p12 = row_menu(kind, has_children, t, true, None, None, None);
                    for pinned in [false, true] {
                        for note_empty in [false, true] {
                            let m = row_menu(kind, has_children, t, true, Some(pinned), Some(note_empty), None);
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
    /// Subtree; a node that does not exist, nothing. Asked as the iPhone asks it
    /// (`InApp { tracker: false }`, the Project Tracker's D20), so every answer is still Phase 13's
    /// exactly, roots included; the iPad's tracker entries are `the_tracker_entry_*`'s.
    #[test]
    fn row_menu_for_reads_the_node() {
        let mut s = crate::store::Store::open_in_memory_for_tests();
        let new = |s: &mut crate::store::Store, kind| s.append_root(kind).unwrap().1.new_node.unwrap();
        let a = new(&mut s, NodeKind::BulletPoint);
        let tpls = s.templates();
        let phone = RowMenuHost::InApp { tracker: false };
        let acts = |s: &crate::store::Store, id| actions(&row_menu_for(s, id, phone).expect("the node's menu"));
        assert_eq!(row_menu_for(&s, a, phone), Some(row_menu(NodeKind::BulletPoint, false, &tpls, true, Some(false), Some(true), None)));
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
        assert_eq!(row_menu_for(&s, prompt, phone), Some(row_menu(NodeKind::PromptDraft, true, &tpls, true, Some(false), Some(true), None)), "a prompt with a child");
        for host in [phone, RowMenuHost::InApp { tracker: true }, RowMenuHost::Mac] {
            assert_eq!(row_menu_for(&s, uuid::Uuid::new_v4(), host), None, "no such node ({host:?})");
        }
    }

    /// Each Project Tracker entry's action, label and the flag it asks `set_tracker_role` for (D7):
    /// the action is what the page's `performRowMenuAction` switches on (`TRACKER_MENU_ROLES`, pinned
    /// to the same values through `menus_fixture.json`'s `trackerItems`), the label what it will DO.
    #[test]
    fn each_tracker_entry_names_its_action_label_and_role() {
        use TrackerEntry::*;
        let table = [
            (MakeProject, "make-project", "Make Project", Some(TrackerRole::Project)),
            (RemoveProject, "remove-project", "Remove Project", None),
            (MakeStage, "make-stage", "Make Stage", Some(TrackerRole::Stage)),
            (RemoveStage, "remove-stage", "Remove Stage", None),
            (RemovePhase, "remove-phase", "Remove Phase", Some(TrackerRole::NotPhase)),
            (MakePhase, "make-phase", "Make Phase", None),
        ];
        assert_eq!(table.map(|r| r.0), TrackerEntry::ALL);
        for (e, action, label, role) in table {
            assert_eq!((e.action(), e.label(), e.role()), (action, label, role), "{e:?}");
        }
    }

    /// The tracker entry's place in the model (D7): ONCE, right after the touch routes (or the
    /// copies on the Mac) and before the templates — the last item before the menu's first group or
    /// separator — so Zoom In stays first, Delete last, one separator right before Delete, and
    /// nothing else moves: without it the menu is what it was. A line draws the entry it is given
    /// the same way (`tracker_entry` only ever gives one a removal, Phase 2 review): where nothing
    /// was above its Delete — the Mac's divider menu — the entry brings the separator with it.
    #[test]
    fn the_tracker_entry_sits_after_the_touch_routes_and_before_the_templates() {
        let list = vec![tpl("a", "A"), tpl("b", "B")];
        for e in TrackerEntry::ALL {
            let it = item(e.action(), e.label());
            for kind in KINDS {
                for has_children in [false, true] {
                    for t in [&list[..], &[][..]] {
                        for (select, pinned, note_empty) in [(false, None, None), (true, Some(false), Some(true)), (true, Some(true), Some(false)), (true, None, None)] {
                            let without = row_menu(kind, has_children, t, select, pinned, note_empty, None);
                            let m = row_menu(kind, has_children, t, select, pinned, note_empty, Some(e));
                            assert_eq!(m.iter().filter(|x| **x == it).count(), 1, "{kind:?} {e:?}: once");
                            let at = m.iter().position(|x| *x == it).unwrap();
                            let first_break = m.iter().position(|x| matches!(x, MenuEntry::Group { .. } | MenuEntry::Separator)).unwrap();
                            assert_eq!(at + 1, first_break, "{kind:?} {e:?}: right before the templates or the separator");
                            if kind != NodeKind::Line {
                                assert_eq!(m[0], item("zoom", "Zoom In"), "{kind:?}: Zoom In first");
                            }
                            assert!(matches!(m.last(), Some(MenuEntry::Item { action, .. }) if action == "delete"), "{kind:?}: Delete last");
                            assert_eq!(m.iter().filter(|x| **x == MenuEntry::Separator).count(), 1, "{kind:?}: one separator");
                            let mut back = m.clone();
                            back.remove(at);
                            if !without.contains(&MenuEntry::Separator) {
                                assert_eq!((kind, back.remove(at)), (NodeKind::Line, MenuEntry::Separator), "{e:?}: only a bare divider's menu gains its separator");
                            }
                            assert_eq!(back, without, "{kind:?} {e:?}: nothing else changes");
                        }
                    }
                }
            }
        }
    }

    /// A store holding every case the tracker entry tells apart (D3, D7), each named, with the entry
    /// its ⋯ menu must offer. Dormant flags are made the way they happen, by moving a flagged node.
    fn tracker_tree() -> (crate::store::Store, Vec<(&'static str, uuid::Uuid, Option<TrackerEntry>)>) {
        use crate::store::Store;
        use TrackerEntry::*;
        fn root(s: &mut Store, kind: NodeKind) -> uuid::Uuid {
            s.append_root(kind).unwrap().1.new_node.unwrap()
        }
        fn child(s: &mut Store, parent: uuid::Uuid, kind: NodeKind) -> uuid::Uuid {
            s.append_child(parent, kind).unwrap().1.new_node.unwrap()
        }
        fn flag(s: &mut Store, id: uuid::Uuid, role: TrackerRole) {
            s.set_tracker_role(id, Some(role)).unwrap();
        }
        let mut store = Store::open_in_memory_for_tests();
        let s = &mut store;
        let plain = root(s, NodeKind::BulletPoint);
        let plain_child = child(s, plain, NodeKind::BulletPoint);
        let p = root(s, NodeKind::BulletPoint);
        flag(s, p, TrackerRole::Project);
        let p_child = child(s, p, NodeKind::Checkbox);
        let p_grandchild = child(s, p_child, NodeKind::BulletPoint);
        let st = child(s, p, NodeKind::BulletPoint);
        flag(s, st, TrackerRole::Stage);
        let phase = child(s, st, NodeKind::PromptDraft);
        let phase_child = child(s, phase, NodeKind::BulletPoint);
        let not_phase = child(s, st, NodeKind::Checkbox);
        flag(s, not_phase, TrackerRole::NotPhase);
        let stage_line = child(s, st, NodeKind::Line);
        let stage_line_np = child(s, st, NodeKind::Line);
        flag(s, stage_line_np, TrackerRole::NotPhase);
        let project_line = child(s, p, NodeKind::Line);
        let root_line = root(s, NodeKind::Line);
        let line_project = root(s, NodeKind::Line);
        flag(s, line_project, TrackerRole::Project);
        // A project's stage made a divider (⌘4 keeps the flag, and it counts, D3); a stage's divider
        // flagged stage (a stage's child is no stage, and a divider no phase); a stage divider moved
        // to the roots (dormant).
        let stage_divider = child(s, p, NodeKind::BulletPoint);
        flag(s, stage_divider, TrackerRole::Stage);
        s.set_kind(stage_divider, NodeKind::Line).unwrap();
        let stage_line_st = child(s, p, NodeKind::BulletPoint);
        flag(s, stage_line_st, TrackerRole::Stage);
        s.move_to(stage_line_st, Some(st), None).unwrap();
        s.set_kind(stage_line_st, NodeKind::Line).unwrap();
        let line_root_stage = child(s, p, NodeKind::BulletPoint);
        flag(s, line_root_stage, TrackerRole::Stage);
        s.set_kind(line_root_stage, NodeKind::Line).unwrap();
        s.move_to(line_root_stage, None, None).unwrap();
        // A project moved under a plain root, with its stage: both dormant.
        let dp = root(s, NodeKind::BulletPoint);
        flag(s, dp, TrackerRole::Project);
        let dps = child(s, dp, NodeKind::BulletPoint);
        flag(s, dps, TrackerRole::Stage);
        s.move_to(dp, Some(plain), None).unwrap();
        // A stage moved to the roots; a project moved into a project; a stage moved into a stage
        // (a phase there, whatever its flag); a notPhase child moved up to a project's children.
        let ds = child(s, p, NodeKind::BulletPoint);
        flag(s, ds, TrackerRole::Stage);
        s.move_to(ds, None, None).unwrap();
        let dpp = root(s, NodeKind::BulletPoint);
        flag(s, dpp, TrackerRole::Project);
        s.move_to(dpp, Some(p), None).unwrap();
        let dss = child(s, p, NodeKind::BulletPoint);
        flag(s, dss, TrackerRole::Stage);
        s.move_to(dss, Some(st), None).unwrap();
        let dnp = child(s, st, NodeKind::BulletPoint);
        flag(s, dnp, TrackerRole::NotPhase);
        s.move_to(dnp, Some(p), None).unwrap();
        let cases = vec![
            ("a plain root", plain, Some(MakeProject)),
            ("a plain root's child", plain_child, None),
            ("a project", p, Some(RemoveProject)),
            ("a project's plain child", p_child, Some(MakeStage)),
            ("a project's grandchild", p_grandchild, None),
            ("a stage", st, Some(RemoveStage)),
            ("a phase", phase, Some(RemovePhase)),
            ("a phase's child", phase_child, None),
            ("a stage's notPhase child", not_phase, Some(MakePhase)),
            ("a divider in a stage", stage_line, None),
            ("a divider in a stage flagged notPhase", stage_line_np, None),
            ("a divider in a stage flagged stage", stage_line_st, None),
            ("a divider in a project", project_line, None),
            ("a divider that is a stage", stage_divider, Some(RemoveStage)),
            ("a divider at the roots", root_line, None),
            ("a divider that is a project", line_project, Some(RemoveProject)),
            ("a dormant stage divider at the roots", line_root_stage, None),
            ("a dormant project under a plain root", dp, None),
            ("a dormant stage in a dormant project", dps, None),
            ("a dormant stage at the roots", ds, Some(MakeProject)),
            ("a dormant project in a project", dpp, Some(MakeStage)),
            ("a dormant stage in a stage (a phase)", dss, Some(RemovePhase)),
            ("a dormant notPhase in a project", dnp, Some(MakeStage)),
        ];
        (store, cases)
    }

    fn tracker_actions(m: &[MenuEntry]) -> Vec<String> {
        actions(m).into_iter().filter(|a| TrackerEntry::ALL.iter().any(|e| e.action() == a)).collect()
    }

    /// The eligibility (D7, by D3's counting): every case of `tracker_tree` gets exactly its entry —
    /// a root Make / Remove Project, a project's child Make / Remove Stage, a stage's child Remove /
    /// Make Phase, a divider whose project or stage flag counts its removal and any other divider
    /// nothing, and nothing for a deeper node, a child of a dormant project or stage, or a node that
    /// does not exist. All six entries occur.
    #[test]
    fn the_tracker_entry_follows_eligibility() {
        let (s, cases) = tracker_tree();
        let mut seen = std::collections::HashSet::new();
        for (name, id, want) in &cases {
            assert_eq!(tracker_entry(&s, *id), *want, "{name}");
            if let Some(e) = want {
                seen.insert(*e);
            }
        }
        assert_eq!(seen.len(), TrackerEntry::ALL.len(), "the tree covers every entry");
        assert_eq!(tracker_entry(&s, uuid::Uuid::new_v4()), None, "no such node");
    }

    /// The Mac's NSMenu and the iPad's in-app menu read the tracker entry from the same place
    /// (`row_menu_for` → `tracker_entry`), so for every node they offer the same one — the entry the
    /// eligibility names, and nothing else changed: the iPad's menu without it is the iPhone's, the
    /// Mac's without it is the model asked with no tracker. The iPhone (`InApp { tracker: false }`)
    /// gets none, on any node (D20).
    #[test]
    fn the_mac_and_the_ipad_agree_and_the_iphone_gets_none() {
        let (s, cases) = tracker_tree();
        let tpls = s.templates();
        let strip = |m: Vec<MenuEntry>| -> Vec<MenuEntry> {
            m.into_iter().filter(|e| !matches!(e, MenuEntry::Item { action, .. } if TrackerEntry::ALL.iter().any(|t| t.action() == action))).collect()
        };
        for (name, id, want) in &cases {
            let mac = row_menu_for(&s, *id, RowMenuHost::Mac).unwrap();
            let ipad = row_menu_for(&s, *id, RowMenuHost::InApp { tracker: true }).unwrap();
            let phone = row_menu_for(&s, *id, RowMenuHost::InApp { tracker: false }).unwrap();
            let expect: Vec<String> = want.iter().map(|e| e.action().to_string()).collect();
            assert_eq!(tracker_actions(&mac), expect, "{name}: the Mac");
            assert_eq!(tracker_actions(&ipad), expect, "{name}: the iPad");
            assert_eq!(tracker_actions(&phone), Vec::<String>::new(), "{name}: the iPhone gets none");
            assert_eq!(strip(ipad), phone, "{name}: the iPad's menu is the iPhone's plus the entry");
            let rec = s.get(*id).unwrap();
            let has_children = !s.ordered_children(*id).is_empty();
            assert_eq!(mac, row_menu(rec.kind, has_children, &tpls, false, None, None, *want), "{name}: the Mac's menu is the model's with the entry");
        }
    }

    /// Each entry says what it will DO, and doing it does that (the Pin / Unpin precedent, D13.13):
    /// `set_tracker_role(node, entry.role())` is accepted for every entry the menu offers, and the
    /// next open offers the opposite (Make ⇄ Remove) — on a divider nothing, since none is made a
    /// project or stage from the menu; one ⌘Z puts the earlier entry back.
    #[test]
    fn the_tracker_entry_says_what_it_will_do() {
        use TrackerEntry::*;
        let opposite = |e: TrackerEntry| match e {
            MakeProject => RemoveProject,
            RemoveProject => MakeProject,
            MakeStage => RemoveStage,
            RemoveStage => MakeStage,
            RemovePhase => MakePhase,
            MakePhase => RemovePhase,
        };
        let (mut s, cases) = tracker_tree();
        for (name, id, want) in cases {
            let Some(e) = want else { continue };
            s.set_tracker_role(id, e.role()).unwrap_or_else(|err| panic!("{name}: the store refused {e:?}: {err}"));
            if s.get(id).unwrap().kind == NodeKind::Line {
                assert_eq!(s.get(id).unwrap().tracker_role, None, "{name}: {e:?} cleared the divider's flag");
                assert_eq!(tracker_entry(&s, id), None, "{name}: a divider is made nothing from the menu");
                s.undo().unwrap();
                assert_eq!(tracker_entry(&s, id), Some(e), "{name}: ⌘Z");
                continue;
            }
            assert_eq!(tracker_entry(&s, id), Some(opposite(e)), "{name}: after {e:?}");
            assert_eq!(tracker_actions(&row_menu_for(&s, id, RowMenuHost::Mac).unwrap()), [opposite(e).action()], "{name}: the Mac's next open");
            s.undo().unwrap();
            assert_eq!(tracker_entry(&s, id), Some(e), "{name}: ⌘Z");
        }
    }

    /// The node changed between the open and the click — another window, a sync: the page still
    /// performs exactly what the item said, and the store refuses what no longer fits, leaving the
    /// node as it was (no flag, no bold), or takes a clear that is already true as a no-op. Harmless.
    #[test]
    fn a_stale_tracker_entry_is_refused_harmlessly() {
        let mut s = crate::store::Store::open_in_memory_for_tests();
        let p = s.append_root(NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        s.set_tracker_role(p, Some(TrackerRole::Project)).unwrap();
        let c = s.append_child(p, NodeKind::BulletPoint).unwrap().1.new_node.unwrap();
        s.set_text(c, "words".into(), None, None, None).unwrap();
        // Make Stage, read at the open; then the project is removed elsewhere before the click.
        assert_eq!(tracker_entry(&s, c), Some(TrackerEntry::MakeStage));
        s.set_tracker_role(p, None).unwrap();
        let before = s.get(c).unwrap().clone();
        assert!(s.set_tracker_role(c, TrackerEntry::MakeStage.role()).is_err(), "refused: no longer a project's child");
        assert!(*s.get(c).unwrap() == before, "the node is as it was");
        assert_eq!(tracker_entry(&s, c), None, "and the next open offers nothing");
        // Remove Project, read at the open; then cleared elsewhere: the same clear is a no-op.
        s.set_tracker_role(p, Some(TrackerRole::Project)).unwrap();
        assert_eq!(tracker_entry(&s, p), Some(TrackerEntry::RemoveProject));
        s.set_tracker_role(p, None).unwrap();
        let (delta, _) = s.set_tracker_role(p, TrackerEntry::RemoveProject.role()).unwrap();
        assert!(delta.ops.is_empty(), "a clear already true changes nothing");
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
    /// (`Some(false), Some(true)`, Phase 13) and NO Project Tracker entry: qa's stub maps a pinned or
    /// noted node's case itself, and, asked with `tracker: true` (the iPad page), inserts the node's
    /// tracker entry from `trackerItems` (D7) right before the case's first group or separator — and
    /// this pins that rule against the model: for every case and every entry, the insertion IS
    /// `row_menu(…, Some(entry))`, a line's case included. `trackerItems` holds the six entries,
    /// each item exactly the model's and its `role` exactly `TrackerEntry::role`'s raw string or
    /// null, which the page's `TRACKER_MENU_ROLES` is pinned to in `menuModel.test.ts`.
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
                serde_json::to_value(row_menu(kind, has_children, &list, true, Some(false), Some(true), None)).unwrap(),
                case["entries"],
                "row menu case {kind:?} children={has_children} templates={}",
                list.len()
            );
            covered.insert((format!("{kind:?}"), has_children, list.len()));
            // The stub's tracker rule (D7): the entry inserted before the first group or separator —
            // a divider's case too (its Select is above its separator in the in-app menu).
            for e in TrackerEntry::ALL {
                let mut want: Vec<serde_json::Value> = case["entries"].as_array().unwrap().clone();
                let at = want.iter().position(|x| x["kind"] == "group" || x["kind"] == "separator").expect("a break before Delete");
                want.insert(at, fixture["trackerItems"][e.action()]["entry"].clone());
                assert_eq!(
                    serde_json::to_value(row_menu(kind, has_children, &list, true, Some(false), Some(true), Some(e))).unwrap(),
                    serde_json::Value::Array(want),
                    "row menu case {kind:?} children={has_children} templates={} with {e:?}",
                    list.len()
                );
            }
        }
        let items = fixture["trackerItems"].as_object().expect("trackerItems");
        assert_eq!(items.len(), TrackerEntry::ALL.len(), "the six entries, no more");
        for e in TrackerEntry::ALL {
            let it = &items[e.action()];
            assert_eq!(it["entry"], serde_json::to_value(item(e.action(), e.label())).unwrap(), "{e:?}'s item");
            assert_eq!(it["role"], serde_json::to_value(e.role().map(TrackerRole::raw)).unwrap(), "{e:?}'s role");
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
