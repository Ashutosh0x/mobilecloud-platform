//! Shared protocol types for the MobileCloud tunnel.
//!
//! Defines the handshake, control messages, and authentication primitives
//! used by both the tunnel client and the relay server.

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Maps a named service to its local port on the client device.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceMapping {
    /// Human-readable service name (e.g. "console", "api", "ws").
    pub name: String,
    /// Local TCP port where the service is listening.
    pub local_port: u16,
}

/// Initial handshake sent by the client to the relay upon connection.
///
/// The relay verifies the signature before registering the client's services.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelHandshake {
    /// Unique identifier for this tunnel client.
    pub client_id: String,
    /// Unix timestamp (seconds) of when this handshake was created.
    pub timestamp: u64,
    /// Services the client wants to expose through the tunnel.
    ///
    /// Covered by the signature from protocol version 2 onwards.
    pub services: Vec<ServiceMapping>,
    /// Ed25519 signature over the handshake payload, hex-encoded.
    pub signature: String,
    /// Random anti-replay nonce, hex-encoded. Covered by the signature.
    ///
    /// Defaults to empty for backward compatibility, but an empty nonce is
    /// rejected by the relay.
    #[serde(default)]
    pub nonce: String,
    /// Identifier of the relay this handshake targets. Covered by the
    /// signature. Defaults to empty for backward compatibility.
    #[serde(default)]
    pub relay_id: String,
    /// The handshake protocol version.
    ///
    /// Defaults to `0`, which the relay refuses: version 1 signed the client
    /// identity but not the service list, so a version 1 handshake cannot be
    /// trusted to say which public hostname the client may claim.
    #[serde(default)]
    pub protocol: u8,
}

/// The handshake protocol version this build speaks.
///
/// Version 2 is the first version in which the service list is covered by the
/// signature. A version 1 handshake is refused rather than accepted with a
/// weaker promise: the relay used to register whatever names the handshake
/// carried, and the only safe answer to an old client is to decline.
pub const HANDSHAKE_PROTOCOL: u8 = 2;

/// The domain separator for the handshake signature.
///
/// It is part of the signed message, so a signature made for one purpose
/// cannot be replayed as another, and it names the protocol version so that a
/// version 1 signature never verifies as a version 2 one.
const HANDSHAKE_DOMAIN: &str = "MC-TUNNEL-HS-V2";

/// Whether a service name may be registered.
///
/// A service name becomes a public hostname under the relay's domain and part
/// of the signed handshake, so it is restricted to the characters a hostname
/// label may carry: lower-case letters, digits, hyphens and dots. Upper-case
/// names are refused because the relay resolves a request's host in lower
/// case, so a name that differs only in case could never be reached.
pub fn valid_service_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')
        && !name.starts_with('-')
        && !name.ends_with('-')
}

/// The canonical encoding of a service list.
///
/// The entries are sorted, so the signed form does not depend on the order
/// the client happened to send, and each entry is rendered as `name:port`.
/// The names are restricted to characters that cannot contain `:` or `,`, so
/// the encoding is unambiguous.
fn canonical_services(services: &[ServiceMapping]) -> String {
    let mut entries: Vec<(String, u16)> = services
        .iter()
        .map(|service| (service.name.clone(), service.local_port))
        .collect();
    entries.sort();
    entries
        .iter()
        .map(|(name, port)| format!("{name}:{port}"))
        .collect::<Vec<_>>()
        .join(",")
}

/// Control messages exchanged between client and relay over the control channel.
///
/// There is no "register a service" message: the service list is part of the
/// signed handshake, so a client cannot add a name to the relay's registry
/// after the fact. A control message that is not covered by the signature
/// would be exactly the unsigned path the handshake is signed to close.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload")]
pub enum ControlMessage {
    /// Heartbeat ping from the client.
    Heartbeat { seq: u64 },
    /// Heartbeat acknowledgement from the relay.
    HeartbeatAck { seq: u64 },
    /// Error message.
    Error(String),
}

/// Authentication token utilities for Ed25519-based handshake signing.
pub struct AuthToken;

