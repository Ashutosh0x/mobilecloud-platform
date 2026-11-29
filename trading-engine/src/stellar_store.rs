//! Durable intent records. A saved intent is never submitted a second time.
//!
//! The store is the crash boundary. Everything the engine must not forget —
//! the signed envelope, the locally calculated transaction hash, how many
//! times the transaction was signed, how many times it was polled — lives
//! here, so a restart cannot turn an ambiguous submission into a second
//! payment.

use std::path::Path;

use rusqlite::{Connection, OptionalExtension};

use crate::stellar_execution::{ExecutionNetwork, ExecutionRecord, ExecError, Phase};

pub struct StellarStore {
    conn: Connection,
}

impl StellarStore {
    pub fn open(path: &Path) -> Result<Self, ExecError> {
        let conn = Connection::open(path).map_err(|error| ExecError::Store(error.to_string()))?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
             CREATE TABLE IF NOT EXISTS stellar_intents (
               intent_id TEXT PRIMARY KEY,
               network TEXT NOT NULL,
               phase TEXT NOT NULL,
               destination TEXT NOT NULL,
               asset TEXT NOT NULL,
               amount_stroops INTEGER NOT NULL,
               fee_stroops INTEGER NOT NULL,
               envelope_b64 TEXT,
               tx_hash TEXT,
               ledger INTEGER,
               reason TEXT NOT NULL
             );",
        )
        .map_err(|error| ExecError::Store(error.to_string()))?;

        // The lifecycle columns. An existing database gains them one at a
        // time, so an upgrade never has to drop a row that holds the only
        // record of a payment that may already be in a ledger.
        for (column, ddl) in [
            ("attempts", "ALTER TABLE stellar_intents ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0"),
            ("reconcile_attempts", "ALTER TABLE stellar_intents ADD COLUMN reconcile_attempts INTEGER NOT NULL DEFAULT 0"),
            ("submitted_unix", "ALTER TABLE stellar_intents ADD COLUMN submitted_unix INTEGER"),
            ("updated_unix", "ALTER TABLE stellar_intents ADD COLUMN updated_unix INTEGER"),
        ] {
            if !Self::has_column(&conn, "stellar_intents", column)? {
                conn.execute(ddl, []).map_err(|error| ExecError::Store(error.to_string()))?;
            }
        }

