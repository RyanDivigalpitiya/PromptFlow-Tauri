//! Two REAL desktop stores against a REAL running hub.
//!
//! Everything else in this project's sync coverage is a model of one side: the server
//! crate's matrix drives fake devices, and the store's own tests drive a fake hub. This
//! file is the seam between them — the actual `promptflow-sync` binary over the actual
//! HTTP client, carrying the actual SQLite outbox. It is the code path that moves Ryan's
//! outline between machines, and it should not be the one part only ever exercised by
//! hand.
//!
//! It is the Phase 3 gate ("two app instances with isolated stores against a local
//! server converge through the full matrix"), automated: the parts a person still has to
//! check on real hardware are the UI ones (does the panel say the right thing, does the
//! indicator appear), not the convergence.

use promptflow_core::wire::{HealthResponse, SnapshotResponse, WireNode};
use promptflow_tauri_lib::store::{Configured, Store, SyncPhase, SyncTarget};
use promptflow_tauri_lib::sync::{
    self as client, run_cycle, run_cycle_with, Cycle, CycleError, Secrets, CURSOR_KEY,
    HUB_ID_KEY, MODE_KEY, SEEDED_KEY,
};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use uuid::Uuid;

const BEARER: &str = "e2e-bearer-token-0123456789abcdef0123456789abcdef";

// MARK: - A hub, for real

struct HubProcess {
    child: Option<Child>,
    pub url: String,
    /// The hub's STATUS listener (tokenless, read-only): `/health` and `/stats`. On a port
    /// of its own per hub, so parallel tests never fight over the default 9274.
    pub status_url: String,
    bin: PathBuf,
    home: PathBuf,
    _dir: tempdir::TempDir,
}

impl Drop for HubProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

/// N ports nothing is using, chosen while holding ALL of them — two separate calls can
/// hand back the same port, and a hub refuses a status port equal to its sync port.
///
/// A hub's ports are chosen here, released, and bound by the hub a moment later; in that
/// window another test of this (parallel) run could be handed the same port and start its
/// own hub on it, and one of the two then failed with EADDRINUSE on all five tries ("the
/// hub never reported that it was listening"). So no port is ever handed out twice in one
/// process (`ISSUED`), and every port is BELOW the ephemeral range (49152–65535 on macOS),
/// where no outgoing connection is given a source port either.
fn free_ports<const N: usize>() -> [u16; N] {
    static ISSUED: Mutex<Vec<u16>> = Mutex::new(Vec::new());
    let mut issued = ISSUED.lock().unwrap();
    let mut held: Vec<std::net::TcpListener> = Vec::new();
    while held.len() < N {
        let r = u16::from_le_bytes([Uuid::new_v4().as_bytes()[0], Uuid::new_v4().as_bytes()[1]]);
        // 20000..48000: under the ephemeral range, clear of 9000–9010, 9273, 9274 and 1420.
        let port = 20000 + r % 28000;
        if issued.contains(&port) {
            continue;
        }
        if let Ok(l) = std::net::TcpListener::bind(("127.0.0.1", port)) {
            issued.push(port);
            held.push(l);
        }
    }
    std::array::from_fn(|i| held[i].local_addr().unwrap().port())
}

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

/// The hub's executable from `cargo build --message-format=json`'s output: the LAST
/// `compiler-artifact` message for the `promptflow-sync` bin target that names an executable
/// (cargo reports fresh units too, so a build that had nothing to do still says where it is).
fn hub_executable(cargo_json: &str) -> Option<PathBuf> {
    cargo_json
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|m| m["reason"] == "compiler-artifact" && m["target"]["name"] == "promptflow-sync")
        .filter_map(|m| m["executable"].as_str().map(PathBuf::from))
        .last()
}

#[test]
fn the_hub_binary_is_where_cargo_says_it_built_it() {
    // A fresh unit and the shape cargo prints; another target's artifact, a non-artifact message
    // and a line that is not JSON are passed over.
    let out = concat!(
        "{\"reason\":\"compiler-artifact\",\"target\":{\"name\":\"pf_sync_server\",\"kind\":[\"lib\"]},\"executable\":null,\"fresh\":true}\n",
        "not json\n",
        "{\"reason\":\"compiler-artifact\",\"target\":{\"name\":\"promptflow-sync\",\"kind\":[\"bin\"]},\"executable\":\"/elsewhere/own-target/debug/promptflow-sync\",\"fresh\":true}\n",
        "{\"reason\":\"build-finished\",\"success\":true}\n",
    );
    assert_eq!(hub_executable(out), Some(PathBuf::from("/elsewhere/own-target/debug/promptflow-sync")));
    assert_eq!(hub_executable("{\"reason\":\"build-finished\",\"success\":true}\n"), None);
}

impl HubProcess {
    fn start() -> HubProcess {
        let root = workspace_root();
        // Build it here rather than assuming somebody already did. The workspace has its
        // own `target/`, separate from `src-tauri/target/`, so this takes a different
        // package lock than the test run holding us — no deadlock.
        // ONCE per test process: the tests run in parallel, and a `cargo build` that
        // re-links the binary (after a workspace run built it with other features) while
        // another test is spawning it made that spawn fail — a flake, not a hub bug.
        // The binary is wherever THAT build put it, as cargo itself reports it (its JSON
        // `compiler-artifact` message's `executable`): the workspace's `target/` by default, or
        // the directory a `CARGO_TARGET_DIR` (or `build.target-dir`) names — the review rails run
        // the suite under their own, and a fixed `target/debug/promptflow-sync` then failed 61 of
        // the 64 tests (review R27).
        static BUILT: std::sync::OnceLock<Result<PathBuf, String>> = std::sync::OnceLock::new();
        let built = BUILT.get_or_init(|| {
            let out = Command::new(env!("CARGO"))
                .args(["build", "-p", "pf-sync-server", "--quiet", "--message-format=json"])
                .current_dir(&root)
                .stderr(Stdio::inherit())
                .output()
                .map_err(|e| format!("could not run cargo to build the hub: {e}"))?;
            if !out.status.success() {
                return Err(format!("the hub failed to build ({})", out.status));
            }
            hub_executable(&String::from_utf8_lossy(&out.stdout))
                .ok_or_else(|| "cargo reported no promptflow-sync executable".to_string())
        });
        let bin = built.clone().unwrap_or_else(|e| panic!("{e}"));
        assert!(bin.exists(), "no hub binary at {}", bin.display());

        let dir = tempdir::TempDir::new("pf-sync-e2e").unwrap();
        let home = dir.path().to_path_buf();
        std::fs::create_dir_all(home.join("PromptFlow-Sync")).unwrap();
        // Tests in this file run in PARALLEL, each with its own hub, so the port cannot
        // be derived from anything they share. Let the OS name a free one, then hand it
        // over: a tiny race, and the only alternative is a fixed port that collides with
        // itself four ways (which is exactly what a pid-derived one did). The race is with
        // the rest of the MACHINE too — another process took a just-probed port before the
        // hub bound it, twice in a dozen runs — so a FIRST start that never gets to listen
        // takes fresh ports and tries again. (A restart must keep its port; it cannot.)
        let mut hub = HubProcess {
            child: None,
            url: String::new(),
            status_url: String::new(),
            bin,
            home,
            _dir: dir,
        };
        for choice in 0..3 {
            let [port, status_port] = free_ports::<2>();
            std::fs::write(
                hub.home.join("PromptFlow-Sync/config.toml"),
                format!(
                    "port = {port}\n\
                     db_path = \"~/PromptFlow-Sync/sync.sqlite\"\n\
                     bearer_token = \"{BEARER}\"\n\
                     require_access = false\n\
                     status_bind = \"127.0.0.1\"\n\
                     status_port = {status_port}\n"
                ),
            )
            .unwrap();
            hub.url = format!("http://127.0.0.1:{port}");
            hub.status_url = format!("http://127.0.0.1:{status_port}");
            match hub.try_spawn() {
                Ok(()) => return hub,
                Err(e) if choice < 2 => eprintln!("{e}; trying fresh ports"),
                Err(e) => panic!("{e}"),
            }
        }
        unreachable!()
    }

    /// Start the binary (again) on the same home, database and port.
    fn spawn(&mut self) {
        if let Err(e) = self.try_spawn() {
            panic!("{e}");
        }
    }

    /// `spawn`, saying why it could not rather than panicking.
    fn try_spawn(&mut self) -> Result<(), String> {
        for attempt in 0..5 {
            let spawned = Command::new(&self.bin)
                .env("HOME", &self.home)
                // Never a config from the shell running the tests (a playground's, say):
                // this hub's is the one under its own HOME.
                .env_remove("PF_SYNC_CONFIG")
                .env("RUST_LOG", "info")
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn();
            // A spawn that fails is retried like a hub that never says it is listening
            // (e.g. the binary momentarily busy) — only the last attempt gives up.
            let mut child = match spawned {
                Ok(c) => c,
                Err(e) if attempt < 4 => {
                    eprintln!("hub spawn failed ({e}); retrying");
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                Err(e) => panic!("could not start the hub: {e}"),
            };
            // Wait for the line that says it is listening, rather than sleeping and
            // hoping. `tracing_subscriber::fmt()` writes to STDOUT, not stderr.
            let stdout = child.stdout.take().unwrap();
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    // The SYNC listener's line exactly — the status listener's says "bound to",
                    // and must never be mistaken for the sync port being up.
                    if line.contains("promptflow-sync listening on") {
                        let _ = tx.send(());
                    }
                    eprintln!("[hub] {line}");
                }
            });
            if rx.recv_timeout(Duration::from_secs(20)).is_ok() {
                self.child = Some(child);
                return Ok(());
            }
            // A restart can race the old socket for the port: try again.
            let _ = child.kill();
            let status = child.wait();
            if attempt == 4 {
                return Err(format!(
                    "the hub never reported that it was listening (exit: {status:?}) — \
                     see the [hub] lines above"
                ));
            }
            std::thread::sleep(Duration::from_millis(300));
        }
        unreachable!()
    }

    fn stop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    fn db_dir(&self) -> PathBuf {
        self.home.join("PromptFlow-Sync")
    }

    fn db_files(&self) -> Vec<PathBuf> {
        ["sync.sqlite", "sync.sqlite-wal", "sync.sqlite-shm"]
            .iter()
            .map(|f| self.db_dir().join(f))
            .collect()
    }

    /// A RESET, as Phase 6 does it: stop, move the database aside, start on a fresh one —
    /// which mints a new identity.
    fn reset(&mut self) {
        self.stop();
        for f in self.db_files() {
            let _ = std::fs::remove_file(f);
        }
        self.spawn();
    }

    /// A copy of the database as it stands (the hub stopped for the copy, then started).
    fn save_db(&mut self) -> tempdir::TempDir {
        self.stop();
        let saved = tempdir::TempDir::new("pf-hub-backup").unwrap();
        for f in self.db_files() {
            if f.exists() && !f.to_string_lossy().ends_with("-shm") {
                std::fs::copy(&f, saved.path().join(f.file_name().unwrap())).unwrap();
            }
        }
        self.spawn();
        saved
    }

    /// RESTORE a saved copy: the same database — so the same identity — from earlier.
    fn restore_db(&mut self, saved: &tempdir::TempDir) {
        self.stop();
        for f in self.db_files() {
            let _ = std::fs::remove_file(&f);
        }
        for e in std::fs::read_dir(saved.path()).unwrap() {
            let e = e.unwrap();
            std::fs::copy(e.path(), self.db_dir().join(e.file_name())).unwrap();
        }
        self.spawn();
    }

    /// The mandatory last step of a restore: `promptflow-sync --mark-restored` on the
    /// stopped hub's database. Restarts it afterwards.
    fn mark_restored(&mut self) {
        self.stop();
        let out = Command::new(&self.bin)
            .arg("--mark-restored")
            .env("HOME", &self.home)
            .env_remove("PF_SYNC_CONFIG")
            .output()
            .expect("could not run --mark-restored");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        self.spawn();
    }

    /// Reach under the hub, with it stopped, and run `sql` on its database file — for the
    /// one kind of test that needs a database no endpoint would produce.
    fn with_db_stopped(&mut self, sql: &str) {
        self.stop();
        rusqlite::Connection::open(self.db_dir().join("sync.sqlite"))
            .unwrap()
            .execute_batch(sql)
            .unwrap();
        self.spawn();
    }

    fn get(&self, path: &str) -> serde_json::Value {
        let mut res = agent()
            .get(&format!("{}{path}", self.url))
            .header("Authorization", &format!("Bearer {BEARER}"))
            .call()
            .unwrap_or_else(|e| panic!("GET {path}: {e}"));
        res.body_mut()
            .with_config()
            .limit(256 << 20)
            .read_json()
            .unwrap()
    }

    fn health(&self) -> HealthResponse {
        serde_json::from_value(self.get("/v1/health")).unwrap()
    }

    fn snapshot(&self) -> SnapshotResponse {
        serde_json::from_value(self.get("/v1/snapshot")).unwrap()
    }

    /// A TOKENLESS GET on the status listener. Retried for up to ~10 s: the listener is
    /// started after the sync port (and, after a restart, may still be rebinding), so an
    /// assertion made the moment the hub says it is listening must not race it.
    fn status_get(&self, path: &str) -> serde_json::Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let last = match agent().get(&format!("{}{path}", self.status_url)).call() {
                Ok(mut res) => match res.body_mut().read_json() {
                    Ok(v) => return v,
                    Err(e) => e.to_string(),
                },
                Err(e) => e.to_string(),
            };
            if std::time::Instant::now() > deadline {
                panic!("the status listener never answered GET {path}: {last}");
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn stats(&self) -> serde_json::Value {
        self.status_get("/stats")
    }

    fn status_health(&self) -> serde_json::Value {
        self.status_get("/health")
    }
}

/// A stand-in for a hub binary from before this build: it answers every request with the
/// same health body (and records what it was asked), so a seed against an OLD hub can be
/// refused for real, over HTTP.
struct FakeHub {
    url: String,
    requests: Arc<Mutex<Vec<String>>>,
}

impl FakeHub {
    fn serving(health: serde_json::Value) -> FakeHub {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        let body = health.to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let line = String::from_utf8_lossy(&buf).lines().next().unwrap_or("").to_string();
                seen.lock().unwrap().push(line);
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        FakeHub { url, requests }
    }
}

// MARK: - A desktop store, for real

struct Device {
    name: &'static str,
    store: Mutex<Store>,
    secrets: Secrets,
    dir: tempdir::TempDir,
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .new_agent()
}

impl Device {
    /// A store that has already SEEDED this hub (mode=seed, seeded=1, the hub's identity
    /// recorded) and is switched on — the state the real Seed leaves, written directly so
    /// that any number of devices can share one hub without each having to be its first.
    /// It is what every test that is about the ordinary cycle, not about seeding or
    /// joining, starts from. (There is no "enabled with no mode" phase any more.)
    fn new(name: &'static str, hub: &HubProcess) -> Device {
        let dev = Device::fresh(name, &hub.url);
        let hub_id = hub.health().hub_id.expect("the hub names itself");
        dev.with(|s| {
            s.set_setting(MODE_KEY, "seed").unwrap();
            s.set_setting(SEEDED_KEY, "1").unwrap();
            s.set_setting(HUB_ID_KEY, &hub_id).unwrap();
            s.set_sync_enabled(true).unwrap();
            assert_eq!(s.sync_phase(), SyncPhase::Seeded);
        });
        dev
    }

    /// A NEVER-configured store whose Settings already name this server (what the panel
    /// writes before Seed or Join is pressed), with its window's focus-order migration
    /// done and its device id minted.
    fn fresh(name: &'static str, url: &str) -> Device {
        let dev = Device::unmigrated(name, url);
        dev.with(|s| s.migrate_focus_order(&[]).unwrap());
        dev
    }

    /// `fresh`, before any window has loaded: the focus-order migration has not run.
    fn unmigrated(name: &'static str, url: &str) -> Device {
        let dir = tempdir::TempDir::new("pf-store").unwrap();
        let mut store = Store::open(&dir.path().join("promptflow.sqlite")).unwrap();
        store.set_server(url, "").unwrap();
        store.device_id().unwrap();
        // What it calls itself on the hub's status surface.
        store.set_setting(client::LABEL_KEY, name).unwrap();
        Device {
            name,
            store: Mutex::new(store),
            // Empty Access credentials: this local hub has no tunnel in front, which is
            // exactly the shape the Phase 3 gate calls for.
            secrets: Secrets {
                bearer: BEARER.into(),
                access_client_secret: String::new(),
            },
            dir,
        }
    }

    fn with<R>(&self, f: impl FnOnce(&mut Store) -> R) -> R {
        f(&mut self.store.lock().unwrap())
    }

    fn phase(&self) -> SyncPhase {
        self.with(|s| s.sync_phase())
    }

    fn backup_dir(&self) -> PathBuf {
        self.dir.path().join("Archive")
    }

    /// Settings ▸ Sync ▸ Seed: the preflight against the hub, then the configuration.
    fn seed(&self) -> Result<(), String> {
        let phase = self.phase();
        client::configure_seed(&agent(), &self.store, &self.secrets, phase)
    }

    /// Settings ▸ Sync ▸ Join: the preflight, then the backup-first wipe.
    fn join(&self) -> Result<Configured, String> {
        self.join_into(&self.backup_dir())
    }

    fn join_into(&self, backup_dir: &Path) -> Result<Configured, String> {
        let phase = self.phase();
        client::configure_join(&agent(), &self.store, &self.secrets, phase, backup_dir)
    }

    fn leave(&self) {
        self.with(|s| {
            let p = s.sync_phase();
            s.configure_sync(p, SyncTarget::Leave).unwrap();
        });
    }

    fn sync(&self) {
        if std::env::var("PF_E2E_TRACE").is_ok() {
            let cursor = self.with(|s| s.sync_cursor().unwrap_or(0));
            let out: Vec<String> = self.with(|s| s.outbox_batch(50).unwrap())
                .iter().map(|r| format!("{:?}", r.op)).collect();
            eprintln!("[{} cycle] cursor={cursor} outbox={out:#?}", self.name);
        }
        self.sync_report();
    }

    /// `sync`, handing back what the cycle reported (pages pulled, 413 halvings, notice).
    fn sync_report(&self) -> Cycle {
        match run_cycle(&agent(), &self.store, &self.secrets, false).map_err(|(e, _)| e) {
            Ok(c) => {
                if std::env::var("PF_E2E_TRACE").is_ok() {
                    for d in &c.deltas { eprintln!("[{} applied] {:?}", self.name, d.ops); }
                }
                c
            }
            Err(e) => panic!("{}: sync failed: {e:?}", self.name),
        }
    }

    /// Cycles until nothing is left to send — what the desktop thread's "come back now"
    /// does on its own.
    fn sync_until_sent(&self) {
        for _ in 0..20 {
            let c = self.sync_report();
            if !c.come_back_now && self.with(|s| s.pending_count()) == 0 {
                return;
            }
        }
        panic!("{}: the queue never drained", self.name);
    }

    /// One cycle through `run_cycle_with`, handing each delta to `on_delta` as the app's
    /// broadcast would get it — the store lock is free while it runs.
    fn sync_observed(&self, on_delta: &mut dyn FnMut(promptflow_tauri_lib::store::Delta)) -> Cycle {
        match run_cycle_with(&agent(), &self.store, &self.secrets, false, on_delta) {
            Ok(c) => c,
            Err(e) => panic!("{}: sync failed: {e:?}", self.name),
        }
    }

    fn sync_confirming_deletes(&self) {
        run_cycle(&agent(), &self.store, &self.secrets, true)
            .unwrap_or_else(|_| panic!("{}: confirmed sync failed", self.name));
    }

    fn try_sync(&self) -> Result<Cycle, CycleError> {
        run_cycle(&agent(), &self.store, &self.secrets, false).map_err(|(e, _)| e)
    }

    fn text(&self, id: Uuid) -> Option<String> {
        self.with(|s| s.get(id).map(|n| n.text.clone()))
    }

    fn node(&self, id: Uuid) -> Option<WireNode> {
        self.with(|s| s.get(id).map(WireNode::from))
    }

    fn count(&self) -> usize {
        self.with(|s| s.node_count())
    }

    /// The store file and its WAL, byte for byte — "nothing local changed" at its most
    /// literal.
    fn file_bytes(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for f in ["promptflow.sqlite", "promptflow.sqlite-wal"] {
            out.extend(std::fs::read(self.dir.path().join(f)).unwrap_or_default());
        }
        out
    }
}

/// Let the millisecond clock move on.
///
/// Both merge clocks are ms-epoch, so two actions inside the same millisecond TIE — and
/// a tie resolves the hub's way, which means a delete pushed in the same millisecond as
/// the edit it follows loses and the node stays alive on every replica. That is correct
/// (convergent, and the user simply deletes again), but it is not what a human ever
/// produces: nobody types and then deletes within one millisecond. A test that runs at
/// full speed does it constantly, so it has to say where it means one action to follow
/// another.
fn tick() {
    std::thread::sleep(Duration::from_millis(2));
}

/// The hub's own count of conflicts over 14 days (status surface, contract v1).
fn conflicts_14d(hub: &HubProcess) -> i64 {
    hub.stats()["totals"]["conflicts_14d"].as_i64().unwrap()
}

/// The conflicts list (D8): (cause, kept text), newest first.
fn kept(dev: &Device) -> Vec<(String, String)> {
    dev.with(|s| {
        s.conflicts()
            .unwrap()
            .into_iter()
            .map(|c| (c.cause, c.lost_text))
            .collect()
    })
}

/// One node with some text, the way a user makes one.
fn typed(dev: &Device, text: &str) -> Uuid {
    dev.with(|s| {
        let (_, out) = s
            .append_root(promptflow_core::NodeKind::BulletPoint)
            .unwrap();
        let id = out.new_node.unwrap();
        s.set_text(id, text.into(), None, None, None).unwrap();
        id
    })
}

// MARK: - The gate