impl AuthToken {
    /// Construct the canonical message bytes for signing.
    ///
    /// The message is:
    /// `SHA256(MC-TUNNEL-HS-V2 || ":" || client_id || ":" || timestamp || ":" ||
    /// nonce || ":" || relay_id || ":" || services)`, where `services` is the
    /// canonical encoding of the service list.
    ///
    /// The service list is inside the signed message because the relay
    /// creates public routing entries from it: a signature that covered only
    /// the client's identity would let anyone on the path edit the list and
    /// redirect public traffic to a device they control.
    fn message_bytes(
        client_id: &str,
        timestamp: u64,
        nonce: &str,
        relay_id: &str,
        services: &[ServiceMapping],
    ) -> Vec<u8> {
        let mut hasher = Sha256::new();
        hasher.update(HANDSHAKE_DOMAIN.as_bytes());
        hasher.update(b":");
        hasher.update(client_id.as_bytes());
        hasher.update(b":");
        hasher.update(timestamp.to_string().as_bytes());
        hasher.update(b":");
        hasher.update(nonce.as_bytes());
        hasher.update(b":");
        hasher.update(relay_id.as_bytes());
        hasher.update(b":");
        hasher.update(canonical_services(services).as_bytes());
        hasher.finalize().to_vec()
    }

    /// Sign a handshake payload with the given Ed25519 secret key.
    ///
    /// The `nonce`, the `relay_id` and the service list are bound into the
    /// signature so they cannot be tampered with, replayed across relays, or
    /// edited to claim another client's hostname.
    ///
    /// Returns the signature as a hex-encoded string.
    pub fn sign(
        signing_key: &SigningKey,
        client_id: &str,
        timestamp: u64,
        nonce: &str,
        relay_id: &str,
        services: &[ServiceMapping],
    ) -> String {
        let msg = Self::message_bytes(client_id, timestamp, nonce, relay_id, services);
        let sig = signing_key.sign(&msg);
        hex::encode(sig.to_bytes())
    }

