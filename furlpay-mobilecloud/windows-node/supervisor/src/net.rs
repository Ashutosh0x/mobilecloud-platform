//! Internet-availability detection.
//!
//! The node must degrade rather than crash when the link drops, and it must
//! notice the link coming back so that reconnect logic can resume. The probe
//! is deliberately cheap (a TCP connect to well-known resolvers) so it can run
//! on a short interval without becoming a load source itself.

use std::net::TcpStream;
use std::time::{Duration, Instant};

use crate::config::NetConfig;

/// Tracks whether the node currently has internet connectivity.
#[derive(Debug)]
pub struct NetMonitor {
    targets: Vec<String>,
    timeout: Duration,
    /// Consecutive failed probes required before the link is declared down.
    grace: u32,
    consecutive_failures: u32,
    online: bool,
    last_change: Option<Instant>,
    last_error: Option<String>,
}

impl NetMonitor {
    /// Build a monitor from configuration.
    pub fn new(cfg: &NetConfig) -> Self {
        Self {
            targets: cfg.probe_targets.clone(),
            timeout: Duration::from_millis(cfg.probe_timeout_ms.max(200)),
            grace: cfg.offline_grace.max(1),
            consecutive_failures: 0,
            online: true,
            last_change: None,
            last_error: None,
        }
    }

    /// Whether the link is currently considered up.
    pub fn is_online(&self) -> bool {
        self.online
    }

    /// Reason the last probe failed, if any.
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    /// Whether the connectivity state changed during the last [`Self::poll`].
    pub fn changed(&self) -> bool {
        self.last_change.is_some()
    }

    /// Run a probe and update the connectivity state.
    ///
    /// A single failed probe is not enough to declare the link down: the
    /// `offline_grace` counter protects against flapping on a flaky Wi-Fi or
    /// mobile hotspot.
    pub fn poll(&mut self) -> bool {
        let mut last_error = None;
        let mut reachable = false;

        for target in &self.targets {
            match probe_target(target, self.timeout) {
                Ok(()) => {
                    reachable = true;
                    break;
                }
                Err(err) => last_error = Some(err),
            }
        }

        let was_online = self.online;
        if reachable {
            self.consecutive_failures = 0;
            self.last_error = None;
            self.online = true;
        } else {
            self.consecutive_failures += 1;
            self.last_error = last_error;
            if self.consecutive_failures >= self.grace {
                self.online = false;
            }
        }

        if was_online != self.online {
            self.last_change = Some(Instant::now());
        } else {
            self.last_change = None;
        }
        self.online
    }
}

/// Probe a single `host:port` target.
fn probe_target(target: &str, timeout: Duration) -> Result<(), String> {
    let (host, port) = target
        .rsplit_once(':')
        .ok_or_else(|| format!("invalid probe target '{target}', expected host:port"))?;
    let port: u16 = port
        .parse()
        .map_err(|_| format!("invalid port in probe target '{target}'"))?;

    let addr = format!("{host}:{port}");
    let mut last_err = String::from("no address resolved");
    let addrs = std::net::ToSocketAddrs::to_socket_addrs(&addr)
        .map_err(|err| format!("dns resolution failed for {addr}: {err}"))?;
    for socket_addr in addrs {
        match TcpStream::connect_timeout(&socket_addr, timeout) {
            Ok(stream) => {
                drop(stream);
                return Ok(());
            }
            Err(err) => last_err = err.to_string(),
        }
    }
    Err(format!("connect to {addr} failed: {last_err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reachable_target_is_online() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut monitor = NetMonitor::new(&NetConfig {
            probe_targets: vec![format!("127.0.0.1:{port}")],
            probe_interval_sec: 1,
            probe_timeout_ms: 1000,
            offline_grace: 1,
        });
        assert!(monitor.poll());
        assert!(monitor.is_online());
        assert!(!monitor.changed(), "first poll establishes the baseline");
    }

    #[test]
    fn a_single_failure_does_not_trip_the_grace_counter() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut monitor = NetMonitor::new(&NetConfig {
            probe_targets: vec![format!("127.0.0.1:{port}")],
            probe_interval_sec: 1,
            probe_timeout_ms: 500,
            offline_grace: 3,
        });
        assert!(monitor.poll());
        drop(listener);

        // One failure below the grace threshold: still considered online.
        monitor.poll();
        assert!(monitor.is_online());
        monitor.poll();
        assert!(monitor.is_online());

        // The third consecutive failure trips the threshold.
        monitor.poll();
        assert!(!monitor.is_online());
        assert!(monitor.changed(), "the transition must be reported");
        assert!(monitor.last_error().is_some());
    }

    #[test]
    fn invalid_target_is_an_error_not_a_panic() {
        let mut monitor = NetMonitor::new(&NetConfig {
            probe_targets: vec!["garbage".to_string()],
            probe_interval_sec: 1,
            probe_timeout_ms: 300,
            offline_grace: 1,
        });
        assert!(!monitor.poll());
        assert!(!monitor.is_online());
    }
}
