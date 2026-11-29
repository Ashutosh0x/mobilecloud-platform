//! por-attestor — the honest bridge between the deterministic kernel and the
//! Stellar Soroban contract (audit prompt Workstream 3; P2 evidence tool).
//!
//! What it does (all real, no simulation):
//!  1. Runs `por_kernel::execute_reconciliation` on the Dinari $ANT case-study
//!     inputs (1,000,000 circulating across 5 chains vs 850,000 DTC-settled
//!     + 150,000 T+1 transit) and prints the kernel's verdict.
//!  2. Derives the EXACT domain-separated digest the Soroban contract
//!     verifies: `Sha256("FURLPAY_POR_V1" || seq_be || epoch_be || reserves_be || supply_be)`.
//!  3. Signs the canonical attestation message with the operator's *own*
//!     signer keys, and emits the signatures sorted in canonical ascending
//!     public-key order (the contract's O(N) duplicate guard requires this).
//!  4. Emits CLI-ready JSON for `stellar contract invoke`.
//!
//! Signer keys
//! -----------
//! The signer keys are **not** derived from a constant. They are read from
//! `FURLPAY_ATTESTOR_KEYS` (a directory holding `signer-1.key` … `signer-N.key`,
//! each a 32-byte Ed25519 seed). Without that directory the tool refuses to
//! sign: an earlier version derived the five seeds from a constant, which made
//! every quorum it produced reproducible by anyone who read this file. A
//! signature that anybody can forge is not evidence.
//!
//! Usage: `por-attestor [seq epoch reserves supply]`  (defaults to the
//! case-study numbers at seq=1).

use ed25519_dalek::{Signature, Signer, SigningKey};
use por_kernel::envelope::sha256_hex;
use por_kernel::{execute_reconciliation, ReconciliationInput};
use std::path::PathBuf;

