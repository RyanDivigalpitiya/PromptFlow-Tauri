//! The desktop sync client: one background thread running `pull → apply → push` against
//! the hub.
//!
//! **The load-bearing rule of this file: no network I/O ever happens while the store
//! mutex is held.** The mutex is what every keystroke's `set_text` waits on, so a single
//! hung request under it would freeze typing in every window until the timeout expired.
//! Each cycle therefore takes the lock only between requests — once per pulled page, once
//! to read both outboxes, once to process the push results — and does its HTTP between.
//!
//! It follows the auto-archive precedent (`std::thread` + lock + `emit_delta`) rather
//! than introducing an async runtime into the app process.

use crate::commands::StoreState;
use crate::store::{Configured, PushPermit, Store, SyncMode, SyncPhase, SyncTarget};
use promptflow_core::wire::{
    order_parents_first, ChangesResponse, Current, DeviceReport, ErrorResponse, HealthResponse,
    Outcome, PushRequest, PushResponse, Reason, SnapshotResponse, TemplateOp, WaitResponse,
    WireOp, CONFIRM_MASS_DELETE_HEADER, FIELD_SET, PROTOCOL_VERSION,
};
use serde::Serialize;
pub use crate::pacer::{Flushed, Nudge, Schedule};
pub use crate::live::LiveShown;
use crate::live::{Answered, Arm, LiveEvent, Start, LIVE_MARGIN};
use crate::loop_core::{Action, CycleOut, GateFacts, LoopCore};
use crate::pacer::Flush;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

// Settings-table keys. The SECRETS are not here — they live in the login Keychain (see
// `keychain`), so a copy of the sqlite file is not a copy of the credentials.
pub const ENABLED_KEY: &str = "sync.enabled";
pub const DEVICE_KEY: &str = "sync.device_id";
pub const CURSOR_KEY: &str = "sync.cursor";
pub const URL_KEY: &str = "sync.url";
pub const CLIENT_ID_KEY: &str = "sync.access_client_id";
/// `seed` | `join`: how this store entered sync (see `store::SyncPhase`).
pub const MODE_KEY: &str = "sync.mode";
/// "1" once `seed_for_hub` has queued the whole store for an empty hub.
pub const SEEDED_KEY: &str = "sync.seeded";
/// "1" once a joiner's first snapshot has landed (`apply_bootstrap`).
pub const BOOTSTRAPPED_KEY: &str = "sync.bootstrapped";
/// The `hubId` of the hub this store seeded or joined.
pub const HUB_ID_KEY: &str = "sync.hub_id";
/// The configuration epoch (see `Store::sync_epoch`).
pub const EPOCH_KEY: &str = "sync.epoch";
/// Set (to the reason) when the hub stopped being the one this store knew.
pub const ATTENTION_KEY: &str = "sync.attention";
/// The hub's restore generation, as last seen (`restoreGen`, FIELD_SET 5; absent = 0).
pub const RESTORE_GEN_KEY: &str = "sync.restore_gen";
/// What this device calls itself on the hub's status surface (the report's `label`). NOT
/// `sync.*`, so a Join's wipe keeps it; not on the webview's allow-list (Phase 5 sets it
/// only from a test or the playground); absent = `default_label`.
pub const LABEL_KEY: &str = "deviceLabel";
/// The ids this device used before a Seed or a Join re-minted its own, comma-separated,
/// until a request carrying them as the report's `replaces` has been answered — so the hub
/// retires their rows, deletes they still show held included (attack-contract M2). Written
/// in the SAME transaction as the new id (the seed's settings, the Join wipe's own set,
/// after it clears `sync.*`), so a crash can never leave a new id with its old one
/// forgotten. Named outside `sync.*` because it is about this device, not its
/// configuration — Leave keeps it, and the next request still tells the hub.
pub const RETIRED_KEY: &str = "deviceRetired";
/// Settings ▸ Sync ▸ Live updates (Phase 14, D14.13): `"1"` / `"0"`, absent = on. Device-local
/// and NOT `sync.*`, for the reason `LABEL_KEY` is not: a Join's wipe deletes every `sync.*`
/// key but the server's, and a Leave clears the mode keys — the switch must survive both. Never
/// synced, never exported, never on the webview's allow-list: `commands::sync_set_live` writes it.
pub const LIVE_KEY: &str = "liveUpdates";
/// The app version the report states — the crate's, pinned to `tauri.conf.json`'s.
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// How a 4.2 build worded a stop for an answer that named no hub — dropped at open now
/// (`Store::migrate_sync_settings`): a missing identity is a failure of one cycle, not a
/// stop.
pub const LEGACY_UNNAMED_HUB_REASON: &str =
    "The server at this address no longer says which hub it is";
/// A missing identity: one cycle's failure, never a stop.
pub const UNNAMED_HUB: &str = "the server did not say which hub it is (an older build may be \
     running there): nothing was sent this time — redeploy the hub";
/// A Join whose first snapshot came from a different hub than its preflight weighed.
pub const HUB_CHANGED_WHILE_JOINING: &str = "The hub changed while this device was joining \
     (it is not the one the Join was checked against). Nothing of it was taken. Leave sync, \
     then join again.";

// The debounce and the idle poll live in `pacer::Schedule` (DESKTOP: 2 s and 15 s). There
// is no push channel; live updates are Phase 14's long-poll, tried and measured.
/// Ops per push. Well under Cloudflare's 100 MB body cap with room to spare, and small
/// enough that the seed of a big outline makes visible progress. A
/// batch of very long prompts can still pass the hub's own 32 MiB limit; its 413 halves
/// the request (`halved`) rather than failing the cycle.
const PUSH_BATCH: usize = 500;
/// How much ENCODED template payload one push carries (always at least one template,
/// however large). Measured on the JSON, not the body: escapes can inflate a 256 KB body
/// to well over a megabyte.
const TEMPLATE_PUSH_BYTES: usize = 1024 * 1024;
/// How many template rows a cycle reads; the byte cap is what bounds a push.
const TEMPLATE_BATCH_ROWS: usize = 200;
/// The most this client reads of any one reply — a changes page, a snapshot, a push
/// response. ureq's default is 10 MB, and a reply over it fails the read: on a pull that
/// meant the cursor never moved and every cycle asked for the same page forever. The hub
/// caps pages at ~4 MB, but a SNAPSHOT is the whole outline in one body.
const MAX_REPLY_BYTES: u64 = 64 << 20;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Total per request. Cloudflare's free plan gives the origin 100 s before a 524, so
/// there is no point waiting longer than this for anything. On mobile 30 s: a request
/// frozen across a suspension (`Instant` stops while the device sleeps, and the simulator
/// never reclaims the socket) holds the foreground's pull behind it for whatever is left
/// of this, and 30 s still carries a multi-megabyte snapshot on a slow link
/// (attack-platform minor 3).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(if cfg!(mobile) { 30 } else { 60 });

// MARK: - The dev trace (Phase 8, D8.20)

/// Whether `sync_trace!` prints: a DEBUG build launched with `PROMPTFLOW_SYNC_TRACE=1` (on
/// iOS through `SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE`). There tauri routes stderr into the
/// unified log, so `simctl launch --stderr=` gets nothing: read it with `simctl spawn <udid>
/// log stream` (CLAUDE.md, *The iOS target*). Read once. A release build never traces.
pub fn trace_on() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| cfg!(debug_assertions) && std::env::var("PROMPTFLOW_SYNC_TRACE").is_ok_and(|v| v == "1"))
}

/// The process's own clock for trace lines, from the first one.
pub fn trace_ms() -> u128 {
    static T0: OnceLock<Instant> = OnceLock::new();
    T0.get_or_init(Instant::now).elapsed().as_millis()
}

/// One stderr line of the dev trace — the 8.6 check's evidence for what cannot be seen on
/// screen (lifecycle, nudges, pacer steps, cycle and flush outcomes, the network watch,
/// pairing outcomes, holds). It NEVER carries a secret or a pairing code: no call may
/// mention one (`no_trace_line_names_a_secret_or_a_code` scans every call site).
#[macro_export]
macro_rules! sync_trace {
    ($($arg:tt)*) => {
        if $crate::sync::trace_on() {
            eprintln!("[pf-sync +{}ms] {}", $crate::sync::trace_ms(), format!($($arg)*));
        }
    };
}

// MARK: - Status, as the UI sees it

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub configured: bool,
    /// A cycle is in flight right now.
    pub syncing: bool,
    pub last_synced_at: Option<i64>,
    /// Human-readable, and deliberately specific about WHICH thing failed — "check your
    /// credentials" and "the office is offline" want different reactions.
    pub error: Option<String>,
    /// Consecutive failures. The TopBar indicator only appears once this is past 1, so a
    /// single dropped request on a train is not a red badge.
    pub failures: u32,
    pub pending: i64,
    /// Deletes waiting behind the mass-delete tripwire — this device's WHOLE queue of node
    /// deletes, every node under a deleted one counted (each is queued). Non-zero means the
    /// UI must offer the confirm-once action; nothing here is ever automatic.
    pub blocked_deletes: Option<i64>,
    /// What the HUB said the held push would kill (its 428's `kills`, cascades included), and
    /// the threshold it crossed: the hold's real consequence (D8.17). The hub weighs ONE
    /// request, and a push carries at most `PUSH_BATCH` (500) ops, so for a delete larger
    /// than that this is the first push's share; `blocked_deletes` is the whole, and
    /// `holdText` states the larger. An older hub names no `kills`: `None`, never its
    /// `deletes`, which also counts the device's recent kills. Set beside `blocked_deletes`,
    /// cleared with it.
    pub hold_kills: Option<i64>,
    pub hold_threshold: Option<i64>,
    /// Something to know that is not a failure: templates the hub refused (they stay
    /// queued and counted in `pending`), or a hub too old to take templates at all.
    pub notice: Option<String>,
    /// Set when the hub is not the one this device seeded or joined (NeedsAttention): the
    /// reason, and the way out. The TopBar indicator shows at once for it.
    pub attention: Option<String>,
    /// Entries in the conflicts list (D8) — text a sync merge replaced, kept on this
    /// device. Shown in ANY phase: the list outlives a Leave or a Join.
    pub conflicts: i64,
    /// Moves whenever the list may have changed (a capture, a dismiss in any window), so a
    /// window re-reads it even when the count came out the same.
    pub conflicts_rev: u64,
    /// Live updates' one line (Phase 14, D14.14): `on`, `unavailable` or `paused` — derived by
    /// the loop's live controller from the last judged cycle; `None` while unknown or switched
    /// off. Settings ▸ Sync shows it dimly under the switch; nothing else reads it (the
    /// indicator and the popover ignore it), so live trouble is never shown as sync trouble.
    pub live: Option<LiveShown>,
}

impl Default for SyncStatus {
    fn default() -> Self {
        SyncStatus {
            configured: false,
            syncing: false,
            last_synced_at: None,
            error: None,
            failures: 0,
            pending: 0,
            blocked_deletes: None,
            hold_kills: None,
            hold_threshold: None,
            notice: None,
            attention: None,
            conflicts: 0,
            conflicts_rev: 0,
            live: None,
        }
    }
}

/// What a held push would cost, as the hub's 428 said.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Hold {
    pub kills: Option<i64>,
    pub threshold: Option<i64>,
}

/// Prime the status at launch (D8.18), emitting nothing: whether this store is configured
/// (switched on, with a mode) and stopped on a hub it does not know — from the store alone,
/// no keychain — so a window that reads `sync_status` at launch knows "off" or "stopped"
/// from its first frame instead of after the first cycle.
pub fn prime_status(configured: bool, attention: Option<String>) {
    let mut s = status_cell().lock().unwrap();
    s.configured = configured;
    s.attention = attention;
}

fn status_cell() -> &'static Mutex<SyncStatus> {
    static CELL: OnceLock<Mutex<SyncStatus>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(SyncStatus::default()))
}

pub fn status() -> SyncStatus {
    status_cell().lock().unwrap().clone()
}

/// Publish the conflicts list's count to every window. Call it while HOLDING the store lock
/// the count was read under (store before status, the order `commands::sync_status` takes
/// them in): read under the lock and published after it, a dismiss in between would be
/// painted over by the older, higher count.
pub fn publish_conflicts(app: &AppHandle, store: &Store) {
    let (n, rev) = (store.conflict_count(), store.conflicts_rev());
    publish(app, |s| {
        s.conflicts = n;
        s.conflicts_rev = rev;
    });
}

fn publish(app: &AppHandle, f: impl FnOnce(&mut SyncStatus)) {
    let next = {
        let mut s = status_cell().lock().unwrap();
        f(&mut s);
        s.clone()
    };
    let _ = app.emit("sync://status", &next);
}

// MARK: - Waking the thread (the triggers themselves are `pacer.rs`)

fn sender() -> &'static Mutex<Option<Sender<Nudge>>> {
    static CELL: OnceLock<Mutex<Option<Sender<Nudge>>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(None))
}

/// Wake the loop. A no-op when none is running. A nudge that is NOT delivered — no loop, a
/// closed channel — is dropped only once the sender's lock is released: dropping a `Flush`
/// runs its `done`, and a `done` that nudges would otherwise deadlock on that lock
/// (attack-data minor 10).
pub fn nudge(n: Nudge) {
    if matches!(n, Nudge::Commit) {
        LOCAL_COMMITS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    sync_trace!("nudge {}", nudge_name(&n));
    let unsent: Option<Nudge> = {
        let guard = sender().lock().unwrap();
        match guard.as_ref() {
            Some(tx) => tx.send(n).err().map(|e| e.0),
            None => Some(n),
        }
    };
    drop(unsent);
}

/// A nudge's name, for the trace.
fn nudge_name(n: &Nudge) -> &'static str {
    match n {
        Nudge::Commit => "Commit",
        Nudge::Now => "Now",
        Nudge::ConfirmMassDelete => "ConfirmMassDelete",
        Nudge::Foreground => "Foreground",
        Nudge::Background(_) => "Background",
        Nudge::Backgrounded => "Backgrounded",
        Nudge::Flush(_) => "Flush",
        Nudge::NetworkChanged => "NetworkChanged",
        Nudge::SetPoll(_) => "SetPoll",
        Nudge::Remote => "Remote",
        Nudge::Live(_) => "Live",
    }
}

/// Ask the loop to push what is owed before `deadline` (mobile's background flush). `done`
/// is called exactly once — with `NotRunning` when no loop is there to take it.
pub fn flush(deadline: Instant, done: impl FnOnce(Flushed) + Send + 'static) {
    nudge(Nudge::Background(Flush::new(deadline, Box::new(done))));
}

/// The same flush, the app staying in the FOREGROUND (will-resign-active: Control Center,
/// the switcher — the window is still on screen and the poll carries on).
pub fn flush_in_foreground(deadline: Instant, done: impl FnOnce(Flushed) + Send + 'static) {
    nudge(Nudge::Flush(Flush::new(deadline, Box::new(done))));
}

// MARK: - Live updates' gate (Phase 14): the switch and the Mac's visibility

/// Whether the store's switch says on: absent, or anything but `"0"` (D14.13: default ON).
pub fn live_switch(store: &Store) -> bool {
    store.get_setting(LIVE_KEY).as_deref() != Some("0")
}

/// The switch as the loop reads it — loaded from the store before the loop starts
/// (`spawn_with`), and set by `commands::sync_set_live`.
static LIVE_SWITCH: AtomicBool = AtomicBool::new(true);
/// Whether some PromptFlow window is visible (the Mac's occlusion observer,
/// `platform/desktop_visibility.rs`). TRUE from the start on every platform: unknown is
/// permissive — the poll runs either way, and a wrong "visible" costs requests, never data.
static VISIBLE: AtomicBool = AtomicBool::new(true);

/// The switch flipped: the loop re-reads its gate. Never an epoch bump, never a cycle.
pub fn set_live_switch(on: bool) {
    LIVE_SWITCH.store(on, Ordering::SeqCst);
    nudge(Nudge::Live(LiveEvent::Gate));
}

/// The Mac's visibility as the observer read it; the loop is told only when it CHANGED.
pub fn set_visible(v: bool) {
    if VISIBLE.swap(v, Ordering::SeqCst) != v {
        nudge(Nudge::Live(LiveEvent::Gate));
    }
}

// MARK: - Configuration

/// Where and how to send. Its `Debug` (below `Secrets`) redacts both secrets.
#[derive(Clone)]
pub struct SyncConfig {
    pub url: String,
    pub device_id: String,
    pub bearer: String,
    pub access_client_id: String,
    pub access_client_secret: String,
}

/// Secrets live in the login Keychain, reached through the `security` CLI — the same
/// place `scripts/sync-status.sh` reads them from, so there is one home for them on this
/// Mac rather than two. iOS has no `security` CLI and cannot spawn processes; its own
/// Keychain arrives with the mobile sync client (Phase 8, through the same `service`
/// names), and until then it holds no secrets.
///
/// **Every item name comes from ONE function, `service`**, and only Ryan's installed app
/// gets the bare legacy names. Before this, every process on the Mac — a `scripts/dev.sh`
/// run, a playground store, a copied store opened for a rehearsal — read and WROTE the same
/// two items: saving a local hub's bearer from a dev build would have overwritten the
/// production one (the installed app then 401s until it is re-entered), a dev panel showed
/// "Bearer · set" for an item it did not own, and a copied store would have synced to
/// production with Ryan's own credentials.
pub mod keychain {
    use std::path::Path;
    use std::sync::OnceLock;

    /// The legacy, production names — Ryan's items, and what `scripts/sync-status.sh` reads.
    pub const BEARER: &str = "pf-sync-bearer";
    pub const ACCESS_SECRET: &str = "pf-sync-access-client-secret";

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Kind {
        Bearer,
        AccessSecret,
    }

    impl Kind {
        fn legacy(self) -> &'static str {
            match self {
                Kind::Bearer => BEARER,
                Kind::AccessSecret => ACCESS_SECRET,
            }
        }
    }

    /// Whose keychain items this process may touch.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum Identity {
        /// A RELEASE build on the DEFAULT store path with no `PROMPTFLOW_STORE`: the
        /// installed app. Keeps the legacy names, so Ryan's items and `sync-status.sh` keep
        /// working with no migration.
        Production,
        /// Everything else — a debug build, any `PROMPTFLOW_STORE` run — suffixed
        /// `@<namespace>`: the first 12 hex digits of the SHA-256 of the canonical store
        /// path, or `PROMPTFLOW_KEYCHAIN_NS` when that is set.
        Namespaced(String),
    }

    /// Decide the identity. Pure, so both modes are pinned by a test without ever going
    /// near a real keychain.
    pub fn identity_for(
        release: bool,
        store_env_set: bool,
        store_path: &Path,
        default_path: &Path,
        ns_env: Option<&str>,
    ) -> Identity {
        if release && !store_env_set && store_path == default_path {
            return Identity::Production;
        }
        namespaced(store_path, ns_env)
    }

    /// A namespace of its own for the store at `path` — never the production names.
    fn namespaced(path: &Path, ns_env: Option<&str>) -> Identity {
        if let Some(ns) = ns_env.map(str::trim).filter(|n| !n.is_empty()) {
            return Identity::Namespaced(ns.to_string());
        }
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(path.to_string_lossy().as_bytes());
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        Identity::Namespaced(hex[..12].to_string())
    }

    /// The decision `lib.rs` makes once at launch, whole, so a test can pin the wiring and
    /// not just the names: production only for a RELEASE build with no `PROMPTFLOW_STORE`
    /// on the computed DEFAULT path — decided by comparing the two computed paths, touching
    /// no file, so the installed app never even stats its store for this. Everything else
    /// is namespaced by the CANONICAL path of the store it opened (`canonicalize`, which
    /// falls back to the path as given), so two spellings of one file share a namespace.
    pub fn launch_identity(
        release: bool,
        store_env_set: bool,
        store_path: &Path,
        default_path: &Path,
        ns_env: Option<&str>,
        canonicalize: &dyn Fn(&Path) -> Option<std::path::PathBuf>,
    ) -> Identity {
        if release && !store_env_set && store_path == default_path {
            return Identity::Production;
        }
        let canonical = canonicalize(store_path).unwrap_or_else(|| store_path.to_path_buf());
        namespaced(&canonical, ns_env)
    }

    /// The item name for `kind` under `id`.
    pub fn service_name(kind: Kind, id: &Identity) -> String {
        match id {
            Identity::Production => kind.legacy().to_string(),
            Identity::Namespaced(ns) => format!("{}@{ns}", kind.legacy()),
        }
    }

    fn cell() -> &'static OnceLock<Identity> {
        static CELL: OnceLock<Identity> = OnceLock::new();
        &CELL
    }

    /// Set once, at launch, from the store the app opened. A second call is ignored.
    pub fn init(id: Identity) {
        let _ = cell().set(id);
    }

    /// This process's identity. Before `init` — which no shipping path reaches — it is a
    /// namespace of its own, never the production names: the safe direction.
    pub fn identity() -> Identity {
        cell()
            .get()
            .cloned()
            .unwrap_or_else(|| Identity::Namespaced("uninitialized".into()))
    }

    /// THE item name every read and write uses.
    pub fn service(kind: Kind) -> String {
        service_name(kind, &identity())
    }

    /// The iOS Keychain (Phase 8.1): raw `SecItem*`, every item
    /// `AfterFirstUnlockThisDeviceOnly` — see `ios_keychain.rs`.
    #[cfg(all(target_os = "ios", not(test)))]
    pub use crate::ios_keychain::{delete, read, read_checked, write};

    /// Android has no keychain here yet.
    #[cfg(all(mobile, not(target_os = "ios")))]
    pub fn read(_kind: Kind) -> Option<String> {
        None
    }

    #[cfg(all(mobile, not(target_os = "ios")))]
    pub fn read_checked(_kind: Kind) -> Result<Option<String>, String> {
        Ok(None)
    }

    #[cfg(all(mobile, not(target_os = "ios")))]
    pub fn write(_kind: Kind, _value: &str) -> Result<(), String> {
        Err("no keychain on this platform yet".into())
    }

    #[cfg(all(mobile, not(target_os = "ios")))]
    pub fn delete(_kind: Kind) -> Result<bool, String> {
        Ok(false)
    }

    /// Unit tests can never reach the real keychain: these stand in for the real pair
    /// under `cfg(test)` and fail the test that called them.
    #[cfg(all(desktop, test))]
    pub fn read(kind: Kind) -> Option<String> {
        panic!("a unit test reached the keychain ({kind:?}) — tests must never run `security`")
    }

    #[cfg(all(desktop, test))]
    pub fn read_checked(kind: Kind) -> Result<Option<String>, String> {
        panic!("a unit test reached the keychain ({kind:?}) — tests must never run `security`")
    }

    #[cfg(all(desktop, test))]
    pub fn write(kind: Kind, _value: &str) -> Result<(), String> {
        panic!("a unit test reached the keychain ({kind:?}) — tests must never run `security`")
    }

    /// The desktop reports a missing item and an unreadable one alike (the `security` CLI
    /// says nothing that would tell them apart), so a read never fails there.
    #[cfg(all(desktop, not(test)))]
    pub fn read_checked(kind: Kind) -> Result<Option<String>, String> {
        Ok(read(kind))
    }

    /// Store the secrets a pairing code carries — the iPad's half of pairing
    /// (`sync::pair_with`'s sink). Mobile only: the desktop never pairs, and its keychain
    /// has no delete (attack-security m4).
    #[cfg(mobile)]
    pub fn store_pair(s: &super::Secrets) -> Result<(), String> {
        store_pair_with(s, &mut |k, v| write(k, v), &mut |k| delete(k).map(|_| ()))
    }

    /// The bearer first — a failure there touches nothing else — then the Access secret,
    /// which is DELETED when the code carries none: a stale secret left from an earlier
    /// pairing would otherwise ride every request to a hub that has no Access in front.
    pub fn store_pair_with(
        s: &super::Secrets,
        write: &mut dyn FnMut(Kind, &str) -> Result<(), String>,
        delete: &mut dyn FnMut(Kind) -> Result<(), String>,
    ) -> Result<(), String> {
        write(Kind::Bearer, s.bearer.trim())?;
        if s.access_client_secret.trim().is_empty() {
            delete(Kind::AccessSecret)
        } else {
            write(Kind::AccessSecret, s.access_client_secret.trim())
        }
    }

    /// The store's key for the iOS namespace: its path RELATIVE to the app's data directory
    /// (an iOS data container's absolute path is not stable across reinstalls and restores,
    /// and a moved container would orphan the bearer), the path itself when it is not under
    /// that directory.
    pub fn ios_store_key(path: &Path, app_data: &Path) -> std::path::PathBuf {
        path.strip_prefix(app_data)
            .map(Path::to_path_buf)
            .unwrap_or_else(|_| path.to_path_buf())
    }

    /// The iOS launch identity: `launch_identity` with the store keyed RELATIVE to the app's
    /// data directory and `PROMPTFLOW_KEYCHAIN_NS` ignored — environment variables reach an
    /// iOS app only on a `simctl` / `devicectl` launch, so a relaunch from the home screen
    /// would name another namespace for the same store. A release build on the default
    /// path is still `Production`: the legacy names, in the iPad's own keychain.
    pub fn ios_launch_identity(
        release: bool,
        store_env_set: bool,
        store_path: &Path,
        default_path: &Path,
        app_data: &Path,
    ) -> Identity {
        launch_identity(release, store_env_set, store_path, default_path, None, &|p| {
            Some(ios_store_key(p, app_data))
        })
    }

    #[cfg(all(desktop, not(test)))]
    pub fn read(kind: Kind) -> Option<String> {
        let service = service(kind);
        let out = std::process::Command::new("security")
            .args(["find-generic-password", "-s", &service, "-w"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (!v.is_empty()).then_some(v)
    }

    #[cfg(all(desktop, not(test)))]
    pub fn write(kind: Kind, value: &str) -> Result<(), String> {
        let service = service(kind);
        let user = std::env::var("USER").unwrap_or_else(|_| "promptflow".into());
        let out = std::process::Command::new("security")
            .args([
                "add-generic-password", "-U", "-s", &service, "-a", &user, "-w", value,
            ])
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }

    /// Whether a sync URL names this machine: `localhost`, `127.x.x.x` or `::1`, any
    /// scheme and port.
    pub fn url_is_loopback(url: &str) -> bool {
        let rest = url.trim();
        let rest = rest.split_once("://").map_or(rest, |(_, r)| r);
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
        let host = if let Some(v6) = host_port.strip_prefix('[') {
            v6.split(']').next().unwrap_or("")
        } else {
            host_port.split(':').next().unwrap_or("")
        };
        let host = host.to_ascii_lowercase();
        host == "localhost"
            || host == "::1"
            || (host.starts_with("127.")
                && host.split('.').count() == 4
                && host.split('.').all(|p| p.parse::<u8>().is_ok()))
    }

    /// Whether this process may sync with `url`. The installed app may reach any hub; a
    /// debug build or a `PROMPTFLOW_STORE` run only one on this Mac, unless
    /// `PROMPTFLOW_ALLOW_REMOTE_SYNC=1` says otherwise — so no dev, playground or
    /// rehearsal store can reach the production hub by accident.
    pub fn remote_sync_allowed(id: &Identity, allow_remote_env: bool, url: &str) -> bool {
        remote_sync_allowed_on(IN_SIMULATOR, id, allow_remote_env, url)
    }

    /// The iOS SIMULATOR (any build, any launch) syncs only over loopback — whatever the
    /// identity says and whatever the environment: a release-profile simulator build
    /// launched from its home screen is `Production`, and `simctl spawn … launchctl setenv`
    /// persists a variable inside the simulator past any host-side check (attack-security
    /// m2). Its loopback is this Mac's.
    pub const IN_SIMULATOR: bool = cfg!(any(target_env = "sim", target_abi = "sim"));

    /// `remote_sync_allowed`, with the platform handed in — what the tests pin.
    pub fn remote_sync_allowed_on(sim: bool, id: &Identity, allow_remote_env: bool, url: &str) -> bool {
        if sim {
            return url_is_loopback(url);
        }
        matches!(id, Identity::Production) || allow_remote_env || url_is_loopback(url)
    }

    /// Whether `PROMPTFLOW_ALLOW_REMOTE_SYNC=1` is in force for this process (never in the
    /// simulator) — the launch trace prints it.
    pub fn remote_env() -> bool {
        !IN_SIMULATOR && std::env::var("PROMPTFLOW_ALLOW_REMOTE_SYNC").is_ok_and(|v| v == "1")
    }

    /// `remote_sync_allowed` for this process, with the refusal worded for the panel.
    pub fn check_url(url: &str) -> Result<(), String> {
        if url.trim().is_empty() || remote_sync_allowed(&identity(), remote_env(), url) {
            Ok(())
        } else if IN_SIMULATOR {
            Err("the simulator syncs only with a hub at localhost — that is, on this Mac".into())
        } else {
            Err("this is a development build or a PROMPTFLOW_STORE run, so it syncs only \
                 with a hub at localhost (in the simulator, that is this Mac) — set \
                 PROMPTFLOW_ALLOW_REMOTE_SYNC=1 to reach another"
                .into())
        }
    }
}

/// The two secrets a cycle sends — read from the keychain by the app, handed in by a test.
/// Its `Debug` names whether each is set, never its value (attack-security m10): a panic, a
/// failed `assert_eq!` or a `{:?}` in a trace would otherwise print the bearer.
#[derive(Clone, Default, PartialEq)]
pub struct Secrets {
    pub bearer: String,
    pub access_client_secret: String,
}

/// How a secret shows in a `Debug`: whether it is there, never what it is.
pub fn redacted(s: &str) -> &'static str {
    if s.is_empty() {
        "<empty>"
    } else {
        "<redacted>"
    }
}

