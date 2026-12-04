//! Configuration model for the MobileCloud Windows Supervisor.
//!
//! The supervisor is deliberately *configuration driven*: which processes run
//! on this node, in which order, and how they are health-checked lives in a
//! TOML file rather than in code. That is what stops the node from launching
//! redundant copies of the Next.js dashboard, the Rust core engine and the
//! WebSocket agent — the operator simply does not list them twice.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::backoff::BackoffPolicy;

/// Default SCM service name.
pub const DEFAULT_SERVICE_NAME: &str = "MobileCloudSupervisor";
/// Default install root used by the NSIS installer.
pub const DEFAULT_INSTALL_DIR: &str = "C:\\Program Files\\MobileCloud";
/// Default per-machine data root.
pub const DEFAULT_DATA_DIR: &str = "C:\\ProgramData\\MobileCloud";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupervisorConfig {
    #[serde(default)]
    pub service: ServiceConfig,
    #[serde(default)]
    pub paths: PathsConfig,
    #[serde(default)]
    pub net: NetConfig,
    #[serde(default)]
    pub log: LogConfig,
    #[serde(default)]
    pub admin: AdminConfig,
    #[serde(default)]
    pub cloud: CloudConfig,
    /// Seconds a component must stay healthy before its restart budget is
    /// reset. Prevents a crash-loop from permanently exhausting the budget.
    #[serde(default = "default_stabilization_sec")]
    pub stabilization_sec: u64,
    #[serde(default)]
    pub components: Vec<ComponentSpec>,
}

fn default_stabilization_sec() -> u64 {
    120
}

/// Cloud control-plane reachability.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudConfig {
    /// Optional health endpoint used to decide whether the cloud link is up.
    /// When absent the node still runs; it simply never reports ONLINE.
    #[serde(default)]
    pub probe_url: Option<String>,
    /// Human-readable control-plane endpoint, recorded in the status file.
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default = "default_cloud_probe_timeout_ms")]
    pub probe_timeout_ms: u64,
}

fn default_cloud_probe_timeout_ms() -> u64 {
    3_000
}

impl Default for CloudConfig {
    fn default() -> Self {
        Self {
            probe_url: None,
            endpoint: None,
            probe_timeout_ms: default_cloud_probe_timeout_ms(),
        }
    }
}

/// SCM-facing configuration: service identity, start type and recovery actions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceConfig {
    pub name: String,
    #[serde(default = "default_display_name")]
    pub display_name: String,
    #[serde(default = "default_description")]
    pub description: String,
    /// `auto`, `delayed-auto`, `demand` or `disabled`.
    #[serde(default = "default_start_type")]
    pub start_type: String,
    /// Account the service runs as. Only `LocalSystem` is supported by the
    /// installer; anything else requires an explicit password.
    #[serde(default = "default_run_as")]
    pub run_as: String,
    /// SCM recovery action delays, in milliseconds, for failures 1..3.
    #[serde(default = "default_recovery_first_ms")]
    pub recovery_first_ms: u64,
    #[serde(default = "default_recovery_second_ms")]
    pub recovery_second_ms: u64,
    #[serde(default = "default_recovery_third_ms")]
    pub recovery_third_ms: u64,
    /// Period after which the failure counter resets (seconds).
    #[serde(default = "default_recovery_reset_sec")]
    pub recovery_reset_sec: u64,
    /// Optional Windows service dependencies, e.g. `["Tcpip", "Dnscache"]`.
    #[serde(default)]
    pub dependencies: Vec<String>,
}

fn default_description() -> String {
    "MobileCloud Supervisor - self-recovering host for the MobileCloud primary compute node".to_string()
}
fn default_start_type() -> String {
    "delayed-auto".to_string()
}
fn default_run_as() -> String {
    "LocalSystem".to_string()
}
fn default_recovery_first_ms() -> u64 {
    5_000
}
fn default_recovery_second_ms() -> u64 {
    15_000
}
fn default_recovery_third_ms() -> u64 {
    30_000
}
fn default_recovery_reset_sec() -> u64 {
    86_400
}