    /// Verify a handshake signature against the given Ed25519 public key.
    ///
    /// Returns `Ok(())` if the signature is valid, or an error otherwise.
    pub fn verify(
        verifying_key: &VerifyingKey,
        client_id: &str,
        timestamp: u64,
        nonce: &str,
        relay_id: &str,
        services: &[ServiceMapping],
        signature_hex: &str,
    ) -> anyhow::Result<()> {
        let msg = Self::message_bytes(client_id, timestamp, nonce, relay_id, services);
        let sig_bytes = hex::decode(signature_hex)?;
        let sig = Signature::from_bytes(
            sig_bytes
                .as_slice()
                .try_into()
                .map_err(|_| anyhow::anyhow!("invalid signature length"))?,
        );
        verifying_key
            .verify(&msg, &sig)
            .map_err(|e| anyhow::anyhow!("signature verification failed: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_and_verify_roundtrip() {
        let mut rng = rand::thread_rng();
        let signing_key = SigningKey::generate(&mut rng);
        let verifying_key = signing_key.verifying_key();

        let client_id = "test-client-001";
        let timestamp = 1700000000u64;
        let nonce = "00112233445566778899aabbccddeeff";
        let relay_id = "relay-furlpay-01";
        let services = vec![ServiceMapping {
            name: "console".into(),
            local_port: 3000,
        }];

        let sig = AuthToken::sign(
            &signing_key,
            client_id,
            timestamp,
            nonce,
            relay_id,
            &services,
        );
        assert!(AuthToken::verify(
            &verifying_key,
            client_id,
            timestamp,
            nonce,
            relay_id,
            &services,
            &sig
        )
        .is_ok());

        // Tampered timestamp should fail
        assert!(AuthToken::verify(
            &verifying_key,
            client_id,
            timestamp + 1,
            nonce,
            relay_id,
            &services,
            &sig
        )
        .is_err());

        // Tampered nonce should fail — the nonce is covered by the signature
        assert!(AuthToken::verify(
            &verifying_key,
            client_id,
            timestamp,
            "00000000000000000000000000000000",
            relay_id,
            &services,
            &sig
        )
        .is_err());

        // Tampered relay_id should fail — the relay_id is covered by the signature
        assert!(AuthToken::verify(
            &verifying_key,
            client_id,
            timestamp,
            nonce,
            "other-relay",
            &services,
            &sig
        )
        .is_err());
    }

    #[test]
    fn a_tampered_service_list_does_not_verify() {
        let mut rng = rand::thread_rng();
        let signing_key = SigningKey::generate(&mut rng);
        let verifying_key = signing_key.verifying_key();

        let services = vec![ServiceMapping {
            name: "console".into(),
            local_port: 3000,
        }];
        let sig = AuthToken::sign(
            &signing_key,
            "client-1",
            1700000000,
            "nonce",
            "relay-1",
            &services,
        );

        // The relay creates a public routing entry for every name in the
        // list, so an edited list must not verify.
        let tampered = vec![ServiceMapping {
            name: "victim".into(),
            local_port: 3000,
        }];
        assert!(AuthToken::verify(
            &verifying_key,
            "client-1",
            1700000000,
            "nonce",
            "relay-1",
            &tampered,
            &sig
        )
        .is_err());

        // So must a changed port — the port is the device the traffic is
        // forwarded to.
        let moved = vec![ServiceMapping {
            name: "console".into(),
            local_port: 9999,
        }];
        assert!(AuthToken::verify(
            &verifying_key,
            "client-1",
            1700000000,
            "nonce",
            "relay-1",
            &moved,
            &sig
        )
        .is_err());

        // And an extra name appended to the list.
        let extended = vec![
            ServiceMapping {
                name: "console".into(),
                local_port: 3000,
            },
            ServiceMapping {
                name: "extra".into(),
                local_port: 3001,
            },
        ];
        assert!(AuthToken::verify(
            &verifying_key,
            "client-1",
            1700000000,
            "nonce",
            "relay-1",
            &extended,
            &sig
        )
        .is_err());
    }

    #[test]
    fn the_service_list_order_does_not_matter() {
        let mut rng = rand::thread_rng();
        let signing_key = SigningKey::generate(&mut rng);
        let verifying_key = signing_key.verifying_key();

        let first = vec![
            ServiceMapping {
                name: "api".into(),
                local_port: 8080,
            },
            ServiceMapping {
                name: "console".into(),
                local_port: 3000,
            },
        ];
        let second = vec![
            ServiceMapping {
                name: "console".into(),
                local_port: 3000,
            },
            ServiceMapping {
                name: "api".into(),
                local_port: 8080,
            },
        ];
        let sig = AuthToken::sign(
            &signing_key,
            "client-1",
            1700000000,
            "nonce",
            "relay-1",
            &first,
        );
        assert!(AuthToken::verify(
            &verifying_key,
            "client-1",
            1700000000,
            "nonce",
            "relay-1",
            &second,
            &sig
        )
        .is_ok());
    }

    #[test]
    fn service_names_are_restricted_to_hostname_labels() {
        assert!(valid_service_name("console"));
        assert!(valid_service_name("api.staging"));
        assert!(valid_service_name("edge-1"));
        assert!(!valid_service_name(""));
        assert!(!valid_service_name("Console"));
        assert!(!valid_service_name("con sole"));
        assert!(!valid_service_name("console:3000"));
        assert!(!valid_service_name("-console"));
        assert!(!valid_service_name("console-"));
        assert!(!valid_service_name(&"a".repeat(64)));
    }

    #[test]
    fn handshake_deserializes_without_nonce_or_relay_id() {
        // Backward compatibility: a legacy handshake missing nonce/relay_id must
        // not panic; the fields default to empty strings.
        let legacy = r#"{
            "client_id": "legacy",
            "timestamp": 1700000000,
            "services": [],
            "signature": "00"
        }"#;
        let hs: TunnelHandshake = serde_json::from_str(legacy).unwrap();
        assert!(hs.nonce.is_empty());
        assert!(hs.relay_id.is_empty());
        // And it carries no protocol version, so the relay refuses it.
        assert_eq!(hs.protocol, 0);
        assert!(hs.protocol < HANDSHAKE_PROTOCOL);
    }
}
