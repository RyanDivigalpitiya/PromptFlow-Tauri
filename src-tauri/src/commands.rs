use crate::model::{NodeKind, Stage};
use crate::store::{Delta, MutationOut, Snapshot, Store};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use uuid::Uuid;

pub type StoreState = Mutex<Store>;

/// Broadcast a LOCAL mutation's delta to EVERY window (the caller included — each
/// window's mirror applies deltas uniformly, keyed by `rev`), and nudge the sync loop. The
/// ONE way a local change is announced — a command's, the menu bar's Undo / Redo, the
/// auto-archive sweep's — so none of them reaches the hub only at the next poll (the menu's
/// ⌘Z used to: it emitted the delta itself and never nudged). No-op mutations don't
/// broadcast. `lib.rs` and the platform seam are pinned to emit no delta of their own
/// (`platform::tests::no_platform_file_emits_a_delta_of_its_own`).
pub fn broadcast_local(app: &AppHandle, mut delta: Delta, origin: &str) {
    if delta.ops.is_empty() {
        return;
    }
    delta.origin = origin.to_string();
    let _ = app.emit("store://delta", &delta);
    // Every LOCAL mutation nudges the sync loop, which debounces 2 s so a typing burst
    // is one push. A remote apply emits its own delta with origin "sync" and never
    // reaches here — nudging on that would be the shape of a sync loop even though its
    // outbox is empty by construction.
    crate::sync::nudge(crate::sync::Nudge::Commit);
}

fn emit_delta(app: &AppHandle, delta: Delta, origin: &str) {
    broadcast_local(app, delta, origin);
}

/// The ONE undo path: the `undo` command, the desktop menu bar's Edit ▸ Undo and the iOS
/// main menu all call it — the store's global undo (one history shared by every window),
/// announced through `broadcast_local`. No store (setup has not managed it yet) is an
/// error the menu bar ignores, as it always did.
pub fn undo_local(app: &AppHandle) -> Result<(), String> {
    let state = app.try_state::<StoreState>().ok_or("no store")?;
    let delta = state.lock().unwrap().undo()?;
    broadcast_local(app, delta, "undo");
    Ok(())
}

/// `undo_local`'s twin: the `redo` command, Edit ▸ Redo and the iOS main menu.
pub fn redo_local(app: &AppHandle) -> Result<(), String> {
    let state = app.try_state::<StoreState>().ok_or("no store")?;
    let delta = state.lock().unwrap().redo()?;
    broadcast_local(app, delta, "redo");
    Ok(())
}

fn run_mutation(
    app: &AppHandle,
    window: &WebviewWindow,
    result: Result<(Delta, MutationOut), String>,
) -> Result<MutationOut, String> {
    let (delta, out) = result?;
    emit_delta(app, delta, window.label());
    Ok(out)
}

#[tauri::command]
pub fn snapshot(state: State<StoreState>) -> Result<Snapshot, String> {
    Ok(state.lock().unwrap().snapshot())
}

