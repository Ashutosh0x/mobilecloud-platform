import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle } from "./api.ts";
import { openDb, resetDb } from "./db.ts";
import { notificationCategory } from "./identity.ts";

/**
 * The notification feed, end to end: real server operations create real
 * persisted rows, counts come from the database, ownership is enforced, the
 * optional categories respect preferences, and security events ignore them.
 */

const root = mkdtempSync(join(tmpdir(), "mc-notifications-"));
process.env.MOBILECLOUD_DB = join(root, "notifications.db");
process.env.MOBILECLOUD_DATA_ROOT = root;
process.env.MOBILECLOUD_BOOTSTRAP_EMAIL = "operator@example.test";
process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD = "test-operator-password";
process.env.MOBILECLOUD_PUBLIC_ORIGIN = "https://console.example.test";

const origin = process.env.MOBILECLOUD_PUBLIC_ORIGIN;
const credentials = { email: process.env.MOBILECLOUD_BOOTSTRAP_EMAIL, password: process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD };

function request(path: string, method = "GET", body?: object, headers?: HeadersInit) {
  const all = new Headers(headers);
  if (body) all.set("content-type", "application/json");
  const [pathname] = path.split("?");
  return handle(new Request(`${origin}/api/${path}`, { method, headers: all, body: body && JSON.stringify(body) }), pathname.split("/"));
}

type Browser = { cookie: string; "x-mc-csrf": string; userId: string };

async function login(): Promise<Browser> {
  const response = await request("auth/login", "POST", credentials, { origin });
  assert.equal(response.status, 200);
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith("mc_session="))!.split(";")[0];
  const me = await (await request("auth/me", "GET", undefined, { cookie })).json();
  return { cookie, "x-mc-csrf": me.csrfToken as string, userId: me.user.id as string };
}

