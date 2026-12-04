//! The reconciliation worker.
//!
//! A submission that times out leaves the engine unsure whether the
//! transaction reached the network. The answer is a read, not another write:
//! the transaction hash was calculated locally and stored **before** the
//! envelope was sent, so the worker can ask the network what became of it.
//!
//! The worker is deliberately unable to sign or submit. It holds a
//! [`ConfirmOnly`] handle, and [`ConfirmOnly`] has one method. That is a
//! compile-time guarantee, not a convention: there is no code path from this
//! module to a signature or to a submit call.

use std::time::Duration;

use crate::stellar_execution::{Chain, ExecError, ExecutionRecord, Phase};
use crate::stellar_store::StellarStore;

/// How many times an intent is read back before the engine stops polling.
pub const DEFAULT_MAX_RECONCILE_ATTEMPTS: u32 = 120;

/// How long the worker waits between passes.
pub const DEFAULT_RECONCILE_INTERVAL: Duration = Duration::from_secs(5);

/// The only network operation a reconciler may perform.
///
/// Every [`Chain`] implements it, so an existing transport can be handed to
/// the worker unchanged — and the worker still cannot reach `submit`.
pub trait ConfirmOnly {
    /// Reads a transaction back. `Ok(None)` means "not in a ledger yet".
    fn confirm(&mut self, hash: &str) -> Result<Option<u32>, ExecError>;
}

impl<T: Chain> ConfirmOnly for T {
    fn confirm(&mut self, hash: &str) -> Result<Option<u32>, ExecError> {
        Chain::confirm(self, hash)
    }
}

/// The long-running worker that resolves pending submissions.
pub struct Reconciler {
    /// Read-only access to the network.
    chain: Box<dyn ConfirmOnly + Send>,
    store: StellarStore,
    max_attempts: u32,
    interval: Duration,
}

impl Reconciler {
    pub fn new(chain: Box<dyn ConfirmOnly + Send>, store: StellarStore) -> Self {
        Self {
            chain,
            store,
            max_attempts: DEFAULT_MAX_RECONCILE_ATTEMPTS,
            interval: DEFAULT_RECONCILE_INTERVAL,
        }
    }

    pub fn with_max_attempts(mut self, max_attempts: u32) -> Self {
        self.max_attempts = max_attempts.max(1);
        self
    }

    pub fn with_interval(mut self, interval: Duration) -> Self {
        self.interval = interval;
        self
    }

    /// The bound on how many times one intent is read back.
    pub fn max_attempts(&self) -> u32 {
        self.max_attempts
    }

    /// One pass over every intent whose outcome is still unknown.
    ///
    /// Nothing here signs or submits. Every intent that is read is read by
    /// the hash that was stored before the submission was attempted.
    pub fn reconcile_once(&mut self) -> Result<Vec<ExecutionRecord>, ExecError> {
        let pending = self.store.list_reconcilable()?;
        let mut settled = Vec::new();
        for record in pending {
            let Some(hash) = record.hash.clone() else {
                // Without a hash there is nothing to read back. A signed
                // envelope that was never submitted is the request path's
                // business, not the worker's.
                continue;
            };
            let mut record = record;
            if record.reconcile_attempts >= self.max_attempts {
                // The bound is reached. The transaction may still be in a
                // ledger — it is *unconfirmed*, not *failed* — and it will
                // never be submitted again.
                record.phase = Phase::Unconfirmed;
                record.reason = format!(
                    "the transaction was not confirmed after {} reconciliation attempts; \
                     it may still reach a ledger and it will never be submitted again",
                    record.reconcile_attempts
                );
                self.store.save(&record)?;
                tracing::warn!(
                    intent_id = %record.intent_id,
                    attempts = record.reconcile_attempts,
                    "stellar reconciliation stopped for this intent"
                );
                settled.push(record);
                continue;
            }
            self.store.record_reconcile_attempt(&record.intent_id)?;
            record.reconcile_attempts += 1;
            match self.chain.confirm(&hash) {
                Ok(Some(ledger)) => {
                    record.phase = Phase::Confirmed;
                    record.ledger = Some(ledger);
                    record.reason = format!("confirmed in ledger {ledger}");
                    tracing::info!(
                        intent_id = %record.intent_id,
                        ledger,
                        "stellar transaction confirmed by an independent read"
                    );
                }
                Ok(None) => {
                    // Still not in a ledger. The phase stays ambiguous: the
                    // transaction may be there, and it must not be submitted
                    // again.
                    record.phase = if record.phase == Phase::Submitted
                        || record.phase == Phase::PendingConfirmation
                    {
                        Phase::PendingConfirmation
                    } else {
                        record.phase
                    };
                    record.reason = "read back from the network; not in a ledger yet".into();
                }
                Err(error) => {
                    let text = error.to_string();
                    if text.contains("not successful") {
                        // The transaction is in a ledger and it failed.
                        record.phase = Phase::Failed;
                    }
                    record.reason =
                        format!("{text} (the intent stays pending and is never resubmitted)");
                    tracing::warn!(intent_id = %record.intent_id, %error, "stellar reconciliation read failed");
                }
            }
            self.store.save(&record)?;
            settled.push(record);
        }
        Ok(settled)
    }

