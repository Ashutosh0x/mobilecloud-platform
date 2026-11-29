//! MobileCloud certificate engine — ACME lifecycle automation.
//!
//! The crate is a library: the daemon that would drive it is not written
//! yet, and the parts that decide *what gets published* and *what the CA
//! will look for* are pure functions that can be tested without a network.
//!
//! The modules are:
//!
//! * [`config`] — the operator-facing description of a certificate and the
//!   process-level engine settings.
//! * [`acme`] — the RFC 8555 primitives: account keys, JWK thumbprints, the
//!   directory document, and the `AcmeClient` trait a live transport
//!   implements.
//! * [`challenge`] — what the engine publishes for a challenge, and where.
//! * [`error`] — the single error type the crate speaks.

pub mod acme;
pub mod challenge;
pub mod config;
pub mod error;

pub use error::CertError;
