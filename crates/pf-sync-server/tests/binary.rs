//! The BUILT `promptflow-sync` binary — what only a real process shows: the exit codes
//! `--check-config` hands `scripts/sync-deploy.sh`, the status listener's life beside
//! the sync listener (started after it, never waited on, retried, never fatal), and a live
//! update's held wait (Phase 14) across a client that goes away, SIGINT and SIGKILL.
//!
//! Every hub here runs on loopback ports the OS chose, over a temp HOME, with
//! `require_access = false`. Nothing reaches the network.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_promptflow-sync");
const BEARER: &str = "binary-test-bearer-0123456789abcdef0123456789abcdef";

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir(tag: &str) -> TempDir {
    let p = std::env::temp_dir().join(format!("pf-hub-bin-{tag}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&p).unwrap();
    TempDir(p)
}

/// A config in `dir`, its database beside it. `body` replaces the default bearer line when
/// it carries its own.
fn write_config(dir: &Path, body: &str) -> PathBuf {
    let cfg = dir.join("config.toml");
    let bearer = if body.contains("bearer_token") {
        String::new()
    } else {
        format!("bearer_token = \"{BEARER}\"\n")
    };
    std::fs::write(
        &cfg,
        format!(
            "{bearer}require_access = false\ndb_path = \"{}\"\n{body}\n",
            dir.join("sync.sqlite").display()
        ),
    )
    .unwrap();
    cfg
}

fn check_config(dir: &Path, cfg: &Path) -> (i32, String) {
    let out = Command::new(BIN)
        .arg("--check-config")
        .env("HOME", dir)
        .env("PF_SYNC_CONFIG", cfg)
        .output()
        .unwrap();
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    (out.status.code().unwrap_or(-1), text)
}

/// `--check-config` is what stands between a config edit and a restart: 0 good, 1 the hub
/// would not start (it would exit 0 and launchd would never restart it — a silent outage),
/// 2 the hub would run with a status listener dropped. It opens no database.
#[test]
fn check_config_says_whether_the_hub_would_start_and_opens_no_database() {
    let dir = temp_dir("check");
    let d = &dir.0;
    for (name, body, want) in [
        ("the old shape (August's keys only)", "port = 9273", 0),
        ("status on loopback and a tailnet address", "status_bind = [\"127.0.0.1\", \"100.71.221.96\"]\nstatus_port = 9274", 0),
        ("the status listener off", "status_port = 0", 0),
        ("a misspelt key", "status_bnd = \"127.0.0.1\"", 1),
        ("a weak bearer", "bearer_token = \"short\"", 1),
        ("TOML that does not parse", "status_bind = [", 1),
        ("every interface", "status_bind = \"0.0.0.0\"", 2),
        ("a SPARC port", "status_port = 9005", 2),
        ("the sync port", "port = 9300\nstatus_port = 9300", 2),
        ("the sync port on the DEFAULT status port", "port = 9274", 2),
        ("a port that is a string", "status_port = \"9274\"", 2),
    ] {
        let cfg = write_config(d, body);
        let (code, text) = check_config(d, &cfg);
        assert_eq!(code, want, "{name}: {text}");
    }
    let (code, text) = check_config(d, &d.join("no-such-config.toml"));
    assert_eq!(code, 1, "a missing file: {text}");
    assert!(!d.join("sync.sqlite").exists(), "--check-config must never open the database");
}

/// Ports nothing is using, chosen while holding ALL of them (a status port equal to the
/// sync port is refused), never handed out twice in this process — a port is released here
/// and bound by the hub a moment later, and a parallel test must not be given it in
/// between — and below the ephemeral range (49152–65535 on macOS), where no outgoing
/// connection takes one as its source port (see the e2e suite's `free_ports`).
fn free_ports(n: usize) -> Vec<u16> {
    static ISSUED: Mutex<Vec<u16>> = Mutex::new(Vec::new());
    let mut issued = ISSUED.lock().unwrap();
    let mut held: Vec<std::net::TcpListener> = Vec::new();
    while held.len() < n {
        let r = u16::from_le_bytes([uuid::Uuid::new_v4().as_bytes()[0], uuid::Uuid::new_v4().as_bytes()[1]]);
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
    held.iter().map(|l| l.local_addr().unwrap().port()).collect()
}

struct HubProc {
    child: Child,
    lines: Arc<Mutex<Vec<String>>>,
    sync_port: u16,
    _dir: TempDir,
}

impl Drop for HubProc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl HubProc {
    fn start(tag: &str, sync_port: u16, status: &str) -> HubProc {
        let dir = temp_dir(tag);
        let cfg = write_config(&dir.0, &format!("port = {sync_port}\n{status}"));
        let mut child = Command::new(BIN)
            .env("HOME", &dir.0)
            .env("PF_SYNC_CONFIG", &cfg)
            .env("RUST_LOG", "info")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = Arc::new(Mutex::new(Vec::new()));
        for stream in [
            Box::new(child.stdout.take().unwrap()) as Box<dyn std::io::Read + Send>,
            Box::new(child.stderr.take().unwrap()),
        ] {
            let lines = lines.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    eprintln!("[hub] {line}");
                    lines.lock().unwrap().push(line);
                }
            });
        }
        HubProc {
            child,
            lines,
            sync_port,
            _dir: dir,
        }
    }

    fn wait_for(&self, needle: &str, within: Duration) -> bool {
        let start = Instant::now();
        while start.elapsed() < within {
            if self.lines.lock().unwrap().iter().any(|l| l.contains(needle)) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn running(&mut self) -> bool {
        self.child.try_wait().unwrap().is_none()
    }

    fn lines_with(&self, needle: &str) -> Vec<String> {
        self.lines.lock().unwrap().iter().filter(|l| l.contains(needle)).cloned().collect()
    }
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .new_agent()
}

/// The status code a GET answers with (0 = no answer at all).
fn status_of(url: &str) -> u16 {
    match agent().get(url).call() {
        Ok(r) => r.status().as_u16(),
        Err(ureq::Error::StatusCode(c)) => c,
        Err(_) => 0,
    }
}

fn json_of(url: &str) -> serde_json::Value {
    let text = agent().get(url).call().unwrap().body_mut().read_to_string().unwrap();
    serde_json::from_str(&text).unwrap()
}

/// An address on the tailnet's range that this machine does not have: binding it fails
/// with "can't assign requested address", exactly as the mini's does while Tailscale is
/// still coming up at boot.
fn absent_tailnet_address() -> String {
    for a in ["100.127.255.254", "100.100.254.253", "100.64.254.252"] {
        if let Err(e) = std::net::TcpListener::bind((a, 0)) {
            if e.kind() == std::io::ErrorKind::AddrNotAvailable {
                return a.to_string();
            }
        }
    }
    panic!("every candidate tailnet address exists here");
}

/// The sync listener must never wait for the status listener: with a status address that
/// does not exist (yet), sync answers at once, and the status task keeps retrying.
#[test]
fn the_sync_port_answers_while_the_status_address_does_not_exist() {
    let [sync, status] = free_ports(2)[..] else { unreachable!() };
    let addr = absent_tailnet_address();
    let mut hub = HubProc::start(
        "noaddr",
        sync,
        &format!("status_bind = \"{addr}\"\nstatus_port = {status}"),
    );
    assert!(
        hub.wait_for("promptflow-sync listening on", Duration::from_secs(20)),
        "the sync listener waited for the status address"
    );
    assert_eq!(status_of(&format!("http://127.0.0.1:{}/v1/health", hub.sync_port)), 401);
    assert!(hub.wait_for(&format!("status surface cannot bind {addr}:{status}"), Duration::from_secs(5)));
    assert!(hub.running(), "a status address that does not exist never stops the hub");
}

/// A taken status port is retried (1 s, doubling) and bound once it frees; the status
/// listener's log line never says "listening on" — that phrase is the sync listener's, and
/// the harnesses wait for it.
#[test]
fn a_held_status_port_is_retried_until_it_frees() {
    let [sync, status] = free_ports(2)[..] else { unreachable!() };
    let squatter = std::net::TcpListener::bind(("127.0.0.1", status)).unwrap();
    let mut hub = HubProc::start("held", sync, &format!("status_bind = \"127.0.0.1\"\nstatus_port = {status}"));
    assert!(hub.wait_for("promptflow-sync listening on", Duration::from_secs(20)));
    assert!(hub.wait_for(&format!("status surface cannot bind 127.0.0.1:{status}"), Duration::from_secs(5)));
    drop(squatter);
    assert!(
        hub.wait_for(&format!("status surface bound to 127.0.0.1:{status}"), Duration::from_secs(15)),
        "the status port was never retried"
    );
    let h = json_of(&format!("http://127.0.0.1:{status}/health"));
    assert_eq!((h["service"].as_str(), h["database"].as_str()), (Some("ok"), Some("ok")));
    assert!(hub.running());
    let listening = hub.lines_with("listening on");
    assert_eq!(listening.len(), 1, "{listening:?}");
    assert!(listening[0].contains("promptflow-sync listening on"));
}

/// A wrong status value is one warning and one dropped listener — never an exit (under
/// launchd's `SuccessfulExit: false` an exit is a silent sync outage).
#[test]
fn a_bad_status_value_never_stops_the_hub() {
    let [sync, status] = free_ports(2)[..] else { unreachable!() };
    let mut hub = HubProc::start(
        "badvalue",
        sync,
        &format!("status_bind = [\"127.0.0.1\", 42, \"0.0.0.0\", \"nonsense\"]\nstatus_port = {status}"),
    );
    assert!(hub.wait_for("promptflow-sync listening on", Duration::from_secs(20)));
    assert!(hub.wait_for(&format!("status surface bound to 127.0.0.1:{status}"), Duration::from_secs(10)));
    assert_eq!(status_of(&format!("http://127.0.0.1:{status}/stats")), 200);
    assert_eq!(hub.lines_with("that listener is dropped").len(), 3);
    assert!(hub.running());

    let [sync] = free_ports(1)[..] else { unreachable!() };
    let mut hub = HubProc::start("badport", sync, "status_port = \"nope\"");
    assert!(hub.wait_for("promptflow-sync listening on", Duration::from_secs(20)));
    assert!(hub.wait_for("no status listener", Duration::from_secs(5)));
    assert_eq!(status_of(&format!("http://127.0.0.1:{sync}/v1/health")), 401);
    assert!(hub.running());
}

/// `promptflow-sync --mark-restored`, run by hand as step 3 of a restore: on a database
/// that is not there it exits 1, says so, and creates nothing (it used to create a fresh
/// hub — a new identity, so a reset — and say "restore generation is now 1"); on a config
/// it cannot load it exits 1 too, never the 0 that would read as "marked"; on the restored
/// file it exits 0 with the generation.
#[test]
fn mark_restored_exits_1_on_a_missing_database_and_creates_nothing() {
    let dir = temp_dir("mark");
    let d = &dir.0;
    let cfg = write_config(d, "port = 9300");
    let run = |cfg: &Path| {
        let out = Command::new(BIN)
            .arg("--mark-restored")
            .env("HOME", d)
            .env("PF_SYNC_CONFIG", cfg)
            .output()
            .unwrap();
        (
            out.status.code().unwrap_or(-1),
            format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)),
        )
    };
    let (code, text) = run(&cfg);
    assert_eq!(code, 1, "{text}");
    assert!(text.contains("no database at"), "{text}");
    assert!(!d.join("sync.sqlite").exists(), "a missing database must never be created");

    let (code, text) = run(&d.join("no-such-config.toml"));
    assert_eq!(code, 1, "an unreadable config is not a success: {text}");

    // The real thing: a hub's database, as a first start makes it.
    drop(pf_sync_server::hub::Hub::open(&d.join("sync.sqlite")).unwrap());
    let (code, text) = run(&cfg);
    assert_eq!(code, 0, "{text}");
    assert!(text.contains("restore generation is now"), "{text}");
}

