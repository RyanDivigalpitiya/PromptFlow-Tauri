//! The sync playground's driver (Phase 5.4): stands in for one DEVICE at a time — a real
//! desktop store, the real sync client — against a playground hub on this Mac, so two (or
//! more) isolated stores can race each other through the real `promptflow-sync` binary,
//! headless and unattended. `scripts/sync-playground.sh` runs the hub and drives this.
//! NEVER Ryan's store, never his keychain, never a hub that is not on this Mac.
//!
//!   sync_playground free-ports [N]                 N ports, held together while chosen
//!   sync_playground DIR hub-init [--port P --status-port Q]   (idempotent)
//!   sync_playground DIR hub-info
//!   sync_playground DIR DEV init [--label L] [--welcome]
//!   sync_playground DIR DEV seed | join | leave    (seed and join sync until quiet)
//!   sync_playground DIR DEV add [--parent ID] TEXT  prints the new node's id, only
//!   sync_playground DIR DEV add-tree PARENT N      N children under PARENT ("child 1"…)
//!   sync_playground DIR DEV edit ID TEXT | note ID TEXT | bold ID | complete ID
//!   sync_playground DIR DEV sync [--confirm-deletes]   cycles until quiet (≤ 20)
//!   sync_playground DIR DEV show | templates | conflicts | dismiss CONFLICT-ID
//!   sync_playground DIR DEV expect-text ID TEXT | expect-completed ID true|false
//!   sync_playground DIR DEV expect-conflict ID LOST [CAUSE] | expect-conflicts N
//!   sync_playground DIR DEV expect-pending N | expect-gone ID
//!   sync_playground DIR DEV adopt [--focus-order FILE]  a COPY placed at DIR/DEV/promptflow.sqlite
//!   sync_playground DIR DEV verify                 the hub's snapshot == this store: every
//!                                                  WireNode field per id (clocks included),
//!                                                  every WireTemplate field per id
//!   sync_playground DIR DEV pair-code [--wrong-bearer | --tamper | --hub-id H | --url U]
//!                                                  this (seeded) device's pairing code, as
//!                                                  Copy pairing code makes it — or a stale or
//!                                                  damaged one — on stdout, nothing else
//!                                                  (Phase 8's simulator check pastes it)
//!   sync_playground DIR DEV wait [--secs N]        ONE live wait (Phase 14) from the store's
//!                                                  cursor: `changed <ms> latestSeq=<n>` or
//!                                                  `quiet <ms>` (exit 0), else `not-offered`,
//!                                                  `refused`, `busy` or `failed <ms>` (exit 3)
//!   sync_playground DIR DEV live-run SECS [--switch on|off] [--poll N|none] [--grace N]
//!                                                  the app's loop, headless, for SECS seconds
//!                                                  on that schedule (default the desktop's);
//!                                                  one line: `cycles= waits= woken= quiet=
//!                                                  failed= max_alive= shown=` — the schedule is
//!                                                  an argument, never an environment variable
//!                                                  (the playground runs this under `env -i`)
//!
//! Exit codes: 0 ok · 1 an expectation failed · 2 usage or a refusal · 3 a sync error.
//!
//! The rails: DIR is absolute, holds the `.pf-playground` marker (written only by
//! `hub-init`, only into an empty or new directory) and is never under the real home's
//! `~/Library`; DEV is `[a-z0-9]{1,8}` and the only store opened is DIR/DEV/promptflow.sqlite;
//! the hub URL is loopback on an allowed port; a device whose GUI is running
//! (DIR/DEV/gui.pid alive) is refused; `PROMPTFLOW_ALLOW_REMOTE_SYNC` set at all is refused;
//! and the keychain identity is a namespace of its own that is never read — the bearer comes
//! from the playground's own file (a source scan pins that this file never names a keychain
//! read or write).

use promptflow_core::wire::SnapshotResponse;
use promptflow_tauri_lib::store::{Store, SyncTarget};
use promptflow_tauri_lib::sync::{self as client, keychain, run_cycle, CycleError, Secrets};
use std::path::{Path, PathBuf};
use std::process::exit;
use std::sync::Mutex;

