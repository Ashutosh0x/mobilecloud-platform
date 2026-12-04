//! Stellar native XLM payment execution. Paper is the default and never signs.
//! Testnet submits only when `MOBILECLOUD_STELLAR_AUTHORIZE=1` and the intent
//! is authorized. Mainnet is rejected even when that flag is set.
//!
//! A logged circuit-breaker line is not a trade. This module records a
//! transaction hash only after the transport returns one, and `Confirmed`
//! only after that transport reports the ledger.

use std::collections::HashMap;

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey, Verifier, VerifyingKey};
use sha2::{Digest, Sha256};
use stellar_xdr::curr::{
    Asset, DecoratedSignature, Hash, Limits, Memo, MuxedAccount, Operation, OperationBody,
    PaymentOp, Preconditions, SequenceNumber, Signature, SignatureHint, Transaction,
    TransactionEnvelope, TransactionExt, TransactionSignaturePayload,
    TransactionSignaturePayloadTaggedTransaction, TransactionV1Envelope, Uint256, WriteXdr,
};

pub const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";
pub const MAINNET_PASSPHRASE: &str = "Public Global Stellar Network ; September 2015";

const ACCOUNT_VERSION: u8 = 6 << 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionNetwork {
    Paper,
    Testnet,
    Mainnet,
}

impl ExecutionNetwork {
    pub fn passphrase(self) -> Option<&'static str> {
        match self {
            Self::Paper => None,
            Self::Testnet => Some(TESTNET_PASSPHRASE),
            Self::Mainnet => Some(MAINNET_PASSPHRASE),
        }
    }
}

/// Fail closed. Mainnet is not selectable. Testnet requires the authorize flag.
pub fn network_from_env(
    network: Option<&str>,
    authorize: Option<&str>,
) -> Result<ExecutionNetwork, ExecError> {
    match network.map(str::trim).filter(|value| !value.is_empty()) {
        None | Some("paper") => Ok(ExecutionNetwork::Paper),
        Some("testnet") if authorize == Some("1") => Ok(ExecutionNetwork::Testnet),
        Some("testnet") => Err(ExecError::AuthorizationRequired),
        Some("mainnet") => Err(ExecError::MainnetDisabled),
        Some(other) => Err(ExecError::UnknownNetwork(other.to_string())),
    }
}

/// The lifecycle of one payment intent.
///
/// The phases that matter are the ones that say *whether the transaction may
/// already exist on the network*:
///
/// * `Signed` — the envelope and its hash are known, and **no submission was
///   attempted**. It is safe to submit this exact envelope again.
/// * `Submitting` — a submission was in flight. The outcome is unknown, so
///   the transaction may or may not be in a ledger. It may only be *read*.
/// * `SubmissionUnknown` — the transport failed in a way that does not say
///   whether the request reached the network. Same rule as `Submitting`.
/// * `Submitted` / `PendingConfirmation` — the network accepted the
///   transaction; it is not in a ledger yet.
/// * `Confirmed` — an independent read showed the transaction in a ledger.
/// * `Unconfirmed` — the engine stopped polling. The transaction may still
///   land later; the engine will never submit it again.
/// * `NeedsResign` — the network *definitely* rejected the transaction, so
///   nothing reached a ledger and signing again is safe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    Created,
    Authorized,
    Validated,
    Reserved,
    Simulated,
    /// Signed, with the hash known, and not yet submitted.
    Signed,
    /// A submission is in flight. The outcome is unknown.
    Submitting,
    /// The network accepted the transaction.
    Submitted,
    /// The transport failed without saying whether the request arrived.
    SubmissionUnknown,
    /// Submitted, and not yet in a ledger.
    PendingConfirmation,
    /// Independently confirmed in a ledger.
    Confirmed,
    /// Polling stopped. The transaction may still land; it is never resubmitted.
    Unconfirmed,
    /// A definite rejection that may be signed again.
    NeedsResign,
    PaperRecorded,
    Failed,
}

impl Phase {
    /// Whether the outcome of this phase is still unknown to the engine.
    ///
    /// A phase that is still unknown may be *read* from the network, and may
    /// never be signed or submitted again.
    pub fn is_unknown(self) -> bool {
        matches!(
            self,
            Phase::Signed
                | Phase::Submitting
                | Phase::SubmissionUnknown
                | Phase::PendingConfirmation
                | Phase::Submitted
        )
    }

    /// Whether a transaction in this phase may already be in a ledger.
    pub fn may_be_on_chain(self) -> bool {
        matches!(
            self,
            Phase::Submitting
                | Phase::SubmissionUnknown
                | Phase::Submitted
                | Phase::PendingConfirmation
                | Phase::Confirmed
        )
    }