/// A sync `port = 9274` with no status keys: the DEFAULT status port IS the sync port, so
/// there is no status listener — one warning naming the default, and never a status bind
/// retried on EADDRINUSE for as long as the hub runs (which is what it did while the
/// sync-port refusal sat only on an explicit `status_port`). Sync answers as ever.
#[test]
fn the_default_status_port_on_the_sync_port_is_refused_not_retried() {
    // The case needs the sync port to BE the default status port.
    if std::net::TcpListener::bind(("127.0.0.1", 9274)).is_err() {
        eprintln!("127.0.0.1:9274 is in use on this machine — this case cannot be run here");
        return;
    }
    let mut hub = HubProc::start("default-on-sync", 9274, "");
    assert!(hub.wait_for("promptflow-sync listening on", Duration::from_secs(20)));
    // Long enough for the old behaviour's first retries (1 s, then 2 s).
    std::thread::sleep(Duration::from_millis(3500));
    let retried = hub.lines_with("status surface cannot bind");
    assert!(retried.is_empty(), "a status listener retried EADDRINUSE on the sync port: {retried:?}");
    assert!(
        !hub.lines_with("status_port 9274 (the default) is refused (it is the sync port)").is_empty(),
        "the clash must be said"
    );
    assert_eq!(status_of("http://127.0.0.1:9274/v1/health"), 401, "sync answers");
    assert!(hub.running());
}

