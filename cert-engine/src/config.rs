//! Certificate configuration and engine settings.
//!
//! A [`CertConfig`] is the operator-facing description of one certificate:
//! which names it covers, which ACME provider issues it, and when it should be
//! renewed. [`EngineConfig`] is process-level (where the store lives, which DNS
//! API to publish challenges to, whether simulated issuance is permitted).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use mc_dns_authority::record::validate_hostname;
use mc_dns_authority::wire::canonical_name;

/// Managed API default port. The DNS authority owns 8053; the cert engine 8054.
pub const DEFAULT_API_PORT: u16 = 8054;
/// Where the sovereign DNS authority's management API listens by default.
pub const DEFAULT_DNS_API_URL: &str = "http://127.0.0.1:8053";
/// Renew this many days before expiry unless a config says otherwise.
pub const DEFAULT_RENEW_DAYS: u32 = 30;
/// Lifetime of a simulated leaf, matching Let's Encrypt's 90-day default.
pub const SIMULATED_LIFETIME_DAYS: i64 = 90;

/// ACME certificate authorities this engine can drive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcmeProvider {
    LetsEncrypt,
    LetsEncryptStaging,
    ZeroSSL,
    BuyPass,
    GoogleTrustServices,
    /// Our own CA, used for service-to-service mTLS.
    InternalCA,
}

impl AcmeProvider {
    /// The RFC 8555 directory endpoint for this provider.
    pub fn directory_url(self) -> &'static str {
        match self {
            Self::LetsEncrypt => "https://acme-v02.api.letsencrypt.org/directory",
            Self::LetsEncryptStaging => "https://acme-staging-v02.api.letsencrypt.org/directory",
            Self::ZeroSSL => "https://acme.zerossl.com/v2/DV90",
            Self::BuyPass => "https://api.buypass.com/acme/directory",
            Self::GoogleTrustServices => "https://dv.acme-v02.api.pki.goog/directory",
            Self::InternalCA => "https://ca.internal.mobilecloud/directory",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::LetsEncrypt => "letsencrypt",
            Self::LetsEncryptStaging => "letsencrypt_staging",
            Self::ZeroSSL => "zerossl",
            Self::BuyPass => "buypass",
            Self::GoogleTrustServices => "google_trust_services",
            Self::InternalCA => "internal_ca",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().replace('-', "_").as_str() {
            "letsencrypt" | "lets_encrypt" | "le" => Some(Self::LetsEncrypt),
            "letsencrypt_staging" | "staging" => Some(Self::LetsEncryptStaging),
            "zerossl" | "zero_ssl" => Some(Self::ZeroSSL),
            "buypass" | "buy_pass" => Some(Self::BuyPass),
            "google_trust_services" | "gts" => Some(Self::GoogleTrustServices),
            "internal_ca" | "internal" => Some(Self::InternalCA),
            _ => None,
        }
    }

    /// A staging or internal authority issues untrusted leaves.
    pub fn is_staging(self) -> bool {
        matches!(self, Self::LetsEncryptStaging)
    }

    /// Public authorities require a live network path to the directory.
    pub fn is_public(self) -> bool {
        !matches!(self, Self::InternalCA)
    }
}

/// The key algorithm requested on the CSR.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyType {
    EcdsaP256,
    EcdsaP384,
    Rsa2048,
    Rsa4096,
    Ed25519,
}

impl KeyType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EcdsaP256 => "ecdsa_p256",
            Self::EcdsaP384 => "ecdsa_p384",
            Self::Rsa2048 => "rsa2048",
            Self::Rsa4096 => "rsa4096",
            Self::Ed25519 => "ed25519",
        }
    }

    /// ECDSA P-256 is the default: broadest client support at the smallest size.
    pub fn is_default_choice(self) -> bool {
        matches!(self, Self::EcdsaP256)
    }
}

/// One certificate's desired state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CertConfig {
    pub domain: String,
    #[serde(default)]
    pub san_domains: Vec<String>,
    pub acme_provider: AcmeProvider,
    #[serde(default = "default_true")]
    pub auto_renew: bool,
    #[serde(default = "default_renew_days")]
    pub renew_days_before_expiry: u32,
    #[serde(default = "default_key_type")]
    pub key_type: KeyType,
    /// Explicit DNS zone override. When absent the zone is derived from the
    /// domain with [`registrable_zone`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_renew_days() -> u32 {
    DEFAULT_RENEW_DAYS
}

fn default_key_type() -> KeyType {
    KeyType::EcdsaP256
}

impl CertConfig {
    pub fn new(domain: &str, acme_provider: AcmeProvider) -> Self {
        Self {
            domain: canonical_name(domain),
            san_domains: Vec::new(),
            acme_provider,
            auto_renew: true,
            renew_days_before_expiry: DEFAULT_RENEW_DAYS,
            key_type: KeyType::EcdsaP256,
            zone: None,
        }
    }

