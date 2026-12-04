//! `mobilecloud-trading` — headless edge trading daemon entrypoint.
//!
//! Boots the hardware supervisor, wires the market-data pipelines, and
//! enters the arbitration loop. Phase-1 default is PAPER mode (no live
//! capital) per the execution roadmap (trading spec §6).

use por_kernel::U256;
use trading_engine::edge_runtime_daemon::AndroidThermalSupervisor;
use trading_engine::soroban_circuit_breaker::{
    ReserveVerificationEvent, SorobanCircuitBreaker, U256Serde,
};
use trading_engine::stellar_execution::{network_from_env, ExecutionNetwork};
use trading_engine::stellar_horizon::HorizonClient;
use trading_engine::stellar_reconciler::Reconciler;
use trading_engine::stellar_store::StellarStore;

#[cfg(feature = "solana")]
use trading_engine::solana_arbitrage_engine::{ArbitrageEngine, PoolQuote};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,trading_engine=debug".into()),
        )
        .init();

    let network = network_from_env(
        std::env::var("MOBILECLOUD_STELLAR_NETWORK").ok().as_deref(),
        std::env::var("MOBILECLOUD_STELLAR_AUTHORIZE")
            .ok()
            .as_deref(),
    );
    match &network {
        Ok(mode) => tracing::info!(
            "Stellar execution mode is {mode:?}. Startup does not submit a transaction."
        ),
        Err(error) => {
            tracing::error!("Stellar execution refused: {error}. No transaction will be submitted.")
        }
    }
    if matches!(network, Ok(ExecutionNetwork::Testnet)) {
        match HorizonClient::testnet_from_env() {
            Ok(_) => {
                tracing::info!("Stellar testnet Horizon is configured. Startup does not submit.")
            }
            Err(error) => tracing::error!(
                "Stellar Horizon refused: {error}. No transaction will be submitted."
            ),
        }
    }

    // 1. Hardware supervisor: thermals + bypass-charging verification.
    let supervisor = AndroidThermalSupervisor::new();
    tokio::spawn(async move {
        supervisor.run_supervisor_loop().await;
    });

    // 2. Soroban circuit breaker on the institutional reserve feed.
    if let Ok(contract) = std::env::var("MOBILECLOUD_SOROBAN_CONTRACT") {
        let contract = contract.trim();
        if !contract.is_empty() {
            let breaker = SorobanCircuitBreaker::new(contract);
            if let Ok(feed_url) = std::env::var("MOBILECLOUD_RESERVE_FEED_URL") {
                if feed_url.starts_with("https://") {
                    match ureq::get(feed_url.trim())
                        .timeout(std::time::Duration::from_secs(5))
                        .call()
                        .and_then(|resp| resp.into_json::<ReserveVerificationEvent>().map_err(|e| ureq::Error::from(e)))
                    {
                        Ok(tick) => tracing::info!("{}", breaker.process_oracle_tick(&tick)),
                        Err(err) => tracing::warn!(%err, "failed to fetch live reserve verification tick"),
                    }
                } else {
                    tracing::warn!("ignoring non-HTTPS MOBILECLOUD_RESERVE_FEED_URL");
                }
            }
        }
    } else if std::env::var("MOBILECLOUD_TRADING_DEMO").ok().as_deref() == Some("1") {
        let breaker = SorobanCircuitBreaker::new("CA7N3K2EXAMPLE");
        let tick = ReserveVerificationEvent {
            asset_symbol: "ANT".into(),
            issuer_id: "backpack-securities".into(),
            total_token_supply: U256Serde(U256::from_u128(1_000_000_000_000_000_000_000_000)),
            verified_dtc_reserves: U256Serde(U256::from_u128(1_000_000_000_000_000_000_000_000)),
            coverage_ratio_bps: 10_000,
            timestamp_utc: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
        };
        tracing::info!("{}", breaker.process_oracle_tick(&tick));
    } else {
        tracing::info!("Soroban reserve circuit breaker idle (set MOBILECLOUD_SOROBAN_CONTRACT to enable)");
    }

    // 3. Arbitration evaluation loop skeleton (paper mode): quotes arrive
    //    from the Geyser/CLOB ingest pipelines; every candidate passes the
    //    four risk invariants before any bundle is built. The Solana wire
    //    format compiles under `--features solana`.
    #[cfg(feature = "solana")]
    demo_arbitrage_paper_mode();

    // 4. The reconciliation worker.
    //
    //    A submission that times out leaves the engine unsure whether the
    //    transaction reached the network. The hash was calculated locally and
    //    stored before the submission, so the answer is a read. This worker
    //    performs those reads on a timer, so recovery does not need a person
    //    to restart the application.
    //
    //    The worker holds a `ConfirmOnly` handle, so it has no way to sign
    //    or submit even if a future change tried to.
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    if matches!(network, Ok(ExecutionNetwork::Testnet)) {
        match std::env::var("MOBILECLOUD_STELLAR_DB").ok().map(std::path::PathBuf::from) {
            Some(path) => match (StellarStore::open(&path), HorizonClient::testnet_from_env()) {
                (Ok(store), Ok(client)) => {
                    let mut worker = Reconciler::new(Box::new(client), store);
                    if let Ok(raw) = std::env::var("MOBILECLOUD_STELLAR_RECONCILE_MAX_ATTEMPTS") {
                        if let Ok(attempts) = raw.trim().parse::<u32>() {
                            worker = worker.with_max_attempts(attempts);
                        }
                    }
                    tokio::spawn(async move {
                        worker.run(shutdown_rx).await;
                    });
                }
                (Err(error), _) => {
                    tracing::error!(%error, "the Stellar execution database could not be opened; no reconciliation will run")
                }
                (_, Err(error)) => {
                    tracing::error!(%error, "the Stellar Horizon client was refused; no reconciliation will run")
                }
            },
            None => tracing::warn!(
                "MOBILECLOUD_STELLAR_DB is not set; a submission whose outcome is unknown cannot be reconciled after a restart"
            ),
        }
    }
    let shutdown_tx = shutdown_tx;
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = shutdown_tx.send(true);
        }
    });

    tracing::info!("daemon idle — connect live Geyser/CLOB feeds to enter the execution loop");
    // The daemon stays up. The supervisor and the reconciliation worker are
    // long-running tasks, and the process must not exit while they run.
    tokio::signal::ctrl_c().await.ok();
    tracing::info!("shutting down");
    Ok(())
}

