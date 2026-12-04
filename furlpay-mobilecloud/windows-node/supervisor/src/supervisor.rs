//! The MobileCloud Windows Supervisor orchestrator.
//!
//! Responsibilities:
//!   * bring the node up in dependency order after boot;
//!   * detect crashed or unhealthy components and recover them with bounded
//!     exponential backoff;
//!   * track internet availability and drive the CONNECTING / RECONNECTING /
//!     ONLINE / DEGRADED transitions;
//!   * shut everything down gracefully and in reverse dependency order;
//!   * never resurrect a component after an intentional administrative stop;
//!   * publish a machine-readable status file for `mobilecloudctl` and for
//!     external monitoring.

use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::backoff::time_seed;
use crate::config::{ComponentKind, ComponentSpec, HealthSpec, StopMode, SupervisorConfig};
use crate::health;
use crate::logging::Logger;
use crate::net::NetMonitor;
use crate::proc::{kill_tree, run_capture, spawn_hidden};
use crate::state::RecoveryState;

/// Lifecycle of a single supervised component.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ComponentState {
    /// Not running.
    Stopped,
    /// Spawned, health not yet confirmed.
    Starting,
    /// Running and healthy.
    Running,
    /// Running but failing its health probe.
    Unhealthy,
    /// Restart budget exhausted — the component is not being retried.
    Failed,
}

impl ComponentState {
    /// Stable lowercase label used in structured logs.
    #[allow(dead_code)]
    fn as_str(self) -> &'static str {
        match self {
            ComponentState::Stopped => "stopped",
            ComponentState::Starting => "starting",
            ComponentState::Running => "running",
            ComponentState::Unhealthy => "unhealthy",
            ComponentState::Failed => "failed",
        }
    }
}

/// Runtime state of one component.
struct Managed {
    spec: ComponentSpec,
    child: Option<Child>,
    pid: Option<u32>,
    state: ComponentState,
    started_at: Option<Instant>,
    healthy_since: Option<Instant>,
    last_healthy_at: Option<Instant>,
    last_error: Option<String>,
    restart_attempts: u32,
    next_restart_at: Option<Instant>,
    last_probe_at: Option<Instant>,
}

/// Public snapshot of the whole node, written to the status file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusSnapshot {
    pub state: RecoveryState,
    pub updated_at: String,
    pub uptime_sec: u64,
    pub internet: bool,
    pub cloud_connected: bool,
    pub admin_stopped: bool,
    pub components: Vec<ComponentSnapshot>,
}

/// Public snapshot of one component.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComponentSnapshot {
    pub id: String,
    pub kind: ComponentKind,
    pub state: ComponentState,
    pub pid: Option<u32>,
    pub restarts: u32,
    pub healthy_for_sec: Option<u64>,
    pub last_error: Option<String>,
}

/// Why the supervisor loop returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitReason {
    /// An administrator asked the node to stop.
    Stopped,
    /// A critical component failed and the node escalated to ERROR.
    Failed,
}

/// The supervisor itself.
pub struct Supervisor {
    config: SupervisorConfig,
    logger: Arc<Logger>,
    components: Vec<Managed>,
    net: NetMonitor,
    state: RecoveryState,
    stop_requested: Arc<AtomicBool>,
    started_at: Instant,
    cloud_connected: bool,
    /// Whether a cloud control-plane probe was configured at all.
    cloud_configured: bool,
    admin_stopped: bool,
}