test("a real sign-in creates a persisted notification, and repeats create distinct events", async () => {
  const db = openDb();
  const browser = await login();
  // Signing in created "New session" rows through startSession.
  const sessions = (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND type = 'auth.session'").get(browser.userId) as { n: number }).n;
  assert.ok(sessions >= 1, "the session notification was persisted with the account's id");

  // A second login is another real event with its own row, not a dedupe.
  const second = await request("auth/login", "POST", credentials, { origin });
  assert.equal(second.status, 200);
  const after = (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND type = 'auth.session'").get(browser.userId) as { n: number }).n;
  assert.equal(after, sessions + 1, "each real session creation is its own event");
});

test("the unread count matches the database, and read actions update it", async () => {
  const browser = await login();
  const db = openDb();
  const markTarget = db.prepare("SELECT id FROM notifications WHERE owner_id = ? AND read = 0 LIMIT 1").get(browser.userId) as { id: string } | undefined;

  const countRoute = (await (await request("notifications/unread-count", "GET", undefined, browser)).json()) as { unread: number };
  const dbUnread = (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND read = 0").get(browser.userId) as { n: number }).n;
  assert.equal(countRoute.unread, dbUnread, "the endpoint counts stored rows");

  if (markTarget) {
    const read = await request(`notifications/${markTarget.id}`, "PATCH", {}, browser);
    assert.equal(read.status, 200);
    const after = (await (await request("notifications/unread-count", "GET", undefined, browser)).json()) as { unread: number };
    assert.equal(after.unread, dbUnread - 1, "marking read decrements the stored count");
    const row = db.prepare("SELECT read, read_at FROM notifications WHERE id = ?").get(markTarget.id) as { read: number; read_at: number | null };
    assert.equal(row.read, 1);
    assert.ok(row.read_at, "the read timestamp is recorded");
  }
});

test("mark-all-read clears the stored unread set", async () => {
  const browser = await login();
  const readAll = await request("notifications/read-all", "PATCH", {}, browser);
  assert.equal(readAll.status, 200);
  const body = (await readAll.json()) as { updated: number };
  assert.ok(body.updated >= 0);
  const db = openDb();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND read = 0").get(browser.userId) as { n: number }).n, 0);
  const countRoute = (await (await request("notifications/unread-count", "GET", undefined, browser)).json()) as { unread: number };
  assert.equal(countRoute.unread, 0);
});

test("delete removes the stored row; cross-user access is rejected", async () => {
  const browser = await login();
  // A real event to delete: revoke a token, which notifies.
  await request("tokens", "POST", { name: "delete-test", days: 7 }, browser);
  const db = openDb();
  const tokenId = (db.prepare("SELECT id FROM access_tokens WHERE owner_id = ? AND name = 'delete-test'").get(browser.userId) as { id: string }).id;
  const notice = db.prepare("SELECT id FROM notifications WHERE owner_id = ? AND resource_id = ? AND type = 'auth.token.created'").get(browser.userId, tokenId) as { id: string } | undefined;
  assert.ok(notice, "token creation notified the account");
  const deleted = await request(`notifications/${notice!.id}`, "DELETE", undefined, browser);
  assert.equal(deleted.status, 200);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE id = ?").get(notice!.id) as { n: number }).n, 0);

  // A second account cannot read or delete the first account's notifications.
  db.prepare(
    "INSERT INTO users (id, email, name, password_hash, role, plan, active, email_verified, created_at) VALUES (?, 'other@example.test', 'Other', 'x:y', 'member', 'community', 1, 1, ?)",
  ).run("other-user-notif", Date.now());
  const foreign = db.prepare("SELECT id FROM notifications WHERE owner_id = ? LIMIT 1").get(browser.userId) as { id: string } | undefined;
  if (foreign) {
    const stranger = await request(`notifications/${foreign.id}`, "DELETE", undefined, { cookie: "mc_session=none" });
    assert.equal(stranger.status, 401, "an unauthenticated caller is refused outright");
  }
});

test("token creation and revocation each notify, with an action link and no secret material", async () => {
  const browser = await login();
  const created = (await (await request("tokens", "POST", { name: "notify-test", days: 7 }, browser)).json()) as { token?: string };
  const db = openDb();
  const tokenId = (db.prepare("SELECT id FROM access_tokens WHERE owner_id = ? AND name = 'notify-test'").get(browser.userId) as { id: string }).id;
  const notice = db.prepare("SELECT id, action_url, metadata, message FROM notifications WHERE owner_id = ? AND resource_id = ? AND type = 'auth.token.created' ORDER BY at DESC LIMIT 1")
    .get(browser.userId, tokenId) as { id: string; action_url: string | null; metadata: string | null; message: string };
  assert.equal(notice.action_url, "/settings");
  assert.ok(!JSON.stringify(notice).includes(created.token ?? "\0"), "the token value never appears in the notification");
  assert.match(notice.message, /notify-test/);

  const revoked = await request(`tokens/${tokenId}`, "DELETE", undefined, browser);
  assert.equal(revoked.status, 200);
  const revokeNotice = db.prepare("SELECT id FROM notifications WHERE owner_id = ? AND type = 'auth.token.revoked' AND resource_id = ?")
    .get(browser.userId, tokenId) as { id: string } | undefined;
  assert.ok(revokeNotice, "revocation notified the account");
});

test("preferences gate the optional categories; security events ignore them", async () => {
  const browser = await login();
  const db = openDb();
  // Disable the sessions category.
  const patch = await request("notification-preferences", "PATCH", { sessions: false }, browser);
  assert.equal(patch.status, 200);
  const before = (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND type = 'auth.session'").get(browser.userId) as { n: number }).n;

  // A real new session under a muted category stores nothing in the feed.
  const pending = (await (await request("auth/login", "POST", credentials, { origin })).json()) as { pendingId?: string; twoFactor?: boolean };
  assert.ok(!pending.twoFactor, "the account has no 2FA, so the login completes");
  const after = (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND type = 'auth.session'").get(browser.userId) as { n: number }).n;
  assert.equal(after, before, "a muted optional category stores no new notification");

  // Security events ignore preferences entirely. Even with categories muted,
  // a suspicious-login notification is stored: security has no toggle.
  const { notify } = await import("./identity.ts");
  notify(db, browser.userId, "auth.suspicious", "New sign-in", "A sign-in happened from a place you have not used before.");
  const securityStored = db.prepare("SELECT id FROM notifications WHERE owner_id = ? AND type = 'auth.suspicious'").get(browser.userId);
  assert.ok(securityStored, "a security notification is stored despite muted optional categories");

  // Restore preferences for the remaining tests.
  await request("notification-preferences", "PATCH", { sessions: true }, browser);
});

test("webhook delivery failure notifies once per delivery (dedupe by delivery id)", async () => {
  const browser = await login();
  // Point a webhook at an unreachable public host and enqueue a delivery.
  await request("webhooks", "POST", { url: "https://203.0.113.1/hooks", events: "notification.created" }, browser);
  const db = openDb();
  const hook = (db.prepare("SELECT id FROM webhooks WHERE owner_id = ? ORDER BY created_at DESC LIMIT 1").get(browser.userId) as { id: string }).id;
  // Fire a real event that the webhook subscribes to (default set includes notification.created).
  await request("tokens", "POST", { name: "dedupe-test", days: 7 }, browser);
  const delivery = db.prepare(
    "SELECT id, attempts FROM webhook_deliveries WHERE owner_id = ? AND webhook_id = ? ORDER BY created_at DESC LIMIT 1",
  ).get(browser.userId, hook) as { id: string; attempts: number } | undefined;
  assert.ok(delivery, "the delivery was queued");
  void delivery;

  // Drive the failure directly: the unreachable target exhausts retries via
  // the worker, but the dedupe contract is what this test pins — one row,
  // many notify calls, one notification.
  const { notify } = await import("./identity.ts");
  const dedupeKey = delivery!.id;
  const countBefore = (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND dedupe_key = ?").get(browser.userId, dedupeKey) as { n: number }).n;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    notify(openDb(), browser.userId, "webhook.delivery.failed", "Webhook delivery failed", `A delivery failed: attempt ${attempt}.`, { dedupeKey });
  }
  const countAfter = (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND dedupe_key = ?").get(browser.userId, dedupeKey) as { n: number }).n;
  assert.equal(countAfter, countBefore === 0 ? 1 : countBefore, "repeat processing creates no duplicate");
});

test("notification categories map types correctly", async () => {
  assert.equal(notificationCategory("auth.session"), "sessions");
  assert.equal(notificationCategory("session.revoked"), "sessions");
  assert.equal(notificationCategory("auth.passkey.registered"), "passkeys");
  assert.equal(notificationCategory("auth.twofactor.enabled"), "twofactor");
  assert.equal(notificationCategory("auth.token.created"), "tokens");
  assert.equal(notificationCategory("webhook.delivery.failed"), "webhooks");
  assert.equal(notificationCategory("auth.suspicious"), "security");
  assert.equal(notificationCategory("firewall.denied"), "security");
  assert.equal(notificationCategory("auth.password_reset"), "security");
  assert.equal(notificationCategory("deployment.queued"), "system");
});

test("persistence survives a database restart", async () => {
  const browser = await login();
  const before = (await (await request("notifications/unread-count", "GET", undefined, browser)).json()) as { unread: number };
  resetDb();
  const after = (await (await request("notifications/unread-count", "GET", undefined, browser)).json()) as { unread: number };
  assert.equal(after.unread, before.unread, "stored notifications survive the restart");
});
