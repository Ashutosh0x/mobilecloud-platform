//! The deployment listener's credential check.
//!
//! The deployment listener serves a project's static artifacts to the public
//! internet. It used to resolve the project from the request's `Host` header
//! and serve it, with no credential at all — so anything that could reach the
//! listener could fetch *any* project hosted on that engine by naming its
//! host.
//!
//! The rule now:
//!
//!   * A project with its own token (`MOBILECLOUD_PROJECT_TOKENS`) must
//!     present that token.
//!   * An engine that hosts more than one project is a shared host, so every
//!     request must present a credential: the project's own token or the
//!     operator token.
//!   * A single-project engine is public only when
//!     `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. Otherwise it requires the operator
//!     token, and only for the host it was configured with.
//!
//! The comparison is constant time, and the credential is never echoed back.

use crate::{token_matches, AppState};
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use std::sync::Arc;

/// The bearer tokens configured for individual projects.
///
/// `MOBILECLOUD_PROJECT_TOKENS="console=secret,api=other"`. A project without
/// an entry has no token of its own.
pub fn project_tokens() -> Vec<(String, String)> {
    let raw = std::env::var("MOBILECLOUD_PROJECT_TOKENS").unwrap_or_default();
    raw.split(',')
        .filter_map(|entry| {
            let entry = entry.trim();
            let (name, token) = entry.split_once('=')?;
            let name = name.trim();
            let token = token.trim();
            if name.is_empty() || token.is_empty() {
                return None;
            }
            Some((name.to_string(), token.to_string()))
        })
        .collect()
}

/// The project the request names, resolved from the `Host` header (ignoring any `:port`).
fn project_for_host(state: &AppState, host: Option<&str>) -> Option<String> {
    let authority = host?.trim().parse::<axum::http::uri::Authority>().ok()?;
    let host = authority.host().to_ascii_lowercase();
    state.projects.iter().find_map(|(name, config)| {
        config
            .host
            .as_deref()
            .filter(|configured| configured.eq_ignore_ascii_case(&host))
            .map(|_| name.clone())
    })
}

/// The bearer credential the request carries, if any.
fn bearer(headers: &axum::http::HeaderMap) -> Option<&[u8]> {
    headers
        .get(header::AUTHORIZATION)?
        .as_bytes()
        .strip_prefix(b"Bearer ")
}

/// The authentication gate for the deployment listener.
pub async fn deployment_auth(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let (parts, body) = request.into_parts();
    let headers = &parts.headers;
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let Some(project) = project_for_host(&state, host) else {
        // An unknown host is not a project; the handler refuses it too, but
        // refusing here keeps the credential decision simple.
        return (StatusCode::NOT_FOUND, "unknown deployment host").into_response();
    };

    // 1. Run head-only shield inspection first (blocklist, per-IP rate limit, path/header WAF)
    // without allocating any body buffer.
    let peer = parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0);
    match mobilecloud_shield::middleware::evaluate(&parts, peer, crate::shield_state(), None) {
        crate::ShieldVerdict::Allow => {}
        crate::ShieldVerdict::Blocked { reason } => {
            tracing::warn!(%reason, "shield: blocked by the blocklist");
            return (StatusCode::FORBIDDEN, "blocked").into_response();
        }
        crate::ShieldVerdict::RateLimited { retry_after_secs } => {
            tracing::warn!(retry_after_secs, "shield: rate limit exceeded");
            let mut response = (StatusCode::TOO_MANY_REQUESTS, "too many requests").into_response();
            if let Ok(value) = axum::http::HeaderValue::from_str(&retry_after_secs.to_string()) {
                response
                    .headers_mut()
                    .insert(axum::http::header::RETRY_AFTER, value);
            }
            return response;
        }
        crate::ShieldVerdict::WafBlocked {
            rule_id,
            description,
        } => {
            tracing::warn!(%rule_id, %description, "shield: blocked by the WAF");
            return (
                StatusCode::FORBIDDEN,
                "blocked by the web application firewall",
            )
                .into_response();
        }
    }

    // 2. Authenticate BEFORE reading the request body so unauthenticated callers
    // cannot force 1 MiB body allocations.
    let tokens = project_tokens();
    let project_token = tokens
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(&project))
        .map(|(_, token)| token.as_bytes());
    let shared_host = state.projects.len() > 1;

    let credential = bearer(&parts.headers);
    // A single-project engine is public only when the operator opts in.
    // The default is a credential, including the one-project case.
    let public_single = !shared_host
        && std::env::var("MOBILECLOUD_DEPLOYMENT_PUBLIC")
            .ok()
            .is_some_and(|value| value == "1" || value.eq_ignore_ascii_case("true"));
    let authorised = match project_token {
        Some(expected) => credential.is_some_and(|value| token_matches(expected, value)),
        None if public_single => true,
        None => credential.is_some_and(|value| token_matches(&state.operator_token, value)),
    };

    if !authorised {
        return (
            StatusCode::UNAUTHORIZED,
            "a deployment credential is required for this project",
        )
            .into_response();
    }

    // 3. Only now buffer the bounded body and run WAF body inspection.
    let body_bytes = match axum::body::to_bytes(body, crate::DEPLOYMENT_BODY_LIMIT).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return (StatusCode::PAYLOAD_TOO_LARGE, "request body is too large").into_response();
        }
    };
    match mobilecloud_shield::middleware::evaluate_body(
        &parts,
        &body_bytes,
        crate::shield_state(),
    ) {
        crate::ShieldVerdict::Allow => {}
        crate::ShieldVerdict::WafBlocked {
            rule_id,
            description,
        } => {
            tracing::warn!(%rule_id, %description, "shield: blocked by the WAF (body)");
            return (
                StatusCode::FORBIDDEN,
                "blocked by the web application firewall",
            )
                .into_response();
        }
        crate::ShieldVerdict::Blocked { reason } => {
            tracing::warn!(%reason, "shield: blocked by the blocklist");
            return (StatusCode::FORBIDDEN, "blocked").into_response();
        }
        crate::ShieldVerdict::RateLimited { retry_after_secs } => {
            tracing::warn!(retry_after_secs, "shield: rate limit exceeded");
            let mut response = (StatusCode::TOO_MANY_REQUESTS, "too many requests").into_response();
            if let Ok(value) = axum::http::HeaderValue::from_str(&retry_after_secs.to_string()) {
                response
                    .headers_mut()
                    .insert(axum::http::header::RETRY_AFTER, value);
            }
            return response;
        }
    }

    let mut response = next
        .run(Request::from_parts(
            parts,
            axum::body::Body::from(body_bytes),
        ))
        .await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}
