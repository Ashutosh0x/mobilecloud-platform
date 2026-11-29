//! Tunnel relay — runs on a VPS, bridges public HTTP to phone-side services.
//!
//! The relay has two listeners:
//!
//! - **Tunnel listener** (`listen_tunnel`): Accepts WebSocket connections from
//!   tunnel clients, verifies Ed25519 handshakes, and registers services in an
//!   in-memory service registry.
//!
//! - **Public listener** (`listen_public`): Accepts HTTP requests from the
//!   internet, extracts the target service from the `Host` header, looks up the
//!   corresponding yamux `Control`, opens a substream, writes a service-name
//!   header, and proxies the request/response bidirectionally.

use crate::mux::WebSocketAdapter;
use crate::protocol::{
    valid_service_name, AuthToken, ControlMessage, ServiceMapping, TunnelHandshake,
    HANDSHAKE_PROTOCOL,
};

use anyhow::{Context as _, Result};
use bytes::Bytes;
use dashmap::DashMap;
use ed25519_dalek::VerifyingKey;
use futures_util::{AsyncReadExt, AsyncWriteExt, SinkExt, StreamExt};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tracing::{error, info, warn};
use yamux::Control;

/// Maximum allowed clock skew for handshake timestamps (5 minutes).
const HANDSHAKE_MAX_AGE_SECS: u64 = 300;

/// The largest request body the public listener will buffer.
const MAX_REQUEST_BODY_BYTES: usize = 8 * 1024 * 1024;
/// The largest response body the public listener will buffer.
const MAX_RESPONSE_BODY_BYTES: usize = 16 * 1024 * 1024;

/// The default number of public requests the relay serves at the same time.
///
/// The public listener needs no credential, so the number of requests in
/// flight is the number of buffers an unauthenticated client can make the
/// relay hold. Without a ceiling, a few thousand connections each with a
/// multi-megabyte body exhausts the relay's memory.
const DEFAULT_MAX_CONCURRENT_REQUESTS: usize = 64;

/// The ceiling on public requests in flight.
fn max_concurrent_requests() -> usize {
    std::env::var("MOBILECLOUD_RELAY_MAX_CONCURRENT_REQUESTS")
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_MAX_CONCURRENT_REQUESTS)
}

/// The semaphore that bounds the public listener's concurrent requests.
fn request_slots() -> &'static Arc<tokio::sync::Semaphore> {
    use std::sync::OnceLock;
    static SLOTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    SLOTS.get_or_init(|| {
        let limit = max_concurrent_requests();
        info!(limit, "public listener request ceiling");
        Arc::new(tokio::sync::Semaphore::new(limit))
    })
}

// ───────────────────── replay cache ──────────────────────────────

/// In-memory cache of recently-seen handshake nonces, used to reject replays.
///
/// Each accepted nonce is stored with its arrival [`Instant`]. Entries older
/// than [`HANDSHAKE_MAX_AGE_SECS`] are evicted whenever the cache is accessed,
/// so the cache stays bounded by the handshake rate over that window.
#[derive(Debug, Default)]
pub struct ReplayCache {
    seen: Mutex<HashMap<String, Instant>>,
}

impl ReplayCache {
    /// Create an empty replay cache.
    pub fn new() -> Self {
        Self {
            seen: Mutex::new(HashMap::new()),
        }
    }

    /// Record an accepted `nonce`, rejecting it if it has already been seen.
    ///
    /// Evicts entries older than [`HANDSHAKE_MAX_AGE_SECS`] before checking.
    /// Returns `Ok(())` if the nonce was newly recorded, or an error if it is
    /// a replay of a previously accepted handshake.
    pub fn check_and_insert(&self, nonce: &str) -> anyhow::Result<()> {
        let mut seen = self.seen.lock().expect("replay cache mutex poisoned");
        let now = Instant::now();

        // Evict stale entries so the cache cannot grow unbounded.
        let max_age = Duration::from_secs(HANDSHAKE_MAX_AGE_SECS);
        seen.retain(|_, inserted| now.duration_since(*inserted) < max_age);

        if seen.contains_key(nonce) {
            anyhow::bail!("handshake rejected: replayed nonce '{nonce}'");
        }

        seen.insert(nonce.to_string(), now);
        Ok(())
    }
}

/// Reject handshakes that carry a missing or empty anti-replay nonce.
fn validate_nonce(nonce: &str) -> anyhow::Result<()> {
    if nonce.trim().is_empty() {
        anyhow::bail!("handshake rejected: missing anti-replay nonce");
    }
    Ok(())
}