impl std::fmt::Debug for Secrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Secrets")
            .field("bearer", &redacted(&self.bearer))
            .field("access_client_secret", &redacted(&self.access_client_secret))
            .finish()
    }
}

impl std::fmt::Debug for SyncConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncConfig")
            .field("url", &self.url)
            .field("device_id", &self.device_id)
            .field("bearer", &redacted(&self.bearer))
            .field("access_client_id", &self.access_client_id)
            .field("access_client_secret", &redacted(&self.access_client_secret))
            .finish()
    }
}

impl Secrets {
    /// This process's own (namespaced) keychain items — or why they could not be read
    /// (an iPad locked since a restart, an unsigned build), which a cycle reports as such
    /// rather than as "no bearer token is saved". Spawns `security` twice on the Mac, so
    /// call it OUTSIDE the store lock.
    pub fn load() -> Result<Secrets, String> {
        Ok(Secrets {
            bearer: keychain::read_checked(keychain::Kind::Bearer)?.unwrap_or_default(),
            access_client_secret: keychain::read_checked(keychain::Kind::AccessSecret)?
                .unwrap_or_default(),
        })
    }

    /// `load`, with an unreadable keychain read as empty — for the preflights, whose own
    /// refusal ("no bearer token is saved") then speaks.
    pub fn from_keychain() -> Secrets {
        Secrets::load().unwrap_or_default()
    }
}

/// Where to send, from the store's settings plus `secrets` — for the Seed and Join
/// preflights, which run before a mode exists. Refuses an empty URL, a remote one this
/// process may not reach (`keychain::check_url`), and a missing bearer.
fn hub_config(store: &mut Store, secrets: &Secrets) -> Result<SyncConfig, String> {
    let url = store.get_setting(URL_KEY).unwrap_or_default();
    if url.trim().is_empty() {
        return Err("set the server URL first".into());
    }
    keychain::check_url(&url)?;
    if secrets.bearer.is_empty() {
        return Err("no bearer token is saved for this server — enter it and save first".into());
    }
    Ok(SyncConfig {
        url: url.trim().trim_end_matches('/').to_string(),
        device_id: store.device_id()?,
        bearer: secrets.bearer.clone(),
        access_client_id: store.get_setting(CLIENT_ID_KEY).unwrap_or_default(),
        access_client_secret: secrets.access_client_secret.clone(),
    })
}

/// Where and how this store's requests go — the cycle's own configuration (the playground's
/// `wait`, Phase 14). Its secrets are `secrets`'; nothing is read from the keychain.
pub fn config_of(store: &mut Store, secrets: &Secrets) -> Result<SyncConfig, String> {
    hub_config(store, secrets)
}

// MARK: - The device report (Phase 5.3)

/// The hardware model — `hw.model` on a Mac ("Mac17,6"), `hw.machine` on an iPhone or iPad
/// ("iPad16,6"), and in the simulator the model it simulates (`hw.machine` there is the
/// host's arch; attack-ops m-7). A hardware identifier, not a marketing name — there is no
/// cheap way to that. Read once; "" when unknown.
pub fn model() -> &'static str {
    static MODEL: OnceLock<String> = OnceLock::new();
    MODEL.get_or_init(|| {
        if cfg!(target_os = "ios") {
            if let Ok(m) = std::env::var("SIMULATOR_MODEL_IDENTIFIER") {
                return m;
            }
        }
        sysctl_string(if cfg!(target_os = "ios") { "hw.machine" } else { "hw.model" })
            .unwrap_or_default()
    })
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn sysctl_string(name: &str) -> Option<String> {
    let cname = std::ffi::CString::new(name).ok()?;
    let mut len: libc::size_t = 0;
    // SAFETY: the first call asks only for the length; the second writes at most `len`
    // bytes into a buffer of exactly that size.
    unsafe {
        if libc::sysctlbyname(cname.as_ptr(), std::ptr::null_mut(), &mut len, std::ptr::null_mut(), 0) != 0
            || len == 0
        {
            return None;
        }
        let mut buf = vec![0u8; len];
        if libc::sysctlbyname(cname.as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) != 0 {
            return None;
        }
        buf.truncate(len);
        let s = String::from_utf8_lossy(&buf).trim_end_matches('\0').trim().to_string();
        (!s.is_empty()).then_some(s)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn sysctl_string(_name: &str) -> Option<String> {
    None
}

/// The label: the `deviceLabel` setting (trimmed, capped like the hub caps it) when it
/// says anything, else "Mac" on a Mac and "iPad" / "iPhone" from the model on iOS.
pub fn label_for(setting: Option<&str>, model: &str, ios: bool) -> String {
    let set: String = setting
        .map(|s| s.trim().chars().take(DeviceReport::LABEL_MAX).collect::<String>())
        .unwrap_or_default();
    if !set.trim().is_empty() {
        return set.trim().to_string();
    }
    match (ios, model) {
        (false, _) => "Mac".into(),
        (true, m) if m.starts_with("iPhone") => "iPhone".into(),
        (true, m) if m.starts_with("iPad") => "iPad".into(),
        (true, _) => "iPad or iPhone".into(),
    }
}

/// What this device says about itself on every changes, snapshot and push request —
/// read under the store lock at a cycle's start (`model` is read before it).
fn report_of(store: &Store, model: &str) -> DeviceReport {
    DeviceReport {
        label: Some(label_for(
            store.get_setting(LABEL_KEY).as_deref(),
            model,
            cfg!(target_os = "ios"),
        )),
        model: Some(model.to_string()),
        app_version: Some(APP_VERSION.to_string()),
        field_set: Some(FIELD_SET),
        queued: Some(store.pending_count()),
        replaces: store.retired_device_ids(),
    }
    .sanitized()
}

/// The report as query parameters to append after `&` (or nothing).
fn and_report(report: &DeviceReport) -> String {
    let q = report.to_query();
    if q.is_empty() {
        q
    } else {
        format!("&{q}")
    }
}

/// What a cycle needs from the store, read under ONE lock at its start: the phase and
/// the epoch it is valid for, the cursor, the hub this device recorded, and where to
/// send. Every later lock compares the epoch (see `Store::sync_epoch`).
struct Begin {
    phase: SyncPhase,
    mode: Option<SyncMode>,
    epoch: i64,
    cursor: i64,
    hub_id: Option<String>,
    restore_gen: i64,
    attention: Option<String>,
    cfg: SyncConfig,
    /// What this device says about itself on this cycle's requests (never on health).
    report: DeviceReport,
}

fn begin(state: &StoreState, secrets: &Secrets) -> Result<Begin, CycleError> {
    let model = model(); // a syscall, once — outside the lock
    let mut store = state.lock().unwrap();
    if !store.sync_enabled() || store.sync_mode().is_none() {
        return Err(CycleError::NotConfigured);
    }
    let cfg = hub_config(&mut store, secrets).map_err(CycleError::Failed)?;
    Ok(Begin {
        phase: store.sync_phase(),
        mode: store.sync_mode(),
        epoch: store.sync_epoch(),
        cursor: store.sync_cursor().unwrap_or(0),
        hub_id: store.sync_hub_id().map(str::to_string),
        restore_gen: store.sync_restore_gen(),
        attention: store.sync_attention().map(str::to_string),
        report: report_of(&store, model),
        cfg,
    })
}

// MARK: - The thread

/// The desktop's loop (`platform::desktop::setup`).
pub fn spawn(app: AppHandle) {
    spawn_with(app, Schedule::DESKTOP);
}

/// Start the loop on `schedule` — the desktop's, or (Phase 8) mobile's. The poll is
/// overridden by `PROMPTFLOW_SYNC_POLL_SECS` (5..=600), read once here: the dev and
/// playground knob, never a user setting.
pub fn spawn_with(app: AppHandle, schedule: Schedule) {
    let schedule =
        schedule.with_poll_override(std::env::var("PROMPTFLOW_SYNC_POLL_SECS").ok().as_deref());
    sync_trace!(
        "launch identity={} poll={} remote={}",
        match keychain::identity() {
            keychain::Identity::Production => "prod".to_string(),
            keychain::Identity::Namespaced(ns) => format!("ns:{ns}"),
        },
        schedule.poll.map_or(0, |p| p.as_secs()),
        u8::from(keychain::remote_env())
    );
    if let Some(state) = app.try_state::<StoreState>() {
        LIVE_SWITCH.store(live_switch(&state.lock().unwrap()), Ordering::SeqCst);
    }
    let (tx, rx) = std::sync::mpsc::channel();
    *sender().lock().unwrap() = Some(tx.clone());
    std::thread::spawn(move || run(app, rx, tx, schedule));
}

/// One agent with the loop's timeouts — the thread's, and each Seed / Join preflight's.
pub fn agent() -> ureq::Agent {
    agent_with(CONNECT_TIMEOUT, REQUEST_TIMEOUT)
}

/// Redirects are NOT followed (attack-security m1): ureq would carry the Cloudflare Access
/// headers to any `Location`, plain http included, and Access answers a bad service token
/// with a 302 to its login page — which, followed, read as "could not read the hub's
/// health". A 3xx is answered as Access's refusal instead: `explain(403, "")` wherever a
/// reply's status is read, and `health_fail`'s 3xx arm for health.
fn agent_with(connect: Duration, global: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(connect))
        .timeout_global(Some(global))
        .max_redirects(0)
        .build()
        .new_agent()
}

/// What a cycle's requests go out on: the agent and, for a background flush, the instant
/// no request may outlive.
///
/// The deadline is applied PER REQUEST, never by building an agent with the time left:
/// ureq 3's `timeout_global` starts its clock at each request, so an agent capped to the
/// time left at the start of a flush round let every request of that round — the pull's
/// pages, the push, each 413 halving, a snapshot — run that long again (a 20 s pull then
/// gave the push another full budget, and the round ended long after iOS had stopped
/// waiting). Each request is given only what is LEFT, and none starts once it has passed.
#[derive(Clone, Copy)]
pub struct Net<'a> {
    agent: &'a ureq::Agent,
    deadline: Option<Instant>,
}

/// The error a request reports when its flush's deadline passed before it could start.
pub const OUT_OF_TIME: &str = "the background flush ran out of time before its next request";

impl<'a> Net<'a> {
    /// Requests on `agent` under its own timeouts (the loop's ordinary cycles).
    pub fn new(agent: &'a ureq::Agent) -> Net<'a> {
        Net { agent, deadline: None }
    }

    /// Requests on `agent` that all end by `deadline` (a background flush's).
    pub fn until(agent: &'a ureq::Agent, deadline: Instant) -> Net<'a> {
        Net {
            agent,
            deadline: Some(deadline),
        }
    }

    /// `req`, bounded by what is left of the deadline — or refused, once nothing is.
    fn bound<B>(&self, req: ureq::RequestBuilder<B>) -> Result<ureq::RequestBuilder<B>, String> {
        let Some(deadline) = self.deadline else {
            return Ok(req);
        };
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(OUT_OF_TIME.into());
        }
        Ok(req
            .config()
            .timeout_global(Some(REQUEST_TIMEOUT.min(left)))
            .timeout_connect(Some(CONNECT_TIMEOUT.min(left)))
            .build())
    }
}

impl<'a> From<&'a ureq::Agent> for Net<'a> {
    fn from(agent: &'a ureq::Agent) -> Net<'a> {
        Net::new(agent)
    }
}

/// The thread: `drive_with` with the app's cycle, its flush, its `nudge` and its live hooks.
/// The agent the cycle renews and the one a waiter clones are ONE cell, so a wait always rides
/// the pool the last cycle drew from.
fn run(app: AppHandle, rx: Receiver<Nudge>, tx: Sender<Nudge>, schedule: Schedule) {
    let agent = std::rc::Rc::new(std::cell::RefCell::new(agent()));
    let cell = agent.clone();
    let handle = app.clone();
    let mut hooks = AppHooks { app: app.clone(), agent, tx };
    drive_with(
        rx,
        schedule,
        move |confirm, fresh_agent| {
            if fresh_agent {
                *cell.borrow_mut() = self::agent();
            }
            let agent = cell.borrow().clone();
            let out = cycle(&handle, Net::new(&agent), confirm);
            sync_trace!("cycle {:?}", out.ran);
            out
        },
        |deadline| flush_now(&app, deadline),
        nudge,
        &mut hooks,
        jitter_source(),
    );
}

/// The app's live hooks (design-p14 §4.2.4): the gate's facts from the two atomics, a wait
/// started on the loop's own channel and agent, the line published when it differs, and (the
/// Mac) visibility re-read after every cycle.
struct AppHooks {
    app: AppHandle,
    agent: std::rc::Rc<std::cell::RefCell<ureq::Agent>>,
    tx: Sender<Nudge>,
}

impl LoopHooks for AppHooks {
    fn facts(&mut self) -> GateFacts {
        GateFacts {
            switch: LIVE_SWITCH.load(Ordering::SeqCst),
            visible: VISIBLE.load(Ordering::SeqCst),
        }
    }

    fn start(&mut self, arm: &Arm, offer: &LiveOffer) -> Start {
        let Some(state) = self.app.try_state::<StoreState>() else {
            return Start::Stale;
        };
        let agent = self.agent.borrow().clone();
        start_wait(state.inner(), &agent, &self.tx, arm, offer, LIVE_MARGIN, None)
    }

    fn shown(&mut self, s: Option<LiveShown>) {
        if status().live != s {
            sync_trace!("live shown {}", LiveShown::name(s));
            publish(&self.app, |st| st.live = s);
        }
    }

    fn cycle_ended(&mut self) {
        #[cfg(target_os = "macos")]
        crate::platform::reread_visibility_after_cycle(&self.app);
    }
}

/// What the loop's shell asks of its caller beyond the cycle and the flush (Phase 14). The
/// defaults are a loop with live updates switched off.
pub(crate) trait LoopHooks {
    /// The switch and the window visibility, read at each message.
    fn facts(&mut self) -> GateFacts {
        GateFacts { switch: false, visible: true }
    }
    /// Start a wait: `Stale` unless the store's epoch is still the offer's and sync is on
    /// (read under a brief lock on THIS thread, released before anything else), then a thread.
    fn start(&mut self, _arm: &Arm, _offer: &LiveOffer) -> Start {
        Start::Stale
    }
    /// The live line as it now stands.
    fn shown(&mut self, _s: Option<LiveShown>) {}
    /// A waiter's answer reached the loop (headless runs count them).
    fn answered(&mut self, _a: &Answered) {}
    /// A cycle has ended (before the core is told).
    fn cycle_ended(&mut self) {}
    /// When the loop should return of its own accord (headless runs); `None` = never.
    fn stop_at(&self) -> Option<Instant> {
        None
    }
}

/// Live updates switched off: what `drive` runs with.
#[cfg(test)]
struct NoLive;
#[cfg(test)]
impl LoopHooks for NoLive {}

/// A backoff jitter in [0.5, 1.0] per call, from std's per-process random keys (no crate).
fn jitter_source() -> Box<dyn FnMut() -> f64> {
    use std::hash::{BuildHasher, Hasher};
    let mut n = 0u64;
    Box::new(move || {
        n += 1;
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(n);
        0.5 + 0.5 * (h.finish() as f64 / u64::MAX as f64)
    })
}

/// The loop before Phase 14, kept as a thin wrapper over `drive_with` with live updates off —
/// the scripted loop tests run through it unchanged.
#[cfg(test)]
fn drive(
    rx: Receiver<Nudge>,
    schedule: Schedule,
    mut cycle: impl FnMut(bool, bool) -> Ran,
    flush: impl FnMut(Instant) -> Flushed,
    again: impl Fn(Nudge),
) {
    drive_with(
        rx,
        schedule,
        move |confirm, fresh_agent| CycleOut { ran: cycle(confirm, fresh_agent), pages: 1, live: None },
        flush,
        again,
        &mut NoLive,
        Box::new(|| 1.0),
    )
}

/// The loop: a grace, one cycle, then whatever `LoopCore` says — every trigger, timing and
/// live decision is the core's (`loop_core.rs`), and nothing here decides one: this is the
/// shell that owns the thread, the clock and the channel. Free of the `AppHandle` so a test
/// can run it: `cycle(confirm, fresh_agent)` runs one cycle, `flush(deadline)` a background
/// flush, `again` is how the loop asks for another cycle at once (the app's `nudge(Now)`,
/// queued behind whatever is already waiting), and `hooks` are live updates' (`NoLive` for
/// none). Returns when every sender is gone, or at `hooks.stop_at()`.
fn drive_with(
    rx: Receiver<Nudge>,
    schedule: Schedule,
    mut cycle: impl FnMut(bool, bool) -> CycleOut,
    mut flush: impl FnMut(Instant) -> Flushed,
    again: impl Fn(Nudge),
    hooks: &mut dyn LoopHooks,
    jitter: Box<dyn FnMut() -> f64>,
) {
    let mut core = LoopCore::new(schedule, Instant::now(), jitter);
    // Let the windows load before the first cycle, exactly as the auto-archive sweep
    // does — a cold launch has enough to do.
    std::thread::sleep(schedule.grace);
    let mut queue: std::collections::VecDeque<Action> = core.start(hooks.facts(), Instant::now()).into();
    loop {
        // Perform the actions in order; what an action's result asks for comes right after it.
        while let Some(action) = queue.pop_front() {
            let more = match action {
                Action::Cycle { confirm, fresh_agent } => {
                    sync_trace!("step Cycle confirm={confirm} fresh={fresh_agent}");
                    let out = cycle(confirm, fresh_agent);
                    hooks.cycle_ended();
                    core.on_cycle_end(out, fresh_agent, hooks.facts(), Instant::now())
                }
                Action::Flush(f) => {
                    sync_trace!("step Flush");
                    let result = flush(f.deadline());
                    let more = core.on_flush_end(&result, Instant::now());
                    f.finish(result);
                    more
                }
                Action::Again => {
                    again(Nudge::Now);
                    Vec::new()
                }
                Action::Arm(arm, offer) => {
                    sync_trace!("live arm gen={} since={} secs={}", arm.gen, arm.since, arm.secs);
                    let how = hooks.start(&arm, &offer);
                    sync_trace!("live started gen={} {}", arm.gen, how.name());
                    core.on_started(arm.gen, how, Instant::now())
                }
                Action::Shown(s) => {
                    hooks.shown(s);
                    Vec::new()
                }
            };
            if let Some(why) = core.take_disarmed() {
                sync_trace!("live disarm why={why}");
            }
            // An event's actions end `[Cycle | Flush | Arm, …, Shown]`, and what performing one
            // returns runs BEFORE the rest of the queue. When that carries a line of its own, it
            // is fresher than any line still queued — those were computed before this action ran
            // — so they are dropped: performed after it, a stale one undid it (C9, sim L5: Sync
            // Now's cycle against v0.2.0 showed "doesn't offer live updates yet", and the line
            // queued behind that cycle put "paused" back at once).
            if more.iter().any(|m| matches!(m, Action::Shown(_))) {
                queue.retain(|m| !matches!(m, Action::Shown(_)));
            }
            for m in more.into_iter().rev() {
                queue.push_front(m);
            }
        }
        let stop = hooks.stop_at();
        if stop.is_some_and(|s| Instant::now() >= s) {
            return;
        }
        let wake = match (core.wake_at(), stop) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        let msg = match wake {
            Some(at) => match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
                Ok(n) => Some(n),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            },
            None => match rx.recv() {
                Ok(n) => Some(n),
                Err(_) => return,
            },
        };
        let now = Instant::now();
        let acts = match msg {
            Some(n) => {
                if let Nudge::Live(LiveEvent::Answer(a)) = &n {
                    sync_trace!("live answer gen={} {} ms={}", a.gen, a.outcome.name(), a.elapsed.as_millis());
                    hooks.answered(a);
                }
                core.on_message(n, hooks.facts(), now)
            }
            None if stop.is_some_and(|s| now >= s) => return,
            None => core.on_timeout(hooks.facts(), now),
        };
        if let Some(why) = core.take_disarmed() {
            sync_trace!("live disarm why={why}");
        }
        queue = acts.into();
    }
}

// MARK: - The waiter (Phase 14, design-p14 §4.2.3)

/// The most a wait's reply may be: it is one boolean and one number.
const WAIT_REPLY_BYTES: u64 = 64 << 10;

/// ONE `GET /v1/wait` from `since`, held up to `secs` by the hub — on `agent` (a clone of the
/// loop's: its connection returns to the pool the triggered pull draws from), with a timeout of
/// its OWN, the hold plus `margin` (`Net::bound` caps at `REQUEST_TIMEOUT`, and the agent's own
/// global timeout would cut a held request). Touches no store and no status: its answer only
/// ever rings the loop's doorbell.
pub fn live_wait_once(agent: &ureq::Agent, cfg: &SyncConfig, since: i64, secs: u32, margin: Duration) -> crate::live::Outcome {
    use crate::live::Outcome as O;
    let url = format!(
        "{}/v1/wait?since={since}&device={}&wait={secs}",
        cfg.url,
        urlencode(&cfg.device_id)
    );
    let mut req = agent
        .get(&url)
        .config()
        .timeout_global(Some(Duration::from_secs(u64::from(secs)) + margin))
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .http_status_as_error(false)
        .build();
    for (k, v) in auth_headers(cfg) {
        req = req.header(k, &v);
    }
    let Ok(mut res) = req.call() else {
        return O::Failed;
    };
    match res.status().as_u16() {
        200 => match res.body_mut().with_config().limit(WAIT_REPLY_BYTES).read_json::<WaitResponse>() {
            Ok(w) if w.protocol_version == PROTOCOL_VERSION && w.changed => O::Changed { latest_seq: w.latest_seq },
            Ok(w) if w.protocol_version == PROTOCOL_VERSION => O::Quiet,
            _ => O::Failed,
        },
        300..=399 | 401 | 403 => O::Refused,
        404 => O::NotOffered,
        503 => O::Busy,
        _ => O::Failed,
    }
}

