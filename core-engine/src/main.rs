//! MobileCloud engine: private operator API and a separate static deployment listener.

mod builder;
mod deployment_auth;
mod proxy;
mod terminal_gateway;

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, Request, State},
    http::{header, uri::Authority, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use tokio::sync::{broadcast, Semaphore};
use tracing::{error, info, warn};

use deployment_auth::deployment_auth;
pub(crate) use mobilecloud_shield::middleware::Verdict as ShieldVerdict;

use builder::{
    atomic_promoter, bun_runner, framework_detector, git_cloner, DeployRecord, DeploymentStore,
};

type HmacSha256 = Hmac<Sha256>;

/// The largest request body the operator API's shield inspects.
///
/// The router applies the same 16 KiB limit to the body itself, so this is
/// the same number twice: once as the transport limit, once as the size the
/// WAF scans.
const OPERATOR_BODY_LIMIT: usize = 16 * 1024;

/// The largest request body the deployment listener's shield inspects.
///
/// The deployment listener serves static artifacts, so a body larger than
/// this is not legitimate traffic.
const DEPLOYMENT_BODY_LIMIT: usize = 1024 * 1024;

/// Each engine is a single operator trust domain, not a shared tenant backend.
/// E.g. MOBILECLOUD_PREVIEW_PROJECTS='{"demo":{"repository":"owner/repo","branch":"main"}}'.
/// The optional exact `host` enables serving that project on the deployment listener.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewProject {
    repository: String,
    branch: String,
    host: Option<String>,
    /// Whether this project may execute its own build script.
    ///
    /// Building a repository runs that repository's `package.json` build
    /// script, as the engine user, with the engine user's files, network and
    /// credentials in reach. That is the operator's call to make, so it is
    /// made explicitly: a project that does not set this is analysed and
    /// fetched, but never built.
    ///
    /// `MOBILECLOUD_ALLOW_REPO_EXECUTION=1` turns it on for every project,
    /// for an operator who trusts every repository they configure.
    #[serde(default)]
    allow_repository_execution: bool,
}

impl PreviewProject {
    fn clone_url(&self) -> String {
        format!("https://github.com/{}.git", self.repository)
    }
}

fn valid_projects(projects: &HashMap<String, PreviewProject>) -> bool {
    let mut refs = HashSet::new();
    let mut hosts = HashSet::new();
    projects.iter().all(|(project, config)| {
        let repo_ok = config
            .repository
            .split_once('/')
            .is_some_and(|(owner, repo)| {
                let valid = |part: &str| {
                    !part.is_empty()
                        && part.len() <= 100
                        && part != "."
                        && part != ".."
                        && part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                };
                valid(owner) && valid(repo) && !repo.to_ascii_lowercase().ends_with(".git")
            });
        let host_ok = config.host.as_deref().is_none_or(|host| {
            host.len() <= 253
                && host.contains('.')
                && host.split('.').all(builder::valid_project)
                && host != "admin.phone.mobilecloud.live"
                && hosts.insert(host)
        });
        builder::valid_project(project)
            && repo_ok
            && host_ok
            && !config.branch.is_empty()
            && config.branch.len() <= 255
            && git2::Reference::is_valid_name(&format!("refs/heads/{}", config.branch))
            && refs.insert((
                config.repository.to_ascii_lowercase(),
                config.branch.as_str(),
            ))
    })
}

pub struct AppState {
    pub home: PathBuf,
    pub engine_bin: PathBuf,
    /// Content-addressed cache root (`home/cache`); revalidating a project
    /// evicts its transformed-image entries.
    pub cache: PathBuf,
    /// Compiled Build Output route tables keyed by project. An entry is reused
    /// only while its deployment id matches the active content-addressed id.
    route_cache: std::sync::Mutex<HashMap<String, (String, Arc<proxy::router::RouteTable>)>>,
    deployments: DeploymentStore,
    projects: HashMap<String, PreviewProject>,
    logs: HashMap<String, broadcast::Sender<String>>,
    trusted_preview: bool,
    build_slot: Arc<Semaphore>,
    deployment_slots: Arc<Semaphore>,
    operator_token: Vec<u8>,
    webhook_secret: Vec<u8>,
    terminal_token: Vec<u8>,
    /// Origins allowed to open a browser CloudShell WebSocket. Same-origin
    /// handshakes are always allowed; this list covers split deployments
    /// (for example a Vite dev server on port 5173).
    terminal_origins: Vec<String>,
    /// Short-lived single-use browser connection tickets.
    terminal_tickets: terminal_gateway::ws_handler::TerminalTickets,
    /// Preview sessions that let a browser reach a loopback dev server.
    pub preview_sessions: terminal_gateway::preview::PreviewSessions,
    requests_total: AtomicU64,
    builds_total: AtomicU64,
    agent_builds_total: AtomicU64,
}

impl AppState {
    fn new(home: PathBuf, projects: HashMap<String, PreviewProject>) -> anyhow::Result<Self> {
        anyhow::ensure!(
            valid_projects(&projects),
            "invalid or ambiguous MOBILECLOUD_PREVIEW_PROJECTS"
        );
        let home = std::path::absolute(home)?;
        for dir in ["sources", "deployments", "engine/bin", "home", "cache"] {
            std::fs::create_dir_all(home.join(dir))?;
        }
        let logs = projects
            .keys()
            .map(|project| (project.clone(), broadcast::channel(256).0))
            .collect();
        Ok(Self {
            engine_bin: home.join("engine/bin"),
            cache: home.join("cache"),
            route_cache: std::sync::Mutex::new(HashMap::new()),
            deployments: DeploymentStore::new(home.join("deployments")),
            home,
            projects,
            logs,
            trusted_preview: false,
            build_slot: Arc::new(Semaphore::new(1)),
            deployment_slots: Arc::new(Semaphore::new(16)),
            operator_token: Vec::new(),
            webhook_secret: Vec::new(),
            terminal_token: Vec::new(),
            terminal_origins: Vec::new(),
            terminal_tickets: terminal_gateway::ws_handler::TerminalTickets::default(),
            preview_sessions: terminal_gateway::preview::PreviewSessions::default(),
            requests_total: AtomicU64::new(0),
            builds_total: AtomicU64::new(0),
            agent_builds_total: AtomicU64::new(0),
        })
    }

    pub fn log_line(&self, project: &str, line: impl AsRef<str>) {
        // Raw child output goes only to authenticated, transient SSE subscribers.
        // Do not copy repository output into supervisor or ingress logs.
        if let Some(sender) = self.logs.get(project) {
            let _ = sender.send(line.as_ref().to_string());
        }
    }

    fn preview_enabled(&self) -> bool {
        self.trusted_preview && !self.projects.is_empty()
    }

