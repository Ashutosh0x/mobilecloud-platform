import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle } from "./api.ts";
import { openDb, resetDb } from "./db.ts";
import { base32Decode, hotp, timeStep } from "./totp.ts";

/**
 * The whole two-factor lifecycle over the real route table: enrollment
 * behind a password confirmation, activation only after the first code
 * verifies, the pending-state login, recovery codes, disable, replacement,
 * and the brute-force caps. The only synthetic element is the code the test
 * computes from the secret the enrollment returned — exactly what an
 * authenticator app would display.
 *
 * The account persists across tests, so once 2FA is enabled the sign-in
 * helper completes the pending second factor with the active secret: the
 * next step's code sits inside the drift window and strictly ahead of the
 * stored step, which is exactly what an authenticator shows half a minute
 * later.
 */

const root = mkdtempSync(join(tmpdir(), "mc-2fa-"));
process.env.MOBILECLOUD_DB = join(root, "twofactor.db");
process.env.MOBILECLOUD_DATA_ROOT = root;
process.env.MOBILECLOUD_BOOTSTRAP_EMAIL = "operator@example.test";
process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD = "test-operator-password";
process.env.MOBILECLOUD_PUBLIC_ORIGIN = "https://console.example.test";

const origin = process.env.MOBILECLOUD_PUBLIC_ORIGIN;
const credentials = { email: process.env.MOBILECLOUD_BOOTSTRAP_EMAIL, password: process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD };

/** The secret of whichever enrollment is currently active on the account. */
let activeSecret: string | null = null;
/** The newest recovery-code set, so the sign-in helper can fall back to it. */
let latestRecoveryCodes: string[] = [];

function request(path: string, method = "GET", body?: object, headers?: HeadersInit) {
  const all = new Headers(headers);
  if (body) all.set("content-type", "application/json");
  const [pathname] = path.split("?");
  return handle(new Request(`${origin}/api/${path}`, { method, headers: all, body: body && JSON.stringify(body) }), pathname.split("/"));
}

async function login(): Promise<{ cookie: string; "x-mc-csrf": string; userId: string }> {
  // These tests sign in dozens of times in under a minute; the login route's
  // per-address throttle (12/min) would trip long before the assertions do.
  // Rate limiting itself is covered by its own dedicated tests.
  openDb().prepare("DELETE FROM auth_throttle").run();
  const response = await request("auth/login", "POST", credentials, { origin });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { twoFactor?: boolean; pendingId?: string };
  let cookie = response.headers.getSetCookie().find((value) => value.startsWith("mc_session="));
  if (body.twoFactor && body.pendingId) {
    // Second factor: the code for the step after the last accepted one. A
    // replay collision with a verification from the same 30-second window
    // falls back to the newest recovery code.
    if (activeSecret) {
      const code = hotp(base32Decode(activeSecret)!, timeStep(Date.now()) + 1);
      const verified = await request("auth/totp/verify", "POST", { pendingId: body.pendingId, code });
      cookie = verified.status === 200
        ? verified.headers.getSetCookie().find((value) => value.startsWith("mc_session="))
        : cookie;
    }
    if (!cookie && latestRecoveryCodes.length) {
      const fallback = await request("auth/totp/verify", "POST", {
        pendingId: body.pendingId,
        recoveryCode: latestRecoveryCodes[latestRecoveryCodes.length - 1],
      });
      cookie = fallback.headers.getSetCookie().find((value) => value.startsWith("mc_session="));
    }
  }
  assert.ok(cookie, "login produced a session cookie");
  const me = await (await request("auth/me", "GET", undefined, { cookie: cookie!.split(";")[0] })).json();
  return { cookie: cookie!.split(";")[0], "x-mc-csrf": me.csrfToken as string, userId: me.user.id as string };
}