#[test]
fn two_desktops_converge_through_the_real_hub() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    // --- an edit crosses ---
    let a = typed(&mac, "written on the mac");
    mac.sync();
    studio.sync();
    assert_eq!(studio.text(a).as_deref(), Some("written on the mac"));

    // --- and comes back ---
    tick();
    studio.with(|s| {
        s.set_text(a, "edited on the studio".into(), None, None, None)
            .unwrap()
    });
    studio.sync();
    mac.sync();
    assert_eq!(mac.text(a).as_deref(), Some("edited on the studio"));

    // --- structure and content merge independently (T7 over the real wire) ---
    let b = typed(&mac, "second node");
    mac.sync();
    studio.sync();
    tick();
    // The studio moves it under `a`; the Mac, not knowing, retypes it.
    studio.with(|s| s.move_to(b, Some(a), None).unwrap());
    mac.with(|s| {
        s.set_text(b, "retyped while it was being moved".into(), None, None, None)
            .unwrap()
    });
    studio.sync();
    mac.sync();
    studio.sync();
    for dev in [&mac, &studio] {
        let n = dev.node(b).expect("the node must exist on both");
        assert_eq!(
            n.text, "retyped while it was being moved",
            "{}: the text edit survived the move",
            dev.name
        );
        assert_eq!(n.parent, Some(a), "{}: the move survived the text edit", dev.name);
    }

    // --- a delete crosses, subtree and all ---
    tick(); // the delete must be strictly newer than the edits above
    mac.with(|s| s.delete(a).unwrap());
    mac.sync();
    studio.sync();
    assert_eq!(studio.count(), 0, "the whole subtree died on both");
    assert_eq!(mac.count(), 0);

    // --- offline edits on both sides converge by clock ---
    let c = typed(&mac, "shared again");
    mac.sync();
    studio.sync();
    // Both edit while "offline"; the studio's edit is strictly newer.
    mac.with(|s| s.set_text(c, "mac's version".into(), None, None, None).unwrap());
    tick();
    studio.with(|s| {
        s.set_text(c, "studio's version".into(), None, None, None)
            .unwrap()
    });
    mac.sync();
    studio.sync();
    mac.sync();
    assert_eq!(mac.text(c).as_deref(), Some("studio's version"));
    assert_eq!(studio.text(c).as_deref(), Some("studio's version"));
    // The OLDER edit reached the hub first and was accepted there; the studio's newer one
    // overwrote it. Only the studio ever saw "mac's version" again, so it is kept THERE —
    // and the Mac, whose accepted edit was simply replaced, keeps nothing (D8, both ways).
    assert_eq!(kept(&studio), vec![("overwritten".into(), "mac's version".into())]);
    assert!(kept(&mac).is_empty(), "the mac's own accepted edit is not a conflict here");
    // …and the hub counted none: every push it took was newer than what it held (the
    // contract's "lost to a newer one already on the hub" — order-dependent, Q3), and the
    // move-here-type-there whole image above carried only groups it had seen.
    assert_eq!(conflicts_14d(&hub), 0);

    // --- a second cycle with nothing to say is silent ---
    mac.sync();
    assert_eq!(
        mac.with(|s| s.outbox_count()),
        0,
        "a converged device owes the hub nothing"
    );
}

/// The focus pane's stage over the real wire: it crosses, it rides the STRUCTURE clock
/// (so concurrent typing on the other device neither loses it nor is lost to it), and the
/// hub's re-encode of every payload through its own `WireNode` carries it rather than
/// silently dropping an unknown key.
#[test]
fn a_stage_crosses_and_survives_concurrent_typing() {
    use promptflow_core::Stage;
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    let a = typed(&mac, "ship the stage selector");
    mac.sync();
    studio.sync();
    assert_eq!(studio.node(a).unwrap().stage, Stage::Planning);

    tick();
    // Through Executing on the way, so the remembered Building/Executing choice has to
    // cross with the stage it was left behind by.
    mac.with(|s| s.set_stage(a, Stage::Executing).unwrap());
    mac.with(|s| s.set_stage(a, Stage::Testing).unwrap());
    // The studio, not knowing, retypes the same node.
    studio.with(|s| {
        s.set_text(a, "retyped on the studio".into(), None, None, None)
            .unwrap()
    });
    mac.sync();
    studio.sync();
    mac.sync();
    for dev in [&mac, &studio] {
        let n = dev.node(a).unwrap();
        assert_eq!(n.stage, Stage::Testing, "{}: the stage survived the typing", dev.name);
        assert!(n.prefers_executing, "{}: the Executing choice crossed with it", dev.name);
        assert_eq!(n.text, "retyped on the studio", "{}: the typing survived the stage", dev.name);
    }
}

/// The focus pane's order is node data now (`focusPosition`, structure group): it crosses
/// through the REAL hub binary — which re-encodes every payload through its own
/// `WireNode`, so this is also the proof the hub carries the key — and a reorder on one
/// device survives concurrent typing on the same node on another.
#[test]
fn a_focus_reorder_crosses_and_survives_concurrent_typing() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    let a = typed(&mac, "first pin");
    let b = typed(&mac, "second pin");
    let c = typed(&mac, "third pin");
    for id in [a, b, c] {
        mac.with(|s| s.set_highlighted(id, true).unwrap());
    }
    mac.sync();
    studio.sync();
    assert_eq!(studio.with(|s| s.focus_members()), vec![a, b, c], "pin order crossed");

    tick();
    mac.with(|s| s.move_focus(c, None).unwrap()); // dragged to the top on the Mac
    studio.with(|s| {
        s.set_text(c, "third pin, retyped on the studio".into(), None, None, None)
            .unwrap()
    });
    mac.sync();
    studio.sync();
    mac.sync();
    for dev in [&mac, &studio] {
        assert_eq!(dev.with(|s| s.focus_members()), vec![c, a, b], "{}: the reorder crossed", dev.name);
        assert_eq!(
            dev.node(c).unwrap().text,
            "third pin, retyped on the studio",
            "{}: the typing survived the reorder",
            dev.name
        );
    }

    // An un-pin crosses as one structure change: the flag and the place together.
    tick();
    studio.with(|s| s.set_highlighted(a, false).unwrap());
    studio.sync();
    mac.sync();
    let n = mac.node(a).unwrap();
    assert!(!n.is_highlighted && n.focus_position.is_none());
    assert_eq!(mac.with(|s| s.focus_members()), vec![c, b]);
}

/// A reorder stamps only what it moves, so it can never revert another device's
/// concurrent completion (an un-pin) of a DIFFERENT pinned node — every node a reorder
/// stamps re-sends its whole structure group, which is why it stamps as few as it can.
#[test]
fn a_pane_reorder_never_reverts_a_concurrent_completion_of_another_pin() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let ids: Vec<Uuid> = ["one", "two", "three"].iter().map(|t| typed(&mac, t)).collect();
    for id in &ids {
        mac.with(|s| s.set_highlighted(*id, true).unwrap());
    }
    mac.sync();
    studio.sync();

    tick();
    studio.with(|s| s.toggle_completed(ids[1]).unwrap()); // done ⇒ un-pinned, on the studio
    tick();
    mac.with(|s| s.move_focus(ids[2], None).unwrap()); // later, on the Mac: a reorder
    mac.sync();
    studio.sync();
    mac.sync();
    for dev in [&mac, &studio] {
        let n = dev.node(ids[1]).unwrap();
        assert!(n.is_completed && !n.is_highlighted, "{}: the completion stood", dev.name);
        assert_eq!(dev.with(|s| s.focus_members()), vec![ids[2], ids[0]], "{}", dev.name);
    }
}

/// ⌘Z of a pane reorder restamps only the STRUCTURE group it restores, so it cannot
/// re-assert this device's stale text over typing another device made in between (an
/// undo used to stamp both clocks, and the stale text won).
#[test]
fn undoing_a_reorder_never_overwrites_remote_typing() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let a = typed(&mac, "first");
    let b = typed(&mac, "second");
    for id in [a, b] {
        mac.with(|s| s.set_highlighted(id, true).unwrap());
    }
    mac.sync();
    studio.sync();

    tick();
    studio.with(|s| s.set_text(b, "typed on the studio".into(), None, None, None).unwrap());
    tick();
    mac.with(|s| s.move_focus(b, None).unwrap());
    tick();
    mac.with(|s| s.undo().unwrap()); // later than the studio's typing, in wall time
    studio.sync();
    mac.sync();
    studio.sync();
    for dev in [&mac, &studio] {
        assert_eq!(dev.node(b).unwrap().text, "typed on the studio", "{}: the typing won", dev.name);
        assert_eq!(dev.with(|s| s.focus_members()), vec![a, b], "{}: and the undo stood", dev.name);
    }
}

/// Seeding, end to end: a store that predates sync hands its WHOLE outline over, and a
/// device that joins afterwards adopts all of it, ids preserved.
#[test]
fn a_pre_existing_outline_seeds_the_hub_and_a_joiner_adopts_it() {
    let hub = HubProcess::start();

    // A store written before sync existed: nothing is queued.
    let mac = Device::fresh("mac", &hub.url);
    let mut ids = Vec::new();
    for i in 0..12 {
        ids.push(typed(&mac, &format!("older than sync {i}")));
    }
    assert_eq!(mac.with(|s| s.outbox_count()), 0, "nothing queued before configuration");

    // Configure. This is what Settings ▸ Sync ▸ Seed does on the user's behalf.
    mac.seed().unwrap();
    assert_eq!(mac.with(|s| s.outbox_count()), 0, "Seed itself queues nothing");
    let c = mac.sync_report();
    assert_eq!(c.seeded, Some(12), "the first cycle seeds the whole store");
    assert_eq!(mac.phase(), SyncPhase::Seeded);
    assert_eq!(mac.with(|s| s.outbox_count()), 0, "…and pushes it in the same cycle");

    let fresh = Device::fresh("fresh", &hub.url);
    fresh.join().unwrap();
    fresh.sync();
    assert_eq!(fresh.count(), 12, "a joiner receives the whole outline");
    for id in &ids {
        assert!(fresh.text(*id).is_some(), "ids are PRESERVED, never re-minted");
    }
}

/// The mass-delete tripwire, over the real wire: the hub refuses, the client keeps the
/// deletes queued and reports it, and only an explicit confirmation sends them.
#[test]
fn a_large_delete_is_held_until_it_is_confirmed() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);

    let mut ids = Vec::new();
    for i in 0..60 {
        ids.push(typed(&mac, &format!("node {i}")));
    }
    mac.sync();

    mac.with(|s| {
        for id in &ids {
            s.delete(*id).unwrap();
        }
    });
    match mac.try_sync() {
        Err(CycleError::MassDelete(_)) => {}
        other => panic!("expected the tripwire to hold; got {:?}", other.is_ok()),
    }
    assert_eq!(
        mac.with(|s| s.outbox_delete_count()),
        60,
        "a refused batch stays queued — nothing is lost while the user decides"
    );

    let peer = Device::new("peer", &hub);
    peer.sync();
    assert_eq!(peer.count(), 60, "and the hub still holds every node");

    mac.sync_confirming_deletes();
    peer.sync();
    assert_eq!(peer.count(), 0);
    assert_eq!(mac.with(|s| s.outbox_count()), 0);
}

/// A remote change must never become an undo step, and must invalidate the local steps it
/// contradicts — checked here against a real round trip rather than a hand-built delta.
#[test]
fn a_remote_edit_does_not_end_up_on_the_undo_stack() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    let a = typed(&mac, "original");
    mac.sync();
    studio.sync();

    // The Mac has local history for `a`. The studio changes it out from under them.
    studio.with(|s| {
        s.set_text(a, "changed elsewhere".into(), None, None, None)
            .unwrap()
    });
    studio.sync();
    mac.sync();
    assert_eq!(mac.text(a).as_deref(), Some("changed elsewhere"));

    // ⌘Z must not walk backwards through the other device's edit.
    mac.with(|s| {
        let _ = s.undo();
    });
    assert_eq!(
        mac.text(a).as_deref(),
        Some("changed elsewhere"),
        "undo must not revert a remote change (its history for this node was dropped)"
    );
}

/// The pull-before-push ordering hazard, which the convergence test above found the hard
/// way: every cycle pulls FIRST, so the hub — which has not heard about a just-deleted
/// subtree — sends it straight back. Without the outbox being read as this device's own
/// tombstone record, the deleted rows reappear in the outline and stay there until a
/// later cycle brings the hub's tombstones round, which at a 30 s idle poll is half a
/// minute of a deletion visibly undoing itself.
#[test]
fn a_pull_does_not_resurrect_what_this_device_just_deleted() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    let parent = typed(&mac, "a subtree");
    mac.sync();
    studio.sync();
    // The studio touches it, so the hub has an op the Mac has NOT yet pulled — which is
    // what makes the Mac's next pull non-empty and dangerous.
    tick();
    studio.with(|s| s.set_text(parent, "a subtree, edited".into(), None, None, None).unwrap());
    studio.sync();

    tick();
    mac.with(|s| s.delete(parent).unwrap());
    assert_eq!(mac.count(), 0);

    mac.sync();
    assert_eq!(
        mac.count(),
        0,
        "the pull must not undo a deletion that is still queued to be pushed"
    );
    studio.sync();
    assert_eq!(studio.count(), 0);
}

/// And the other half of the same rule: a queued delete is a tombstone, not a veto. An
/// incoming edit made AFTER the delete legitimately brings the node back — that is
/// `resurrect`, and it must still work on this side.
#[test]
fn an_edit_newer_than_our_queued_delete_still_resurrects_it() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    let x = typed(&mac, "contested");
    mac.sync();
    studio.sync();

    // The Mac deletes; the studio, not knowing, keeps working on it afterwards.
    tick();
    mac.with(|s| s.delete(x).unwrap());
    tick();
    studio.with(|s| s.set_text(x, "no, I still want this".into(), None, None, None).unwrap());
    studio.sync();

    mac.sync();
    assert_eq!(
        mac.text(x).as_deref(),
        Some("no, I still want this"),
        "an edit made after the delete outranks it, on the client exactly as on the hub"
    );
    studio.sync();
    assert_eq!(studio.text(x).as_deref(), Some("no, I still want this"));
}

/// The batch-ordering guarantee, end to end, on the path that actually fires it: the
/// seed queues EVERY live node at once. Tree validation repairs a node whose parent it
/// cannot find by moving it to the ROOT, and the repair does not move the structure
/// clock, so the sender adopts the flattening too. Half of a nested outline would end up
/// at the top level, non-undoably, on the very first sync Ryan ever runs.
#[test]
fn a_first_sync_of_a_nested_outline_does_not_flatten_it() {
    let hub = HubProcess::start();
    let mac = Device::fresh("mac", &hub.url);
    // Enough nodes that uuid order is very unlikely to happen to be parent-first: 12
    // roots, each with a child and a grandchild.
    let mut expected: Vec<(Uuid, Option<Uuid>)> = Vec::new();
    mac.with(|legacy| {
        for i in 0..12 {
            let (_, r) = legacy.append_root(promptflow_core::NodeKind::BulletPoint).unwrap();
            let root = r.new_node.unwrap();
            legacy.set_text(root, format!("root {i}"), None, None, None).unwrap();
            let (_, c) = legacy.append_child(root, promptflow_core::NodeKind::BulletPoint).unwrap();
            let child = c.new_node.unwrap();
            let (_, g) = legacy.append_child(child, promptflow_core::NodeKind::BulletPoint).unwrap();
            let grandchild = g.new_node.unwrap();
            expected.push((root, None));
            expected.push((child, Some(root)));
            expected.push((grandchild, Some(child)));
        }
    });
    mac.seed().unwrap();
    mac.sync();

    // The hub holds the tree, not a pile of roots...
    for (id, parent) in &expected {
        assert_eq!(
            mac.node(*id).unwrap().parent,
            *parent,
            "the sender must not adopt a repair it caused by its own batch order"
        );
    }

    // ...and a device bootstrapping from the snapshot gets the tree too, which is a
    // separate ordering (SQLite's row order, one-pass applied).
    let fresh = Device::fresh("fresh", &hub.url);
    fresh.join().unwrap();
    let c = fresh.sync_report();
    assert!(c.bootstrapped);
    assert_eq!(fresh.count(), 36);
    for (id, parent) in &expected {
        assert_eq!(fresh.node(*id).map(|n| n.parent), Some(*parent));
    }
}

/// Turning sync OFF and back ON must re-offer everything written in between. While it is
/// off nothing is queued at all, and the outbox — a queue of pending work, not a log —
/// cannot say afterwards what it missed. Without a re-seed the panel reports a healthy
/// "last synced, 0 pending" over an outline the hub stopped hearing about.
#[test]
fn turning_sync_off_and_on_again_re_offers_what_was_missed() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let peer = Device::new("peer", &hub);

    let a = typed(&mac, "before the toggle");
    mac.sync();
    peer.sync();

    mac.with(|s| s.set_sync_enabled(false).unwrap());
    let b = mac.with(|s| {
        let (_, out) = s.append_root(promptflow_core::NodeKind::BulletPoint).unwrap();
        let id = out.new_node.unwrap();
        s.set_text(id, "written while sync was off".into(), None, None, None).unwrap();
        s.set_text(a, "edited while sync was off".into(), None, None, None).unwrap();
        id
    });
    assert_eq!(mac.with(|s| s.outbox_count()), 0, "nothing queues while it is off");

    mac.with(|s| s.set_sync_enabled(true).unwrap());
    mac.sync();
    peer.sync();
    assert_eq!(peer.text(b).as_deref(), Some("written while sync was off"));
    assert_eq!(peer.text(a).as_deref(), Some("edited while sync was off"));
}

/// The 2026-08-12 chimera: an outline REPLACED while sync was off used to leave the hub
/// holding the old world alive, and re-enabling pulled every zombie back in beside the
/// restored copy. Deletes made while configured-but-off now journal tombstones, so
/// re-enabling reconciles what stopped existing instead of resurrecting it.
#[test]
fn deletes_made_while_sync_was_off_do_not_resurrect() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let peer = Device::new("peer", &hub);

    let doomed = typed(&mac, "doomed");
    let kept = typed(&mac, "kept");
    mac.sync();
    peer.sync();
    assert_eq!(peer.text(doomed).as_deref(), Some("doomed"));

    mac.with(|s| s.set_sync_enabled(false).unwrap());
    mac.with(|s| {
        s.delete(doomed).unwrap();
    });
    assert_eq!(
        mac.with(|s| s.outbox_delete_count()),
        1,
        "the off-period delete journalled no tombstone",
    );
    mac.with(|s| s.set_sync_enabled(true).unwrap());
    assert_eq!(
        mac.with(|s| s.outbox_delete_count()),
        1,
        "re-enabling wiped the tombstone",
    );

    // The cycle pulls before it pushes; the outbox tombstone is what stops the hub's
    // still-alive copy from walking straight back in.
    mac.sync();
    assert!(
        mac.with(|s| s.get(doomed).is_none()),
        "the pull resurrected the off-period deletion on the deleting device",
    );
    peer.sync();
    assert!(
        peer.with(|s| s.get(doomed).is_none()),
        "the off-period deletion never reached the peer",
    );
    assert_eq!(peer.text(kept).as_deref(), Some("kept"));
}

// MARK: - Prompt templates (the second record type)

use promptflow_tauri_lib::templates::{SaveOutcome, Template};

fn saved(out: SaveOutcome) -> Template {
    match out {
        SaveOutcome::Saved { template } => template,
        other => panic!("expected a save, got {other:?}"),
    }
}

impl Device {
    fn template(&self, id: &str) -> Option<Template> {
        self.with(|s| s.template(id).unwrap())
    }

    /// Clear both queues as an acknowledged push would — the state a device is in when
    /// everything it had was taken by a hub that later lost it.
    fn ack_everything(&self) {
        self.with(|s| {
            let nodes: Vec<(Uuid, i64)> = s
                .outbox_batch(10_000)
                .unwrap()
                .iter()
                .map(|r| (r.node_id, r.queued_at))
                .collect();
            let templates: Vec<(String, i64)> = s
                .template_outbox_batch(10_000)
                .unwrap()
                .into_iter()
                .map(|r| (r.template_id, r.queued_at))
                .collect();
            s.apply_remote_with_templates(&[], &[], None, &nodes, &templates)
                .unwrap();
        });
    }
}

/// A template made on the Mac reaches the studio, the studio's edit comes back, and a
/// delete crosses — through the real binary, which re-encodes every template through its
/// own `WireTemplate`. A shipped default (the same record on both, seeded at clock 1)
/// edited on one device lands on the other.
#[test]
fn a_template_edit_and_delete_cross_both_ways() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    let t = mac.with(|s| saved(s.save_template(None, "Launch", "- ship", None).unwrap()));
    mac.sync();
    studio.sync();
    assert_eq!(studio.template(&t.id).map(|t| t.body), Some("- ship".into()));
    assert_eq!(studio.with(|s| s.template_outbox_count()), 0, "a pulled template is never re-queued");

    tick();
    let opened = studio.template(&t.id).unwrap();
    studio.with(|s| saved(s.save_template(Some(&t.id), "Launch", "- ship it", Some(opened.updated_at)).unwrap()));
    studio.sync();
    mac.sync();
    assert_eq!(mac.template(&t.id).map(|t| t.body), Some("- ship it".into()), "the edit came back");

    tick();
    assert!(mac.with(|s| s.delete_template(&t.id).unwrap()));
    mac.sync();
    studio.sync();
    assert!(studio.template(&t.id).is_none(), "the delete crossed");

    // The shipped defaults: both stores seed them at the fixed clock, so they are ONE
    // record — an edit on either is newer than both seeds.
    for dev in [&mac, &studio] {
        dev.with(|s| {
            s.seed_templates().unwrap();
            s.enqueue_all_templates().unwrap(); // what switching sync on does
        });
    }
    mac.sync();
    studio.sync();
    tick();
    let plan = studio.template("New-Feature-Plan").unwrap();
    studio.with(|s| saved(s.save_template(Some(&plan.id), "My Plan", "# My Plan", Some(plan.updated_at)).unwrap()));
    studio.sync();
    mac.sync();
    assert_eq!(mac.template("New-Feature-Plan").map(|t| t.name), Some("My Plan".into()));
    for dev in [&mac, &studio] {
        assert_eq!(dev.with(|s| s.pending_count()), 0, "{}: nothing left owed", dev.name);
    }
}

/// M2 over the real wire: the Mac's editor opened a template before the studio's edit of
/// it arrived. Saving the sheet — unchanged, or with typing — must not revert that edit;
/// the store answers `Conflict` and writes nothing.
#[test]
fn a_stale_template_editor_cannot_revert_another_devices_edit() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let t = mac.with(|s| saved(s.save_template(None, "Plan", "# X0", None).unwrap()));
    mac.sync();
    studio.sync();

    let opened = mac.template(&t.id).unwrap(); // the Mac's sheet opens on X0
    tick();
    let st = studio.template(&t.id).unwrap();
    studio.with(|s| saved(s.save_template(Some(&t.id), "Plan", "# X1", Some(st.updated_at)).unwrap()));
    studio.sync();
    mac.sync(); // X1 arrives while the sheet is open

    for body in ["# X0", "# X0 plus typing"] {
        let out = mac.with(|s| s.save_template(Some(&t.id), "Plan", body, Some(opened.updated_at)).unwrap());
        assert_eq!(out, SaveOutcome::Conflict, "saving {body:?} over a newer row");
    }
    mac.sync();
    studio.sync();
    for dev in [&mac, &studio] {
        assert_eq!(dev.template(&t.id).unwrap().body, "# X1", "{}: the studio's edit stood", dev.name);
    }
}

