import assert from "node:assert/strict";
import test from "node:test";
import { base32Decode, base32Encode, generateTotpSecret, hotp, provisioningUri, timeStep, verifyTotp } from "./totp.ts";

/**
 * The TOTP core, pinned to the published standards.
 *
 * The HOTP vectors come straight from RFC 4226 Appendix D (the ASCII secret
 * "12345678901234567890"), so a subtle truncation or HMAC mistake fails here
 * instead of on a user's authenticator.
 */

const RFC4226_SECRET = new TextEncoder().encode("12345678901234567890");
const RFC4226_VECTORS = [
  [0, "755224"],
  [1, "287082"],
  [2, "359152"],
  [3, "969429"],
  [4, "338314"],
  [5, "254676"],
  [6, "287922"],
  [7, "162583"],
  [8, "399871"],
  [9, "520489"],
];

test("HOTP reproduces the RFC 4226 reference vectors", () => {
  for (const [counter, code] of RFC4226_VECTORS) {
    assert.equal(hotp(RFC4226_SECRET, counter as number), code, `counter ${counter}`);
  }
});

test("base32 round-trips arbitrary bytes", () => {
  for (let length = 1; length <= 40; length += 7) {
    const bytes = new Uint8Array(length).map((_, index) => (index * 37 + 11) % 256);
    const decoded = base32Decode(base32Encode(bytes));
    assert.ok(decoded, "decoding succeeded");
    assert.deepEqual([...decoded], [...bytes]);
  }
  // The lowercase-and-spaced form authenticator apps sometimes display also decodes.
  const secret = generateTotpSecret();
  assert.ok(base32Decode(secret.toLowerCase().replace(/(.{4})/g, "$1 ")));
  assert.equal(base32Decode("!!!1"), null, "non-alphabet characters are refused");
});

test("verification accepts the current step and ±1 step of drift", () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000_000;
  const step = timeStep(now);
  const current = hotp(base32Decode(secret)!, step);
  const previous = hotp(base32Decode(secret)!, step - 1);
  const next = hotp(base32Decode(secret)!, step + 1);
  const twoAway = hotp(base32Decode(secret)!, step - 2);
  assert.equal(verifyTotp(secret, current, { nowMs: now }).ok, true);
  assert.equal(verifyTotp(secret, previous, { nowMs: now }).ok, true, "the previous step covers clock drift");
  assert.equal(verifyTotp(secret, next, { nowMs: now }).ok, true, "the next step covers clock drift");
  assert.equal(verifyTotp(secret, twoAway, { nowMs: now }).ok, false, "two steps away is outside the window");
  assert.equal(verifyTotp(secret, "000000", { nowMs: now }).ok, false);
  assert.equal(verifyTotp(secret, "12345", { nowMs: now }).ok, false, "a five-digit string is refused outright");
});

test("the replay guard rejects a code at or before the last accepted step", () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000_000;
  const step = timeStep(now);
  const current = hotp(base32Decode(secret)!, step);
  const previous = hotp(base32Decode(secret)!, step - 1);
  const next = hotp(base32Decode(secret)!, step + 1);
  // First use: the current step verifies and is remembered.
  assert.equal(verifyTotp(secret, current, { nowMs: now }).ok, true);
  // The same code again: same step, rejected even though the digits match.
  assert.equal(verifyTotp(secret, current, { nowMs: now, lastStep: step }).ok, false);
  // The previous step is now behind the last accepted step: rejected.
  assert.equal(verifyTotp(secret, previous, { nowMs: now, lastStep: step }).ok, false);
  // The next step is strictly ahead: accepted.
  assert.equal(verifyTotp(secret, next, { nowMs: now, lastStep: step }).ok, true);
});

test("the provisioning URI is the interoperable otpauth format", () => {
  const uri = provisioningUri("ashutosh@gmail.com", "JBSWY3DPEHPK3PXP");
  assert.match(uri, /^otpauth:\/\/totp\/MobileCloud:ashutosh%40gmail\.com\?/);
  assert.match(uri, /secret=JBSWY3DPEHPK3PXP/);
  assert.match(uri, /issuer=MobileCloud/);
  assert.match(uri, /algorithm=SHA1/);
  assert.match(uri, /digits=6/);
  assert.match(uri, /period=30/);
});

test("generated secrets decode to 160 bits", () => {
  const secret = generateTotpSecret();
  const bytes = base32Decode(secret)!;
  assert.equal(bytes.length, 20);
});
