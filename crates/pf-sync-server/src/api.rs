//! The five endpoints, plus the auth layer in front of all of them.
//!
//! Every response — success or failure — carries `protocolVersion`, so a client can
//! tell "the hub said no" from "something else answered on this hostname".
//!
//! `/v1/wait` (Phase 14, `live.rs`) is the live-update doorbell: held until something lands
//! past the caller's cursor, never carrying rows. Its capability, `liveWait`, rides every
//! changes page and every health answer, so a client of a hub that predates it never asks.

use crate::auth::{self, AuthError, ACCESS_JWT_HEADER};
use crate::config::Config;
use crate::hub::{Hub, HubError};
use crate::live::{self, Live, WAIT_MAX_SECS};
use crate::metrics::{Metrics, Req};
use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use promptflow_core::model::now_ms;
use promptflow_core::wire::{
    ChangesResponse, DeviceReport, ErrorResponse, HealthResponse, PushRequest, WaitResponse,
    CONFIRM_MASS_DELETE_HEADER, PROTOCOL_VERSION, SERVER_DEVICE_ID,
};
use serde::Deserialize;
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Clone)]
pub struct AppState {
    pub hub: Arc<Mutex<Hub>>,
    pub config: Arc<Config>,
    /// Set once the hub has logged the `iss` it actually receives, so the first-deploy
    /// discovery line appears once rather than on every request.
    pub logged_iss: Arc<std::sync::atomic::AtomicBool>,
    /// What the status surface reports as `requests`, and the last database error its
    /// `/health` names — shared with the status listener, which holds nothing else of this.
    pub metrics: Arc<Metrics>,
    /// Live updates (Phase 14): the commit and closing watches the holds of `/v1/wait` listen
    /// to. Its counters live in `metrics`.
    pub live: Arc<Live>,
}

/// The largest push body the hub will read. axum's default is 2 MB, which a batch of
/// long prompts or a few 256 KB templates passes without anything being wrong; this is
/// well under Cloudflare's 100 MB request cap. Over it the hub answers 413 — the real
/// status, not "malformed push" — and the client halves its batch.
pub const MAX_PUSH_BYTES: usize = 32 * 1024 * 1024;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/v1/snapshot", get(snapshot))
        .route("/v1/changes", get(changes))
        .route(
            "/v1/push",
            post(push).layer(axum::extract::DefaultBodyLimit::max(MAX_PUSH_BYTES)),
        )
        .route("/v1/health", get(health))
        .route("/v1/wait", get(wait))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            authenticate,
        ))
        // OUTERMOST, so what the auth layer refuses (401/403) and what the body limit
        // rejects (413) is counted too.
        .layer(axum::middleware::from_fn_with_state(
            state.metrics.clone(),
            crate::metrics::measure,
        ))
        .with_state(state)
}

// MARK: - Auth middleware

async fn authenticate(
    State(state): State<AppState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if let Err(e) = check(&state, req.headers()) {
        return match e {
            AuthError::Unauthorized(m) => error(StatusCode::UNAUTHORIZED, m),
            AuthError::Forbidden(m) => {
                tracing::warn!("access denied: {m}");
                // Deliberately vague to the caller, specific in the log: a probe must
                // not learn WHICH of the two gates it failed.
                error(StatusCode::FORBIDDEN, "forbidden")
            }
        };
    }
    next.run(req).await
}

fn check(state: &AppState, headers: &HeaderMap) -> Result<(), AuthError> {
    let cfg = &state.config;

    if cfg.require_access {
        let token = headers
            .get(ACCESS_JWT_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or(AuthError::Unauthorized("missing Access assertion"))?;
        let claims = auth::verify_access_jwt(
            token,
            &cfg.access_certs_url,
            &cfg.access_aud,
            &cfg.access_client_id,
            &cfg.access_team_domain,
        )?;
        if cfg.access_team_domain.is_empty()
            && !state
                .logged_iss
                .swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            // The FIRST-DEPLOY discovery step: the team domain was auto-provisioned by
            // Cloudflare's merged dashboard and never written down. Signature, `aud` and
            // `common_name` are already enforced above; this is the one claim still
            // unpinned. Copy the value into `access_team_domain` and restart.
            tracing::warn!(
                iss = %claims.iss,
                "Access `iss` is NOT pinned — set access_team_domain to this value and restart"
            );
        }
    }

    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(AuthError::Unauthorized("missing bearer token"))?;
    if !auth::secret_eq(bearer, &cfg.bearer_token) {
        // A bodyless 401: nothing to distinguish a wrong token from a missing one.
        return Err(AuthError::Unauthorized("bad bearer token"));
    }
    Ok(())
}