impl Default for ServiceConfig {
    fn default() -> Self {
        Self {
            name: DEFAULT_SERVICE_NAME.to_string(),
            display_name: "MobileCloud Supervisor".to_string(),
            description: default_description(),
            start_type: default_start_type(),
            run_as: default_run_as(),
            recovery_first_ms: default_recovery_first_ms(),
            recovery_second_ms: default_recovery_second_ms(),
            recovery_third_ms: default_recovery_third_ms(),
            recovery_reset_sec: default_recovery_reset_sec(),
            dependencies: Vec::new(),
        }
    }
}

/// Filesystem locations used by the supervisor.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathsConfig {
    pub data_dir: String,
    pub logs_dir: String,
    /// Machine-readable status file, refreshed on every state change.
    pub status_file: String,
    /// Directory holding component stdout/stderr capture.
    pub component_logs_dir: String,
    /// Optional file whose presence requests a graceful shutdown.
    ///
    /// This is how the supervisor is stopped when it is hosted by something
    /// other than the SCM (a container entrypoint, a systemd unit, WSL). The
    /// file is polled on every tick; the supervisor then stops its components
    /// in reverse dependency order and exits cleanly.
    #[serde(default)]
    pub stop_file: String,
}

impl Default for PathsConfig {
    fn default() -> Self {
        Self {
            data_dir: DEFAULT_DATA_DIR.to_string(),
            logs_dir: format!("{DEFAULT_DATA_DIR}\\logs"),
            status_file: format!("{DEFAULT_DATA_DIR}\\status.json"),
            component_logs_dir: format!("{DEFAULT_DATA_DIR}\\logs\\components"),
            stop_file: String::new(),
        }
    }
}

/// Internet-availability probing.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetConfig {
    /// `host:port` targets probed to decide whether the node has internet.
    #[serde(default = "default_probe_targets")]
    pub probe_targets: Vec<String>,
    #[serde(default = "default_probe_interval_sec")]
    pub probe_interval_sec: u64,
    #[serde(default = "default_probe_timeout_ms")]
    pub probe_timeout_ms: u64,
    /// Consecutive failed probes required before declaring the node offline.
    #[serde(default = "default_offline_grace")]
    pub offline_grace: u32,
}

fn default_probe_targets() -> Vec<String> {
    vec!["1.1.1.1:443".to_string(), "8.8.8.8:53".to_string()]
}
fn default_probe_interval_sec() -> u64 {
    15
}
fn default_probe_timeout_ms() -> u64 {
    2_000
}
fn default_offline_grace() -> u32 {
    2
}

impl Default for NetConfig {
    fn default() -> Self {
        Self {
            probe_targets: default_probe_targets(),
            probe_interval_sec: default_probe_interval_sec(),
            probe_timeout_ms: default_probe_timeout_ms(),
            offline_grace: default_offline_grace(),
        }
    }
}

/// Structured-log behaviour.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogConfig {
    /// `error`, `warn`, `info` or `debug`.
    #[serde(default = "default_log_level")]
    pub level: String,
    /// Rotate the active log file once it exceeds this size (megabytes).
    #[serde(default = "default_max_file_mb")]
    pub max_file_mb: u64,
    /// How many rotated files to keep.
    #[serde(default = "default_keep_files")]
    pub keep_files: usize,
}

fn default_log_level() -> String {
    "info".to_string()
}
fn default_max_file_mb() -> u64 {
    32
}
fn default_keep_files() -> usize {
    7
}

impl Default for LogConfig {
    fn default() -> Self {
        Self {
            level: default_log_level(),
            max_file_mb: default_max_file_mb(),
            keep_files: default_keep_files(),
        }
    }
}

/// Administrative-stop policy.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminConfig {
    /// When false (the default) an operator-initiated stop is *sticky*: the
    /// supervisor will not resurrect components, and the SCM recovery policy is
    /// not re-armed, until the operator starts the node again explicitly.
    #[serde(default)]
    pub allow_restart_after_admin_stop: bool,
    /// Marker file written into `data_dir` while an admin stop is in effect.
    #[serde(default = "default_admin_stop_marker")]
    pub admin_stop_marker: String,
}

