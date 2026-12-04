//! Windows Service Control Manager integration.
//!
//! The supervisor is a *real* Windows service: it is started by the SCM at
//! boot, runs as `LocalSystem` without an interactive desktop session, and
//! receives Stop/Shutdown control events directly from the SCM. That is what
//! makes the node survive a sign-out and a reboot without anyone opening a
//! terminal.

use std::ffi::OsString;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use windows_service::define_windows_service;
use windows_service::service::{
    ServiceAccess, ServiceAction, ServiceActionType, ServiceControl, ServiceControlAccept,
    ServiceErrorControl, ServiceExitCode, ServiceFailureActions, ServiceFailureResetPeriod,
    ServiceInfo, ServiceStartType, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};

use crate::config::SupervisorConfig;
use crate::logging::Logger;
use crate::supervisor::Supervisor;

define_windows_service!(ffi_service_main, mobilecloud_service_main);

/// Hand control to the Service Control Manager dispatcher.
///
/// This blocks until the service is stopped. `service_name` must match the
/// name the service was registered under, otherwise the SCM will not dispatch
/// to this process.
pub fn start_dispatcher(service_name: &str) -> Result<(), String> {
    windows_service::service_dispatcher::start(service_name, ffi_service_main)
        .map_err(|err| format!("failed to start the service dispatcher: {err}"))
}

/// The service entry point invoked by the SCM dispatcher.
fn mobilecloud_service_main(_arguments: Vec<OsString>) {
    if let Err(error) = run_service() {
        eprintln!("mobilecloud supervisor service failed: {error}");
    }
}

/// Configure and run the service.
fn run_service() -> Result<(), String> {
    let config_path = resolve_config_path();
    let config = SupervisorConfig::load(&config_path)
        .map_err(|err| format!("failed to load configuration {config_path:?}: {err}"))?;

    let logger = Arc::new(
        Logger::new(
            std::path::Path::new(&config.paths.logs_dir),
            crate::logging::Level::parse(&config.log.level),
            config.log.max_file_mb,
            config.log.keep_files,
            false,
        )
        .map_err(|err| format!("failed to open log sink: {err}"))?,
    );

    let mut supervisor = Supervisor::new(config.clone(), Arc::clone(&logger))
        .map_err(|err| format!("invalid configuration: {err}"))?;
    let stop_flag = supervisor.stop_handle();

    let status_handle = service_control_handler::register(
        config.service.name.clone(),
        move |control_event| match control_event {
            ServiceControl::Stop | ServiceControl::Shutdown | ServiceControl::Preshutdown => {
                stop_flag.store(true, Ordering::SeqCst);
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
            ServiceControl::ParamChange => ServiceControlHandlerResult::NoError,
            _ => ServiceControlHandlerResult::NotImplemented,
        },
    )
    .map_err(|err| format!("failed to register the service control handler: {err}"))?;

    // Report that start-up is in progress, then that we are running.
    status_handle
        .set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::StartPending,
            controls_accepted: ServiceControlAccept::empty(),
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 1,
            wait_hint: Duration::from_secs(30),
            process_id: None,
        })
        .map_err(|err| format!("failed to report StartPending: {err}"))?;

    logger.info(
        "service_starting",
        &[("config", serde_json::json!(config_path.display().to_string()))],
    );

    status_handle
        .set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Running,
            controls_accepted: ServiceControlAccept::STOP
                | ServiceControlAccept::SHUTDOWN
                | ServiceControlAccept::PRESHUTDOWN
                | ServiceControlAccept::PARAM_CHANGE,
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: Duration::default(),
            process_id: None,
        })
        .map_err(|err| format!("failed to report Running: {err}"))?;

    let reason = supervisor.run();

    status_handle
        .set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::StopPending,
            controls_accepted: ServiceControlAccept::empty(),
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: Duration::from_secs(60),
            process_id: None,
        })
        .map_err(|err| format!("failed to report StopPending: {err}"))?;

    let exit_code = match reason {
        crate::supervisor::ExitReason::Stopped => ServiceExitCode::Win32(0),
        crate::supervisor::ExitReason::Failed => ServiceExitCode::ServiceSpecific(1),
    };

    status_handle
        .set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Stopped,
            controls_accepted: ServiceControlAccept::empty(),
            exit_code,
            checkpoint: 0,
            wait_hint: Duration::default(),
            process_id: None,
        })
        .map_err(|err| format!("failed to report Stopped: {err}"))?;

    Ok(())
}