    /// The long-running loop.
    ///
    /// It runs until the shutdown channel is closed, so a deployment does not
    /// need a person to restart the application after a submission times out.
    pub async fn run(&mut self, mut shutdown: tokio::sync::watch::Receiver<bool>) {
        tracing::info!(
            interval_secs = self.interval.as_secs(),
            max_attempts = self.max_attempts,
            "stellar reconciliation worker started"
        );
        let mut ticker = tokio::time::interval(self.interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = ticker.tick() => {
                    match self.reconcile_once() {
                        Ok(records) => {
                            for record in &records {
                                tracing::info!(
                                    intent_id = %record.intent_id,
                                    phase = ?record.phase,
                                    ledger = record.ledger.unwrap_or(0),
                                    "stellar reconciliation pass"
                                );
                            }
                        }
                        Err(error) => {
                            tracing::warn!(%error, "stellar reconciliation pass failed");
                        }
                    }
                }
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        break;
                    }
                }
            }
        }
        tracing::info!("stellar reconciliation worker stopped");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stellar_execution::{encode_account, ExecutionNetwork, Executor, PaymentIntent};
    use ed25519_dalek::SigningKey;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    /// A transport that counts reads and can also count writes, so a test can
    /// prove the worker never made one.
    struct Counting {
        confirms: Arc<AtomicU32>,
        ledger: Option<u32>,
    }

    impl Chain for Counting {
        fn load_account(
            &mut self,
            _: &str,
        ) -> Result<crate::stellar_execution::AccountState, ExecError> {
            Ok(crate::stellar_execution::AccountState {
                sequence: 3,
                balance_stroops: 5_000_000,
                balances: Vec::new(),
            })
        }
        fn submit(&mut self, _: &str) -> Result<String, ExecError> {
            panic!("the reconciliation worker must never submit");
        }
        fn confirm(&mut self, _: &str) -> Result<Option<u32>, ExecError> {
            self.confirms.fetch_add(1, Ordering::SeqCst);
            Ok(self.ledger)
        }
    }

    fn temp_path(name: &str) -> std::path::PathBuf {
        let path =
            std::env::temp_dir().join(format!("mc-reconciler-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        path
    }

    fn intent(id: &str) -> PaymentIntent {
        PaymentIntent {
            intent_id: id.into(),
            destination: encode_account(&[9u8; 32]),
            asset: "native".into(),
            amount_stroops: 100,
            fee_stroops: 100,
            slippage_bps: None,
            authorized: true,
            created_unix: 1,
            timeout_secs: 30,
        }
    }

    /// A chain that times out on submit, so the intent is left ambiguous.
    struct TimesOut {
        submits: Arc<AtomicU32>,
        ledger: Option<u32>,
        confirms: Arc<AtomicU32>,
    }

    impl Chain for TimesOut {
        fn load_account(
            &mut self,
            _: &str,
        ) -> Result<crate::stellar_execution::AccountState, ExecError> {
            Ok(crate::stellar_execution::AccountState {
                sequence: 3,
                balance_stroops: 5_000_000,
                balances: Vec::new(),
            })
        }
        fn submit(&mut self, _: &str) -> Result<String, ExecError> {
            self.submits.fetch_add(1, Ordering::SeqCst);
            Err(ExecError::Transport("timeout".into()))
        }
        fn confirm(&mut self, _: &str) -> Result<Option<u32>, ExecError> {
            self.confirms.fetch_add(1, Ordering::SeqCst);
            Ok(self.ledger)
        }
    }

    #[test]
    fn a_timeout_leaves_a_hash_that_a_restart_can_reconcile() {
        let path = temp_path("hash");
        let submits = Arc::new(AtomicU32::new(0));
        let store = StellarStore::open(&path).unwrap();
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            SigningKey::from_bytes(&[4u8; 32]),
            TimesOut {
                submits: submits.clone(),
                ledger: None,
                confirms: Arc::new(AtomicU32::new(0)),
            },
            10_000_000,
            10_000,
        )
        .with_store(store);
        let record = executor.execute(&intent("ambiguous"));
        // The hash is known even though the submission timed out: it was
        // calculated locally and stored before the envelope was sent.
        assert_eq!(record.phase, Phase::SubmissionUnknown);
        let hash = record
            .hash
            .clone()
            .expect("the hash must be stored before submission");
        assert_eq!(
            hash.len(),
            64,
            "a Stellar transaction hash is 64 hex characters"
        );
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(submits.load(Ordering::SeqCst), 1);
        drop(executor);

        // A restart still has the hash, so the worker can read it back.
        let reopened = StellarStore::open(&path).unwrap();
        let saved = reopened
            .get("ambiguous")
            .unwrap()
            .expect("the row must survive the restart");
        assert_eq!(saved.hash.as_deref(), Some(hash.as_str()));
        assert_eq!(saved.phase, Phase::SubmissionUnknown);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn the_worker_confirms_a_pending_transaction_without_submitting_again() {
        let path = temp_path("confirm");
        let submits = Arc::new(AtomicU32::new(0));
        let confirms = Arc::new(AtomicU32::new(0));
        let store = StellarStore::open(&path).unwrap();
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            SigningKey::from_bytes(&[4u8; 32]),
            TimesOut {
                submits: submits.clone(),
                ledger: Some(4242),
                confirms: confirms.clone(),
            },
            10_000_000,
            10_000,
        )
        .with_store(store);
        let record = executor.execute(&intent("worker"));
        assert_eq!(record.phase, Phase::SubmissionUnknown);
        drop(executor);

        let store = StellarStore::open(&path).unwrap();
        let mut worker = Reconciler::new(
            Box::new(Counting {
                confirms: confirms.clone(),
                ledger: Some(4242),
            }),
            store,
        );
        let settled = worker.reconcile_once().unwrap();
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].phase, Phase::Confirmed);
        assert_eq!(settled[0].ledger, Some(4242));
        // The worker read the transaction back. It never submitted anything.
        assert_eq!(submits.load(Ordering::SeqCst), 1, "no second submission");
        assert_eq!(confirms.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn the_worker_stops_after_the_bound_and_never_resubmits() {
        let path = temp_path("bound");
        let submits = Arc::new(AtomicU32::new(0));
        let confirms = Arc::new(AtomicU32::new(0));
        let store = StellarStore::open(&path).unwrap();
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            SigningKey::from_bytes(&[4u8; 32]),
            TimesOut {
                submits: submits.clone(),
                ledger: None,
                confirms: confirms.clone(),
            },
            10_000_000,
            10_000,
        )
        .with_store(store);
        executor.execute(&intent("bounded"));
        drop(executor);

        let store = StellarStore::open(&path).unwrap();
        let mut worker = Reconciler::new(
            Box::new(Counting {
                confirms: confirms.clone(),
                ledger: None,
            }),
            store,
        )
        .with_max_attempts(2);
        worker.reconcile_once().unwrap();
        worker.reconcile_once().unwrap();
        // The third pass is past the bound: the worker stops polling.
        let settled = worker.reconcile_once().unwrap();
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].phase, Phase::Unconfirmed);
        assert!(settled[0].reason.contains("never be submitted again"));
        assert_eq!(confirms.load(Ordering::SeqCst), 2, "the bound is respected");
        assert_eq!(submits.load(Ordering::SeqCst), 1, "no second submission");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_replaying_the_same_intent_never_reaches_the_network_twice() {
        let path = temp_path("replay");
        let submits = Arc::new(AtomicU32::new(0));
        let store = StellarStore::open(&path).unwrap();
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            SigningKey::from_bytes(&[4u8; 32]),
            TimesOut {
                submits: submits.clone(),
                ledger: None,
                confirms: Arc::new(AtomicU32::new(0)),
            },
            10_000_000,
            10_000,
        )
        .with_store(store);
        let first = executor.execute(&intent("replayed"));
        for _ in 0..10 {
            let again = executor.execute(&intent("replayed"));
            assert_eq!(again.phase, first.phase);
            assert_eq!(again.hash, first.hash);
        }
        assert_eq!(
            submits.load(Ordering::SeqCst),
            1,
            "a replay must not pay twice"
        );
        let _ = std::fs::remove_file(&path);
    }
}