/// Check the service list a handshake claims.
///
/// Every name becomes a public hostname under the relay's domain, so a name
/// must look like a hostname label. The names must also be unique: two
/// entries with the same name would make the signed list and the registry
/// disagree about which port the name points at.
fn validate_services(services: &[ServiceMapping]) -> anyhow::Result<()> {
    let mut seen: HashSet<&str> = HashSet::new();
    for service in services {
        if !valid_service_name(&service.name) {
            anyhow::bail!(
                "handshake rejected: '{}' is not a valid service name",
                service.name
            );
        }
        if !seen.insert(service.name.as_str()) {
            anyhow::bail!(
                "handshake rejected: duplicate service name '{}'",
                service.name
            );
        }
    }
    Ok(())
}

// ───────────────────── service registry ──────────────────────────

/// A registered tunnel client's services.
#[derive(Debug)]
struct RegisteredClient {
    /// yamux control handle — used to open substreams.
    control: Control,
    /// Map of service name → local port on the client (informational).
    services: Vec<String>,
}

/// One registered service.
///
/// The owner is the fingerprint of the key that registered the service. A
/// service name belongs to exactly one key: a second client cannot claim a
/// name that is already taken, and a disconnecting client only removes the
/// entries it owns.
#[derive(Clone)]
pub struct ServiceEntry {
    /// The yamux control for the client that owns this service.
    pub control: Control,
    /// The hex fingerprint of the key that registered the service.
    pub owner: String,
}

/// Thread-safe registry of connected tunnel clients.
///
/// Key = service name (e.g. `"console"`, `"api"`).
/// Value = the service entry, which names the owner of the name.
type ServiceRegistry = Arc<DashMap<String, ServiceEntry>>;

/// Whether `owner` may claim the service `name`.
///
/// A free name may be claimed. A name that is already registered belongs to
/// the key that registered it, and only that key may re-register it. This is
/// what stops one authorized client from taking another client's hostname.
pub fn may_claim_name(current_owner: Option<&str>, owner: &str) -> bool {
    match current_owner {
        None => true,
        Some(existing) => existing == owner,
    }
}

/// The shield's state for this relay.
///
/// The public listener is the only part of the platform a stranger can reach,
/// so the WAF, the per-IP rate limiter and the IP blocklist apply here.
fn shield_state() -> &'static mobilecloud_shield::middleware::ShieldState {
    use mobilecloud_shield::blocklist::Blocklist;
    use mobilecloud_shield::middleware::ShieldState;
    use mobilecloud_shield::rate_limiter::{RateLimiterConfig, SlidingWindowLimiter};
    use mobilecloud_shield::waf::WafEngine;
    use std::sync::OnceLock;
    use std::time::Duration;

    static STATE: OnceLock<ShieldState> = OnceLock::new();
    STATE.get_or_init(|| {
        let max_requests = std::env::var("MOBILECLOUD_SHIELD_RATE_LIMIT")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .unwrap_or(600);
        let limiter = SlidingWindowLimiter::with_config(RateLimiterConfig {
            max_requests_per_window: max_requests,
            window_duration: Duration::from_secs(60),
            cleanup_interval: Duration::from_secs(120),
        });
        let mut blocklist = Blocklist::new();
        if let Ok(path) = std::env::var("MOBILECLOUD_SHIELD_BLOCKLIST") {
            if let Err(error) = blocklist.load_from_file(std::path::Path::new(&path)) {
                warn!(%path, %error, "shield: could not load the blocklist");
            }
        }
        ShieldState::new(blocklist, limiter, WafEngine::with_defaults())
    })
}

// ───────────────────── relay config ─────────────────────────────

/// Configuration for the tunnel relay.
#[derive(Debug, Clone)]
pub struct RelayConfig {
    /// Address for the tunnel listener (e.g. `0.0.0.0:8443`).
    pub tunnel_addr: SocketAddr,
    /// Address for the public HTTP listener (e.g. `0.0.0.0:8080`).
    pub public_addr: SocketAddr,
    /// Base domain for service routing (e.g. `furlpay.com`).
    /// A request to `console.furlpay.com` → service name `console`.
    pub domain: String,
    /// Authorized Ed25519 public keys (hex-encoded).
    /// Only clients presenting a key in this set are accepted.
    pub authorized_keys: Vec<VerifyingKey>,
    /// The identity of this relay.
    ///
    /// A handshake is bound to the relay it was made for, so a handshake
    /// captured from one relay cannot be replayed against another. An empty
    /// value disables the check.
    pub relay_id: String,
}

// ───────────────────── relay server ─────────────────────────────