    pub fn with_san(mut self, san: &str) -> Self {
        let san = canonical_name(san);
        if !san.is_empty() && san != self.domain && !self.san_domains.contains(&san) {
            self.san_domains.push(san);
        }
        self
    }

    pub fn with_zone(mut self, zone: &str) -> Self {
        self.zone = Some(canonical_name(zone));
        self
    }

    /// Every identifier in the order, canonicalised and de-duplicated with the
    /// subject domain first. ACME requires the first identifier to be the CN.
    pub fn identifiers(&self) -> Vec<String> {
        let mut names = vec![self.domain.clone()];
        for san in &self.san_domains {
            let san = canonical_name(san);
            if !san.is_empty() && !names.contains(&san) {
                names.push(san);
            }
        }
        names
    }

    /// The DNS zone the `_acme-challenge` record is published under.
    pub fn zone(&self) -> String {
        match &self.zone {
            Some(zone) if !zone.is_empty() => zone.clone(),
            _ => registrable_zone(&self.domain),
        }
    }

    /// Reject anything the ACME server would reject anyway, before we spend an
    /// order on it.
    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.domain.is_empty() {
            return Err(ConfigError::InvalidDomain(String::new()));
        }
        for name in self.identifiers() {
            validate_hostname(&name).map_err(|_| ConfigError::InvalidDomain(name.clone()))?;
            if registrable_zone(&name).is_empty() {
                return Err(ConfigError::InvalidDomain(name));
            }
        }
        let zone = self.zone();
        if !self
            .identifiers()
            .iter()
            .any(|name| name == &zone || name.ends_with(&format!(".{zone}")))
        {
            return Err(ConfigError::ZoneMismatch {
                zone,
                domain: self.domain.clone(),
            });
        }
        if self.renew_days_before_expiry > SIMULATED_LIFETIME_DAYS as u32 {
            return Err(ConfigError::RenewWindowTooLarge(
                self.renew_days_before_expiry,
            ));
        }
        Ok(())
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error("'{0}' is not a valid certificate domain")]
    InvalidDomain(String),
    #[error("zone '{zone}' does not contain domain '{domain}'")]
    ZoneMismatch { zone: String, domain: String },
    #[error("renew_days_before_expiry {0} exceeds any supported certificate lifetime")]
    RenewWindowTooLarge(u32),
    #[error("unknown ACME provider '{0}'")]
    UnknownProvider(String),
}

/// Multi-label public suffixes that must be treated as one label when deriving
/// the registrable zone. This is a small, explicit table rather than a full
/// Public Suffix List: a wrong zone means the `_acme-challenge` record lands in
/// the wrong place, so the list stays auditable.
const MULTI_LABEL_SUFFIXES: &[&str] = &[
    "co.uk", "org.uk", "ac.uk", "gov.uk", "co.jp", "ne.jp", "or.jp", "co.in", "net.in", "org.in",
    "co.nz", "co.za", "com.au", "net.au", "org.au", "com.br", "com.cn", "com.hk", "com.sg",
    "com.mx", "co.kr", "com.tw",
];

/// The registrable zone of a host: `www.auth.furlpay.com` -> `furlpay.com`.
///
/// Returns an empty string when there are not enough labels to form a zone
/// (`"localhost"`, `"com"`).
pub fn registrable_zone(host: &str) -> String {
    let host = canonical_name(host);
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return String::new();
    }
    let tail_two = labels[labels.len() - 2..].join(".");
    // A public suffix on its own is not a registrable zone.
    if MULTI_LABEL_SUFFIXES.contains(&host.as_str()) {
        return String::new();
    }
    if MULTI_LABEL_SUFFIXES.contains(&tail_two.as_str()) {
        if labels.len() < 3 {
            return String::new();
        }
        return labels[labels.len() - 3..].join(".");
    }
    tail_two
}

/// Process-level settings.
#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub store_path: PathBuf,
    /// Base URL of the sovereign DNS authority's management API.
    pub dns_api_url: String,
    pub dns_api_token: Option<String>,
    pub api_addr: SocketAddr,
    pub api_token: Option<String>,
    /// Simulated issuance must be opted into explicitly: it produces untrusted
    /// material and must never be mistaken for a real certificate.
    pub allow_simulated: bool,
    pub renew_interval_secs: u64,
    /// Where the certificate configs are loaded from.
    pub config_path: Option<PathBuf>,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            store_path: PathBuf::from("certs"),
            dns_api_url: DEFAULT_DNS_API_URL.to_string(),
            dns_api_token: None,
            api_addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), DEFAULT_API_PORT),
            api_token: None,
            allow_simulated: false,
            renew_interval_secs: 3600,
            config_path: None,
        }
    }
}

