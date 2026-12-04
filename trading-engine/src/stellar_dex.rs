//! Stellar DEX execution — trading against the order book.
//!
//! This is a **separate execution path** from the native payment in
//! [`crate::stellar_execution`]. The two share the machinery that makes a
//! payment safe — one signer, one intent id, one durable row, one
//! reconciliation pass — but they never share state: a DEX order lives in its
//! own table, so an order can never be replayed as a payment and a payment
//! can never be replayed as a trade.
//!
//! # What a Stellar trade actually is
//!
//! Stellar's DEX has no resting orders you can cancel and **no partial
//! fills**. An order book is not a queue the exchange keeps for you: it is
//! the set of *offers* other transactions have created. Taking liquidity
//! from it is a single atomic **path payment**:
//!
//! * [`PathPaymentStrictSendOp`] — send **at most** `send_amount` of the
//!   source asset, and the destination receives **at least** `dest_min` of
//!   the destination asset. This is how you *buy*.
//! * [`PathPaymentStrictReceiveOp`] — send **exactly** `send_amount` of the
//!   source asset, and the destination receives **at least** `dest_amount`
//!   of the destination asset. This is how you *sell*.
//!
//! So a trade here is a marketable limit order: it fills completely at the
//! current book, or it fails. There is no partial fill, and no resting order
//! that can be cancelled once it is submitted.
//!
//! # The limits
//!
//! The price limit is derived from the **worst level the order would consume**
//! and the operator's slippage cap. The transaction either fills inside that
//! limit or fails — it never fills worse.
//!
//! [PathPaymentStrictSendOp]: stellar_xdr::curr::PathPaymentStrictSendOp
//! [PathPaymentStrictReceiveOp]: stellar_xdr::curr::PathPaymentStrictReceiveOp

use std::collections::HashMap;

use stellar_xdr::curr::{
    AccountId, AlphaNum4, Asset, AssetCode4, MuxedAccount, Operation, OperationBody,
    PathPaymentStrictReceiveOp, PathPaymentStrictSendOp, PublicKey, Uint256,
};

use crate::stellar_execution::{
    decode_account, Chain, ExecError, ExecutionNetwork, ExecutionRecord, IntentKind, Phase, Price,
    MAX_SLIPPAGE_BPS,
};
use crate::stellar_store::StellarStore;

/// One side of a trading pair.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DexAsset {
    /// Native XLM.
    Native,
    /// A credit asset: a code and the issuing account.
    Credit { code: [u8; 4], issuer: [u8; 32] },
}

impl DexAsset {
    /// The XDR representation.
    pub fn to_xdr(&self) -> Asset {
        match self {
            DexAsset::Native => Asset::Native,
            DexAsset::Credit { code, issuer } => Asset::CreditAlphanum4(AlphaNum4 {
                asset_code: AssetCode4(*code),
                issuer: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(*issuer))),
            }),
        }
    }

    /// A human label, e.g. `XLM` or `USDC:G…`.
    pub fn label(&self) -> String {
        match self {
            DexAsset::Native => "XLM".to_string(),
            DexAsset::Credit { code, issuer } => format!(
                "{}:{}",
                String::from_utf8_lossy(code).trim_end(),
                crate::stellar_execution::encode_account(issuer)
            ),
        }
    }

    /// Parses an asset the way Horizon names one.
    pub fn from_horizon(asset_type: &str, code: &str, issuer: &str) -> Result<Self, ExecError> {
        match asset_type {
            "native" => Ok(DexAsset::Native),
            "credit_alphanum4" => {
                let bytes = code.as_bytes();
                if bytes.len() != 4 || !bytes.iter().all(|b| b.is_ascii_alphanumeric()) {
                    return Err(ExecError::Dex(
                        "the asset code is not four alphanumeric characters".into(),
                    ));
                }
                let issuer = decode_account(issuer).map_err(|_| {
                    ExecError::Dex("the asset issuer is not an account address".into())
                })?;
                Ok(DexAsset::Credit {
                    code: [bytes[0], bytes[1], bytes[2], bytes[3]],
                    issuer,
                })
            }
            other => Err(ExecError::Dex(format!("unsupported asset type '{other}'"))),
        }
    }
}

/// A trading pair: the base asset and the asset it is priced in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TradingPair {
    pub base: DexAsset,
    pub quote: DexAsset,
}

