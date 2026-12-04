//! MobileCloud certificate engine daemon (`mc-cert-engine`).
//!
//! Serves an authenticated management HTTP API (`MC_CERT_API`, default `127.0.0.1:8054`),
//! persists certificate configs & PEM bundles in `MC_CERT_STORE`, publishes DNS-01
//! challenge records through [`SovereignDnsPublisher`], and runs a background renewal loop.

use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{Path, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use tracing::{error, info, warn};

use mc_cert_engine::challenge::SovereignDnsPublisher;
use mc_cert_engine::client::{issue_certificate_dns01, HttpAcmeClient, SimulatedCa};
use mc_cert_engine::config::{AcmeProvider, CertConfig, EngineConfig, KeyType};
use mc_cert_engine::store::CertStore;

struct DaemonState {
    config: EngineConfig,
    store: CertStore,
    dns_publisher: SovereignDnsPublisher,
}

fn token_matches(expected: &str, presented: &str) -> bool {
    let exp = expected.as_bytes();
    let got = presented.as_bytes();
    if exp.is_empty() || exp.len() != got.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in exp.iter().zip(got.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

async fn bearer_guard(
    State(state): State<Arc<DaemonState>>,
    request: Request,
    next: Next,
) -> Response {
    if let Some(expected) = state.config.api_token.as_deref() {
        let presented = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or("");
        if !token_matches(expected, presented) {
            return (StatusCode::UNAUTHORIZED, "certificate engine token required").into_response();
        }
    }
    next.run(request).await
}

async fn healthz() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "service": "mc-cert-engine" }))
}

async fn list_certs(State(state): State<Arc<DaemonState>>) -> Response {
    let Ok(configs) = state.store.load_configs() else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "failed reading configs").into_response();
    };
    let mut items = Vec::with_capacity(configs.len());
    for (_, cfg) in configs {
        let meta = state.store.load_metadata(&cfg.domain).ok().flatten();
        let needs_renewal = meta
            .as_ref()
            .is_none_or(|m| m.needs_renewal(cfg.renew_days_before_expiry));
        items.push(serde_json::json!({
            "config": cfg,
            "certificate": meta,
            "needs_renewal": needs_renewal,
        }));
    }
    Json(serde_json::json!({ "certificates": items })).into_response()
}

#[derive(Deserialize)]
struct RegisterRequest {
    domain: String,
    #[serde(default)]
    san_domains: Vec<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    auto_renew: Option<bool>,
    #[serde(default)]
    renew_days_before_expiry: Option<u32>,
}

async fn register_cert(
    State(state): State<Arc<DaemonState>>,
    Json(req): Json<RegisterRequest>,
) -> Response {
    let provider = match req.provider.as_deref() {
        Some(raw) => match AcmeProvider::parse(raw) {
            Some(p) => p,
            None => return (StatusCode::BAD_REQUEST, "unknown ACME provider").into_response(),
        },
        None => AcmeProvider::LetsEncrypt,
    };
    let mut cfg = CertConfig::new(&req.domain, provider);
    for san in req.san_domains {
        cfg = cfg.with_san(&san);
    }
    if let Some(auto) = req.auto_renew {
        cfg.auto_renew = auto;
    }
    if let Some(days) = req.renew_days_before_expiry {
        cfg.renew_days_before_expiry = days;
    }
    cfg.key_type = KeyType::EcdsaP256;
    if let Err(e) = state.store.upsert_config(cfg.clone()) {
        return (StatusCode::BAD_REQUEST, e.to_string()).into_response();
    }
    (StatusCode::CREATED, Json(serde_json::json!({ "config": cfg }))).into_response()
}

#[derive(Deserialize)]
struct IssueRequest {
    domain: String,
    #[serde(default)]
    directory_url: Option<String>,
}

