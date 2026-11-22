//! Prompt templates: the scaffolds a prompt's ⋯ menu fills its panel from, created and
//! edited IN THE APP (TopBar ▸ Templates ▸ the template editor).
//!
//! They live in the store's own SQLite file, in the `prompt_templates` table, so a save is
//! one statement and there is no file name to sanitize, no folder to watch and no second
//! copy to drift. (They used to be `.md` files in `<store dir>/Prompt Templates`, edited in
//! a desktop markdown editor and picked up by a Refresh button; that folder is no longer
//! read or written, and is left on disk exactly as it was.)
//!
//! SYNCED, as the protocol's second record type (FIELD_SET 3): a save or delete goes
//! through `Store::save_template` / `delete_template`, which write the row and its
//! `template_outbox` entry in one transaction, and the sync loop carries them beside the
//! nodes. What a template IS — the id alphabet, the limits, the text conventions — lives in
//! `promptflow_core::template`, because the hub enforces the same rules.
//!
//! `prompt-templates/` in the repo is what fills an EMPTY table, once: `build.rs` compiles
//! it in as `DEFAULTS`, and `seed` writes it the first time a store opens with this code.
//! Keyed on a settings flag rather than on the table being empty, so deleting every
//! template stays deleted — the same rule the folder followed. Every default is seeded at
//! the fixed `DEFAULT_TEMPLATE_CLOCK`, so two devices' untouched defaults are one record.

use promptflow_core::template::{is_safe_template_id, DEFAULT_TEMPLATE_CLOCK};
pub use promptflow_core::template::{normalize_body, validate, MAX_BODY_BYTES, MAX_NAME_CHARS};
use promptflow_core::wire::WireTemplate;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::HashMap;

include!(concat!(env!("OUT_DIR"), "/templates_generated.rs"));

/// One template, as the editor, the TopBar menu and the ⋯ submenu all see it.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    /// Opaque and COLON-FREE by construction: a seeded default's is its file stem (checked
    /// by `every_default_has_a_safe_id`), a new one's is a UUID, and one that arrived
    /// from the hub passed `promptflow_core::template::check`. Menu item ids embed it and
    /// `platform/desktop.rs` splits them on ':' — see `menu_action`.
    pub id: String,
    pub name: String,
    pub body: String,
    /// The clock the editor opened on. A save carries it back as its `base`, and a row
    /// that moved on since (an edit from another device) is a conflict, not an overwrite.
    pub updated_at: i64,
}

impl From<WireTemplate> for Template {
    fn from(t: WireTemplate) -> Self {
        Template {
            id: t.id,
            name: t.name,
            body: t.body,
            updated_at: t.updated_at,
        }
    }
}

/// What a save did, as the editor reads it.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SaveOutcome {
    /// Written (and queued for the hub).
    Saved { template: Template },
    /// The name and body already ARE the stored row: nothing written, nothing queued, and
    /// — the point — no fresh clock that would beat another device's edit.
    Unchanged { template: Template },
    /// The stored row moved on since the editor opened it (another device's edit, pulled
    /// in meanwhile). Nothing is written; the sheet says so.
    Conflict,
}

/// What an import did with the file's templates (`Store::import`), for the Settings notice.
/// An import never deletes one, so there is no count for that.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TemplateImport {
    /// Written — new here, or a stored row the file's name and body replaced — and queued
    /// for the hub as a save would be.
    pub imported: usize,
    /// Already exactly the stored row: nothing written.
    pub unchanged: usize,
    /// Not restorable (`archive::Imported::skipped_templates`).
    pub skipped: usize,
}

/// Set once the defaults have been written, so an emptied table is never refilled.
pub const SEEDED_KEY: &str = "promptTemplatesSeeded";
/// The folder era's `{id: name}` rename map. Read once, by `seed`, so a template the user
/// renamed keeps that name; never written again, and left in place.
pub const LEGACY_NAMES_KEY: &str = "promptTemplateNames";

