import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "./db.ts";

/**
 * Proof-of-reserve read model.
 *
 * The reconciliation mathematics is *not* implemented here. It lives in the
 * Rust `por-kernel` crate — the single source of financial truth — and is
 * executed by the attestor / mesh nodes. This module only stores the kernel's
 * output and serves it read-only.
 *
 * Storing the kernel's output is not the same as trusting it. An attestation
 * is a *claim* about a reserve ratio, and a claim that nobody checks is worth
 * nothing. So the console verifies the quorum itself: the attestor's signers
 * are listed in `MOBILECLOUD_POR_SIGNERS` (hex Ed25519 public keys) and every
 * signature must verify over the canonical attestation message before the
 * ratio is shown as verified.
 *
 * Two states, never blurred:
 *
 *   * `verified` — a quorum of registered signers signed this exact
 *     attestation. The console checked the signatures itself.
 *   * `unverified` — an attestation is stored, but this deployment has no
 *     signer registry, so nothing checked the signatures. The ratio is shown
 *     as an *attestation*, never as a proof.
 */

export const POR_STATUSES = ["healthy", "warning", "stale", "critical", "frozen", "zero_supply"] as const;
export type PorStatus = (typeof POR_STATUSES)[number];

export type AttestationInput = {
  status: PorStatus;
  reserveRatioBps: number;
  totalBackingBase: string;
  totalLiabilitiesBase: string;
  netDifferenceBase: string;
  evidenceAgeSec: number;
  ledgerSequence: number | null;
  digest: string | null;
  quorum: string | null;
  observedAt: number;
};

/** One signer's signature over the canonical attestation message. */
export type AttestationSignature = { signer: string; signature: string };

export type PorAttestation = AttestationInput & { id: string; recordedAt: number };

export type PorState = {
  verified: boolean;
  status: PorStatus | "unverified";
  reason: string;
  attestation: PorAttestation | null;
  checkedAt: number;
};

export const UNVERIFIED_REASON =
  "No proof-of-reserve attestation has been published for this account. Reserve figures shown anywhere else would be unverified.";

/** The marker the console writes when it has checked the quorum itself. */
export const VERIFIED_QUORUM_PREFIX = "verified:";
/** The marker the console writes when it could not check anything. */
export const UNVERIFIED_QUORUM_PREFIX = "unverified:";

/** u128 base-unit amounts arrive as decimal strings (they exceed JS integers). */
const BASE_UNITS = /^\d{1,39}$/;
const DIGEST = /^[a-fA-F0-9]{16,128}$/;
const RATIO_CEILING = 1_000_000; // 10,000 bps = 100%; cap absurd "backing" faults.
const SIGNER_KEY = /^[a-fA-F0-9]{64}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * The bytes a signer signs.
 *
 * Every field that carries meaning is bound, in a fixed order, with a domain
 * separator — so a signature over one attestation cannot be replayed onto
 * another.
 */
export function attestationMessage(value: {
  status: string;
  reserveRatioBps: number;
  totalBackingBase: string;
  totalLiabilitiesBase: string;
  netDifferenceBase: string;
  ledgerSequence: number | null;
  observedAt: number;
}): Buffer {
  const canonical = [
    "FURLPAY_POR_V2",
    value.status,
    String(value.reserveRatioBps),
    value.totalBackingBase,
    value.totalLiabilitiesBase,
    value.netDifferenceBase,
    value.ledgerSequence === null ? "null" : String(value.ledgerSequence),
    String(value.observedAt),
  ].join("\n");
  return Buffer.from(canonical, "utf8");
}

/**
 * The registered signers for this deployment.
 *
 * `MOBILECLOUD_POR_SIGNERS` is a comma-separated list of hex Ed25519 public
 * keys. `MOBILECLOUD_POR_QUORUM` is how many of them must sign; without it,
 * every registered signer must sign.
 */
export function parseSignerRegistry(env: NodeJS.ProcessEnv = process.env): { signers: string[]; threshold: number } {
  const signers = (env.MOBILECLOUD_POR_SIGNERS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => SIGNER_KEY.test(value));
  const unique = [...new Set(signers)];
  const configured = Number(env.MOBILECLOUD_POR_QUORUM ?? unique.length);
  const threshold = Number.isInteger(configured) && configured > 0 ? Math.min(configured, unique.length || 1) : unique.length;
  return { signers: unique, threshold };
}

function ed25519PublicKey(hex: string): ReturnType<typeof createPublicKey> {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, "hex")]),
    format: "der",
    type: "spki",
  });
}

