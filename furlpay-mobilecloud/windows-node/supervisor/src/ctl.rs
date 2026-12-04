//! `mobilecloudctl` — operator command line for the MobileCloud node.
//!
//! Commands:
//!   `status`      show the SCM state and the supervisor status file
//!   `start`       start the service (and clear an administrative stop)
//!   `stop`        stop the service (optionally leave an administrative stop)
//!   `restart`     stop then start
//!   `diagnose`    print a full diagnostic report
//!   `install`     register the service with the SCM
//!   `uninstall`   remove the service from the SCM
//!   `run`         run the supervisor in the foreground (debugging)
//!   `version`     print version information

use std::path::PathBuf;

use crate::config::SupervisorConfig;
use crate::logging::Level;
use crate::service;
use crate::state::RecoveryState;
use crate::supervisor::Supervisor;

/// Parsed command line.
#[derive(Debug, Clone)]
pub struct Invocation {
    pub command: String,
    pub json: bool,
    pub admin: bool,
    pub executable: Option<PathBuf>,
    pub config: Option<PathBuf>,
}

/// Parse the process arguments (skipping argv[0]).
pub fn parse_args(args: &[String]) -> Result<Invocation, String> {
    let mut command = String::new();
    let mut json = false;
    let mut admin = false;
    let mut executable: Option<PathBuf> = None;
    let mut config: Option<PathBuf> = None;

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--json" => json = true,
            "--admin" | "--administrative" => admin = true,
            "--exe" | "--executable" => {
                executable = Some(PathBuf::from(
                    iter.next()
                        .ok_or_else(|| "--exe requires a path".to_string())?,
                ));
            }
            "--config" => {
                config = Some(PathBuf::from(
                    iter.next()
                        .ok_or_else(|| "--config requires a path".to_string())?,
                ));
            }
            other if other.starts_with("--") => {
                return Err(format!("unknown option '{other}'"));
            }
            other if command.is_empty() => command = other.to_string(),
            other => return Err(format!("unexpected argument '{other}'")),
        }
    }

    if command.is_empty() {
        return Err("a command is required".to_string());
    }
    Ok(Invocation {
        command,
        json,
        admin,
        executable,
        config,
    })
}

/// Run the CLI and return the process exit code.
pub fn run(args: &[String]) -> i32 {
    let invocation = match parse_args(args) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("mobilecloudctl: {err}");
            eprintln!();
            eprintln!("{}", usage());
            return 2;
        }
    };

    let result = match invocation.command.as_str() {
        "status" => cmd_status(&invocation),
        "start" => cmd_start(&invocation),
        "stop" => cmd_stop(&invocation),
        "restart" => cmd_restart(&invocation),
        "diagnose" => cmd_diagnose(&invocation),
        "install" => cmd_install(&invocation),
        "uninstall" => cmd_uninstall(&invocation),
        "run" => cmd_run(&invocation),
        "version" => cmd_version(&invocation),
        "help" | "--help" | "-h" => {
            println!("{}", usage());
            return 0;
        }
        other => Err(format!("unknown command '{other}'\n\n{}", usage())),
    };

    match result {
        Ok(output) => {
            if !output.is_empty() {
                println!("{output}");
            }
            0
        }
        Err(err) => {
            eprintln!("mobilecloudctl: {err}");
            1
        }
    }
}

/// Usage text.
pub fn usage() -> String {
    [
        "mobilecloudctl - MobileCloud Windows node control",
        "",
        "USAGE:",
        "  mobilecloudctl <command> [options]",
        "",
        "COMMANDS:",
        "  status              show the SCM state and the supervisor status file",
        "  start               start the service and clear an administrative stop",
        "  stop [--admin]      stop the service; --admin keeps the node stopped",
        "  restart             stop then start the service",
        "  diagnose [--json]   print a full diagnostic report",
        "  install [--exe P]   register the service with the Service Control Manager",
        "  uninstall           remove the service from the Service Control Manager",
        "  run                 run the supervisor in the foreground (debugging)",
        "  version             print version information",
        "",
        "OPTIONS:",
        "  --json              machine readable output",
        "  --admin             persist an administrative stop",
        "  --exe <path>        supervisor executable used by 'install'",
        "  --config <path>     configuration file to use",
        "",
    ]
    .join("\n")
}

/// Resolve the configuration that the CLI should operate on.
fn load_config(invocation: &Invocation) -> Result<SupervisorConfig, String> {
    let path = invocation
        .config
        .clone()
        .unwrap_or_else(service::resolve_config_path);
    SupervisorConfig::load(&path).map_err(|err| format!("{err}"))
}