/// Every template, sorted by name the way a person reads a list (case-insensitive), with
/// the id as the tiebreak so two of the same name keep a stable order between menus.
pub fn load(db: &Connection) -> Result<Vec<Template>, String> {
    let mut out: Vec<Template> = load_wire(db)?.into_iter().map(Template::from).collect();
    out.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(out)
}

pub fn get(db: &Connection, id: &str) -> Result<Option<Template>, String> {
    Ok(get_wire(db, id)?.map(Template::from))
}

/// Every row, whole, as the wire carries it.
pub fn load_wire(db: &Connection) -> Result<Vec<WireTemplate>, String> {
    let mut stmt = db
        .prepare("SELECT id, name, body, created_at, updated_at FROM prompt_templates")
        .map_err(|e| e.to_string())?;
    let out = stmt
        .query_map([], wire_row)
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    Ok(out)
}

pub fn get_wire(db: &Connection, id: &str) -> Result<Option<WireTemplate>, String> {
    db.query_row(
        "SELECT id, name, body, created_at, updated_at FROM prompt_templates WHERE id = ?1",
        [id],
        wire_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn wire_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<WireTemplate> {
    Ok(WireTemplate {
        id: row.get(0)?,
        name: row.get(1)?,
        body: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

/// Write `DEFAULTS` into the table the first time a store opens with this code, in ONE
/// transaction with the flag that stops it ever happening again. Returns how many it wrote.
///
/// A default's name is the user's rename from the folder era when there is one, else its
/// first-line `# ` heading, else its file stem made readable.
pub fn seed(db: &Connection, now: i64) -> Result<usize, String> {
    seed_from(db, DEFAULTS, now)
}

/// `seed`, over any list of `(file name, body)` — so a test can hand it a stem the
/// shipped list never has.
///
/// Every default is written at the FIXED `DEFAULT_TEMPLATE_CLOCK`, `createdAt` and
/// `updatedAt` both, so every device's untouched copy is the same record and a fresh seed
/// can never beat an edited copy or resurrect a deleted one on the hub. The one exception
/// is a folder-era rename, which is a user's edit: it stamps `updatedAt = now` (and still
/// keeps `createdAt` at the fixed clock, so the record's birth agrees everywhere). A stem
/// that is not a safe id is SKIPPED, never re-keyed — a random id would differ per device,
/// and two devices' copies of one default would be two templates.
fn seed_from(db: &Connection, defaults: &[(&str, &str)], now: i64) -> Result<usize, String> {
    let seeded: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [SEEDED_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if seeded.is_some() {
        return Ok(0);
    }
    let legacy: HashMap<String, String> = db
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [LEGACY_NAMES_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut n = 0;
    for (file, raw) in defaults {
        let stem = file.rsplit_once('.').map_or(*file, |(s, _)| s);
        // `every_default_has_a_safe_id_and_survives_validation` keeps this unreachable for
        // the shipped list.
        if !is_safe_template_id(stem) {
            eprintln!("prompt templates: skipping {file}: its stem is not a safe id");
            continue;
        }
        let body = normalize_body(raw);
        let renamed = legacy_name(stem, &legacy).is_some();
        let name = seed_name(stem, &body, &legacy);
        // A default that fails its own validation would be written and then be unsavable
        // from the editor; the same test keeps this unreachable.
        let Ok((name, body)) = validate(&name, &body) else {
            continue;
        };
        let updated_at = if renamed { now } else { DEFAULT_TEMPLATE_CLOCK };
        tx.execute(
            "INSERT OR IGNORE INTO prompt_templates (id, name, body, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![stem, name, body, DEFAULT_TEMPLATE_CLOCK, updated_at],
        )
        .map_err(|e| e.to_string())?;
        n += 1;
    }
    tx.execute(
        "INSERT INTO settings (key, value) VALUES (?1, '1')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [SEEDED_KEY],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(n)
}

/// The folder era's rename of a default, when it has a usable one.
fn legacy_name<'a>(stem: &str, legacy: &'a HashMap<String, String>) -> Option<&'a str> {
    legacy.get(stem).map(|v| v.trim()).filter(|v| !v.is_empty())
}

fn seed_name(stem: &str, body: &str, legacy: &HashMap<String, String>) -> String {
    if let Some(v) = legacy_name(stem, legacy) {
        return clip(v);
    }
    let first = body.lines().next().unwrap_or("");
    if let Some(h) = first.strip_prefix("# ").map(str::trim).filter(|h| !h.is_empty()) {
        return clip(h);
    }
    let spaced: String = stem
        .chars()
        .map(|c| if c == '-' || c == '_' { ' ' } else { c })
        .collect();
    let spaced = spaced.trim();
    clip(if spaced.is_empty() { stem } else { spaced })
}

fn clip(name: &str) -> String {
    name.chars().take(MAX_NAME_CHARS).collect::<String>().trim_end().to_string()
}

/// A name as an NSMenu item title. On macOS muda treats a lone `&` as a mnemonic marker
/// and eats it, so it has to be doubled — and "Discuss & Plan" is exactly the kind of name
/// a template gets.
pub fn menu_label(name: &str) -> String {
    name.replace('&', "&&")
}

/// The ⋯ submenu action for a template: `tpl-<id>`. `id` is colon-free (see `Template`),
/// which is what keeps `platform/desktop.rs`'s `splitn(4, ':')` parse of
/// `pf-row:<action>:<window>:<node>` intact.
pub fn menu_action(id: &str) -> String {
    format!("tpl-{id}")
}

/// The TopBar Templates menu's CONTENTS, as `(action, label)` — pure, so `cargo test` can
/// pin them without an NSMenu. One `edit-<id>` per template, then `new`. Item ids are
/// `pf-tpl:<window>:<action>`, parsed with `splitn(3, ':')`, so the action is the LAST
/// field and a colon in it could not misroute the event — but the ids are colon-free
/// anyway, and the test says so.
pub fn topbar_menu_items(templates: &[Template]) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = templates
        .iter()
        .map(|t| (format!("edit-{}", t.id), menu_label(&t.name)))
        .collect();
    out.push(("new".into(), "New Template…".into()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        crate::persist::open_in_memory().unwrap()
    }

    fn names(db: &Connection) -> Vec<String> {
        load(db).unwrap().into_iter().map(|t| t.name).collect()
    }

    /// A row as a save would leave it — the save path itself is the Store's (and its
    /// tests are there); these are about the table, the seed and the menus.
    fn put(db: &Connection, id: &str, name: &str, body: &str, at: i64) {
        db.execute(
            "INSERT INTO prompt_templates (id, name, body, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, body=excluded.body,
               updated_at=excluded.updated_at",
            params![id, name, body, at],
        )
        .unwrap();
    }

    /// If this fails, `prompt-templates/` was not committed: a fresh clone that lacks it
    /// builds an empty table rather than failing to compile.
    #[test]
    fn a_new_store_is_seeded_with_both_shipped_templates() {
        let db = db();
        assert_eq!(seed(&db, 999_999).unwrap(), 2);
        let all = load(&db).unwrap();
        assert_eq!(
            all.iter().map(|t| (t.id.as_str(), t.name.as_str())).collect::<Vec<_>>(),
            [
                ("New-Feature-Discuss-Plan", "New Feature: Discuss & Plan"),
                ("New-Feature-Plan", "New Feature: Plan"),
            ]
        );
        let plan = &all[1];
        assert!(plan.body.starts_with("# New Feature: Plan\n\n/plan-with-me ___"));
        // It must exercise the markdown renderer, or picking it demonstrates nothing.
        assert!(plan.body.contains("\n## Context & Current Problem"));
        assert!(plan.body.contains("\n1. Answer the questions"));
        // The file's own trailing newline is a convention, not a blank last line.
        assert!(!plan.body.ends_with('\n'));
        // The FIXED clock, never `now`: every device's untouched default is the same
        // record, which can never beat an edit or a delete of it on the hub.
        for t in load_wire(&db).unwrap() {
            assert_eq!((t.created_at, t.updated_at), (DEFAULT_TEMPLATE_CLOCK, DEFAULT_TEMPLATE_CLOCK), "{}", t.id);
            assert!(promptflow_core::template::check(&t).is_ok(), "{}: the hub would refuse it", t.id);
        }
    }

    /// Two stores seeded at different instants hold byte-identical defaults.
    #[test]
    fn two_stores_seed_the_same_records() {
        let (a, b) = (db(), db());
        seed(&a, 1_000).unwrap();
        seed(&b, 9_000_000).unwrap();
        assert_eq!(load_wire(&a).unwrap().len(), 2);
        let mut wa = load_wire(&a).unwrap();
        let mut wb = load_wire(&b).unwrap();
        wa.sort_by(|x, y| x.id.cmp(&y.id));
        wb.sort_by(|x, y| x.id.cmp(&y.id));
        assert_eq!(wa, wb);
    }

    /// An unsafe stem is skipped, never re-keyed: a random id would be a different
    /// template on every device.
    #[test]
    fn a_default_with_an_unsafe_stem_is_skipped_never_given_a_random_id() {
        let db = db();
        let n = seed_from(&db, &[("Has Space.md", "# A"), ("a:b.md", "# B"), ("Fine.md", "# C")], 5).unwrap();
        assert_eq!(n, 1);
        let ids: Vec<String> = load(&db).unwrap().into_iter().map(|t| t.id).collect();
        assert_eq!(ids, ["Fine"]);
    }

    /// The whole point of the flag: deleting every template must stick.
    #[test]
    fn an_emptied_table_is_never_seeded_again() {
        let db = db();
        seed(&db, 1).unwrap();
        db.execute("DELETE FROM prompt_templates", []).unwrap();
        assert_eq!(seed(&db, 2).unwrap(), 0);
        assert!(load(&db).unwrap().is_empty());
    }

    #[test]
    fn an_edited_default_is_never_overwritten_by_a_reseed() {
        let db = db();
        seed(&db, 1).unwrap();
        put(&db, "New-Feature-Plan", "Mine", "# Mine", 2);
        seed(&db, 3).unwrap();
        let t = get(&db, "New-Feature-Plan").unwrap().unwrap();
        assert_eq!((t.name.as_str(), t.body.as_str()), ("Mine", "# Mine"));
    }

    /// A rename made in the folder era's Settings sheet survives the move into the table
    /// — and, being a user's edit, it is stamped `now` (the birth stays the fixed clock).
    #[test]
    fn the_folder_eras_renames_carry_over() {
        let db = db();
        db.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)",
            params![
                LEGACY_NAMES_KEY,
                r#"{"New-Feature-Discuss-Plan":"New Feature: Discuss + Plan","New-Feature-Plan":"  "}"#
            ],
        )
        .unwrap();
        seed(&db, 7_000).unwrap();
        // A blank override was the folder era's "reset", so the heading wins there.
        assert_eq!(names(&db), ["New Feature: Discuss + Plan", "New Feature: Plan"]);
        let renamed = get_wire(&db, "New-Feature-Discuss-Plan").unwrap().unwrap();
        assert_eq!((renamed.created_at, renamed.updated_at), (DEFAULT_TEMPLATE_CLOCK, 7_000));
        let plain = get_wire(&db, "New-Feature-Plan").unwrap().unwrap();
        assert_eq!((plain.created_at, plain.updated_at), (DEFAULT_TEMPLATE_CLOCK, DEFAULT_TEMPLATE_CLOCK));
    }

    #[test]
    fn a_corrupt_legacy_rename_row_does_not_stop_the_seed() {
        let db = db();
        db.execute(
            "INSERT INTO settings (key, value) VALUES (?1, 'not json')",
            [LEGACY_NAMES_KEY],
        )
        .unwrap();
        assert_eq!(seed(&db, 1).unwrap(), 2);
    }

    #[test]
    fn every_default_has_a_safe_id_and_survives_validation() {
        for (file, raw) in DEFAULTS {
            let stem = file.rsplit_once('.').map_or(*file, |(s, _)| s);
            assert!(is_safe_template_id(stem), "{file}: stem is not a safe menu id");
            let name = seed_name(stem, &normalize_body(raw), &HashMap::new());
            assert!(validate(&name, raw).is_ok(), "{file} would be unsavable");
        }
    }

    #[test]
    fn templates_sort_by_name_whatever_the_case() {
        let db = db();
        for (i, name) in ["zebra", "Apple", "mango"].iter().enumerate() {
            put(&db, &format!("t{i}"), name, "x", 1);
        }
        assert_eq!(names(&db), ["Apple", "mango", "zebra"]);
    }

    /// The editor's shape carries the clock it opened on — the `base` of its next save.
    #[test]
    fn a_template_carries_its_clock_to_the_editor() {
        let db = db();
        put(&db, "t", "T", "x", 4_242);
        assert_eq!(get(&db, "t").unwrap().unwrap().updated_at, 4_242);
    }

    #[test]
    fn a_seeded_name_falls_back_from_rename_to_heading_to_stem() {
        let none = HashMap::new();
        assert_eq!(seed_name("a-b", "# Title\nx", &none), "Title");
        assert_eq!(seed_name("a-b", "#Title\nx", &none), "a b");
        assert_eq!(seed_name("a-b", "## Sub\nx", &none), "a b");
        assert_eq!(seed_name("---", "x", &none), "---");
        let ov: HashMap<String, String> = [("a-b".to_string(), " Mine ".to_string())].into();
        assert_eq!(seed_name("a-b", "# Title", &ov), "Mine");
        assert_eq!(seed_name("a-b", &format!("# {}", "é".repeat(90)), &none).chars().count(), MAX_NAME_CHARS);
    }

    /// muda eats a lone `&` as a mnemonic marker on macOS.
    #[test]
    fn menu_labels_double_the_ampersand() {
        assert_eq!(menu_label("Context & Problem"), "Context && Problem");
        assert_eq!(menu_label("plain"), "plain");
        assert_eq!(menu_label("A & B & C"), "A && B && C");
    }

    #[test]
    fn the_topbar_menu_lists_every_template_then_new() {
        let db = db();
        seed(&db, 1).unwrap();
        let made = "0b9c6f1e-1111-4111-8111-111111111111";
        put(&db, made, "A & B", "x", 1);
        let items = topbar_menu_items(&load(&db).unwrap());
        assert_eq!(
            items,
            vec![
                (format!("edit-{made}"), "A && B".to_string()),
                ("edit-New-Feature-Discuss-Plan".into(), "New Feature: Discuss && Plan".into()),
                ("edit-New-Feature-Plan".into(), "New Feature: Plan".into()),
                ("new".into(), "New Template…".into()),
            ]
        );
    }

    /// An empty table still offers a way to make one.
    #[test]
    fn an_empty_topbar_menu_still_offers_new() {
        assert_eq!(topbar_menu_items(&[]), vec![("new".into(), "New Template…".into())]);
    }

    /// Every item must come back out of `platform/desktop.rs`'s parse intact, or the selection is
    /// routed to a window that does not exist and nothing happens. (A NAME may hold a
    /// colon; only the id reaches the item id.)
    #[test]
    fn every_topbar_item_survives_the_menu_route() {
        let db = db();
        seed(&db, 1).unwrap();
        put(&db, "0b9c6f1e-2222-4222-8222-222222222222", "a:b", "x", 1);
        for (action, _) in topbar_menu_items(&load(&db).unwrap()) {
            assert!(!action.contains(':'), "`{action}` has a colon");
            let item = format!("pf-tpl:w12:{action}");
            let parts: Vec<&str> = item.splitn(3, ':').collect();
            assert_eq!(parts, ["pf-tpl", "w12", action.as_str()]);
        }
    }
}