impl TradingPair {
    /// The path a path payment walks: source asset, then destination asset.
    pub fn path(&self, source: &DexAsset, destination: &DexAsset) -> Vec<DexAsset> {
        vec![source.clone(), destination.clone()]
    }
}

/// Which way the trade goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    /// Buy the base asset with the quote asset.
    Buy,
    /// Sell the base asset for the quote asset.
    Sell,
}

impl Side {
    pub fn label(self) -> &'static str {
        match self {
            Side::Buy => "buy",
            Side::Sell => "sell",
        }
    }
}

/// One offer in the order book.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    /// The price of one unit of the base asset, in the quote asset.
    pub price: Price,
    /// How much of the base asset this offer covers.
    pub amount_stroops: i64,
}

/// The result of taking liquidity from the book.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fill {
    /// The base amount the trade takes or delivers.
    pub base_stroops: i64,
    /// The quote amount the trade delivers or takes.
    pub quote_stroops: i64,
    /// The price of the worst level used — the price limit is derived from it.
    pub marginal_price: Price,
    /// How many levels were consumed.
    pub levels: usize,
}

impl Fill {
    /// The average price the trade achieved.
    pub fn average_price(&self) -> Option<Price> {
        Price::from_ratio(self.quote_stroops, self.base_stroops).ok()
    }
}

/// What one offer costs, in the quote asset.
fn level_cost(offer: &Offer, take: i64) -> i64 {
    // The price is a ratio of quote stroops to base stroops, so the cost of a
    // slice is `slice × price`. The rounding is up: the engine never plans a
    // trade at a price better than the book actually offers.
    offer.price.mul_stroops_ceil(take)
}

/// Takes `base_stroops` of the base asset from the book.
///
/// `offers` is the relevant side of the book — the **asks** for a buy, the
/// **bids** for a sell. The function sorts them itself, so a caller cannot
/// get the order wrong and plan a trade at the wrong price.
pub fn fill_from_book(offers: &[Offer], side: Side, base_stroops: i64) -> Result<Fill, ExecError> {
    if base_stroops <= 0 {
        return Err(ExecError::Dex("the trade size must be positive".into()));
    }
    let mut levels: Vec<&Offer> = offers
        .iter()
        .filter(|offer| offer.amount_stroops > 0)
        .collect();
    // A buy consumes the cheapest offers first; a sell the dearest first.
    match side {
        Side::Buy => levels.sort_by(|a, b| a.price.cmp(&b.price)),
        Side::Sell => levels.sort_by(|a, b| b.price.cmp(&a.price)),
    }
    if levels.is_empty() {
        return Err(ExecError::Dex("the order book has no offers".into()));
    }

    let mut remaining = base_stroops;
    let mut quote_stroops: i64 = 0;
    let mut marginal: Option<Price> = None;
    let mut used = 0usize;
    for offer in &levels {
        if remaining == 0 {
            break;
        }
        let take = remaining.min(offer.amount_stroops);
        quote_stroops = quote_stroops
            .checked_add(level_cost(offer, take))
            .ok_or_else(|| ExecError::Dex("the trade size overflows the arithmetic".into()))?;
        marginal = Some(offer.price.clone());
        remaining -= take;
        used += 1;
    }
    if remaining > 0 {
        return Err(ExecError::Dex(format!(
            "the book does not have enough liquidity: {remaining} stroops short"
        )));
    }
    let marginal = marginal.ok_or_else(|| ExecError::Dex("the trade used no levels".into()))?;
    Ok(Fill {
        base_stroops,
        quote_stroops,
        marginal_price: marginal,
        levels: used,
    })
}

/// The price limits a trade is allowed to fill at.
///
/// A **buy** may not pay more than `quote × (1 + slippage)`; a **sell** may not
/// receive less than `quote × (1 − slippage)`. Both are derived from the
/// marginal level, so the trade fills completely at the current book or
/// fails — it never fills worse.
pub fn price_limits(fill: &Fill, side: Side, slippage_bps: u32) -> Result<(i64, i64), ExecError> {
    if slippage_bps > MAX_SLIPPAGE_BPS {
        return Err(ExecError::Dex(format!(
            "the slippage cap is {slippage_bps} bps; the limit is {MAX_SLIPPAGE_BPS} bps"
        )));
    }
    let (numerator, denominator) = match side {
        // Buying: pay at most this much of the quote asset.
        Side::Buy => {
            let max = fill
                .marginal_price
                .mul_stroops_ceil_scaled(fill.base_stroops, 10_000 + i64::from(slippage_bps));
            (max, fill.base_stroops)
        }
        // Selling: receive at least this much of the quote asset.
        Side::Sell => {
            let min = fill
                .marginal_price
                .mul_stroops_floor_scaled(fill.base_stroops, 10_000 - i64::from(slippage_bps));
            (min, fill.base_stroops)
        }
    };
    Ok((numerator, denominator))
}

