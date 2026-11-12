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

use promptflow_core::wire::WireNode;
use promptflow_tauri_lib::store::Store;
use promptflow_tauri_lib::sync::{run_cycle, run_cycle_with, Cycle, CycleError, SyncConfig};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use uuid::Uuid;

const BEARER: &str = "e2e-bearer-token-0123456789abcdef0123456789abcdef";

// MARK: - A hub, for real

struct HubProcess {
    child: Child,
    pub url: String,
    _dir: tempdir::TempDir,
}

impl Drop for HubProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A port nothing is using right now. Bind, read, drop.
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

impl HubProcess {
    fn start() -> HubProcess {
        let root = workspace_root();
        // Build it here rather than assuming somebody already did. The workspace has its
        // own `target/`, separate from `src-tauri/target/`, so this takes a different
        // package lock than the test run holding us — no deadlock.
        let built = Command::new(env!("CARGO"))
            .args(["build", "-p", "pf-sync-server", "--quiet"])
            .current_dir(&root)
            .status()
            .expect("could not run cargo to build the hub");
        assert!(built.success(), "the hub failed to build");

        let bin = root.join("target/debug/promptflow-sync");
        assert!(bin.exists(), "no hub binary at {}", bin.display());

        let dir = tempdir::TempDir::new("pf-sync-e2e").unwrap();
        let home = dir.path().to_path_buf();
        std::fs::create_dir_all(home.join("PromptFlow-Sync")).unwrap();
        // Tests in this file run in PARALLEL, each with its own hub, so the port cannot
        // be derived from anything they share. Let the OS name a free one, then hand it
        // over: a tiny race, and the only alternative is a fixed port that collides with
        // itself four ways (which is exactly what a pid-derived one did).
        let port = free_port();
        std::fs::write(
            home.join("PromptFlow-Sync/config.toml"),
            format!(
                "port = {port}\n\
                 db_path = \"~/PromptFlow-Sync/sync.sqlite\"\n\
                 bearer_token = \"{BEARER}\"\n\
                 require_access = false\n"
            ),
        )
        .unwrap();

        let mut child = Command::new(&bin)
            .env("HOME", &home)
            .env("RUST_LOG", "info")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("could not start the hub");

        // Wait for the line that says it is listening, rather than sleeping and hoping.
        // `tracing_subscriber::fmt()` writes to STDOUT, not stderr.
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if line.contains("listening on") {
                    let _ = tx.send(());
                }
                eprintln!("[hub] {line}");
            }
        });
        if rx.recv_timeout(Duration::from_secs(20)).is_err() {
            let _ = child.kill();
            let status = child.wait();
            panic!(
                "the hub never reported that it was listening (exit: {status:?}) — \
                 see the [hub] lines above"
            );
        }

        HubProcess {
            child,
            url: format!("http://127.0.0.1:{port}"),
            _dir: dir,
        }
    }
}

// MARK: - A desktop store, for real

struct Device {
    name: &'static str,
    store: Mutex<Store>,
    cfg: SyncConfig,
    _dir: tempdir::TempDir,
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .new_agent()
}

impl Device {
    fn new(name: &'static str, hub: &HubProcess) -> Device {
        let dir = tempdir::TempDir::new("pf-store").unwrap();
        let mut store = Store::open(&dir.path().join("promptflow.sqlite")).unwrap();
        // Production writes the hub URL into settings when sync is configured
        // (sync_set_config); the off-period tombstone journal keys on it, so the
        // harness store must carry it too, not just the SyncConfig handed to run_cycle.
        store
            .set_setting(promptflow_tauri_lib::sync::URL_KEY, &hub.url)
            .unwrap();
        store.set_sync_enabled(true).unwrap();
        let device_id = store.device_id().unwrap();
        Device {
            name,
            cfg: SyncConfig {
                url: hub.url.clone(),
                device_id,
                bearer: BEARER.into(),
                // Empty Access credentials: this local hub has no tunnel in front, which
                // is exactly the shape the Phase 3 gate calls for.
                access_client_id: String::new(),
                access_client_secret: String::new(),
            },
            store: Mutex::new(store),
            _dir: dir,
        }
    }

    fn with<R>(&self, f: impl FnOnce(&mut Store) -> R) -> R {
        f(&mut self.store.lock().unwrap())
    }

    fn sync(&self) {
        let cursor = self.with(|s| s.sync_cursor().unwrap_or(0));
        if std::env::var("PF_E2E_TRACE").is_ok() {
            let out: Vec<String> = self.with(|s| s.outbox_batch(50).unwrap())
                .iter().map(|r| format!("{:?}", r.op)).collect();
            eprintln!("[{} cycle] cursor={cursor} outbox={out:#?}", self.name);
        }
        self.sync_report();
    }