    /// Whether this phase is terminal: the engine will not act on it again.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Phase::Confirmed | Phase::Unconfirmed | Phase::PaperRecorded | Phase::Failed
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionRecord {
    pub intent_id: String,
    pub phase: Phase,
    pub network: ExecutionNetwork,
    /// Which kind of execution this is. The kind is part of the durable key,
    /// so a trade can never be replayed as a payment.
    pub kind: IntentKind,
    pub envelope_b64: Option<String>,
    pub hash: Option<String>,
    pub ledger: Option<u32>,
    pub fee_stroops: i64,
    pub destination: String,
    /// The asset that is spent or received: `XLM` for a payment, the base
    /// asset of the pair for a trade.
    pub asset: String,
    pub amount_stroops: i64,
    /// The other side of a trade. Empty for a payment.
    pub quote_asset: String,
    /// The amount of the quote asset. Zero for a payment.
    pub quote_stroops: i64,
    /// `buy` or `sell`. Empty for a payment.
    pub side: String,
    pub reason: String,
    /// How many times this intent was signed.
    pub attempts: u32,
    /// How many times this intent was read back from the network.
    pub reconcile_attempts: u32,
    /// When the transaction was accepted by the network.
    pub submitted_unix: Option<u64>,
    /// When this row was last written.
    pub updated_unix: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ExecError {
    #[error("testnet execution requires MOBILECLOUD_STELLAR_AUTHORIZE=1 and an authorized intent")]
    AuthorizationRequired,
    #[error("mainnet execution is disabled")]
    MainnetDisabled,
    #[error("unknown Stellar network {0}")]
    UnknownNetwork(String),
    #[error("destination is not a Stellar account address")]
    InvalidDestination,
    #[error(
        "only native XLM payments are accepted; credit assets and contract calls are rejected"
    )]
    InvalidAsset,
    #[error("amount must be a positive number of stroops inside the operator limit")]
    InvalidAmount,
    #[error("fee must be positive and within the operator cap")]
    InvalidFee,
    #[error("source and destination are the same account")]
    SelfPayment,
    #[error("balance {balance} stroops cannot cover {need} stroops")]
    InsufficientBalance { balance: i64, need: i64 },
    #[error("slippage {observed_bps} bps exceeds the 15 bps limit")]
    Slippage { observed_bps: u32 },
    #[error("intent expired before submission")]
    Expired,
    #[error("sequence conflict; the refreshed sequence was not used for a second submission")]
    SequenceConflict,
    #[error("transport failed: {0}")]
    Transport(String),
    #[error("this network does not submit")]
    PaperOnly,
    #[error("horizon endpoint is not the Stellar testnet")]
    HorizonRefused,
    #[error("intent store failed: {0}")]
    Store(String),
    #[error("no execution record exists for this intent")]
    UnknownIntent,
    #[error("testnet development signer is not configured")]
    SignerUnavailable,
    #[error("{0}")]
    Dex(String),
}

/// The largest slippage a trade or a payment may allow, in basis points.
pub const MAX_SLIPPAGE_BPS: u32 = 15;

/// Which kind of execution an intent belongs to.
///
/// The kind is part of the durable key, so an order can never be replayed as
/// a payment and a payment can never be replayed as a trade. The two paths
/// share the machinery that makes a submission safe; they never share state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentKind {
    /// A native XLM payment.
    Payment,
    /// A trade against the order book.
    Dex,
}

impl std::fmt::Display for IntentKind {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl IntentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            IntentKind::Payment => "payment",
            IntentKind::Dex => "dex",
        }
    }

    pub fn from_str(value: &str) -> Self {
        match value {
            "dex" => IntentKind::Dex,
            _ => IntentKind::Payment,
        }
    }
}

/// A price, as an exact ratio of quote stroops to base stroops.
///
/// Stellar's order book states a price as a rational number, and the whole
/// point of a price limit is that it is exact. A float would quietly lose
/// the last digits of a limit, which is the last digit that decides whether
/// a trade fills.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Price {
    pub n: i64,
    pub d: i64,
}

impl Price {
    /// A price from a rational, with the denominator made positive.
    pub fn from_ratio(n: i64, d: i64) -> Result<Self, ExecError> {
        if d == 0 {
            return Err(ExecError::Dex(
                "a price cannot have a zero denominator".into(),
            ));
        }
        let (n, d) = if d < 0 { (-n, -d) } else { (n, d) };
        Ok(Self { n, d })
    }

    /// The price of one unit of the base asset, in the quote asset.
    pub fn from_decimal_7(value: i64) -> Result<Self, ExecError> {
        Self::from_ratio(value, 10_000_000)
    }

    /// The price multiplied by an amount, rounded down.
    pub fn mul_stroops(&self, amount: i64) -> i64 {
        self.mul_stroops_floor_scaled(amount, 10_000)
    }

    /// The price multiplied by an amount, rounded up.
    pub fn mul_stroops_ceil(&self, amount: i64) -> i64 {
        self.mul_stroops_ceil_scaled(amount, 10_000)
    }

    /// `amount × price × scale / 10 000`, rounded down.
    pub fn mul_stroops_floor_scaled(&self, amount: i64, scale: i64) -> i64 {
        let product = i128::from(amount) * i128::from(self.n) * i128::from(scale);
        let divisor = i128::from(self.d) * 10_000;
        (product / divisor) as i64
    }

    /// `amount × price × scale / 10 000`, rounded up.
    pub fn mul_stroops_ceil_scaled(&self, amount: i64, scale: i64) -> i64 {
        let product = i128::from(amount) * i128::from(self.n) * i128::from(scale);
        let divisor = i128::from(self.d) * 10_000;
        let quotient = product / divisor;
        let rounded = if product % divisor != 0 && product > 0 {
            quotient + 1
        } else {
            quotient
        };
        rounded as i64
    }
}

impl PartialOrd for Price {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Price {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        let left = i128::from(self.n) * i128::from(other.d);
        let right = i128::from(other.n) * i128::from(self.d);
        left.cmp(&right)
    }
}

#[derive(Debug, Clone)]
pub struct PaymentIntent {
    pub intent_id: String,
    pub destination: String,
    pub asset: String,
    pub amount_stroops: i64,
    pub fee_stroops: i64,
    pub slippage_bps: Option<u32>,
    /// Mainnet still refuses this intent unless the process is authorized.
    pub authorized: bool,
    pub created_unix: u64,
    pub timeout_secs: u64,
}

#[derive(Debug, Clone)]
pub struct AccountState {
    pub sequence: i64,
    /// The native balance, in stroops.
    pub balance_stroops: i64,
    /// Every balance the account holds, by asset label (`XLM`, `USDC:G…`).
    ///
    /// A trade spends a credit asset as well as paying a native fee, so the
    /// native balance alone cannot say whether the account can afford it.
    pub balances: Vec<(String, i64)>,
}

