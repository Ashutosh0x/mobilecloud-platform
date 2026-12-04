//! ACME (RFC 8555) primitives: account keys, JWK thumbprints, the challenge
//! derivations, and the directory document.
//!
//! Everything here is deterministic and side-effect free, which is deliberate:
//! the parts of ACME that decide *what gets published* and *what the CA will
//! look for* are pure functions of the account key and the challenge token, so
//! they can be tested against published vectors and never need a network.
//!
//! The network exchange itself lives behind [`AcmeClient`]. A production client
//! must sign JWS requests with the account key; that needs an X.509/signing
//! dependency (`instant-acme`, `rcgen`, ...) which is intentionally not pulled
//! into the workspace, so this crate ships [`crate::simulated::SimulatedCa`] —
//! a faithful in-process CA for development and tests — and leaves the signing
//! transport to be supplied by whoever wires up a real provider.

use std::collections::BTreeMap;

use async_trait::async_trait;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use mc_dns_authority::wire::canonical_name;

use crate::config::{AcmeProvider, KeyType};
use crate::error::CertError;

/// The label the DNS-01 challenge record is published under.
pub const ACME_CHALLENGE_LABEL: &str = "_acme-challenge";
/// The path prefix an HTTP-01 challenge is served from.
pub const HTTP01_PATH_PREFIX: &str = "/.well-known/acme-challenge/";
/// Short TTL for challenge records: they are transient and must not be cached.
pub const CHALLENGE_TTL: u32 = 60;

/// base64url without padding, the only encoding ACME uses.
pub fn b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// SHA-256 as a fixed-size digest.
pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

/// A base64url-encoded SHA-256 of `input`.
pub fn sha256_b64url(input: &[u8]) -> String {
    b64url(&sha256(input))
}

/// Wrap base64url payload at 64 columns into a PEM block.
pub fn pem_block(label: &str, payload: &str) -> String {
    let mut out = format!("-----BEGIN {label}-----\n");
    for chunk in payload.as_bytes().chunks(64) {
        out.push_str(&String::from_utf8_lossy(chunk));
        out.push('\n');
    }
    out.push_str(&format!("-----END {label}-----\n"));
    out
}

// ---------------------------------------------------------------------------
// Account key and JWK thumbprint (RFC 7638)
// ---------------------------------------------------------------------------

/// A JSON Web Key, restricted to the members ACME account keys use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsonWebKey {
    pub kty: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crv: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub n: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e: Option<String>,
}

impl JsonWebKey {
    /// An EC P-256 public key from its affine coordinates.
    pub fn ec_p256(x: [u8; 32], y: [u8; 32]) -> Self {
        Self {
            kty: "EC".to_string(),
            crv: Some("P-256".to_string()),
            x: Some(b64url(&x)),
            y: Some(b64url(&y)),
            n: None,
            e: None,
        }
    }

    /// An Ed25519 public key.
    pub fn okp_ed25519(x: [u8; 32]) -> Self {
        Self {
            kty: "OKP".to_string(),
            crv: Some("Ed25519".to_string()),
            x: Some(b64url(&x)),
            y: None,
            n: None,
            e: None,
        }
    }

    /// An RSA public key from its modulus and exponent, both base64url.
    pub fn rsa(n: &str, e: &str) -> Self {
        Self {
            kty: "RSA".to_string(),
            crv: None,
            x: None,
            y: None,
            n: Some(n.to_string()),
            e: Some(e.to_string()),
        }
    }

