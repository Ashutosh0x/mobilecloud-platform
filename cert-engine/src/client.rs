//! Production RFC 8555 ACME HTTP client, ES256 JWS signer, PKCS#10 CSR encoder,
//! and DNS-01 issuance/renewal lifecycle orchestrator.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as B64_STANDARD;
use base64::Engine as _;
use chrono::{Duration as ChronoDuration, Utc};
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use rand::RngCore;
use serde_json::{json, Value};

use crate::acme::{
    b64url, pem_block, AcmeAccountKey, AcmeClient, AcmeDirectory, AcmeOrder, FinalizeRequest,
    IssuedCertificate, JsonWebKey, OrderStatus,
};
use crate::challenge::{Challenge, ChallengePublisher};
use crate::config::{AcmeProvider, CertConfig, KeyType, SIMULATED_LIFETIME_DAYS};
use crate::error::CertError;

/// Internal tracked state of an open ACME order.
#[derive(Debug, Clone)]
struct OrderState {
    authorizations: Vec<String>,
    finalize_url: String,
    /// identifier -> dns-01 challenge URL
    challenges: HashMap<String, String>,
}

/// Real RFC 8555 HTTPS ACME client using ECDSA P-256 (`ES256`) JWS requests.
pub struct HttpAcmeClient {
    provider: AcmeProvider,
    directory_url: String,
    http: reqwest::Client,
    account_signing_key: SigningKey,
    account_key: AcmeAccountKey,
    nonce: Mutex<Option<String>>,
    directory_cache: Mutex<Option<AcmeDirectory>>,
    account_kid: Mutex<Option<String>>,
    orders: Mutex<HashMap<String, OrderState>>,
}

impl HttpAcmeClient {
    /// Generate a fresh P-256 account key and create a client for `provider`.
    pub fn generate(provider: AcmeProvider) -> Result<Self, CertError> {
        let signing_key = generate_p256_signing_key()?;
        Self::with_signing_key(provider, provider.directory_url().to_string(), signing_key)
    }

    /// Construct a client with a caller-supplied P-256 secret scalar (32 bytes)
    /// and explicit HTTPS directory URL (useful for Pebble / private CAs / tests).
    pub fn with_secret_scalar(
        provider: AcmeProvider,
        directory_url: impl Into<String>,
        scalar: [u8; 32],
    ) -> Result<Self, CertError> {
        let signing_key = SigningKey::from_slice(&scalar)
            .map_err(|e| CertError::Acme(format!("invalid P-256 account scalar: {e}")))?;
        Self::with_signing_key(provider, directory_url.into(), signing_key)
    }