/// M4: the 410 path (a hub restored from an older backup) merges the snapshot's
/// TEMPLATES as well as its nodes, and re-offers this device's own templates as well as
/// its nodes. The Mac's state is what it would be after such a restore: its work was
/// acknowledged by the hub that was lost, so nothing of it is queued, and its cursor is
/// from that hub's future.
#[test]
fn the_410_path_merges_and_re_offers_templates() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let laptop = Device::new("laptop", &hub);

    let plan = mac.with(|s| saved(s.save_template(None, "Plan", "# Plan, the Mac's newest", None).unwrap()));
    let node = typed(&mac, "a node only the Mac still has");
    mac.ack_everything();
    mac.with(|s| s.set_setting(promptflow_tauri_lib::sync::CURSOR_KEY, "999999").unwrap());

    // Meanwhile the restored hub took new work from another device.
    let launch = laptop.with(|s| saved(s.save_template(None, "Launch", "- ship", None).unwrap()));
    let laptop_node = typed(&laptop, "written on the laptop after the restore");
    laptop.sync();

    mac.sync(); // 410 → snapshot → merge → re-offer
    assert_eq!(mac.template(&launch.id).map(|t| t.body), Some("- ship".into()), "the snapshot's templates were merged");
    assert_eq!(mac.text(laptop_node).as_deref(), Some("written on the laptop after the restore"));
    assert!(mac.with(|s| s.template_outbox_count()) >= 1, "its own templates were re-offered");

    mac.sync(); // the re-offer goes up
    laptop.sync();
    assert_eq!(
        laptop.template(&plan.id).map(|t| t.body),
        Some("# Plan, the Mac's newest".into()),
        "a template only the Mac still had reached the restored hub"
    );
    assert_eq!(laptop.text(node).as_deref(), Some("a node only the Mac still has"));
}

/// B1 through the real client: a device offline while a 256 KB template is saved 41
/// times is ~10.7 MB behind. Its next cycle pulls page after page (the hub caps a page at
/// ~4 MB and says `hasMore`) and ends current — in ONE cycle, not one page per poll.
#[test]
fn a_device_far_behind_catches_up_in_byte_capped_pages() {
    use promptflow_core::template::MAX_BODY_BYTES;
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let t = mac.with(|s| saved(s.save_template(None, "Plan", "# Plan", None).unwrap()));
    mac.sync();
    studio.sync();

    let body = |i: usize| {
        let head = format!("# Plan, save {i}\n");
        format!("{head}{}", "x".repeat(MAX_BODY_BYTES - head.len()))
    };
    let mut base = t.updated_at;
    for i in 0..41 {
        let out = mac.with(|s| saved(s.save_template(Some(&t.id), "Plan", &body(i), Some(base)).unwrap()));
        base = out.updated_at;
        mac.sync();
    }

    // The studio has an edit of its own queued, so its push comes after every page — and
    // each page's change must reach the windows when THAT page lands, not when the whole
    // cycle ends: a window left showing the pre-page state can send a keystroke on a
    // remotely-changed node back as stale text with a fresh clock, which wins.
    let mine = typed(&studio, "typed on the studio meanwhile");
    let mut queued_at_each_delta: Vec<i64> = Vec::new();
    let report = studio.sync_observed(&mut |_| {
        queued_at_each_delta.push(studio.with(|s| s.outbox_count()))
    });
    assert!(report.pages >= 3, "{} pages", report.pages);
    assert_eq!(studio.template(&t.id).unwrap().body, body(40), "current after one cycle");
    assert!(queued_at_each_delta.len() > report.pages, "a delta per page, then the push's: {queued_at_each_delta:?}");
    assert!(
        queued_at_each_delta[..report.pages].iter().all(|&n| n == 1),
        "every page's delta was handed over BEFORE the push: {queued_at_each_delta:?}"
    );
    assert_eq!(queued_at_each_delta.last(), Some(&0), "and the push's after it");
    mac.sync();
    assert_eq!(mac.text(mine).as_deref(), Some("typed on the studio meanwhile"), "and its own edit went up");
}

/// A template the hub refuses with nothing to converge to (here, a clock more than a day
/// ahead) stays queued — but at the BACK of the queue. Kept at the head, a few large ones
/// filled every push's 1 MiB window and starved every template queued behind them, and
/// nothing ever cleared, so the loop never came back early either.
#[test]
fn a_template_the_hub_refuses_does_not_starve_the_ones_behind_it() {
    use promptflow_core::template::MAX_BODY_BYTES;
    use promptflow_core::wire::{TemplateOp, WireTemplate};
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    // Four ~256 KB templates on a clock 25 h ahead. (Such a row reaches a device only from
    // a peer with a broken clock; it is planted through the remote-apply path, and an
    // edit on top of it is stamped one past it — skewed too — and queued.)
    let skew = promptflow_core::model::now_ms() + 25 * 3_600_000;
    for i in 0..4 {
        mac.with(|s| {
            let body = format!("# Skewed {i}\n{}", "x".repeat(MAX_BODY_BYTES - 64));
            let t = WireTemplate {
                id: format!("skewed-{i}"),
                name: format!("Skewed {i}"),
                body: body.clone(),
                created_at: 1,
                updated_at: skew,
            };
            s.apply_remote_with_templates(&[], &[TemplateOp::Upsert { template: t.clone() }], None, &[], &[])
                .unwrap();
            saved(s.save_template(Some(&t.id), &t.name, &format!("{body} (edited)"), Some(skew)).unwrap());
        });
    }
    let good = mac.with(|s| saved(s.save_template(None, "Good", "# fine", None).unwrap()));

    let first = mac.sync_report();
    assert!(
        first.notice.as_deref().is_some_and(|n| n.contains("clock is far ahead")),
        "the refusal is named: {:?}",
        first.notice
    );
    studio.sync();
    assert!(studio.template(&good.id).is_none(), "the setup must starve it in the first push");
    assert_eq!(mac.with(|s| s.template_outbox_count()), 5, "the refused rows are still owed");

    mac.sync();
    studio.sync();
    assert_eq!(
        studio.template(&good.id).map(|t| t.body),
        Some("# fine".into()),
        "the good template got past the refused ones"
    );
    assert_eq!(mac.with(|s| s.template_outbox_count()), 4, "and only the refused ones remain");
}

/// m1: a push over the hub's 32 MiB body limit comes back 413 (the REAL status), and the
/// client halves the batch instead of failing the cycle — then sends the rest. Then a
/// device with a cursor the hub cannot serve re-bootstraps from a snapshot of the same
/// ~36 MB, which only a reply limit past ureq's 10 MB default can read.
#[test]
fn a_413_halves_the_batch_and_still_syncs() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);

    // 500 queued nodes of ~70 KB: one push batch of ~36 MB.
    let text = "x".repeat(70 * 1024);
    let ids: Vec<Uuid> = mac.with(|s| {
        (0..500)
            .map(|i| {
                let (_, out) = s.append_root(promptflow_core::NodeKind::BulletPoint).unwrap();
                let id = out.new_node.unwrap();
                s.set_text(id, format!("{i} {text}"), None, None, None).unwrap();
                id
            })
            .collect()
    });
    let first = mac.sync_report();
    assert!(first.halvings >= 1, "the full batch must have met a 413");
    let mut cycles = 1;
    while mac.with(|s| s.outbox_count()) > 0 {
        mac.sync();
        cycles += 1;
        assert!(cycles < 10, "the halved batches must drain the queue");
    }

    let pulled = studio.sync_report();
    assert_eq!(studio.count(), 500);
    assert!(pulled.pages >= 2, "~36 MB arrives in byte-capped pages: {}", pulled.pages);
    assert!(studio.text(ids[499]).unwrap().starts_with("499 "));

    let fresh = Device::new("fresh", &hub);
    fresh.with(|s| s.set_setting(promptflow_tauri_lib::sync::CURSOR_KEY, "999999").unwrap());
    fresh.sync(); // 410 → a ~36 MB snapshot
    assert_eq!(fresh.count(), 500, "a snapshot past 10 MB is still readable");
}

// MARK: - Seed and Join (step 4.2)

/// What a node IS, structurally, for a parent-for-parent comparison (the runbook's
/// "verify structure, not count").
fn shape(n: &WireNode) -> (Option<Uuid>, i64, String, String, bool, bool, Option<i64>, String) {
    (
        n.parent,
        n.position,
        n.text.clone(),
        format!("{:?}", n.kind),
        n.is_completed,
        n.is_highlighted,
        n.focus_position,
        format!("{:?}", n.stage),
    )
}

fn template_shape(dev: &Device) -> Vec<(String, String, String, i64)> {
    let mut t: Vec<_> = dev.with(|s| {
        s.templates()
            .into_iter()
            .map(|t| (t.id, t.name, t.body, t.updated_at))
            .collect()
    });
    t.sort();
    t
}

/// The Mac's world for the Seed / Join tests: three levels and 36+ nodes, three pins
/// reordered in the pane, a completed node, a non-default stage, a custom template and an
/// edited default. Built with sync OFF, then seeded and pushed.
fn seeded_mac(hub: &HubProcess) -> Device {
    use promptflow_core::{NodeKind, Stage};
    let mac = Device::fresh("mac", &hub.url);
    let pins = mac.with(|s| {
        let mut pins = Vec::new();
        for i in 0..4 {
            let (_, r) = s.append_root(NodeKind::Checkbox).unwrap();
            let r = r.new_node.unwrap();
            s.set_text(r, format!("project {i}"), None, None, None).unwrap();
            for j in 0..4 {
                let (_, c) = s.append_child(r, NodeKind::Checkbox).unwrap();
                let c = c.new_node.unwrap();
                s.set_text(c, format!("task {i}.{j}"), None, None, None).unwrap();
                for k in 0..2 {
                    let (_, g) = s.append_child(c, NodeKind::BulletPoint).unwrap();
                    let g = g.new_node.unwrap();
                    s.set_text(g, format!("step {i}.{j}.{k}"), None, None, None).unwrap();
                }
            }
            if i < 3 {
                s.set_highlighted(r, true).unwrap();
                pins.push(r);
            }
        }
        s.move_focus(pins[2], None).unwrap(); // reordered: 2, 0, 1
        s.set_stage(pins[0], Stage::Testing).unwrap();
        let done = s.ordered_children(s.roots()[3])[0];
        s.toggle_completed(done).unwrap();
        s.seed_templates().unwrap();
        let plan = s.template("New-Feature-Plan").unwrap().expect("a shipped default");
        s.save_template(Some(&plan.id), "My Plan", "# My Plan\n- edited", Some(plan.updated_at))
            .unwrap();
        s.save_template(None, "Launch", "- ship it", None).unwrap();
        pins
    });
    assert_eq!(mac.with(|s| s.focus_members()), vec![pins[2], pins[0], pins[1]]);
    mac.seed().unwrap();
    mac.sync_until_sent();
    assert_eq!(mac.phase(), SyncPhase::Seeded);
    mac
}

/// A first launch, imitated: the welcome outline and the shipped templates — and, with a
/// server URL saved but sync off, a journalled node delete and a journalled template
/// delete already waiting, which a Join must never let reach the hub.
fn first_launch(name: &'static str, hub: &HubProcess) -> Device {
    let dev = Device::fresh(name, &hub.url);
    dev.with(|s| {
        s.insert_tree(promptflow_tauri_lib::seed::welcome_tree()).unwrap();
        s.clear_history();
        s.seed_templates().unwrap();
        let victim = s.roots()[0];
        s.delete(victim).unwrap();
        let t = s.templates()[0].id.clone();
        s.delete_template(&t).unwrap();
        assert!(s.outbox_count() >= 1, "a journal row before the join");
        assert!(s.template_outbox_count() >= 1, "a template journal row before the join");
    });
    dev
}

/// THE acceptance test of step 4.2. A joiner adopts the seeder's world wholesale — every
/// node with its parent, position, text, kind, completion, pin, pane place and stage, and
/// every template — and offers NOTHING of its own: not its welcome outline, not its
/// templates, not the journal rows it had before the join. What it types after the join
/// is queued, held by the push gate through its first (bootstrap-only) cycle, and sent on
/// the next.
#[test]
fn a_joiner_adopts_the_seeders_world_and_offers_nothing_of_its_own() {
    let hub = HubProcess::start();
    let mac = seeded_mac(&hub);
    let mac_nodes: Vec<WireNode> = mac.with(|s| s.snapshot().nodes.iter().map(WireNode::from).collect());
    assert!(mac_nodes.len() >= 30);

    let ipad = first_launch("ipad", &hub);
    let welcome: Vec<String> = ipad.with(|s| s.snapshot().nodes.iter().map(|n| n.text.clone()).collect());
    let old_device = ipad.with(|s| s.device_id().unwrap());
    let done = ipad.join().unwrap();

    // Wiped, whole.
    assert_eq!(ipad.count(), 0);
    assert_eq!(ipad.with(|s| (s.outbox_count(), s.template_outbox_count())), (0, 0));
    assert!(ipad.with(|s| s.templates().is_empty()));
    assert!(!ipad.with(|s| s.snapshot().can_undo), "no undo across a join");
    assert_eq!(ipad.with(|s| s.sync_cursor()), None);
    assert_ne!(ipad.with(|s| s.device_id().unwrap()), old_device, "a fresh device id");
    assert_eq!(
        ipad.with(|s| s.get_setting("promptTemplatesSeeded")).as_deref(),
        Some("1")
    );
    assert_eq!(ipad.phase(), SyncPhase::JoinPending);
    let backup = done.backup.expect("a backup was written");
    assert!(backup.exists() && backup.starts_with(ipad.backup_dir()));
    let backed: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&backup).unwrap()).unwrap();
    assert!(!backed["templates"].as_array().unwrap().is_empty(), "the backup holds the templates");

    // Typed before the first pull: queued, and held.
    let mine = typed(&ipad, "typed on the iPad before its first pull");
    assert_eq!(ipad.with(|s| s.outbox_count()), 1);
    let ipad_device = ipad.with(|s| s.device_id().unwrap());

    let c1 = ipad.sync_report();
    assert!(c1.bootstrapped && c1.come_back_now, "cycle 1 is the bootstrap and nothing else");
    let health = hub.health();
    assert!(
        !health.per_device.iter().any(|d| d.device_id == ipad_device && d.last_push_at.is_some()),
        "the joiner pushed nothing in its bootstrap cycle"
    );
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != mine));
    assert_eq!(ipad.with(|s| s.sync_cursor()), Some(health.latest_seq));
    assert_eq!(ipad.with(|s| s.outbox_count()), 1, "still queued");
    assert_eq!(ipad.phase(), SyncPhase::Joined);

    ipad.sync(); // cycle 2: it goes up
    assert!(hub.snapshot().nodes.iter().any(|n| n.id == mine));
    assert_eq!(ipad.with(|s| s.outbox_count()), 0);

    // Structure, not count: every Mac node, as the Mac has it.
    for n in &mac_nodes {
        let theirs = ipad.node(n.id).unwrap_or_else(|| panic!("missing {:?}", n.text));
        assert_eq!(shape(&theirs), shape(n), "{:?}", n.text);
    }
    assert_eq!(template_shape(&ipad), template_shape(&mac), "templates equal by id, name, body, clock");
    let texts: Vec<String> = ipad.with(|s| s.snapshot().nodes.iter().map(|n| n.text.clone()).collect());
    for w in welcome.iter().filter(|w| !w.is_empty()) {
        assert!(!texts.contains(w), "welcome text {w:?} on the joiner");
    }
    let h = hub.health();
    assert_eq!(h.tombstones, 0, "nothing of the joiner's old world reached the hub as a tombstone");
    assert_eq!(h.template_tombstones, 0);
    assert_eq!(h.live_nodes as usize, mac_nodes.len() + 1);
    assert_eq!(h.live_templates as usize, template_shape(&mac).len());

    mac.sync();
    assert_eq!(mac.text(mine).as_deref(), Some("typed on the iPad before its first pull"));
}

/// A seed never lands on a hub that holds anything — live nodes or only tombstones — or
/// one older than this app, and its refusal never suggests Join (which would wipe the
/// Mac, the only good copy). Refused at the button (the preflight) AND by the cycle, which
/// changes nothing local: the store's bytes are the same before and after, and the hub's
/// log has not moved.
#[test]
fn a_seeder_refuses_a_hub_that_already_holds_data() {
    let hub = HubProcess::start();
    let first = Device::new("first", &hub);
    typed(&first, "already here");
    first.sync();
    let seq = hub.health().latest_seq;
    assert!(seq > 0);

    let mac = Device::fresh("mac", &hub.url);
    typed(&mac, "the Mac's own");
    let err = mac.seed().unwrap_err();
    assert!(err.contains("reset its database before seeding"), "{err}");
    assert!(!err.to_lowercase().contains("join"), "never suggests Join: {err}");
    assert_eq!(mac.phase(), SyncPhase::Unconfigured, "a refused preflight configures nothing");

    // Configured past the preflight (the hub filled up in between): the cycle refuses.
    mac.with(|s| s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap());
    let before = mac.file_bytes();
    match mac.try_sync() {
        Err(CycleError::Failed(e)) => {
            assert!(e.contains("already holds data") && !e.to_lowercase().contains("join"), "{e}")
        }
        other => panic!("expected a refusal, got {:?}", other.map(|_| ())),
    }
    assert_eq!(mac.file_bytes(), before, "nothing local changed");
    assert_eq!(mac.phase(), SyncPhase::SeedPending);
    assert_eq!(hub.health().latest_seq, seq, "and nothing reached the hub");

    // A hub holding ONLY tombstones stays refused: its tombstones would kill the seeder's
    // matching ids.
    let ghosts = HubProcess::start();
    let deleter = Device::new("deleter", &ghosts);
    let id = typed(&deleter, "made and deleted while sync was off");
    deleter.with(|s| {
        s.set_sync_enabled(false).unwrap();
        s.delete(id).unwrap(); // journalled
        s.set_sync_enabled(true).unwrap();
        // Nothing live is re-offered: the only queued row is the delete.
        let rows = s.outbox_batch(10).unwrap();
        assert!(rows.iter().all(|r| r.op.is_delete()), "{}", rows.len());
    });
    deleter.sync();
    let h = ghosts.health();
    assert_eq!((h.live_nodes, h.tombstones), (0, 1));
    let seeder = Device::fresh("seeder", &ghosts.url);
    let err = seeder.seed().unwrap_err();
    assert!(err.contains("0 live, 1 tombstones"), "{err}");

    // A hub OLDER than this app (no fieldSet 4, no identity) is refused before and during.
    let old = FakeHub::serving(serde_json::json!({
        "protocolVersion": 1, "latestSeq": 0, "liveNodes": 0, "tombstones": 0,
        "liveTemplates": 0, "templateTombstones": 0, "fieldSet": 3, "uptime": 1, "perDevice": []
    }));
    let mac = Device::fresh("mac2", &old.url);
    let err = mac.seed().unwrap_err();
    assert!(err.contains("older than this app") && err.contains("redeploy"), "{err}");
    mac.with(|s| s.configure_sync(SyncPhase::Unconfigured, SyncTarget::Seed).unwrap());
    let before = mac.file_bytes();
    assert!(matches!(mac.try_sync(), Err(CycleError::Failed(e)) if e.contains("older than this app")));
    assert_eq!(mac.file_bytes(), before);
    let asked = old.requests.lock().unwrap().clone();
    assert!(asked.iter().all(|r| r.starts_with("GET /v1/health")), "only health was asked: {asked:?}");
}

/// The Mac as it really is (dev plan Phase 6, step 7): sync off with the URL set, a stale
/// cursor from the August hub, MORE THAN 600 journalled deletes (so a push of them would
/// span two batches, and the second used to trip the wire), eleven delete rows naming
/// nodes that are live again, pins whose legacy order was already migrated, the two
/// shipped templates — and more live nodes than one push batch carries. The seed purges
/// the journal, drops the cursor, re-mints the device id and hands over exactly the live
/// world: no 428 across the batches, not one tombstone on the hub.
#[test]
fn a_seeder_shaped_like_ryans_store_seeds_without_tripping_the_wire() {
    use promptflow_core::model::NodeRec;
    use promptflow_core::NodeKind;
    let hub = HubProcess::start();
    let mac = Device::unmigrated("mac", &hub.url);
    let pins = mac.with(|s| {
        // > 500 live nodes: 11 roots × 49 children = 550.
        let mut roots = Vec::new();
        for i in 0..11 {
            let (_, r) = s.append_root(NodeKind::BulletPoint).unwrap();
            let r = r.new_node.unwrap();
            s.set_text(r, format!("area {i}"), None, None, None).unwrap();
            for j in 0..49 {
                let (_, c) = s.append_child(r, NodeKind::Checkbox).unwrap();
                s.set_text(c.new_node.unwrap(), format!("item {i}.{j}"), None, None, None).unwrap();
            }
            roots.push(r);
        }
        // 650 scratch nodes made and deleted with the URL set and sync off: journalled.
        for i in 0..650 {
            let (_, x) = s.append_root(NodeKind::BulletPoint).unwrap();
            let x = x.new_node.unwrap();
            s.set_text(x, format!("scratch {i}"), None, None, None).unwrap();
            s.delete(x).unwrap();
        }
        // Eleven delete rows that name nodes alive again (deleted, then undone).
        for r in &roots {
            let kid = s.ordered_children(*r)[0];
            s.delete(kid).unwrap();
            s.undo().unwrap();
        }
        // Three pins from before the pane's order was node data: no positions yet…
        let mut pins = Vec::new();
        for i in 0..3 {
            let mut p = NodeRec::new(format!("pinned {i}"), NodeKind::Checkbox, None, (100 + i) * 1024);
            p.is_highlighted = true;
            pins.push(p.id);
            s.insert_tree(vec![p]).unwrap();
        }
        // …then the window's one-time migration from the device's old order.
        s.migrate_focus_order(&[pins[2], pins[0], pins[1]]).unwrap();
        s.clear_history();
        s.set_setting(CURSOR_KEY, "1225").unwrap();
        s.seed_templates().unwrap();
        pins
    });
    let journal = mac.with(|s| s.outbox_delete_count());
    assert!(journal > 600, "{journal} journalled deletes");
    let live = mac.count();
    assert_eq!(live, 11 + 11 * 49 + 3);
    let old_device = mac.with(|s| s.device_id().unwrap());

    mac.seed().unwrap();
    // The seed's own cycle: 1225 — the August hub's cursor — is GONE, not carried (kept,
    // the very next pull would ask the fresh hub for `since=1225` and meet a 410).
    let first = mac.try_sync().unwrap_or_else(|e| panic!("the seed cycle: {e:?}"));
    assert_eq!(first.seeded, Some(live));
    assert_eq!(mac.with(|s| s.sync_cursor()), None, "the stale cursor was cleared, not kept");
    assert!(!first.deltas.iter().any(|d| !d.ops.is_empty()), "no snapshot merge, no 410");
    let mut cycles = 1;
    loop {
        match mac.try_sync() {
            Ok(c) => {
                cycles += 1;
                if !c.come_back_now && mac.with(|s| s.pending_count()) == 0 {
                    break;
                }
            }
            Err(e) => panic!("cycle {cycles}: {e:?}"),
        }
        assert!(cycles < 10);
    }
    assert!(cycles >= 2, "the seed spans two push batches ({cycles} cycles)");
    let h = hub.health();
    assert_eq!(h.tombstones, 0, "the purged journal never reached the hub");
    assert_eq!(h.live_nodes as usize, live);
    assert_eq!(h.live_templates, 2, "the two shipped templates");
    assert_ne!(mac.with(|s| s.device_id().unwrap()), old_device, "a fresh device id");
    assert!(mac.with(|s| s.sync_cursor()).is_none_or(|c| c <= h.latest_seq));
    // And the migrated pane order travelled whole.
    let joiner = Device::fresh("ipad", &hub.url);
    joiner.join().unwrap();
    joiner.sync();
    assert_eq!(joiner.with(|s| s.focus_members()), vec![pins[2], pins[0], pins[1]]);
    assert_eq!(joiner.count(), live);
}

