//! Horizon client for Stellar testnet. A successful submit is not confirmation.
//! Confirmation is a later GET that shows the transaction in a ledger.

use std::time::Duration;

use serde_json::Value;

use crate::stellar_execution::{AccountState, Chain, ExecError, ExecutionNetwork};

pub const TESTNET_HORIZON: &str = "https://horizon-testnet.stellar.org";

pub struct HorizonClient {
    base: String,
    agent: ureq::Agent,
}

impl HorizonClient {
    pub fn testnet_from_env() -> Result<Self, ExecError> {
        let raw = std::env::var("MOBILECLOUD_STELLAR_HORIZON").ok();
        let override_url = raw.as_deref().map(str::trim).filter(|value| !value.is_empty());
        Self::testnet(override_url)
    }

    pub fn testnet(override_url: Option<&str>) -> Result<Self, ExecError> {
        let base = resolve_horizon(ExecutionNetwork::Testnet, override_url)?;
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .build();
        Ok(Self { base, agent })
    }
}

pub fn resolve_horizon(network: ExecutionNetwork, override_url: Option<&str>) -> Result<String, ExecError> {
    if network != ExecutionNetwork::Testnet {
        return Err(ExecError::MainnetDisabled);
    }
    let url = override_url.unwrap_or(TESTNET_HORIZON).trim_end_matches('/').to_string();
    let host = url.split("://").nth(1).unwrap_or("").split('/').next().unwrap_or("");
    let host = host.split(':').next().unwrap_or(host);
    if host == "horizon-testnet.stellar.org" || host == "127.0.0.1" || host == "localhost" {
        return Ok(url);
    }
    Err(ExecError::HorizonRefused)
}

impl Chain for HorizonClient {
    fn load_account(&mut self, account: &str) -> Result<AccountState, ExecError> {
        let response = self.agent.get(&format!("{}/accounts/{account}", self.base)).call().map_err(http_error)?;
        let body = response.into_string().map_err(|error| ExecError::Transport(error.to_string()))?;
        parse_account(&body)
    }

    fn submit(&mut self, envelope_b64: &str) -> Result<String, ExecError> {
        let response = self.agent.post(&format!("{}/transactions", self.base))
            .set("Content-Type", "application/x-www-form-urlencoded")
            .send_string(&format!("tx={}", urlencoding_minimal(envelope_b64)));
        match response {
            Ok(response) => parse_submit(response.status(), &response.into_string().unwrap_or_default()),
            Err(ureq::Error::Status(status, response)) => parse_submit(status, &response.into_string().unwrap_or_default()),
            Err(ureq::Error::Transport(error)) => {
                let message = error.to_string();
                if message.to_ascii_lowercase().contains("timed") || message.to_ascii_lowercase().contains("timeout") {
                    Err(ExecError::Transport("timeout".into()))
                } else {
                    Err(ExecError::Transport(message))
                }
            }
        }
    }

    fn confirm(&mut self, hash: &str) -> Result<Option<u32>, ExecError> {
        match self.agent.get(&format!("{}/transactions/{hash}", self.base)).call() {
            Ok(response) => parse_confirm(response.status(), &response.into_string().unwrap_or_default()),
            Err(ureq::Error::Status(status, response)) => parse_confirm(status, &response.into_string().unwrap_or_default()),
            Err(ureq::Error::Transport(error)) => Err(ExecError::Transport(error.to_string())),
        }
    }
}

pub fn parse_account(body: &str) -> Result<AccountState, ExecError> {
    let json: Value = serde_json::from_str(body).map_err(|error| ExecError::Transport(error.to_string()))?;
    let sequence = json.get("sequence").and_then(Value::as_str).ok_or_else(|| ExecError::Transport("account has no sequence".into()))?;
    let sequence = sequence.parse().map_err(|_| ExecError::Transport("account sequence is not an integer".into()))?;
    let balances = json.get("balances").and_then(Value::as_array).ok_or_else(|| ExecError::Transport("account has no balances".into()))?;
    let native = balances.iter().find(|row| row.get("asset_type").and_then(Value::as_str) == Some("native"));
    let balance = native.and_then(|row| row.get("balance")).and_then(Value::as_str).ok_or_else(|| ExecError::Transport("native balance is missing".into()))?;
    Ok(AccountState { sequence, balance_stroops: stroops(balance)? })
}