/// Builds the path-payment transaction for a planned fill.
///
/// The operation is chosen by the side: a buy is a strict send, a sell is a
/// strict receive. The price limit is the one [`price_limits`] derived.
pub fn build_path_payment(
    passphrase: &str,
    signer: &ed25519_dalek::SigningKey,
    destination: &str,
    pair: &TradingPair,
    side: Side,
    fill: &Fill,
    slippage_bps: u32,
    fee_stroops: i64,
    sequence: i64,
) -> Result<String, ExecError> {
    let (limit_quote, limit_base) = price_limits(fill, side, slippage_bps)?;
    let destination_key = decode_account(destination)?;
    let source_asset = match side {
        Side::Buy => pair.quote.clone(),
        Side::Sell => pair.base.clone(),
    };
    let dest_asset = match side {
        Side::Buy => pair.base.clone(),
        Side::Sell => pair.quote.clone(),
    };
    let path = pair.path(&source_asset, &dest_asset);

    let body = match side {
        Side::Buy => OperationBody::PathPaymentStrictSend(PathPaymentStrictSendOp {
            send_asset: source_asset.to_xdr(),
            send_amount: limit_quote,
            destination: MuxedAccount::Ed25519(Uint256(destination_key)),
            dest_asset: dest_asset.to_xdr(),
            dest_min: limit_base,
            path: path
                .iter()
                .map(DexAsset::to_xdr)
                .collect::<Vec<_>>()
                .try_into()
                .map_err(|_| ExecError::Dex("the asset path is too long".into()))?,
        }),
        Side::Sell => OperationBody::PathPaymentStrictReceive(PathPaymentStrictReceiveOp {
            send_asset: source_asset.to_xdr(),
            send_max: limit_base,
            destination: MuxedAccount::Ed25519(Uint256(destination_key)),
            dest_asset: dest_asset.to_xdr(),
            dest_amount: limit_quote,
            path: path
                .iter()
                .map(DexAsset::to_xdr)
                .collect::<Vec<_>>()
                .try_into()
                .map_err(|_| ExecError::Dex("the asset path is too long".into()))?,
        }),
    };

    crate::stellar_execution::build_operation(
        passphrase,
        signer,
        fee_stroops,
        sequence,
        vec![Operation {
            source_account: None,
            body,
        }],
    )
}

/// A planned trade, before it has seen the book.
#[derive(Debug, Clone)]
pub struct DexIntent {
    /// The idempotency key. It is scoped to the DEX store, so it can never
    /// collide with a payment intent.
    pub order_id: String,
    pub pair: TradingPair,
    pub side: Side,
    /// How much of the **base** asset the trade takes or delivers.
    pub base_stroops: i64,
    /// Where the quote asset is delivered.
    pub destination: String,
    /// The operator's slippage allowance, in basis points.
    pub slippage_bps: u32,
    /// The operator's own spend cap, in quote stroops. `None` means the cap is
    /// the one the slippage allowance implies.
    pub max_quote_stroops: Option<i64>,
    /// Whether the operator authorized this trade at all.
    pub authorized: bool,
    pub created_unix: u64,
    pub timeout_secs: u64,
    /// The network the trade may execute on.
    pub network: ExecutionNetwork,
    /// The offers the trade was planned against.
    ///
    /// The book is read by the caller and travels with the intent, so the
    /// price limit is computed from a book that was actually read and the
    /// record can say which one.
    pub offers: Vec<Offer>,
    /// When the book was read, in unix seconds.
    pub offers_read_unix: u64,
}

/// How old an order book may be before the trade is refused.
pub const MAX_BOOK_AGE_SECS: u64 = 60;