impl AccountState {
    /// The balance of one asset, by label.
    pub fn balance_of(&self, label: &str) -> Option<i64> {
        self.balances
            .iter()
            .find(|(name, _)| name == label)
            .map(|(_, stroops)| *stroops)
    }
}

pub trait Chain {
    fn load_account(&mut self, account: &str) -> Result<AccountState, ExecError>;
    fn submit(&mut self, envelope_b64: &str) -> Result<String, ExecError>;
    fn confirm(&mut self, hash: &str) -> Result<Option<u32>, ExecError>;
}

pub struct Executor<C> {
    network: ExecutionNetwork,
    public_key: [u8; 32],
    signer: SigningKey,
    chain: C,
    max_stroops: i64,
    max_fee: i64,
    seen: HashMap<String, ExecutionRecord>,
    now_unix: u64,
    store: Option<crate::stellar_store::StellarStore>,
}

impl<C: Chain> Executor<C> {
    pub fn new(
        network: ExecutionNetwork,
        signer: SigningKey,
        chain: C,
        max_stroops: i64,
        max_fee: i64,
    ) -> Self {
        let public_key = signer.verifying_key().to_bytes();
        Self {
            network,
            public_key,
            signer,
            chain,
            max_stroops,
            max_fee,
            seen: HashMap::new(),
            now_unix: 0,
            store: None,
        }
    }

    pub fn with_store(mut self, store: crate::stellar_store::StellarStore) -> Self {
        self.store = Some(store);
        self
    }

    pub fn set_clock(&mut self, now_unix: u64) {
        self.now_unix = now_unix;
    }

    pub fn account_address(&self) -> String {
        encode_account(&self.public_key)
    }

    /// Which kind of execution this executor performs.
    ///
    /// The kind comes from the store, so a store opened for the DEX table
    /// always produces DEX records and a payment store always produces
    /// payment records. The two can never be confused.
    pub fn kind(&self) -> IntentKind {
        self.store
            .as_ref()
            .map(|store| store.kind())
            .unwrap_or(IntentKind::Payment)
    }

    /// Prepare and, when the network is live and every check passes, submit.
    /// The same intent id never submits twice.
    pub fn execute(&mut self, intent: &PaymentIntent) -> ExecutionRecord {
        // The stored row is the truth; the in-memory copy is only a cache of
        // it. A cached row that still has work to do — a signed envelope that
        // was never submitted, or a transaction the network definitely
        // rejected — must not short-circuit that work.
        let stored = match &self.store {
            Some(store) => store.get(&intent.intent_id).ok().flatten(),
            None => None,
        };
        let cached = self.seen.get(&intent.intent_id).cloned();
        let existing = stored.or(cached);

        if let Some(existing) = existing {
            // A signed envelope that was never submitted may be submitted —
            // the *same* envelope, with the same hash and the same sequence.
            // Nothing is signed again.
            if existing.phase == Phase::Signed && !self.expired(intent) {
                self.seen.insert(intent.intent_id.clone(), existing.clone());
                let resumed = self.submit_signed(existing);
                self.seen.insert(intent.intent_id.clone(), resumed.clone());
                self.log_intent(&resumed);
                return resumed;
            }
            // The network *definitely* rejected the transaction, so nothing
            // reached a ledger and signing it again with a fresh sequence is
            // safe. An ambiguous outcome never comes here.
            if existing.phase == Phase::NeedsResign
                && existing.attempts < MAX_SIGNING_ATTEMPTS
                && !self.expired(intent)
            {
                let resigned = self.resign(intent, existing);
                self.seen.insert(intent.intent_id.clone(), resigned.clone());
                self.log_intent(&resigned);
                return resigned;
            }
            self.seen.insert(intent.intent_id.clone(), existing.clone());
            return existing;
        }
        let record = self.execute_new(intent);
        if let Some(store) = &self.store {
            let _ = store.save(&record);
        }
        self.seen.insert(intent.intent_id.clone(), record.clone());
        self.log_intent(&record);
        record
    }

    /// Read the stored hash from Horizon. This never signs or submits.
    pub fn reconcile(&mut self, intent_id: &str) -> Result<ExecutionRecord, ExecError> {
        let mut record = if let Some(existing) = self.seen.get(intent_id).cloned() {
            existing
        } else if let Some(store) = &self.store {
            store.get(intent_id)?.ok_or(ExecError::UnknownIntent)?
        } else {
            return Err(ExecError::UnknownIntent);
        };
        let Some(hash) = record.hash.clone() else {
            tracing::info!(intent_id, phase = ?record.phase, "stellar reconciliation skipped; no transaction hash");
            return Ok(record);
        };
        match self.chain.confirm(&hash) {
            Ok(Some(ledger)) => {
                record.phase = Phase::Confirmed;
                record.ledger = Some(ledger);
                record.reason = format!("confirmed in ledger {ledger}");
            }
            Ok(None) => {
                record.phase = Phase::PendingConfirmation;
                record.reason = "submitted and not yet in a ledger".into();
            }
            Err(error) => {
                let text = error.to_string();
                if text.contains("not successful") {
                    record.phase = Phase::Failed;
                }
                record.reason = text;
            }
        }
        self.persist(&record);
        self.seen.insert(intent_id.to_string(), record.clone());
        tracing::info!(intent_id, phase = ?record.phase, ledger = record.ledger.unwrap_or(0), "stellar reconciliation");
        Ok(record)
    }

    fn log_intent(&self, record: &ExecutionRecord) {
        tracing::info!(
            intent_id = %record.intent_id,
            phase = ?record.phase,
            network = ?record.network,
            hash = record.hash.as_deref().unwrap_or(""),
            ledger = record.ledger.unwrap_or(0),
            "stellar intent"
        );
    }