/// Join refuses a hub with nothing to adopt — and so cannot block the Mac's seed either
/// (a joiner's first push would make the log non-empty, refusing every seed after it).
/// The refusal touches nothing: no backup, no wipe.
#[test]
fn join_refuses_an_empty_hub() {
    let hub = HubProcess::start();
    let ipad = first_launch("ipad", &hub);
    let (n, rows) = (ipad.count(), ipad.with(|s| s.outbox_count()));
    let err = ipad.join().err().expect("refused");
    assert!(err.contains("nothing to join") && err.contains("seed"), "{err}");
    assert_eq!(ipad.phase(), SyncPhase::Unconfigured);
    assert_eq!((ipad.count(), ipad.with(|s| s.outbox_count())), (n, rows));
    assert!(!ipad.backup_dir().exists(), "not even a backup");
    assert_eq!(hub.health().latest_seq, 0);
    // The Mac can still seed it.
    let mac = Device::fresh("mac", &hub.url);
    typed(&mac, "the real outline");
    mac.seed().unwrap();
}

/// BACKUP FIRST: a Join whose backup cannot be written aborts with the store exactly as it
/// was — every node, every template, the journal, the phase.
#[test]
fn join_is_backup_first() {
    let hub = HubProcess::start();
    let _mac = seeded_mac(&hub);
    let ipad = first_launch("ipad", &hub);
    let blocker = ipad.dir.path().join("not-a-directory");
    std::fs::write(&blocker, "a file where the archive folder would go").unwrap();
    let before = (
        ipad.count(),
        ipad.with(|s| s.templates().len()),
        ipad.with(|s| s.outbox_count()),
        ipad.with(|s| s.template_outbox_count()),
    );
    let bytes = ipad.file_bytes();
    let err = ipad.join_into(&blocker.join("Archive")).err().expect("refused");
    assert!(!err.is_empty());
    assert_eq!(
        (
            ipad.count(),
            ipad.with(|s| s.templates().len()),
            ipad.with(|s| s.outbox_count()),
            ipad.with(|s| s.template_outbox_count()),
        ),
        before
    );
    assert_eq!(ipad.file_bytes(), bytes, "not one byte of the store moved");
    assert_eq!(ipad.phase(), SyncPhase::Unconfigured);
}

/// A joiner switched OFF before its first pull, edited, and switched back on: while
/// JoinPending every commit queues whatever `enabled` says (and nothing is re-offered),
/// so those edits reach the hub — and nothing from before the join does.
#[test]
fn a_joiner_switched_off_before_its_bootstrap_still_syncs_its_edits() {
    let hub = HubProcess::start();
    let mac = seeded_mac(&hub);
    let ipad = first_launch("ipad", &hub);
    let welcome: Vec<String> = ipad.with(|s| s.snapshot().nodes.iter().map(|n| n.text.clone()).collect());
    ipad.join().unwrap();
    ipad.with(|s| s.set_sync_enabled(false).unwrap());
    let mine: Vec<Uuid> = (0..3).map(|i| typed(&ipad, &format!("typed while off {i}"))).collect();
    assert_eq!(ipad.with(|s| s.outbox_count()), 3, "queued although off");
    ipad.with(|s| s.set_sync_enabled(true).unwrap());
    assert_eq!(ipad.with(|s| s.outbox_count()), 3, "and nothing re-offered on the way back on");
    ipad.sync(); // the bootstrap
    ipad.sync(); // the push
    let on_hub: Vec<String> = hub.snapshot().nodes.iter().map(|n| n.text.clone()).collect();
    for id in &mine {
        assert!(hub.snapshot().nodes.iter().any(|n| n.id == *id));
    }
    for w in welcome.iter().filter(|w| !w.is_empty()) {
        assert!(!on_hub.contains(w), "{w:?} from before the join reached the hub");
    }
    assert_eq!(hub.health().tombstones, 0);
    mac.sync();
    assert_eq!(mac.text(mine[0]).as_deref(), Some("typed while off 0"));
}

/// A hub RESET (a fresh database, so a new identity) is detected by every device — by a
/// device whose cursor the new log cannot serve (410, then a snapshot from a different
/// hub) and by one whose cursor it CAN serve, which before identities silently pulled the
/// new world's tail onto its old one. Both stop pushing (NeedsAttention), with their edits
/// still queued. The way out: the Mac leaves and seeds again (the purge drops what it
/// journalled meanwhile); the iPad leaves and joins again, and converges.
#[test]
fn a_hub_reset_is_detected() {
    let mut hub = HubProcess::start();
    let mac = seeded_mac(&hub);
    let ipad = Device::fresh("ipad", &hub.url);
    ipad.join().unwrap();
    ipad.sync();
    assert_eq!(ipad.phase(), SyncPhase::Joined);
    let first_hub = hub.health().hub_id;

    hub.reset();
    assert_ne!(hub.health().hub_id, first_hub);

    // The Mac: its cursor is past the new log's end → 410 → a snapshot from another hub.
    let doomed = mac.with(|s| s.roots()[0]);
    match mac.try_sync() {
        Err(CycleError::NeedsAttention(r)) => assert!(r.contains("reset or replaced") && r.contains("seed"), "{r}"),
        other => panic!("expected NeedsAttention, got {:?}", other.map(|_| ())),
    }
    assert_eq!(mac.phase(), SyncPhase::NeedsAttention);
    let edit = typed(&mac, "typed while stopped");
    tick();
    mac.with(|s| s.delete(doomed).unwrap());
    assert!(matches!(mac.try_sync(), Err(CycleError::NeedsAttention(_))));
    assert_eq!(hub.health().latest_seq, 0, "a stopped device pushes nothing");
    assert!(mac.with(|s| s.outbox_count()) > 0, "its edits stay queued");

    // Leave, then Seed again: the purge drops the stopped period's journal.
    mac.leave();
    mac.seed().unwrap();
    mac.sync_until_sent();
    // Then more work, so the new log runs past the iPad's old cursor.
    let ipad_cursor = ipad.with(|s| s.sync_cursor().unwrap());
    while hub.health().latest_seq <= ipad_cursor {
        typed(&mac, "more on the new hub");
        mac.sync();
    }
    let h = hub.health();
    assert_eq!(h.tombstones, 0, "the re-seed carried no tombstone");
    assert!(mac.node(edit).is_some() && mac.node(doomed).is_none());

    // The iPad: the new log CAN serve its cursor — the page names another hub.
    let unsent = typed(&ipad, "typed on the iPad after the reset");
    match ipad.try_sync() {
        Err(CycleError::NeedsAttention(r)) => assert!(r.contains("join it again"), "{r}"),
        other => panic!("expected NeedsAttention, got {:?}", other.map(|_| ())),
    }
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != unsent), "nothing went to the wrong hub");
    assert!(ipad.node(edit).is_none(), "and nothing of the new world was merged into the old");

    // Leave, then Join again (backup first): it converges on the Mac's world.
    ipad.leave();
    let done = ipad.join().unwrap();
    assert!(done.backup.unwrap().exists());
    ipad.sync();
    ipad.sync();
    assert_eq!(ipad.phase(), SyncPhase::Joined);
    let mac_nodes: Vec<WireNode> = mac.with(|s| s.snapshot().nodes.iter().map(WireNode::from).collect());
    assert_eq!(ipad.count(), mac_nodes.len());
    for n in &mac_nodes {
        assert_eq!(shape(&ipad.node(n.id).unwrap()), shape(n));
    }
}

/// A RESTORE (the same database put back from a backup, so the same identity) is not a
/// reset: a Seeded and a Joined device alike meet a 410, merge the snapshot — nodes and
/// templates — and re-offer their whole world, so work the restored hub lost comes back
/// from the devices that still have it.
#[test]
fn a_same_hub_restore_410_re_offers_on_seeded_and_joined() {
    let mut hub = HubProcess::start();
    let mac = seeded_mac(&hub);
    let ipad = Device::fresh("ipad", &hub.url);
    ipad.join().unwrap();
    ipad.sync();
    let saved = hub.save_db();
    let id = hub.health().hub_id;

    // Work the backup will not have — on both, nodes and templates.
    let m = typed(&mac, "the Mac's, after the backup");
    let mt = mac.with(|s| match s.save_template(None, "After", "# after", None).unwrap() {
        promptflow_tauri_lib::templates::SaveOutcome::Saved { template } => template.id,
        other => panic!("{other:?}"),
    });
    let i = typed(&ipad, "the iPad's, after the backup");
    let it = ipad.with(|s| match s.save_template(None, "iPad's", "# ipad", None).unwrap() {
        promptflow_tauri_lib::templates::SaveOutcome::Saved { template } => template.id,
        other => panic!("{other:?}"),
    });
    for _ in 0..2 {
        mac.sync();
        ipad.sync();
    }

    hub.restore_db(&saved);
    hub.mark_restored(); // the procedure's mandatory last step
    assert_eq!(hub.health().hub_id, id, "a restore is the same hub");
    assert!(hub.health().restore_gen.unwrap_or(0) > 0, "a new generation");
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != m && n.id != i), "the restore lost them");

    // Both come back before either has pushed (a device that comes back AFTER another
    // has re-offered into the restored log may find its cursor served — see the 4.2
    // notes; the other device's re-offer then carries what it had pulled).
    for dev in [&mac, &ipad] {
        let c = dev.sync_report(); // 410 → same hub → merge and re-offer
        assert!(c.come_back_now, "{}", dev.name);
        assert!(dev.with(|s| s.outbox_count()) > 0, "{}: nodes re-offered", dev.name);
        assert!(dev.with(|s| s.template_outbox_count()) > 0, "{}: templates re-offered", dev.name);
    }
    for dev in [&mac, &ipad] {
        dev.sync_until_sent();
    }
    assert_eq!((mac.phase(), ipad.phase()), (SyncPhase::Seeded, SyncPhase::Joined));
    let snap = hub.snapshot();
    for want in [m, i] {
        assert!(snap.nodes.iter().any(|n| n.id == want), "a node only the devices had is back");
    }
    for want in [&mt, &it] {
        assert!(snap.templates.iter().any(|t| &t.id == want), "a template only the devices had is back");
    }
    mac.sync();
    ipad.sync();
    assert_eq!(mac.text(i).as_deref(), Some("the iPad's, after the backup"));
    assert_eq!(ipad.text(m).as_deref(), Some("the Mac's, after the backup"));
}

/// The configuration EPOCH: a cycle that began before a configuration change (here a
/// switch off and on again, which leaves the phase Seeded and the store free to push) is
/// abandoned at its next lock — nothing it had in hand is pushed under the new one. And
/// the push gate is weighed at push time under the lock: a device that stopped (here
/// marked NeedsAttention, which moves no epoch) between its pull and its push does not
/// push.
#[test]
fn a_cycle_in_flight_across_configure_is_abandoned() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let shared = typed(&studio, "from the studio");
    studio.sync();

    let local = typed(&mac, "queued on the Mac");
    let mut flipped = false;
    let r = run_cycle_with(&agent(), &mac.store, &mac.secrets, false, &mut |_| {
        if !flipped {
            flipped = true;
            // Another window switches sync off and on while the pulled page lands.
            mac.with(|s| {
                s.set_sync_enabled(false).unwrap();
                s.set_sync_enabled(true).unwrap();
            });
        }
    });
    assert!(matches!(r, Err(CycleError::Abandoned)), "{:?}", r.map(|_| ()));
    assert!(mac.text(shared).is_some(), "the page that landed before the change stands");
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != local), "nothing was pushed");
    assert!(mac.with(|s| s.outbox_count()) > 0, "and the queue is intact");
    mac.sync();
    assert!(hub.snapshot().nodes.iter().any(|n| n.id == local), "the next cycle sends it");

    // The gate itself, at push time.
    tick();
    studio.with(|s| s.set_text(shared, "edited on the studio".into(), None, None, None).unwrap());
    studio.sync();
    let later = typed(&mac, "queued again");
    let r = run_cycle_with(&agent(), &mac.store, &mac.secrets, false, &mut |_| {
        mac.with(|s| {
            let e = s.sync_epoch();
            assert!(s.mark_needs_attention(e, "stopped elsewhere").unwrap());
        });
    });
    assert!(r.is_ok(), "{:?}", r.map(|_| ()));
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != later), "the gate held the push");
}

// MARK: - The hub's identity and restore generation, revisited

/// An answer that names NO hub (an older build put back on the same database, say) fails
/// that cycle — nothing is pushed — and nothing more: the device does not stop, and once
/// the answers name its hub again it simply carries on and sends what it held.
#[test]
fn a_hub_answering_without_its_identity_fails_the_cycle_but_never_stops_the_device() {
    let mut hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    typed(&mac, "before");
    mac.sync();
    let id = hub.health().hub_id.unwrap();

    // The database without its identity (what a pre-4.2 binary would serve it as).
    hub.with_db_stopped("DELETE FROM meta WHERE key = 'hub_id';");
    assert!(hub.health().hub_id.is_none(), "a database with data is never re-minted");
    let held = typed(&mac, "typed while the hub names nobody");
    match mac.try_sync() {
        Err(CycleError::Failed(e)) => assert!(e.contains("did not say which hub"), "{e}"),
        other => panic!("expected a one-cycle failure, got {:?}", other.map(|_| ())),
    }
    assert_eq!(mac.phase(), SyncPhase::Seeded, "not a stop");
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != held), "nothing was pushed");
    assert!(mac.with(|s| s.outbox_count()) > 0);

    // Its identity back: the next cycle carries on.
    hub.with_db_stopped(&format!("INSERT INTO meta (key, value) VALUES ('hub_id', '{id}');"));
    mac.sync();
    assert!(hub.snapshot().nodes.iter().any(|n| n.id == held));
    assert_eq!(mac.phase(), SyncPhase::Seeded);
}

/// A restore the device's cursor survives: it pushed after the backup and went quiet
/// before its next pull, so its cursor is at or below the restored log's end and the
/// hub still SERVES it — no 410. Before the restore generation it pulled on as if nothing
/// had happened, and the work the restore lost (acknowledged, so no longer queued) was
/// gone from the hub for good. Now the answers name a new generation, and the device
/// merges the snapshot and re-offers its whole world.
#[test]
fn a_restore_is_caught_where_the_restored_log_still_serves_the_cursor() {
    let mut hub = HubProcess::start();
    let mac = seeded_mac(&hub);
    mac.sync();
    let saved = hub.save_db();
    let cursor = mac.with(|s| s.sync_cursor().unwrap());
    let lost = typed(&mac, "pushed after the backup, then the Mac went quiet");
    let tpl = mac.with(|s| match s.save_template(None, "Lost", "# lost", None).unwrap() {
        promptflow_tauri_lib::templates::SaveOutcome::Saved { template } => template.id,
        other => panic!("{other:?}"),
    });
    mac.sync(); // pushed, acknowledged — the queue is empty again
    assert_eq!(mac.with(|s| s.pending_count()), 0);
    // (Its cursor did not move past the push; it is still served after the restore.)
    mac.with(|s| s.set_setting(CURSOR_KEY, &cursor.to_string()).unwrap());

    hub.restore_db(&saved);
    hub.mark_restored();
    assert!(hub.health().latest_seq >= cursor, "the restored log still serves the cursor");
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != lost));

    let c = mac.sync_report();
    assert!(c.come_back_now, "the new generation sent it through the snapshot");
    assert_eq!(Some(mac.with(|s| s.sync_restore_gen())), hub.health().restore_gen);
    assert_ne!(mac.with(|s| s.sync_restore_gen()), 0);
    mac.sync_until_sent();
    let snap = hub.snapshot();
    assert!(snap.nodes.iter().any(|n| n.id == lost), "the node the restore lost is back");
    assert!(snap.templates.iter().any(|t| t.id == tpl), "and the template");
    assert_eq!(mac.phase(), SyncPhase::Seeded);
    // Once is enough: the next cycle is an ordinary one.
    assert!(!mac.sync_report().come_back_now);
}

/// A restore where ANOTHER device came back first: its re-offer regrew the restored log
/// past this device's cursor, so this device is served too — and before, it never
/// re-offered the work only it had (the other device had not pulled it). Now both see the
/// new generation.
#[test]
fn a_restore_is_caught_after_another_device_re_offered_first() {
    let mut hub = HubProcess::start();
    let mac = seeded_mac(&hub);
    let ipad = Device::fresh("ipad", &hub.url);
    ipad.join().unwrap();
    ipad.sync();
    ipad.sync();
    let saved = hub.save_db();

    // After the backup: the Mac adds a lot (so its re-offer regrows the log); the iPad
    // pulls it, then pushes one edit of its own that the Mac never pulls.
    for i in 0..12 {
        typed(&mac, &format!("the Mac's, after the backup {i}"));
    }
    mac.sync();
    ipad.sync();
    let only_ipad = typed(&ipad, "only the iPad has this");
    ipad.sync();
    let ipad_cursor = ipad.with(|s| s.sync_cursor().unwrap());

    hub.restore_db(&saved);
    hub.mark_restored();
    // The Mac first: snapshot, re-offer, push — the log regrows.
    mac.sync();
    mac.sync_until_sent();
    assert!(
        hub.health().latest_seq >= ipad_cursor,
        "the regrown log serves the iPad's cursor ({} < {ipad_cursor})",
        hub.health().latest_seq
    );
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != only_ipad), "the Mac never had it");

    // The iPad: served, but the generation says "restored".
    let c = ipad.sync_report();
    assert!(c.come_back_now);
    ipad.sync_until_sent();
    assert!(hub.snapshot().nodes.iter().any(|n| n.id == only_ipad), "the iPad's own work is back");
    assert_eq!(ipad.phase(), SyncPhase::Joined);
    mac.sync();
    assert_eq!(mac.text(only_ipad).as_deref(), Some("only the iPad has this"));
}

/// The SAME backup restored twice ("yesterday's still shows the problem — go back again").
/// The generation lives in the restored file, so marking the second restore handed out
/// exactly the generation the first one had; a device that recorded it at the first
/// restore, and whose cursor the restored log can still serve (a recent backup, or a log
/// another device's re-offer regrew), then saw the same hub at the same generation, pulled
/// on as if nothing had happened, and never re-offered the work the second restore lost.
/// Every mark now issues a generation the hub never had.
#[test]
fn restoring_the_same_backup_twice_is_caught_by_a_device_that_saw_the_first() {
    let mut hub = HubProcess::start();
    let mac = seeded_mac(&hub);
    let ipad = Device::fresh("ipad", &hub.url);
    ipad.join().unwrap();
    ipad.sync();
    ipad.sync();
    let saved = hub.save_db();

    // The first restore: both devices see it and record its generation.
    hub.restore_db(&saved);
    hub.mark_restored();
    let first = hub.health().restore_gen;
    mac.sync();
    mac.sync_until_sent();
    ipad.sync();
    ipad.sync_until_sent();
    assert_eq!(Some(ipad.with(|s| s.sync_restore_gen())), first);
    assert_eq!(Some(mac.with(|s| s.sync_restore_gen())), first);

    // After it, the iPad pushes work of its own — acknowledged, so no longer queued.
    let only_ipad = typed(&ipad, "only the iPad has this, after the first restore");
    ipad.sync();
    assert_eq!(ipad.with(|s| s.pending_count()), 0);
    assert!(hub.snapshot().nodes.iter().any(|n| n.id == only_ipad));

    // The second restore, of the SAME backup: the iPad's work is gone from the hub.
    hub.restore_db(&saved);
    hub.mark_restored();
    assert_ne!(hub.health().restore_gen, first, "the second restore has a generation of its own");
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != only_ipad));
    // A cursor the restored log still serves — no 410: only the generation can say it.
    let served = ipad.with(|s| s.sync_cursor().unwrap()).min(hub.health().latest_seq);
    ipad.with(|s| s.set_setting(CURSOR_KEY, &served.to_string()).unwrap());

    assert!(ipad.sync_report().come_back_now, "the new generation sent it through the snapshot");
    ipad.sync_until_sent();
    assert!(hub.snapshot().nodes.iter().any(|n| n.id == only_ipad), "the iPad's own work is back");
    assert_eq!(Some(ipad.with(|s| s.sync_restore_gen())), hub.health().restore_gen);
    mac.sync();
    assert_eq!(mac.text(only_ipad).as_deref(), Some("only the iPad has this, after the first restore"));
}

/// A Join adopts only the hub its preflight weighed. Reset between the Join and its first
/// pull (the joiner was switched off), the hub answers with another identity: the
/// bootstrap takes NOTHING from it, the device stops with the reason, and what was typed
/// meanwhile stays queued here.
#[test]
fn a_join_adopts_only_the_hub_its_preflight_checked() {
    let mut hub = HubProcess::start();
    let _mac = seeded_mac(&hub);
    let ipad = Device::fresh("ipad", &hub.url);
    ipad.join().unwrap();
    let typed_here = typed(&ipad, "typed while joining");

    hub.reset();
    let other = Device::fresh("other-mac", &hub.url);
    typed(&other, "another world");
    other.seed().unwrap();
    other.sync();

    match ipad.try_sync() {
        Err(CycleError::NeedsAttention(r)) => {
            assert!(r.contains("changed while this device was joining"), "{r}")
        }
        other => panic!("expected a stop, got {:?}", other.map(|_| ())),
    }
    assert_eq!(ipad.count(), 1, "nothing of the other hub was adopted");
    assert_eq!(ipad.with(|s| s.sync_cursor()), None);
    assert!(hub.snapshot().nodes.iter().all(|n| n.id != typed_here), "nothing was pushed");
    assert_eq!(ipad.with(|s| s.outbox_count()), 1, "and it is still queued");
}

