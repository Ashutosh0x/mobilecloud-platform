//! The single error type shared by the engine, its ACME client and its
//! publishers. One type keeps the API layer's mapping trivial and keeps an
//! operator's log lines uniform.

use thiserror::Error;

use crate::config::ConfigError;

#[derive(Debug, Error)]
pub enum CertError {
    #[error("{0}")]
    Config(#[from] ConfigError),
    #[error("acme protocol error: {0}")]
    Acme(String),
    #[error("challenge for '{identifier}' failed: {reason}")]
    ChallengeFailed { identifier: String, reason: String },
    #[error("the CA refused to issue for '{identifier}': {reason}")]
    Rejected { identifier: String, reason: String },
    #[error("dns publisher error: {0}")]
    Publisher(String),
    #[error("the sovereign DNS authority rejected the challenge record: {0}")]
    DnsApi(String),
    #[error("no certificate is stored for '{0}'")]
    NotFound(String),
    #[error("certificate config for '{0}' is already registered")]
    AlreadyRegistered(String),
    #[error("simulated issuance is disabled: set MC_CERT_ALLOW_SIMULATED=1 to permit untrusted test material")]
    SimulatedNotAllowed,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}