/// The MobileCloud tunnel relay server.
pub struct TunnelRelay {
    config: RelayConfig,
    registry: ServiceRegistry,
    replay_cache: Arc<ReplayCache>,
}

impl TunnelRelay {
    /// Create a new relay with the given configuration.
    pub fn new(config: RelayConfig) -> Self {
        Self {
            config,
            registry: Arc::new(DashMap::new()),
            replay_cache: Arc::new(ReplayCache::new()),
        }
    }

    /// Run both the tunnel listener and the public HTTP listener.
    ///
    /// This method never returns under normal operation.
    pub async fn run(&self) -> Result<()> {
        let registry = self.registry.clone();
        let config = self.config.clone();
        let replay_cache = self.replay_cache.clone();

        // Run both listeners concurrently
        let tunnel_handle = {
            let registry = registry.clone();
            let config = config.clone();
            let replay_cache = replay_cache.clone();
            tokio::spawn(async move {
                if let Err(e) = listen_tunnel(config, registry, replay_cache).await {
                    error!(%e, "tunnel listener failed");
                }
            })
        };

        let public_handle = {
            let registry = registry.clone();
            let config = config.clone();
            tokio::spawn(async move {
                if let Err(e) = listen_public(config, registry).await {
                    error!(%e, "public listener failed");
                }
            })
        };

        tokio::select! {
            r = tunnel_handle => {
                error!("tunnel listener exited: {r:?}");
            }
            r = public_handle => {
                error!("public listener exited: {r:?}");
            }
        }

        Ok(())
    }

    /// Get a snapshot of currently registered service names.
    pub fn registered_services(&self) -> Vec<String> {
        self.registry.iter().map(|r| r.key().clone()).collect()
    }
}

// ───────────────────── tunnel listener ──────────────────────────

/// Accept incoming WebSocket connections from tunnel clients.
async fn listen_tunnel(
    config: RelayConfig,
    registry: ServiceRegistry,
    replay_cache: Arc<ReplayCache>,
) -> Result<()> {
    let listener = TcpListener::bind(config.tunnel_addr)
        .await
        .context("failed to bind tunnel listener")?;

    info!(addr = %config.tunnel_addr, "tunnel listener started");

    loop {
        let (tcp_stream, peer_addr) = listener.accept().await?;
        info!(%peer_addr, "incoming tunnel connection");

        let registry = registry.clone();
        let authorized_keys = config.authorized_keys.clone();
    let relay_id = config.relay_id.clone();
        let replay_cache = replay_cache.clone();

        tokio::spawn(async move {
            if let Err(e) = handle_tunnel_connection(
                tcp_stream,
                peer_addr,
                &authorized_keys,
                &relay_id,
                registry,
                replay_cache,
            )
            .await
            {
                warn!(%peer_addr, %e, "tunnel client connection failed");
            }
        });
    }
}

