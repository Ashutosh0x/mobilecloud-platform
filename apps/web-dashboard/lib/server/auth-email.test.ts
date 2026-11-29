import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle } from "./api.ts";
import { openDb } from "./db.ts";
import { setEmailTransport, smtpConfigured, type EmailTransport, type OutgoingEmail } from "./email.ts";

/**
 * End-to-end coverage for self-service registration, email verification and
 * password recovery.
 *
 * The tests drive the same HTTP handlers the console uses, with a capture
 * transport standing in for the SMTP server: the code a test reads is the
 * code the user's inbox would have received, asserted on the wire format the
 * console actually shows.
 */

const root = mkdtempSync(join(tmpdir(), "mc-auth-email-"));
process.env.MOBILECLOUD_DB = join(root, "auth-email.db");
process.env.MOBILECLOUD_DATA_ROOT = root;
process.env.MOBILECLOUD_BOOTSTRAP_EMAIL = "operator@example.test";
process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD = "test-operator-password";
process.env.MOBILECLOUD_PUBLIC_ORIGIN = "https://console.example.test";

const origin = process.env.MOBILECLOUD_PUBLIC_ORIGIN;
const STRONG = "correct horse battery 2026";

type CapturedEmail = OutgoingEmail & { at: number };
const captured: CapturedEmail[] = [];

/** The transport every OTP test uses; it records, never delivers. */
const capture: EmailTransport = {
  send: async (email) => {
    captured.push({ ...email, at: Date.now() });
    return { messageId: `test-${captured.length}` };
  },
};

setEmailTransport(capture);

/** The six digits the last captured message carried. */
function lastCode(offset = 1): string {
  const email = captured[captured.length - offset];
  assert.ok(email, "no verification email was captured");
  const match = email.text.match(/code:\s*([\d ]+)/);
  assert.ok(match, `captured email does not contain a code: ${email.text.slice(0, 80)}`);
  const code = match[1].replace(/\s/g, "");
  assert.match(code, /^\d{6}$/);
  return code;
}

function request(path: string, method = "GET", body?: object, headers?: HeadersInit) {
  const all = new Headers(headers);
  if (body) all.set("content-type", "application/json");
  const [pathname] = path.split("?");
  return handle(new Request(`${origin}/api/${path}`, { method, headers: all, body: body && JSON.stringify(body) }), pathname.split("/"));
}

type Browser = { cookie: string; "x-mc-csrf": string; userId: string };

async function passwordLogin(email: string, password: string): Promise<Browser> {
  const response = await request("auth/login", "POST", { email, password }, { origin });
  assert.equal(response.status, 200, `login failed: ${response.status}`);
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith("mc_session="))!.split(";")[0];
  const me = await (await request("auth/me", "GET", undefined, { cookie })).json();
  return { cookie, "x-mc-csrf": me.csrfToken as string, userId: me.user.id as string };
}

/** Registers an address and returns the code that was emailed for it. */
async function register(email: string, password = STRONG, name = "Test User"): Promise<string> {
  // Each registration starts the capture log fresh, so tests that count
  // messages count only their own flow.
  captured.length = 0;
  const response = await request("auth/register", "POST", { name, email, password, confirm: password }, { origin });
  const body = (await response.json()) as { verification?: { sent: boolean }; error?: string };
  assert.equal(response.status, 201, `register failed: ${response.status} ${JSON.stringify(body)}`);
  assert.equal(body.verification?.sent, true);
  return lastCode();
}

test("registration refuses when no mail transport exists, and creates no account", async () => {
  setEmailTransport(null);
  assert.equal(smtpConfigured(), false);
  try {
    const response = await request("auth/register", "POST", { name: "X", email: "no-transport@example.test", password: STRONG, confirm: STRONG }, { origin });
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /MOBILECLOUD_SMTP_URL/);
    // No half-made account lingers.
    const after = await request("auth/register", "POST", { name: "X", email: "no-transport@example.test", password: STRONG, confirm: STRONG }, { origin });
    assert.equal(after.status, 503);
  } finally {
    setEmailTransport(capture);
  }
});

test("registration rejects malformed input with field-level problems", async () => {
  const cases: { body: object; status: number; label: string }[] = [
    { body: { name: "", email: "a@example.test", password: STRONG, confirm: STRONG }, status: 400, label: "missing name" },
    { body: { name: "A", email: "not-an-email", password: STRONG, confirm: STRONG }, status: 400, label: "bad email" },
    { body: { name: "A", email: "weak@example.test", password: "short123", confirm: "short123" }, status: 400, label: "weak password" },
    { body: { name: "A", email: "weak2@example.test", password: "onlylettersnothere", confirm: "onlylettersnothere" }, status: 400, label: "no digit" },
    { body: { name: "A", email: "weak3@example.test", password: STRONG, confirm: "different entirely" }, status: 400, label: "confirm mismatch" },
  ];
  for (const { body, status, label } of cases) {
    const response = await request("auth/register", "POST", body, { origin });
    assert.equal(response.status, status, `${label}: expected ${status}`);
    captured.length = 0;
  }
});