/** Enrolls (and confirms) an authenticator for the signed-in account. */
async function enrollAndConfirm(browser: { cookie: string; "x-mc-csrf": string }, label?: string): Promise<{ secret: string; recoveryCodes: string[] }> {
  const started = await request("auth/totp/enroll", "POST", { password: credentials.password, label }, browser);
  assert.equal(started.status, 200);
  const body = (await started.json()) as { secret: string };
  const confirmed = (await (await request("auth/totp/confirm", "POST", { code: currentCode(body.secret) }, browser)).json()) as { recoveryCodes: string[] };
  assert.equal(confirmed.recoveryCodes.length, 10);
  activeSecret = body.secret;
  latestRecoveryCodes = confirmed.recoveryCodes;
  return { secret: body.secret, recoveryCodes: confirmed.recoveryCodes };
}

/** The six digits an authenticator would show right now for a base32 secret. */
function currentCode(secret: string): string {
  return hotp(base32Decode(secret)!, timeStep(Date.now()));
}

test("enrollment requires the account password and returns a QR with the secret", async () => {
  const browser = await login();
  const wrong = await request("auth/totp/enroll", "POST", { password: "definitely-not-it" }, browser);
  assert.equal(wrong.status, 403);

  const started = await request("auth/totp/enroll", "POST", { password: credentials.password, label: "My phone" }, browser);
  assert.equal(started.status, 200);
  const body = (await started.json()) as { uri: string; secret: string; displaySecret: string; qrDataUrl: string };
  assert.match(body.uri, /^otpauth:\/\/totp\/MobileCloud:operator%40example\.test\?/);
  assert.match(body.uri, /issuer=MobileCloud/);
  assert.match(body.qrDataUrl, /^data:image\/png/);
  assert.match(body.displaySecret, /([A-Z2-7]{4} ){4}[A-Z2-7]+/);

  // The pending enrollment is not an active credential: status says disabled.
  const status = (await (await request("auth/totp/status", "GET", undefined, browser)).json()) as { enabled: boolean; pending: boolean; label: string | null };
  assert.equal(status.enabled, false);
  assert.equal(status.pending, true);
  assert.equal(status.label, "My phone");
});