/// Sends its thread's ONE answer: `send`, or — if the body ends any other way, a panic
/// included — `Failed` from `Drop`. So every waiter thread answers exactly once, and the
/// controller's count of threads alive stays exact with no shared counter to race.
struct AnswerGuard {
    gen: u64,
    tx: Sender<Nudge>,
    started: Instant,
    sent: bool,
}

impl AnswerGuard {
    fn send(&mut self, outcome: crate::live::Outcome) {
        self.sent = true;
        let a = Answered { gen: self.gen, outcome, elapsed: self.started.elapsed() };
        let _ = self.tx.send(Nudge::Live(LiveEvent::Answer(a)));
    }
}

impl Drop for AnswerGuard {
    fn drop(&mut self) {
        if !self.sent {
            self.send(crate::live::Outcome::Failed);
        }
    }
}

/// The waiter threads alive, as a headless run counts them for its report (the controller
/// keeps its own exact count from the answers): +1 before the spawn, −1 as the thread ends.
type Tally = std::sync::Arc<std::sync::atomic::AtomicUsize>;

/// A waiter thread for arm `gen`, answering on `tx` with whatever `wait` returns.
fn spawn_waiter(gen: u64, tx: Sender<Nudge>, wait: impl FnOnce() -> crate::live::Outcome + Send + 'static) -> Start {
    let spawned = std::thread::Builder::new().name("pf-live-wait".into()).spawn(move || {
        let mut guard = AnswerGuard { gen, tx, started: Instant::now(), sent: false };
        let outcome = wait();
        guard.send(outcome);
    });
    match spawned {
        Ok(_) => Start::Started,
        Err(_) => Start::SpawnFailed,
    }
}

/// The `start` hook (the app's and `run_headless`'s): `Stale` unless the store's epoch is still
/// the offer's and sync is on — read under a brief lock on THIS (the loop's) thread, released
/// before anything else — so an arm queued behind a Save, a Leave or a pairing never sends the
/// old bearer to the old URL; then a waiter thread with the offer's own configuration.
fn start_wait(
    state: &StoreState,
    agent: &ureq::Agent,
    tx: &Sender<Nudge>,
    arm: &Arm,
    offer: &LiveOffer,
    margin: Duration,
    tally: Option<&Tally>,
) -> Start {
    let current = {
        let store = state.lock().unwrap();
        store.sync_epoch() == arm.epoch && store.sync_enabled()
    };
    if !current {
        return Start::Stale;
    }
    let (agent, cfg) = (agent.clone(), offer.cfg.clone());
    let (since, secs) = (arm.since, arm.secs);
    let tally = tally.cloned();
    if let Some(t) = &tally {
        t.fetch_add(1, Ordering::SeqCst);
    }
    let leave = tally.clone();
    let how = spawn_waiter(arm.gen, tx.clone(), move || {
        struct Leave(Option<Tally>);
        impl Drop for Leave {
            fn drop(&mut self) {
                if let Some(t) = &self.0 {
                    t.fetch_sub(1, Ordering::SeqCst);
                }
            }
        }
        let _leave = Leave(leave);
        live_wait_once(&agent, &cfg, since, secs, margin)
    });
    if how != Start::Started {
        if let Some(t) = &tally {
            t.fetch_sub(1, Ordering::SeqCst);
        }
    }
    how
}

/// What `run_headless` saw.
#[derive(Debug, Clone, Default)]
pub struct HeadlessReport {
    /// Cycles run.
    pub cycles: usize,
    /// Waits started (`Started`).
    pub waits: usize,
    /// Every answer that reached the loop, current or stale, in order.
    pub outcomes: Vec<crate::live::Outcome>,
    /// The most waiter threads alive at once.
    pub max_alive: usize,
    /// The live line at the end.
    pub shown: Option<LiveShown>,
}

/// The app's loop with no `AppHandle` (Phase 14): `drive_with` over `run_cycle_with` on
/// `state`, a channel of its own, the same `start` (its epoch check included), the switch and
/// the visibility as given, for `for_how_long`. Tests and the playground pass a `Schedule` of
/// their own — `grace: 0` and `poll: None` for a delivery test, so neither a grace cycle nor a
/// poll can deliver inside its window.
pub fn run_headless(
    state: &StoreState,
    secrets: &Secrets,
    schedule: Schedule,
    switch: bool,
    visible: bool,
    for_how_long: Duration,
) -> HeadlessReport {
    use std::cell::RefCell;
    use std::rc::Rc;
    let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
    let agent = Rc::new(RefCell::new(self::agent()));
    let report = Rc::new(RefCell::new(HeadlessReport::default()));
    struct Hooks<'a> {
        state: &'a StoreState,
        agent: Rc<RefCell<ureq::Agent>>,
        tx: Sender<Nudge>,
        facts: GateFacts,
        stop: Instant,
        alive: Tally,
        report: Rc<RefCell<HeadlessReport>>,
    }
    impl LoopHooks for Hooks<'_> {
        fn facts(&mut self) -> GateFacts {
            self.facts
        }
        fn start(&mut self, arm: &Arm, offer: &LiveOffer) -> Start {
            // The app's own start — its epoch check included — counting the threads alive.
            let agent = self.agent.borrow().clone();
            let how = start_wait(self.state, &agent, &self.tx, arm, offer, LIVE_MARGIN, Some(&self.alive));
            if how == Start::Started {
                let mut r = self.report.borrow_mut();
                r.waits += 1;
                r.max_alive = r.max_alive.max(self.alive.load(Ordering::SeqCst));
            }
            how
        }
        fn shown(&mut self, s: Option<LiveShown>) {
            self.report.borrow_mut().shown = s;
        }
        fn answered(&mut self, a: &Answered) {
            self.report.borrow_mut().outcomes.push(a.outcome);
        }
        fn stop_at(&self) -> Option<Instant> {
            Some(self.stop)
        }
    }
    let mut hooks = Hooks {
        state,
        agent: agent.clone(),
        tx: tx.clone(),
        facts: GateFacts { switch, visible },
        stop: Instant::now() + for_how_long,
        alive: Default::default(),
        report: report.clone(),
    };
    let counted = report.clone();
    let again_tx = tx.clone();
    drive_with(
        rx,
        schedule,
        move |confirm, fresh_agent| {
            if fresh_agent {
                *agent.borrow_mut() = self::agent();
            }
            let a = agent.borrow().clone();
            counted.borrow_mut().cycles += 1;
            let out = match run_cycle_with(Net::new(&a), state, secrets, confirm, &mut |_| {}) {
                Ok(c) => CycleOut { ran: Ran::Done { again: c.come_back_now }, pages: c.pages, live: c.live },
                Err(e) => CycleOut {
                    ran: match e {
                        CycleError::NotConfigured => Ran::Off,
                        CycleError::Abandoned => Ran::Abandoned,
                        CycleError::NeedsAttention(_) => Ran::Stopped,
                        CycleError::MassDelete(_) => Ran::Held,
                        CycleError::Failed(e) => Ran::Failed(e),
                    },
                    pages: 0,
                    live: None,
                },
            };
            sync_trace!("cycle {:?}", out.ran);
            out
        },
        |_| Flushed::Idle,
        move |n| {
            let _ = again_tx.send(n);
        },
        &mut hooks,
        jitter_source(),
    );
    drop(hooks);
    let r = report.borrow().clone();
    r
}

/// Local commits announced so far (`nudge(Commit)` counts them): a flush round compares
/// the count before and after, so an edit that reached the store WHILE the round ran — the
/// webview's IPC is asynchronous, and the last keystrokes before the home button can land
/// after the flush began — is sent by another round rather than left for the next
/// foreground (attack-platform minor 2).
fn local_commits() -> u64 {
    LOCAL_COMMITS.load(std::sync::atomic::Ordering::SeqCst)
}

static LOCAL_COMMITS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// The three cases where the loop goes again at once: more to do right away, the
/// configuration moved under the cycle, a hold weighed under a configuration since changed.
pub(crate) fn wants_now(r: &Ran) -> bool {
    matches!(r, Ran::Done { again: true } | Ran::Abandoned | Ran::StaleHold)
}

/// A background flush (see `pacer::flush_loop`): rounds of the ordinary `cycle` — so the
/// keychain is read outside the lock, the status is published and a phase change announced
/// exactly as for any cycle — every request of them bounded by the deadline itself
/// (`Net::until`: each gets only the time left, none starts after it), for as long as this
/// device may push and has something queued (read under a brief lock on THIS thread, never
/// the main one). Never with the mass-delete confirmation. On an agent of its own, so no
/// round reuses a pooled connection the network change behind a suspension has killed.
fn flush_now(app: &AppHandle, deadline: Instant) -> Flushed {
    let Some(state) = app.try_state::<StoreState>() else {
        return Flushed::NotRunning;
    };
    let agent = agent();
    crate::pacer::flush_loop(
        deadline,
        Instant::now,
        || {
            let store = state.lock().unwrap();
            store.may_push().is_some() && store.pending_count() > 0
        },
        |_left| flush_round_counted(local_commits, || cycle(app, Net::until(&agent, deadline), false).ran),
    )
}

/// One flush round: `run` (the ordinary cycle), and whether a local edit was committed
/// WHILE it ran — `commits` read before and after (`local_commits`, which `nudge(Commit)`
/// counts). Such an edit is owed and the round could not have carried it, so the flush goes
/// again (`flush_round`).
fn flush_round_counted(commits: impl Fn() -> u64, run: impl FnOnce() -> Ran) -> Result<bool, String> {
    let before = commits();
    let ran = run();
    sync_trace!("flush round {ran:?}");
    flush_round(ran, commits() != before)
}

/// What one flush round's cycle means for the flush (attack-data minor 8): more to do now →
/// go again; the configuration moved under it or a stale hold → go again (the next round
/// re-reads whether anything may be pushed); a failure or a 428 → stop with the reason;
/// switched off or stopped → nothing more to send. A round that finished while a local
/// edit was committed during it goes again too: that edit is owed, and the round could not
/// have carried it.
fn flush_round(r: Ran, committed_meanwhile: bool) -> Result<bool, String> {
    match r {
        Ran::Done { again } => Ok(again || committed_meanwhile),
        Ran::Abandoned | Ran::StaleHold => Ok(true),
        Ran::Failed(e) => Err(e),
        Ran::Held => Err("held: deletions wait for a confirmation".into()),
        Ran::Off | Ran::Stopped => Ok(false),
    }
}

/// How one `cycle` went — what the thread and a flush decide on (and, Phase 14, what the
/// loop's core judges a cycle's live offer by: `loop_core.rs`).
#[derive(Debug, PartialEq)]
pub(crate) enum Ran {
    Done { again: bool },
    Failed(String),
    /// A mass-delete hold, shown.
    Held,
    /// NeedsAttention: a hub this device does not know.
    Stopped,
    Abandoned,
    /// Not configured, or switched off.
    Off,
    /// A mass-delete hold weighed under a configuration that has since changed.
    StaleHold,
}

/// Tell every window the configuration changed (a Seed, a Join, a Leave, a toggle, a
/// device stopped by a hub it does not know), so a Settings panel left open elsewhere
/// re-reads its phase instead of offering an action that no longer applies.
pub fn emit_config(app: &AppHandle) {
    let _ = app.emit("sync://config", ());
}

/// Start the status afresh after a configuration change: a 428 banner or an error from
/// the old configuration says nothing about the new one. The conflicts list is not the
/// configuration's — it outlives a Leave and a Join — so its count stays; and so does the
/// live line (Phase 14): the live controller's state survives a configuration change, and the
/// loop corrects the line at its next event whenever it differs.
pub fn reset_status(app: &AppHandle, configured: bool) {
    publish(app, |s| *s = reset_of(s, configured));
}

/// What `reset_status` leaves.
fn reset_of(s: &SyncStatus, configured: bool) -> SyncStatus {
    SyncStatus {
        configured,
        conflicts: s.conflicts,
        conflicts_rev: s.conflicts_rev,
        live: s.live,
        ..SyncStatus::default()
    }
}

/// One cycle for the loop: its outcome published, and — a cycle that pulled — the pages it
/// took and its live offer (every other outcome offers nothing).
fn cycle(app: &AppHandle, net: Net, confirm_mass_delete: bool) -> CycleOut {
    let ran = |ran: Ran| CycleOut { ran, pages: 0, live: None };
    let Some(state) = app.try_state::<StoreState>() else {
        return ran(Ran::Off);
    };
    let (configured, before) = {
        let store = state.lock().unwrap();
        // A list kept before a Leave is still there to show, configured or not.
        publish_conflicts(app, &store);
        (
            store.sync_enabled() && store.sync_mode().is_some(),
            (store.sync_phase(), store.sync_epoch()),
        )
    };
    if !configured {
        publish(app, |s| {
            s.configured = false;
            s.syncing = false;
            s.error = None;
            s.blocked_deletes = None;
            s.hold_kills = None;
            s.hold_threshold = None;
            s.notice = None;
            s.attention = None;
        });
        return ran(Ran::Off);
    }
    // The keychain is read OUTSIDE the store lock: it spawns a process on the Mac. A
    // keychain that cannot be read (an iPad locked since a restart) is said as such — never
    // as "no bearer token is saved", which sends the user off to re-enter one.
    let secrets = match Secrets::load() {
        Ok(s) => s,
        Err(e) => {
            let e = format!("the keychain could not be read: {e}");
            publish(app, |s| {
                s.configured = true;
                s.syncing = false;
                s.failures = s.failures.saturating_add(1);
                s.error = Some(e.clone());
            });
            return ran(Ran::Failed(e));
        }
    };
    publish(app, |s| {
        s.configured = true;
        s.syncing = true;
    });

    // Every applied change is broadcast THE MOMENT it is committed — each pulled page,
    // the snapshot, the push's repairs — never held until the cycle ends. With paging and
    // 413 retries a cycle can run for minutes, and a window still showing the pre-page
    // outline sends any keystroke on a remotely-changed node back as stale text with a
    // fresh clock, which wins. (It also means a cycle that pulled and then failed to push
    // has already told every window; the 428 path repeats every cycle until the user
    // confirms, and dropping its deltas would strand the windows for that whole time.)
    let outcome = run_cycle_with(net, state.inner(), &secrets, confirm_mass_delete, &mut |d| {
        emit(app, d)
    });
    let after = {
        let store = state.lock().unwrap();
        // Whatever the outcome below — a pull can keep text and the push then fail, be
        // held by a 428, or be abandoned — the list's count goes out now, under the lock it
        // was read with; nothing after this touches it.
        publish_conflicts(app, &store);
        (store.sync_phase(), store.sync_epoch())
    };
    let effects = after_cycle(before, after);
    if effects.emit_config {
        // The phase moved — a seed, a bootstrap, a stop — whatever came after it in the
        // same run: every window re-reads, even when the push behind a seed then failed.
        emit_config(app);
    }
    let c = match outcome {
        Ok(c) => c,
        Err(CycleError::NotConfigured) => {
            publish(app, |s| {
                s.configured = false;
                s.syncing = false;
            });
            return ran(Ran::Off);
        }
        Err(CycleError::Abandoned) => {
            // The configuration moved under the cycle; whoever moved it has already
            // reset the status. Go again under the new one (the loop's `wants_now`).
            publish(app, |s| s.syncing = false);
            return ran(Ran::Abandoned);
        }
        Err(CycleError::NeedsAttention(reason)) => {
            publish(app, |s| {
                s.syncing = false;
                s.error = Some(reason.clone());
                s.attention = Some(reason);
            });
            return ran(Ran::Stopped);
        }
        Err(CycleError::MassDelete(_)) if !effects.show_mass_delete => {
            // Held under a configuration that has since changed (a Leave, a Join, a
            // switch): the reset that change made stands, and the next cycle weighs the
            // queue as it now is (`wants_now` goes again).
            publish(app, |s| s.syncing = false);
            return ran(Ran::StaleHold);
        }
        Err(CycleError::MassDelete(hold)) => {
            let pending_deletes = state.lock().unwrap().outbox_delete_count();
            sync_trace!(
                "hold kills={} threshold={} deletes={pending_deletes}",
                hold.kills.map_or("?".into(), |k| k.to_string()),
                hold.threshold.map_or("?".into(), |t| t.to_string())
            );
            publish(app, |s| {
                s.syncing = false;
                s.failures = s.failures.saturating_add(1);
                s.blocked_deletes = Some(pending_deletes);
                s.hold_kills = hold.kills;
                s.hold_threshold = hold.threshold;
                s.error = Some(format!(
                    "sync paused: {pending_deletes} deletion{} pending — the server holds back \
                     an unusually large delete until you confirm it below",
                    if pending_deletes == 1 { "" } else { "s" }
                ));
            });
            return ran(Ran::Held);
        }
        Err(CycleError::Failed(e)) => {
            publish(app, |s| {
                s.syncing = false;
                s.failures = s.failures.saturating_add(1);
                s.error = Some(e.clone());
            });
            return ran(Ran::Failed(e));
        }
    };

    let pending = state.lock().unwrap().pending_count();
    publish(app, |s| {
        s.syncing = false;
        s.failures = 0;
        s.error = None;
        s.attention = None;
        s.blocked_deletes = None;
        s.hold_kills = None;
        s.hold_threshold = None;
        s.last_synced_at = Some(promptflow_core::model::now_ms());
        s.pending = pending;
        s.notice = c.notice;
    });
    CycleOut {
        ran: Ran::Done { again: c.come_back_now },
        pages: c.pages,
        live: c.live,
    }
}

/// What the thread does around a cycle besides publishing its outcome.
#[derive(Debug, PartialEq)]
struct AfterCycle {
    /// The phase moved during the run (a seed, a bootstrap, a stop): tell every window —
    /// even when what came after it in the same run failed, or the panel goes on saying
    /// "Seeding… waiting for the first sync" over a seeded store.
    emit_config: bool,
    /// A mass-delete hold may be shown only for the configuration it was weighed under:
    /// if the epoch moved (a Leave, a Join, a switch), the reset that change made to the
    /// status must not be painted over with a stale 428 banner.
    show_mass_delete: bool,
}

/// `before` and `after` are (phase, epoch) read under the lock either side of the run.
fn after_cycle(before: (SyncPhase, i64), after: (SyncPhase, i64)) -> AfterCycle {
    AfterCycle {
        emit_config: before.0 != after.0,
        show_mass_delete: before.1 == after.1,
    }
}

/// What a cycle can fail with. The mass-delete case is separate because it is not an
/// error the user should retry — it needs a decision from them; so is a hub this device
/// does not recognise, which needs them to leave sync and seed or join again.
#[derive(Debug)]
pub enum CycleError {
    /// Sync is switched off, or this store has no mode (it has not seeded or joined).
    NotConfigured,
    /// The hub's mass-delete tripwire held the push: what it would kill, and the threshold.
    MassDelete(Hold),
    Failed(String),
    /// The hub answering is not the one this device seeded or joined — its database was
    /// reset or replaced. Recorded (the phase is NeedsAttention), and nothing more is
    /// pulled or pushed until the user leaves sync.
    NeedsAttention(String),
    /// The configuration changed (Seed, Join, Leave, a switch) while this cycle was in
    /// flight. Nothing it fetched after that point was applied; nothing was pushed.
    Abandoned,
}

/// What a cycle that PULLED tells the loop about live updates (Phase 14, D14.2): the hub
/// named `liveWait` on the cycle's last page. `cfg` is the cycle's own `SyncConfig` — it
/// passed `check_url` and carries the secrets the cycle loaded — so the waiter needs no store,
/// no keychain and no lock (design-p14 principle 2). Its `Debug` redacts both secrets.
#[derive(Clone, Debug)]
pub struct LiveOffer {
    /// The hub's `liveWait`: the longest hold it grants, in seconds.
    pub wait_secs: u32,
    /// The cursor the store holds as the cycle returns.
    pub cursor: i64,
    /// The configuration epoch the cycle ran under.
    pub epoch: i64,
    pub cfg: SyncConfig,
}

impl LiveOffer {
    /// What the live controller keeps of it.
    pub fn facts(&self) -> crate::live::OfferFacts {
        crate::live::OfferFacts {
            wait_secs: self.wait_secs,
            cursor: self.cursor,
            epoch: self.epoch,
        }
    }
}

/// What a cycle that did not fail hands back.
#[derive(Default)]
pub struct Cycle {
    /// The deltas, in order — filled only by `run_cycle`, the collecting form;
    /// `run_cycle_with` hands each one to its callback as it is committed instead.
    pub deltas: Vec<crate::store::Delta>,
    /// See `SyncStatus::notice`.
    pub notice: Option<String>,
    /// How many changes pages the pull took.
    pub pages: usize,
    /// How many times a 413 halved the push.
    pub halvings: usize,
    /// There is more to do right away: a full push batch, rows deferred or cut by a 413,
    /// a snapshot just merged, a joiner's bootstrap just landed. The DESKTOP thread
    /// answers it with `nudge(Now)`; a caller without that thread (a test, the mobile loop
    /// to come) simply runs another cycle.
    pub come_back_now: bool,
    /// This cycle seeded the hub: that many nodes were queued for it (SeedPending).
    pub seeded: Option<usize>,
    /// This cycle was a joiner's bootstrap and nothing else (JoinPending).
    pub bootstrapped: bool,
    /// Live updates (Phase 14): the hub named `liveWait` on this cycle's last page. Set right
    /// after the pull loop, so EVERY ordinary return offers — the idle cycle's "nothing
    /// queued" included; the bootstrap and the snapshot paths offer nothing (their cursor
    /// moved), and a cycle that fails returns no `Cycle` at all.
    pub live: Option<LiveOffer>,
}

/// ONE sync cycle: pull → apply → push → apply the repairs that came back.
///
/// Deliberately free of `AppHandle`, so the integration test can drive it against a real
/// store and a real running hub — this is the code path that actually carries Ryan's
/// outline between devices, and it should not be the one part that is only ever exercised
/// by hand.
///
/// The collecting form of `run_cycle_with`: every delta comes back in `Cycle::deltas`
/// (or beside the error) instead of through a callback — what a test that only wants the
/// outcome uses.
pub fn run_cycle<'a>(
    net: impl Into<Net<'a>>,
    state: &StoreState,
    secrets: &Secrets,
    confirm_mass_delete: bool,
) -> Result<Cycle, (CycleError, Vec<crate::store::Delta>)> {
    let mut deltas = Vec::new();
    let r = run_cycle_with(net, state, secrets, confirm_mass_delete, &mut |d| deltas.push(d));
    match r {
        Ok(mut c) => {
            c.deltas = deltas;
            Ok(c)
        }
        Err(e) => Err((e, deltas)),
    }
}