const MARKER: &str = ".pf-playground";
/// Ports a playground may never use: privileged, SPARC's, the production hub's sync and
/// status ports, Vite's, Postgres — and Ryan's other local services (3003, 9013, 54329,
/// 55415, 55491; Phase 14, design-p14 §4.6.1), so a pick can never land on one that happens
/// to be down: the last three are in the ephemeral range, where `free_ports`' bind to port 0
/// lands.
const REFUSED: [u16; 9] = [9273, 9274, 1420, 5432, 3003, 9013, 54329, 55415, 55491];

fn port_refused(p: u16) -> bool {
    p < 1024 || (9000..=9010).contains(&p) || REFUSED.contains(&p)
}

fn usage(msg: &str) -> ! {
    eprintln!("sync_playground: {msg}");
    exit(2)
}

fn fail(msg: &str) -> ! {
    eprintln!("EXPECTATION FAILED: {msg}");
    exit(1)
}

fn sync_failed(msg: &str) -> ! {
    eprintln!("sync error: {msg}");
    exit(3)
}

/// The REAL home, from the password database — not $HOME, which a caller may point
/// anywhere (the check runs this with HOME set inside the playground).
fn real_home() -> PathBuf {
    // SAFETY: getpwuid returns a pointer into static storage (or null); pw_dir is a C string.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_dir.is_null() {
            usage("cannot read this user's home directory");
        }
        PathBuf::from(std::ffi::CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned())
    }
}

/// N free loopback ports chosen while holding ALL of them, none on the refused list.
fn free_ports(n: usize) -> Vec<u16> {
    let mut held = Vec::new();
    let mut out = Vec::new();
    while out.len() < n {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap_or_else(|e| usage(&format!("bind: {e}")));
        let p = l.local_addr().unwrap().port();
        if !port_refused(p) {
            out.push(p);
        }
        held.push(l);
    }
    out
}

/// `p` with its deepest EXISTING ancestor canonicalized (symlinks resolved) and the rest
/// appended — so a directory that does not exist yet is judged by where it WOULD be.
fn canonical_lenient(p: &Path) -> PathBuf {
    let mut head = p.to_path_buf();
    let mut tail = Vec::new();
    while !head.exists() {
        match (head.file_name(), head.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                head = parent.to_path_buf();
            }
            _ => break,
        }
    }
    let mut out = head.canonicalize().unwrap_or(head);
    for name in tail.into_iter().rev() {
        out.push(name);
    }
    out
}

/// DIR, checked BEFORE anything is created: absolute, no `..`, and not under the real
/// `~/Library` (where the app's data and WebKit storage live).
fn playground_dir(raw: &str, must_be_marked: bool) -> PathBuf {
    let p = PathBuf::from(raw);
    if !p.is_absolute() {
        usage("DIR must be an absolute path (a relative store path would resolve inside the app's own data directory)");
    }
    if p.components().any(|c| c == std::path::Component::ParentDir) {
        usage("DIR may not contain `..`");
    }
    let canon = canonical_lenient(&p);
    let library = canonical_lenient(&real_home().join("Library"));
    if canon.starts_with(&library) {
        usage("DIR is under ~/Library — never next to the app's real data");
    }
    if must_be_marked && !canon.join(MARKER).is_file() {
        usage(&format!("{} is not a playground (no {MARKER}): run hub-init first", canon.display()));
    }
    canon
}

fn device_dir(dir: &Path, dev: &str) -> PathBuf {
    let ok = !dev.is_empty() && dev.len() <= 8 && dev.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if !ok {
        usage("DEV must be 1–8 characters from [a-z0-9]");
    }
    let d = dir.join(dev);
    if let Ok(pid) = std::fs::read_to_string(d.join("gui.pid")) {
        if let Ok(pid) = pid.trim().parse::<i32>() {
            // SAFETY: signal 0 only asks whether the process exists.
            if unsafe { libc::kill(pid, 0) } == 0 {
                usage(&format!("{dev}'s GUI is running (pid {pid}) — quit it first; one process per store"));
            }
        }
    }
    d
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    url: String,
    status_url: String,
    bearer_file: String,
}