        let version: i64 = conn
            .query_row("SELECT COALESCE(MAX(version), 0) FROM schema_migrations", [], |row| row.get(0))
            .unwrap_or(0);
        if version < 2 {
            conn.execute("INSERT INTO schema_migrations (version) VALUES (2)", [])
                .map_err(|error| ExecError::Store(error.to_string()))?;
        }
        Ok(Self { conn })
    }

    fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, ExecError> {
        let mut statement = conn
            .prepare(&format!("PRAGMA table_info({table})"))
            .map_err(|error| ExecError::Store(error.to_string()))?;
        let mut rows = statement
            .query([])
            .map_err(|error| ExecError::Store(error.to_string()))?;
        while let Some(row) = rows.next().map_err(|error| ExecError::Store(error.to_string()))? {
            let name: String = row.get(1).map_err(|error| ExecError::Store(error.to_string()))?;
            if name.eq_ignore_ascii_case(column) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn get(&self, intent_id: &str) -> Result<Option<ExecutionRecord>, ExecError> {
        self.conn
            .query_row(
                "SELECT network, phase, destination, asset, amount_stroops, fee_stroops, envelope_b64, tx_hash, ledger, reason, attempts, reconcile_attempts, submitted_unix, updated_unix FROM stellar_intents WHERE intent_id = ?1",
                [intent_id],
                |row| {
                    Ok(ExecutionRecord {
                        intent_id: intent_id.to_string(),
                        network: network_from(row.get::<_, String>(0)?.as_str()),
                        phase: phase_from(row.get::<_, String>(1)?.as_str()),
                        envelope_b64: row.get(6)?,
                        hash: row.get(7)?,
                        ledger: row.get::<_, Option<i64>>(8)?.map(|value| value as u32),
                        fee_stroops: row.get(5)?,
                        destination: row.get(2)?,
                        asset: row.get(3)?,
                        amount_stroops: row.get(4)?,
                        reason: row.get(9)?,
                        attempts: row.get::<_, Option<i64>>(10)?.unwrap_or(0) as u32,
                        reconcile_attempts: row.get::<_, Option<i64>>(11)?.unwrap_or(0) as u32,
                        submitted_unix: row.get::<_, Option<i64>>(12)?.map(|value| value as u64),
                        updated_unix: row.get::<_, Option<i64>>(13)?.map(|value| value as u64),
                    })
                },
            )
            .optional()
            .map_err(|error| ExecError::Store(error.to_string()))
    }

    /// Returns false when this intent was already reserved.
    pub fn reserve(&self, record: &ExecutionRecord) -> Result<bool, ExecError> {
        let changed = self.conn.execute(
            "INSERT INTO stellar_intents (intent_id, network, phase, destination, asset, amount_stroops, fee_stroops, envelope_b64, tx_hash, ledger, reason, attempts, reconcile_attempts, submitted_unix, updated_unix) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            rusqlite::params![record.intent_id, network_name(record.network), phase_name(&record.phase), record.destination, record.asset, record.amount_stroops, record.fee_stroops, record.envelope_b64, record.hash, record.ledger.map(|value| value as i64), record.reason, record.attempts, record.reconcile_attempts, record.submitted_unix.map(|value| value as i64), record.updated_unix.map(|value| value as i64)],
        );
        match changed {
            Ok(1) => Ok(true),
            Ok(_) => Ok(false),
            Err(error) if error.to_string().contains("UNIQUE") => Ok(false),
            Err(error) => Err(ExecError::Store(error.to_string())),
        }
    }

    pub fn save(&self, record: &ExecutionRecord) -> Result<(), ExecError> {
        if self.get(&record.intent_id)?.is_none() {
            self.reserve(record)?;
            return Ok(());
        }
        self.conn.execute(
            "UPDATE stellar_intents SET phase = ?2, envelope_b64 = ?3, tx_hash = ?4, ledger = ?5, reason = ?6, attempts = ?7, reconcile_attempts = ?8, submitted_unix = ?9, updated_unix = ?10 WHERE intent_id = ?1",
            rusqlite::params![record.intent_id, phase_name(&record.phase), record.envelope_b64, record.hash, record.ledger.map(|value| value as i64), record.reason, record.attempts, record.reconcile_attempts, record.submitted_unix.map(|value| value as i64), record.updated_unix.map(|value| value as i64)],
        ).map(|_| ()).map_err(|error| ExecError::Store(error.to_string()))
    }

    /// Every intent whose outcome is still unknown to the engine.
    ///
    /// These are the rows a reconciliation pass may read. A row in this list
    /// has a transaction hash, and the hash may or may not be in a ledger.
    /// None of them may ever be signed or submitted again.
    ///
    /// `signed` is deliberately *not* in this list. A signed envelope that
    /// was never submitted has nothing to read back; the request path owns
    /// it, and it may submit that exact envelope.
    pub fn list_reconcilable(&self) -> Result<Vec<ExecutionRecord>, ExecError> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT intent_id FROM stellar_intents WHERE phase IN ('submitting', 'unknown', 'submitted', 'pending') ORDER BY rowid ASC",
            )
            .map_err(|error| ExecError::Store(error.to_string()))?;
        let ids: Vec<String> = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| ExecError::Store(error.to_string()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| ExecError::Store(error.to_string()))?;
        let mut records = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(record) = self.get(&id)? {
                records.push(record);
            }
        }
        Ok(records)
    }

    /// Records one signing attempt and returns the new count.
    pub fn record_attempt(&self, intent_id: &str) -> Result<u32, ExecError> {
        self.conn.execute(
            "UPDATE stellar_intents SET attempts = attempts + 1 WHERE intent_id = ?1",
            [intent_id],
        ).map_err(|error| ExecError::Store(error.to_string()))?;
        Ok(self.get(intent_id)?.map(|record| record.attempts).unwrap_or(0))
    }

    /// Records one reconciliation poll and returns the new count.
    pub fn record_reconcile_attempt(&self, intent_id: &str) -> Result<u32, ExecError> {
        self.conn.execute(
            "UPDATE stellar_intents SET reconcile_attempts = reconcile_attempts + 1 WHERE intent_id = ?1",
            [intent_id],
        ).map_err(|error| ExecError::Store(error.to_string()))?;
        Ok(self.get(intent_id)?.map(|record| record.reconcile_attempts).unwrap_or(0))
    }
}

fn network_name(network: ExecutionNetwork) -> &'static str {
    match network {
        ExecutionNetwork::Paper => "paper",
        ExecutionNetwork::Testnet => "testnet",
        ExecutionNetwork::Mainnet => "mainnet",
    }
}

fn network_from(value: &str) -> ExecutionNetwork {
    match value {
        "testnet" => ExecutionNetwork::Testnet,
        "mainnet" => ExecutionNetwork::Mainnet,
        _ => ExecutionNetwork::Paper,
    }
}

pub fn phase_name(phase: &Phase) -> &'static str {
    match phase {
        Phase::Created => "created",
        Phase::Authorized => "authorized",
        Phase::Validated => "validated",
        Phase::Reserved => "reserved",
        Phase::Simulated => "simulated",
        Phase::Signed => "signed",
        Phase::Submitting => "submitting",
        Phase::Submitted => "submitted",
        Phase::SubmissionUnknown => "unknown",
        Phase::PendingConfirmation => "pending",
        Phase::Confirmed => "confirmed",
        Phase::Unconfirmed => "unconfirmed",
        Phase::PaperRecorded => "paper",
        Phase::NeedsResign => "needs-resign",
        Phase::Failed => "failed",
    }
}