fn cmd_version(_invocation: &Invocation) -> Result<String, String> {
    Ok(format!(
        "mobilecloudctl {} (supervisor {})",
        env!("CARGO_PKG_VERSION"),
        env!("CARGO_PKG_VERSION")
    ))
}

fn cmd_status(invocation: &Invocation) -> Result<String, String> {
    let config = load_config(invocation)?;
    let scm_state = service::query_service_status(&config.service.name)
        .map(|s| format!("{s:?}"))
        .unwrap_or_else(|err| format!("not installed ({err})"));

    let status = read_status(&config);

    if invocation.json {
        let payload = serde_json::json!({
            "service": config.service.name,
            "scm_state": scm_state,
            "status_file": status,
        });
        return Ok(serde_json::to_string_pretty(&payload).unwrap_or_default());
    }

    let mut out = String::new();
    out.push_str(&format!("service      : {}\n", config.service.name));
    out.push_str(&format!("scm state    : {scm_state}\n"));
    out.push_str(&format!(
        "admin stopped: {}\n",
        config.admin_stop_path().exists()
    ));
    out.push_str(&format!("status file  : {}\n", config.status_path().display()));
    match &status {
        Some(snapshot) => {
            out.push_str(&format!("state        : {}\n", snapshot.state));
            out.push_str(&format!("internet     : {}\n", snapshot.internet));
            out.push_str(&format!("cloud        : {}\n", snapshot.cloud_connected));
            out.push_str(&format!("uptime       : {}s\n", snapshot.uptime_sec));
            out.push_str("components   :\n");
            for component in &snapshot.components {
                out.push_str(&format!(
                    "  {:<16} {:<10} pid={:<8} restarts={} {}\n",
                    component.id,
                    format!("{:?}", component.state).to_lowercase(),
                    component
                        .pid
                        .map(|p| p.to_string())
                        .unwrap_or_else(|| "-".to_string()),
                    component.restarts,
                    component
                        .last_error
                        .as_deref()
                        .map(|e| format!("error={e}"))
                        .unwrap_or_default()
                ));
            }
        }
        None => out.push_str("state        : (no status file yet)\n"),
    }
    Ok(out)
}

fn cmd_start(invocation: &Invocation) -> Result<String, String> {
    let config = load_config(invocation)?;
    // Starting the node clears a previous administrative stop.
    let marker = config.admin_stop_path();
    if marker.exists() {
        std::fs::remove_file(&marker)
            .map_err(|err| format!("failed to clear the administrative stop marker: {err}"))?;
    }
    service::start_service(&config.service.name)?;
    Ok(format!(
        "service '{}' start requested",
        config.service.name
    ))
}

fn cmd_stop(invocation: &Invocation) -> Result<String, String> {
    let config = load_config(invocation)?;
    if invocation.admin {
        if let Some(parent) = config.admin_stop_path().parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(
            config.admin_stop_path(),
            format!("stopped by mobilecloudctl at {}\n", chrono::Utc::now().to_rfc3339()),
        )
        .map_err(|err| format!("failed to write the administrative stop marker: {err}"))?;
    }
    let state = service::stop_service(&config.service.name)?;
    Ok(format!(
        "service '{}' stop requested (scm state: {state:?})",
        config.service.name
    ))
}

fn cmd_restart(invocation: &Invocation) -> Result<String, String> {
    let config = load_config(invocation)?;
    let marker = config.admin_stop_path();
    if marker.exists() {
        let _ = std::fs::remove_file(&marker);
    }
    let _ = service::stop_service(&config.service.name);
    // Give the SCM a moment to release the service control handle.
    std::thread::sleep(std::time::Duration::from_millis(1500));
    service::start_service(&config.service.name)?;
    Ok(format!("service '{}' restarted", config.service.name))
}

fn cmd_install(invocation: &Invocation) -> Result<String, String> {
    let config = load_config(invocation)?;
    let executable = invocation.executable.clone().unwrap_or_else(|| {
        std::env::current_exe().unwrap_or_else(|_| PathBuf::from("mobilecloud-supervisor.exe"))
    });
    service::install_service(&config, &executable)?;
    Ok(format!(
        "service '{}' installed from {}",
        config.service.name,
        executable.display()
    ))
}

fn cmd_uninstall(invocation: &Invocation) -> Result<String, String> {
    let config = load_config(invocation)?;
    service::uninstall_service(&config.service.name)?;
    Ok(format!("service '{}' removed", config.service.name))
}