/// ONE sync cycle, handing each delta to `on_delta` as soon as the change it describes is
/// committed — after each pulled page, after a snapshot, after the push's repairs — and
/// always with the store lock RELEASED, so the callback may take it. It emits nothing
/// itself; the app's callback broadcasts.
///
/// What it does depends on the phase it begins in (`Store::sync_phase`):
/// SeedPending weighs the hub and seeds it, then carries on as Seeded; JoinPending fetches
/// the snapshot, lands it (`apply_bootstrap`) and returns WITHOUT pushing; Seeded and
/// Joined run the ordinary pull → push; NeedsAttention does nothing at all. The epoch is
/// captured with the cursor and compared at every later lock: if the configuration moved
/// in between, the cycle is abandoned before it applies anything else.
pub fn run_cycle_with<'a>(
    net: impl Into<Net<'a>>,
    state: &StoreState,
    secrets: &Secrets,
    confirm_mass_delete: bool,
    on_delta: &mut dyn FnMut(crate::store::Delta),
) -> Result<Cycle, CycleError> {
    let net: Net = net.into();
    let mut out = Cycle::default();
    let mut b = begin(state, secrets)?;
    match b.phase {
        SyncPhase::Unconfigured => return Err(CycleError::NotConfigured),
        SyncPhase::NeedsAttention => {
            return Err(CycleError::NeedsAttention(b.attention.clone().unwrap_or_default()))
        }
        SyncPhase::JoinPending => return bootstrap(net, state, &b, out, on_delta),
        SyncPhase::SeedPending => {
            out.seeded = Some(seed_step(net, state, &b)?);
            // The seed re-minted the device id and dropped the old cursor: read them again,
            // at the same epoch, and go on as a Seeded device.
            let again = begin(state, secrets)?;
            if again.epoch != b.epoch || again.phase != SyncPhase::Seeded {
                return Err(CycleError::Abandoned);
            }
            b = again;
        }
        SyncPhase::Seeded | SyncPhase::Joined => {}
    }
    let cfg = &b.cfg;

    // (2) PULL — no lock held — and (3) APPLY, page by page. Each page lands in one lock
    // and one SQLite transaction with ITS cursor, so a crash mid-way resumes where it
    // stopped. While the hub says there is more, pull again at once: a device that fell
    // behind catches up in one cycle, in pages small enough to read.
    let mut cursor = b.cursor;
    let mut live_wait: Option<u32>;
    loop {
        let pulled = match get_changes(net, cfg, cursor, &b.report) {
            Ok(r) => r,
            Err(SyncError::Gone) => return recover_from_snapshot(net, state, &b, out, on_delta),
            Err(e) => return Err(CycleError::Failed(e.to_string())),
        };
        match weigh_answer(&b, pulled.hub_id.as_deref(), pulled.restore_gen) {
            Answer::Same => {}
            Answer::Unnamed => return Err(CycleError::Failed(UNNAMED_HUB.into())),
            Answer::Other => return stop_for_unknown_hub(state, &b),
            // The same hub, restored from a backup since this device last heard from it:
            // its log reuses sequence numbers, so this page cannot be trusted against our
            // cursor. Take the snapshot and re-offer everything instead, as a 410 would.
            Answer::Restored => return recover_from_snapshot(net, state, &b, out, on_delta),
        }
        out.pages += 1;
        // The LAST page's word on live updates is the hub's (a deploy or a rollback mid-pull).
        live_wait = pulled.live_wait;
        if !pulled.ops.is_empty() || !pulled.template_ops.is_empty() || pulled.latest_seq != cursor
        {
            let ops: Vec<WireOp> = pulled.ops.into_iter().map(|e| e.op).collect();
            let template_ops: Vec<TemplateOp> =
                pulled.template_ops.into_iter().map(|e| e.op).collect();
            let applied = {
                let mut store = state.lock().unwrap();
                if store.sync_epoch() != b.epoch {
                    return Err(CycleError::Abandoned);
                }
                store.apply_remote_with_templates(
                    &ops,
                    &template_ops,
                    Some(pulled.latest_seq),
                    &[],
                    &[],
                )
            };
            match applied {
                Ok(d) => on_delta(d),
                Err(e) => return Err(CycleError::Failed(e)),
            }
        }
        // A page that claims more but did not move the cursor would spin; leave the rest
        // to the next cycle instead.
        let advanced = pulled.latest_seq > cursor;
        cursor = pulled.latest_seq;
        if !pulled.has_more || !advanced {
            break;
        }
    }
    // Live updates' offer (Phase 14), set HERE — before the push gate — so all three ordinary
    // returns below carry it: `may_push()` answering none, "nothing queued" (the idle cycle) and
    // the end after a push. The push moves no cursor (`apply_push_answer`), so the offer still
    // describes the store's cursor when the cycle returns; a push that fails returns `Err`, and
    // the push-answer restore path hands `recover_from_snapshot` an `out` it clears.
    out.live = live_wait.map(|wait_secs| LiveOffer {
        wait_secs,
        cursor,
        epoch: b.epoch,
        cfg: cfg.clone(),
    });

    // (4) Under the lock: the PUSH GATE — a permit only `Store::may_push` can mint, and
    // only for a Seeded or Joined store that is switched on — then both outboxes. Release,
    // and PUSH. A cycle with nodes OR templates to send pushes; one with neither is done.
    let (permit, batch, pending, template_rows, templates_queued, pending_total) = {
        let mut store = state.lock().unwrap();
        if store.sync_epoch() != b.epoch {
            return Err(CycleError::Abandoned);
        }
        // The pull carried the retired ids and was answered: the hub has retired them.
        if !b.report.replaces.is_empty() {
            let _ = store.forget_retired(&b.report.replaces);
        }
        let Some(permit) = store.may_push() else {
            return Ok(out);
        };
        let pending_total = store.pending_count();
        let read = store.outbox_batch(PUSH_BATCH).and_then(|b| {
            Ok((
                b,
                store.outbox_pending_ids()?,
                store.template_outbox_batch(TEMPLATE_BATCH_ROWS)?,
                store.template_outbox_count(),
            ))
        });
        match read {
            Ok((b, p, t, q)) => (permit, b, p, t, q, pending_total),
            Err(e) => return Err(CycleError::Failed(e)),
        }
    };
    let mut node_ops = if batch.is_empty() {
        Vec::new()
    } else {
        plan_push(&batch, &pending, batch.len() == PUSH_BATCH)
    };
    let mut template_ops: Vec<TemplateOp> = template_rows
        [..templates_within(&template_rows, TEMPLATE_PUSH_BYTES)]
        .iter()
        .map(|r| r.op.clone())
        .collect();
    if node_ops.is_empty() && template_ops.is_empty() {
        // Nothing queued — or, unreachably, a partial node batch that deferred everything
        // (a partial batch IS the whole queue); the idle poll retries, never spin here.
        return Ok(out);
    }
    let response = loop {
        // The queue as it will stand once the hub has taken this request — so the status
        // surface's QUEUED does not show the pre-push count until the next pull. Recomputed
        // for every halving.
        let mut report = b.report.clone();
        report.queued = Some((pending_total - node_ops.len() as i64 - template_ops.len() as i64).max(0));
        match push(net, cfg, &permit, &node_ops, &template_ops, confirm_mass_delete, &report) {
            Ok(r) => break r,
            // Over the hub's body limit: send the first half and leave the rest queued.
            // `node_ops` is parents-first, so a prefix never strands a child its parent
            // is not in front of. One op that is too large on its own is a real failure.
            Err(SyncError::TooLarge) => match halved(node_ops.len(), template_ops.len()) {
                Some((n, t)) => {
                    node_ops.truncate(n);
                    template_ops.truncate(t);
                    out.halvings += 1;
                }
                None => return Err(CycleError::Failed(explain(413, ""))),
            },
            // NEVER retried automatically. The UI surfaces the count and offers a
            // confirm-once action, which is the only thing that sets the header.
            Err(SyncError::MassDelete(h)) => return Err(CycleError::MassDelete(h)),
            Err(e) => return Err(CycleError::Failed(e.to_string())),
        }
    };
    // The pull named the right hub a moment ago; a push answered by a different one (it
    // was swapped in between) has landed somewhere this device does not belong. Apply
    // nothing of it — the queue stays as it was — and stop. One that names none: apply
    // nothing either (the queue is re-sent later, idempotently), and fail this cycle only.
    let restored = match weigh_answer(&b, response.hub_id.as_deref(), response.restore_gen) {
        Answer::Same => false,
        Answer::Restored => true,
        Answer::Unnamed => return Err(CycleError::Failed(UNNAMED_HUB.into())),
        Answer::Other => return stop_for_unknown_hub(state, &b),
    };
    let shipped = node_ops.len();
    let shipped_templates = template_ops.len();

    // (5) Re-take the lock: every named op leaves the outbox (unless re-queued since —
    // that is what the `queued_at` guard is for), and every `current` is applied through
    // the same merge path as a pull. Together these are what stop a losing device
    // re-pushing the same rejected batch forever.
    let by_id: std::collections::HashMap<Uuid, i64> =
        batch.iter().map(|r| (r.node_id, r.queued_at)).collect();
    let mut clear: Vec<(Uuid, i64)> = Vec::new();
    let mut repairs: Vec<WireOp> = Vec::new();
    for r in &response.results {
        // Every named op leaves the outbox — EXCEPT a clock-skew rejection, which is the
        // one outcome in the whole protocol that carries no `current`. Every other
        // rejection hands back the winning state, which is what makes dropping the queued
        // op safe; drop this one and the edit is deleted from the queue having reached
        // nobody, while the push still returns 200 and the panel reports a clean sync.
        let unrepairable =
            r.outcome == Outcome::Rejected && r.reason == Some(Reason::ClockSkew);
        if let (Some(at), false) = (by_id.get(&r.id), unrepairable) {
            clear.push((r.id, *at));
        }
        match &r.current {
            Some(Current::Node(n)) => repairs.push(WireOp::upsert((**n).clone())),
            Some(Current::Tombstone(t)) => repairs.push(WireOp::Delete {
                id: t.id,
                deleted_at: t.deleted_at,
            }),
            None => {}
        }
    }
    let shipped_rows = &template_rows[..shipped_templates];
    let answers = template_answers(shipped_rows, &response.template_results, templates_queued);
    out.notice = answers.notice;
    let template_clear = answers.clear;
    let accepted = accepted_by(&node_ops, shipped_rows, &response);
    let applied = {
        let mut store = state.lock().unwrap();
        if store.sync_epoch() != b.epoch {
            return Err(CycleError::Abandoned);
        }
        store
            .apply_push_answer(&repairs, &answers.repairs, &clear, &template_clear, &accepted)
            .and_then(|d| {
                // Still owed, but at the back of the queue — kept at the head they would
                // fill every push's byte window and starve every template behind them.
                store.rotate_template_rows(&answers.refused)?;
                Ok(d)
            })
    };
    match applied {
        Ok(d) => on_delta(d),
        Err(e) => return Err(CycleError::Failed(e)),
    }

    // More queued than one batch could carry — or rows deferred behind their parents, or
    // cut by a 413 — come straight back for the rest. Templates only when this push
    // CLEARED one: a hub that cannot take them (too old, or refusing one) answers the
    // same way every time, and "rows remain → go again" would then upload the same bytes
    // back to back forever. The idle poll retries those.
    out.come_back_now = come_back_now(
        (batch.len(), shipped),
        (template_rows.len(), shipped_templates, template_clear.len()),
    );
    if restored {
        // The push landed on the same hub, restored since the pull: its answers stand, and
        // now the restore is handled as the pull would have — snapshot and re-offer.
        return recover_from_snapshot(net, state, &b, out, on_delta);
    }
    Ok(out)
}

/// Which of the versions this push carried the hub now HOLDS — the conflicts list's
/// "accepted" (`store::Accepted`): an upsert answered `applied` with no `current`, or with
/// a `current` carrying that very content at that very clock (a partial merge: its text
/// stood, another device's move or completion came with it). A losing upsert, a tie lost,
/// a clock-skew refusal and every delete are not.
fn accepted_by(
    node_ops: &[WireOp],
    template_rows: &[crate::persist::TemplateOutboxRow],
    response: &PushResponse,
) -> crate::store::Accepted {
    let sent: std::collections::HashMap<Uuid, &promptflow_core::wire::WireNode> = node_ops
        .iter()
        .filter_map(|op| match op {
            WireOp::Upsert { node } => Some((node.id, &**node)),
            WireOp::Delete { .. } => None,
        })
        .collect();
    let mut out = crate::store::Accepted {
        until_seq: response.latest_seq,
        ..Default::default()
    };
    for r in &response.results {
        let Some(n) = sent.get(&r.id) else { continue };
        let took = match &r.current {
            None => r.outcome != Outcome::Rejected,
            Some(Current::Node(c)) => c.updated_at == n.updated_at && c.same_content(n),
            Some(Current::Tombstone(_)) => false,
        };
        if took {
            out.nodes.push((r.id, n.updated_at));
        }
    }
    for r in &response.template_results {
        let Some(t) = template_rows.iter().find_map(|row| match &row.op {
            TemplateOp::Upsert { template } if template.id == r.id => Some(template),
            _ => None,
        }) else {
            continue;
        };
        let took = match &r.current {
            None => r.outcome != Outcome::Rejected,
            Some(promptflow_core::wire::TemplateCurrent::Template(c)) => {
                c.updated_at == t.updated_at && c.name == t.name && c.body == t.body
            }
            Some(promptflow_core::wire::TemplateCurrent::Tombstone(_)) => false,
        };
        if took {
            out.templates.push((r.id.clone(), t.updated_at));
        }
    }
    out
}

/// What an answer says about the hub that gave it, weighed against what this device
/// recorded when it seeded or joined.
#[derive(Debug, PartialEq)]
enum Answer {
    /// The same hub, the same restore generation: carry on.
    Same,
    /// The same hub, restored from a backup since (another `restoreGen`): merge its
    /// snapshot and re-offer everything, exactly as for a 410.
    Restored,
    /// It names no hub at all — an older build serving the same database, say. A failure
    /// of THIS cycle only: nothing is sent, nothing is recorded, and the next answer that
    /// names the right hub simply carries on.
    Unnamed,
    /// A different hub (a reset, or a URL now pointing elsewhere): a STOP — NeedsAttention.
    Other,
}

fn weigh_answer(b: &Begin, hub_id: Option<&str>, restore_gen: Option<i64>) -> Answer {
    match (b.hub_id.as_deref(), hub_id) {
        (_, None) => Answer::Unnamed,
        (Some(mine), Some(theirs)) if mine == theirs => {
            if restore_gen.unwrap_or(0) == b.restore_gen {
                Answer::Same
            } else {
                Answer::Restored
            }
        }
        _ => Answer::Other,
    }
}

/// Why a device stopped: what the hub did, and the way out for THIS device's mode.
fn unknown_hub_reason(phase: SyncPhase, mode: Option<SyncMode>) -> String {
    if phase == SyncPhase::JoinPending {
        return HUB_CHANGED_WHILE_JOINING.into();
    }
    let what = "is not the hub this device synced with — its database was reset or replaced";
    let way_out = match mode {
        Some(SyncMode::Join) => "Leave sync, then join it again",
        _ => "Leave sync, then seed it again from this Mac once it is empty",
    };
    format!(
        "The server at this address {what}. Sync has stopped here, so nothing goes into an \
         outline this device does not belong to. {way_out}."
    )
}

/// Record NeedsAttention (at the cycle's epoch) and stop the cycle.
fn stop_for_unknown_hub(state: &StoreState, b: &Begin) -> Result<Cycle, CycleError> {
    let reason = unknown_hub_reason(b.phase, b.mode);
    match state.lock().unwrap().mark_needs_attention(b.epoch, &reason) {
        Ok(true) => Err(CycleError::NeedsAttention(reason)),
        Ok(false) => Err(CycleError::Abandoned),
        Err(e) => Err(CycleError::Failed(e)),
    }
}

/// Whether a hub may be SEEDED. The refusals never suggest Join: a seed refused because
/// the hub holds data is exactly the moment a Join would wipe this Mac — the only good
/// copy — and replace it with whatever the hub holds.
///
/// The test is `latestSeq == 0` — an empty LOG, not merely no live nodes. A hub holding
/// only tombstones must stay refused: each of the seeder's ids it holds a tombstone for
/// would come back as the losing upsert's `current`, and the merge would delete this
/// Mac's own node.
pub fn seedable(h: &HealthResponse) -> Result<(), String> {
    if h.latest_seq != 0 {
        return Err(format!(
            "the hub already holds data ({} live, {} tombstones, seq {}): reset its database before seeding",
            h.live_nodes, h.tombstones, h.latest_seq
        ));
    }
    if h.field_set < FIELD_SET || h.hub_id.is_none() {
        return Err(format!(
            "the hub is older than this app (fieldSet {} < {FIELD_SET}): redeploy it first",
            h.field_set
        ));
    }
    Ok(())
}

/// Whether a hub may be JOINED: it holds an outline to adopt (a joiner of an empty hub
/// would also stop the Mac ever seeding it, since its first push makes the log non-empty)
/// and it is current.
pub fn joinable(h: &HealthResponse) -> Result<(), String> {
    if h.field_set < FIELD_SET || h.hub_id.is_none() {
        return Err(format!(
            "the hub is older than this app (fieldSet {} < {FIELD_SET}): redeploy it first",
            h.field_set
        ));
    }
    if h.live_nodes == 0 {
        return Err("nothing to join: the hub holds no outline yet — seed it from the Mac first".into());
    }
    Ok(())
}

/// The SeedPending step: weigh the hub with NO lock held, then seed under the lock.
fn seed_step(net: Net, state: &StoreState, b: &Begin) -> Result<usize, CycleError> {
    let health = get_health(net, &b.cfg).map_err(CycleError::Failed)?;
    seedable(&health).map_err(CycleError::Failed)?;
    let hub_id = health.hub_id.as_deref().unwrap_or_default();
    let gen = health.restore_gen.unwrap_or(0);
    match state.lock().unwrap().seed_for_hub(b.epoch, hub_id, gen) {
        Ok(Some(n)) => Ok(n),
        Ok(None) => Err(CycleError::Abandoned),
        Err(e) => Err(CycleError::Failed(e)),
    }
}

/// The JoinPending step: the snapshot with NO lock held, then `apply_bootstrap` under it.
/// Never pushes in the same cycle — whatever the user typed since the wipe goes up on the
/// next one, against the outline it now sits in.
fn bootstrap(
    net: Net,
    state: &StoreState,
    b: &Begin,
    mut out: Cycle,
    on_delta: &mut dyn FnMut(crate::store::Delta),
) -> Result<Cycle, CycleError> {
    let snap = get_snapshot(net, &b.cfg, &b.report).map_err(CycleError::Failed)?;
    // Only the hub the Join's preflight weighed (recorded by the configure) is adopted.
    match weigh_answer(b, snap.hub_id.as_deref(), snap.restore_gen) {
        Answer::Same | Answer::Restored => {}
        Answer::Unnamed => return Err(CycleError::Failed(UNNAMED_HUB.into())),
        Answer::Other => return stop_for_unknown_hub(state, b),
    }
    let applied = state.lock().unwrap().apply_bootstrap(b.epoch, &snap);
    match applied {
        Ok(Some(d)) => on_delta(d),
        Ok(None) => return Err(CycleError::Abandoned),
        Err(e) => return Err(CycleError::Failed(e)),
    }
    // The snapshot request carried the retired ids (a Join re-mints the id) and was answered.
    if !b.report.replaces.is_empty() {
        let _ = state.lock().unwrap().forget_retired(&b.report.replaces);
    }
    out.bootstrapped = true;
    out.come_back_now = true;
    // The cursor moved: an offer must describe the one the store now holds (Phase 14).
    out.live = None;
    Ok(out)
}

/// The preflight a Seed button runs before it configures anything: the same weighing as
/// the cycle's, so a refused seed is said at once and leaves the store untouched. The
/// cycle weighs the hub again before it seeds.
pub fn configure_seed(
    agent: &ureq::Agent,
    state: &StoreState,
    secrets: &Secrets,
    expected: SyncPhase,
) -> Result<(), String> {
    let cfg = hub_config(&mut state.lock().unwrap(), secrets)?;
    seedable(&get_health(Net::new(agent), &cfg)?)?;
    state
        .lock()
        .unwrap()
        .configure_sync(expected, SyncTarget::Seed)
        .map(|_| ())
}

/// What a Join's confirmation states: both counts, and where the backup goes.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinPreview {
    pub hub_nodes: i64,
    pub hub_templates: i64,
    pub local_nodes: usize,
    pub local_templates: usize,
}

/// The Join confirmation's numbers — and its refusals, before anyone is asked anything.
pub fn join_preview(
    agent: &ureq::Agent,
    state: &StoreState,
    secrets: &Secrets,
) -> Result<JoinPreview, String> {
    let cfg = hub_config(&mut state.lock().unwrap(), secrets)?;
    let health = get_health(Net::new(agent), &cfg)?;
    joinable(&health)?;
    let store = state.lock().unwrap();
    Ok(JoinPreview {
        hub_nodes: health.live_nodes,
        hub_templates: health.live_templates,
        local_nodes: store.node_count(),
        local_templates: store.templates().len(),
    })
}

/// Join: weigh the hub again (NO lock held) — refusing one with nothing to adopt — then,
/// under the lock, the backup-first wipe (`Store::configure_sync`). The first cycle after
/// it fetches the snapshot.
pub fn configure_join(
    agent: &ureq::Agent,
    state: &StoreState,
    secrets: &Secrets,
    expected: SyncPhase,
    backup_dir: &std::path::Path,
) -> Result<Configured, String> {
    configure_join_pinned(agent, state, secrets, expected, backup_dir, None)
}

/// `configure_join`, refusing — BEFORE anything is backed up or wiped — a hub that is not
/// `expect_hub` (a pairing code's `h`, D8.6): a hub reset and seeded again since the code
/// was copied must not be joined silently while the Mac that issued the code stops on it.
pub fn configure_join_pinned<'a>(
    net: impl Into<Net<'a>>,
    state: &StoreState,
    secrets: &Secrets,
    expected: SyncPhase,
    backup_dir: &std::path::Path,
    expect_hub: Option<&str>,
) -> Result<Configured, String> {
    let net: Net = net.into();
    let cfg = hub_config(&mut state.lock().unwrap(), secrets)?;
    let health = get_health(net, &cfg)?;
    if expect_hub.is_some_and(|h| health.hub_id.as_deref() != Some(h)) {
        return Err(HUB_RESET_SINCE_CODE.into());
    }
    joinable(&health)?;
    // Tied to THIS hub, at THIS address: the configure refuses if the saved server moved
    // meanwhile, and the bootstrap refuses a snapshot from any other hub.
    state.lock().unwrap().configure_sync(
        expected,
        SyncTarget::Join {
            backup_dir,
            hub_id: health.hub_id.clone().unwrap_or_default(),
            restore_gen: health.restore_gen.unwrap_or(0),
            url: cfg.url.clone(),
        },
    )
}

// MARK: - Pairing (Phase 8.2): the Mac issues a code, the iPad pastes it

/// A code whose hub has since been reset: its `h` no longer names the hub at its URL.
pub const HUB_RESET_SINCE_CODE: &str =
    "This code is for a hub that has since been reset — copy a fresh code on the Mac.";
/// The Mac's refusal of the same thing (its own recorded hub is not the one answering).
pub const HUB_RESET_SINCE_SEED: &str = "The hub at this address is not the one this Mac synced with — it was reset; this Mac will notice at its next sync.";
/// A 401 from the hub to a code's bearer.
pub const CODE_CREDENTIALS_REFUSED: &str = "The hub refused this code's credentials — its bearer may have changed since the code was copied. Copy a fresh code on the Mac.";
/// Cloudflare Access refused a code's service token (403, a 3xx, or a non-hub 401).
pub const CODE_ACCESS_REFUSED: &str =
    "Cloudflare Access refused this code's service token — copy a fresh code on the Mac.";

/// What the Mac hands out — the code (never logged, never returned to the webview) and
/// the hub's size, which the panel's notice states.
pub struct Issued {
    pub code: String,
    pub hub_nodes: i64,
}

impl std::fmt::Debug for Issued {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Issued")
            .field("code", &redacted(&self.code))
            .field("hub_nodes", &self.hub_nodes)
            .finish()
    }
}

/// The Mac's pairing code for its own hub (D8.5, §4.2). Refused unless this Mac is Seeded or
/// Joined, switched on and holds its credentials (`pairing::may_issue`); the URL passes
/// `keychain::check_url` (through `hub_config`) and `pairing::url_policy` BEFORE any request
/// (attack-security m11); and the hub answering must be the one this Mac recorded and
/// joinable. It takes `secrets` and reads no keychain itself, so a test and the playground
/// can issue codes.
pub fn pairing_code_for<'a>(
    net: impl Into<Net<'a>>,
    state: &StoreState,
    secrets: &Secrets,
    now_ms: i64,
) -> Result<Issued, String> {
    let net: Net = net.into();
    let (cfg, recorded_hub) = {
        let mut store = state.lock().unwrap();
        let client_id = store.get_setting(CLIENT_ID_KEY).unwrap_or_default();
        crate::pairing::may_issue(
            store.sync_phase(),
            store.sync_enabled(),
            !secrets.bearer.trim().is_empty(),
            !client_id.trim().is_empty(),
            !secrets.access_client_secret.trim().is_empty(),
        )?;
        (hub_config(&mut store, secrets)?, store.sync_hub_id().map(str::to_string))
    };
    crate::pairing::url_policy(&cfg.url, false)?;
    let health = get_health(net, &cfg)?;
    if health.hub_id.is_none() || health.hub_id != recorded_hub {
        return Err(HUB_RESET_SINCE_SEED.into());
    }
    joinable(&health)?;
    let code = crate::pairing::encode(&crate::pairing::Payload {
        u: crate::store::normalized_url(&cfg.url).to_string(),
        h: recorded_hub.unwrap_or_default(),
        b: cfg.bearer.trim().to_string(),
        ci: cfg.access_client_id.trim().to_string(),
        cs: cfg.access_client_secret.trim().to_string(),
        fs: FIELD_SET,
        t: now_ms,
    });
    Ok(Issued {
        code,
        hub_nodes: health.live_nodes,
    })
}

/// Where a pasted code takes this device (D8.10).
#[derive(Debug, PartialEq, Eq)]
pub enum PairRoute {
    /// Never configured: join the code's hub.
    Join,
    /// Already joined (or joining) THIS hub at THIS address: the code refreshes its
    /// credentials only — a Join would wipe both outboxes, and with them unsent edits.
    Refresh,
    Refuse(String),
}

/// The pure route decision. URLs compare normalized (a stored trailing "/" is the same
/// server — attack-security m13).
pub fn pair_route(
    phase: SyncPhase,
    mode: Option<SyncMode>,
    stored_url: &str,
    stored_hub: Option<&str>,
    code_url: &str,
    code_hub: &str,
) -> PairRoute {
    if phase == SyncPhase::Unconfigured {
        return PairRoute::Join;
    }
    let same = crate::store::normalized_url(stored_url) == crate::store::normalized_url(code_url)
        && stored_hub == Some(code_hub);
    match mode {
        Some(SyncMode::Seed) => PairRoute::Refuse("This device seeded the hub — it already holds its credentials.".into()),
        Some(SyncMode::Join) if same && phase != SyncPhase::NeedsAttention => PairRoute::Refresh,
        _ => PairRoute::Refuse(
            "This device already syncs with another hub — leave sync in Settings ▸ Sync, then paste the code again.".into(),
        ),
    }
}