/// The Join confirmation's numbers: the hub's (from its health) and this store's — and a
/// hub with nothing to adopt is refused before anyone is asked anything.
#[test]
fn the_join_preview_states_both_sides_and_refuses_an_empty_hub() {
    let hub = HubProcess::start();
    let early = first_launch("early", &hub);
    let err = client::join_preview(&agent(), &early.store, &early.secrets).unwrap_err();
    assert!(err.contains("nothing to join"), "{err}");

    let mac = seeded_mac(&hub);
    let ipad = first_launch("ipad", &hub);
    let p = client::join_preview(&agent(), &ipad.store, &ipad.secrets).unwrap();
    assert_eq!(p.hub_nodes as usize, mac.count());
    assert_eq!(p.hub_templates as usize, template_shape(&mac).len());
    assert_eq!(p.local_nodes, ipad.count());
    assert_eq!(p.local_templates, ipad.with(|s| s.templates().len()));
    assert_eq!(ipad.phase(), SyncPhase::Unconfigured, "a preview configures nothing");
}

// MARK: - The conflicts list (Phase 5.1, D8), through the real hub

/// The losing device's entry: both edit offline, the NEWER edit reaches the hub first, and
/// the Mac's older edit — replaced by its next pull — is kept on the Mac.
#[test]
fn a_text_edit_that_loses_is_kept_on_the_device_that_lost() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let x = typed(&mac, "shared");
    mac.sync();
    studio.sync();
    tick();
    mac.with(|s| s.set_text(x, "mac's version".into(), None, None, None).unwrap());
    tick();
    studio.with(|s| s.set_text(x, "studio's version".into(), None, None, None).unwrap());
    studio.sync();
    mac.sync();
    studio.sync();
    for dev in [&mac, &studio] {
        assert_eq!(dev.text(x).as_deref(), Some("studio's version"), "{} converged", dev.name);
    }
    assert_eq!(kept(&mac), vec![("replaced".into(), "mac's version".into())]);
    let c = mac.with(|s| s.conflicts().unwrap().remove(0));
    assert_eq!(c.won_text.as_deref(), Some("studio's version"));
    assert!(kept(&studio).is_empty());
    assert_eq!(mac.with(|s| s.pending_count()), 0, "the stale image went, lost, and cleared");
    assert_eq!(conflicts_14d(&hub), 1, "the hub counted the Mac's losing push");
}

/// The push-answer race: the Mac's pull saw nothing of X, then — between its pull and its
/// push — the studio's NEWER edit of X reached the hub. The Mac's push loses, and the
/// winner comes back as the `current` of the very row the answer clears: still kept.
#[test]
fn the_push_answer_race_keeps_the_text() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let x = typed(&mac, "shared");
    mac.sync();
    studio.sync();
    tick();
    mac.with(|s| s.set_text(x, "mac's version".into(), None, None, None).unwrap());
    // Something unrelated, so the Mac's pull has a page — and so a delta to hand on.
    typed(&studio, "unrelated");
    studio.sync();
    let mut raced = false;
    mac.sync_observed(&mut |_| {
        if !raced {
            raced = true;
            tick();
            studio.with(|s| s.set_text(x, "studio's version".into(), None, None, None).unwrap());
            studio.sync();
        }
    });
    assert!(raced, "the pull handed on a page");
    assert_eq!(mac.text(x).as_deref(), Some("studio's version"));
    assert_eq!(kept(&mac), vec![("replaced".into(), "mac's version".into())]);
    studio.sync();
    assert!(kept(&studio).is_empty());
    assert_eq!(conflicts_14d(&hub), 1);
}

/// attack-data M2, the MIRROR of that race: the studio's OLDER edit reaches the hub between
/// the Mac's pull and its push. The Mac's newer edit is then accepted and its row cleared —
/// and the older edit arrives only on the Mac's NEXT pull. Kept on the Mac.
#[test]
fn the_mirror_race_keeps_the_older_text_on_the_device_that_won() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let ipad = Device::new("ipad", &hub);
    let x = typed(&mac, "shared");
    mac.sync();
    studio.sync();
    tick();
    studio.with(|s| s.set_text(x, "studio's version, older".into(), None, None, None).unwrap());
    tick();
    mac.with(|s| s.set_text(x, "mac's version, newer".into(), None, None, None).unwrap());
    typed(&ipad, "unrelated");
    ipad.sync();
    let mut raced = false;
    mac.sync_observed(&mut |_| {
        if !raced {
            raced = true;
            studio.sync(); // the older edit lands now, after the Mac's pull
        }
    });
    assert!(raced);
    assert_eq!(mac.with(|s| s.pending_count()), 0, "the Mac's edit was accepted, its row cleared");
    mac.sync();
    studio.sync();
    for dev in [&mac, &studio] {
        assert_eq!(dev.text(x).as_deref(), Some("mac's version, newer"), "{} converged", dev.name);
    }
    assert_eq!(kept(&mac), vec![("overwritten".into(), "studio's version, older".into())]);
    assert!(kept(&studio).is_empty(), "the studio's accepted edit was simply replaced");
    assert_eq!(conflicts_14d(&hub), 0, "both pushes were newer than what the hub held");
}

/// attack-data M1 through the real hub: the studio completed X; the Mac's first draft
/// is merged with that completion (a partial, filed under "server" so it comes back on
/// the Mac's own next pull) and the Mac types on. That echo is the Mac's own draft — not
/// another device's edit.
#[test]
fn typing_on_after_a_partial_merge_keeps_nothing() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let x = typed(&mac, "shared");
    mac.sync();
    studio.sync();
    tick();
    studio.with(|s| s.toggle_completed(x).unwrap());
    studio.sync();
    tick();
    mac.with(|s| s.set_text(x, "draft 1".into(), None, None, None).unwrap());
    mac.sync(); // pulls the completion, pushes draft 1: a partial merge
    tick();
    mac.with(|s| s.set_text(x, "draft 2".into(), None, None, None).unwrap());
    mac.sync(); // pulls the server-filed echo of draft 1, pushes draft 2
    studio.sync();
    for dev in [&mac, &studio] {
        let n = dev.node(x).unwrap();
        assert_eq!((n.text.as_str(), n.is_completed), ("draft 2", true), "{} converged", dev.name);
    }
    assert!(kept(&mac).is_empty(), "draft 1 is the Mac's own: {:?}", kept(&mac));
    assert!(kept(&studio).is_empty());
    assert_eq!(conflicts_14d(&hub), 0);
}

/// Not a conflict: one device completes a node while the other retypes it. Both edits
/// stand, and neither device keeps anything.
#[test]
fn a_completion_against_a_retype_keeps_nothing() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let x = typed(&mac, "second line");
    mac.sync();
    studio.sync();
    mac.sync(); // the Mac pulls past its own push: the steady state, nothing pending
    tick();
    mac.with(|s| s.toggle_completed(x).unwrap());
    studio.with(|s| s.set_text(x, "retyped on the studio".into(), None, None, None).unwrap());
    studio.sync();
    mac.sync();
    studio.sync();
    for dev in [&mac, &studio] {
        let n = dev.node(x).unwrap();
        assert_eq!((n.text.as_str(), n.is_completed), ("retyped on the studio", true), "{}", dev.name);
        assert!(kept(dev).is_empty(), "{} keeps nothing", dev.name);
    }
    assert_eq!(conflicts_14d(&hub), 0, "a whole image's untouched group is not a lost edit");
}

/// A remote delete of a node being edited here: its text is kept — and so is a pending
/// edit of a CHILD, which the hub's cascade tombstone kills.
#[test]
fn a_remote_delete_of_a_node_being_edited_keeps_the_text() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let x = typed(&mac, "parent");
    let y = mac.with(|s| {
        let (_, out) = s.append_child(x, promptflow_core::NodeKind::BulletPoint).unwrap();
        let y = out.new_node.unwrap();
        s.set_text(y, "child".into(), None, None, None).unwrap();
        y
    });
    mac.sync();
    studio.sync();
    tick();
    mac.with(|s| {
        s.set_text(x, "parent, edited".into(), None, None, None).unwrap();
        s.set_text(y, "child, edited".into(), None, None, None).unwrap();
    });
    tick();
    studio.with(|s| s.delete(x).unwrap());
    studio.sync();
    mac.sync();
    studio.sync();
    assert_eq!((mac.count(), studio.count()), (0, 0), "the delete won on both");
    let mut k = kept(&mac);
    k.sort();
    assert_eq!(
        k,
        vec![("deleted".into(), "child, edited".into()), ("deleted".into(), "parent, edited".into())]
    );
    assert!(kept(&studio).is_empty());
    assert_eq!(conflicts_14d(&hub), 1, "the Mac's edits lost to the tombstones: one push");
}

/// The template twin of the losing device's entry: the newer save reaches the hub first;
/// the Mac's older save is kept on the Mac (its name, and its body as the note).
#[test]
fn a_template_save_that_loses_is_kept() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    let id = mac.with(|s| match s.save_template(None, "Plan", "shared body", None).unwrap() {
        promptflow_tauri_lib::templates::SaveOutcome::Saved { template } => template.id,
        other => panic!("{other:?}"),
    });
    mac.sync();
    studio.sync();
    tick();
    mac.with(|s| s.save_template(Some(&id), "Plan", "mac's body", None).unwrap());
    tick();
    studio.with(|s| s.save_template(Some(&id), "Plan", "studio's body", None).unwrap());
    studio.sync();
    mac.sync();
    studio.sync();
    for dev in [&mac, &studio] {
        assert_eq!(dev.with(|s| s.template(&id).unwrap().unwrap().body), "studio's body", "{}", dev.name);
    }
    let c = mac.with(|s| s.conflicts().unwrap());
    assert_eq!(c.len(), 1);
    assert_eq!((c[0].record.as_str(), c[0].cause.as_str(), c[0].lost_text.as_str(), c[0].lost_note.as_str()), ("template", "replaced", "Plan", "mac's body"));
    assert!(kept(&studio).is_empty());
    assert_eq!(conflicts_14d(&hub), 1);
}

// MARK: - The background flush (Phase 5.2), driving the real cycle

/// A flush of `dev` with `budget` left — `pacer::flush_loop` over the real `run_cycle`, every
/// request of every round bounded by the deadline itself (`Net::until`), as the loop's
/// `Background` step does (minus the AppHandle). What it maps differs from the loop's
/// `flush_round`, which reads the app's `Ran`: here a cycle that ran is `Ok(come_back_now)`
/// and EVERY `CycleError` is an `Err` — where `flush_round` goes round again on an abandoned
/// cycle or a stale hold, and stops quietly on a store switched off or stopped. None of the
/// flushes below reaches those cases. Returns how it ended and how many rounds it ran.
fn flush(dev: &Device, budget: Duration) -> (promptflow_tauri_lib::pacer::Flushed, usize) {
    use std::time::Instant;
    let rounds = std::cell::Cell::new(0);
    let deadline = Instant::now() + budget;
    let agent = client::agent();
    let r = promptflow_tauri_lib::pacer::flush_loop(
        deadline,
        Instant::now,
        || dev.with(|s| s.may_push().is_some() && s.pending_count() > 0),
        |_left| {
            rounds.set(rounds.get() + 1);
            run_cycle(client::Net::until(&agent, deadline), &dev.store, &dev.secrets, false)
                .map(|c| c.come_back_now)
                .map_err(|(e, _)| format!("{e:?}"))
        },
    );
    (r, rounds.get())
}

/// More than one push batch (500) drains in ONE flush: the cycle says "come back now"
/// after a full batch, and the flush goes round again while time is left.
#[test]
fn a_flush_drains_more_than_one_batch() {
    use promptflow_tauri_lib::pacer::Flushed;
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let recs: Vec<promptflow_core::NodeRec> = (0..501)
        .map(|i| {
            promptflow_core::NodeRec::new(
                format!("node {i}"),
                promptflow_core::NodeKind::BulletPoint,
                None,
                i * 1024,
            )
        })
        .collect();
    mac.with(|s| s.insert_tree(recs).unwrap());
    assert_eq!(mac.with(|s| s.pending_count()), 501);
    let (r, rounds) = flush(&mac, Duration::from_secs(30));
    assert_eq!(r, Flushed::Sent);
    assert!(rounds >= 2, "two batches, one flush ({rounds} rounds)");
    assert_eq!(mac.with(|s| s.pending_count()), 0);
    assert_eq!(hub.health().live_nodes, 501);
}

/// Too little time left to start a cycle: nothing is sent, and the queue is intact.
#[test]
fn a_flush_past_its_deadline_sends_nothing() {
    use promptflow_tauri_lib::pacer::Flushed;
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    typed(&mac, "owed");
    let (r, rounds) = flush(&mac, Duration::from_secs(1));
    assert_eq!((r, rounds), (Flushed::OutOfTime, 0));
    assert_eq!(mac.with(|s| s.pending_count()), 1, "still owed");
    assert_eq!(hub.health().live_nodes, 0);
}

/// A device waiting for its first pull after a Join may not push — so it has nothing to
/// flush, whatever it typed since the wipe.
#[test]
fn a_join_pending_store_flushes_nothing() {
    use promptflow_tauri_lib::pacer::Flushed;
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    typed(&mac, "the outline");
    mac.sync();
    let ipad = Device::fresh("ipad", &hub.url);
    ipad.join().unwrap();
    assert_eq!(ipad.phase(), SyncPhase::JoinPending);
    typed(&ipad, "typed while joining");
    assert_eq!(ipad.with(|s| s.pending_count()), 1);
    let (r, rounds) = flush(&ipad, Duration::from_secs(30));
    assert_eq!((r, rounds), (Flushed::Idle, 0));
    assert_eq!(ipad.with(|s| s.pending_count()), 1, "held until the bootstrap lands");
}

/// A hub that accepts the connection and never answers (a dead pooled connection looks
/// the same): the flush fails WITHIN its budget, because every request is given only the
/// time left before the deadline — not the loop's ordinary 60 s.
#[test]
fn a_flush_to_an_unreachable_hub_fails_within_its_budget() {
    use promptflow_tauri_lib::pacer::Flushed;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        let mut held = Vec::new();
        for stream in listener.incoming() {
            match stream {
                Ok(s) => held.push(s), // accept, read nothing, answer nothing
                Err(_) => return,
            }
        }
    });
    let mac = Device::fresh("mac", &url);
    mac.with(|s| {
        s.set_setting(MODE_KEY, "seed").unwrap();
        s.set_setting(SEEDED_KEY, "1").unwrap();
        s.set_setting(HUB_ID_KEY, "a-hub-that-never-answers").unwrap();
        s.set_sync_enabled(true).unwrap();
    });
    typed(&mac, "owed");
    let started = std::time::Instant::now();
    let (r, rounds) = flush(&mac, Duration::from_secs(4));
    let took = started.elapsed();
    assert!(matches!(r, Flushed::Failed(_)), "{r:?}");
    assert_eq!(rounds, 1);
    assert!(took < Duration::from_secs(7), "failed within the budget, not the 60 s default: {took:?}");
    assert_eq!(mac.with(|s| s.pending_count()), 1, "nothing was lost");
}

/// A hub that answers the pull SLOWLY and then black-holes the push: the whole flush still
/// ends within its budget. ureq's `timeout_global` restarts with every request, so when a
/// round's agent was capped to the time left at the START of the round, the push got that
/// whole budget again after the slow pull, and the round ran to pull + budget. Each request
/// now gets only what is left of the deadline.
#[test]
fn a_slow_pull_and_a_black_holed_push_still_end_within_the_budget() {
    use promptflow_tauri_lib::pacer::Flushed;
    use std::time::Instant;
    const HUB: &str = "a-slow-hub";
    const PULL_TAKES: Duration = Duration::from_millis(2500);
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let pushes = Arc::new(Mutex::new(0usize));
    let seen_pushes = pushes.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let pushes = seen_pushes.clone();
            std::thread::spawn(move || {
                // Requests on this connection, one at a time (ureq may reuse it).
                loop {
                    let mut head = Vec::new();
                    let mut byte = [0u8; 1];
                    while !head.ends_with(b"\r\n\r\n") {
                        match stream.read(&mut byte) {
                            Ok(1) => head.push(byte[0]),
                            _ => return,
                        }
                    }
                    let head = String::from_utf8_lossy(&head).to_string();
                    if head.starts_with("GET /v1/changes") {
                        std::thread::sleep(PULL_TAKES);
                        let body = format!(
                            "{{\"protocolVersion\":1,\"ops\":[],\"latestSeq\":0,\"hubId\":\"{HUB}\",\"restoreGen\":0}}"
                        );
                        let reply = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        if stream.write_all(reply.as_bytes()).is_err() {
                            return;
                        }
                    } else {
                        // The push (or anything else): taken in, never answered.
                        *pushes.lock().unwrap() += 1;
                        std::thread::sleep(Duration::from_secs(120));
                        return;
                    }
                }
            });
        }
    });
    let mac = Device::fresh("mac", &url);
    mac.with(|s| {
        s.set_setting(MODE_KEY, "seed").unwrap();
        s.set_setting(SEEDED_KEY, "1").unwrap();
        s.set_setting(HUB_ID_KEY, HUB).unwrap();
        s.set_sync_enabled(true).unwrap();
    });
    typed(&mac, "owed");
    let budget = Duration::from_secs(6);
    let started = Instant::now();
    let (r, rounds) = flush(&mac, budget);
    let took = started.elapsed();
    assert!(matches!(&r, Flushed::Failed(e) if e.contains("in time")), "the push timed out: {r:?}");
    assert_eq!(rounds, 1);
    assert_eq!(*pushes.lock().unwrap(), 1, "the slow pull was answered, and the push was sent");
    assert!(took >= PULL_TAKES, "{took:?}");
    assert!(
        took < budget + Duration::from_millis(750),
        "the flush ran past its deadline: {took:?} for a {budget:?} budget (the push was given a budget of its own)"
    );
    assert_eq!(mac.with(|s| s.pending_count()), 1, "nothing was lost");
}

/// The hub's status surface (Phase 5.3) answers WITHOUT a token on its own listener, while
/// the sync listener still refuses everything that has none — and it answers again after a
/// restart (the harness retries while it rebinds). What the devices report there is the
/// client's half, tested with it.
#[test]
fn the_status_surface_answers_tokenless_and_the_sync_port_does_not() {
    let mut hub = HubProcess::start();
    let h = hub.status_health();
    assert_eq!(h["service"], "ok");
    assert_eq!(h["database"], "ok", "{h}");
    assert_eq!(h["field_set"], promptflow_core::wire::FIELD_SET);
    let s = hub.stats();
    assert_eq!(s["service"], "promptflow-sync");
    assert_eq!(s["days"].as_array().unwrap().len(), 14);
    let refused = agent().get(&format!("{}/v1/health", hub.url)).call();
    assert!(
        matches!(refused, Err(ureq::Error::StatusCode(401))),
        "the sync listener still needs its token: {refused:?}"
    );
    hub.reset();
    assert_eq!(hub.status_health()["service"], "ok", "the status surface is back after a restart");
}

// MARK: - Devices report themselves (Phase 5.3, the client half)

fn device_row(stats: &serde_json::Value, id: &str) -> Option<serde_json::Value> {
    stats["devices"].as_array().unwrap().iter().find(|d| d["id"] == id).cloned()
}

fn id_of(dev: &Device) -> String {
    dev.with(|s| s.device_id().unwrap())
}

/// Every changes, snapshot and push request carries the device's report: the status
/// surface lists each device under its label, model, app version and field set, with its
/// queue, its last push and pull, and how far behind it is.
#[test]
fn each_device_reports_itself_on_the_status_surface() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let studio = Device::new("studio", &hub);
    typed(&mac, "something to push");
    mac.sync();
    // Straight after the push, before any pull: the push's own report says the queue as it
    // stands once the hub took it — not the count the pull saw before it.
    let d = device_row(&hub.stats(), &id_of(&mac)).unwrap();
    assert_eq!(d["queued"], 0, "the push reported what it left, not what it found: {d}");
    studio.sync();
    mac.sync();
    let stats = hub.stats();
    assert_eq!(stats["devices"].as_array().unwrap().len(), 2, "{stats}");
    for dev in [&mac, &studio] {
        let d = device_row(&stats, &id_of(dev)).unwrap_or_else(|| panic!("{} not listed: {stats}", dev.name));
        assert_eq!(d["label"], dev.name);
        assert_eq!(d["app_version"], client::APP_VERSION);
        assert_eq!(d["field_set"], promptflow_core::wire::FIELD_SET);
        assert_eq!(d["model"], client::model(), "the hardware identifier");
        assert_eq!(d["queued"], 0, "{}: a drained queue reads 0", dev.name);
        assert_eq!(d["held_deletes"], 0);
        assert_eq!(d["behind"], 0, "{}: pulled up to date", dev.name);
        assert!(d["last_pull_at"].is_string());
    }
    assert!(device_row(&stats, &id_of(&mac)).unwrap()["last_push_at"].is_string());
    assert!(stats["totals"]["syncs_today"].as_i64().unwrap() >= 1);
    assert!(stats["last_sync_at"].is_string());
    assert_eq!(hub.status_health()["apps"], "ok");
}

/// A Join's first request is the snapshot: it names the device and its report, so a
/// joining device shows on the status surface before it has pulled a page or pushed
/// anything — and `behind` reads 0 once it has the snapshot.
#[test]
fn a_joining_device_is_visible_from_its_snapshot_alone() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    typed(&mac, "the outline");
    mac.sync();
    let ipad = Device::fresh("ipad", &hub.url);
    ipad.join().unwrap();
    let c = ipad.sync_report();
    assert!(c.bootstrapped, "the bootstrap alone");
    let d = device_row(&hub.stats(), &id_of(&ipad)).expect("the joining device is listed");
    assert_eq!(d["label"], "ipad");
    assert!(d["last_pull_at"].is_string());
    assert!(d["last_push_at"].is_null(), "it has pushed nothing");
    assert_eq!(d["behind"], 0);
}

/// 55 deletes, over the hub's threshold of 50 for a 60-node outline.
fn held_studio(hub: &HubProcess) -> (Device, Device) {
    let mac = Device::new("mac", hub);
    let studio = Device::new("studio", hub);
    let recs: Vec<promptflow_core::NodeRec> = (0..60)
        .map(|i| promptflow_core::NodeRec::new(format!("n{i}"), promptflow_core::NodeKind::BulletPoint, None, i * 1024))
        .collect();
    mac.with(|s| s.insert_tree(recs).unwrap());
    mac.sync();
    studio.sync();
    tick();
    let roots = studio.with(|s| s.roots());
    for id in roots.iter().take(55) {
        studio.with(|s| s.delete(*id).unwrap());
    }
    assert!(matches!(studio.try_sync(), Err(CycleError::MassDelete(_))));
    (mac, studio)
}

