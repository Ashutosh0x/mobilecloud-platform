//! ACME challenges: what the engine publishes, and where.
//!
//! The engine never lets the CA choose how a challenge is answered. It derives
//! the exact record or HTTP resource itself ([`Challenge`]), publishes it
//! through a [`ChallengePublisher`], and only then tells the CA to look. That
//! ordering is what makes the flow testable without a network and auditable in
//! production.

use std::collections::BTreeMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::json;

use mc_dns_authority::wire::canonical_name;

use crate::acme::{
    dns01_record_name, http01_path, AcmeAccountKey, ACME_CHALLENGE_LABEL, CHALLENGE_TTL,
};
use crate::config::registrable_zone;
use crate::error::CertError;

/// How a challenge is answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChallengeType {
    /// A TXT record under `_acme-challenge`, published through our own DNS.
    Dns01,
    /// A file served from the edge proxy.
    Http01,
}

impl ChallengeType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dns01 => "dns-01",
            Self::Http01 => "http-01",
        }
    }
}

/// A fully-derived challenge, ready to publish.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Challenge {
    pub kind: ChallengeType,
    /// The identifier being authorised, e.g. `www.furlpay.com`.
    pub identifier: String,
    pub token: String,
    pub key_authorization: String,
    /// DNS-01: the zone the TXT record belongs to.
    pub zone: String,
    /// DNS-01: the owner name relative to the zone.
    pub relative_name: String,
    /// DNS-01: the fully-qualified owner name.
    pub fqdn: String,
    /// DNS-01: the TXT value to publish.
    pub txt_value: Option<String>,
    /// HTTP-01: the request path.
    pub http_path: Option<String>,
    /// HTTP-01: the response body (always the key authorization).
    pub http_body: Option<String>,
    pub ttl: u32,
}

impl Challenge {
    /// Derive a DNS-01 challenge for `identifier`.
    pub fn dns01(identifier: &str, token: &str, key: &AcmeAccountKey) -> Result<Self, CertError> {
        let identifier = canonical_name(identifier);
        // The zone comes from the *identifier*, not from the challenge record
        // name. `_acme-challenge.localhost` has two labels and would look
        // registrable, so a zone-less host would slip through and the
        // `_acme-challenge` record would land in the wrong place — which is
        // the one failure this derivation exists to prevent.
        let zone = registrable_zone(&identifier);
        if zone.is_empty() {
            return Err(CertError::Acme(format!(
                "cannot derive a zone for '{identifier}'"
            )));
        }
        let fqdn = dns01_record_name(&identifier);
        let relative_name = relative_to(&fqdn, &zone);
        Ok(Self {
            kind: ChallengeType::Dns01,
            identifier,
            token: token.to_string(),
            key_authorization: key.key_authorization(token)?,
            zone,
            relative_name,
            fqdn,
            txt_value: Some(key.dns01_txt_value(token)?),
            http_path: None,
            http_body: None,
            ttl: CHALLENGE_TTL,
        })
    }

    /// Derive an HTTP-01 challenge for `identifier`.
    pub fn http01(identifier: &str, token: &str, key: &AcmeAccountKey) -> Result<Self, CertError> {
        let identifier = canonical_name(identifier);
        let key_authorization = key.key_authorization(token)?;
        Ok(Self {
            kind: ChallengeType::Http01,
            identifier,
            token: token.to_string(),
            key_authorization: key_authorization.clone(),
            zone: String::new(),
            relative_name: String::new(),
            fqdn: String::new(),
            txt_value: None,
            http_path: Some(http01_path(token)),
            http_body: Some(key_authorization),
            ttl: CHALLENGE_TTL,
        })
    }
}

/// `_acme-challenge.www.furlpay.com` minus `furlpay.com` is `_acme-challenge.www`.
fn relative_to(fqdn: &str, zone: &str) -> String {
    fqdn.strip_suffix(&format!(".{zone}"))
        .unwrap_or(fqdn)
        .to_string()
}

/// Publishes and removes the resources a challenge needs.
#[async_trait]
pub trait ChallengePublisher: Send + Sync {
    async fn publish(&self, challenge: &Challenge) -> Result<(), CertError>;
    async fn cleanup(&self, challenge: &Challenge) -> Result<(), CertError>;
}

/// Reads back what was published, the way a CA would.
#[async_trait]
pub trait ChallengeVerifier: Send + Sync {
    async fn lookup_dns01(&self, fqdn: &str) -> Vec<String>;
    async fn lookup_http01(&self, token: &str) -> Option<String>;
}

// ---------------------------------------------------------------------------
// In-memory publisher/verifier
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct MemoryInner {
    dns: BTreeMap<String, Vec<String>>,
    http: BTreeMap<String, String>,
    published: usize,
    cleaned: usize,
}