fn info(dir: &Path) -> Info {
    let raw = std::fs::read_to_string(dir.join("playground.json"))
        .unwrap_or_else(|_| usage("no playground.json — run hub-init"));
    let i: Info = serde_json::from_str(&raw).unwrap_or_else(|e| usage(&format!("playground.json: {e}")));
    if !keychain::url_is_loopback(&i.url) {
        usage(&format!("{} is not on this Mac — a playground syncs only with a loopback hub", i.url));
    }
    let port = i.url.rsplit(':').next().and_then(|p| p.trim_end_matches('/').parse::<u16>().ok());
    match port {
        Some(p) if !port_refused(p) => {}
        _ => usage(&format!("{}: that port is never a playground's", i.url)),
    }
    i
}

fn secrets(i: &Info) -> Secrets {
    let bearer = std::fs::read_to_string(&i.bearer_file)
        .unwrap_or_else(|_| usage("the playground's bearer file is missing"))
        .trim()
        .to_string();
    Secrets {
        bearer,
        access_client_secret: String::new(),
    }
}

fn hub_init(dir_raw: &str, args: &[String]) {
    // Judged first, created after: nothing is ever made under ~/Library.
    let dir = playground_dir(dir_raw, false);
    std::fs::create_dir_all(&dir).unwrap_or_else(|e| usage(&format!("{e}")));
    let dir = playground_dir(dir_raw, false);
    let config_dir = dir.join("hub/home/PromptFlow-Sync");
    let config = config_dir.join("config.toml");
    if config.is_file() && dir.join(MARKER).is_file() {
        // Idempotent: the same hub — port, status port, bearer, database — every time, so a
        // simulator already joined to it is not stranded by a re-`up`.
        println!("{}", dir.join("playground.json").display());
        return;
    }
    let empty = std::fs::read_dir(&dir).map(|mut d| d.next().is_none()).unwrap_or(false);
    if !empty {
        usage(&format!("{} is not empty and not a playground — refusing to mark it", dir.display()));
    }
    let flag = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .map(|v| v.parse::<u16>().unwrap_or_else(|_| usage(&format!("{name} wants a port"))))
    };
    let (port, status_port) = match (flag("--port"), flag("--status-port")) {
        (Some(a), Some(b)) => (a, b),
        _ => {
            let p = free_ports(2);
            (p[0], p[1])
        }
    };
    if port_refused(port) || port_refused(status_port) || port == status_port {
        usage("refused port (below 1024, 9000–9010, 9273, 9274, 1420, 5432, 3003, 9013, 54329, 55415, 55491, or the two equal)");
    }
    std::fs::create_dir_all(&config_dir).unwrap();
    let bearer = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let bearer_file = dir.join("hub/bearer");
    std::fs::write(&bearer_file, &bearer).unwrap();
    std::fs::write(
        &config,
        format!(
            "# A playground hub — never the mini's. Loopback only.\n\
             port = {port}\n\
             db_path = \"{}\"\n\
             bearer_token = \"{bearer}\"\n\
             require_access = false\n\
             # Never fetched with require_access = false; pinned anyway, so no path can\n\
             # reach the production hostname.\n\
             access_certs_url = \"http://127.0.0.1:9/\"\n\
             status_bind = \"127.0.0.1\"\n\
             status_port = {status_port}\n",
            config_dir.join("sync.sqlite").display()
        ),
    )
    .unwrap();
    let i = Info {
        url: format!("http://127.0.0.1:{port}"),
        status_url: format!("http://127.0.0.1:{status_port}"),
        bearer_file: bearer_file.display().to_string(),
    };
    std::fs::write(dir.join("playground.json"), serde_json::to_string_pretty(&i).unwrap()).unwrap();
    std::fs::write(dir.join(MARKER), "a sync playground — never Ryan's store\n").unwrap();
    println!("{}", dir.join("playground.json").display());
}

/// Cycle until the client has nothing more to do at once — what the desktop thread's
/// "come back now" does by itself. Exit 3 if 20 rounds do not get there.
fn sync_until_quiet(state: &Mutex<Store>, sec: &Secrets, confirm: bool) {
    let agent = client::agent();
    for round in 0..20 {
        match run_cycle(&agent, state, sec, confirm && round == 0) {
            Ok(c) if !c.come_back_now => return,
            Ok(_) => {}
            Err((CycleError::MassDelete(_), _)) => {
                sync_failed("the hub is holding a large delete — run `sync --confirm-deletes`")
            }
            Err((e, _)) => sync_failed(&format!("{e:?}")),
        }
    }
    sync_failed("still more to do after 20 cycles");
}