impl Supervisor {
    /// Create a supervisor from configuration.
    pub fn new(config: SupervisorConfig, logger: Arc<Logger>) -> Result<Self, String> {
        config.validate().map_err(|e| e.to_string())?;
        let net = NetMonitor::new(&config.net);
        let admin_stopped = config.admin_stop_path().exists();
        let components = config
            .components
            .iter()
            .map(|spec| Managed {
                spec: spec.clone(),
                child: None,
                pid: None,
                state: ComponentState::Stopped,
                started_at: None,
                healthy_since: None,
                last_healthy_at: None,
                last_error: None,
                restart_attempts: 0,
                next_restart_at: None,
                last_probe_at: None,
            })
            .collect();
        let cloud_configured = config.cloud.probe_url.is_some();
        Ok(Self {
            config,
            logger,
            components,
            net,
            state: RecoveryState::Initializing,
            stop_requested: Arc::new(AtomicBool::new(false)),
            started_at: Instant::now(),
            cloud_connected: false,
            cloud_configured,
            admin_stopped,
        })
    }

    /// Current recovery state.
    pub fn state(&self) -> RecoveryState {
        self.state
    }

    /// Ask the supervisor to stop gracefully.
    pub fn request_stop(&self) {
        self.stop_requested.store(true, Ordering::SeqCst);
    }

    /// Whether a stop has been requested.
    pub fn stop_requested(&self) -> bool {
        self.stop_requested.load(Ordering::SeqCst)
    }