fn default_admin_stop_marker() -> String {
    "admin-stop.marker".to_string()
}

impl Default for AdminConfig {
    fn default() -> Self {
        Self {
            allow_restart_after_admin_stop: false,
            admin_stop_marker: default_admin_stop_marker(),
        }
    }
}

/// How a component is supervised.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ComponentKind {
    /// A child process spawned and monitored by the supervisor.
    Process,
    /// A docker compose project managed by the supervisor.
    Docker,
    /// An existing Windows service the supervisor starts/stops and watches.
    WindowsService,
}

/// Health probe applied to a component.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum HealthSpec {
    /// No probe; process liveness only.
    #[serde(rename = "none")]
    None,
    /// HTTP GET against `url`, expecting `expect_status` (default 200).
    Http {
        url: String,
        #[serde(default = "default_expect_status")]
        expect_status: u16,
    },
    /// TCP connect to `address` (`host:port`).
    Tcp { address: String },
    /// The supervised process must still be alive.
    Process,
    /// `docker inspect` must report the container as `healthy`.
    DockerContainer { container: String },
    /// An existing Windows service must report `RUNNING`.
    WindowsService { service: String },
}

fn default_expect_status() -> u16 {
    200
}

impl Default for HealthSpec {
    fn default() -> Self {
        HealthSpec::Process
    }
}

/// How a component is stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopMode {
    /// `TerminateProcess` on the direct child.
    Terminate,
    /// `taskkill /T /F` — kills the whole process tree.
    Tree,
    /// `sc.exe stop` — for components backed by an existing Windows service.
    Service,
    /// Leave the component running (it is managed by something else).
    None,
}

/// Stop behaviour for a component.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct StopSpec {
    #[serde(default = "default_stop_mode")]
    pub mode: StopMode,
    /// Seconds to wait between the stop request and a forced kill.
    #[serde(default = "default_grace_sec")]
    pub grace_sec: u64,
}

fn default_stop_mode() -> StopMode {
    StopMode::Terminate
}
fn default_grace_sec() -> u64 {
    15
}

impl Default for StopSpec {
    fn default() -> Self {
        Self {
            mode: default_stop_mode(),
            grace_sec: default_grace_sec(),
        }
    }
}

/// A single supervised component.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComponentSpec {
    pub id: String,
    pub kind: ComponentKind,
    /// Executable to run. For `docker` this is usually `docker`.
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    /// Extra environment variables for the child process.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Components that must be healthy before this one starts.
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// A critical component failing escalates the whole node to `ERROR`.
    #[serde(default)]
    pub critical: bool,
    /// When false the component is not started automatically.
    #[serde(default = "default_true")]
    pub autostart: bool,
    #[serde(default)]
    pub health: HealthSpec,
    #[serde(default)]
    pub restart: RestartSpec,
    #[serde(default)]
    pub stop: StopSpec,
    /// Seconds after start during which a failing health probe is tolerated.
    #[serde(default = "default_startup_grace_sec")]
    pub startup_grace_sec: u64,
    /// Seconds between health probes for this component.
    #[serde(default = "default_health_interval_sec")]
    pub health_interval_sec: u64,
    /// Timeout applied to a single health probe.
    #[serde(default = "default_health_timeout_ms")]
    pub health_timeout_ms: u64,
    /// Boot-phase label, used to render the dependency-ordered startup
    /// sequence in the status file and in the installer documentation.
    #[serde(default = "default_phase")]
    pub phase: String,
}

fn default_true() -> bool {
    true
}
fn default_startup_grace_sec() -> u64 {
    30
}
fn default_health_interval_sec() -> u64 {
    10
}
fn default_health_timeout_ms() -> u64 {
    2_000
}
fn default_phase() -> String {
    "runtime".to_string()
}

impl ComponentSpec {
    /// Restart policy converted into the shared backoff type.
    pub fn backoff(&self) -> BackoffPolicy {
        self.restart.to_backoff()
    }
}