    /// Return the compiled Build Output route table for a live deployment,
    /// reusing the cached table while the active deployment id is unchanged.
    /// A content-addressed id maps to exactly one config.json, so a cache hit
    /// cannot serve a stale route configuration.
    fn route_table(
        &self,
        project: &str,
        deploy_id: &str,
        output: PathBuf,
    ) -> Result<Arc<proxy::router::RouteTable>, proxy::router::RouterError> {
        if let Ok(cache) = self.route_cache.lock() {
            if let Some((cached_id, table)) = cache.get(project) {
                if cached_id == deploy_id {
                    return Ok(table.clone());
                }
            }
        }
        let table = Arc::new(proxy::router::RouteTable::compile(output)?);
        // A poisoned lock only costs us the cache, never correctness.
        if let Ok(mut cache) = self.route_cache.lock() {
            cache.insert(project.to_owned(), (deploy_id.to_owned(), table.clone()));
        }
        Ok(table)
    }
}

fn env_flag(name: &str) -> bool {
    std::env::var(name).as_deref() == Ok("1")
}

fn credential(name: &str) -> Vec<u8> {
    std::env::var(name)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_default()
        .into_bytes()
}

/// Origin allowlist for browser WebSocket handshakes. Values must be bare
/// origins (`https://admin.phone.mobilecloud.live`, `http://localhost:5173`).
///
/// A split deployment (Vite dev server talking to the engine on another port)
/// is cross-origin and needs its origin listed. When nothing is configured the
/// loopback development ports are allowed so `npm run dev` works; production
/// installations should set `MOBILECLOUD_TERMINAL_ORIGINS` explicitly.
fn terminal_origins() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |raw: &str| {
        for part in raw.split(',') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            match terminal_gateway::ws_handler::normalize_origin(part) {
                Some(origin) if !out.contains(&origin) => out.push(origin),
                Some(_) => {}
                None => warn!(origin = %part, "ignoring invalid terminal origin"),
            }
        }
    };
    if let Ok(raw) = std::env::var("MOBILECLOUD_TERMINAL_ORIGINS") {
        add(&raw);
    }
    if let Ok(public) = std::env::var("MOBILECLOUD_PUBLIC_ORIGIN") {
        add(&public);
    }
    if out.is_empty() {
        for port in [3000, 4173, 5173] {
            for host in ["localhost", "127.0.0.1", "[::1]"] {
                for scheme in ["http", "https"] {
                    let origin = format!("{scheme}://{host}:{port}");
                    if let Some(origin) = terminal_gateway::ws_handler::normalize_origin(&origin) {
                        out.push(origin);
                    }
                }
            }
        }
    }
    out
}

// An empty expected credential never authenticates. Verify a fixed-size MAC so
// matching a prefix of the configured credential gives no comparison signal.
pub(crate) fn token_matches(expected: &[u8], presented: &[u8]) -> bool {
    if expected.is_empty() || presented.is_empty() {
        return false;
    }
    let mut mac =
        HmacSha256::new_from_slice(b"mobilecloud credential comparison v1").expect("valid key");
    let mut actual = mac.clone();
    actual.update(presented);
    mac.update(expected);
    mac.verify_slice(&actual.finalize().into_bytes()).is_ok()
}

fn bearer(headers: &HeaderMap) -> Option<&[u8]> {
    headers
        .get(header::AUTHORIZATION)?
        .as_bytes()
        .strip_prefix(b"Bearer ")
}

/// True when a browser `Origin` refers to the same host that answered.
///
/// The operator API is authenticated by a bearer credential, so a
/// cross-origin page cannot forge a request — but a *same-origin* browser
/// request is legitimate (the CloudShell calls `/terminal/ticket` and the
/// transfer API from the page itself). Rejecting every `Origin` header
/// blocked those calls, so the rule is now "same origin or no browser".
fn same_origin(origin: &str, headers: &HeaderMap) -> bool {
    terminal_gateway::ws_handler::same_origin_as_host(origin, headers)
}

async fn operator_auth(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    operator_auth_inner(state, request, next, Some(OPERATOR_BODY_LIMIT)).await
}

async fn operator_auth_transfer(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    operator_auth_inner(state, request, next, None).await
}

async fn operator_auth_inner(
    state: Arc<AppState>,
    request: Request,
    next: Next,
    inspect_body_limit: Option<usize>,
) -> Response {
    let headers = request.headers();
    if !bearer(headers).is_some_and(|value| token_matches(&state.operator_token, value)) {
        return (
            StatusCode::UNAUTHORIZED,
            "operator bearer credential required",
        )
            .into_response();
    }
    // CSRF boundary for browser callers: the credential is present, so the
    // request is authenticated, but a page on another origin must not be
    // able to spend it.
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !same_origin(origin, headers) {
            return (
                StatusCode::FORBIDDEN,
                "cross-origin request refused for the operator API",
            )
                .into_response();
        }
    }
    // The shield: blocklist, per-IP rate limit, WAF. Standard JSON/control
    // routes inspect up to OPERATOR_BODY_LIMIT (16 KiB); large binary file
    // transfers inspect head + headers without buffering 64 MiB into WAF.
    let (parts, body) = request.into_parts();
    let peer = parts
        .extensions
        .get::<axum::extract::ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    let forwarded_request = match inspect_body_limit {
        Some(limit) => {
            let body_bytes = match axum::body::to_bytes(body, limit).await {
                Ok(bytes) => bytes,
                Err(_) => {
                    return (StatusCode::PAYLOAD_TOO_LARGE, "request body is too large")
                        .into_response();
                }
            };
            match mobilecloud_shield::middleware::evaluate(
                &parts,
                peer,
                shield_state(),
                Some(&body_bytes),
            ) {
                mobilecloud_shield::middleware::Verdict::Allow => {}
                mobilecloud_shield::middleware::Verdict::Blocked { reason } => {
                    warn!(%reason, "shield: blocked by the blocklist");
                    return (StatusCode::FORBIDDEN, "blocked").into_response();
                }
                mobilecloud_shield::middleware::Verdict::RateLimited { retry_after_secs } => {
                    warn!(retry_after_secs, "shield: rate limit exceeded");
                    let mut response =
                        (StatusCode::TOO_MANY_REQUESTS, "too many requests").into_response();
                    if let Ok(value) = header::HeaderValue::from_str(&retry_after_secs.to_string())
                    {
                        response.headers_mut().insert(header::RETRY_AFTER, value);
                    }
                    return response;
                }
                mobilecloud_shield::middleware::Verdict::WafBlocked {
                    rule_id,
                    description,
                } => {
                    warn!(%rule_id, %description, "shield: blocked by the WAF");
                    return (
                        StatusCode::FORBIDDEN,
                        "blocked by the web application firewall",
                    )
                        .into_response();
                }
            }
            axum::extract::Request::from_parts(parts, axum::body::Body::from(body_bytes))
        }
        None => {
            match mobilecloud_shield::middleware::evaluate(&parts, peer, shield_state(), None) {
                mobilecloud_shield::middleware::Verdict::Allow => {}
                mobilecloud_shield::middleware::Verdict::Blocked { reason } => {
                    warn!(%reason, "shield: blocked by the blocklist");
                    return (StatusCode::FORBIDDEN, "blocked").into_response();
                }
                mobilecloud_shield::middleware::Verdict::RateLimited { retry_after_secs } => {
                    warn!(retry_after_secs, "shield: rate limit exceeded");
                    let mut response =
                        (StatusCode::TOO_MANY_REQUESTS, "too many requests").into_response();
                    if let Ok(value) = header::HeaderValue::from_str(&retry_after_secs.to_string())
                    {
                        response.headers_mut().insert(header::RETRY_AFTER, value);
                    }
                    return response;
                }
                mobilecloud_shield::middleware::Verdict::WafBlocked {
                    rule_id,
                    description,
                } => {
                    warn!(%rule_id, %description, "shield: blocked by the WAF");
                    return (
                        StatusCode::FORBIDDEN,
                        "blocked by the web application firewall",
                    )
                        .into_response();
                }
            }
            axum::extract::Request::from_parts(parts, body)
        }
    };

    let mut response = next.run(forwarded_request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

fn verify_github_signature(secret: &[u8], body: &[u8], signature: &str) -> bool {
    if secret.is_empty() {
        return false;
    }
    let Some(provided) = signature
        .strip_prefix("sha256=")
        .and_then(|value| hex::decode(value).ok())
    else {
        return false;
    };
    let mut mac = HmacSha256::new_from_slice(secret).expect("valid key length");
    mac.update(body);
    mac.verify_slice(&provided).is_ok()
}

#[derive(serde::Deserialize)]
struct PushPayload {
    repository: RepoInfo,
    #[serde(rename = "ref")]
    git_ref: String,
    after: String,
    #[serde(default)]
    deleted: bool,
}

#[derive(serde::Deserialize)]
struct RepoInfo {
    full_name: String,
}

fn preview_disabled() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        "trusted local preview builds are disabled",
    )
        .into_response()
}

