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

/// D14.8 / platform m1: a wait that ARRIVES after SIGINT — its request still being read on a
/// keep-alive connection, which hyper's graceful shutdown still serves — sees the closing flag
/// `close()` STORED (a `send` with no hold subscribed stores nothing) and answers 503 at once,
/// so the process still exits within 2 s.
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