/**
 * Verifies the quorum over an attestation.
 *
 * With no signer registry configured the result is `unverified` — not a
 * failure, but never a proof. With a registry, the signatures must be present,
 * from registered signers, distinct, and valid over the canonical message.
 */
export function verifyQuorum(
  value: AttestationInput,
  signatures: AttestationSignature[],
  registry: { signers: string[]; threshold: number },
): { verified: boolean; marker: string; reason: string } {
  if (!registry.signers.length) {
    return {
      verified: false,
      marker: `${UNVERIFIED_QUORUM_PREFIX}no-signer-registry`,
      reason: "This deployment has no signer registry, so the attestation's signatures were not checked. The figures below are an attestation, not a proof.",
    };
  }
  const message = attestationMessage(value);
  const accepted = new Set<string>();
  for (const entry of signatures) {
    const signer = entry.signer.trim().toLowerCase();
    if (!registry.signers.includes(signer) || accepted.has(signer)) continue;
    if (!SIGNER_KEY.test(signer) || !/^[a-fA-F0-9]+$/.test(entry.signature)) continue;
    try {
      if (verifySignature(null, message, ed25519PublicKey(signer), Buffer.from(entry.signature, "hex"))) {
        accepted.add(signer);
      }
    } catch {
      // A malformed key or signature is simply not an accepted signature.
    }
  }
  if (accepted.size < registry.threshold) {
    return {
      verified: false,
      marker: `${UNVERIFIED_QUORUM_PREFIX}${accepted.size}/${registry.threshold}`,
      reason: `Only ${accepted.size} of the required ${registry.threshold} registered signers produced a valid signature.`,
    };
  }
  return {
    verified: true,
    marker: `${VERIFIED_QUORUM_PREFIX}${accepted.size}/${registry.signers.length}`,
    reason: `${accepted.size} of ${registry.signers.length} registered signers signed this exact attestation; the console verified every signature.`,
  };
}

/** True when the stored quorum marker means "this console checked the signatures". */
export function isVerifiedQuorum(quorum: string | null): boolean {
  return typeof quorum === "string" && quorum.startsWith(VERIFIED_QUORUM_PREFIX);
}


function asInt(value: unknown, min: number, max: number): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

function asOptionalString(value: unknown, max: number): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string" || value.length > max) return { ok: false };
  return { ok: true, value };
}

/**
 * Reads the signature list an attestor submitted.
 *
 * The shape is checked here so a malformed list is a clear 400 rather than a
 * crash inside the verifier.
 */
export function readAttestationSignatures(
  input: unknown,
): { ok: true; value: AttestationSignature[] } | { ok: false; error: string } {
  if (input === undefined || input === null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: "signatures must be an array" };
  if (input.length > 64) return { ok: false, error: "too many signatures" };
  const signatures: AttestationSignature[] = [];
  for (const entry of input) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "each signature must be an object" };
    const signer = (entry as { signer?: unknown }).signer;
    const signature = (entry as { signature?: unknown }).signature;
    if (typeof signer !== "string" || !SIGNER_KEY.test(signer)) {
      return { ok: false, error: "each signature needs a hex Ed25519 public key as signer" };
    }
    if (typeof signature !== "string" || !/^[a-fA-F0-9]{128}$/.test(signature)) {
      return { ok: false, error: "each signature needs a 64-byte hex signature" };
    }
    signatures.push({ signer: signer.toLowerCase(), signature: signature.toLowerCase() });
  }
  return { ok: true, value: signatures };
}

