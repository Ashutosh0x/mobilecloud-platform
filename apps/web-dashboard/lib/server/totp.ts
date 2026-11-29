import { createHmac, randomBytes } from "node:crypto";

/**
 * RFC 6238 TOTP on the RFC 4226 HOTP foundation, implemented directly on
 * node:crypto — the algorithm is thirty lines of published standard, and the
 * test suite pins it to the RFC 4226 reference vectors, which is a stronger
 * guarantee than trusting an untyped wrapper dependency.
 *
 * Interoperability targets the authenticator-app mainstream (Google
 * Authenticator, Microsoft Authenticator, Authy, 1Password, Bitwarden,
 * KeePassXC): SHA-1, six digits, thirty-second steps, ±1 step of clock-drift
 * tolerance. Nothing vendor-specific is used anywhere.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 without padding — the form authenticator apps display. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(encoded: string): Uint8Array | null {
  const clean = encoded.trim().toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  if (!clean.length || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/** A fresh 160-bit secret, base32 — the entropy RFC 4226 recommends. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** RFC 4226 §5.3 dynamic truncation + modulus, over any HMAC digest. */
export function hotp(secret: Uint8Array, counter: number, digits = 6, algorithm = "sha1"): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac(algorithm, Buffer.from(secret)).update(buffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The 30-second step a timestamp falls in (RFC 6238 §5.2, T0 = 0). */
export function timeStep(nowMs: number, periodSeconds = 30): number {
  return Math.floor(nowMs / 1000 / periodSeconds);
}

export type TotpVerification = {
  ok: boolean;
  /** The accepted time-step, so the caller can enforce strictly increasing use. */
  step: number | null;
};

/**
 * Verifies a code with ±1 step of drift tolerance.
 *
 * `lastStep` is the replay guard: a code from a step at or before the last
 * accepted one is rejected even though its digits would recompute, so a code
 * captured in transit cannot be replayed inside its validity window. The
 * first verification accepts any step in the window.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  options: { nowMs?: number; lastStep?: number | null; periodSeconds?: number; window?: number } = {},
): TotpVerification {
  const secret = base32Decode(secretBase32);
  if (!secret) return { ok: false, step: null };
  const cleaned = code.replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(cleaned)) return { ok: false, step: null };
  const now = options.nowMs ?? Date.now();
  const period = options.periodSeconds ?? 30;
  const window = options.window ?? 1;
  const current = timeStep(now, period);
  for (const step of [current, current - window, current + window]) {
    if (options.lastStep != null && step <= options.lastStep) continue;
    if (hotp(secret, step, 6) === cleaned) return { ok: true, step };
  }
  return { ok: false, step: null };
}

/** The otpauth:// provisioning URI every standard authenticator app scans. */
export function provisioningUri(account: string, secret: string, issuer = "MobileCloud"): string {
  const label = `${issuer}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** Groups a base32 secret into four-character blocks for manual entry. */
export function displaySecret(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim();
}