fn cmd_run(invocation: &Invocation) -> Result<String, String> {
    let config = load_config(invocation)?;
    let logger = std::sync::Arc::new(
        crate::logging::Logger::new(
            std::path::Path::new(&config.paths.logs_dir),
            Level::parse(&config.log.level),
            config.log.max_file_mb,
            config.log.keep_files,
            true,
        )
        .map_err(|err| format!("failed to open the log sink: {err}"))?,
    );
    if !service::acquire_single_instance_lock("Global\\MobileCloudSupervisor") {
        return Err("another MobileCloud supervisor instance is already running".to_string());
    }
    let mut supervisor = Supervisor::new(config, logger)?;
    supervisor.run();
    Ok(String::new())
}

fn cmd_diagnose(invocation: &Invocation) -> Result<String, String> {
    let config_path = invocation
        .config
        .clone()
        .unwrap_or_else(service::resolve_config_path);
    let config = SupervisorConfig::load(&config_path).map_err(|err| err.to_string())?;

    let mut report = DiagnosticReport {
        config_path: config_path.display().to_string(),
        config_valid: true,
        config_error: None,
        service_name: config.service.name.clone(),
        service_installed: false,
        scm_state: String::new(),
        admin_stopped: config.admin_stop_path().exists(),
        status: read_status(&config),
        log_path: None,
        log_tail: Vec::new(),
        components: config
            .components
            .iter()
            .map(|c| DiagnosticComponent {
                id: c.id.clone(),
                kind: format!("{:?}", c.kind).to_lowercase(),
                command: c.command.clone(),
                depends_on: c.depends_on.clone(),
                critical: c.critical,
                health: format!("{:?}", c.health),
            })
            .collect(),
        docker_available: false,
        internet: Vec::new(),
        notes: Vec::new(),
    };

    match service::query_service_status(&config.service.name) {
        Ok(state) => {
            report.service_installed = true;
            report.scm_state = format!("{state:?}");
        }
        Err(err) => {
            report.notes.push(format!("service not installed: {err}"));
        }
    }

    // Configuration that fails to parse must still be reported, not fatal.
    if let Err(err) = SupervisorConfig::load(&config_path) {
        report.config_valid = false;
        report.config_error = Some(err.to_string());
    }
    let log_path = std::path::Path::new(&config.paths.logs_dir).join("supervisor.log");
    if log_path.exists() {
        report.log_path = Some(log_path.display().to_string());
        if let Ok(contents) = std::fs::read_to_string(&log_path) {
            let lines: Vec<&str> = contents.lines().collect();
            let start = lines.len().saturating_sub(40);
            report.log_tail = lines[start..].iter().map(|l| l.to_string()).collect();
        }
    } else {
        report.notes.push("no supervisor log file found yet".to_string());
    }

    report.docker_available = std::process::Command::new("docker")
        .arg("version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    for target in &config.net.probe_targets {
        let started = std::time::Instant::now();
        let ok = std::net::TcpStream::connect_timeout(
            &target
                .parse()
                .unwrap_or(std::net::SocketAddr::from(([0, 0, 0, 0], 0))),
            std::time::Duration::from_millis(config.net.probe_timeout_ms.max(200)),
        )
        .is_ok();
        report.internet.push(DiagnosticProbe {
            target: target.clone(),
            reachable: ok,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
    }

    if invocation.json {
        return Ok(serde_json::to_string_pretty(&report).unwrap_or_default());
    }

    let mut out = String::new();
    out.push_str("=== MobileCloud node diagnostics ===\n");
    out.push_str(&format!("config          : {}\n", report.config_path));
    out.push_str(&format!(
        "config valid    : {}\n",
        if report.config_valid { "yes" } else { "NO" }
    ));
    if let Some(err) = &report.config_error {
        out.push_str(&format!("config error    : {err}\n"));
    }
    out.push_str(&format!("service         : {}\n", report.service_name));
    out.push_str(&format!("scm state       : {}\n", report.scm_state));
    out.push_str(&format!(
        "admin stopped   : {}\n",
        report.admin_stopped
    ));
    out.push_str(&format!(
        "docker available: {}\n",
        report.docker_available
    ));

    out.push_str("\n--- components ---\n");
    for component in &report.components {
        out.push_str(&format!(
            "  {:<16} kind={:<16} critical={:<5} depends_on={:?}\n    command: {}\n    health : {}\n",
            component.id,
            component.kind,
            component.critical,
            component.depends_on,
            component.command,
            component.health
        ));
    }

    out.push_str("\n--- connectivity ---\n");
    for probe in &report.internet {
        out.push_str(&format!(
            "  {:<20} {}\n",
            probe.target,
            if probe.reachable {
                format!("reachable ({} ms)", probe.elapsed_ms)
            } else {
                "unreachable".to_string()
            }
        ));
    }

    if let Some(snapshot) = &report.status {
        out.push_str("\n--- live status ---\n");
        out.push_str(&format!("state           : {}\n", snapshot.state));
        out.push_str(&format!("internet        : {}\n", snapshot.internet));
        out.push_str(&format!("cloud           : {}\n", snapshot.cloud_connected));
        out.push_str(&format!("uptime (s)      : {}\n", snapshot.uptime_sec));
        for component in &snapshot.components {
            out.push_str(&format!(
                "  {:<16} {:<10} pid={:<8} restarts={}\n",
                component.id,
                format!("{:?}", component.state).to_lowercase(),
                component
                    .pid
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "-".to_string()),
                component.restarts
            ));
        }
    }

    if !report.log_tail.is_empty() {
        out.push_str("\n--- last log lines ---\n");
        for line in &report.log_tail {
            out.push_str(&format!("  {line}\n"));
        }
    }

    if !report.notes.is_empty() {
        out.push_str("\n--- notes ---\n");
        for note in &report.notes {
            out.push_str(&format!("  {note}\n"));
        }
    }

    Ok(out)
}

/// Read and parse the status file, if present.
fn read_status(config: &SupervisorConfig) -> Option<crate::supervisor::StatusSnapshot> {
    let path = config.status_path();
    let body = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&body).ok()
}