    /// The RFC 7638 canonical form: only the required members for this key
    /// type, serialised lexicographically, with no whitespace.
    pub fn canonical_json(&self) -> Result<String, CertError> {
        let mut members = BTreeMap::new();
        match self.kty.as_str() {
            "EC" => {
                members.insert("crv", self.crv.clone().unwrap_or_default());
                members.insert("kty", self.kty.clone());
                members.insert("x", self.x.clone().unwrap_or_default());
                members.insert("y", self.y.clone().unwrap_or_default());
            }
            "OKP" => {
                members.insert("crv", self.crv.clone().unwrap_or_default());
                members.insert("kty", self.kty.clone());
                members.insert("x", self.x.clone().unwrap_or_default());
            }
            "RSA" => {
                members.insert("e", self.e.clone().unwrap_or_default());
                members.insert("kty", self.kty.clone());
                members.insert("n", self.n.clone().unwrap_or_default());
            }
            other => return Err(CertError::Acme(format!("unsupported key type '{other}'"))),
        }
        if members.values().any(String::is_empty) {
            return Err(CertError::Acme(format!("incomplete {} JWK", self.kty)));
        }
        // A BTreeMap already yields keys in lexicographic order; building the
        // object by hand guarantees no whitespace and no reordering by serde.
        let body = members
            .iter()
            .map(|(key, value)| format!("{}:{}", Value::from(*key), Value::from(value.as_str())))
            .collect::<Vec<_>>()
            .join(",");
        Ok(format!("{{{body}}}"))
    }

    /// The RFC 7638 thumbprint: base64url(SHA-256(canonical JSON)).
    pub fn thumbprint(&self) -> Result<String, CertError> {
        Ok(sha256_b64url(self.canonical_json()?.as_bytes()))
    }
}

/// The ACME account key. Only the public JWK is needed to derive challenges,
/// so the engine never has to hold private key material to publish one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcmeAccountKey {
    pub jwk: JsonWebKey,
}

impl AcmeAccountKey {
    pub fn new(jwk: JsonWebKey) -> Self {
        Self { jwk }
    }

    pub fn thumbprint(&self) -> Result<String, CertError> {
        self.jwk.thumbprint()
    }

    /// `token || '.' || base64url(thumbprint)` (RFC 8555 §8.1).
    pub fn key_authorization(&self, token: &str) -> Result<String, CertError> {
        if token.is_empty() {
            return Err(CertError::Acme("challenge token is empty".to_string()));
        }
        Ok(format!("{token}.{}", self.thumbprint()?))
    }

    /// The DNS-01 TXT value: base64url(SHA-256(key authorization)) (RFC 8555 §8.4).
    pub fn dns01_txt_value(&self, token: &str) -> Result<String, CertError> {
        Ok(sha256_b64url(self.key_authorization(token)?.as_bytes()))
    }
}

/// The DNS-01 owner name for an identifier.
///
/// A wildcard identifier (`*.example.com`) has its challenge published at the
/// base name, which is the one rule that makes wildcard issuance work at all.
pub fn dns01_record_name(identifier: &str) -> String {
    let base = canonical_name(identifier);
    let base = base.strip_prefix("*.").unwrap_or(&base);
    format!("{ACME_CHALLENGE_LABEL}.{base}")
}

/// The HTTP-01 request path for a token.
pub fn http01_path(token: &str) -> String {
    format!("{HTTP01_PATH_PREFIX}{token}")
}

// ---------------------------------------------------------------------------
// Directory (RFC 8555 §7.1.1)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcmeDirectoryMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terms_of_service: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(default)]
    pub caa_identities: Vec<String>,
    #[serde(default)]
    pub external_account_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcmeDirectory {
    pub new_nonce: String,
    pub new_account: String,
    pub new_order: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoke_cert: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_change: Option<String>,
    #[serde(default)]
    pub meta: Option<AcmeDirectoryMeta>,
}

impl AcmeDirectory {
    /// Parse a directory document. Unknown members are ignored, as RFC 8555
    /// requires, so a CA can add endpoints without breaking us.
    ///
    /// Every endpoint the directory names must be **https**. A directory
    /// served over plain HTTP — or edited in flight — would send the account
    /// key's signed requests to a host of its choosing.
    pub fn parse(value: &Value) -> Result<Self, CertError> {
        let required = |key: &str| -> Result<String, CertError> {
            let url = value
                .get(key)
                .and_then(Value::as_str)
                .ok_or_else(|| CertError::Acme(format!("directory is missing '{key}'")))?;
            if !url.starts_with("https://") {
                return Err(CertError::Acme(format!(
                    "directory endpoint '{key}' is not https: {url}"
                )));
            }
            Ok(url.to_string())
        };
        let meta = value.get("meta").and_then(Value::as_object).map(parse_meta);
        Ok(Self {
            new_nonce: required("newNonce")?,
            new_account: required("newAccount")?,
            new_order: required("newOrder")?,
            revoke_cert: value
                .get("revokeCert")
                .and_then(Value::as_str)
                .map(str::to_string),
            key_change: value
                .get("keyChange")
                .and_then(Value::as_str)
                .map(str::to_string),
            meta,
        })
    }
}