// MARK: - Endpoints
//
// The device report (`DeviceReport`: label, model, appVersion, fieldSet, queued, replaces)
// rides as query parameters on the three data routes and is read from the RAW query —
// never through a typed `Query`, whose rejection would answer a pull or a push 400 for a
// malformed `fieldSet`. A sync request is never refused for what a device said about
// itself.
//
// Each handler counts its request under the device id the route already names
// (`Metrics::note_request`, `/stats` `devices[].req_*`, Phase 14): a changes page's and a
// snapshot's `device`, a push body's `deviceId`, a wait's `device`. In memory only — no
// route writes anything new to the database for it.

/// The device report in a raw query string (absent = an empty report).
fn report_of(raw: &Option<String>) -> DeviceReport {
    raw.as_deref().map(DeviceReport::from_query).unwrap_or_default()
}

/// One plain parameter from a raw query (the last one, as `DeviceReport` reads them).
fn param(raw: &Option<String>, key: &str) -> Option<String> {
    let raw = raw.as_deref()?;
    form_urlencoded::parse(raw.as_bytes())
        .filter(|(k, _)| k == key)
        .last()
        .map(|(_, v)| v.into_owned())
}

/// `?device=` names the device, so a JOINING device — whose first request is this
/// snapshot — shows on the status surface before it ever pushes.
async fn snapshot(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let device = param(&raw, "device");
    if let Some(d) = &device {
        state.metrics.note_request(d, Req::Pull);
    }
    let report = report_of(&raw);
    let mut hub = state.hub.lock().await;
    let r = hub.snapshot_for(device.as_deref(), &report);
    data_answer(&state, r)
}

/// UNCHANGED since v1, and it must stay without `deny_unknown_fields`: an older hub reads
/// a newer client's report parameters through exactly this struct, and ignores them
/// (pinned by `old_changes_query_ignores_report_params`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesQuery {
    #[serde(default)]
    pub since: i64,
    pub device: String,
}

async fn changes(
    State(state): State<AppState>,
    Query(q): Query<ChangesQuery>,
    RawQuery(raw): RawQuery,
) -> Response {
    let report = report_of(&raw);
    state.metrics.note_request(&q.device, Req::Pull);
    let mut hub = state.hub.lock().await;
    // The delivery figure (§4.3.2) is read BESIDE the pull, in the same mutex hold, never
    // inside it: `changes_for` — the one transaction every client takes, old apps included —
    // is called exactly as before. Its previous pull first (no row, a NULL and an error read
    // `None`); then, for a page that answered and a device that was online, the batches the
    // page handed it. Any failure only skips the figure.
    let prev = hub.with_conn(|c| live::prev_pull_at(c, &q.device));
    let r = hub.changes_for(q.since, &q.device, &report);
    let batches = match (&r, prev) {
        (Ok(page), Some(prev)) if live::online(prev, now_ms()) => hub
            .with_conn(|c| live::delivered(c, q.since, page.latest_seq, &q.device, prev))
            .unwrap_or_else(|e| {
                tracing::debug!("the delivery figure skips a page: {e}");
                Vec::new()
            }),
        _ => Vec::new(),
    };
    drop(hub);
    live::observe_delivery(&state.metrics, &q.device, &batches, now_ms());
    // The capability (D14.2), on EVERY successful page, asked or not: no existing request
    // changes by one byte, and a deploy or a rollback reaches every client within one poll.
    data_answer(&state, r.map(|page| ChangesResponse { live_wait: Some(WAIT_MAX_SECS), ..page }))
}