async fn github_webhook(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if !state.preview_enabled() || state.webhook_secret.is_empty() {
        return preview_disabled();
    }
    let signature = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if headers.contains_key(header::ORIGIN)
        || !verify_github_signature(&state.webhook_secret, &body, signature)
    {
        return (StatusCode::UNAUTHORIZED, "invalid webhook signature").into_response();
    }
    if !headers.get("x-github-event").is_some_and(|v| v == "push") {
        return (StatusCode::OK, "non-push event ignored").into_response();
    }
    let Ok(payload) = serde_json::from_slice::<PushPayload>(&body) else {
        return (StatusCode::BAD_REQUEST, "invalid push payload").into_response();
    };
    if payload.deleted {
        return (StatusCode::OK, "branch deleted; ignored").into_response();
    }
    let Some(branch) = payload.git_ref.strip_prefix("refs/heads/") else {
        return (StatusCode::OK, "non-branch event ignored").into_response();
    };
    let Some((project, _)) = state.projects.iter().find(|(_, configured)| {
        configured
            .repository
            .eq_ignore_ascii_case(&payload.repository.full_name)
            && configured.branch == branch
    }) else {
        return (
            StatusCode::FORBIDDEN,
            "repository/ref is not configured for local preview",
        )
            .into_response();
    };
    if !git_cloner::valid_commit(&payload.after) {
        return (StatusCode::BAD_REQUEST, "invalid commit").into_response();
    }
    let project = project.clone();
    match queue_build(
        state,
        project,
        Some(payload.after),
        "git:push".into(),
        false,
    ) {
        Ok(()) => (StatusCode::ACCEPTED, "trusted preview build queued").into_response(),
        Err(response) => response,
    }
}

#[derive(serde::Deserialize)]
struct AgentDeployRequest {
    project: String,
    clone_url: String,
    #[serde(default = "default_branch")]
    branch: String,
    commit: Option<String>,
    agent_id: Option<String>,
}

fn default_branch() -> String {
    "main".into()
}

fn parse_json<T>(body: Result<Json<T>, JsonRejection>) -> Result<T, Response> {
    body.map(|Json(payload)| payload)
        .map_err(|e| (e.status(), "invalid JSON request").into_response())
}

async fn agent_deploy(
    State(state): State<Arc<AppState>>,
    body: Result<Json<AgentDeployRequest>, JsonRejection>,
) -> Response {
    if !state.preview_enabled() {
        return preview_disabled();
    }
    let payload = match parse_json(body) {
        Ok(payload) => payload,
        Err(response) => return response,
    };
    let configured = match project_config(&state, &payload.project) {
        Ok(config) => config,
        Err(response) => return response,
    };
    // Never fetch a URL supplied by a request, even if the caller is an operator.
    let canonical = configured.clone_url();
    if (payload.clone_url != canonical
        && Some(payload.clone_url.as_str()) != canonical.strip_suffix(".git"))
        || payload.branch != configured.branch
    {
        return (
            StatusCode::FORBIDDEN,
            "repository/ref is not configured for local preview",
        )
            .into_response();
    }
    if payload
        .commit
        .as_deref()
        .is_some_and(|id| !git_cloner::valid_commit(id))
    {
        return (StatusCode::BAD_REQUEST, "invalid commit").into_response();
    }
    let agent_id = payload.agent_id.as_deref().unwrap_or("generic");
    if agent_id.is_empty()
        || agent_id.len() > 64
        || !agent_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
    {
        return (StatusCode::BAD_REQUEST, "invalid agent ID").into_response();
    }
    let trigger = format!("agent:{agent_id}");
    let project = payload.project;
    if let Err(response) = queue_build(
        state,
        project.clone(),
        payload.commit,
        trigger.clone(),
        true,
    ) {
        return response;
    }
    (
        StatusCode::ACCEPTED,
        Json(serde_json::json!({
            "status": "queued", "project": project, "branch": payload.branch,
            "trigger": trigger, "logs_url": format!("/logs/{project}"),
            "message": "trusted preview build queued"
        })),
    )
        .into_response()
}

fn queue_build(
    state: Arc<AppState>,
    project: String,
    commit: Option<String>,
    trigger: String,
    agent: bool,
) -> Result<(), Response> {
    let permit = state.build_slot.clone().try_acquire_owned().map_err(|_| {
        (
            StatusCode::TOO_MANY_REQUESTS,
            "preview builder busy; retry later",
        )
            .into_response()
    })?;
    state.builds_total.fetch_add(1, Ordering::Relaxed);
    if agent {
        state.agent_builds_total.fetch_add(1, Ordering::Relaxed);
    }
    tokio::spawn(async move {
        let _permit = permit;
        if let Err(e) = run_build_pipeline(&state, &project, commit, trigger).await {
            warn!(%project, "trusted preview build failed");
            state.log_line(&project, format!("[Deploy] FAILED: {e:#}"));
        }
    });
    Ok(())
}

