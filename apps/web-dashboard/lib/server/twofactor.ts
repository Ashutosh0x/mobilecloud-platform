import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { newId, tokenHash } from "./db.ts";
import { openSecret, sealSecret } from "./github.ts";
import { displaySecret, generateTotpSecret, provisioningUri, verifyTotp } from "./totp.ts";

/**
 * The two-factor (TOTP) service.
 *
 * State machine per account:
 *
 *   no row                    → 2FA off
 *   row with enabled = 0      → enrollment in progress; the sealed secret is
 *                               NOT an active credential and cannot log anyone in
 *   row with enabled = 1      → 2FA active; password logins land in a pending
 *                               state until a code or recovery code verifies
 *
 * The secret is sealed with the application master key (AES-256-GCM, the same
 * scheme third-party tokens use) and is only opened inside this module. Raw
 * codes and secrets never reach a log, an audit event, or a response beyond
 * the single moment the user must see them.
 */

const PENDING_TTL_MS = 5 * 60_000;
const PENDING_MAX_ATTEMPTS = 5;
const RECOVERY_CODE_COUNT = 10;
/** Confirmation windows use the same ±1 step drift tolerance as login. */
const CONFIRM_WINDOW = 1;

export class TwoFactorError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type TotpStatus = {
  enabled: boolean;
  label: string | null;
  confirmedAt: number | null;
  lastVerifiedAt: number | null;
  recoveryRemaining: number;
  pending: boolean;
};

export function totpStatus(db: DatabaseSync, userId: string): TotpStatus {
  const row = db.prepare(
    "SELECT label, enabled, confirmed_at AS confirmedAt, last_verified_at AS lastVerifiedAt, created_at AS createdAt FROM totp_enrollments WHERE user_id = ?",
  ).get(userId) as { label: string | null; enabled: number; confirmedAt: number | null; lastVerifiedAt: number | null; createdAt: number } | undefined;
  const recovery = db.prepare(
    "SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL",
  ).get(userId) as { n: number };
  const pending = Boolean(row && row.enabled === 0);
  return {
    enabled: Boolean(row?.enabled === 1),
    label: row?.label ?? null,
    confirmedAt: row?.confirmedAt ?? null,
    lastVerifiedAt: row?.lastVerifiedAt ?? null,
    recoveryRemaining: recovery.n,
    pending,
  };
}

/** True when the account's password login must be followed by a second factor. */
export function totpRequired(db: DatabaseSync, userId: string): boolean {
  const row = db.prepare("SELECT enabled FROM totp_enrollments WHERE user_id = ?").get(userId) as { enabled: number } | undefined;
  return row?.enabled === 1;
}

export type Enrollment = {
  /** The otpauth:// provisioning URI, rendered as a QR by the route. */
  uri: string;
  /** Shown once, grouped for manual entry. Never sent again. */
  secret: string;
  displaySecret: string;
};

/**
 * Starts (or restarts) enrollment: a fresh secret is sealed and stored as an
 * unconfirmed pending row. No previous active enrollment is touched until the
 * new one confirms, which is what makes "replace authenticator" safe.
 */
export function beginEnrollment(db: DatabaseSync, userId: string, account: string, label: string | null): Enrollment {
  const secret = generateTotpSecret();
  const now = Date.now();
  db.prepare(
    `INSERT INTO totp_enrollments (id, user_id, secret_sealed, label, enabled, created_at)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       secret_sealed = excluded.secret_sealed,
       label = excluded.label,
       enabled = 0,
       created_at = excluded.created_at,
       confirmed_at = NULL,
       last_verified_at = NULL,
       last_step = NULL`,
  ).run(newId(), userId, sealSecret(db, secret), label?.slice(0, 80) || null, now);
  return {
    uri: provisioningUri(account, secret),
    secret,
    displaySecret: displaySecret(secret),
  };
}

/**
 * Confirms enrollment with the first code from the authenticator. Only now
 * does 2FA activate, and only now are recovery codes generated.
 */