/// Serializable diagnostic report.
#[derive(Debug, Clone, serde::Serialize)]
pub struct DiagnosticReport {
    pub config_path: String,
    pub config_valid: bool,
    pub config_error: Option<String>,
    pub service_name: String,
    pub service_installed: bool,
    pub scm_state: String,
    pub admin_stopped: bool,
    pub status: Option<crate::supervisor::StatusSnapshot>,
    pub log_path: Option<String>,
    pub log_tail: Vec<String>,
    pub components: Vec<DiagnosticComponent>,
    pub docker_available: bool,
    pub internet: Vec<DiagnosticProbe>,
    pub notes: Vec<String>,
}

/// One component in the diagnostic report.
#[derive(Debug, Clone, serde::Serialize)]
pub struct DiagnosticComponent {
    pub id: String,
    pub kind: String,
    pub command: String,
    pub depends_on: Vec<String>,
    pub critical: bool,
    pub health: String,
}

/// One connectivity probe result.
#[derive(Debug, Clone, serde::Serialize)]
pub struct DiagnosticProbe {
    pub target: String,
    pub reachable: bool,
    pub elapsed_ms: u64,
}

/// Human-readable rendering of the recovery state, used by the CLI.
pub fn describe_state(state: RecoveryState) -> &'static str {
    match state {
        RecoveryState::Initializing => "initialising",
        RecoveryState::Starting => "starting",
        RecoveryState::Connecting => "connecting to the cloud",
        RecoveryState::Online => "online",
        RecoveryState::Degraded => "degraded",
        RecoveryState::Reconnecting => "reconnecting",
        RecoveryState::Recovering => "recovering",
        RecoveryState::Stopped => "stopped",
        RecoveryState::Error => "error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_a_command() {
        let invocation = parse_args(&args(&["status"])).unwrap();
        assert_eq!(invocation.command, "status");
        assert!(!invocation.json);
    }

    #[test]
    fn parses_flags() {
        let invocation = parse_args(&args(&["diagnose", "--json", "--admin"])).unwrap();
        assert_eq!(invocation.command, "diagnose");
        assert!(invocation.json);
        assert!(invocation.admin);
    }

    #[test]
    fn rejects_a_missing_command() {
        assert!(parse_args(&args(&[])).is_err());
    }

    #[test]
    fn rejects_unknown_options() {
        assert!(parse_args(&args(&["status", "--nope"])).is_err());
    }

    #[test]
    fn rejects_missing_option_values() {
        assert!(parse_args(&args(&["install", "--exe"])).is_err());
    }

    #[test]
    fn usage_mentions_every_command() {
        let text = usage();
        for command in [
            "status", "start", "stop", "restart", "diagnose", "install", "uninstall", "run",
            "version",
        ] {
            assert!(text.contains(command), "usage is missing '{command}'");
        }
    }
}