/// A refused (428) push: the status surface shows the deletes the hub is holding for that
/// device and the queue its pull reported; the confirmed push clears both.
#[test]
fn a_held_push_shows_held_deletes_and_keeps_queued() {
    let hub = HubProcess::start();
    let (_mac, studio) = held_studio(&hub);
    let d = device_row(&hub.stats(), &id_of(&studio)).unwrap();
    assert_eq!(d["held_deletes"], 55, "{d}");
    assert_eq!(d["queued"], 55, "the pull's report stands: a 428 records none");
    studio.sync_confirming_deletes();
    let d = device_row(&hub.stats(), &id_of(&studio)).unwrap();
    assert_eq!((d["held_deletes"].as_i64(), d["queued"].as_i64()), (Some(0), Some(0)));
}

/// attack-contract M2: a device held by a 428 that LEAVES sync and joins again re-mints
/// its id. Its first request under the new id names the old one (`replaces`), and the hub
/// retires that row — no "55 deletes held" left under an id that will never speak again.
#[test]
fn a_device_that_leaves_and_joins_again_retires_its_old_row() {
    let hub = HubProcess::start();
    let (mac, studio) = held_studio(&hub);
    let old = id_of(&studio);
    studio.leave();
    studio.join().unwrap();
    let new = id_of(&studio);
    assert_ne!(old, new, "the Join re-minted the id");
    assert_eq!(studio.with(|s| s.retired_device_ids()), vec![old.clone()], "waiting to be told");
    studio.sync(); // the bootstrap: a snapshot request naming `replaces`
    let stats = hub.stats();
    assert!(device_row(&stats, &old).is_none(), "the old row is retired: {stats}");
    assert_eq!(device_row(&stats, &new).unwrap()["held_deletes"], 0);
    assert_eq!(stats["devices"].as_array().unwrap().len(), 2, "mac and the new studio");
    assert!(studio.with(|s| s.retired_device_ids()).is_empty(), "told once, then forgotten");
    assert_eq!(studio.count(), mac.count(), "and the join adopted the hub's outline");
}

/// The Seed and Join PREFLIGHTS ask `/v1/health` under an id about to be re-minted: they
/// carry no report, so no row is ever made for an id that never syncs.
#[test]
fn the_preflights_report_nothing() {
    let fake = FakeHub::serving(serde_json::json!({
        "protocolVersion": 1, "latestSeq": 0, "liveNodes": 0, "tombstones": 0,
        "liveTemplates": 0, "templateTombstones": 0, "fieldSet": promptflow_core::wire::FIELD_SET,
        "hubId": "fake-hub", "uptime": 1, "perDevice": []
    }));
    let mac = Device::fresh("mac", &fake.url);
    mac.seed().unwrap();
    let ipad = Device::fresh("ipad", &fake.url);
    assert!(client::join_preview(&agent(), &ipad.store, &ipad.secrets).is_err(), "nothing to join");
    let lines = fake.requests.lock().unwrap().clone();
    assert!(lines.len() >= 2, "{lines:?}");
    for l in &lines {
        assert!(l.starts_with("GET /v1/health HTTP"), "a preflight carried a query: {l}");
    }
}

/// The status surface never serves outline text, template names or bodies, or the bearer
/// — through the real binary, with distinctive canaries everywhere a device writes text.
#[test]
fn the_status_surface_serves_no_outline_text_through_the_real_binary() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let a = typed(&mac, "PFCANARY-node-text");
    mac.with(|s| {
        s.set_note(a, "PFCANARY-node-note".into()).unwrap();
        s.save_template(None, "PFCANARY-template-name", "PFCANARY-template-body", None).unwrap();
    });
    mac.sync();
    let bodies = format!("{} {}", hub.status_health(), hub.stats());
    assert!(hub.stats()["database"]["live_nodes"].as_i64().unwrap() >= 1, "the data is there");
    assert!(!bodies.contains("PFCANARY"), "outline text on the status surface: {bodies}");
    assert!(!bodies.contains(BEARER), "the bearer on the status surface");
}

// MARK: - Pairing (Phase 8.2): the Mac's code, pasted on a blank device

/// What a pairing's keychain saw: whether it held a bearer, and every store asked of it.
/// The real keychain is never reached from this file (`sync_e2e_never_names_the_keychain`).
struct FakeKeys {
    holds_bearer: bool,
    stored: std::cell::RefCell<Vec<Secrets>>,
}

impl FakeKeys {
    fn new(holds_bearer: bool) -> FakeKeys {
        FakeKeys { holds_bearer, stored: std::cell::RefCell::new(Vec::new()) }
    }
}

impl Device {
    /// A NEVER-configured store with no server set — a first launch on the iPad, before the
    /// paste. No device id is minted: pairing must not need one.
    fn blank(name: &'static str) -> Device {
        let dir = tempdir::TempDir::new("pf-store").unwrap();
        let store = Store::open(&dir.path().join("promptflow.sqlite")).unwrap();
        let dev = Device {
            name,
            store: Mutex::new(store),
            secrets: Secrets { bearer: BEARER.into(), access_client_secret: String::new() },
            dir,
        };
        dev.with(|s| {
            s.set_setting(client::LABEL_KEY, name).unwrap();
            s.seed_templates().unwrap();
        });
        dev
    }

    /// Paste `code` on this device, its keychain the `keys` given.
    fn paste(&self, code: &str, confirmed: bool, keys: &FakeKeys) -> Result<client::PairOutcome, String> {
        let phase = self.phase();
        let has = keys.holds_bearer;
        let mut store = |s: &Secrets| -> Result<(), String> {
            keys.stored.borrow_mut().push(s.clone());
            Ok(())
        };
        client::pair_with(
            &agent(),
            &self.store,
            code,
            phase,
            confirmed,
            &self.backup_dir(),
            false,
            client::PairKeys { has_bearer: &move || Ok(has), store: &mut store },
        )
    }

    fn device_id_setting(&self) -> Option<String> {
        self.with(|s| s.get_setting(client::DEVICE_KEY))
    }

    fn settings_dump(&self) -> Vec<(String, Option<String>)> {
        let keys = [
            client::DEVICE_KEY, client::URL_KEY, client::CLIENT_ID_KEY, MODE_KEY, client::ENABLED_KEY,
            HUB_ID_KEY, CURSOR_KEY, SEEDED_KEY, client::BOOTSTRAPPED_KEY, client::EPOCH_KEY,
        ];
        self.with(|s| keys.iter().map(|k| (k.to_string(), s.get_setting(k))).collect())
    }

    fn texts(&self) -> std::collections::BTreeSet<String> {
        self.with(|s| s.snapshot().nodes.into_iter().map(|n| n.text).collect())
    }
}

/// The seeding Mac's code, as "Copy pairing code" makes it (the pasteboard aside).
fn code_of(mac: &Device) -> String {
    client::pairing_code_for(&agent(), &mac.store, &mac.secrets, promptflow_core::now_ms())
        .expect("the Mac issues a code")
        .code
}

/// A Mac that has seeded `hub` with a few nodes, switched on.
fn mac_with_nodes(hub: &HubProcess, texts: &[&str]) -> Device {
    let mac = Device::new("mac", hub);
    for t in texts {
        typed(&mac, t);
        tick();
    }
    mac.sync_until_sent();
    mac
}

/// The same code with one field changed — what a damaged or stale copy looks like.
fn recoded(code: &str, f: impl FnOnce(&mut promptflow_tauri_lib::pairing::Payload)) -> String {
    let mut p = promptflow_tauri_lib::pairing::decode(code).unwrap();
    f(&mut p);
    promptflow_tauri_lib::pairing::encode(&p)
}

/// After a RESET, a hub that is not empty — seeded by another Mac — so a stale code or pin
/// meets a JOINABLE hub with a different identity, the case D8.6 exists for (an empty hub
/// would be refused for being empty whether or not the pin was checked — attack-verify M4).
fn reset_and_reseed(hub: &mut HubProcess) -> Device {
    hub.reset();
    mac_with_nodes(hub, &["the other world"])
}

/// E8.1 — the whole happy path: the Mac's code pairs a blank store, which joins.
#[test]
fn a_pairing_code_from_the_seeder_pairs_a_blank_store_and_it_joins() {
    let hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha", "beta", "gamma"]);
    let ipad = Device::blank("ipad");
    let keys = FakeKeys::new(false);
    let out = ipad.paste(&code_of(&mac), false, &keys).unwrap();
    assert!(matches!(out, client::PairOutcome::Paired { hub_nodes: 3, backup: Some(_), .. }), "{out:?}");
    assert_eq!(*keys.stored.borrow(), vec![mac.secrets.clone()], "the Mac's own secrets, stored once");
    assert_eq!(ipad.phase(), SyncPhase::JoinPending);
    ipad.sync_until_sent();
    assert_eq!(ipad.phase(), SyncPhase::Joined);
    assert_eq!(ipad.texts(), mac.texts());
    let labels: Vec<String> = hub.stats()["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["label"].as_str().unwrap_or("").to_string())
        .collect();
    assert!(labels.contains(&"ipad".to_string()), "{labels:?}");
}

/// E8.2 — a code whose bearer the hub does not know is refused with the code's own words,
/// and NOTHING changes: not a byte of the store, no keychain write, no backup, no hub row.
#[test]
fn a_wrong_bearer_code_is_refused_and_changes_nothing() {
    let hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha"]);
    let ipad = Device::blank("ipad");
    let devices = hub.stats()["devices"].as_array().unwrap().len();
    let (bytes, settings) = (ipad.file_bytes(), ipad.settings_dump());
    let keys = FakeKeys::new(false);
    let bad = recoded(&code_of(&mac), |p| p.b = "not-the-bearer".into());
    let err = ipad.paste(&bad, false, &keys).unwrap_err();
    assert_eq!(err, client::CODE_CREDENTIALS_REFUSED);
    assert_eq!(ipad.file_bytes(), bytes, "not one byte of the store moved");
    assert_eq!(ipad.settings_dump(), settings);
    assert_eq!(ipad.device_id_setting(), None, "no device id minted for an attempt");
    assert!(keys.stored.borrow().is_empty(), "the keychain was never written");
    assert!(!ipad.backup_dir().exists(), "no backup");
    assert_eq!(hub.stats()["devices"].as_array().unwrap().len(), devices, "health leaves no hub row");
    assert_eq!(ipad.phase(), SyncPhase::Unconfigured);
}

/// E8.3 — a code copied before the hub was RESET (and seeded again) names the old hub: the
/// paste is refused in exactly those words, and nothing changes.
#[test]
fn a_code_for_a_reset_hub_is_refused_and_changes_nothing() {
    let mut hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha"]);
    let code = code_of(&mac);
    let _other = reset_and_reseed(&mut hub);
    let ipad = Device::blank("ipad");
    let bytes = ipad.file_bytes();
    let keys = FakeKeys::new(false);
    assert_eq!(ipad.paste(&code, false, &keys).unwrap_err(), client::HUB_RESET_SINCE_CODE);
    assert_eq!(ipad.file_bytes(), bytes);
    assert!(keys.stored.borrow().is_empty() && !ipad.backup_dir().exists());
    assert_eq!(ipad.phase(), SyncPhase::Unconfigured);
}

/// E8.4 — the pin itself: a Join pinned to the OLD hub refuses the new one BEFORE any
/// backup or wipe, while the same Join unpinned would go ahead.
#[test]
fn a_join_pinned_to_one_hub_refuses_another_before_any_backup() {
    let mut hub = HubProcess::start();
    let _mac = mac_with_nodes(&hub, &["alpha"]);
    let old = hub.health().hub_id.unwrap();
    let _other = reset_and_reseed(&mut hub);
    let dev = Device::fresh("ipad", &hub.url);
    typed(&dev, "mine");
    let bytes = dev.file_bytes();
    let err = client::configure_join_pinned(&agent(), &dev.store, &dev.secrets, SyncPhase::Unconfigured, &dev.backup_dir(), Some(&old))
        .unwrap_err();
    assert_eq!(err, client::HUB_RESET_SINCE_CODE);
    assert!(!dev.backup_dir().exists(), "refused before the backup");
    assert_eq!(dev.file_bytes(), bytes);
    assert_eq!(dev.phase(), SyncPhase::Unconfigured);
    // …and with no pin the very same Join would have proceeded.
    client::configure_join_pinned(&agent(), &dev.store, &dev.secrets, SyncPhase::Unconfigured, &dev.backup_dir(), None).unwrap();
    assert_eq!(dev.phase(), SyncPhase::JoinPending);
}

/// E8.5 — the same hub's code on a joined device refreshes its credentials and nothing
/// else: the device id, the cursor, the queue and the kept conflicts all stay, and the
/// queued edit still goes up.
#[test]
fn a_same_hub_code_refreshes_credentials_without_a_rejoin() {
    let hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha"]);
    let code = code_of(&mac);
    let ipad = Device::blank("ipad");
    ipad.paste(&code, false, &FakeKeys::new(false)).unwrap();
    ipad.sync_until_sent();
    let id = typed(&ipad, "typed on the iPad, not yet sent");
    let before = (
        ipad.device_id_setting(),
        ipad.with(|s| s.sync_cursor()),
        ipad.with(|s| s.pending_count()),
        ipad.with(|s| s.conflict_count()),
        ipad.count(),
    );
    assert!(before.2 > 0, "an edit is queued");
    let keys = FakeKeys::new(true);
    let out = ipad.paste(&code, false, &keys).unwrap();
    assert!(matches!(out, client::PairOutcome::Refreshed { reminted: false }), "{out:?}");
    assert_eq!(keys.stored.borrow().len(), 1, "the keychain refreshed once");
    assert_eq!(
        (
            ipad.device_id_setting(),
            ipad.with(|s| s.sync_cursor()),
            ipad.with(|s| s.pending_count()),
            ipad.with(|s| s.conflict_count()),
            ipad.count(),
        ),
        before
    );
    assert_eq!(ipad.phase(), SyncPhase::Joined);
    ipad.sync_until_sent();
    mac.sync();
    assert_eq!(mac.text(id).as_deref(), Some("typed on the iPad, not yet sent"));
}

/// E8.5b (attack-security M1) — a device RESTORED from another one's backup carries its
/// store and so its device id, but not its ThisDeviceOnly bearer. Pasting a code there is a
/// refresh WITH a fresh device id: otherwise the hub, which never sends a device its own
/// id's ops, would keep each of the two from ever seeing the other's edits.
#[test]
fn a_restored_device_without_its_bearer_gets_a_new_id_and_both_sync() {
    let hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha"]);
    let code = code_of(&mac);
    let ipad = Device::blank("ipad");
    ipad.paste(&code, false, &FakeKeys::new(false)).unwrap();
    ipad.sync_until_sent();
    // The restore: the same store, byte for byte, on another device.
    let restored_dir = tempdir::TempDir::new("pf-store").unwrap();
    ipad.with(|_| {
        for f in ["promptflow.sqlite", "promptflow.sqlite-wal"] {
            let from = ipad.dir.path().join(f);
            if from.exists() {
                std::fs::copy(&from, restored_dir.path().join(f)).unwrap();
            }
        }
    });
    let restored = Device {
        name: "restored",
        store: Mutex::new(Store::open(&restored_dir.path().join("promptflow.sqlite")).unwrap()),
        secrets: Secrets { bearer: BEARER.into(), access_client_secret: String::new() },
        dir: restored_dir,
    };
    assert_eq!(restored.device_id_setting(), ipad.device_id_setting(), "the restore carried the id");
    let out = restored.paste(&code, false, &FakeKeys::new(false)).unwrap();
    assert!(matches!(out, client::PairOutcome::Refreshed { reminted: true }), "{out:?}");
    assert_ne!(restored.device_id_setting(), ipad.device_id_setting(), "a device id of its own");
    // Edits flow both ways between the two.
    let a = typed(&ipad, "from the original");
    tick();
    let b = typed(&restored, "from the restored copy");
    ipad.sync_until_sent();
    restored.sync_until_sent();
    ipad.sync();
    assert_eq!(restored.text(a).as_deref(), Some("from the original"));
    assert_eq!(ipad.text(b).as_deref(), Some("from the restored copy"));
}

/// E8.5c (attack-security m5, the review's race) — a Leave that lands while a refresh's
/// health request is in flight. The Leave deletes the keychain items once it has left; the
/// refresh must then write NOTHING back — not the keychain, not the server line, not a
/// device id — and say the configuration moved. (The fake keychain's bearer read is the
/// seam: pair_with makes it after the health request and before it writes anything.)
#[test]
fn a_leave_during_a_refresh_leaves_no_credentials_behind() {
    let hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha"]);
    let code = code_of(&mac);
    let ipad = Device::blank("ipad");
    ipad.paste(&code, false, &FakeKeys::new(false)).unwrap();
    ipad.sync_until_sent();
    assert_eq!(ipad.phase(), SyncPhase::Joined);
    let after_leave = std::cell::RefCell::new(None);
    let leave_now = || -> Result<bool, String> {
        ipad.with(|s| s.configure_sync(SyncPhase::Joined, SyncTarget::Leave)).unwrap();
        *after_leave.borrow_mut() = Some((ipad.settings_dump(), ipad.file_bytes()));
        Ok(true)
    };
    let stored = std::cell::RefCell::new(Vec::<Secrets>::new());
    let mut store = |s: &Secrets| -> Result<(), String> {
        stored.borrow_mut().push(s.clone());
        Ok(())
    };
    let err = client::pair_with(
        &agent(),
        &ipad.store,
        &code,
        SyncPhase::Joined,
        false,
        &ipad.backup_dir(),
        false,
        client::PairKeys { has_bearer: &leave_now, store: &mut store },
    )
    .unwrap_err();
    assert_eq!(err, promptflow_tauri_lib::store::CHANGED_ELSEWHERE);
    assert!(stored.borrow().is_empty(), "no credentials written back onto a store that left");
    assert_eq!(ipad.phase(), SyncPhase::Unconfigured);
    let (settings, bytes) = after_leave.borrow_mut().take().expect("the Leave landed mid-pairing");
    assert_eq!(ipad.settings_dump(), settings, "nothing refreshed after the Leave");
    assert_eq!(ipad.file_bytes(), bytes);
}

/// E8.6 (and attack-security M5) — a store with an outline of its own is not replaced
/// without asking: the first paste only answers the counts and writes nothing; confirmed,
/// it backs up first — a whole-store document holding every node — then joins.
#[test]
fn a_non_trivial_store_asks_first_and_joins_only_when_confirmed() {
    let hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha", "beta"]);
    let code = code_of(&mac);
    let ipad = Device::blank("ipad");
    ipad.with(|s| {
        s.insert_tree(promptflow_tauri_lib::seed::demo_tree(3, 4, 5)).unwrap();
        s.clear_history();
    });
    let local = ipad.count();
    assert!(local > 50, "a real outline of its own: {local}");
    let bytes = ipad.file_bytes();
    let keys = FakeKeys::new(false);
    let out = ipad.paste(&code, false, &keys).unwrap();
    match out {
        client::PairOutcome::NeedsConfirm(p) => {
            assert_eq!((p.hub_nodes, p.local_nodes), (2, local));
        }
        other => panic!("asked nothing: {other:?}"),
    }
    assert_eq!(ipad.file_bytes(), bytes, "asking wrote nothing");
    assert!(keys.stored.borrow().is_empty() && !ipad.backup_dir().exists());
    let out = ipad.paste(&code, true, &keys).unwrap();
    let backup = match out {
        client::PairOutcome::Paired { backup: Some(b), .. } => b,
        other => panic!("not paired: {other:?}"),
    };
    let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&backup).unwrap()).unwrap();
    fn count(nodes: &serde_json::Value) -> usize {
        nodes.as_array().map_or(0, |a| a.iter().map(|n| 1 + count(&n["children"])).sum())
    }
    assert_eq!(doc["format"], "promptflow.outline", "a whole-store document");
    let in_backup = count(&doc["roots"]);
    assert_eq!(in_backup, local, "the backup holds every node the wipe removed");
    ipad.sync_until_sent();
    assert_eq!(ipad.phase(), SyncPhase::Joined);
    assert_eq!(ipad.texts(), mac.texts());
}

/// D8.17, one push at a time — a delete bigger than one push (a client sends at most 500
/// ops a request) is held on its FIRST push, and the hub, which weighs one request, names
/// only that push's kills; /stats shows the same. The device's own queue holds the whole
/// delete (`outbox_delete_count`, what its status's `blocked_deletes` carries), and that is
/// the number the popover and the Mac's Settings state (`holdText` takes the larger of the
/// two). Clearing 800 completed leaves on a 2,000-node hub, as the review put it.
#[test]
fn a_delete_bigger_than_one_push_is_held_on_its_first_push_and_the_queue_counts_all_of_it() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let ids: Vec<_> = mac.with(|s| {
        (0..2000)
            .map(|_| s.append_root(promptflow_core::NodeKind::BulletPoint).unwrap().1.new_node.unwrap())
            .collect()
    });
    mac.sync_until_sent();
    assert_eq!(hub.health().live_nodes, 2000);
    tick();
    mac.with(|s| {
        for id in &ids[..800] {
            s.delete(*id).unwrap();
        }
    });
    assert_eq!(mac.with(|s| s.outbox_delete_count()), 800, "the device's queue: the whole delete");
    match mac.try_sync() {
        Err(CycleError::MassDelete(h)) => {
            assert_eq!(h, client::Hold { kills: Some(500), threshold: Some(400) }, "the hub's count: one push")
        }
        other => panic!("not held: {:?}", other.map(|_| ())),
    }
    let held: Vec<i64> = hub.stats()["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["held_deletes"].as_i64().unwrap_or(0))
        .collect();
    assert!(held.contains(&500), "/stats shows the held push's share: {held:?}");
    mac.sync_confirming_deletes();
    mac.sync_until_sent();
    assert_eq!(hub.health().live_nodes, 1200, "one confirmation sent all 800");
}

/// E8.8 — the Mac refuses to hand out a code while switched off, and for a hub that is no
/// longer the one it seeded.
#[test]
fn the_issuer_refuses_a_switched_off_mac_and_a_reset_hub() {
    let mut hub = HubProcess::start();
    let mac = mac_with_nodes(&hub, &["alpha"]);
    mac.with(|s| s.set_sync_enabled(false).unwrap());
    let err = client::pairing_code_for(&agent(), &mac.store, &mac.secrets, 0).unwrap_err();
    assert!(err.starts_with("Turn sync on first"), "{err}");
    mac.with(|s| s.set_sync_enabled(true).unwrap());
    assert!(client::pairing_code_for(&agent(), &mac.store, &mac.secrets, 0).is_ok());
    let _other = reset_and_reseed(&mut hub);
    let err = client::pairing_code_for(&agent(), &mac.store, &mac.secrets, 0).unwrap_err();
    assert_eq!(err, client::HUB_RESET_SINCE_SEED);
}