/// Handle a single tunnel client WebSocket connection.
async fn handle_tunnel_connection(
    tcp_stream: tokio::net::TcpStream,
    _peer_addr: SocketAddr,
    authorized_keys: &[VerifyingKey],
    relay_id: &str,
    registry: ServiceRegistry,
    replay_cache: Arc<ReplayCache>,
) -> Result<()> {
    // 1. WebSocket handshake
    let ws_stream = tokio_tungstenite::accept_async(tcp_stream)
        .await
        .context("websocket handshake failed")?;

    let (mut ws_write, mut ws_read) = ws_stream.split();

    // 2. Read and verify the tunnel handshake
    let handshake: TunnelHandshake = match ws_read.next().await {
        Some(Ok(Message::Text(text))) => {
            serde_json::from_str(&text).context("invalid handshake JSON")?
        }
        Some(Ok(_)) => anyhow::bail!("expected text message for handshake"),
        Some(Err(e)) => anyhow::bail!("error reading handshake: {e}"),
        None => anyhow::bail!("connection closed before handshake"),
    };

    info!(
        client_id = %handshake.client_id,
        services = ?handshake.services.iter().map(|s| &s.name).collect::<Vec<_>>(),
        "received tunnel handshake"
    );

    // 3. Verify timestamp freshness
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();

    if now.abs_diff(handshake.timestamp) > HANDSHAKE_MAX_AGE_SECS {
        let err_msg = format!(
            "handshake timestamp too old/new: {} vs now {}",
            handshake.timestamp, now
        );
        let ctl = ControlMessage::Error(err_msg.clone());
        let _ = ws_write
            .send(Message::Text(serde_json::to_string(&ctl).unwrap().into()))
            .await;
        anyhow::bail!(err_msg);
    }

    // 3a. The protocol version.
    //
    // Version 1 signed the client's identity but not the service list, and
    // the relay creates public routing entries from that list. A version 1
    // handshake is therefore refused rather than accepted with a weaker
    // promise than the client believes it has.
    if handshake.protocol < HANDSHAKE_PROTOCOL {
        let err_msg = format!(
            "handshake rejected: protocol version {} is not supported (this relay requires {})",
            handshake.protocol, HANDSHAKE_PROTOCOL
        );
        warn!(%err_msg, "unsupported handshake protocol");
        let ctl = ControlMessage::Error(err_msg.clone());
        let _ = ws_write
            .send(Message::Text(serde_json::to_string(&ctl).unwrap().into()))
            .await;
        anyhow::bail!(err_msg);
    }

    // 3b. The handshake is bound to the relay it was made for. A handshake
    // captured from another relay would otherwise replay here: this relay's
    // replay cache has never seen the nonce.
    if !relay_id.is_empty() && handshake.relay_id != relay_id {
        let err_msg = format!(
            "handshake is for relay '{}', not '{}'",
            handshake.relay_id, relay_id
        );
        warn!(%err_msg, "handshake relay mismatch");
        let ctl = ControlMessage::Error(err_msg.clone());
        let _ = ws_write
            .send(Message::Text(serde_json::to_string(&ctl).unwrap().into()))
            .await;
        anyhow::bail!(err_msg);
    }

    // 3c. The service list has to be well formed before it is trusted: the
    // names become public hostnames, and a duplicate would make the signed
    // list and the registry disagree about which port a name points at.
    if let Err(e) = validate_services(&handshake.services) {
        let ctl = ControlMessage::Error(e.to_string());
        let _ = ws_write
            .send(Message::Text(serde_json::to_string(&ctl).unwrap().into()))
            .await;
        return Err(e);
    }

    // 4. Verify Ed25519 signature against authorized keys
    //
    // The signature covers the service list as well as the client's
    // identity, so an edited list cannot be registered.
    let mut verified = false;
    let mut owner = String::new();
    for key in authorized_keys {
        if AuthToken::verify(
            key,
            &handshake.client_id,
            handshake.timestamp,
            &handshake.nonce,
            &handshake.relay_id,
            &handshake.services,
            &handshake.signature,
        )
        .is_ok()
        {
            verified = true;
            owner = hex::encode(key.to_bytes());
            break;
        }
    }

    if !verified {
        let ctl = ControlMessage::Error("unauthorized: signature verification failed".to_string());
        let _ = ws_write
            .send(Message::Text(serde_json::to_string(&ctl).unwrap().into()))
            .await;
        anyhow::bail!("unauthorized tunnel client {}", handshake.client_id);
    }

    // 4b. Reject missing/empty anti-replay nonces outright.
    if let Err(e) = validate_nonce(&handshake.nonce) {
        let ctl = ControlMessage::Error(e.to_string());
        let _ = ws_write
            .send(Message::Text(serde_json::to_string(&ctl).unwrap().into()))
            .await;
        return Err(e);
    }

    // 4c. Reject replayed handshakes (nonce already accepted within the window).
    if let Err(e) = replay_cache.check_and_insert(&handshake.nonce) {
        let ctl = ControlMessage::Error(e.to_string());
        let _ = ws_write
            .send(Message::Text(serde_json::to_string(&ctl).unwrap().into()))
            .await;
        return Err(e);
    }

    info!(client_id = %handshake.client_id, "tunnel client authorized");

    // 5. Send handshake acknowledgement
    let ack = ControlMessage::HeartbeatAck { seq: 0 };
    ws_write
        .send(Message::Text(serde_json::to_string(&ack).unwrap().into()))
        .await?;

    // 6. Reunite WS stream and set up yamux (server mode)
    let ws_stream = ws_write
        .reunite(ws_read)
        .expect("reunite should not fail on matching halves");

    // Wrap the WebSocket in our AsyncRead+AsyncWrite adapter
    let adapter = WebSocketAdapter::new_from_reunited(ws_stream);

    let mut cfg = yamux::Config::default();
    cfg.set_max_buffer_size(16 * 1024 * 1024);

    let conn = yamux::Connection::new(adapter, cfg, yamux::Mode::Server);
    let control = conn.control();

    // 7. Register services in the global registry
    let service_names: Vec<String> = handshake
        .services
        .iter()
        .map(|s| s.name.clone())
        .collect();

    // A service name belongs to the key that registered it. A client that is
    // allowed to connect still cannot take a name another client owns.
    for name in &service_names {
        let current_owner = registry.get(name).map(|entry| entry.owner.clone());
        if !may_claim_name(current_owner.as_deref(), &owner) {
            {
                let err_msg = format!("service '{name}' is already registered by another client");
                warn!(service = %name, client_id = %handshake.client_id, "service name already claimed");
                // The websocket writer was consumed by the yamux adapter, so
                // the refusal is delivered by closing the connection.
                anyhow::bail!(err_msg);
            }
        }
        registry.insert(
            name.clone(),
            ServiceEntry {
                control: control.clone(),
                owner: owner.clone(),
            },
        );
        info!(service = %name, client_id = %handshake.client_id, "service registered");
    }

    // 8. Drive the yamux connection until it closes
    // The relay is in Server mode — it opens streams via Control when
    // public requests arrive. The yamux Connection itself must be
    // polled to completion.
    let client_id = handshake.client_id.clone();
    let result = drive_yamux_connection(conn).await;

    // 9. Cleanup: remove only the services this connection owns.
    for name in &service_names {
        let owned = registry
            .get(name)
            .map(|entry| entry.owner == owner)
            .unwrap_or(false);
        if owned {
            registry.remove(name);
            info!(service = %name, client_id = %client_id, "service unregistered");
        }
    }

    if let Err(e) = result {
        warn!(client_id = %client_id, %e, "yamux connection ended with error");
    } else {
        info!(client_id = %client_id, "yamux connection closed cleanly");
    }

    Ok(())
}

