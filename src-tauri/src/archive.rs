use crate::model::{NodeKind, NodeRec, Stage, TrackerRole};
use crate::store::Store;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// File export / import — the SAME versioned JSON document the SwiftUI app writes
/// (`promptflow.outline`, ISO-8601 dates, kind raw strings, nesting = parenthood), so
/// outlines migrate losslessly between the two apps in both directions.

fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(|| DateTime::from_timestamp(0, 0).unwrap())
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn parse_iso(s: &str) -> i64 {
    DateTime::parse_from_rfc3339(s)
        .map(|d| d.timestamp_millis())
        .unwrap_or_else(|_| crate::model::now_ms())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct NodeExport {
    pub uuid: Uuid,
    pub text: String,
    pub note: String,
    pub kind: String,
    #[serde(rename = "isCompleted")]
    pub is_completed: bool,
    #[serde(rename = "isCollapsed")]
    pub is_collapsed: bool,
    #[serde(rename = "boldRanges")]
    pub bold_ranges: Vec<i64>,
    /// Only written when non-empty so style-free documents stay byte-identical to
    /// the SwiftUI app's format (which has no italic/underline); its JSONDecoder
    /// ignores unknown keys, so styled exports still import there (styles dropped).
    #[serde(rename = "italicRanges", default, skip_serializing_if = "Vec::is_empty")]
    pub italic_ranges: Vec<i64>,
    #[serde(rename = "underlineRanges", default, skip_serializing_if = "Vec::is_empty")]
    pub underline_ranges: Vec<i64>,
    /// The ⌘⇧F focus-pane membership. Same only-when-set rule as the style arrays:
    /// highlight-free documents stay byte-identical to the SwiftUI format, and its
    /// JSONDecoder ignores the key where present.
    #[serde(rename = "isHighlighted", default, skip_serializing_if = "is_false")]
    pub is_highlighted: bool,
    /// The exporting DEVICE's focus-pane position (0-based). The pane's order is
    /// device-local (`pf.focusOrder`), and import mints fresh ids, so the file is the
    /// only way order survives an export/import round trip. Written only for ranked
    /// nodes; import sorts by it, ties falling back to document order.
    #[serde(rename = "focusRank", default, skip_serializing_if = "Option::is_none")]
    pub focus_rank: Option<i64>,
    /// The focus pane's stage. Written only when it is not the default, on the same
    /// byte-compat rule as everything above. Unlike `focusRank` it is NOT gated on the
    /// highlight: every node keeps its own stage while it is out of the pane, so an
    /// un-pinned node's stage is real data and has to survive a backup.
    #[serde(default, skip_serializing_if = "Stage::is_default")]
    pub stage: Stage,
    /// The stage selector's remembered Building/Executing choice — written only when the
    /// node chose Executing, on the same rule, and kept with the stage for the same reason.
    #[serde(rename = "prefersExecuting", default, skip_serializing_if = "is_false")]
    pub prefers_executing: bool,
    /// The Project Tracker flag (`TrackerRole`: `project`, `stage` or `notPhase`; D2) — the
    /// flag the node HOLDS, counting or dormant, never what it means where the node sits
    /// (a phase is derived, so no node ever writes one). Written only when set, on the same
    /// byte-compat rule, so a document without roles is byte for byte what it was before
    /// roles existed; decoded leniently (`TrackerRole::lenient`), so `null`, `"phase"` or a
    /// role this build does not know imports as no role rather than failing the file. Not
    /// gated on anything, like `stage`: an archived stage keeps its flag for a restore.
    #[serde(
        rename = "trackerRole",
        default,
        deserialize_with = "TrackerRole::lenient",
        skip_serializing_if = "Option::is_none"
    )]
    pub tracker_role: Option<TrackerRole>,
    pub position: i64,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "completedAt", skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    pub children: Vec<NodeExport>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct OutlineDocument {
    pub format: String,
    pub version: i64,
    #[serde(rename = "exportedAt")]
    pub exported_at: String,
    pub roots: Vec<NodeExport>,
    /// Every prompt template, as the sync wire carries one (`{id, name, body, createdAt,
    /// updatedAt}`, clocks in epoch ms). Only the WHOLE-store documents write it — the
    /// export and the pre-join backup (`whole_store_document`) — and only when there is
    /// one, on the style arrays' byte-compat rule: a template-free document is the SwiftUI
    /// app's format exactly, and its JSONDecoder ignores the key where present. Decoded
    /// leniently (`lenient_templates`): an entry that is not a template is kept as
    /// `Unreadable`, for import to skip and count, never failing the whole file.
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "lenient_templates"
    )]
    pub templates: Vec<TemplateEntry>,
}

/// One entry of a document's `templates` array.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum TemplateEntry {
    Template(promptflow_core::wire::WireTemplate),
    /// Not a template at all (a missing field, a clock that is not an integer, a
    /// `templates` value that is not even an array). Kept only so import can count it.
    Unreadable(serde_json::Value),
}

fn lenient_templates<'de, D>(d: D) -> Result<Vec<TemplateEntry>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde_json::Value;
    let entry = |v: Value| match serde_json::from_value(v.clone()) {
        Ok(t) => TemplateEntry::Template(t),
        Err(_) => TemplateEntry::Unreadable(v),
    };
    Ok(match Value::deserialize(d)? {
        Value::Null => Vec::new(),
        Value::Array(items) => items.into_iter().map(entry).collect(),
        other => vec![TemplateEntry::Unreadable(other)],
    })
}

pub const FORMAT_ID: &str = "promptflow.outline";
pub const CURRENT_VERSION: i64 = 1;

fn is_false(b: &bool) -> bool {
    !*b
}

fn export_node(
    store: &Store,
    id: Uuid,
    collapsed: &HashSet<Uuid>,
    ranks: &HashMap<Uuid, i64>,
    seen: &mut HashSet<Uuid>,
) -> Option<NodeExport> {
    if !seen.insert(id) {
        return None; // cycle guard
    }
    let rec = store.get(id)?.clone();
    let children = store
        .ordered_children(id)
        .into_iter()
        .filter_map(|c| export_node(store, c, collapsed, ranks, seen))
        .collect();
    Some(NodeExport {
        uuid: rec.id,
        text: rec.text,
        note: rec.note,
        kind: rec.kind.raw().to_string(),
        is_completed: rec.is_completed,
        is_collapsed: collapsed.contains(&id),
        bold_ranges: rec.bold_ranges,
        italic_ranges: rec.italic_ranges,
        underline_ranges: rec.underline_ranges,
        is_highlighted: rec.is_highlighted,
        // Rank only what is highlighted: the pane's order can briefly name a node
        // un-⌘⇧F'd in another window (the exporting window's copy is only as fresh as
        // its last reconcile), and a rank without the flag imports as a phantom order
        // entry that desyncs the pane's order==members drag invariant.
        focus_rank: if rec.is_highlighted {
            ranks.get(&id).copied()
        } else {
            None
        },
        stage: rec.stage,
        prefers_executing: rec.prefers_executing,
        tracker_role: rec.tracker_role,
        position: rec.position,
        created_at: iso(rec.created_at),
        updated_at: iso(rec.updated_at),
        completed_at: rec.completed_at.map(iso),
        children,
    })
}

/// Build the document from specific roots (Clear Completed archives units, the full
/// export passes every root). `with_focus_ranks` writes each pinned node's place in the
/// focus pane as the file's dense 0-based `focusRank` (the format other builds and the
/// SwiftUI app read); the archive paths pass false — a deleted unit has no pane place.
pub fn document(
    store: &Store,
    roots: &[Uuid],
    collapsed: &HashSet<Uuid>,
    with_focus_ranks: bool,
) -> OutlineDocument {
    let ranks: HashMap<Uuid, i64> = if with_focus_ranks {
        store
            .focus_members()
            .into_iter()
            .enumerate()
            .map(|(i, id)| (id, i as i64))
            .collect()
    } else {
        HashMap::new()
    };
    let mut seen = HashSet::new();
    OutlineDocument {
        format: FORMAT_ID.into(),
        version: CURRENT_VERSION,
        exported_at: iso(crate::model::now_ms()),
        roots: roots
            .iter()
            .filter_map(|r| export_node(store, *r, collapsed, &ranks, &mut seen))
            .collect(),
        templates: Vec::new(),
    }
}

