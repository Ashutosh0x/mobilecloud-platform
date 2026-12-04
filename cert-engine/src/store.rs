//! Persistent disk storage for certificate configs and issued PEM artifacts.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use mc_dns_authority::record::validate_hostname;
use mc_dns_authority::wire::canonical_name;

use crate::acme::IssuedCertificate;
use crate::config::{AcmeProvider, CertConfig, KeyType};
use crate::error::CertError;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredCertMetadata {
    pub domain: String,
    pub identifiers: Vec<String>,
    pub provider: AcmeProvider,
    pub key_type: KeyType,
    pub issued_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub fingerprint: String,
    pub simulated: bool,
}

impl StoredCertMetadata {
    pub fn days_remaining(&self) -> i64 {
        (self.expires_at - Utc::now()).num_days()
    }

    pub fn needs_renewal(&self, renew_days_before_expiry: u32) -> bool {
        self.days_remaining() <= i64::from(renew_days_before_expiry)
    }
}

pub struct CertStore {
    root: PathBuf,
    lock: Mutex<()>,
}

impl CertStore {
    pub fn new(root: PathBuf) -> Result<Self, CertError> {
        fs::create_dir_all(&root)?;
        Ok(Self {
            root,
            lock: Mutex::new(()),
        })
    }

    fn safe_domain_dir(&self, domain: &str) -> Result<PathBuf, CertError> {
        let canonical = canonical_name(domain);
        let check_name = canonical.strip_prefix("*.").unwrap_or(&canonical);
        if validate_hostname(check_name).is_err()
            || canonical.is_empty()
            || canonical.contains('/')
            || canonical.contains('\\')
            || canonical.contains("..")
        {
            return Err(CertError::Config(crate::config::ConfigError::InvalidDomain(
                domain.to_string(),
            )));
        }
        let dir_name = canonical.replace('*', "_wildcard");
        Ok(self.root.join("certs").join(dir_name))
    }

    fn configs_path(&self) -> PathBuf {
        self.root.join("configs.json")
    }

    pub fn load_configs(&self) -> Result<HashMap<String, CertConfig>, CertError> {
        let _guard = self.lock.lock().map_err(|_| CertError::Acme("store lock poisoned".into()))?;
        let path = self.configs_path();
        if !path.exists() {
            return Ok(HashMap::new());
        }
        let raw = fs::read_to_string(path)?;
        let list: Vec<CertConfig> = serde_json::from_str(&raw)?;
        Ok(list
            .into_iter()
            .map(|c| (canonical_name(&c.domain), c))
            .collect())
    }

    pub fn upsert_config(&self, config: CertConfig) -> Result<(), CertError> {
        config.validate()?;
        let _guard = self.lock.lock().map_err(|_| CertError::Acme("store lock poisoned".into()))?;
        let mut map = self.read_configs_unlocked()?;
        map.insert(canonical_name(&config.domain), config);
        self.write_configs_unlocked(&map)
    }

    pub fn remove_domain(&self, domain: &str) -> Result<bool, CertError> {
        let dir = self.safe_domain_dir(domain)?;
        let _guard = self.lock.lock().map_err(|_| CertError::Acme("store lock poisoned".into()))?;
        let mut map = self.read_configs_unlocked()?;
        let removed_cfg = map.remove(&canonical_name(domain)).is_some();
        self.write_configs_unlocked(&map)?;
        if dir.exists() {
            fs::remove_dir_all(dir)?;
            return Ok(true);
        }
        Ok(removed_cfg)
    }

    pub fn save_issued(&self, issued: &IssuedCertificate) -> Result<StoredCertMetadata, CertError> {
        let dir = self.safe_domain_dir(&issued.domain)?;
        let _guard = self.lock.lock().map_err(|_| CertError::Acme("store lock poisoned".into()))?;
        fs::create_dir_all(&dir)?;

        let meta = StoredCertMetadata {
            domain: issued.domain.clone(),
            identifiers: issued.identifiers.clone(),
            provider: issued.provider,
            key_type: issued.key_type,
            issued_at: issued.issued_at,
            expires_at: issued.expires_at,
            fingerprint: issued.fingerprint(),
            simulated: issued.simulated,
        };

        write_atomic(&dir.join("cert.pem"), issued.cert_pem.as_bytes(), false)?;
        write_atomic(&dir.join("chain.pem"), issued.chain_pem.as_bytes(), false)?;
        write_atomic(&dir.join("key.pem"), issued.key_pem.as_bytes(), true)?;
        write_atomic(
            &dir.join("meta.json"),
            serde_json::to_string_pretty(&meta)?.as_bytes(),
            false,
        )?;
        Ok(meta)
    }

    pub fn load_metadata(&self, domain: &str) -> Result<Option<StoredCertMetadata>, CertError> {
        let dir = self.safe_domain_dir(domain)?;
        let path = dir.join("meta.json");
        if !path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(path)?;
        Ok(Some(serde_json::from_str(&raw)?))
    }

    pub fn load_public_pems(&self, domain: &str) -> Result<Option<(String, String)>, CertError> {
        let dir = self.safe_domain_dir(domain)?;
        let cert_path = dir.join("cert.pem");
        let chain_path = dir.join("chain.pem");
        if !cert_path.exists() || !chain_path.exists() {
            return Ok(None);
        }
        Ok(Some((
            fs::read_to_string(cert_path)?,
            fs::read_to_string(chain_path)?,
        )))
    }

    fn read_configs_unlocked(&self) -> Result<HashMap<String, CertConfig>, CertError> {
        let path = self.configs_path();
        if !path.exists() {
            return Ok(HashMap::new());
        }
        let raw = fs::read_to_string(path)?;
        let list: Vec<CertConfig> = serde_json::from_str(&raw)?;
        Ok(list
            .into_iter()
            .map(|c| (canonical_name(&c.domain), c))
            .collect())
    }

    fn write_configs_unlocked(&self, map: &HashMap<String, CertConfig>) -> Result<(), CertError> {
        let mut list: Vec<&CertConfig> = map.values().collect();
        list.sort_by(|a, b| a.domain.cmp(&b.domain));
        let json = serde_json::to_string_pretty(&list)?;
        write_atomic(&self.configs_path(), json.as_bytes(), false)
    }
}

fn write_atomic(path: &Path, bytes: &[u8], _private: bool) -> Result<(), CertError> {
    let parent = path.parent().ok_or_else(|| CertError::Acme("invalid store path".into()))?;
    fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(
        ".{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("cert")
    ));
    let mut f = fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    #[cfg(unix)]
    if _private {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cert_store_roundtrips_config_and_rejects_traversal() {
        let dir = std::env::temp_dir().join(format!("mc-cert-store-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = CertStore::new(dir.clone()).unwrap();
        assert!(store.safe_domain_dir("../etc/passwd").is_err());

        let cfg = CertConfig::new("app.example.com", AcmeProvider::LetsEncrypt);
        store.upsert_config(cfg.clone()).unwrap();
        let loaded = store.load_configs().unwrap();
        assert_eq!(loaded.get("app.example.com"), Some(&cfg));
        let _ = fs::remove_dir_all(&dir);
    }
}