    fn with_signing_key(
        provider: AcmeProvider,
        directory_url: String,
        account_signing_key: SigningKey,
    ) -> Result<Self, CertError> {
        if !directory_url.starts_with("https://") {
            return Err(CertError::Acme(format!(
                "ACME directory URL must use https:// (got '{directory_url}')"
            )));
        }
        let jwk = jwk_from_p256_signing_key(&account_signing_key)?;
        let account_key = AcmeAccountKey::new(jwk);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| CertError::Acme(format!("HTTP client init failed: {e}")))?;
        Ok(Self {
            provider,
            directory_url,
            http,
            account_signing_key,
            account_key,
            nonce: Mutex::new(None),
            directory_cache: Mutex::new(None),
            account_kid: Mutex::new(None),
            orders: Mutex::new(HashMap::new()),
        })
    }

    /// Returns the account's public key descriptor used to compute DNS-01 TXT values.
    pub fn account_key(&self) -> AcmeAccountKey {
        self.account_key.clone()
    }

    /// Exports the 32-byte raw P-256 account scalar so callers can persist account identity.
    pub fn account_scalar_bytes(&self) -> [u8; 32] {
        let bytes = self.account_signing_key.to_bytes();
        let mut out = [0u8; 32];
        out.copy_from_slice(bytes.as_slice());
        out
    }

    fn save_nonce_from_headers(&self, headers: &reqwest::header::HeaderMap) {
        if let Some(val) = headers.get("replay-nonce").and_then(|h| h.to_str().ok()) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                if let Ok(mut guard) = self.nonce.lock() {
                    *guard = Some(trimmed.to_string());
                }
            }
        }
    }

    async fn take_or_fetch_nonce(&self, dir: &AcmeDirectory) -> Result<String, CertError> {
        if let Ok(mut guard) = self.nonce.lock() {
            if let Some(n) = guard.take() {
                return Ok(n);
            }
        }
        let resp = self
            .http
            .head(&dir.new_nonce)
            .send()
            .await
            .map_err(|e| CertError::Acme(format!("newNonce request failed: {e}")))?;
        self.save_nonce_from_headers(resp.headers());
        if let Ok(mut guard) = self.nonce.lock() {
            if let Some(n) = guard.take() {
                return Ok(n);
            }
        }
        Err(CertError::Acme("ACME server did not return Replay-Nonce".into()))
    }

    async fn get_directory(&self) -> Result<AcmeDirectory, CertError> {
        if let Ok(guard) = self.directory_cache.lock() {
            if let Some(cached) = guard.clone() {
                return Ok(cached);
            }
        }
        let dir = self.directory().await?;
        if let Ok(mut guard) = self.directory_cache.lock() {
            *guard = Some(dir.clone());
        }
        Ok(dir)
    }

    async fn ensure_account(&self, dir: &AcmeDirectory) -> Result<String, CertError> {
        if let Ok(guard) = self.account_kid.lock() {
            if let Some(kid) = guard.clone() {
                return Ok(kid);
            }
        }
        let resp = self
            .post_jws_raw(
                dir,
                &dir.new_account,
                Some(&json!({ "termsOfServiceAgreed": true })),
                true,
            )
            .await?;
        let kid = resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| s.starts_with("https://"))
            .ok_or_else(|| CertError::Acme("ACME newAccount response missing HTTPS Location header".into()))?;
        if let Ok(mut guard) = self.account_kid.lock() {
            *guard = Some(kid.clone());
        }
        Ok(kid)
    }

    async fn post_jws_kid(
        &self,
        dir: &AcmeDirectory,
        url: &str,
        payload: Option<&Value>,
    ) -> Result<reqwest::Response, CertError> {
        let _kid = self.ensure_account(dir).await?;
        self.post_jws_raw(dir, url, payload, false).await
    }

    async fn post_jws_raw(
        &self,
        dir: &AcmeDirectory,
        url: &str,
        payload: Option<&Value>,
        use_jwk: bool,
    ) -> Result<reqwest::Response, CertError> {
        if !url.starts_with("https://") {
            return Err(CertError::Acme(format!(
                "refusing non-HTTPS ACME target URL: {url}"
            )));
        }
        for attempt in 0..2 {
            let nonce = self.take_or_fetch_nonce(dir).await?;
            let kid_val = if use_jwk {
                None
            } else {
                self.account_kid
                    .lock()
                    .ok()
                    .and_then(|g| g.clone())
            };
            let jws_body = sign_flattened_jws(
                &self.account_signing_key,
                &self.account_key.jwk,
                kid_val.as_deref(),
                &nonce,
                url,
                payload,
            )?;
            let resp = self
                .http
                .post(url)
                .header("content-type", "application/jose+json")
                .json(&jws_body)
                .send()
                .await
                .map_err(|e| CertError::Acme(format!("ACME POST '{url}' failed: {e}")))?;
            self.save_nonce_from_headers(resp.headers());

            if resp.status().is_success() {
                return Ok(resp);
            }
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if attempt == 0 && status == reqwest::StatusCode::BAD_REQUEST && text.contains("badNonce") {
                continue;
            }
            return Err(CertError::Acme(format!(
                "ACME POST '{url}' returned {status}: {text}"
            )));
        }
        Err(CertError::Acme("ACME JWS request exhausted nonce retries".into()))
    }
}

#[async_trait]
impl AcmeClient for HttpAcmeClient {
    fn provider(&self) -> AcmeProvider {
        self.provider
    }