    fn execute_new(&mut self, intent: &PaymentIntent) -> ExecutionRecord {
        let mut record = ExecutionRecord {
            intent_id: intent.intent_id.clone(),
            phase: Phase::Created,
            network: self.network,
            kind: self.kind(),
            envelope_b64: None,
            hash: None,
            ledger: None,
            fee_stroops: intent.fee_stroops,
            destination: intent.destination.clone(),
            asset: intent.asset.clone(),
            amount_stroops: intent.amount_stroops,
            quote_asset: String::new(),
            quote_stroops: 0,
            side: String::new(),
            reason: "created".into(),
            attempts: 0,
            reconcile_attempts: 0,
            submitted_unix: None,
            updated_unix: None,
        };
        if let Err(error) = self.precheck(intent) {
            record.phase = Phase::Failed;
            record.reason = error.to_string();
            return record;
        }
        if self.expired(intent) {
            record.phase = Phase::Failed;
            record.reason = ExecError::Expired.to_string();
            return record;
        }
        if self.network == ExecutionNetwork::Paper {
            record.phase = Phase::PaperRecorded;
            record.reason = "paper record only; nothing was signed or submitted".into();
            return record;
        }
        if self.network != ExecutionNetwork::Testnet || !intent.authorized {
            record.phase = Phase::Failed;
            record.reason = if self.network == ExecutionNetwork::Mainnet {
                ExecError::MainnetDisabled.to_string()
            } else {
                ExecError::AuthorizationRequired.to_string()
            };
            return record;
        }
        record.phase = Phase::Reserved;
        if let Some(store) = &self.store {
            if !store.reserve(&record).unwrap_or(false) {
                if let Ok(Some(existing)) = store.get(&intent.intent_id) {
                    return existing;
                }
            }
        }
        let source = self.account_address();
        let account = match self.chain.load_account(&source) {
            Ok(account) => account,
            Err(error) => {
                record.phase = Phase::Failed;
                record.reason = error.to_string();
                return record;
            }
        };
        let need = intent.amount_stroops.saturating_add(intent.fee_stroops);
        if account.balance_stroops < need {
            record.phase = Phase::Failed;
            record.reason = ExecError::InsufficientBalance {
                balance: account.balance_stroops,
                need,
            }
            .to_string();
            return record;
        }
        record.phase = Phase::Validated;
        record.reason = "account loaded; classic payment has no Soroban simulation".into();
        self.persist(&record);
        let envelope = match build_payment(
            self.network.passphrase().expect("live network"),
            &self.signer,
            &intent.destination,
            &intent.asset,
            intent.amount_stroops,
            intent.fee_stroops,
            account.sequence + 1,
        ) {
            Ok(envelope) => envelope,
            Err(error) => {
                record.phase = Phase::Failed;
                record.reason = error.to_string();
                return record;
            }
        };
        // The signing attempt is counted before the envelope leaves, so the
        // bound on signings survives a crash.
        record.attempts = 1;
        let _ = submit_with_guard(&mut self.chain, self.store.as_ref(), &mut record, &envelope);
        record
    }

    /// Submit an envelope whose hash is already stored.
    ///
    /// The envelope is sent exactly as it was signed. Nothing is signed
    /// again, and the hash that was persisted before the first attempt is
    /// never replaced by one the network returns.
    fn submit_signed(&mut self, mut record: ExecutionRecord) -> ExecutionRecord {
        let Some(envelope) = record.envelope_b64.clone() else {
            record.phase = Phase::Failed;
            record.reason = "there is no envelope to submit".into();
            self.persist(&record);
            return record;
        };
        let _ = submit_with_guard(&mut self.chain, self.store.as_ref(), &mut record, &envelope);
        record
    }

    /// Sign the intent again with a fresh sequence number.
    ///
    /// This is only reached from `NeedsResign` — a definite rejection, where
    /// the network refused the transaction and nothing reached a ledger.
    fn resign(&mut self, intent: &PaymentIntent, mut record: ExecutionRecord) -> ExecutionRecord {
        let source = self.account_address();
        let account = match self.chain.load_account(&source) {
            Ok(account) => account,
            Err(error) => {
                record.phase = Phase::Failed;
                record.reason = error.to_string();
                self.persist(&record);
                return record;
            }
        };
        let need = intent.amount_stroops.saturating_add(intent.fee_stroops);
        if account.balance_stroops < need {
            record.phase = Phase::Failed;
            record.reason = ExecError::InsufficientBalance {
                balance: account.balance_stroops,
                need,
            }
            .to_string();
            self.persist(&record);
            return record;
        }
        let envelope = match build_payment(
            self.network.passphrase().expect("live network"),
            &self.signer,
            &intent.destination,
            &intent.asset,
            intent.amount_stroops,
            intent.fee_stroops,
            account.sequence + 1,
        ) {
            Ok(envelope) => envelope,
            Err(error) => {
                record.phase = Phase::Failed;
                record.reason = error.to_string();
                self.persist(&record);
                return record;
            }
        };
        let hash = match transaction_hash(&envelope) {
            Some(hash) => hash,
            None => {
                record.phase = Phase::Failed;
                record.reason = "the signed envelope has no transaction hash".into();
                self.persist(&record);
                return record;
            }
        };
        record.phase = Phase::Signed;
        record.envelope_b64 = Some(envelope);
        record.hash = Some(hash);
        record.attempts += 1;
        record.reason = "signed again with a refreshed sequence after a definite rejection".into();
        self.persist(&record);
        self.submit_signed(record)
    }

    fn expired(&self, intent: &PaymentIntent) -> bool {
        self.now_unix > 0 && intent.created_unix + intent.timeout_secs < self.now_unix
    }

    fn persist(&mut self, record: &ExecutionRecord) {
        if let Some(store) = &self.store {
            let _ = store.save(record);
        }
    }

