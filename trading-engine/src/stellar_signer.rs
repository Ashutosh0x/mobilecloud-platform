//! Testnet-only development signer. Production key management is not this type.
//! The secret is accepted as an argument or from `MOBILECLOUD_STELLAR_SECRET`
//! and is never written into `Debug`, errors, or the intent store.

use ed25519_dalek::SigningKey;

use crate::stellar_execution::{base32_decode, crc16, ExecError, ExecutionNetwork};

const SEED_VERSION: u8 = 18 << 3;

pub struct TestnetDevelopmentSigner {
    key: SigningKey,
}

impl std::fmt::Debug for TestnetDevelopmentSigner {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("TestnetDevelopmentSigner([redacted])")
    }
}

impl TestnetDevelopmentSigner {
    pub fn from_env(network: ExecutionNetwork) -> Result<Self, ExecError> {
        let secret = std::env::var("MOBILECLOUD_STELLAR_SECRET")
            .map_err(|_| ExecError::SignerUnavailable)?;
        Self::from_secret(network, &secret)
    }

    pub fn from_secret(network: ExecutionNetwork, secret: &str) -> Result<Self, ExecError> {
        if network != ExecutionNetwork::Testnet {
            return Err(ExecError::MainnetDisabled);
        }
        let raw = decode_seed(secret).map_err(|_| ExecError::SignerUnavailable)?;
        Ok(Self {
            key: SigningKey::from_bytes(&raw),
        })
    }

    pub fn signing_key(&self) -> &SigningKey {
        &self.key
    }

    pub fn public_bytes(&self) -> [u8; 32] {
        self.key.verifying_key().to_bytes()
    }
}

fn decode_seed(secret: &str) -> Result<[u8; 32], ()> {
    if secret.len() != 56 || !secret.starts_with('S') {
        return Err(());
    }
    let raw = base32_decode(secret)?;
    if raw.len() != 35 || raw[0] != SEED_VERSION {
        return Err(());
    }
    let (body, sum) = raw.split_at(33);
    if sum != crc16(body).to_le_bytes() {
        return Err(());
    }
    body[1..].try_into().map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stellar_execution::{base32_encode, crc16};

    fn sample_secret() -> String {
        let mut body = [0u8; 33];
        body[0] = SEED_VERSION;
        body[1..].copy_from_slice(&[3u8; 32]);
        let sum = crc16(&body);
        let mut raw = [0u8; 35];
        raw[..33].copy_from_slice(&body);
        raw[33..].copy_from_slice(&sum.to_le_bytes());
        base32_encode(&raw)
    }

    #[test]
    fn the_signer_is_testnet_only_and_its_debug_output_hides_the_seed() {
        let secret = sample_secret();
        assert!(TestnetDevelopmentSigner::from_secret(ExecutionNetwork::Mainnet, &secret).is_err());
        assert!(TestnetDevelopmentSigner::from_secret(ExecutionNetwork::Paper, &secret).is_err());
        let signer =
            TestnetDevelopmentSigner::from_secret(ExecutionNetwork::Testnet, &secret).unwrap();
        let rendered = format!("{signer:?}");
        assert!(!rendered.contains(&secret));
        assert!(rendered.contains("redacted"));
        assert_eq!(signer.signing_key().to_bytes(), [3u8; 32]);
    }
}
