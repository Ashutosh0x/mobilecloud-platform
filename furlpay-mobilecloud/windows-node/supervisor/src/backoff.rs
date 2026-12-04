//! Bounded exponential backoff with jitter.
//!
//! Every restart decision in the supervisor goes through [`BackoffPolicy`].
//! The policy is *bounded* on purpose: a component that keeps crashing is
//! parked after `max_attempts` instead of being respawned forever. The task
//! brief is explicit that the system must never create an infinite restart
//! loop.

use std::time::Duration;

/// Restart policy for a single supervised component.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackoffPolicy {
    /// Delay before the first restart attempt.
    pub base_ms: u64,
    /// Upper bound for the exponentially growing delay.
    pub max_ms: u64,
    /// How many consecutive restarts are allowed before the component is
    /// declared failed. `0` disables automatic restarts entirely.
    pub max_attempts: u32,
    /// Maximum random addition (full-jitter window) applied to each delay.
    pub jitter_ms: u64,
}

impl Default for BackoffPolicy {
    fn default() -> Self {
        Self {
            base_ms: 1_000,
            max_ms: 60_000,
            max_attempts: 5,
            jitter_ms: 500,
        }
    }
}

impl BackoffPolicy {
    /// Delay before restart number `attempt` (1-based).
    ///
    /// Returns `None` when the attempt budget is exhausted, which the caller
    /// must treat as "stop restarting and escalate".
    pub fn delay_for_attempt(&self, attempt: u32, jitter_offset: u64) -> Option<Duration> {
        if self.max_attempts == 0 || attempt == 0 || attempt > self.max_attempts {
            return None;
        }
        let exponent = (attempt - 1).min(32);
        let raw = self.base_ms.saturating_mul(1u64 << exponent);
        let capped = raw.min(self.max_ms);
        let jitter = jitter_offset.min(self.jitter_ms);
        Some(Duration::from_millis(capped.saturating_add(jitter)))
    }

    /// Whether another restart is permitted.
    pub fn allows_attempt(&self, attempt: u32) -> bool {
        self.max_attempts > 0 && attempt <= self.max_attempts
    }

    /// Deterministic pseudo-random offset in `0..=jitter_ms`.
    ///
    /// Production callers seed this from the system clock; tests use a fixed
    /// seed so the resulting delays are reproducible.
    pub fn jitter_offset(&self, seed: u64) -> u64 {
        if self.jitter_ms == 0 {
            return 0;
        }
        // xorshift64* — small, fast and good enough for spreading restarts.
        let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        let v = x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11;
        v % (self.jitter_ms + 1)
    }
}

/// A seed derived from the wall clock, used to decorrelate restart storms
/// across components that crashed at the same time.
pub fn time_seed() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x1234_5678_9ABC_DEF0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delays_grow_exponentially_and_are_capped() {
        let p = BackoffPolicy {
            base_ms: 1_000,
            max_ms: 10_000,
            max_attempts: 10,
            jitter_ms: 0,
        };
        assert_eq!(p.delay_for_attempt(1, 0), Some(Duration::from_millis(1_000)));
        assert_eq!(p.delay_for_attempt(2, 0), Some(Duration::from_millis(2_000)));
        assert_eq!(p.delay_for_attempt(3, 0), Some(Duration::from_millis(4_000)));
        assert_eq!(p.delay_for_attempt(4, 0), Some(Duration::from_millis(8_000)));
        // Capped at max_ms.
        assert_eq!(p.delay_for_attempt(5, 0), Some(Duration::from_millis(10_000)));
        assert_eq!(p.delay_for_attempt(9, 0), Some(Duration::from_millis(10_000)));
    }

    #[test]
    fn attempt_budget_is_enforced() {
        let p = BackoffPolicy {
            base_ms: 100,
            max_ms: 1_000,
            max_attempts: 3,
            jitter_ms: 0,
        };
        assert!(p.allows_attempt(3));
        assert!(!p.allows_attempt(4));
        assert_eq!(p.delay_for_attempt(4, 0), None);
    }

    #[test]
    fn zero_max_attempts_disables_automatic_restart() {
        let p = BackoffPolicy {
            max_attempts: 0,
            ..Default::default()
        };
        assert!(!p.allows_attempt(1));
        assert_eq!(p.delay_for_attempt(1, 0), None);
    }

    #[test]
    fn jitter_is_bounded_and_deterministic() {
        let p = BackoffPolicy {
            base_ms: 1_000,
            max_ms: 60_000,
            max_attempts: 5,
            jitter_ms: 500,
        };
        for seed in 0..64u64 {
            let j = p.jitter_offset(seed);
            assert!(j <= 500, "jitter {j} exceeded window");
            assert_eq!(j, p.jitter_offset(seed), "jitter must be deterministic");
        }
        let base = p.delay_for_attempt(1, 0).unwrap().as_millis() as u64;
        let with_jitter = p.delay_for_attempt(1, 500).unwrap().as_millis() as u64;
        assert_eq!(with_jitter, base + 500);
    }

    #[test]
    fn jitter_actually_varies_between_seeds() {
        let p = BackoffPolicy::default();
        let values: std::collections::HashSet<u64> = (0..32).map(|s| p.jitter_offset(s)).collect();
        assert!(values.len() > 1, "jitter must not be constant");
    }
}