    /// The stop flag, shareable with the SCM control handler.
    pub fn stop_handle(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.stop_requested)
    }

    /// Machine-readable snapshot of the node.
    pub fn snapshot(&self) -> StatusSnapshot {
        StatusSnapshot {
            state: self.state,
            updated_at: chrono::Utc::now().to_rfc3339(),
            uptime_sec: self.started_at.elapsed().as_secs(),
            internet: self.net.is_online(),
            cloud_connected: self.cloud_connected,
            admin_stopped: self.admin_stopped,
            components: self
                .components
                .iter()
                .map(|m| ComponentSnapshot {
                    id: m.spec.id.clone(),
                    kind: m.spec.kind,
                    state: m.state,
                    pid: m.pid,
                    restarts: m.restart_attempts,
                    healthy_for_sec: m
                        .healthy_since
                        .map(|t| t.elapsed().as_secs()),
                    last_error: m.last_error.clone(),
                })
                .collect(),
        }
    }

    /// Run the supervisor until it is asked to stop or a critical component
    /// fails irrecoverably.
    pub fn run(&mut self) -> ExitReason {
        self.logger.info(
            "supervisor_starting",
            &[(
                "components",
                serde_json::json!(self.config.components.len()),
            )],
        );
        self.transition(RecoveryState::Initializing);
        self.transition(RecoveryState::Starting);

        if self.admin_stopped {
            self.logger.warn(
                "admin_stop_present",
                &[("path", serde_json::json!(self.config.admin_stop_path().display().to_string()))],
            );
        }

        let tick = Duration::from_millis(500);
        let mut last_net_poll = Instant::now() - Duration::from_secs(u64::MAX);

        while !self.stop_requested() {
            // A stop file requests a graceful shutdown for supervisors that are
            // hosted by something other than the SCM.
            let stop_file = self.config.paths.stop_file.clone();
            if !stop_file.is_empty() && std::path::Path::new(&stop_file).exists() {
                self.logger.info(
                    "stop_file_detected",
                    &[("path", serde_json::json!(stop_file))],
                );
                self.request_stop();
                break;
            }

            // Administrative stop marker: hold everything, do not resurrect.
            let marker_present = self.config.admin_stop_path().exists();
            if marker_present && !self.admin_stopped {
                self.admin_stopped = true;
                self.logger.warn("admin_stop_engaged", &[]);
                self.stop_all_components("administrative stop");
                self.transition(RecoveryState::Stopped);
            } else if !marker_present && self.admin_stopped {
                self.admin_stopped = false;
                self.logger.info("admin_stop_cleared", &[]);
                self.transition(RecoveryState::Starting);
            }

            if self.admin_stopped {
                self.write_status();
                std::thread::sleep(tick);
                continue;
            }

            if last_net_poll.elapsed() >= Duration::from_secs(self.config.net.probe_interval_sec.max(1))
            {
                last_net_poll = Instant::now();
                let online = self.net.poll();
                if self.net.changed() {
                    self.logger.warn(
                        "connectivity_changed",
                        &[("online", serde_json::json!(online))],
                    );
                    if online {
                        self.transition(RecoveryState::Connecting);
                    } else {
                        self.transition(RecoveryState::Reconnecting);
                    }
                }
            }

            self.ensure_components_started();
            self.check_component_health();
            self.apply_restart_policy();
            self.update_cloud_state();
            self.update_aggregate_state();
            self.write_status();

            std::thread::sleep(tick);
        }

        self.logger.info("supervisor_stopping", &[]);
        self.stop_all_components("supervisor shutdown");
        self.transition(RecoveryState::Stopped);
        self.write_status();
        self.logger.info("supervisor_stopped", &[]);
        ExitReason::Stopped
    }

    // -----------------------------------------------------------------
    // Component lifecycle
    // -----------------------------------------------------------------

    /// Start every component that is not running yet, respecting dependencies.
    fn ensure_components_started(&mut self) {
        // Topological order: a dependency always appears before its dependant.
        // The ids are collected first so that the borrow of `self.config` ends
        // before `self` is mutated below.
        let order: Vec<String> = self
            .config
            .ordered_components()
            .iter()
            .map(|c| c.id.clone())
            .collect();
        for id in order {
            let Some(index) = self.index_of(&id) else {
                continue;
            };
            let spec = self.components[index].spec.clone();
            if !spec.autostart {
                continue;
            }
            if self.components[index].state != ComponentState::Stopped {
                continue;
            }
            // Do not start a dependant until its dependencies are healthy.
            let deps_ready = spec.depends_on.iter().all(|dep| {
                self.index_of(dep)
                    .map(|i| self.components[i].state == ComponentState::Running)
                    .unwrap_or(false)
            });
            if !deps_ready {
                continue;
            }
            self.start_component(index);
        }
    }

    /// Spawn or start a component.
    fn start_component(&mut self, index: usize) {
        let spec = self.components[index].spec.clone();
        let result = match spec.kind {
            ComponentKind::Process => self.start_process(index),
            ComponentKind::Docker => self.start_docker(index),
            ComponentKind::WindowsService => self.start_windows_service(index),
        };

        match result {
            Ok(pid) => {
                self.components[index].state = ComponentState::Starting;
                self.components[index].started_at = Some(Instant::now());
                self.components[index].last_error = None;
                if let Some(pid) = pid {
                    self.components[index].pid = Some(pid);
                }
                self.logger.info(
                    "component_started",
                    &[
                        ("component", serde_json::json!(spec.id)),
                        ("kind", serde_json::json!(format!("{:?}", spec.kind).to_lowercase())),
                        ("pid", serde_json::json!(pid)),
                    ],
                );
            }
            Err(err) => {
                self.components[index].state = ComponentState::Stopped;
                self.components[index].last_error = Some(err.clone());
                self.logger.error(
                    "component_start_failed",
                    &[
                        ("component", serde_json::json!(spec.id)),
                        ("error", serde_json::json!(err)),
                    ],
                );
                self.schedule_restart(index);
            }
        }
    }

    /// Spawn a child process component.
    fn start_process(&mut self, index: usize) -> Result<Option<u32>, String> {
        let spec = &self.components[index].spec;
        let child = spawn_hidden(
            &spec.command,
            &spec.args,
            spec.cwd.as_deref(),
            &spec.env,
        )
        .map_err(|err| format!("failed to spawn '{}': {err}", spec.command))?;
        let pid = child.id();
        self.components[index].child = Some(child);
        Ok(Some(pid))
    }

    /// Bring up a docker compose project.
    fn start_docker(&mut self, index: usize) -> Result<Option<u32>, String> {
        let spec = &self.components[index].spec;
        let output = run_capture(&spec.command, &spec.args, Duration::from_secs(180))?;
        if output.trim().is_empty() {
            Ok(None)
        } else {
            Ok(None)
        }
    }

    /// Start an existing Windows service.
    fn start_windows_service(&mut self, index: usize) -> Result<Option<u32>, String> {
        let spec = &self.components[index].spec;
        let mut args = spec.args.clone();
        if args.is_empty() {
            args.push("start".to_string());
        }
        run_capture(&spec.command, &args, Duration::from_secs(60)).map(|_| None)
    }

    /// Probe component health and update its state.
    fn check_component_health(&mut self) {
        for index in 0..self.components.len() {
            if self.components[index].state == ComponentState::Stopped
                || self.components[index].state == ComponentState::Failed
            {
                continue;
            }

            // A process that exited is a crash regardless of its health probe.
            if let Some(child) = self.components[index].child.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        let code = status.code().unwrap_or(-1);
                        self.components[index].child = None;
                        self.components[index].pid = None;
                        self.components[index].state = ComponentState::Stopped;
                        self.components[index].healthy_since = None;
                        self.logger.error(
                            "component_exited",
                            &[
                                ("component", serde_json::json!(self.components[index].spec.id)),
                                ("exit_code", serde_json::json!(code)),
                            ],
                        );
                        self.schedule_restart(index);
                        continue;
                    }
                    Ok(None) => {}
                    Err(err) => {
                        self.components[index].last_error = Some(err.to_string());
                        continue;
                    }
                }
            }

            // Respect the probe interval so a slow endpoint cannot dominate
            // the supervisor loop.
            let interval = Duration::from_secs(self.components[index].spec.health_interval_sec.max(1));
            if let Some(last) = self.components[index].last_probe_at {
                if last.elapsed() < interval {
                    continue;
                }
            }
            self.components[index].last_probe_at = Some(Instant::now());

            let spec = self.components[index].spec.clone();
            let timeout = Duration::from_millis(spec.health_timeout_ms.max(500));
            let started_at = self.components[index].started_at;
            let in_grace = started_at
                .map(|t| t.elapsed() < Duration::from_secs(spec.startup_grace_sec))
                .unwrap_or(false);

            match health::probe(&spec.health, timeout) {
                Ok(()) => {
                    if self.components[index].state != ComponentState::Running {
                        self.logger.info(
                            "component_healthy",
                            &[("component", serde_json::json!(spec.id))],
                        );
                    }
                    self.components[index].state = ComponentState::Running;
                    self.components[index].last_error = None;
                    self.components[index].last_healthy_at = Some(Instant::now());
                    if self.components[index].healthy_since.is_none() {
                        self.components[index].healthy_since = Some(Instant::now());
                    }
                }
                Err(err) => {
                    self.components[index].last_error = Some(err.clone());
                    if in_grace {
                        // Still inside the startup grace window.
                        self.components[index].state = ComponentState::Starting;
                    } else {
                        if self.components[index].state != ComponentState::Unhealthy {
                            self.logger.warn(
                                "component_unhealthy",
                                &[
                                    ("component", serde_json::json!(spec.id)),
                                    ("error", serde_json::json!(err)),
                                ],
                            );
                        }
                        self.components[index].state = ComponentState::Unhealthy;
                        self.components[index].healthy_since = None;
                    }
                }
            }
        }
    }

    /// Apply the restart policy to crashed or unhealthy components.
    fn apply_restart_policy(&mut self) {
        let now = Instant::now();
        for index in 0..self.components.len() {
            let state = self.components[index].state;
            if state != ComponentState::Stopped && state != ComponentState::Unhealthy {
                continue;
            }

            // A component that stayed healthy for a while gets a fresh budget.
            if let Some(since) = self.components[index].healthy_since {
                if since.elapsed() >= Duration::from_secs(self.config.stabilization_sec) {
                    self.components[index].restart_attempts = 0;
                }
            }

            let Some(next) = self.components[index].next_restart_at else {
                continue;
            };
            if now < next {
                continue;
            }

            let attempts = self.components[index].restart_attempts;
            let backoff = self.components[index].spec.backoff();
            if !backoff.allows_attempt(attempts + 1) {
                if self.components[index].state != ComponentState::Failed {
                    self.components[index].state = ComponentState::Failed;
                    self.logger.error(
                        "component_restart_budget_exhausted",
                        &[
                            ("component", serde_json::json!(self.components[index].spec.id)),
                            ("attempts", serde_json::json!(attempts)),
                        ],
                    );
                    if self.components[index].spec.critical {
                        self.transition(RecoveryState::Error);
                    }
                }
                self.components[index].next_restart_at = None;
                continue;
            }

            self.components[index].restart_attempts = attempts + 1;
            self.components[index].next_restart_at = None;
            self.transition(RecoveryState::Recovering);
            self.logger.warn(
                "component_restarting",
                &[
                    ("component", serde_json::json!(self.components[index].spec.id)),
                    ("attempt", serde_json::json!(attempts + 1)),
                ],
            );
            self.start_component(index);
        }
    }

    /// Queue a restart for a component using bounded backoff.
    fn schedule_restart(&mut self, index: usize) {
        let spec = self.components[index].spec.clone();
        let backoff = spec.backoff();
        let attempt = self.components[index].restart_attempts + 1;
        match backoff.delay_for_attempt(attempt, backoff.jitter_offset(time_seed())) {
            Some(delay) => {
                self.components[index].restart_attempts = attempt;
                self.components[index].next_restart_at = Some(Instant::now() + delay);
                self.logger.warn(
                    "component_restart_scheduled",
                    &[
                        ("component", serde_json::json!(spec.id)),
                        ("attempt", serde_json::json!(attempt)),
                        ("delay_ms", serde_json::json!(delay.as_millis() as u64)),
                    ],
                );
            }
            None => {
                self.components[index].state = ComponentState::Failed;
                self.components[index].next_restart_at = None;
                self.logger.error(
                    "component_restart_budget_exhausted",
                    &[
                        ("component", serde_json::json!(spec.id)),
                        ("attempts", serde_json::json!(attempt - 1)),
                    ],
                );
                if spec.critical {
                    self.transition(RecoveryState::Error);
                }
            }
        }
    }

    /// Stop every running component in reverse dependency order.
    fn stop_all_components(&mut self, reason: &str) {
        let order: Vec<String> = self
            .config
            .ordered_components()
            .iter()
            .map(|c| c.id.clone())
            .collect();
        for id in order.into_iter().rev() {
            if let Some(index) = self.index_of(&id) {
                self.stop_component(index, reason);
            }
        }
    }

    /// Stop a single component.
    fn stop_component(&mut self, index: usize, reason: &str) {
        let spec = self.components[index].spec.clone();
        if self.components[index].state == ComponentState::Stopped
            && self.components[index].child.is_none()
        {
            return;
        }

        match spec.stop.mode {
            StopMode::None => {
                self.logger.info(
                    "component_stop_skipped",
                    &[("component", serde_json::json!(spec.id))],
                );
                return;
            }
            StopMode::Service => {
                let mut args = spec.args.clone();
                if args.is_empty() {
                    args.push("stop".to_string());
                }
                let _ = run_capture(&spec.command, &args, Duration::from_secs(60));
            }
            StopMode::Tree | StopMode::Terminate => {
                if let Some(mut child) = self.components[index].child.take() {
                    kill_tree(&mut child);
                }
            }
        }

        self.components[index].pid = None;
        self.components[index].state = ComponentState::Stopped;
        self.components[index].healthy_since = None;
        self.components[index].next_restart_at = None;
        self.logger.info(
            "component_stopped",
            &[
                ("component", serde_json::json!(spec.id)),
                ("reason", serde_json::json!(reason)),
            ],
        );
    }

    // -----------------------------------------------------------------
    // Aggregate state
    // -----------------------------------------------------------------

    /// Probe the cloud control plane, when one is configured.
    fn update_cloud_state(&mut self) {
        let Some(url) = self.config.cloud.probe_url.clone() else {
            self.cloud_connected = false;
            return;
        };
        if !self.net.is_online() {
            self.cloud_connected = false;
            return;
        }
        let timeout = Duration::from_millis(self.config.cloud.probe_timeout_ms.max(500));
        self.cloud_connected =
            health::probe(&HealthSpec::Http { url, expect_status: 200 }, timeout).is_ok();
    }

    /// Derive the aggregate recovery state from the component states.
    fn update_aggregate_state(&mut self) {
        if self.state == RecoveryState::Error {
            return;
        }
        if self.state == RecoveryState::Stopped {
            return;
        }

        let critical_down = self
            .components
            .iter()
            .any(|c| c.spec.critical && c.state != ComponentState::Running);
        let any_down = self
            .components
            .iter()
            .any(|c| c.state != ComponentState::Running);
        // Vacuously true when no component is configured: a node with nothing
        // to supervise is not "still starting".
        let all_running = self
            .components
            .iter()
            .all(|c| c.state == ComponentState::Running);
        // Only penalise a missing cloud link when a probe was actually
        // configured. Without a probe the node has no opinion about the
        // control plane and must not report itself as degraded.
        let cloud_missing = self.cloud_configured && !self.cloud_connected;

        let next = if !self.net.is_online() {
            RecoveryState::Reconnecting
        } else if critical_down {
            RecoveryState::Recovering
        } else if !all_running {
            RecoveryState::Starting
        } else if any_down || cloud_missing {
            RecoveryState::Degraded
        } else {
            RecoveryState::Online
        };

        if next != self.state {
            self.transition(next);
        }
    }

    /// Apply a state transition, logging illegal transitions.
    fn transition(&mut self, next: RecoveryState) {
        if self.state == next {
            return;
        }
        if !self.state.can_transition_to(next) {
            self.logger.warn(
                "illegal_state_transition",
                &[
                    ("from", serde_json::json!(self.state.as_str())),
                    ("to", serde_json::json!(next.as_str())),
                ],
            );
            return;
        }
        let previous = self.state;
        self.state = next;
        self.logger.info(
            "state_changed",
            &[
                ("from", serde_json::json!(previous.as_str())),
                ("to", serde_json::json!(next.as_str())),
            ],
        );
    }

    /// Publish the machine-readable status file.
    fn write_status(&self) {
        let path = self.config.status_path();
        if let Some(parent) = path.parent() {
            if let Err(err) = std::fs::create_dir_all(parent) {
                self.logger.error(
                    "status_dir_failed",
                    &[("error", serde_json::json!(err.to_string()))],
                );
                return;
            }
        }
        match serde_json::to_string_pretty(&self.snapshot()) {
            Ok(body) => {
                // Write atomically so readers never observe a partial file.
                let tmp = path.with_extension("json.tmp");
                if std::fs::write(&tmp, body).is_ok() {
                    let _ = std::fs::rename(&tmp, &path);
                }
            }
            Err(err) => {
                self.logger.error(
                    "status_serialise_failed",
                    &[("error", serde_json::json!(err.to_string()))],
                );
            }
        }
    }

    /// Index of a component by id.
    fn index_of(&self, id: &str) -> Option<usize> {
        self.components.iter().position(|c| c.spec.id == id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{HealthSpec, RestartSpec, StopSpec};
    use std::collections::BTreeMap;

    fn process_spec(id: &str, depends_on: Vec<String>) -> ComponentSpec {
        ComponentSpec {
            id: id.to_string(),
            kind: ComponentKind::Process,
            command: "cmd.exe".to_string(),
            args: vec!["/c".to_string(), "ping -n 60 127.0.0.1 >nul".to_string()],
            cwd: None,
            env: BTreeMap::new(),
            depends_on,
            critical: true,
            autostart: true,
            health: HealthSpec::Process,
            restart: RestartSpec {
                base_ms: 10,
                max_ms: 50,
                max_attempts: 2,
                jitter_ms: 0,
            },
            stop: StopSpec {
                mode: StopMode::Terminate,
                grace_sec: 1,
            },
            startup_grace_sec: 5,
            health_interval_sec: 1,
            health_timeout_ms: 2_000,
            phase: "test".to_string(),
        }
    }

    fn test_config() -> SupervisorConfig {
        SupervisorConfig {
            components: vec![process_spec("alpha", vec![])],
            ..Default::default()
        }
    }

    fn test_supervisor() -> Supervisor {
        let logger = Arc::new(Logger::console_only(crate::logging::Level::Error));
        Supervisor::new(test_config(), logger).unwrap()
    }

    #[test]
    fn new_supervisor_rejects_invalid_configuration() {
        let logger = Arc::new(Logger::console_only(crate::logging::Level::Error));
        let mut cfg = test_config();
        cfg.components[0].depends_on = vec!["missing".to_string()];
        assert!(Supervisor::new(cfg, logger).is_err());
    }

    #[test]
    fn snapshot_reflects_component_states() {
        let mut supervisor = test_supervisor();
        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.state, RecoveryState::Initializing);
        assert_eq!(snapshot.components.len(), 1);
        assert_eq!(snapshot.components[0].state, ComponentState::Stopped);
    }

    #[test]
    fn starting_a_process_records_a_pid() {
        let mut supervisor = test_supervisor();
        supervisor.start_component(0);
        let snapshot = supervisor.snapshot();
        assert_eq!(snapshot.components[0].state, ComponentState::Starting);
        assert!(snapshot.components[0].pid.is_some());
        supervisor.stop_all_components("test");
    }

    #[test]
    fn a_crashed_component_is_detected_and_restart_budget_is_bounded() {
        let mut supervisor = test_supervisor();
        // A command that exits immediately.
        supervisor.components[0].spec.args = vec!["/c".to_string(), "exit 1".to_string()];
        supervisor.start_component(0);

        // Wait for the crash to be observed rather than assuming a fixed
        // settling time: process teardown latency varies between machines.
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut crash_observed = false;
        while Instant::now() < deadline {
            supervisor.check_component_health();
            if supervisor.components[0].restart_attempts > 0 {
                crash_observed = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(
            crash_observed,
            "the exit of a supervised process must be detected and a restart scheduled"
        );

        // Exhausting the budget must fail the component instead of looping.
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline
            && supervisor.components[0].state != ComponentState::Failed
        {
            supervisor.apply_restart_policy();
            std::thread::sleep(Duration::from_millis(100));
            supervisor.check_component_health();
        }
        assert_eq!(
            supervisor.components[0].state,
            ComponentState::Failed,
            "restart budget must be bounded"
        );
        assert!(
            supervisor.components[0].restart_attempts <= 2,
            "the restart budget must not be exceeded, saw {}",
            supervisor.components[0].restart_attempts
        );
    }

    #[test]
    fn illegal_state_transitions_are_rejected() {
        let mut supervisor = test_supervisor();
        supervisor.state = RecoveryState::Stopped;
        supervisor.transition(RecoveryState::Online);
        assert_eq!(
            supervisor.state(),
            RecoveryState::Stopped,
            "STOPPED must not silently become ONLINE"
        );
    }

    #[test]
    fn stop_request_is_observable() {
        let supervisor = test_supervisor();
        assert!(!supervisor.stop_requested());
        supervisor.request_stop();
        assert!(supervisor.stop_requested());
    }
}