/// Serialisable form of [`BackoffPolicy`].
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct RestartSpec {
    #[serde(default = "default_base_ms")]
    pub base_ms: u64,
    #[serde(default = "default_max_ms")]
    pub max_ms: u64,
    #[serde(default = "default_max_attempts")]
    pub max_attempts: u32,
    #[serde(default = "default_jitter_ms")]
    pub jitter_ms: u64,
}

fn default_base_ms() -> u64 {
    1_000
}
fn default_max_ms() -> u64 {
    60_000
}
fn default_max_attempts() -> u32 {
    5
}
fn default_jitter_ms() -> u64 {
    500
}

impl Default for RestartSpec {
    fn default() -> Self {
        Self {
            base_ms: default_base_ms(),
            max_ms: default_max_ms(),
            max_attempts: default_max_attempts(),
            jitter_ms: default_jitter_ms(),
        }
    }
}

impl RestartSpec {
    /// Convert to the runtime backoff policy.
    pub fn to_backoff(&self) -> BackoffPolicy {
        BackoffPolicy {
            base_ms: self.base_ms,
            max_ms: self.max_ms,
            max_attempts: self.max_attempts,
            jitter_ms: self.jitter_ms,
        }
    }
}

impl Default for SupervisorConfig {
    fn default() -> Self {
        Self {
            service: ServiceConfig::default(),
            paths: PathsConfig::default(),
            net: NetConfig::default(),
            log: LogConfig::default(),
            admin: AdminConfig::default(),
            cloud: CloudConfig::default(),
            stabilization_sec: default_stabilization_sec(),
            components: Vec::new(),
        }
    }
}

/// Configuration problems that make the supervisor refuse to start.
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("failed to read configuration file {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse configuration file {path}: {source}")]
    Parse {
        path: String,
        #[source]
        source: toml::de::Error,
    },
    #[error("invalid configuration: {0}")]
    Invalid(String),
}

impl SupervisorConfig {
    /// Load and validate a configuration file.
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let raw = std::fs::read_to_string(path).map_err(|source| ConfigError::Io {
            path: path.display().to_string(),
            source,
        })?;
        let mut cfg: SupervisorConfig =
            toml::from_str(&raw).map_err(|source| ConfigError::Parse {
                path: path.display().to_string(),
                source,
            })?;
        cfg.expand_paths();
        cfg.validate()?;
        Ok(cfg)
    }

    /// Expand `${VAR}` placeholders inside every path-like field.
    pub fn expand_paths(&mut self) {
        let env = |s: &str| expand_env(s);
        self.paths.data_dir = env(&self.paths.data_dir);
        self.paths.logs_dir = env(&self.paths.logs_dir);
        self.paths.status_file = env(&self.paths.status_file);
        self.paths.component_logs_dir = env(&self.paths.component_logs_dir);
        self.paths.stop_file = env(&self.paths.stop_file);
        for c in &mut self.components {
            c.command = env(&c.command);
            c.args = c.args.iter().map(|a| env(a)).collect();
            if let Some(dir) = &mut c.cwd {
                *dir = env(dir);
            }
        }
    }

    /// Structural validation performed before the supervisor takes ownership of
    /// any process.
    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.service.name.trim().is_empty() {
            return Err(ConfigError::Invalid("service.name must not be empty".into()));
        }
        if !matches!(
            self.service.start_type.as_str(),
            "auto" | "delayed-auto" | "demand" | "disabled"
        ) {
            return Err(ConfigError::Invalid(format!(
                "unsupported service.start_type '{}'",
                self.service.start_type
            )));
        }

        let ids: Vec<&str> = self.components.iter().map(|c| c.id.as_str()).collect();
        for (i, id) in ids.iter().enumerate() {
            if id.trim().is_empty() {
                return Err(ConfigError::Invalid("component id must not be empty".into()));
            }
            if ids.iter().filter(|other| **other == *id).count() > 1 {
                return Err(ConfigError::Invalid(format!("duplicate component id '{id}'")));
            }
            let _ = i;
        }

        for c in &self.components {
            if c.command.trim().is_empty() {
                return Err(ConfigError::Invalid(format!(
                    "component '{}' has an empty command",
                    c.id
                )));
            }
            for dep in &c.depends_on {
                if !ids.contains(&dep.as_str()) {
                    return Err(ConfigError::Invalid(format!(
                        "component '{}' depends on unknown component '{dep}'",
                        c.id
                    )));
                }
                if dep == &c.id {
                    return Err(ConfigError::Invalid(format!(
                        "component '{}' depends on itself",
                        c.id
                    )));
                }
            }
        }

        // Dependency graph must be acyclic.
        if let Some(cycle) = find_cycle(&self.components) {
            return Err(ConfigError::Invalid(format!(
                "dependency cycle detected: {}",
                cycle.join(" -> ")
            )));
        }

        Ok(())
    }

    /// Components in dependency order (dependencies first).
    pub fn ordered_components(&self) -> Vec<&ComponentSpec> {
        let mut visited: Vec<String> = Vec::new();
        let mut out: Vec<&ComponentSpec> = Vec::new();
        for c in &self.components {
            visit(c, &self.components, &mut visited, &mut out);
        }
        out
    }

    /// Resolve the admin-stop marker path.
    pub fn admin_stop_path(&self) -> PathBuf {
        Path::new(&self.paths.data_dir).join(&self.admin.admin_stop_marker)
    }

    /// Resolve the status file path.
    pub fn status_path(&self) -> PathBuf {
        PathBuf::from(&self.paths.status_file)
    }
}