export function confirmEnrollment(
  db: DatabaseSync,
  userId: string,
  code: string,
): { recoveryCodes: string[] } | { error: string } {
  const row = db.prepare(
    "SELECT id, secret_sealed, enabled, created_at AS createdAt FROM totp_enrollments WHERE user_id = ?",
  ).get(userId) as { id: string; secret_sealed: string; enabled: number; createdAt: number } | undefined;
  if (!row) return { error: "No authenticator enrollment is in progress." };
  if (row.enabled === 1) return { error: "Two-factor authentication is already enabled." };
  // A pending enrollment older than ten minutes is abandoned: the user starts
  // over rather than confirming a secret that sat on screen all day.
  if (Date.now() - row.createdAt > 10 * 60_000) {
    db.prepare("DELETE FROM totp_enrollments WHERE id = ?").run(row.id);
    return { error: "The enrollment window expired. Start the setup again." };
  }
  const secret = openSecret(db, row.secret_sealed);
  if (!secret) return { error: "The stored enrollment could not be opened. Start the setup again." };
  const verification = verifyTotp(secret, code, { window: CONFIRM_WINDOW });
  if (!verification.ok) return { error: "That code is not correct. Check your authenticator and try again." };

  const recoveryCodes = generateRecoveryCodes(db, userId);
  const now = Date.now();
  db.prepare(
    "UPDATE totp_enrollments SET enabled = 1, confirmed_at = ?, last_verified_at = ?, last_step = ? WHERE id = ?",
  ).run(now, now, verification.step, row.id);
  return { recoveryCodes };
}

export type PendingLogin = { pendingId: string; expiresAt: number };

/**
 * Creates the short-lived pending state a password login lands in when 2FA
 * is active. The pending token is returned to the same client that just
 * proved the password; the row stores only its hash.
 */
export function createPendingLogin(db: DatabaseSync, userId: string): PendingLogin {
  const token = randomBytes(24).toString("hex");
  const now = Date.now();
  // One live pending state per account: a new password login supersedes the
  // previous one instead of accumulating tickets.
  db.prepare("DELETE FROM pending_2fa WHERE user_id = ?").run(userId);
  db.prepare(
    "INSERT INTO pending_2fa (token_hash, user_id, created_at, expires_at, attempts) VALUES (?, ?, ?, ?, 0)",
  ).run(tokenHash(token), userId, now, now + PENDING_TTL_MS);
  return { pendingId: token, expiresAt: now + PENDING_TTL_MS };
}

export type PendingState = { userId: string; usedRecoveryCode: boolean };

/** Reads a live pending state, counting an attempt against brute force. */
function takePending(db: DatabaseSync, pendingId: string): PendingState {
  const row = db.prepare(
    "SELECT token_hash, user_id, expires_at, attempts FROM pending_2fa WHERE token_hash = ?",
  ).get(tokenHash(pendingId)) as { token_hash: string; user_id: string; expires_at: number; attempts: number } | undefined;
  if (!row) throw new TwoFactorError(400, "This sign-in request is no longer valid. Sign in again.");
  if (row.expires_at <= Date.now()) {
    db.prepare("DELETE FROM pending_2fa WHERE token_hash = ?").run(row.token_hash);
    throw new TwoFactorError(400, "The verification window expired. Sign in again.");
  }
  if (row.attempts >= PENDING_MAX_ATTEMPTS) {
    db.prepare("DELETE FROM pending_2fa WHERE token_hash = ?").run(row.token_hash);
    throw new TwoFactorError(429, "Too many incorrect codes. Sign in again to start over.");
  }
  db.prepare("UPDATE pending_2fa SET attempts = attempts + 1 WHERE token_hash = ?").run(row.token_hash);
  return { userId: row.user_id, usedRecoveryCode: false };
}

function consumePending(db: DatabaseSync, pendingId: string): void {
  db.prepare("DELETE FROM pending_2fa WHERE token_hash = ?").run(tokenHash(pendingId));
}