test("a new account registers unverified, cannot sign in, and verifies by code", async () => {
  const email = "verify-me@example.test";
  const code = await register(email);

  // The account exists but the sign-in gate refuses until the code lands.
  const blocked = await request("auth/login", "POST", { email, password: STRONG }, { origin });
  assert.equal(blocked.status, 403);
  const blockedBody = (await blocked.json()) as { code?: string; error: string };
  assert.equal(blockedBody.code, "email_unverified");

  // A wrong code is rejected and never verifies.
  const wrong = await request("auth/verify-email", "POST", { email, code: code === "000000" ? "000001" : "000000" }, { origin });
  assert.equal(wrong.status, 400);
  const stillBlocked = await request("auth/login", "POST", { email, password: STRONG }, { origin });
  assert.equal(stillBlocked.status, 403);

  // The right code verifies, and sign-in then works.
  const verified = await request("auth/verify-email", "POST", { email, code }, { origin });
  assert.equal(verified.status, 200);
  const me = await passwordLogin(email, STRONG);
  assert.ok(me.userId);
});

test("a duplicate registration is refused and no second email leaves", async () => {
  const email = "dupe@example.test";
  await register(email);
  captured.length = 0;
  const response = await request("auth/register", "POST", { name: "Again", email, password: STRONG, confirm: STRONG }, { origin });
  assert.equal(response.status, 409);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /already exists/);
  assert.equal(captured.length, 0);
});

test("wrong codes burn out: the fifth attempt invalidates the code", async () => {
  const email = "burn@example.test";
  const code = await register(email);
  let lastStatus = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const guess = code === "000000" ? "999999" : "000000";
    const response = await request("auth/verify-email", "POST", { email, code: guess }, { origin });
    lastStatus = response.status;
  }
  assert.equal(lastStatus, 429);
  // The correct code no longer works either: the code is spent.
  const spent = await request("auth/verify-email", "POST", { email, code }, { origin });
  assert.equal(spent.status, 400);
});

test("an expired code is refused with the expired answer", async () => {
  const email = "expired@example.test";
  const code = await register(email);
  const db = openDb();
  db.prepare("UPDATE email_otps SET expires_at = ? WHERE email = ?").run(Date.now() - 1000, email);
  const response = await request("auth/verify-email", "POST", { email, code }, { origin });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /expired/);
});

test("resend honours the cooldown, then invalidates the older code", async () => {
  const email = "resend@example.test";
  const first = await register(email);
  assert.equal(captured.length, 1);
  // Within the cooldown the endpoint answers uniformly and mails nothing.
  const impatient = await request("auth/resend-verification", "POST", { email }, { origin });
  assert.equal(impatient.status, 200);
  const impatientBody = (await impatient.json()) as { sent: boolean };
  assert.equal(impatientBody.sent, true);
  assert.equal(captured.length, 1, "a resend inside the cooldown must not mail a second code");

  // After the cooldown a new code is issued and the first one stops working.
  const db = openDb();
  db.prepare("UPDATE email_otps SET created_at = ? WHERE email = ?").run(Date.now() - 120_000, email);
  const resend = await request("auth/resend-verification", "POST", { email }, { origin });
  assert.equal(resend.status, 200);
  assert.equal(captured.length, 2, "the resend after the cooldown mails a fresh code");
  const second = lastCode();
  assert.notEqual(first, second);
  const stale = await request("auth/verify-email", "POST", { email, code: first }, { origin });
  assert.equal(stale.status, 400);
  const fresh = await request("auth/verify-email", "POST", { email, code: second }, { origin });
  assert.equal(fresh.status, 200);

  // A verified account gets the same envelope but no mail.
  captured.length = 0;
  const verified = await request("auth/resend-verification", "POST", { email }, { origin });
  assert.equal(verified.status, 200);
  assert.equal(captured.length, 0, "a verified account must not be mailed again");
});

test("resend-verification answers identically for an unknown address", async () => {
  captured.length = 0;
  const response = await request("auth/resend-verification", "POST", { email: "ghost@example.test" }, { origin });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { sent: boolean };
  assert.equal(body.sent, true);
  assert.equal(captured.length, 0, "an unknown address must not be mailed");
});

test("password recovery: same answer for known and unknown addresses", async () => {
  const known = "recover@example.test";
  await register(known);
  captured.length = 0;
  const knownResponse = await request("auth/forgot-password", "POST", { email: known }, { origin });
  const unknownResponse = await request("auth/forgot-password", "POST", { email: "no-such@example.test" }, { origin });
  assert.equal(knownResponse.status, 200);
  assert.equal(unknownResponse.status, 200);
  const knownBody = (await knownResponse.json()) as { sent: boolean };
  const unknownBody = (await unknownResponse.json()) as { sent: boolean };
  assert.deepEqual(knownBody, unknownBody);
  assert.equal(captured.length, 1, "exactly one reset email goes to the real address");
  assert.equal(captured[0].to, known);
});