fn visit<'a>(
    c: &'a ComponentSpec,
    all: &'a [ComponentSpec],
    visited: &mut Vec<String>,
    out: &mut Vec<&'a ComponentSpec>,
) {
    if visited.iter().any(|v| v == &c.id) {
        return;
    }
    visited.push(c.id.clone());
    for dep in &c.depends_on {
        if let Some(parent) = all.iter().find(|x| &x.id == dep) {
            visit(parent, all, visited, out);
        }
    }
    out.push(c);
}

/// Depth-first cycle detection over the dependency graph.
fn find_cycle(components: &[ComponentSpec]) -> Option<Vec<String>> {
    #[derive(Clone, Copy, PartialEq)]
    enum Mark {
        White,
        Grey,
        Black,
    }
    let mut marks: Vec<(String, Mark)> = components
        .iter()
        .map(|c| (c.id.clone(), Mark::White))
        .collect();

    fn walk(
        id: &str,
        components: &[ComponentSpec],
        marks: &mut Vec<(String, Mark)>,
        stack: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        let idx = marks.iter().position(|(m, _)| m == id)?;
        match marks[idx].1 {
            Mark::Grey => {
                let mut cycle = stack.clone();
                cycle.push(id.to_string());
                return Some(cycle);
            }
            Mark::Black => return None,
            Mark::White => {}
        }
        marks[idx].1 = Mark::Grey;
        stack.push(id.to_string());
        if let Some(c) = components.iter().find(|c| c.id == id) {
            for dep in &c.depends_on {
                if let Some(found) = walk(dep, components, marks, stack) {
                    return Some(found);
                }
            }
        }
        stack.pop();
        marks[idx].1 = Mark::Black;
        None
    }

    for c in components {
        let mut stack = Vec::new();
        if let Some(found) = walk(&c.id, components, &mut marks, &mut stack) {
            return Some(found);
        }
    }
    None
}

