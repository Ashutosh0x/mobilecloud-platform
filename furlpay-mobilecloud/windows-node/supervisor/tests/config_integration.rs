//! Integration tests against the configuration that actually ships.

use std::path::Path;

use mobilecloud_supervisor::config::SupervisorConfig;
use mobilecloud_supervisor::state::RecoveryState;

/// The configuration file installed by `MobileCloud-Setup-x64.exe`.
fn shipped_config_path() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("config").join("mobilecloud-supervisor.toml")
}

#[test]
fn shipped_configuration_parses_and_validates() {
    let path = shipped_config_path();
    assert!(path.exists(), "shipped configuration is missing: {path:?}");
    let config = SupervisorConfig::load(&path).expect("shipped configuration must be valid");
    assert!(!config.components.is_empty());
}

#[test]
fn shipped_configuration_uses_the_expected_service_identity() {
    let config = SupervisorConfig::load(&shipped_config_path()).unwrap();
    assert_eq!(config.service.name, "MobileCloudSupervisor");
    assert_eq!(config.service.start_type, "delayed-auto");
    assert_eq!(config.service.run_as, "LocalSystem");
    // The SCM recovery actions must be present and ordered.
    assert!(config.service.recovery_first_ms > 0);
    assert!(config.service.recovery_second_ms >= config.service.recovery_first_ms);
    assert!(config.service.recovery_third_ms >= config.service.recovery_second_ms);
}

#[test]
fn administrative_stop_is_sticky_by_default() {
    let config = SupervisorConfig::load(&shipped_config_path()).unwrap();
    assert!(
        !config.admin.allow_restart_after_admin_stop,
        "an operator stop must not be undone by the supervisor"
    );
}

#[test]
fn dependency_graph_produces_a_topological_start_order() {
    let config = SupervisorConfig::load(&shipped_config_path()).unwrap();
    let order = config.ordered_components();
    let ids: Vec<&str> = order.iter().map(|c| c.id.as_str()).collect();

    for component in &order {
        let own = ids
            .iter()
            .position(|id| *id == component.id.as_str())
            .unwrap();
        for dependency in &component.depends_on {
            let dep_index = ids
                .iter()
                .position(|id| *id == dependency.as_str())
                .unwrap_or_else(|| panic!("unknown dependency {dependency}"));
            assert!(
                dep_index < own,
                "dependency '{dependency}' must start before '{}'",
                component.id
            );
        }
    }
}

#[test]
fn boot_phases_follow_the_documented_sequence() {
    let config = SupervisorConfig::load(&shipped_config_path()).unwrap();
    let order = config.ordered_components();
    let phases: Vec<&str> = order.iter().map(|c| c.phase.as_str()).collect();

    let position = |phase: &str| phases.iter().position(|p| *p == phase);
    let docker = position("docker").expect("docker phase must exist");
    let storage = position("storage").expect("storage phase must exist");
    let database = position("database").expect("database phase must exist");
    let node = position("node").expect("node phase must exist");
    let core = position("core").expect("core phase must exist");
    let tunnel = position("tunnel").expect("tunnel phase must exist");
    let cloud = position("cloud").expect("cloud phase must exist");

    assert!(docker < storage, "docker engine must start before storage");
    assert!(storage < database, "storage must start before the database");
    assert!(database < node, "the database must be ready before the node");
    assert!(node < core, "the node agent must start before the core engine");
    assert!(core < tunnel, "the core engine must start before the websocket agent");
    assert!(tunnel < cloud, "the websocket agent must start before cloud registration");
}

#[test]
fn cloudflare_tunnel_is_not_autostarted_by_default() {
    let config = SupervisorConfig::load(&shipped_config_path()).unwrap();
    let cloudflared = config
        .components
        .iter()
        .find(|c| c.id == "cloudflared")
        .expect("the cloudflared component must be declared");
    assert!(
        !cloudflared.autostart,
        "a node that is not an intentional origin must not open a tunnel"
    );
}

#[test]
fn every_component_has_a_bounded_restart_policy() {
    let config = SupervisorConfig::load(&shipped_config_path()).unwrap();
    for component in &config.components {
        assert!(
            component.restart.max_attempts > 0,
            "component '{}' has no restart budget",
            component.id
        );
        assert!(
            component.restart.max_ms >= component.restart.base_ms,
            "component '{}' has an inverted backoff ceiling",
            component.id
        );
    }
}

#[test]
fn the_recovery_state_machine_is_shared() {
    // The same vocabulary is used by the Android node and the cloud control
    // plane; guard against accidental divergence.
    assert_eq!(
        serde_json::to_string(&RecoveryState::Degraded).unwrap(),
        "\"DEGRADED\""
    );
    assert!(RecoveryState::Online.can_transition_to(RecoveryState::Degraded));
    assert!(!RecoveryState::Stopped.can_transition_to(RecoveryState::Online));
}