/// Drive a yamux connection to completion.
///
/// In server mode we don't accept inbound streams from the client —
/// the relay opens outbound streams via `Control` when public requests
/// come in. This function simply polls the connection so that yamux
/// can process frames.
async fn drive_yamux_connection(
    mut conn: yamux::Connection<WebSocketAdapter<tokio::net::TcpStream>>,
) -> Result<()> {
    loop {
        match conn.next_stream().await {
            Ok(Some(_stream)) => {
                // Unexpected inbound stream from client — drop it.
                tracing::debug!("ignoring inbound yamux stream from client");
            }
            Ok(None) => {
                // Connection closed
                return Ok(());
            }
            Err(e) => {
                return Err(anyhow::anyhow!("yamux error: {e}"));
            }
        }
    }
}

// ───────────────────── public HTTP listener ─────────────────────

/// Accept incoming HTTP requests from the public internet and route
/// them to tunnel clients via yamux substreams.
async fn listen_public(config: RelayConfig, registry: ServiceRegistry) -> Result<()> {
    let listener = TcpListener::bind(config.public_addr)
        .await
        .context("failed to bind public listener")?;

    info!(addr = %config.public_addr, domain = %config.domain, "public listener started");

    let domain = Arc::new(config.domain);

    loop {
        let (tcp_stream, peer_addr) = listener.accept().await?;
        let registry = registry.clone();
        let domain = domain.clone();

        tokio::spawn(async move {
            let service = service_fn(move |req: Request<Incoming>| {
                let registry = registry.clone();
                let domain = domain.clone();
                async move { handle_public_request(req, peer_addr, &domain, &registry).await }
            });

            if let Err(e) = http1::Builder::new()
                .preserve_header_case(true)
                .serve_connection(hyper_util::rt::TokioIo::new(tcp_stream), service)
                .await
            {
                tracing::debug!(%peer_addr, %e, "HTTP connection ended");
            }
        });
    }
}