/// The keychain, as pairing reaches it — injected, because the integration tests compile the
/// library without `cfg(test)` and a real write there would run `security` against the login
/// Keychain. The app passes `keychain::read_checked` and `keychain::store_pair`.
pub struct PairKeys<'k> {
    /// Whether this device's keychain holds a bearer now (or why it cannot say).
    pub has_bearer: &'k dyn Fn() -> Result<bool, String>,
    /// Store the code's secrets (bearer first; the Access secret written or deleted).
    pub store: &'k mut dyn FnMut(&Secrets) -> Result<(), String>,
}

/// What a paste did.
#[derive(Debug)]
pub enum PairOutcome {
    /// Joined: backed up (when there was anything), wiped and pinned; the first cycle fetches
    /// the hub's outline.
    Paired {
        hub_nodes: i64,
        hub_templates: i64,
        backup: Option<std::path::PathBuf>,
        delta: Option<crate::store::Delta>,
    },
    /// The same hub: the credentials refreshed — and the device id re-minted when the
    /// keychain had lost the bearer (a restored device; attack-security M1).
    Refreshed { reminted: bool },
    /// The device holds an outline or edited templates of its own: ask before replacing them.
    NeedsConfirm(JoinPreview),
}

/// Paste a code (§4.3, D8.7): decode → the URL rules → health with the code's own
/// credentials, IN MEMORY (a wrong code is a 401 that changes nothing, and health carries
/// no device report, so it leaves no hub row) → the hub must be the code's and joinable →
/// the route → (ask, when the store is not trivial) → keychain → server → the pinned Join.
/// Nothing is written before the hub has accepted the code, and no device id is minted
/// for the attempt (attack-security m14).
#[allow(clippy::too_many_arguments)]
pub fn pair_with<'a>(
    net: impl Into<Net<'a>>,
    state: &StoreState,
    code: &str,
    expected: SyncPhase,
    confirmed: bool,
    backup_dir: &std::path::Path,
    release_device: bool,
    keys: PairKeys,
) -> Result<PairOutcome, String> {
    let net: Net = net.into();
    let p = crate::pairing::decode(code).map_err(|e| e.to_string())?;
    crate::pairing::url_policy(&p.u, release_device)?;
    keychain::check_url(&p.u)?;
    if p.fs > FIELD_SET {
        return Err("The Mac that made this code runs a newer PromptFlow — update this app first.".into());
    }
    let (phase, epoch, mode, stored_url, stored_hub) = {
        let store = state.lock().unwrap();
        (
            store.sync_phase(),
            store.sync_epoch(),
            store.sync_mode(),
            store.get_setting(URL_KEY).unwrap_or_default(),
            store.sync_hub_id().map(str::to_string),
        )
    };
    if phase != expected {
        return Err(crate::store::CHANGED_ELSEWHERE.into());
    }
    let secrets = Secrets {
        bearer: p.b.clone(),
        access_client_secret: p.cs.clone(),
    };
    let cfg = SyncConfig {
        url: crate::store::normalized_url(&p.u).to_string(),
        device_id: String::new(),
        bearer: p.b.clone(),
        access_client_id: p.ci.clone(),
        access_client_secret: p.cs.clone(),
    };
    let health = get_health_checked(net, &cfg).map_err(|e| match e {
        HealthFail::Credentials => CODE_CREDENTIALS_REFUSED.to_string(),
        HealthFail::Access => CODE_ACCESS_REFUSED.to_string(),
        HealthFail::Message(m) => m,
    })?;
    if health.hub_id.as_deref() != Some(p.h.as_str()) {
        return Err(HUB_RESET_SINCE_CODE.into());
    }
    joinable(&health)?;
    match pair_route(phase, mode, &stored_url, stored_hub.as_deref(), &p.u, &p.h) {
        PairRoute::Refuse(why) => Err(why),
        PairRoute::Refresh => {
            let lost_bearer = !(keys.has_bearer)()?;
            // The keychain write and the refresh happen under ONE store lock, once the phase
            // and epoch read before the hub was asked are seen unchanged. A Leave that landed
            // during the health request (up to 30 s) has left — and it deletes the keychain
            // items once it has — so writing them now would put credentials back on a store
            // that left sync, with its URL kept and nothing at launch to remove them
            // (attack-security m5). Under the lock a Leave either came first (refused here)
            // or comes after (its delete is the last word). The write is the iOS keychain's
            // local SecItem call — the Mac never pairs — so nothing waits on the network here.
            let mut store = state.lock().unwrap();
            if store.sync_phase() != phase || store.sync_epoch() != epoch {
                return Err(crate::store::CHANGED_ELSEWHERE.into());
            }
            (keys.store)(&secrets)?;
            store.refresh_pairing(&stored_url, &p.ci, lost_bearer)?;
            Ok(PairOutcome::Refreshed { reminted: lost_bearer })
        }
        PairRoute::Join => {
            if !confirmed {
                let store = state.lock().unwrap();
                if !store.trivial_for_pairing()? {
                    return Ok(PairOutcome::NeedsConfirm(JoinPreview {
                        hub_nodes: health.live_nodes,
                        hub_templates: health.live_templates,
                        local_nodes: store.node_count(),
                        local_templates: store.templates().len(),
                    }));
                }
            }
            // From here on the code has been accepted. The keychain first: a write that
            // fails leaves the store untouched.
            (keys.store)(&secrets)?;
            state.lock().unwrap().set_server(&cfg.url, &p.ci)?;
            let done = configure_join_pinned(net, state, &secrets, expected, backup_dir, Some(&p.h))?;
            Ok(PairOutcome::Paired {
                hub_nodes: health.live_nodes,
                hub_templates: health.live_templates,
                backup: done.backup,
                delta: done.delta,
            })
        }
    }
}

/// Whether a push leaves work that should go at once rather than at the next poll.
/// `nodes` is (rows read, ops shipped); `templates` is (rows read, ops shipped, rows the
/// answer cleared). Nodes: a full batch, or rows deferred or cut by a 413. Templates: rows
/// left behind AND at least one cleared — see the comment at the call.
fn come_back_now(nodes: (usize, usize), templates: (usize, usize, usize)) -> bool {
    let (read, shipped) = nodes;
    let more_nodes = read == PUSH_BATCH || shipped < read;
    let (t_read, t_shipped, t_cleared) = templates;
    let more_templates =
        t_cleared > 0 && (t_shipped < t_read || t_read == TEMPLATE_BATCH_ROWS);
    more_nodes || more_templates
}

/// The 410 path — and the restored-hub path: the hub cannot serve our cursor, or it names
/// a new restore generation (`--mark-restored`, the last step of every restore). Only a
/// hub whose log no longer covers the cursor 410s — and since a RESET hub names a new
/// identity, a 410 from the SAME hub means one restored from a backup; a new generation
/// says so outright, even where the restored log could still serve the cursor. Re-bootstrap from the snapshot, merged through the
/// SAME apply path — a snapshot is just a very large pull — templates included, and
/// re-offer this device's whole world; that holds for a Seeded and a Joined device alike.
/// A snapshot from a DIFFERENT hub (or none) stops the device instead.
fn recover_from_snapshot(
    net: Net,
    state: &StoreState,
    b: &Begin,
    mut out: Cycle,
    on_delta: &mut dyn FnMut(crate::store::Delta),
) -> Result<Cycle, CycleError> {
    let snap = match get_snapshot(net, &b.cfg, &b.report) {
        Ok(s) => s,
        Err(e) => return Err(CycleError::Failed(e)),
    };
    match weigh_answer(b, snap.hub_id.as_deref(), snap.restore_gen) {
        Answer::Same | Answer::Restored => {}
        Answer::Unnamed => return Err(CycleError::Failed(UNNAMED_HUB.into())),
        Answer::Other => return stop_for_unknown_hub(state, b),
    }
    let restore_gen = snap.restore_gen.unwrap_or(0);
    let ops: Vec<WireOp> = snap.nodes.into_iter().map(WireOp::upsert).collect();
    let template_ops: Vec<TemplateOp> = snap
        .templates
        .into_iter()
        .map(|template| TemplateOp::Upsert { template })
        .collect();
    // A snapshot re-bootstrap can only ADD. The merge correctly keeps every locally-newer
    // row, but the outboxes are empty by construction (everything was acked before the hub
    // lost its database), so a day of work that exists only on this Mac — nodes and
    // templates alike — would never be offered to the hub again, and the first time any
    // device touched one of those rows its older copy would win. Both ends would show a
    // healthy "last synced" throughout. So `apply_snapshot` re-offers everything, in the
    // SAME transaction as the cursor: a failure leaves no cursor — and no merge either, so
    // there are no deltas a window could have missed — and the next cycle meets the 410
    // again.
    let applied = {
        let mut store = state.lock().unwrap();
        if store.sync_epoch() != b.epoch {
            return Err(CycleError::Abandoned);
        }
        store.apply_snapshot(&ops, &template_ops, snap.latest_seq, restore_gen)
    };
    match applied {
        Ok(delta) => on_delta(delta),
        Err(e) => return Err(CycleError::Failed(e)),
    }
    out.come_back_now = true;
    // The RULE the push-answer restore path depends on (Phase 14): its `out` carries the
    // pre-snapshot offer, and the snapshot moved the cursor — offer nothing.
    out.live = None;
    Ok(out)
}

/// How many of the queued templates fit one push: in queue order while their ENCODED size
/// stays within `cap`, and always at least one, however large — a template bigger than
/// the cap must still be able to go.
fn templates_within(rows: &[crate::persist::TemplateOutboxRow], cap: usize) -> usize {
    let mut total = 0usize;
    let mut n = 0;
    for r in rows {
        let size = serde_json::to_vec(&r.op).map_or(usize::MAX, |v| v.len());
        if n > 0 && total.saturating_add(size) > cap {
            break;
        }
        total = total.saturating_add(size);
        n += 1;
    }
    n
}

/// After a 413: the first half of the request — nodes first, then templates — or `None`
/// when it is down to one op and there is nothing left to halve.
fn halved(nodes: usize, templates: usize) -> Option<(usize, usize)> {
    let total = nodes + templates;
    if total <= 1 {
        return None;
    }
    let keep = total / 2;
    let n = nodes.min(keep);
    Some((n, keep - n))
}

/// What a push's `templateResults` mean for the queue.
struct TemplateAnswers {
    /// Rows to clear, each under the `queued_at` it was read with.
    clear: Vec<(String, i64)>,
    /// `current`s to merge.
    repairs: Vec<TemplateOp>,
    /// Rows the hub refused with nothing to converge to: kept, and sent to the back.
    refused: Vec<(String, i64)>,
    /// What to tell the user, if anything.
    notice: Option<String>,
}

/// The node rule, with one difference that follows from it: a rejection that carries NO
/// `current` stays queued. For nodes that is only a clock-skew rejection; for templates it
/// is also `invalid` (the hub enforces the client's own rules, so only a build from a
/// different set of rules reaches it). Clearing either would drop the change from the
/// queue having reached nobody while the panel reported a clean sync; kept, it stays in
/// "N waiting", the notice says why, and it moves to the back of the queue so it cannot
/// starve the rows behind it. A hub that answered NO template results to a push that sent
/// some predates templates; the notice then counts every template still queued
/// (`queued_total`), not just the slice this push carried.
fn template_answers(
    shipped: &[crate::persist::TemplateOutboxRow],
    results: &[promptflow_core::wire::TemplateResult],
    queued_total: i64,
) -> TemplateAnswers {
    let queued: std::collections::HashMap<&str, i64> = shipped
        .iter()
        .map(|r| (r.template_id.as_str(), r.queued_at))
        .collect();
    let mut out = TemplateAnswers {
        clear: Vec::new(),
        repairs: Vec::new(),
        refused: Vec::new(),
        notice: None,
    };
    let mut named: Vec<String> = Vec::new();
    for r in results {
        let stays = r.outcome == Outcome::Rejected && r.current.is_none();
        if stays {
            let name = shipped
                .iter()
                .find(|row| row.template_id == r.id)
                .and_then(|row| match &row.op {
                    TemplateOp::Upsert { template } => Some(template.name.clone()),
                    _ => None,
                })
                .unwrap_or_else(|| r.id.clone());
            let why = match r.reason {
                Some(Reason::ClockSkew) => "this Mac's clock is far ahead of the server's",
                _ => "the server will not accept it",
            };
            named.push(format!("“{name}” ({why})"));
            if let Some(at) = queued.get(r.id.as_str()) {
                out.refused.push((r.id.clone(), *at));
            }
        } else if let Some(at) = queued.get(r.id.as_str()) {
            out.clear.push((r.id.clone(), *at));
        }
        if let Some(c) = &r.current {
            out.repairs.push(c.clone().into_op());
        }
    }
    out.notice = if !shipped.is_empty() && results.is_empty() {
        let n = queued_total.max(shipped.len() as i64);
        Some(format!(
            "The sync server predates template sync, so {n} template{} cannot be sent until it is updated.",
            if n == 1 { "" } else { "s" }
        ))
    } else if !named.is_empty() {
        Some(format!("A template could not sync: {}.", named.join(", ")))
    } else {
        None
    };
    out
}

/// What actually ships from a drained batch. An upsert whose parent has a pending
/// outbox row that did NOT make this batch is DEFERRED: the parent sits behind it in
/// the queue, and shipping the child first would strand it as a hub orphan — the hub's
/// repair promotes it to root WITHOUT moving its structure clock, so the flat version
/// wins every later tie and the mangling is permanent (the 2026-08-12 seed did exactly
/// this to 167 nodes). What remains is sorted parents-first for the hub, whose own
/// reorder only sees one request at a time. Fewer ops than batch rows means deferrals,
/// and the caller must come straight back for them.
///
/// If EVERY op would be deferred — only reachable when a FULL batch of children sits
/// ahead of all their parents, since a partial batch is the entire queue and every
/// pending parent is then selected — ship the sorted batch anyway: a hub repair is
/// recoverable by a later re-parent, a push loop that never ships is not.
fn plan_push(
    batch: &[crate::persist::OutboxRow],
    pending: &std::collections::HashSet<Uuid>,
    batch_is_full: bool,
) -> Vec<WireOp> {
    let selected: std::collections::HashSet<Uuid> = batch.iter().map(|r| r.node_id).collect();
    let mut ops: Vec<WireOp> = batch
        .iter()
        .filter(|r| match &r.op {
            WireOp::Upsert { node } => match node.parent {
                Some(p) => !pending.contains(&p) || selected.contains(&p),
                None => true,
            },
            _ => true,
        })
        .map(|r| r.op.clone())
        .collect();
    if ops.is_empty() && batch_is_full {
        ops = batch.iter().map(|r| r.op.clone()).collect();
    }
    order_parents_first(&mut ops);
    ops
}

fn emit(app: &AppHandle, delta: crate::store::Delta) {
    if delta.ops.is_empty() {
        return;
    }
    let _ = app.emit("store://delta", &delta);
}

// MARK: - HTTP

enum SyncError {
    Gone,
    /// The hub's mass-delete tripwire, with what its body said (D8.17): how many live nodes
    /// the push would kill and the threshold it crossed.
    MassDelete(Hold),
    /// 413: the push body is over the hub's limit. The caller halves the batch.
    TooLarge,
    Message(String),
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SyncError::Gone => write!(f, "the hub could not serve our position in its log"),
            SyncError::MassDelete(_) => write!(f, "deletions need confirming"),
            SyncError::TooLarge => write!(f, "{}", explain(413, "")),
            SyncError::Message(m) => write!(f, "{m}"),
        }
    }
}

/// The three credentials every request carries. Cloudflare Access proves the request
/// came through the tunnel's front door; the bearer proves it came from PromptFlow. The
/// Access pair is omitted when no client id is configured, which is how a LOCAL server
/// with no tunnel in front is reached (the Phase 3 convergence gate).
///
/// Returned as pairs rather than applied through a generic helper because ureq 3's
/// builder is typestated — a GET builder and a POST builder are different types.
fn auth_headers(cfg: &SyncConfig) -> Vec<(&'static str, String)> {
    let mut h = vec![("Authorization", format!("Bearer {}", cfg.bearer))];
    if !cfg.access_client_id.is_empty() {
        h.push(("CF-Access-Client-Id", cfg.access_client_id.clone()));
        h.push(("CF-Access-Client-Secret", cfg.access_client_secret.clone()));
    }
    h
}

/// Turn a transport or status failure into something the settings panel can show a human
/// without them having to know what a 403 is.
///
/// Cloudflare answers for an origin it cannot reach with a status of its own — 520–527 (an
/// unknown error, the server down, a timeout, unreachable, TLS) and 530 (the tunnel is not
/// connected: cloudflared on the mini is down) — and a whole HTML page as the body. Those
/// read as the hub not answering, like a 502–504. Any other refusal's body is shown only
/// when it is the hub's own error or a line of plain text, never markup: health and push
/// errors once carried the first 200 characters of Cloudflare's page.
fn explain(status: u16, body: &str) -> String {
    match status {
        401 => "sync credentials rejected — check the bearer token".into(),
        403 => "Cloudflare Access refused the request — check the service token (it expires yearly)".into(),
        413 => "a single change is larger than the sync server will accept".into(),
        502..=504 | 520..=527 | 530 => {
            "the sync server is not answering — it may be down or the office may be offline".into()
        }
        _ => format!("sync failed ({status}): {}", body_detail(body)),
    }
}

/// What a refusal's body says, fit to show: the hub's own error, else a line of plain text
/// (whitespace folded, 200 characters at most), else nothing — never a page of markup.
fn body_detail(body: &str) -> String {
    if let Ok(e) = serde_json::from_str::<ErrorResponse>(body) {
        return e.error;
    }
    let t = body.trim();
    if t.starts_with('<') || t.to_ascii_lowercase().contains("<html") {
        return String::new();
    }
    t.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect()
}

/// `/v1/changes`, with the device report beside the cursor (an older hub ignores it: its
/// query has no `deny_unknown_fields`).
fn get_changes(
    net: Net,
    cfg: &SyncConfig,
    since: i64,
    report: &DeviceReport,
) -> Result<ChangesResponse, SyncError> {
    let url = format!(
        "{}/v1/changes?since={since}&device={}{}",
        cfg.url,
        urlencode(&cfg.device_id),
        and_report(report)
    );
    let mut req = net.bound(net.agent.get(&url)).map_err(SyncError::Message)?;
    for (k, v) in auth_headers(cfg) {
        req = req.header(k, &v);
    }
    match req.call() {
        Ok(res) if res.status().is_redirection() => Err(SyncError::Message(explain(403, ""))),
        Ok(mut res) => read_reply::<ChangesResponse>(&mut res)
            .map_err(|e| SyncError::Message(format!("could not read the hub's reply: {e}"))),
        Err(ureq::Error::StatusCode(410)) => Err(SyncError::Gone),
        Err(e) => Err(SyncError::Message(transport(e))),
    }
}

/// Every reply is read with `MAX_REPLY_BYTES`, not ureq's 10 MB default.
fn read_reply<T: serde::de::DeserializeOwned>(
    res: &mut ureq::http::Response<ureq::Body>,
) -> Result<T, ureq::Error> {
    res.body_mut()
        .with_config()
        .limit(MAX_REPLY_BYTES)
        .read_json::<T>()
}

/// `/v1/health` carries NO report: the Seed and Join preflights ask it under a device id
/// that is about to be re-minted, which would leave a row for an id that never syncs.
fn get_health(net: Net, cfg: &SyncConfig) -> Result<HealthResponse, String> {
    get_health_checked(net, cfg).map_err(|e| e.to_string())
}

/// Why a health request was refused — told apart, because pairing words each differently.
#[derive(Debug, PartialEq)]
pub enum HealthFail {
    /// A 401 from the HUB (its own error body): the bearer is wrong.
    Credentials,
    /// Cloudflare Access refused: a 403, a 3xx to its login page, or a 401 whose body is
    /// not the hub's (Access's "401 for service auth").
    Access,
    Message(String),
}

impl std::fmt::Display for HealthFail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HealthFail::Credentials => write!(f, "{}", explain(401, "")),
            HealthFail::Access => write!(f, "{}", explain(403, "")),
            HealthFail::Message(m) => write!(f, "{m}"),
        }
    }
}

/// Which refusal a status (and its body) is — pure, so the 401 rule is pinned by a test.
fn health_fail(status: u16, body: &str) -> HealthFail {
    match status {
        300..=399 | 403 => HealthFail::Access,
        401 if serde_json::from_str::<ErrorResponse>(body).is_ok() => HealthFail::Credentials,
        401 => HealthFail::Access,
        s => HealthFail::Message(explain(s, body)),
    }
}

/// `/v1/health`, reading the status itself (not as a ureq error) so a 401's body can say
/// whether the HUB refused the bearer or Cloudflare Access refused the request.
fn get_health_checked(net: Net, cfg: &SyncConfig) -> Result<HealthResponse, HealthFail> {
    let req = net
        .bound(net.agent.get(&format!("{}/v1/health", cfg.url)))
        .map_err(HealthFail::Message)?;
    let mut req = req.config().http_status_as_error(false).build();
    for (k, v) in auth_headers(cfg) {
        req = req.header(k, &v);
    }
    let mut res = req.call().map_err(|e| HealthFail::Message(transport(e)))?;
    let status = res.status().as_u16();
    if status != 200 {
        let body = res
            .body_mut()
            .with_config()
            .limit(64 << 10)
            .read_to_string()
            .unwrap_or_default();
        return Err(health_fail(status, &body));
    }
    read_reply::<HealthResponse>(&mut res)
        .map_err(|e| HealthFail::Message(format!("could not read the hub's health: {e}")))
}

/// `/v1/snapshot`, naming this device and its report — which is what makes a joining
/// device visible on the status surface before it has pulled a single page. (An older hub
/// reads no query here at all.)
fn get_snapshot(
    net: Net,
    cfg: &SyncConfig,
    report: &DeviceReport,
) -> Result<SnapshotResponse, String> {
    let mut req = net.bound(net.agent.get(&format!(
        "{}/v1/snapshot?device={}{}",
        cfg.url,
        urlencode(&cfg.device_id),
        and_report(report)
    )))?;
    for (k, v) in auth_headers(cfg) {
        req = req.header(k, &v);
    }
    let mut res = req.call().map_err(transport)?;
    if res.status().is_redirection() {
        return Err(explain(403, ""));
    }
    read_reply::<SnapshotResponse>(&mut res)
        .map_err(|e| format!("could not read the hub's snapshot: {e}"))
}

fn push(
    net: Net,
    cfg: &SyncConfig,
    _permit: &PushPermit,
    ops: &[WireOp],
    template_ops: &[TemplateOp],
    confirm_mass_delete: bool,
    report: &DeviceReport,
) -> Result<PushResponse, SyncError> {
    let body = serde_json::to_vec(&PushRequest {
        protocol_version: PROTOCOL_VERSION,
        device_id: cfg.device_id.clone(),
        ops: ops.to_vec(),
        template_ops: template_ops.to_vec(),
    })
    .map_err(|e| SyncError::Message(e.to_string()))?;
    let q = report.to_query();
    let url = if q.is_empty() {
        format!("{}/v1/push", cfg.url)
    } else {
        format!("{}/v1/push?{q}", cfg.url)
    };
    // The status is read here, not as a ureq error: a 428's BODY says what the held push
    // would kill (D8.17), and any other refusal's body says why.
    let mut req = net
        .bound(net.agent.post(&url))
        .map_err(SyncError::Message)?
        .config()
        .http_status_as_error(false)
        .build()
        .header("Content-Type", "application/json");
    for (k, v) in auth_headers(cfg) {
        req = req.header(k, &v);
    }
    if confirm_mass_delete {
        req = req.header(CONFIRM_MASS_DELETE_HEADER, "true");
    }
    let len = body.len();
    let mut res = match req.send(&body[..]) {
        Ok(res) => res,
        Err(e) if reset_means_too_large(&e, len) => return Err(SyncError::TooLarge),
        Err(e) => return Err(SyncError::Message(transport(e))),
    };
    let status = res.status().as_u16();
    if status == 200 {
        return read_reply::<PushResponse>(&mut res)
            .map_err(|e| SyncError::Message(format!("could not read the hub's reply: {e}")));
    }
    if (300..400).contains(&status) {
        return Err(SyncError::Message(explain(403, "")));
    }
    let text = res
        .body_mut()
        .with_config()
        .limit(64 << 10)
        .read_to_string()
        .unwrap_or_default();
    Err(match status {
        428 => SyncError::MassDelete(hold_from(&text)),
        413 => SyncError::TooLarge,
        s => SyncError::Message(explain(s, &text)),
    })
}

/// What a 428's body says the hold would cost: the hub's `kills` (this push's own victims,
/// cascades included — Phase 8 hubs) and its threshold. An older hub's body has no `kills`,
/// and its `deletes` does NOT stand in: that is the push's kills PLUS this device's kills of
/// the last ten minutes, which "You deleted N nodes here" would overstate (it once did, by
/// every node an earlier confirmed delete took). Without `kills` — or with an unreadable
/// body — the client states its own queued deletes.
pub(crate) fn hold_from(body: &str) -> Hold {
    match serde_json::from_str::<ErrorResponse>(body) {
        Ok(e) => Hold {
            kills: e.kills.map(|n| n as i64),
            threshold: e.threshold.map(|n| n as i64),
        },
        Err(_) => Hold::default(),
    }
}

/// A body past this whose connection is reset (or whose pipe breaks) before any status
/// could be read is taken as "too large". The hub answers an over-limit body 413 and
/// closes — often while the client is still sending, so what the client sees is the
/// reset, not the 413 (intermittently: the same oversized batch read its 413 in 11 of 12
/// runs). Halving is always safe: the worst a wrong guess costs is a smaller push.
const RESET_MEANS_TOO_LARGE_BYTES: usize = 1 << 20;

