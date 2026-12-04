//! Recovery state machine shared by every MobileCloud runtime.
//!
//! The same nine states are used by the Windows supervisor, the Android edge
//! node and the cloud control plane so that a single vocabulary describes the
//! whole mesh. The transitions are explicit: an illegal transition is a bug,
//! not something to paper over at runtime.

use serde::{Deserialize, Serialize};

/// The canonical lifecycle states of a MobileCloud runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RecoveryState {
    /// Process has started but has not yet loaded its configuration.
    Initializing,
    /// Dependency-ordered startup sequence is in progress.
    Starting,
    /// Core components are up; establishing the cloud control-plane link.
    Connecting,
    /// All required components are healthy and the control plane is reachable.
    Online,
    /// Running, but at least one non-critical component or the cloud link is unhealthy.
    Degraded,
    /// The cloud link dropped; the runtime is retrying with bounded backoff.
    Reconnecting,
    /// A crashed component is being restarted.
    Recovering,
    /// Intentionally stopped by an administrator. Never auto-restarted.
    Stopped,
    /// Unrecoverable failure (restart budget exhausted, or a critical component failed).
    Error,
}

impl RecoveryState {
    /// States from which the runtime must not continue on its own.
    pub fn is_terminal(self) -> bool {
        matches!(self, RecoveryState::Stopped | RecoveryState::Error)
    }

    /// Whether the runtime is actively doing work (not idle, not terminated).
    pub fn is_active(self) -> bool {
        !self.is_terminal()
    }

    /// Whether the runtime is serving traffic or close enough to do so.
    pub fn is_serving(self) -> bool {
        matches!(self, RecoveryState::Online)
    }

    /// Legal successor states for a given state.
    pub fn allowed_transitions(self) -> &'static [RecoveryState] {
        use RecoveryState::*;
        match self {
            Initializing => &[Starting, Stopped, Error],
            Starting => &[Connecting, Online, Degraded, Recovering, Reconnecting, Stopped, Error],
            Connecting => &[Online, Degraded, Reconnecting, Recovering, Stopped, Error],
            Online => &[Degraded, Reconnecting, Recovering, Stopped, Error],
            Degraded => &[Connecting, Online, Reconnecting, Recovering, Stopped, Error],
            Reconnecting => &[Connecting, Online, Degraded, Recovering, Stopped, Error],
            Recovering => &[Starting, Connecting, Online, Degraded, Reconnecting, Stopped, Error],
            // `Stopped` may only be left through an explicit operator action.
            Stopped => &[Starting],
            Error => &[Starting, Recovering, Stopped],
        }
    }

    /// True when `next` is a legal successor of `self`.
    pub fn can_transition_to(self, next: RecoveryState) -> bool {
        self.allowed_transitions().contains(&next)
    }

    /// Stable lowercase identifier used in structured logs and the status file.
    pub fn as_str(self) -> &'static str {
        match self {
            RecoveryState::Initializing => "initializing",
            RecoveryState::Starting => "starting",
            RecoveryState::Connecting => "connecting",
            RecoveryState::Online => "online",
            RecoveryState::Degraded => "degraded",
            RecoveryState::Reconnecting => "reconnecting",
            RecoveryState::Recovering => "recovering",
            RecoveryState::Stopped => "stopped",
            RecoveryState::Error => "error",
        }
    }
}

impl std::fmt::Display for RecoveryState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A rejected state transition. Kept separate so callers can log precisely
/// which edge was violated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IllegalTransition {
    pub from: RecoveryState,
    pub to: RecoveryState,
}

impl std::fmt::Display for IllegalTransition {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "illegal recovery transition {} -> {}",
            self.from, self.to
        )
    }
}

impl std::error::Error for IllegalTransition {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_states_are_stopped_and_error() {
        assert!(RecoveryState::Stopped.is_terminal());
        assert!(RecoveryState::Error.is_terminal());
        assert!(!RecoveryState::Online.is_terminal());
        assert!(!RecoveryState::Degraded.is_terminal());
    }

    #[test]
    fn stopped_cannot_leak_into_a_running_state_without_an_explicit_restart() {
        assert!(RecoveryState::Stopped.can_transition_to(RecoveryState::Starting));
        assert!(!RecoveryState::Stopped.can_transition_to(RecoveryState::Online));
        assert!(!RecoveryState::Stopped.can_transition_to(RecoveryState::Connecting));
    }

    #[test]
    fn online_degrades_and_recovers() {
        assert!(RecoveryState::Online.can_transition_to(RecoveryState::Degraded));
        assert!(RecoveryState::Online.can_transition_to(RecoveryState::Reconnecting));
        assert!(RecoveryState::Online.can_transition_to(RecoveryState::Recovering));
        assert!(RecoveryState::Degraded.can_transition_to(RecoveryState::Online));
        assert!(RecoveryState::Reconnecting.can_transition_to(RecoveryState::Connecting));
        assert!(RecoveryState::Reconnecting.can_transition_to(RecoveryState::Online));
    }

    #[test]
    fn error_can_be_retried_or_stopped() {
        assert!(RecoveryState::Error.can_transition_to(RecoveryState::Starting));
        assert!(RecoveryState::Error.can_transition_to(RecoveryState::Recovering));
        assert!(RecoveryState::Error.can_transition_to(RecoveryState::Stopped));
    }

    #[test]
    fn serialises_as_screaming_snake_case() {
        assert_eq!(
            serde_json::to_string(&RecoveryState::Reconnecting).unwrap(),
            "\"RECONNECTING\""
        );
    }
}