export function validateAttestation(
  input: Record<string, unknown>,
): { ok: true; value: AttestationInput } | { ok: false; error: string } {
  const status = String(input.status ?? "");
  if (!(POR_STATUSES as readonly string[]).includes(status)) {
    return { ok: false, error: `status must be one of ${POR_STATUSES.join(", ")}` };
  }
  const reserveRatioBps = asInt(input.reserveRatioBps, 0, RATIO_CEILING);
  if (reserveRatioBps === null) return { ok: false, error: "reserveRatioBps must be an integer between 0 and 1000000" };

  const amounts: Record<string, string> = {};
  for (const field of ["totalBackingBase", "totalLiabilitiesBase", "netDifferenceBase"] as const) {
    const value = input[field];
    if (typeof value !== "string" || !BASE_UNITS.test(value)) {
      return { ok: false, error: `${field} must be a decimal string (u128 base units)` };
    }
    amounts[field] = value;
  }

  const evidenceAgeSec = asInt(input.evidenceAgeSec, 0, 10 * 365 * 86_400);
  if (evidenceAgeSec === null) return { ok: false, error: "evidenceAgeSec must be a non-negative integer" };

  const ledgerSequence = input.ledgerSequence == null ? null : asInt(input.ledgerSequence, 0, Number.MAX_SAFE_INTEGER);
  if (ledgerSequence === null && input.ledgerSequence != null) {
    return { ok: false, error: "ledgerSequence must be a non-negative integer" };
  }

  const digestResult = asOptionalString(input.digest, 128);
  if (!digestResult.ok) return { ok: false, error: "digest must be a hex string" };
  const digest = digestResult.value;
  if (digest !== null && !DIGEST.test(digest)) return { ok: false, error: "digest must be a hex string" };
  const quorumResult = asOptionalString(input.quorum, 120);
  if (!quorumResult.ok) return { ok: false, error: "quorum is too long" };
  const quorum = quorumResult.value;

  const observedAt = input.observedAt == null ? Date.now() : asInt(input.observedAt, 0, Number.MAX_SAFE_INTEGER);
  if (observedAt === null) return { ok: false, error: "observedAt must be a millisecond timestamp" };

  return {
    ok: true,
    value: {
      status: status as PorStatus,
      reserveRatioBps,
      totalBackingBase: amounts.totalBackingBase,
      totalLiabilitiesBase: amounts.totalLiabilitiesBase,
      netDifferenceBase: amounts.netDifferenceBase,
      evidenceAgeSec,
      ledgerSequence,
      digest,
      quorum,
      observedAt,
    },
  };
}

type Row = {
  id: string;
  status: string;
  reserve_ratio_bps: number;
  total_backing_base: string;
  total_liabilities_base: string;
  net_difference_base: string;
  evidence_age_sec: number;
  ledger_sequence: number | null;
  digest: string | null;
  quorum: string | null;
  observed_at: number;
  created_at: number;
};

function toAttestation(row: Row): PorAttestation {
  return {
    id: row.id,
    status: row.status as PorStatus,
    reserveRatioBps: Number(row.reserve_ratio_bps),
    totalBackingBase: row.total_backing_base,
    totalLiabilitiesBase: row.total_liabilities_base,
    netDifferenceBase: row.net_difference_base,
    evidenceAgeSec: Number(row.evidence_age_sec),
    ledgerSequence: row.ledger_sequence == null ? null : Number(row.ledger_sequence),
    digest: row.digest,
    quorum: row.quorum,
    observedAt: Number(row.observed_at),
    recordedAt: Number(row.created_at),
  };
}

export function insertAttestation(db: DatabaseSync, owner: string, value: AttestationInput): PorAttestation {
  const id = newId();
  const now = Date.now();
  db.prepare(
    `INSERT INTO por_attestations
       (id, owner_id, status, reserve_ratio_bps, total_backing_base, total_liabilities_base,
        net_difference_base, evidence_age_sec, ledger_sequence, digest, quorum, observed_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    owner,
    value.status,
    value.reserveRatioBps,
    value.totalBackingBase,
    value.totalLiabilitiesBase,
    value.netDifferenceBase,
    value.evidenceAgeSec,
    value.ledgerSequence,
    value.digest,
    value.quorum,
    value.observedAt,
    now,
  );
  return { ...value, id, recordedAt: now };
}

export function readAttestation(db: DatabaseSync, owner: string): PorAttestation | null {
  const row = db.prepare(
    "SELECT * FROM por_attestations WHERE owner_id = ? ORDER BY created_at DESC LIMIT 1",
  ).get(owner) as Row | undefined;
  return row ? toAttestation(row) : null;
}

export function porState(db: DatabaseSync, owner: string): PorState {
  const attestation = readAttestation(db, owner);
  if (!attestation) {
    return { verified: false, status: "unverified", reason: UNVERIFIED_REASON, attestation: null, checkedAt: Date.now() };
  }
  // The console only reports a reserve ratio as verified when it checked
  // the quorum itself. An attestation stored by a deployment with no signer
  // registry is still shown, but it is an attestation and never a proof.
  const verified = isVerifiedQuorum(attestation.quorum);
  return {
    verified,
    status: verified ? attestation.status : "unverified",
    reason: verified
      ? `Latest attestation recorded ${new Date(attestation.recordedAt).toISOString()}. The quorum was verified by this console.`
      : `Latest attestation recorded ${new Date(attestation.recordedAt).toISOString()}, but its signatures were not verified by this console, so the figures below are an attestation and not a proof.`,
    attestation,
    checkedAt: Date.now(),
  };
}
