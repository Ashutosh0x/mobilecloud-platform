//! MobileCloud Windows Supervisor library.
//!
//! The crate is split so that the service host, the operator CLI and the
//! test-suite all share one implementation of the recovery state machine,
//! the backoff policy and the configuration model.

pub mod backoff;
pub mod ctl;
pub mod config;
pub mod health;
pub mod logging;
pub mod net;
pub mod proc;
pub mod service;
pub mod state;
pub mod supervisor;

pub use config::SupervisorConfig;
pub use state::RecoveryState;
pub use supervisor::{ExitReason, StatusSnapshot, Supervisor};

/// Crate version.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