async fn run_build_pipeline(
    state: &Arc<AppState>,
    project: &str,
    expected: Option<String>,
    trigger: String,
) -> anyhow::Result<()> {
    let config = &state.projects[project];
    let branch = config.branch.clone();
    let fetch_branch = branch.clone();
    let url = config.clone_url();
    // Building the repository runs that repository's own build script. It is
    // the operator's decision, so it is made explicitly.
    let may_execute = config.allow_repository_execution
        || std::env::var("MOBILECLOUD_ALLOW_REPO_EXECUTION")
            .ok()
            .is_some_and(|value| value == "1" || value.eq_ignore_ascii_case("true"));
    let home = state.home.clone();
    let (checkout, commit) = tokio::task::spawn_blocking(move || {
        git_cloner::shallow_fetch(&home, &url, &fetch_branch, expected.as_deref())
    })
    .await??;
    let source_dir = checkout.path();
    let preset = framework_detector::detect(source_dir)?;
    anyhow::ensure!(
        preset.runtime == framework_detector::RuntimeKind::Static,
        "unsupported preview target: only static builds are supported"
    );
    state.log_line(project, format!("[Build] {} ({commit})", preset.name));
    if !may_execute {
        // The repository is analysed — its framework is detected and its
        // commit is pinned — but its code is not run. Executing it is the
        // operator's explicit decision.
        state.log_line(
            project,
            "[Build] SKIPPED: this project may not execute its own build script. \
             Set \"allow_repository_execution\": true for the project, or \
             MOBILECLOUD_ALLOW_REPO_EXECUTION=1 for every project."
                .to_string(),
        );
        anyhow::bail!(
            "project '{project}' may not execute its own build script \
             (set allow_repository_execution for the project, or \
             MOBILECLOUD_ALLOW_REPO_EXECUTION=1)"
        );
    }
    state.log_line(
        project,
        "[Build] WARNING: the build runs this repository's own build script as the engine user. \
         It is not isolated from the engine's files, network or credentials."
            .to_string(),
    );
    bun_runner::install(state, project, source_dir, &preset).await?;
    bun_runner::build(state, project, source_dir, &preset).await?;

    let state_for_promote = state.clone();
    let record = DeployRecord {
        project: project.into(),
        deploy_id: String::new(),
        commit,
        branch,
        framework: preset.name.into(),
        built_at: now_secs(),
        ttfb_hint_ms: None,
        trigger_source: Some(trigger),
    };
    let id = tokio::task::spawn_blocking(move || {
        atomic_promoter::promote(
            &state_for_promote.deployments,
            record,
            &checkout,
            preset.output_dir,
        )
    })
    .await??;
    state.log_line(project, format!("[Deploy] Static preview active: {id}"));
    Ok(())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn project_config<'a>(state: &'a AppState, project: &str) -> Result<&'a PreviewProject, Response> {
    if !builder::valid_project(project) {
        return Err((StatusCode::BAD_REQUEST, "invalid project identifier").into_response());
    }
    state
        .projects
        .get(project)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown preview project").into_response())
}

#[derive(serde::Deserialize)]
struct RollbackRequest {
    project: String,
    deploy_id: String,
}

async fn rollback_deployment(
    State(state): State<Arc<AppState>>,
    body: Result<Json<RollbackRequest>, JsonRejection>,
) -> Response {
    let RollbackRequest { project, deploy_id } = match parse_json(body) {
        Ok(payload) => payload,
        Err(response) => return response,
    };
    if let Err(response) = project_config(&state, &project) {
        return response;
    }
    if !builder::valid_deploy_id(&deploy_id) {
        return (StatusCode::BAD_REQUEST, "invalid deployment identifier").into_response();
    }
    let store_state = state.clone();
    let p = project.clone();
    let id = deploy_id.clone();
    match tokio::task::spawn_blocking(move || store_state.deployments.rollback(&p, &id)).await {
        Ok(Ok(Some(record))) => {
            state.log_line(
                &project,
                format!("[Rollback] Active deployment: {deploy_id}"),
            );
            Json(serde_json::json!({"status": "success", "project": project, "active_deploy_id": deploy_id, "record": record})).into_response()
        }
        Ok(Ok(None)) => (
            StatusCode::NOT_FOUND,
            "deployment artifact not found in this project",
        )
            .into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "rollback could not be completed",
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
struct CacheRevalidateRequest {
    project: String,
    /// Optional source filter: only cached transforms whose recorded source
    /// URL contains this value are evicted.
    #[serde(default)]
    tag: Option<String>,
}

async fn cache_revalidate(
    State(state): State<Arc<AppState>>,
    body: Result<Json<CacheRevalidateRequest>, JsonRejection>,
) -> Response {
    let payload = match parse_json(body) {
        Ok(payload) => payload,
        Err(response) => return response,
    };
    if let Err(response) = project_config(&state, &payload.project) {
        return response;
    }
    let cache_root = state.cache.clone();
    let project = payload.project.clone();
    let tag = payload.tag.clone();
    let result = tokio::task::spawn_blocking(move || {
        proxy::image_optimizer::purge(&cache_root, &project, tag.as_deref())
    })
    .await;
    match result {
        Ok(Ok(purged)) => Json(serde_json::json!({
            "project": payload.project, "purged": purged, "revalidated": true
        }))
        .into_response(),
        Ok(Err(e)) => {
            error!(project = %payload.project, error = %e, "cache revalidation failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "cache revalidation failed",
            )
                .into_response()
        }
        Err(e) => {
            error!(project = %payload.project, error = %e, "cache revalidation task failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "cache revalidation failed",
            )
                .into_response()
        }
    }
}

async fn get_project_deployments(
    State(state): State<Arc<AppState>>,
    Path(project): Path<String>,
) -> Response {
    if let Err(response) = project_config(&state, &project) {
        return response;
    }
    let p = project.clone();
    match tokio::task::spawn_blocking(move || state.deployments.read(&p)).await {
        Ok(Ok(snapshot)) => Json(serde_json::json!({
            "project": project, "total": snapshot.history.len(),
            "active_deploy_id": snapshot.active, "deployments": snapshot.history
        }))
        .into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "deployment history unavailable",
        )
            .into_response(),
    }
}

async fn healthz() -> impl IntoResponse {
    Json(serde_json::json!({"status": "ok"}))
}

async fn metrics(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let body = format!(
        "# TYPE mobilecloud_requests_total counter\nmobilecloud_requests_total {}\n\
         # TYPE mobilecloud_builds_total counter\nmobilecloud_builds_total {}\n\
         # TYPE mobilecloud_agent_builds_total counter\nmobilecloud_agent_builds_total {}\n",
        state.requests_total.load(Ordering::Relaxed),
        state.builds_total.load(Ordering::Relaxed),
        state.agent_builds_total.load(Ordering::Relaxed),
    );
    ([(header::CONTENT_TYPE, "text/plain; version=0.0.4")], body)
}

async fn build_logs_sse(
    State(state): State<Arc<AppState>>,
    Path(project): Path<String>,
) -> Response {
    if let Err(response) = project_config(&state, &project) {
        return response;
    }
    let stream = tokio_stream::wrappers::BroadcastStream::new(state.logs[&project].subscribe())
        .map(|item| {
            Ok::<_, std::convert::Infallible>(match item {
                Ok(line) => Event::default().data(line),
                Err(_) => Event::default().data("[Logs] Some lines were dropped"),
            })
        });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

fn operator_router(state: Arc<AppState>) -> Router {
    let protected_api = Router::new()
        .route("/api/v1/deploy/agent", post(agent_deploy))
        .route("/api/v1/deploy/rollback", post(rollback_deployment))
        .route("/api/v1/cache/revalidate", post(cache_revalidate))
        .route("/api/v1/deployments/:project", get(get_project_deployments))
        .route("/metrics", get(metrics))
        .route("/logs/:project", get(build_logs_sse))
        .route("/terminal/ticket", post(terminal_gateway::issue_ticket))
        .route_layer(middleware::from_fn_with_state(state.clone(), operator_auth));
    let protected_transfer = terminal_gateway::transfer_router().route_layer(
        middleware::from_fn_with_state(state.clone(), operator_auth_transfer),
    );
    let standard = Router::new()
        .merge(protected_api)
        .route(
            "/webhook/github",
            post(github_webhook).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route("/healthz", get(healthz))
        .merge(terminal_gateway::router())
        .layer(DefaultBodyLimit::max(16 * 1024));
    Router::new()
        .merge(standard)
        .merge(protected_transfer)
        .with_state(state)
}

fn parse_trusted_proxies(raw: Option<&str>) -> HashSet<std::net::IpAddr> {
    let mut set = HashSet::new();
    let Some(raw) = raw else {
        return set;
    };
    for token in raw.split([',', ' ', '\t', '\n', '\r']) {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(ip) = trimmed.parse::<std::net::IpAddr>() {
            set.insert(ip);
        } else {
            warn!(entry = %trimmed, "shield: ignoring invalid MOBILECLOUD_SHIELD_TRUSTED_PROXIES entry");
        }
    }
    set
}

/// The shield's state for this deployment.
///
/// The WAF, the per-IP rate limiter and the IP blocklist are only protection if
/// something applies them, so the engine applies them to both of its
/// listeners. The rate limit is generous by default — the console, the CLI and
/// the tunnel client all talk to the operator API — and it is configurable.
pub(crate) fn shield_state() -> &'static mobilecloud_shield::middleware::ShieldState {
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
        let blocklist = Blocklist::new();
        if let Ok(path) = std::env::var("MOBILECLOUD_SHIELD_BLOCKLIST") {
            if let Err(error) = blocklist.load_from_file(std::path::Path::new(&path)) {
                warn!(%path, %error, "shield: could not load the blocklist");
            }
        }
        let trusted_proxies = parse_trusted_proxies(
            std::env::var("MOBILECLOUD_SHIELD_TRUSTED_PROXIES")
                .ok()
                .as_deref(),
        );
        ShieldState {
            blocklist,
            rate_limiter: limiter,
            waf: Arc::new(WafEngine::with_defaults()),
            trusted_proxies: Arc::new(trusted_proxies),
        }
    })
}

