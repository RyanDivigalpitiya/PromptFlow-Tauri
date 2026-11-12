//! The four endpoints, plus the auth layer in front of all of them.
//!
//! Every response — success or failure — carries `protocolVersion`, so a client can
//! tell "the hub said no" from "something else answered on this hostname".

use crate::auth::{self, AuthError, ACCESS_JWT_HEADER};
use crate::config::Config;
use crate::hub::{Hub, HubError};
use crate::metrics::Metrics;
use axum::extract::{Query, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use promptflow_core::wire::{
    DeviceReport, ErrorResponse, PushRequest, CONFIRM_MASS_DELETE_HEADER, PROTOCOL_VERSION,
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
    let mut hub = state.hub.lock().await;
    let r = hub.changes_for(q.since, &q.device, &report);
    data_answer(&state, r)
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
    data_answer(&state, r)
}

async fn health(State(state): State<AppState>) -> Response {
    let hub = state.hub.lock().await;
    match hub.health() {
        Ok(r) => Json(r).into_response(),
        Err(e) => hub_error(e),
    }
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
}