fn tick() {
    std::thread::sleep(std::time::Duration::from_millis(2));
}

fn uuid_arg(s: &str) -> uuid::Uuid {
    uuid::Uuid::parse_str(s).unwrap_or_else(|_| usage(&format!("{s:?} is not a node id")))
}

fn one_line(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\n', "\\n").replace('\t', "\\t")
}

/// `adopt`: make a COPY placed at DIR/DEV/promptflow.sqlite (by an attended `sqlite3
/// "file:…?mode=ro" "VACUUM INTO …"`) into a never-configured playground device: every
/// `sync.*` setting, both outboxes, the edit marks, the conflicts list and the retired ids
/// go, and the device id is minted afresh — a copy must never sync as its original.
///
/// It refuses a file with more than one hard link: `canonicalize` sees through a symlink
/// but not a hard link, and a store `ln`'d into the playground from the real one (the same
/// APFS volume) would otherwise have its sync settings, outboxes and marks deleted HERE.
fn adopt(ddir: &Path) {
    let file = ddir.join("promptflow.sqlite");
    if !file.is_file() {
        usage(&format!("place the copy at {} first", file.display()));
    }
    let real = file.canonicalize().unwrap();
    let library = real_home().join("Library");
    if real.starts_with(library.canonicalize().unwrap_or(library)) {
        usage("that file resolves under ~/Library — adopt only a copy");
    }
    {
        use std::os::unix::fs::MetadataExt;
        let links = std::fs::metadata(&real).map(|m| m.nlink()).unwrap_or(0);
        if links != 1 {
            usage(&format!(
                "{} has {links} hard links — it may BE another store, not a copy of one; adopt only a copy (sqlite3 … \"VACUUM INTO …\")",
                real.display()
            ));
        }
    }
    let db = rusqlite::Connection::open(&real).unwrap_or_else(|e| usage(&format!("{e}")));
    db.execute(
        "DELETE FROM settings WHERE substr(key, 1, 5) = 'sync.' OR key IN ('deviceRetired', 'deviceLabel')",
        [],
    )
    .unwrap_or_else(|e| usage(&format!("not a PromptFlow store? {e}")));
    for t in ["outbox", "template_outbox", "sync_edit_marks", "sync_conflicts"] {
        // An older copy may predate a table; the store creates it at open.
        let _ = db.execute(&format!("DELETE FROM {t}"), []);
    }
    drop(db);
}

/// `verify`: the hub's snapshot against this store, per id — EVERY `WireNode` field: parent,
/// position, kind, text, note, the three style-range arrays, completion and `completed_at`,
/// pin, focus position, stage, `prefers_executing`, `created_at` and both clocks (a whole
/// `WireNode` compare, so a field added there is compared with no change here) — then every
/// template, whole (id, name, body, `created_at`, `updated_at`), no tombstones, and no orphan
/// repairs on the status surface. Phase 6's check after a seed: a hub that dropped a note or
/// a `prefersExecuting` on its way through (CLAUDE.md, *A new wire field needs a hub
/// redeploy*) fails it.
fn verify(store: &Store, i: &Info, sec: &Secrets) {
    let agent = client::agent();
    let get = |url: &str, auth: bool| -> serde_json::Value {
        let mut req = agent.get(url);
        if auth {
            req = req.header("Authorization", &format!("Bearer {}", sec.bearer));
        }
        let mut res = req.call().unwrap_or_else(|e| sync_failed(&format!("GET {url}: {e}")));
        res.body_mut().with_config().limit(256 << 20).read_json().unwrap()
    };
    let snap: SnapshotResponse = serde_json::from_value(get(&format!("{}/v1/snapshot", i.url), true)).unwrap();
    let mut problems = Vec::new();
    let local = store.snapshot().nodes;
    let hub: std::collections::HashMap<uuid::Uuid, &promptflow_core::wire::WireNode> =
        snap.nodes.iter().map(|n| (n.id, n)).collect();
    if hub.len() != local.len() {
        problems.push(format!("{} nodes here, {} on the hub", local.len(), hub.len()));
    }
    for n in &local {
        let Some(h) = hub.get(&n.id) else {
            problems.push(format!("{} is not on the hub", n.id));
            continue;
        };
        let here = promptflow_core::wire::WireNode::from(n);
        if here != **h {
            problems.push(format!("{} differs in {}: here {here:?}, hub {h:?}", n.id, differing_fields(&here, h).join(", ")));
        }
    }
    let mut mine = store.templates_wire().unwrap();
    let mut theirs = snap.templates;
    mine.sort_by(|a, b| a.id.cmp(&b.id));
    theirs.sort_by(|a, b| a.id.cmp(&b.id));
    if mine.len() != theirs.len() {
        problems.push(format!("{} templates here, {} on the hub", mine.len(), theirs.len()));
    }
    for t in &mine {
        match theirs.iter().find(|x| x.id == t.id) {
            None => problems.push(format!("template {} is not on the hub", t.id)),
            Some(x) if x != t => problems.push(format!("template {} differs: here {t:?}, hub {x:?}", t.id)),
            Some(_) => {}
        }
    }
    let health = get(&format!("{}/v1/health", i.url), true);
    if health["tombstones"] != 0 {
        problems.push(format!("the hub holds {} tombstones", health["tombstones"]));
    }
    let stats = get(&format!("{}/stats", i.status_url), false);
    if stats["integrity"]["orphan_repairs"] != 0 {
        problems.push(format!("{} orphan repairs", stats["integrity"]["orphan_repairs"]));
    }
    if !problems.is_empty() {
        fail(&problems.join("\n  "));
    }
    println!("verified: {} nodes and {} templates match the hub, field for field", local.len(), mine.len());
}