    async fn directory(&self) -> Result<AcmeDirectory, CertError> {
        let resp = self
            .http
            .get(&self.directory_url)
            .send()
            .await
            .map_err(|e| CertError::Acme(format!("directory fetch failed: {e}")))?;
        self.save_nonce_from_headers(resp.headers());
        if !resp.status().is_success() {
            return Err(CertError::Acme(format!(
                "directory returned HTTP {}",
                resp.status()
            )));
        }
        let value: Value = resp
            .json()
            .await
            .map_err(|e| CertError::Acme(format!("invalid directory JSON: {e}")))?;
        AcmeDirectory::parse(&value)
    }

    async fn new_order(&self, identifiers: &[String]) -> Result<AcmeOrder, CertError> {
        let dir = self.get_directory().await?;
        let ids: Vec<Value> = identifiers
            .iter()
            .map(|id| json!({ "type": "dns", "value": id }))
            .collect();
        let resp = self
            .post_jws_kid(&dir, &dir.new_order, Some(&json!({ "identifiers": ids })))
            .await?;
        let order_url = resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| s.starts_with("https://"))
            .ok_or_else(|| CertError::Acme("newOrder response missing HTTPS Location header".into()))?;
        let body: Value = resp
            .json()
            .await
            .map_err(|e| CertError::Acme(format!("invalid order JSON: {e}")))?;
        let status = body
            .get("status")
            .and_then(Value::as_str)
            .and_then(OrderStatus::parse)
            .unwrap_or(OrderStatus::Pending);
        let authorizations: Vec<String> = body
            .get("authorizations")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| s.starts_with("https://"))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let finalize_url = body
            .get("finalize")
            .and_then(Value::as_str)
            .filter(|s| s.starts_with("https://"))
            .map(str::to_string)
            .ok_or_else(|| CertError::Acme("order missing HTTPS finalize URL".into()))?;
        if let Ok(mut orders) = self.orders.lock() {
            orders.insert(
                order_url.clone(),
                OrderState {
                    authorizations,
                    finalize_url,
                    challenges: HashMap::new(),
                },
            );
        }

        Ok(AcmeOrder {
            url: order_url,
            identifiers: identifiers.to_vec(),
            status,
        })
    }

    async fn challenge(&self, order: &AcmeOrder, identifier: &str) -> Result<String, CertError> {
        let dir = self.get_directory().await?;
        let authz_urls = self
            .orders
            .lock()
            .ok()
            .and_then(|m| m.get(&order.url).map(|s| s.authorizations.clone()))
            .unwrap_or_default();

        for authz_url in authz_urls {
            let resp = self.post_jws_kid(&dir, &authz_url, None).await?;
            let authz: Value = resp
                .json()
                .await
                .map_err(|e| CertError::Acme(format!("invalid authorization JSON: {e}")))?;
            let id_value = authz
                .get("identifier")
                .and_then(|v| v.get("value"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            let wildcard = authz
                .get("wildcard")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let normalized_target = identifier.strip_prefix("*.").unwrap_or(identifier);
            let matches_id = id_value.eq_ignore_ascii_case(identifier)
                || (wildcard && id_value.eq_ignore_ascii_case(normalized_target));
            if !matches_id {
                continue;
            }
            if let Some(challenges) = authz.get("challenges").and_then(Value::as_array) {
                for ch in challenges {
                    if ch.get("type").and_then(Value::as_str) == Some("dns-01") {
                        let token = ch
                            .get("token")
                            .and_then(Value::as_str)
                            .ok_or_else(|| CertError::Acme("dns-01 challenge missing token".into()))?
                            .to_string();
                        let ch_url = ch
                            .get("url")
                            .and_then(Value::as_str)
                            .filter(|s| s.starts_with("https://"))
                            .ok_or_else(|| CertError::Acme("dns-01 challenge missing HTTPS url".into()))?
                            .to_string();
                        if let Ok(mut orders) = self.orders.lock() {
                            if let Some(state) = orders.get_mut(&order.url) {
                                state.challenges.insert(identifier.to_string(), ch_url);
                            }
                        }
                        return Ok(token);
                    }
                }
            }
        }
        Err(CertError::ChallengeFailed {
            identifier: identifier.to_string(),
            reason: "no dns-01 challenge returned by ACME authority".into(),
        })
    }

    async fn respond_challenge(
        &self,
        order: &AcmeOrder,
        identifier: &str,
        _key_authorization: &str,
    ) -> Result<(), CertError> {
        let dir = self.get_directory().await?;
        let ch_url = self
            .orders
            .lock()
            .ok()
            .and_then(|m| m.get(&order.url).and_then(|s| s.challenges.get(identifier).cloned()))
            .ok_or_else(|| CertError::ChallengeFailed {
                identifier: identifier.to_string(),
                reason: "challenge URL missing; call challenge() first".into(),
            })?;
        self.post_jws_kid(&dir, &ch_url, Some(&json!({}))).await?;
        Ok(())
    }

    async fn finalize(
        &self,
        order: &AcmeOrder,
        request: &FinalizeRequest,
    ) -> Result<IssuedCertificate, CertError> {
        let dir = self.get_directory().await?;
        let finalize_url = self
            .orders
            .lock()
            .ok()
            .and_then(|m| m.get(&order.url).map(|s| s.finalize_url.clone()))
            .ok_or_else(|| CertError::Acme("order state missing".into()))?;

        // Poll order until Ready or Valid (CA validating challenges).
        for _ in 0..20 {
            let poll_resp = self.post_jws_kid(&dir, &order.url, None).await?;
            let body: Value = poll_resp
                .json()
                .await
                .map_err(|e| CertError::Acme(format!("invalid order poll JSON: {e}")))?;
            let status = body.get("status").and_then(Value::as_str).unwrap_or("");
            if status == "invalid" {
                return Err(CertError::Rejected {
                    identifier: request.identifiers.first().cloned().unwrap_or_default(),
                    reason: "ACME order marked invalid".into(),
                });
            }
            if status == "ready" || status == "valid" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }

        let (leaf_key, leaf_key_pem) = generate_p256_leaf_key_pem()?;
        let csr_der = build_p256_csr_der(&leaf_key, &request.identifiers)?;
        let finalize_resp = self
            .post_jws_kid(&dir, &finalize_url, Some(&json!({ "csr": b64url(&csr_der) })))
            .await?;
        let mut finalize_body: Value = finalize_resp
            .json()
            .await
            .map_err(|e| CertError::Acme(format!("invalid finalize JSON: {e}")))?;

        let mut cert_url = finalize_body
            .get("certificate")
            .and_then(Value::as_str)
            .filter(|s| s.starts_with("https://"))
            .map(str::to_string);

        if cert_url.is_none() {
            for _ in 0..20 {
                let status = finalize_body.get("status").and_then(Value::as_str).unwrap_or("");
                if status == "valid" {
                    cert_url = finalize_body
                        .get("certificate")
                        .and_then(Value::as_str)
                        .filter(|s| s.starts_with("https://"))
                        .map(str::to_string);
                    if cert_url.is_some() {
                        break;
                    }
                } else if status == "invalid" {
                    return Err(CertError::Rejected {
                        identifier: request.identifiers.first().cloned().unwrap_or_default(),
                        reason: "ACME finalization rejected".into(),
                    });
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
                let poll = self.post_jws_kid(&dir, &order.url, None).await?;
                finalize_body = poll
                    .json()
                    .await
                    .map_err(|e| CertError::Acme(format!("invalid finalize poll JSON: {e}")))?;
            }
        }

        let cert_url = cert_url.ok_or_else(|| CertError::Acme("ACME server did not return certificate URL".into()))?;
        let cert_resp = self.post_jws_kid(&dir, &cert_url, None).await?;
        let chain_pem = cert_resp
            .text()
            .await
            .map_err(|e| CertError::Acme(format!("failed reading certificate PEM: {e}")))?;
        let leaf_pem = split_first_pem_cert(&chain_pem).unwrap_or_else(|| chain_pem.clone());
        let now = Utc::now();

        Ok(IssuedCertificate {
            domain: request.identifiers.first().cloned().unwrap_or_default(),
            identifiers: request.identifiers.clone(),
            cert_pem: leaf_pem,
            key_pem: leaf_key_pem,
            chain_pem,
            issued_at: now,
            expires_at: now + ChronoDuration::days(SIMULATED_LIFETIME_DAYS),
            provider: self.provider,
            key_type: KeyType::EcdsaP256,
            simulated: false,
        })
    }
}

/// Issue a certificate using an [`AcmeClient`], a [`ChallengePublisher`] (e.g.
/// [`crate::challenge::SovereignDnsPublisher`]), and cleanup of transient DNS records.
pub async fn issue_certificate_dns01(
    client: &dyn AcmeClient,
    account_key: &AcmeAccountKey,
    publisher: &dyn ChallengePublisher,
    config: &CertConfig,
) -> Result<IssuedCertificate, CertError> {
    config.validate()?;
    let identifiers = config.identifiers();
    let order = client.new_order(&identifiers).await?;
    let mut published = Vec::new();

    for identifier in &identifiers {
        let token = client.challenge(&order, identifier).await?;
        let challenge = Challenge::dns01(identifier, &token, account_key)?;
        publisher.publish(&challenge).await?;
        published.push((identifier.clone(), challenge));
    }

    let issue_result = async {
        for (identifier, challenge) in &published {
            client
                .respond_challenge(&order, identifier, &challenge.key_authorization)
                .await?;
        }
        client
            .finalize(&order, &FinalizeRequest::new(&identifiers, config.key_type))
            .await
    }
    .await;

    for (_, challenge) in &published {
        let _ = publisher.cleanup(challenge).await;
    }

    issue_result
}

/// Simulated CA helper for development & integration tests when `MC_CERT_ALLOW_SIMULATED=1`.
pub struct SimulatedCa {
    provider: AcmeProvider,
    account_signing_key: SigningKey,
    account_key: AcmeAccountKey,
    tokens: Mutex<HashMap<(String, String), String>>,
}

impl SimulatedCa {
    pub fn new(provider: AcmeProvider) -> Result<Self, CertError> {
        let signing_key = generate_p256_signing_key()?;
        let jwk = jwk_from_p256_signing_key(&signing_key)?;
        Ok(Self {
            provider,
            account_signing_key: signing_key,
            account_key: AcmeAccountKey::new(jwk),
            tokens: Mutex::new(HashMap::new()),
        })
    }

    pub fn account_key(&self) -> AcmeAccountKey {
        self.account_key.clone()
    }
}

#[async_trait]
impl AcmeClient for SimulatedCa {
    fn provider(&self) -> AcmeProvider {
        self.provider
    }

    async fn directory(&self) -> Result<AcmeDirectory, CertError> {
        Ok(AcmeDirectory {
            new_nonce: "https://simulated.internal/new-nonce".into(),
            new_account: "https://simulated.internal/new-account".into(),
            new_order: "https://simulated.internal/new-order".into(),
            revoke_cert: None,
            key_change: None,
            meta: None,
        })
    }

    async fn new_order(&self, identifiers: &[String]) -> Result<AcmeOrder, CertError> {
        let mut nonce = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut nonce);
        Ok(AcmeOrder {
            url: format!("https://simulated.internal/orders/{}", hex::encode(nonce)),
            identifiers: identifiers.to_vec(),
            status: OrderStatus::Pending,
        })
    }

    async fn challenge(&self, order: &AcmeOrder, identifier: &str) -> Result<String, CertError> {
        let mut bytes = [0u8; 24];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let token = b64url(&bytes);
        if let Ok(mut guard) = self.tokens.lock() {
            guard.insert((order.url.clone(), identifier.to_string()), token.clone());
        }
        Ok(token)
    }

    async fn respond_challenge(
        &self,
        order: &AcmeOrder,
        identifier: &str,
        key_authorization: &str,
    ) -> Result<(), CertError> {
        let expected_token = self
            .tokens
            .lock()
            .ok()
            .and_then(|g| g.get(&(order.url.clone(), identifier.to_string())).cloned())
            .ok_or_else(|| CertError::ChallengeFailed {
                identifier: identifier.to_string(),
                reason: "unknown challenge order".into(),
            })?;
        let expected = self.account_key.key_authorization(&expected_token)?;
        if expected != key_authorization {
            return Err(CertError::ChallengeFailed {
                identifier: identifier.to_string(),
                reason: "key authorization mismatch".into(),
            });
        }
        Ok(())
    }

    async fn finalize(
        &self,
        _order: &AcmeOrder,
        request: &FinalizeRequest,
    ) -> Result<IssuedCertificate, CertError> {
        let _ = &self.account_signing_key;
        let (leaf_key, key_pem) = generate_p256_leaf_key_pem()?;
        let csr_der = build_p256_csr_der(&leaf_key, &request.identifiers)?;
        let cert_pem = pem_block("CERTIFICATE", &B64_STANDARD.encode(&csr_der));
        let now = Utc::now();
        Ok(IssuedCertificate {
            domain: request.identifiers.first().cloned().unwrap_or_default(),
            identifiers: request.identifiers.clone(),
            cert_pem: cert_pem.clone(),
            key_pem,
            chain_pem: cert_pem,
            issued_at: now,
            expires_at: now + ChronoDuration::days(SIMULATED_LIFETIME_DAYS),
            provider: self.provider,
            key_type: request.key_type,
            simulated: true,
        })
    }
}

// ---------------------------------------------------------------------------
// Crypto & ASN.1 DER helpers (ES256 JWS + PKCS#8 + PKCS#10 CSR)
// ---------------------------------------------------------------------------

fn generate_p256_signing_key() -> Result<SigningKey, CertError> {
    let mut rng = rand::rngs::OsRng;
    for _ in 0..8 {
        let mut bytes = [0u8; 32];
        rng.fill_bytes(&mut bytes);
        if let Ok(key) = SigningKey::from_slice(&bytes) {
            return Ok(key);
        }
    }
    Err(CertError::Acme("failed generating P-256 signing key".into()))
}

fn jwk_from_p256_signing_key(key: &SigningKey) -> Result<JsonWebKey, CertError> {
    let encoded = key.verifying_key().to_encoded_point(false);
    let raw = encoded.as_bytes();
    if raw.len() != 65 || raw[0] != 0x04 {
        return Err(CertError::Acme("unexpected uncompressed P-256 point size".into()));
    }
    let mut x = [0u8; 32];
    let mut y = [0u8; 32];
    x.copy_from_slice(&raw[1..33]);
    y.copy_from_slice(&raw[33..65]);
    Ok(JsonWebKey::ec_p256(x, y))
}

/// Build an RFC 8555 Flattened JWS signed with ES256 (`P-256 + SHA-256`).
pub fn sign_flattened_jws(
    signing_key: &SigningKey,
    jwk: &JsonWebKey,
    kid: Option<&str>,
    nonce: &str,
    url: &str,
    payload: Option<&Value>,
) -> Result<Value, CertError> {
    let protected_value = match kid {
        Some(kid) => json!({ "alg": "ES256", "kid": kid, "nonce": nonce, "url": url }),
        None => json!({ "alg": "ES256", "jwk": jwk, "nonce": nonce, "url": url }),
    };
    let protected_b64 = b64url(serde_json::to_string(&protected_value)?.as_bytes());
    let payload_b64 = match payload {
        Some(p) => b64url(serde_json::to_string(p)?.as_bytes()),
        None => String::new(), // POST-as-GET empty payload per RFC 8555 §6.3
    };
    let signing_input = format!("{protected_b64}.{payload_b64}");
    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = b64url(sig.to_bytes().as_slice());

    Ok(json!({
        "protected": protected_b64,
        "payload": payload_b64,
        "signature": sig_b64,
    }))
}

fn generate_p256_leaf_key_pem() -> Result<(SigningKey, String), CertError> {
    let key = generate_p256_signing_key()?;
    let pkcs8 = encode_pkcs8_p256_private_key(&key);
    let pem = pem_block("PRIVATE KEY", &B64_STANDARD.encode(&pkcs8));
    Ok((key, pem))
}

fn split_first_pem_cert(pem_bundle: &str) -> Option<String> {
    let start = pem_bundle.find("-----BEGIN CERTIFICATE-----")?;
    let end_marker = "-----END CERTIFICATE-----";
    let end = pem_bundle[start..].find(end_marker)?;
    Some(format!("{}\n", &pem_bundle[start..start + end + end_marker.len()]))
}

fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + content.len());
    out.push(tag);
    let len = content.len();
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xFF {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push((len & 0xFF) as u8);
    }
    out.extend_from_slice(content);
    out
}