// MARK: - Phase 14: a held wait in a real process
//
// Every hub here gets an explicit status port from `free_ports` — never the default 9274.

/// A hub with its status listener on a port of its own, both up.
fn live_hub(tag: &str) -> (HubProc, u16) {
    let [sync, status] = free_ports(2)[..] else { unreachable!() };
    let hub = HubProc::start(tag, sync, &format!("status_bind = \"127.0.0.1\"\nstatus_port = {status}"));
    assert!(hub.wait_for("promptflow-sync listening on", Duration::from_secs(20)));
    assert!(hub.wait_for(&format!("status surface bound to 127.0.0.1:{status}"), Duration::from_secs(10)));
    (hub, status)
}

/// A raw request on its own connection, sent and left unread. `tail` ends the head
/// (`"\r\n"`), or is empty to leave the request unfinished.
fn send_wait(port: u16, device: &str, close: bool, tail: &str) -> TcpStream {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let connection = if close { "Connection: close\r\n" } else { "" };
    write!(
        s,
        "GET /v1/wait?since=0&device={device}&wait=50 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {BEARER}\r\n{connection}{tail}"
    )
    .unwrap();
    s
}

fn live_connections(status: u16) -> i64 {
    json_of(&format!("http://127.0.0.1:{status}/stats"))["requests"]["live_connections"]
        .as_i64()
        .unwrap()
}