/// The names of the `WireNode` fields that differ — read off the JSON, so a field added to
/// `WireNode` is named here with no change.
fn differing_fields(a: &promptflow_core::wire::WireNode, b: &promptflow_core::wire::WireNode) -> Vec<String> {
    let (a, b) = (serde_json::to_value(a).unwrap(), serde_json::to_value(b).unwrap());
    let (Some(a), Some(b)) = (a.as_object(), b.as_object()) else { return vec!["?".into()] };
    let mut keys: Vec<&String> = a.keys().chain(b.keys()).collect();
    keys.sort();
    keys.dedup();
    keys.into_iter().filter(|k| a.get(*k) != b.get(*k)).cloned().collect()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if std::env::var_os("PROMPTFLOW_ALLOW_REMOTE_SYNC").is_some() {
        usage("PROMPTFLOW_ALLOW_REMOTE_SYNC is set — a playground never reaches another machine");
    }
    // A namespace of its own, never the production names — and nothing below reads it.
    keychain::init(keychain::Identity::Namespaced("playground".into()));

    let a = |i: usize| args.get(i).map(String::as_str);
    match (a(0), a(1)) {
        (Some("free-ports"), n) => {
            let n = n.and_then(|n| n.parse().ok()).unwrap_or(1);
            for p in free_ports(n) {
                println!("{p}");
            }
            return;
        }
        (Some(dir), Some("hub-init")) => return hub_init(dir, &args[2..]),
        (Some(dir), Some("hub-info")) => {
            let i = info(&playground_dir(dir, true));
            println!("url={}\nstatus_url={}\nbearer_file={}", i.url, i.status_url, i.bearer_file);
            return;
        }
        (Some(_), Some(_)) => {}
        _ => usage("see the header of examples/sync_playground.rs"),
    }
    let dir = playground_dir(&args[0], true);
    let i = info(&dir);
    let dev = args[1].as_str();
    let ddir = device_dir(&dir, dev);
    let cmd = a(2).unwrap_or_else(|| usage("a command"));
    let rest = &args[3.min(args.len())..];
    std::fs::create_dir_all(&ddir).unwrap();

    if cmd == "adopt" {
        adopt(&ddir);
    }
    let store = Store::open(&ddir.join("promptflow.sqlite")).unwrap_or_else(|e| usage(&e));
    let state = Mutex::new(store);
    let sec = secrets(&i);
    let with = |f: &mut dyn FnMut(&mut Store)| f(&mut state.lock().unwrap());
    let arg = |k: usize| rest.get(k).map(String::as_str).unwrap_or_else(|| usage("missing argument"));

    match cmd {
        "init" | "adopt" => {
            let label = rest.iter().position(|x| x == "--label").and_then(|k| rest.get(k + 1)).cloned();
            let welcome = rest.iter().any(|x| x == "--welcome");
            let order: Vec<uuid::Uuid> = rest
                .iter()
                .position(|x| x == "--focus-order")
                .and_then(|k| rest.get(k + 1))
                .map(|f| {
                    let raw = std::fs::read_to_string(f).unwrap_or_else(|e| usage(&format!("{f}: {e}")));
                    serde_json::from_str::<Vec<String>>(&raw)
                        .unwrap_or_else(|e| usage(&format!("{f}: a JSON array of node ids: {e}")))
                        .iter()
                        .filter_map(|s| uuid::Uuid::parse_str(s).ok())
                        .collect()
                })
                .unwrap_or_default();
            with(&mut |s| {
                s.set_server(&i.url, "").unwrap_or_else(|e| usage(&e));
                s.device_id().unwrap();
                s.set_setting(client::LABEL_KEY, label.as_deref().unwrap_or(dev)).unwrap();
                if welcome && s.is_empty() {
                    s.insert_tree(promptflow_tauri_lib::seed::welcome_tree()).unwrap();
                }
                s.seed_templates().unwrap();
                s.migrate_focus_order(&order).unwrap();
            });
            println!("{dev}: {}", ddir.join("promptflow.sqlite").display());
        }
        "seed" => {
            let phase = state.lock().unwrap().sync_phase();
            client::configure_seed(&client::agent(), &state, &sec, phase).unwrap_or_else(|e| usage(&e));
            sync_until_quiet(&state, &sec, false);
        }
        "join" => {
            let phase = state.lock().unwrap().sync_phase();
            client::configure_join(&client::agent(), &state, &sec, phase, &ddir.join("Archive"))
                .unwrap_or_else(|e| usage(&e));
            sync_until_quiet(&state, &sec, false);
        }
        "leave" => with(&mut |s| {
            let p = s.sync_phase();
            s.configure_sync(p, SyncTarget::Leave).unwrap_or_else(|e| usage(&e));
        }),
        "add" => {
            // `add TEXT` (a root) or `add --parent ID TEXT` (its last child).
            let (parent, text) = if arg(0) == "--parent" {
                (Some(uuid_arg(arg(1))), arg(2).to_string())
            } else {
                (None, arg(0).to_string())
            };
            let mut id = None;
            with(&mut |s| {
                let (_, out) = match parent {
                    Some(p) => s
                        .append_child(p, promptflow_core::NodeKind::BulletPoint)
                        .unwrap_or_else(|e| usage(&e)),
                    None => s.append_root(promptflow_core::NodeKind::BulletPoint).unwrap(),
                };
                let n = out.new_node.unwrap();
                s.set_text(n, text.clone(), None, None, None).unwrap();
                id = Some(n);
            });
            tick();
            println!("{}", id.unwrap());
        }
        "add-tree" => {
            // N leaf children under PARENT — enough nodes for the hub's mass-delete
            // tripwire (max(50, live / 5)) in Phase 8's simulator check.
            let parent = uuid_arg(arg(0));
            let n: usize = arg(1).parse().unwrap_or_else(|_| usage("a count"));
            with(&mut |s| {
                for i in 1..=n {
                    let (_, out) = s
                        .append_child(parent, promptflow_core::NodeKind::BulletPoint)
                        .unwrap_or_else(|e| usage(&e));
                    s.set_text(out.new_node.unwrap(), format!("child {i}"), None, None, None).unwrap();
                }
            });
            tick();
        }
        "edit" => {
            let (id, text) = (uuid_arg(arg(0)), arg(1).to_string());
            with(&mut |s| {
                s.set_text(id, text.clone(), None, None, None).unwrap_or_else(|e| usage(&e));
            });
            tick();
        }
        "note" => {
            let (id, note) = (uuid_arg(arg(0)), arg(1).to_string());
            with(&mut |s| {
                s.set_note(id, note.clone()).unwrap_or_else(|e| usage(&e));
            });
            tick();
        }
        "bold" => {
            // The whole text, bold — a content change that touches neither text nor note.
            let id = uuid_arg(arg(0));
            with(&mut |s| {
                let text = s.get(id).map(|n| n.text.clone()).unwrap_or_else(|| usage("no such node"));
                let len = text.encode_utf16().count() as i64;
                s.set_text(id, text, Some(vec![0, len]), None, None).unwrap_or_else(|e| usage(&e));
            });
            tick();
        }
        "complete" => {
            let id = uuid_arg(arg(0));
            with(&mut |s| {
                if !s.get(id).is_some_and(|n| n.is_completed) {
                    s.toggle_completed(id).unwrap_or_else(|e| usage(&e));
                }
            });
            tick();
        }
        "sync" => sync_until_quiet(&state, &sec, rest.iter().any(|x| x == "--confirm-deletes")),
        "show" => with(&mut |s| {
            for root in s.roots() {
                for id in s.descendants(root) {
                    let n = s.get(id).unwrap();
                    println!("{id}\t{}\t{}", n.is_completed, one_line(&n.text));
                }
            }
        }),
        "templates" => with(&mut |s| {
            for t in s.templates() {
                println!("{}\t{}", t.id, one_line(&t.name));
            }
        }),
        "conflicts" => with(&mut |s| {
            for c in s.conflicts().unwrap() {
                println!("{}\t{}\t{}\t{}", c.id, c.cause, c.record_id, one_line(&c.lost_text));
            }
        }),
        "dismiss" => {
            let id: i64 = arg(0).parse().unwrap_or_else(|_| usage("a conflict id"));
            with(&mut |s| {
                if !s.dismiss_conflict(id).unwrap() {
                    fail(&format!("no conflict {id}"));
                }
            });
        }
        "expect-text" => {
            let (id, want) = (uuid_arg(arg(0)), arg(1));
            let got = state.lock().unwrap().get(id).map(|n| n.text.clone());
            if got.as_deref() != Some(want) {
                fail(&format!("{dev}: {id} reads {got:?}, expected {want:?}"));
            }
        }
        "expect-completed" => {
            let (id, want) = (uuid_arg(arg(0)), arg(1) == "true");
            let got = state.lock().unwrap().get(id).map(|n| n.is_completed);
            if got != Some(want) {
                fail(&format!("{dev}: {id} completed {got:?}, expected {want}"));
            }
        }
        "expect-conflict" => {
            let (id, lost) = (arg(0), arg(1));
            let cause = rest.get(2).map(String::as_str);
            let list = state.lock().unwrap().conflicts().unwrap();
            let hit = list.iter().any(|c| {
                c.record_id == id && c.lost_text == lost && cause.is_none_or(|k| c.cause == k)
            });
            if !hit {
                let have: Vec<String> = list.iter().map(|c| format!("{} {} {:?}", c.cause, c.record_id, c.lost_text)).collect();
                fail(&format!("{dev}: no {} entry keeping {lost:?} for {id}; the list holds {have:?}", cause.unwrap_or("any")));
            }
        }
        "expect-conflicts" => {
            let want: i64 = arg(0).parse().unwrap_or_else(|_| usage("a count"));
            let got = state.lock().unwrap().conflict_count();
            if got != want {
                fail(&format!("{dev}: {got} conflicts kept, expected {want}"));
            }
        }
        "expect-gone" => {
            let id = uuid_arg(arg(0));
            if state.lock().unwrap().get(id).is_some() {
                fail(&format!("{dev}: {id} is still in the outline"));
            }
        }
        "expect-pending" => {
            let want: i64 = arg(0).parse().unwrap_or_else(|_| usage("a count"));
            let got = state.lock().unwrap().pending_count();
            if got != want {
                fail(&format!("{dev}: {got} pending, expected {want}"));
            }
        }
        "expect-phase" => {
            let got = format!("{:?}", state.lock().unwrap().sync_phase());
            if got != arg(0) {
                fail(&format!("{dev}: phase {got}, expected {}", arg(0)));
            }
        }
        "verify" => verify(&state.lock().unwrap(), &i, &sec),
        "pair-code" => {
            use promptflow_tauri_lib::pairing;
            let issued = client::pairing_code_for(&client::agent(), &state, &sec, promptflow_core::now_ms())
                .unwrap_or_else(|e| usage(&e));
            let flag = |name: &str| rest.iter().position(|x| x == name).map(|k| rest.get(k + 1).cloned());
            let recode = |code: &str, f: &dyn Fn(&mut pairing::Payload)| {
                let mut p = pairing::decode(code).unwrap_or_else(|e| usage(&e.to_string()));
                f(&mut p);
                pairing::encode(&p)
            };
            let mut code = issued.code;
            if rest.iter().any(|x| x == "--wrong-bearer") {
                code = recode(&code, &|p| p.b = format!("wrong-{}", uuid::Uuid::new_v4().simple()));
            }
            if let Some(h) = flag("--hub-id") {
                let h = h.unwrap_or_else(|| usage("--hub-id wants an id"));
                code = recode(&code, &|p| p.h = h.clone());
            }
            if let Some(u) = flag("--url") {
                let u = u.unwrap_or_else(|| usage("--url wants a URL"));
                code = recode(&code, &|p| p.u = u.clone());
            }
            if rest.iter().any(|x| x == "--tamper") {
                // One base32 character in the middle, changed to another.
                let mut b = code.into_bytes();
                let mid = b.len() / 2;
                b[mid] = if b[mid] == b'a' { b'b' } else { b'a' };
                code = String::from_utf8(b).unwrap();
            }
            println!("{code}");
        }
        "wait" => {
            use promptflow_tauri_lib::live::{Outcome, LIVE_MARGIN, LIVE_WAIT_SECS};
            let secs = flag_value(rest, "--secs")
                .map(|v| v.parse::<u32>().unwrap_or_else(|_| usage("--secs wants whole seconds")))
                .unwrap_or(LIVE_WAIT_SECS);
            let (cfg, since) = {
                let mut s = state.lock().unwrap();
                let cfg = client::config_of(&mut s, &sec).unwrap_or_else(|e| usage(&e));
                (cfg, s.sync_cursor().unwrap_or(0))
            };
            let t = std::time::Instant::now();
            let outcome = client::live_wait_once(&client::agent(), &cfg, since, secs, LIVE_MARGIN);
            let ms = t.elapsed().as_millis();
            match outcome {
                Outcome::Changed { latest_seq } => println!("changed {ms} latestSeq={latest_seq}"),
                Outcome::Quiet => println!("quiet {ms}"),
                other => {
                    match other {
                        Outcome::NotOffered => println!("not-offered"),
                        Outcome::Refused => println!("refused"),
                        Outcome::Busy => println!("busy"),
                        _ => println!("failed {ms}"),
                    }
                    exit(3)
                }
            }
        }
        "live-run" => {
            use promptflow_tauri_lib::live::Outcome;
            use std::time::Duration;
            let secs: u64 = arg(0).parse().unwrap_or_else(|_| usage("live-run SECS"));
            let switch = match flag_value(rest, "--switch").as_deref() {
                None | Some("on") => true,
                Some("off") => false,
                Some(v) => usage(&format!("--switch on|off, not {v:?}")),
            };
            let mut schedule = client::Schedule::DESKTOP;
            match flag_value(rest, "--poll").as_deref() {
                None => {}
                Some("none") => schedule.poll = None,
                Some(n) => schedule.poll = Some(Duration::from_secs(n.parse().unwrap_or_else(|_| usage("--poll N|none")))),
            }
            if let Some(g) = flag_value(rest, "--grace") {
                schedule.grace = Duration::from_secs(g.parse().unwrap_or_else(|_| usage("--grace N")));
            }
            let r = client::run_headless(&state, &sec, schedule, switch, true, Duration::from_secs(secs));
            let count = |f: &dyn Fn(&Outcome) -> bool| r.outcomes.iter().filter(|o| f(o)).count();
            println!(
                "cycles={} waits={} woken={} quiet={} failed={} max_alive={} shown={}",
                r.cycles,
                r.waits,
                count(&|o| matches!(o, Outcome::Changed { .. })),
                count(&|o| matches!(o, Outcome::Quiet)),
                count(&|o| !matches!(o, Outcome::Changed { .. } | Outcome::Quiet)),
                r.max_alive,
                client::LiveShown::name(r.shown)
            );
        }
        other => usage(&format!("unknown command {other:?}")),
    }
}

/// `--name VALUE`'s value, when `--name` is given.
fn flag_value(rest: &[String], name: &str) -> Option<String> {
    let k = rest.iter().position(|x| x == name)?;
    Some(rest.get(k + 1).cloned().unwrap_or_else(|| usage(&format!("{name} wants a value"))))
}