/// The ways that close shows up mid-upload: a broken pipe, a reset, an abort — and on
/// macOS an OS-level EINVAL ("Invalid argument", os error 22). ureq re-arms the socket's
/// send timeout (`setsockopt`) as the request's time runs down, and macOS refuses that on a
/// socket the peer has already reset: under load the oversized push of the e2e suite's
/// `a_413_halves_the_batch_and_still_syncs` failed that way in 5 of ~100 runs, as "could not
/// reach the sync server: io: Invalid argument (os error 22)" — the one flake the Phase 5
/// review saw. Only an OS error counts (`raw_os_error`): an invalid input ureq itself
/// reports is a real failure.
fn reset_means_too_large(e: &ureq::Error, body_len: usize) -> bool {
    use std::io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset, InvalidInput};
    let closed = |io: &std::io::Error| match io.kind() {
        BrokenPipe | ConnectionReset | ConnectionAborted => true,
        InvalidInput => io.raw_os_error().is_some(),
        _ => false,
    };
    body_len > RESET_MEANS_TOO_LARGE_BYTES && matches!(e, ureq::Error::Io(io) if closed(io))
}

fn transport(e: ureq::Error) -> String {
    match e {
        ureq::Error::StatusCode(code) => explain(code, ""),
        ureq::Error::Timeout(_) => {
            "the sync server did not answer in time — it may be down or the office may be offline"
                .into()
        }
        other => format!("could not reach the sync server: {other}"),
    }
}