/// Handle a single public HTTP request.
///
/// 1. Extract the service name from the `Host` header.
/// 2. Look up the yamux `Control` in the registry.
/// 3. Read and inspect the request body.
/// 4. Open a yamux substream to the client.
/// 5. Write the service name header + raw HTTP request.
/// 6. Read the response from the substream and return it.
async fn handle_public_request(
    req: Request<Incoming>,
    peer_addr: SocketAddr,
    domain: &str,
    registry: &ServiceRegistry,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    // A ceiling on requests in flight. The public listener needs no
    // credential, so this is what bounds how much memory an unauthenticated
    // client can make the relay hold at once.
    let Ok(_slot) = request_slots().try_acquire() else {
        warn!(%peer_addr, "public listener is at its request ceiling");
        return Ok(error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "the relay is busy",
        ));
    };

    // The shield's checks: blocklist, per-IP rate limit, WAF. The head is
    // inspected here; the body is inspected in the second phase, once it has
    // been read.
    let (parts, body) = req.into_parts();
    let peer = parts
        .extensions
        .get::<mobilecloud_shield::middleware::ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0);
    match mobilecloud_shield::middleware::evaluate(&parts, peer, shield_state(), None) {
        mobilecloud_shield::middleware::Verdict::Allow => {}
        mobilecloud_shield::middleware::Verdict::Blocked { reason } => {
            warn!(%reason, "shield: blocked by the blocklist");
            return Ok(error_response(StatusCode::FORBIDDEN, "blocked"));
        }
        mobilecloud_shield::middleware::Verdict::RateLimited { retry_after_secs } => {
            warn!(retry_after_secs, "shield: rate limit exceeded");
            return Ok(error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "too many requests",
            ));
        }
        mobilecloud_shield::middleware::Verdict::WafBlocked {
            rule_id,
            description,
        } => {
            warn!(%rule_id, %description, "shield: blocked by the WAF");
            return Ok(error_response(
                StatusCode::FORBIDDEN,
                "blocked by the web application firewall",
            ));
        }
    }

    let host = parts
        .headers
        .get(hyper::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    // Extract service name: "console.furlpay.com" → "console"
    // Also handle "console.furlpay.com:8080" (strip port).
    let host_no_port = host.split(':').next().unwrap_or(host);
    let Some(service_name) = extract_service_name(host_no_port, domain) else {
        warn!(%host, "host is outside the configured domain");
        return Ok(error_response(StatusCode::NOT_FOUND, "unknown host"));
    };

    info!(
        %peer_addr,
        %host,
        service = %service_name,
        method = %parts.method,
        uri = %parts.uri,
        "routing public request"
    );

    // Look up the service in the registry
    let mut control = match registry.get(&service_name) {
        Some(entry) => entry.value().control.clone(),
        None => {
            warn!(service = %service_name, "service not found in registry");
            return Ok(error_response(
                StatusCode::BAD_GATEWAY,
                &format!("service '{}' not connected", service_name),
            ));
        }
    };

    // Read the body before anything is forwarded.
    //
    // The public listener needs no credential, so an unbounded body is a
    // memory-exhaustion lever: the body is read frame by frame and refused
    // as soon as it passes the limit.
    use http_body_util::BodyExt;
    let mut request_body: Vec<u8> = Vec::new();
    let mut body = body;
    loop {
        let frame = match body.frame().await {
            Some(Ok(frame)) => frame,
            Some(Err(e)) => {
                error!(%e, "failed to read request body");
                return Ok(error_response(
                    StatusCode::BAD_REQUEST,
                    "failed to read request body",
                ));
            }
            None => break,
        };
        if let Ok(data) = frame.into_data() {
            if request_body.len() + data.len() > MAX_REQUEST_BODY_BYTES {
                warn!("request body exceeds the limit");
                return Ok(error_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "request body is too large",
                ));
            }
            request_body.extend_from_slice(&data);
        }
    }

    // The WAF's second phase: the body, which the head inspection never saw.
    // The blocklist and the rate limiter are not consulted again — this is
    // the same request, and charging the limiter twice would punish the
    // client for one request.
    match mobilecloud_shield::middleware::evaluate_body(&parts, &request_body, shield_state()) {
        mobilecloud_shield::middleware::Verdict::Allow => {}
        mobilecloud_shield::middleware::Verdict::WafBlocked {
            rule_id,
            description,
        } => {
            warn!(%rule_id, %description, "shield: blocked by the WAF (body)");
            return Ok(error_response(
                StatusCode::FORBIDDEN,
                "blocked by the web application firewall",
            ));
        }
        mobilecloud_shield::middleware::Verdict::Blocked { reason } => {
            warn!(%reason, "shield: blocked by the blocklist");
            return Ok(error_response(StatusCode::FORBIDDEN, "blocked"));
        }
        mobilecloud_shield::middleware::Verdict::RateLimited { retry_after_secs } => {
            warn!(retry_after_secs, "shield: rate limit exceeded");
            return Ok(error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "too many requests",
            ));
        }
    }

    // Open a yamux substream to the tunnel client
    let mut stream = match control.open_stream().await {
        Ok(s) => s,
        Err(e) => {
            error!(service = %service_name, %e, "failed to open yamux stream");
            return Ok(error_response(
                StatusCode::BAD_GATEWAY,
                "failed to reach backend service",
            ));
        }
    };

    // Write the service name header so the client knows which local port to use
    let header = format!("{}\n", service_name);
    if let Err(e) = stream.write_all(header.as_bytes()).await {
        error!(%e, "failed to write service header to yamux stream");
        return Ok(error_response(
            StatusCode::BAD_GATEWAY,
            "tunnel write error",
        ));
    }

    // Serialize and write the HTTP request line + headers
    let request_line = format!(
        "{} {} HTTP/1.1\r\n",
        parts.method,
        parts.uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("/")
    );

    if let Err(e) = stream.write_all(request_line.as_bytes()).await {
        error!(%e, "failed to write request line");
        return Ok(error_response(StatusCode::BAD_GATEWAY, "tunnel write error"));
    }

    // Write headers
    for (name, value) in parts.headers.iter() {
        let header_line = format!("{}: {}\r\n", name.as_str(), value.to_str().unwrap_or(""));
        if let Err(e) = stream.write_all(header_line.as_bytes()).await {
            error!(%e, "failed to write header");
            return Ok(error_response(StatusCode::BAD_GATEWAY, "tunnel write error"));
        }
    }

    // End of headers
    if let Err(e) = stream.write_all(b"\r\n").await {
        error!(%e, "failed to write header terminator");
        return Ok(error_response(StatusCode::BAD_GATEWAY, "tunnel write error"));
    }

    if !request_body.is_empty() {
        if let Err(e) = stream.write_all(&request_body).await {
            error!(%e, "failed to write request body");
            return Ok(error_response(StatusCode::BAD_GATEWAY, "tunnel write error"));
        }
    }

    // Shut down the write side so the client knows we're done sending
    // (yamux supports half-close)
    let _ = stream.close().await;

    // Read the response from the yamux stream, bounded.
    // The yamux stream implements futures' AsyncRead, so the body is read in
    // chunks and refused as soon as it passes the limit.
    let mut response_buf = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    loop {
        match futures_util::AsyncReadExt::read(&mut stream, &mut chunk).await {
            Ok(0) => break,
            Ok(read) => {
                if response_buf.len() + read > MAX_RESPONSE_BODY_BYTES {
                    warn!("backend response exceeds the limit");
                    return Ok(error_response(
                        StatusCode::BAD_GATEWAY,
                        "backend response is too large",
                    ));
                }
                response_buf.extend_from_slice(&chunk[..read]);
            }
            Err(e) => {
                error!(%e, "failed to read response from tunnel");
                return Ok(error_response(
                    StatusCode::BAD_GATEWAY,
                    "tunnel read error",
                ));
            }
        }
    }

    // Parse the HTTP response
    // For simplicity in Phase 1, we return the raw bytes as the response body.
    // A full implementation would parse HTTP/1.1 response headers.
    if response_buf.is_empty() {
        return Ok(error_response(
            StatusCode::BAD_GATEWAY,
            "empty response from backend",
        ));
    }

    // Try to find the header/body boundary
    let response = parse_raw_http_response(&response_buf);

    Ok(response)
}