fn until(within: Duration, mut f: impl FnMut() -> bool) -> bool {
    let start = Instant::now();
    loop {
        if f() {
            return true;
        }
        if start.elapsed() >= within {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn sigint(hub: &HubProc) {
    // SAFETY: a plain kill(2) of our own child.
    assert_eq!(unsafe { libc::kill(hub.child.id() as libc::pid_t, libc::SIGINT) }, 0);
}

/// The process's exit, waited for up to `within`.
fn exited_within(hub: &mut HubProc, within: Duration) -> Option<std::process::ExitStatus> {
    let start = Instant::now();
    loop {
        if let Some(status) = hub.child.try_wait().unwrap() {
            return Some(status);
        }
        if start.elapsed() >= within {
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Everything the server sends on `s` until it closes or `within` passes.
fn read_all(s: &mut TcpStream, within: Duration) -> String {
    s.set_read_timeout(Some(within)).unwrap();
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

/// D14.6: a client that goes away mid-hold — a socket dropped, as an app suspended or killed
/// — has its handler dropped by hyper, and the guard puts the gauge back at once.
#[test]
fn a_held_wait_whose_client_goes_away_is_released() {
    let (hub, status) = live_hub("waitgone");
    assert_eq!(live_connections(status), 0);
    let s = send_wait(hub.sync_port, "gone", false, "\r\n");
    assert!(until(Duration::from_secs(5), || live_connections(status) == 1), "the wait was never held");
    drop(s);
    assert!(
        until(Duration::from_secs(1), || live_connections(status) == 0),
        "a wait whose client went away was still held a second later"
    );
}

/// D14.8: SIGINT ends every hold at once with a 503, so axum's graceful drain — which has no
/// timeout — never waits up to 50 s for one; the process exits 0 within 2 s.
#[test]
fn sigint_with_a_wait_held_exits_within_two_seconds() {
    let (mut hub, status) = live_hub("waitint");
    let mut s = send_wait(hub.sync_port, "held", true, "\r\n");
    assert!(until(Duration::from_secs(5), || live_connections(status) == 1), "the wait was never held");
    sigint(&hub);
    let answer = read_all(&mut s, Duration::from_secs(3));
    assert!(answer.starts_with("HTTP/1.1 503"), "{answer}");
    assert!(answer.contains("the hub is restarting"), "{answer}");
    let code = exited_within(&mut hub, Duration::from_secs(2)).expect("the hub was still running 2 s after SIGINT");
    assert!(code.success(), "{code:?}");
}

/// SIGKILL mid-hold (what launchd's stop amounts to) leaves nothing listening: the held
/// client sees its connection end, and neither port answers.
#[test]
fn sigkill_mid_hold_leaves_nothing_listening() {
    let (mut hub, status) = live_hub("waitkill");
    let mut s = send_wait(hub.sync_port, "held", true, "\r\n");
    assert!(until(Duration::from_secs(5), || live_connections(status) == 1), "the wait was never held");
    hub.child.kill().unwrap();
    hub.child.wait().unwrap();
    let answer = read_all(&mut s, Duration::from_secs(3));
    assert!(!answer.starts_with("HTTP/1.1 200"), "a killed hub answered: {answer}");
    for port in [hub.sync_port, status] {
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err(), "something still listens on {port}");
    }
}

/// D14.8: a graceful shutdown with a wait's request HALF-READ on a keep-alive connection when
/// SIGINT lands still exits within 2 s — the real process's exit, and only that. On this hyper
/// the late request is never served (graceful shutdown closes a connection whose next request
/// head is still being read), so this test cannot see platform m1: `close()` written as
/// `send(true)` passes it, and nothing is asserted about the answer (it is printed). m1 — a
/// wait arriving after `close()` sees the closing flag STORED (a `send` with no hold subscribed
/// stores nothing) and answers 503 at once — is held by scenario w26 and
/// `live::a_close_before_the_hold_subscribes_answers_at_once`, which fail under that mutation.
#[test]
fn a_new_wait_on_a_keep_alive_connection_after_sigint_exits_within_two_seconds() {
    let (mut hub, _status) = live_hub("waitlate");
    // A keep-alive connection, with a request already answered on it.
    let mut s = TcpStream::connect(("127.0.0.1", hub.sync_port)).unwrap();
    write!(s, "GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {BEARER}\r\n\r\n").unwrap();
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        s.read_exact(&mut byte).unwrap();
        head.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&head).to_lowercase();
    assert!(head.starts_with("http/1.1 200"), "{head}");
    let len: usize = head
        .lines()
        .find_map(|l| l.strip_prefix("content-length:"))
        .expect("a content length")
        .trim()
        .parse()
        .unwrap();
    let mut body = vec![0u8; len];
    s.read_exact(&mut body).unwrap();
    // The next request's head, all but its last line ending: being read when the signal lands.
    write!(
        s,
        "GET /v1/wait?since=0&device=late&wait=50 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {BEARER}\r\n"
    )
    .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    sigint(&hub);
    std::thread::sleep(Duration::from_millis(300));
    let _ = s.write_all(b"\r\n");
    let code = exited_within(&mut hub, Duration::from_secs(2)).expect("the hub was still running 2 s after SIGINT");
    assert!(code.success(), "{code:?}");
    let answer = read_all(&mut s, Duration::from_secs(1));
    eprintln!("the late wait's connection read: {:?}", answer.lines().next());
}

// MARK: - Phase 14: `scripts/sync-status.sh` against a real hub (step 14.3, design-p14 §4.3.4)
//
// The script runs as Ryan runs it, but only ever at LOCAL hubs: `--stats` at this hub's
// status port, and the tunnel half (`--probe-wait`, the identity line) with PF_SYNC_URL at
// this hub's sync port and PF_SYNC_BEARER — so the production branch, and with it the
// Keychain, is never reached; a `security` stub first on PATH fails the run if it were.

/// The script, run with `args` and `env` and a PATH whose `security` refuses to run.
fn sync_status(args: &[&str], env: &[(&str, String)]) -> (i32, String) {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let stubs = temp_dir("status-stubs");
    let stub = stubs.0.join("security");
    std::fs::write(&stub, "#!/bin/bash\necho 'sync-status test: security must never run' >&2\nexit 99\n").unwrap();
    std::fs::set_permissions(&stub, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let mut cmd = Command::new("/bin/bash");
    cmd.arg(repo.join("scripts/sync-status.sh"))
        .args(args)
        .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", stubs.0.display()))
        .env("TZ", "UTC");
    for k in ["PF_SYNC_URL", "PF_SYNC_STATUS_URL", "PF_SYNC_BEARER", "PF_SYNC_CLIENT_ID", "PF_SYNC_CLIENT_SECRET", "PF_PROBE_WAIT_SECS"] {
        cmd.env_remove(k);
    }
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd.output().unwrap();
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    eprintln!("--- sync-status.sh {args:?} (exit {:?})\n{text}", out.status.code());
    assert!(!text.contains("security must never run"), "the Keychain was reached for: {text}");
    (out.status.code().unwrap_or(-1), text)
}

/// The line of `text` that starts with `label`.
fn line_of<'a>(text: &'a str, label: &str) -> &'a str {
    text.lines().find(|l| l.trim_start().starts_with(label)).unwrap_or_else(|| panic!("no `{label}` line in:\n{text}"))
}

/// A push of one new node from `device`, through the sync port.
fn push_one(port: u16, device: &str, text: &str) {
    let now = promptflow_core::model::now_ms();
    let node = promptflow_core::wire::WireNode {
        id: uuid::Uuid::new_v4(),
        parent: None,
        position: 0,
        text: text.into(),
        note: String::new(),
        kind: promptflow_core::model::NodeKind::BulletPoint,
        is_completed: false,
        is_highlighted: false,
        stage: Default::default(),
        prefers_executing: false,
        focus_position: None,
        bold_ranges: vec![],
        italic_ranges: vec![],
        underline_ranges: vec![],
        created_at: now,
        updated_at: now,
        structure_updated_at: now,
        completed_at: None,
    };
    let body = serde_json::to_string(&promptflow_core::wire::PushRequest {
        protocol_version: promptflow_core::wire::PROTOCOL_VERSION,
        device_id: device.into(),
        ops: vec![promptflow_core::wire::WireOp::upsert(node)],
        template_ops: vec![],
    })
    .unwrap();
    let r = agent()
        .post(&format!("http://127.0.0.1:{port}/v1/push?label=Mac"))
        .header("authorization", &format!("Bearer {BEARER}"))
        .header("content-type", "application/json")
        .send(body.as_str())
        .unwrap();
    assert_eq!(r.status().as_u16(), 200);
}

/// One authenticated GET to the sync port, its status.
fn sync_get(port: u16, path_and_query: &str) -> u16 {
    match agent()
        .get(&format!("http://127.0.0.1:{port}{path_and_query}"))
        .header("authorization", &format!("Bearer {BEARER}"))
        .call()
    {
        Ok(r) => r.status().as_u16(),
        Err(ureq::Error::StatusCode(c)) => c,
        Err(e) => panic!("{path_and_query}: {e}"),
    }
}

/// What a canned endpoint does with a request.
#[derive(Clone)]
enum Canned {
    /// Answer at once with this status and JSON body.
    Answer(u16, String),
    /// Read the request, then close the connection after this long without a byte.
    Cut(Duration),
}

/// A loopback server answering each path (the request target up to `?`) as `routes` says —
/// 404 for any other — standing in for a hub the tests cannot run: v0.2.0's shapes, an edge
/// that cuts a held request or answers 524. Its port comes from `free_ports`.
fn canned(routes: Vec<(&'static str, Canned)>) -> u16 {
    let [port] = free_ports(1)[..] else { unreachable!() };
    let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut s) = conn else { continue };
            let routes = routes.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(s.try_clone().unwrap());
                let mut first = String::new();
                if reader.read_line(&mut first).is_err() {
                    return;
                }
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).map_or(true, |n| n == 0) || h == "\r\n" {
                        break;
                    }
                }
                let target = first.split_whitespace().nth(1).unwrap_or("");
                let path = target.split('?').next().unwrap_or("");
                let action = routes.iter().find(|(p, _)| *p == path).map(|(_, a)| a.clone());
                let (status, body) = match action {
                    Some(Canned::Cut(after)) => {
                        std::thread::sleep(after);
                        return;
                    }
                    Some(Canned::Answer(status, body)) => (status, body),
                    None => (404, String::new()),
                };
                let _ = write!(
                    s,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    port
}

/// The status surface's three Phase 14 lines and the devices' two columns, from a real hub:
/// the live line with a wait held (and the device that holds it `yes` with its requests), the
/// delivery line, the process line. Then the same script against a v0.2.0 body — this hub's
/// own, less every Phase 14 key — says each block is not on that hub and fills the columns
/// with `-`, and still exits 0.
#[test]
fn sync_status_prints_the_live_delivery_and_process_lines() {
    let (hub, status) = live_hub("statusscript");
    let port = hub.sync_port;
    assert_eq!(sync_get(port, "/v1/changes?since=0&device=ipad&label=iPad"), 200);
    push_one(port, "mac", "one");
    assert_eq!(sync_get(port, "/v1/changes?since=0&device=ipad&label=iPad"), 200, "the iPad's delivery");
    // Held from the log's end (the Mac's row would answer a wait from 0 at once).
    let mut held = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(held, "GET /v1/wait?since=1&device=ipad&wait=50 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {BEARER}\r\n\r\n").unwrap();
    assert!(until(Duration::from_secs(5), || live_connections(status) == 1), "the wait was never held");
    let url = format!("http://127.0.0.1:{status}");

    let (code, out) = sync_status(&["--stats", &url], &[]);
    assert_eq!(code, 0, "{out}");
    assert!(line_of(&out, "requests").ends_with(", 1 live"), "{out}");
    let live = line_of(&out, "live ");
    assert!(live.starts_with("live           1 waits: 0 woken, 0 at once, 0 quiet, 0 superseded, 0 gone, 0 refused · held 1 now, 1 peak"), "{live}");
    assert!(live.ends_with("· wake median -, p99 - · holds up to 50 s"), "{live}");
    let delivery = line_of(&out, "delivery");
    assert!(delivery.starts_with("delivery       1 batches to online devices: median "), "{delivery}");
    assert!(delivery.ends_with("· after a wake: 0, median -, p99 -"), "{delivery}");
    let process = line_of(&out, "process");
    assert!(process.starts_with("process        cpu ") && process.contains(" s user + ") && process.contains(" system since start · resident "), "{process}");
    assert!(process.ends_with(" open files") && process.contains(" MB (peak ") && process.contains("footprint "), "{process}");
    assert!(!process.contains(" - "), "every process figure is served on this Mac: {process}");
    let header = line_of(&out, "LABEL");
    assert!(header.split_whitespace().collect::<Vec<_>>().ends_with(&["HELD", "WAIT", "REQ"]), "{header}");
    let ipad = line_of(&out, "iPad");
    assert!(ipad.split_whitespace().collect::<Vec<_>>().ends_with(&["yes", "2/0/1"]), "{ipad}");
    let mac = line_of(&out, "Mac");
    assert!(mac.split_whitespace().collect::<Vec<_>>().ends_with(&["-", "0/1/0"]), "{mac}");

    // The same hub as v0.2.0 serves it: no live, delivery or process, no device extras.
    let health = agent().get(&format!("{url}/health")).call().unwrap().body_mut().read_to_string().unwrap();
    let mut stats = json_of(&format!("{url}/stats"));
    for k in ["live", "delivery", "process"] {
        stats.as_object_mut().unwrap().remove(k).unwrap();
    }
    for d in stats["devices"].as_array_mut().unwrap() {
        for k in ["waiting", "req_pulls", "req_pushes", "req_waits"] {
            d.as_object_mut().unwrap().remove(k).unwrap();
        }
    }
    let old = canned(vec![("/health", Canned::Answer(200, health)), ("/stats", Canned::Answer(200, stats.to_string()))]);
    let (code, out) = sync_status(&["--stats", &format!("http://127.0.0.1:{old}")], &[]);
    assert_eq!(code, 0, "{out}");
    for label in ["live           ", "delivery       ", "process        "] {
        let want = format!("{label}not on this hub (live updates need hub 0.3.0)");
        assert!(out.lines().any(|l| l == want), "no `{want}` in:\n{out}");
    }
    for who in ["iPad", "Mac"] {
        let row = line_of(&out, who);
        assert!(row.split_whitespace().collect::<Vec<_>>().ends_with(&["-", "-"]), "{row}");
    }
}

/// A SOCKS5 proxy on loopback (`ALL_PROXY=socks5://…` to curl) that waits `delay` before it
/// connects onward, then relays both ways: time spent BEFORE the request goes out, as a slow
/// name lookup or the TCP and TLS handshakes to Cloudflare's edge are — counted in curl's
/// `time_pretransfer` and `time_total`, and never in the hub's hold.
fn slow_socks(delay: Duration) -> u16 {
    let [port] = free_ports(1)[..] else { unreachable!() };
    let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(c) = conn else { continue };
            std::thread::spawn(move || {
                let _ = socks_relay(c, delay);
            });
        }
    });
    port
}