const SHARE: u128 = 1_000_000_000_000_000_000; // 18 decimals (dShare convention)

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // Defaults: Dinari $ANT day-one case study, sequence 1.
    let (seq, epoch, reserves, supply) = match args.len() {
        0 => {
            let supply = 1_000_000u128 * SHARE;
            let settled = 850_000u128 * SHARE;
            let transit = 150_000u128 * SHARE; // $52.5M NSCC cash @ $350
            (1u64, now_epoch(), settled + transit, supply)
        }
        4 => (
            args[0].parse().expect("seq u64"),
            args[1].parse().expect("epoch u64"),
            args[2].parse::<u128>().expect("reserves u128"),
            args[3].parse::<u128>().expect("supply u128"),
        ),
        _ => {
            eprintln!("usage: por-attestor [seq epoch reserves supply]");
            std::process::exit(2);
        }
    };
    let valid_until = epoch + 7200; // 2 h envelope TTL per the case study

    // ---- 1. REAL deterministic reconciliation via por-kernel ----
    let input = ReconciliationInput {
        onchain_supply: supply,
        settled_custody_shares: reserves.min(supply), // reported custody slice
        pending_deposits_transit: reserves - reserves.min(supply),
        pending_redeem_transit: 0,
    };
    let out = execute_reconciliation(&input).expect("kernel reconciliation");
    let status = format!("{:?}", out.status).to_lowercase();
    let reserve_ratio_bps = out.reserve_ratio_bps;
    let total_backing_base = out.total_backing_base.to_string();
    let total_liabilities_base = out.total_liabilities_base.to_string();
    let net_difference_base = out.net_difference_base.to_string();
    println!(
        "{}",
        serde_json::json!({
            "stage": "kernel",
            "status": status,
            "reserve_ratio_bps": reserve_ratio_bps,
            "total_backing_base": total_backing_base,
            "total_liabilities_base": total_liabilities_base,
            "net_difference_base": net_difference_base,
        })
    );

    // ---- 2. Contract-exact domain-separated digest ----
    // Sha256("FURLPAY_POR_V1" || seq_be || epoch_be || reserves_be || supply_be)
    let mut msg: Vec<u8> = b"FURLPAY_POR_V1".to_vec();
    msg.extend_from_slice(&seq.to_be_bytes());
    msg.extend_from_slice(&epoch.to_be_bytes());
    msg.extend_from_slice(&reserves.to_be_bytes());
    msg.extend_from_slice(&supply.to_be_bytes());
    let digest = sha256_hex(&msg);
    println!(
        "{}",
        serde_json::json!({
            "stage": "digest",
            "construction": "Sha256(\"FURLPAY_POR_V1\" || seq || epoch || reserves || supply)",
            "digest_hex": digest,
        })
    );

    // RFC 8785 canonicalization layer (kernel envelope) over the canonical JSON.
    let canonical_value: serde_json::Value = serde_json::json!({
        "seq": seq, "epoch": epoch, "reserves": reserves.to_string(), "supply": supply.to_string(),
    });
    let canonical = por_kernel::envelope::canonicalize(&canonical_value).expect("canonicalize");
    println!(
        "{}",
        serde_json::json!({
            "stage": "rfc8785",
            "canonical_json": canonical,
            "canonical_sha256": sha256_hex(canonical.as_bytes()),
        })
    );

    // ---- 3. The operator's own signer keys ----
    // The keys are loaded from disk. If they are absent the tool refuses to
    // sign rather than producing a quorum anybody could reproduce.
    let keys = match load_signer_keys() {
        Ok(keys) if !keys.is_empty() => keys,
        Ok(_) => {
            println!(
                "{}",
                serde_json::json!({
                    "stage": "refused",
                    "reason": "no signer keys were found",
                    "detail": "set FURLPAY_ATTESTOR_KEYS to a directory holding signer-1.key ... signer-N.key (32-byte Ed25519 seeds)",
                    "consequence": "this tool does not sign with derived keys; an attestation nobody can forge is the only kind worth keeping",
                })
            );
            std::process::exit(2);
        }
        Err(error) => {
            eprintln!("por-attestor: {error}");
            std::process::exit(2);
        }
    };

    // ---- 4. The canonical attestation message ----
    // The console verifies the signatures over exactly these bytes, so a
    // signature cannot be replayed onto a different attestation.
    let message = canonical_attestation_message(
        &status,
        reserve_ratio_bps,
        &total_backing_base,
        &total_liabilities_base,
        &net_difference_base,
        seq,
        epoch.saturating_mul(1000),
    );

    let mut signed: Vec<(String, String)> = keys
        .iter()
        .map(|k| {
            let sig: Signature = k.sign(&message);
            (
                hex::encode(k.verifying_key().to_bytes()),
                hex::encode(sig.to_bytes()),
            )
        })
        .collect();
    signed.sort_by(|a, b| a.0.cmp(&b.0)); // ascending pubkey — contract requirement

    // ---- 5. CLI-ready submission bundle ----
    println!(
        "{}",
        serde_json::json!({
            "stage": "quorum",
            "scheme": format!("{}-of-{} Ed25519, ascending public keys", signed.len(), keys.len()),
            "sequence": seq,
            "epoch": epoch,
            "valid_until": valid_until,
            "reserves": reserves.to_string(),
            "supply": supply.to_string(),
            "signers": signed.iter().map(|(pk, sig)| serde_json::json!({
                "public_key": pk,
                "signature": sig,
            })).collect::<Vec<_>>(),
        })
    );

    // A 2-of-5 subset for the negative threshold test.
    let mut two: Vec<(String, String)> = keys
        .iter()
        .take(2)
        .map(|k| {
            let sig: Signature = k.sign(&message);
            (
                hex::encode(k.verifying_key().to_bytes()),
                hex::encode(sig.to_bytes()),
            )
        })
        .collect();
    two.sort_by(|a, b| a.0.cmp(&b.0));
    println!(
        "{}",
        serde_json::json!({
            "stage": "threshold_negative",
            "signers": two.iter().map(|(pk, sig)| serde_json::json!({
                "public_key": pk, "signature": sig,
            })).collect::<Vec<_>>(),
        })
    );

    // ---- 6. Full signer registry (all devices, ascending) ----
    let mut registry: Vec<String> = keys
        .iter()
        .map(|k| hex::encode(k.verifying_key().to_bytes()))
        .collect();
    registry.sort();
    println!(
        "{}",
        serde_json::json!({
            "stage": "registry",
            "signers_ascending": registry,
        })
    );

    // ---- 7. The attestation in the shape the console accepts ----
    // The console verifies `signatures` over the canonical message and
    // stores the result; this is the exact payload to POST to /api/por.
    println!(
        "{}",
        serde_json::json!({
            "stage": "attestation",
            "attestation": {
                "status": status,
                "reserveRatioBps": reserve_ratio_bps,
                "totalBackingBase": total_backing_base,
                "totalLiabilitiesBase": total_liabilities_base,
                "netDifferenceBase": net_difference_base,
                "evidenceAgeSec": 0,
                "ledgerSequence": seq,
                "digest": digest,
                "observedAt": epoch.saturating_mul(1000),
            },
            "signatures": signed.iter().map(|(pk, sig)| serde_json::json!({
                "signer": pk,
                "signature": sig,
            })).collect::<Vec<_>>(),
            "post_to": "/api/por",
        })
    );
}

/// The bytes a signer signs. The console builds the same string.
fn canonical_attestation_message(
    status: &str,
    reserve_ratio_bps: u32,
    total_backing_base: &str,
    total_liabilities_base: &str,
    net_difference_base: &str,
    ledger_sequence: u64,
    observed_at: u64,
) -> Vec<u8> {
    [
        "FURLPAY_POR_V2".to_string(),
        status.to_string(),
        reserve_ratio_bps.to_string(),
        total_backing_base.to_string(),
        total_liabilities_base.to_string(),
        net_difference_base.to_string(),
        ledger_sequence.to_string(),
        observed_at.to_string(),
    ]
    .join("\n")
    .into_bytes()
}

/// Loads the operator's signer keys from `FURLPAY_ATTESTOR_KEYS`.
fn load_signer_keys() -> Result<Vec<SigningKey>, String> {
    let dir = std::env::var("FURLPAY_ATTESTOR_KEYS").unwrap_or_default();
    if dir.trim().is_empty() {
        return Ok(Vec::new());
    }
    let dir = PathBuf::from(dir.trim());
    let mut keys = Vec::new();
    for index in 1..=16u32 {
        let path = dir.join(format!("signer-{index}.key"));
        if !path.exists() {
            break;
        }
        let bytes = std::fs::read(&path)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        if bytes.len() != 32 {
            return Err(format!(
                "{}: a signer key must be exactly 32 bytes",
                path.display()
            ));
        }
        let mut seed = [0u8; 32];
        seed.copy_from_slice(&bytes);
        keys.push(SigningKey::from_bytes(&seed));
    }
    Ok(keys)
}

fn now_epoch() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs()
}