fn ensure_shield_cleanup_started() {
    static CLEANUP_STARTED: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if tokio::runtime::Handle::try_current().is_ok()
        && !CLEANUP_STARTED.swap(true, Ordering::SeqCst)
    {
        shield_state().rate_limiter.start_cleanup_task();
    }
}

/// The peer address of a request, when the server attached it.
#[allow(dead_code)]
fn request_peer(req: &axum::extract::Request) -> Option<SocketAddr> {
    req.extensions()
        .get::<axum::extract::ConnectInfo<SocketAddr>>()
        .map(|info| info.0)
}

fn deployment_router(state: Arc<AppState>) -> Router {
    // A project token or the operator token is required. A single-project
    // engine is public only when MOBILECLOUD_DEPLOYMENT_PUBLIC=1, and only
    // for the host it was configured with.
    Router::new()
        .fallback(proxy_handler)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            deployment_auth,
        ))
        .with_state(state)
}

fn loopback_bind(name: &str, default: &str) -> anyhow::Result<SocketAddr> {
    let bind: SocketAddr = std::env::var(name)
        .unwrap_or_else(|_| default.into())
        .parse()
        .map_err(|_| anyhow::anyhow!("{name} must be a numeric loopback socket address"))?;
    anyhow::ensure!(bind.ip().is_loopback(), "{name} must bind to loopback");
    Ok(bind)
}

fn main() -> anyhow::Result<()> {
    // SAFETY: these libgit2 process-wide limits are set at entry, before any
    // worker threads or concurrent libgit2 operations exist.
    unsafe {
        git2::opts::set_server_connect_timeout_in_milliseconds(10_000)?;
        git2::opts::set_server_timeout_in_milliseconds(30_000)?;
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run())
}

async fn run() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let home = std::env::var("MOBILECLOUD_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/var/mobilecloud"));
    let projects = match std::env::var("MOBILECLOUD_PREVIEW_PROJECTS") {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|_| anyhow::anyhow!("invalid MOBILECLOUD_PREVIEW_PROJECTS JSON"))?,
        Err(std::env::VarError::NotPresent) => HashMap::new(),
        Err(_) => anyhow::bail!("invalid MOBILECLOUD_PREVIEW_PROJECTS encoding"),
    };
    let mut state = AppState::new(home, projects)?;
    state.trusted_preview = env_flag("MOBILECLOUD_TRUSTED_LOCAL_PREVIEW");
    state.operator_token = credential("MOBILECLOUD_OPERATOR_TOKEN");
    state.webhook_secret = credential("MOBILECLOUD_WEBHOOK_SECRET");
    let terminal_token = credential("MOBILECLOUD_TERMINAL_TOKEN");
    let dashboard_token = credential("MOBILECLOUD_BUILDER_TOKEN");
    let secrets = [
        &state.operator_token,
        &state.webhook_secret,
        &terminal_token,
        &dashboard_token,
    ];
    for (index, secret) in secrets.iter().enumerate() {
        anyhow::ensure!(
            secret.is_empty() || !secrets[..index].contains(secret),
            "engine credentials must be distinct"
        );
    }
    if env_flag("MOBILECLOUD_ENABLE_LOCAL_TERMINAL") {
        state.terminal_token = terminal_token;
    }
    state.terminal_origins = terminal_origins();
    if state.terminal_token.is_empty() {
        info!("local terminal disabled (set MOBILECLOUD_ENABLE_LOCAL_TERMINAL=1 and MOBILECLOUD_TERMINAL_TOKEN)");
    } else {
        info!(
            origins = %state.terminal_origins.join(","),
            "browser CloudShell enabled with one-use tickets"
        );
    }
    if state.preview_enabled() {
        warn!("trusted local preview enabled: builds run as the engine user, with no sandbox or tenant isolation");
    }
    let state = Arc::new(state);
    ensure_shield_cleanup_started();
    let control =
        tokio::net::TcpListener::bind(loopback_bind("MOBILECLOUD_BIND", "127.0.0.1:3000")?).await?;
    let deploy =
        tokio::net::TcpListener::bind(loopback_bind("MOBILECLOUD_DEPLOY_BIND", "127.0.0.1:3001")?)
            .await?;
    info!(operator = %control.local_addr()?, deployments = %deploy.local_addr()?, "engine listening on loopback");
    if env_flag("MOBILECLOUD_ENABLE_LOCAL_SSH") {
        terminal_gateway::start_ssh_server(state.clone()).await;
    }
    let (shutdown, _) = tokio::sync::watch::channel(false);
    let mut control_shutdown = shutdown.subscribe();
    let mut deploy_shutdown = shutdown.subscribe();
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = shutdown.send(true);
    });
    tokio::try_join!(
        axum::serve(
            control,
            operator_router(state.clone()).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = control_shutdown.changed().await;
        }),
        axum::serve(
            deploy,
            deployment_router(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = deploy_shutdown.changed().await;
        }),
    )?;
    Ok(())
}