/// Validates a planned trade before it sees the book.
pub fn validate_intent(intent: &DexIntent) -> Result<(), ExecError> {
    decode_account(&intent.destination)
        .map_err(|_| ExecError::Dex("the destination is not a Stellar account address".into()))?;
    if intent.base_stroops <= 0 {
        return Err(ExecError::Dex("the trade size must be positive".into()));
    }
    if intent.slippage_bps > MAX_SLIPPAGE_BPS {
        return Err(ExecError::Dex(format!(
            "the slippage cap is {} bps; the limit is {MAX_SLIPPAGE_BPS} bps",
            intent.slippage_bps
        )));
    }
    if intent.pair.base == intent.pair.quote {
        return Err(ExecError::Dex(
            "a pair cannot be traded against itself".into(),
        ));
    }
    if intent.network == ExecutionNetwork::Mainnet {
        return Err(ExecError::MainnetDisabled);
    }
    Ok(())
}

/// Checks a planned fill against the operator's own limits.
///
/// Two things are checked: that the trade is not bigger than the operator's
/// spend cap, and that it earns more than it costs. A trade that cannot pay
/// for itself is refused before it reaches the book.
pub fn check_risk(intent: &DexIntent, fill: &Fill, fee_stroops: i64) -> Result<(), ExecError> {
    if let Some(cap) = intent.max_quote_stroops {
        if fill.quote_stroops > cap {
            return Err(ExecError::Dex(format!(
                "the trade would spend {} quote stroops; the cap is {cap}",
                fill.quote_stroops
            )));
        }
    }
    if fill.quote_stroops <= fee_stroops {
        return Err(ExecError::Dex(format!(
            "the trade would receive {} quote stroops and cost {fee_stroops} in fees",
            fill.quote_stroops
        )));
    }
    Ok(())
}

/// Executes a trade against the order book.
///
/// The executor shares the payment path's **safety rules** through
/// [`crate::stellar_execution::submit_with_guard`] — the transaction hash is
/// stored before the envelope is sent, an ambiguous outcome is read back
/// rather than sent again — and it shares nothing else. The order lives in
/// the DEX table, so it can never be replayed as a payment.
pub struct DexExecutor<C> {
    network: ExecutionNetwork,
    signer: ed25519_dalek::SigningKey,
    chain: C,
    max_base_stroops: i64,
    max_fee: i64,
    seen: HashMap<String, ExecutionRecord>,
    now_unix: u64,
    store: Option<StellarStore>,
}

impl<C: Chain> DexExecutor<C> {
    pub fn new(
        network: ExecutionNetwork,
        signer: ed25519_dalek::SigningKey,
        chain: C,
        max_base_stroops: i64,
        max_fee: i64,
    ) -> Self {
        Self {
            network,
            signer,
            chain,
            max_base_stroops,
            max_fee,
            seen: HashMap::new(),
            now_unix: 0,
            store: None,
        }
    }

    pub fn with_store(mut self, store: StellarStore) -> Self {
        self.store = Some(store);
        self
    }

    pub fn set_clock(&mut self, now_unix: u64) {
        self.now_unix = now_unix;
    }

    pub fn account_address(&self) -> String {
        crate::stellar_execution::encode_account(&self.signer.verifying_key().to_bytes())
    }