/// The WHOLE store as one document — Settings ▸ Data ▸ Export, and the backup a Join
/// writes before it wipes: the given roots with each pinned node's focus rank, plus every
/// prompt template (by name, so two exports diff cleanly). The archive paths (Clear
/// Completed, the auto-archive sweep) build theirs with `document` and carry none: they
/// hold deleted units, and archiving one deletes no template.
pub fn whole_store_document(
    store: &Store,
    roots: &[Uuid],
    collapsed: &HashSet<Uuid>,
) -> Result<OutlineDocument, String> {
    let mut templates = store.templates_wire()?;
    templates.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(OutlineDocument {
        templates: templates.into_iter().map(TemplateEntry::Template).collect(),
        ..document(store, roots, collapsed, true)
    })
}

/// Settings ▸ Data ▸ Export: the whole store, as the file's text.
pub fn export_json(store: &Store, collapsed: &HashSet<Uuid>) -> Result<String, String> {
    encode(&whole_store_document(store, &store.roots(), collapsed)?)
}

/// A document decomposed for import: the records plus the two pieces of per-window /
/// per-device state the file carries, already mapped to the FRESH ids, and the file's
/// prompt templates.
pub struct Imported {
    pub recs: Vec<NodeRec>,
    /// Ids that should seed the importing window's collapsed set.
    pub collapsed: Vec<Uuid>,
    /// The file's templates that can be restored, in their STORED form (`validate`'s
    /// trimmed name and normalized body — what a save of the same text would store) and
    /// under the file's own ids. Unlike the nodes' they are KEPT: a template's id is its
    /// identity on every device (a default's is its file stem), and restoring one must
    /// update that template, not mint a second copy of it.
    pub templates: Vec<promptflow_core::wire::WireTemplate>,
    /// The file's template entries that cannot be: unreadable, an id that is not
    /// `is_safe_template_id` (a colon would break the menu ids it reaches), a name or
    /// body `validate` refuses, or an id an earlier entry already took (the first wins).
    pub skipped_templates: usize,
}

/// Flatten a document into fresh records (FRESH ids, like the SwiftUI app's import —
/// reusing file ids could collide with live nodes), and sort its templates into the ones
/// that can be restored and a count of the rest (see `Imported`).
pub fn to_records(doc: &OutlineDocument) -> Imported {
    let mut out = Vec::new();
    let mut collapsed = Vec::new();
    let mut ranked: Vec<(i64, Uuid)> = Vec::new();
    let mut unranked: Vec<Uuid> = Vec::new();
    fn walk(
        e: &NodeExport,
        parent: Option<Uuid>,
        out: &mut Vec<NodeRec>,
        collapsed: &mut Vec<Uuid>,
        ranked: &mut Vec<(i64, Uuid)>,
        unranked: &mut Vec<Uuid>,
    ) {
        let mut rec = NodeRec::new(
            e.text.clone(),
            NodeKind::from_raw(&e.kind),
            parent,
            e.position,
        );
        rec.note = e.note.clone();
        rec.is_completed = e.is_completed;
        rec.is_collapsed = e.is_collapsed;
        rec.bold_ranges = e.bold_ranges.clone();
        rec.italic_ranges = e.italic_ranges.clone();
        rec.underline_ranges = e.underline_ranges.clone();
        rec.is_highlighted = e.is_highlighted;
        rec.stage = e.stage;
        rec.prefers_executing = e.prefers_executing;
        // Kept exactly as the file has it, and never bolded: an import is no gesture, so
        // D6 does not run on one (`Store::import` commits through `commit_plan`).
        rec.tracker_role = e.tracker_role;
        rec.created_at = parse_iso(&e.created_at);
        rec.updated_at = parse_iso(&e.updated_at);
        rec.completed_at = e.completed_at.as_deref().map(parse_iso);
        let id = rec.id;
        if e.is_collapsed {
            collapsed.push(id);
        }
        // The highlight gate mirrors the exporter's: a hand-edited file carrying a
        // rank without the flag must not seed a phantom id into every window's order.
        if e.is_highlighted {
            match e.focus_rank {
                Some(r) => ranked.push((r, id)),
                None => unranked.push(id),
            }
        }
        out.push(rec);
        for c in &e.children {
            walk(c, Some(id), out, collapsed, ranked, unranked);
        }
    }
    for r in &doc.roots {
        walk(r, None, &mut out, &mut collapsed, &mut ranked, &mut unranked);
    }
    // Stable, so duplicate ranks (a hand-edited file) fall back to document order.
    ranked.sort_by_key(|(r, _)| *r);
    // The pane's order rides the nodes: EVERY pinned record gets a place — the ranked
    // ones in rank order, then any pinned without a rank (a file from before ranks, or a
    // Clear Completed archive) in document order — as (k+1)·GAP. Import mints fresh
    // nodes, so placing them clobbers nothing, and leaving any unplaced would put the
    // next pin above them and force a renumber on the first drag.
    let index: HashMap<Uuid, usize> = out.iter().enumerate().map(|(i, r)| (r.id, i)).collect();
    let placed = ranked.into_iter().map(|(_, id)| id).chain(unranked);
    for (k, id) in placed.enumerate() {
        out[index[&id]].focus_position = Some((k as i64 + 1) * crate::model::GAP);
    }
    let (templates, skipped_templates) = restorable_templates(&doc.templates);
    Imported {
        recs: out,
        collapsed,
        templates,
        skipped_templates,
    }
}

fn restorable_templates(
    entries: &[TemplateEntry],
) -> (Vec<promptflow_core::wire::WireTemplate>, usize) {
    use promptflow_core::template::{is_safe_template_id, validate};
    let mut ok = Vec::new();
    let mut ids = HashSet::new();
    let mut skipped = 0;
    for entry in entries {
        let TemplateEntry::Template(t) = entry else {
            skipped += 1;
            continue;
        };
        let valid = validate(&t.name, &t.body)
            .ok()
            .filter(|_| is_safe_template_id(&t.id) && !ids.contains(&t.id));
        match valid {
            Some((name, body)) => {
                ids.insert(t.id.clone());
                ok.push(promptflow_core::wire::WireTemplate {
                    name,
                    body,
                    ..t.clone()
                });
            }
            None => skipped += 1,
        }
    }
    (ok, skipped)
}

/// What Settings ▸ Data ▸ Import Outline… did.
pub struct ImportReport {
    pub delta: crate::store::Delta,
    pub nodes: usize,
    pub collapsed: Vec<Uuid>,
    pub templates: crate::templates::TemplateImport,
}

/// Settings ▸ Data ▸ Import Outline…: replace the outline with the file's and restore its
/// templates (`Store::import` — added or updated, never deleted).
pub fn import_json(store: &mut Store, json: &str) -> Result<ImportReport, String> {
    let Imported {
        recs,
        collapsed,
        templates,
        skipped_templates,
    } = to_records(&decode(json)?);
    let nodes = recs.len();
    let (delta, mut counts) = store.import(recs, templates)?;
    counts.skipped = skipped_templates;
    Ok(ImportReport {
        delta,
        nodes,
        collapsed,
        templates: counts,
    })
}

pub fn encode(doc: &OutlineDocument) -> Result<String, String> {
    serde_json::to_string_pretty(doc).map_err(|e| e.to_string())
}

pub fn decode(json: &str) -> Result<OutlineDocument, String> {
    let doc: OutlineDocument = serde_json::from_str(json).map_err(|e| e.to_string())?;
    if doc.format != FORMAT_ID {
        return Err(format!("not a {FORMAT_ID} document"));
    }
    Ok(doc)
}

// MARK: Archiver (completed-task hygiene)

/// Retention for auto-archive: completed units older than this age out. Read only by the
/// desktop's launch sweep — mobile never auto-archives.
#[cfg_attr(mobile, allow(dead_code))]
pub const RETENTION_MS: i64 = 3 * 24 * 60 * 60 * 1000;