fn deployment_path(path: &str) -> bool {
    // Normalize separators and percent escapes for this deny check only. The
    // deployment router never merges or forwards to the operator router.
    let mut decoded = Vec::with_capacity(path.len());
    let mut bytes = path.as_bytes().iter().copied();
    while let Some(byte) = bytes.next() {
        let byte = if byte == b'%' {
            let (Some(a), Some(b)) = (bytes.next(), bytes.next()) else {
                return false;
            };
            let Ok([byte]) = <[u8; 1]>::try_from(hex::decode([a, b]).unwrap_or_default()) else {
                return false;
            };
            byte
        } else {
            byte
        };
        if byte.is_ascii_control() || byte == b'%' {
            return false;
        }
        decoded.push(byte.to_ascii_lowercase());
    }
    let mut parts = decoded
        .split(|b| *b == b'/' || *b == b'\\')
        .filter(|part| !part.is_empty());
    if !decoded.starts_with(b"/") || parts.clone().any(|p| p == b"." || p == b"..") {
        return false;
    }
    match parts.next() {
        Some(b"api") => parts.next() != Some(b"v1"),
        Some(b"webhook" | b"terminal" | b"logs" | b"healthz" | b"metrics") => false,
        _ => true,
    }
}

async fn proxy_handler(State(state): State<Arc<AppState>>, request: Request) -> Response {
    if !deployment_path(request.uri().path()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<Authority>().ok());
    let Some((project, _)) = host.as_ref().and_then(|host| {
        state.projects.iter().find(|(_, p)| {
            p.host
                .as_deref()
                .is_some_and(|configured| configured.eq_ignore_ascii_case(host.host()))
        })
    }) else {
        return (StatusCode::NOT_FOUND, "unknown deployment host").into_response();
    };
    // Dynamic image route: served from the content-addressed transform cache.
    if request.uri().path() == "/_mobilecloud/image" {
        return image_response(&state, project, request).await;
    }
    let Ok(permit) = state.deployment_slots.clone().try_acquire_owned() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "deployment listener busy").into_response();
    };
    match proxy::router::route_request(&state, project, request, permit).await {
        Ok(response) => response,
        Err(proxy::router::RouterError::NoDeployment) => {
            (StatusCode::SERVICE_UNAVAILABLE, "no live deployment").into_response()
        }
        Err(e) => {
            error!(%project, error = %e, "deployment routing failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "deployment routing failed",
            )
                .into_response()
        }
    }
}

