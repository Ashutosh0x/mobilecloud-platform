import { randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { countCredentials } from "./passkey.ts";
import { hashPassword, newId, tokenHash, verifyPassword } from "./db.ts";
import { publish, tx } from "./events.ts";

const GATE = "mc_gate";

export type NotifyOptions = {
  /** The related resource (credential id, session id, delivery id…). */
  resourceId?: string;
  /** Safe, non-sensitive context: never codes, secrets, or token values. */
  metadata?: Record<string, unknown>;
  /** Console route the notification links to. */
  actionUrl?: string;
  /**
   * Idempotency: a second notification with the same key for the same
   * account is a duplicate (a retried delivery, a repeated event pass) and
   * is skipped rather than shown twice.
   */
  dedupeKey?: string;
};

/** The preference category a notification type belongs to. */
export function notificationCategory(type: string): "sessions" | "passkeys" | "twofactor" | "tokens" | "webhooks" | "security" | "system" {
  if (type.startsWith("auth.session") || type.startsWith("session.")) return "sessions";
  if (type.startsWith("auth.passkey")) return "passkeys";
  if (type.startsWith("auth.twofactor") || type.startsWith("auth.totp")) return "twofactor";
  if (type.startsWith("auth.token")) return "tokens";
  if (type.startsWith("webhook.")) return "webhooks";
  if (type.startsWith("auth.suspicious") || type.startsWith("firewall.") || type.startsWith("auth.password_reset")) return "security";
  return "system";
}

/** Reads the account's preferences; absent rows mean every category is on. */
export function notificationPreferences(db: DatabaseSync, owner: string) {
  const row = db.prepare(
    "SELECT sessions, passkeys, twofactor, tokens, webhooks, system FROM notification_preferences WHERE user_id = ?",
  ).get(owner) as Record<string, number> | undefined;
  return {
    sessions: row ? row.sessions === 1 : true,
    passkeys: row ? row.passkeys === 1 : true,
    twofactor: row ? row.twofactor === 1 : true,
    tokens: row ? row.tokens === 1 : true,
    webhooks: row ? row.webhooks === 1 : true,
    system: row ? row.system === 1 : true,
    // Security notifications are mandatory: they are always delivered and
    // have no preference toggle anywhere in the product.
    security: true,
  };
}

export function notify(db: DatabaseSync, owner: string, type: string, title: string, message: string, options: NotifyOptions = {}) {
  const category = notificationCategory(type);
  // Optional categories respect the account's preferences; security events
  // are always persisted regardless of any toggle.
  if (category !== "security") {
    const prefs = db.prepare(
      `SELECT ${category} AS enabled FROM notification_preferences WHERE user_id = ?`,
    ).get(owner) as { enabled: number } | undefined;
    if (prefs && prefs.enabled !== 1) return;
  }
  const insert = () => {
    const id = newId();
    const excerpt = message.slice(0, 500);
    const metadata = options.metadata ? JSON.stringify(options.metadata) : null;
    try {
      db.prepare(
        "INSERT INTO notifications (id, owner_id, type, title, message, read, at, read_at, resource_id, metadata, action_url, dedupe_key) VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, ?)",
      ).run(id, owner, type, title, excerpt, Date.now(), options.resourceId ?? null, metadata, options.actionUrl ?? null, options.dedupeKey ?? null);
    } catch (error) {
      // The partial unique index on (owner, dedupe_key) rejects a duplicate:
      // that is the desired outcome for a retried event, not a failure.
      const err = error as { code?: string; errcode?: number; message?: string };
      const duplicate = err.code === "SQLITE_CONSTRAINT" || err.errcode === 2067
        || /unique constraint/i.test(err.message ?? "");
      if (duplicate) return;
      throw error;
    }
    publish(db, owner, "notification.created", id, {
      id, type, title, message: excerpt,
      resourceId: options.resourceId ?? null,
      actionUrl: options.actionUrl ?? null,
    });
  };
  if (db.isTransaction) insert();
  else tx(db, insert);
  // Deliberately no outbound delivery, even for previously stored endpoints.
  // Re-enable only with a connection-time egress policy and bounded worker.
}

export function listNotifications(db: DatabaseSync, owner: string) {
  return db.prepare(
    `SELECT id, type, title, message, read, at, read_at AS readAt, resource_id AS resourceId,
            metadata, action_url AS actionUrl
     FROM notifications WHERE owner_id = ? ORDER BY at DESC LIMIT 100`,
  ).all(owner).map((row) => {
    const item = row as { id: string; type: string; title: string; message: string; read: number; at: number; readAt: number | null; resourceId: string | null; metadata: string | null; actionUrl: string | null };
    let metadata: Record<string, unknown> | null = null;
    if (item.metadata) {
      try { metadata = JSON.parse(item.metadata) as Record<string, unknown>; } catch { metadata = null; }
    }
    return {
      ...item,
      read: item.read === 1,
      readAt: item.readAt,
      resourceId: item.resourceId,
      metadata,
      actionUrl: item.actionUrl,
    };
  });
}

/** Unread count straight from the database. */
export function unreadNotificationCount(db: DatabaseSync, owner: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE owner_id = ? AND read = 0").get(owner) as { n: number }).n);
}

export function listSessions(db: DatabaseSync, owner: string, currentHash: string | null) {
  return db.prepare(
    "SELECT id, token_hash AS tokenHash, user_agent AS userAgent, created_at AS createdAt, expires_at AS expiresAt FROM sessions WHERE user_id = ? ORDER BY created_at DESC",
  ).all(owner).map((row) => {
    const item = row as { id: string | null; tokenHash: string; userAgent: string | null; createdAt: number | null; expiresAt: number };
    return {
      id: item.id || item.tokenHash,
      userAgent: item.userAgent || "unknown client",
      createdAt: item.createdAt,
      expiresAt: item.expiresAt,
      current: item.tokenHash === currentHash,
    };
  });
}

export function listTokens(db: DatabaseSync, owner: string) {
  return db.prepare(
    "SELECT id, name, prefix, created_at AS createdAt, expires_at AS expiresAt, last_used AS lastUsed FROM access_tokens WHERE owner_id = ? ORDER BY created_at DESC",
  ).all(owner);
}

export function createToken(db: DatabaseSync, owner: string, name: string, days: number) {
  const raw = `mc_${randomBytes(24).toString("hex")}`;
  const expires = Date.now() + days * 86400_000;
  const id = newId();
  db.prepare(
    "INSERT INTO access_tokens (id, owner_id, name, token_hash, prefix, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, owner, name.slice(0, 60), tokenHash(raw), raw.slice(0, 10), Date.now(), expires);
  return { id, token: raw, expiresAt: expires };
}

export function userFromBearer(db: DatabaseSync, header: string | null) {
  if (!header || !/^Bearer mc_[a-f0-9]{48}$/i.test(header)) return null;
  const raw = header.slice("Bearer ".length);
  const now = Date.now();
  const row = db.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.plan, t.id AS tokenId, d.id AS deviceId,
            t.name AS tokenName, t.scope AS tokenScope, t.client_type AS clientType, t.expires_at AS expiresAt
     FROM access_tokens t JOIN users u ON u.id = t.owner_id
     LEFT JOIN connected_devices d ON d.token_id = t.id AND d.owner_id = u.id
     WHERE t.token_hash = ? AND t.expires_at > ? AND u.active = 1 AND (d.id IS NULL OR d.revoked = 0)`,
  ).get(tokenHash(raw), now) as {
    id: string;
    email: string;
    name: string;
    role: string;
    plan: string;
    tokenId: string;
    deviceId: string | null;
    tokenName: string;
    tokenScope: string | null;
    clientType: string | null;
    expiresAt: number;
  } | undefined;
  if (!row) return null;
  const { tokenId, deviceId, tokenName, tokenScope, clientType, expiresAt, ...user } = row;
  try {
    db.prepare("UPDATE access_tokens SET last_used = ? WHERE id = ? AND (last_used IS NULL OR last_used < ?)").run(now, tokenId, now - 60_000);
    if (deviceId) db.prepare("UPDATE connected_devices SET last_active = ? WHERE id = ? AND last_active < ?").run(now, deviceId, now - 60_000);
  } catch { /* Activity is advisory. */ }
  // The scope and class travel with the credential so a caller can tell a
  // full-access CLI token from a read-only API token without a second query.
  return {
    user,
    tokenId,
    deviceId,
    token: {
      id: tokenId,
      name: tokenName,
      scope: tokenScope ?? "api:read",
      client_type: clientType ?? "api",
      expires_at: expiresAt,
    },
  };
}

export function startDevice(db: DatabaseSync) {
  const device = randomBytes(24).toString("hex");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return tx(db, () => {
    const now = Date.now();
    db.prepare("DELETE FROM device_codes WHERE expires_at <= ?").run(now);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join("");
      const userCode = `${code.slice(0, 4)}-${code.slice(4)}`;
      const result = db.prepare(
        "INSERT INTO device_codes (id, device_hash, user_code, status, expires_at) VALUES (?, ?, ?, 'pending', ?) ON CONFLICT(user_code) DO NOTHING",
      ).run(newId(), tokenHash(device), userCode, now + 10 * 60_000);
      if (result.changes) return { deviceCode: device, userCode, expiresIn: 600 };
    }
    throw new Error("No device display code available");
  });
}

export function approveDevice(db: DatabaseSync, owner: string, userCode: string) {
  const result = db.prepare(
    "UPDATE device_codes SET owner_id = ?, status = 'approved' WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
  ).run(owner, userCode.toUpperCase(), Date.now());
  return Number(result.changes) > 0;
}

export function pollDevice(db: DatabaseSync, deviceCode: string) {
  return tx(db, () => {
    const row = db.prepare(
      "SELECT id, owner_id AS ownerId, status, expires_at AS expiresAt FROM device_codes WHERE device_hash = ?",
    ).get(tokenHash(deviceCode)) as { id: string; ownerId: string | null; status: string; expiresAt: number } | undefined;
    if (!row || row.expiresAt <= Date.now() || row.status === "consumed") return { status: "expired" as const };
    if (row.status !== "approved" || !row.ownerId) return { status: "pending" as const };
    const issued = createToken(db, row.ownerId, "device", 30);
    db.prepare("UPDATE device_codes SET status = 'consumed' WHERE id = ?").run(row.id);
    publish(db, row.ownerId, "configuration.updated", issued.id, { resource: "token", id: issued.id });
    return { status: "approved" as const, token: issued.token, expiresAt: issued.expiresAt };
  });
}

export function protectionStatus(db: DatabaseSync, owner: string, cookie: string | null) {
  const hash = db.prepare("SELECT value FROM settings WHERE owner_id = ? AND key = 'protection_hash'").get(owner) as { value: string } | undefined;
  const gate = db.prepare("SELECT value FROM settings WHERE owner_id = ? AND key = 'gate_token'").get(owner) as { value: string } | undefined;
  const required = Boolean(hash?.value);
  const unlocked = required && !!cookie && !!gate?.value && safeEqual(cookie, gate.value);
  return { required, unlocked: required ? unlocked : true };
}

export function setProtection(db: DatabaseSync, owner: string, password: string) {
  const gate = randomBytes(24).toString("hex");
  writeSetting(db, owner, "protection_hash", hashPassword(password));
  writeSetting(db, owner, "gate_token", gate);
  return gate;
}

export function clearProtection(db: DatabaseSync, owner: string) {
  db.prepare("DELETE FROM settings WHERE owner_id = ? AND key IN ('protection_hash', 'gate_token')").run(owner);
}

export function unlockProtection(db: DatabaseSync, owner: string, password: string) {
  const hash = db.prepare("SELECT value FROM settings WHERE owner_id = ? AND key = 'protection_hash'").get(owner) as { value: string } | undefined;
  if (!hash || !verifyPassword(password, hash.value)) return null;
  const gate = randomBytes(24).toString("hex");
  writeSetting(db, owner, "gate_token", gate);
  return gate;
}

export function gateCookie(token: string, maxAge: number, secure = process.env.NODE_ENV === "production") {
  return `${GATE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function readGate(req: Request) {
  const raw = req.headers.get("cookie") ?? "";
  const hits = raw.split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${GATE}=`));
  const token = hits.length === 1 ? hits[0].slice(GATE.length + 1) : null;
  return token && /^[a-f0-9]{48}$/.test(token) ? token : null;
}

export function listWebhooks(db: DatabaseSync, owner: string) {
  return db.prepare(
    "SELECT id, url, events, created_at AS createdAt FROM webhooks WHERE owner_id = ? ORDER BY created_at DESC",
  ).all(owner);
}

export function identityProviders(db?: DatabaseSync, owner?: string) {
  // The Passkeys row reflects the built-in first-party WebAuthn provider: its
  // relying-party id derives from the console origin, so it is available
  // wherever the console itself is. The detail names the account's actual
  // credential count instead of pretending a configuration is missing.
  const passkeyCount = db && owner ? countCredentials(db, owner) : null;
  const passkeyDetail = passkeyCount === null
    ? "First-party WebAuthn on this server: register, sign in, and step up with fingerprint, face or device PIN."
    : passkeyCount === 1
      ? "First-party WebAuthn on this server. 1 passkey registered for this account."
      : `First-party WebAuthn on this server. ${passkeyCount} passkeys registered for this account.`;
  return [
    { name: "Password session", state: "active", detail: "Scrypt password and an httpOnly session cookie on this server." },
    { name: "Personal access tokens", state: "active", detail: "Bearer tokens are stored as SHA-256 hashes and shown once." },
    { name: "Device code", state: "active", detail: "A signed-in browser can approve a code. No password is typed into a shell." },
    { name: "Passkeys", state: "active", detail: passkeyDetail },
    { name: "GitHub, GitLab, Google", state: "unavailable", detail: "No OAuth client id or secret is configured." },
    { name: "SAML and SCIM", state: "unavailable", detail: "No enterprise identity provider is configured." },
    { name: "Magic link email", state: "unavailable", detail: "No SMTP server is configured, so a link would not be delivered." },
    { name: "Mobile push", state: "unavailable", detail: "No APNs or FCM credentials are configured." },
  ];
}

function writeSetting(db: DatabaseSync, owner: string, key: string, value: string) {
  db.prepare(
    "INSERT INTO settings (owner_id, key, value) VALUES (?, ?, ?) ON CONFLICT(owner_id, key) DO UPDATE SET value = excluded.value",
  ).run(owner, key, value);
}

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
