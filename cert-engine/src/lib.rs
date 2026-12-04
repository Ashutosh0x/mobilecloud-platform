//! MobileCloud certificate engine — ACME lifecycle automation & daemon.
//!
//! * [`config`] — certificate and process-level engine configuration.
//! * [`acme`] — RFC 8555 primitives (account keys, JWK thumbprints, directory, `AcmeClient`).
//! * [`challenge`] — DNS-01 / HTTP-01 challenge derivation and [`challenge::SovereignDnsPublisher`].
//! * [`client`] — production ES256 RFC 8555 HTTP ACME client + PKCS#10 CSR builder & orchestrator.
//! * [`store`] — persistent disk store for cert configs and issued PEM material.
//! * [`error`] — the unified `CertError` type.

pub mod acme;
pub mod challenge;
pub mod client;
pub mod config;
pub mod error;
pub mod store;

pub use error::CertError;