/// Serve `/_mobilecloud/image` from the active deployment's policy manifest and
/// the project's content-addressed transform cache.
async fn image_response(state: &Arc<AppState>, project: &str, request: Request) -> Response {
    let query = request.uri().query().unwrap_or_default().to_owned();
    let accept = request
        .headers()
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let output = match state.deployments.active_output(project) {
        Ok(Some(output)) => output,
        Ok(None) => return (StatusCode::SERVICE_UNAVAILABLE, "no live deployment").into_response(),
        Err(e) => {
            error!(%project, error = %e, "image route: deployment store unavailable");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "deployment routing failed",
            )
                .into_response();
        }
    };
    let cache_root = proxy::image_optimizer::cache_dir_for(&state.cache, project);
    match proxy::image_optimizer::handle_image_request(cache_root, output, &query, &accept).await {
        Ok(response) => response,
        Err(proxy::image_optimizer::ImageError::BadRequest) => {
            (StatusCode::BAD_REQUEST, "invalid image request").into_response()
        }
        Err(proxy::image_optimizer::ImageError::ForbiddenSource) => {
            (StatusCode::FORBIDDEN, "image source not permitted").into_response()
        }
        Err(proxy::image_optimizer::ImageError::ForbiddenDimensions) => {
            (StatusCode::FORBIDDEN, "image dimensions not permitted").into_response()
        }
        Err(proxy::image_optimizer::ImageError::TransformUnavailable) => {
            (StatusCode::NOT_IMPLEMENTED, "image transform unavailable").into_response()
        }
        Err(e) => {
            error!(%project, error = %e, "image transform failed");
            (StatusCode::INTERNAL_SERVER_ERROR, "image transform failed").into_response()
        }
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
    info!("shutdown signal received; draining connections");
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const AGENT_PATH: &str = "/api/v1/deploy/agent";
    const AGENT_BODY: &str =
        r#"{"project":"demo","clone_url":"https://github.com/example/demo.git"}"#;
    const AUTH: &str = "Authorization: Bearer operator-test\r\n";

    fn test_state(dir: &std::path::Path) -> AppState {
        let mut state = AppState::new(
            dir.to_owned(),
            HashMap::from([(
                "demo".into(),
                PreviewProject {
                    repository: "example/demo".into(),
                    branch: "main".into(),
                    host: Some("demo.example.test".into()),
                    allow_repository_execution: false,
                },
            )]),
        )
        .unwrap();
        state.operator_token = b"operator-test".to_vec();
        state.webhook_secret = b"webhook-test".to_vec();
        state
    }

    async fn request(
        router: Router,
        method: &str,
        path: &str,
        extra_headers: &str,
        body: &str,
    ) -> (u16, String) {
        request_host(
            router,
            method,
            path,
            "demo.example.test",
            extra_headers,
            body,
        )
        .await
    }

    async fn request_host(
        router: Router,
        method: &str,
        path: &str,
        host: &str,
        extra_headers: &str,
        body: &str,
    ) -> (u16, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let mut socket = tokio::net::TcpStream::connect(addr).await.unwrap();
        let raw = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra_headers}\r\n{body}", body.len());
        socket.write_all(raw.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            socket.read_to_end(&mut response),
        )
        .await
        .unwrap()
        .unwrap();
        server.abort();
        let response = String::from_utf8(response).unwrap();
        (
            response.split_whitespace().nth(1).unwrap().parse().unwrap(),
            response,
        )
    }

    #[tokio::test]
    async fn terminal_ticket_endpoint_is_operator_only_and_single_use() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = test_state(dir.path());
        state.terminal_token = b"terminal-test".to_vec();
        let state = Arc::new(state);
        let router = operator_router(state.clone());

        let (status, _) = request(router.clone(), "POST", "/terminal/ticket", "", "").await;
        assert_eq!(
            status, 401,
            "ticket minting must require the operator token"
        );

        let (status, raw) = request(router, "POST", "/terminal/ticket", AUTH, "").await;
        assert_eq!(status, 200);
        let body = raw.split("\r\n\r\n").nth(1).unwrap_or_default();
        let payload: serde_json::Value = serde_json::from_str(body).unwrap();
        let ticket = payload["ticket"].as_str().expect("ticket field");
        assert_eq!(ticket.len(), 64);
        assert!(state.terminal_tickets.redeem(ticket));
        assert!(
            !state.terminal_tickets.redeem(ticket),
            "tickets are one-use"
        );
    }

    #[tokio::test]
    async fn transfer_routes_stay_inside_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(test_state(dir.path()));
        let router = operator_router(state.clone());

        // Every transfer route is behind the operator credential.
        for (method, path) in [
            ("GET", "/api/v1/terminal/files?path="),
            ("POST", "/api/v1/terminal/upload?path=notes.txt"),
            ("GET", "/api/v1/terminal/download?path=notes.txt"),
            ("POST", "/api/v1/preview/session?port=5173"),
        ] {
            let (status, _) = request(router.clone(), method, path, "", "").await;
            assert_eq!(status, 401, "{method} {path}");
        }

        // A file can be written and read back.
        let (status, _) = request(
            router.clone(),
            "POST",
            "/api/v1/terminal/upload?path=notes.txt",
            AUTH,
            "hello terminal",
        )
        .await;
        assert_eq!(status, 200);
        let (status, raw) = request(
            router.clone(),
            "GET",
            "/api/v1/terminal/download?path=notes.txt",
            AUTH,
            "",
        )
        .await;
        assert_eq!(status, 200);
        assert!(raw.ends_with("hello terminal"));

        // A traversal out of the workspace is refused, not silently clamped.
        let (status, _) = request(
            router.clone(),
            "GET",
            "/api/v1/terminal/download?path=../../etc/passwd",
            AUTH,
            "",
        )
        .await;
        assert_eq!(status, 400);
    }

    #[tokio::test]
    async fn preview_sessions_are_bound_to_one_port() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(test_state(dir.path()));
        let router = operator_router(state.clone());

        let (status, raw) = request(
            router.clone(),
            "POST",
            "/api/v1/preview/session?port=5173",
            AUTH,
            "",
        )
        .await;
        assert_eq!(status, 200);
        let body = raw.split("\r\n\r\n").nth(1).unwrap_or_default();
        let payload: serde_json::Value = serde_json::from_str(body).unwrap();
        let url = payload["url"].as_str().expect("url field");
        assert!(url.starts_with("/preview/5173/?token="));

        let token = url.rsplit("token=").next().unwrap_or_default();
        assert!(state.preview_sessions.allows(token, 5173));
        assert!(
            !state.preview_sessions.allows(token, 3000),
            "a preview session must not open another port"
        );

        // The engine's own ports are never previewable.
        let (status, _) = request(
            router,
            "POST",
            "/api/v1/preview/session?port=2222",
            AUTH,
            "",
        )
        .await;
        assert_eq!(status, 400);
    }

    #[tokio::test]
    async fn private_operator_routes_authenticate_before_reading_payload() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(test_state(dir.path()));
        let router = operator_router(state);
        for (method, path) in [
            ("POST", AGENT_PATH),
            ("POST", "/api/v1/deploy/rollback"),
            ("POST", "/api/v1/cache/revalidate"),
            ("POST", "/terminal/ticket"),
            ("GET", "/logs/demo"),
            ("GET", "/api/v1/deployments/demo"),
            ("GET", "/metrics"),
        ] {
            let (status, _) = request(router.clone(), method, path, "", "").await;
            assert_eq!(status, 401, "{method} {path}");
        }
        assert_eq!(
            request(
                router.clone(),
                "GET",
                "/api/v1/deployments/demo",
                "Authorization: Bearer webhook-test\r\n",
                ""
            )
            .await
            .0,
            401
        );
        // A browser request that carries a valid credential but a foreign
        // Origin is refused before the handler runs.
        assert_eq!(
            request(
                router.clone(),
                "GET",
                "/api/v1/deployments/demo",
                &format!("{AUTH}Origin: https://example.test\r\n"),
                ""
            )
            .await
            .0,
            403
        );
        // The same call from the page's own origin is allowed, which is what
        // the browser CloudShell does when it redeems a terminal ticket.
        assert_eq!(
            request(
                router.clone(),
                "GET",
                "/api/v1/deployments/demo",
                &format!("{AUTH}Origin: http://demo.example.test\r\n"),
                ""
            )
            .await
            .0,
            200
        );
        let (status, response) =
            request(router.clone(), "GET", "/api/v1/deployments/demo", AUTH, "").await;
        assert_eq!(status, 200);
        assert!(response.contains("cache-control: no-store"));
        assert_eq!(
            request(
                router.clone(),
                "GET",
                "/api/v1/deployments/unknown",
                AUTH,
                ""
            )
            .await
            .0,
            404
        );
        assert_eq!(
            request(
                router.clone(),
                "POST",
                "/api/v1/deploy/rollback",
                AUTH,
                r#"{"project":"demo","deploy_id":"invalid"}"#
            )
            .await
            .0,
            400
        );
        // Cache revalidation now performs real eviction (an empty cache reports
        // zero purged) rather than the former 501 stub.
        let (status, body) = request(
            router,
            "POST",
            "/api/v1/cache/revalidate",
            AUTH,
            r#"{"project":"demo","tag":"test"}"#,
        )
        .await;
        assert_eq!(status, 200);
        assert!(body.contains("\"revalidated\":true"), "{body}");
        assert!(body.contains("\"purged\":0"), "{body}");
    }

    #[tokio::test]
    async fn builds_require_opt_in_and_match_the_local_allowlist() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = test_state(dir.path());
        let after = "0123456789abcdef0123456789abcdef01234567";
        let push = format!(
            r#"{{"repository":{{"full_name":"example/demo"}},"ref":"refs/heads/main","after":"{after}"}}"#
        );
        let mut mac = HmacSha256::new_from_slice(&state.webhook_secret).unwrap();
        mac.update(push.as_bytes());
        let signed = format!(
            "X-GitHub-Event: push\r\nX-Hub-Signature-256: sha256={}\r\n",
            hex::encode(mac.finalize().into_bytes())
        );
        let router = operator_router(Arc::new(test_state(dir.path())));
        assert_eq!(
            request(router.clone(), "POST", AGENT_PATH, AUTH, AGENT_BODY)
                .await
                .0,
            503
        );
        assert_eq!(
            request(router, "POST", "/webhook/github", &signed, &push)
                .await
                .0,
            503
        );

        state.trusted_preview = true;
        // Prove valid requests reach the queue boundary without doing a network fetch.
        let _permit = state.build_slot.clone().try_acquire_owned().unwrap();
        let router = operator_router(Arc::new(state));
        assert_eq!(
            request(router.clone(), "POST", AGENT_PATH, AUTH, AGENT_BODY)
                .await
                .0,
            429
        );
        assert_eq!(
            request(router.clone(), "POST", "/webhook/github", &signed, &push)
                .await
                .0,
            429
        );
        assert_eq!(
            request(router.clone(), "POST", "/webhook/github", "", &push)
                .await
                .0,
            401
        );
        let (status, response) = request(
            router,
            "POST",
            AGENT_PATH,
            AUTH,
            &AGENT_BODY.replace("example/demo", "example/other"),
        )
        .await;
        assert_eq!(status, 403);
        assert!(!response.contains("example/other"));
    }

    #[tokio::test]
    async fn deployment_listener_serves_only_static_routes_on_configured_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(test_state(dir.path()));
        let checkout = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(checkout.path().join("dist/api")).unwrap();
        std::fs::write(checkout.path().join("dist/api/example.txt"), "public asset").unwrap();
        atomic_promoter::promote(
            &state.deployments,
            DeployRecord {
                project: "demo".into(),
                deploy_id: String::new(),
                commit: "commit".into(),
                branch: "main".into(),
                framework: "static".into(),
                built_at: 1,
                ttfb_hint_ms: None,
                trigger_source: None,
            },
            &checkout,
            "dist",
        )
        .unwrap();
        let router = deployment_router(state.clone());
        for path in [
            "/logs/demo",
            "/terminal/ws",
            "/webhook/github",
            "/healthz",
            "/metrics",
            "/api/v1/deployments/demo",
        ] {
            assert_eq!(
                request(router.clone(), "GET", path, AUTH, "").await.0,
                404,
                "{path}"
            );
        }
        assert_eq!(
            request_host(
                router.clone(),
                "GET",
                "/api/example.txt",
                "unconfigured.example.test",
                "",
                ""
            )
            .await
            .0,
            404
        );
        assert_eq!(
            request(router.clone(), "GET", "/api/example.txt", "", "")
                .await
                .0,
            401,
            "a single-project engine is not public unless MOBILECLOUD_DEPLOYMENT_PUBLIC=1"
        );
        let (status, response) = request(router, "GET", "/api/example.txt", AUTH, "").await;
        assert_eq!(status, 200);
        assert!(response.ends_with("public asset"));
        assert_eq!(
            request(operator_router(state), "GET", "/api/example.txt", "", "")
                .await
                .0,
            404
        );
    }

    #[test]
    fn route_table_cache_reuses_matching_deployments_only() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        let checkout = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(checkout.path().join("dist")).unwrap();
        std::fs::write(checkout.path().join("dist/index.html"), "cached v1").unwrap();
        let promote = |commit: &str| {
            atomic_promoter::promote(
                &state.deployments,
                DeployRecord {
                    project: "demo".into(),
                    deploy_id: String::new(),
                    commit: commit.into(),
                    branch: "main".into(),
                    framework: "static".into(),
                    built_at: 1,
                    ttfb_hint_ms: None,
                    trigger_source: None,
                },
                &checkout,
                "dist",
            )
            .unwrap()
        };
        let first = promote("c1");
        let (id, output) = state.deployments.active("demo").unwrap().unwrap();
        assert_eq!(id, first);
        let cached = state.route_table("demo", &id, output.clone()).unwrap();
        let again = state.route_table("demo", &id, output).unwrap();
        assert!(
            Arc::ptr_eq(&cached, &again),
            "the same deployment id must reuse the compiled route table"
        );

        // A new content-addressed id must recompile rather than serve stale routes.
        std::fs::write(checkout.path().join("dist/index.html"), "cached v2").unwrap();
        let second = promote("c2");
        assert_ne!(first, second);
        let (next_id, next_output) = state.deployments.active("demo").unwrap().unwrap();
        let refreshed = state.route_table("demo", &next_id, next_output).unwrap();
        assert!(!Arc::ptr_eq(&cached, &refreshed));
    }

    #[test]
    fn identifiers_and_reserved_segments_are_canonical() {
        assert!(builder::valid_project("operator-demo1"));
        assert!(!builder::valid_project("demo/app"));
        assert!(!builder::valid_project("COM1"));
        assert!(!builder::valid_project("com1"));
        assert!(builder::valid_deploy_id("dpl_0123456789abcdef01234567"));
        assert!(!builder::valid_deploy_id("dpl_012345"));
        assert!(!deployment_path("/api/v1"));
        assert!(!deployment_path("/logs/%64emo"));
        assert!(!deployment_path("/healthz/"));
        assert!(deployment_path("/api/demo"));
        assert!(deployment_path("/docs/healthz"));
    }

    #[tokio::test]
    async fn transfer_upload_above_16kb_succeeds_while_api_remains_capped() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(test_state(dir.path()));
        let router = operator_router(state.clone());

        let payload = "x".repeat(32 * 1024);
        assert_eq!(
            request(
                router.clone(),
                "POST",
                "/api/v1/terminal/upload?path=large.txt",
                "",
                &payload
            )
            .await
            .0,
            401
        );
        assert_eq!(
            request(
                router.clone(),
                "POST",
                "/api/v1/terminal/upload?path=large.txt",
                AUTH,
                &payload
            )
            .await
            .0,
            200
        );
        let (_, downloaded) = request(
            router.clone(),
            "GET",
            "/api/v1/terminal/download?path=large.txt",
            AUTH,
            "",
        )
        .await;
        assert!(downloaded.ends_with(&payload));

        // Normal JSON operator routes must keep the 16 KiB limit.
        assert_eq!(
            request(router, "POST", AGENT_PATH, AUTH, &payload).await.0,
            413
        );
    }

    #[tokio::test]
    async fn deployment_host_with_port_matches_and_rejects_unauth_before_body() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(test_state(dir.path()));
        let router = deployment_router(state);
        let (status, _) = request_host(
            router,
            "POST",
            "/api/example.txt",
            "demo.example.test:3001",
            "",
            &"a".repeat(2048),
        )
        .await;
        assert_eq!(status, 401);
    }
}
