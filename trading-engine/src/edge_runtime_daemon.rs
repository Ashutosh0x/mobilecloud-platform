//! Android edge runtime daemon: thermal watchdog + USB-PD bypass charging
//! verification (trading spec §3.2).
//!
//! The Snapdragon 8 Elite sustains 24/7 trading **only** when:
//! 1. The SoC stays under the 44°C throttle ceiling (peltier dock + software
//!    governor), and
//! 2. Bypass charging keeps battery current at 0.00 mA (no chemical
//!    degradation) — verified from `battery/status` == "Not charging" while
//!    `usb/online` == 1.
//!
//! The supervisor loop enforces both continuously and throttles the trading
//! cadence when thermals climb.

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::time::sleep;

pub struct AndroidThermalSupervisor {
    thermal_zone_path: String,
    battery_status_path: String,
    usb_online_path: String,
    max_safe_temp_celsius: f32,
    strict_hardware: bool,
    halted: Arc<AtomicBool>,
}

impl AndroidThermalSupervisor {
    pub fn new() -> Self {
        let strict_hardware = std::env::var("MOBILECLOUD_THERMAL_STRICT")
            .ok()
            .is_some_and(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"));
        Self::with_paths(
            "/sys/class/thermal/thermal_zone0/temp",
            "/sys/class/power_supply/battery/status",
            "/sys/class/power_supply/usb/online",
            strict_hardware,
        )
    }

    pub fn with_paths(
        thermal_zone_path: impl Into<String>,
        battery_status_path: impl Into<String>,
        usb_online_path: impl Into<String>,
        strict_hardware: bool,
    ) -> Self {
        Self {
            thermal_zone_path: thermal_zone_path.into(),
            battery_status_path: battery_status_path.into(),
            usb_online_path: usb_online_path.into(),
            // Throttling ceiling for the Snapdragon 8 Elite (spec §3.2).
            max_safe_temp_celsius: 44.0,
            strict_hardware,
            halted: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Returns a shared handle that reflects whether execution must pause.
    pub fn halt_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.halted)
    }

    /// Reads the live SoC temperature from Linux sysfs (millidegrees).
    pub fn read_soc_temperature(&self) -> Result<f32, String> {
        if Path::new(&self.thermal_zone_path).exists() {
            let raw_temp = fs::read_to_string(&self.thermal_zone_path)
                .map_err(|e| format!("failed to read thermal sysfs: {e}"))?;
            let temp_millidegrees: f32 = raw_temp
                .trim()
                .parse()
                .map_err(|e| format!("failed to parse temperature: {e}"))?;
            Ok(temp_millidegrees / 1000.0)
        } else if self.strict_hardware {
            Err("thermal sysfs sensor missing under MOBILECLOUD_THERMAL_STRICT=1".to_string())
        } else {
            // Emulated fallback for non-Android dev hosts (Termux/CI).
            Ok(36.5)
        }
    }

    /// Bypass-charging verification: USB present while battery reports
    /// "Not charging" (or Full) ⇒ the PMIC is feeding the motherboard
    /// directly with 0.00 mA battery current (power math doc §8.2).
    pub fn is_bypass_power_active(&self) -> bool {
        if !Path::new(&self.battery_status_path).exists() {
            return !self.strict_hardware;
        }
        let status =
            fs::read_to_string(&self.battery_status_path).unwrap_or_else(|_| "Unknown".to_string());
        let status = status.trim();
        if status != "Not charging" && status != "Full" {
            return false;
        }
        // USB must actually be connected — "Not charging" without USB is a
        // discharge state, not bypass mode.
        let usb_online =
            fs::read_to_string(&self.usb_online_path).unwrap_or_else(|_| "0".to_string());
        usb_online.trim() == "1"
    }

    /// Evaluate safety once and update `halt_flag()`. Returns true when safe to execute.
    pub fn evaluate_safety(&self) -> bool {
        let temp_ok = match self.read_soc_temperature() {
            Ok(temp) => {
                if temp > self.max_safe_temp_celsius {
                    tracing::warn!(
                        "SoC temperature {temp:.1}°C exceeds safe threshold ({:.0}°C) — halting edge execution",
                        self.max_safe_temp_celsius
                    );
                    false
                } else {
                    true
                }
            }
            Err(err) => {
                tracing::error!("[SUPERVISOR ERROR] {err}");
                false
            }
        };
        let bypass_ok = self.is_bypass_power_active();
        if !bypass_ok {
            tracing::warn!(
                "bypass charging NOT active — halting edge execution; surface HardwareSafetyScreen alert"
            );
        }
        let safe = temp_ok && bypass_ok;
        self.halted.store(!safe, Ordering::SeqCst);
        safe
    }

    /// Background execution supervisor loop: thermal + power verification
    /// every 5 seconds, engaging the shared halt flag whenever unsafe.
    pub async fn run_supervisor_loop(&self) {
        loop {
            let safe = self.evaluate_safety();
            if !safe {
                sleep(Duration::from_millis(1500)).await;
            }
            sleep(Duration::from_secs(5)).await;
        }
    }
}

impl Default for AndroidThermalSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dev_host_reports_emulated_temperature() {
        let supervisor = AndroidThermalSupervisor::with_paths(
            "/nonexistent/temp",
            "/nonexistent/status",
            "/nonexistent/usb",
            false,
        );
        let temp = supervisor.read_soc_temperature().unwrap();
        assert!((30.0..=40.0).contains(&temp));
        assert!(supervisor.evaluate_safety());
        assert!(!supervisor.halt_flag().load(Ordering::SeqCst));
    }

    #[test]
    fn strict_hardware_mode_fails_closed_without_sysfs() {
        let supervisor = AndroidThermalSupervisor::with_paths(
            "/nonexistent/temp",
            "/nonexistent/status",
            "/nonexistent/usb",
            true,
        );
        assert!(supervisor.read_soc_temperature().is_err());
        assert!(!supervisor.is_bypass_power_active());
        assert!(!supervisor.evaluate_safety());
        assert!(supervisor.halt_flag().load(Ordering::SeqCst));
    }
}