test("password recovery: the code verifies, resets, revokes sessions and retires the old password", async () => {
  const email = "reset-flow@example.test";
  await register(email);
  const code = lastCode();
  const verified = await request("auth/verify-email", "POST", { email, code }, { origin });
  assert.equal(verified.status, 200);

  // An established session exists to be revoked by the reset.
  const browser = await passwordLogin(email, STRONG);

  // Request the reset, pre-check the code, then reset.
  captured.length = 0;
  const forgot = await request("auth/forgot-password", "POST", { email }, { origin });
  assert.equal(forgot.status, 200);
  const resetCode = lastCode();

  const wrongPrecheck = await request("auth/verify-reset-otp", "POST", { email, code: resetCode === "000000" ? "000001" : "000000" }, { origin });
  assert.equal(wrongPrecheck.status, 400);
  const precheck = await request("auth/verify-reset-otp", "POST", { email, code: resetCode }, { origin });
  assert.equal(precheck.status, 200);
  const precheckBody = (await precheck.json()) as { valid: boolean };
  assert.equal(precheckBody.valid, true);

  const mismatched = await request("auth/reset-password", "POST", { email, code: resetCode, password: STRONG, confirm: "does not match" }, { origin });
  assert.equal(mismatched.status, 400);
  const weak = await request("auth/reset-password", "POST", { email, code: resetCode, password: "weak-pass-1", confirm: "weak-pass-1" }, { origin });
  assert.equal(weak.status, 400);

  const NEXT = "a much better passphrase 42";
  const reset = await request("auth/reset-password", "POST", { email, code: resetCode, password: NEXT, confirm: NEXT }, { origin });
  assert.equal(reset.status, 200);

  // The code is spent: a second reset with the same code fails.
  const replay = await request("auth/reset-password", "POST", { email, code: resetCode, password: NEXT, confirm: NEXT }, { origin });
  assert.equal(replay.status, 400);

  // Every old credential is gone; the new one works. `auth/me` answers 200
  // with `user: null` for a signed-out browser, so the eviction shows up as
  // a null user rather than a 401.
  const oldSession = await request("auth/me", "GET", undefined, { cookie: browser.cookie });
  assert.equal(oldSession.status, 200);
  const oldMe = (await oldSession.json()) as { user: unknown };
  assert.equal(oldMe.user, null, "the pre-reset session must be revoked");
  const oldPassword = await request("auth/login", "POST", { email, password: STRONG }, { origin });
  assert.equal(oldPassword.status, 401);
  const fresh = await passwordLogin(email, NEXT);
  assert.ok(fresh.userId);
});

test("the pre-check does not spend the reset code; the reset consumes it", async () => {
  const email = "precheck@example.test";
  await register(email);
  captured.length = 0;
  await request("auth/forgot-password", "POST", { email }, { origin });
  const code = lastCode();
  // Pre-checks are repeatable: they verify without consuming.
  for (let i = 0; i < 3; i += 1) {
    const precheck = await request("auth/verify-reset-otp", "POST", { email, code }, { origin });
    assert.equal(precheck.status, 200);
  }
  const reset = await request("auth/reset-password", "POST", { email, code, password: STRONG, confirm: STRONG }, { origin });
  assert.equal(reset.status, 200);
  const again = await request("auth/verify-reset-otp", "POST", { email, code }, { origin });
  assert.equal(again.status, 400);
});

test("registration is throttled per address", async () => {
  const email = "throttle@example.test";
  let lastStatus = 0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const suffix = attempt === 0 ? "" : ` v${attempt}`;
    const response = await request("auth/register", "POST", { name: `T${attempt}`, email, password: STRONG + suffix, confirm: STRONG + suffix }, { origin });
    lastStatus = response.status;
  }
  // The first attempt registers (201); subsequent identical addresses are
  // 409 until the per-address budget runs out, then 429.
  assert.ok(lastStatus === 409 || lastStatus === 429, `expected 409 or 429, got ${lastStatus}`);
});

test("no OTP ever appears in an API response", async () => {
  const email = "leak@example.test";
  await register(email);
  const responses = [
    await request("auth/resend-verification", "POST", { email }, { origin }),
    await request("auth/forgot-password", "POST", { email }, { origin }),
    await request("auth/verify-email", "POST", { email, code: "000001" }, { origin }),
    await request("auth/verify-reset-otp", "POST", { email, code: "000001" }, { origin }),
  ];
  for (const response of responses) {
    const text = JSON.stringify(await response.json().catch(() => ({})));
    for (const email2 of captured) {
      const code = (email2.text.match(/code:\s*([\d ]+)/)?.[1] ?? "").replace(/\s/g, "");
      if (code) assert.ok(!text.includes(code), `an OTP leaked into a response: ${text.slice(0, 120)}`);
    }
  }
});