/// A publisher that keeps everything in memory. Used by the simulated CA and
/// by tests; it doubles as the verifier so a test can assert exactly what was
/// published and that it was removed again.
#[derive(Debug, Default)]
pub struct MemoryPublisher {
    inner: Mutex<MemoryInner>,
}

impl MemoryPublisher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn published_count(&self) -> usize {
        self.inner.lock().expect("publisher lock").published
    }

    pub fn cleaned_count(&self) -> usize {
        self.inner.lock().expect("publisher lock").cleaned
    }

    /// How many DNS records are currently live.
    pub fn live_dns_records(&self) -> usize {
        self.inner
            .lock()
            .expect("publisher lock")
            .dns
            .values()
            .map(Vec::len)
            .sum()
    }
}

#[async_trait]
impl ChallengePublisher for MemoryPublisher {
    async fn publish(&self, challenge: &Challenge) -> Result<(), CertError> {
        let mut inner = self.inner.lock().expect("publisher lock");
        match challenge.kind {
            ChallengeType::Dns01 => {
                let value = challenge.txt_value.clone().ok_or_else(|| {
                    CertError::Publisher("dns-01 challenge has no TXT value".into())
                })?;
                inner
                    .dns
                    .entry(challenge.fqdn.clone())
                    .or_default()
                    .push(value);
            }
            ChallengeType::Http01 => {
                let body = challenge
                    .http_body
                    .clone()
                    .ok_or_else(|| CertError::Publisher("http-01 challenge has no body".into()))?;
                inner.http.insert(challenge.token.clone(), body);
            }
        }
        inner.published += 1;
        Ok(())
    }

    async fn cleanup(&self, challenge: &Challenge) -> Result<(), CertError> {
        let mut inner = self.inner.lock().expect("publisher lock");
        match challenge.kind {
            ChallengeType::Dns01 => {
                if let Some(values) = inner.dns.get_mut(&challenge.fqdn) {
                    if let Some(index) = challenge
                        .txt_value
                        .as_ref()
                        .and_then(|value| values.iter().position(|existing| existing == value))
                    {
                        values.remove(index);
                    }
                    if values.is_empty() {
                        inner.dns.remove(&challenge.fqdn);
                    }
                }
            }
            ChallengeType::Http01 => {
                inner.http.remove(&challenge.token);
            }
        }
        inner.cleaned += 1;
        Ok(())
    }
}

#[async_trait]
impl ChallengeVerifier for MemoryPublisher {
    async fn lookup_dns01(&self, fqdn: &str) -> Vec<String> {
        self.inner
            .lock()
            .expect("publisher lock")
            .dns
            .get(fqdn)
            .cloned()
            .unwrap_or_default()
    }

    async fn lookup_http01(&self, token: &str) -> Option<String> {
        self.inner
            .lock()
            .expect("publisher lock")
            .http
            .get(token)
            .cloned()
    }
}

// ---------------------------------------------------------------------------
// Sovereign DNS publisher
// ---------------------------------------------------------------------------

/// Publishes DNS-01 challenges through the MobileCloud sovereign DNS
/// authority, which is the whole point of Layer 1 existing before Layer 4.
///
/// The record lands in the *authoritative* zone, so a CA's resolver reaches it
/// without any third-party DNS provider in the path.
pub struct SovereignDnsPublisher {
    client: reqwest::Client,
    base_url: String,
    token: Option<String>,
}

impl SovereignDnsPublisher {
    pub fn new(base_url: &str, token: Option<String>) -> Self {
        Self {
            client: reqwest::Client::new(),
            base_url: base_url.trim_end_matches('/').to_string(),
            token,
        }
    }

    fn records_url(&self, zone: &str) -> String {
        format!("{}/api/v1/dns/zones/{zone}/records", self.base_url)
    }

    fn request(&self, method: reqwest::Method, url: String) -> reqwest::RequestBuilder {
        let builder = self.client.request(method, url);
        match &self.token {
            Some(token) => builder.bearer_auth(token),
            None => builder,
        }
    }
}

#[async_trait]
impl ChallengePublisher for SovereignDnsPublisher {
    async fn publish(&self, challenge: &Challenge) -> Result<(), CertError> {
        let ChallengeType::Dns01 = challenge.kind else {
            return Err(CertError::Publisher(
                "the sovereign DNS publisher only handles dns-01 challenges".into(),
            ));
        };
        let value = challenge
            .txt_value
            .clone()
            .ok_or_else(|| CertError::Publisher("dns-01 challenge has no TXT value".into()))?;
        let body = json!({
            "name": challenge.relative_name,
            "type": "TXT",
            "value": value,
            "ttl": challenge.ttl,
        });
        let response = self
            .request(reqwest::Method::POST, self.records_url(&challenge.zone))
            .json(&body)
            .send()
            .await
            .map_err(|error| CertError::DnsApi(error.to_string()))?;
        if !response.status().is_success() {
            let status = response.status();
            let detail = response.text().await.unwrap_or_default();
            return Err(CertError::DnsApi(format!("publish {status}: {detail}")));
        }
        Ok(())
    }