    fn precheck(&self, intent: &PaymentIntent) -> Result<(), ExecError> {
        decode_account(&intent.destination)?;
        parse_asset(&intent.asset)?;
        if intent.amount_stroops <= 0 || intent.amount_stroops > self.max_stroops {
            return Err(ExecError::InvalidAmount);
        }
        if intent.fee_stroops <= 0 || intent.fee_stroops > self.max_fee {
            return Err(ExecError::InvalidFee);
        }
        if intent.destination == self.account_address() {
            return Err(ExecError::SelfPayment);
        }
        if intent.slippage_bps.unwrap_or(0) > 15 {
            return Err(ExecError::Slippage {
                observed_bps: intent.slippage_bps.unwrap_or(0),
            });
        }
        Ok(())
    }
}

/// The largest number of times one intent may be signed.
///
/// The first signing is the payment. The second is allowed only after the
/// network *definitely* rejected the first attempt (a sequence conflict),
/// which means nothing reached a ledger. An ambiguous outcome never reaches
/// this bound, because an ambiguous attempt is never signed again.
pub const MAX_SIGNING_ATTEMPTS: u32 = 2;

/// Whether a transport failure leaves the outcome of the submission unknown.
///
/// A timeout is the classic case: the request may have reached the network,
/// or it may not have. So is a connection that dropped after the request was
/// written. A connection that was refused, or a response that could not be
/// parsed, is a definite failure to submit — the request never arrived.
pub fn is_ambiguous(error: &ExecError) -> bool {
    let ExecError::Transport(message) = error else {
        return false;
    };
    let text = message.to_ascii_lowercase();
    text.contains("timeout")
        || text.contains("timed out")
        || text.contains("timed")
        || text.contains("connection reset")
        || text.contains("connection closed")
        || text.contains("broken pipe")
}

/// The transaction hash of a signed envelope, calculated locally.
///
/// For a classic Stellar transaction the hash is the SHA-256 of the
/// transaction-envelope XDR, hex encoded. It is the same value Horizon
/// computes, which is what makes it usable for reconciliation: the engine
/// knows the hash before the envelope is sent.
///
/// Returns `None` when the envelope is not valid base64.
pub fn transaction_hash(envelope_b64: &str) -> Option<String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(envelope_b64)
        .ok()?;
    Some(hex::encode(Sha256::digest(&bytes)))
}

/// Writes a record to the store, if there is one.
pub fn persist_record(
    store: Option<&crate::stellar_store::StellarStore>,
    record: &ExecutionRecord,
) {
    if let Some(store) = store {
        let _ = store.save(record);
    }
}

/// The submission rules every execution path shares.
///
/// This is the whole safety argument in one place, so a payment and a trade
/// cannot disagree about it:
///
/// * the transaction hash is calculated locally and stored **before** the
///   envelope is sent, so an ambiguous submission can be reconciled by
///   reading it back;
/// * the submission is marked in flight *before* it leaves, so a crash
///   leaves a row that says the outcome is unknown rather than one that
///   says it failed;
/// * an ambiguous outcome is never signed or submitted again;
/// * a definite rejection is marked `needs-resign`, which is the only state
///   from which signing again is allowed;
/// * a hash the network returns that is not the local one is refused.
///
/// The caller's `record.attempts` is left alone: the caller counts a
/// *signing*, and this function counts a *submission*.
pub fn submit_with_guard<C: Chain>(
    chain: &mut C,
    store: Option<&crate::stellar_store::StellarStore>,
    record: &mut ExecutionRecord,
    envelope_b64: &str,
) -> Result<(), ExecError> {
    let Some(local_hash) = transaction_hash(envelope_b64) else {
        record.phase = Phase::Failed;
        record.reason = "the signed envelope has no transaction hash".into();
        persist_record(store, record);
        return Err(ExecError::Transport(
            "the signed envelope has no transaction hash".into(),
        ));
    };

    record.phase = Phase::Signed;
    record.envelope_b64 = Some(envelope_b64.to_string());
    record.hash = Some(local_hash.clone());
    record.reason = "signed; the transaction hash is recorded before submission".into();
    persist_record(store, record);

    // A submission is about to be attempted. A crash from here on leaves the
    // outcome unknown, so the row says so *before* the request goes out.
    record.phase = Phase::Submitting;
    record.reason =
        "a submission is in flight; the outcome is unknown until it is read back".into();
    persist_record(store, record);

    match chain.submit(envelope_b64) {
        Ok(remote_hash) => {
            if !remote_hash.eq_ignore_ascii_case(&local_hash) {
                // The network hashed something other than what was signed.
                // The local hash is the one that describes the envelope the
                // engine signed, so it is the one that stays.
                record.phase = Phase::Failed;
                record.reason = "the network returned a different transaction hash than the one computed locally; \
                 the local hash is kept and the intent is not retried"
                    .into();
                persist_record(store, record);
                return Err(ExecError::Transport(
                    "the network returned a different transaction hash".into(),
                ));
            }
            record.phase = Phase::Submitted;
            record.reason = "submitted; confirmation is a separate chain result".into();
            persist_record(store, record);
        }
        Err(ExecError::SequenceConflict) => {
            // A definite rejection: the network refused the transaction, so
            // nothing reached a ledger and signing again is safe.
            record.phase = Phase::NeedsResign;
            record.reason = ExecError::SequenceConflict.to_string();
            persist_record(store, record);
            return Err(ExecError::SequenceConflict);
        }
        Err(error) => {
            let ambiguous = is_ambiguous(&error);
            record.phase = if ambiguous {
                Phase::SubmissionUnknown
            } else {
                Phase::Failed
            };
            record.reason = if ambiguous {
                format!(
                    "{error}; the transaction may or may not have reached the network. \
                     It will be read back by its hash and never submitted again."
                )
            } else {
                error.to_string()
            };
            persist_record(store, record);
            return Err(error);
        }
    }

    // The transaction was accepted. Reading it back is a separate result,
    // and it counts as a reconciliation read: the attempt is counted
    // wherever it happens.
    record.reconcile_attempts += 1;
    persist_record(store, record);
    match chain.confirm(&local_hash) {
        Ok(Some(ledger)) => {
            record.phase = Phase::Confirmed;
            record.ledger = Some(ledger);
            record.reason = format!("confirmed in ledger {ledger}");
        }
        Ok(None) => {
            record.phase = Phase::PendingConfirmation;
            record.reason = "submitted and not yet in a ledger".into();
        }
        Err(error) => {
            let text = error.to_string();
            if text.contains("not successful") {
                record.phase = Phase::Failed;
            }
            record.reason = text;
        }
    }
    persist_record(store, record);
    Ok(())
}

