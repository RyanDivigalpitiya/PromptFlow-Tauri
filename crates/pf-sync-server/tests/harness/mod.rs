//! Two fake devices and an in-process hub.
//!
//! `Hub` serves the REAL axum router (auth layer included) over a temp database.
//! `Device` is a minimal but honest client: its own replica, an outbox coalesced per
//! node, a delete journal, a cursor, and the `pull → apply → push → apply current`
//! cycle both shipping clients run. It merges with `promptflow-core`'s `Side::Client`,
//! which is the same code the Tauri client calls and the same rules the Swift client is
//! pinned to by fixtures — so a scenario that passes here is a property of the protocol
//! rather than of one client.
//!
//! What it deliberately does NOT model: per-client concerns like the Tauri undo stack,
//! the iPad's bootstrap UI, or SQLite transaction seams. Those belong to their own
//! suites; this file is about the wire.

#![allow(dead_code)]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use pf_sync_server::api::{router, AppState};
use pf_sync_server::config::Config;
use promptflow_core::merge::{
    merge_delete, merge_template_delete, merge_template_upsert, merge_upsert, NodeState, Side,
    Stored, StoredTemplate, TreeLookup,
};
use promptflow_core::model::{now_ms, NodeKind, GAP};
use promptflow_core::splice::splice_ranges;
use promptflow_core::wire::{
    ChangesResponse, Current, OpResult, PushRequest, PushResponse, SnapshotResponse,
    TemplateOp, TemplateResult, WireNode, WireOp, WireTemplate, CONFIRM_MASS_DELETE_HEADER,
    PROTOCOL_VERSION,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

pub const BEARER: &str = "test-bearer-token-0123456789abcdef0123456789abcdef";

// MARK: - The hub under test

pub struct Hub {
    router: axum::Router,
    pub inner: Arc<tokio::sync::Mutex<pf_sync_server::hub::Hub>>,
    pub metrics: Arc<pf_sync_server::metrics::Metrics>,
    /// Live updates (Phase 14): what the router's `/v1/wait` holds listen to — `close()` is
    /// the SIGINT path.
    pub live: Arc<pf_sync_server::live::Live>,
    /// The database file, for a hub opened `on_disk` — what the status listener reads.
    pub db_path: Option<std::path::PathBuf>,
}

pub struct Raw {
    pub status: u16,
    pub json: serde_json::Value,
    /// The response body's size on the wire — what a client's read limit is weighed
    /// against.
    pub bytes: usize,
    /// The answer's `Cache-Control` ("" when it has none).
    pub cache: String,
    /// The raw body, for byte-level assertions (a key's position).
    pub text: String,
}

impl Hub {
    pub async fn new() -> Hub {
        Self::with(pf_sync_server::hub::Hub::open_memory().unwrap(), None)
    }

    /// A hub over a database FILE, for the one kind of test that has to reach under the
    /// API and write a row no endpoint would (a second connection to the same file).
    pub async fn on_disk(path: &std::path::Path) -> Hub {
        Self::with(pf_sync_server::hub::Hub::open(path).unwrap(), Some(path.to_path_buf()))
    }

    fn with(hub: pf_sync_server::hub::Hub, db_path: Option<std::path::PathBuf>) -> Hub {
        let metrics = Arc::new(pf_sync_server::metrics::Metrics::new(now_ms()));
        // As `lib.rs::run` builds it: from the log's end, before the hub moves into its mutex.
        let live = Arc::new(pf_sync_server::live::Live::new(
            hub.with_conn(pf_sync_server::live::latest_seq).unwrap(),
            metrics.clone(),
        ));
        let inner = Arc::new(tokio::sync::Mutex::new(hub));
        let config: Config = toml::from_str(&format!(
            r#"
            bearer_token = "{BEARER}"
            require_access = false
        "#
        ))
        .unwrap();
        let state = AppState {
            hub: inner.clone(),
            config: Arc::new(config),
            logged_iss: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            metrics: metrics.clone(),
            live: live.clone(),
        };
        Hub {
            router: router(state),
            inner,
            metrics,
            live,
            db_path,
        }
    }

    /// One request to the STATUS listener's router (an `on_disk` hub only: it reads the
    /// database file through a connection of its own, never this hub's).
    pub async fn raw_status(&self, path: &str, headers: &[(&str, &str)]) -> Raw {
        let state = pf_sync_server::status::StatusState {
            db_path: self.db_path.clone().expect("the status surface reads a database FILE"),
            metrics: self.metrics.clone(),
        };
        let mut req = Request::get(path);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let res = pf_sync_server::status::router(state)
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = res.status().as_u16();
        let cache = res
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        assert_eq!(cache, "no-store", "every status answer is no-store ({path} → {status})");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        Raw {
            status,
            json,
            bytes: bytes.len(),
            cache,
            text: String::from_utf8_lossy(&bytes).into_owned(),
        }
    }

    /// The status listener's raw body, as text (for the privacy canary).
    pub async fn status_text(&self, path: &str) -> String {
        let state = pf_sync_server::status::StatusState {
            db_path: self.db_path.clone().unwrap(),
            metrics: self.metrics.clone(),
        };
        let res = pf_sync_server::status::router(state)
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    async fn send(&self, req: Request<Body>) -> Raw {
        send_on(self.router.clone(), req).await
    }

    // MARK: Live updates (Phase 14)

    /// `GET /v1/wait?since=…&device=…[&wait=…]`, awaited.
    pub async fn raw_wait(&self, since: i64, device: &str, wait: Option<u32>) -> Raw {
        self.send(wait_request(&wait_query(since, device, wait))).await
    }

    /// `GET /v1/wait?<query>` with the query as given (malformed ones included).
    pub async fn raw_wait_q(&self, query: &str) -> Raw {
        self.send(wait_request(query)).await
    }

    /// A wait as its own task, so a test can act while the hub holds it (abort the handle
    /// and the hub sees its client go away).
    pub fn spawn_wait(&self, since: i64, device: &str, wait: Option<u32>) -> tokio::task::JoinHandle<Raw> {
        let router = self.router.clone();
        let req = wait_request(&wait_query(since, device, wait));
        tokio::spawn(send_on(router, req))
    }

    /// A wait sent with the given bearer (`None` = no Authorization header at all).
    pub async fn raw_wait_bearer(&self, bearer: Option<&str>) -> Raw {
        let mut req = Request::get("/v1/wait?since=-1&device=probe");
        if let Some(b) = bearer {
            req = req.header("authorization", format!("Bearer {b}"));
        }
        self.send(req.body(Body::empty()).unwrap()).await
    }

    /// Whether `device` holds a wait on the hub now.
    pub fn holds(&self, device: &str) -> bool {
        self.metrics.live.holds(device)
    }

    /// Yield until `device` holds a wait (the handler has entered its hold), at most ~1000
    /// scheduler turns — no clock involved, so it works on a paused runtime too.
    pub async fn until_held(&self, device: &str) {
        for _ in 0..1000 {
            if self.holds(device) {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("{device} never held a wait");
    }

    /// `until_held` on a REAL clock (a multi-thread runtime): polls every millisecond, for
    /// at most `within`.
    pub async fn until_held_within(&self, device: &str, within: std::time::Duration) {
        let start = std::time::Instant::now();
        while !self.holds(device) {
            assert!(start.elapsed() < within, "{device} never held a wait within {within:?}");
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
    }

    pub fn live(&self) -> pf_sync_server::metrics::LiveCounts {
        self.metrics.live.counts()
    }

    pub async fn raw_snapshot(&self) -> Raw {
        self.send(
            Request::get("/v1/snapshot")
                .header("authorization", format!("Bearer {BEARER}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
    }

    pub async fn raw_changes(&self, since: i64, device: &str) -> Raw {
        self.raw_changes_q(since, device, "").await
    }

    /// A changes request with extra query parameters (a device report) appended.
    pub async fn raw_changes_q(&self, since: i64, device: &str, extra: &str) -> Raw {
        let extra = if extra.is_empty() { String::new() } else { format!("&{extra}") };
        self.send(
            Request::get(format!("/v1/changes?since={since}&device={device}{extra}"))
                .header("authorization", format!("Bearer {BEARER}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
    }

    /// A snapshot with a raw query string (`device=…&label=…`); empty = none at all.
    pub async fn raw_snapshot_q(&self, query: &str) -> Raw {
        let uri = if query.is_empty() {
            "/v1/snapshot".to_string()
        } else {
            format!("/v1/snapshot?{query}")
        };
        self.send(
            Request::get(uri)
                .header("authorization", format!("Bearer {BEARER}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
    }

    pub async fn raw_push(&self, body: &serde_json::Value, confirm: bool) -> Raw {
        self.raw_push_bytes(body.to_string().into_bytes(), confirm).await
    }

    /// A push with a raw query string (a device report).
    pub async fn raw_push_q(&self, body: &serde_json::Value, query: &str, confirm: bool) -> Raw {
        self.raw_push_bytes_q(body.to_string().into_bytes(), query, confirm).await
    }

    /// A push body sent as given — for bodies no `serde_json::Value` would produce (too
    /// large, not JSON at all).
    pub async fn raw_push_bytes(&self, body: Vec<u8>, confirm: bool) -> Raw {
        self.raw_push_bytes_q(body, "", confirm).await
    }

    pub async fn raw_push_bytes_q(&self, body: Vec<u8>, query: &str, confirm: bool) -> Raw {
        let uri = if query.is_empty() {
            "/v1/push".to_string()
        } else {
            format!("/v1/push?{query}")
        };
        let mut req = Request::post(uri)
            .header("authorization", format!("Bearer {BEARER}"))
            .header("content-type", "application/json");
        if confirm {
            req = req.header(CONFIRM_MASS_DELETE_HEADER, "true");
        }
        self.send(req.body(Body::from(body)).unwrap()).await
    }

    /// `None` = send no Authorization header at all.
    pub async fn raw_health(&self, bearer: Option<&str>) -> Raw {
        let mut req = Request::get("/v1/health");
        if let Some(b) = bearer {
            req = req.header("authorization", format!("Bearer {b}"));
        }
        self.send(req.body(Body::empty()).unwrap()).await
    }

    // Direct inspection — assertions about stored state, not about the wire.

    pub async fn node(&self, id: Uuid) -> Option<WireNode> {
        let mut hub = self.inner.lock().await;
        hub.snapshot()
            .unwrap()
            .nodes
            .into_iter()
            .find(|n| n.id == id)
    }

    pub async fn live_count(&self) -> usize {
        let mut hub = self.inner.lock().await;
        hub.snapshot().unwrap().nodes.len()
    }

    pub async fn latest_seq(&self) -> i64 {
        let hub = self.inner.lock().await;
        hub.health().unwrap().latest_seq
    }

    pub async fn template(&self, id: &str) -> Option<WireTemplate> {
        let mut hub = self.inner.lock().await;
        hub.snapshot()
            .unwrap()
            .templates
            .into_iter()
            .find(|t| t.id == id)
    }

    pub async fn health(&self) -> promptflow_core::wire::HealthResponse {
        let hub = self.inner.lock().await;
        hub.health().unwrap()
    }

    // What the status surface reads — through its own query functions, on this hub's
    // connection.

    pub async fn with_conn<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> T) -> T {
        let hub = self.inner.lock().await;
        hub.with_conn(f)
    }

    pub async fn days(&self) -> Vec<pf_sync_server::status::Day> {
        self.with_conn(|c| pf_sync_server::status::days(c, now_ms()).unwrap()).await
    }

    /// Today's (syncs, conflicts).
    pub async fn today(&self) -> (i64, i64) {
        let d = self.days().await;
        let last = d.last().unwrap();
        (last.syncs, last.conflicts)
    }

    pub async fn devices(&self) -> Vec<pf_sync_server::status::DeviceStats> {
        self.with_conn(|c| pf_sync_server::status::devices(c).unwrap()).await
    }

    pub async fn device_row(&self, id: &str) -> Option<pf_sync_server::status::DeviceStats> {
        self.devices().await.into_iter().find(|d| d.id == id)
    }

    pub async fn integrity(&self) -> pf_sync_server::status::Integrity {
        self.with_conn(|c| pf_sync_server::status::integrity(c).unwrap()).await
    }

    /// The raw `last_pull_seq` (the status surface serves only `behind`).
    pub async fn last_pull_seq(&self, id: &str) -> Option<i64> {
        self.with_conn(|c| {
            c.query_row(
                "SELECT last_pull_seq FROM devices WHERE device_id = ?1",
                [id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .ok()
            .flatten()
        })
        .await
    }
}

fn wait_query(since: i64, device: &str, wait: Option<u32>) -> String {
    match wait {
        Some(w) => format!("since={since}&device={device}&wait={w}"),
        None => format!("since={since}&device={device}"),
    }
}

fn wait_request(query: &str) -> Request<Body> {
    Request::get(format!("/v1/wait?{query}"))
        .header("authorization", format!("Bearer {BEARER}"))
        .body(Body::empty())
        .unwrap()
}

/// One request through the real router.
async fn send_on(router: axum::Router, req: Request<Body>) -> Raw {
    let res = router.oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let cache = res
        .headers()
        .get("cache-control")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    Raw {
        status,
        json,
        bytes: bytes.len(),
        cache,
        text: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

// MARK: - A device replica

pub struct Device {
    pub id: String,
    pub cursor: i64,
    /// Until this is set the engine refuses to push — the iPad's destructive-bootstrap
    /// gate. Devices default to bootstrapped; T4 is the test that exercises the gate.
    pub bootstrapped: bool,
    nodes: HashMap<Uuid, WireNode>,
    /// Coalesced per node, latest image wins, a delete replaces a queued upsert — the
    /// same shape the Tauri outbox table has.
    outbox: BTreeMap<u64, (Uuid, WireOp)>,
    outbox_index: HashMap<Uuid, u64>,
    /// Templates: the second record type, with its own replica and its own coalesced
    /// queue — the shape of the Tauri client's `template_outbox` table.
    templates: HashMap<String, WireTemplate>,
    template_outbox: BTreeMap<u64, (String, TemplateOp)>,
    template_outbox_index: HashMap<String, u64>,
    seq: u64,
    clock: i64,
    /// The body size of every page the last `pull` read, in order.
    pub pull_page_bytes: Vec<usize>,
    /// A device report (`label=…&queued=…`) sent with every pull and push; empty = none,
    /// which is what every client before Phase 5.3 sends.
    pub report: String,
}

impl Device {
    pub fn new(id: &str) -> Device {
        Device {
            id: id.into(),
            cursor: 0,
            bootstrapped: true,
            nodes: HashMap::new(),
            outbox: BTreeMap::new(),
            outbox_index: HashMap::new(),
            templates: HashMap::new(),
            template_outbox: BTreeMap::new(),
            template_outbox_index: HashMap::new(),
            seq: 0,
            clock: 1_000,
            pull_page_bytes: Vec::new(),
            report: String::new(),
        }
    }

    fn tick(&mut self) -> i64 {
        self.clock += 1;
        self.clock
    }

    fn enqueue(&mut self, id: Uuid, op: WireOp) {
        if let Some(old) = self.outbox_index.remove(&id) {
            self.outbox.remove(&old);
        }
        self.seq += 1;
        self.outbox.insert(self.seq, (id, op));
        self.outbox_index.insert(id, self.seq);
    }

    fn enqueue_template(&mut self, id: &str, op: TemplateOp) {
        if let Some(old) = self.template_outbox_index.remove(id) {
            self.template_outbox.remove(&old);
        }
        self.seq += 1;
        self.template_outbox.insert(self.seq, (id.to_string(), op));
        self.template_outbox_index.insert(id.to_string(), self.seq);
    }

    // MARK: Templates

    /// Create or edit a template at `at` (the store stamps `updatedAt = now`; a
    /// `createdAt` is kept from the existing row).
    pub fn save_template(&mut self, id: &str, name: &str, body: &str, at: i64) {
        let created_at = self.templates.get(id).map_or(at, |t| t.created_at);
        let t = WireTemplate {
            id: id.into(),
            name: name.into(),
            body: body.into(),
            created_at,
            updated_at: at,
        };
        self.templates.insert(id.into(), t.clone());
        self.enqueue_template(id, TemplateOp::Upsert { template: t });
    }

    pub fn delete_template(&mut self, id: &str, at: i64) {
        self.templates.remove(id);
        self.enqueue_template(
            id,
            TemplateOp::Delete {
                id: id.into(),
                deleted_at: at,
            },
        );
    }

    pub fn template(&self, id: &str) -> Option<&WireTemplate> {
        self.templates.get(id)
    }

    pub fn template_outbox_is_empty(&self) -> bool {
        self.template_outbox.is_empty()
    }

    fn apply_template(&mut self, op: &TemplateOp) {
        match op {
            TemplateOp::Upsert { template } => {
                let stored = match self.templates.get(&template.id) {
                    Some(t) => StoredTemplate::Live(t.clone()),
                    None => StoredTemplate::Missing,
                };
                if let Some(w) = merge_template_upsert(template, &stored, Side::Client).write {
                    self.templates.insert(w.id.clone(), w);
                }
            }
            TemplateOp::Delete { id, deleted_at } => {
                let stored = match self.templates.get(id) {
                    Some(t) => StoredTemplate::Live(t.clone()),
                    None => StoredTemplate::Missing,
                };
                if merge_template_delete(*deleted_at, &stored, Side::Client)
                    .write_tombstone
                    .is_some()
                {
                    self.templates.remove(id);
                }
            }
            TemplateOp::Unknown => {}
        }
    }

    // MARK: Local mutations

    pub fn create(&mut self, text: &str) -> Uuid {
        let id = self.create_quietly(text);
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
        id
    }

    /// A node that exists locally but was never queued — what an outline written before
    /// sync was configured looks like (T16).
    pub fn create_quietly(&mut self, text: &str) -> Uuid {
        let at = self.tick();
        let position = (self.nodes.len() as i64) * GAP;
        let n = WireNode {
            id: Uuid::new_v4(),
            parent: None,
            position,
            text: text.into(),
            note: String::new(),
            kind: NodeKind::BulletPoint,
            is_completed: false,
            is_highlighted: false,
            stage: Default::default(),
            prefers_executing: false,
            focus_position: None,
            bold_ranges: vec![],
            italic_ranges: vec![],
            underline_ranges: vec![],
            created_at: at,
            updated_at: at,
            structure_updated_at: at,
            completed_at: None,
        };
        let id = n.id;
        self.nodes.insert(id, n);
        id
    }

    pub fn create_child(&mut self, text: &str, parent: Uuid, at: i64) -> Uuid {
        let id = self.create_quietly(text);
        let n = self.nodes.get_mut(&id).unwrap();
        n.parent = Some(parent);
        n.created_at = at;
        n.updated_at = at;
        n.structure_updated_at = at;
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
        id
    }

    pub fn edit_text(&mut self, id: Uuid, text: &str, at: i64) {
        let n = self.nodes.get_mut(&id).expect("editing a node we do not have");
        n.text = text.into();
        n.updated_at = at; // CONTENT clock only
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
    }

    pub fn set_styles(&mut self, id: Uuid, bold: Vec<i64>, italic: Vec<i64>, under: Vec<i64>, at: i64) {
        let n = self.nodes.get_mut(&id).unwrap();
        n.bold_ranges = bold;
        n.italic_ranges = italic;
        n.underline_ranges = under;
        n.updated_at = at;
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
    }

    /// One text splice, carrying ALL THREE style arrays across it — including the two a
    /// bold-only client cannot paint (T9).
    pub fn splice_text(&mut self, id: Uuid, location: i64, length: i64, insert: &str, at: i64) {
        let n = self.nodes.get_mut(&id).unwrap();
        let old: Vec<u16> = n.text.encode_utf16().collect();
        let old_len = old.len() as i64;
        let repl: Vec<u16> = insert.encode_utf16().collect();
        let mut next: Vec<u16> = Vec::new();
        next.extend_from_slice(&old[..location as usize]);
        next.extend_from_slice(&repl);
        next.extend_from_slice(&old[(location + length) as usize..]);
        n.text = String::from_utf16(&next).unwrap();
        let rl = repl.len() as i64;
        n.bold_ranges = splice_ranges(&n.bold_ranges, old_len, location, length, rl);
        n.italic_ranges = splice_ranges(&n.italic_ranges, old_len, location, length, rl);
        n.underline_ranges = splice_ranges(&n.underline_ranges, old_len, location, length, rl);
        n.updated_at = at;
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
    }

    pub fn set_position(&mut self, id: Uuid, position: i64, at: i64) {
        let n = self.nodes.get_mut(&id).unwrap();
        n.position = position;
        n.structure_updated_at = at; // STRUCTURE clock only
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
    }

    pub fn move_under(&mut self, id: Uuid, parent: Option<Uuid>, at: i64) {
        let n = self.nodes.get_mut(&id).unwrap();
        n.parent = parent;
        n.structure_updated_at = at;
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
    }

    /// Drive a clock directly — for the broken-device-clock case only.
    pub fn set_clock(&mut self, id: Uuid, at: i64) {
        let n = self.nodes.get_mut(&id).unwrap();
        n.updated_at = at;
        n.structure_updated_at = at;
        self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
    }

    /// The local half of a delete: enumerate the subtree FIRST (a cascade cannot tell
    /// you afterwards what it took), drop it, and journal one delete per node.
    pub fn delete_subtree(&mut self, root: Uuid, at: i64) {
        for id in self.local_descendants(root) {
            self.nodes.remove(&id);
            self.enqueue(
                id,
                WireOp::Delete {
                    id,
                    deleted_at: at,
                },
            );
        }
    }

    /// `replace_all` (import) while sync is configured: deletes for everything replaced,
    /// upserts for everything imported.
    pub fn replace_all(&mut self, texts: &[&str]) -> Vec<Uuid> {
        let at = self.tick();
        let roots: Vec<Uuid> = self
            .nodes
            .values()
            .filter(|n| n.parent.is_none())
            .map(|n| n.id)
            .collect();
        for r in roots {
            self.delete_subtree(r, at);
        }
        texts.iter().map(|t| self.create(t)).collect()
    }

    /// Stage the worst batch order a real client can produce. The desktop outbox sorts by
    /// `(queued_at, node_id)` and a first-configuration seed stamps ONE `queued_at` on
    /// every row, so the tiebreak degenerates to uuid order — arbitrary with respect to
    /// the tree, and children-before-parents about half the time.
    pub fn reverse_outbox(&mut self) {
        let rows: Vec<(u64, (Uuid, WireOp))> =
            self.outbox.iter().map(|(k, v)| (*k, v.clone())).collect();
        let n = rows.len() as u64;
        self.outbox.clear();
        self.outbox_index.clear();
        for (i, (_, (id, op))) in rows.into_iter().enumerate() {
            let key = n - i as u64;
            self.outbox.insert(key, (id, op));
            self.outbox_index.insert(id, key);
        }
    }

    /// First-configuration seeding: everything live goes into the outbox at once. This
    /// is how the hub gets an outline that predates sync (T16).
    pub fn enqueue_everything(&mut self) {
        let ids: Vec<Uuid> = self.nodes.keys().copied().collect();
        for id in ids {
            self.enqueue(id, WireOp::upsert(self.nodes[&id].clone()));
        }
    }

    // MARK: The sync cycle

    pub async fn sync(&mut self, hub: &Hub) {
        self.pull(hub).await;
        self.push(hub).await;
    }

    /// pull → apply → advance the cursor, page after page while the hub says there is
    /// more (both shipping clients pull again at once). A `410` sends us back to the
    /// snapshot.
    pub async fn pull(&mut self, hub: &Hub) {
        self.pull_page_bytes.clear();
        loop {
            let before = self.cursor;
            let Some(page) = self.pull_page(hub).await else {
                return;
            };
            if !page.has_more {
                return;
            }
            // The client's own guard: a page that claims more without moving the cursor
            // would loop forever. Here it is a hub regression, so it FAILS rather than
            // hanging the suite (tokio tests have no timeout).
            assert!(
                page.latest_seq > before,
                "hasMore without progress: cursor {before} → {}",
                page.latest_seq
            );
        }
    }

    /// ONE page. `None` = the hub answered 410 and we re-bootstrapped instead.
    pub async fn pull_page(&mut self, hub: &Hub) -> Option<ChangesResponse> {
        let raw = hub.raw_changes_q(self.cursor, &self.id, &self.report).await;
        if raw.status == StatusCode::GONE.as_u16() {
            self.bootstrap(hub).await;
            return None;
        }
        assert_eq!(raw.status, 200, "unexpected pull failure: {:?}", raw.json);
        self.pull_page_bytes.push(raw.bytes);
        let res: ChangesResponse = serde_json::from_value(raw.json).unwrap();
        for entry in &res.ops {
            self.apply_incoming(&entry.op);
        }
        for entry in &res.template_ops {
            self.apply_template(&entry.op);
        }
        self.cursor = res.latest_seq;
        Some(res)
    }

    pub async fn push(&mut self, hub: &Hub) -> Vec<OpResult> {
        // The bootstrap HARD GATE: a device that has not adopted hub state must never
        // push, however much it has queued. Its outline is by definition the stale one,
        // and its pre-configuration delete journal would arrive as thousands of
        // tombstones. Nothing is consumed — the queue is still there after the adopt.
        if !self.bootstrapped {
            return Vec::new();
        }
        let ops: Vec<WireOp> = self.outbox.values().map(|(_, op)| op.clone()).collect();
        let template_ops: Vec<TemplateOp> =
            self.template_outbox.values().map(|(_, op)| op.clone()).collect();
        if ops.is_empty() && template_ops.is_empty() {
            return Vec::new();
        }
        self.send_push_with_templates(hub, ops, template_ops, false)
            .await
            .0
    }

    /// The template half of the last push's answer, for tests that weigh it.
    pub async fn push_templates(&mut self, hub: &Hub) -> Vec<TemplateResult> {
        let ops: Vec<WireOp> = self.outbox.values().map(|(_, op)| op.clone()).collect();
        let template_ops: Vec<TemplateOp> =
            self.template_outbox.values().map(|(_, op)| op.clone()).collect();
        self.send_push_with_templates(hub, ops, template_ops, false)
            .await
            .1
    }

    /// The iPad's shape: every live node as an upsert, every journalled delete beside
    /// it. Idempotent by construction (T6).
    pub async fn push_full_state(&mut self, hub: &Hub) -> Vec<OpResult> {
        let mut ops: Vec<WireOp> = self
            .nodes
            .values()
            .cloned()
            .map(WireOp::upsert)
            .collect();
        ops.sort_by_key(|o| o.node_id());
        ops.extend(
            self.outbox
                .values()
                .filter(|(_, op)| op.is_delete())
                .map(|(_, op)| op.clone()),
        );
        self.send_push(hub, ops, false).await
    }

    pub async fn try_push(&mut self, hub: &Hub, confirm: bool) -> Raw {
        let ops: Vec<WireOp> = self.outbox.values().map(|(_, op)| op.clone()).collect();
        let template_ops: Vec<TemplateOp> =
            self.template_outbox.values().map(|(_, op)| op.clone()).collect();
        let body = serde_json::to_value(PushRequest {
            protocol_version: PROTOCOL_VERSION,
            device_id: self.id.clone(),
            ops,
            template_ops,
        })
        .unwrap();
        let raw = hub.raw_push_q(&body, &self.report, confirm).await;
        if raw.status == 200 {
            let res: PushResponse = serde_json::from_value(raw.json.clone()).unwrap();
            self.process_results(&res.results);
            self.process_template_results(&res.template_results);
        }
        raw
    }

    async fn send_push(&mut self, hub: &Hub, ops: Vec<WireOp>, confirm: bool) -> Vec<OpResult> {
        self.send_push_with_templates(hub, ops, Vec::new(), confirm)
            .await
            .0
    }

    async fn send_push_with_templates(
        &mut self,
        hub: &Hub,
        ops: Vec<WireOp>,
        template_ops: Vec<TemplateOp>,
        confirm: bool,
    ) -> (Vec<OpResult>, Vec<TemplateResult>) {
        let body = serde_json::to_value(PushRequest {
            protocol_version: PROTOCOL_VERSION,
            device_id: self.id.clone(),
            ops,
            template_ops,
        })
        .unwrap();
        let raw = hub.raw_push_q(&body, &self.report, confirm).await;
        assert_eq!(raw.status, 200, "unexpected push failure: {:?}", raw.json);
        let res: PushResponse = serde_json::from_value(raw.json).unwrap();
        self.process_results(&res.results);
        self.process_template_results(&res.template_results);
        (res.results, res.template_results)
    }

    /// The node rule, for templates: every named op leaves the queue and every `current`
    /// is merged — except a rejection that carries no `current` (a broken clock, or a
    /// template the hub refuses as invalid), which has nothing to converge to.
    fn process_template_results(&mut self, results: &[TemplateResult]) {
        for r in results {
            let keep = r.outcome == promptflow_core::wire::Outcome::Rejected && r.current.is_none();
            if !keep {
                if let Some(seq) = self.template_outbox_index.remove(&r.id) {
                    self.template_outbox.remove(&seq);
                }
            }
            if let Some(c) = &r.current {
                self.apply_template(&c.clone().into_op());
            }
        }
    }

    /// The rule both clients follow: EVERY op named in `results` leaves the outbox,
    /// whatever its outcome, and EVERY `current` is applied through the normal merge
    /// path. The first half is what stops a losing device re-pushing forever (T17); the
    /// second is what repairs it without a pull (T5, T12).
    fn process_results(&mut self, results: &[OpResult]) {
        for r in results {
            if let Some(seq) = self.outbox_index.remove(&r.id) {
                self.outbox.remove(&seq);
            }
            match &r.current {
                Some(Current::Node(n)) => self.apply_incoming(&WireOp::upsert((**n).clone())),
                Some(Current::Tombstone(t)) => self.apply_incoming(&WireOp::Delete {
                    id: t.id,
                    deleted_at: t.deleted_at,
                }),
                None => {}
            }
        }
    }

    /// Destructive bootstrap: adopt hub state wholesale, preserving incoming ids, and
    /// set the cursor in the same step. Nothing pending survives it — carrying a stale
    /// journal through would push thousands of junk tombstones on the first cycle.
    pub async fn bootstrap(&mut self, hub: &Hub) {
        let raw = hub.raw_snapshot().await;
        assert_eq!(raw.status, 200);
        let snap: SnapshotResponse = serde_json::from_value(raw.json).unwrap();
        self.nodes.clear();
        self.outbox.clear();
        self.outbox_index.clear();
        self.templates.clear();
        self.template_outbox.clear();
        self.template_outbox_index.clear();
        for n in snap.nodes {
            self.nodes.insert(n.id, n);
        }
        for t in snap.templates {
            self.templates.insert(t.id.clone(), t);
        }
        self.cursor = snap.latest_seq;
        self.bootstrapped = true;
    }

    fn apply_incoming(&mut self, op: &WireOp) {
        match op {
            WireOp::Upsert { node } => {
                let stored = match self.nodes.get(&node.id) {
                    Some(n) => Stored::live(n.clone()),
                    None => Stored::Missing,
                };
                let tree = LocalTree { nodes: &self.nodes };
                let m = merge_upsert(node, &stored, &tree, Side::Client);
                if let Some(w) = m.write {
                    self.nodes.insert(w.id, w);
                }
            }
            WireOp::Delete { id, deleted_at } => {
                let stored = match self.nodes.get(id) {
                    Some(n) => Stored::live(n.clone()),
                    None => Stored::Missing,
                };
                let m = merge_delete(*deleted_at, &stored, Side::Client);
                if m.write_tombstone.is_some() {
                    // A client keeps no tombstones of its own: the hub holds the
                    // authoritative one, and a local row that is simply absent loses
                    // nothing (an incoming upsert the hub itself resurrected SHOULD
                    // come back).
                    self.nodes.remove(id);
                }
            }
        }
    }

    // MARK: Inspection

    pub fn get(&self, id: Uuid) -> Option<&WireNode> {
        self.nodes.get(&id)
    }
    pub fn text(&self, id: Uuid) -> String {
        self.nodes
            .get(&id)
            .map(|n| n.text.clone())
            .unwrap_or_default()
    }
    pub fn parent_of(&self, id: Uuid) -> Option<Uuid> {
        self.nodes.get(&id).and_then(|n| n.parent)
    }
    pub fn position_of(&self, id: Uuid) -> i64 {
        self.nodes.get(&id).map(|n| n.position).unwrap_or(-1)
    }
    pub fn live_count(&self) -> usize {
        self.nodes.len()
    }
    pub fn outbox_is_empty(&self) -> bool {
        self.outbox.is_empty()
    }
    /// The delete journal is the delete half of the outbox.
    pub fn journal_is_empty(&self) -> bool {
        !self.outbox.values().any(|(_, op)| op.is_delete())
    }
    pub fn snapshot_texts(&self) -> BTreeMap<Uuid, String> {
        self.nodes
            .iter()
            .map(|(id, n)| (*id, n.text.clone()))
            .collect()
    }
    pub fn first_id(&self) -> Uuid {
        let mut ids: Vec<Uuid> = self.nodes.keys().copied().collect();
        ids.sort();
        ids[0]
    }

    pub fn has_cycle(&self) -> bool {
        for start in self.nodes.keys() {
            let mut seen = HashSet::from([*start]);
            let mut cur = self.nodes[start].parent;
            while let Some(p) = cur {
                if !seen.insert(p) {
                    return true;
                }
                cur = self.nodes.get(&p).and_then(|n| n.parent);
            }
        }
        false
    }

    fn local_descendants(&self, root: Uuid) -> Vec<Uuid> {
        let mut out = vec![root];
        let mut frontier = vec![root];
        let mut seen = HashSet::from([root]);
        while let Some(cur) = frontier.pop() {
            for (id, n) in &self.nodes {
                if n.parent == Some(cur) && seen.insert(*id) {
                    out.push(*id);
                    frontier.push(*id);
                }
            }
        }
        out
    }
}

struct LocalTree<'a> {
    nodes: &'a HashMap<Uuid, WireNode>,
}

impl TreeLookup for LocalTree<'_> {
    fn state(&self, id: Uuid) -> NodeState {
        match self.nodes.get(&id) {
            // A client keeps no tombstones, so "not here" is the only absence it knows.
            None => NodeState::Missing,
            Some(n) => NodeState::Live { parent: n.parent },
        }
    }
    fn max_root_position(&self) -> Option<i64> {
        self.nodes
            .values()
            .filter(|n| n.parent.is_none())
            .map(|n| n.position)
            .max()
    }
}

/// A bare wire node, for tests that want to hand-build one.
pub fn node(id: Uuid, text: &str, content: i64, structure: i64) -> WireNode {
    WireNode {
        id,
        parent: None,
        position: 0,
        text: text.into(),
        note: String::new(),
        kind: NodeKind::BulletPoint,
        is_completed: false,
        is_highlighted: false,
        stage: Default::default(),
        prefers_executing: false,
        focus_position: None,
        bold_ranges: vec![],
        italic_ranges: vec![],
        underline_ranges: vec![],
        created_at: now_ms(),
        updated_at: content,
        structure_updated_at: structure,
        completed_at: None,
    }
}
