//! A benchmark of the Stellar execution path.
//!
//! It does not need the network and it does not need a credential: every
//! measurement is of the local work — signing an envelope, calculating the
//! transaction hash, writing the durable row, and running a reconciliation
//! pass over pending intents.
//!
//! ```bash
//! cargo test -p trading-engine --test stellar_benchmark -- --ignored --nocapture
//! ```

use std::time::{Duration, Instant};

use trading_engine::stellar_execution::{
    build_payment, encode_account, transaction_hash, Chain, ExecError, ExecutionNetwork, Executor,
    IntentKind, PaymentIntent, Phase,
};
use trading_engine::stellar_reconciler::Reconciler;
use trading_engine::stellar_signer::TestnetDevelopmentSigner;
use trading_engine::stellar_store::StellarStore;

/// A signer built from a deterministic testnet-format secret.
fn signer() -> ed25519_dalek::SigningKey {
    let secret = sample_secret();
    TestnetDevelopmentSigner::from_secret(ExecutionNetwork::Testnet, &secret)
        .expect("the sample secret must decode")
        .signing_key()
        .clone()
}

/// A syntactically valid testnet secret (version byte + seed + CRC-16).
fn sample_secret() -> String {
    let mut body = [0u8; 33];
    body[0] = 18 << 3;
    body[1..].copy_from_slice(&[3u8; 32]);
    let sum = trading_engine::stellar_execution::crc16(&body);
    let mut raw = [0u8; 35];
    raw[..33].copy_from_slice(&body);
    raw[33..].copy_from_slice(&sum.to_le_bytes());
    trading_engine::stellar_execution::base32_encode(&raw)
}

/// A chain that never reaches the network.
struct Offline {
    submits: std::sync::Arc<std::sync::atomic::AtomicU32>,
    confirms: std::sync::Arc<std::sync::atomic::AtomicU32>,
    ledger: Option<u32>,
    timeout_on_submit: bool,
}

impl Chain for Offline {
    fn load_account(
        &mut self,
        _: &str,
    ) -> Result<trading_engine::stellar_execution::AccountState, ExecError> {
        Ok(trading_engine::stellar_execution::AccountState {
            sequence: 7,
            balance_stroops: 100_000_000,
            balances: Vec::new(),
        })
    }
    fn submit(&mut self, envelope: &str) -> Result<String, ExecError> {
        self.submits
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if self.timeout_on_submit {
            return Err(ExecError::Transport("timeout".into()));
        }
        transaction_hash(envelope).ok_or_else(|| ExecError::Transport("no hash".into()))
    }
    fn confirm(&mut self, _: &str) -> Result<Option<u32>, ExecError> {
        self.confirms
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(self.ledger)
    }
}

fn temp_path(name: &str) -> std::path::PathBuf {
    let path =
        std::env::temp_dir().join(format!("mc-stellar-bench-{name}-{}.db", std::process::id()));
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
        timeout_secs: 3_600,
    }
}

/// Runs `body` `rounds` times and reports the mean and the median.
fn measure(label: &str, rounds: u32, mut body: impl FnMut()) -> (Duration, Duration) {
    let mut samples = Vec::with_capacity(rounds as usize);
    for _ in 0..rounds {
        let started = Instant::now();
        body();
        samples.push(started.elapsed());
    }
    samples.sort();
    let total: Duration = samples.iter().sum();
    let mean = total / rounds.max(1);
    let median = samples[samples.len() / 2];
    println!("{label:<44} mean {mean:>10.3?}   median {median:>10.3?}   (n={rounds})");
    (mean, median)
}