/// One SOCKS5 CONNECT (no authentication, an IPv4 address — curl's `socks5://` resolves
/// locally), held `delay`, then relayed until either side closes.
fn socks_relay(mut c: TcpStream, delay: Duration) -> std::io::Result<()> {
    let mut greeting = [0u8; 2];
    c.read_exact(&mut greeting)?;
    let mut methods = vec![0u8; usize::from(greeting[1])];
    c.read_exact(&mut methods)?;
    c.write_all(&[5, 0])?;
    let mut head = [0u8; 4];
    c.read_exact(&mut head)?;
    if head != [5, 1, 0, 1] {
        return Ok(()); // not an IPv4 CONNECT: curl then fails, and the test with it
    }
    let mut at = [0u8; 6];
    c.read_exact(&mut at)?;
    let to = std::net::SocketAddr::from(([at[0], at[1], at[2], at[3]], u16::from_be_bytes([at[4], at[5]])));
    std::thread::sleep(delay);
    let mut up = TcpStream::connect(to)?;
    c.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])?;
    let (mut c_in, mut up_out) = (c.try_clone()?, up.try_clone()?);
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut c_in, &mut up_out);
        let _ = up_out.shutdown(std::net::Shutdown::Write);
    });
    let _ = std::io::copy(&mut up, &mut c);
    let _ = c.shutdown(std::net::Shutdown::Write);
    Ok(())
}