/// E8.7 (D8.17) — a held push says what it would KILL: deleting a 61-node subtree on a
/// 63-node hub is held (threshold 50), the client's error names the hub's own count —
/// cascades included — and the status surface shows the same number held.
#[test]
fn a_held_push_says_what_it_would_kill() {
    let hub = HubProcess::start();
    let mac = Device::new("mac", &hub);
    let root = mac.with(|s| {
        let (_, r) = s.append_root(promptflow_core::NodeKind::BulletPoint).unwrap();
        let r = r.new_node.unwrap();
        for i in 0..60 {
            let (_, c) = s.append_child(r, promptflow_core::NodeKind::BulletPoint).unwrap();
            s.set_text(c.new_node.unwrap(), format!("child {i}"), None, None, None).unwrap();
        }
        r
    });
    typed(&mac, "a leaf");
    typed(&mac, "another leaf");
    mac.sync_until_sent();
    assert_eq!(hub.health().live_nodes, 63);
    tick();
    mac.with(|s| s.delete(root).unwrap());
    match mac.try_sync() {
        Err(CycleError::MassDelete(h)) => assert_eq!(h, client::Hold { kills: Some(61), threshold: Some(50) }),
        other => panic!("not held: {:?}", other.map(|_| ())),
    }
    let held: Vec<i64> = hub.stats()["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["held_deletes"].as_i64().unwrap_or(0))
        .collect();
    assert!(held.contains(&61), "{held:?}");
    mac.sync_confirming_deletes();
    assert_eq!(hub.health().live_nodes, 2);
}

// MARK: - Phase 14's baseline (C0, design-p14 §4.6.3): what a cycle sends, and the edge's cut

/// One HTTP/1.1 request as a client sent it: the request line's method and target, its header
/// lines, and its body (a `Content-Length` one, or a chunked one decoded).
struct RawRequest {
    method: String,
    target: String,
    headers: Vec<String>,
    body: Vec<u8>,
}

/// Reads one request off `r`; `None` on a closed or broken connection.
fn read_request(r: &mut impl BufRead) -> Option<RawRequest> {
    let mut first = String::new();
    if r.read_line(&mut first).ok()? == 0 {
        return None;
    }
    let mut parts = first.trim_end().splitn(3, ' ');
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        if r.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let line = line.trim_end_matches(['\r', '\n']).to_string();
        if line.is_empty() {
            break;
        }
        headers.push(line);
    }
    let header = |name: &str| {
        headers.iter().find_map(|h| {
            let (k, v) = h.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    };
    let mut body = Vec::new();
    if let Some(n) = header("content-length").and_then(|v| v.parse::<usize>().ok()) {
        body.resize(n, 0);
        r.read_exact(&mut body).ok()?;
    } else if header("transfer-encoding").is_some_and(|v| v.eq_ignore_ascii_case("chunked")) {
        loop {
            let mut size = String::new();
            r.read_line(&mut size).ok()?;
            let n = usize::from_str_radix(size.trim().split(';').next()?, 16).ok()?;
            let mut chunk = vec![0; n + 2]; // the chunk and its CRLF (the last: the empty trailer)
            r.read_exact(&mut chunk).ok()?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
    }
    Some(RawRequest { method, target, headers, body })
}

/// `req` as it goes on to the upstream: on a connection of its own (`Connection: close`, so
/// the answer ends at EOF), its body with an exact `Content-Length`.
fn forwarded(req: &RawRequest) -> Vec<u8> {
    let mut out = format!("{} {} HTTP/1.1\r\n", req.method, req.target);
    for h in &req.headers {
        let name = h.split(':').next().unwrap_or("").trim().to_ascii_lowercase();
        if !["connection", "content-length", "transfer-encoding", "keep-alive"].contains(&name.as_str()) {
            out.push_str(h);
            out.push_str("\r\n");
        }
    }
    if !req.body.is_empty() || req.method == "POST" {
        out.push_str(&format!("Content-Length: {}\r\n", req.body.len()));
    }
    out.push_str("Connection: close\r\n\r\n");
    let mut out = out.into_bytes();
    out.extend_from_slice(&req.body);
    out
}

/// The upstream's answer as the client gets it: byte for byte, but for its `Connection`
/// header, which says `close` (this proxy serves one request per connection).
fn closing(answer: &[u8]) -> Vec<u8> {
    let Some(end) = answer.windows(4).position(|w| w == b"\r\n\r\n") else {
        return answer.to_vec();
    };
    let head = String::from_utf8_lossy(&answer[..end]).to_string();
    let mut out = String::new();
    for line in head.split("\r\n") {
        if !line.to_ascii_lowercase().starts_with("connection:") {
            out.push_str(line);
            out.push_str("\r\n");
        }
    }
    out.push_str("Connection: close\r\n\r\n");
    let mut out = out.into_bytes();
    out.extend_from_slice(&answer[end + 4..]);
    out
}

/// `host:port` of an `http://host:port` URL.
fn addr_of(url: &str) -> String {
    url.trim_start_matches("http://").trim_end_matches('/').to_string()
}

/// A loopback listener whose every connection is handed to `serve` on a thread of its own.
fn listen(serve: impl Fn(std::net::TcpStream) + Send + Sync + 'static) -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let serve = Arc::new(serve);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { return };
            let serve = serve.clone();
            std::thread::spawn(move || serve(stream));
        }
    });
    url
}

/// A proxy in front of a hub that RECORDS what each request asked for (its method and
/// target, in the order they arrived — never a header, so never a credential) and forwards
/// it untouched, one request per connection. What a client sends is read off the wire, not
/// off the client's own code, so a request nobody meant to add shows up here.
struct RecordingProxy {
    url: String,
    seen: Arc<Mutex<Vec<(String, String)>>>,
}

impl RecordingProxy {
    fn in_front_of(upstream_url: &str) -> RecordingProxy {
        let upstream = addr_of(upstream_url);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let url = listen(move |mut client| {
            let Some(req) = read_request(&mut BufReader::new(&client)) else { return };
            // Recorded BEFORE it is forwarded: the client waits for this answer before it
            // sends the next request, so the order is the client's own.
            log.lock().unwrap().push((req.method.clone(), req.target.clone()));
            let Ok(mut up) = std::net::TcpStream::connect(&upstream) else { return };
            if up.write_all(&forwarded(&req)).is_err() {
                return;
            }
            let mut answer = Vec::new();
            let _ = up.read_to_end(&mut answer);
            let _ = client.write_all(&closing(&answer));
        });
        RecordingProxy { url, seen }
    }

    fn requests(&self) -> Vec<(String, String)> {
        self.seen.lock().unwrap().clone()
    }
}

/// Cloudflare's edge, as far as a held request cares (read-test-measure §2.1's proven
/// pattern): one request per connection, forwarded to the upstream; when no byte of the
/// answer arrives within `cut`, the client gets `524 A Timeout Occurred` and the upstream
/// connection is DROPPED, as the edge gives up on an origin. An answer that starts in time
/// passes whole.
struct CutProxy {
    url: String,
}

impl CutProxy {
    fn in_front_of(upstream_url: &str, cut: Duration) -> CutProxy {
        let upstream = addr_of(upstream_url);
        let url = listen(move |mut client| {
            let Some(req) = read_request(&mut BufReader::new(&client)) else { return };
            let Ok(mut up) = std::net::TcpStream::connect(&upstream) else { return };
            if up.write_all(&forwarded(&req)).is_err() {
                return;
            }
            up.set_read_timeout(Some(cut)).unwrap();
            let mut first = [0u8; 1];
            match up.read(&mut first) {
                Ok(1) => {
                    up.set_read_timeout(None).unwrap();
                    let mut answer = vec![first[0]];
                    let _ = up.read_to_end(&mut answer);
                    let _ = client.write_all(&closing(&answer));
                }
                _ => {
                    let _ = up.shutdown(std::net::Shutdown::Both);
                    drop(up);
                    let body = "<!DOCTYPE html><html><head><title>A timeout occurred | 524</title></head><body>Error code 524</body></html>";
                    let _ = write!(
                        client,
                        "HTTP/1.1 524 A Timeout Occurred\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                }
            }
        });
        CutProxy { url }
    }
}

/// `%XX` and `+` undone (the device report's values are form-encoded).
fn percent_decoded(v: &str) -> String {
    let b = v.as_bytes();
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => match (hex(b[i + 1]), hex(b[i + 2])) {
                (Some(h), Some(l)) => {
                    out.push(h * 16 + l);
                    i += 3;
                    continue;
                }
                _ => out.push(b'%'),
            },
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// One recorded request as the baseline literal states it: the method, the path, the query's
/// keys SORTED, and the values that pin behaviour — `since`, `device`, `fieldSet`, `queued`
/// and `replaces` — with every device id named by `names` (ids are minted at random; the
/// literal speaks of devices). Never `appVersion`, `label` or `model`, whose values are the
/// build's and the machine's, not the protocol's.
fn baseline_line(method: &str, target: &str, names: &[(String, &str)]) -> String {
    let name = |id: &str| {
        names
            .iter()
            .find(|(i, _)| i == id)
            .map(|(_, n)| n.to_string())
            .unwrap_or_else(|| "<an unknown device id>".to_string())
    };
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let pairs: Vec<(String, String)> = query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (percent_decoded(k), percent_decoded(v))
        })
        .collect();
    let mut keys: Vec<&str> = pairs.iter().map(|(k, _)| k.as_str()).collect();
    keys.sort_unstable();
    let mut line = format!("{method} {path} [{}]", keys.join(","));
    for want in ["since", "device", "fieldSet", "queued", "replaces"] {
        for (k, v) in pairs.iter().filter(|(k, _)| k == want) {
            let v = match want {
                "device" => name(v),
                "replaces" => v.split(',').map(name).collect::<Vec<_>>().join(","),
                _ => v.clone(),
            };
            line.push_str(&format!(" {k}={v}"));
        }
    }
    line
}

/// The baseline's own rules, before anything is recorded with them.
#[test]
fn the_baseline_line_sorts_keys_names_devices_and_drops_the_builds_values() {
    let names = [("id-a".to_string(), "A"), ("id-old".to_string(), "A (before Seed)")];
    assert_eq!(
        baseline_line("GET", "/v1/changes?since=7&device=id-a&label=A&model=Mac17%2C6&appVersion=0.1.0&fieldSet=5&queued=2&replaces=id-old%2Cid-x", &names),
        "GET /v1/changes [appVersion,device,fieldSet,label,model,queued,replaces,since] since=7 device=A fieldSet=5 queued=2 replaces=A (before Seed),<an unknown device id>"
    );
    assert_eq!(baseline_line("GET", "/v1/health", &names), "GET /v1/health []");
    assert_eq!(percent_decoded("a%2Cb+c%zz%4"), "a,b c%zz%4");
}

/// Phase 14's baseline (design-p14 §4.6.3, C0; M14.22): every request one scripted session
/// sends — a Seed, typing, a cycle, a JOIN on a second device (its snapshot), a remote edit
/// from it, the pull that brings it, and three idle cycles — read off the wire through a
/// recording proxy, as a LITERAL recorded at `b11fb4a` on the unchanged client. Live updates
/// send the capability unasked (D14.2), so NO existing request may gain, lose or reorder a
/// key, and a cycle may send no request it did not send before; NEVER edit the literal.
/// (This is one explicit `run_cycle` per `sync()` on a fresh agent: it never touches the
/// switch or the loop — the loop's requests are C6's two loop-level tests, through this same
/// proxy.) Seen to fail, then reverted, at C0: a throwaway `&x=1` on `/v1/changes`.
#[test]
fn the_cycle_sends_exactly_the_baseline_requests() {
    let hub = HubProcess::start();
    let proxy = RecordingProxy::in_front_of(&hub.url);
    let mut names: Vec<(String, &str)> = Vec::new();

    // A Seed re-mints the device id in its first cycle (`seed_for_hub`), a Join in its
    // configuration: each id is read once it is the one the device sends.
    let a = Device::fresh("A", &proxy.url);
    names.push((id_of(&a), "A (before Seed)"));
    a.seed().expect("A seeds the empty hub");
    let x = typed(&a, "PF14 baseline: typed on A");
    a.sync();
    names.push((id_of(&a), "A"));

    let b = Device::fresh("B", &proxy.url);
    names.push((id_of(&b), "B (before Join)"));
    b.join().expect("B joins A's hub");
    names.push((id_of(&b), "B"));
    b.sync();
    assert_eq!(b.text(x).as_deref(), Some("PF14 baseline: typed on A"), "the Join brought A's line");
    tick();
    b.with(|s| s.set_text(x, "PF14 baseline: edited on B".into(), None, None, None).unwrap());
    b.sync();

    a.sync();
    assert_eq!(a.text(x).as_deref(), Some("PF14 baseline: edited on B"), "B's edit reached A");
    for _ in 0..3 {
        a.sync();
    }

    let ids: std::collections::HashSet<&String> = names.iter().map(|(id, _)| id).collect();
    assert_eq!(ids.len(), 4, "each Seed and Join re-minted its device id");
    let got: Vec<String> = proxy.requests().iter().map(|(m, t)| baseline_line(m, t, &names)).collect();
    const BASELINE: &[&str] = &[
        "GET /v1/health []",
        "GET /v1/health []",
        "GET /v1/changes [appVersion,device,fieldSet,label,model,queued,replaces,since] since=0 device=A fieldSet=5 queued=1 replaces=A (before Seed)",
        "POST /v1/push [appVersion,fieldSet,label,model,queued,replaces] fieldSet=5 queued=0 replaces=A (before Seed)",
        "GET /v1/health []",
        "GET /v1/snapshot [appVersion,device,fieldSet,label,model,queued,replaces] device=B fieldSet=5 queued=0 replaces=B (before Join)",
        "GET /v1/changes [appVersion,device,fieldSet,label,model,queued,since] since=1 device=B fieldSet=5 queued=1",
        "POST /v1/push [appVersion,fieldSet,label,model,queued] fieldSet=5 queued=0",
        "GET /v1/changes [appVersion,device,fieldSet,label,model,queued,since] since=0 device=A fieldSet=5 queued=0",
        "GET /v1/changes [appVersion,device,fieldSet,label,model,queued,since] since=2 device=A fieldSet=5 queued=0",
        "GET /v1/changes [appVersion,device,fieldSet,label,model,queued,since] since=2 device=A fieldSet=5 queued=0",
        "GET /v1/changes [appVersion,device,fieldSet,label,model,queued,since] since=2 device=A fieldSet=5 queued=0",
    ];
    if let Some(i) = (0..got.len().max(BASELINE.len())).find(|&i| got.get(i).map(String::as_str) != BASELINE.get(i).copied()) {
        panic!(
            "request {i} left the baseline:\n  want {:?}\n  got  {:?}\nevery request:\n{}",
            BASELINE.get(i),
            got.get(i),
            got.join("\n")
        );
    }
}

/// The cut proxy cuts as the edge does — and only then: an answer that starts inside the
/// cut passes whole, a slower one is a 524 AT the cut with the origin's connection dropped
/// under it, and the real hub's answer passes through it untouched.
#[test]
fn the_cut_proxy_cuts_a_slow_answer_as_the_edge_does() {
    use std::time::Instant;
    // An origin that answers `/after/<ms>` that long after the request arrived — noting when
    // its connection was dropped under it, if it was.
    let dropped: Arc<Mutex<Vec<Duration>>> = Arc::new(Mutex::new(Vec::new()));
    let seen = dropped.clone();
    let origin = listen(move |mut stream| {
        let Some(req) = read_request(&mut BufReader::new(&stream)) else { return };
        let wait = Duration::from_millis(req.target.trim_start_matches("/after/").parse().unwrap_or(0));
        let start = Instant::now();
        stream.set_read_timeout(Some(Duration::from_millis(20))).unwrap();
        while start.elapsed() < wait {
            let mut b = [0u8; 1];
            if let Ok(0) = stream.read(&mut b) {
                seen.lock().unwrap().push(start.elapsed());
                return;
            }
        }
        let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\n\r\non time");
    });
    let cut = CutProxy::in_front_of(&origin, Duration::from_millis(1000));

    let mut res = agent().get(&format!("{}/after/100", cut.url)).call().expect("inside the cut");
    assert_eq!(res.status(), 200);
    assert_eq!(res.body_mut().read_to_string().unwrap(), "on time");

    let t = Instant::now();
    let r = agent().get(&format!("{}/after/3000", cut.url)).call();
    let took = t.elapsed();
    assert!(matches!(r, Err(ureq::Error::StatusCode(524))), "the edge's 524: {r:?}");
    assert!(took >= Duration::from_millis(1000) && took < Duration::from_millis(2000), "at the cut: {took:?}");
    let deadline = Instant::now() + Duration::from_secs(2);
    while dropped.lock().unwrap().is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let d = dropped.lock().unwrap().clone();
    assert!(
        d.len() == 1 && d[0] < Duration::from_millis(2500),
        "the origin's connection was dropped at the cut, before its own 3 s answer: {d:?}"
    );

    let hub = HubProcess::start();
    let cut = CutProxy::in_front_of(&hub.url, Duration::from_secs(5));
    let mut res = agent()
        .get(&format!("{}/v1/health", cut.url))
        .header("Authorization", &format!("Bearer {BEARER}"))
        .call()
        .expect("the hub's health through the cut proxy");
    let health: HealthResponse = res.body_mut().read_json().unwrap();
    assert_eq!(health.hub_id, hub.health().hub_id, "the hub's own answer, whole");
}

// MARK: - Phase 14, C6: live updates against the real hub (design-p14 §6.2, §4.6.3)

use promptflow_tauri_lib::live::{LiveShown, Outcome as Wait};
use promptflow_tauri_lib::pacer::Schedule;
use std::time::Instant;

/// No grace cycle and no poll: inside a delivery test's window ONLY the wait can deliver.
const DELIVERY: Schedule = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: None };

impl HubProcess {
    /// A RESTORE as the runbook does it — ONE stop, the saved files copied in, `promptflow-sync
    /// --mark-restored` on the stopped database, ONE spawn — so the hub never serves the
    /// restored log unmarked, and the down window is one window.
    fn restore_marked(&mut self, saved: &tempdir::TempDir) {
        self.stop();
        for f in self.db_files() {
            let _ = std::fs::remove_file(&f);
        }
        for e in std::fs::read_dir(saved.path()).unwrap() {
            let e = e.unwrap();
            std::fs::copy(e.path(), self.db_dir().join(e.file_name())).unwrap();
        }
        let out = Command::new(&self.bin)
            .arg("--mark-restored")
            .env("HOME", &self.home)
            .env_remove("PF_SYNC_CONFIG")
            .output()
            .expect("could not run --mark-restored");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        self.spawn();
    }

    /// One `/stats` figure, as an integer.
    fn stat(&self, path: &[&str]) -> i64 {
        let mut v = self.stats();
        for k in path {
            v = v[*k].clone();
        }
        v.as_i64().unwrap_or_else(|| panic!("/stats {path:?} is not a number"))
    }