/// Device ids are UUIDs today, but a query parameter built by string concatenation is
/// exactly the kind of thing that stops being true quietly.
fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{NodeKind, NodeRec};

    /// The label: the setting, trimmed and capped, when it says anything; else the
    /// platform's own word, from the model on iOS.
    #[test]
    fn the_label_is_the_setting_else_the_platform() {
        assert_eq!(label_for(Some("  Studio  "), "Mac17,6", false), "Studio");
        assert_eq!(label_for(Some("   "), "Mac17,6", false), "Mac");
        assert_eq!(label_for(None, "Mac17,6", false), "Mac");
        assert_eq!(label_for(None, "iPad16,6", true), "iPad");
        assert_eq!(label_for(None, "iPhone17,1", true), "iPhone");
        assert_eq!(label_for(None, "arm64", true), "iPad or iPhone");
        assert_eq!(label_for(Some(&"x".repeat(100)), "", false).chars().count(), DeviceReport::LABEL_MAX);
    }

    /// The report a cycle sends: camelCase, this build's FIELD_SET and version, the queue,
    /// a label with any character in it encoded — and decoded back to itself by the hub's
    /// own reader.
    #[test]
    fn the_report_states_this_build_and_its_queue() {
        let mut s = Store::open_in_memory_for_tests();
        s.set_setting(LABEL_KEY, "Ryan's iPad ✓&x").unwrap();
        let r = report_of(&s, "iPad16,6");
        assert_eq!(r.label.as_deref(), Some("Ryan's iPad ✓&x"));
        assert_eq!((r.field_set, r.queued), (Some(FIELD_SET), Some(0)));
        assert_eq!(r.app_version.as_deref(), Some(APP_VERSION));
        let q = r.to_query();
        assert!(q.contains("fieldSet=") && q.contains("appVersion=") && !q.contains("field_set"), "{q}");
        assert_eq!(DeviceReport::from_query(&q), r);
        assert!(and_report(&r).starts_with('&'));
        assert_eq!(and_report(&DeviceReport::default()), "");
    }

    /// The report's app version is the crate's — keep it the app's own.
    #[test]
    fn the_reported_version_is_the_apps_version() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["version"], APP_VERSION, "tauri.conf.json and Cargo.toml disagree");
    }

    /// This Mac knows its model.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_mac_knows_its_model() {
        assert!(model().starts_with("Mac") || model().contains(','), "hw.model: {:?}", model());
    }

    /// attack-data minor 8: a flush runs the ordinary `cycle` and reads its outcome — more
    /// to do, or a configuration that moved under it, goes again; a failure or a hold stops
    /// with a reason; off or stopped has nothing more to send.
    #[test]
    fn a_flush_round_reads_the_cycle_it_ran() {
        assert_eq!(flush_round(Ran::Done { again: true }, false), Ok(true));
        assert_eq!(flush_round(Ran::Done { again: false }, false), Ok(false));
        assert_eq!(flush_round(Ran::Abandoned, false), Ok(true));
        assert_eq!(flush_round(Ran::StaleHold, false), Ok(true));
        assert_eq!(flush_round(Ran::Failed("offline".into()), false), Err("offline".into()));
        assert!(flush_round(Ran::Held, false).is_err());
        assert_eq!(flush_round(Ran::Off, false), Ok(false));
        assert_eq!(flush_round(Ran::Stopped, false), Ok(false));
    }

    /// attack-platform minor 2: an edit committed WHILE a flush round ran (the last
    /// keystrokes before the home button reach Rust asynchronously) is owed, and the round
    /// could not have carried it — so the flush goes round again; nothing else changes.
    #[test]
    fn a_commit_during_a_flush_round_goes_again() {
        assert_eq!(flush_round(Ran::Done { again: false }, true), Ok(true));
        assert_eq!(flush_round(Ran::Failed("offline".into()), true), Err("offline".into()));
        assert_eq!(flush_round(Ran::Off, true), Ok(false), "nothing may be pushed anyway");
        // …and `nudge(Commit)` is what counts one (no loop needed: it is counted, then
        // dropped).
        let before = local_commits();
        nudge(Nudge::Commit);
        assert!(local_commits() > before);
    }

    /// D8.14 at the loop (attack-verify M3): the cycle after a FAILED one — and after a
    /// flush that failed — runs on a fresh agent; the one after a good cycle does not. Driven
    /// through the real `drive` with scripted cycles and flushes.
    #[test]
    fn after_a_failed_cycle_or_flush_the_loop_renews_the_agent() {
        use std::sync::{Arc, Mutex};
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        let (ran_tx, ran_rx) = std::sync::mpsc::channel::<bool>();
        let schedule = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: None };
        let script = Arc::new(Mutex::new(std::collections::VecDeque::from([
            Ran::Failed("offline".into()), // the launch cycle fails…
            Ran::Failed("offline".into()), // …the next is fresh, and fails in the loop…
            Ran::Done { again: false },     // …so the next is fresh again
            Ran::Done { again: false },     // after a good one: not fresh
            Ran::Done { again: false },     // after a failed FLUSH: fresh
        ])));
        let thread = std::thread::spawn(move || {
            drive(
                rx,
                schedule,
                move |_, fresh| {
                    let r = script.lock().unwrap().pop_front().unwrap_or(Ran::Done { again: false });
                    let _ = ran_tx.send(fresh);
                    r
                },
                |_| Flushed::Failed("offline".into()),
                |_| {},
            )
        });
        let next = || ran_rx.recv_timeout(Duration::from_secs(10)).expect("a cycle");
        assert!(!next(), "the launch cycle");
        tx.send(Nudge::Now).unwrap();
        assert!(next(), "after the failed launch cycle: a fresh agent");
        tx.send(Nudge::Now).unwrap();
        assert!(next(), "after a failed cycle in the loop: a fresh agent");
        tx.send(Nudge::Now).unwrap();
        assert!(!next(), "after a good one: the same agent");
        tx.send(Nudge::Flush(crate::pacer::Flush::new(Instant::now() + Duration::from_secs(30), Box::new(|_| {}))))
            .unwrap();
        tx.send(Nudge::Now).unwrap();
        assert!(next(), "after a failed flush: a fresh agent");
        drop(tx);
        thread.join().unwrap();
    }

    /// A background flush never STARTS a request once its deadline has passed (ureq reads
    /// a zero timeout as none at all, so a request begun at the deadline would have no bound);
    /// before it, a request goes out — bounded by what is left (the e2e suite's slow pull and
    /// black-holed push pin the bound itself). The loop's own cycles have no deadline.
    #[test]
    fn a_request_past_the_flush_deadline_is_never_started() {
        let agent = agent();
        let req = || agent.get("http://127.0.0.1:9/never-sent");
        let past = Net::until(&agent, Instant::now() - Duration::from_millis(1));
        assert_eq!(past.bound(req()).err().as_deref(), Some(OUT_OF_TIME));
        let now = Instant::now();
        assert_eq!(Net::until(&agent, now).bound(req()).err().as_deref(), Some(OUT_OF_TIME), "at the deadline");
        assert!(Net::until(&agent, Instant::now() + Duration::from_secs(5)).bound(req()).is_ok());
        assert!(Net::new(&agent).bound(req()).is_ok());
    }

    /// Desktop rule 7, the loop's automatic "go again": after a cycle with more to do at once,
    /// one abandoned because the configuration moved, or a hold weighed under a configuration
    /// since changed, the loop runs the next cycle AT ONCE — not a poll later (a backlog over
    /// one push batch then drained one batch per poll). Driven through the real `drive` with
    /// scripted cycles and no poll at all, so nothing but its own "again" can start a cycle.
    #[test]
    fn the_loop_goes_again_at_once_when_a_cycle_says_so() {
        use std::sync::{Arc, Mutex};
        let script = std::collections::VecDeque::from([
            Ran::Done { again: true },
            Ran::Abandoned,
            Ran::StaleHold,
            Ran::Done { again: false },
        ]);
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        let again_tx = Arc::new(Mutex::new(Some(tx.clone())));
        let (ran_tx, ran_rx) = std::sync::mpsc::channel::<()>();
        let schedule = Schedule {
            grace: Duration::ZERO,
            debounce: Duration::from_secs(2),
            poll: None,
        };
        let loop_again = again_tx.clone();
        let thread = std::thread::spawn(move || {
            let mut script = script;
            drive(
                rx,
                schedule,
                move |_, _| {
                    let r = script.pop_front().unwrap_or(Ran::Done { again: false });
                    let _ = ran_tx.send(());
                    r
                },
                |_| Flushed::Idle,
                move |n| {
                    if let Some(t) = loop_again.lock().unwrap().as_ref() {
                        let _ = t.send(n);
                    }
                },
            )
        });
        for i in 1..=4 {
            assert!(
                ran_rx.recv_timeout(Duration::from_secs(10)).is_ok(),
                "cycle {i} never ran: the cycle before it did not go again"
            );
        }
        assert!(
            ran_rx.recv_timeout(Duration::from_millis(300)).is_err(),
            "a cycle with nothing more to do must not go again"
        );
        // Every sender gone: the loop returns.
        again_tx.lock().unwrap().take();
        drop(tx);
        thread.join().unwrap();
    }

    /// The loop's half of `Pacer::flushed`: a background flush that ran no cycle (here,
    /// nothing owed) is not the last cycle's end, so a foreground right after it still
    /// pulls. The launch cycle is over 2 s old when the flush runs; the foreground comes
    /// inside 2 s of the flush, and runs a cycle.
    #[test]
    fn a_flush_that_ran_nothing_leaves_the_next_foreground_its_pull() {
        use std::sync::{Arc, Mutex};
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        let (ran_tx, ran_rx) = std::sync::mpsc::channel::<()>();
        let schedule = Schedule {
            grace: Duration::ZERO,
            debounce: Duration::from_secs(2),
            poll: None,
        };
        let thread = std::thread::spawn(move || {
            drive(
                rx,
                schedule,
                move |_, _| {
                    let _ = ran_tx.send(());
                    Ran::Done { again: false }
                },
                |_| Flushed::Idle,
                |_| {},
            )
        });
        assert!(ran_rx.recv_timeout(Duration::from_secs(10)).is_ok(), "the launch cycle");
        std::thread::sleep(crate::pacer::FOREGROUND_DEDUP + Duration::from_millis(300));
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let done = Arc::new(Mutex::new(Some(done_tx)));
        tx.send(Nudge::Background(crate::pacer::Flush::new(
            Instant::now() + Duration::from_secs(30),
            Box::new(move |r| {
                if let Some(t) = done.lock().unwrap().take() {
                    let _ = t.send(r);
                }
            }),
        )))
        .unwrap();
        assert_eq!(done_rx.recv_timeout(Duration::from_secs(10)), Ok(Flushed::Idle));
        tx.send(Nudge::Foreground).unwrap();
        assert!(
            ran_rx.recv_timeout(Duration::from_secs(1)).is_ok(),
            "an idle flush swallowed the foreground's pull"
        );
        drop(tx);
        thread.join().unwrap();
    }

    /// …and nothing else goes again by itself: a failure, a hold the user must confirm, a
    /// store switched off or stopped wait for the next trigger.
    #[test]
    fn only_more_to_do_or_a_moved_configuration_goes_again() {
        assert!(wants_now(&Ran::Done { again: true }));
        assert!(wants_now(&Ran::Abandoned));
        assert!(wants_now(&Ran::StaleHold));
        assert!(!wants_now(&Ran::Done { again: false }));
        assert!(!wants_now(&Ran::Failed("offline".into())));
        assert!(!wants_now(&Ran::Held));
        assert!(!wants_now(&Ran::Off));
        assert!(!wants_now(&Ran::Stopped));
    }

    /// attack-data minor 10: a flush no loop takes — none running, or a loop whose thread
    /// has gone (its channel closed, so the send fails and hands the flush back) — is
    /// dropped, and its `done` runs, only after the sender's lock is released, so a `done`
    /// that nudges cannot deadlock. Both cases in ONE test: the second installs a closed
    /// channel in the process-wide sender. (The only other unit test that nudges sends a
    /// `Commit`, which either finds no loop or this closed channel — dropped either way.)
    #[test]
    fn an_undelivered_flush_reports_without_holding_the_lock() {
        fn flush_and_wait() -> Option<Flushed> {
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                flush(Instant::now(), move |r| {
                    nudge(Nudge::Now); // takes the sender's lock again
                    let _ = tx.send(r);
                });
            });
            rx.recv_timeout(Duration::from_secs(5)).ok()
        }
        assert_eq!(flush_and_wait(), Some(Flushed::NotRunning), "no loop at all");
        let (dead_tx, dead_rx) = std::sync::mpsc::channel::<Nudge>();
        drop(dead_rx);
        *sender().lock().unwrap() = Some(dead_tx);
        let got = flush_and_wait();
        // Judged BEFORE the sender is touched again: had `done` deadlocked, its thread
        // would still hold the lock, and taking it here would hang the whole suite.
        assert_eq!(got, Some(Flushed::NotRunning), "a loop that is gone: done ran, and did not deadlock");
        if let Ok(mut s) = sender().try_lock() {
            *s = None;
        }
    }
    // MARK: - Phase 14: the loop's live half, the waiter, the switch

    fn live_cfg(url: &str) -> SyncConfig {
        SyncConfig {
            url: url.into(),
            device_id: "dev-a".into(),
            bearer: "b".into(),
            access_client_id: String::new(),
            access_client_secret: String::new(),
        }
    }

    fn live_offer(cursor: i64, epoch: i64) -> LiveOffer {
        LiveOffer { wait_secs: 50, cursor, epoch, cfg: live_cfg("http://127.0.0.1:9") }
    }

    /// Hooks for the scripted loop tests: switched on and visible; every start is reported on
    /// `ev` and answered as the test says (no thread — the test sends the answers).
    struct Scripted {
        ev: Sender<String>,
        start: Start,
    }

    impl LoopHooks for Scripted {
        fn facts(&mut self) -> GateFacts {
            GateFacts { switch: true, visible: true }
        }
        fn start(&mut self, arm: &Arm, _offer: &LiveOffer) -> Start {
            let _ = self.ev.send(format!("arm gen={} since={}", arm.gen, arm.since));
            self.start
        }
        fn shown(&mut self, s: Option<LiveShown>) {
            let _ = self.ev.send(format!("shown {}", LiveShown::name(s)));
        }
    }

    /// A scripted loop: every cycle reports `cycle`, and offers live at the cursor `cursors`
    /// hands out next (the last one repeated). Returns the loop's channel, its events, and the
    /// thread.
    fn scripted_loop(cursors: Vec<i64>, start: Start) -> (Sender<Nudge>, Receiver<String>, std::thread::JoinHandle<()>) {
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        let (ev_tx, ev_rx) = std::sync::mpsc::channel::<String>();
        let schedule = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: None };
        let thread = std::thread::spawn(move || {
            let mut cursors = std::collections::VecDeque::from(cursors);
            let cycles = ev_tx.clone();
            let mut hooks = Scripted { ev: ev_tx, start };
            drive_with(
                rx,
                schedule,
                move |_, _| {
                    let c = if cursors.len() > 1 { cursors.pop_front().unwrap() } else { cursors[0] };
                    let _ = cycles.send(format!("cycle offers {c}"));
                    CycleOut { ran: Ran::Done { again: false }, pages: 1, live: Some(live_offer(c, 0)) }
                },
                |_| Flushed::Idle,
                |_| {},
                &mut hooks,
                Box::new(|| 1.0),
            )
        });
        (tx, ev_rx, thread)
    }

    /// The next event that is not a line (`shown …`), within 5 s.
    fn next_ev(rx: &Receiver<String>) -> String {
        loop {
            let e = rx.recv_timeout(Duration::from_secs(5)).expect("an event");
            if !e.starts_with("shown") {
                return e;
            }
        }
    }

    fn live_answer(gen: u64, outcome: crate::live::Outcome) -> Nudge {
        Nudge::Live(LiveEvent::Answer(Answered { gen, outcome, elapsed: Duration::from_millis(5) }))
    }

    /// The grace cycle offers: a wait is armed on its cursor, with no poll at all.
    #[test]
    fn the_loop_arms_after_a_cycle_that_offers_live() {
        let (tx, ev, thread) = scripted_loop(vec![5], Start::Started);
        assert_eq!(next_ev(&ev), "cycle offers 5");
        assert_eq!(next_ev(&ev), "arm gen=1 since=5");
        assert!(ev.recv_timeout(Duration::from_millis(300)).map_or(true, |e| e.starts_with("shown")), "nothing more");
        drop(tx);
        thread.join().unwrap();
    }

    /// A `Changed` runs ONE ordinary cycle, and the next wait is armed only after it — on the
    /// cursor that cycle reached.
    #[test]
    fn a_changed_answer_runs_one_cycle_and_rearms_after_it() {
        let (tx, ev, thread) = scripted_loop(vec![5, 9], Start::Started);
        assert_eq!(next_ev(&ev), "cycle offers 5");
        assert_eq!(next_ev(&ev), "arm gen=1 since=5");
        tx.send(live_answer(1, crate::live::Outcome::Changed { latest_seq: 9 })).unwrap();
        assert_eq!(next_ev(&ev), "cycle offers 9", "one cycle");
        assert_eq!(next_ev(&ev), "arm gen=2 since=9", "then the next wait, past it");
        drop(tx);
        thread.join().unwrap();
    }

    /// The line a cycle leaves is the line published LAST (C9: the simulator's group L5 found
    /// it). A message's actions are `[Cycle, …, Shown]`, and what performing the cycle returns
    /// (its own `Shown`) runs before the rest of the queue — so the message's `Shown`, computed
    /// BEFORE that cycle ran, once landed after it and undid it: against v0.2.0, Sync Now's
    /// cycle showed "doesn't offer live updates yet" and the stale "paused" replaced it at once.
    /// Here a grace cycle that offers (On), then a Sync Now whose cycle meets a hub that offers
    /// nothing: every line published after that cycle reads Unavailable.
    #[test]
    fn the_line_a_cycle_leaves_is_never_undone_by_the_message_that_ran_it() {
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        let (ev_tx, ev) = std::sync::mpsc::channel::<String>();
        let schedule = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: None };
        let thread = std::thread::spawn(move || {
            let mut offers = std::collections::VecDeque::from(vec![Some(5), None]);
            let cycles = ev_tx.clone();
            let mut hooks = Scripted { ev: ev_tx, start: Start::Started };
            drive_with(
                rx,
                schedule,
                move |_, _| {
                    let o = offers.pop_front().unwrap_or(None);
                    let _ = cycles.send(format!("cycle offers {o:?}"));
                    CycleOut { ran: Ran::Done { again: false }, pages: 1, live: o.map(|c| live_offer(c, 0)) }
                },
                |_| Flushed::Idle,
                |_| {},
                &mut hooks,
                Box::new(|| 1.0),
            )
        });
        assert_eq!(next_ev(&ev), "cycle offers Some(5)");
        assert_eq!(next_ev(&ev), "arm gen=1 since=5");
        tx.send(Nudge::Now).unwrap();
        assert_eq!(next_ev(&ev), "cycle offers None");
        let mut after = Vec::new();
        while let Ok(e) = ev.recv_timeout(Duration::from_millis(500)) {
            after.extend(e.strip_prefix("shown ").map(str::to_string));
        }
        assert!(!after.is_empty() && after.iter().all(|s| s == "unavailable"), "lines published after the unoffered cycle: {after:?}");
        drop(tx);
        thread.join().unwrap();
    }

    /// Hooks whose switch is an atomic the test flips, as `set_live_switch` flips `LIVE_SWITCH`:
    /// every start is reported on `ev` with the switch as it read at that start.
    struct Flip {
        ev: Sender<String>,
        on: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }

    impl LoopHooks for Flip {
        fn facts(&mut self) -> GateFacts {
            GateFacts { switch: self.on.load(Ordering::SeqCst), visible: true }
        }
        fn start(&mut self, arm: &Arm, _offer: &LiveOffer) -> Start {
            let _ = self.ev.send(format!("arm gen={} since={} switch={}", arm.gen, arm.since, self.on.load(Ordering::SeqCst)));
            Start::Started
        }
    }

    /// A loop driven with `Flip` hooks (the switch on) whose cycles offer the cursors `cursors`
    /// hands out (the last repeated), each cycle first running `during` (the test's flip).
    fn flip_loop(
        cursors: Vec<i64>,
        during: impl Fn(usize) + Send + 'static,
    ) -> (Sender<Nudge>, Receiver<String>, std::sync::Arc<std::sync::atomic::AtomicBool>, std::thread::JoinHandle<()>) {
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        let (ev_tx, ev) = std::sync::mpsc::channel::<String>();
        let on = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let on2 = on.clone();
        let schedule = Schedule { grace: Duration::ZERO, debounce: Duration::from_secs(2), poll: None };
        let thread = std::thread::spawn(move || {
            let mut cursors = std::collections::VecDeque::from(cursors);
            let mut n = 0usize;
            let mut hooks = Flip { ev: ev_tx, on: on2 };
            drive_with(
                rx,
                schedule,
                move |_, _| {
                    during(n);
                    n += 1;
                    let c = if cursors.len() > 1 { cursors.pop_front().unwrap() } else { cursors[0] };
                    CycleOut { ran: Ran::Done { again: false }, pages: 1, live: Some(live_offer(c, 0)) }
                },
                |_| Flushed::Idle,
                |_| {},
                &mut hooks,
                Box::new(|| 1.0),
            )
        });
        (tx, ev, on, thread)
    }

    /// Review fix (clients 1), at the SHELL: the switch flipped off — the atomic first, then the
    /// `Gate` nudge, as `set_live_switch` does — while a full hold's Quiet sits in the channel
    /// AHEAD of that nudge, so the loop reads the answer with the atomic already off and the
    /// controller's stored gate still open. (Set up in that order — the atomic, the answer, the
    /// nudge — so the loop's view is exactly that one, never a race with the test.) The shell
    /// never calls `start` again: before the fix the Quiet re-armed on the old, open gate and
    /// `start` sent one more wait with the switch off.
    #[test]
    fn the_shell_starts_no_wait_once_the_switch_is_off_though_an_answer_was_queued_first() {
        let (tx, ev, on, thread) = flip_loop(vec![5], |_| {});
        assert_eq!(ev.recv_timeout(Duration::from_secs(5)).unwrap(), "arm gen=1 since=5 switch=true");
        on.store(false, Ordering::SeqCst);
        tx.send(Nudge::Live(LiveEvent::Answer(Answered { gen: 1, outcome: crate::live::Outcome::Quiet, elapsed: Duration::from_secs(50) })))
            .unwrap();
        tx.send(Nudge::Live(LiveEvent::Gate)).unwrap();
        let next = ev.recv_timeout(Duration::from_millis(500));
        assert!(next.is_err(), "the shell started a wait with the switch off: {next:?}");
        // Switched on again: the kept offer arms at once (the control).
        on.store(true, Ordering::SeqCst);
        tx.send(Nudge::Live(LiveEvent::Gate)).unwrap();
        assert_eq!(ev.recv_timeout(Duration::from_secs(5)).unwrap(), "arm gen=2 since=5 switch=true");
        drop(tx);
        thread.join().unwrap();
    }

    /// Review fix (clients 1), at the SHELL: the switch flipped off WHILE a cycle runs (its
    /// closure flips the atomic), the cycle moving the cursor 5 → 6. Its end arms nothing:
    /// before the fix it re-armed on the controller's old gate and `start` sent a wait.
    #[test]
    fn the_shell_starts_no_wait_after_a_cycle_the_switch_went_off_during() {
        let flip = std::sync::Arc::new(std::sync::Mutex::new(None::<std::sync::Arc<std::sync::atomic::AtomicBool>>));
        let flip2 = flip.clone();
        let (tx, ev, on, thread) = flip_loop(vec![5, 6], move |n| {
            if n == 1 {
                if let Some(on) = flip2.lock().unwrap().as_ref() {
                    on.store(false, Ordering::SeqCst);
                }
            }
        });
        *flip.lock().unwrap() = Some(on.clone());
        assert_eq!(ev.recv_timeout(Duration::from_secs(5)).unwrap(), "arm gen=1 since=5 switch=true");
        tx.send(Nudge::Now).unwrap();
        let next = ev.recv_timeout(Duration::from_millis(500));
        assert!(next.is_err(), "the shell started a wait after a cycle that ended with the switch off: {next:?}");
        assert!(!on.load(Ordering::SeqCst), "the second cycle ran and flipped the switch");
        drop(tx);
        thread.join().unwrap();
    }

    /// Review fix (clients 2) — M14.16's seam: the Mac's visibility and the switch reach the loop
    /// ONLY as a gate nudge. `set_visible` and `set_live_switch` each send exactly
    /// `Nudge::Live(LiveEvent::Gate)` and name no other `Nudge::` — no Foreground, Backgrounded,
    /// Now, Remote or SetPoll, any of which would let a hidden window (or the switch) move the
    /// pacer and so the poll — and each writes its own atomic; and the app's hooks read the two
    /// facts from those atomics, never swapped or hard-coded. A source pin, because the setters
    /// drive the process-wide loop sender (another test installs it) and nothing in the suites
    /// runs the Mac observer that calls them; `loop_core`'s parity test covers the core only.
    #[test]
    fn the_switch_and_the_macs_visibility_reach_the_loop_only_as_a_gate_nudge() {
        let code: String = include_str!("sync.rs")
            .lines()
            .map(|l| l.split("//").next().unwrap_or(""))
            .collect::<Vec<_>>()
            .join("\n");
        let braces = |src: &str, sig: &str| -> String {
            let at = src.find(sig).unwrap_or_else(|| panic!("sync.rs has no {sig}"));
            let open = at + src[at..].find('{').unwrap();
            let mut depth = 0usize;
            for (i, ch) in src[open..].char_indices() {
                match ch {
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            return src[open..=open + i].to_string();
                        }
                    }
                    _ => {}
                }
            }
            panic!("{sig} is not closed")
        };
        for (sig, atomic) in [
            (concat!("pub fn set_", "visible("), concat!("VISIBLE", ".swap(")),
            (concat!("pub fn set_live_", "switch("), concat!("LIVE_SWITCH", ".store(")),
        ] {
            let b = braces(&code, sig);
            assert_eq!(b.matches(concat!("nudge", "(")).count(), 1, "{sig} nudges the loop exactly once: {b}");
            assert_eq!(b.matches(concat!("Nudge", "::")).count(), 1, "{sig} names one Nudge and no other: {b}");
            assert!(b.contains(concat!("nudge(Nudge::Live(LiveEvent::", "Gate))")), "{sig} sends the gate nudge: {b}");
            assert!(b.contains(atomic), "{sig} writes {atomic}: {b}");
        }
        let hooks = braces(&code, concat!("impl LoopHooks for App", "Hooks"));
        let facts = braces(&hooks, concat!("fn ", "facts("));
        assert!(facts.contains(concat!("switch: LIVE_SWITCH", ".load(")), "the hooks read the switch from LIVE_SWITCH: {facts}");
        assert!(facts.contains(concat!("visible: VISIBLE", ".load(")), "the hooks read the visibility from VISIBLE: {facts}");
    }

    /// A stale answer (a wait a cycle disarmed) is dropped — no cycle — and frees its thread.
    #[test]
    fn a_stale_answer_is_dropped_and_frees_a_thread() {
        let (tx, ev, thread) = scripted_loop(vec![5, 6, 7, 8], Start::Started);
        assert_eq!(next_ev(&ev), "cycle offers 5");
        assert_eq!(next_ev(&ev), "arm gen=1 since=5");
        // Three Now cycles, each on a new cursor: each disarms the wait and arms another.
        for (c, g) in [(6, 2), (7, 3)] {
            tx.send(Nudge::Now).unwrap();
            assert_eq!(next_ev(&ev), format!("cycle offers {c}"));
            assert_eq!(next_ev(&ev), format!("arm gen={g} since={c}"));
        }
        tx.send(Nudge::Now).unwrap();
        assert_eq!(next_ev(&ev), "cycle offers 8");
        assert!(ev.recv_timeout(Duration::from_millis(300)).map_or(true, |e| e.starts_with("shown")), "three alive: no fourth");
        // gen 1 answers, stale: no cycle, and its thread is free — the fourth goes.
        tx.send(live_answer(1, crate::live::Outcome::Changed { latest_seq: 99 })).unwrap();
        assert_eq!(next_ev(&ev), "arm gen=4 since=8", "a freed thread, not a cycle");
        drop(tx);
        thread.join().unwrap();
    }

    /// sync-safety m1: an arm whose offer's epoch is no longer the store's — a Save, a Leave
    /// or a pairing queued ahead of it — is `Stale`, and no thread (no request) is started;
    /// one on a switched-off store too.
    #[test]
    fn an_arm_after_a_configuration_change_is_refused_as_stale() {
        let state: StoreState = Mutex::new(Store::open_in_memory_for_tests());
        let epoch = {
            let mut s = state.lock().unwrap();
            s.set_server("http://127.0.0.1:9", "").unwrap();
            s.set_setting(MODE_KEY, "seed").unwrap();
            s.set_setting(SEEDED_KEY, "1").unwrap();
            s.set_sync_enabled(true).unwrap();
            s.sync_epoch()
        };
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        let arm = Arm { gen: 1, since: 0, epoch: epoch + 1, secs: 50 };
        assert_eq!(start_wait(&state, &agent(), &tx, &arm, &live_offer(0, epoch + 1), LIVE_MARGIN, None), Start::Stale);
        state.lock().unwrap().set_sync_enabled(false).unwrap();
        let now = state.lock().unwrap().sync_epoch();
        let arm = Arm { epoch: now, ..arm };
        assert_eq!(start_wait(&state, &agent(), &tx, &arm, &live_offer(0, now), LIVE_MARGIN, None), Start::Stale, "switched off");
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err(), "no thread, so no answer");
    }

    /// sync-safety m4: a waiter thread that panics still answers — exactly once, `Failed`.
    #[test]
    fn a_thread_that_panics_still_answers() {
        let (tx, rx) = std::sync::mpsc::channel::<Nudge>();
        assert_eq!(spawn_waiter(7, tx, || panic!("a waiter that dies")), Start::Started);
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Nudge::Live(LiveEvent::Answer(a))) => {
                assert_eq!((a.gen, a.outcome), (7, crate::live::Outcome::Failed));
            }
            _ => panic!("no answer from a thread that panicked"),
        }
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err(), "exactly once");
    }

    /// A one-shot loopback server: each connection's request is read, then after `delay` the
    /// `status` with `body` is answered.
    fn one_shot(delay: Duration, status: u16, body: Vec<u8>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let body = body.clone();
                std::thread::spawn(move || {
                    use std::io::{Read, Write};
                    let mut buf = [0u8; 4096];
                    let mut got = Vec::new();
                    while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                        match stream.read(&mut buf) {
                            Ok(0) | Err(_) => return,
                            Ok(n) => got.extend_from_slice(&buf[..n]),
                        }
                    }
                    std::thread::sleep(delay);
                    let head = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(&body);
                });
            }
        });
        url
    }

    /// The wait's own per-request timeout is its hold plus the margin — outliving an agent
    /// whose own global timeout is shorter (the loop's mobile agent is 30 s, a hold 50 s) —
    /// and it still ends: a hold past it is cut.
    #[test]
    fn the_wait_request_outlives_its_hold() {
        let quiet = br#"{"protocolVersion":1,"changed":false,"latestSeq":3}"#.to_vec();
        let short_agent = agent_with(CONNECT_TIMEOUT, Duration::from_millis(500));
        let url = one_shot(Duration::from_millis(1500), 200, quiet.clone());
        let t = Instant::now();
        assert_eq!(live_wait_once(&short_agent, &live_cfg(&url), 3, 1, Duration::from_secs(1)), crate::live::Outcome::Quiet);
        assert!(t.elapsed() >= Duration::from_millis(1500), "it waited out the hold: {:?}", t.elapsed());
        let url = one_shot(Duration::from_millis(3500), 200, quiet);
        let t = Instant::now();
        assert_eq!(live_wait_once(&short_agent, &live_cfg(&url), 3, 1, Duration::from_secs(1)), crate::live::Outcome::Failed);
        let took = t.elapsed();
        assert!(took >= Duration::from_millis(1900) && took < Duration::from_millis(3200), "cut at hold + margin: {took:?}");
    }

    /// The reply is read under 64 KB: a 200 that is any bigger is `Failed`, never decoded; and
    /// each status reads as its outcome.
    #[test]
    fn the_wait_reply_is_read_under_64_kb() {
        let a = agent();
        let mut big = br#"{"protocolVersion":1,"changed":true,"latestSeq":3,"pad":""#.to_vec();
        big.extend(std::iter::repeat_n(b'x', 70 << 10));
        big.extend_from_slice(br#""}"#);
        let url = one_shot(Duration::ZERO, 200, big);
        assert_eq!(live_wait_once(&a, &live_cfg(&url), 0, 1, Duration::from_secs(2)), crate::live::Outcome::Failed);
        let url = one_shot(Duration::ZERO, 200, br#"{"protocolVersion":1,"changed":true,"latestSeq":3,"extra":1}"#.to_vec());
        assert_eq!(live_wait_once(&a, &live_cfg(&url), 0, 1, Duration::from_secs(2)), crate::live::Outcome::Changed { latest_seq: 3 });
        let url = one_shot(Duration::ZERO, 200, br#"{"protocolVersion":2,"changed":true,"latestSeq":3}"#.to_vec());
        assert_eq!(live_wait_once(&a, &live_cfg(&url), 0, 1, Duration::from_secs(2)), crate::live::Outcome::Failed, "another protocol");
        for (status, want) in [
            (404, crate::live::Outcome::NotOffered),
            (401, crate::live::Outcome::Refused),
            (403, crate::live::Outcome::Refused),
            (302, crate::live::Outcome::Refused),
            (503, crate::live::Outcome::Busy),
            (524, crate::live::Outcome::Failed),
            (500, crate::live::Outcome::Failed),
        ] {
            let url = one_shot(Duration::ZERO, status, b"{}".to_vec());
            assert_eq!(live_wait_once(&a, &live_cfg(&url), 0, 1, Duration::from_secs(2)), want, "{status}");
        }
        assert_eq!(live_wait_once(&a, &live_cfg("http://127.0.0.1:9"), 0, 1, Duration::from_secs(1)), crate::live::Outcome::Failed, "nothing there");
    }

    /// D14.14 (testability m7): a configuration change's reset keeps the live line, as it
    /// keeps the conflicts count; everything else starts afresh.
    #[test]
    fn reset_status_keeps_the_live_line() {
        let s = SyncStatus {
            error: Some("x".into()),
            failures: 3,
            conflicts: 2,
            conflicts_rev: 9,
            live: Some(LiveShown::Paused),
            ..SyncStatus::default()
        };
        let r = reset_of(&s, true);
        assert_eq!((r.live, r.conflicts, r.conflicts_rev, r.configured), (Some(LiveShown::Paused), 2, 9, true));
        assert_eq!((r.error.as_deref(), r.failures), (None, 0));
        assert_eq!(serde_json::to_value(&r).unwrap()["live"], "paused");
        assert_eq!(serde_json::to_value(SyncStatus::default()).unwrap()["live"], serde_json::Value::Null);
    }

    /// D14.13 (Q14-1): the switch defaults ON; only `"0"` is off.
    #[test]
    fn the_live_switch_defaults_on() {
        let mut s = Store::open_in_memory_for_tests();
        assert!(live_switch(&s), "absent: on");
        for (v, on) in [("0", false), ("1", true), ("", true), ("off", true)] {
            s.set_setting(LIVE_KEY, v).unwrap();
            assert_eq!(live_switch(&s), on, "{v:?}");
        }
    }

    /// D14.13 (M14.15): the switch is device-local and outside `sync.*`, so a Join's wipe and
    /// a Leave both keep it.
    #[test]
    fn the_live_switch_survives_join_and_leave() {
        let dir = tempdir::TempDir::new("pf-live-switch").unwrap();
        let mut s = Store::open(&dir.path().join("promptflow.sqlite")).unwrap();
        s.set_server("http://127.0.0.1:9", "").unwrap();
        s.set_setting(LIVE_KEY, "0").unwrap();
        s.configure_sync(
            SyncPhase::Unconfigured,
            SyncTarget::Join {
                backup_dir: &dir.path().join("Archive"),
                hub_id: "hub-1".into(),
                restore_gen: 0,
                url: "http://127.0.0.1:9".into(),
            },
        )
        .unwrap();
        assert_eq!(s.get_setting(LIVE_KEY).as_deref(), Some("0"), "the Join's wipe kept it");
        let p = s.sync_phase();
        s.configure_sync(p, SyncTarget::Leave).unwrap();
        assert_eq!(s.get_setting(LIVE_KEY).as_deref(), Some("0"), "Leave kept it");
        assert!(!live_switch(&s));
    }

    use crate::persist::OutboxRow;
    use promptflow_core::wire::WireNode;

    fn upsert_row(rec: &NodeRec, queued_at: i64) -> OutboxRow {
        OutboxRow {
            node_id: rec.id,
            op: WireOp::upsert(WireNode::from(rec)),
            queued_at,
        }
    }

    /// The 2026-08-12 seed failure in miniature: a child whose parent is queued BEHIND
    /// the batch boundary must be deferred, not shipped as a hub orphan.
    #[test]
    fn plan_push_defers_a_child_whose_parent_missed_the_batch() {
        let parent = NodeRec::new("p".into(), NodeKind::BulletPoint, None, 0);
        let child = NodeRec::new("c".into(), NodeKind::BulletPoint, Some(parent.id), 0);
        let other = NodeRec::new("o".into(), NodeKind::BulletPoint, None, 0);
        let batch2 = vec![upsert_row(&child, 1), upsert_row(&other, 2)];
        let pending2: std::collections::HashSet<Uuid> =
            [child.id, parent.id, other.id].into_iter().collect();
        let ops = plan_push(&batch2, &pending2, true);
        assert_eq!(ops.len(), 1, "only the parentless op ships: {ops:?}");
        match &ops[0] {
            WireOp::Upsert { node } => assert_eq!(node.id, other.id),
            other => panic!("expected the root upsert, got {other:?}"),
        }
    }

    fn template_row(id: &str, body_len: usize, queued_at: i64) -> crate::persist::TemplateOutboxRow {
        crate::persist::TemplateOutboxRow {
            template_id: id.into(),
            op: TemplateOp::Upsert {
                template: promptflow_core::wire::WireTemplate {
                    id: id.into(),
                    name: format!("Name {id}"),
                    body: "x".repeat(body_len),
                    created_at: 1,
                    updated_at: 1,
                },
            },
            queued_at,
        }
    }

    /// The template push rule: by ENCODED size, in queue order, and always at least one
    /// — a template bigger than the cap must still be able to go.
    #[test]
    fn templates_ship_by_encoded_bytes_and_always_at_least_one() {
        let rows: Vec<_> = (0..5).map(|i| template_row(&format!("t{i}"), 300_000, i)).collect();
        assert_eq!(templates_within(&rows, TEMPLATE_PUSH_BYTES), 3, "3 × ~300 KB fit 1 MiB");
        assert_eq!(templates_within(&rows, 10), 1, "one always ships");
        assert_eq!(templates_within(&[], TEMPLATE_PUSH_BYTES), 0);
        // Escapes count: 256 KB of quotes encodes to twice that.
        let mut quoted = template_row("q", 0, 0);
        if let TemplateOp::Upsert { template } = &mut quoted.op {
            template.body = "\"".repeat(256 * 1024);
        }
        let rows = vec![quoted, template_row("a", 300_000, 1), template_row("b", 300_000, 2)];
        assert_eq!(templates_within(&rows, TEMPLATE_PUSH_BYTES), 2, "the escaped body weighs 512 KB");
    }

    /// M5: templates come straight back for more only when this push CLEARED one. A hub
    /// that cannot take them (too old, or refusing one) answers the same way every time,
    /// and "rows remain → go again" would upload the same megabyte back to back forever.
    #[test]
    fn templates_come_straight_back_only_after_progress() {
        // 5 queued, 3 shipped (the byte cap), all 3 cleared: more remain, go again.
        assert!(come_back_now((0, 0), (5, 3, 3)));
        // The same, but nothing cleared (an old hub; every one refused): wait for the poll.
        assert!(!come_back_now((0, 0), (5, 3, 0)));
        // Everything shipped and cleared: done.
        assert!(!come_back_now((0, 0), (3, 3, 3)));
        // A full read of rows is "maybe more" even when all of them shipped.
        assert!(come_back_now((0, 0), (TEMPLATE_BATCH_ROWS, TEMPLATE_BATCH_ROWS, 1)));
        // Nodes keep their rule: a full batch, or fewer shipped than read (deferred, or
        // cut by a 413).
        assert!(come_back_now((PUSH_BATCH, PUSH_BATCH), (0, 0, 0)));
        assert!(come_back_now((40, 20), (0, 0, 0)));
        assert!(!come_back_now((40, 40), (0, 0, 0)));
    }

    /// A large push whose connection breaks before a status is read is a 413 by another
    /// name (the hub closed on an over-limit body mid-send) — macOS's EINVAL included; a
    /// small one, or any other failure, is a failure.
    #[test]
    fn a_reset_on_a_large_push_is_taken_as_too_large() {
        use std::io::{Error, ErrorKind};
        let big = RESET_MEANS_TOO_LARGE_BYTES + 1;
        for kind in [ErrorKind::BrokenPipe, ErrorKind::ConnectionReset, ErrorKind::ConnectionAborted] {
            assert!(reset_means_too_large(&ureq::Error::Io(Error::from(kind)), big), "{kind:?}");
            assert!(!reset_means_too_large(&ureq::Error::Io(Error::from(kind)), 4096), "{kind:?} small");
        }
        assert!(!reset_means_too_large(&ureq::Error::Io(Error::from(ErrorKind::ConnectionRefused)), big));
        assert!(!reset_means_too_large(&ureq::Error::StatusCode(500), big));
        // macOS: setsockopt on a socket the hub already reset — EINVAL, os error 22.
        let einval = || ureq::Error::Io(Error::from_raw_os_error(22));
        assert!(reset_means_too_large(&einval(), big), "EINVAL mid-upload is the hub's close");
        assert!(!reset_means_too_large(&einval(), 4096), "EINVAL on a small push is a failure");
        assert!(
            !reset_means_too_large(&ureq::Error::Io(Error::from(ErrorKind::InvalidInput)), big),
            "an invalid input that is not the OS's is a failure"
        );
    }

    /// The phase moving during a run tells every window, whatever the outcome; a 428 is
    /// shown only under the configuration it was weighed in.
    #[test]
    fn after_a_cycle_the_phase_is_announced_and_a_stale_hold_is_not_shown() {
        use SyncPhase::*;
        let seeded_then_failed = after_cycle((SeedPending, 3), (Seeded, 3));
        assert_eq!(seeded_then_failed, AfterCycle { emit_config: true, show_mass_delete: true });
        assert_eq!(after_cycle((Joined, 3), (Joined, 3)), AfterCycle { emit_config: false, show_mass_delete: true });
        let left_meanwhile = after_cycle((Seeded, 3), (Unconfigured, 4));
        assert_eq!(left_meanwhile, AfterCycle { emit_config: true, show_mass_delete: false });
        let toggled_meanwhile = after_cycle((Seeded, 3), (Seeded, 5));
        assert_eq!(toggled_meanwhile, AfterCycle { emit_config: false, show_mass_delete: false });
    }

    /// A 413 halves the request — nodes first, then templates — and never below one op.
    #[test]
    fn a_413_halves_the_request_but_never_below_one_op() {
        assert_eq!(halved(500, 0), Some((250, 0)));
        assert_eq!(halved(3, 2), Some((2, 0)));
        assert_eq!(halved(1, 3), Some((1, 1)));
        assert_eq!(halved(0, 2), Some((0, 1)));
        assert_eq!(halved(1, 0), None);
        assert_eq!(halved(0, 1), None);
        // Repeated halving always reaches a single op.
        let (mut n, mut t) = (500, 7);
        while let Some((a, b)) = halved(n, t) {
            assert!(a + b >= 1 && a + b < n + t);
            (n, t) = (a, b);
        }
        assert_eq!(n + t, 1);
    }

    /// The template answers: every named op clears except a rejection with nothing to
    /// converge to (it stays queued, and is named), every `current` is merged, and a hub
    /// that answered nothing for templates it was sent is a hub that predates them.
    #[test]
    fn template_answers_clear_merge_and_name_what_stays() {
        use promptflow_core::wire::{TemplateCurrent, TemplateResult, TemplateTombstone};
        let shipped = vec![template_row("a", 1, 10), template_row("b", 1, 11), template_row("c", 1, 12), template_row("d", 1, 13)];
        let results = vec![
            TemplateResult { id: "a".into(), outcome: Outcome::Applied, reason: None, current: None },
            TemplateResult {
                id: "b".into(),
                outcome: Outcome::Rejected,
                reason: Some(Reason::Tombstone),
                current: Some(TemplateCurrent::Tombstone(TemplateTombstone { id: "b".into(), deleted_at: 9 })),
            },
            TemplateResult { id: "c".into(), outcome: Outcome::Rejected, reason: Some(Reason::Invalid), current: None },
            TemplateResult { id: "d".into(), outcome: Outcome::Rejected, reason: Some(Reason::ClockSkew), current: None },
        ];
        let a = template_answers(&shipped, &results, 4);
        assert_eq!(a.clear, vec![("a".to_string(), 10), ("b".to_string(), 11)]);
        assert_eq!(a.repairs, vec![TemplateOp::Delete { id: "b".into(), deleted_at: 9 }]);
        assert_eq!(a.refused, vec![("c".to_string(), 12), ("d".to_string(), 13)], "kept, to rotate");
        let notice = a.notice.expect("what stays queued is named");
        assert!(notice.contains("Name c") && notice.contains("Name d"), "{notice}");

        // A hub that predates templates answers none of them — and the notice counts every
        // template still queued, not just the slice this push could carry.
        let a = template_answers(&shipped, &[], 37);
        assert!(a.clear.is_empty() && a.repairs.is_empty() && a.refused.is_empty());
        let notice = a.notice.unwrap();
        assert!(notice.contains("predates template sync") && notice.contains("37 templates"), "{notice}");
        // And a push that sent none says nothing.
        assert_eq!(template_answers(&[], &[], 0).notice, None);
    }

    /// Every reply is read under `MAX_REPLY_BYTES`: past ureq's 10 MB default (a snapshot
    /// is the whole outline in one body), and never unbounded — `with_config()` without
    /// its `.limit()` reads with NO limit at all, which a refactor could drop unnoticed.
    #[test]
    fn every_reply_is_read_under_the_64_mb_limit() {
        use std::io::Read;
        let reply = |n: u64| {
            let json = std::io::Cursor::new(b"\"".to_vec())
                .chain(std::io::repeat(b'a').take(n))
                .chain(std::io::Cursor::new(b"\"".to_vec()));
            ureq::http::Response::new(ureq::Body::builder().reader(json))
        };
        let s: String = read_reply(&mut reply(12 << 20)).expect("a 12 MB reply reads");
        assert_eq!(s.len(), 12 << 20);
        assert!(
            read_reply::<String>(&mut reply(MAX_REPLY_BYTES)).is_err(),
            "a reply past the cap must be refused, not read whole"
        );
    }

    /// The keychain item names, both modes — computed, never looked up: no test may run
    /// the `security` CLI (it would reach the login Keychain, Ryan's real one).
    #[test]
    fn keychain_names_are_legacy_only_for_the_installed_app() {
        use keychain::{identity_for, service_name, Identity, Kind};
        use std::path::Path;
        let default = Path::new("/Users/x/Library/Application Support/com.ryandiv.promptflow-tauri/promptflow.sqlite");
        let other = Path::new("/tmp/promptflow-tauri-dev.sqlite");

        // A release build on the default store, no PROMPTFLOW_STORE: the installed app.
        let prod = identity_for(true, false, default, default, None);
        assert_eq!(prod, Identity::Production);
        assert_eq!(service_name(Kind::Bearer, &prod), "pf-sync-bearer");
        assert_eq!(service_name(Kind::AccessSecret, &prod), "pf-sync-access-client-secret");
        // ...and PROMPTFLOW_KEYCHAIN_NS does not move the installed app off its items.
        assert_eq!(identity_for(true, false, default, default, Some("x")), Identity::Production);

        // Everything else is namespaced by the first 12 hex digits of SHA-256(path).
        let ns = |id: &Identity| match id {
            Identity::Namespaced(n) => n.clone(),
            Identity::Production => panic!("must not be production: {id:?}"),
        };
        let debug_default = identity_for(false, false, default, default, None);
        let release_env = identity_for(true, true, default, default, None);
        let release_elsewhere = identity_for(true, false, other, default, None);
        let debug_other = identity_for(false, true, other, default, None);
        assert_eq!(ns(&debug_default), ns(&release_env), "the namespace is the path's, not the mode's");
        assert_ne!(ns(&debug_default), ns(&debug_other), "two stores, two namespaces");
        assert_eq!(ns(&release_elsewhere), ns(&debug_other));
        // sha256("/tmp/promptflow-tauri-dev.sqlite"), first 12 hex digits.
        assert_eq!(ns(&debug_other), "5010f448d42e");
        assert_eq!(service_name(Kind::Bearer, &debug_other), "pf-sync-bearer@5010f448d42e");
        assert_eq!(
            service_name(Kind::AccessSecret, &debug_other),
            "pf-sync-access-client-secret@5010f448d42e"
        );
        // PROMPTFLOW_KEYCHAIN_NS names it outright (a blank one is ignored).
        let named = identity_for(false, true, other, default, Some("playground"));
        assert_eq!(service_name(Kind::Bearer, &named), "pf-sync-bearer@playground");
        assert_eq!(identity_for(false, true, other, default, Some("  ")), debug_other);
        // Before `init` (no test calls it), never the production names.
        assert!(matches!(keychain::identity(), Identity::Namespaced(_)));
        assert_eq!(keychain::service(Kind::Bearer), "pf-sync-bearer@uninitialized");
    }

    /// The launch wiring, not just the names: production touches no file; everything
    /// else is hashed by the CANONICAL path; a set PROMPTFLOW_STORE is never production,
    /// even on the default path.
    #[test]
    fn the_launch_identity_is_decided_from_the_computed_paths_and_hashes_the_canonical_one() {
        use keychain::{identity_for, launch_identity, Identity};
        use std::cell::RefCell;
        use std::path::{Path, PathBuf};
        let default = Path::new("/Users/x/Library/Application Support/com.ryandiv.promptflow-tauri/promptflow.sqlite");
        let asked: RefCell<Vec<PathBuf>> = RefCell::new(Vec::new());
        let canon = |p: &Path| -> Option<PathBuf> {
            asked.borrow_mut().push(p.to_path_buf());
            Some(Path::new("/private/canonical").join(p.file_name()?))
        };
        assert_eq!(launch_identity(true, false, default, default, None, &canon), Identity::Production);
        assert!(asked.borrow().is_empty(), "the installed app canonicalizes nothing");

        let dev = launch_identity(false, false, default, default, None, &canon);
        let by_canonical = identity_for(false, false, Path::new("/private/canonical/promptflow.sqlite"), default, None);
        assert_eq!(dev, by_canonical, "a debug run is hashed by the canonical path");
        assert_eq!(asked.borrow().len(), 1);
        assert_eq!(launch_identity(true, true, default, default, None, &canon), by_canonical, "PROMPTFLOW_STORE is never production");
        let other = Path::new("/tmp/dev.sqlite");
        assert!(matches!(launch_identity(true, false, other, default, None, &canon), Identity::Namespaced(_)));
        // No canonical form (the file vanished): the path as given, still namespaced.
        let none = |_: &Path| -> Option<PathBuf> { None };
        assert_eq!(
            launch_identity(false, true, other, default, None, &none),
            identity_for(false, true, other, default, None)
        );
        assert_eq!(
            launch_identity(false, true, other, default, Some("pg"), &none),
            Identity::Namespaced("pg".into())
        );
    }

    /// A debug build or a PROMPTFLOW_STORE run reaches only a hub on this Mac unless told
    /// otherwise; the installed app reaches any.
    #[test]
    fn only_the_installed_app_reaches_a_remote_hub_by_default() {
        use keychain::{remote_sync_allowed, url_is_loopback, Identity};
        for url in [
            "http://127.0.0.1:8787",
            "http://localhost:8787/",
            "https://LOCALHOST",
            "http://[::1]:9000/v1",
            "http://user@127.0.0.1",
            "127.0.0.1:80",
        ] {
            assert!(url_is_loopback(url), "{url}");
        }
        for url in [
            "https://pf-sync.ryan-div.com",
            "http://localhost.evil.example",
            "http://127.0.0.1.evil.example",
            "http://10.0.0.5:8787",
            "http://[::2]",
            "http://127.0.0.1@pf-sync.ryan-div.com",
        ] {
            assert!(!url_is_loopback(url), "{url}");
        }
        let dev = Identity::Namespaced("abc".into());
        assert!(!remote_sync_allowed(&dev, false, "https://pf-sync.ryan-div.com"));
        assert!(remote_sync_allowed(&dev, true, "https://pf-sync.ryan-div.com"), "PROMPTFLOW_ALLOW_REMOTE_SYNC=1");
        assert!(remote_sync_allowed(&dev, false, "http://127.0.0.1:8787"));
        assert!(remote_sync_allowed(&Identity::Production, false, "https://pf-sync.ryan-div.com"));
    }

    /// attack-security m2: in the iOS simulator nothing but loopback is reachable — not
    /// for the installed-app identity a release simulator build gets, not with the
    /// environment's permission. (On this Mac, the ordinary rule.)
    #[test]
    fn the_simulator_syncs_only_over_loopback() {
        use keychain::{remote_sync_allowed_on, Identity};
        let remote = "https://pf-sync.ryan-div.com";
        assert!(!remote_sync_allowed_on(true, &Identity::Production, false, remote));
        assert!(!remote_sync_allowed_on(true, &Identity::Production, true, remote));
        assert!(!remote_sync_allowed_on(true, &Identity::Namespaced("x".into()), true, remote));
        assert!(remote_sync_allowed_on(true, &Identity::Production, false, "http://127.0.0.1:47011"));
        assert!(remote_sync_allowed_on(false, &Identity::Production, false, remote));
        assert!(!keychain::IN_SIMULATOR, "the unit tests run on the Mac");
    }

    /// D8.3: an iOS store's namespace is its path RELATIVE to the app's data directory, so
    /// the same store in a container that moved (a reinstall, a restore) finds the same
    /// items; a release build on the default path keeps the legacy names.
    #[test]
    fn an_ios_store_keeps_its_namespace_when_its_container_moves() {
        use keychain::{ios_launch_identity, Identity};
        use std::path::Path;
        let a = Path::new("/var/mobile/Containers/Data/Application/AAAA/Library/Application Support/com.ryandiv.promptflow-mobile");
        let b = Path::new("/var/mobile/Containers/Data/Application/BBBB/Library/Application Support/com.ryandiv.promptflow-mobile");
        let id_a = ios_launch_identity(false, true, &a.join("pf8.sqlite"), &a.join("promptflow.sqlite"), a);
        let id_b = ios_launch_identity(false, true, &b.join("pf8.sqlite"), &b.join("promptflow.sqlite"), b);
        assert_eq!(id_a, id_b, "same store, moved container: same items");
        assert!(matches!(id_a, Identity::Namespaced(_)));
        let other = ios_launch_identity(false, true, &a.join("pf9.sqlite"), &a.join("promptflow.sqlite"), a);
        assert_ne!(id_a, other, "another store, other items");
        assert_eq!(
            ios_launch_identity(true, false, &b.join("promptflow.sqlite"), &b.join("promptflow.sqlite"), b),
            Identity::Production
        );
        assert_ne!(
            ios_launch_identity(false, false, &b.join("promptflow.sqlite"), &b.join("promptflow.sqlite"), b),
            Identity::Production,
            "a debug build on the default path is still namespaced"
        );
    }

    /// D8.3: the iOS identity takes no `PROMPTFLOW_KEYCHAIN_NS` — a home-screen relaunch
    /// carries no environment, and must name the same items as the `simctl` launch did.
    #[test]
    fn ios_ignores_the_keychain_namespace_variable() {
        use keychain::{ios_launch_identity, ios_store_key, launch_identity};
        use std::path::Path;
        let data = Path::new("/c/Library/Application Support/com.ryandiv.promptflow-mobile");
        let store = data.join("pf8.sqlite");
        let ios = ios_launch_identity(false, true, &store, &data.join("promptflow.sqlite"), data);
        let with_ns = launch_identity(false, true, &store, &data.join("promptflow.sqlite"), Some("set-by-simctl"), &|p| {
            Some(ios_store_key(p, data))
        });
        let without = launch_identity(false, true, &store, &data.join("promptflow.sqlite"), None, &|p| {
            Some(ios_store_key(p, data))
        });
        assert_ne!(ios, with_ns, "the variable would have named other items");
        assert_eq!(ios, without);
        assert_eq!(ios_store_key(&store, data), Path::new("pf8.sqlite"));
        assert_eq!(ios_store_key(Path::new("/elsewhere/x.sqlite"), data), Path::new("/elsewhere/x.sqlite"));
    }

    /// The iPad's half of pairing stores the bearer FIRST (a failure there touches nothing
    /// else), then writes the Access secret — or DELETES a stale one when the code carries
    /// none.
    #[test]
    fn pairing_secrets_replace_or_delete_the_access_item() {
        use keychain::{store_pair_with, Kind};
        let run = |s: &Secrets, fail_bearer: bool| {
            let calls = std::cell::RefCell::new(Vec::<String>::new());
            let r = store_pair_with(
                s,
                &mut |k, v| {
                    calls.borrow_mut().push(format!("write {k:?} {v}"));
                    if fail_bearer && k == Kind::Bearer {
                        Err("locked".into())
                    } else {
                        Ok(())
                    }
                },
                &mut |k| {
                    calls.borrow_mut().push(format!("delete {k:?}"));
                    Ok(())
                },
            );
            (r, calls.into_inner())
        };
        let local = Secrets { bearer: "b1".into(), access_client_secret: String::new() };
        assert_eq!(run(&local, false), (Ok(()), vec!["write Bearer b1".into(), "delete AccessSecret".into()]));
        let tunnel = Secrets { bearer: "b2".into(), access_client_secret: "cs".into() };
        assert_eq!(run(&tunnel, false), (Ok(()), vec!["write Bearer b2".into(), "write AccessSecret cs".into()]));
        assert_eq!(run(&tunnel, true), (Err("locked".into()), vec!["write Bearer b2".into()]), "nothing after a failed bearer");
    }

    /// Source text with `//` comments and `/* */` blocks removed, so a scan judges code and
    /// never the words of a comment.
    pub(crate) fn code_only(src: &str) -> String {
        let mut out = String::with_capacity(src.len());
        let mut rest = src;
        while !rest.is_empty() {
            if let Some(r) = rest.strip_prefix("/*") {
                rest = r.split_once("*/").map_or("", |(_, after)| after);
            } else if rest.starts_with("//") {
                rest = rest.split_once('\n').map_or("", |(_, after)| after);
                out.push('\n');
            } else if rest.starts_with('"') {
                // A string literal is code: copied whole, so a "//" inside one survives.
                let end = rest[1..].find('"').map_or(rest.len(), |i| i + 2);
                out.push_str(&rest[..end]);
                rest = &rest[end..];
            } else {
                let c = rest.chars().next().unwrap();
                out.push(c);
                rest = &rest[c.len_utf8()..];
            }
        }
        out
    }

    /// D8.2: every item is written AfterFirstUnlockThisDeviceOnly (the value of the very
    /// pair the write sets — not merely a name the file declares), and nothing in the code
    /// lets one leave the device or be read while locked: no synchronizable or access-group
    /// key, no `WhenUnlocked*` / `Always*` class, no data-protection override, no process
    /// spawned. Judged on the code with its comments stripped.
    #[test]
    fn the_ios_keychain_keeps_secrets_on_this_device_only() {
        let code = code_only(include_str!("ios_keychain.rs"));
        let flat: String = code.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            flat.contains(
                "(kSecAttrAccessible as CFTypeRef, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as CFTypeRef)"
            ),
            "the write must set the class to AfterFirstUnlockThisDeviceOnly"
        );
        for banned in [
            "kSecAttrSynchronizable",
            "kSecAttrAccessGroup",
            "kSecUseDataProtectionKeychain",
            "kSecAttrAccessibleWhenUnlocked",
            "kSecAttrAccessibleAlways",
            "kSecAttrAccessibleWhenPasscodeSet",
            "Command::new",
        ] {
            assert!(!code.contains(banned), "ios_keychain.rs names {banned}");
        }
        assert!(!code_only("let a = 1; // kSecAttrSynchronizable\n").contains("kSecAttr"), "comments are stripped");
    }

    /// Every `sync_trace!` call, whole — up to its matching parenthesis, however many lines
    /// it spans (attack-verify 12b).
    pub(crate) fn trace_calls(src: &str) -> Vec<String> {
        let needle = concat!("sync_", "trace!(");
        let mut out = Vec::new();
        let mut rest = src;
        while let Some(i) = rest.find(needle) {
            let body = &rest[i + needle.len()..];
            let mut depth = 1usize;
            let mut end = body.len();
            for (j, c) in body.char_indices() {
                match c {
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth == 0 {
                            end = j;
                            break;
                        }
                    }
                    _ => {}
                }
            }
            out.push(body[..end].to_string());
            rest = &body[end..];
        }
        out
    }

    /// D8.20: the dev trace never carries a secret or a pairing code — no call in any file
    /// that traces mentions one, in its format string or its arguments. EVERY Rust file under
    /// `src/` is read from disk (R5: the hand list this replaced missed the seam's other
    /// files, pairing.rs and ios_keychain.rs), so a file added later is covered unlisted.
    #[test]
    fn no_trace_line_names_a_secret_or_a_code() {
        fn walk(dir: &std::path::Path, base: &std::path::Path, out: &mut Vec<(String, String)>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, base, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    let rel = p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
                    out.push((rel, std::fs::read_to_string(&p).unwrap()));
                }
            }
        }
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        walk(&src, &src, &mut files);
        for must in ["sync.rs", "ios_sync.rs", "commands.rs", "lib.rs", "platform/ios.rs", "platform/mobile.rs", "pairing.rs", "ios_keychain.rs"] {
            assert!(files.iter().any(|(n, _)| n == must), "the scan reads {must}");
        }
        let mut seen = 0;
        for (name, src) in &files {
            for call in trace_calls(&code_only(src)) {
                seen += 1;
                let lower = call.to_lowercase();
                for banned in ["bearer", "secret", "code", "payload", "token", "cfg.", "pair_with"] {
                    assert!(!lower.contains(banned), "{name}: a trace mentions {banned:?}: {call}");
                }
            }
        }
        assert!(seen >= 10, "the scan found only {seen} trace calls — it is not looking");
        assert_eq!(trace_calls("x sync_trace!(\"a {}\",\n f(b)) y").len(), 1);
    }

    /// D8.10 and attack-security m13: only a joined (or joining) device whose server and
    /// hub are the code's refreshes; a never-configured one joins; anything else is refused
    /// with the way out.
    #[test]
    fn the_pair_route_refreshes_only_for_the_same_hub_and_url_on_a_joined_device() {
        use SyncPhase::*;
        let (u, h) = ("http://127.0.0.1:47011", "hub-1");
        let route = |phase, mode, url: &str, hub: Option<&str>| pair_route(phase, mode, url, hub, u, h);
        assert_eq!(route(Unconfigured, None, "", None), PairRoute::Join);
        assert_eq!(route(Joined, Some(SyncMode::Join), u, Some(h)), PairRoute::Refresh);
        assert_eq!(route(JoinPending, Some(SyncMode::Join), "http://127.0.0.1:47011/", Some(h)), PairRoute::Refresh, "a trailing slash is the same server");
        assert!(matches!(route(Joined, Some(SyncMode::Join), u, Some("hub-2")), PairRoute::Refuse(m) if m.contains("another hub")));
        assert!(matches!(route(Joined, Some(SyncMode::Join), "http://127.0.0.1:1", Some(h)), PairRoute::Refuse(_)));
        assert!(matches!(route(NeedsAttention, Some(SyncMode::Join), u, Some(h)), PairRoute::Refuse(_)));
        assert!(matches!(route(Seeded, Some(SyncMode::Seed), u, Some(h)), PairRoute::Refuse(m) if m.contains("seeded")));
    }

    /// attack-security m11: the Mac's code is refused for a URL this process may not reach
    /// with `check_url`'s own words — the check runs before any request (a request to this
    /// URL was never made: the answer is the policy's, not a transport error's).
    #[test]
    fn the_issuer_checks_the_url_before_any_request() {
        use crate::sync::{ENABLED_KEY, HUB_ID_KEY, MODE_KEY, SEEDED_KEY};
        let mut s = Store::open_in_memory_for_tests();
        s.set_setting(URL_KEY, "https://hub.invalid").unwrap();
        s.set_setting(MODE_KEY, "seed").unwrap();
        s.set_setting(SEEDED_KEY, "1").unwrap();
        s.set_setting(HUB_ID_KEY, "hub").unwrap();
        s.set_sync_enabled(true).unwrap();
        let _ = ENABLED_KEY;
        let state = std::sync::Mutex::new(s);
        let secrets = Secrets { bearer: "b".into(), access_client_secret: String::new() };
        let err = pairing_code_for(&agent(), &state, &secrets, 0).unwrap_err();
        assert!(err.contains("localhost") && !err.contains("could not reach"), "{err}");
    }

    /// attack-security m1: a 401 is the HUB's only when its body is the hub's own error;
    /// a redirect, a 403 or another 401 is Cloudflare Access.
    #[test]
    fn a_401_is_the_hubs_only_when_its_body_says_so() {
        let hub_body = r#"{"protocolVersion":1,"error":"unauthorized"}"#;
        assert_eq!(health_fail(401, hub_body), HealthFail::Credentials);
        assert_eq!(health_fail(401, "<html>Access denied</html>"), HealthFail::Access);
        assert_eq!(health_fail(403, ""), HealthFail::Access);
        assert_eq!(health_fail(302, ""), HealthFail::Access);
        assert!(matches!(health_fail(500, hub_body), HealthFail::Message(m) if m.contains("unauthorized")));
        let agent = agent();
        assert_eq!(agent.config().max_redirects(), 0, "the sync agent follows no redirect");
    }

    /// attack-platform minor 2, at the flush's call site: a round goes again when a local
    /// edit was committed WHILE it ran (the last keystrokes before Home reach the store after
    /// the flush began) — counted around the round itself, so one committed before it began
    /// is not this round's, and a failure stops the flush whatever was committed.
    #[test]
    fn a_flush_round_goes_again_when_an_edit_was_committed_while_it_ran() {
        use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
        let n = AtomicU64::new(0);
        let commits = || n.load(SeqCst);
        let done = || Ran::Done { again: false };
        assert_eq!(flush_round_counted(commits, done), Ok(false), "nothing committed: done");
        let typed_meanwhile = || {
            n.fetch_add(1, SeqCst);
            Ran::Done { again: false }
        };
        assert_eq!(flush_round_counted(commits, typed_meanwhile), Ok(true), "an edit landed during the round: again");
        n.fetch_add(1, SeqCst);
        assert_eq!(flush_round_counted(commits, done), Ok(false), "committed before the round: not this round's");
        let failed_meanwhile = || {
            n.fetch_add(1, SeqCst);
            Ran::Failed("no network".into())
        };
        assert_eq!(flush_round_counted(commits, failed_meanwhile), Err("no network".into()));
        assert_eq!(flush_round_counted(commits, || Ran::Done { again: true }), Ok(true));
    }

    /// The review's Cloudflare case: a 52x or 530 page (the tunnel down, the origin
    /// unreachable) is the hub not answering, in a phrase — in health (Seed, Join, Copy
    /// pairing code, a paste) and in a push alike — and no other refusal shows markup.
    #[test]
    fn cloudflare_pages_read_as_the_hub_not_answering_and_no_error_shows_markup() {
        let page = "<!DOCTYPE html>\n<html><head><title>pf-sync.ryan-div.com | 530: Origin DNS error</title></head><body>Error 1033 Ray ID: 8f…</body></html>";
        let phrase = "the sync server is not answering — it may be down or the office may be offline";
        for status in [502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530] {
            assert_eq!(explain(status, page), phrase, "{status}");
            assert_eq!(health_fail(status, page), HealthFail::Message(phrase.into()), "{status}");
        }
        // Another status's page: the status, never the page.
        assert_eq!(explain(500, page), "sync failed (500): ");
        assert_eq!(explain(418, "  <HTML>teapot</HTML>"), "sync failed (418): ");
        // The hub's own words, and a short plain line, still come through.
        let hub = r#"{"protocolVersion":1,"error":"malformed push"}"#;
        assert_eq!(explain(400, hub), "sync failed (400): malformed push");
        assert_eq!(explain(422, "Failed to deserialize\n  the JSON body"), "sync failed (422): Failed to deserialize the JSON body");
        assert_eq!(explain(500, &"x".repeat(500)).len(), "sync failed (500): ".len() + 200);
        // …and the pull's bodiless form is as it was.
        assert_eq!(explain(500, ""), "sync failed (500): ");
    }

    /// D8.17: a 428 body names the hub's own kill count (cascades included) and threshold;
    /// an older hub's has only `deletes` — the push's kills plus the device's recent ones —
    /// which does NOT stand in (the client states its own queue instead); an unreadable one
    /// says nothing.
    #[test]
    fn a_428_body_names_the_hubs_kills_and_threshold_and_never_its_deletes() {
        let now = r#"{"protocolVersion":1,"error":"x","deletes":91,"threshold":50,"kills":61}"#;
        assert_eq!(hold_from(now), Hold { kills: Some(61), threshold: Some(50) });
        let older = r#"{"protocolVersion":1,"error":"x","deletes":91,"threshold":50}"#;
        assert_eq!(hold_from(older), Hold { kills: None, threshold: Some(50) });
        assert_eq!(hold_from("<html>"), Hold::default());
        // …and the status the UI reads carries it, under the names the popover reads.
        let s = SyncStatus { hold_kills: Some(61), hold_threshold: Some(50), ..SyncStatus::default() };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!((v["holdKills"].clone(), v["holdThreshold"].clone()), (serde_json::json!(61), serde_json::json!(50)));
    }

    /// D8.18: the launch primes the status cell from the store alone — configured, and a
    /// stop's reason — and emits nothing (no AppHandle here at all).
    #[test]
    fn the_status_is_primed_at_launch_from_the_store_alone() {
        prime_status(true, Some("stopped: another hub".into()));
        let s = status();
        assert!(s.configured);
        assert_eq!(s.attention.as_deref(), Some("stopped: another hub"));
        assert_eq!(s.last_synced_at, None, "\"last synced\" is memory only (Q8-8)");
        prime_status(false, None);
        assert!(!status().configured && status().attention.is_none());
    }

    /// attack-security m10: no `Debug` of what a cycle carries prints a secret.
    #[test]
    fn debug_never_prints_a_secret() {
        let s = Secrets { bearer: "BEARER-CANARY".into(), access_client_secret: "CS-CANARY".into() };
        let cfg = SyncConfig {
            url: "http://127.0.0.1:1".into(),
            device_id: "d".into(),
            bearer: "BEARER-CANARY".into(),
            access_client_id: "id".into(),
            access_client_secret: "CS-CANARY".into(),
        };
        for text in [format!("{s:?}"), format!("{s:#?}"), format!("{cfg:?}"), format!("{cfg:#?}")] {
            assert!(!text.contains("CANARY"), "{text}");
            assert!(text.contains("<redacted>"), "{text}");
        }
        assert!(format!("{:?}", Secrets::default()).contains("<empty>"));
        let issued = Issued { code: "pfpair1-CANARY".into(), hub_nodes: 1 };
        assert!(!format!("{issued:?}").contains("CANARY"));
    }

    #[test]
    fn plan_push_ships_a_child_alongside_its_parent_parents_first() {
        let parent = NodeRec::new("p".into(), NodeKind::BulletPoint, None, 0);
        let child = NodeRec::new("c".into(), NodeKind::BulletPoint, Some(parent.id), 0);
        // Child drained ahead of its parent in the SAME batch — order must flip.
        let batch = vec![upsert_row(&child, 1), upsert_row(&parent, 2)];
        let pending: std::collections::HashSet<Uuid> =
            [child.id, parent.id].into_iter().collect();
        let ops = plan_push(&batch, &pending, true);
        assert_eq!(ops.len(), 2);
        match (&ops[0], &ops[1]) {
            (WireOp::Upsert { node: first }, WireOp::Upsert { node: second }) => {
                assert_eq!(first.id, parent.id);
                assert_eq!(second.id, child.id);
            }
            other => panic!("expected two upserts, got {other:?}"),
        }
    }

    #[test]
    fn plan_push_ships_a_child_whose_parent_is_not_pending_at_all() {
        // The parent already lives on the hub — nothing to wait for.
        let parent = NodeRec::new("p".into(), NodeKind::BulletPoint, None, 0);
        let child = NodeRec::new("c".into(), NodeKind::BulletPoint, Some(parent.id), 0);
        let batch = vec![upsert_row(&child, 1)];
        let pending: std::collections::HashSet<Uuid> = [child.id].into_iter().collect();
        assert_eq!(plan_push(&batch, &pending, false).len(), 1);
    }

    #[test]
    fn plan_push_never_defers_deletes_and_never_starves() {
        let parent = NodeRec::new("p".into(), NodeKind::BulletPoint, None, 0);
        let child = NodeRec::new("c".into(), NodeKind::BulletPoint, Some(parent.id), 0);
        let pending: std::collections::HashSet<Uuid> =
            [child.id, parent.id].into_iter().collect();
        // A delete ships regardless of any pending parent.
        let del = OutboxRow {
            node_id: child.id,
            op: WireOp::Delete {
                id: child.id,
                deleted_at: 5,
            },
            queued_at: 1,
        };
        assert_eq!(plan_push(&[del], &pending, true).len(), 1);
        // A batch that would defer EVERYTHING ships whole instead of looping forever.
        let batch = vec![upsert_row(&child, 1)];
        let all_deferred_pending: std::collections::HashSet<Uuid> =
            [child.id, parent.id].into_iter().collect();
        let ops = plan_push(&batch, &all_deferred_pending, true);
        assert_eq!(ops.len(), 1, "the starvation valve must ship a FULL batch");
        assert!(
            plan_push(&batch, &all_deferred_pending, false).is_empty(),
            "a partial batch never needs the valve",
        );
    }
}