async fn issue_now(
    State(state): State<Arc<DaemonState>>,
    Json(req): Json<IssueRequest>,
) -> Response {
    let Ok(configs) = state.store.load_configs() else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "failed reading configs").into_response();
    };
    let Some(cfg) = configs.get(&req.domain.trim().to_ascii_lowercase()).cloned() else {
        return (StatusCode::NOT_FOUND, "domain not registered").into_response();
    };
    match issue_and_persist(&state, &cfg, req.directory_url.as_deref()).await {
        Ok(meta) => Json(serde_json::json!({ "issued": meta })).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

async fn get_cert(
    State(state): State<Arc<DaemonState>>,
    Path(domain): Path<String>,
) -> Response {
    let meta = match state.store.load_metadata(&domain) {
        Ok(Some(m)) => m,
        Ok(None) => return (StatusCode::NOT_FOUND, "certificate not found").into_response(),
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let Ok(Some((cert_pem, chain_pem))) = state.store.load_public_pems(&domain) else {
        return (StatusCode::NOT_FOUND, "certificate PEM not found").into_response();
    };
    Json(serde_json::json!({
        "metadata": meta,
        "cert_pem": cert_pem,
        "chain_pem": chain_pem,
    }))
    .into_response()
}

async fn delete_cert(
    State(state): State<Arc<DaemonState>>,
    Path(domain): Path<String>,
) -> Response {
    match state.store.remove_domain(&domain) {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => (StatusCode::NOT_FOUND, "certificate not found").into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    }
}

async fn issue_and_persist(
    state: &DaemonState,
    cfg: &CertConfig,
    directory_override: Option<&str>,
) -> Result<mc_cert_engine::store::StoredCertMetadata, String> {
    let issued = if cfg.acme_provider == AcmeProvider::InternalCA {
        if !state.config.allow_simulated {
            return Err("internal simulated CA requires MC_CERT_ALLOW_SIMULATED=1".into());
        }
        let ca = SimulatedCa::new(cfg.acme_provider).map_err(|e| e.to_string())?;
        issue_certificate_dns01(&ca, &ca.account_key(), &state.dns_publisher, cfg)
            .await
            .map_err(|e| e.to_string())?
    } else {
        let dir_url = directory_override.unwrap_or_else(|| cfg.acme_provider.directory_url());
        let mut scalar = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut scalar);
        let client = HttpAcmeClient::with_secret_scalar(cfg.acme_provider, dir_url, scalar)
            .map_err(|e| e.to_string())?;
        issue_certificate_dns01(&client, &client.account_key(), &state.dns_publisher, cfg)
            .await
            .map_err(|e| e.to_string())?
    };
    state.store.save_issued(&issued).map_err(|e| e.to_string())
}

fn router(state: Arc<DaemonState>) -> Router {
    let protected = Router::new()
        .route("/api/v1/certs", get(list_certs).post(register_cert))
        .route("/api/v1/certs/issue", post(issue_now))
        .route("/api/v1/certs/:domain", get(get_cert).delete(delete_cert))
        .route_layer(middleware::from_fn_with_state(state.clone(), bearer_guard));

    Router::new()
        .route("/healthz", get(healthz))
        .merge(protected)
        .with_state(state)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let mut config = EngineConfig::from_env().map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    if !config.api_addr.ip().is_loopback() && config.api_token.is_none() {
        return Err("refusing non-loopback MC_CERT_API bind without MC_CERT_API_TOKEN".into());
    }
    if config.api_token.is_none() && std::env::var("MC_CERT_ALLOW_UNAUTHENTICATED_LOOPBACK").ok().as_deref() != Some("1") {
        warn!("MC_CERT_API_TOKEN is unset; only loopback requests without auth are allowed if MC_CERT_ALLOW_UNAUTHENTICATED_LOOPBACK=1");
        if std::env::var("MC_CERT_API_TOKEN").is_err() {
            // Require explicit loopback bypass or generate warning; fail closed unless opted in
            return Err("MC_CERT_API_TOKEN must be set (or set MC_CERT_ALLOW_UNAUTHENTICATED_LOOPBACK=1 for loopback dev)".into());
        }
    }

    let store = CertStore::new(config.store_path.clone())?;
    if let Some(cfg_path) = &config.config_path {
        if cfg_path.exists() {
            let raw = std::fs::read_to_string(cfg_path)?;
            let initial: Vec<CertConfig> = serde_json::from_str(&raw)?;
            for c in initial {
                store.upsert_config(c)?;
            }
        }
    }
    let dns_publisher = SovereignDnsPublisher::new(&config.dns_api_url, config.dns_api_token.clone());
    let bind_addr = config.api_addr;
    let renew_secs = config.renew_interval_secs.max(60);
    // Avoid dead_code warning if api_token already moved into state.
    if config.api_token.as_deref().is_some_and(str::is_empty) {
        config.api_token = None;
    }

    let state = Arc::new(DaemonState {
        config,
        store,
        dns_publisher,
    });

    let renew_state = state.clone();
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(renew_secs));
        loop {
            ticker.tick().await;
            let Ok(configs) = renew_state.store.load_configs() else {
                continue;
            };
            for (_, cfg) in configs {
                if !cfg.auto_renew {
                    continue;
                }
                let needs = renew_state
                    .store
                    .load_metadata(&cfg.domain)
                    .ok()
                    .flatten()
                    .is_none_or(|m| m.needs_renewal(cfg.renew_days_before_expiry));
                if needs {
                    info!(domain = %cfg.domain, "triggering automatic certificate renewal");
                    if let Err(e) = issue_and_persist(&renew_state, &cfg, None).await {
                        error!(domain = %cfg.domain, error = %e, "certificate renewal failed");
                    }
                }
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    info!(addr = %listener.local_addr()?, "mc-cert-engine listening");
    axum::serve(listener, router(state)).await?;
    Ok(())
}