/// Extract the service name from a hostname.
///
/// - `console.furlpay.com` with domain `furlpay.com` → `"console"`
/// - `api.staging.furlpay.com` with domain `furlpay.com` → `"api.staging"`
/// - `furlpay.com` with domain `furlpay.com` → `"root"`
/// - Anything without the domain suffix → the full hostname.
fn extract_service_name(host: &str, domain: &str) -> Option<String> {
    let host = host.trim().to_ascii_lowercase();
    let domain = domain.trim().to_ascii_lowercase();
    if host == domain {
        return Some("root".to_string());
    }

    let suffix = format!(".{}", domain);
    if host.ends_with(&suffix) {
        let prefix = &host[..host.len() - suffix.len()];
        if prefix.is_empty() {
            Some("root".to_string())
        } else {
            Some(prefix.to_string())
        }
    } else {
        // Not a host of this relay's domain. Using the raw host as a service
        // name would make the domain suffix a convenience mapping rather than
        // a boundary: "Host: console" would reach the console service
        // without the domain at all.
        None
    }
}

/// Parse a raw HTTP/1.1 response from bytes.
///
/// Returns a hyper `Response<Full<Bytes>>` by extracting the status line,
/// headers, and body from the raw response.
fn parse_raw_http_response(raw: &[u8]) -> Response<Full<Bytes>> {
    // Find the header/body boundary (\r\n\r\n)
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or(raw.len());

    let header_bytes = &raw[..header_end];
    let body_start = std::cmp::min(header_end + 4, raw.len());
    let body_bytes = &raw[body_start..];

    let header_str = String::from_utf8_lossy(header_bytes);
    let mut lines = header_str.lines();

    // Parse status line: "HTTP/1.1 200 OK"
    let status_code = if let Some(status_line) = lines.next() {
        status_line
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse::<u16>().ok())
            .unwrap_or(502)
    } else {
        502
    };

    let mut builder = Response::builder().status(StatusCode::from_u16(status_code).unwrap_or(StatusCode::BAD_GATEWAY));

    // Parse headers
    for line in lines {
        if let Some((name, value)) = line.split_once(": ") {
            // Skip hop-by-hop headers
            let lower = name.to_lowercase();
            if lower == "transfer-encoding" || lower == "connection" {
                continue;
            }
            builder = builder.header(name, value);
        }
    }

    builder
        .body(Full::new(Bytes::from(body_bytes.to_vec())))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Full::new(Bytes::from("internal proxy error")))
                .unwrap()
        })
}