pub fn parse_submit(status: u16, body: &str) -> Result<String, ExecError> {
    let json: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        return json.get("hash").and_then(Value::as_str).map(str::to_string).ok_or_else(|| ExecError::Transport("submit response has no hash".into()));
    }
    let extras = json.to_string();
    if extras.contains("tx_bad_seq") {
        return Err(ExecError::SequenceConflict);
    }
    Err(ExecError::Transport(format!("horizon rejected the transaction ({status})")))
}

pub fn parse_confirm(status: u16, body: &str) -> Result<Option<u32>, ExecError> {
    if status == 404 {
        return Ok(None);
    }
    let json: Value = serde_json::from_str(body).map_err(|error| ExecError::Transport(error.to_string()))?;
    if !(200..300).contains(&status) {
        return Err(ExecError::Transport(format!("horizon status {status}")));
    }
    if json.get("successful").and_then(Value::as_bool) != Some(true) {
        return Err(ExecError::Transport("transaction is in a ledger but was not successful".into()));
    }
    json.get("ledger").and_then(Value::as_u64).map(|ledger| Some(ledger as u32)).ok_or_else(|| ExecError::Transport("successful transaction has no ledger".into()))
}

pub fn stroops(balance: &str) -> Result<i64, ExecError> {
    let (whole, frac) = balance.split_once('.').unwrap_or((balance, ""));
    if frac.len() > 7 || !whole.chars().all(|char| char.is_ascii_digit()) || !frac.chars().all(|char| char.is_ascii_digit()) {
        return Err(ExecError::Transport("native balance is not a 7-decimal XLM amount".into()));
    }
    let mut padded = frac.to_string();
    while padded.len() < 7 {
        padded.push('0');
    }
    let whole: i64 = whole.parse().map_err(|_| ExecError::Transport("native balance is too large".into()))?;
    let frac: i64 = padded.parse().unwrap_or(0);
    whole.checked_mul(10_000_000).and_then(|value| value.checked_add(frac)).ok_or_else(|| ExecError::Transport("native balance is too large".into()))
}

fn http_error(error: ureq::Error) -> ExecError {
    match error {
        ureq::Error::Status(status, _) => ExecError::Transport(format!("horizon status {status}")),
        ureq::Error::Transport(error) => ExecError::Transport(error.to_string()),
    }
}

fn urlencoding_minimal(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mainnet_horizon_is_refused_and_balances_parse_without_floats() {
        assert!(resolve_horizon(ExecutionNetwork::Mainnet, Some("https://horizon.stellar.org")).is_err());
        assert!(resolve_horizon(ExecutionNetwork::Testnet, Some("https://horizon.stellar.org")).is_err());
        assert_eq!(stroops("1.5000001").unwrap(), 15_000_001);
        let account = parse_account(r#"{"sequence":"42","balances":[{"asset_type":"native","balance":"10.0000000"}]}"#).unwrap();
        assert_eq!(account.sequence, 42);
        assert_eq!(account.balance_stroops, 100_000_000);
    }

    #[test]
    fn submit_hash_is_not_confirmation_and_a_missing_transaction_stays_pending() {
        let hash = parse_submit(200, r#"{"hash":"abc","successful":true,"ledger":9}"#).unwrap();
        assert_eq!(hash, "abc");
        assert_eq!(parse_confirm(404, "").unwrap(), None);
        assert_eq!(parse_confirm(200, r#"{"successful":true,"ledger":9}"#).unwrap(), Some(9));
        assert!(parse_confirm(200, r#"{"successful":false,"ledger":9}"#).is_err());
        assert!(matches!(parse_submit(400, r#"{"extras":{"result_codes":{"transaction":"tx_bad_seq"}}}"#), Err(ExecError::SequenceConflict)));
    }
}