    /// Until the hub holds `dev`'s wait (`requests.live_connections >= 1` and its device row
    /// `waiting`), within `within`; false if it never does.
    fn holds(&self, dev: &Device, within: Duration) -> bool {
        let id = id_of(dev);
        let deadline = Instant::now() + within;
        while Instant::now() < deadline {
            let st = self.stats();
            let waiting = device_row(&st, &id).is_some_and(|r| r["waiting"] == true);
            if st["requests"]["live_connections"].as_i64().unwrap_or(0) >= 1 && waiting {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

impl Device {
    /// A store that has already seeded `hub`, whose requests go to `url` (a proxy in front of
    /// the hub) — what `Device::new` writes, at another address.
    fn new_at(name: &'static str, hub: &HubProcess, url: &str) -> Device {
        let dev = Device::fresh(name, url);
        let hub_id = hub.health().hub_id.expect("the hub names itself");
        dev.with(|s| {
            s.set_setting(MODE_KEY, "seed").unwrap();
            s.set_setting(SEEDED_KEY, "1").unwrap();
            s.set_setting(HUB_ID_KEY, &hub_id).unwrap();
            s.set_sync_enabled(true).unwrap();
        });
        dev
    }

    /// This store's own configuration, and its cursor — what the waiter is handed.
    fn wait_from(&self) -> (client::SyncConfig, i64) {
        self.with(|s| (client::config_of(s, &self.secrets).unwrap(), s.sync_cursor().unwrap_or(0)))
    }

    /// One wait from this store's cursor, on a thread of its own: its answer arrives on the
    /// returned channel with the instant it came.
    fn wait_in_thread(&self, secs: u32, margin: Duration) -> std::sync::mpsc::Receiver<(Wait, Instant)> {
        let (cfg, since) = self.wait_from();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let o = client::live_wait_once(&agent(), &cfg, since, secs, margin);
            let _ = tx.send((o, Instant::now()));
        });
        rx
    }

    /// The headless loop on this store (switched as given, visible), for `secs`.
    fn live_run(&self, schedule: Schedule, switch: bool, secs: u64) -> client::HeadlessReport {
        client::run_headless(&self.store, &self.secrets, schedule, switch, true, Duration::from_secs(secs))
    }
}

/// D14.1, D14.4: B's wait, held by the hub, is answered `Changed` within a second of A's push
/// — WOKEN by the commit, not answered at arrival — and B's next ordinary cycle holds the text.
#[test]
fn a_live_wait_wakes_for_another_devices_edit_within_a_second() {
    let hub = HubProcess::start();
    let a = Device::new("A", &hub);
    let b = Device::new("B", &hub);
    let x = typed(&a, "PF14 live: before");
    a.sync();
    b.sync();
    let answer = b.wait_in_thread(10, Duration::from_secs(5));
    assert!(hub.holds(&b, Duration::from_secs(5)), "the hub never held B's wait");
    let (woken, immediate) = (hub.stat(&["live", "woken"]), hub.stat(&["live", "immediate"]));
    tick();
    a.with(|s| s.set_text(x, "PF14 live: edited on A".into(), None, None, None).unwrap());
    a.sync();
    let pushed = Instant::now();
    let (o, at) = answer.recv_timeout(Duration::from_secs(1)).expect("B's wait answered within a second of A's push");
    assert!(matches!(o, Wait::Changed { .. }), "{o:?}");
    assert!(at.saturating_duration_since(pushed) < Duration::from_secs(1));
    assert_eq!(hub.stat(&["live", "woken"]), woken + 1, "the hub WOKE the held wait");
    assert_eq!(hub.stat(&["live", "immediate"]), immediate, "…rather than answering it at arrival");
    b.sync();
    assert_eq!(b.text(x).as_deref(), Some("PF14 live: edited on A"));
}

/// D14.5 (M14.2): a device is never woken by its own push — its wait runs to its hold, quiet.
#[test]
fn a_live_wait_is_quiet_after_its_own_push() {
    let hub = HubProcess::start();
    let b = Device::new("B", &hub);
    typed(&b, "PF14 own: first");
    b.sync();
    let answer = b.wait_in_thread(3, Duration::from_secs(5));
    assert!(hub.holds(&b, Duration::from_secs(5)));
    let woken = hub.stat(&["live", "woken"]);
    let t = Instant::now();
    typed(&b, "PF14 own: pushed while waiting");
    b.sync();
    let (o, _) = answer.recv_timeout(Duration::from_secs(8)).expect("an answer");
    assert_eq!(o, Wait::Quiet, "woken by its own rows");
    assert!(t.elapsed() >= Duration::from_millis(2000), "it held to its deadline: {:?}", t.elapsed());
    assert_eq!(hub.stat(&["live", "woken"]), woken);
}

/// 14.3 through the real binary: a held wait shows on the status surface while it is held —
/// `live_connections`, the device `waiting`, its `req_waits` — and is gone once answered.
#[test]
fn the_status_surface_counts_held_waits() {
    let hub = HubProcess::start();
    let b = Device::new("B", &hub);
    b.sync();
    let id = id_of(&b);
    let answer = b.wait_in_thread(2, Duration::from_secs(5));
    assert!(hub.holds(&b, Duration::from_secs(5)));
    let st = hub.stats();
    assert_eq!(st["requests"]["live_connections"], 1);
    assert_eq!(device_row(&st, &id).unwrap()["req_waits"], 1);
    let (o, _) = answer.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(o, Wait::Quiet);
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let st = hub.stats();
        if st["requests"]["live_connections"] == 0 && device_row(&st, &id).unwrap()["waiting"] == false {
            break;
        }
        assert!(Instant::now() < deadline, "the held wait never left the status surface: {st}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// D14.2 (check2 1, M14.38): a page names `liveWait`, and EVERY ordinary cycle offers it on
/// the cursor the store holds — the IDLE cycle ("nothing queued") as well as one that pushes.
#[test]
fn a_page_names_live_wait_and_a_cycle_offers_it() {
    let hub = HubProcess::start();
    assert_eq!(hub.health().live_wait, Some(50), "health names it");
    let a = Device::new("A", &hub);
    typed(&a, "PF14 offer: pushed");
    let pushing = a.sync_report();
    let cursor = || a.with(|s| s.sync_cursor().unwrap_or(0));
    let o = pushing.live.expect("a cycle that pushes offers");
    assert_eq!((o.wait_secs, o.cursor), (50, cursor()));
    let idle = a.sync_report();
    assert_eq!(a.with(|s| s.pending_count()), 0, "nothing queued: the idle return");
    let o = idle.live.expect("the IDLE cycle offers too");
    assert_eq!((o.wait_secs, o.cursor, o.epoch), (50, cursor(), a.with(|s| s.sync_epoch())));
}

/// A proxy in front of a hub that hands every answer's BODY to `rewrite` (with the request's
/// method and target) and fixes its `Content-Length` — and records each request, as the
/// recording proxy does.
struct RewritingProxy {
    url: String,
    seen: Arc<Mutex<Vec<(String, String)>>>,
}

impl RewritingProxy {
    fn in_front_of(upstream_url: &str, rewrite: impl Fn(&str, &str, Vec<u8>) -> Vec<u8> + Send + Sync + 'static) -> RewritingProxy {
        let upstream = addr_of(upstream_url);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let rewrite = Arc::new(rewrite);
        let url = listen(move |mut client| {
            let Some(req) = read_request(&mut BufReader::new(&client)) else { return };
            log.lock().unwrap().push((req.method.clone(), req.target.clone()));
            let Ok(mut up) = std::net::TcpStream::connect(&upstream) else { return };
            if up.write_all(&forwarded(&req)).is_err() {
                return;
            }
            let mut answer = Vec::new();
            let _ = up.read_to_end(&mut answer);
            let Some(end) = answer.windows(4).position(|w| w == b"\r\n\r\n") else {
                let _ = client.write_all(&answer);
                return;
            };
            let head = String::from_utf8_lossy(&answer[..end]).to_string();
            let mut body = answer[end + 4..].to_vec();
            if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
                let mut r = BufReader::new(&body[..]);
                let mut plain = Vec::new();
                loop {
                    let mut size = String::new();
                    if r.read_line(&mut size).unwrap_or(0) == 0 {
                        break;
                    }
                    let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
                    let mut chunk = vec![0; n + 2];
                    if n == 0 || r.read_exact(&mut chunk).is_err() {
                        break;
                    }
                    plain.extend_from_slice(&chunk[..n]);
                }
                body = plain;
            }
            let body = rewrite(&req.method, &req.target, body);
            let mut out = String::new();
            for line in head.split("\r\n") {
                let l = line.to_ascii_lowercase();
                if !l.starts_with("connection:") && !l.starts_with("content-length:") && !l.starts_with("transfer-encoding:") {
                    out.push_str(line);
                    out.push_str("\r\n");
                }
            }
            out.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()));
            let mut bytes = out.into_bytes();
            bytes.extend_from_slice(&body);
            let _ = client.write_all(&bytes);
        });
        RewritingProxy { url, seen }
    }

    fn requests(&self) -> Vec<(String, String)> {
        self.seen.lock().unwrap().clone()
    }
}

/// `body` with `from` replaced by `to` (each occurrence), and how many there were.
fn replaced(body: &[u8], from: &str, to: &str) -> (Vec<u8>, usize) {
    let text = String::from_utf8_lossy(body);
    let n = text.matches(from).count();
    (text.replace(from, to).into_bytes(), n)
}

/// sync-safety B1 (c), check2 1 (M14.34): the push-answer restore path hands
/// `recover_from_snapshot` an `out` that already carries the pre-snapshot offer; it must offer
/// NOTHING, and come back at once. Driven through a proxy that rewrites the PUSH answer's
/// `"restoreGen":0` to `"restoreGen":1` (same length), so `weigh_answer` reads it Restored
/// while the snapshot that follows names generation 0 again.
#[test]
fn recover_from_snapshot_offers_nothing() {
    let hub = HubProcess::start();
    let rewrote = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let r2 = rewrote.clone();
    let proxy = RewritingProxy::in_front_of(&hub.url, move |method, target, body| {
        if method == "POST" && target.starts_with("/v1/push") {
            let (b, n) = replaced(&body, "\"restoreGen\":0", "\"restoreGen\":1");
            r2.fetch_add(n, std::sync::atomic::Ordering::SeqCst);
            b
        } else {
            body
        }
    });
    let a = Device::new_at("A", &hub, &proxy.url);
    typed(&a, "PF14 restore path: pushed");
    let c = a.sync_report();
    assert_eq!(rewrote.load(std::sync::atomic::Ordering::SeqCst), 1, "the push answer named generation 0, once");
    assert!(proxy.requests().iter().any(|(_, t)| t.starts_with("/v1/snapshot")), "the restore path ran");
    assert!(c.live.is_none(), "the snapshot moved the cursor: no offer");
    assert!(c.come_back_now, "…and the loop comes straight back");
}

/// The capability rides the page (D14.2): a v0.2.0-shaped page names no `liveWait`, and a
/// cycle against it offers nothing.
#[test]
fn an_old_hubs_page_offers_nothing() {
    let fake = FakeHub::serving(old_page("hub-old", false));
    let a = Device::fresh("A", &fake.url);
    seeded_on(&a, "hub-old");
    let c = a.sync_report();
    assert!(c.live.is_none());
    let fake = FakeHub::serving(old_page("hub-new", true));
    let a = Device::fresh("A", &fake.url);
    seeded_on(&a, "hub-new");
    assert_eq!(a.sync_report().live.map(|o| o.wait_secs), Some(50), "the same page naming it offers");
}

/// A `/v1/changes` page as v0.2.0 serves it (no `liveWait`) — or, `live`, as this hub does.
fn old_page(hub_id: &str, live: bool) -> serde_json::Value {
    let mut p = serde_json::json!({
        "protocolVersion": 1, "ops": [], "latestSeq": 0, "hasMore": false,
        "hubId": hub_id, "restoreGen": 0
    });
    if live {
        p["liveWait"] = 50.into();
    }
    p
}

/// `dev` as a store that seeded the hub named `hub_id` (no request made).
fn seeded_on(dev: &Device, hub_id: &str) {
    dev.with(|s| {
        s.set_setting(MODE_KEY, "seed").unwrap();
        s.set_setting(SEEDED_KEY, "1").unwrap();
        s.set_setting(HUB_ID_KEY, hub_id).unwrap();
        s.set_sync_enabled(true).unwrap();
    });
}

/// D14.9: a wait whose server accepts and never answers ends at its OWN timeout (the hold plus
/// the margin) — `Failed`, never hung.
#[test]
fn a_black_holed_wait_ends_at_its_own_timeout() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let held = Arc::new(Mutex::new(Vec::new()));
    let keep = held.clone();
    std::thread::spawn(move || {
        for s in listener.incoming().flatten() {
            keep.lock().unwrap().push(s); // accepted, read nothing, answered nothing
        }
    });
    let dev = Device::fresh("A", &url);
    let cfg = dev.with(|s| client::config_of(s, &dev.secrets).unwrap());
    let t = Instant::now();
    assert_eq!(client::live_wait_once(&agent(), &cfg, 0, 1, Duration::from_secs(1)), Wait::Failed);
    let took = t.elapsed();
    assert!(took >= Duration::from_millis(1900) && took < Duration::from_millis(3500), "{took:?}");
}

/// The edge's cut (Cloudflare's 524 on a slow origin) is a plain `Failed` to the waiter.
#[test]
fn a_cut_wait_is_failed() {
    let hub = HubProcess::start();
    let b = Device::new("B", &hub);
    b.sync();
    let cut = CutProxy::in_front_of(&hub.url, Duration::from_secs(1));
    let (mut cfg, since) = b.wait_from();
    cfg.url = cut.url.clone();
    let t = Instant::now();
    assert_eq!(client::live_wait_once(&agent(), &cfg, since, 3, Duration::from_secs(5)), Wait::Failed);
    assert!(t.elapsed() < Duration::from_millis(2500), "cut at the edge's 1 s: {:?}", t.elapsed());
}

/// The LOOP delivers (M14.8b, M14.38): B's headless loop — no grace, no poll — arms on its
/// first (idle) cycle, A pushes only once the hub holds B's wait, and B has the edit within a
/// second of the push; it never spins.
#[test]
fn the_live_loop_delivers_and_never_spins_against_the_real_hub() {
    let hub = HubProcess::start();
    let a = Device::new("A", &hub);
    let b = Device::new("B", &hub);
    let x = typed(&a, "PF14 loop: before");
    a.sync();
    b.sync();
    let report = std::thread::scope(|s| {
        let run = s.spawn(|| b.live_run(DELIVERY, true, 8));
        assert!(hub.holds(&b, Duration::from_secs(5)), "the loop never armed");
        let woken = hub.stat(&["live", "woken"]);
        tick();
        a.with(|s| s.set_text(x, "PF14 loop: edited on A".into(), None, None, None).unwrap());
        a.sync();
        let pushed = Instant::now();
        while b.text(x).as_deref() != Some("PF14 loop: edited on A") {
            assert!(pushed.elapsed() < Duration::from_secs(1), "B did not have A's edit within a second of the push");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(hub.stat(&["live", "woken"]) > woken, "delivered by a woken wait");
        run.join().unwrap()
    });
    assert!(report.outcomes.iter().any(|o| matches!(o, Wait::Changed { .. })), "{report:?}");
    assert!(report.waits <= 4 && report.cycles <= 4, "{report:?}");
    assert_eq!(report.shown, Some(LiveShown::On));
}

/// §4.2.9 (M14.8): against a hub whose pages name no `liveWait`, the loop NEVER waits — not
/// one `/v1/wait` reaches it — and says the hub offers none.
#[test]
fn the_live_loop_against_an_old_hub_never_waits() {
    let fake = FakeHub::serving(old_page("hub-old", false));
    let b = Device::fresh("B", &fake.url);
    seeded_on(&b, "hub-old");
    let poll = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: Some(Duration::from_secs(1)) };
    let r = b.live_run(poll, true, 4);
    let seen = fake.requests.lock().unwrap().clone();
    assert!(r.cycles >= 3, "{r:?}");
    assert!(seen.iter().all(|l| !l.contains("/v1/wait")), "{seen:?}");
    assert_eq!((r.waits, r.shown), (0, Some(LiveShown::Unavailable)), "{r:?}");
}

/// …its POSITIVE CONTROL (sync-safety m12): the same harness, pages WITH `liveWait` — at
/// least one wait reaches it, so the negative above cannot pass for a reason of its own.
#[test]
fn the_same_loop_against_a_fake_hub_that_offers_does_wait() {
    let fake = FakeHub::serving(old_page("hub-new", true));
    let b = Device::fresh("B", &fake.url);
    seeded_on(&b, "hub-new");
    let poll = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: Some(Duration::from_secs(1)) };
    let r = b.live_run(poll, true, 4);
    let seen = fake.requests.lock().unwrap().clone();
    assert!(r.waits >= 1, "{r:?}");
    assert!(seen.iter().any(|l| l.contains("/v1/wait")), "{seen:?}");
}

/// D14.8 (M14.10): a hub restart mid-hold is a QUIET backoff — a handful of failed waits
/// during a 6 s outage, nothing shown as sync trouble (`run_headless` touches no status), and
/// the wait back within 10 s of the restart.
#[test]
fn a_hub_restart_mid_hold_is_a_quiet_backoff() {
    let mut hub = HubProcess::start();
    let b = Device::new("B", &hub);
    b.sync();
    let r = std::thread::scope(|s| {
        let run = s.spawn(|| b.live_run(DELIVERY, true, 22));
        assert!(hub.holds(&b, Duration::from_secs(5)));
        hub.stop();
        std::thread::sleep(Duration::from_secs(6));
        hub.spawn();
        assert!(hub.holds(&b, Duration::from_secs(10)), "not waiting again within 10 s of the restart");
        run.join().unwrap()
    });
    let failed = r.outcomes.iter().filter(|o| **o == Wait::Failed).count();
    // The held wait cut, and at most four attempts while the hub was down.
    assert!(failed <= 5, "{failed} failed waits: {r:?}");
    assert!(r.waits <= 7, "{r:?}");
    assert!(r.max_alive <= 3, "{r:?}");
}

/// sync-safety B1 (d), testability B1 (3), check2 8, check3 1 (M14.27): a RESTORED hub — its
/// log ends before B's cursor — never spins B's waiter. The restore marked under ONE stop;
/// every count read on the RESTARTED hub's `/stats`, whose counters the restart resets. Once
/// B's cursor has reached the hub's log end after a poll (its own re-offer pulled), the hub
/// has seen at most three waits — the behind doorbell (answered at arrival), the hold on the
/// snapshot's cursor, and the one re-arm when the poll moved the cursor past B's own re-offer
/// — and then none for 5 s.
#[test]
fn a_restored_hub_never_spins_the_waiter() {
    let mut hub = HubProcess::start();
    let a = Device::new("A", &hub);
    let b = Device::new("B", &hub);
    typed(&a, "PF14 restore: in the backup");
    a.sync();
    b.sync();
    let saved = hub.save_db();
    typed(&a, "PF14 restore: after the backup 1");
    typed(&a, "PF14 restore: after the backup 2");
    a.sync();
    b.sync();
    let poll = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: Some(Duration::from_secs(3)) };
    let report = std::thread::scope(|s| {
        let run = s.spawn(|| b.live_run(poll, true, 25));
        assert!(hub.holds(&b, Duration::from_secs(5)));
        hub.restore_marked(&saved);
        assert!(hub.holds(&b, Duration::from_secs(10)), "B waiting again within 10 s of the restore");
        let id = id_of(&b);
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let latest = hub.health().latest_seq;
            let st = hub.stats();
            let behind = device_row(&st, &id).map(|r| r["behind"].clone());
            let (cursor, pending) = b.with(|s| (s.sync_cursor().unwrap_or(-1), s.pending_count()));
            if cursor == latest && pending == 0 && behind == Some(0.into()) {
                break;
            }
            assert!(Instant::now() < deadline, "B never caught up with the restored hub (cursor {cursor}, latest {latest}, pending {pending}, behind {behind:?})");
            std::thread::sleep(Duration::from_millis(100));
        }
        // The poll that moved the cursor re-arms at its end: let it land.
        std::thread::sleep(Duration::from_millis(1000));
        let waits = hub.stat(&["live", "waits"]);
        assert!(waits <= 3, "{waits} waits since the restart");
        assert!(hub.stat(&["live", "immediate"]) <= 1);
        std::thread::sleep(Duration::from_secs(5));
        assert_eq!(hub.stat(&["live", "waits"]), waits, "a wait in the flat window: the waiter spins");
        run.join().unwrap()
    });
    assert_eq!(b.with(|s| s.sync_restore_gen()), hub.health().restore_gen.unwrap_or(0), "the snapshot path ran");
    assert!(report.max_alive <= 3 && report.waits <= 8, "{report:?}");
}

/// Principle 2 (M14.13): a wait in flight never holds the store lock — the test thread takes
/// it while the hub holds B's wait.
#[test]
fn a_wait_in_flight_never_holds_the_store_lock() {
    let hub = HubProcess::start();
    let b = Device::new("B", &hub);
    b.sync();
    std::thread::scope(|s| {
        let run = s.spawn(|| b.live_run(DELIVERY, true, 4));
        let deadline = Instant::now() + Duration::from_secs(5);
        while hub.stats()["requests"]["live_connections"] != 1 {
            assert!(Instant::now() < deadline, "never held");
            std::thread::sleep(Duration::from_millis(20));
        }
        let t = Instant::now();
        loop {
            if b.store.try_lock().is_ok() {
                break;
            }
            assert!(t.elapsed() < Duration::from_millis(100), "the store lock is held while the wait is");
            std::thread::sleep(Duration::from_millis(5));
        }
        run.join().unwrap();
    });
}

/// Principle 1 (§5): a `Quiet` and a `Changed` answer write nothing — the store's file, byte
/// for byte.
#[test]
fn a_quiet_or_changed_answer_writes_nothing() {
    let hub = HubProcess::start();
    let a = Device::new("A", &hub);
    let b = Device::new("B", &hub);
    b.sync();
    let before = b.file_bytes();
    let (o, _) = b.wait_in_thread(1, Duration::from_secs(5)).recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(o, Wait::Quiet);
    assert_eq!(b.file_bytes(), before, "a quiet answer wrote something");
    typed(&a, "PF14 nothing written");
    a.sync();
    let (o, _) = b.wait_in_thread(5, Duration::from_secs(5)).recv_timeout(Duration::from_secs(8)).unwrap();
    assert!(matches!(o, Wait::Changed { .. }), "{o:?}");
    assert_eq!(b.file_bytes(), before, "a changed answer wrote something");
}

/// The shapes C0's `BASELINE` literal allows — each line's method, path and SORTED keys (cut
/// at its `]`) — read from this file's own text, so the loop-level tests can never drift from
/// the literal they are held to.
fn baseline_shapes() -> std::collections::BTreeSet<String> {
    let src = include_str!("sync_e2e.rs");
    let at = src.find(concat!("const BASE", "LINE: &[&str] = &[\n")).expect("C0's literal");
    let body = &src[at..at + src[at..].find("\n    ];").unwrap()];
    body.lines()
        .skip(1)
        .filter_map(|l| {
            let l = l.trim().strip_prefix('"')?;
            Some(l[..=l.find(']')?].to_string())
        })
        .collect()
}

/// The shape of one recorded request, as `baseline_shapes` states them.
fn shape_of(method: &str, target: &str) -> String {
    let line = baseline_line(method, target, &[]);
    line[..=line.find(']').unwrap()].to_string()
}

/// The two loop-level request tests (§4.6.3): B's headless loop through a recording proxy,
/// `poll` 2 s for 9 s, A's edit at 4 s. Returns the recorded requests and whether B has it.
fn loop_requests(switch: bool, strip_live: bool) -> (Vec<(String, String)>, bool, client::HeadlessReport) {
    let hub = HubProcess::start();
    let proxy = RewritingProxy::in_front_of(&hub.url, move |_, _, body| {
        if strip_live {
            replaced(&body, ",\"liveWait\":50", "").0
        } else {
            body
        }
    });
    let a = Device::new("A", &hub);
    let b = Device::new_at("B", &hub, &proxy.url);
    let x = typed(&a, "PF14 loop requests: before");
    a.sync();
    b.sync();
    let schedule = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: Some(Duration::from_secs(2)) };
    let r = std::thread::scope(|s| {
        let run = s.spawn(|| b.live_run(schedule, switch, 9));
        std::thread::sleep(Duration::from_secs(4));
        a.with(|s| s.set_text(x, "PF14 loop requests: edited".into(), None, None, None).unwrap());
        a.sync();
        run.join().unwrap()
    });
    let arrived = b.text(x).as_deref() == Some("PF14 loop requests: edited");
    (proxy.requests(), arrived, r)
}

/// §5 (sync-safety M5, M14.28): switched OFF, the LOOP sends not one `/v1/wait` to a hub that
/// offers live updates, and every request it sends has a shape C0's baseline allows; the
/// remote edit arrives by the poll.
#[test]
fn a_switched_off_loop_never_waits_against_a_live_hub() {
    let (seen, arrived, r) = loop_requests(false, false);
    let allowed = baseline_shapes();
    assert!(allowed.len() >= 5, "{allowed:?}");
    assert!(seen.iter().all(|(_, t)| !t.starts_with("/v1/wait")), "a switched-off loop waited: {seen:?}");
    for (m, t) in &seen {
        assert!(allowed.contains(&shape_of(m, t)), "{m} {t} is no baseline shape ({allowed:?})");
    }
    assert!(arrived, "the poll delivered A's edit");
    assert_eq!((r.waits, r.shown), (0, None));
}

/// §5 (M14.8): switched ON against a hub whose answers name no `liveWait` (the proxy strips
/// it), the loop sends only baseline requests — no wait — and says live updates are unavailable.
#[test]
fn the_loop_with_live_unoffered_sends_only_baseline_requests() {
    let (seen, arrived, r) = loop_requests(true, true);
    let allowed = baseline_shapes();
    assert!(seen.iter().all(|(_, t)| !t.starts_with("/v1/wait")), "it waited on an unoffered hub: {seen:?}");
    for (m, t) in &seen {
        assert!(allowed.contains(&shape_of(m, t)), "{m} {t} is no baseline shape ({allowed:?})");
    }
    assert!(arrived, "the poll delivered A's edit");
    assert_eq!((r.waits, r.shown), (0, Some(LiveShown::Unavailable)));
}