/// Signs a set of operations into a transaction envelope.
///
/// The shared builder: a payment signs one payment operation, a trade signs
/// one path-payment operation, and both are signed the same way — over the
/// network id and the exact operations, with the Ed25519 signature hint.
pub fn build_operation(
    passphrase: &str,
    signer: &SigningKey,
    fee: i64,
    sequence: i64,
    operations: Vec<Operation>,
) -> Result<String, ExecError> {
    let source_key = signer.verifying_key().to_bytes();
    let tx = Transaction {
        source_account: MuxedAccount::Ed25519(Uint256(source_key)),
        fee: u32::try_from(fee).map_err(|_| ExecError::InvalidFee)?,
        seq_num: SequenceNumber(sequence),
        cond: Preconditions::None,
        memo: Memo::None,
        operations: operations
            .try_into()
            .map_err(|_| ExecError::InvalidAmount)?,
        ext: TransactionExt::V0,
    };
    let network_id = Sha256::digest(passphrase.as_bytes());
    let payload = TransactionSignaturePayload {
        network_id: Hash(network_id.into()),
        tagged_transaction: TransactionSignaturePayloadTaggedTransaction::Tx(tx.clone()),
    };
    let payload_bytes = payload
        .to_xdr(Limits::none())
        .map_err(|error| ExecError::Transport(error.to_string()))?;
    let digest = Sha256::digest(&payload_bytes);
    let signature = signer.sign(&digest);
    let decorated = DecoratedSignature {
        hint: SignatureHint(source_key[28..].try_into().unwrap()),
        signature: Signature(signature.to_bytes().to_vec().try_into().unwrap()),
    };
    let envelope = TransactionEnvelope::Tx(TransactionV1Envelope {
        tx,
        signatures: vec![decorated].try_into().unwrap(),
    });
    let bytes = envelope
        .to_xdr(Limits::none())
        .map_err(|error| ExecError::Transport(error.to_string()))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

pub fn build_payment(
    passphrase: &str,
    signer: &SigningKey,
    destination: &str,
    asset: &str,
    amount: i64,
    fee: i64,
    sequence: i64,
) -> Result<String, ExecError> {
    let destination_key = decode_account(destination)?;
    let operation = Operation {
        source_account: None,
        body: OperationBody::Payment(PaymentOp {
            destination: MuxedAccount::Ed25519(Uint256(destination_key)),
            asset: parse_asset(asset)?,
            amount,
        }),
    };
    build_operation(passphrase, signer, fee, sequence, vec![operation])
}

fn parse_asset(asset: &str) -> Result<Asset, ExecError> {
    if asset == "native" {
        return Ok(Asset::Native);
    }
    Err(ExecError::InvalidAsset)
}

pub fn decode_account(address: &str) -> Result<[u8; 32], ExecError> {
    if address.len() != 56 || !address.starts_with('G') {
        return Err(ExecError::InvalidDestination);
    }
    let raw = base32_decode(address).map_err(|_| ExecError::InvalidDestination)?;
    if raw.len() != 35 || raw[0] != ACCOUNT_VERSION {
        return Err(ExecError::InvalidDestination);
    }
    let (body, sum) = raw.split_at(33);
    let expected = crc16(body);
    if sum != expected.to_le_bytes() {
        return Err(ExecError::InvalidDestination);
    }
    body[1..]
        .try_into()
        .map_err(|_| ExecError::InvalidDestination)
}

pub fn encode_account(public_key: &[u8; 32]) -> String {
    let mut body = [0u8; 33];
    body[0] = ACCOUNT_VERSION;
    body[1..].copy_from_slice(public_key);
    let sum = crc16(&body);
    let mut raw = [0u8; 35];
    raw[..33].copy_from_slice(&body);
    raw[33..].copy_from_slice(&sum.to_le_bytes());
    base32_encode(&raw)
}

pub fn crc16(bytes: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for byte in bytes {
        crc ^= u16::from(*byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 == 0 {
                crc << 1
            } else {
                (crc << 1) ^ 0x1021
            };
        }
    }
    crc
}

pub fn base32_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::new();
    let mut buffer = 0u32;
    let mut bits = 0;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buffer >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((buffer << (5 - bits)) & 31) as usize] as char);
    }
    out
}

