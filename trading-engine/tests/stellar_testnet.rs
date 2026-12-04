//! Opt-in Stellar testnet payment. This does not run in `cargo test`.
//! Set `MOBILECLOUD_STELLAR_SECRET` to a funded testnet seed and
//! `MOBILECLOUD_STELLAR_DESTINATION` to a different testnet account, then run:
//! `cargo test -p trading-engine --test stellar_testnet -- --ignored --nocapture`

use trading_engine::stellar_execution::{ExecutionNetwork, Executor, PaymentIntent, Phase};
use trading_engine::stellar_horizon::HorizonClient;
use trading_engine::stellar_signer::TestnetDevelopmentSigner;
use trading_engine::stellar_store::StellarStore;

#[test]
#[ignore = "live Stellar testnet; requires a funded secret and a destination"]
fn a_native_xlm_payment_is_confirmed_on_testnet_and_replay_does_not_pay_again() {
    let secret =
        std::env::var("MOBILECLOUD_STELLAR_SECRET").expect("MOBILECLOUD_STELLAR_SECRET is unset");
    let destination = std::env::var("MOBILECLOUD_STELLAR_DESTINATION")
        .expect("MOBILECLOUD_STELLAR_DESTINATION is unset");
    let signer = TestnetDevelopmentSigner::from_secret(ExecutionNetwork::Testnet, &secret)
        .expect("secret must be a testnet seed");
    let path = std::env::temp_dir().join(format!("mc-stellar-live-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let intent = PaymentIntent {
        intent_id: format!(
            "live-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ),
        destination,
        asset: "native".into(),
        amount_stroops: 100,
        fee_stroops: 100,
        slippage_bps: None,
        authorized: true,
        created_unix: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs(),
        timeout_secs: 120,
    };
    let mut executor = Executor::new(
        ExecutionNetwork::Testnet,
        signer.signing_key().clone(),
        HorizonClient::testnet(None).unwrap(),
        10_000_000,
        100_000,
    )
    .with_store(StellarStore::open(&path).unwrap());
    let record = executor.execute(&intent);
    assert_eq!(record.phase, Phase::Confirmed, "{}", record.reason);
    let hash = record.hash.clone().expect("horizon did not return a hash");
    assert!(record.ledger.is_some());
    drop(executor);

    let store = StellarStore::open(&path).unwrap();
    let saved = store
        .get(&intent.intent_id)
        .unwrap()
        .expect("record missing after restart");
    assert_eq!(saved.phase, Phase::Confirmed);
    assert_eq!(saved.hash.as_deref(), Some(hash.as_str()));
    let mut replay = Executor::new(
        ExecutionNetwork::Testnet,
        signer.signing_key().clone(),
        HorizonClient::testnet(None).unwrap(),
        10_000_000,
        100_000,
    )
    .with_store(store);
    let again = replay.execute(&intent);
    assert_eq!(again.hash.as_deref(), Some(hash.as_str()));
    println!("stellar_testnet_hash={hash}");
    println!("stellar_testnet_explorer=https://stellar.expert/explorer/testnet/tx/{hash}");
    let _ = std::fs::remove_file(&path);
}