async fn push(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
    body: Result<Json<PushRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Json(req) = match body {
        Ok(b) => b,
        // The rejection's OWN status: 413 for a body over the limit, 415 for a missing
        // content type, 400/422 for JSON that does not parse or fit. Mapping them all to
        // 400 hid the one a client can act on — a 413 means "send less", and only a
        // client that can see it can halve its batch.
        Err(e) => {
            let status = e.status();
            let message = if status == StatusCode::PAYLOAD_TOO_LARGE {
                format!("push body exceeds the hub's {MAX_PUSH_BYTES}-byte limit")
            } else {
                format!("malformed push: {}", e.body_text())
            };
            return error(status, &message);
        }
    };
    state.metrics.note_request(&req.device_id, Req::Push);
    if req.protocol_version != PROTOCOL_VERSION {
        return error(
            StatusCode::BAD_REQUEST,
            &format!(
                "protocol version {} is not {PROTOCOL_VERSION}",
                req.protocol_version
            ),
        );
    }
    // Clients NEVER set this on their own — it is an explicit "confirm mass delete"
    // action in each app's sync-error UI, sent once for the same pending batch.
    let confirm = headers
        .get(CONFIRM_MASS_DELETE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let report = report_of(&raw);
    let mut hub = state.hub.lock().await;
    let r = hub.push_for(&req, confirm, &report);
    drop(hub);
    // THE publish point (D14.4): `push_for` has committed and the mutex is released, so a
    // woken hold's check under the mutex sees the rows — the wake never precedes visibility.
    // Only a seq that GREW wakes anyone (`Live::publish`).
    if let Ok(resp) = &r {
        state.live.publish(resp.latest_seq);
    }
    data_answer(&state, r)
}

async fn health(State(state): State<AppState>) -> Response {
    let hub = state.hub.lock().await;
    match hub.health() {
        Ok(r) => Json(HealthResponse { live_wait: Some(WAIT_MAX_SECS), ..r }).into_response(),
        Err(e) => hub_error(e),
    }
}

/// `GET /v1/wait`'s query. A NEW route has no old clients, so a malformed query is a plain
/// 400 — but it WILL have newer ones, so there is no `deny_unknown_fields`: an unknown
/// parameter is ignored (pinned by `a_wait_query_ignores_unknown_params`).
#[derive(Debug, Deserialize)]
pub struct WaitQuery {
    /// The client's cursor (its last pull's `latestSeq`).
    #[serde(default)]
    pub since: i64,
    /// Required; `""` and `"server"` are refused 400.
    pub device: String,
    /// Seconds; clamped to 1..=`WAIT_MAX_SECS`; absent = `WAIT_MAX_SECS`.
    pub wait: Option<u32>,
}

/// The live-update doorbell (Phase 14, `live.rs`). Its errors are answered as `/v1/health`
/// answers its own — through `hub_error` alone, NEVER `data_answer` — so a wait neither
/// records nor clears `/health`'s database phrase: a READ succeeds on a full disk while every
/// pull and push fails, and a wait answered every ≤ 50 s per device would otherwise flip
/// FLEET's card between `database: error` and ONLINE while no device can sync. Every answer
/// is `Cache-Control: no-store` (a belt: nothing on the way should keep a doorbell).
async fn wait(State(state): State<AppState>, q: Result<Query<WaitQuery>, QueryRejection>) -> Response {
    let mut answer = match q {
        Err(e) => error(StatusCode::BAD_REQUEST, &format!("malformed wait: {}", e.body_text())),
        Ok(Query(q)) if q.device.is_empty() => error(StatusCode::BAD_REQUEST, "device is required"),
        Ok(Query(q)) if q.device == SERVER_DEVICE_ID => error(
            StatusCode::BAD_REQUEST,
            &format!("`{SERVER_DEVICE_ID}` is a reserved device id"),
        ),
        Ok(Query(q)) => {
            state.metrics.note_request(&q.device, Req::Wait);
            match live::hold(&state.live, &state.hub, q.since, &q.device, q.wait).await {
                live::Held::Answer { changed, latest_seq } => Json(WaitResponse {
                    protocol_version: PROTOCOL_VERSION,
                    changed,
                    latest_seq,
                })
                .into_response(),
                live::Held::Refused => error(StatusCode::SERVICE_UNAVAILABLE, "too many live waits"),
                live::Held::Closing => error(StatusCode::SERVICE_UNAVAILABLE, "the hub is restarting"),
                live::Held::Failed(e) => hub_error(HubError::Sqlite(e)),
            }
        }
    };
    answer
        .headers_mut()
        .insert(axum::http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    answer
}

// MARK: - Errors

/// A data route's answer (changes, snapshot, push). A database failure is remembered for
/// the status surface's `/health` as a FIXED phrase — the SQLite error code's name, never
/// its message (which can carry a path) — and any data route that SUCCEEDS clears it: a
/// disk that filled and was freed must not leave the hub reading DEGRADED until someone
/// happens to push.
fn data_answer<T: serde::Serialize>(state: &AppState, r: Result<T, HubError>) -> Response {
    match r {
        Ok(body) => {
            state.metrics.clear_db_error();
            Json(body).into_response()
        }
        Err(e) => {
            if let Some(phrase) = db_error_phrase(&e) {
                state.metrics.record_db_error(phrase);
            }
            hub_error(e)
        }
    }
}

/// The phrase `/health` shows for a database failure, or `None` for an answer that is not
/// one (a 410, a 428, a bad request).
pub fn db_error_phrase(e: &HubError) -> Option<String> {
    match e {
        HubError::Sqlite(rusqlite::Error::SqliteFailure(f, _)) => {
            Some(format!("last write failed: {:?}", f.code))
        }
        HubError::Sqlite(_) => Some("last write failed: Unknown".into()),
        HubError::Json(_) => Some("a stored record does not decode".into()),
        _ => None,
    }
}

fn error(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(ErrorResponse {
            protocol_version: PROTOCOL_VERSION,
            error: message.to_string(),
            deletes: None,
            threshold: None,
            kills: None,
        }),
    )
        .into_response()
}

fn hub_error(e: HubError) -> Response {
    match e {
        // The client re-bootstraps from /v1/snapshot and merges it through its normal
        // apply path.
        HubError::Gone => error(StatusCode::GONE, "cursor predates the retained oplog"),
        HubError::MassDelete { deletes, threshold, kills } => (
            StatusCode::PRECONDITION_REQUIRED,
            Json(ErrorResponse {
                protocol_version: PROTOCOL_VERSION,
                error: "this push deletes an unusual number of nodes".into(),
                deletes: Some(deletes),
                threshold: Some(threshold),
                kills: Some(kills),
            }),
        )
            .into_response(),
        HubError::BadRequest(m) => error(StatusCode::BAD_REQUEST, &m),
        other => {
            tracing::error!("hub error: {other}");
            error(StatusCode::INTERNAL_SERVER_ERROR, "internal error")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_database_failure_is_named_by_its_code_never_its_message() {
        let e = HubError::Sqlite(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL),
            Some("database or disk is full: /Users/someone/secret/path".into()),
        ));
        assert_eq!(db_error_phrase(&e).unwrap(), "last write failed: DiskFull");
        let e = HubError::Json(serde_json::from_str::<u8>("x").unwrap_err());
        assert_eq!(db_error_phrase(&e).unwrap(), "a stored record does not decode");
        assert_eq!(db_error_phrase(&HubError::Gone), None);
        assert_eq!(db_error_phrase(&HubError::MassDelete { deletes: 1, threshold: 0, kills: 1 }), None);
    }

    /// The never-deny rule an OLDER hub depends on: a newer client's report parameters —
    /// garbage included — deserialize into the unchanged `ChangesQuery` and are ignored.
    /// A `deny_unknown_fields` here (or a typed report field) would 400 every pull from a
    /// client one release ahead of the hub.
    #[test]
    fn old_changes_query_ignores_report_params() {
        let uri: axum::http::Uri = "/v1/changes?since=4&device=mac&label=Ryan%27s+Mac\
            &model=Mac17%2C6&appVersion=0.2.0&fieldSet=abc&queued=-3&replaces=old&colour=blue"
            .parse()
            .unwrap();
        let Query(q) = Query::<ChangesQuery>::try_from_uri(&uri).expect("ignored, never refused");
        assert_eq!((q.since, q.device.as_str()), (4, "mac"));
    }

    /// The same rule for the wait, which will have NEWER clients: a parameter it does not
    /// know is ignored, never a 400.
    #[test]
    fn a_wait_query_ignores_unknown_params() {
        let uri: axum::http::Uri = "/v1/wait?since=12&device=ipad&wait=50&label=iPad&jitter=3&colour=blue"
            .parse()
            .unwrap();
        let Query(q) = Query::<WaitQuery>::try_from_uri(&uri).expect("ignored, never refused");
        assert_eq!((q.since, q.device.as_str(), q.wait), (12, "ipad", Some(50)));
        let uri: axum::http::Uri = "/v1/wait?device=mac".parse().unwrap();
        let Query(q) = Query::<WaitQuery>::try_from_uri(&uri).unwrap();
        assert_eq!((q.since, q.wait), (0, None), "since defaults to 0, wait to the hub's own");
        for bad in ["/v1/wait?since=1", "/v1/wait?device=mac&since=x", "/v1/wait?device=mac&wait=-1"] {
            let uri: axum::http::Uri = bad.parse().unwrap();
            assert!(Query::<WaitQuery>::try_from_uri(&uri).is_err(), "{bad} is malformed");
        }
    }
}