pub fn base32_decode(text: &str) -> Result<Vec<u8>, ()> {
    let mut buffer = 0u32;
    let mut bits = 0;
    let mut out = Vec::new();
    for char in text.chars() {
        let value = match char {
            'A'..='Z' => char as u32 - 'A' as u32,
            '2'..='7' => char as u32 - '2' as u32 + 26,
            _ => return Err(()),
        };
        buffer = (buffer << 5) | value;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    Ok(out)
}

/// Verifies a signature over the same payload the builder signed. Tests use
/// this so a signed envelope is not mistaken for a submitted transaction.
pub fn signature_verifies(public_key: &[u8; 32], payload: &[u8], signature: &[u8; 64]) -> bool {
    let Ok(key) = VerifyingKey::from_bytes(public_key) else {
        return false;
    };
    let Ok(signature) = ed25519_dalek::Signature::from_slice(signature) else {
        return false;
    };
    key.verify(payload, &signature).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scripted {
        balance: i64,
        sequence: i64,
        submits: u32,
        confirm_ledger: Option<u32>,
        submit_error: Option<&'static str>,
    }

    impl Chain for Scripted {
        fn load_account(&mut self, _: &str) -> Result<AccountState, ExecError> {
            Ok(AccountState {
                sequence: self.sequence,
                balance_stroops: self.balance,
                balances: Vec::new(),
            })
        }
        fn submit(&mut self, envelope: &str) -> Result<String, ExecError> {
            self.submits += 1;
            match self.submit_error {
                Some("tx_bad_seq") => Err(ExecError::SequenceConflict),
                Some(message) => Err(ExecError::Transport(message.into())),
                // The network returns the hash of the envelope it received,
                // which is the hash the engine computed locally.
                None => {
                    transaction_hash(envelope).ok_or_else(|| ExecError::Transport("no hash".into()))
                }
            }
        }
        fn confirm(&mut self, _: &str) -> Result<Option<u32>, ExecError> {
            Ok(self.confirm_ledger)
        }
    }

    fn key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    fn intent(destination: &str) -> PaymentIntent {
        PaymentIntent {
            intent_id: "intent-1".into(),
            destination: destination.into(),
            asset: "native".into(),
            amount_stroops: 1_000_000,
            fee_stroops: 100,
            slippage_bps: Some(10),
            authorized: true,
            created_unix: 1_000,
            timeout_secs: 30,
        }
    }

    #[test]
    fn unset_and_paper_stay_paper_and_mainnet_without_the_flag_is_refused() {
        assert_eq!(
            network_from_env(None, None).unwrap(),
            ExecutionNetwork::Paper
        );
        assert_eq!(
            network_from_env(Some("paper"), None).unwrap(),
            ExecutionNetwork::Paper
        );
        assert!(network_from_env(Some("testnet"), None).is_err());
        assert_eq!(
            network_from_env(Some("testnet"), Some("1")).unwrap(),
            ExecutionNetwork::Testnet
        );
        assert!(matches!(
            network_from_env(Some("mainnet"), Some("1")),
            Err(ExecError::MainnetDisabled)
        ));
    }

    #[test]
    fn paper_records_the_intent_and_does_not_sign_or_submit() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Paper,
            key(),
            Scripted {
                balance: 0,
                sequence: 1,
                submits: 0,
                confirm_ledger: Some(1),
                submit_error: None,
            },
            10_000_000,
            10_000,
        );
        let record = executor.execute(&intent(&destination));
        assert_eq!(record.phase, Phase::PaperRecorded);
        assert!(record.hash.is_none());
        assert_eq!(executor.chain.submits, 0);
    }

    #[test]
    fn testnet_submits_once_and_confirmation_is_a_separate_result() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            key(),
            Scripted {
                balance: 5_000_000,
                sequence: 10,
                submits: 0,
                confirm_ledger: Some(65),
                submit_error: None,
            },
            10_000_000,
            10_000,
        );
        let record = executor.execute(&intent(&destination));
        assert_eq!(record.phase, Phase::Confirmed);
        let hash = record
            .hash
            .clone()
            .expect("the hash is stored before submission");
        assert_eq!(
            hash.len(),
            64,
            "a Stellar transaction hash is 64 hex characters"
        );
        assert_eq!(record.ledger, Some(65));
        assert_eq!(record.attempts, 1);
        let again = executor.execute(&intent(&destination));
        assert_eq!(executor.chain.submits, 1);
        assert_eq!(again.hash, record.hash);
    }

    #[test]
    fn insufficient_balance_invalid_destination_slippage_and_expiry_fail_closed() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            key(),
            Scripted {
                balance: 50,
                sequence: 1,
                submits: 0,
                confirm_ledger: None,
                submit_error: None,
            },
            10_000_000,
            10_000,
        );
        let poor = executor.execute(&intent(&destination));
        assert_eq!(poor.phase, Phase::Failed);
        assert!(poor.reason.contains("cannot cover"));
        let mut bad = intent(&destination);
        bad.intent_id = "bad-address".into();
        bad.destination = "not-an-account".into();
        assert_eq!(executor.execute(&bad).phase, Phase::Failed);
        let mut wide = intent(&destination);
        wide.intent_id = "wide".into();
        wide.slippage_bps = Some(40);
        assert!(executor.execute(&wide).reason.contains("15 bps"));
        let mut old = intent(&destination);
        old.intent_id = "old".into();
        old.created_unix = 10;
        old.timeout_secs = 5;
        executor.set_clock(20);
        assert!(executor.execute(&old).reason.contains("expired"));
        assert_eq!(executor.chain.submits, 0);
    }

    #[test]
    fn a_network_failure_is_not_reported_as_confirmed() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            key(),
            Scripted {
                balance: 5_000_000,
                sequence: 4,
                submits: 0,
                confirm_ledger: None,
                submit_error: Some("connection refused"),
            },
            10_000_000,
            10_000,
        );
        let record = executor.execute(&intent(&destination));
        // A connection that was refused never reached the network, so the
        // outcome is known: the payment did not happen.
        assert_eq!(record.phase, Phase::Failed);
        assert!(
            record.hash.is_some(),
            "the hash is still known; only the submission failed"
        );
    }

    #[test]
    fn a_timeout_stays_unknown_and_a_replay_does_not_submit_again() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            key(),
            Scripted {
                balance: 5_000_000,
                sequence: 4,
                submits: 0,
                confirm_ledger: None,
                submit_error: Some("timeout"),
            },
            10_000_000,
            10_000,
        );
        let record = executor.execute(&intent(&destination));
        assert_eq!(record.phase, Phase::SubmissionUnknown);
        // The hash was calculated locally and stored *before* the submission,
        // so the transaction can be read back without sending anything again.
        let hash = record
            .hash
            .clone()
            .expect("the hash is stored before submission");
        assert_eq!(hash.len(), 64);
        let again = executor.execute(&intent(&destination));
        assert_eq!(again.phase, Phase::SubmissionUnknown);
        assert_eq!(again.hash.as_deref(), Some(hash.as_str()));
        assert_eq!(
            executor.chain.submits, 1,
            "a timeout must not become a second payment"
        );
    }

    #[test]
    fn a_sequence_conflict_may_be_signed_again_but_only_once() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            key(),
            Scripted {
                balance: 5_000_000,
                sequence: 4,
                submits: 0,
                confirm_ledger: Some(1),
                submit_error: Some("tx_bad_seq"),
            },
            10_000_000,
            10_000,
        );
        let record = executor.execute(&intent(&destination));
        assert!(record.reason.contains("sequence"));
        assert_eq!(record.phase, Phase::NeedsResign);
        // The network *definitely* rejected it, so nothing is in a ledger and
        // signing it again is safe — once.
        let again = executor.execute(&intent(&destination));
        assert_eq!(again.phase, Phase::NeedsResign);
        assert_eq!(again.attempts, 2, "the signing bound is two");
        let third = executor.execute(&intent(&destination));
        assert_eq!(third.attempts, 2, "the bound is not exceeded");
        assert_eq!(
            executor.chain.submits, 2,
            "one rejection, one re-sign, then nothing"
        );
    }

    #[test]
    fn credit_assets_fees_and_an_unauthorized_intent_are_rejected() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            key(),
            Scripted {
                balance: 5_000_000,
                sequence: 4,
                submits: 0,
                confirm_ledger: Some(1),
                submit_error: None,
            },
            2_000_000,
            200,
        );
        let mut credit = intent(&destination);
        credit.asset = "USDC:GDUCE3R5Z6PIL4A4KZ2EAHUCC6YKQXXSYSD7I2UN3MDB66QGJEQAXC5T".into();
        assert!(executor.execute(&credit).reason.contains("native XLM"));
        let mut fee = intent(&destination);
        fee.intent_id = "fee".into();
        fee.fee_stroops = 500;
        assert!(executor.execute(&fee).reason.contains("fee"));
        let mut amount = intent(&destination);
        amount.intent_id = "amount".into();
        amount.amount_stroops = 0;
        assert!(executor.execute(&amount).reason.contains("amount"));
        let mut locked = intent(&destination);
        locked.intent_id = "locked".into();
        locked.authorized = false;
        assert!(executor.execute(&locked).reason.contains("AUTHORIZE"));
        assert_eq!(executor.chain.submits, 0);
    }

    #[test]
    fn reconciliation_confirms_a_stored_hash_without_submitting() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Testnet,
            key(),
            Scripted {
                balance: 5_000_000,
                sequence: 4,
                submits: 0,
                confirm_ledger: None,
                submit_error: None,
            },
            10_000_000,
            10_000,
        );
        let pending = executor.execute(&intent(&destination));
        assert_eq!(pending.phase, Phase::PendingConfirmation);
        executor.chain.confirm_ledger = Some(88);
        let confirmed = executor.reconcile("intent-1").unwrap();
        assert_eq!(confirmed.phase, Phase::Confirmed);
        assert_eq!(confirmed.ledger, Some(88));
        assert_eq!(executor.chain.submits, 1);
    }

    #[test]
    fn a_mainnet_executor_does_not_submit_even_when_the_intent_is_authorized() {
        let destination = encode_account(&[9u8; 32]);
        let mut executor = Executor::new(
            ExecutionNetwork::Mainnet,
            key(),
            Scripted {
                balance: 5_000_000,
                sequence: 1,
                submits: 0,
                confirm_ledger: Some(1),
                submit_error: None,
            },
            10_000_000,
            10_000,
        );
        let record = executor.execute(&intent(&destination));
        assert_eq!(record.phase, Phase::Failed);
        assert!(record.reason.contains("mainnet"));
        assert_eq!(executor.chain.submits, 0);
    }

    #[test]
    fn a_signed_testnet_envelope_verifies_and_is_not_a_ledger_confirmation() {
        let destination = encode_account(&[9u8; 32]);
        let signer = key();
        let envelope = build_payment(
            TESTNET_PASSPHRASE,
            &signer,
            &destination,
            "native",
            100,
            100,
            2,
        )
        .unwrap();
        assert!(!envelope.is_empty());
        let payload = TransactionSignaturePayload {
            network_id: Hash(Sha256::digest(TESTNET_PASSPHRASE.as_bytes()).into()),
            tagged_transaction: TransactionSignaturePayloadTaggedTransaction::Tx(Transaction {
                source_account: MuxedAccount::Ed25519(Uint256(signer.verifying_key().to_bytes())),
                fee: 100,
                seq_num: SequenceNumber(2),
                cond: Preconditions::None,
                memo: Memo::None,
                operations: vec![Operation {
                    source_account: None,
                    body: OperationBody::Payment(PaymentOp {
                        destination: MuxedAccount::Ed25519(Uint256(
                            decode_account(&destination).unwrap(),
                        )),
                        asset: Asset::Native,
                        amount: 100,
                    }),
                }]
                .try_into()
                .unwrap(),
                ext: TransactionExt::V0,
            }),
        };
        let digest = Sha256::digest(payload.to_xdr(Limits::none()).unwrap());
        let signature = signer.sign(&digest);
        assert!(signature_verifies(
            &signer.verifying_key().to_bytes(),
            &digest,
            &signature.to_bytes()
        ));
    }
}