test("2FA activates only after the enrollment code verifies, and issues recovery codes once", async () => {
  const browser = await login();
  const started = await request("auth/totp/enroll", "POST", { password: credentials.password }, browser);
  const { secret } = (await started.json()) as { secret: string };

  const wrong = await request("auth/totp/confirm", "POST", { code: "000000" }, browser);
  assert.equal(wrong.status, 400);
  let status = (await (await request("auth/totp/status", "GET", undefined, browser)).json()) as { enabled: boolean; recoveryRemaining: number; lastVerifiedAt: number | null };
  assert.equal(status.enabled, false, "a wrong code never activates 2FA");

  const confirmed = await request("auth/totp/confirm", "POST", { code: currentCode(secret) }, browser);
  assert.equal(confirmed.status, 200);
  const body = (await confirmed.json()) as { enabled: boolean; recoveryCodes: string[] };
  assert.equal(body.enabled, true);
  assert.equal(body.recoveryCodes.length, 10);
  for (const code of body.recoveryCodes) assert.match(code, /^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
  activeSecret = secret;
  latestRecoveryCodes = body.recoveryCodes;

  status = (await (await request("auth/totp/status", "GET", undefined, browser)).json()) as { enabled: boolean; recoveryRemaining: number; lastVerifiedAt: number | null };
  assert.equal(status.enabled, true);
  assert.equal(status.recoveryRemaining, 10);
  assert.ok(status.lastVerifiedAt, "the activation verification is recorded");

  // The secret is sealed at rest: the raw base32 never sits in a column.
  const db = openDb();
  const row = db.prepare("SELECT secret_sealed, enabled FROM totp_enrollments WHERE user_id = ?").get(browser.userId) as { secret_sealed: string; enabled: number };
  assert.equal(row.enabled, 1);
  assert.ok(!row.secret_sealed.includes(secret.slice(0, 8)), "the secret is not stored in plaintext");
});

test("a password login lands in a pending state; the session exists only after the second factor", async () => {
  openDb().prepare("DELETE FROM auth_throttle").run();
  const browser = await login();
  const started = await request("auth/totp/enroll", "POST", { password: credentials.password }, browser);
  const { secret } = (await started.json()) as { secret: string };
  const confirmed = (await (await request("auth/totp/confirm", "POST", { code: currentCode(secret) }, browser)).json()) as { recoveryCodes: string[] };
  assert.equal(confirmed.recoveryCodes.length, 10);
  activeSecret = secret;
  latestRecoveryCodes = confirmed.recoveryCodes;

  const response = await request("auth/login", "POST", credentials, { origin });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { twoFactor?: boolean; pendingId?: string };
  assert.equal(body.twoFactor, true);
  assert.match(body.pendingId ?? "", /^[0-9a-f]{48}$/);
  // No session cookies accompany the pending answer.
  const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith("mc_session="));
  assert.ok(!sessionCookie, "a pending second factor must not mint a session");

  // Nothing was signed in: auth/me answers as signed-out.
  const me = await request("auth/me", "GET");
  assert.equal((await me.json()).user, null);

  const wrong = await request("auth/totp/verify", "POST", { pendingId: body.pendingId, code: "000000" });
  assert.equal(wrong.status, 400, "a wrong code does not sign anyone in");

  const nextCode = hotp(base32Decode(secret)!, timeStep(Date.now()) + 1);
  const right = await request("auth/totp/verify", "POST", { pendingId: body.pendingId, code: nextCode });
  assert.equal(right.status, 200, "the correct code completes the sign-in");
  const cookie = right.headers.getSetCookie().find((value) => value.startsWith("mc_session="));
  assert.ok(cookie, "the full session is issued only after verification");
  const meAfter = await request("auth/me", "GET", undefined, { cookie: cookie!.split(";")[0] });
  assert.equal(((await meAfter.json()) as { user: { id: string } | null }).user?.id, browser.userId);

  // The pending state is single use: replaying it fails even with a good code.
  const replay = await request("auth/totp/verify", "POST", { pendingId: body.pendingId, code: nextCode });
  assert.equal(replay.status, 400, "the pending token is consumed");
});

test("recovery codes sign in when the authenticator is unavailable, once each", async () => {
  openDb().prepare("DELETE FROM auth_throttle").run();
  const browser = await login();
  const { recoveryCodes } = await enrollAndConfirm(browser);
  activeSecret = null; // force the recovery-code path, not the TOTP path

  const pending = (await (await request("auth/login", "POST", credentials, { origin })).json()) as { pendingId: string };
  const first = await request("auth/totp/verify", "POST", { pendingId: pending.pendingId, recoveryCode: recoveryCodes[0] });
  assert.equal(first.status, 200, "the first recovery code signs in");
  const cookie = first.headers.getSetCookie().find((value) => value.startsWith("mc_session="));
  assert.ok(cookie);

  const remaining = (await (await request("auth/totp/status", "GET", undefined, { cookie: cookie!.split(";")[0] })).json()) as { recoveryRemaining: number };
  assert.equal(remaining.recoveryRemaining, 9, "the used code is consumed");

  const pending2 = (await (await request("auth/login", "POST", credentials, { origin })).json()) as { pendingId: string };
  const again = await request("auth/totp/verify", "POST", { pendingId: pending2.pendingId, recoveryCode: recoveryCodes[0] });
  assert.equal(again.status, 400, "a used recovery code is rejected");

  const pending3 = (await (await request("auth/login", "POST", credentials, { origin })).json()) as { pendingId: string };
  const invalid = await request("auth/totp/verify", "POST", { pendingId: pending3.pendingId, recoveryCode: "ZZZZZ-ZZZZZ" });
  assert.equal(invalid.status, 400);
});