    async fn cleanup(&self, challenge: &Challenge) -> Result<(), CertError> {
        let value = challenge
            .txt_value
            .clone()
            .ok_or_else(|| CertError::Publisher("dns-01 challenge has no TXT value".into()))?;
        let url = self.records_url(&challenge.zone);
        let response = self
            .request(reqwest::Method::GET, url.clone())
            .send()
            .await
            .map_err(|error| CertError::DnsApi(error.to_string()))?;
        if !response.status().is_success() {
            return Err(CertError::DnsApi(format!(
                "list for cleanup failed: {}",
                response.status()
            )));
        }
        let records: Vec<serde_json::Value> = response
            .json()
            .await
            .map_err(|error| CertError::DnsApi(error.to_string()))?;

        let mut last_error = None;
        for record in records {
            let matches = record.get("name").and_then(|v| v.as_str())
                == Some(challenge.relative_name.as_str())
                && record.get("type").and_then(|v| v.as_str()) == Some("TXT")
                && record.get("value").and_then(|v| v.as_str()) == Some(value.as_str());
            let Some(id) = record.get("id").and_then(|v| v.as_u64()) else {
                continue;
            };
            if !matches {
                continue;
            }
            let delete = self
                .request(reqwest::Method::DELETE, format!("{url}/{id}"))
                .send()
                .await
                .map_err(|error| CertError::DnsApi(error.to_string()))?;
            if !delete.status().is_success() {
                last_error = Some(CertError::DnsApi(format!(
                    "delete {id} failed: {}",
                    delete.status()
                )));
            }
        }
        match last_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

/// Whether a challenge's owner name is the ACME challenge label.
pub fn is_challenge_name(relative_name: &str) -> bool {
    relative_name == ACME_CHALLENGE_LABEL
        || relative_name.starts_with(&format!("{ACME_CHALLENGE_LABEL}."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acme::JsonWebKey;

    fn key() -> AcmeAccountKey {
        AcmeAccountKey::new(JsonWebKey::ec_p256([3u8; 32], [4u8; 32]))
    }

    #[test]
    fn dns01_splits_into_zone_and_relative_name() {
        let challenge = Challenge::dns01("www.furlpay.com", "tok", &key()).expect("challenge");
        assert_eq!(challenge.fqdn, "_acme-challenge.www.furlpay.com");
        assert_eq!(challenge.zone, "furlpay.com");
        assert_eq!(challenge.relative_name, "_acme-challenge.www");
        assert_eq!(challenge.ttl, 60);
        assert!(is_challenge_name(&challenge.relative_name));
        assert!(challenge.txt_value.is_some());
        assert!(challenge.http_path.is_none());
    }

    #[test]
    fn a_wildcard_publishes_at_the_base_name() {
        let challenge = Challenge::dns01("*.furlpay.com", "tok", &key()).expect("challenge");
        assert_eq!(challenge.fqdn, "_acme-challenge.furlpay.com");
        assert_eq!(challenge.relative_name, "_acme-challenge");
        assert_eq!(challenge.zone, "furlpay.com");
    }

    #[test]
    fn http01_carries_the_key_authorization_as_its_body() {
        let challenge = Challenge::http01("furlpay.com", "tok", &key()).expect("challenge");
        assert_eq!(
            challenge.http_path.as_deref(),
            Some("/.well-known/acme-challenge/tok")
        );
        assert_eq!(
            challenge.http_body.as_deref(),
            Some(challenge.key_authorization.as_str())
        );
        assert!(challenge.txt_value.is_none());
    }

    #[test]
    fn a_zone_less_identifier_is_rejected() {
        assert!(Challenge::dns01("localhost", "tok", &key()).is_err());
    }

    #[tokio::test]
    async fn memory_publisher_round_trips_and_cleans_up() {
        let publisher = MemoryPublisher::new();
        let challenge = Challenge::dns01("furlpay.com", "tok", &key()).expect("challenge");

        publisher.publish(&challenge).await.expect("publish");
        assert_eq!(publisher.published_count(), 1);
        assert_eq!(publisher.live_dns_records(), 1);
        assert_eq!(
            publisher.lookup_dns01(&challenge.fqdn).await,
            vec![challenge.txt_value.clone().unwrap()]
        );

        publisher.cleanup(&challenge).await.expect("cleanup");
        assert_eq!(publisher.cleaned_count(), 1);
        assert_eq!(publisher.live_dns_records(), 0);
        assert!(publisher.lookup_dns01(&challenge.fqdn).await.is_empty());
    }
}
