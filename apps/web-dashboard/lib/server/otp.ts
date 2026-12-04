import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "./db.ts";

/**
 * One-time codes for the two flows that need to prove a mailbox: email
 * verification and password reset.
 *
 * The guarantees the API relies on:
 *
 *   - the code is six unbiased digits from the crypto random source
 *   - only a per-row salted SHA-256 of the code is stored, never the code
 *   - a code expires after ten minutes and works once
 *   - five wrong entries burn the code, so an online guesser gets one shot
 *     per issued code rather than a million
 *   - a new code invalidates every live code for the same address and purpose
 *   - a cooldown keeps the same address from being mailed again for a minute,
 *     so the endpoint cannot be turned into a mail bomber
 *
 * Errors are typed so the API can translate them into precise, non-leaking
 * responses: "invalid", "expired", "too_many_attempts" and "cooldown" map to
 * distinct client states, and none of them quotes the stored code back.
 */

export const OTP_PURPOSE = {
  verifyEmail: "verify_email",
  resetPassword: "reset_password",
} as const;

export type OtpPurpose = (typeof OTP_PURPOSE)[keyof typeof OTP_PURPOSE];

export const OTP_TTL_MS = 10 * 60_000;
export const OTP_RESEND_COOLDOWN_MS = 60_000;
export const OTP_MAX_ATTEMPTS = 5;

/** Rows older than a day are garbage, collected whenever a new code is issued. */
const RETENTION_MS = 24 * 3_600_000;

export type OtpErrorKind = "invalid" | "expired" | "too_many_attempts" | "cooldown";

export class OtpError extends Error {
  kind: OtpErrorKind;
  status: number;
  retryAfterMs: number | null;

  constructor(kind: OtpErrorKind, message: string, options?: { status?: number; retryAfterMs?: number }) {
    super(message);
    this.kind = kind;
    this.status = options?.status ?? 400;
    this.retryAfterMs = options?.retryAfterMs ?? null;
  }
}

/** Six digits with no modulo bias: values above the last full block are redrawn. */
export function generateOtp(): string {
  const modulus = 1_000_000;
  const limit = Math.floor(0x1_0000_0000 / modulus) * modulus;
  for (;;) {
    const value = randomBytes(4).readUInt32BE(0);
    if (value < limit) return String(value % modulus).padStart(6, "0");
  }
}

function hashOtp(code: string, salt: string): string {
  return createHash("sha256").update(`${salt}:${code}`).digest("hex");
}

function storedMatches(code: string, stored: string): boolean {
  const [salt, digest] = stored.split(":");
  if (!salt || !digest || digest.length !== 64) return false;
  const computed = Buffer.from(hashOtp(code, salt), "hex");
  const expected = Buffer.from(digest, "hex");
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

type OtpRow = {
  id: string;
  user_id: string | null;
  code_hash: string;
  attempts: number;
  expires_at: number;
  created_at: number;
};

/**
 * Issues a new code for an address and purpose, returning the raw code once.
 *
 * Any live code for the same pair is invalidated first, so exactly one code
 * can be right at any moment. Throws an `OtpError` of kind `cooldown` when a
 * code was issued too recently; the caller decides whether that is surfaced
 * as a 429 or a silent no-op for an anti-enumeration endpoint.
 *
 * The raw code crosses this boundary exactly once, on its way to the mail
 * template. Nothing in this module persists or logs it.
 */
export function issueOtp(
  db: DatabaseSync,
  input: { email: string; purpose: OtpPurpose; userId?: string | null },
): { code: string } {
  const now = Date.now();
  const live = db
    .prepare(
      `SELECT id, created_at FROM email_otps
        WHERE email = ? AND purpose = ? AND consumed_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(input.email, input.purpose) as { id: string; created_at: number } | undefined;
  if (live && now - live.created_at < OTP_RESEND_COOLDOWN_MS) {
    throw new OtpError("cooldown", "A code was sent recently. Wait before requesting another one.", {
      status: 429,
      retryAfterMs: OTP_RESEND_COOLDOWN_MS - (now - live.created_at),
    });
  }
  const code = generateOtp();
  const salt = randomBytes(16).toString("hex");
  db.exec("BEGIN IMMEDIATE");
  try {
    // Supersede whatever is still live, drop rows beyond retention, insert the
    // new one. These three writes belong together.
    db.prepare(
      "UPDATE email_otps SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL",
    ).run(now, input.email, input.purpose);
    db.prepare("DELETE FROM email_otps WHERE created_at < ?").run(now - RETENTION_MS);
    db.prepare(
      `INSERT INTO email_otps (id, email, user_id, purpose, code_hash, attempts, created_at, expires_at, resend_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(newId(), input.email, input.userId ?? null, input.purpose, `${salt}:${hashOtp(code, salt)}`, now, now + OTP_TTL_MS, now);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
  return { code };
}

export type VerifiedOtp = { userId: string | null };

/**
 * Checks a submitted code.
 *
 * `consume` distinguishes the two calls a reset flow makes: the pre-check the
 * verification screen uses leaves the code live so `reset-password` can
 * consume it, while a verification flow consumes immediately. A wrong code
 * still counts an attempt in both cases, and reaching the attempt limit burns
 * the code outright.
 */
export function verifyOtp(
  db: DatabaseSync,
  input: { email: string; purpose: OtpPurpose; code: string; consume?: boolean },
): VerifiedOtp {
  const now = Date.now();
  const row = db
    .prepare(
      `SELECT id, user_id, code_hash, attempts, expires_at, consumed_at FROM email_otps
        WHERE email = ? AND purpose = ? AND consumed_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(input.email, input.purpose) as (OtpRow & { consumed_at: number | null }) | undefined;
  if (!row) throw new OtpError("invalid", "This code is not valid. Request a new one.");
  if (row.expires_at <= now) {
    db.prepare("UPDATE email_otps SET consumed_at = ? WHERE id = ?").run(now, row.id);
    throw new OtpError("expired", "This code has expired. Request a new one.", { status: 400 });
  }
  const code = input.code.trim();
  if (!/^\d{6}$/.test(code)) {
    throw new OtpError("invalid", "This code is not valid. Request a new one.", { status: 400 });
  }
  if (!storedMatches(code, row.code_hash)) {
    const attempts = row.attempts + 1;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      db.prepare("UPDATE email_otps SET consumed_at = ?, attempts = ? WHERE id = ?").run(now, attempts, row.id);
      throw new OtpError("too_many_attempts", "Too many incorrect codes. Request a new one and try again.", { status: 429 });
    }
    db.prepare("UPDATE email_otps SET attempts = ? WHERE id = ?").run(attempts, row.id);
    throw new OtpError("invalid", "This code is not valid. Request a new one.", { status: 400 });
  }
  if (input.consume ?? true) {
    db.prepare("UPDATE email_otps SET consumed_at = ? WHERE id = ?").run(now, row.id);
  }
  return { userId: row.user_id };
}