    /// Executes a trade. The same order id never executes twice.
    pub fn execute(&mut self, intent: &DexIntent) -> ExecutionRecord {
        if let Some(existing) = self.seen.get(&intent.order_id) {
            return existing.clone();
        }
        if let Some(store) = &self.store {
            if let Ok(Some(existing)) = store.get(&intent.order_id) {
                self.seen.insert(intent.order_id.clone(), existing.clone());
                // A signed envelope that was never submitted may be sent —
                // the *same* envelope, the same hash, the same sequence.
                if existing.phase == Phase::Signed && !self.expired(intent) {
                    let resumed = self.submit_signed(existing);
                    self.seen.insert(intent.order_id.clone(), resumed.clone());
                    return resumed;
                }
                return existing;
            }
        }

        let mut record = ExecutionRecord {
            intent_id: intent.order_id.clone(),
            phase: Phase::Created,
            network: self.network,
            kind: IntentKind::Dex,
            envelope_b64: None,
            hash: None,
            ledger: None,
            fee_stroops: intent.max_quote_stroops.unwrap_or(0).max(0),
            destination: intent.destination.clone(),
            asset: intent.pair.base.label(),
            amount_stroops: intent.base_stroops,
            quote_asset: intent.pair.quote.label(),
            quote_stroops: 0,
            side: intent.side.label().to_string(),
            reason: "created".into(),
            attempts: 0,
            reconcile_attempts: 0,
            submitted_unix: None,
            updated_unix: None,
        };

        if let Err(error) = validate_intent(intent) {
            record.phase = Phase::Failed;
            record.reason = error.to_string();
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }
        if intent.base_stroops > self.max_base_stroops {
            record.phase = Phase::Failed;
            record.reason = format!(
                "the trade of {} stroops is above the operator limit of {}",
                intent.base_stroops, self.max_base_stroops
            );
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }
        if self.expired(intent) {
            record.phase = Phase::Failed;
            record.reason = ExecError::Expired.to_string();
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }
        if self.now_unix > 0
            && intent.offers_read_unix > 0
            && self.now_unix - intent.offers_read_unix > MAX_BOOK_AGE_SECS
        {
            record.phase = Phase::Failed;
            record.reason = format!(
                "the order book is older than {MAX_BOOK_AGE_SECS} seconds; it is read again"
            );
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }
        if self.network == ExecutionNetwork::Paper {
            record.phase = Phase::PaperRecorded;
            record.reason = "paper record only; nothing was signed or submitted".into();
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }
        if self.network != ExecutionNetwork::Testnet || !intent.authorized {
            record.phase = Phase::Failed;
            record.reason = if self.network == ExecutionNetwork::Mainnet {
                ExecError::MainnetDisabled.to_string()
            } else {
                ExecError::AuthorizationRequired.to_string()
            };
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }

        record.phase = Phase::Reserved;
        if let Some(store) = &self.store {
            if !store.reserve(&record).unwrap_or(false) {
                if let Ok(Some(existing)) = store.get(&intent.order_id) {
                    self.seen.insert(intent.order_id.clone(), existing.clone());
                    return existing;
                }
            }
        }

        // The account: the sequence number the transaction will use, and the
        // balances it spends from.
        let source = self.account_address();
        let account = match self.chain.load_account(&source) {
            Ok(account) => account,
            Err(error) => {
                record.phase = Phase::Failed;
                record.reason = error.to_string();
                self.finish(&record);
                return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
            }
        };

        // The fill, and the limits it implies.
        let fill = match fill_from_book(&intent.offers, intent.side, intent.base_stroops) {
            Ok(fill) => fill,
            Err(error) => {
                record.phase = Phase::Failed;
                record.reason = error.to_string();
                self.finish(&record);
                return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
            }
        };
        if let Err(error) = check_risk(intent, &fill, self.max_fee) {
            record.phase = Phase::Failed;
            record.reason = error.to_string();
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }
        record.quote_stroops = fill.quote_stroops;
        record.phase = Phase::Validated;
        record.reason = format!(
            "planned against {} level(s) of the book at {} quote stroops",
            fill.levels, fill.quote_stroops
        );
        self.persist(&record);

        // The account must hold what the trade spends, plus the fee.
        let source_asset = match intent.side {
            Side::Buy => intent.pair.quote.label(),
            Side::Sell => intent.pair.base.label(),
        };
        let source_amount = match intent.side {
            Side::Buy => price_limits(&fill, intent.side, intent.slippage_bps)
                .map(|(max_quote, _)| max_quote)
                .unwrap_or(fill.quote_stroops),
            Side::Sell => intent.base_stroops,
        };
        let held = account.balance_of(&source_asset).unwrap_or(0);
        if held < source_amount {
            record.phase = Phase::Failed;
            record.reason = format!(
                "the account holds {held} stroops of {source_asset}; the trade needs {source_amount}"
            );
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }
        if account.balance_stroops < self.max_fee {
            record.phase = Phase::Failed;
            record.reason = format!(
                "the account holds {} stroops of XLM; the fee is {}",
                account.balance_stroops, self.max_fee
            );
            self.finish(&record);
            return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
        }

        let envelope = match build_path_payment(
            self.network.passphrase().expect("live network"),
            &self.signer,
            &intent.destination,
            &intent.pair,
            intent.side,
            &fill,
            intent.slippage_bps,
            self.max_fee,
            account.sequence + 1,
        ) {
            Ok(envelope) => envelope,
            Err(error) => {
                record.phase = Phase::Failed;
                record.reason = error.to_string();
                self.finish(&record);
                return self.seen.get(&intent.order_id).cloned().unwrap_or(record);
            }
        };
        record.attempts = 1;
        let _ = crate::stellar_execution::submit_with_guard(
            &mut self.chain,
            self.store.as_ref(),
            &mut record,
            &envelope,
        );
        self.finish(&record);
        self.seen.get(&intent.order_id).cloned().unwrap_or(record)
    }