impl EngineConfig {
    pub fn from_env() -> Result<Self, String> {
        let mut config = Self::default();
        if let Some(raw) = env("MC_CERT_STORE") {
            config.store_path = PathBuf::from(raw);
        }
        if let Some(raw) = env("MC_DNS_API_URL") {
            config.dns_api_url = raw.trim_end_matches('/').to_string();
        }
        config.dns_api_token = env("MC_DNS_API_TOKEN");
        config.api_token = env("MC_CERT_API_TOKEN");
        if let Some(raw) = env("MC_CERT_API") {
            config.api_addr = parse_addr("MC_CERT_API", &raw)?;
        }
        if let Some(raw) = env("MC_CERT_CONFIG") {
            config.config_path = Some(PathBuf::from(raw));
        }
        if let Some(raw) = env("MC_CERT_ALLOW_SIMULATED") {
            config.allow_simulated = matches!(raw.trim(), "1" | "true" | "yes");
        }
        if let Some(raw) = env("MC_CERT_RENEW_INTERVAL") {
            config.renew_interval_secs = raw
                .trim()
                .parse()
                .map_err(|_| format!("MC_CERT_RENEW_INTERVAL '{raw}' is not a number"))?;
        }
        Ok(config)
    }
}

fn env(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|value| !value.is_empty())
}

/// Accept a bare port (`8054`) or a full `host:port` for an address variable.
pub fn parse_addr(key: &str, raw: &str) -> Result<SocketAddr, String> {
    let raw = raw.trim();
    if let Ok(port) = raw.parse::<u16>() {
        return Ok(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port));
    }
    raw.parse()
        .map_err(|_| format!("{key} '{raw}' is neither a port nor a host:port"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registrable_zone_handles_plain_and_multi_label_suffixes() {
        assert_eq!(registrable_zone("furlpay.com"), "furlpay.com");
        assert_eq!(registrable_zone("auth.furlpay.com"), "furlpay.com");
        assert_eq!(registrable_zone("a.b.c.furlpay.com"), "furlpay.com");
        assert_eq!(registrable_zone("shop.example.co.uk"), "example.co.uk");
        assert_eq!(registrable_zone("FURLPAY.COM."), "furlpay.com");
        assert_eq!(registrable_zone("localhost"), "");
        assert_eq!(registrable_zone("com"), "");
        assert_eq!(registrable_zone("co.uk"), "");
    }

    #[test]
    fn identifiers_deduplicate_and_keep_the_subject_first() {
        let config = CertConfig::new("furlpay.com", AcmeProvider::LetsEncrypt)
            .with_san("www.furlpay.com")
            .with_san("WWW.furlpay.com")
            .with_san("furlpay.com");
        assert_eq!(config.identifiers(), vec!["furlpay.com", "www.furlpay.com"]);
    }

    #[test]
    fn zone_override_wins_over_derivation() {
        let config = CertConfig::new("www.furlpay.com", AcmeProvider::LetsEncrypt);
        assert_eq!(config.zone(), "furlpay.com");
        let overridden = config.with_zone("example.co.uk");
        assert_eq!(overridden.zone(), "example.co.uk");
    }

    #[test]
    fn provider_directory_urls_are_stable() {
        assert_eq!(
            AcmeProvider::LetsEncrypt.directory_url(),
            "https://acme-v02.api.letsencrypt.org/directory"
        );
        assert!(AcmeProvider::LetsEncryptStaging.is_staging());
        assert!(AcmeProvider::LetsEncryptStaging.is_public());
        assert!(!AcmeProvider::InternalCA.is_public());
        assert_eq!(
            AcmeProvider::parse("GTS"),
            Some(AcmeProvider::GoogleTrustServices)
        );
        assert_eq!(AcmeProvider::parse("nope"), None);
    }

    #[test]
    fn validate_rejects_bad_domains_and_oversized_renew_windows() {
        let good =
            CertConfig::new("furlpay.com", AcmeProvider::LetsEncrypt).with_san("www.furlpay.com");
        assert!(good.validate().is_ok());

        let empty = CertConfig::new("", AcmeProvider::LetsEncrypt);
        assert!(matches!(
            empty.validate(),
            Err(ConfigError::InvalidDomain(_))
        ));

        let mut oversized = CertConfig::new("furlpay.com", AcmeProvider::LetsEncrypt);
        oversized.renew_days_before_expiry = 120;
        assert_eq!(
            oversized.validate(),
            Err(ConfigError::RenewWindowTooLarge(120))
        );

        let mismatch =
            CertConfig::new("furlpay.com", AcmeProvider::LetsEncrypt).with_zone("other.com");
        assert!(matches!(
            mismatch.validate(),
            Err(ConfigError::ZoneMismatch { .. })
        ));
    }

    #[test]
    fn parse_addr_accepts_a_port_or_a_socket() {
        assert_eq!(parse_addr("MC_CERT_API", "8054").unwrap().port(), 8054);
        assert_eq!(
            parse_addr("MC_CERT_API", "10.0.0.1:9000").unwrap().port(),
            9000
        );
        assert!(parse_addr("MC_CERT_API", "nonsense").is_err());
    }
}