/// Locate the configuration file.
///
/// Resolution order:
///   1. `MOBILECLOUD_SUPERVISOR_CONFIG` environment variable;
///   2. `<exe dir>\..\config\mobilecloud-supervisor.toml` (installer layout);
///   3. `<exe dir>\mobilecloud-supervisor.toml` (portable layout).
pub fn resolve_config_path() -> std::path::PathBuf {
    if let Ok(explicit) = std::env::var("MOBILECLOUD_SUPERVISOR_CONFIG") {
        if !explicit.trim().is_empty() {
            return std::path::PathBuf::from(explicit);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let installer_layout = dir.join("..").join("config").join("mobilecloud-supervisor.toml");
            if installer_layout.exists() {
                return installer_layout;
            }
            let portable = dir.join("mobilecloud-supervisor.toml");
            if portable.exists() {
                return portable;
            }
        }
    }
    std::path::PathBuf::from("mobilecloud-supervisor.toml")
}

/// Register the service with the SCM, including recovery actions.
///
/// Idempotent: an existing service is reconfigured rather than duplicated.
pub fn install_service(
    config: &SupervisorConfig,
    executable: &std::path::Path,
) -> Result<(), String> {
    let manager_access = ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE;
    let service_manager = ServiceManager::local_computer(None::<&str>, manager_access)
        .map_err(|err| format!("cannot open the service control manager: {err}"))?;

    let start_type = match config.service.start_type.as_str() {
        "auto" => ServiceStartType::AutoStart,
        "delayed-auto" => ServiceStartType::AutoStart,
        "demand" => ServiceStartType::OnDemand,
        "disabled" => ServiceStartType::Disabled,
        other => return Err(format!("unsupported start type '{other}'")),
    };

    let dependencies: Vec<windows_service::service::ServiceDependency> = config
        .service
        .dependencies
        .iter()
        .map(|d| windows_service::service::ServiceDependency::from_system_identifier(d.as_str()))
        .collect();

    let service_info = ServiceInfo {
        name: OsString::from(config.service.name.as_str()),
        display_name: OsString::from(config.service.display_name.as_str()),
        service_type: ServiceType::OWN_PROCESS,
        start_type,
        error_control: ServiceErrorControl::Normal,
        executable_path: executable.to_path_buf(),
        launch_arguments: vec![OsString::from("--service")],
        dependencies,
        account_name: None, // LocalSystem
        account_password: None,
    };

    let service_access = ServiceAccess::QUERY_CONFIG
        | ServiceAccess::CHANGE_CONFIG
        | ServiceAccess::START
        | ServiceAccess::DELETE;

    let service = match service_manager.create_service(&service_info, service_access) {
        Ok(service) => service,
        Err(_) => service_manager
            .open_service(config.service.name.as_str(), service_access)
            .map_err(|err| format!("failed to create or open the service: {err}"))?,
    };

    service
        .set_description(config.service.description.as_str())
        .map_err(|err| format!("failed to set the service description: {err}"))?;

    if config.service.start_type == "delayed-auto" {
        service
            .set_delayed_auto_start(true)
            .map_err(|err| format!("failed to enable delayed auto start: {err}"))?;
    }

    let failure_actions = ServiceFailureActions {
        reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(
            config.service.recovery_reset_sec,
        )),
        reboot_msg: None,
        command: None,
        actions: Some(vec![
            ServiceAction {
                action_type: ServiceActionType::Restart,
                delay: Duration::from_millis(config.service.recovery_first_ms),
            },
            ServiceAction {
                action_type: ServiceActionType::Restart,
                delay: Duration::from_millis(config.service.recovery_second_ms),
            },
            ServiceAction {
                action_type: ServiceActionType::Restart,
                delay: Duration::from_millis(config.service.recovery_third_ms),
            },
            ServiceAction {
                action_type: ServiceActionType::None,
                delay: Duration::default(),
            },
        ]),
    };
    service
        .update_failure_actions(failure_actions)
        .map_err(|err| format!("failed to configure the recovery actions: {err}"))?;

    // Restart on non-crash failures too: a supervisor that exits because a
    // configuration file was invalid should come back once the file is fixed.
    let _ = service.set_failure_actions_on_non_crash_failures(true);

    Ok(())
}