/// Paper-mode walk-through of the ANT/USDC worked example (trading spec §1.1).
#[cfg(feature = "solana")]
fn demo_arbitrage_paper_mode() {
    use std::sync::Arc;

    let payer = Arc::new(solana_sdk::signature::Keypair::new()); // PAPER key
    let engine = ArbitrageEngine::new(payer, 0.012, 0.001); // 12 bps min net

    let clob = PoolQuote {
        venue_name: "Backpack CLOB".into(),
        ant_bid_price: 88_400_000,
        ant_ask_price: 88_400_000,
        available_liquidity_ant: 50_000,
    };
    let amm = PoolQuote {
        venue_name: "Raydium CPMM".into(),
        ant_bid_price: 89_500_000,
        ant_ask_price: 89_600_000,
        available_liquidity_ant: 25_000,
    };

    if let Some(opp) = engine.evaluate_arbitrage(&clob, &amm, 2_000) {
        let decision = evaluate_trade(
            (opp.trade_size_ant as u64 * clob.ant_ask_price as u64) / 1_000_000,
            50_000 * 1_000_000, // $50k paper equity (roadmap Phase 3)
            0,
            10_000 * 1_000_000,
            8,
            true, // Jito bundle = atomic
        );
        match decision {
            RiskDecision::Permit => {
                tracing::info!(
                    "arbitrage permitted: buy {} → sell {}, net {} micro-USDC (spread {} / fees {})",
                    opp.buy_venue,
                    opp.sell_venue,
                    opp.net_profit_micro_usdc,
                    opp.gross_spread_per_share,
                    opp.estimated_fees_micro_usdc
                );
                // Paper mode: bundle is logged, not submitted.
            }
            RiskDecision::Reject { violations } => {
                tracing::error!("arbitrage rejected: {violations:?}");
            }
        }
    }
}