/// Expand `${VAR}` and `%VAR%` references using the process environment.
pub fn expand_env(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == '$' && i + 1 < bytes.len() && bytes[i + 1] == '{' {
            if let Some(end) = bytes[i + 2..].iter().position(|c| *c == '}') {
                let name: String = bytes[i + 2..i + 2 + end].iter().collect();
                let value = std::env::var(&name).unwrap_or_default();
                out.push_str(&value);
                i = i + 2 + end + 1;
                continue;
            }
        }
        if bytes[i] == '%' {
            if let Some(end) = bytes[i + 1..].iter().position(|c| *c == '%') {
                let name: String = bytes[i + 1..i + 1 + end].iter().collect();
                let value = std::env::var(&name).unwrap_or_default();
                out.push_str(&value);
                i = i + 1 + end + 1;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_config() -> SupervisorConfig {
        SupervisorConfig {
            components: vec![
                ComponentSpec {
                    id: "engine".into(),
                    kind: ComponentKind::Process,
                    command: "engine.exe".into(),
                    args: vec![],
                    cwd: None,
                    env: BTreeMap::new(),
                    depends_on: vec![],
                    critical: true,
                    autostart: true,
                    health: HealthSpec::Process,
                    restart: RestartSpec::default(),
                    stop: StopSpec::default(),
                    startup_grace_sec: 30,
                    health_interval_sec: 10,
                    health_timeout_ms: 2_000,
                    phase: "runtime".to_string(),
                },
                ComponentSpec {
                    id: "api".into(),
                    kind: ComponentKind::Process,
                    command: "api.exe".into(),
                    args: vec![],
                    cwd: None,
                    env: BTreeMap::new(),
                    depends_on: vec!["engine".into()],
                    critical: false,
                    autostart: true,
                    health: HealthSpec::Http {
                        url: "http://127.0.0.1:8080/healthz".into(),
                        expect_status: 200,
                    },
                    restart: RestartSpec::default(),
                    stop: StopSpec::default(),
                    startup_grace_sec: 30,
                    health_interval_sec: 10,
                    health_timeout_ms: 2_000,
                    phase: "runtime".to_string(),
                },
            ],
            ..Default::default()
        }
    }

    #[test]
    fn valid_config_passes() {
        assert!(base_config().validate().is_ok());
    }

    #[test]
    fn duplicate_component_ids_are_rejected() {
        let mut cfg = base_config();
        let mut clone = cfg.components[0].clone();
        clone.id = "api".into();
        cfg.components.push(clone);
        let err = cfg.validate().unwrap_err().to_string();
        assert!(err.contains("duplicate component id"), "got {err}");
    }

    #[test]
    fn unknown_dependency_is_rejected() {
        let mut cfg = base_config();
        cfg.components[1].depends_on = vec!["nope".into()];
        let err = cfg.validate().unwrap_err().to_string();
        assert!(err.contains("unknown component"), "got {err}");
    }

    #[test]
    fn self_dependency_is_rejected() {
        let mut cfg = base_config();
        cfg.components[0].depends_on = vec!["engine".into()];
        let err = cfg.validate().unwrap_err().to_string();
        assert!(err.contains("depends on itself"), "got {err}");
    }

    #[test]
    fn dependency_cycles_are_rejected() {
        let mut cfg = base_config();
        cfg.components[0].depends_on = vec!["api".into()];
        let err = cfg.validate().unwrap_err().to_string();
        assert!(err.contains("cycle"), "got {err}");
    }

    #[test]
    fn ordered_components_puts_dependencies_first() {
        let cfg = base_config();
        let order: Vec<&str> = cfg.ordered_components().iter().map(|c| c.id.as_str()).collect();
        assert_eq!(order, vec!["engine", "api"]);
    }

    #[test]
    fn unsupported_start_type_is_rejected() {
        let mut cfg = base_config();
        cfg.service.start_type = "whenever".into();
        let err = cfg.validate().unwrap_err().to_string();
        assert!(err.contains("start_type"), "got {err}");
    }

    #[test]
    fn env_expansion_resolves_placeholders() {
        std::env::set_var("MOBILECLOUD_TEST_ROOT", "D:\\mc");
        let expanded = expand_env("${MOBILECLOUD_TEST_ROOT}\\logs");
        assert_eq!(expanded, "D:\\mc\\logs");
        let pct = expand_env("%MOBILECLOUD_TEST_ROOT%\\x");
        assert_eq!(pct, "D:\\mc\\x");
        // Unknown variables expand to the empty string rather than leaking the
        // literal placeholder into a filesystem path.
        assert_eq!(expand_env("${MOBILECLOUD_MISSING_VAR}"), "");
    }
}