/// Remove the service from the SCM.
pub fn uninstall_service(service_name: &str) -> Result<(), String> {
    let manager_access = ServiceManagerAccess::CONNECT;
    let service_manager = ServiceManager::local_computer(None::<&str>, manager_access)
        .map_err(|err| format!("cannot open the service control manager: {err}"))?;
    let service = service_manager
        .open_service(
            service_name,
            ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE,
        )
        .map_err(|err| format!("service '{service_name}' is not installed: {err}"))?;
    service
        .delete()
        .map_err(|err| format!("failed to delete the service: {err}"))
}

/// Query the current SCM state of the service.
pub fn query_service_status(service_name: &str) -> Result<ServiceState, String> {
    let manager_access = ServiceManagerAccess::CONNECT;
    let service_manager = ServiceManager::local_computer(None::<&str>, manager_access)
        .map_err(|err| format!("cannot open the service control manager: {err}"))?;
    let service = service_manager
        .open_service(service_name, ServiceAccess::QUERY_STATUS)
        .map_err(|err| format!("service '{service_name}' is not installed: {err}"))?;
    let status = service
        .query_status()
        .map_err(|err| format!("failed to query the service status: {err}"))?;
    Ok(status.current_state)
}

/// Start the service.
pub fn start_service(service_name: &str) -> Result<(), String> {
    let manager_access = ServiceManagerAccess::CONNECT;
    let service_manager = ServiceManager::local_computer(None::<&str>, manager_access)
        .map_err(|err| format!("cannot open the service control manager: {err}"))?;
    let service = service_manager
        .open_service(service_name, ServiceAccess::START | ServiceAccess::QUERY_STATUS)
        .map_err(|err| format!("service '{service_name}' is not installed: {err}"))?;
    service
        .start(&[] as &[&str])
        .map_err(|err| format!("failed to start the service: {err}"))
}

/// Stop the service.
pub fn stop_service(service_name: &str) -> Result<ServiceState, String> {
    let manager_access = ServiceManagerAccess::CONNECT;
    let service_manager = ServiceManager::local_computer(None::<&str>, manager_access)
        .map_err(|err| format!("cannot open the service control manager: {err}"))?;
    let service = service_manager
        .open_service(
            service_name,
            ServiceAccess::STOP | ServiceAccess::QUERY_STATUS,
        )
        .map_err(|err| format!("service '{service_name}' is not installed: {err}"))?;
    let status = service
        .stop()
        .map_err(|err| format!("failed to stop the service: {err}"))?;
    Ok(status.current_state)
}

/// Whether the process is already running as a service instance.
///
/// The SCM is the single source of truth for "is the service running"; this
/// helper is only used by the console mode to avoid two supervisors fighting
/// over the same components.
pub fn is_service_running(service_name: &str) -> bool {
    matches!(
        query_service_status(service_name),
        Ok(ServiceState::Running) | Ok(ServiceState::StartPending)
    )
}

/// A process-wide guard preventing a second supervisor instance.
///
/// Returns `true` when this process owns the lock.
pub fn acquire_single_instance_lock(name: &str) -> bool {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;

    let wide: Vec<u16> = name
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // `CreateMutexW` returns a handle we deliberately leak for the lifetime of
    // the process: the mutex must stay alive for as long as we hold the lock.
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
    if handle.is_null() {
        // If the mutex cannot be created, fail open rather than refusing to
        // start the node.
        return true;
    }
    let last_error = unsafe { GetLastError() };
    last_error != ERROR_ALREADY_EXISTS
}