/// The top-most COMPLETED nodes whose ENTIRE subtree qualifies (all completed, and —
/// when a threshold is given — every completedAt on/before it), as whole units. The
/// walk descends only THROUGH incomplete nodes to reach completed units below, and
/// never slices a partial subtree. Pure; shared by the manual and auto paths.
///
/// The age-gated sweep (`Some`, the desktop's launch sweep) never takes a completed
/// Project Tracker STAGE or PHASE that counts (`tracker::derive`) — a unit rooted at one
/// stays whole, subtree and all: a completed phase keeps its green chevron in its lane
/// (D5), a completed stage keeps its lane, and neither may vanish from every device
/// three days later and renumber the rest (D4). Completed rows under an OPEN phase are
/// no part of the tracker and age out as before, and a whole completed PROJECT root
/// still ages out as one unit, as any completed root does. Clear Completed (`None`),
/// which the user asks for, takes them all as before.
pub fn collect(store: &Store, older_than_ms: Option<i64>) -> Vec<Uuid> {
    fn qualifies(store: &Store, id: Uuid, older: Option<i64>, seen: &mut HashSet<Uuid>) -> bool {
        if !seen.insert(id) {
            return false; // cycle: treat as not qualifying
        }
        let Some(rec) = store.get(id) else {
            return false;
        };
        if !rec.is_completed {
            return false;
        }
        if let Some(t) = older {
            match rec.completed_at {
                Some(at) if at <= t => {}
                // Legacy completed nodes have no stamp — the manual path (older=None)
                // collects them; the auto sweep never does.
                _ => return false,
            }
        }
        store
            .ordered_children(id)
            .into_iter()
            .all(|c| qualifies(store, c, older, seen))
    }

    // What the sweep must spare: the counting stages and phases (read once, only for it).
    let spared = older_than_ms.map(|_| promptflow_core::tracker::derive(store));
    let is_spared = |id: Uuid| {
        spared.as_ref().is_some_and(|t| {
            matches!(
                t.role(id).map(promptflow_core::tracker::EffectiveRole::kind),
                Some(promptflow_core::tracker::RoleKind::Stage | promptflow_core::tracker::RoleKind::Phase)
            )
        })
    };

    let mut units = Vec::new();
    let mut stack: Vec<Uuid> = store.roots().into_iter().rev().collect();
    while let Some(id) = stack.pop() {
        let mut seen = HashSet::new();
        if qualifies(store, id, older_than_ms, &mut seen) {
            // A whole unit — don't descend further; and a spared one stays whole too.
            if !is_spared(id) {
                units.push(id);
            }
            continue;
        }
        // A node whose whole subtree is completed IS a unit; it just isn't old enough
        // yet. Descending into it would archive (and DELETE) the children that have
        // aged out while the parent stays on screen — slicing the very unit this
        // function promises to take whole. Leave it for a later sweep, when the newest
        // stamp in it has aged out too and it qualifies as one piece.
        if older_than_ms.is_some() && qualifies(store, id, None, &mut HashSet::new()) {
            continue;
        }
        // Descend THROUGH this node to reach completed units below it.
        for c in store.ordered_children(id).into_iter().rev() {
            stack.push(c);
        }
    }
    units
}

/// Where archive files land: `<store dir>/Archive`.
pub fn archive_dir(store_path: &Path) -> PathBuf {
    store_path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Archive")
}

/// Write an archive document to a timestamped file; returns the path. Backup-first:
/// callers only delete after this succeeds.
///
/// The stamp resolves only to the SECOND, and two archives can share one wall-clock
/// second (the launch+4s sweep landing with a manual Clear Completed) — or the same
/// repeated hour on a DST fall-back. A plain truncating `fs::write` would silently
/// destroy the earlier backup, whose nodes are deleted from the store right after — the
/// one case the backup-first guarantee must never allow. So open with `create_new` and
/// disambiguate with a counter: a collision makes a NEW file instead of overwriting one.
pub fn write_archive(dir: &Path, doc: &OutlineDocument) -> Result<PathBuf, String> {
    write_new(dir, "PromptFlow Archive ", &encode(doc)?)
}

/// What a Join writes before it wipes anything — `whole_store_document`, the same
/// document as an export, outline AND templates — to `<dir>/pre-join-<ts>.json`; returns
/// the path. Settings ▸ Data ▸ Import Outline… restores both from it. The Join aborts,
/// touching nothing, if this fails.
pub fn write_pre_join(dir: &Path, doc: &OutlineDocument) -> Result<PathBuf, String> {
    write_new(dir, "pre-join-", &encode(doc)?)
}

