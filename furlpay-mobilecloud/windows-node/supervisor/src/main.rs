//! Entry point for the MobileCloud Windows Supervisor.
//!
//! Two modes:
//!   * no arguments (or `--service`): hand control to the Windows Service
//!     Control Manager dispatcher. This is how the installer registers it.
//!   * `--console`: run the supervision loop in the foreground for debugging.

use std::sync::Arc;

use mobilecloud_supervisor::config::SupervisorConfig;
use mobilecloud_supervisor::logging::{Level, Logger};
use mobilecloud_supervisor::service;
use mobilecloud_supervisor::supervisor::Supervisor;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let console = args.iter().any(|a| a == "--console");

    if console {
        if let Err(err) = run_console() {
            eprintln!("mobilecloud-supervisor: {err}");
            std::process::exit(1);
        }
        return;
    }

    // Service mode: the SCM dispatcher blocks until the service stops.
    // The service name comes from the configuration so that a renamed service
    // keeps working; a broken configuration falls back to the default name.
    let service_name = SupervisorConfig::load(&service::resolve_config_path())
        .map(|config| config.service.name)
        .unwrap_or_else(|_| mobilecloud_supervisor::config::DEFAULT_SERVICE_NAME.to_string());

    if let Err(err) = service::start_dispatcher(&service_name) {
        eprintln!("mobilecloud-supervisor: {err}");
        std::process::exit(1);
    }
}

/// Run the supervisor in the foreground.
fn run_console() -> Result<(), String> {
    let config_path = service::resolve_config_path();
    let config = SupervisorConfig::load(&config_path)
        .map_err(|err| format!("failed to load {config_path:?}: {err}"))?;

    let logger = Arc::new(
        Logger::new(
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
    Ok(())
}