    /// `sync`, handing back what the cycle reported (pages pulled, 413 halvings, notice).
    fn sync_report(&self) -> Cycle {
        let cursor = self.with(|s| s.sync_cursor().unwrap_or(0));
        match run_cycle(&agent(), &self.store, &self.cfg, cursor, false).map_err(|(e, _)| e) {
            Ok(c) => {
                if std::env::var("PF_E2E_TRACE").is_ok() {
                    for d in &c.deltas { eprintln!("[{} applied] {:?}", self.name, d.ops); }
                }
                c
            }
            Err(CycleError::MassDelete) => panic!("{}: unexpected mass-delete refusal", self.name),
            Err(CycleError::Failed(e)) => panic!("{}: sync failed: {e}", self.name),
        }
    }

    /// One cycle through `run_cycle_with`, handing each delta to `on_delta` as the app's
    /// broadcast would get it — the store lock is free while it runs.
    fn sync_observed(&self, on_delta: &mut dyn FnMut(promptflow_tauri_lib::store::Delta)) -> Cycle {
        let cursor = self.with(|s| s.sync_cursor().unwrap_or(0));
        match run_cycle_with(&agent(), &self.store, &self.cfg, cursor, false, on_delta) {
            Ok(c) => c,
            Err(CycleError::MassDelete) => panic!("{}: unexpected mass-delete refusal", self.name),
            Err(CycleError::Failed(e)) => panic!("{}: sync failed: {e}", self.name),
        }
    }

    fn sync_confirming_deletes(&self) {
        let cursor = self.with(|s| s.sync_cursor().unwrap_or(0));
        run_cycle(&agent(), &self.store, &self.cfg, cursor, true)
            .unwrap_or_else(|_| panic!("{}: confirmed sync failed", self.name));
    }

    fn try_sync(&self) -> Result<(), CycleError> {
        let cursor = self.with(|s| s.sync_cursor().unwrap_or(0));
        run_cycle(&agent(), &self.store, &self.cfg, cursor, false)
            .map(|_| ())
            .map_err(|(e, _)| e)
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

/// The first-configuration seed, end to end: a store that predates sync hands its WHOLE
/// outline over, and a fresh device picks all of it up.
#[test]
fn a_pre_existing_outline_seeds_the_hub_on_first_configuration() {
    let hub = HubProcess::start();

    // A store written before sync existed: nothing is queued.
    let dir = tempdir::TempDir::new("pf-store-legacy").unwrap();
    let mut legacy = Store::open(&dir.path().join("promptflow.sqlite")).unwrap();
    let mut ids = Vec::new();
    for i in 0..12 {
        let (_, out) = legacy
            .append_root(promptflow_core::NodeKind::BulletPoint)
            .unwrap();
        let id = out.new_node.unwrap();
        legacy
            .set_text(id, format!("older than sync {i}"), None, None, None)
            .unwrap();
        ids.push(id);
    }
    assert_eq!(legacy.outbox_count(), 0, "nothing queued before configuration");

    // Configure. This is what `sync_set_config` does on the user's behalf.
    legacy.set_sync_enabled(true).unwrap();
    assert!(legacy.sync_cursor().is_none(), "never synced");
    assert_eq!(legacy.enqueue_all_live().unwrap(), 12);
    let device_id = legacy.device_id().unwrap();

    let mac = Device {
        name: "mac",
        cfg: SyncConfig {
            url: hub.url.clone(),
            device_id,
            bearer: BEARER.into(),
            access_client_id: String::new(),
            access_client_secret: String::new(),
        },
        store: Mutex::new(legacy),
        _dir: dir,
    };
    mac.sync();

    let fresh = Device::new("fresh", &hub);
    fresh.sync();
    assert_eq!(fresh.count(), 12, "a new device receives the whole outline");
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
        Err(CycleError::MassDelete) => {}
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
/// first-configuration seed stamps ONE `queued_at` on every row, so `outbox_batch`'s
/// tiebreak degenerates to uuid order — arbitrary with respect to the tree. Tree
/// validation repairs a node whose parent it cannot find by moving it to the ROOT, and the
/// repair does not move the structure clock, so the sender adopts the flattening too.
/// Half of a nested outline would end up at the top level, non-undoably, on the very first
/// sync Ryan ever runs.
#[test]
fn a_first_sync_of_a_nested_outline_does_not_flatten_it() {
    let hub = HubProcess::start();

    let dir = tempdir::TempDir::new("pf-store-nested").unwrap();
    let mut legacy = Store::open(&dir.path().join("promptflow.sqlite")).unwrap();
    // Enough nodes that uuid order is very unlikely to happen to be parent-first: 12
    // roots, each with a child and a grandchild.
    let mut expected: Vec<(Uuid, Option<Uuid>)> = Vec::new();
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
    legacy.set_sync_enabled(true).unwrap();
    let device_id = legacy.device_id().unwrap();

    let mac = Device {
        name: "mac",
        cfg: SyncConfig {
            url: hub.url.clone(),
            device_id,
            bearer: BEARER.into(),
            access_client_id: String::new(),
            access_client_secret: String::new(),
        },
        store: Mutex::new(legacy),
        _dir: dir,
    };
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
    let fresh = Device::new("fresh", &hub);
    fresh.sync();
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