#[test]
#[ignore = "benchmark; run explicitly with --ignored --nocapture"]
fn benchmarks_the_stellar_execution_path() {
    println!();
    println!("MobileCloud Stellar execution — local benchmark");
    println!("================================================");
    println!();

    let key = signer();
    let destination = encode_account(&[9u8; 32]);

    // 1. Signing an envelope and calculating the transaction hash.
    let envelope = build_payment(
        trading_engine::stellar_execution::TESTNET_PASSPHRASE,
        &key,
        &destination,
        "native",
        100,
        100,
        8,
    )
    .expect("the envelope builds");
    let hash = transaction_hash(&envelope).expect("the hash calculates");
    assert_eq!(hash.len(), 64);
    println!("envelope {} base64 chars, hash {hash}", envelope.len());
    println!();

    measure("sign + build envelope", 2_000, || {
        let _ = build_payment(
            trading_engine::stellar_execution::TESTNET_PASSPHRASE,
            &key,
            &destination,
            "native",
            100,
            100,
            8,
        )
        .expect("the envelope builds");
    });
    measure("calculate the local transaction hash", 20_000, || {
        let _ = transaction_hash(&envelope).expect("the hash calculates");
    });

    // 2. The durable store: a write and a read.
    let path = temp_path("store");
    let store = StellarStore::open(&path).expect("the store opens");
    let record = trading_engine::stellar_execution::ExecutionRecord {
        intent_id: "bench".into(),
        phase: Phase::Signed,
        network: ExecutionNetwork::Testnet,
        kind: IntentKind::Payment,
        envelope_b64: Some(envelope.clone()),
        hash: Some(hash.clone()),
        ledger: None,
        fee_stroops: 100,
        destination: destination.clone(),
        asset: "native".into(),
        amount_stroops: 100,
        quote_asset: String::new(),
        quote_stroops: 0,
        side: String::new(),
        reason: "benchmark".into(),
        attempts: 1,
        reconcile_attempts: 0,
        submitted_unix: None,
        updated_unix: None,
    };
    store.save(&record).expect("the row saves");
    measure("write the durable row", 5_000, || {
        store.save(&record).expect("the row saves");
    });
    measure("read the durable row", 20_000, || {
        let _ = store.get("bench").expect("the row reads");
    });

    // 3. A full local execution: reserve, sign, hash, submit, read back.
    let path = temp_path("execute");
    let submits = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let confirms = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let store = StellarStore::open(&path).expect("the store opens");
    let mut executor = Executor::new(
        ExecutionNetwork::Testnet,
        key.clone(),
        Offline {
            submits: submits.clone(),
            confirms: confirms.clone(),
            ledger: Some(120),
            timeout_on_submit: false,
        },
        10_000_000,
        10_000,
    )
    .with_store(store);
    measure("execute (reserve + sign + submit + read)", 1_000, || {
        let mut one = intent(&format!("bench-{}", executor.account_address()));
        one.intent_id = format!(
            "bench-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let _ = executor.execute(&one);
    });
    let _ = std::fs::remove_file(&path);

    // 4. A reconciliation pass over pending intents.
    let path = temp_path("reconcile");
    let pending = 500u32;
    {
        let store = StellarStore::open(&path).expect("the store opens");
        for index in 0..pending {
            let record = trading_engine::stellar_execution::ExecutionRecord {
                intent_id: format!("pending-{index}"),
                phase: Phase::SubmissionUnknown,
                network: ExecutionNetwork::Testnet,
                kind: IntentKind::Payment,
                envelope_b64: Some(envelope.clone()),
                hash: Some(hash.clone()),
                ledger: None,
                fee_stroops: 100,
                destination: destination.clone(),
                asset: "native".into(),
                amount_stroops: 100,
                quote_asset: String::new(),
                quote_stroops: 0,
                side: String::new(),
                reason: "benchmark".into(),
                attempts: 1,
                reconcile_attempts: 0,
                submitted_unix: None,
                updated_unix: None,
            };
            store.reserve(&record).expect("the row reserves");
        }
    }
    let store = StellarStore::open(&path).expect("the store reopens");
    let confirms = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let mut worker = Reconciler::new(
        Box::new(Offline {
            submits: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
            confirms: confirms.clone(),
            ledger: None,
            timeout_on_submit: false,
        }),
        store,
    );
    let started = Instant::now();
    let settled = worker.reconcile_once().expect("the pass runs");
    let elapsed = started.elapsed();
    assert_eq!(settled.len(), pending as usize);
    println!(
        "{:<44} mean {:>10.3?}   for {} intents",
        "reconciliation pass",
        elapsed / pending,
        pending
    );
    assert_eq!(
        confirms.load(std::sync::atomic::Ordering::SeqCst),
        pending as u32,
        "every pending intent is read back exactly once"
    );
    let _ = std::fs::remove_file(&path);

    println!();
    println!("The horizon round trip is not measured here: it is a network");
    println!("measurement, and this benchmark makes no network call.");
    println!();
}