fn der_seq(parts: &[u8]) -> Vec<u8> {
    der_tlv(0x30, parts)
}

fn der_set(parts: &[u8]) -> Vec<u8> {
    der_tlv(0x31, parts)
}

fn der_int_small(v: u8) -> Vec<u8> {
    der_tlv(0x02, &[v])
}

fn der_octet(data: &[u8]) -> Vec<u8> {
    der_tlv(0x04, data)
}

fn der_bit_string(data: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(1 + data.len());
    body.push(0x00); // 0 unused bits
    body.extend_from_slice(data);
    der_tlv(0x03, &body)
}

fn der_oid(arcs: &[u32]) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.push((arcs[0] * 40 + arcs[1]) as u8);
    for &arc in &arcs[2..] {
        let mut stack = [0u8; 5];
        let mut len = 0;
        let mut val = arc;
        loop {
            stack[len] = (val & 0x7F) as u8;
            len += 1;
            val >>= 7;
            if val == 0 {
                break;
            }
        }
        for i in (0..len).rev() {
            let b = if i > 0 { stack[i] | 0x80 } else { stack[i] };
            bytes.push(b);
        }
    }
    der_tlv(0x06, &bytes)
}

/// Encode an ECDSA P-256 private key as PKCS#8 DER (RFC 5958 + RFC 5915).
pub fn encode_pkcs8_p256_private_key(key: &SigningKey) -> Vec<u8> {
    let oid_ec = der_oid(&[1, 2, 840, 10045, 2, 1]);
    let oid_p256 = der_oid(&[1, 2, 840, 10045, 3, 1, 7]);
    let alg_id = der_seq(&[oid_ec, oid_p256].concat());

    let scalar = key.to_bytes();
    let pub_point = key.verifying_key().to_encoded_point(false);
    let ec_pub_ctx = der_tlv(0xA1, &der_bit_string(pub_point.as_bytes()));
    let sec1 = der_seq(&[der_int_small(1), der_octet(scalar.as_slice()), ec_pub_ctx].concat());

    der_seq(&[der_int_small(0), alg_id, der_octet(&sec1)].concat())
}