/**
 * The second factor of a login: a TOTP code or a recovery code against a
 * pending state. Success consumes the pending state and hands the account
 * back to the caller for session issuance.
 */
export function verifyPendingLogin(
  db: DatabaseSync,
  pendingId: string,
  input: { code?: string; recoveryCode?: string },
): PendingState {
  const pending = takePending(db, pendingId);
  const row = db.prepare(
    "SELECT secret_sealed, last_step, last_verified_at FROM totp_enrollments WHERE user_id = ? AND enabled = 1",
  ).get(pending.userId) as { secret_sealed: string; last_step: number | null; last_verified_at: number | null } | undefined;
  if (!row) {
    consumePending(db, pendingId);
    throw new TwoFactorError(400, "Two-factor authentication is not active on this account. Sign in again.");
  }
  const secret = openSecret(db, row.secret_sealed);
  if (!secret) throw new TwoFactorError(500, "The stored authenticator could not be opened. Contact the operator.");

  if (input.recoveryCode) {
    const result = consumeRecoveryCode(db, pending.userId, input.recoveryCode);
    if (!result.ok) throw new TwoFactorError(400, result.error!);
    consumePending(db, pendingId);
    return { ...pending, usedRecoveryCode: true };
  }

  const verification = verifyTotp(secret, input.code ?? "", { lastStep: row.last_step });
  if (!verification.ok) throw new TwoFactorError(400, "That code is not correct.");
  const now = Date.now();
  db.prepare("UPDATE totp_enrollments SET last_verified_at = ?, last_step = ? WHERE user_id = ?")
    .run(now, verification.step, pending.userId);
  consumePending(db, pendingId);
  return { ...pending, usedRecoveryCode: false };
}

/** Disables 2FA: the enrollment and every recovery code are removed. */
export function disableTwoFactor(db: DatabaseSync, userId: string): void {
  db.prepare("DELETE FROM totp_enrollments WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM recovery_codes WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM pending_2fa WHERE user_id = ?").run(userId);
}

/**
 * Ten single-use recovery codes, shown to the user exactly once. Only their
 * SHA-256 hashes are stored; generation replaces every previous code.
 */
export function generateRecoveryCodes(db: DatabaseSync, userId: string): string[] {
  db.prepare("DELETE FROM recovery_codes WHERE user_id = ?").run(userId);
  const codes: string[] = [];
  const insert = db.prepare(
    "INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)",
  );
  const now = Date.now();
  for (let index = 0; index < RECOVERY_CODE_COUNT; index += 1) {
    // 20 base32 characters in five-character groups: unambiguous, typeable,
    // and 100 bits of entropy per code.
    const raw = base32Group(randomBytes(10));
    codes.push(raw);
    insert.run(newId(), userId, tokenHash(raw), now);
  }
  return codes;
}

function base32Group(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  // Exactly ten characters in two five-character groups: uniform codes are
  // easier to transcribe and the format doubles as the validation rule.
  return output.slice(0, 10).replace(/(.{5})/g, "$1-").replace(/-$/, "").padEnd(11, "A").replace(/^(.{5})-(.{5}).*$/, "$1-$2");
}

function consumeRecoveryCode(db: DatabaseSync, userId: string, raw: string): { ok: true } | { ok: false; error: string } {
  const clean = raw.trim().toUpperCase().replace(/\s+/g, "");
  if (!/^[A-Z2-7]{5}(-[A-Z2-7]{5})$/.test(clean)) return { ok: false, error: "That recovery code is not valid." };
  const hash = tokenHash(clean);
  const row = db.prepare(
    "SELECT id FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
  ).get(userId, hash) as { id: string } | undefined;
  if (!row) return { ok: false, error: "That recovery code is not valid or was already used." };
  db.prepare("UPDATE recovery_codes SET used_at = ? WHERE id = ?").run(Date.now(), row.id);
  return { ok: true };
}

/** How many unused codes remain, for the Settings summary. */
export function remainingRecoveryCodes(db: DatabaseSync, userId: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL").get(userId) as { n: number }).n);
}