/// Review fix (hub-protocol 4): `--probe-wait` judges the HOLD, not the way to the hub. Through
/// a proxy that takes 1.2 s before the request goes out — a slow DNS answer or TLS handshake to
/// the edge, as curl counts them — a healthy 2 s hold still reads `after 2.0 s` and passes,
/// with the 1.2 s printed beside it. Judged on `time_total`, the same healthy route read 3.2 s:
/// "answered after its hold", exit 1, a false alarm mid-deploy.
#[test]
fn probe_wait_times_the_hold_from_the_requests_send_not_from_curls_start() {
    let (hub, _status) = live_hub("probeslow");
    let socks = slow_socks(Duration::from_millis(1200));
    let env = vec![
        ("PF_SYNC_URL", format!("http://127.0.0.1:{}", hub.sync_port)),
        ("PF_SYNC_BEARER", BEARER.to_string()),
        ("PF_PROBE_WAIT_SECS", "2".to_string()),
        ("ALL_PROXY", format!("socks5://127.0.0.1:{socks}")),
        ("NO_PROXY", String::new()),
    ];
    let started = Instant::now();
    let (code, out) = sync_status(&["--probe-wait"], &env);
    assert!(started.elapsed() >= Duration::from_millis(2 * 1200 + 2000), "both requests went through the slow proxy: {out}");
    let got = line_of(&out, "probe-wait     200");
    assert!(got.starts_with("probe-wait     200 changed:false after 2.0 s (the request went out "), "{out}");
    let sent: f64 = got
        .split("went out ")
        .nth(1)
        .and_then(|r| r.split(' ').next())
        .and_then(|v| v.parse().ok())
        .unwrap_or_else(|| panic!("no send time in: {got}"));
    assert!((1.1..2.0).contains(&sent), "the 1.2 s before the send is printed beside the hold: {got}");
    assert!(out.contains("probe-wait     ok — "), "{out}");
    assert_eq!(code, 0, "{out}");
}