/// Build an X.509 PKCS#10 DER Certificate Signing Request (`sha256WithECDSA`)
/// carrying `CN = identifiers[0]` and `SubjectAltName` DNS names for all `identifiers`.
pub fn build_p256_csr_der(signing_key: &SigningKey, identifiers: &[String]) -> Result<Vec<u8>, CertError> {
    let cn = identifiers
        .first()
        .ok_or_else(|| CertError::Acme("CSR requires at least one DNS identifier".into()))?;

    // Subject: Sequence { Set { Sequence { OID(CN), UTF8String(cn) } } }
    let oid_cn = der_oid(&[2, 5, 4, 3]);
    let atv = der_seq(&[oid_cn, der_tlv(0x0C, cn.as_bytes())].concat());
    let subject = der_seq(&der_set(&atv));

    // SubjectPublicKeyInfo: Sequence { AlgorithmIdentifier(ecPublicKey, prime256v1), BitString(04 || X || Y) }
    let spki_alg = der_seq(
        &[
            der_oid(&[1, 2, 840, 10045, 2, 1]),
            der_oid(&[1, 2, 840, 10045, 3, 1, 7]),
        ]
        .concat(),
    );
    let pub_point = signing_key.verifying_key().to_encoded_point(false);
    let spki = der_seq(&[spki_alg, der_bit_string(pub_point.as_bytes())].concat());

    // ExtensionRequest attribute (OID 1.2.840.113549.1.9.14) -> SubjectAltName (OID 2.5.29.17)
    let mut san_entries = Vec::new();
    for name in identifiers {
        san_entries.extend_from_slice(&der_tlv(0x82, name.as_bytes())); // GeneralName dNSName [2]
    }
    let san_ext = der_seq(
        &[
            der_oid(&[2, 5, 29, 17]),
            der_octet(&der_seq(&san_entries)),
        ]
        .concat(),
    );
    let ext_req = der_seq(
        &[
            der_oid(&[1, 2, 840, 113549, 1, 9, 14]),
            der_set(&der_seq(&san_ext)),
        ]
        .concat(),
    );
    let attributes = der_tlv(0xA0, &ext_req);

    // CertificationRequestInfo
    let cri = der_seq(&[der_int_small(0), subject, spki, attributes].concat());

    // Sign CertificationRequestInfo with ECDSA P-256 SHA-256, encoded in ASN.1 DER (SEQUENCE { INTEGER r, INTEGER s })
    let sig: Signature = signing_key.sign(&cri);
    let sig_der = sig.to_der();
    let sig_alg = der_seq(&der_oid(&[1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256

    Ok(der_seq(&[cri, sig_alg, der_bit_string(sig_der.as_bytes())].concat()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::challenge::MemoryPublisher;
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::{DerSignature, VerifyingKey};

    #[test]
    fn csr_and_pkcs8_encode_valid_ecdsa_p256_structures() {
        let key = generate_p256_signing_key().expect("key");
        let pkcs8 = encode_pkcs8_p256_private_key(&key);
        assert_eq!(pkcs8[0], 0x30);

        let csr = build_p256_csr_der(&key, &["example.com".into(), "*.example.com".into()])
            .expect("csr");
        assert_eq!(csr[0], 0x30);

        // Parse back the top-level ASN.1 CertificationRequest SEQUENCE to verify signature.
        assert!(csr.windows(b"example.com".len()).any(|w| w == b"example.com"));
        let verifying: VerifyingKey = *key.verifying_key();
        // Extract CRI: first element inside outer sequence
        let outer_body_start = if csr[1] < 0x80 { 2 } else if csr[1] == 0x81 { 3 } else { 4 };
        let cri_len = if csr[outer_body_start + 1] < 0x80 {
            2 + csr[outer_body_start + 1] as usize
        } else if csr[outer_body_start + 1] == 0x81 {
            3 + csr[outer_body_start + 2] as usize
        } else {
            4 + ((csr[outer_body_start + 2] as usize) << 8) + csr[outer_body_start + 3] as usize
        };
        let cri_bytes = &csr[outer_body_start..outer_body_start + cri_len];
        let sig_alg_start = outer_body_start + cri_len;
        let sig_alg_len = 2 + csr[sig_alg_start + 1] as usize;
        let bit_start = sig_alg_start + sig_alg_len;
        let der_sig_start = if csr[bit_start + 1] < 0x80 {
            bit_start + 3
        } else {
            bit_start + 4
        };
        let der_sig = DerSignature::from_bytes(&csr[der_sig_start..]).expect("der sig");
        verifying.verify(cri_bytes, &der_sig).expect("CSR signature must verify");
    }

    #[test]
    fn jws_flattened_signature_verifies_under_account_key() {
        let key = generate_p256_signing_key().expect("key");
        let jwk = jwk_from_p256_signing_key(&key).expect("jwk");
        let jws = sign_flattened_jws(
            &key,
            &jwk,
            None,
            "nonce-123",
            "https://acme.example/new-account",
            Some(&json!({ "termsOfServiceAgreed": true })),
        )
        .expect("jws");

        let protected = jws["protected"].as_str().unwrap();
        let payload = jws["payload"].as_str().unwrap();
        let sig_b64 = jws["signature"].as_str().unwrap();
        let sig_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(sig_b64)
            .unwrap();
        use base64::Engine as _;
        let sig = Signature::from_slice(&sig_bytes).unwrap();
        let verifying: VerifyingKey = *key.verifying_key();
        verifying
            .verify(format!("{protected}.{payload}").as_bytes(), &sig)
            .expect("JWS signature verifies");
    }

    #[tokio::test]
    async fn simulated_dns01_issuance_publishes_and_cleans_challenge() {
        let ca = SimulatedCa::new(AcmeProvider::InternalCA).expect("sim ca");
        let publisher = MemoryPublisher::new();
        let cfg = CertConfig::new("app.example.com", AcmeProvider::InternalCA)
            .with_san("api.example.com");
        let cert = issue_certificate_dns01(&ca, &ca.account_key(), &publisher, &cfg)
            .await
            .expect("issue");
        assert!(cert.simulated);
        assert_eq!(cert.identifiers, vec!["app.example.com", "api.example.com"]);
        assert_eq!(publisher.published_count(), 2);
        assert_eq!(publisher.cleaned_count(), 2);
        assert_eq!(publisher.live_dns_records(), 0);
    }
}