pub fn phase_from(value: &str) -> Phase {
    match value {
        "authorized" => Phase::Authorized,
        "validated" => Phase::Validated,
        "reserved" => Phase::Reserved,
        "simulated" => Phase::Simulated,
        "signed" => Phase::Signed,
        "submitting" => Phase::Submitting,
        "submitted" => Phase::Submitted,
        "unknown" => Phase::SubmissionUnknown,
        "pending" => Phase::PendingConfirmation,
        "confirmed" => Phase::Confirmed,
        "unconfirmed" => Phase::Unconfirmed,
        "paper" => Phase::PaperRecorded,
        "needs-resign" => Phase::NeedsResign,
        "failed" => Phase::Failed,
        _ => Phase::Created,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stellar_execution::{Chain, Executor, PaymentIntent, Phase};
    use ed25519_dalek::SigningKey;

    struct Scripted { submits: std::sync::Arc<std::sync::atomic::AtomicU32> }

    impl Chain for Scripted {
        fn load_account(&mut self, _: &str) -> Result<crate::stellar_execution::AccountState, ExecError> {
            Ok(crate::stellar_execution::AccountState { sequence: 3, balance_stroops: 5_000_000 })
        }
        fn submit(&mut self, envelope: &str) -> Result<String, ExecError> {
            self.submits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            crate::stellar_execution::transaction_hash(envelope)
                .ok_or_else(|| ExecError::Transport("the envelope has no hash".into()))
        }
        fn confirm(&mut self, _: &str) -> Result<Option<u32>, ExecError> {
            Ok(Some(70))
        }
    }

    fn temp_path(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("mc-stellar-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        path
    }

    fn intent(id: &str) -> PaymentIntent {
        PaymentIntent {
            intent_id: id.into(),
            destination: crate::stellar_execution::encode_account(&[9u8; 32]),
            asset: "native".into(),
            amount_stroops: 100,
            fee_stroops: 100,
            slippage_bps: None,
            authorized: true,
            created_unix: 1,
            timeout_secs: 30,
        }
    }

    #[test]
    fn a_restart_replays_the_saved_intent_and_does_not_submit_again() {
        let path = temp_path("restart");
        let submits = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let store = StellarStore::open(&path).unwrap();
        let mut first = Executor::new(ExecutionNetwork::Testnet, SigningKey::from_bytes(&[4u8; 32]), Scripted { submits: submits.clone() }, 10_000_000, 10_000).with_store(store);
        let record = first.execute(&intent("durable-1"));
        assert_eq!(record.phase, Phase::Confirmed);
        assert_eq!(submits.load(std::sync::atomic::Ordering::SeqCst), 1);
        drop(first);

        let reopened = StellarStore::open(&path).unwrap();
        let mut second = Executor::new(ExecutionNetwork::Testnet, SigningKey::from_bytes(&[4u8; 32]), Scripted { submits: submits.clone() }, 10_000_000, 10_000).with_store(reopened);
        let again = second.execute(&intent("durable-1"));
        assert_eq!(again.hash, record.hash);
        assert_eq!(submits.load(std::sync::atomic::Ordering::SeqCst), 1, "a restart must not submit a second payment");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_duplicate_request_never_reaches_the_network_twice() {
        let path = temp_path("duplicate");
        let counter = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let store = StellarStore::open(&path).unwrap();
        let mut executor = Executor::new(ExecutionNetwork::Testnet, SigningKey::from_bytes(&[4u8; 32]), Scripted { submits: counter.clone() }, 10_000_000, 10_000).with_store(store);
        let first = executor.execute(&intent("same-id"));
        for _ in 0..5 {
            let again = executor.execute(&intent("same-id"));
            assert_eq!(again.hash, first.hash);
            assert_eq!(again.phase, first.phase);
        }
        assert_eq!(counter.load(std::sync::atomic::Ordering::SeqCst), 1);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn the_saved_state_survives_a_reopened_database() {
        let path = temp_path("survive");
        let counter = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let store = StellarStore::open(&path).unwrap();
        let mut executor = Executor::new(ExecutionNetwork::Testnet, SigningKey::from_bytes(&[4u8; 32]), Scripted { submits: counter.clone() }, 10_000_000, 10_000).with_store(store);
        let record = executor.execute(&intent("survivor"));
        drop(executor);

        let reopened = StellarStore::open(&path).unwrap();
        let saved = reopened.get("survivor").unwrap().expect("the row must survive");
        assert_eq!(saved.phase, record.phase);
        assert_eq!(saved.hash, record.hash);
        assert_eq!(saved.envelope_b64, record.envelope_b64);
        assert_eq!(saved.attempts, 1);
        assert!(saved.reconcile_attempts >= 1, "the reconciliation poll is counted");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_database_that_cannot_be_opened_is_an_error() {
        let path = std::env::temp_dir();
        assert!(StellarStore::open(&path).is_err());
    }
}