/// `--probe-wait` (deploy day's step 4b, here at a LOCAL hub with a 2 s hold): a quiet hold
/// answered at its deadline is `ok` (exit 0); every way it can go wrong is exit 1 with its own
/// words — a wrong credential (what Access not covering `/v1/wait` looks like), a hub without
/// the route (v0.2.0's 404), an edge that answers 524, one that cuts the held request, and an
/// answer `changed:true` (a device pushed meanwhile). A bad PF_PROBE_WAIT_SECS is refused (2)
/// before anything is contacted; and the tunnel half's identity line names `liveWait`.
#[test]
fn probe_wait_passes_a_quiet_hold_and_names_each_failure() {
    let (hub, _status) = live_hub("probewait");
    let url = format!("http://127.0.0.1:{}", hub.sync_port);
    let env = |url: &str, bearer: &str, secs: &str| {
        vec![
            ("PF_SYNC_URL", url.to_string()),
            ("PF_SYNC_BEARER", bearer.to_string()),
            ("PF_PROBE_WAIT_SECS", secs.to_string()),
        ]
    };
    let started = Instant::now();
    let (code, out) = sync_status(&["--probe-wait"], &env(&url, BEARER, "2"));
    assert_eq!(code, 0, "{out}");
    assert!(started.elapsed() >= Duration::from_secs(2), "the hold was not waited out");
    assert!(out.contains("wait=2 — expect 200 changed:false after 2.0 ± 0.5 s"), "{out}");
    assert!(out.contains("probe-wait     200 changed:false after 2.0 s"), "{out}");
    assert!(out.contains("probe-wait     ok — "), "{out}");
    assert_eq!(hub.lines_with("pf-probe").len(), 0, "a wait is never logged by its device at info");

    let (code, out) = sync_status(&["--probe-wait"], &env(&url, "not-the-bearer-0123456789abcdef0123456789abcdef", "2"));
    assert_eq!(code, 1, "{out}");
    assert!(out.contains("/v1/health answered 401"), "a wrong credential stops at the health read: {out}");

    let health = r#"{"protocolVersion":1,"latestSeq":7,"liveNodes":1,"tombstones":0,"uptime":5,"perDevice":[]}"#.to_string();
    let quiet = r#"{"protocolVersion":1,"changed":false,"latestSeq":7}"#.to_string();
    for (name, wait, words) in [
        ("an edge refusing the path", Canned::Answer(403, r#"{"error":"forbidden"}"#.into()), "403 — the Access application does not cover /v1/wait"),
        ("a hub before 0.3.0", Canned::Answer(404, String::new()), "404 — this hub has no /v1/wait"),
        ("an edge's timeout", Canned::Answer(524, String::new()), "524 — the edge cut the held request"),
        ("an edge that cuts the hold", Canned::Cut(Duration::from_millis(500)), "cut before its hold ended"),
        ("a device pushing meanwhile", Canned::Answer(200, r#"{"protocolVersion":1,"changed":true,"latestSeq":8}"#.into()), "a device pushed meanwhile"),
        ("a quiet answer long before its hold", Canned::Answer(200, quiet.clone()), "answered quiet before its hold ended"),
    ] {
        let port = canned(vec![("/v1/health", Canned::Answer(200, health.clone())), ("/v1/wait", wait)]);
        let (code, out) = sync_status(&["--probe-wait"], &env(&format!("http://127.0.0.1:{port}"), BEARER, "2"));
        assert_eq!(code, 1, "{name}: {out}");
        assert!(out.contains(words), "{name}: no `{words}` in:\n{out}");
        assert!(!out.contains("changed: "), "{name}: an answer with no body reads `changed:-`: {out}");
        assert!(out.contains("/v1/health names no liveWait"), "{name}: {out}");
    }

    for bad in ["0", "51", "abc", "2.5", "-3", "050"] {
        let (code, out) = sync_status(&["--probe-wait"], &env(&url, BEARER, bad));
        assert_eq!(code, 2, "PF_PROBE_WAIT_SECS={bad:?}: {out}");
        assert!(out.contains("nothing was read or contacted"), "{out}");
    }
    let (code, out) = sync_status(&["--probe-wait", "extra"], &env(&url, BEARER, "2"));
    assert_eq!(code, 2, "{out}");

    let (code, out) = sync_status(&[], &env(&url, BEARER, "2"));
    assert_eq!(code, 0, "{out}");
    assert!(line_of(&out, "identity").ends_with(", liveWait 50"), "{out}");
    let old = canned(vec![(
        "/v1/health",
        Canned::Answer(200, r#"{"protocolVersion":1,"latestSeq":7,"liveNodes":1,"tombstones":0,"uptime":5,"perDevice":[],"fieldSet":5}"#.into()),
    )]);
    let (code, out) = sync_status(&[], &env(&format!("http://127.0.0.1:{old}"), BEARER, "2"));
    assert_eq!(code, 0, "{out}");
    assert!(line_of(&out, "identity").ends_with(", liveWait none"), "{out}");
}