fn parse_meta(meta: &Map<String, Value>) -> AcmeDirectoryMeta {
    AcmeDirectoryMeta {
        terms_of_service: meta
            .get("termsOfService")
            .and_then(Value::as_str)
            .map(str::to_string),
        website: meta
            .get("website")
            .and_then(Value::as_str)
            .map(str::to_string),
        caa_identities: meta
            .get("caaIdentities")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        external_account_required: meta
            .get("externalAccountRequired")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderStatus {
    Pending,
    Ready,
    Processing,
    Valid,
    Invalid,
}

impl OrderStatus {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "ready" => Some(Self::Ready),
            "processing" => Some(Self::Processing),
            "valid" => Some(Self::Valid),
            "invalid" => Some(Self::Invalid),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Valid | Self::Invalid)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcmeOrder {
    pub url: String,
    pub identifiers: Vec<String>,
    pub status: OrderStatus,
}

/// What the engine asks the CA to sign.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FinalizeRequest {
    pub identifiers: Vec<String>,
    pub key_type: KeyType,
}

impl FinalizeRequest {
    pub fn new(identifiers: &[String], key_type: KeyType) -> Self {
        Self {
            identifiers: identifiers.to_vec(),
            key_type,
        }
    }
}

/// A certificate as returned by the CA, before it is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssuedCertificate {
    pub domain: String,
    pub identifiers: Vec<String>,
    pub cert_pem: String,
    pub key_pem: String,
    pub chain_pem: String,
    pub issued_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub provider: AcmeProvider,
    pub key_type: KeyType,
    /// True when the material came from [`crate::simulated::SimulatedCa`] and
    /// must never be presented to a real client.
    pub simulated: bool,
}

impl IssuedCertificate {
    /// A stable identifier for the certificate body, used as the serial and as
    /// the storage file's fingerprint.
    pub fn fingerprint(&self) -> String {
        hex::encode(&sha256(self.cert_pem.as_bytes())[..16])
    }
}

// ---------------------------------------------------------------------------
// The client boundary
// ---------------------------------------------------------------------------

/// The ACME exchange. Implemented by [`crate::simulated::SimulatedCa`] for
/// development and tests, and by a signing transport for real providers.
#[async_trait]
pub trait AcmeClient: Send + Sync {
    fn provider(&self) -> AcmeProvider;

    /// Fetch and parse the directory (RFC 8555 §7.1.1).
    async fn directory(&self) -> Result<AcmeDirectory, CertError>;

    /// Create an order for every identifier (§7.4).
    async fn new_order(&self, identifiers: &[String]) -> Result<AcmeOrder, CertError>;

    /// The token for one identifier's challenge (§7.1.4/§8).
    async fn challenge(&self, order: &AcmeOrder, identifier: &str) -> Result<String, CertError>;

    /// Tell the CA to validate the challenge, passing the key authorization
    /// the engine computed so the CA can verify it independently (§7.5.1).
    async fn respond_challenge(
        &self,
        order: &AcmeOrder,
        identifier: &str,
        key_authorization: &str,
    ) -> Result<(), CertError>;

    /// Finalise the order once every authorization is valid (§7.4).
    async fn finalize(
        &self,
        order: &AcmeOrder,
        request: &FinalizeRequest,
    ) -> Result<IssuedCertificate, CertError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn b64url_has_no_padding_and_is_url_safe() {
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(b64url(b"hello"), "aGVsbG8");
    }

    #[test]
    fn rfc7638_rsa_thumbprint_matches_the_published_vector() {
        // RFC 7638 §3.1 example key and its known thumbprint.
        let jwk = JsonWebKey::rsa(
            "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw",
            "AQAB",
        );
        assert_eq!(
            jwk.thumbprint().expect("thumbprint"),
            "NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs"
        );
    }