    fn submit_signed(&mut self, mut record: ExecutionRecord) -> ExecutionRecord {
        let Some(envelope) = record.envelope_b64.clone() else {
            record.phase = Phase::Failed;
            record.reason = "there is no envelope to submit".into();
            self.persist(&record);
            return record;
        };
        let _ = crate::stellar_execution::submit_with_guard(
            &mut self.chain,
            self.store.as_ref(),
            &mut record,
            &envelope,
        );
        record
    }

    fn finish(&mut self, record: &ExecutionRecord) {
        self.persist(record);
        self.seen.insert(record.intent_id.clone(), record.clone());
    }

    fn persist(&self, record: &ExecutionRecord) {
        crate::stellar_execution::persist_record(self.store.as_ref(), record);
    }

    fn expired(&self, intent: &DexIntent) -> bool {
        self.now_unix > 0 && intent.created_unix + intent.timeout_secs < self.now_unix
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stellar_execution::{encode_account, Price};

    fn price(n: i64, d: i64) -> Price {
        Price::from_ratio(n, d).expect("price")
    }

    fn pair() -> TradingPair {
        TradingPair {
            base: DexAsset::Native,
            quote: DexAsset::Credit {
                code: *b"USDC",
                issuer: [4u8; 32],
            },
        }
    }

    #[test]
    fn a_buy_consumes_the_cheapest_offers_first() {
        let offers = vec![
            Offer {
                price: price(1_100_000, 1_000_000),
                amount_stroops: 1_000_000,
            },
            Offer {
                price: price(1_200_000, 1_000_000),
                amount_stroops: 1_000_000,
            },
            Offer {
                price: price(900_000, 1_000_000),
                amount_stroops: 500_000,
            },
        ];
        // 500 000 at 0.9, then 500 000 at 1.1 → 450 000 + 550 000 = 1 000 000.
        let fill = fill_from_book(&offers, Side::Buy, 1_000_000).expect("fill");
        assert_eq!(fill.quote_stroops, 1_000_000);
        assert_eq!(fill.levels, 2);
        assert_eq!(fill.marginal_price, price(1_100_000, 1_000_000));
    }

    #[test]
    fn a_sell_consumes_the_dearest_offers_first() {
        let offers = vec![
            Offer {
                price: price(1_100_000, 1_000_000),
                amount_stroops: 1_000_000,
            },
            Offer {
                price: price(1_200_000, 1_000_000),
                amount_stroops: 1_000_000,
            },
        ];
        let fill = fill_from_book(&offers, Side::Sell, 1_000_000).expect("fill");
        assert_eq!(fill.quote_stroops, 1_200_000);
        assert_eq!(fill.marginal_price, price(1_200_000, 1_000_000));
    }

    #[test]
    fn a_book_without_enough_liquidity_is_refused() {
        let offers = vec![Offer {
            price: price(1_000_000, 1_000_000),
            amount_stroops: 100,
        }];
        let error = fill_from_book(&offers, Side::Buy, 1_000).unwrap_err();
        assert!(error.to_string().contains("liquidity"));
    }

    #[test]
    fn a_buy_pays_at_most_the_marginal_price_plus_the_slippage() {
        let offers = vec![Offer {
            price: price(1_000_000, 1_000_000),
            amount_stroops: 1_000_000,
        }];
        let fill = fill_from_book(&offers, Side::Buy, 1_000_000).expect("fill");
        // 0 bps: pay exactly the book price.
        let (max_quote, min_base) = price_limits(&fill, Side::Buy, 0).expect("limits");
        assert_eq!(max_quote, 1_000_000);
        assert_eq!(min_base, 1_000_000);
        // 15 bps (MAX_SLIPPAGE_BPS = 0.15 %): pay at most 0.15 % more.
        let (max_quote, _) = price_limits(&fill, Side::Buy, 15).expect("limits");
        assert_eq!(max_quote, 1_001_500);
    }

    #[test]
    fn a_sell_receives_at_least_the_marginal_price_minus_the_slippage() {
        let offers = vec![Offer {
            price: price(1_000_000, 1_000_000),
            amount_stroops: 1_000_000,
        }];
        let fill = fill_from_book(&offers, Side::Sell, 1_000_000).expect("fill");
        let (min_quote, _) = price_limits(&fill, Side::Sell, 0).expect("limits");
        assert_eq!(min_quote, 1_000_000);
        let (min_quote, _) = price_limits(&fill, Side::Sell, 15).expect("limits");
        assert_eq!(min_quote, 998_500);
    }

    #[test]
    fn the_slippage_cap_is_enforced() {
        let offers = vec![Offer {
            price: price(1_000_000, 1_000_000),
            amount_stroops: 1_000_000,
        }];
        let fill = fill_from_book(&offers, Side::Buy, 1_000_000).expect("fill");
        assert!(price_limits(&fill, Side::Buy, 16).is_err());
    }

    #[test]
    fn a_trade_that_cannot_pay_for_itself_is_refused() {
        let intent = DexIntent {
            order_id: "d1".into(),
            pair: pair(),
            side: Side::Sell,
            base_stroops: 1_000_000,
            destination: encode_account(&[9u8; 32]),
            slippage_bps: 15,
            max_quote_stroops: None,
            authorized: true,
            created_unix: 1,
            timeout_secs: 60,
            network: ExecutionNetwork::Testnet,
            offers: Vec::new(),
            offers_read_unix: 0,
        };
        let offers = vec![Offer {
            price: price(1_000_000, 1_000_000),
            amount_stroops: 1_000_000,
        }];
        let fill = fill_from_book(&offers, Side::Sell, 1_000_000).expect("fill");
        // The fee is larger than the proceeds: refuse before the book is touched.
        assert!(check_risk(&intent, &fill, 2_000_000).is_err());
        assert!(check_risk(&intent, &fill, 100).is_ok());
    }

    #[test]
    fn a_trade_beyond_the_operators_cap_is_refused() {
        let intent = DexIntent {
            order_id: "d2".into(),
            pair: pair(),
            side: Side::Buy,
            base_stroops: 1_000_000,
            destination: encode_account(&[9u8; 32]),
            slippage_bps: 15,
            max_quote_stroops: Some(500_000),
            authorized: true,
            created_unix: 1,
            timeout_secs: 60,
            network: ExecutionNetwork::Testnet,
            offers: Vec::new(),
            offers_read_unix: 0,
        };
        let offers = vec![Offer {
            price: price(1_000_000, 1_000_000),
            amount_stroops: 1_000_000,
        }];
        let fill = fill_from_book(&offers, Side::Buy, 1_000_000).expect("fill");
        assert!(check_risk(&intent, &fill, 100).is_err());
    }

    #[test]
    fn mainnet_is_refused_and_the_pair_must_make_sense() {
        let mut intent = DexIntent {
            order_id: "d3".into(),
            pair: pair(),
            side: Side::Buy,
            base_stroops: 1_000_000,
            destination: encode_account(&[9u8; 32]),
            slippage_bps: 15,
            max_quote_stroops: None,
            authorized: true,
            created_unix: 1,
            timeout_secs: 60,
            network: ExecutionNetwork::Testnet,
            offers: Vec::new(),
            offers_read_unix: 0,
        };
        intent.network = ExecutionNetwork::Mainnet;
        assert!(matches!(
            validate_intent(&intent),
            Err(ExecError::MainnetDisabled)
        ));
        intent.network = ExecutionNetwork::Testnet;
        intent.pair = TradingPair {
            base: DexAsset::Native,
            quote: DexAsset::Native,
        };
        assert!(validate_intent(&intent).is_err());
        intent.pair = pair();
        intent.destination = "not-an-account".into();
        assert!(validate_intent(&intent).is_err());
        intent.destination = encode_account(&[9u8; 32]);
        assert!(validate_intent(&intent).is_ok());
    }

    #[test]
    fn a_trade_builds_a_signed_envelope_with_a_price_limit() {
        let key = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
        let offers = vec![Offer {
            price: price(1_000_000, 1_000_000),
            amount_stroops: 1_000_000,
        }];
        let fill = fill_from_book(&offers, Side::Buy, 1_000_000).expect("fill");
        let envelope = build_path_payment(
            crate::stellar_execution::TESTNET_PASSPHRASE,
            &key,
            &encode_account(&[9u8; 32]),
            &pair(),
            Side::Buy,
            &fill,
            15,
            100,
            5,
        )
        .expect("the transaction builds");
        let hash = crate::stellar_execution::transaction_hash(&envelope).expect("hash");
        assert_eq!(hash.len(), 64);
        assert!(!envelope.is_empty());
    }
}