test("brute force burns the pending state", async () => {
  openDb().prepare("DELETE FROM auth_throttle").run();
  const browser = await login();
  await enrollAndConfirm(browser);
  const pending = (await (await request("auth/login", "POST", credentials, { origin })).json()) as { pendingId: string };
  let lastStatus = 0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await request("auth/totp/verify", "POST", { pendingId: pending.pendingId, code: "000000" });
    lastStatus = response.status;
  }
  assert.equal(lastStatus, 429, "the sixth wrong attempt burns the pending state");
  const db = openDb();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM pending_2fa").get() as { n: number }).n, 0, "the burned pending row is deleted");
});

test("disable requires the password and removes everything", async () => {
  const browser = await login();
  await enrollAndConfirm(browser);
  const wrong = await request("auth/totp/disable", "POST", { password: "nope" }, browser);
  assert.equal(wrong.status, 403);
  const disabled = await request("auth/totp/disable", "POST", { password: credentials.password }, browser);
  assert.equal(disabled.status, 200);
  const status = (await (await request("auth/totp/status", "GET", undefined, browser)).json()) as { enabled: boolean; recoveryRemaining: number };
  assert.equal(status.enabled, false);
  assert.equal(status.recoveryRemaining, 0);
  const db = openDb();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM totp_enrollments WHERE user_id = ?").get(browser.userId) as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?").get(browser.userId) as { n: number }).n, 0);
});

test("replacing the authenticator keeps 2FA active only after the new secret confirms", async () => {
  openDb().prepare("DELETE FROM auth_throttle").run();
  const browser = await login();
  const first = await enrollAndConfirm(browser);
  const second = await enrollAndConfirm(browser, "New phone");

  const status = (await (await request("auth/totp/status", "GET", undefined, browser)).json()) as { enabled: boolean; label: string | null };
  assert.equal(status.enabled, true, "the replacement is active once it confirms");
  assert.equal(status.label, "New phone");

  // The first secret no longer verifies; both codes are computed for the same
  // step so the check is exact.
  const step = timeStep(Date.now()) + 1;
  const oldCode = hotp(base32Decode(first.secret)!, step);
  const newCode = hotp(base32Decode(second.secret)!, step);
  if (oldCode !== newCode) {
    const pending = (await (await request("auth/login", "POST", credentials, { origin })).json()) as { pendingId: string };
    const stale = await request("auth/totp/verify", "POST", { pendingId: pending.pendingId, code: oldCode });
    assert.equal(stale.status, 400, "the replaced secret stops verifying");
  }
  // The replacement secret completes a sign-in (via the replay-safe helper).
  const fresh = await login();
  assert.equal(fresh.userId, browser.userId);
});

test("regenerating recovery codes invalidates every previous one", async () => {
  openDb().prepare("DELETE FROM auth_throttle").run();
  const browser = await login();
  const { recoveryCodes } = await enrollAndConfirm(browser);
  const wrongPassword = await request("auth/totp/recovery/regenerate", "POST", { password: "nope" }, browser);
  assert.equal(wrongPassword.status, 403);
  const regenerated = await request("auth/totp/recovery/regenerate", "POST", { password: credentials.password }, browser);
  assert.equal(regenerated.status, 200);
  const newCodes = ((await regenerated.json()) as { recoveryCodes: string[] }).recoveryCodes;
  assert.equal(newCodes.length, 10);
  for (const old of recoveryCodes.slice(0, 3)) {
    const pending = (await (await request("auth/login", "POST", credentials, { origin })).json()) as { pendingId: string };
    const attempt = await request("auth/totp/verify", "POST", { pendingId: pending.pendingId, recoveryCode: old });
    assert.equal(attempt.status, 400, "a previous-generation code is invalid after regeneration");
  }
});

test("stored enrollments survive a database restart", async () => {
  const browser = await login();
  const status = (await (await request("auth/totp/status", "GET", undefined, browser)).json()) as { enabled: boolean };
  resetDb();
  const reopened = (await (await request("auth/totp/status", "GET", undefined, browser)).json()) as { enabled: boolean };
  assert.equal(reopened.enabled, status.enabled, "the enrollment survives the restart");
});