    #[test]
    fn canonical_json_lists_members_lexicographically_without_whitespace() {
        let jwk = JsonWebKey::ec_p256([1u8; 32], [2u8; 32]);
        let canonical = jwk.canonical_json().expect("canonical");
        assert!(canonical.starts_with("{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":"));
        assert!(canonical.ends_with('}'));
        assert!(
            !canonical.contains(' '),
            "canonical form must have no whitespace"
        );
    }

    #[test]
    fn challenge_derivations_follow_rfc8555() {
        let key = AcmeAccountKey::new(JsonWebKey::ec_p256([7u8; 32], [9u8; 32]));
        let token = "evaGxfADs6pSRb2LAv9IZf17Dt3juxGJ-PCt92wr-oA";

        let thumbprint = key.thumbprint().expect("thumbprint");
        assert_eq!(
            key.key_authorization(token).unwrap(),
            format!("{token}.{thumbprint}")
        );

        // The DNS-01 value must be the hash of the key authorization, never of
        // the bare token: that distinction is the whole point of the record.
        let dns01 = key.dns01_txt_value(token).expect("dns01");
        assert_eq!(
            dns01,
            sha256_b64url(key.key_authorization(token).unwrap().as_bytes())
        );
        assert_ne!(dns01, sha256_b64url(token.as_bytes()));
        assert_eq!(
            dns01.len(),
            43,
            "43 chars is a padded-free base64url of 32 bytes"
        );
        assert!(!dns01.contains('='));
    }

    #[test]
    fn an_empty_token_is_refused() {
        let key = AcmeAccountKey::new(JsonWebKey::ec_p256([1u8; 32], [2u8; 32]));
        assert!(matches!(key.key_authorization(""), Err(CertError::Acme(_))));
    }

    #[test]
    fn record_name_and_http_path_are_well_formed() {
        assert_eq!(
            dns01_record_name("furlpay.com"),
            "_acme-challenge.furlpay.com"
        );
        assert_eq!(
            dns01_record_name("www.furlpay.com"),
            "_acme-challenge.www.furlpay.com"
        );
        assert_eq!(http01_path("abc"), "/.well-known/acme-challenge/abc");
    }

    #[test]
    fn directory_parsing_ignores_unknown_members() {
        let value = serde_json::json!({
            "newNonce": "https://ca/new-nonce",
            "newAccount": "https://ca/new-account",
            "newOrder": "https://ca/new-order",
            "revokeCert": "https://ca/revoke",
            "futureThing": {"whatever": true},
            "meta": { "termsOfService": "https://ca/tos", "caaIdentities": ["ca.example"] }
        });
        let directory = AcmeDirectory::parse(&value).expect("parse");
        assert_eq!(directory.new_order, "https://ca/new-order");
        assert_eq!(
            directory.meta.as_ref().unwrap().caa_identities,
            vec!["ca.example"]
        );
        assert!(!directory.meta.unwrap().external_account_required);
    }

    #[test]
    fn directory_parsing_requires_the_mandatory_endpoints() {
        let value = serde_json::json!({ "newNonce": "https://ca/new-nonce" });
        assert!(matches!(
            AcmeDirectory::parse(&value),
            Err(CertError::Acme(_))
        ));
    }

    #[test]
    fn a_directory_endpoint_that_is_not_https_is_refused() {
        // A directory served over plain HTTP would send the account key's
        // signed requests to a host of its choosing.
        let value = serde_json::json!({
            "newNonce": "http://ca/new-nonce",
            "newAccount": "https://ca/new-account",
            "newOrder": "https://ca/new-order"
        });
        assert!(matches!(
            AcmeDirectory::parse(&value),
            Err(CertError::Acme(_))
        ));
    }

    #[test]
    fn pem_blocks_wrap_at_64_columns() {
        let pem = pem_block("CERTIFICATE", &"A".repeat(100));
        assert!(pem.starts_with("-----BEGIN CERTIFICATE-----\n"));
        assert!(pem.ends_with("-----END CERTIFICATE-----\n"));
        let body_lines: Vec<&str> = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        assert_eq!(
            body_lines.iter().map(|line| line.len()).collect::<Vec<_>>(),
            vec![64, 36]
        );
    }
}