#[tauri::command]
pub fn commit_new_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    before: String,
    after: String,
    expanded_in_window: bool,
    hide_completed: bool,
) -> Result<MutationOut, String> {
    let r = state
        .lock()
        .unwrap()
        .commit_new_node(node, before, after, expanded_in_window, hide_completed);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn append_root(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    kind: Option<NodeKind>,
) -> Result<MutationOut, String> {
    let r = state
        .lock()
        .unwrap()
        .append_root(kind.unwrap_or(NodeKind::BulletPoint));
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn append_child(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    parent: Uuid,
    kind: Option<NodeKind>,
) -> Result<MutationOut, String> {
    let r = state
        .lock()
        .unwrap()
        .append_child(parent, kind.unwrap_or(NodeKind::BulletPoint));
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn insert_sibling_after(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    kind: NodeKind,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().insert_sibling_after(node, kind);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn insert_new_node_relative(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    force_child: bool,
    hide_completed: bool,
) -> Result<MutationOut, String> {
    let r = state
        .lock()
        .unwrap()
        .insert_new_node_relative(node, force_child, hide_completed);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn indent_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    hide_completed: bool,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().indent(node, hide_completed);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn outdent_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().outdent(node);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn move_node_by(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    offset: i64,
    hide_completed: bool,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().move_by(node, offset, hide_completed);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn move_node_to(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    new_parent: Option<Uuid>,
    after: Option<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().move_to(node, new_parent, after);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn delete_node(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().delete(node);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn toggle_completed(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().toggle_completed(node);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn set_text(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    text: String,
    bold_ranges: Option<Vec<i64>>,
    italic_ranges: Option<Vec<i64>>,
    underline_ranges: Option<Vec<i64>>,
) -> Result<MutationOut, String> {
    let r = state
        .lock()
        .unwrap()
        .set_text(node, text, bold_ranges, italic_ranges, underline_ranges);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn set_note(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    note: String,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().set_note(node, note);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn set_kind(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    kind: NodeKind,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().set_kind(node, kind);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn set_highlighted(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    on: bool,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().set_highlighted(node, on);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn set_stage(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    stage: Stage,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().set_stage(node, stage);
    run_mutation(&app, &window, r)
}

/// Reorder the focus pane: put pinned `node` right after pinned `after` (None = top).
#[tauri::command]
pub fn move_focus(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    after: Option<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().move_focus(node, after);
    run_mutation(&app, &window, r)
}

/// The one-time move of this device's old LocalStorage pane order onto the nodes (see
/// `Store::migrate_focus_order`). Every window calls it on load; the store's own flag
/// makes all but the first a no-op, and the mutex serializes racing windows.
#[tauri::command]
pub fn migrate_focus_order(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    order: Vec<Uuid>,
) -> Result<(), String> {
    let delta = state.lock().unwrap().migrate_focus_order(&order)?;
    emit_delta(&app, delta, window.label());
    Ok(())
}

// MARK: Block (multi-select) commands

#[tauri::command]
pub fn indent_block(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
    hide_completed: bool,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().indent_block(&ids, hide_completed);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn outdent_block(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().outdent_block(&ids);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn move_block_by(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
    offset: i64,
    hide_completed: bool,
) -> Result<MutationOut, String> {
    let r = state
        .lock()
        .unwrap()
        .move_block_by(&ids, offset, hide_completed);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn move_block_to(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
    new_parent: Option<Uuid>,
    after: Option<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().move_block_to(&ids, new_parent, after);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn toggle_completed_block(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().toggle_completed_block(&ids);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn set_kind_block(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
    kind: NodeKind,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().set_kind_block(&ids, kind);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn toggle_bold_block(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().toggle_bold_block(&ids);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn merge_into_prompt(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().merge_into_prompt(&ids);
    run_mutation(&app, &window, r)
}

#[tauri::command]
pub fn delete_block(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    ids: Vec<Uuid>,
) -> Result<MutationOut, String> {
    let r = state.lock().unwrap().delete_block(&ids);
    run_mutation(&app, &window, r)
}

// MARK: Undo / redo

#[tauri::command]
pub fn undo(app: AppHandle) -> Result<(), String> {
    undo_local(&app)
}

#[tauri::command]
pub fn redo(app: AppHandle) -> Result<(), String> {
    redo_local(&app)
}

// MARK: Windows / dev

/// ⌘N / File ▸ New Window. Desktop only: mobile has one resizable window (D5 in the mobile
/// plan), and the command is not registered there at all (`generate_handler!`'s
/// `#[cfg(desktop)]` entry), so ⌘N does nothing.
#[cfg(desktop)]
#[tauri::command]
pub fn new_window(app: AppHandle) -> Result<String, String> {
    crate::platform::spawn_window(&app).map_err(|e| e.to_string())
}

/// Seed a synthetic tree for performance testing (adds to the existing outline).
#[tauri::command]
pub fn seed_demo(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    roots: usize,
    children: usize,
    grandchildren: usize,
) -> Result<usize, String> {
    let recs = crate::seed::demo_tree(roots, children, grandchildren);
    let n = recs.len();
    let delta = state.lock().unwrap().insert_tree(recs)?;
    emit_delta(&app, delta, window.label());
    Ok(n)
}

#[tauri::command]
pub fn node_count(state: State<StoreState>) -> Result<usize, String> {
    Ok(state.lock().unwrap().node_count())
}

/// Frontend diagnostics land in the dev terminal (window.onerror etc.).
#[tauri::command]
pub fn log_msg(window: WebviewWindow, msg: String) {
    eprintln!("[js:{}] {}", window.label(), msg);
}

// MARK: Export / import / archive

/// The store's sqlite path, stashed at setup (archive dir derives from it).
pub struct AppPaths(pub std::path::PathBuf);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOut {
    pub nodes: usize,
    pub templates: usize,
}

/// Settings ▸ Data ▸ Export: the whole outline AND every prompt template
/// (`archive::export_json`).
#[tauri::command]
pub fn export_to_file(
    state: State<StoreState>,
    path: String,
    collapsed: Vec<Uuid>,
) -> Result<ExportOut, String> {
    // The pane's order is node data now, so the store knows it; an older frontend that
    // still sends its LocalStorage `focusOrder` argument is simply ignored.
    let store = state.lock().unwrap();
    let json = crate::archive::export_json(&store, &collapsed.into_iter().collect())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(ExportOut {
        nodes: store.node_count(),
        templates: store.templates_wire()?.len(),
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOut {
    pub imported: usize,
    /// Ids to seed the importing window's collapsed set (per-window state). The file's
    /// focus-pane order needs no such hand-off: it arrives on the imported nodes.
    pub collapsed: Vec<Uuid>,
    /// What became of the file's prompt templates (none deleted, ever).
    pub templates: crate::templates::TemplateImport,
}

/// REPLACE the whole outline from a `.promptflow.outline` JSON file, and restore the
/// prompt templates it carries (an export's or a pre-join backup's) — added or updated,
/// never deleted. Destructive by design — the frontend confirms first. NOT undoable
/// (history cleared).
#[tauri::command]
pub fn import_from_file(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    path: String,
) -> Result<ImportOut, String> {
    let json = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let out = crate::archive::import_json(&mut state.lock().unwrap(), &json)?;
    emit_delta(&app, out.delta, window.label());
    // A template write never reaches `emit_delta`'s nudge on its own (an import of an
    // empty outline into an empty store changes no node), so nudge for it as a save does.
    if out.templates.imported > 0 {
        crate::sync::nudge(crate::sync::Nudge::Commit);
    }
    Ok(ImportOut {
        imported: out.nodes,
        collapsed: out.collapsed,
        templates: out.templates,
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletedInfo {
    pub units: usize,
    pub nodes: usize,
}

/// What "Clear Completed" WOULD remove (for the confirmation dialog).
#[tauri::command]
pub fn completed_units_info(state: State<StoreState>) -> Result<CompletedInfo, String> {
    let store = state.lock().unwrap();
    let units = crate::archive::collect(&store, None);
    let nodes = units.iter().map(|u| store.descendants(*u).len()).sum();
    Ok(CompletedInfo {
        units: units.len(),
        nodes,
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearOut {
    pub archived: usize,
    pub path: String,
}

/// Manual "Clear Completed": archive every completed unit to disk FIRST, then delete
/// (never lose data we couldn't back up). Non-undoable, mirroring the SwiftUI app.
#[tauri::command]
pub fn clear_completed(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    paths: State<AppPaths>,
) -> Result<ClearOut, String> {
    let mut store = state.lock().unwrap();
    let units = crate::archive::collect(&store, None);
    if units.is_empty() {
        return Ok(ClearOut {
            archived: 0,
            path: String::new(),
        });
    }
    let doc = crate::archive::document(&store, &units, &Default::default(), false);
    let dir = crate::archive::archive_dir(&paths.0);
    let path = crate::archive::write_archive(&dir, &doc)?;
    let nodes: usize = units.iter().map(|u| store.descendants(*u).len()).sum();
    let delta = store.delete_archived(&units)?;
    drop(store);
    emit_delta(&app, delta, window.label());
    Ok(ClearOut {
        archived: nodes,
        path: path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub fn archive_dir_path(paths: State<AppPaths>) -> Result<String, String> {
    let dir = crate::archive::archive_dir(&paths.0);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().into_owned())
}

// MARK: Sync configuration

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfigOut {
    pub url: String,
    pub access_client_id: String,
    pub enabled: bool,
    /// Whether each secret is PRESENT in this process's keychain items (namespaced; see
    /// `sync::keychain`). The values themselves never cross into the webview: a renderer
    /// process has no business holding them, and the panel only needs to know whether to
    /// show "set" or "not set".
    pub has_bearer: bool,
    pub has_access_secret: bool,
    pub device_id: String,
    /// `seed` | `join`, once chosen.
    pub mode: Option<crate::store::SyncMode>,
    /// Where the store stands (see `store::SyncPhase`) — what the panel offers, and the
    /// `expected` it sends back with any change.
    pub phase: crate::store::SyncPhase,
    /// NeedsAttention's reason and way out.
    pub attention: Option<String>,
    /// Only the Mac seeds.
    pub can_seed: bool,
    /// The iPad and iPhone pair by pasting a code (Phase 8.2).
    pub can_pair: bool,
    /// Only the Mac hands codes out.
    pub can_copy_pairing: bool,
}

/// Only the phase — what a window's launch needs (the joining banner). Reads no keychain
/// and mints nothing, unlike `sync_get_config`, so opening a window never spawns
/// `security`.
#[tauri::command]
pub fn sync_phase(state: State<StoreState>) -> crate::store::SyncPhase {
    state.lock().unwrap().sync_phase()
}

/// The Settings panel's view of sync. ASYNC, off the main thread: it reads the keychain,
/// and each read spawns a process.
#[tauri::command]
pub async fn sync_get_config(app: AppHandle) -> Result<SyncConfigOut, String> {
    tauri::async_runtime::spawn_blocking(move || config_out(&app.state::<StoreState>()))
        .await
        .map_err(|e| e.to_string())?
}

fn config_out(state: &StoreState) -> Result<SyncConfigOut, String> {
    let (url, access_client_id, enabled, device_id, mode, phase, attention) = {
        let store = state.lock().unwrap();
        (
            store.get_setting(crate::sync::URL_KEY).unwrap_or_default(),
            store.get_setting(crate::sync::CLIENT_ID_KEY).unwrap_or_default(),
            store.sync_enabled(),
            // Read, never minted: opening Settings (or a failed pairing re-reading it) must
            // leave no `sync.*` key behind (attack-verify 14). A device gets its id when it
            // seeds or joins.
            store.get_setting(crate::sync::DEVICE_KEY).unwrap_or_default(),
            store.sync_mode(),
            store.sync_phase(),
            store.sync_attention().map(str::to_string),
        )
    };
    // Outside the lock: each read spawns a process.
    Ok(SyncConfigOut {
        url,
        access_client_id,
        enabled,
        has_bearer: crate::sync::keychain::read(crate::sync::keychain::Kind::Bearer).is_some(),
        has_access_secret: crate::sync::keychain::read(crate::sync::keychain::Kind::AccessSecret)
            .is_some(),
        device_id,
        mode,
        phase,
        attention,
        can_seed: cfg!(desktop),
        can_pair: cfg!(mobile),
        can_copy_pairing: cfg!(desktop),
    })
}

/// Save the server and credentials, and switch a CONFIGURED store on or off. Secrets go
/// to the keychain; an EMPTY secret means "leave what is already there alone", so the
/// panel can show a blank field without wiping a working credential every time it is
/// saved. Seeding, joining and leaving are `sync_configure`.
///
/// The URL cannot change while a mode is set: a device seeded or joined to one hub and
/// pointed at another would merge one world into the other. Leave sync first.
///
/// ASYNC, off the main thread, and the keychain is written with NO store lock held (it
/// spawns `security` on the Mac): `check_url` → `set_server` under the lock (which can
/// refuse — "leave sync first" — so nothing is written before it) → the secrets → the
/// switch under the lock again.
///
/// On MOBILE it is only the switch (attack-security m4): the server and its credentials
/// arrive through a pairing code (`sync_pair`), which weighs the hub and pins it; this
/// refuses any other URL or Access id than the saved ones, and any secret.
#[tauri::command]
pub async fn sync_set_config(
    app: AppHandle,
    url: String,
    access_client_id: String,
    bearer: Option<String>,
    access_client_secret: Option<String>,
    enabled: bool,
) -> Result<(), String> {
    let handle = app.clone();
    let configured = tauri::async_runtime::spawn_blocking(move || {
        set_config_blocking(&handle, &url, &access_client_id, bearer, access_client_secret, enabled)
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(configured) = configured {
        crate::sync::reset_status(&app, configured);
        crate::sync::emit_config(&app);
    }
    crate::sync::nudge(crate::sync::Nudge::Now);
    Ok(())
}

/// What a mobile `sync_set_config` may change: nothing but the switch.
pub fn mobile_set_config_allowed(
    stored_url: &str,
    stored_client_id: &str,
    url: &str,
    access_client_id: &str,
    bearer: Option<&str>,
    access_client_secret: Option<&str>,
) -> Result<(), String> {
    let secret_given = |s: Option<&str>| s.is_some_and(|v| !v.trim().is_empty());
    if crate::store::normalized_url(stored_url) != crate::store::normalized_url(url)
        || stored_client_id.trim() != access_client_id.trim()
        || secret_given(bearer)
        || secret_given(access_client_secret)
    {
        return Err("on this device the server and its credentials come from a pairing code — \
                    paste one in Settings ▸ Sync"
            .into());
    }
    Ok(())
}

/// `sync_set_config`'s body: `Some(configured)` when the switch moved.
fn set_config_blocking(
    app: &AppHandle,
    url: &str,
    access_client_id: &str,
    bearer: Option<String>,
    access_client_secret: Option<String>,
    enabled: bool,
) -> Result<Option<bool>, String> {
    let state = app.state::<StoreState>();
    if cfg!(mobile) {
        let store = state.lock().unwrap();
        mobile_set_config_allowed(
            &store.get_setting(crate::sync::URL_KEY).unwrap_or_default(),
            &store.get_setting(crate::sync::CLIENT_ID_KEY).unwrap_or_default(),
            url,
            access_client_id,
            bearer.as_deref(),
            access_client_secret.as_deref(),
        )?;
    }
    // A dev build or a PROMPTFLOW_STORE run never points at a remote hub by accident.
    crate::sync::keychain::check_url(url)?;
    state.lock().unwrap().set_server(url, access_client_id)?;
    if let Some(b) = bearer.filter(|b| !b.is_empty()) {
        crate::sync::keychain::write(crate::sync::keychain::Kind::Bearer, b.trim())?;
    }
    if let Some(s) = access_client_secret.filter(|s| !s.is_empty()) {
        crate::sync::keychain::write(crate::sync::keychain::Kind::AccessSecret, s.trim())?;
    }
    let mut store = state.lock().unwrap();
    let toggled = enabled != store.sync_enabled();
    store.set_sync_enabled(enabled)?;
    Ok(toggled.then(|| store.sync_enabled() && store.sync_mode().is_some()))
}

/// What `sync_configure` hands back: the Join backup's path.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureOut {
    pub backup: Option<String>,
}

/// Seed, Join or Leave — `action` is `seed` | `join` | `leave` — compare-and-set on the
/// phase the panel showed (`expected`), so a stale window fails "changed in another
/// window" instead of acting. Seed and Join reach the hub first (their preflights), so
/// this runs off the main thread. Every change resets the status, tells every window
/// (`sync://config`) and wakes the loop.
#[tauri::command]
pub async fn sync_configure(
    app: AppHandle,
    action: String,
    expected: crate::store::SyncPhase,
) -> Result<ConfigureOut, String> {
    let handle = app.clone();
    let out = tauri::async_runtime::spawn_blocking(move || -> Result<ConfigureOut, String> {
        let state = handle.state::<StoreState>();
        let paths = handle.state::<AppPaths>();
        match action.as_str() {
            "seed" => {
                let secrets = crate::sync::Secrets::from_keychain();
                crate::sync::configure_seed(&crate::sync::agent(), &state, &secrets, expected)?;
                Ok(ConfigureOut { backup: None })
            }
            // On mobile a Join is made by pasting a pairing code (`sync_pair`), which weighs
            // the hub the code names and pins the Join to it (attack-security m4).
            "join" if cfg!(mobile) => Err("on this device, join by pasting a pairing code".into()),
            "join" => {
                let secrets = crate::sync::Secrets::from_keychain();
                let dir = crate::archive::archive_dir(&paths.0);
                let done = crate::sync::configure_join(
                    &crate::sync::agent(),
                    &state,
                    &secrets,
                    expected,
                    &dir,
                )?;
                if let Some(d) = done.delta.filter(|d| !d.ops.is_empty()) {
                    let _ = handle.emit("store://delta", &d);
                }
                Ok(ConfigureOut {
                    backup: done.backup.map(|p| p.to_string_lossy().into_owned()),
                })
            }
            "leave" => {
                state
                    .lock()
                    .unwrap()
                    .configure_sync(expected, crate::store::SyncTarget::Leave)?;
                // A device that leaves keeps no credentials (attack-security m5): iOS
                // keychain items outlive the app, and a Leave says "not this hub any more".
                // To sync again it is paired again. (The Mac keeps its items, as before.)
                #[cfg(mobile)]
                for k in [crate::sync::keychain::Kind::Bearer, crate::sync::keychain::Kind::AccessSecret] {
                    let _ = crate::sync::keychain::delete(k);
                }
                Ok(ConfigureOut { backup: None })
            }
            other => Err(format!("unknown sync action {other:?}")),
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    let configured = {
        let state = app.state::<StoreState>();
        let store = state.lock().unwrap();
        store.sync_enabled() && store.sync_mode().is_some()
    };
    crate::sync::reset_status(&app, configured);
    crate::sync::emit_config(&app);
    crate::sync::nudge(crate::sync::Nudge::Now);
    Ok(out)
}

/// The Join confirmation's numbers — this device's nodes and templates, the hub's — or
/// the reason there is nothing to join. Reaches the hub, so off the main thread.
#[tauri::command]
pub async fn sync_join_preview(app: AppHandle) -> Result<crate::sync::JoinPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<StoreState>();
        let secrets = crate::sync::Secrets::from_keychain();
        crate::sync::join_preview(&crate::sync::agent(), &state, &secrets)
    })
    .await
    .map_err(|e| e.to_string())?
}

// MARK: Pairing (Phase 8.2)

/// What "Copy pairing code" answers: how long until the Mac's clipboard is cleared of it,
/// and the hub's size. NEVER the code — it went onto the pasteboard from Rust.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyOut {
    pub clears_in_secs: u64,
    pub hub_nodes: i64,
}

/// The command's body, pure: issue a code, hand it to `put` (the pasteboard), answer
/// without it (attack-verify 13 — what pins "the code never comes back" is this, not a
/// struct's shape).
pub fn copy_pairing_code_with(
    issue: impl FnOnce() -> Result<crate::sync::Issued, String>,
    put: impl FnOnce(String) -> Result<(), String>,
    clears_in_secs: u64,
) -> Result<CopyOut, String> {
    let issued = issue()?;
    let hub_nodes = issued.hub_nodes;
    put(issued.code)?;
    Ok(CopyOut { clears_in_secs, hub_nodes })
}

/// Settings ▸ Sync ▸ Copy pairing code (the Mac): the code goes onto the general pasteboard,
/// concealed and transient, and is cleared from it in two minutes if untouched. Reaches the
/// hub (it is weighed first), so off the main thread.
#[cfg(desktop)]
#[tauri::command]
pub async fn sync_copy_pairing_code(app: AppHandle) -> Result<CopyOut, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<StoreState>();
        let secrets = crate::sync::Secrets::from_keychain();
        let out = copy_pairing_code_with(
            || crate::sync::pairing_code_for(&crate::sync::agent(), &state, &secrets, promptflow_core::now_ms()),
            |code| put_on_pasteboard(&app, code),
            CLEAR_AFTER_SECS,
        );
        crate::sync_trace!("copy pairing {}", if out.is_ok() { "issued" } else { "refused" });
        out
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(desktop)]
const CLEAR_AFTER_SECS: u64 = 120;

#[cfg(all(desktop, target_os = "macos"))]
fn put_on_pasteboard(app: &AppHandle, code: String) -> Result<(), String> {
    crate::pasteboard::put_and_clear_later(app, code)
}

#[cfg(all(desktop, not(target_os = "macos")))]
fn put_on_pasteboard(_app: &AppHandle, _code: String) -> Result<(), String> {
    Err("copying a pairing code needs a Mac".into())
}

#[cfg(mobile)]
#[tauri::command]
pub async fn sync_copy_pairing_code() -> Result<CopyOut, String> {
    Err("Copy pairing code is on the Mac".into())
}

/// What a paste answers the panel: `{outcome: "paired", hubNodes, hubTemplates, backup}`,
/// `{outcome: "refreshed"}` or `{outcome: "confirm", preview, pasteMark}`.
#[derive(Debug, serde::Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PairOut {
    Paired {
        hub_nodes: i64,
        hub_templates: i64,
        backup: Option<String>,
    },
    Refreshed,
    Confirm {
        preview: crate::sync::JoinPreview,
        /// The pasteboard's count when the code was pasted (`paste_mark`), for the panel to
        /// hand back with "Replace and pair". A count, never the pasteboard's contents.
        paste_mark: Option<isize>,
    },
}

/// The pasteboard count a pasted code's clear is keyed to (attack-security m6): read ONCE,
/// when the code was pasted — the first call — and carried through the ask, so "Replace and
/// pair" clears the code only if nothing was copied since the PASTE. Read again at the
/// confirmation, as it first was, it matched whatever the user copied while the ask was up,
/// and the clear wiped that instead. A typed code clears nothing.
pub fn paste_mark(
    from_paste: bool,
    confirmed: bool,
    carried: Option<isize>,
    read_now: impl FnOnce() -> Option<isize>,
) -> Option<isize> {
    if !from_paste {
        return None;
    }
    if confirmed {
        return carried;
    }
    read_now()
}

/// Whether the spike harness (`src/spike/`) may run: never on a RELEASE build of a store set
/// up to sync — it logs every key and input to `spike.jsonl` and shows the last ones on
/// screen, which on a paired device is the user's real typing (attack-security M3). A debug
/// build keeps it (the 8.6 check reads its log).
pub fn spike_allowed(release: bool, mode_set: bool) -> bool {
    !(release && mode_set)
}

/// Paste a pairing code (the iPad and iPhone): see `sync::pair_with`. `from_paste` says the
/// code came from a paste event, so the system pasteboard may be cleared of it once paired
/// (only if nothing was copied since the paste — attack-security m6; `paste_mark` is the
/// count the ask handed back, so the confirmation never re-reads it). After a Join: the
/// wipe's delta to every window, the status reset, `sync://config`, a cycle now; on a
/// release build the spike harness goes off and its log is deleted (attack-security M3).
/// The code is never logged.
#[cfg(mobile)]
#[tauri::command]
pub async fn sync_pair(
    app: AppHandle,
    code: String,
    expected: crate::store::SyncPhase,
    confirmed: bool,
    from_paste: bool,
    paste_mark: Option<isize>,
) -> Result<PairOut, String> {
    let handle = app.clone();
    let out = tauri::async_runtime::spawn_blocking(move || -> Result<PairOut, String> {
        let state = handle.state::<StoreState>();
        let paths = handle.state::<AppPaths>();
        #[cfg(target_os = "ios")]
        let pasted_at = self::paste_mark(from_paste, confirmed, paste_mark, || {
            crate::ios_sync::pasteboard_count(&handle)
        });
        #[cfg(not(target_os = "ios"))]
        let pasted_at: Option<isize> = {
            let _ = (from_paste, paste_mark);
            None
        };
        let dir = crate::archive::archive_dir(&paths.0);
        let mut store_keys = crate::sync::keychain::store_pair;
        let outcome = crate::sync::pair_with(
            &crate::sync::agent(),
            &state,
            &code,
            expected,
            confirmed,
            &dir,
            crate::pairing::RELEASE_DEVICE,
            crate::sync::PairKeys {
                has_bearer: &|| {
                    crate::sync::keychain::read_checked(crate::sync::keychain::Kind::Bearer).map(|b| b.is_some())
                },
                store: &mut store_keys,
            },
        );
        let outcome = match outcome {
            Ok(o) => o,
            Err(e) => {
                crate::sync_trace!("pair refused");
                return Err(e);
            }
        };
        #[cfg(target_os = "ios")]
        if !matches!(outcome, crate::sync::PairOutcome::NeedsConfirm(_)) {
            if let Some(count) = pasted_at {
                crate::ios_sync::clear_pasteboard_if_unchanged(&handle, count);
            }
        }
        Ok(match outcome {
            crate::sync::PairOutcome::NeedsConfirm(preview) => {
                crate::sync_trace!("pair confirm");
                PairOut::Confirm { preview, paste_mark: pasted_at }
            }
            crate::sync::PairOutcome::Refreshed { reminted } => {
                crate::sync_trace!("pair refreshed reminted={reminted}");
                PairOut::Refreshed
            }
            crate::sync::PairOutcome::Paired { hub_nodes, hub_templates, backup, delta } => {
                crate::sync_trace!("pair paired hub_nodes={hub_nodes}");
                if let Some(d) = delta.filter(|d| !d.ops.is_empty()) {
                    let _ = handle.emit("store://delta", &d);
                }
                if !spike_allowed(!cfg!(debug_assertions), true) {
                    let _ = state.lock().unwrap().set_setting("spike", "0");
                    let _ = std::fs::remove_file(paths.0.with_file_name("spike.jsonl"));
                    let _ = handle.emit("spike://off", ());
                }
                PairOut::Paired {
                    hub_nodes,
                    hub_templates,
                    backup: backup.map(|p| p.to_string_lossy().into_owned()),
                }
            }
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    if !matches!(out, PairOut::Confirm { .. }) {
        let configured = {
            let state = app.state::<StoreState>();
            let store = state.lock().unwrap();
            store.sync_enabled() && store.sync_mode().is_some()
        };
        crate::sync::reset_status(&app, configured);
        crate::sync::emit_config(&app);
        crate::sync::nudge(crate::sync::Nudge::Now);
    }
    Ok(out)
}

/// The Mac never pairs (attack-security m4): its credentials are entered in Settings, and
/// a pairing would write the INSTALLED app's keychain items.
#[cfg(desktop)]
#[tauri::command]
pub async fn sync_pair() -> Result<PairOut, String> {
    Err("Pairing codes are pasted on the iPad or iPhone — this Mac hands them out (Copy pairing code).".into())
}

/// Ask the join fold (D8.15) from where this window's mirror stands: fold the joined
/// outline, reload first, or nothing (`store::join_fold_answer`). How a window that missed
/// the bootstrap delta folds it too — once, at its own rev.
#[tauri::command]
pub fn take_join_fold(state: State<StoreState>, ask: crate::store::FoldAsk) -> Result<crate::store::FoldAnswer, String> {
    state.lock().unwrap().take_join_fold(ask)
}

/// The status with a fresh `pending` and conflicts count. ASYNC, off the main thread
/// (attack-platform minor 5): it takes the store lock, which a sync cycle applying a large
/// pull can hold for a while — on iOS a main-thread wait there would freeze touch handling
/// and scene callbacks, and the popover asks every 2 s while it is open.
#[tauri::command]
pub async fn sync_status(app: AppHandle) -> Result<crate::sync::SyncStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<StoreState>();
        let store = state.lock().unwrap();
        let mut s = crate::sync::status();
        s.pending = store.pending_count();
        s.conflicts = store.conflict_count();
        s.conflicts_rev = store.conflicts_rev();
        Ok(s)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The conflicts list (D8), newest first — whole, so the panel's Copy can write the text
/// to the clipboard synchronously inside the click (WebKit on iOS allows it only there).
#[tauri::command]
pub fn sync_conflicts(state: State<StoreState>) -> Result<Vec<crate::persist::Conflict>, String> {
    state.lock().unwrap().conflicts()
}

/// Dismiss one entry, and tell every window the new count. Whether it was still there.
#[tauri::command]
pub fn sync_dismiss_conflict(app: AppHandle, state: State<StoreState>, id: i64) -> Result<bool, String> {
    let mut store = state.lock().unwrap();
    let gone = store.dismiss_conflict(id)?;
    crate::sync::publish_conflicts(&app, &store);
    Ok(gone)
}

/// "Dismiss all" (the panel asks first, in-app): every entry up to and including `up_to`,
/// the newest id the panel rendered — never one kept since it last read the list. How many
/// went.
#[tauri::command]
pub fn sync_dismiss_conflicts(app: AppHandle, state: State<StoreState>, up_to: i64) -> Result<usize, String> {
    let mut store = state.lock().unwrap();
    let n = store.dismiss_conflicts_up_to(up_to)?;
    crate::sync::publish_conflicts(&app, &store);
    Ok(n)
}

#[tauri::command]
pub fn sync_now() {
    crate::sync::nudge(crate::sync::Nudge::Now);
}

/// The confirm-once affordance for the hub's mass-delete tripwire. Only ever reached
/// from an explicit button; the client never sets that header on its own.
#[tauri::command]
pub fn sync_confirm_mass_delete() {
    crate::sync::nudge(crate::sync::Nudge::ConfirmMassDelete);
}

/// The mobile spike's measuring harness (`src/spike/`) appends its event log here, one JSON
/// object per line, to `spike.jsonl` beside the store — inside the app's own container on
/// iOS, where `xcrun devicectl device copy from` reads it off the device. Dev
/// instrumentation for Phase 1 of the mobile plan; a store whose `spike` setting is unset
/// never calls it.
#[tauri::command]
pub fn spike_log(state: State<StoreState>, paths: State<AppPaths>, lines: Vec<String>) -> Result<(), String> {
    use std::io::Write;
    if !spike_allowed(!cfg!(debug_assertions), state.lock().unwrap().sync_mode().is_some()) {
        return Err("the spike harness is off on a paired release build".into());
    }
    let path = paths.0.with_file_name("spike.jsonl");
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    for line in lines {
        writeln!(f, "{line}").map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_setting(state: State<StoreState>, key: String) -> Result<Option<String>, String> {
    Ok(state.lock().unwrap().get_setting(&key))
}

/// The settings the WEBVIEW may write: the auto-archive toggle and the spike harness's
/// flags. Nothing else — above all no `sync.*` key, which would move a phase, an epoch or
/// a cursor behind the store's back.
pub fn settable_from_webview(key: &str) -> bool {
    key == "autoArchive" || key.starts_with("spike")
}

#[tauri::command]
pub fn set_setting(state: State<StoreState>, key: String, value: String) -> Result<(), String> {
    if !settable_from_webview(&key) {
        return Err(format!("the setting {key:?} cannot be written from a window"));
    }
    state.lock().unwrap().set_setting(&key, &value)
}

/// The row (⋯) menu's CONTENTS, decided per node kind — pure, so `cargo test` can pin
/// them without an NSMenu. `items` are the entries above the separator; `templates` is the
/// "Prompt Templates" submenu, empty when there is none.
///
/// Every action string must be colon-free: `platform/desktop.rs` parses item ids as
/// `pf-row:<action>:<window>:<node>` with `splitn(4, ':')`, so a colon would shift the
/// window label and `emit_to` would silently no-op on a label that does not exist.
#[derive(Debug, PartialEq)]
pub struct RowMenu {
    pub items: Vec<(String, String)>,
    pub templates: Vec<(String, String)>,
}

pub fn row_menu_items(
    kind: NodeKind,
    has_children: bool,
    templates: &[crate::templates::Template],
) -> RowMenu {
    let mut items: Vec<(String, String)> = Vec::new();
    if kind != NodeKind::Line {
        items.push(("zoom".into(), "Zoom In".into()));
    }
    match kind {
        NodeKind::PromptDraft => {
            items.push(("copy-md".into(), "Copy Markdown".into()));
            items.push(("copy-raw".into(), "Copy Raw".into()));
            if has_children {
                items.push(("copy-subtree".into(), "Copy Subtree".into()));
            }
        }
        NodeKind::Line => {}
        _ => items.push(("copy".into(), "Copy".into())),
    }
    // Prompts only: this fills the panel's text, and the other kinds have no panel. A
    // template on a bullet would silently convert the node, which is not what a menu
    // item called "New Feature: Plan" says it does.
    let subs = if kind == NodeKind::PromptDraft {
        templates
            .iter()
            .map(|t| {
                (
                    crate::templates::menu_action(&t.id),
                    crate::templates::menu_label(&t.name),
                )
            })
            .collect()
    } else {
        Vec::new()
    };
    RowMenu {
        items,
        templates: subs,
    }
}

/// Native row context menu for the ⋯ button — built per node kind, popped up at the
/// button. The chosen item is routed back to the OPENING window as a `row-menu-action`
/// event (see the app-wide menu handler in `platform/desktop.rs`), so the frontend reuses its
/// existing drill / copy / delete / template gestures. Item ids encode
/// `pf-row:<action>:<window-label>:<node-uuid>`. Built + shown on the main thread
/// (AppKit menus are main-thread only; a `#[tauri::command]` may run off it). Desktop
/// only, and not registered on mobile (`generate_handler!`'s `#[cfg(desktop)]` entry).
#[cfg(desktop)]
#[tauri::command]
pub fn popup_row_menu(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    x: f64,
    y: f64,
) -> Result<(), String> {
    // Everything the menu's CONTENTS depend on is read here, under one lock, and the
    // lock is dropped before the main-thread hop — `State<StoreState>` is not `Send`
    // into that closure, and `popup_menu_at` blocks the main thread for the menu's whole
    // lifetime, which is no place to be holding the mutex every keystroke waits on.
    let menu_spec = {
        let store = state.lock().unwrap();
        let kind = store.get(node).ok_or("node not found")?.kind;
        let has_children = !store.ordered_children(node).is_empty();
        row_menu_items(kind, has_children, &store.templates())
    };
    let label = window.label().to_string();
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
            let result = (|| -> tauri::Result<()> {
                let id = |action: &str| format!("pf-row:{action}:{label}:{node}");
                let mut items = Vec::new();
                for (action, text) in &menu_spec.items {
                    items.push(MenuItemBuilder::with_id(id(action), text).build(&app)?);
                }
                let mut b = MenuBuilder::new(&app);
                for it in &items {
                    b = b.item(it);
                }
                // A `Submenu` is an `IsMenuItem`, and its children fire the SAME
                // `app.on_menu_event` as any other item — so the `pf-row:` routing in
                // platform/desktop.rs needs no knowledge that this is nested.
                if !menu_spec.templates.is_empty() {
                    let mut sb = SubmenuBuilder::new(&app, "Prompt Templates");
                    for (action, text) in &menu_spec.templates {
                        sb = sb.text(id(action), text);
                    }
                    let sub = sb.build()?;
                    b = b.item(&sub);
                }
                if !menu_spec.items.is_empty() || !menu_spec.templates.is_empty() {
                    b = b.separator();
                }
                let del = MenuItemBuilder::with_id(id("delete"), "Delete").build(&app)?;
                let menu = b.item(&del).build()?;
                win.popup_menu_at(&menu, tauri::LogicalPosition::new(x, y))?;
                Ok(())
            })();
            if let Err(e) = result {
                eprintln!("popup_row_menu: {e}");
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// The TopBar's Templates menu: every template (choosing one opens it in the editor),
/// then "New Template…". A native NSMenu for the same reasons the ⋯ menu is one — AppKit
/// owns its dismissal, keyboard navigation and screen-edge placement. The selection comes
/// back to the OPENING window as a `templates-menu-action` event; item ids are
/// `pf-tpl:<window>:<action>` (see `templates::topbar_menu_items` and `platform/desktop.rs`).
/// Desktop only, like `popup_row_menu`.
#[cfg(desktop)]
#[tauri::command]
pub fn popup_templates_menu(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    // Read under the lock, popped without it — see `popup_row_menu`.
    let items = crate::templates::topbar_menu_items(&state.lock().unwrap().templates());
    let label = window.label().to_string();
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            use tauri::menu::{MenuBuilder, MenuItemBuilder};
            let result = (|| -> tauri::Result<()> {
                let mut b = MenuBuilder::new(&app);
                let last = items.len() - 1;
                for (i, (action, text)) in items.iter().enumerate() {
                    // "New Template…" is set off from the list it adds to.
                    if i == last && i > 0 {
                        b = b.separator();
                    }
                    let item =
                        MenuItemBuilder::with_id(format!("pf-tpl:{label}:{action}"), text)
                            .build(&app)?;
                    b = b.item(&item);
                }
                win.popup_menu_at(&b.build()?, tauri::LogicalPosition::new(x, y))?;
                Ok(())
            })();
            if let Err(e) = result {
                eprintln!("popup_templates_menu: {e}");
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Fill a prompt from a template. The mutation is the store's `apply_template`, which is
/// deliberately not `set_text` (see its doc comment: undo coalescing, cleared runs,
/// cleared completion).
#[tauri::command]
pub fn apply_prompt_template(
    app: AppHandle,
    window: WebviewWindow,
    state: State<StoreState>,
    node: Uuid,
    template: String,
) -> Result<MutationOut, String> {
    let r = {
        let mut store = state.lock().unwrap();
        let body = store
            .template(&template)?
            .ok_or_else(|| format!("no such prompt template: {template}"))?
            .body;
        store.apply_template(node, body)
    };
    run_mutation(&app, &window, r)
}

/// Every template, sorted by name, bodies included — the editor opens on one of these.
#[tauri::command]
pub fn prompt_templates(state: State<StoreState>) -> Vec<crate::templates::Template> {
    state.lock().unwrap().templates()
}

/// Create (`id` absent, or no longer in the table) or update a template. Answers
/// `{status: "saved" | "unchanged", template}` — the row as stored, so a new template's
/// editor learns the id its next save must name — or `{status: "conflict"}` when the row
/// moved on past `base` (the `updatedAt` the editor opened on) and nothing was written.
/// No event: every menu reads the table when it opens, so each window's next one is
/// current. A template save never reaches `emit_delta` (it changes no node), so it nudges
/// the sync loop itself.
#[tauri::command]
pub fn save_prompt_template(
    state: State<StoreState>,
    id: Option<String>,
    name: String,
    body: String,
    base: Option<i64>,
) -> Result<crate::templates::SaveOutcome, String> {
    let out = state
        .lock()
        .unwrap()
        .save_template(id.as_deref(), &name, &body, base)?;
    if matches!(out, crate::templates::SaveOutcome::Saved { .. }) {
        crate::sync::nudge(crate::sync::Nudge::Commit);
    }
    Ok(out)
}

#[tauri::command]
pub fn delete_prompt_template(state: State<StoreState>, id: String) -> Result<(), String> {
    if state.lock().unwrap().delete_template(&id)? {
        crate::sync::nudge(crate::sync::Nudge::Commit);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::templates::Template;

    fn tpl(id: &str, name: &str) -> Template {
        Template {
            id: id.into(),
            name: name.into(),
            body: "x".into(),
            updated_at: 7,
        }
    }

    /// The keys `PromptTemplate` in api.ts reads. qa.mjs stubs this same shape, so a
    /// mismatch here would pass there and break the editor in the real app.
    /// The JSON the Sync panel reads — `src/state/sync.ts`'s `SyncConfig`, `SyncPhase`,
    /// `JoinPreview` and `sync_configure`'s answer — pinned key for key, so a rename on
    /// either side fails here rather than as an empty panel. (Built by hand: the command
    /// itself reads the keychain, which no test may touch.)
    #[test]
    fn the_sync_commands_answer_in_the_shapes_the_panel_reads() {
        use crate::store::{SyncMode, SyncPhase};
        let out = SyncConfigOut {
            url: "http://127.0.0.1:1".into(),
            access_client_id: "id".into(),
            enabled: true,
            has_bearer: true,
            has_access_secret: false,
            device_id: "dev".into(),
            mode: Some(SyncMode::Join),
            phase: SyncPhase::JoinPending,
            attention: None,
            can_seed: true,
            can_pair: false,
            can_copy_pairing: true,
        };
        assert_eq!(
            serde_json::to_value(&out).unwrap(),
            serde_json::json!({
                "url": "http://127.0.0.1:1", "accessClientId": "id", "enabled": true,
                "hasBearer": true, "hasAccessSecret": false, "deviceId": "dev", "mode": "join",
                "phase": "joinPending", "attention": null, "canSeed": true,
                "canPair": false, "canCopyPairing": true
            })
        );
        // Pairing (8.2): the three answers a paste can get, and Copy's — which has no code.
        let preview = crate::sync::JoinPreview { hub_nodes: 63, hub_templates: 3, local_nodes: 11046, local_templates: 3 };
        assert_eq!(
            serde_json::to_value(PairOut::Paired { hub_nodes: 63, hub_templates: 3, backup: Some("/a/pre-join-x.json".into()) }).unwrap(),
            serde_json::json!({"outcome": "paired", "hubNodes": 63, "hubTemplates": 3, "backup": "/a/pre-join-x.json"})
        );
        assert_eq!(serde_json::to_value(PairOut::Refreshed).unwrap(), serde_json::json!({"outcome": "refreshed"}));
        assert_eq!(
            serde_json::to_value(PairOut::Confirm { preview, paste_mark: Some(17) }).unwrap(),
            serde_json::json!({"outcome": "confirm", "preview": {"hubNodes": 63, "hubTemplates": 3, "localNodes": 11046, "localTemplates": 3}, "pasteMark": 17})
        );
        assert_eq!(
            serde_json::to_value(CopyOut { clears_in_secs: 120, hub_nodes: 63 }).unwrap(),
            serde_json::json!({"clearsInSecs": 120, "hubNodes": 63})
        );
        let phases = [
            (SyncPhase::Unconfigured, "unconfigured"),
            (SyncPhase::SeedPending, "seedPending"),
            (SyncPhase::Seeded, "seeded"),
            (SyncPhase::JoinPending, "joinPending"),
            (SyncPhase::Joined, "joined"),
            (SyncPhase::NeedsAttention, "needsAttention"),
        ];
        for (p, s) in phases {
            assert_eq!(serde_json::to_value(p).unwrap(), s);
            // …and the panel's `expected` comes back as the same string.
            assert_eq!(serde_json::from_value::<SyncPhase>(serde_json::json!(s)).unwrap(), p);
        }
        assert_eq!(serde_json::to_value(SyncMode::Seed).unwrap(), "seed");
        let preview = crate::sync::JoinPreview { hub_nodes: 1203, hub_templates: 3, local_nodes: 630, local_templates: 2 };
        assert_eq!(
            serde_json::to_value(&preview).unwrap(),
            serde_json::json!({"hubNodes": 1203, "hubTemplates": 3, "localNodes": 630, "localTemplates": 2})
        );
        assert_eq!(
            serde_json::to_value(ConfigureOut { backup: Some("/a/pre-join-x.json".into()) }).unwrap(),
            serde_json::json!({"backup": "/a/pre-join-x.json"})
        );
    }

    /// attack-verify 13 (M8.2g): "Copy pairing code" puts the code on the pasteboard and
    /// answers WITHOUT it — the answer is what reaches the webview.
    #[test]
    fn copy_pairing_code_hands_the_code_to_the_pasteboard_and_never_to_the_window() {
        let put = std::cell::RefCell::new(None::<String>);
        let out = copy_pairing_code_with(
            || Ok(crate::sync::Issued { code: "pfpair1-secretcode".into(), hub_nodes: 63 }),
            |c| {
                *put.borrow_mut() = Some(c);
                Ok(())
            },
            120,
        )
        .unwrap();
        assert_eq!(put.borrow().as_deref(), Some("pfpair1-secretcode"));
        let json = serde_json::to_string(&out).unwrap();
        assert!(!json.contains("pfpair"), "{json}");
        assert!(!format!("{out:?}").contains("pfpair"));
        // A refusal puts nothing on the pasteboard.
        let none = std::cell::RefCell::new(false);
        let r = copy_pairing_code_with(|| Err("Turn sync on first".into()), |_| {
            *none.borrow_mut() = true;
            Ok(())
        }, 120);
        assert_eq!(r.unwrap_err(), "Turn sync on first");
        assert!(!*none.borrow());
    }

    /// attack-security M3: the spike harness never runs on a paired release build.
    /// attack-security m6, on the confirm path: the count is read once, at the paste, and
    /// the confirmation hands back the one the ask carried — it never reads the pasteboard
    /// again (what the user copied while the ask was up must survive the clear).
    #[test]
    fn a_pastes_count_is_read_once_at_the_paste_and_carried_through_the_ask() {
        let never = || -> Option<isize> { panic!("the confirmation re-read the pasteboard") };
        assert_eq!(paste_mark(true, false, None, || Some(41)), Some(41), "the paste reads it");
        assert_eq!(paste_mark(true, true, Some(41), never), Some(41), "the confirmation carries it");
        assert_eq!(paste_mark(true, true, None, never), None, "nothing carried, nothing cleared");
        assert_eq!(paste_mark(false, false, Some(41), never), None, "a typed code clears nothing");
        assert_eq!(paste_mark(false, true, Some(41), never), None);
    }

    #[test]
    fn the_spike_harness_is_off_on_a_paired_release_build() {
        assert!(spike_allowed(false, true), "a debug build keeps it (the 8.6 check)");
        assert!(spike_allowed(true, false), "an unpaired release build (Phase 1's iPad)");
        assert!(!spike_allowed(true, true));
    }

    /// attack-security m4: on mobile `sync_set_config` is the switch alone — the saved URL
    /// (trailing slash or not) and Access id, no secret; anything else is refused.
    #[test]
    fn on_mobile_set_config_is_only_the_switch() {
        let ok = |url: &str, id: &str, b: Option<&str>, s: Option<&str>| {
            mobile_set_config_allowed("http://127.0.0.1:47011", "", url, id, b, s).is_ok()
        };
        assert!(ok("http://127.0.0.1:47011", "", None, None));
        assert!(ok("http://127.0.0.1:47011/", "", Some(""), Some("  ")), "blank secrets are 'unchanged'");
        assert!(!ok("http://10.0.0.9:47011", "", None, None), "another server");
        assert!(!ok("http://127.0.0.1:47011", "some-id", None, None), "another Access id");
        assert!(!ok("http://127.0.0.1:47011", "", Some("bearer"), None), "a bearer");
        assert!(!ok("http://127.0.0.1:47011", "", None, Some("secret")), "an Access secret");
    }

    /// What a window's launch asks for (`sync_phase`) writes nothing: a fresh store answers
    /// its phase without minting a device id.
    #[test]
    fn the_launch_phase_query_mints_nothing() {
        let store = crate::store::Store::open_in_memory_for_tests();
        assert_eq!(store.sync_phase(), crate::store::SyncPhase::Unconfigured);
        assert_eq!(store.get_setting(crate::sync::DEVICE_KEY), None);
    }

    /// The webview may write the auto-archive toggle and the spike flags — never a
    /// `sync.*` key, which would move a phase, an epoch or a cursor behind the store.
    #[test]
    fn the_webview_may_set_only_allow_listed_settings() {
        for ok in ["autoArchive", "spike", "spikeBench", "spikeFocus"] {
            assert!(settable_from_webview(ok), "{ok}");
        }
        for no in [
            "sync.mode", "sync.enabled", "sync.cursor", "sync.epoch", "sync.hub_id", "sync.url",
            "focusOrderMigrated", "promptTemplatesSeeded", "autoarchive", "", "joinFold",
        ] {
            assert!(!settable_from_webview(no), "{no}");
        }
    }

    #[test]
    fn a_template_has_the_shape_the_editor_reads() {
        assert_eq!(
            serde_json::to_value(tpl("a", "A")).unwrap(),
            serde_json::json!({ "id": "a", "name": "A", "body": "x", "updatedAt": 7 })
        );
    }

    /// The three answers `savePromptTemplate` in api.ts tells apart, by `status`.
    #[test]
    fn a_save_answers_in_the_shape_the_editor_reads() {
        use crate::templates::SaveOutcome;
        assert_eq!(
            serde_json::to_value(SaveOutcome::Saved { template: tpl("a", "A") }).unwrap(),
            serde_json::json!({ "status": "saved", "template": { "id": "a", "name": "A", "body": "x", "updatedAt": 7 } })
        );
        assert_eq!(
            serde_json::to_value(SaveOutcome::Unchanged { template: tpl("a", "A") }).unwrap()["status"],
            "unchanged"
        );
        assert_eq!(
            serde_json::to_value(SaveOutcome::Conflict).unwrap(),
            serde_json::json!({ "status": "conflict" })
        );
    }

    #[test]
    fn only_a_prompt_gets_the_templates_submenu() {
        let list = vec![tpl("New-Feature-Plan", "New Feature: Plan")];
        assert_eq!(
            row_menu_items(NodeKind::PromptDraft, false, &list).templates,
            vec![(
                "tpl-New-Feature-Plan".to_string(),
                "New Feature: Plan".to_string()
            )]
        );
        for kind in [NodeKind::BulletPoint, NodeKind::Checkbox, NodeKind::Line] {
            assert!(
                row_menu_items(kind, false, &list).templates.is_empty(),
                "{kind:?} must not offer templates"
            );
        }
    }

    /// No templates ⇒ no submenu at all, rather than an empty one to click into.
    #[test]
    fn an_empty_table_produces_no_submenu() {
        assert!(row_menu_items(NodeKind::PromptDraft, false, &[]).templates.is_empty());
    }

    /// The failure mode is a SILENTLY misrouted event: `platform/desktop.rs` splits the item id with
    /// `splitn(4, ':')`, so a colon in an action shifts the window label and `emit_to`
    /// no-ops on a label that does not exist. Nothing would appear to happen.
    #[test]
    fn no_action_string_contains_a_colon() {
        let list = vec![
            tpl("A-B_c.1", "A & B"),
            tpl("0b7e2a8c-1f0e-4f43-9a51-3f8e0c2d9b11", "Made in the app"),
        ];
        for kind in [
            NodeKind::BulletPoint,
            NodeKind::Checkbox,
            NodeKind::PromptDraft,
            NodeKind::Line,
        ] {
            for has_children in [false, true] {
                let m = row_menu_items(kind, has_children, &list);
                for (action, _) in m.items.iter().chain(m.templates.iter()) {
                    assert!(!action.contains(':'), "{kind:?}: action `{action}` has a colon");
                }
            }
        }
    }

    /// The per-kind map the row-interaction spec records, unchanged by this feature.
    #[test]
    fn the_existing_per_kind_items_are_untouched() {
        let acts = |k, c| {
            row_menu_items(k, c, &[])
                .items
                .into_iter()
                .map(|(a, _)| a)
                .collect::<Vec<_>>()
        };
        assert_eq!(acts(NodeKind::Line, false), Vec::<String>::new());
        assert_eq!(acts(NodeKind::BulletPoint, false), vec!["zoom", "copy"]);
        assert_eq!(
            acts(NodeKind::PromptDraft, false),
            vec!["zoom", "copy-md", "copy-raw"]
        );
        assert_eq!(
            acts(NodeKind::PromptDraft, true),
            vec!["zoom", "copy-md", "copy-raw", "copy-subtree"]
        );
    }

    /// A `&` in a template's name must reach AppKit doubled, or muda eats it as a
    /// mnemonic marker and "Discuss & Plan" renders as "Discuss  Plan".
    #[test]
    fn a_template_name_keeps_its_ampersand() {
        let list = vec![tpl("x", "Discuss & Plan")];
        assert_eq!(
            row_menu_items(NodeKind::PromptDraft, false, &list).templates[0].1,
            "Discuss && Plan"
        );
    }
}