/// A NEW file `<prefix><local timestamp>.json` (or `… (n).json`) in `dir` — never over
/// an existing one, see `write_archive`.
fn write_new(dir: &Path, prefix: &str, json: &str) -> Result<PathBuf, String> {
    use std::io::Write;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S");
    for n in 0..1000 {
        let name = if n == 0 {
            format!("{prefix}{stamp}.json")
        } else {
            format!("{prefix}{stamp} ({n}).json")
        };
        let path = dir.join(name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut f) => {
                f.write_all(json.as_bytes()).map_err(|e| e.to_string())?;
                // On disk before the caller deletes what it holds: a Join's wipe and a
                // Clear Completed commit right after this returns, and the store runs WAL
                // with synchronous=NORMAL, so without these a power loss could keep the
                // delete and lose the backup. The directory too, for the new entry.
                f.sync_all().map_err(|e| e.to_string())?;
                if let Ok(d) = std::fs::File::open(dir) {
                    let _ = d.sync_all();
                }
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("could not find a free archive filename".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{now_ms, GAP};
    use crate::store::Store;
    use promptflow_core::tracker::{self, EffectiveRole};

    #[test]
    fn document_round_trips() {
        let mut s = Store::open_in_memory_for_tests();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "root A".into(), Some(vec![0, 4]), Some(vec![5, 2]), None).unwrap();
        let (_, b) = s.append_child(a, NodeKind::Checkbox).unwrap();
        let b = b.new_node.unwrap();
        s.set_text(b, "child B".into(), None, None, None).unwrap();
        s.set_note(b, "a note".into()).unwrap();
        s.toggle_completed(b).unwrap();
        s.set_highlighted(a, true).unwrap();
        s.set_highlighted(b, true).unwrap();
        // Executing, then on to Deploying: the stage AND the remembered choice both travel.
        s.set_stage(a, Stage::Executing).unwrap();
        s.set_stage(a, Stage::Deploying).unwrap();

        // Pane order REVERSED from document order (b dragged to the top), so the round
        // trip proves the rank carried the order rather than the walk reproducing it.
        s.move_focus(b, None).unwrap();
        let roots = s.roots();
        let doc = document(&s, &roots, &HashSet::from([a]), true);
        let json = encode(&doc).unwrap();
        let parsed = decode(&json).unwrap();
        let Imported { recs, collapsed, .. } = to_records(&parsed);
        assert_eq!(recs.len(), 2);
        assert_eq!(collapsed.len(), 1);
        let ra = recs.iter().find(|r| r.text == "root A").unwrap();
        let rb = recs.iter().find(|r| r.text == "child B").unwrap();
        assert_eq!(ra.bold_ranges, vec![0, 4]);
        assert_eq!(ra.italic_ranges, vec![5, 2]);
        assert!(rb.italic_ranges.is_empty() && rb.underline_ranges.is_empty());
        assert_eq!(rb.parent, Some(ra.id));
        assert!(rb.is_completed);
        assert!(rb.completed_at.is_some());
        assert_eq!(rb.note, "a note");
        assert!(ra.is_highlighted && rb.is_highlighted);
        assert_eq!(ra.stage, Stage::Deploying);
        assert!(ra.prefers_executing, "the Building/Executing choice survives a backup");
        assert_eq!(rb.stage, Stage::Planning, "an unstaged node comes back at the default");
        assert!(!rb.prefers_executing);
        // The rank order arrives as gapped positions on the nodes themselves.
        assert_eq!(rb.focus_position, Some(GAP));
        assert_eq!(ra.focus_position, Some(2 * GAP));
        // Fresh ids on import (never reuse the file's).
        assert_ne!(ra.id, a);
    }

    #[test]
    fn focus_keys_absent_without_highlights() {
        // The byte-compat rule: a document with no pane state carries NEITHER new key,
        // exactly like the style arrays — so plain exports stay identical to the
        // SwiftUI app's format.
        let mut s = Store::open_in_memory_for_tests();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        let a = a.new_node.unwrap();
        s.set_text(a, "plain".into(), None, None, None).unwrap();
        let json = encode(&document(&s, &s.roots(), &HashSet::new(), true)).unwrap();
        assert!(!json.contains("isHighlighted"));
        assert!(!json.contains("focusRank"));
        assert!(!json.contains("\"stage\""), "the default stage is never written");
        assert!(!json.contains("prefersExecuting"), "nor a choice nobody made");
        assert!(!json.contains("trackerRole"), "nor a role nobody set");
        // A node pinned and then un-pinned has no place in the pane, so no rank.
        s.set_highlighted(a, true).unwrap();
        s.set_highlighted(a, false).unwrap();
        let json = encode(&document(&s, &s.roots(), &HashSet::new(), true)).unwrap();
        assert!(!json.contains("focusRank"));
        // And the archive paths never write one, pinned or not.
        s.set_highlighted(a, true).unwrap();
        let json = encode(&document(&s, &s.roots(), &HashSet::new(), false)).unwrap();
        assert!(!json.contains("focusRank"));
    }

    #[test]
    fn import_ignores_a_rank_without_the_flag() {
        // The decode-side twin of the export guard, for hand-edited files: a focusRank
        // on a node that is not highlighted must not reach the adopted order.
        let json = r#"{
            "format": "promptflow.outline", "version": 1,
            "exportedAt": "2026-08-13T00:00:00Z",
            "roots": [
                {"uuid": "11111111-1111-1111-1111-111111111111", "text": "unflagged",
                 "note": "", "kind": "bulletPoint", "isCompleted": false,
                 "isCollapsed": false, "boldRanges": [], "position": 0,
                 "createdAt": "2026-08-13T00:00:00Z", "updatedAt": "2026-08-13T00:00:00Z",
                 "focusRank": 0, "children": []},
                {"uuid": "22222222-2222-2222-2222-222222222222", "text": "flagged",
                 "note": "", "kind": "bulletPoint", "isCompleted": false,
                 "isCollapsed": false, "boldRanges": [], "position": 1024,
                 "createdAt": "2026-08-13T00:00:00Z", "updatedAt": "2026-08-13T00:00:00Z",
                 "isHighlighted": true, "focusRank": 1, "children": []}
            ]
        }"#;
        let doc = decode(json).unwrap();
        let imported = to_records(&doc);
        let flagged = imported.recs.iter().find(|r| r.text == "flagged").unwrap();
        let unflagged = imported.recs.iter().find(|r| r.text == "unflagged").unwrap();
        assert_eq!(flagged.focus_position, Some(GAP));
        assert_eq!(unflagged.focus_position, None, "no place in a pane it is not in");
    }

    #[test]
    fn import_places_every_pinned_node_ranked_first_then_in_document_order() {
        // A pinned node without a rank (a file from before ranks, or a Clear Completed
        // archive) still gets a place: after the ranked ones, in document order.
        let json = r#"{
            "format": "promptflow.outline", "version": 1,
            "exportedAt": "2026-08-13T00:00:00Z",
            "roots": [
                {"uuid": "11111111-1111-1111-1111-111111111111", "text": "unranked first",
                 "note": "", "kind": "bulletPoint", "isCompleted": false,
                 "isCollapsed": false, "boldRanges": [], "position": 0,
                 "createdAt": "2026-08-13T00:00:00Z", "updatedAt": "2026-08-13T00:00:00Z",
                 "isHighlighted": true, "children": []},
                {"uuid": "22222222-2222-2222-2222-222222222222", "text": "ranked",
                 "note": "", "kind": "bulletPoint", "isCompleted": false,
                 "isCollapsed": false, "boldRanges": [], "position": 1024,
                 "createdAt": "2026-08-13T00:00:00Z", "updatedAt": "2026-08-13T00:00:00Z",
                 "isHighlighted": true, "focusRank": 0, "children": []},
                {"uuid": "33333333-3333-3333-3333-333333333333", "text": "unranked last",
                 "note": "", "kind": "bulletPoint", "isCompleted": false,
                 "isCollapsed": false, "boldRanges": [], "position": 2048,
                 "createdAt": "2026-08-13T00:00:00Z", "updatedAt": "2026-08-13T00:00:00Z",
                 "isHighlighted": true, "children": []}
            ]
        }"#;
        let imported = to_records(&decode(json).unwrap());
        let at = |t: &str| imported.recs.iter().find(|r| r.text == t).unwrap().focus_position;
        assert_eq!(at("ranked"), Some(GAP));
        assert_eq!(at("unranked first"), Some(2 * GAP));
        assert_eq!(at("unranked last"), Some(3 * GAP));
    }

    #[test]
    fn collect_takes_whole_units_only() {
        let mut s = Store::open_in_memory_for_tests();
        // Root (incomplete) > done (complete, all children complete) > leaf (complete)
        //                    > pending (incomplete)
        let (_, root) = s.append_root(NodeKind::BulletPoint).unwrap();
        let root = root.new_node.unwrap();
        let (_, done) = s.append_child(root, NodeKind::Checkbox).unwrap();
        let done = done.new_node.unwrap();
        let (_, leaf) = s.append_child(done, NodeKind::Checkbox).unwrap();
        let leaf = leaf.new_node.unwrap();
        let (_, pending) = s.append_child(root, NodeKind::Checkbox).unwrap();
        let pending = pending.new_node.unwrap();
        s.toggle_completed(done).unwrap();
        s.toggle_completed(leaf).unwrap();

        // Manual path: the completed unit under an active project IS collected.
        assert_eq!(collect(&s, None), vec![done]);
        // A partial subtree is never sliced: completing root but not `pending`
        // keeps root out while `done` still collects.
        s.toggle_completed(root).unwrap();
        assert_eq!(collect(&s, None), vec![done]);
        let _ = pending;
        // Age gate: nothing is old enough yet.
        assert!(collect(&s, Some(now_ms() - 60_000)).is_empty());
    }

    #[test]
    fn write_archive_never_overwrites_a_prior_backup() {
        // Two writes in the same wall-clock second must produce TWO files — the backup-
        // first guarantee is void if the second write truncates the first.
        let dir = std::env::temp_dir().join(format!("pf-archive-test-{}", now_ms()));
        let mut s = Store::open_in_memory_for_tests();
        let (_, a) = s.append_root(NodeKind::BulletPoint).unwrap();
        s.set_text(a.new_node.unwrap(), "first".into(), None, None, None)
            .unwrap();
        let doc1 = document(&s, &s.roots(), &HashSet::new(), false);
        let (_, b) = s.append_root(NodeKind::BulletPoint).unwrap();
        s.set_text(b.new_node.unwrap(), "second".into(), None, None, None)
            .unwrap();
        let doc2 = document(&s, &s.roots(), &HashSet::new(), false);

        let p1 = write_archive(&dir, &doc1).unwrap();
        let p2 = write_archive(&dir, &doc2).unwrap();
        assert_ne!(p1, p2, "second archive overwrote the first's path");
        assert!(p1.exists() && p2.exists());
        // The first file's content survived intact.
        let back1 = decode(&std::fs::read_to_string(&p1).unwrap()).unwrap();
        assert_eq!(back1.roots.len(), 1);
        assert_eq!(back1.roots[0].text, "first");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn age_gate_never_slices_a_completed_unit() {
        // A completed parent whose stamp is too RECENT, over an old completed child:
        // complete the child on day 1, the parent on day 10, sweep on day 11. The unit
        // is the parent — the sweep must take it whole or leave it alone, never reach
        // past a completed node to pull its children out from under it.
        let day = 24 * 60 * 60 * 1000i64;
        let now = now_ms();
        let mut parent = NodeRec::new("parent".into(), NodeKind::Checkbox, None, 0);
        parent.is_completed = true;
        parent.completed_at = Some(now - day); // recent: inside a 3-day retention
        let mut child = NodeRec::new("child".into(), NodeKind::Checkbox, Some(parent.id), 0);
        child.is_completed = true;
        child.completed_at = Some(now - 10 * day); // old
        let (pid, cid) = (parent.id, child.id);

        let mut s = Store::open_in_memory_for_tests();
        s.insert_tree(vec![parent, child]).unwrap();

        // Threshold sits between the two stamps: the parent is too recent, the child old.
        let units = collect(&s, Some(now - 3 * day));
        assert!(
            !units.contains(&cid),
            "child archived out of a still-present completed parent: {units:?}",
        );
        assert!(units.is_empty() || units == vec![pid]);
    }

    // MARK: Templates in the whole-store documents

    /// Every template as (id, name, body), by id: what a round trip has to keep.
    fn template_set(s: &Store) -> Vec<(String, String, String)> {
        let mut v: Vec<_> = s
            .templates_wire()
            .unwrap()
            .into_iter()
            .map(|t| (t.id, t.name, t.body))
            .collect();
        v.sort();
        v
    }

    /// The focus pane as a person reads it: the pinned texts, top to bottom. (Import mints
    /// fresh ids, so the order is compared by what the rows say.)
    fn pane(s: &Store) -> Vec<String> {
        s.focus_members().iter().map(|id| s.get(*id).unwrap().text.clone()).collect()
    }

    fn root(s: &mut Store, text: &str) -> Uuid {
        let (_, d) = s.append_root(NodeKind::BulletPoint).unwrap();
        let id = d.new_node.unwrap();
        s.set_text(id, text.into(), None, None, None).unwrap();
        id
    }

    fn doc_with_templates(templates: &str) -> String {
        format!(
            r#"{{"format": "promptflow.outline", "version": 1,
                "exportedAt": "2026-11-12T00:00:00Z",
                "roots": [{{"uuid": "11111111-1111-1111-1111-111111111111", "text": "only",
                  "note": "", "kind": "bulletPoint", "isCompleted": false,
                  "isCollapsed": false, "boldRanges": [], "position": 0,
                  "createdAt": "2026-11-12T00:00:00Z", "updatedAt": "2026-11-12T00:00:00Z",
                  "children": []}}],
                "templates": {templates}}}"#
        )
    }

    /// The Mobile Apps plan's Phase 4 check: a scripted export, then an import into a
    /// FRESH store, keeps the focus pane's order and every template.
    #[test]
    fn export_then_import_into_a_fresh_store_keeps_focus_order_and_templates() {
        let mut s = Store::open_in_memory_for_tests();
        assert!(s.seed_templates().unwrap() > 1);
        let a = root(&mut s, "alpha");
        let b = root(&mut s, "beta");
        let c = root(&mut s, "gamma");
        root(&mut s, "delta, never pinned");
        for id in [a, b, c] {
            s.set_highlighted(id, true).unwrap();
        }
        // Reordered against document order — gamma to the top, alpha below beta — so the
        // round trip proves the file carried the order, not the walk.
        s.move_focus(c, None).unwrap();
        s.move_focus(a, Some(b)).unwrap();
        assert_eq!(pane(&s), ["gamma", "beta", "alpha"]);
        s.set_stage(b, Stage::Testing).unwrap();
        // A shipped default edited (name AND body), and a custom template.
        let default = s.templates()[0].clone();
        s.save_template(Some(&default.id), "Renamed default", "# Edited\n- mine", None)
            .unwrap();
        s.save_template(None, "Bug Hunt", "# Bug Hunt\n- repro\n- ", None).unwrap();
        let want = template_set(&s);

        let json = export_json(&s, &HashSet::new()).unwrap();

        // A fresh store, as a new device has it: its own untouched defaults.
        let mut fresh = Store::open_in_memory_for_tests();
        fresh.seed_templates().unwrap();
        let out = import_json(&mut fresh, &json).unwrap();
        assert_eq!(out.nodes, 4);
        assert_eq!(pane(&fresh), ["gamma", "beta", "alpha"], "the focus order survives");
        let stage = |s: &Store, text: &str| {
            let id = s.roots().into_iter().find(|id| s.get(*id).unwrap().text == text).unwrap();
            s.get(id).unwrap().stage
        };
        assert_eq!(stage(&fresh, "beta"), Stage::Testing, "and the stage");
        assert_eq!(template_set(&fresh), want, "every template, id name and body");
        assert_eq!(
            (out.templates.imported, out.templates.skipped),
            (2, 0),
            "the custom one and the edited default were written",
        );
        assert_eq!(out.templates.unchanged, want.len() - 2, "the untouched defaults were not");
        let edited = fresh.template(&default.id).unwrap().unwrap();
        assert_eq!(edited.name, "Renamed default", "under the default's own id");
    }

    /// The byte-compat rule: no templates, no key — and the archive paths never write one.
    #[test]
    fn templates_are_written_only_by_a_whole_store_document_that_has_some() {
        let mut s = Store::open_in_memory_for_tests();
        root(&mut s, "plain");
        let json = export_json(&s, &HashSet::new()).unwrap();
        assert!(!json.contains("\"templates\""), "{json}");

        s.save_template(None, "Mine", "# Mine", None).unwrap();
        let json = export_json(&s, &HashSet::new()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let t = &v["templates"][0];
        // The wire's shape, which the pre-join backup has always written.
        assert_eq!(t["name"], "Mine");
        assert!(t["id"].is_string() && t["createdAt"].is_i64() && t["updatedAt"].is_i64());
        // Clear Completed and the auto-archive sweep hold deleted units: no templates.
        let archived = encode(&document(&s, &s.roots(), &HashSet::new(), false)).unwrap();
        assert!(!archived.contains("\"templates\""));
    }

    /// Import replaces the OUTLINE, but a template is only ever added or updated.
    #[test]
    fn import_never_deletes_a_template_the_file_does_not_carry() {
        let mut s = Store::open_in_memory_for_tests();
        s.save_template(None, "Made since", "# kept", None).unwrap();
        let before = template_set(&s);

        // A file with no templates at all (the SwiftUI app's, or an archive)...
        let none = import_json(&mut s, &doc_with_templates("[]")).unwrap();
        assert_eq!(none.templates, crate::templates::TemplateImport::default());
        assert_eq!(template_set(&s), before);

        // ...and one carrying a different template: added beside it.
        let other = r##"[{"id": "From-File", "name": "From file", "body": "# file",
                         "createdAt": 1, "updatedAt": 2}]"##;
        let out = import_json(&mut s, &doc_with_templates(other)).unwrap();
        assert_eq!(out.templates.imported, 1);
        let after = template_set(&s);
        assert_eq!(after.len(), 2);
        assert!(after.contains(&before[0]), "the absent one survives: {after:?}");
        assert_eq!(s.node_count(), 1, "while the outline WAS replaced");

        // Templates alone still land when the import changes no node at all.
        let mut empty = Store::open_in_memory_for_tests();
        let bare = format!(
            r#"{{"format": "promptflow.outline", "version": 1,
                "exportedAt": "2026-11-12T00:00:00Z", "roots": [], "templates": {other}}}"#
        );
        let out = import_json(&mut empty, &bare).unwrap();
        assert!(out.delta.ops.is_empty());
        assert_eq!(out.templates.imported, 1);
        assert!(empty.template("From-File").unwrap().is_some());
    }

    /// What this device would refuse to save is skipped and COUNTED, never stored, and
    /// never fails the import; a body that only needs normalizing is stored normalized.
    #[test]
    fn an_unrestorable_template_is_skipped_and_counted() {
        let entries = r##"[
            {"id": "Good", "name": "  Good  ", "body": "# Good\r\n- one\n\n",
             "createdAt": 1, "updatedAt": 2},
            {"id": "a:b", "name": "Colon", "body": "# x", "createdAt": 1, "updatedAt": 2},
            {"id": "", "name": "No id", "body": "# x", "createdAt": 1, "updatedAt": 2},
            {"id": "Blank", "name": "Blank", "body": " \n ", "createdAt": 1, "updatedAt": 2},
            {"id": "Nameless", "name": "  ", "body": "# x", "createdAt": 1, "updatedAt": 2},
            {"id": "Clockless", "name": "No clock", "body": "# x"},
            {"id": "Floaty", "name": "F", "body": "# x", "createdAt": 1.5, "updatedAt": 2},
            "not even an object",
            {"id": "Good", "name": "Second Good", "body": "# dup", "createdAt": 1, "updatedAt": 3}
        ]"##;
        let mut s = Store::open_in_memory_for_tests();
        let out = import_json(&mut s, &doc_with_templates(entries)).unwrap();
        assert_eq!(out.nodes, 1, "the outline imported regardless");
        assert_eq!((out.templates.imported, out.templates.skipped), (1, 8));
        let good = s.template("Good").unwrap().unwrap();
        assert_eq!((good.name.as_str(), good.body.as_str()), ("Good", "# Good\n- one"));
        assert_eq!(s.templates().len(), 1);

        // A `templates` value that is not even an array is one unreadable entry.
        let mut s = Store::open_in_memory_for_tests();
        let out = import_json(&mut s, &doc_with_templates(r#""nope""#)).unwrap();
        assert_eq!((out.nodes, out.templates.skipped), (1, 1));
        let out = import_json(&mut s, &doc_with_templates("null")).unwrap();
        assert_eq!(out.templates, crate::templates::TemplateImport::default());
    }

    // MARK: Project Tracker roles (step 1.7)

    /// The golden tree's clock: a WHOLE second, because the file writes ISO seconds and a
    /// record only round-trips exactly from one.
    const T0: i64 = 1_767_323_045_000;

    /// A fixed tree that writes every optional key the export has — styles, a note, a pin
    /// with its rank, a stage with the remembered Building/Executing choice, a completion
    /// with its stamp, a divider, a collapsed prompt — beside nodes that write none of
    /// them. With `roles`, the SAME tree carries a flag of each kind, two of them dormant
    /// (a `notPhase` under a project, a `stage` on a root): the export writes the flag a
    /// node holds, never what the flag means where the node sits.
    fn golden_tree(roles: bool) -> (Store, HashSet<Uuid>) {
        let id = Uuid::from_u128;
        let (a, b, c, d, e) = (id(0xA), id(0xB), id(0xC), id(0xD), id(0xE));
        let rec = |id: Uuid, parent: Option<Uuid>, pos: i64, kind: NodeKind, text: &str| {
            let mut r = NodeRec::new(text.into(), kind, parent, pos);
            r.id = id;
            r.created_at = T0;
            r.updated_at = T0 + 60_000;
            r.structure_updated_at = T0 + 60_000;
            r
        };
        let mut ra = rec(a, None, 0, NodeKind::BulletPoint, "Alpha root");
        ra.note = "a note".into();
        ra.bold_ranges = vec![0, 5];
        ra.italic_ranges = vec![6, 4];
        ra.underline_ranges = vec![0, 1];
        ra.is_highlighted = true;
        ra.focus_position = Some(GAP);
        ra.stage = Stage::Deploying;
        ra.prefers_executing = true;
        let mut rb = rec(b, Some(a), 0, NodeKind::Checkbox, "Beta");
        rb.is_completed = true;
        rb.completed_at = Some(T0 + 120_000);
        let re = rec(e, Some(b), 0, NodeKind::BulletPoint, "Gamma");
        let mut rc = rec(c, Some(a), GAP, NodeKind::Line, "");
        let mut rd = rec(d, None, GAP, NodeKind::PromptDraft, "# Prompt\n- one");
        // The record's collapse seed agrees with the window's collapsed set, as an import
        // leaves it (the export reads only the set).
        rd.is_collapsed = true;
        if roles {
            ra.tracker_role = Some(TrackerRole::Project);
            rb.tracker_role = Some(TrackerRole::Stage);
            rc.tracker_role = Some(TrackerRole::NotPhase);
            rd.tracker_role = Some(TrackerRole::Stage);
        }
        let mut s = Store::open_in_memory_for_tests();
        s.insert_tree(vec![ra, rb, re, rc, rd]).unwrap();
        (s, HashSet::from([d]))
    }

    fn golden_json(roles: bool) -> String {
        let (s, collapsed) = golden_tree(roles);
        let mut doc = document(&s, &s.roots(), &collapsed, true);
        doc.exported_at = "2026-12-13T00:00:00Z".into();
        encode(&doc).unwrap()
    }

    /// What this tree exported as BEFORE tracker roles existed: captured from b2a7c01's
    /// code, the commit before `trackerRole` joined `NodeExport`, and never edited since.
    const GOLDEN_WITHOUT_ROLES: &str = r##"{
  "format": "promptflow.outline",
  "version": 1,
  "exportedAt": "2026-12-13T00:00:00Z",
  "roots": [
    {
      "uuid": "00000000-0000-0000-0000-00000000000a",
      "text": "Alpha root",
      "note": "a note",
      "kind": "bulletPoint",
      "isCompleted": false,
      "isCollapsed": false,
      "boldRanges": [
        0,
        5
      ],
      "italicRanges": [
        6,
        4
      ],
      "underlineRanges": [
        0,
        1
      ],
      "isHighlighted": true,
      "focusRank": 0,
      "stage": "deploying",
      "prefersExecuting": true,
      "position": 0,
      "createdAt": "2026-01-02T03:04:05Z",
      "updatedAt": "2026-01-02T03:05:05Z",
      "children": [
        {
          "uuid": "00000000-0000-0000-0000-00000000000b",
          "text": "Beta",
          "note": "",
          "kind": "checkbox",
          "isCompleted": true,
          "isCollapsed": false,
          "boldRanges": [],
          "position": 0,
          "createdAt": "2026-01-02T03:04:05Z",
          "updatedAt": "2026-01-02T03:05:05Z",
          "completedAt": "2026-01-02T03:06:05Z",
          "children": [
            {
              "uuid": "00000000-0000-0000-0000-00000000000e",
              "text": "Gamma",
              "note": "",
              "kind": "bulletPoint",
              "isCompleted": false,
              "isCollapsed": false,
              "boldRanges": [],
              "position": 0,
              "createdAt": "2026-01-02T03:04:05Z",
              "updatedAt": "2026-01-02T03:05:05Z",
              "children": []
            }
          ]
        },
        {
          "uuid": "00000000-0000-0000-0000-00000000000c",
          "text": "",
          "note": "",
          "kind": "line",
          "isCompleted": false,
          "isCollapsed": false,
          "boldRanges": [],
          "position": 1024,
          "createdAt": "2026-01-02T03:04:05Z",
          "updatedAt": "2026-01-02T03:05:05Z",
          "children": []
        }
      ]
    },
    {
      "uuid": "00000000-0000-0000-0000-00000000000d",
      "text": "# Prompt\n- one",
      "note": "",
      "kind": "promptDraft",
      "isCompleted": false,
      "isCollapsed": true,
      "boldRanges": [],
      "position": 1024,
      "createdAt": "2026-01-02T03:04:05Z",
      "updatedAt": "2026-01-02T03:05:05Z",
      "children": []
    }
  ]
}"##;

    /// The byte-compat rule for the new key: a document with no roles is byte for byte
    /// what it was before roles existed, and a document WITH them differs by exactly one
    /// `"trackerRole"` line per flagged node, beside `prefersExecuting`, and nothing else.
    #[test]
    fn a_document_without_roles_is_byte_identical_and_roles_only_add_their_key() {
        assert_eq!(golden_json(false), GOLDEN_WITHOUT_ROLES);

        let roled = golden_json(true);
        let (keyed, rest): (Vec<&str>, Vec<&str>) =
            roled.split('\n').partition(|l| l.contains("\"trackerRole\""));
        assert_eq!(rest.join("\n"), GOLDEN_WITHOUT_ROLES, "the role lines are the only change");
        let keyed: Vec<&str> = keyed.iter().map(|l| l.trim()).collect();
        assert_eq!(
            keyed,
            [
                r#""trackerRole": "project","#,
                r#""trackerRole": "stage","#,
                r#""trackerRole": "notPhase","#,
                r#""trackerRole": "stage","#,
            ],
            "one per flagged node, in document order; the phase under the stage writes none",
        );
        // Beside the other structure-group keys: after `prefersExecuting`, before `position`.
        assert!(roled.contains(
            "\"prefersExecuting\": true,\n      \"trackerRole\": \"project\",\n      \"position\": 0,"
        ));
    }

    /// Fresh-id import → the original's id for every node, matched by text (unique in
    /// these trees).
    fn by_text(from: &Store, to: &Store) -> HashMap<Uuid, Uuid> {
        let all = |s: &Store| {
            let mut ids = Vec::new();
            let mut stack = s.roots();
            while let Some(id) = stack.pop() {
                stack.extend(s.ordered_children(id));
                ids.push(id);
            }
            ids
        };
        let theirs: HashMap<String, Uuid> =
            all(to).into_iter().map(|id| (to.get(id).unwrap().text.clone(), id)).collect();
        let map: HashMap<Uuid, Uuid> = all(from)
            .into_iter()
            .map(|id| (id, theirs[&from.get(id).unwrap().text]))
            .collect();
        assert_eq!(map.len(), theirs.len(), "the two outlines hold the same nodes");
        map
    }

    /// `role` with every id in it moved through `map`.
    fn mapped(role: Option<EffectiveRole>, map: &HashMap<Uuid, Uuid>) -> Option<EffectiveRole> {
        role.map(|r| match r {
            EffectiveRole::Project => EffectiveRole::Project,
            EffectiveRole::Stage { project, number } => {
                EffectiveRole::Stage { project: map[&project], number }
            }
            EffectiveRole::Phase { project, stage, number } => EffectiveRole::Phase {
                project: map[&project],
                stage: map[&stage],
                number,
            },
        })
    }

    /// Each role exports as `trackerRole` and imports back onto the same record — every
    /// field the file carries, not only the role — and the imported outline derives the
    /// same tracker: a counting flag still counts and a dormant one is still dormant.
    #[test]
    fn each_tracker_role_exports_and_imports_back_to_the_same_record() {
        let (s, collapsed) = golden_tree(true);
        let json = export_json(&s, &collapsed).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let (a, d) = (&v["roots"][0], &v["roots"][1]);
        assert_eq!(a["trackerRole"], "project");
        assert_eq!(a["children"][0]["trackerRole"], "stage");
        assert_eq!(a["children"][1]["trackerRole"], "notPhase");
        assert_eq!(d["trackerRole"], "stage", "a dormant flag is still the node's");
        assert!(
            a["children"][0]["children"][0].get("trackerRole").is_none(),
            "a phase is derived, never written",
        );
        for r in TrackerRole::ALL {
            assert!(json.contains(&format!("\"trackerRole\": \"{}\"", r.raw())), "{r:?}");
        }

        let mut fresh = Store::open_in_memory_for_tests();
        let out = import_json(&mut fresh, &json).unwrap();
        assert_eq!(out.nodes, 5);
        let map = by_text(&s, &fresh);
        for (&old, &new) in &map {
            let orig = s.get(old).unwrap();
            let got = fresh.get(new).unwrap();
            assert_ne!(old, new, "fresh ids on import");
            // The import mints the id and the structure clock; everything else is the file's.
            let want = NodeRec {
                id: new,
                parent: orig.parent.map(|p| map[&p]),
                structure_updated_at: got.structure_updated_at,
                ..orig.clone()
            };
            assert_eq!(got, &want, "{:?}", orig.text);
        }
        let (before, after) = (tracker::derive(&s), tracker::derive(&fresh));
        assert!(!after.is_empty());
        for (&old, &new) in &map {
            assert_eq!(after.role(new), mapped(before.role(old), &map), "{old}");
        }
        let d2 = map[&Uuid::from_u128(0xD)];
        assert_eq!(fresh.get(d2).unwrap().tracker_role, Some(TrackerRole::Stage));
        assert_eq!(after.role(d2), None, "dormant on a root, as it was");
    }

    /// A role this build does not know never fails an import: `"phase"` (never stored), a
    /// newer build's role and `null` all import as no role, while a known role beside them
    /// still lands.
    #[test]
    fn an_unknown_tracker_role_in_a_file_imports_as_no_role() {
        let node = |text: &str, pos: i64, role: &str| {
            format!(
                r#"{{"uuid": "{}", "text": "{text}", "note": "", "kind": "bulletPoint",
                    "isCompleted": false, "isCollapsed": false, "boldRanges": [],
                    "position": {pos}, "createdAt": "2026-12-13T00:00:00Z",
                    "updatedAt": "2026-12-13T00:00:00Z", {role} "children": []}}"#,
                Uuid::new_v4()
            )
        };
        let roots = [
            node("milestone", 0, r#""trackerRole": "milestone","#),
            node("phase", 1024, r#""trackerRole": "phase","#),
            node("null", 2048, r#""trackerRole": null,"#),
            node("absent", 3072, ""),
            node("project", 4096, r#""trackerRole": "project","#),
        ];
        let json = format!(
            r#"{{"format": "promptflow.outline", "version": 1,
                "exportedAt": "2026-12-13T00:00:00Z", "roots": [{}]}}"#,
            roots.join(",")
        );
        let mut s = Store::open_in_memory_for_tests();
        let out = import_json(&mut s, &json).unwrap();
        assert_eq!(out.nodes, 5, "the whole file imported");
        let role = |text: &str| {
            let id = s.roots().into_iter().find(|id| s.get(*id).unwrap().text == text).unwrap();
            s.get(id).unwrap().tracker_role
        };
        for text in ["milestone", "phase", "null", "absent"] {
            assert_eq!(role(text), None, "{text}");
        }
        assert_eq!(role("project"), Some(TrackerRole::Project));
        // And none of the unknown ones is written back out.
        let again = export_json(&s, &HashSet::new()).unwrap();
        assert_eq!(again.matches("\"trackerRole\"").count(), 1, "{again}");
    }

    /// Clear Completed and the launch sweep share one path — `collect` → `document` →
    /// `write_archive` → `delete_archived` — and the file it writes carries the flags of
    /// what it archives, so a restore of that file (Settings ▸ Data ▸ Import) brings them
    /// back: a whole completed project with its numbered stages and phases, and (Clear
    /// Completed only: the launch sweep spares a counting stage, as the next test pins) a
    /// completed stage taken out from under its open project, whose flag lands dormant on a
    /// root.
    #[test]
    fn clear_completed_carries_tracker_roles_and_a_restore_keeps_them() {
        let day = 24 * 60 * 60 * 1000i64;
        {
            let gate: Option<i64> = None;
            let old = now_ms() - 10 * day;
            let node = |text: &str, parent: Option<Uuid>, pos: i64, done: bool, role| {
                let mut r = NodeRec::new(text.into(), NodeKind::Checkbox, parent, pos);
                r.is_completed = done;
                r.completed_at = done.then_some(old);
                r.tracker_role = role;
                r
            };
            // P (open project) ▸ S1 (completed stage ▸ X1 phase, N notPhase), S2 (open
            // stage ▸ X2); Q (completed project ▸ QS stage ▸ QX phase).
            let p = node("P", None, 0, false, Some(TrackerRole::Project));
            let s1 = node("S1", Some(p.id), 0, true, Some(TrackerRole::Stage));
            let x1 = node("X1", Some(s1.id), 0, true, None);
            let n = node("N", Some(s1.id), GAP, true, Some(TrackerRole::NotPhase));
            let s2 = node("S2", Some(p.id), GAP, false, Some(TrackerRole::Stage));
            let x2 = node("X2", Some(s2.id), 0, false, None);
            let q = node("Q", None, GAP, true, Some(TrackerRole::Project));
            let qs = node("QS", Some(q.id), 0, true, Some(TrackerRole::Stage));
            let qx = node("QX", Some(qs.id), 0, true, None);
            let ids = [p.id, s1.id, x1.id, n.id, s2.id, x2.id, q.id, qs.id, qx.id];
            let mut s = Store::open_in_memory_for_tests();
            s.insert_tree(vec![p, s1, x1, n, s2, x2, q, qs, qx]).unwrap();
            let [p, s1, _x1, _n, s2, _x2, q, _qs, _qx] = ids;
            assert_eq!(
                tracker::derive(&s).role(s2),
                Some(EffectiveRole::Stage { project: p, number: 2 })
            );

            // The sweep, as `platform/desktop.rs` and `clear_completed` run it.
            let units = collect(&s, gate);
            assert_eq!(units, vec![s1, q], "{gate:?}");
            let doc = document(&s, &units, &HashSet::new(), false);
            let dir = std::env::temp_dir().join(format!(
                "pf-archive-roles-{}-{}",
                now_ms(),
                gate.is_some()
            ));
            let path = write_archive(&dir, &doc).unwrap();
            s.delete_archived(&units).unwrap();
            let file = std::fs::read_to_string(&path).unwrap();
            let _ = std::fs::remove_dir_all(&dir);

            // What stayed keeps its flags, and the open stage closes up to STAGE 1 (D4).
            assert_eq!(s.node_count(), 3);
            assert_eq!(s.get(p).unwrap().tracker_role, Some(TrackerRole::Project));
            assert_eq!(
                tracker::derive(&s).role(s2),
                Some(EffectiveRole::Stage { project: p, number: 1 })
            );

            // The file carries each archived flag, and no key for a phase.
            let v: serde_json::Value = serde_json::from_str(&file).unwrap();
            let (fs1, fq) = (&v["roots"][0], &v["roots"][1]);
            assert_eq!((fs1["text"].as_str(), fs1["trackerRole"].as_str()), (Some("S1"), Some("stage")));
            assert!(fs1["children"][0].get("trackerRole").is_none(), "X1");
            assert_eq!(fs1["children"][1]["trackerRole"], "notPhase");
            assert_eq!((fq["text"].as_str(), fq["trackerRole"].as_str()), (Some("Q"), Some("project")));
            assert_eq!(fq["children"][0]["trackerRole"], "stage");
            assert!(fq["children"][0]["children"][0].get("trackerRole").is_none(), "QX");

            // The restore: the archive file imported.
            let out = import_json(&mut s, &file).unwrap();
            assert_eq!(out.nodes, 6);
            let id = |text: &str| {
                let mut stack = s.roots();
                while let Some(id) = stack.pop() {
                    if s.get(id).unwrap().text == text {
                        return id;
                    }
                    stack.extend(s.ordered_children(id));
                }
                panic!("{text} not restored")
            };
            let role = |text: &str| s.get(id(text)).unwrap().tracker_role;
            assert_eq!(role("S1"), Some(TrackerRole::Stage));
            assert_eq!(role("N"), Some(TrackerRole::NotPhase));
            assert_eq!(role("Q"), Some(TrackerRole::Project));
            assert_eq!(role("QS"), Some(TrackerRole::Stage));
            assert_eq!(role("X1"), None);
            assert_eq!(role("QX"), None);
            let t = tracker::derive(&s);
            assert_eq!(t.role(id("S1")), None, "a stage restored to a root is dormant");
            let (rq, rqs, rqx) = (id("Q"), id("QS"), id("QX"));
            assert_eq!(t.role(rqs), Some(EffectiveRole::Stage { project: rq, number: 1 }));
            assert_eq!(
                t.role(rqx),
                Some(EffectiveRole::Phase { project: rq, stage: rqs, number: 1 })
            );
            assert!(t.projects[0].stages[0].phases[0].is_completed, "D5: still complete");
        }
    }

    /// The launch sweep (`collect` with a cutoff) never takes a completed STAGE or PHASE
    /// that counts, so the tracker keeps a finished phase's green chevron and a finished
    /// stage's lane (D5) and never renumbers what is left (D4) three days after a tick. It
    /// still takes what is no part of the tracker — a completed row under an OPEN phase, a
    /// stage's completed `notPhase` child, a project's completed plain child — and a whole
    /// completed project, and any other completed root, as one unit each. Clear Completed
    /// (no cutoff) takes the stage and the phase too.
    #[test]
    fn the_launch_sweep_spares_completed_stages_and_phases() {
        let old = now_ms() - 10 * 24 * 60 * 60 * 1000i64;
        let node = |text: &str, parent: Option<Uuid>, pos: i64, done: bool, role| {
            let mut r = NodeRec::new(text.into(), NodeKind::Checkbox, parent, pos);
            r.is_completed = done;
            r.completed_at = done.then_some(old);
            r.tracker_role = role;
            r
        };
        // P (open project) ▸ S1 (completed stage ▸ X1 completed phase), S2 (open stage ▸
        // X2 completed phase, X3 open phase ▸ T completed row, N completed notPhase), C
        // (completed plain child); Q (completed project ▸ QS ▸ QX); R (a completed root).
        let p = node("P", None, 0, false, Some(TrackerRole::Project));
        let s1 = node("S1", Some(p.id), 0, true, Some(TrackerRole::Stage));
        let x1 = node("X1", Some(s1.id), 0, true, None);
        let s2 = node("S2", Some(p.id), GAP, false, Some(TrackerRole::Stage));
        let x2 = node("X2", Some(s2.id), 0, true, None);
        let x3 = node("X3", Some(s2.id), GAP, false, None);
        let t = node("T", Some(x3.id), 0, true, None);
        let n = node("N", Some(s2.id), 2 * GAP, true, Some(TrackerRole::NotPhase));
        let c = node("C", Some(p.id), 2 * GAP, true, None);
        let q = node("Q", None, GAP, true, Some(TrackerRole::Project));
        let qs = node("QS", Some(q.id), 0, true, Some(TrackerRole::Stage));
        let qx = node("QX", Some(qs.id), 0, true, None);
        let r = node("R", None, 2 * GAP, true, None);
        let all = vec![p, s1, x1, s2, x2, x3, t, n, c, q, qs, qx, r];
        let ids: Vec<Uuid> = all.iter().map(|r| r.id).collect();
        let [p, s1, x1, s2, x2, x3, t, n, c, q, _qs, _qx, r] = ids[..] else { unreachable!() };
        let mut s = Store::open_in_memory_for_tests();
        s.insert_tree(all).unwrap();

        assert_eq!(collect(&s, None), vec![s1, x2, t, n, c, q, r], "Clear Completed takes them all");
        let units = collect(&s, Some(now_ms() - RETENTION_MS));
        assert_eq!(units, vec![t, n, c, q, r], "the sweep spares S1 and X2");

        s.delete_archived(&units).unwrap();
        let tr = tracker::derive(&s);
        assert_eq!(tr.role(s1), Some(EffectiveRole::Stage { project: p, number: 1 }));
        assert_eq!(tr.role(s2), Some(EffectiveRole::Stage { project: p, number: 2 }));
        assert_eq!(tr.role(x1), Some(EffectiveRole::Phase { project: p, stage: s1, number: 1 }));
        assert_eq!(tr.role(x2), Some(EffectiveRole::Phase { project: p, stage: s2, number: 1 }));
        assert_eq!(tr.role(x3), Some(EffectiveRole::Phase { project: p, stage: s2, number: 2 }));
        let phases = &tr.projects[0].stages[1].phases;
        assert!(phases[0].is_completed && !phases[1].is_completed, "D5: X2 still complete");
        assert_eq!(tr.projects.len(), 1, "the completed project aged out whole");
        assert!(s.get(q).is_none() && s.get(r).is_none());
    }

    /// An import is no gesture, so D6's bold never runs on one: a tracked outline lands
    /// with exactly the runs its file carries — none, part of a text, or all of it — though
    /// every project, stage and phase in it is newly tracked against the outline it
    /// replaces. (`d6_bold_runs_only_from_the_local_commit` pins the call sites; this is
    /// the behaviour through the real import path.)
    #[test]
    fn an_import_bolds_nothing() {
        let node = |text: &str, role: &str, bold: &str, children: &str| {
            format!(
                r#"{{"uuid": "{}", "text": "{text}", "note": "", "kind": "bulletPoint",
                    "isCompleted": false, "isCollapsed": false, "boldRanges": {bold},
                    "position": 0, "createdAt": "2026-12-13T00:00:00Z",
                    "updatedAt": "2026-12-13T00:00:00Z", {role} "children": [{children}]}}"#,
                Uuid::new_v4()
            )
        };
        let phase = node("Wire it", "", "[]", "");
        let half = node("Ship", "", "[0, 2]", "");
        let stage = node("Build", r#""trackerRole": "stage","#, "[0, 5]", &[phase, half].join(","));
        let project = node("Plan", r#""trackerRole": "project","#, "[]", &stage);
        let json = format!(
            r#"{{"format": "promptflow.outline", "version": 1,
                "exportedAt": "2026-12-13T00:00:00Z", "roots": [{project}]}}"#
        );

        let mut s = Store::open_in_memory_for_tests();
        root(&mut s, "the outline the import replaces");
        let out = import_json(&mut s, &json).unwrap();
        assert_eq!(out.nodes, 4);
        let t = tracker::derive(&s);
        assert_eq!(t.ids().count(), 4, "a project, its stage and both phases are tracked");
        let bold: HashMap<String, Vec<i64>> = t
            .ids()
            .map(|id| {
                let r = s.get(id).unwrap();
                (r.text.clone(), r.bold_ranges.clone())
            })
            .collect();
        assert_eq!(bold["Plan"], Vec::<i64>::new());
        assert_eq!(bold["Build"], vec![0, 5], "already bold end to end, as written");
        assert_eq!(bold["Wire it"], Vec::<i64>::new());
        assert_eq!(bold["Ship"], vec![0, 2], "a partial run stays partial");
        // Nothing stamped a content clock either: each node's is still the file's.
        let file_clock = parse_iso("2026-12-13T00:00:00Z");
        for id in t.ids() {
            assert_eq!(s.get(id).unwrap().updated_at, file_clock);
        }
        assert!(!s.snapshot().can_undo, "and an import is not undoable");
    }
}
