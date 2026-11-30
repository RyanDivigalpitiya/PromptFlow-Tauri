//! `promptflow-sync` — the hub.
//!
//! Runs on the office Mac Mini as a user LaunchAgent, binds loopback only, and is
//! fronted by a Cloudflare Named Tunnel at `https://pf-sync.ryan-div.com`. It holds the
//! canonical replica of the outline plus an append-only oplog; devices converge on it
//! by per-node LWW merge (see `promptflow-core`).
//!
//! A second, tokenless, read-only listener — the status surface (`status.rs`, port 9274 by
//! default, loopback unless `status_bind` says otherwise) — serves counts and timings for
//! FLEET. It is started only after the sync port is bound and is never waited on.

pub mod api;
pub mod auth;
pub mod config;
pub mod hub;
pub mod live;
pub mod metrics;
pub mod process;
pub mod status;

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::Mutex;

pub fn run() {
    let path = config::Config::default_path();
    // `promptflow-sync --check-config`: FIRST, before the config load below — which exits 0
    // on any error so launchd stops relaunching — would turn a broken config into a
    // "looks fine" for `scripts/sync-deploy.sh`. It touches no database.
    // `black_box`: `scripts/sync-deploy.sh` (before shipping) and `deploy/rollback-hub.sh`
    // (probing `.prev`) decide whether a binary knows this flag by searching its BYTES for
    // the text `--check-config`. A plain `a == "--check-config"` compiles to integer
    // constants in a release build, leaving no such text — the deploy then refused a binary
    // that knows the flag (found at the Phase 6 gate, 2026-11-28). `black_box` makes the
    // literal opaque, so it stays in the binary as bytes.
    let check_config_flag: &str = std::hint::black_box("--check-config");
    if std::env::args().skip(1).any(|a| a == check_config_flag) {
        std::process::exit(config::check_config(&path));
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info".into()),
        )
        .init();

    let mark_restored = std::env::args().skip(1).any(|a| a == "--mark-restored");
    // A config problem is never transient, so it must not become a launchd relaunch
    // loop: log one line and exit ZERO, which `KeepAlive = {SuccessfulExit: false}`
    // reads as "done, stop restarting me". Not for `--mark-restored`, which a person runs
    // by hand: there a 0 would read as "marked".
    let cfg = match config::Config::load(&path) {
        Ok(c) => c,
        Err(e) if mark_restored => {
            eprintln!("config error ({}): {e} — nothing was marked", path.display());
            std::process::exit(1);
        }
        Err(e) => {
            tracing::error!("config error ({}): {e} — not restarting", path.display());
            std::process::exit(0);
        }
    };
    let db_path = cfg.resolved_db_path();
    // `promptflow-sync --mark-restored`: the mandatory LAST step of any restore from a
    // backup, run with the agent stopped — give the restored database a restore
    // generation it never had and exit, so every device recognises a restored hub (see
    // `Hub::mark_restored`). A missing database is refused, never created.
    if mark_restored {
        match hub::Hub::mark_restored(&db_path) {
            Ok(g) => {
                println!("{}: restore generation is now {g}", db_path.display());
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("cannot mark {} restored: {e}", db_path.display());
                std::process::exit(1);
            }
        }
    }
    let hub = match hub::Hub::open(&db_path) {
        Ok(h) => h,
        Err(e) => {
            tracing::error!(
                "cannot open {} : {e} — not restarting",
                db_path.display()
            );
            std::process::exit(0);
        }
    };
    if !cfg.require_access {
        tracing::warn!(
            "require_access = false — the bearer token is the ONLY credential. \
             Correct for a local run; never for the tunnelled deployment."
        );
    }
    if cfg.require_access && cfg.access_team_domain.is_empty() {
        tracing::warn!(
            "access_team_domain is unset — the `iss` claim is NOT pinned. The first \
             authenticated request will log the value to put here."
        );
    }

    // The status listener's addresses. Anything refused is one warning and one dropped
    // listener — never an exit: a typo here must not become a silent sync outage.
    let status_plan = cfg.status_plan();
    for w in &status_plan.warnings {
        tracing::warn!("{w}");
    }
    let metrics = Arc::new(metrics::Metrics::new(promptflow_core::model::now_ms()));
    // Live updates (Phase 14): the holds' commit watch starts at the log's end, read through
    // the hub's own connection before the hub moves into its mutex. A failed read only means
    // the first push wakes a hold that then checks the database itself — never a reason to stop.
    let latest = hub.with_conn(live::latest_seq).unwrap_or_else(|e| {
        tracing::warn!("cannot read the oplog's end for live updates ({e}); starting from 0");
        0
    });
    let live = Arc::new(live::Live::new(latest, metrics.clone()));

    let port = cfg.port;
    let state = api::AppState {
        hub: Arc::new(Mutex::new(hub)),
        config: Arc::new(cfg),
        logged_iss: Arc::new(AtomicBool::new(false)),
        metrics: metrics.clone(),
        live: live.clone(),
    };
    let status_state = status::StatusState {
        db_path: db_path.clone(),
        metrics,
    };

    let runtime = match tokio::runtime::Runtime::new() {
        Ok(r) => r,
        Err(e) => {
            tracing::error!("cannot start the async runtime: {e}");
            std::process::exit(1); // genuinely transient — let launchd retry
        }
    };
    runtime.block_on(async move {
        // Loopback ONLY. The tunnel connector is the sole thing that may reach this
        // port, and the mini is shared production hardware running SPARC.
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        let listener = match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(e) => {
                tracing::error!("cannot bind {addr}: {e}");
                std::process::exit(1); // the port may free up — let launchd retry
            }
        };
        tracing::info!("promptflow-sync listening on {addr} (db {})", db_path.display());
        // Only now, with sync serving: one task per status address, never awaited. A
        // status address that does not exist yet (Tailscale still coming up) is retried
        // by its own task while sync carries on.
        for status_addr in status_plan.addrs {
            tokio::spawn(status::serve_forever(status_addr, status_state.clone()));
        }
        if let Err(e) = axum::serve(listener, api::router(state))
            .with_graceful_shutdown(shutdown_signal(live))
            .await
        {
            tracing::error!("server stopped: {e}");
            std::process::exit(1);
        }
    });
}

/// SIGINT (a local run's Ctrl-C) ends every live hold at once with a 503, so axum's graceful
/// drain — which has no timeout — never waits up to 50 s for one, and refuses every later wait
/// (one already being read on a keep-alive connection included). SIGTERM stays unhandled, so
/// launchd's stop and `kickstart -k` end the process at once, as before: a graceful SIGTERM
/// would hold every restart for a hold, and `deploy/rollback-hub.sh` would time out on it.
async fn shutdown_signal(live: Arc<live::Live>) {
    let _ = tokio::signal::ctrl_c().await;
    live.close();
    tracing::info!("shutting down");
}