/// Build a JSON error response.
fn error_response(status: StatusCode, message: &str) -> Response<Full<Bytes>> {
    let body = serde_json::json!({
        "error": message,
        "status": status.as_u16()
    });

    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_service_subdomain() {
        assert_eq!(
            extract_service_name("console.furlpay.com", "furlpay.com"),
            Some("console".to_string())
        );
    }

    #[test]
    fn extract_service_nested_subdomain() {
        assert_eq!(
            extract_service_name("api.staging.furlpay.com", "furlpay.com"),
            Some("api.staging".to_string())
        );
    }

    #[test]
    fn extract_service_bare_domain() {
        assert_eq!(
            extract_service_name("furlpay.com", "furlpay.com"),
            Some("root".to_string())
        );
    }

    #[test]
    fn a_host_outside_the_domain_is_refused() {
        // The raw host used to become the service name, so "Host: console"
        // reached the console service without the domain at all.
        assert_eq!(extract_service_name("other.example.com", "furlpay.com"), None);
        assert_eq!(extract_service_name("console", "furlpay.com"), None);
        assert_eq!(
            extract_service_name("console.evil.example.com", "furlpay.com"),
            None
        );
        // A host that merely ends with the domain's characters is not a host
        // of this relay.
        assert_eq!(extract_service_name("notfurlpay.com", "furlpay.com"), None);
    }

    #[test]
    fn a_service_name_belongs_to_one_key() {
        // A free name may be claimed by anyone.
        assert!(may_claim_name(None, "key-a"));
        // The key that owns it may re-register it.
        assert!(may_claim_name(Some("key-a"), "key-a"));
        // A different key may not take it.
        assert!(!may_claim_name(Some("key-a"), "key-b"));
    }

    #[test]
    fn parse_raw_response_basic() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nHello, world!";
        let resp = parse_raw_http_response(raw);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get("Content-Type").unwrap().to_str().unwrap(),
            "text/plain"
        );
    }

    #[test]
    fn parse_raw_response_no_body() {
        let raw = b"HTTP/1.1 204 No Content\r\n\r\n";
        let resp = parse_raw_http_response(raw);
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    }

    #[test]
    fn replay_cache_rejects_duplicate_nonce() {
        let cache = ReplayCache::new();
        assert!(cache.check_and_insert("nonce-a").is_ok());
        assert!(cache.check_and_insert("nonce-b").is_ok());
        // Replaying an already-seen nonce is rejected.
        assert!(cache.check_and_insert("nonce-a").is_err());
    }

    #[test]
    fn replay_cache_evicts_stale_entries() {
        let cache = ReplayCache::new();

        // Seed an entry older than the max age.
        {
            let mut seen = cache.seen.lock().unwrap();
            seen.insert(
                "stale".to_string(),
                Instant::now() - Duration::from_secs(HANDSHAKE_MAX_AGE_SECS + 1),
            );
        }

        // A fresh insert evicts the stale entry...
        assert!(cache.check_and_insert("fresh").is_ok());
        assert!(!cache.seen.lock().unwrap().contains_key("stale"));

        // ...so the previously-stale nonce is accepted again.
        assert!(cache.check_and_insert("stale").is_ok());
    }

    #[test]
    fn empty_nonce_is_rejected() {
        assert!(validate_nonce("").is_err());
        assert!(validate_nonce("   ").is_err());
        assert!(validate_nonce("deadbeef").is_ok());
    }

    #[test]
    fn the_service_list_must_be_well_formed() {
        let good = vec![ServiceMapping {
            name: "console".into(),
            local_port: 3000,
        }];
        assert!(validate_services(&good).is_ok());

        // A name that is not a hostname label would become a public hostname.
        let bad_name = vec![ServiceMapping {
            name: "Console Service".into(),
            local_port: 3000,
        }];
        assert!(validate_services(&bad_name).is_err());

        // Two entries with the same name would make the signed list and the
        // registry disagree about the port.
        let duplicate = vec![
            ServiceMapping {
                name: "console".into(),
                local_port: 3000,
            },
            ServiceMapping {
                name: "console".into(),
                local_port: 4000,
            },
        ];
        assert!(validate_services(&duplicate).is_err());
    }
}
