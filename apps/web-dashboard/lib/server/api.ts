import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { basename, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { CSRF_COOKIE, CSRF_HEADER } from "../csrf.ts";
import type { DnsSignal, Domain, DomainLastError, DomainPropagation, HealthSignal, RangeKey, SslSignal, User, VerificationMethod } from "../types.ts";
import { deriveStatus } from "../domain-status.ts";
import { BUILDER_DISABLED, builderConfig, dispatchDeploy, dispatchRollback, probeBuilder } from "./builder.ts";
import { ROLES, hasPermission, normalizeRole, roleFor, viewerMayMutate } from "./rbac.ts";
import { dataRoot, hashPassword, isRetiredPassword, newId, openDb, passwordProblem, tokenHash, verifyPassword } from "./db.ts";
import { RequestError } from "./errors.ts";
import { throttle } from "./throttle.ts";
import { emailTransport, smtpConfigured } from "./email.ts";
import { passwordResetEmail, teamInviteEmail, verificationEmail } from "./email-templates.ts";
import { OTP_PURPOSE, OTP_RESEND_COOLDOWN_MS, OTP_TTL_MS, OtpError, issueOtp, verifyOtp, type OtpPurpose } from "./otp.ts";
import { ecosystemRoute } from "./ecosystem.ts";
import { dnshubRoute, HubError as DnsHubError } from "./dnshub.ts";
import { collectChainHealth } from "./chain-monitor.ts";
import { collectAnalytics, collectHost, collectMetrics } from "./metrics.ts";
import { collectSubsystems } from "./health.ts";
import { cancelGithubRun, dispatchGithubWorkflow, readGithubDeployments } from "./github-deploy.ts";
import {
  approvedRequestOrigin,
  effectiveOrigin,
  isTrustedOrigin,
  parseOrigin,
  relyingPartyId,
  resolveOriginPolicy,
  type OriginPolicy,
} from "./origins.ts";
import { capabilities, clientIp, collectObservability, inspectRequest, isValidIpCidr, listBuilds, listDrives, listFirewallEvents, listRules, listWorkflows, observedJa4, summarizeVitals, trafficSummary } from "./platform.ts";
import { approveDevice, clearProtection, createToken, gateCookie, identityProviders, listNotifications, listSessions, listTokens, listWebhooks, notificationPreferences, notify, pollDevice, protectionStatus, readGate, setProtection, startDevice, unreadNotificationCount, unlockProtection, userFromBearer } from "./identity.ts";
import { assessLoginRisk, geoFor, listAuthEvents, logAuthEvent } from "./audit.ts";
import { listBuilds as listAccountBuilds, readBuild, readBuildEvents, startBuild } from "./builds.ts";
import {
  authorizationUrl,
  beginAuthorization,
  beginDeviceAuthorization,
  consumeAuthorization,
  deleteConnection,
  exchangeCode,
  fetchFile,
  fetchRepositories,
  fetchTree,
  fetchViewer,
  findRepository,
  githubConfig,
  listRepositories,
  ownersForRepository,
  parseWebhookEvent,
  pollDeviceAuthorization,
  readConnection,
  saveConnection,
  syncRepositories,
  verifyWebhookSignature,
} from "./github.ts";
import { approveDeviceCode, authenticateClient, checkScope, createAuthorizationCode, createClient, deleteClient, denyDeviceCode, findClient, findDeviceCode, listClients, OAuthError, redeemAuthorizationCode, redeemDeviceCode, refreshTokens, startDeviceGrant, updateClient, type OAuthClient, type TokenPair } from "./oauth.ts";
import { decodeJwtPayload, deliverBackchannelLogout, discovery, ensureSigningKey, issuer as issuerId, issueIdToken, issueLogoutToken, jwks as signingJwks, revokeToken as revokeOAuthToken, rotateSigningKey, userClaims } from "./oidc.ts";
import { consentFor, hasConsentFor, listConsents, recordConsent, revokeConsent } from "./consent.ts";
import { buildMetadata as buildSamlMetadata, buildResponse as buildSamlResponse, createServiceProvider, deleteServiceProvider, findServiceProvider, listServiceProviders, parseAuthnRequest, samlConfig } from "./saml.ts";
import { authenticateScim, createGroup, createScimToken, createUser, deleteGroup, deleteUser, getGroup, getUser, listGroups, listScimTokens, listUsers, patchGroup, patchUser, replaceUser, revokeScimToken, ScimError, serviceProviderConfig } from "./scim.ts";
import { beginAuthentication, beginRegistration, countCredentials, deleteCredential, finishAuthentication, finishRegistration, listCredentials, PasskeyError, renameCredential, verifyAssertion } from "./passkey.ts";
import { createStepUp, StepUpError, verifyStepUp } from "./stepup.ts";
import { approveQrLogin, consumeQrLogin, createQrLogin, denyQrLogin, QrLoginError, qrLoginStatus, scanQrLogin } from "./qrlogin.ts";
import { createSession, listAccountSessions, type ClientType } from "./sessions.ts";
import { EVENT_TYPES, changesSince, latestSeq, publish, snapshot, tx } from "./events.ts";
import { collectUsage, quotaBreach, quotaMessage, record as recordUsage } from "./metering.ts";
import { FunctionError, RUNTIME_DISABLED, validateSource } from "./runtime.ts";
import { executeFunctionAsync, runtimeEnabled } from "./isolate.ts";
import { deliverableHost, listDeliveries } from "./webhook.ts";
import { parseSteps, runWorkflow } from "./workflows.ts";
import {
  insertAttestation,
  parseSignerRegistry,
  porState,
  readAttestationSignatures,
  validateAttestation,
  verifyQuorum,
} from "./por.ts";
import { approveFromBrowser, approvePairing, closePairing, createPairing, expireStale, listDevices, markAwaitingApproval, publicPairing, readPairing, renameDevice, revokeDevice, scanPairing, scanProofMatches, secretMatches } from "./pairing.ts";
import { encodePairingTicket, renderPairingQr } from "./qr.ts";
import { renderLoginQr } from "./qr.ts";
import { beginEnrollment, confirmEnrollment, createPendingLogin, disableTwoFactor, generateRecoveryCodes, totpRequired, totpStatus, TwoFactorError, verifyPendingLogin } from "./twofactor.ts";
import { checkCname, checkTxtToken, detectDnsProvider } from "./dns.ts";
import { validateHostname } from "./domain-validation.ts";

const COOKIE = "mc_session";
const WEEK = 7 * 24 * 3600 * 1000;

/** Port the realtime gateway listens on; advertised through `GET /api/health`. */
function realtimePort(): number {
  const raw = Number(process.env.MOBILECLOUD_REALTIME_PORT ?? 3211);
  return Number.isFinite(raw) && raw > 0 ? raw : 3211;
}

type Authentication =
  | {
      user: User;
      via: "bearer";
      tokenId: string;
      deviceId: string | null;
      token: { id: string; name: string; scope: string; client_type: string; expires_at: number };
    }
  | { user: User; via: "cookie"; hash: string; csrf: string; deviceId: string | null; createdAt: number | null };

export { RequestError };

function json(body: unknown, status = 200, headers?: Headers) {
  const h = headers ?? new Headers();
  h.set("content-type", "application/json");
  h.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: h });
}

/**
 * Answers a consent decision.
 *
 * A browser form submits a normal navigation and wants the 302; the console's
 * own consent page calls this endpoint with `accept: application/json` and
 * navigates itself, which keeps the authorization code out of a fetch response
 * the page cannot read across origins.
 */
function consentRedirect(req: Request, target: string) {
  if ((req.headers.get("accept") ?? "").toLowerCase().includes("application/json")) {
    return json({ redirect: target }, 200);
  }
  return new Response(null, { status: 302, headers: { location: target } });
}

/** Client credentials from the HTTP Basic header (RFC 6749 §2.3.1). */
function clientCredentials(req: Request): { id: string; secret: string } | null {
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator <= 0) return null;
    return {
      id: decodeURIComponent(decoded.slice(0, separator)),
      secret: decodeURIComponent(decoded.slice(separator + 1)),
    };
  } catch {
    return null;
  }
}

/** Authenticates a client or fails the token request with `invalid_client`. */
function requireClient(db: DatabaseSync, clientId: string, secret: string | null): OAuthClient {
  if (!clientId) throw new OAuthError(401, "invalid_client", "A client_id is required.");
  const client = authenticateClient(db, clientId, secret);
  if (!client) throw new OAuthError(401, "invalid_client", "Client authentication failed.");
  return client;
}

/** The token response shared by every grant, with an ID token when one was issued. */
function oauthJson(pair: TokenPair, idToken?: string | null) {
  return {
    response: json({
      access_token: pair.accessToken,
      token_type: pair.tokenType,
      expires_in: pair.expiresIn,
      refresh_token: pair.refreshToken,
      scope: pair.scope,
      ...(idToken ? { id_token: idToken } : {}),
    }),
    status: 200,
    owner: null,
  };
}

/** OIDC access tokens are short lived; the CLI keeps its own hour. */
function oidcAccessTtl(): number {
  const raw = Number(process.env.MOBILECLOUD_OIDC_ACCESS_TTL);
  return Number.isFinite(raw) && raw >= 60_000 ? Math.floor(raw) : 15 * 60_000;
}

/** The client fields safe to show an operator: never the secret hash. */
function publicClient(client: OAuthClient) {
  return {
    client_id: client.id,
    name: client.name,
    redirect_uris: client.redirectUris,
    post_logout_redirect_uris: client.postLogoutRedirectUris,
    scopes: client.scopes,
    grant_types: client.grantTypes,
    public: client.public,
    backchannel_logout_uri: client.backchannelLogoutUri,
  };
}

function scimResponse(body: unknown, status = 200) {
  const headers = new Headers({ "content-type": "application/scim+json", "cache-control": "no-store" });
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}

function scimList(page: { totalResults: number; startIndex: number; itemsPerPage: number; Resources: unknown[] }) {
  return { schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"], ...page };
}

function scimError(status: number, detail: string, scimType?: string) {
  return {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
    detail,
    status: String(status),
    ...(scimType ? { scimType } : {}),
  };
}

function publicOrigin(): string | null {
  try {
    const url = new URL(process.env.MOBILECLOUD_PUBLIC_ORIGIN ?? "");
    const schemeAllowed = url.protocol === "https:" || (process.env.NODE_ENV !== "production" && url.protocol === "http:");
    return schemeAllowed && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The trusted-origin policy for this deployment.
 *
 * It is read from the environment and cached for a second. The cache key is
 * the configuration itself, so a changed environment takes effect at once
 * rather than after the cache expires.
 */
let policyCache: { key: string; at: number; policy: OriginPolicy } | null = null;

function originPolicyKey(): string {
  return [
    process.env.NODE_ENV ?? "",
    process.env.MOBILECLOUD_PUBLIC_ORIGIN ?? "",
    process.env.MOBILECLOUD_TRUSTED_ORIGINS ?? "",
    process.env.PORT ?? "",
  ].join("\u0000");
}

function originPolicy(): OriginPolicy {
  const key = originPolicyKey();
  const now = Date.now();
  if (policyCache && policyCache.key === key && now - policyCache.at < 1000) return policyCache.policy;
  const policy = resolveOriginPolicy(process.env);
  policyCache = { key, at: now, policy };
  return policy;
}

function secureCookie(req: Request): boolean {
  if (process.env.NODE_ENV === "production") return true;
  if (publicOrigin()?.startsWith("https://") === true) return true;
  // An approved HTTPS origin — a tunnel, for example — is a secure origin
  // even though the console itself is listening on plain HTTP behind it.
  const policy = originPolicy();
  const origin = effectiveOrigin(req, policy);
  if (origin?.startsWith("https://")) return true;
  return new URL(req.url).protocol === "https:";
}

function cookieHeader(req: Request, token: string, maxAge: number) {
  return `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secureCookie(req) ? "; Secure" : ""}`;
}

function readCookie(req: Request, name = COOKIE): string | null {
  const hits = (req.headers.get("cookie") ?? "").split(";").map((p) => p.trim()).filter((p) => p.startsWith(`${name}=`));
  if (hits.length !== 1) return null;
  const token = hits[0].slice(name.length + 1);
  return /^[a-f0-9]{64}$/.test(token) ? token : null;
}

// Reuse the native client's session cookie jar, but a scan capability is
// neither a login token (different value format) nor sent outside this ticket.
function pairingCookie(req: Request, id: string, proof: string, maxAge: number) {
  return `${COOKIE}=${proof}; HttpOnly; Path=/api/device/pairing/${id}; SameSite=Strict; Max-Age=${maxAge}${secureCookie(req) ? "; Secure" : ""}`;
}

// The QR login poll cookie binds the challenge to the browser that started it.
// It is HttpOnly, scoped to the QR API, and separate from the session cookie.
const QR_POLL_COOKIE = "mc_qr_poll";
function qrPollCookie(req: Request, id: string, secret: string, maxAge: number) {
  return `${QR_POLL_COOKIE}=${id}.${secret}; HttpOnly; Path=/api/auth/qr-login; SameSite=Strict; Max-Age=${maxAge}${secureCookie(req) ? "; Secure" : ""}`;
}
function readQrPollCookie(req: Request): string | null {
  const hits = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${QR_POLL_COOKIE}=`));
  if (hits.length !== 1) return null;
  const value = hits[0].slice(QR_POLL_COOKIE.length + 1);
  return /^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(value) ? value : null;
}

function readScanProof(req: Request): string | null {
  const hits = (req.headers.get("cookie") ?? "").split(";").map((p) => p.trim()).filter((p) => /^mc_session=scan_[a-f0-9]{64}$/.test(p));
  return hits.length === 1 ? hits[0].slice(COOKIE.length + 1) : null;
}

/** The browser echoes this session-bound token; native clients can read auth/me. */
function csrfCookieHeader(req: Request, token: string, maxAge: number) {
  return `${CSRF_COOKIE}=${token}; Path=/; SameSite=Lax; Max-Age=${maxAge}${secureCookie(req) ? "; Secure" : ""}`;
}

/** Constant-time string comparison over equal-length byte arrays. */
function timingSafeEq(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * The origin check for a state-changing request.
 *
 * The browser's `Origin` header may only *select* an origin the operator
 * approved; it can never create trust. The approved set lives in
 * `lib/server/origins.ts` and comes from the environment alone, so a forged
 * `Host` or `X-Forwarded-Host` header changes nothing.
 *
 * The user-facing message is deliberately vague — it must not tell an
 * attacker which origins are accepted. The structured diagnostic below carries
 * the detail for the operator.
 */
function requireOrigin(req: Request): void {
  const origin = req.headers.get("origin");
  const policy = originPolicy();
  // A request without an Origin header is a native client (the CLI), a
  // same-origin navigation or a GET. Those are allowed.
  if (origin !== null && !isTrustedOrigin(origin, policy)) {
    logOriginRejection(req, origin, policy, "origin_not_trusted");
    throw new RequestError(403, ORIGIN_REJECTED_MESSAGE);
  }
  // A cross-site request is refused even when the origin header is absent:
  // `Origin: null` (a sandboxed frame) must not be treated as same-origin.
  if (req.headers.get("sec-fetch-site") === "cross-site") {
    logOriginRejection(req, origin, policy, "cross_site_request");
    throw new RequestError(403, ORIGIN_REJECTED_MESSAGE);
  }
}

/** What the browser is told. The detail belongs in the log, not in the page. */
const ORIGIN_REJECTED_MESSAGE =
  "Unable to verify this sign-in request. Please refresh the page and try again. If the problem persists, contact support.";

/**
 * The path a request was aimed at, for diagnostics.
 *
 * It is derived from the request URL's path only. The host is deliberately
 * left out: a log line must not record an attacker-supplied hostname.
 */
function requestRoute(req: Request): string {
  try {
    return new URL(req.url).pathname.slice(0, 180);
  } catch {
    return "unknown";
  }
}

/**
 * A structured diagnostic for a rejected origin.
 *
 * It records the route, the observed origin, the configuration identifier and
 * the environment. It never records a password, a token, a cookie, a
 * challenge or a credential.
 */
function logOriginRejection(req: Request, origin: string | null, policy: ReturnType<typeof originPolicy>, category: string): void {
  console.warn(JSON.stringify({
    at: new Date().toISOString(),
    level: "warn",
    service: "identity",
    category: "origin_rejected",
    reason: category,
    route: requestRoute(req),
    observedOrigin: origin,
    expectedOrigin: policy.canonical,
    trustedOriginCount: policy.trusted.length,
    environment: process.env.NODE_ENV ?? "development",
    correlationId: req.headers.get("x-correlation-id") ?? randomUUID(),
  }));
}

function requireCsrf(req: Request, auth: Authentication | null): void {
  if (auth?.via !== "cookie" || req.method === "GET" || req.method === "HEAD") return;
  const header = req.headers.get(CSRF_HEADER);
  if (!header || !timingSafeEq(header, auth.csrf)) throw new RequestError(403, "The CSRF token is missing or invalid");
}

function authenticate(req: Request, db: DatabaseSync): Authentication | null {
  const authorization = req.headers.get("authorization");
  if (authorization !== null) {
    const bearer = userFromBearer(db, authorization);
    return bearer ? { ...bearer, via: "bearer" } : null;
  }
  const token = readCookie(req);
  if (!token) return null;
  const hash = tokenHash(token);
  const now = Date.now();
  const row = db.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.plan, s.csrf, s.device_id AS deviceId, s.created_at AS createdAt
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND s.csrf IS NOT NULL AND u.active = 1
       AND (s.device_id IS NULL OR EXISTS (
         SELECT 1 FROM connected_devices d JOIN access_tokens t ON t.id = d.token_id AND t.owner_id = d.owner_id
         WHERE d.id = s.device_id AND d.owner_id = s.user_id AND d.revoked = 0 AND t.expires_at > ?
       ))`,
  ).get(hash, now, now) as (User & { csrf: string; deviceId: string | null; createdAt: number | null }) | undefined;
  if (!row) return null;
  const { csrf, deviceId, createdAt, ...user } = row;
  return { user, csrf, hash, via: "cookie", deviceId, createdAt };
}

function requireRecentLogin(auth: Authentication) {
  // A bearer credential is presented on every request, so there is no older
  // cookie session to re-confirm. Its scope is checked by bearerMayWrite.
  if (auth.via === "bearer") return;
  if (auth.deviceId || !auth.createdAt || Date.now() - auth.createdAt > 15 * 60_000) {
    throw new RequestError(403, "Sign in again with your password to perform this action");
  }
}

/**
 * The mutations a CLI bearer token may perform.
 *
 * Bearer tokens stay read-only by default: a leaked API token should not be
 * able to change the account. A token issued with the `cli:full` scope is
 * different — it is the credential `mobilecloud login` just created, and the
 * CLI is expected to manage the very sessions and devices it belongs to. Only
 * that narrow set of routes is writable; everything else still requires a
 * cookie session with CSRF.
 */
function bearerMayWrite(auth: Authentication, method: string, parts: string[]): boolean {
  if (auth.via !== "bearer") return true;
  if (!auth.token.scope.split(/\s+/).includes("cli:full")) return false;
  if (method === "POST" && parts[0] === "auth" && parts[1] === "logout") return true;
  if (method === "POST" && parts[0] === "auth" && parts[1] === "refresh") return true;
  if (method === "DELETE" && parts[0] === "devices" && parts[1] !== undefined) return true;
  return method === "DELETE" && parts[0] === "auth" && parts[1] === "sessions" && parts[2] !== undefined;
}

function log(ownerId: string, level: "info" | "warn" | "error", source: string, message: string) {
  try {
    openDb().prepare("INSERT INTO logs (id, owner_id, level, source, message, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(newId(), ownerId, level, source, message.slice(0, 500), Date.now());
  } catch {
    console.warn("Control-plane activity log write failed");
  }
}

function record(ownerId: string | null, path: string, status: number, started: number, req: Request, requestId: string) {
  const attribution = clientIp(req);
  openDb().prepare(
    "INSERT INTO requests (id, owner_id, path, status, duration_ms, at, user_agent, host, ja4, ip, ip_source, method, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    newId(),
    ownerId,
    path,
    status,
    Date.now() - started,
    Date.now(),
    req.headers.get("user-agent")?.slice(0, 180) ?? null,
    req.headers.get("host"),
    observedJa4(req),
    attribution.address,
    // null unless the address came from the trusted ingress: analytics can
    // then distinguish a trusted observation from an unattributed one.
    attribution.source,
    req.method.slice(0, 16),
    requestId,
  );
}

function safeSlug(input: string, label: string) {
  const name = input.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
  if (!name || name.length > 48) throw new RequestError(400, `${label} must be 1-48 letters, numbers, or hyphens`);
  return name;
}

const EMAIL_PATTERN = /^[^\s@<>,;"\\]+@[^\s@<>,;"\\]+$/;

/** Validates a submitted address; every auth endpoint shares this exact rule. */
function requireEmail(value: unknown): string {
  const email = str(value).toLowerCase();
  if (email.length > 254 || /[\x00-\x1f\x7f]/.test(email) || !EMAIL_PATTERN.test(email)) {
    throw new RequestError(400, "Enter a valid email address");
  }
  return email;
}

const OTP_TTL_MINUTES = Math.round(OTP_TTL_MS / 60_000);

/**
 * Generates an OTP, emails it, and reports the timing the client may show.
 *
 * Fail-closed on configuration: without a transport the request is refused
 * with an explicit error before any account state changes, so the console
 * never reports a code that did not leave the building. A delivery failure
 * after generation invalidates the issued code and surfaces as a 502 whose
 * detail stays in the log — never the code, never the message body.
 */
async function sendOtpEmail(
  db: DatabaseSync,
  input: { email: string; purpose: OtpPurpose; userId: string | null },
): Promise<{ expiresInMs: number; resendAfterMs: number }> {
  const transport = emailTransport();
  if (!transport) {
    throw new RequestError(
      503,
      "Email delivery is not configured on this server, so a verification code cannot be sent. An operator must set MOBILECLOUD_SMTP_URL.",
    );
  }
  const { code } = issueOtp(db, { email: input.email, purpose: input.purpose, userId: input.userId });
  const branded = input.purpose === OTP_PURPOSE.verifyEmail
    ? verificationEmail(code, OTP_TTL_MINUTES)
    : passwordResetEmail(code, OTP_TTL_MINUTES);
  try {
    await transport.send({ to: input.email, subject: branded.subject, text: branded.text, html: branded.html });
  } catch (error) {
    // Burn the unusable code and record the failure without its content.
    db.prepare(
      "UPDATE email_otps SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL",
    ).run(Date.now(), input.email, input.purpose);
    console.warn(JSON.stringify({
      at: new Date().toISOString(),
      level: "warn",
      service: "identity",
      category: "email_delivery_failed",
      purpose: input.purpose,
      reason: error instanceof Error ? error.message : "unknown",
    }));
    throw new RequestError(502, "The verification email could not be sent. Try again in a moment.");
  }
  logAuthEvent(db, {
    userId: input.userId,
    eventType: "auth.email.verification_sent",
    clientType: "web",
    credentialType: "otp",
    outcome: "success",
    metadata: { purpose: input.purpose },
  });
  return { expiresInMs: OTP_TTL_MS, resendAfterMs: OTP_RESEND_COOLDOWN_MS };
}

/** Resolves the active account for an address, or throws the non-committal auth error. */
function requireActiveUser(db: DatabaseSync, email: string): { id: string; email_verified: number } {
  const row = db.prepare("SELECT id, email_verified, active FROM users WHERE email = ?").get(email) as
    | { id: string; email_verified: number; active: number }
    | undefined;
  // The same message an invalid code produces: the response must not say
  // whether the address exists.
  if (!row || row.active !== 1) throw new RequestError(400, "This code is not valid. Request a new one.");
  return { id: row.id, email_verified: row.email_verified };
}

/** Maps the typed OTP failures onto the audit trail, then rethrows. */
function auditOtpFailure(db: DatabaseSync, email: string, purpose: OtpPurpose, error: unknown, userId: string | null = null): void {
  if (!(error instanceof OtpError)) return;
  logAuthEvent(db, {
    userId,
    eventType: "auth.email.verification_failed",
    clientType: "web",
    credentialType: "otp",
    outcome: "failure",
    failureReason: error.kind,
    metadata: { purpose, email_domain: email.split("@")[1] ?? "" },
  });
}

/** Event types a new webhook receives until the owner narrows them. */
const DEFAULT_WEBHOOK_EVENTS = "deployment.*,build.*,notification.created,account.updated";

/** Validates an event subscription (comma-separated string or array). `foo.*` is a family match. */
function subscription(raw: unknown): string {
  const tokens = (Array.isArray(raw) ? raw.map(str) : str(raw).split(",")).map((token) => token.trim()).filter(Boolean);
  if (!tokens.length) return DEFAULT_WEBHOOK_EVENTS;
  if (tokens.length > 16) throw new RequestError(400, "A webhook may subscribe to at most 16 event types");
  for (const token of tokens) {
    if (token === "*") continue;
    if (token.endsWith(".*")) {
      const prefix = token.slice(0, -1);
      if (!(EVENT_TYPES as readonly string[]).some((type) => type.startsWith(prefix))) {
        throw new RequestError(400, `${token} does not match any event family`);
      }
      continue;
    }
    if (!(EVENT_TYPES as readonly string[]).includes(token)) throw new RequestError(400, `${token} is not an event type`);
  }
  return tokens.join(",");
}

function requireJson(req: Request) {
  const type = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json" && type !== "application/scim+json") {
    throw new RequestError(415, "Content-Type must be application/json");
  }
}

async function body(req: Request, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  requireJson(req);
  if (Number(req.headers.get("content-length")) > maxBytes) throw new RequestError(413, "Request body is too large");
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new RequestError(413, "Request body is too large");
      }
      chunks.push(value);
    }
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* rejected below */ }
  throw new RequestError(400, "Provide a valid JSON object");
}

/**
 * Reads the request body as text.
 *
 * A webhook signature is computed over the exact bytes GitHub sent, so the
 * body has to be read raw rather than parsed and re-serialised.
 */
async function rawBody(req: Request, maxBytes = 1024 * 1024): Promise<string> {
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new RequestError(413, "Request body is too large");
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

/** Parses JSON without throwing; anything malformed becomes null. */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function str(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

/** A JSON array of strings, dropping blanks and non-strings. */
function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => str(entry)).filter(Boolean) : [];
}

/**
 * Reads request parameters from either a JSON object or a form body.
 *
 * OIDC token, revocation, and logout endpoints receive
 * `application/x-www-form-urlencoded`; the console and CLI use JSON. Accepting
 * both in one parser keeps the endpoints standard without a second code path.
 */
async function parameters(req: Request, maxBytes = 16 * 1024): Promise<Record<string, unknown>> {
  const type = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return body(req, maxBytes);
  if (Number(req.headers.get("content-length")) > maxBytes) throw new RequestError(413, "Request body is too large");
  // Stream with a hard cap; req.text() would allocate the whole body first and
  // let an unauthenticated token request exhaust memory before the check.
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new RequestError(413, "Request body is too large");
      }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks, length).toString("utf8");
  const result: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    if (key in result) throw new RequestError(400, `The ${key} parameter appears more than once`);
    result[key] = value;
  }
  return result;
}

function originOf(req: Request) {
  const policy = originPolicy();
  // The approved origin of *this* request when the browser is on one of the
  // approved origins, otherwise the canonical origin. An unapproved origin is
  // never used to build a URL: a forged Host header cannot redirect a user.
  const approved = effectiveOrigin(req, policy);
  if (approved) return approved;
  if (policy.production) throw new RequestError(503, "Configure the public HTTPS origin before starting pairing");
  // Development without a configured origin: the loopback address of this
  // console, never a host taken from the request.
  const port = Number(process.env.PORT ?? 3210);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new RequestError(503, "Configure the public origin before starting pairing");
  }
  return `http://127.0.0.1:${port}`;
}

/** Turns a pairing state-machine reason into something a user can act on. */
function pairingError(reason: string) {
  switch (reason) {
    case "unknown_session":
    case "invalid_secret":
      return "This QR code is not valid. Ask the dashboard to show a new one.";
    case "expired":
      return "This QR code has expired. QR codes are valid for two minutes.";
    case "closed":
      return "This pairing was cancelled on the dashboard.";
    case "already_connected":
      return "This QR code was already used. If the phone did not receive its session, revoke the linked device and start a new pairing.";
    case "already_approved":
      return "This QR code was already approved. Ask the dashboard to show a new one.";
    case "not_approved":
      return "This pairing has not been approved on the dashboard yet.";
    case "account_mismatch":
      return "This QR code belongs to a different account.";
    default:
      return "This pairing could not be completed. Try again from the dashboard.";
  }
}

/** A repository URL must look like a git remote the builder can clone. */
function isGitUrl(value: string) {
  try {
    const url = new URL(value);
    return value.length <= 2048 && url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search && url.pathname !== "/";
  } catch {
    return false;
  }
}

const NO_REPO_NOTE = "No repository is configured for this project. Connect a repository before deploying.";

/** Records a deployment row and publishes `deployment.updated` atomically. */
function recordDeployment(
  db: DatabaseSync,
  owner: string,
  project: { id: string; name: string },
  status: string,
  note: string,
) {
  const id = newId();
  tx(db, () => {
    db.prepare(
      "INSERT INTO deployments (id, owner_id, project_id, status, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, owner, project.id, status, note, Date.now());
    publish(db, owner, "deployment.updated", id, { id, projectId: project.id, project: project.name, status, note });
  });
  return id;
}

/** Records a build row and publishes `build.updated` atomically. */
function recordBuild(
  db: DatabaseSync,
  owner: string,
  project: { id: string; name: string },
  target: string,
  status: string,
  note: string,
) {
  const id = newId();
  tx(db, () => {
    db.prepare(
      "INSERT INTO builds (id, owner_id, project_id, target, status, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(id, owner, project.id, target, status, note, Date.now());
    publish(db, owner, "build.updated", id, { id, projectId: project.id, project: project.name, target, status, note });
  });
  return id;
}

export async function handle(req: Request, parts: string[]): Promise<Response> {
  const started = Date.now();
  const requestId = newId();
  const path = parts.join("/");
  let owner: string | null = null;
  let status = 200;
  try {
    const result = await route(req, parts, requestId);
    owner = result.owner;
    status = result.status;
    return new Response(result.response.body, { status: result.status, headers: result.response.headers });
  } catch (error) {
    // Known error shapes carry their own status; a `{ status }`-stamped Error
    // (the ecosystem validation pattern) is honored the same way.
    const stamped = error instanceof Error && typeof (error as { status?: unknown }).status === "number";
    const known = error instanceof RequestError || error instanceof FunctionError || error instanceof OtpError || error instanceof TwoFactorError || error instanceof DnsHubError || stamped;
    status = known ? ((error as { status: number }).status) : 500;
    if (status === 500) console.warn("Unexpected control-plane request failure");
    const message = known ? (error as Error).message : "Request failed";
    const code = error instanceof RequestError ? error.code : null;
    const retryAfterMs = error instanceof OtpError ? error.retryAfterMs : null;
    const headers = retryAfterMs ? new Headers({ "retry-after-ms": String(retryAfterMs) }) : undefined;
    return json(code ? { error: message, code } : { error: message }, status, headers);
  } finally {
    if (owner && path !== "events" && path !== "health") {
      try { record(owner, `/${path}`.slice(0, 180), status, started, req, requestId); }
      catch { console.warn("Control-plane request telemetry write failed"); }
    }
  }
}

async function route(req: Request, parts: string[], requestId: string): Promise<{ response: Response; status: number; owner: string | null }> {
  const method = req.method;
  const key = `${method} ${parts.join("/")}`;
  if (method !== "GET" && method !== "HEAD") requireOrigin(req);
  if (key === "POST auth/signup") throw new RequestError(403, "Public registration is disabled. Contact your MobileCloud operator.");
  if (key === "GET health") {
    return {
      response: json({
        service: "MobileCloud",
        apiVersion: 1,
        status: "ok",
        environment: process.env.NODE_ENV ?? "development",
        time: new Date().toISOString(),
        // Registration is open exactly when its verification email can
        // actually be delivered; without SMTP the endpoint refuses honestly.
        signupEnabled: smtpConfigured(),
        realtime: {
          transport: "websocket",
          path: "/api/realtime",
          port: realtimePort(),
          url: publicOrigin()?.replace(/^http/, "ws")?.concat("/api/realtime") ?? null,
          fallback: "/api/sync/changes",
          schemaVersion: 1,
        },
      }),
      status: 200,
      owner: null,
    };
  }
  const db = openDb();

  // Container liveness and readiness probes. Readiness is deliberately
  // fail-closed: the instance should not receive identity traffic until the
  // database, issuer configuration and signing key are all usable.
  if (key === "GET health/live") {
    return { response: json({ status: "ok" }), status: 200, owner: null };
  }
  if (key === "GET health/ready") {
    const checks = { database: false, issuer: false, signing_key: false };
    try {
      db.prepare("SELECT 1").get();
      checks.database = true;
      issuerId(originOf(req));
      checks.issuer = true;
      ensureSigningKey(db);
      checks.signing_key = true;
    } catch { /* reported through the checks below */ }
    const ready = Object.values(checks).every(Boolean);
    return {
      response: json({ status: ready ? "ready" : "not_ready", checks, at: new Date().toISOString() }, ready ? 200 : 503),
      status: ready ? 200 : 503,
      owner: null,
    };
  }

  if (key === "POST auth/login") {
    const input = await body(req, 4096);
    const email = str(input.email).toLowerCase();
    const password = str(input.password);
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email) || password.length < 8 || password.length > 256) {
      throw new RequestError(400, "A valid email and password are required");
    }
    throttle("login", email);
    const row = db.prepare("SELECT id, password_hash, locked_until, active, email_verified FROM users WHERE email = ?").get(email) as
      { id: string; password_hash: string; locked_until: number | null; active: number; email_verified: number } | undefined;
    // Run the same costly verifier for missing and reset-required accounts.
    const stored = row?.password_hash.includes(":") ? row.password_hash : `${"0".repeat(32)}:${"0".repeat(64)}`;
    if (!verifyPassword(password, stored) || !row || isRetiredPassword(password) || row.active !== 1) {
      logAuthEvent(db, {
        userId: row?.id ?? null,
        eventType: "auth.login.failed",
        clientType: "web",
        credentialType: "password",
        ipAddress: requestIp(req),
        userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
        geo: geoFor(requestIp(req)),
        outcome: "failure",
        failureReason: "invalid_credentials",
      });
      if (row) lockIfRepeatedFailures(db, row.id);
      throw new RequestError(401, "Email or password is wrong");
    }
    if (row.locked_until && row.locked_until > Date.now()) {
      throw new RequestError(429, "Too many failed attempts. Try again later.");
    }
    const risk = assessLoginRisk(db, {
      userId: row.id,
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      geo: geoFor(requestIp(req)),
      credentialType: "password",
      timezone: userTimezone(db, row.id),
    });
    if (risk.action === "block" || risk.action === "require_additional_factor") {
      logAuthEvent(db, {
        userId: row.id,
        eventType: "auth.login.failed",
        clientType: "web",
        credentialType: "password",
        ipAddress: requestIp(req),
        geo: geoFor(requestIp(req)),
        outcome: "suspicious",
        failureReason: risk.action === "block" ? "risk_blocked" : "risk_step_up_required",
        riskScore: risk.riskScore,
        metadata: { factors: risk.factors },
      });
      throw new RequestError(
        403,
        risk.action === "block"
          ? "This sign-in was blocked because it did not look like your usual sign-in."
          : "Additional verification is required for this sign-in. Sign in from a trusted device or use a passkey.",
      );
    }
    // A self-registered account that never confirmed its address cannot sign
    // in. The code the registration flow sent is still live; the console
    // sends the user to the verification screen where it can also be resent.
    if (row.email_verified !== 1) {
      logAuthEvent(db, {
        userId: row.id,
        eventType: "auth.login.failed",
        clientType: "web",
        credentialType: "password",
        ipAddress: requestIp(req),
        userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
        geo: geoFor(requestIp(req)),
        outcome: "failure",
        failureReason: "email_unverified",
      });
      throw new RequestError(
        403,
        "Your email address is not verified yet. Enter the verification code we emailed you, or request a new one.",
        "email_unverified",
      );
    }
    db.prepare("UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?").run(row.id);
    log(row.id, "info", "auth", "signed in");
    logAuthEvent(db, {
      userId: row.id,
      eventType: "auth.login.password",
      clientType: "web",
      credentialType: "password",
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      geo: geoFor(requestIp(req)),
      outcome: risk.action === "allow_with_notification" ? "suspicious" : "success",
      riskScore: risk.riskScore,
      metadata: { factors: risk.factors },
    });
    if (risk.action === "allow_with_notification") {
      notify(db, row.id, "auth.suspicious", "New sign-in", "A sign-in happened from a place you have not used before.");
    }
    // The password is the first factor. When a TOTP authenticator is active,
    // the session only exists after the second factor: the response carries a
    // short-lived pending token and NO cookies.
    if (totpRequired(db, row.id)) {
      const pending = createPendingLogin(db, row.id);
      return {
        response: json({ twoFactor: true, pendingId: pending.pendingId, expiresAt: pending.expiresAt }),
        status: 200,
        owner: null,
      };
    }
    return issueSession(db, row.id, req);
  }

  // ---- Self-service registration and account recovery --------------------
  // These six routes share the same shape: validate the input, throttle by
  // operation and address, fail closed when email delivery is missing, and
  // answer with exactly as much information as the flow needs. The OTPs
  // themselves are generated, hashed and checked in lib/server/otp.ts and
  // delivered by lib/server/email.ts.

  if (key === "POST auth/register") {
    const input = await body(req, 4096);
    const name = str(input.name);
    const email = requireEmail(input.email);
    const password = typeof input.password === "string" ? input.password : "";
    const confirm = typeof input.confirm === "string" ? input.confirm : "";
    if (!name || name.length > 80) throw new RequestError(400, "Enter your full name (up to 80 characters)");
    if (password !== confirm) throw new RequestError(400, "Passwords do not match");
    const problem = passwordProblem(password);
    if (problem) throw new RequestError(400, problem);
    throttle("register", email, 5);
    // Refuse before any state changes: an account without the ability to
    // receive its verification code would be a dead end.
    if (!emailTransport()) {
      throw new RequestError(
        503,
        "Email delivery is not configured on this server, so accounts cannot be registered. An operator must set MOBILECLOUD_SMTP_URL.",
      );
    }
    const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
    if (existing) {
      throw new RequestError(409, "An account with this email already exists. Sign in instead, or reset your password.");
    }
    // The first account on an instance is its owner, matching the bootstrap
    // convention; subsequent self-registered accounts join as standard members.
    const role = db.prepare("SELECT 1 FROM users LIMIT 1").get() ? "member" : "owner";
    const userId = newId();
    db.prepare(
      "INSERT INTO users (id, email, name, password_hash, role, plan, active, email_verified, created_at) VALUES (?, ?, ?, ?, ?, 'community', 1, 0, ?)",
    ).run(userId, email, name, hashPassword(password), role, Date.now());
    try {
      await sendOtpEmail(db, { email, purpose: OTP_PURPOSE.verifyEmail, userId });
    } catch (error) {
      // The account cannot be verified, so it must not linger half-made.
      db.prepare("DELETE FROM users WHERE id = ? AND email_verified = 0").run(userId);
      throw error;
    }
    logAuthEvent(db, {
      userId,
      eventType: "auth.register",
      clientType: "web",
      credentialType: "password",
      outcome: "success",
    });
    log(userId, "info", "auth", "registered an account");
    return {
      response: json({
        user: { email, name },
        verification: { sent: true, expires_in_ms: OTP_TTL_MS, resend_after_ms: OTP_RESEND_COOLDOWN_MS },
      }),
      status: 201,
      owner: userId,
    };
  }

  if (key === "POST auth/verify-email") {
    const input = await body(req, 4096);
    const email = requireEmail(input.email);
    const code = str(input.code);
    throttle("verify-email", email);
    const user = requireActiveUser(db, email);
    let verified: { userId: string | null };
    try {
      verified = verifyOtp(db, { email, purpose: OTP_PURPOSE.verifyEmail, code, consume: true });
    } catch (error) {
      auditOtpFailure(db, email, OTP_PURPOSE.verifyEmail, error, user.id);
      throw error;
    }
    if (verified.userId && verified.userId !== user.id) {
      throw new RequestError(400, "This code is not valid. Request a new one.");
    }
    db.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(user.id);
    logAuthEvent(db, {
      userId: user.id,
      eventType: "auth.email.verified",
      clientType: "web",
      credentialType: "otp",
      outcome: "success",
      metadata: { purpose: OTP_PURPOSE.verifyEmail },
    });
    log(user.id, "info", "auth", "verified their email address");
    return { response: json({ verified: true }), status: 200, owner: user.id };
  }

  if (key === "POST auth/resend-verification") {
    const input = await body(req, 4096);
    const email = requireEmail(input.email);
    throttle("resend-verification", email);
    const row = db.prepare("SELECT id, active, email_verified FROM users WHERE email = ?").get(email) as
      | { id: string; active: number; email_verified: number }
      | undefined;
    let timing = { expiresInMs: OTP_TTL_MS, resendAfterMs: OTP_RESEND_COOLDOWN_MS };
    // Only an unverified, active account gets a new mail. Every other shape —
    // unknown address, verified account, deactivated account — gets the same
    // success envelope without a send, so this endpoint cannot be used to
    // discover accounts or to pester a mailbox.
    if (row && row.active === 1 && row.email_verified === 0) {
      try {
        timing = await sendOtpEmail(db, { email, purpose: OTP_PURPOSE.verifyEmail, userId: row.id });
      } catch (error) {
        if (error instanceof OtpError && error.kind === "cooldown") {
          // The previous code is still live and still valid; say nothing new.
          return { response: json({ sent: true, ...timing }), status: 200, owner: null };
        }
        throw error;
      }
    }
    return { response: json({ sent: true, ...timing }), status: 200, owner: row?.id ?? null };
  }

  if (key === "POST auth/forgot-password") {
    const input = await body(req, 4096);
    const email = requireEmail(input.email);
    throttle("forgot-password", email);
    const row = db.prepare("SELECT id, active FROM users WHERE email = ?").get(email) as
      | { id: string; active: number }
      | undefined;
    // Anti-enumeration: the answer is the same whether or not the address is
    // registered. The mail only leaves for a live account, and a cooldown on
    // a real address stays silent rather than timing the response differently.
    let timing = { expiresInMs: OTP_TTL_MS };
    if (row && row.active === 1) {
      try {
        const sent = await sendOtpEmail(db, { email, purpose: OTP_PURPOSE.resetPassword, userId: row.id });
        // Only the fields the unknown-address answer carries: the envelope
        // must be byte-for-byte indistinguishable.
        timing = { expiresInMs: sent.expiresInMs };
        logAuthEvent(db, {
          userId: row.id,
          eventType: "auth.password.reset_requested",
          clientType: "web",
          credentialType: "otp",
          outcome: "success",
        });
      } catch (error) {
        if (!(error instanceof OtpError && error.kind === "cooldown")) throw error;
      }
    }
    return { response: json({ sent: true, ...timing }), status: 200, owner: row?.id ?? null };
  }

  if (key === "POST auth/verify-reset-otp") {
    const input = await body(req, 4096);
    const email = requireEmail(input.email);
    const code = str(input.code);
    throttle("verify-reset-otp", email);
    const user = requireActiveUser(db, email);
    let verified: { userId: string | null };
    try {
      // A pre-check, not a spend: the code stays live so the reset request
      // can consume it, while wrong entries still burn attempts.
      verified = verifyOtp(db, { email, purpose: OTP_PURPOSE.resetPassword, code, consume: false });
    } catch (error) {
      auditOtpFailure(db, email, OTP_PURPOSE.resetPassword, error, user.id);
      throw error;
    }
    if (verified.userId && verified.userId !== user.id) {
      throw new RequestError(400, "This code is not valid. Request a new one.");
    }
    return { response: json({ valid: true }), status: 200, owner: user.id };
  }

  if (key === "POST auth/reset-password") {
    const input = await body(req, 4096);
    const email = requireEmail(input.email);
    const code = str(input.code);
    const password = typeof input.password === "string" ? input.password : "";
    const confirm = typeof input.confirm === "string" ? input.confirm : "";
    if (password !== confirm) throw new RequestError(400, "Passwords do not match");
    const problem = passwordProblem(password);
    if (problem) throw new RequestError(400, problem);
    throttle("reset-password", email);
    const user = requireActiveUser(db, email);
    try {
      const verified = verifyOtp(db, { email, purpose: OTP_PURPOSE.resetPassword, code, consume: true });
      if (verified.userId && verified.userId !== user.id) {
        throw new RequestError(400, "This code is not valid. Request a new one.");
      }
    } catch (error) {
      auditOtpFailure(db, email, OTP_PURPOSE.resetPassword, error, user.id);
      throw error;
    }
    // One transaction: the new hash, the verified mark (a proven mailbox is a
    // verified one) and the eviction of every live credential the old
    // password protected. A session or refresh token that survived the reset
    // would be a hole in the reset.
    tx(db, () => {
      db.prepare(
        "UPDATE users SET password_hash = ?, email_verified = 1, failed_attempts = 0, locked_until = NULL WHERE id = ?",
      ).run(hashPassword(password), user.id);
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
      db.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0").run(user.id);
      publish(db, user.id, "account.updated", user.id, { reason: "password_reset" });
    });
    logAuthEvent(db, {
      userId: user.id,
      eventType: "auth.password.reset",
      clientType: "web",
      credentialType: "otp",
      outcome: "success",
    });
    notify(db, user.id, "auth.password_reset", "Password changed", "Your MobileCloud password was just reset. Every signed-in session was signed out.");
    log(user.id, "info", "auth", "reset their password");
    return { response: json({ reset: true }), status: 200, owner: user.id };
  }

  if (key === "POST auth/device/code") {
    throttle("device-code");
    const started = startDevice(db);
    return { response: json(started), status: 200, owner: null };
  }
  if (key === "POST auth/device/token") {
    const deviceCode = str((await body(req, 4096)).deviceCode);
    throttle("device-token", /^[a-f0-9]{48}$/.test(deviceCode) ? tokenHash(deviceCode) : undefined, 30);
    const result = pollDevice(db, deviceCode);
    const status = result.status === "approved" ? 200 : result.status === "expired" ? 400 : 202;
    return { response: json(result, status), status, owner: null };
  }

  // ---- QR device pairing: the scanning device's half ---------------------
  // After the first scan, only the client holding the scoped scan cookie may
  // follow or claim this ticket. A QR copy alone cannot claim that approval.
  if (parts[0] === "device" && parts[1] === "pairing" && parts[2] && !/^[a-f0-9]{32}$/.test(parts[2])) {
    throw new RequestError(404, "Pairing session not found");
  }

  if (method === "POST" && parts[0] === "device" && parts[1] === "pairing" && parts[2] && parts[3] === "scan") {
    const input = await body(req);
    const secret = str(input.secret);
    if (!secret) return { response: json({ error: "A pairing secret is required" }, 400), status: 400, owner: null };
    const device = {
      name: str(input.name) || undefined,
      platform: str(input.platform) || undefined,
      appVersion: str(input.appVersion) || undefined,
    };
    throttle("pairing-scan", parts[2].slice(0, 64));
    const proof = `scan_${randomBytes(32).toString("hex")}`;
    const result = tx(db, () => {
      const outcome = scanPairing(db, parts[2], secret, device, proof, readScanProof(req));
      if (!outcome.ok || outcome.duplicate) return outcome;
      publish(db, outcome.row.owner_id, "device.pairing.scanned", outcome.row.id, publicPairing(outcome.row));
      markAwaitingApproval(db, parts[2]);
      const row = readPairing(db, parts[2]) ?? outcome.row;
      publish(db, row.owner_id, "device.pairing.approval_requested", row.id, publicPairing(row));
      return { ...outcome, row };
    });
    if (!result.ok) {
      const status = result.reason === "unknown_session" || result.reason === "invalid_secret" ? 404 : 409;
      return { response: json({ error: pairingError(result.reason), reason: result.reason }, status), status, owner: null };
    }
    const headers = new Headers();
    if (!result.duplicate) headers.append("set-cookie", pairingCookie(req, parts[2], proof, 240));
    return { response: json({ pairing: publicPairing(result.row), duplicate: result.duplicate }, 200, headers), status: 200, owner: null };
  }

  if (method === "POST" && parts[0] === "device" && parts[1] === "pairing" && parts[2] && parts[3] === "status") {
    throttle("pairing-status", parts[2].slice(0, 64), 100);
    const secret = str((await body(req, 4096)).secret);
    const row = readPairing(db, parts[2]);
    if (!row || !secretMatches(row, secret) || (row.scan_hash && !scanProofMatches(row, readScanProof(req)))) {
      return { response: json({ error: pairingError("unknown_session"), reason: "unknown_session" }, 404), status: 404, owner: null };
    }
    return { response: json({ pairing: publicPairing(row) }), status: 200, owner: null };
  }

  if (method === "POST" && parts[0] === "device" && parts[1] === "pairing" && parts[2] && parts[3] === "claim") {
    const input = await body(req);
    const row = readPairing(db, parts[2]);
    if (!row || !secretMatches(row, str(input.secret)) || (row.scan_hash && !scanProofMatches(row, readScanProof(req)))) {
      return { response: json({ error: pairingError("unknown_session"), reason: "unknown_session" }, 404), status: 404, owner: null };
    }
    throttle("pairing-claim", parts[2].slice(0, 64));
    const claimed = tx(db, () => {
      const outcome = approvePairing(db, row, row.owner_id);
      if (!outcome.ok) return outcome;
      const pairing = publicPairing(outcome.row);
      publish(db, row.owner_id, "device.pairing.connected", row.id, pairing);
      publish(db, row.owner_id, "device.connected", outcome.device.id, {
        device_id: outcome.device.id,
        device_name: outcome.device.name,
        platform: outcome.device.platform,
        method: "qr",
      });
      const headers = startSession(db, row.owner_id, req, outcome.device.id);
      return { ...outcome, headers, pairing };
    });
    if (!claimed.ok) {
      const status = claimed.reason === "not_approved" || claimed.reason === "race" ? 409 : 410;
      return { response: json({ error: pairingError(claimed.reason), reason: claimed.reason }, status), status, owner: null };
    }
    log(row.owner_id, "info", "device", `linked ${claimed.device.name} (${claimed.device.platform}) with a QR code`);
    const { headers, pairing } = claimed;
    headers.append("set-cookie", pairingCookie(req, parts[2], "", 0));
    return {
      response: json({
        account_id: claimed.row.owner_id,
        device: {
          id: claimed.device.id,
          name: claimed.device.name,
          platform: claimed.device.platform,
          app_version: claimed.device.appVersion,
        },
        // Shown to the phone exactly once; only its hash is stored server-side.
        credential: claimed.credential,
        credential_expires_at: claimed.credentialExpiresAt ? new Date(claimed.credentialExpiresAt).toISOString() : null,
        pairing,
      }, 200, headers),
      status: 200,
      owner: claimed.row.owner_id,
    };
  }

  if (key === "POST auth/logout") {
    if (req.body && req.headers.get("content-length") !== "0") await body(req, 4096);
    const auth = authenticate(req, db);
    if (req.headers.has("authorization") && !auth) throw new RequestError(401, "Sign in required");
    requireCsrf(req, auth);
    if (auth) tx(db, () => {
      const owner = auth.user.id;
      if (auth.via === "cookie") {
        const row = db.prepare("SELECT id FROM sessions WHERE token_hash = ?").get(auth.hash) as { id: string } | undefined;
        db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(auth.hash);
        if (row) publish(db, owner, "session.revoked", row.id, { sessionId: row.id, reason: "signed_out" });
      }
      if (auth.deviceId) {
        if (revokeDevice(db, owner, auth.deviceId).ok) {
          publish(db, owner, "device.disconnected", auth.deviceId, { device_id: auth.deviceId, reason: "signed_out" });
        }
      } else if (auth.via === "bearer") {
        db.prepare("DELETE FROM access_tokens WHERE owner_id = ? AND id = ?").run(owner, auth.tokenId);
        // A refresh token outliving its access token would let a signed-out
        // client mint a fresh one, so the whole chain is retired here.
        db.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE access_token_id = ?").run(auth.tokenId);
        publish(db, owner, "configuration.updated", auth.tokenId, { resource: "token", id: auth.tokenId, deleted: true });
      }
    });
    const headers = new Headers();
    if (!auth || auth.via === "cookie") {
      headers.append("set-cookie", cookieHeader(req, "", 0));
      headers.append("set-cookie", csrfCookieHeader(req, "", 0));
      headers.append("set-cookie", gateCookie("", 0, secureCookie(req)));
    }
    return { response: json({ ok: true }, 200, headers), status: 200, owner: auth?.user.id ?? null };
  }

  if (key === "GET auth/me") {
    requireOrigin(req);
    const auth = authenticate(req, db);
    const headers = new Headers();
    const csrfToken = auth?.via === "cookie" ? auth.csrf : null;
    if (csrfToken && readCookie(req, CSRF_COOKIE) !== csrfToken) {
      headers.append("set-cookie", csrfCookieHeader(req, csrfToken, WEEK / 1000));
    }
    return { response: json({ user: auth?.user ?? null, csrfToken, token: auth?.via === "bearer" ? auth.token : null }, 200, headers), status: 200, owner: auth?.user.id ?? null };
  }

  // ---- GitHub: the public half --------------------------------------------
  // The webhook receiver and the device authorization are reached by GitHub
  // and by a CLI, not by a signed-in browser, so they live before the gate.
  // Both are closed unless the operator configured the matching secret.

  if (method === "POST" && parts[0] === "github" && parts[1] === "webhook") {
    const config = githubConfig();
    if (!config?.webhookSecret) throw new RequestError(503, "GitHub webhooks are not configured on this server.");
    const raw = await rawBody(req, 1024 * 1024);
    if (!verifyWebhookSignature(config.webhookSecret, raw, req.headers.get("x-hub-signature-256"))) {
      throw new RequestError(401, "The webhook signature did not verify.");
    }
    const event = parseWebhookEvent(safeJson(raw));
    if (!event || event.kind === "ignored") return { response: json({ ok: true, ignored: true }), status: 200, owner: null };
    const owners = ownersForRepository(db, event.repositoryId);
    for (const owner of owners) {
      const repository = findRepository(db, owner, event.repositoryId);
      if (!repository) continue;
      const branch = event.branch ?? repository.defaultBranch;
      const started = startBuild(db, {
        ownerId: owner,
        projectId: repository.importedProjectId ?? null,
        projectName: repository.fullName,
        target: "repository",
        triggerSource: `github:${event.kind}`,
        repositoryId: repository.id,
        branch,
        commit: event.commit,
        note: `${event.kind} on ${event.fullName}`,
      });
      log(owner, "info", "builds", `github ${event.kind} on ${event.fullName}`);
      void started;
    }
    return { response: json({ ok: true }), status: 200, owner: null };
  }

  if (method === "POST" && parts[0] === "github" && parts[1] === "device" && parts[2] === "code") {
    const config = githubConfig();
    if (!config) throw new RequestError(503, "GitHub is not configured on this server.");
    const grant = await beginDeviceAuthorization(config);
    return { response: json(grant), status: 200, owner: null };
  }

  if (method === "POST" && parts[0] === "github" && parts[1] === "device" && parts[2] === "token") {
    const config = githubConfig();
    if (!config) throw new RequestError(503, "GitHub is not configured on this server.");
    const input = await body(req, 4096);
    const result = await pollDeviceAuthorization(config, str(input.device_code) || str(input.deviceCode));
    if (result.status !== "ok") return { response: json({ status: "pending", error: result.error ?? null }), status: 202, owner: null };
    const session = authenticate(req, db);
    if (!session) throw new RequestError(401, "Sign in before linking a GitHub account.");
    requireCsrf(req, session);
    const viewer = await fetchViewer(result.token!.accessToken);
    saveConnection(db, session.user.id, viewer, result.token!);
    return { response: json({ status: "ok", login: viewer.login }), status: 200, owner: session.user.id };
  }

  // ---- Unified authentication ---------------------------------------------
  // Passkey ceremonies, phone approved web login, and the OAuth grants the
  // CLI uses. Everything below runs before the "sign in required" gate, because
  // these endpoints are how a client signs in.

  if (method === "POST" && parts[0] === "auth" && parts[1] === "passkey" && parts[2] === "register" && parts[3] === "begin") {
    const input = await body(req, 16 * 1024);
    const deviceName = str(input.deviceName) || null;
    const devicePlatform = str(input.devicePlatform) || "android";
    const session = authenticate(req, db);
    if (session) requireCsrf(req, session);
    let userId: string;
    let email: string;
    let displayName: string;
    if (session) {
      userId = session.user.id;
      email = session.user.email;
      displayName = session.user.name;
    } else {
      // A passkey never bootstraps an account. Without a session the caller
      // proves the account with its password, once, subject to the same email
      // verification, risk, and lockout gates as POST /auth/login.
      const emailInput = str(input.email).toLowerCase();
      const password = str(input.password);
      if (!emailInput || !password) throw new RequestError(401, "Sign in, or prove the account with its password, to add a passkey.");
      throttle("passkey-register", emailInput, 6, requestIp(req));
      const row = db.prepare("SELECT id, email, name, password_hash, active, email_verified, locked_until FROM users WHERE email = ?").get(emailInput) as
        { id: string; email: string; name: string; password_hash: string; active: number; email_verified: number; locked_until: number | null } | undefined;
      const stored = row?.password_hash.includes(":") ? row.password_hash : `${"0".repeat(32)}:${"0".repeat(64)}`;
      if (!row || !verifyPassword(password, stored) || isRetiredPassword(password) || row.active !== 1) {
        logAuthEvent(db, {
          userId: row?.id ?? null,
          eventType: "auth.login.failed",
          clientType: "android",
          credentialType: "password",
          ipAddress: requestIp(req),
          userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
          outcome: "failure",
          failureReason: "invalid_credentials",
        });
        if (row) lockIfRepeatedFailures(db, row.id);
        throw new RequestError(401, "Email or password is wrong");
      }
      // Passkey registration must not become a second, weaker login path.
      // A password-only bootstrap is refused when the account is locked, unverified,
      // flagged by risk scoring, or has a second factor.
      if (row.locked_until && row.locked_until > Date.now()) {
        throw new RequestError(429, "Too many failed attempts. Sign in again later, or use an existing passkey.");
      }
      if (row.email_verified !== 1) {
        throw new RequestError(403, "Your email address is not verified yet. Verify your email before adding a passkey.", "email_unverified");
      }
      const risk = assessLoginRisk(db, {
        userId: row.id,
        ipAddress: requestIp(req),
        userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
        geo: geoFor(requestIp(req)),
        credentialType: "password",
        timezone: userTimezone(db, row.id),
      });
      if (risk.action === "block" || risk.action === "require_additional_factor") {
        throw new RequestError(403, "Additional verification is required before registering a passkey from this device or network.");
      }
      if (totpRequired(db, row.id)) {
        throw new RequestError(403, "This account uses two-factor authentication. Sign in with your authenticator, then add a passkey from Settings.");
      }
      userId = row.id;
      email = row.email;
      displayName = row.name;
    }
    const options = beginRegistration(db, passkeyConfig(req), { userId, email, displayName, deviceName, devicePlatform });
    return { response: json(options), status: 200, owner: userId };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "passkey" && parts[2] === "register" && parts[3] === "finish") {
    const input = await body(req, 256 * 1024);
    throttle("passkey-register-finish", undefined, undefined, requestIp(req));
    let registered;
    try {
      registered = finishRegistration(db, passkeyConfig(req), { challengeId: str(input.challengeId), credential: input.credential });
    } catch (error) {
      if (error instanceof PasskeyError) throw new RequestError(error.status, error.message);
      throw error;
    }
    const deviceName = str(input.deviceName) || "Android device";
    const devicePlatform = str(input.devicePlatform) || "android";
    const clientType: ClientType = devicePlatform === "web" ? "web" : "android";
    const deviceId = linkPasskeyDevice(db, registered.userId, deviceName, devicePlatform, registered.credentialId);
    const headers = startSession(db, registered.userId, req, deviceId, clientType, registered.credentialId);
    const user = db.prepare("SELECT id, email, name, role, plan FROM users WHERE id = ?").get(registered.userId);
    logAuthEvent(db, {
      userId: registered.userId,
      eventType: "auth.credential.created",
      clientType,
      credentialType: "passkey",
      deviceId,
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      geo: geoFor(requestIp(req)),
      outcome: "success",
    });
    notify(db, registered.userId, "auth.passkey.registered", "Passkey registered", `${deviceName} can now sign in without a password.`, { resourceId: registered.credentialId, actionUrl: "/security" });
    return { response: json({ user, credential_id: registered.credentialId, device_id: deviceId }, 200, headers), status: 200, owner: registered.userId };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "passkey" && parts[2] === "login" && parts[3] === "begin") {
    const input = await body(req, 8 * 1024);
    const email = str(input.email).toLowerCase() || null;
    throttle("passkey-login", email ?? "discoverable", 20);
    const options = beginAuthentication(db, passkeyConfig(req), {
      email,
      deviceName: str(input.deviceName) || null,
      devicePlatform: str(input.devicePlatform) || "android",
    });
    return { response: json(options), status: 200, owner: null };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "passkey" && parts[2] === "login" && parts[3] === "finish") {
    const input = await body(req, 256 * 1024);
    throttle("passkey-login");
    let signed;
    try {
      signed = finishAuthentication(db, passkeyConfig(req), { challengeId: str(input.challengeId), credential: input.credential });
    } catch (error) {
      if (error instanceof PasskeyError) {
        logAuthEvent(db, {
          eventType: "auth.login.failed",
          clientType: str(input.devicePlatform) || "android",
          credentialType: "passkey",
          ipAddress: requestIp(req),
          userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
          outcome: "failure",
          failureReason: "invalid_assertion",
        });
        throw new RequestError(error.status, error.message);
      }
      throw error;
    }
    const ip = requestIp(req);
    const geo = geoFor(ip);
    const risk = assessLoginRisk(db, {
      userId: signed.userId,
      ipAddress: ip,
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      geo,
      credentialType: "passkey",
      timezone: userTimezone(db, signed.userId),
    });
    if (risk.action === "block" || risk.action === "require_additional_factor") {
      logAuthEvent(db, {
        userId: signed.userId,
        eventType: "auth.login.failed",
        clientType: str(input.devicePlatform) || "android",
        credentialType: "passkey",
        ipAddress: ip,
        geo,
        outcome: "suspicious",
        failureReason: risk.action === "block" ? "risk_blocked" : "risk_step_up_required",
        riskScore: risk.riskScore,
        metadata: { factors: risk.factors },
      });
      throw new RequestError(
        403,
        risk.action === "block"
          ? "This sign-in was blocked because it did not look like your usual sign-in."
          : "Additional verification is required for this sign-in. Use the device that already holds this passkey.",
      );
    }
    const deviceName = str(input.deviceName) || "Android device";
    const devicePlatform = str(input.devicePlatform) || "android";
    const clientType: ClientType = devicePlatform === "web" ? "web" : "android";
    const deviceId = linkPasskeyDevice(db, signed.userId, deviceName, devicePlatform, signed.credentialId);
    const headers = startSession(db, signed.userId, req, deviceId, clientType, signed.credentialId);
    const user = db.prepare("SELECT id, email, name, role, plan FROM users WHERE id = ?").get(signed.userId);
    logAuthEvent(db, {
      userId: signed.userId,
      eventType: "auth.login.passkey",
      clientType: devicePlatform,
      credentialType: "passkey",
      deviceId,
      ipAddress: ip,
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      geo,
      outcome: risk.action === "allow_with_notification" ? "suspicious" : "success",
      riskScore: risk.riskScore,
      metadata: {
        factors: risk.factors,
        // Proof the assertion carried user verification, and the counter the
        // server accepted. No biometric data ever leaves the device.
        uv: signed.userVerified,
        signCount: signed.signCount,
        credentialId: signed.credentialId,
      },
    });
    if (risk.action === "allow_with_notification") {
      notify(db, signed.userId, "auth.suspicious", "New sign-in", "A sign-in happened from a place you have not used before.");
    }
    return { response: json({ user, device_id: deviceId }, 200, headers), status: 200, owner: signed.userId };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "qr-login" && parts[2] === "init") {
    const input = await body(req, 8 * 1024);
    throttle("qr-login-init");
    const browser = str(input.browser).slice(0, 180) || null;
    const created = createQrLogin(db, passkeyConfig(req), { browserInfo: browser, ipAddress: requestIp(req) });
    const qrDataUrl = await renderLoginQr(created.qrPayload);
    const qrHeaders = new Headers();
    qrHeaders.append("set-cookie", qrPollCookie(req, created.challengeId, created.pollSecret, Math.floor(created.expiresInMs / 1000)));
    logAuthEvent(db, {
      eventType: "auth.login.qr_requested",
      clientType: "web",
      credentialType: "qr",
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      outcome: "success",
    });
    return {
      response: json({
        challenge_id: created.challengeId,
        verification_code: created.verificationCode,
        qr_data_url: qrDataUrl,
        // The payload is the same string the QR encodes. Returning it lets the
        // console offer "open in app" and lets tests exercise the phone half.
        qr_payload: created.qrPayload,
        poll_secret: created.pollSecret,
        expires_in_ms: created.expiresInMs,
      }, 200, qrHeaders),
      status: 200,
      owner: null,
    };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "qr-login" && parts[2] && parts[3] === "scan") {
    const input = await body(req, 8 * 1024);
    throttle("qr-login-scan", parts[2].slice(0, 64), 30, requestIp(req));
    const authSession = authenticate(req, db);
    if (authSession) requireCsrf(req, authSession);
    try {
      scanQrLogin(db, parts[2], { deviceName: str(input.deviceName) || null, devicePlatform: str(input.devicePlatform) || null });
    } catch (error) {
      if (error instanceof QrLoginError) throw new RequestError(error.status, error.message);
      throw error;
    }
    return { response: json({ ok: true }), status: 200, owner: authSession?.user.id ?? null };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "qr-login" && parts[2] && parts[3] === "approve") {
    const input = await body(req, 256 * 1024);
    throttle("qr-login-approve", parts[2].slice(0, 64), 20, requestIp(req));
    const challenge = str(input.challenge);
    const verificationCode = str(input.verification_code) || str(input.verificationCode);
    let userId: string;
    let credentialId: string | null = null;
    let deviceId: string | null = null;
    if (input.credential) {
      // The phone proved itself with a passkey over the browser's challenge.
      let asserted;
      try {
        asserted = verifyAssertion(db, passkeyConfig(req), { credential: input.credential, expectedChallengeHex: challenge });
      } catch (error) {
        if (error instanceof PasskeyError) throw new RequestError(error.status, error.message);
        throw error;
      }
      userId = asserted.userId;
      credentialId = asserted.credentialId;
    } else {
      // Without a passkey the phone's own signed in session stands in.
      const session = authenticate(req, db);
      if (!session) throw new RequestError(401, "Sign in on the phone before approving this request.");
      requireCsrf(req, session);
      userId = session.user.id;
      deviceId = session.deviceId;
    }
    try {
      approveQrLogin(db, { challengeId: parts[2], challenge, verificationCode, userId, credentialId, deviceId });
    } catch (error) {
      if (error instanceof QrLoginError) throw new RequestError(error.status, error.message);
      throw error;
    }
    logAuthEvent(db, {
      userId,
      eventType: "auth.login.qr_approved",
      clientType: "web",
      credentialType: credentialId ? "passkey" : "token",
      deviceId,
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      outcome: "success",
    });
    notify(db, userId, "auth.session", "Web sign-in approved", "A browser signed in to your account from your phone.");
    return { response: json({ ok: true }), status: 200, owner: userId };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "qr-login" && parts[2] && parts[3] === "deny") {
    const input = await body(req, 8 * 1024);
    throttle("qr-login-deny", parts[2].slice(0, 64), 30, requestIp(req));
    const authSession = authenticate(req, db);
    const challenge = str(input.challenge);
    if (authSession) {
      requireCsrf(req, authSession);
    } else if (!challenge) {
      throw new RequestError(401, "Sign in or present the QR challenge to deny this request.");
    } else {
      const challengeRow = db.prepare("SELECT challenge_hash FROM qr_login_challenges WHERE id = ? OR challenge_hash = ?")
        .get(parts[2], tokenHash(parts[2])) as { challenge_hash: string } | undefined;
      if (!challengeRow || tokenHash(challenge) !== challengeRow.challenge_hash) {
        throw new RequestError(403, "That challenge does not match this login request.");
      }
    }
    try {
      denyQrLogin(db, parts[2]);
    } catch (error) {
      if (error instanceof QrLoginError) throw new RequestError(error.status, error.message);
      throw error;
    }
    return { response: json({ ok: true }), status: 200, owner: authSession?.user.id ?? null };
  }

  if (method === "GET" && parts[0] === "auth" && parts[1] === "qr-login" && parts[2] && !parts[3]) {
    // A browser fetch is same-origin. Refuse a cross-site top-level navigation:
    // otherwise an attacker can hand a victim a poll URL and set a session for
    // the attacker's account (login CSRF / session fixation).
    const fetchSite = req.headers.get("sec-fetch-site");
    if (fetchSite === "cross-site" || fetchSite === "same-site") {
      throw new RequestError(403, "This sign-in response must be collected by the browser that started it.");
    }
    const pollSecret = new URL(req.url).searchParams.get("poll") ?? "";
    const binding = readQrPollCookie(req);
    if (!binding || !timingSafeEq(binding, `${parts[2]}.${pollSecret}`)) {
      throw new RequestError(403, "This sign-in response must be collected by the browser that started it.");
    }
    let state;
    try {
      state = qrLoginStatus(db, parts[2], pollSecret);
    } catch (error) {
      if (error instanceof QrLoginError) throw new RequestError(error.status, error.message);
      throw error;
    }
    if (state.status !== "approved" || !state.row) {
      return { response: json({ status: state.status.toUpperCase() }), status: 200, owner: null };
    }
    // The browser that started the flow now receives the session. Claiming the
    // challenge and issuing the session happen in one transaction, so two polls
    // racing cannot both walk away with a credential.
    const row = state.row;
    const headers = tx(db, () => {
      if (!consumeQrLogin(db, parts[2])) return null;
      return startSession(db, row.approved_by ?? "", req, row.device_id, "web", row.credential_id);
    });
    if (!headers) {
      return { response: json({ status: "CONSUMED" }), status: 200, owner: null };
    }
    headers.append("set-cookie", qrPollCookie(req, parts[2], pollSecret, 0));
    logAuthEvent(db, {
      userId: row.approved_by,
      eventType: "auth.login.qr_approved",
      clientType: "web",
      credentialType: "qr",
      deviceId: row.device_id,
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      outcome: "success",
    });
    return { response: json({ status: "APPROVED" }, 200, headers), status: 200, owner: row.approved_by };
  }

  // ---- Passkey management and WebAuthn step-up ---------------------------

  if (method === "GET" && parts[0] === "auth" && parts[1] === "passkeys") {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    return { response: json({ passkeys: listCredentials(db, auth.user.id) }), status: 200, owner: auth.user.id };
  }

  if (method === "DELETE" && parts[0] === "auth" && parts[1] === "passkeys" && parts[2]) {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    requireCsrf(req, auth);
    const user = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(auth.user.id) as { password_hash: string } | undefined;
    const hasPassword = Boolean(user?.password_hash.includes(":"));
    const remaining = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?").get(auth.user.id) as { n: number }).n,
    );
    if (remaining <= 1 && !hasPassword) {
      throw new RequestError(409, "This is the account's only passkey and there is no password fallback; add another passkey or recovery method first.");
    }
    const removed = tx(db, () => {
      if (!deleteCredential(db, auth.user.id, parts[2])) return false;
      // Sessions authenticated by that credential are no longer attributable.
      db.prepare("DELETE FROM sessions WHERE user_id = ? AND credential_id = ?").run(auth.user.id, parts[2]);
      publish(db, auth.user.id, "session.revoked", parts[2], { credentialId: parts[2], reason: "passkey_removed" });
      return true;
    });
    if (!removed) throw new RequestError(404, "Passkey not found");
    notify(db, auth.user.id, "auth.passkey.removed", "Passkey removed", "A passkey was revoked and can no longer sign in.", { resourceId: parts[2], actionUrl: "/security" });
    logAuthEvent(db, {
      userId: auth.user.id,
      eventType: "auth.credential.deleted",
      clientType: "web",
      credentialType: "passkey",
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      outcome: "success",
      metadata: { credentialId: parts[2] },
    });
    return { response: json({ ok: true }), status: 200, owner: auth.user.id };
  }

  if (method === "PATCH" && parts[0] === "auth" && parts[1] === "passkeys" && parts[2]) {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    requireCsrf(req, auth);
    const input = await body(req, 1024);
    const deviceName = str(input.deviceName);
    if (!deviceName) throw new RequestError(400, "A display name is required");
    // Renaming is cosmetic metadata, but it is still scoped to the owner: a
    // credential id from another account simply does not exist here.
    if (!renameCredential(db, auth.user.id, parts[2], deviceName)) {
      throw new RequestError(404, "Passkey not found");
    }
    logAuthEvent(db, {
      userId: auth.user.id,
      eventType: "auth.credential.renamed",
      clientType: "web",
      credentialType: "passkey",
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      outcome: "success",
      metadata: { credentialId: parts[2] },
    });
    notify(db, auth.user.id, "auth.passkey.renamed", "Passkey renamed", `A passkey is now called "${deviceName}".`, { resourceId: parts[2], actionUrl: "/security" });
    return { response: json({ ok: true, deviceName }), status: 200, owner: auth.user.id };
  }

  // ---- Two-factor authentication (RFC 6238 TOTP) --------------------------
  // Enrollment always begins behind a password confirmation; 2FA activates
  // only after the first authenticator code verifies; recovery codes are
  // shown exactly once.

  if (key === "GET auth/totp/status") {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    return { response: json(totpStatus(db, auth.user.id)), status: 200, owner: auth.user.id };
  }

  if (key === "POST auth/totp/enroll") {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    requireCsrf(req, auth);
    const input = await body(req, 2048);
    const user = db.prepare("SELECT email, password_hash FROM users WHERE id = ?").get(auth.user.id) as { email: string; password_hash: string } | undefined;
    if (!user || !user.password_hash.includes(":") || !verifyPassword(str(input.password), user.password_hash)) {
      throw new RequestError(403, "Confirm your password to set up an authenticator.");
    }
    const enrollment = beginEnrollment(db, auth.user.id, user.email, str(input.label) || null);
    const qrDataUrl = await renderLoginQr(enrollment.uri);
    return {
      response: json({ uri: enrollment.uri, secret: enrollment.secret, displaySecret: enrollment.displaySecret, qrDataUrl }),
      status: 200,
      owner: auth.user.id,
    };
  }

  if (key === "POST auth/totp/confirm") {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    requireCsrf(req, auth);
    const input = await body(req, 2048);
    const result = confirmEnrollment(db, auth.user.id, str(input.code));
    if ("error" in result) throw new RequestError(400, result.error);
    logAuthEvent(db, {
      userId: auth.user.id,
      eventType: "auth.credential.created",
      clientType: "web",
      credentialType: "totp",
      ipAddress: requestIp(req),
      outcome: "success",
    });
    notify(db, auth.user.id, "auth.twofactor.enabled", "Two-factor authentication enabled", "Password sign-ins now ask for a code from your authenticator. Save your recovery codes.", { actionUrl: "/settings" });
    log(auth.user.id, "info", "auth", "enabled two-factor authentication");
    return { response: json({ enabled: true, recoveryCodes: result.recoveryCodes }), status: 200, owner: auth.user.id };
  }

  if (key === "POST auth/totp/verify") {
    const input = await body(req, 2048);
    const pendingId = str(input.pendingId);
    if (!pendingId) throw new RequestError(400, "The sign-in request is missing its verification state.");
    throttle("totp-verify", pendingId.slice(0, 16), 12);
    let pending;
    try {
      pending = verifyPendingLogin(db, pendingId, { code: str(input.code), recoveryCode: str(input.recoveryCode) });
    } catch (error) {
      if (error instanceof TwoFactorError) throw new RequestError(error.status, error.message);
      throw error;
    }
    if (pending.usedRecoveryCode) {
      notify(db, pending.userId, "auth.twofactor.recovery_used", "Recovery code used", "A recovery code was used to sign in. If this was not you, change your password and review your sessions.", { actionUrl: "/settings" });
    }
    logAuthEvent(db, {
      userId: pending.userId,
      eventType: "auth.login.password",
      clientType: "web",
      credentialType: "password+totp",
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      geo: geoFor(requestIp(req)),
      outcome: "success",
    });
    return issueSession(db, pending.userId, req);
  }

  if (key === "POST auth/totp/disable") {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    requireCsrf(req, auth);
    const input = await body(req, 2048);
    const user = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(auth.user.id) as { password_hash: string } | undefined;
    if (!user || !user.password_hash.includes(":") || !verifyPassword(str(input.password), user.password_hash)) {
      throw new RequestError(403, "Confirm your password to disable two-factor authentication.");
    }
    if (!totpRequired(db, auth.user.id)) throw new RequestError(400, "Two-factor authentication is not enabled.");
    disableTwoFactor(db, auth.user.id);
    logAuthEvent(db, {
      userId: auth.user.id,
      eventType: "auth.credential.deleted",
      clientType: "web",
      credentialType: "totp",
      ipAddress: requestIp(req),
      outcome: "success",
    });
    notify(db, auth.user.id, "auth.twofactor.disabled", "Two-factor authentication disabled", "Password-only sign-in is active again. All recovery codes were removed.", { actionUrl: "/settings" });
    log(auth.user.id, "info", "auth", "disabled two-factor authentication");
    return { response: json({ ok: true, enabled: false }), status: 200, owner: auth.user.id };
  }

  if (key === "POST auth/totp/recovery/regenerate") {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    requireCsrf(req, auth);
    const input = await body(req, 2048);
    const user = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(auth.user.id) as { password_hash: string } | undefined;
    if (!user || !user.password_hash.includes(":") || !verifyPassword(str(input.password), user.password_hash)) {
      throw new RequestError(403, "Confirm your password to regenerate recovery codes.");
    }
    if (!totpRequired(db, auth.user.id)) throw new RequestError(400, "Two-factor authentication is not enabled.");
    const recoveryCodes = generateRecoveryCodes(db, auth.user.id);
    notify(db, auth.user.id, "auth.twofactor.recovery_regenerated", "Recovery codes regenerated", "A fresh set of recovery codes was issued. All previous codes are invalid.", { actionUrl: "/settings" });
    logAuthEvent(db, {
      userId: auth.user.id,
      eventType: "auth.credential.created",
      clientType: "web",
      credentialType: "recovery-codes",
      ipAddress: requestIp(req),
      outcome: "success",
    });
    return { response: json({ recoveryCodes }), status: 200, owner: auth.user.id };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "step-up" && parts[2] === "begin") {
    const input = await body(req, 8 * 1024);
    throttle("step-up-begin", undefined, 30, requestIp(req));
    const session = authenticate(req, db);
    let userId: string;
    let clientId: string;
    if (session) {
      requireCsrf(req, session);
      userId = session.user.id;
      clientId = "mobilecloud-console";
    } else {
      const basic = clientCredentials(req);
      if (!basic) throw new RequestError(401, "Client authentication is required.");
      let client;
      try {
        client = requireClient(db, basic.id, basic.secret);
      } catch (error) {
        if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
        throw error;
      }
      if (client.public) throw new RequestError(403, "A public client cannot request a step-up for an account.");
      userId = str(input.user_id);
      clientId = client.id;
    }
    if (!userId) throw new RequestError(400, "A user is required.");
    try {
      const challenge = createStepUp(db, passkeyConfig(req), {
        userId,
        clientId,
        action: str(input.action),
        payload: input.payload,
      });
      return {
        response: json({
          challenge_id: challenge.challengeId,
          public_key: challenge.publicKey,
          expires_in_ms: challenge.expiresInMs,
        }),
        status: 200,
        owner: userId,
      };
    } catch (error) {
      if (error instanceof StepUpError) throw new RequestError(error.status, error.message);
      throw error;
    }
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "step-up" && parts[2] === "verify") {
    const input = await body(req, 256 * 1024);
    throttle("step-up-verify", undefined, 30, requestIp(req));
    const session = authenticate(req, db);
    let expectedUserId: string | undefined;
    let expectedClientId: string | undefined;
    if (session) {
      requireCsrf(req, session);
      expectedUserId = session.user.id;
      expectedClientId = "mobilecloud-console";
    } else {
      const basic = clientCredentials(req);
      if (!basic) throw new RequestError(401, "Client authentication is required.");
      let client;
      try {
        client = requireClient(db, basic.id, basic.secret);
      } catch (error) {
        if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
        throw error;
      }
      if (client.public) throw new RequestError(403, "A public client cannot verify a step-up.");
      expectedClientId = client.id;
      if (str(input.user_id)) expectedUserId = str(input.user_id);
    }
    try {
      const result = verifyStepUp(db, passkeyConfig(req), {
        challengeId: str(input.challenge_id) || str(input.challengeId),
        credential: input.credential,
        payload: input.payload,
        expectedUserId,
        expectedClientId,
      });
      logAuthEvent(db, {
        userId: result.userId,
        eventType: `auth.stepup.${result.action}`,
        clientType: "web",
        credentialType: "passkey",
        ipAddress: requestIp(req),
        userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
        outcome: "success",
        metadata: { action: result.action, credentialId: result.credentialId },
      });
      return {
        response: json({
          step_up_token: result.token,
          expires_at: result.expiresAt,
          action: result.action,
          user_id: result.userId,
        }),
        status: 200,
        owner: result.userId,
      };
    } catch (error) {
      if (error instanceof StepUpError) throw new RequestError(error.status, error.message);
      throw error;
    }
  }

  // ---- OAuth: device authorization grant and PKCE -------------------------

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "device" && parts[2] === "code") {
    const input = await body(req, 8 * 1024);
    throttle("oauth-device-code");
    try {
      const grant = startDeviceGrant(db, {
        clientId: str(input.client_id) || str(input.clientId),
        scope: str(input.scope) || null,
        verificationUri: `${originOf(req)}/activate`,
      });
      return {
        response: json({
          device_code: grant.deviceCode,
          user_code: grant.userCode,
          verification_uri: grant.verificationUri,
          verification_uri_complete: grant.verificationUriComplete,
          expires_in: grant.expiresIn,
          interval: grant.interval,
        }),
        status: 200,
        owner: null,
      };
    } catch (error) {
      if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
      throw error;
    }
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "device" && parts[2] === "verify") {
    const input = await body(req, 8 * 1024);
    const session = authenticate(req, db);
    if (!session) throw new RequestError(401, "Sign in to approve this request.");
    requireCsrf(req, session);
    const code = findDeviceCode(db, str(input.user_code) || str(input.userCode));
    if (!code || code.expires_at <= Date.now()) throw new RequestError(404, "That code is not valid.");
    if (code.approved_by) throw new RequestError(409, "That request was already approved.");
    return {
      response: json({
        id: code.id,
        user_code: code.user_code,
        client_id: code.client_id,
        scope: code.scope,
        status: code.status,
        expires_in_ms: Math.max(0, code.expires_at - Date.now()),
      }),
      status: 200,
      owner: session.user.id,
    };
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "device" && parts[2] && parts[3] === "approve") {
    const session = authenticate(req, db);
    if (!session) throw new RequestError(401, "Sign in to approve this request.");
    requireCsrf(req, session);
    const input = await body(req, 4096);
    try {
      approveDeviceCode(db, parts[2], session.user.id, {
        name: str(input.device_name) || str(input.deviceName) || null,
        platform: str(input.device_platform) || str(input.devicePlatform) || null,
      });
    } catch (error) {
      if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
      throw error;
    }
    logAuthEvent(db, {
      userId: session.user.id,
      eventType: "auth.login.device_grant",
      clientType: "cli",
      credentialType: "device_grant",
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      outcome: "success",
    });
    notify(db, session.user.id, "auth.session", "CLI signed in", "A command line client was authorized.");
    return { response: json({ ok: true }), status: 200, owner: session.user.id };
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "device" && parts[2] && parts[3] === "deny") {
    const session = authenticate(req, db);
    if (!session) throw new RequestError(401, "Sign in to answer this request.");
    requireCsrf(req, session);
    try {
      denyDeviceCode(db, parts[2]);
    } catch (error) {
      if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
      throw error;
    }
    return { response: json({ ok: true }), status: 200, owner: session.user.id };
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "token") {
    const input = await parameters(req, 16 * 1024);
    const grantType = str(input.grant_type) || str(input.grantType);
    throttle("oauth-token", undefined, 240);
    try {
      const basic = clientCredentials(req);
      const clientId = basic?.id || str(input.client_id) || str(input.clientId);
      const secret = basic?.secret ?? (str(input.client_secret) || null);
      if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
        requireClient(db, clientId, secret);
        const pair = redeemDeviceCode(db, {
          deviceCode: str(input.device_code) || str(input.deviceCode),
          clientId,
        });
        return oauthJson(pair);
      }
      if (grantType === "refresh_token") {
        // A refresh token is itself a bearer secret; a client id, when sent,
        // must still authenticate so a public client cannot impersonate a
        // confidential one.
        if (clientId) requireClient(db, clientId, secret);
        const pair = refreshTokens(db, str(input.refresh_token) || str(input.refreshToken));
        return oauthJson(pair);
      }
      if (grantType === "authorization_code") {
        const client = requireClient(db, clientId, secret);
        const pair = redeemAuthorizationCode(db, {
          code: str(input.code),
          codeVerifier: str(input.code_verifier) || str(input.codeVerifier),
          clientId: client.id,
          redirectUri: str(input.redirect_uri) || str(input.redirectUri),
          accessTtlMs: oidcAccessTtl(),
        });
        const user = db.prepare("SELECT id, email, name FROM users WHERE id = ? AND active = 1").get(pair.userId) as
          | Pick<User, "id" | "email" | "name">
          | undefined;
        if (!user) throw new OAuthError(400, "invalid_grant", "That account is no longer active.");
        const idToken = pair.scope.split(/\s+/).includes("openid")
          ? issueIdToken(db, {
              origin: originOf(req),
              client,
              user,
              scope: pair.scope,
              nonce: pair.nonce,
              authTime: pair.authTime,
            })
          : null;
        return oauthJson(pair, idToken);
      }
    } catch (error) {
      if (error instanceof OAuthError) {
        return {
          response: json({ error: error.code, error_description: error.message }, error.status),
          status: error.status,
          owner: null,
        };
      }
      throw error;
    }
    throw new RequestError(400, `That grant type is not supported: ${grantType}`);
  }

  if (method === "GET" && parts[0] === "oauth" && parts[1] === "authorize") {
    const params = new URL(req.url).searchParams;
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const challenge = params.get("code_challenge") ?? "";
    const client = findClient(db, clientId);
    if (!client) throw new RequestError(400, "That client is not registered.");
    if (!client.redirectUris.includes(redirectUri)) throw new RequestError(400, "That redirect address is not registered.");
    if (!challenge) throw new RequestError(400, "A code challenge is required.");
    if ((params.get("code_challenge_method") ?? "S256") !== "S256") throw new RequestError(400, "Only the S256 challenge method is supported.");
    checkScope(client, params.get("scope"));
    const target = new URL("/authorize", originOf(req));
    target.search = params.toString();
    return { response: new Response(null, { status: 302, headers: { location: target.toString() } }), status: 302, owner: null };
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "authorize") {
    const input = await body(req, 8 * 1024);
    const session = authenticate(req, db);
    if (!session) throw new RequestError(401, "Sign in to authorize this client.");
    requireCsrf(req, session);
    const clientId = str(input.client_id) || str(input.clientId);
    const redirectUri = str(input.redirect_uri) || str(input.redirectUri);
    const challenge = str(input.code_challenge) || str(input.codeChallenge);
    const state = str(input.state);
    const nonce = str(input.nonce);
    const client = findClient(db, clientId);
    if (!client) throw new RequestError(400, "That client is not registered.");
    if (!client.redirectUris.includes(redirectUri)) throw new RequestError(400, "That redirect address is not registered.");
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new RequestError(400, "A valid PKCE code challenge is required.");
    const scope = checkScope(client, str(input.scope) || null);
    if (str(input.decision) !== "approve") {
      const denied = new URL(redirectUri);
      denied.searchParams.set("error", "access_denied");
      if (state) denied.searchParams.set("state", state);
      const response = consentRedirect(req, denied.toString());
      return { response, status: response.status, owner: session.user.id };
    }
    const code = createAuthorizationCode(db, {
      clientId,
      userId: session.user.id,
      redirectUri,
      scope,
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      nonce: nonce || null,
    });
    // The approval is recorded so a later consent screen can show what the
    // account already granted and the audit trail can answer why.
    recordConsent(db, session.user.id, clientId, scope);
    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);
    logAuthEvent(db, {
      userId: session.user.id,
      eventType: client.id === "mobilecloud-cli" ? "auth.login.device_grant" : "auth.login.oidc",
      clientType: client.id === "mobilecloud-cli" ? "cli" : "web",
      credentialType: "oidc",
      ipAddress: requestIp(req),
      userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
      outcome: "success",
    });
    const response = consentRedirect(req, target.toString());
    return { response, status: response.status, owner: session.user.id };
  }

  // ---- Custom SSO: OIDC provider, SAML IdP and SCIM provisioning ----------

  if (method === "GET" && parts[0] === ".well-known" && parts[1] === "openid-configuration") {
    return { response: json(discovery(originOf(req))), status: 200, owner: null };
  }

  if (method === "GET" && parts[0] === ".well-known" && parts[1] === "jwks.json") {
    return { response: json(signingJwks(db)), status: 200, owner: null };
  }

  if ((method === "GET" || method === "POST") && parts[0] === "oauth" && parts[1] === "userinfo") {
    const bearer = userFromBearer(db, req.headers.get("authorization"));
    if (!bearer) {
      const headers = new Headers({ "www-authenticate": 'Bearer error="invalid_token"' });
      return {
        response: json({ error: "invalid_token", error_description: "A bearer access token is required." }, 401, headers),
        status: 401,
        owner: null,
      };
    }
    return {
      response: json({ ...userClaims(bearer.user, bearer.token.scope), role: bearer.user.role }),
      status: 200,
      owner: bearer.user.id,
    };
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "revoke") {
    const input = await parameters(req, 8 * 1024);
    const token = str(input.token);
    if (token) revokeOAuthToken(db, token);
    // RFC 7009: an unknown token also answers 200, so the endpoint cannot be
    // used to test whether a token exists.
    return { response: json({}), status: 200, owner: null };
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "introspect") {
    const input = await parameters(req, 8 * 1024);
    const basic = clientCredentials(req);
    try {
      const client = requireClient(db, basic?.id || str(input.client_id), basic?.secret ?? (str(input.client_secret) || null));
      // RFC 7662 expects client authentication. A public client has no secret
      // to prove, so it must not use introspection as an arbitrary-token oracle.
      if (client.public) throw new OAuthError(401, "invalid_client", "Only a confidential client may introspect tokens.");
    } catch (error) {
      if (error instanceof OAuthError) {
        return {
          response: json({ error: error.code, error_description: error.message }, error.status),
          status: error.status,
          owner: null,
        };
      }
      throw error;
    }
    const raw = str(input.token);
    if (!raw) return { response: json({ active: false }), status: 200, owner: null };
    const hash = tokenHash(raw);
    const now = Date.now();
    const access = db.prepare(
      `SELECT a.owner_id AS userId, a.scope, a.client_id AS clientId, a.created_at AS issuedAt, a.expires_at AS expiresAt,
              u.email, u.name, u.active
       FROM access_tokens a JOIN users u ON u.id = a.owner_id WHERE a.token_hash = ?`,
    ).get(hash) as { userId: string; scope: string; clientId: string | null; issuedAt: number; expiresAt: number; email: string; name: string; active: number } | undefined;
    if (access && access.expiresAt > now && access.active === 1) {
      return {
        response: json({
          active: true,
          scope: access.scope,
          client_id: access.clientId,
          token_type: "Bearer",
          exp: Math.floor(access.expiresAt / 1000),
          iat: Math.floor(access.issuedAt / 1000),
          sub: access.userId,
          username: access.email,
          name: access.name,
        }),
        status: 200,
        owner: access.userId,
      };
    }
    const refresh = db.prepare(
      `SELECT r.user_id AS userId, r.scope, r.client_id AS clientId, r.created_at AS issuedAt, r.expires_at AS expiresAt,
              r.used_at AS usedAt, r.revoked, u.email, u.name, u.active
       FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE r.token_hash = ?`,
    ).get(hash) as { userId: string; scope: string; clientId: string | null; issuedAt: number; expiresAt: number; usedAt: number | null; revoked: number; email: string; name: string; active: number } | undefined;
    if (refresh && !refresh.usedAt && refresh.revoked === 0 && refresh.expiresAt > now && refresh.active === 1) {
      return {
        response: json({
          active: true,
          scope: refresh.scope,
          client_id: refresh.clientId,
          token_type: "refresh_token",
          exp: Math.floor(refresh.expiresAt / 1000),
          iat: Math.floor(refresh.issuedAt / 1000),
          sub: refresh.userId,
          username: refresh.email,
        }),
        status: 200,
        owner: refresh.userId,
      };
    }
    // RFC 7662: an unknown, expired or revoked token is simply inactive.
    return { response: json({ active: false }), status: 200, owner: null };
  }

  if (method === "GET" && parts[0] === "oauth" && parts[1] === "logout") {
    return {
      response: json(
        { error: "Use POST to log out. A GET request must never end a session." },
        405,
        new Headers({ allow: "POST" }),
      ),
      status: 405,
      owner: null,
    };
  }

  if (method === "POST" && parts[0] === "oauth" && parts[1] === "logout") {
    const input: Record<string, unknown> = await parameters(req, 8 * 1024);
    // RP-initiated logout is a POST in this deployment. The console's local
    // logout is POST /api/auth/logout; neither path deletes a session on GET.
    const auth = authenticate(req, db);
    requireCsrf(req, auth);
    const hint = str(input.id_token_hint);
    const claims = hint ? decodeJwtPayload(hint) : null;
    const clientId = str(input.client_id) || (typeof claims?.aud === "string" ? claims.aud : "");
    const client = clientId ? findClient(db, clientId) : null;
    const redirect = str(input.post_logout_redirect_uri) || str(input.postLogoutRedirectUri);
    if (redirect && (!client || !client.postLogoutRedirectUris.includes(redirect))) {
      throw new RequestError(400, "That post-logout redirect address is not registered.");
    }
    let sessionId: string | null = null;
    if (auth) {
      if (auth.via === "cookie") {
        const row = db.prepare("SELECT id FROM sessions WHERE token_hash = ?").get(auth.hash) as { id: string | null } | undefined;
        sessionId = row?.id ?? null;
        tx(db, () => {
          db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(auth.hash);
          publish(db, auth.user.id, "session.revoked", sessionId ?? auth.hash, {
            sessionId: sessionId ?? auth.hash,
            reason: "signed_out",
          });
        });
      }
      if (str(input.all) === "1" || str(input.all) === "true") {
        tx(db, () => {
          const rows = db.prepare("SELECT id FROM sessions WHERE user_id = ?").all(auth.user.id) as { id: string }[];
          db.prepare("DELETE FROM sessions WHERE user_id = ?").run(auth.user.id);
          db.prepare("UPDATE access_tokens SET expires_at = ? WHERE owner_id = ?").run(Date.now(), auth.user.id);
          db.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?").run(auth.user.id);
          for (const row of rows) {
            publish(db, auth.user.id, "session.revoked", row.id, { sessionId: row.id, reason: "signed_out_everywhere" });
          }
        });
      }
      const targets = client ? [client] : listClients(db).filter((candidate) => candidate.backchannelLogoutUri);
      for (const target of targets) {
        if (!target.backchannelLogoutUri) continue;
        const logoutToken = issueLogoutToken(db, { origin: originOf(req), client: target, user: auth.user, sessionId });
        // Best effort and never awaited: an offline SP must not fail a logout.
        void deliverBackchannelLogout(target, logoutToken).catch(() => undefined);
      }
      logAuthEvent(db, {
        userId: auth.user.id,
        eventType: "auth.logout",
        clientType: auth.via === "cookie" ? "web" : "cli",
        credentialType: "session",
        sessionId,
        ipAddress: requestIp(req),
        userAgent: req.headers.get("user-agent")?.slice(0, 180) ?? null,
        outcome: "success",
      });
    }
    const headers = new Headers();
    headers.append("set-cookie", cookieHeader(req, "", 0));
    headers.append("set-cookie", csrfCookieHeader(req, "", 0));
    if (redirect) {
      const target = new URL(redirect);
      if (str(input.state)) target.searchParams.set("state", str(input.state));
      headers.set("location", target.toString());
      return { response: new Response(null, { status: 302, headers }), status: 302, owner: auth?.user.id ?? null };
    }
    return { response: json({ ok: true }, 200, headers), status: 200, owner: auth?.user.id ?? null };
  }

  if (method === "GET" && parts[0] === "saml" && parts[1] === "metadata") {
    const config = samlConfig(db, originOf(req));
    const headers = new Headers({
      "content-type": "application/samlmetadata+xml; charset=utf-8",
      "cache-control": "no-store",
    });
    return { response: new Response(buildSamlMetadata(config), { status: 200, headers }), status: 200, owner: null };
  }

  if ((method === "GET" || method === "POST") && parts[0] === "saml" && parts[1] === "sso") {
    const session = authenticate(req, db);
    if (!session) {
      const url = new URL(req.url);
      // The catch-all route sees /api/saml/sso; the browser should be sent
      // back to the standards path the metadata advertises.
      const publicPath = url.pathname.replace(/^\/api\/saml\//, "/saml/");
      const next = method === "GET" ? `${publicPath}${url.search}` : "/";
      const target = new URL("/login", originOf(req));
      target.searchParams.set("next", next);
      return {
        response: new Response(null, { status: 302, headers: { location: target.toString() } }),
        status: 302,
        owner: null,
      };
    }
    const config = samlConfig(db, originOf(req));
    const input: Record<string, unknown> =
      method === "GET" ? Object.fromEntries(new URL(req.url).searchParams) : await parameters(req, 256 * 1024);
    try {
      const request = parseAuthnRequest(db, config, {
        SAMLRequest: str(input.SAMLRequest),
        RelayState: str(input.RelayState),
      });
      const provider = findServiceProvider(db, request.issuer);
      if (!provider) throw new Error("That service provider is not registered.");
      const { html } = buildSamlResponse(config, provider, session.user, request);
      return {
        response: new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        }),
        status: 200,
        owner: session.user.id,
      };
    } catch (error) {
      throw new RequestError(400, error instanceof Error ? error.message : "That SAML request could not be processed.");
    }
  }

  if (parts[0] === "scim" && parts[1] === "v2") {
    const writer = authenticateScim(db, req.headers.get("authorization"));
    if (!writer) {
      return {
        response: scimResponse(scimError(401, "A SCIM bearer token is required."), 401),
        status: 401,
        owner: null,
      };
    }
    const resource = parts[2] ?? "";
    const id = parts[3] ?? "";
    const search = new URL(req.url).searchParams;
    const query = {
      filter: search.get("filter"),
      startIndex: Number(search.get("startIndex") ?? 1),
      count: Number(search.get("count") ?? 100),
    };
    if (method === "GET" && resource === "ServiceProviderConfig") {
      return { response: scimResponse(serviceProviderConfig()), status: 200, owner: writer.ownerId };
    }
    try {
      if (resource === "Users") {
        if (method === "GET" && !id) {
          return { response: scimResponse(scimList(listUsers(db, query))), status: 200, owner: writer.ownerId };
        }
        if (method === "POST" && !id) {
          const result = createUser(db, await body(req));
          return { response: scimResponse(result.body, result.status), status: result.status, owner: writer.ownerId };
        }
        if (method === "GET" && id) {
          const user = getUser(db, id);
          return user
            ? { response: scimResponse(user), status: 200, owner: writer.ownerId }
            : { response: scimResponse(scimError(404, "No such user."), 404), status: 404, owner: writer.ownerId };
        }
        if (method === "PUT" && id) {
          const result = replaceUser(db, id, await body(req));
          return { response: scimResponse(result.body, result.status), status: result.status, owner: writer.ownerId };
        }
        if (method === "PATCH" && id) {
          const result = patchUser(db, id, await body(req));
          return { response: scimResponse(result.body, result.status), status: result.status, owner: writer.ownerId };
        }
        if (method === "DELETE" && id) {
          // A SCIM token must not be able to delete the account that issued
          // it (or the last owner) out from under the deployment.
          if (id === writer.ownerId) {
            return { response: scimResponse(scimError(403, "A SCIM token cannot delete its own owner."), 403), status: 403, owner: writer.ownerId };
          }
          const removed = deleteUser(db, id);
          return removed
            ? { response: scimResponse(null, 204), status: 204, owner: writer.ownerId }
            : { response: scimResponse(scimError(404, "No such user."), 404), status: 404, owner: writer.ownerId };
        }
      }
      if (resource === "Groups") {
        if (method === "GET" && !id) {
          return { response: scimResponse(scimList(listGroups(db, query))), status: 200, owner: writer.ownerId };
        }
        if (method === "POST" && !id) {
          const result = createGroup(db, await body(req));
          return { response: scimResponse(result.body, result.status), status: result.status, owner: writer.ownerId };
        }
        if (method === "GET" && id) {
          const group = getGroup(db, id);
          return group
            ? { response: scimResponse(group), status: 200, owner: writer.ownerId }
            : { response: scimResponse(scimError(404, "No such group."), 404), status: 404, owner: writer.ownerId };
        }
        if (method === "PATCH" && id) {
          const result = patchGroup(db, id, await body(req));
          return { response: scimResponse(result.body, result.status), status: result.status, owner: writer.ownerId };
        }
        if (method === "DELETE" && id) {
          const removed = deleteGroup(db, id);
          return removed
            ? { response: scimResponse(null, 204), status: 204, owner: writer.ownerId }
            : { response: scimResponse(scimError(404, "No such group."), 404), status: 404, owner: writer.ownerId };
        }
      }
    } catch (error) {
      if (error instanceof ScimError) {
        return {
          response: scimResponse(error.body, error.status),
          status: error.status,
          owner: writer.ownerId,
        };
      }
      return {
        response: scimResponse(scimError(400, error instanceof Error ? error.message : "That SCIM request was rejected."), 400),
        status: 400,
        owner: writer.ownerId,
      };
    }
    return {
      response: scimResponse(scimError(404, "That SCIM endpoint does not exist."), 404),
      status: 404,
      owner: writer.ownerId,
    };
  }

  if (method === "GET" && parts[0] === "auth" && parts[1] === "events") {
    const auth = authenticate(req, db);
    if (!auth) throw new RequestError(401, "Sign in required");
    return { response: json({ events: listAuthEvents(db, auth.user.id) }), status: 200, owner: auth.user.id };
  }

  if (method === "POST" && parts[0] === "auth" && parts[1] === "refresh") {
    const input = await body(req, 8 * 1024);
    const session = authenticate(req, db);
    if (!session) throw new RequestError(401, "Sign in required");
    requireCsrf(req, session);
    let pair;
    try {
      pair = refreshTokens(db, str(input.refresh_token) || str(input.refreshToken));
    } catch (error) {
      if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
      throw error;
    }
    logAuthEvent(db, {
      userId: session.user.id,
      eventType: "auth.token.refreshed",
      clientType: "cli",
      credentialType: "token",
      ipAddress: requestIp(req),
      outcome: "success",
    });
    return {
      response: json({
        access_token: pair.accessToken,
        token_type: pair.tokenType,
        expires_in: pair.expiresIn,
        refresh_token: pair.refreshToken,
        scope: pair.scope,
      }),
      status: 200,
      owner: session.user.id,
    };
  }

  const auth = authenticate(req, db);
  if (!auth) throw new RequestError(401, "Sign in required");
  requireCsrf(req, auth);
  const user = auth.user;
  const owner = user.id;
  const operatorMetrics = user.role === "owner" && auth.via === "cookie" && auth.deviceId === null;
  if (key === "GET trading/executions") {
    return { response: json(readStellarExecutions()), status: 200, owner };
  }
  if (method !== "GET" && method !== "HEAD" && !bearerMayWrite(auth, method, parts)) {
    throw new RequestError(403, "This credential may only read the account. Sign in to make changes.");
  }
  // Enforce the account role matrix. A viewer is read-only everywhere except
  // its own credentials, profile and notification preferences.
  const role = normalizeRole(user.role);
  if (method !== "GET" && method !== "HEAD" && role === "viewer" && !viewerMayMutate(parts)) {
    throw new RequestError(403, "Your role is read-only. Ask an account owner to grant write access.");
  }
  if (method !== "GET" && (parts[0] === "tokens" || parts[0] === "sessions" || parts[0] === "webhooks" || parts[0] === "devices"
    || (parts[0] === "auth" && parts[1] === "sessions") || parts[0] === "admin"
    || (parts[0] === "oauth" && parts[1] === "clients")
    || key === "POST device/approve" || (parts[0] === "device" && parts[1] === "pairing")
    || key === "POST protection" || key === "DELETE protection")) {
    requireRecentLogin(auth);
  }
  // Client scoped sessions, listed and revoked by the console and by
  // `mobilecloud sessions` / `mobilecloud revoke-session`.
  if (key === "GET auth/sessions") {
    return {
      response: json({ sessions: listAccountSessions(db, owner, auth.via === "cookie" ? auth.hash : null) }),
      status: 200,
      owner,
    };
  }
  if (method === "DELETE" && parts[0] === "auth" && parts[1] === "sessions" && parts[2]) {
    const target = db.prepare(
      "SELECT id, token_hash AS tokenHash FROM sessions WHERE user_id = ? AND (id = ? OR token_hash = ?)",
    ).get(owner, parts[2], parts[2]) as { id: string | null; tokenHash: string } | undefined;
    if (!target) {
      // A CLI or API credential has no session row; `sessions` lists it as a
      // token, and revoking it retires the token and its refresh chain.
      const token = db.prepare(
        "SELECT id, client_type AS clientType FROM access_tokens WHERE owner_id = ? AND id = ? AND expires_at > ?",
      ).get(owner, parts[2], Date.now()) as { id: string; clientType: string | null } | undefined;
      if (!token) throw new RequestError(404, "Session not found");
      const now = Date.now();
      tx(db, () => {
        db.prepare("UPDATE access_tokens SET expires_at = ? WHERE id = ?").run(now, token.id);
        db.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE access_token_id = ?").run(token.id);
        publish(db, owner, "session.revoked", token.id, {
          sessionId: token.id,
          reason: "revoked_by_user",
          clientType: token.clientType ?? "cli",
        });
      });
      log(owner, "info", "auth", "revoked a client token");
      return { response: json({ ok: true }), status: 200, owner };
    }
    if (auth.via === "cookie" && target.tokenHash === auth.hash) {
      throw new RequestError(400, "That is the current browser session. Sign out instead.");
    }
    tx(db, () => {
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(target.tokenHash);
      publish(db, owner, "session.revoked", target.id ?? target.tokenHash, {
        sessionId: target.id ?? target.tokenHash,
        reason: "revoked_by_user",
      });
    });
    log(owner, "info", "auth", "revoked a client session");
    return { response: json({ ok: true }), status: 200, owner };
  }
  if (key === "GET auth/consents") {
    return {
      response: json({
        consents: listConsents(db, owner),
        clients: listClients(db).map(publicClient),
      }),
      status: 200,
      owner,
    };
  }
  if (method === "DELETE" && parts[0] === "auth" && parts[1] === "consents" && parts[2]) {
    const removed = revokeConsent(db, owner, parts[2]);
    if (!removed) throw new RequestError(404, "Consent not found");
    return { response: json({ ok: true }), status: 200, owner };
  }
  const blocked = inspectRequest(db, owner, req, parts.join("/"), requestId);
  if (blocked) {
    notify(db, owner, "firewall.denied", "Request blocked", blocked.error);
    // The challenge body (nonce, difficulty, algorithm) travels with the 401:
    // without it a client can never solve the proof of work.
    const payload = { error: blocked.error, ...(blocked.body ?? {}) };
    return { response: json(payload, blocked.status), status: blocked.status, owner };
  }

  // OAuth client management (the discovery document names /oauth/clients).
  // Registering a client is account-wide trust; only the owner may do it.
  if (parts[0] === "oauth" && parts[1] === "clients") {
    if (!hasPermission(role, "oauth.manage")) throw new RequestError(403, `Only an account ${roleFor("oauth.manage")} may manage OAuth clients.`);
    const clientId = parts[2] ?? "";
    try {
      if (method === "GET" && !clientId) {
        return { response: json({ clients: listClients(db).map(publicClient) }), status: 200, owner };
      }
      if (method === "POST" && !clientId) {
        const input = await body(req, 16 * 1024);
        const created = createClient(db, {
          clientId: str(input.client_id) || null,
          name: str(input.name),
          redirectUris: stringArray(input.redirect_uris),
          postLogoutRedirectUris: stringArray(input.post_logout_redirect_uris),
          scopes: Array.isArray(input.scopes) ? stringArray(input.scopes) : undefined,
          grantTypes: Array.isArray(input.grant_types) ? stringArray(input.grant_types) : undefined,
          public: input.public !== false,
          backchannelLogoutUri: str(input.backchannel_logout_uri) || null,
        });
        log(owner, "info", "auth", `registered OAuth client ${created.client.id}`);
        return {
          response: json({ client: publicClient(created.client), client_secret: created.secret }, 201),
          status: 201,
          owner,
        };
      }
      if (method === "GET" && clientId) {
        const client = findClient(db, clientId);
        if (!client) throw new RequestError(404, "Client not found");
        return { response: json({ client: publicClient(client) }), status: 200, owner };
      }
      if (method === "PATCH" && clientId) {
        const input = await body(req, 16 * 1024);
        const updated = updateClient(db, clientId, {
          name: str(input.name) || undefined,
          redirectUris: Array.isArray(input.redirect_uris) ? stringArray(input.redirect_uris) : undefined,
          postLogoutRedirectUris: Array.isArray(input.post_logout_redirect_uris) ? stringArray(input.post_logout_redirect_uris) : undefined,
          scopes: Array.isArray(input.scopes) ? stringArray(input.scopes) : undefined,
          backchannelLogoutUri:
            input.backchannel_logout_uri === undefined ? undefined : str(input.backchannel_logout_uri) || null,
        });
        log(owner, "info", "auth", `updated OAuth client ${clientId}`);
        return { response: json({ client: publicClient(updated) }), status: 200, owner };
      }
      if (method === "DELETE" && clientId) {
        if (!deleteClient(db, clientId)) throw new RequestError(404, "Client not found");
        log(owner, "warn", "auth", `deleted OAuth client ${clientId}`);
        return { response: json({ ok: true }), status: 200, owner };
      }
    } catch (error) {
      if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
      throw error;
    }
    throw new RequestError(405, "That method is not supported for OAuth clients.");
  }

  // ---- SSO administration (owner only) ------------------------------------
  // Registering an application that can receive identity claims is an
  // account-wide trust decision, so it is limited to the owner role.
  if (parts[0] === "admin") {
    if (!hasPermission(role, "sso.manage")) throw new RequestError(403, `Only an account ${roleFor("sso.manage")} may manage SSO.`);
    const resource = parts[1] ?? "";
    const id = parts[2] ?? "";
    if (resource === "signing-keys") {
      if (method === "GET" && !id) {
        const keys = db.prepare("SELECT kid, alg, active, created_at AS createdAt FROM signing_keys WHERE alg = 'RS256' ORDER BY created_at DESC").all();
        return { response: json({ keys }), status: 200, owner };
      }
      if (method === "POST" && id === "rotate") {
        try {
          const rotated = rotateSigningKey(db);
          log(owner, "warn", "auth", `rotated the OIDC signing key to ${rotated.kid}`);
          return { response: json({ ok: true, ...rotated }), status: 200, owner };
        } catch (error) {
          throw new RequestError(409, error instanceof Error ? error.message : "The signing key could not be rotated.");
        }
      }
    }
    if (resource === "sso" && method === "GET") {
      return {
        response: json({
          issuer: originOf(req),
          clients: listClients(db).map(publicClient),
          serviceProviders: listServiceProviders(db),
          signingKey: ensureSigningKey(db).kid,
        }),
        status: 200,
        owner,
      };
    }
    if (resource === "oidc-clients") {
      if (method === "GET" && !id) {
        return { response: json({ clients: listClients(db).map(publicClient) }), status: 200, owner };
      }
      if (method === "POST" && !id) {
        const input = await body(req, 16 * 1024);
        try {
          const created = createClient(db, {
            clientId: str(input.client_id) || null,
            name: str(input.name),
            redirectUris: stringArray(input.redirect_uris),
            postLogoutRedirectUris: stringArray(input.post_logout_redirect_uris),
            scopes: Array.isArray(input.scopes) ? stringArray(input.scopes) : undefined,
            grantTypes: Array.isArray(input.grant_types) ? stringArray(input.grant_types) : undefined,
            public: input.public !== false,
            backchannelLogoutUri: str(input.backchannel_logout_uri) || null,
          });
          log(owner, "info", "auth", `registered OIDC client ${created.client.id}`);
          return {
            response: json({ client: publicClient(created.client), client_secret: created.secret }, 201),
            status: 201,
            owner,
          };
        } catch (error) {
          if (error instanceof OAuthError) throw new RequestError(error.status, error.message);
          throw error;
        }
      }
      if (method === "DELETE" && id) {
        if (!deleteClient(db, id)) throw new RequestError(404, "Client not found");
        log(owner, "warn", "auth", `deleted OIDC client ${id}`);
        return { response: json({ ok: true }), status: 200, owner };
      }
    }
    if (resource === "saml-sps") {
      if (method === "GET" && !id) {
        return { response: json({ service_providers: listServiceProviders(db) }), status: 200, owner };
      }
      if (method === "POST" && !id) {
        const input = await body(req, 64 * 1024);
        try {
          const provider = createServiceProvider(db, {
            entityId: str(input.entity_id) || str(input.entityId),
            acsUrl: str(input.acs_url) || str(input.acsUrl),
            sloUrl: str(input.slo_url) || str(input.sloUrl) || null,
            certificatePem: str(input.certificate_pem) || str(input.certificatePem) || null,
            nameIdFormat: str(input.name_id_format) || str(input.nameIdFormat) || null,
          });
          log(owner, "info", "auth", `registered SAML SP ${provider.entityId}`);
          return { response: json({ service_provider: provider }, 201), status: 201, owner };
        } catch (error) {
          throw new RequestError(400, error instanceof Error ? error.message : "That service provider was rejected.");
        }
      }
      if (method === "DELETE" && id) {
        if (!deleteServiceProvider(db, id)) throw new RequestError(404, "Service provider not found");
        return { response: json({ ok: true }), status: 200, owner };
      }
    }
    if (resource === "scim-tokens") {
      if (method === "GET" && !id) {
        return { response: json({ tokens: listScimTokens(db, owner) }), status: 200, owner };
      }
      if (method === "POST" && !id) {
        const input = await body(req, 8 * 1024);
        const created = createScimToken(db, owner, str(input.name) || "SCIM provisioning");
        log(owner, "info", "auth", "issued a SCIM token");
        return { response: json(created, 201), status: 201, owner };
      }
      if (method === "DELETE" && id) {
        if (!revokeScimToken(db, owner, id)) throw new RequestError(404, "Token not found");
        return { response: json({ ok: true }), status: 200, owner };
      }
    }
    throw new RequestError(404, "Unknown SSO administration endpoint");
  }

  // Authorized catch-up feed. A client that was offline (or whose socket
  // dropped) replays from its last cursor and receives every change it missed,
  // scoped to its own account. Returns the new cursor to persist.
  if (key === "GET sync/changes") {
    const params = new URL(req.url).searchParams;
    const rawCursor = Number(params.get("cursor") ?? 0);
    const cursor = Number.isSafeInteger(rawCursor) && rawCursor > 0 ? rawCursor : 0;
    const rawLimit = Number(params.get("limit") ?? 500);
    const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(1000, rawLimit) : 500;
    const page = snapshot(db, () => changesSince(db, owner, cursor, limit));
    return { response: json({ ...page, account_id: owner }), status: 200, owner };
  }

  if (key === "GET overview") {
    const result = snapshot(db, () => ({
      cursor: latestSeq(db, owner),
      user: db.prepare("SELECT id, email, name, role, plan FROM users WHERE id = ?").get(owner) ?? user,
      projects: listProjects(owner),
      deployments: listDeployments(owner),
      domains: listDomains(owner),
      databases: listDatabases(owner),
      functions: listFunctions(owner),
      objects: listObjects(owner),
      logs: listLogs(owner),
      team: listTeam(owner),
      settings: listSettings(owner),
      metrics: collectMetrics(db, owner, operatorMetrics),
      host: collectHost(operatorMetrics),
      billing: billing(user),
      usage: collectUsage(db, owner, user.plan),
      firewall: { rules: listRules(db, owner), events: listFirewallEvents(db, owner), traffic: trafficSummary(db, owner) },
      observability: collectObservability(db, owner),
      vitals: summarizeVitals(db, owner),
      builds: listAccountBuilds(db, owner),
      workflows: listWorkflows(db, owner),
      drives: listDrives(db, owner),
      capabilities: capabilities(),
      notifications: listNotifications(db, owner),
      sessions: listSessions(db, owner, auth.via === "cookie" ? auth.hash : null),
      tokens: listTokens(db, owner),
      webhooks: listWebhooks(db, owner),
      webhookDeliveries: listDeliveries(db, owner, 25),
      por: porState(db, owner),
      protection: protectionStatus(db, owner, readGate(req)),
      identity: identityProviders(db, owner),
    }));
    return { response: json(result), status: 200, owner };
  }

  if (key === "GET health/subsystems") {
    // The global health banner. Each entry is a check this process really
    // performed; a subsystem that is not deployed is reported as
    // `unconfigured`, never as a failure.
    const report = await collectSubsystems(db, {
      realtimeUrl: process.env.MOBILECLOUD_REALTIME_URL ?? `http://127.0.0.1:${realtimePort()}`,
      engineUrl: process.env.MOBILECLOUD_ENGINE ?? null,
      dnsApiUrl: process.env.MOBILECLOUD_DNS_API ?? null,
    });
    return { response: json(report), status: 200, owner };
  }
  if (key === "GET blockchain/latency") {
    // `?force=1` (the "Probe now" button) bypasses the short-lived cache but
    // still shares an in-flight run, so a manual refresh cannot stack probes.
    const force = new URL(req.url).searchParams.get("force") === "1";
    return { response: json(await collectChainHealth(db, { force })), status: 200, owner };
  }
  if (key === "GET metrics") return { response: json(collectMetrics(db, owner, operatorMetrics)), status: 200, owner };
  if (key === "GET host") return { response: json(collectHost(operatorMetrics)), status: 200, owner };
  if (key === "GET usage") return { response: json(collectUsage(db, owner, user.plan)), status: 200, owner };
  if (key === "GET por") return { response: json(porState(db, owner)), status: 200, owner };
  if (key === "POST por") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may publish a reserve attestation.");
    // Ingestion for the (external) attestor: it publishes the por-kernel output
    // verbatim. The control plane never computes a reserve ratio itself.
    const porInput = await body(req);
    const validated = validateAttestation(porInput);
    if (!validated.ok) return { response: json({ error: validated.error }, 400), status: 400, owner };
    const signatures = readAttestationSignatures(porInput.signatures);
    if (!signatures.ok) return { response: json({ error: signatures.error }, 400), status: 400, owner };
    const registry = parseSignerRegistry();
    const quorum = verifyQuorum(validated.value, signatures.value, registry);
    // With a registry configured, a signature that does not verify is fatal:
    // the attestation is not stored at all.
    if (registry.signers.length > 0 && !quorum.verified) {
      return { response: json({ error: quorum.reason, quorum: quorum.marker }, 400), status: 400, owner };
    }
    const attestation = tx(db, () => {
      const row = insertAttestation(db, owner, { ...validated.value, quorum: quorum.marker });
      publish(db, owner, "por.attested", row.id, { status: row.status, reserveRatioBps: row.reserveRatioBps, verified: quorum.verified });
      return row;
    });
    return { response: json({ ok: true, attestation, verified: quorum.verified, reason: quorum.reason }, 201), status: 201, owner };
  }
  if (key === "GET webhook-deliveries") {
    return { response: json({ deliveries: listDeliveries(db, owner, 100) }), status: 200, owner };
  }
  if (parts[0] === "firewall" && parts[1] === "traffic" && method === "GET") {
    const range = (new URL(req.url).searchParams.get("range") ?? "24h") as RangeKey;
    if (!(["5m", "15m", "30m", "1h", "6h", "24h", "7d", "30d"] as RangeKey[]).includes(range)) return { response: json({ error: "Unknown range" }, 400), status: 400, owner };
    return { response: json(trafficSummary(db, owner, range)), status: 200, owner };
  }
  if (parts[0] === "analytics" && method === "GET") {
    const range = (new URL(req.url).searchParams.get("range") ?? "24h") as RangeKey;
    if (!(["5m", "15m", "30m", "1h", "6h", "24h", "7d", "30d"] as RangeKey[]).includes(range)) return { response: json({ error: "Unknown range" }, 400), status: 400, owner };
    return { response: json(collectAnalytics(db, owner, range)), status: 200, owner };
  }
  if (key === "GET search") {
    const q = `%${(new URL(req.url).searchParams.get("q") ?? "").trim().toLowerCase()}%`;
    const projects = db.prepare("SELECT id, name FROM projects WHERE owner_id = ? AND name LIKE ? LIMIT 8").all(owner, q);
    return { response: json({ projects }), status: 200, owner };
  }
  if (key === "POST events") {
    const input = await body(req);
    if (listSettings(owner).recordPageViews === false) return { response: json({ skipped: true }), status: 200, owner };
    const page = str(input.path).slice(0, 120) || "/";
    log(owner, "info", "nav", `opened ${page}`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST projects") {
    const input = await body(req);
    const name = safeSlug(str(input.name), "Project name");
    const framework = str(input.framework) || "Next.js";
    if (!["Next.js", "Vite", "Astro", "Nuxt", "Remix", "React"].includes(framework)) {
      return { response: json({ error: "Unknown framework" }, 400), status: 400, owner };
    }
    const repoUrl = str(input.repoUrl);
    if (repoUrl && !isGitUrl(repoUrl)) {
      return { response: json({ error: "Enter an HTTPS repository URL without embedded credentials, query, or fragment" }, 400), status: 400, owner };
    }
    const id = newId();
    tx(db, () => {
      db.prepare(
        "INSERT INTO projects (id, owner_id, name, framework, target, repo_url, created_at) VALUES (?, ?, ?, ?, 'production', ?, ?)",
      ).run(id, owner, name, framework, repoUrl || null, Date.now());
      publish(db, owner, "project.created", id, { id, name, framework, target: "production", repoUrl: repoUrl || null });
    });
    log(owner, "info", "projects", `created ${name}`);
    return { response: json({ ok: true, id, repoUrl: repoUrl || null }), status: 201, owner };
  }
  if (method === "PATCH" && parts[0] === "projects" && parts.length === 2) {
    const input = await body(req);
    if (input.repoUrl !== null && typeof input.repoUrl !== "string") throw new RequestError(400, "Provide a repository URL or null");
    const repoUrl = str(input.repoUrl) || null;
    if (repoUrl && !isGitUrl(repoUrl)) throw new RequestError(400, "Enter an HTTPS repository URL without embedded credentials, query, or fragment");
    tx(db, () => {
      const changed = db.prepare("UPDATE projects SET repo_url = ? WHERE owner_id = ? AND id = ?").run(repoUrl, owner, parts[1]);
      if (!changed.changes) throw new RequestError(404, "Project not found");
      publish(db, owner, "project.updated", parts[1], { id: parts[1], repoUrl });
    });
    return { response: json({ ok: true, id: parts[1], repoUrl }), status: 200, owner };
  }
  if (method === "DELETE" && parts[0] === "projects" && parts[1]) {
    const existing = db.prepare("SELECT name FROM projects WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { name: string }
      | undefined;
    if (!existing) return { response: json({ error: "Project not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM deployments WHERE owner_id = ? AND project_id = ?").run(owner, parts[1]);
      db.prepare("DELETE FROM domains WHERE owner_id = ? AND project_id = ?").run(owner, parts[1]);
      db.prepare("DELETE FROM projects WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
      publish(db, owner, "project.deleted", parts[1], { id: parts[1], name: existing.name });
    });
    log(owner, "warn", "projects", `deleted ${parts[1]}`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "GET deployments/github") {
    return { response: json(await readGithubDeployments()), status: 200, owner };
  }

  if (key === "POST deployments/github/dispatch") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may start a production workflow.");
    requireCsrf(req, auth);
    requireRecentLogin(auth);
    const input = await body(req, 4096);
    const workflow = str(input.workflow) || "ci";
    const result = await dispatchGithubWorkflow(workflow, str(input.ref) || "main");
    if (!result.ok) throw new RequestError(result.status, result.reason);
    log(owner, "info", "deployments", `dispatched GitHub workflow ${result.workflow} on ${result.ref}`);
    return { response: json({ ok: true, workflow: result.workflow, ref: result.ref }), status: 202, owner };
  }

  if (method === "POST" && parts[0] === "deployments" && parts[1] === "github" && parts[2] && parts[3] === "cancel") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may cancel a workflow.");
    requireCsrf(req, auth);
    requireRecentLogin(auth);
    const result = await cancelGithubRun(Number(parts[2]));
    if (!result.ok) throw new RequestError(result.status, result.reason);
    log(owner, "warn", "deployments", `cancelled GitHub run ${parts[2]}`);
    return { response: json({ ok: true, runId: Number(parts[2]) }), status: 202, owner };
  }

  if (key === "POST deployments") {
    const input = await body(req);
    const project = db.prepare("SELECT id, name, repo_url AS repoUrl FROM projects WHERE owner_id = ? AND id = ?")
      .get(owner, str(input.projectId)) as { id: string; name: string; repoUrl: string | null } | undefined;
    if (!project) return { response: json({ error: "Project not found" }, 404), status: 404, owner };

    const override = str(input.repoUrl);
    if (override && !isGitUrl(override)) {
      return { response: json({ error: "Enter an HTTPS repository URL without embedded credentials, query, or fragment" }, 400), status: 400, owner };
    }
    if (override && override !== project.repoUrl) {
      tx(db, () => {
        db.prepare("UPDATE projects SET repo_url = ? WHERE owner_id = ? AND id = ?").run(override, owner, project.id);
        publish(db, owner, "project.updated", project.id, { id: project.id, name: project.name, repoUrl: override });
      });
    }
    const repoUrl = override || project.repoUrl || "";

    if (!repoUrl) {
      recordDeployment(db, owner, project, "blocked", NO_REPO_NOTE);
      log(owner, "warn", "builder", `${project.name}: ${NO_REPO_NOTE}`);
      notify(db, owner, "deployment.blocked", "Deployment not built", `${project.name}: ${NO_REPO_NOTE}`);
      return { response: json({ ok: true, status: "blocked", note: NO_REPO_NOTE }), status: 403, owner };
    }

    const builder = builderConfig();
    if (!builder.enabled) {
      recordDeployment(db, owner, project, "blocked", BUILDER_DISABLED);
      log(owner, "warn", "builder", `${project.name}: ${BUILDER_DISABLED}`);
      return { response: json({ ok: true, status: "blocked", note: BUILDER_DISABLED }), status: 403, owner };
    }
    // The engine is the authority: it re-validates the project, clone URL and
    // ref, and refuses anything it was not configured for.
    const dispatched = await dispatchDeploy(builder, { project: project.name, cloneUrl: repoUrl, branch: str(input.branch) || "main", commit: str(input.commit) || undefined });
    if (!dispatched.ok) {
      recordDeployment(db, owner, project, "failed", dispatched.note);
      log(owner, "error", "builder", `${project.name}: ${dispatched.note}`);
      notify(db, owner, "deployment.failed", "Deployment dispatch failed", `${project.name}: ${dispatched.note}`);
      return { response: json({ ok: false, status: "failed", note: dispatched.note }), status: 502, owner };
    }
    const deployId = recordDeployment(db, owner, project, "queued", dispatched.note);
    log(owner, "info", "builder", `${project.name}: ${dispatched.note}`);
    notify(db, owner, "deployment.queued", "Deployment queued", `${project.name}: ${dispatched.note}`);
    return { response: json({ ok: true, status: "queued", deploymentId: deployId, note: dispatched.note }), status: 202, owner };
  }

  if (method === "POST" && parts[0] === "deployments" && parts[2] === "rollback") {
    const input = await body(req);
    const deployId = str(input.deployId);
    const project = db.prepare("SELECT id, name FROM projects WHERE owner_id = ? AND id = ?")
      .get(owner, str(input.projectId)) as { id: string; name: string } | undefined;
    const builder = builderConfig();
    if (!builder.enabled) return { response: json({ ok: false, status: "blocked", note: BUILDER_DISABLED }), status: 503, owner };
    if (!project || !deployId) return { response: json({ error: "A project and a deployment id are required" }, 400), status: 400, owner };
    const rolled = await dispatchRollback(builder, project.name, deployId);
    if (!rolled.ok) {
      log(owner, "error", "builder", `${project.name}: rollback failed: ${rolled.note}`);
      return { response: json({ ok: false, status: "failed", note: rolled.note }), status: 502, owner };
    }
    recordDeployment(db, owner, project, "rolled_back", rolled.note);
    log(owner, "warn", "builder", `${project.name}: rolled back to ${deployId}`);
    notify(db, owner, "deployment.rolled_back", "Deployment rolled back", `${project.name}: ${deployId}`);
    return { response: json({ ok: true, status: "rolled_back", note: rolled.note }), status: 200, owner };
  }

  if (key === "GET builder") {
    const builder = builderConfig();
    const reachable = builder.enabled ? await probeBuilder(builder) : false;
    return {
      response: json({
        enabled: builder.enabled,
        // The internal engine address is operator-only; a viewer/member has no
        // reason to learn the control plane's loopback topology.
        baseUrl: role === "owner" ? builder.url : "",
        reachable,
        detail: builder.enabled
          ? reachable ? "The engine is reachable." : "The engine is configured but did not answer its health probe."
          : BUILDER_DISABLED,
      }),
      status: 200,
      owner,
    };
  }
  if (method === "GET" && parts[0] === "builder" && parts[1] === "deployments" && parts[2]) {
    const builder = builderConfig();
    if (!builder.enabled) throw new RequestError(503, BUILDER_DISABLED);
    const project = db.prepare("SELECT name FROM projects WHERE owner_id = ? AND id = ?").get(owner, parts[2]) as { name: string } | undefined;
    if (!project) return { response: json({ error: "Project not found" }, 404), status: 404, owner };
    try {
      const upstream = await fetch(`${builder.url}/api/v1/deployments/${encodeURIComponent(project.name)}`, {
        headers: { authorization: `Bearer ${builder.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      return { response: new Response(await upstream.text(), { status: upstream.status, headers: { "content-type": "application/json" } }), status: upstream.status, owner };
    } catch (error) {
      throw new RequestError(503, `Engine unreachable: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  // ---- Domain configuration lifecycle -------------------------------------
  //
  // Adding a domain only stores intent plus the DNS instructions the operator
  // must follow; nothing here claims DNS, SSL or health has succeeded. Those
  // three signals are updated solely by verification (and, in Phase 2, the
  // Cloudflare integration), and the lifecycle status is always *derived* from
  // them, never written as a fixed string.

  if (key === "POST domains/detect-provider") {
    const input = await body(req, 8 * 1024);
    const check = validateHostname(str(input.domain));
    if (!check.ok) return { response: json({ error: check.error }, 400), status: 400, owner };
    const detection = await detectDnsProvider(check.host);
    return {
      response: json({
        detected: detection.detected,
        domain: check.host,
        provider: detection.provider
          ? { id: detection.provider.id, name: detection.provider.name, logo: detection.provider.logo, autoConfig: detection.provider.autoConfig, zoneConnected: false, zoneId: null }
          : null,
        nameservers: detection.nameservers,
        existingRecords: [],
        error: detection.error,
        note: detection.provider?.autoConfig
          ? "Automatic record configuration is not enabled in this build. Add the records shown, then verify."
          : "Add the DNS records shown for this domain, then run verification.",
      }),
      status: 200,
      owner,
    };
  }

  if (key === "GET domains") {
    return { response: json({ domains: listDomains(owner) }), status: 200, owner };
  }

  if (key === "POST domains") {
    const input = await body(req);
    const existing = (db.prepare("SELECT host FROM domains WHERE owner_id = ?").all(owner) as { host: string }[]).map((row) => row.host);
    const check = validateHostname(str(input.host), existing);
    if (!check.ok) return { response: json({ error: check.error }, 400), status: 400, owner };
    const project = db.prepare("SELECT id FROM projects WHERE owner_id = ? AND name = ?").get(owner, str(input.project)) as { id: string } | undefined;
    if (!project) return { response: json({ error: "Project not found" }, 404), status: 404, owner };

    const requestedMethod = str(input.verificationMethod);
    const verificationMethod: VerificationMethod = (["cname", "txt", "http", "auto"] as const).includes(requestedMethod as VerificationMethod)
      ? (requestedMethod as VerificationMethod)
      : "cname";

    const detection = await detectDnsProvider(check.host);
    const tunnelTarget = domainTunnelTarget();
    const verificationToken = `mc-verify=${randomBytes(9).toString("hex")}`;
    const detail = tunnelTarget
      ? `Add a CNAME for ${check.host} pointing at ${tunnelTarget}, then verify.`
      : "Saved. This deployment has not published a tunnel target, so the CNAME value is not known yet.";
    const id = newId();
    const now = Date.now();
    tx(db, () => {
      db.prepare(
        `INSERT INTO domains (id, owner_id, project_id, host, status, detail, created_at, dns_provider, dns_status, ssl_status, health_status, tunnel_target, verification_token, verification_method, updated_at)
         VALUES (?, ?, ?, ?, 'pending_dns', ?, ?, ?, 'pending', 'none', 'unknown', ?, ?, ?, ?)`,
      ).run(id, owner, project.id, check.host, detail, now, detection.provider?.id ?? null, tunnelTarget, verificationToken, verificationMethod, now);
      publish(db, owner, "domain.created", id, { domainId: id, host: check.host, project: str(input.project) });
    });
    log(owner, "info", "domains", `added ${check.host}`);
    const created = readDomain(db, owner, id);
    return { response: json({ ok: true, domain: created ? rowToDomain(created) : null }), status: 201, owner };
  }

  if (method === "GET" && parts[0] === "domains" && parts[1] && parts.length === 2) {
    const row = readDomain(db, owner, parts[1]);
    if (!row) return { response: json({ error: "Domain not found" }, 404), status: 404, owner };
    return { response: json({ domain: rowToDomain(row) }), status: 200, owner };
  }

  if (method === "GET" && parts[0] === "domains" && parts[1] && parts[2] === "certificate") {
    const row = readDomain(db, owner, parts[1]);
    if (!row) return { response: json({ error: "Domain not found" }, 404), status: 404, owner };
    const domain = rowToDomain(row);
    return {
      response: json({
        host: domain.host,
        sslStatus: domain.sslStatus,
        sslExpiresAt: domain.sslExpiresAt,
        sslIssuer: domain.sslIssuer,
        tunnelTarget: domain.tunnelTarget,
        note: domain.sslStatus === "none" ? "No certificate has been issued for this host yet." : null,
      }),
      status: 200,
      owner,
    };
  }

  if (method === "GET" && parts[0] === "domains" && parts[1] && parts[2] === "propagation") {
    const row = readDomain(db, owner, parts[1]);
    if (!row) return { response: json({ error: "Domain not found" }, 404), status: 404, owner };
    return { response: json({ propagation: parseDomainJson<DomainPropagation>(row.propagation) }), status: 200, owner };
  }

  if (method === "PUT" && parts[0] === "domains" && parts[1] && parts.length === 2) {
    const row = readDomain(db, owner, parts[1]);
    if (!row) return { response: json({ error: "Domain not found" }, 404), status: 404, owner };
    const input = await body(req);
    const projectName = str(input.project);
    let projectId: string | null = null;
    if (projectName) {
      const project = db.prepare("SELECT id FROM projects WHERE owner_id = ? AND name = ?").get(owner, projectName) as { id: string } | undefined;
      if (!project) return { response: json({ error: "Project not found" }, 404), status: 404, owner };
      projectId = project.id;
    }
    const requestedMethod = str(input.verificationMethod);
    const verificationMethod = (["cname", "txt", "http", "auto"] as const).includes(requestedMethod as VerificationMethod)
      ? requestedMethod
      : null;
    if (!projectId && !verificationMethod) return { response: json({ error: "Nothing to update" }, 400), status: 400, owner };
    const now = Date.now();
    tx(db, () => {
      if (projectId) db.prepare("UPDATE domains SET project_id = ?, updated_at = ? WHERE owner_id = ? AND id = ?").run(projectId, now, owner, row.id);
      if (verificationMethod) db.prepare("UPDATE domains SET verification_method = ?, updated_at = ? WHERE owner_id = ? AND id = ?").run(verificationMethod, now, owner, row.id);
    });
    const updated = readDomain(db, owner, row.id);
    return { response: json({ ok: true, domain: updated ? rowToDomain(updated) : null }), status: 200, owner };
  }

  if (method === "POST" && parts[0] === "domains" && parts[1] && parts[2] === "verify") {
    const row = readDomain(db, owner, parts[1]);
    if (!row) return { response: json({ error: "Domain not found" }, 404), status: 404, owner };
    const domain = rowToDomain(row);

    let dnsStatus: DnsSignal;
    let detail: string;
    let lastError: DomainLastError | null = null;

    const useTxt = domain.verificationMethod === "txt" || (domain.verificationMethod === "auto" && !domain.tunnelTarget);
    if (useTxt) {
      if (!domain.verificationToken) {
        dnsStatus = "pending";
        detail = "This domain has no verification token yet.";
      } else {
        const check = await checkTxtToken(domain.host, domain.verificationToken);
        dnsStatus = check.status;
        detail = dnsStatus === "verified"
          ? "Ownership token found. DNS is verified."
          : dnsStatus === "misconfigured"
            ? `A TXT record exists but does not carry the expected token (found ${check.found.length}).`
            : "No ownership TXT record was found yet.";
        if (dnsStatus === "misconfigured") lastError = { code: "CNAME_WRONG_TARGET", message: detail, at: Date.now() };
      }
    } else {
      const check = await checkCname(domain.host, domain.tunnelTarget);
      dnsStatus = check.status;
      if (dnsStatus === "verified") {
        detail = "CNAME points at the tunnel. DNS is verified.";
      } else if (dnsStatus === "misconfigured") {
        if (check.conflict) {
          detail = `An ${check.conflict} record exists for this hostname. Remove it before adding a CNAME.`;
          lastError = { code: "A_RECORD_CONFLICT", message: detail, at: Date.now() };
        } else {
          detail = `CNAME points to ${check.found ?? "an unknown target"}, expected ${check.expected ?? "the tunnel target"}.`;
          lastError = { code: "CNAME_WRONG_TARGET", message: detail, at: Date.now() };
        }
      } else if (dnsStatus === "missing") {
        detail = check.expected ? `No CNAME record found. Add a CNAME pointing at ${check.expected}.` : "No CNAME record found yet.";
        lastError = check.expected ? { code: "CNAME_MISSING", message: detail, at: Date.now() } : null;
      } else {
        detail = "DNS lookup is still pending; no record was visible yet.";
      }
    }

    const now = Date.now();
    const verifiedAt = dnsStatus === "verified" ? now : row.dns_verified_at;
    const healthStatus = (row.health_status || "unknown") as HealthSignal;
    const sslStatus = (row.ssl_status || "none") as SslSignal;
    const status = deriveStatus({ dnsStatus, sslStatus, healthStatus, sslExpiresAt: row.ssl_expires_at, now, suspended: row.status === "suspended", deleting: false });
    const propagation: DomainPropagation = { regions: [{ name: "public-resolver", resolved: dnsStatus === "verified" }], lastCheckedAt: now };
    tx(db, () => {
      db.prepare(
        "UPDATE domains SET dns_status = ?, detail = ?, status = ?, dns_verified_at = ?, propagation = ?, last_error = ?, updated_at = ? WHERE owner_id = ? AND id = ?",
      ).run(dnsStatus, detail, status, verifiedAt, JSON.stringify(propagation), lastError ? JSON.stringify(lastError) : null, now, owner, row.id);
      if (dnsStatus === "verified") publish(db, owner, "domain.dns_verified", row.id, { domainId: row.id, verifiedAt: now });
      else if (dnsStatus === "misconfigured") publish(db, owner, "domain.dns_failed", row.id, { domainId: row.id, error: detail });
      else publish(db, owner, "domain.dns_pending", row.id, { domainId: row.id });
    });
    const updated = readDomain(db, owner, row.id);
    return { response: json({ ok: true, domain: updated ? rowToDomain(updated) : null }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "domains" && parts[1]) {
    const existing = db.prepare("SELECT host FROM domains WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { host: string }
      | undefined;
    if (!existing) return { response: json({ error: "Domain not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM domains WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
      publish(db, owner, "domain.deleted", parts[1], { domainId: parts[1] });
    });
    log(owner, "info", "domains", `removed ${existing.host}`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST databases") {
    const name = safeSlug(str((await body(req)).name), "Database name");
    const existing = db.prepare("SELECT id FROM db_files WHERE owner_id = ? AND name = ?").get(owner, name);
    if (existing) return { response: json({ error: "A database with this name already exists" }, 409), status: 409, owner };
    const dir = join(dataRoot(), "databases", owner);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.sqlite`);
    if (existsSync(file)) return { response: json({ error: "Database file already exists on disk" }, 409), status: 409, owner };
    const sqlite = new DatabaseSync(file);
    try {
      sqlite.exec("CREATE TABLE IF NOT EXISTS _mobilecloud_meta (key TEXT PRIMARY KEY, value TEXT);");
      sqlite.prepare("INSERT OR REPLACE INTO _mobilecloud_meta (key, value) VALUES ('initialized_at', ?)").run(String(Date.now()));
    } finally {
      sqlite.close();
    }
    const id = newId();
    tx(db, () => {
      db.prepare("INSERT INTO db_files (id, owner_id, name, path, created_at) VALUES (?, ?, ?, ?, ?)").run(id, owner, name, file, Date.now());
      publish(db, owner, "configuration.updated", id, { resource: "database", id, name });
    });
    log(owner, "info", "databases", `initialized ${name}.sqlite`);
    return { response: json({ ok: true, id, bytes: statSync(file).size }), status: 201, owner };
  }

  if (method === "POST" && parts[0] === "databases" && parts[1] && parts[2] === "query") {
    const row = db.prepare("SELECT id, name, path FROM db_files WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!row || !existsSync(row.path)) return { response: json({ error: "Database not found" }, 404), status: 404, owner };
    const input = await body(req, 32 * 1024);
    const sql = str(input.sql);
    if (!sql || sql.length > 16_384) throw new RequestError(400, "A SQL query up to 16 KB is required");
    const readOnly = input.readOnly !== false;
    const sqlite = new DatabaseSync(row.path, readOnly ? { readOnly: true } : undefined);
    try {
      sqlite.exec("PRAGMA busy_timeout = 250;");
      const trimmed = sql.trim();
      if (/^(SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(trimmed)) {
        const rows = sqlite.prepare(trimmed).all().slice(0, 100);
        const columns = rows.length ? Object.keys(rows[0] as Record<string, unknown>) : [];
        return { response: json({ ok: true, columns, rows, truncated: rows.length === 100 }), status: 200, owner };
      }
      if (readOnly) {
        throw new RequestError(400, "Write SQL requires readOnly: false");
      }
      sqlite.exec(trimmed);
      return { response: json({ ok: true, columns: [], rows: [], truncated: false }), status: 200, owner };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(400, error instanceof Error ? error.message : "SQL execution failed");
    } finally {
      sqlite.close();
    }
  }

  if (method === "GET" && parts[0] === "databases" && parts[1] && parts[2] === "download") {
    const row = db.prepare("SELECT id, name, path FROM db_files WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!row || !existsSync(row.path)) return { response: json({ error: "Database not found" }, 404), status: 404, owner };
    const bytes = readFileSync(row.path);
    const headers = new Headers({
      "content-type": "application/x-sqlite3",
      "content-disposition": `attachment; filename="${safeSlug(row.name, "database")}.sqlite"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    return { response: new Response(bytes, { status: 200, headers }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "databases" && parts[1] && !parts[2]) {
    const row = db.prepare("SELECT id, name, path FROM db_files WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!row) return { response: json({ error: "Database not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM db_files WHERE owner_id = ? AND id = ?").run(owner, row.id);
      publish(db, owner, "configuration.updated", row.id, { resource: "database", id: row.id, name: row.name, deleted: true });
    });
    try { rmSync(row.path, { force: true }); } catch { /* Best-effort file removal */ }
    log(owner, "warn", "databases", `deleted ${row.name}.sqlite`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST functions") {
    if (!runtimeEnabled()) throw new RequestError(503, RUNTIME_DISABLED);
    const input = await body(req);
    const name = safeSlug(str(input.name), "Function name");
    const routePath = str(input.route);
    if (!routePath.startsWith("/")) return { response: json({ error: "Route must start with /" }, 400), status: 400, owner };
    const source = validateSource(input.source);
    const id = newId();
    tx(db, () => {
      db.prepare(
        "INSERT INTO functions (id, owner_id, name, route, source, invocations, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      ).run(id, owner, name, routePath, source, Date.now());
      publish(db, owner, "configuration.updated", id, { resource: "function", id, name, route: routePath });
    });
    log(owner, "info", "functions", `registered ${name} with ${Buffer.byteLength(source, "utf8")} bytes of handler source`);
    return { response: json({ ok: true, hasSource: true }), status: 201, owner };
  }
  if (method === "POST" && parts[0] === "functions" && parts[2] === "invoke") {
    if (!runtimeEnabled()) throw new RequestError(503, RUNTIME_DISABLED);
    const row = db.prepare("SELECT id, name, route, source FROM functions WHERE owner_id = ? AND id = ?")
      .get(owner, parts[1]) as { id: string; name: string; route: string; source: string | null } | undefined;
    if (!row) return { response: json({ error: "Function not found" }, 404), status: 404, owner };
    if (!row.source) {
      log(owner, "error", "functions", `${row.name} was not invoked: no handler source is stored`);
      return { response: json({ error: "No handler source is stored for this function, so it was not executed." }, 409), status: 409, owner };
    }
    const cap = quotaBreach(db, owner, "function_invocations");
    if (cap) {
      log(owner, "warn", "functions", `${row.name} was blocked by the invocation spend cap (${cap.used}/${cap.limit})`);
      throw new RequestError(429, quotaMessage(cap));
    }
    const input = await body(req);
    const url = new URL(req.url);
    const result = await executeFunctionAsync(row.source, {
      method: "POST",
      path: row.route,
      query: Object.fromEntries(url.searchParams),
      headers: { "content-type": "application/json" },
      body: input,
    });
    tx(db, () => {
      db.prepare("UPDATE functions SET invocations = invocations + 1 WHERE owner_id = ? AND id = ?").run(owner, row.id);
      recordUsage(db, owner, "function_invocations", 1, row.id);
      publish(db, owner, "configuration.updated", row.id, { resource: "function_invocation", id: row.id, name: row.name, status: result.status, durationMs: result.durationMs });
    });
    log(owner, "info", "functions", `${row.name} returned ${result.status} in ${result.durationMs} ms`);
    return { response: json(result, result.status), status: result.status, owner };
  }

  if (key === "POST storage") {
    const input = await body(req, 1_350_000);
    const bucket = safeSlug(str(input.bucket), "Bucket");
    const keyName = str(input.key);
    if (keyName.length > 240 || !keyName.split("/").every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/.test(part))) {
      throw new RequestError(400, "Object key is invalid");
    }
    const content = str(input.contentBase64);
    if (!content || content.length > 1_333_336) throw new RequestError(400, "Provide base64 content up to 1 MB");
    const bytes = Buffer.from(content, "base64");
    if (bytes.length > 1_000_000 || bytes.toString("base64") !== content) throw new RequestError(400, "Provide base64 content up to 1 MB");
    const id = newId();
    const dir = join(dataRoot(), "objects", owner, "opaque");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.blob`);
    const temporary = join(dir, `${id}.tmp`);
    let staged = false;
    let promoted = false;
    try {
      tx(db, () => {
        if (db.prepare("SELECT 1 FROM objects WHERE owner_id = ? AND bucket = ? AND key = ? LIMIT 1").get(owner, bucket, keyName)) {
          throw new RequestError(409, "An object with this key already exists");
        }
        const usage = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM objects WHERE owner_id = ?").get(owner) as { bytes: number };
        if (usage.bytes + bytes.length > 100_000_000) throw new RequestError(413, "Account object storage limit reached");
        writeFileSync(temporary, bytes, { flag: "wx" });
        staged = true;
        renameSync(temporary, file);
        promoted = true;
        db.prepare("INSERT INTO objects (id, owner_id, bucket, key, path, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, owner, bucket, keyName, file, bytes.length, Date.now());
        publish(db, owner, "configuration.updated", id, { resource: "object", id, bucket, key: keyName, bytes: bytes.length });
      });
    } catch (error) {
      if (staged) try { rmSync(promoted ? file : temporary, { force: true }); } catch { /* Leave orphan for maintenance. */ }
      throw error;
    }
    log(owner, "info", "storage", `wrote ${bucket}/${keyName} (${bytes.length} bytes)`);
    return { response: json({ ok: true, id, bytes: bytes.length }), status: 201, owner };
  }

  if (method === "GET" && parts[0] === "storage" && parts[1] && parts[2] === "download") {
    const row = db.prepare("SELECT id, bucket, key, path, bytes FROM objects WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; bucket: string; key: string; path: string; bytes: number }
      | undefined;
    if (!row || !existsSync(row.path)) return { response: json({ error: "Object not found" }, 404), status: 404, owner };
    const raw = readFileSync(row.path);
    const filename = basename(row.key).replace(/[^A-Za-z0-9_.-]/g, "_") || "object.bin";
    const headers = new Headers({
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${filename}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    return { response: new Response(raw, { status: 200, headers }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "storage" && parts[1] && !parts[2]) {
    const row = db.prepare("SELECT id, bucket, key, path FROM objects WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; bucket: string; key: string; path: string }
      | undefined;
    if (!row) return { response: json({ error: "Object not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM objects WHERE owner_id = ? AND id = ?").run(owner, row.id);
      publish(db, owner, "configuration.updated", row.id, { resource: "object", id: row.id, bucket: row.bucket, key: row.key, deleted: true });
    });
    try { rmSync(row.path, { force: true }); } catch { /* Best-effort cleanup */ }
    log(owner, "warn", "storage", `deleted ${row.bucket}/${row.key}`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST team") {
    if (!hasPermission(role, "team.manage")) throw new RequestError(403, `Only an account ${roleFor("team.manage")} may manage the team.`);
    const input = await body(req);
    const email = requireEmail(input.email);
    const name = str(input.name);
    if (!name || name.length > 80) return { response: json({ error: "Name and email are required" }, 400), status: 400, owner };
    const requested = input.role === undefined ? "member" : str(input.role).toLowerCase();
    if (!(ROLES as readonly string[]).includes(requested)) {
      return { response: json({ error: "role must be one of owner, member, viewer" }, 400), status: 400, owner };
    }
    if (requested === "owner") return { response: json({ error: "An invite cannot grant the owner role. Promote the member after they join." }, 400), status: 400, owner };
    const id = newId();
    const teamId = ensureOwnerTeam(db, user);
    const rawToken = randomBytes(24).toString("base64url");
    tx(db, () => {
      db.prepare(
        "INSERT INTO invites (id, owner_id, email, name, role, email_sent, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      ).run(id, owner, email, name, requested, Date.now());
      db.prepare(
        `INSERT INTO team_invitations (id, team_id, email, role, token_hash, invited_by, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(team_id, email) DO UPDATE SET role = excluded.role, token_hash = excluded.token_hash, status = 'pending', expires_at = excluded.expires_at`,
      ).run(id, teamId, email, requested, tokenHash(rawToken), owner, Date.now(), Date.now() + 7 * 24 * 60 * 60_000);
      publish(db, owner, "configuration.updated", id, { resource: "invite", id, email, name, role: requested });
    });
    let emailSent = false;
    const transport = emailTransport();
    if (transport) {
      try {
        const message = teamInviteEmail({
          inviteeName: name,
          inviterName: user.name,
          role: requested,
          inviteCode: rawToken,
          consoleUrl: publicOrigin(),
        });
        await transport.send({ to: email, subject: message.subject, text: message.text, html: message.html });
        db.prepare("UPDATE invites SET email_sent = 1 WHERE owner_id = ? AND id = ?").run(owner, id);
        emailSent = true;
      } catch (err) {
        console.warn("Team invite delivery failed", err instanceof Error ? err.message : "unknown");
      }
    }
    log(owner, "info", "team", emailSent
      ? `invited ${email} as ${requested} and sent email notification`
      : `saved invite for ${email} as ${requested}. SMTP is not configured, so no email was sent.`);
    return { response: json({ ok: true, id, emailSent, role: requested }), status: 201, owner };
  }

  if (key === "POST team/accept") {
    const input = await body(req, 4096);
    const inviteCode = str(input.inviteCode) || str(input.token);
    if (!inviteCode) throw new RequestError(400, "An invite code is required");
    const inv = db.prepare(
      `SELECT ti.id, ti.team_id AS teamId, ti.email, ti.role, ti.status, ti.expires_at AS expiresAt, t.owner_id AS ownerId
       FROM team_invitations ti JOIN teams t ON t.id = ti.team_id
       WHERE ti.token_hash = ?`,
    ).get(tokenHash(inviteCode)) as
      | { id: string; teamId: string; email: string; role: string; status: string; expiresAt: number; ownerId: string }
      | undefined;
    if (!inv || inv.status !== "pending") throw new RequestError(404, "Invitation not found or already used");
    if (inv.expiresAt <= Date.now()) throw new RequestError(410, "Invitation has expired");
    if (inv.email.toLowerCase() !== user.email.toLowerCase()) {
      throw new RequestError(403, "Sign in with the invited email address to accept this invitation");
    }
    tx(db, () => {
      db.prepare(
        `INSERT INTO team_members (id, team_id, user_id, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(team_id, user_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
      ).run(newId(), inv.teamId, user.id, inv.role, Date.now(), Date.now());
      db.prepare("UPDATE users SET role = ? WHERE id = ?").run(inv.role, user.id);
      db.prepare("UPDATE team_invitations SET status = 'accepted' WHERE id = ?").run(inv.id);
      db.prepare("DELETE FROM invites WHERE owner_id = ? AND email = ?").run(inv.ownerId, inv.email);
      publish(db, inv.ownerId, "configuration.updated", user.id, { resource: "member", id: user.id, role: inv.role });
    });
    return { response: json({ ok: true, teamId: inv.teamId, role: inv.role }), status: 200, owner };
  }

  // Role changes for a scoped team member or pending invite. The last active
  // owner cannot be demoted, and cross-tenant users outside the owner's teams
  // cannot be read or modified.
  if (method === "PATCH" && parts[0] === "team" && parts[1]) {
    if (!hasPermission(role, "team.manage")) throw new RequestError(403, `Only an account ${roleFor("team.manage")} may manage the team.`);
    const input = await body(req);
    const requested = str(input.role).toLowerCase();
    if (!(ROLES as readonly string[]).includes(requested)) {
      return { response: json({ error: "role must be one of owner, member, viewer" }, 400), status: 400, owner };
    }
    const target = parts[1];
    const member = findScopedTeamMember(db, owner, target);
    if (member) {
      if (member.role === "owner" && requested !== "owner") {
        const owners = countScopedOwners(db, owner);
        if (owners <= 1) return { response: json({ error: "The account must keep at least one owner." }, 400), status: 400, owner };
      }
      tx(db, () => {
        db.prepare("UPDATE users SET role = ? WHERE id = ?").run(requested, member.id);
        db.prepare(
          "UPDATE team_members SET role = ?, updated_at = ? WHERE user_id = ? AND team_id IN (SELECT id FROM teams WHERE owner_id = ?)",
        ).run(requested, Date.now(), member.id, owner);
        publish(db, owner, "configuration.updated", member.id, { resource: "member", id: member.id, role: requested });
      });
      log(owner, "warn", "team", `set ${member.email} to ${requested}`);
      return { response: json({ ok: true, role: requested }), status: 200, owner };
    }
    const invite = db.prepare("SELECT id, email FROM invites WHERE owner_id = ? AND id = ?")
      .get(owner, target) as { id: string; email: string } | undefined;
    if (!invite) return { response: json({ error: "Team member not found" }, 404), status: 404, owner };
    if (requested === "owner") return { response: json({ error: "An invite cannot grant the owner role." }, 400), status: 400, owner };
    tx(db, () => {
      db.prepare("UPDATE invites SET role = ? WHERE owner_id = ? AND id = ?").run(requested, owner, invite.id);
      db.prepare("UPDATE team_invitations SET role = ? WHERE id = ? AND invited_by = ?").run(requested, invite.id, owner);
      publish(db, owner, "configuration.updated", invite.id, { resource: "invite", id: invite.id, role: requested });
    });
    log(owner, "info", "team", `set invite ${invite.email} to ${requested}`);
    return { response: json({ ok: true, role: requested }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "team" && parts[1]) {
    if (!hasPermission(role, "team.manage")) throw new RequestError(403, `Only an account ${roleFor("team.manage")} may manage the team.`);
    const target = parts[1];
    if (target === owner) return { response: json({ error: "You cannot remove your own account." }, 400), status: 400, owner };
    const invite = db.prepare("SELECT id, email FROM invites WHERE owner_id = ? AND id = ?")
      .get(owner, target) as { id: string; email: string } | undefined;
    if (invite) {
      tx(db, () => {
        db.prepare("DELETE FROM invites WHERE owner_id = ? AND id = ?").run(owner, invite.id);
        db.prepare("UPDATE team_invitations SET status = 'revoked' WHERE id = ? AND invited_by = ?").run(invite.id, owner);
        publish(db, owner, "configuration.updated", invite.id, { resource: "invite", id: invite.id, removed: true });
      });
      log(owner, "warn", "team", `removed invite ${invite.email}`);
      return { response: json({ ok: true }), status: 200, owner };
    }
    const member = findScopedTeamMember(db, owner, target);
    if (!member) return { response: json({ error: "Team member not found" }, 404), status: 404, owner };
    if (member.role === "owner") {
      const owners = countScopedOwners(db, owner);
      if (owners <= 1) return { response: json({ error: "The account must keep at least one owner." }, 400), status: 400, owner };
    }
    tx(db, () => {
      db.prepare("DELETE FROM team_members WHERE user_id = ? AND team_id IN (SELECT id FROM teams WHERE owner_id = ?)").run(member.id, owner);
      // Only deactivate & wipe credentials globally if the user is not a member of any remaining team.
      const stillInOtherTeam = db.prepare("SELECT 1 FROM team_members WHERE user_id = ? LIMIT 1").get(member.id);
      if (!stillInOtherTeam) {
        db.prepare("UPDATE users SET active = 0 WHERE id = ?").run(member.id);
        revokeAccountCredentials(db, member.id, "deactivated");
      }
      publish(db, owner, "configuration.updated", member.id, { resource: "member", id: member.id, active: Boolean(stillInOtherTeam) });
    });
    log(owner, "warn", "team", `deactivated ${member.email}`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST settings") {
    const input = await body(req);
    if (typeof input.recordPageViews !== "boolean") return { response: json({ error: "recordPageViews must be boolean" }, 400), status: 400, owner };
    tx(db, () => {
      db.prepare(
        "INSERT INTO settings (owner_id, key, value) VALUES (?, 'recordPageViews', ?) ON CONFLICT(owner_id, key) DO UPDATE SET value = excluded.value",
      ).run(owner, input.recordPageViews ? "1" : "0");
      publish(db, owner, "configuration.updated", owner, { resource: "settings", recordPageViews: input.recordPageViews });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "sessions" && parts[1]) {
    const current = readCookie(req) ? tokenHash(readCookie(req) as string) : "";
    const target = db.prepare("SELECT id, token_hash AS tokenHash FROM sessions WHERE user_id = ? AND (id = ? OR token_hash = ?)").get(owner, parts[1], parts[1]) as
      | { id: string | null; tokenHash: string }
      | undefined;
    if (!target || target.tokenHash === current) {
      return { response: json({ error: "Session not found, or it is the current browser session. Use sign out for this one." }, 404), status: 404, owner };
    }
    tx(db, () => {
      db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash = ?").run(owner, target.tokenHash);
      publish(db, owner, "session.revoked", target.id ?? target.tokenHash, { sessionId: target.id ?? target.tokenHash, reason: "revoked_by_user" });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST tokens") {
    const input = await body(req);
    const name = str(input.name);
    const days = Number(input.days ?? 30);
    if (!name) return { response: json({ error: "Name is required" }, 400), status: 400, owner };
    if (![7, 30, 90].includes(days)) return { response: json({ error: "Expiry must be 7, 30, or 90 days" }, 400), status: 400, owner };
    const issued = tx(db, () => {
      const credential = createToken(db, owner, name, days);
      publish(db, owner, "configuration.updated", credential.id, { resource: "token", id: credential.id, name: name.slice(0, 60) });
      notify(db, owner, "auth.token.created", "Access token created", `"${name.slice(0, 60)}" can read the API until it expires.`, { resourceId: credential.id, actionUrl: "/settings" });
      return { token: credential.token, expiresAt: credential.expiresAt };
    });
    return { response: json(issued), status: 201, owner };
  }

  if (method === "DELETE" && parts[0] === "tokens" && parts[1]) {
    const existing = db.prepare("SELECT name FROM access_tokens WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { name: string }
      | undefined;
    if (!existing) return { response: json({ error: "Token not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM access_tokens WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
      publish(db, owner, "configuration.updated", parts[1], { resource: "token", id: parts[1], name: existing.name, deleted: true });
    });
    notify(db, owner, "auth.token.revoked", "Access token revoked", `"${existing.name.slice(0, 60)}" can no longer read the API.`, { resourceId: parts[1], actionUrl: "/settings" });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST device/approve") {
    const code = str((await body(req)).userCode);
    throttle("device-approve", owner);
    tx(db, () => {
      if (!approveDevice(db, owner, code)) throw new RequestError(404, "Code is unknown, expired, or already used");
      publish(db, owner, "configuration.updated", null, { resource: "device", approved: true });
      notify(db, owner, "auth.device", "Device approved", "Approved a device code");
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  // ---- QR device pairing: the signed-in browser's half -------------------

  // Starts a pairing session and returns the rendered QR. Any session this
  // account already had open is superseded, so a screenshot of an old code can
  // never be reused.
  if (key === "POST device/pairing") {
    throttle("pairing-create", owner);
    const input = await body(req, 4096);
    const origin = originOf(req);
    const { created, row } = tx(db, () => {
      const created = createPairing(db, owner, {
        name: str(input.name) || undefined,
        platform: str(input.platform) || undefined,
        userAgent: req.headers.get("user-agent") ?? undefined,
      });
      const row = readPairing(db, created.id);
      if (!row) throw new Error("Pairing insert not found");
      publish(db, owner, "device.pairing.created", created.id, publicPairing(row));
      return { created, row };
    });
    const payload = encodePairingTicket({ api: origin, id: created.id, secret: created.secret, code: created.verificationCode });
    const qr = await renderPairingQr(payload);
    log(owner, "info", "device", "started a QR pairing session");
    // The secret and the PNG are returned once, to the browser that asked for
    // them. It is the only moment the secret exists outside the QR image.
    return { response: json({ pairing: publicPairing(row), payload, qr_data_url: qr }), status: 201, owner };
  }

  // The browser polls this while the QR is on screen.
  if (method === "GET" && parts[0] === "device" && parts[1] === "pairing" && parts[2]) {
    const row = tx(db, () => {
      for (const stale of expireStale(db, owner)) {
        publish(db, owner, "device.pairing.expired", stale.id, { pairing_id: stale.id, status: "EXPIRED" });
      }
      return readPairing(db, parts[2]);
    });
    if (!row || row.owner_id !== owner) return { response: json({ error: "Pairing session not found" }, 404), status: 404, owner };
    return { response: json({ pairing: publicPairing(row) }), status: 200, owner };
  }

  // Approve a scanned device. Only the session's own account can approve, and
  // only after a device has actually scanned the code.
  if (method === "POST" && parts[0] === "device" && parts[1] === "pairing" && parts[2] && parts[3] === "approve") {
    const row = readPairing(db, parts[2]);
    if (!row || row.owner_id !== owner) return { response: json({ error: "Pairing session not found" }, 404), status: 404, owner };
    const approved = tx(db, () => {
      if (!approveFromBrowser(db, parts[2], owner)) return null;
      const updated = readPairing(db, parts[2]) ?? row;
      publish(db, owner, "device.pairing.approved", parts[2], publicPairing(updated));
      notify(db, owner, "auth.device", "Device approved", `Approved ${updated.scan_device_name ?? "a device"} over QR`);
      return updated;
    });
    if (!approved) return { response: json({ error: pairingError("not_approved"), reason: "not_approved" }, 409), status: 409, owner };
    log(owner, "info", "device", `approved QR pairing for ${approved.scan_device_name ?? "a device"}`);
    return { response: json({ pairing: publicPairing(approved) }), status: 200, owner };
  }

  // Cancel (or deny) an open pairing, from any non-terminal state.
  if (method === "DELETE" && parts[0] === "device" && parts[1] === "pairing" && parts[2]) {
    const row = readPairing(db, parts[2]);
    if (!row || row.owner_id !== owner) return { response: json({ error: "Pairing session not found" }, 404), status: 404, owner };
    tx(db, () => {
      if (closePairing(db, parts[2], "cancelled")) {
        publish(db, owner, "device.pairing.revoked", parts[2], { pairing_id: parts[2], reason: "cancelled" });
      }
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "GET devices") {
    return { response: json({ devices: listDevices(db, owner) }), status: 200, owner };
  }

  if (method === "PATCH" && parts[0] === "devices" && parts[1]) {
    const name = str((await body(req)).name);
    if (!name) return { response: json({ error: "A device name is required" }, 400), status: 400, owner };
    tx(db, () => {
      if (!renameDevice(db, owner, parts[1], name)) throw new RequestError(404, "Device not found");
      publish(db, owner, "device.updated", parts[1], { device_id: parts[1], name: name.slice(0, 60) });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "devices" && parts[1]) {
    const revoked = tx(db, () => {
      const changed = revokeDevice(db, owner, parts[1]);
      if (!changed.ok) throw new RequestError(404, "Device not found");
      publish(db, owner, "device.disconnected", parts[1], { device_id: parts[1], name: changed.device?.name ?? null, reason: "revoked" });
      return changed;
    });
    log(owner, "info", "device", `revoked ${revoked.device?.name ?? "a device"}`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST protection") {
    const input = await body(req, 4096);
    const password = typeof input.password === "string" ? input.password : "";
    if (password.length < 8 || password.length > 256) throw new RequestError(400, "Password must be 8–256 characters");
    const gate = tx(db, () => {
      if (!protectionStatus(db, owner, readGate(req)).unlocked) throw new RequestError(403, "Unlock screen privacy before changing its password");
      const token = setProtection(db, owner, password);
      publish(db, owner, "configuration.updated", owner, { resource: "protection", required: true });
      return token;
    });
    const headers = new Headers();
    headers.append("set-cookie", gateCookie(gate, WEEK / 1000, secureCookie(req)));
    return { response: json({ ok: true }, 200, headers), status: 200, owner };
  }

  if (key === "POST protection/unlock") {
    throttle("protection", owner);
    const input = await body(req, 4096);
    const password = typeof input.password === "string" ? input.password : "";
    const gate = password.length <= 256 ? unlockProtection(db, owner, password) : null;
    if (!gate) return { response: json({ error: "Password does not match" }, 401), status: 401, owner };
    const headers = new Headers();
    headers.append("set-cookie", gateCookie(gate, WEEK / 1000, secureCookie(req)));
    return { response: json({ ok: true }, 200, headers), status: 200, owner };
  }

  if (key === "DELETE protection") {
    tx(db, () => {
      if (!protectionStatus(db, owner, readGate(req)).unlocked) throw new RequestError(403, "Unlock screen privacy before removing its password");
      clearProtection(db, owner);
      publish(db, owner, "configuration.updated", owner, { resource: "protection", required: false });
    });
    const headers = new Headers();
    headers.append("set-cookie", gateCookie("", 0, secureCookie(req)));
    return { response: json({ ok: true }, 200, headers), status: 200, owner };
  }

  if (key === "POST webhooks") {
    const input = await body(req);
    const url = str(input.url);
    try {
      const target = new URL(url);
      if (url.length > 2048 || target.protocol !== "https:" || target.username || target.password || target.hash || target.search) throw new Error();
    } catch {
      throw new RequestError(400, "Enter an HTTPS webhook URL without credentials, query, or fragment");
    }
    const events = subscription(input.events);
    const secret = randomBytes(16).toString("hex");
    const id = newId();
    tx(db, () => {
      db.prepare("INSERT INTO webhooks (id, owner_id, url, secret, events, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        id, owner, url, secret, events, Date.now(),
      );
      publish(db, owner, "configuration.updated", id, { resource: "webhook", id, url });
    });
    log(owner, "info", "webhooks", `registered ${new URL(url).host} for ${events}`);
    return { response: json({ secret, deliveryEnabled: true, events, deliverable: deliverableHost(url) }, 201), status: 201, owner };
  }

  if (method === "DELETE" && parts[0] === "webhooks" && parts[1]) {
    const existing = db.prepare("SELECT url FROM webhooks WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { url: string }
      | undefined;
    if (!existing) return { response: json({ error: "Webhook not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM webhooks WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
      publish(db, owner, "configuration.updated", parts[1], { resource: "webhook", id: parts[1], url: existing.url, deleted: true });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (method === "GET" && parts[0] === "notifications" && parts[1] === "unread-count") {
    return { response: json({ unread: unreadNotificationCount(db, owner) }), status: 200, owner };
  }

  if (method === "PATCH" && parts[0] === "notifications" && parts[1] === "read-all") {
    const result = tx(db, () => {
      const updated = db.prepare(
        "UPDATE notifications SET read = 1, read_at = ? WHERE owner_id = ? AND read = 0",
      ).run(Date.now(), owner);
      if (Number(updated.changes)) publish(db, owner, "notification.read_all", owner, { updated: Number(updated.changes) });
      return Number(updated.changes);
    });
    return { response: json({ ok: true, updated: result }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "notifications" && parts[1]) {
    tx(db, () => {
      const result = db.prepare("DELETE FROM notifications WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
      if (!result.changes) throw new RequestError(404, "Notification not found");
      publish(db, owner, "notification.deleted", parts[1], { id: parts[1] });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "GET notification-preferences") {
    return { response: json(notificationPreferences(db, owner)), status: 200, owner };
  }

  if (method === "PATCH" && parts[0] === "notification-preferences") {
    const input = await body(req, 2048);
    const keys = ["sessions", "passkeys", "twofactor", "tokens", "webhooks", "system"] as const;
    const updates: Record<string, number> = {};
    for (const field of keys) {
      if (input[field] !== undefined) {
        if (typeof input[field] !== "boolean") throw new RequestError(400, `${field} must be a boolean`);
        updates[field] = input[field] ? 1 : 0;
      }
    }
    if (!Object.keys(updates).length) throw new RequestError(400, "Nothing to update");
    const current = notificationPreferences(db, owner);
    const merged = { ...current, ...updates, updatedAt: Date.now() };
    tx(db, () => {
      db.prepare(
        `INSERT INTO notification_preferences (user_id, sessions, passkeys, twofactor, tokens, webhooks, system, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           sessions = excluded.sessions, passkeys = excluded.passkeys, twofactor = excluded.twofactor,
           tokens = excluded.tokens, webhooks = excluded.webhooks, system = excluded.system,
           updated_at = excluded.updated_at`,
      ).run(owner, merged.sessions ? 1 : 0, merged.passkeys ? 1 : 0, merged.twofactor ? 1 : 0,
        merged.tokens ? 1 : 0, merged.webhooks ? 1 : 0, merged.system ? 1 : 0, Date.now());
      publish(db, owner, "configuration.updated", owner, { resource: "notification_preferences" });
    });
    const { updatedAt, ...prefs } = merged;
    return { response: json(prefs), status: 200, owner };
  }

  if (method === "PATCH" && parts[0] === "notifications" && parts[1]) {
    tx(db, () => {
      const result = db.prepare("UPDATE notifications SET read = 1, read_at = ? WHERE owner_id = ? AND id = ?").run(Date.now(), owner, parts[1]);
      if (!result.changes) throw new RequestError(404, "Notification not found");
      publish(db, owner, "notification.read", parts[1], { id: parts[1], read: true });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST billing") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may change the plan.");
    const plan = str((await body(req)).plan);
    if (!["community", "mesh", "hardware"].includes(plan)) return { response: json({ error: "Unknown plan" }, 400), status: 400, owner };
    tx(db, () => {
      db.prepare("UPDATE users SET plan = ? WHERE id = ?").run(plan, owner);
      publish(db, owner, "account.updated", owner, { id: owner, plan });
    });
    const stripeKey = process.env.MOBILECLOUD_STRIPE_SECRET_KEY?.trim();
    log(owner, "info", "billing", stripeKey
      ? `plan preference set to ${plan}. Checkout required via /api/billing/checkout before billing.`
      : `plan preference set to ${plan}. No payment provider is configured, so nothing was charged.`);
    return { response: json({ ok: true, charged: false }), status: 200, owner };
  }

  if (key === "POST billing/checkout") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may start billing checkout.");
    requireRecentLogin(auth);
    const plan = str((await body(req, 4096)).plan);
    if (!["mesh", "hardware"].includes(plan)) {
      return { response: json({ error: "Checkout is supported for paid plans (mesh, hardware)" }, 400), status: 400, owner };
    }
    const secret = process.env.MOBILECLOUD_STRIPE_SECRET_KEY?.trim();
    const priceId = plan === "mesh"
      ? process.env.MOBILECLOUD_STRIPE_PRICE_ID_MESH?.trim()
      : process.env.MOBILECLOUD_STRIPE_PRICE_ID_HARDWARE?.trim();
    if (!secret || !priceId) {
      throw new RequestError(503, "Stripe billing is not configured on this server.");
    }
    const origin = publicOrigin() ?? effectiveOrigin(req, originPolicy());
    if (!origin) throw new RequestError(503, "Configure MOBILECLOUD_PUBLIC_ORIGIN before starting checkout.");
    const form = new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      success_url: `${origin}/?billing=success&plan=${encodeURIComponent(plan)}`,
      cancel_url: `${origin}/?billing=cancelled`,
      customer_email: user.email,
      client_reference_id: owner,
    });
    const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await stripeRes.json().catch(() => null) as { id?: string; url?: string; error?: { message?: string } } | null;
    if (!stripeRes.ok || !payload?.url) {
      throw new RequestError(502, payload?.error?.message ?? "Stripe checkout session creation failed.");
    }
    log(owner, "info", "billing", `started Stripe checkout session for ${plan}`);
    return { response: json({ ok: true, provider: "stripe", sessionId: payload.id ?? null, checkoutUrl: payload.url }), status: 200, owner };
  }

  if (key === "POST profile") {
    const name = str((await body(req)).name);
    if (name.length < 1 || name.length > 80) return { response: json({ error: "Name is required" }, 400), status: 400, owner };
    tx(db, () => {
      db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name, owner);
      publish(db, owner, "account.updated", owner, { id: owner, name });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST vitals") {
    const input = await body(req);
    const metric = str(input.metric);
    const value = Number(input.value);
    const page = str(input.path).slice(0, 120) || "/";
    if (!["LCP", "INP", "CLS", "FCP", "TTFB"].includes(metric) || !Number.isFinite(value) || value < 0) {
      return { response: json({ error: "Vital metric or value is invalid" }, 400), status: 400, owner };
    }
    db.prepare("INSERT INTO vitals (id, owner_id, metric, value, path, at) VALUES (?, ?, ?, ?, ?, ?)").run(newId(), owner, metric, value, page, Date.now());
    return { response: json({ ok: true }), status: 201, owner };
  }

  if (key === "POST firewall") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may create firewall rules.");
    const input = await body(req);
    const name = str(input.name).slice(0, 80);
    const action = str(input.action);
    const matchKey = str(input.matchKey);
    const matchOp = str(input.matchOp);
    const matchValue = str(input.matchValue).slice(0, 200);
    if (!name || !matchValue) return { response: json({ error: "Name and match value are required" }, 400), status: 400, owner };
    if (!["allow", "deny", "log", "rate_limit", "challenge"].includes(action)) return { response: json({ error: "Unknown action" }, 400), status: 400, owner };
    if (!["path", "ip", "header", "ja4", "user_agent", "host", "method"].includes(matchKey) || !["equals", "starts_with", "contains", "cidr"].includes(matchOp)) {
      return { response: json({ error: "Unknown match" }, 400), status: 400, owner };
    }
    if (matchOp === "cidr" && matchKey !== "ip") return { response: json({ error: "CIDR matching applies to an IP rule" }, 400), status: 400, owner };
    if (matchOp === "cidr" && !isValidIpCidr(matchValue)) return { response: json({ error: "Enter a valid IPv4 or IPv6 CIDR range" }, 400), status: 400, owner };
    const headerName = str(input.headerName).trim();
    if (matchKey === "header" && !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(headerName)) {
      return { response: json({ error: "Enter a valid HTTP header name" }, 400), status: 400, owner };
    }
    const limitCount = action === "rate_limit" ? Math.min(10000, Math.max(1, Number(input.limitCount) || 60)) : null;
    const windowSec = action === "rate_limit" ? Math.min(86400, Math.max(1, Number(input.windowSec) || 60)) : null;
    const id = newId();
    const priority = (db.prepare("SELECT COALESCE(MAX(priority), 0) AS max FROM firewall_rules WHERE owner_id = ?").get(owner) as { max: number }).max + 1;
    tx(db, () => {
      db.prepare(
        "INSERT INTO firewall_rules (id, owner_id, name, action, match_key, match_op, match_value, header_name, limit_count, window_sec, enabled, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
      ).run(id, owner, name, action, matchKey, matchOp, matchValue, headerName || null, limitCount, windowSec, priority, Date.now());
      publish(db, owner, "configuration.updated", id, { resource: "firewall_rule", id, name, action, matchKey, matchOp, matchValue, priority });
    });
    log(owner, "info", "firewall", `saved rule ${name}`);
    return { response: json({ ok: true }), status: 201, owner };
  }
  if (method === "PATCH" && parts[0] === "firewall" && parts[1] && parts[1] !== "traffic") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may change firewall rules.");
    const input = await body(req);
    if (input.move === "up" || input.move === "down") {
      const rows = db.prepare(
        "SELECT id FROM firewall_rules WHERE owner_id = ? ORDER BY priority ASC, created_at ASC",
      ).all(owner) as { id: string }[];
      const index = rows.findIndex((row) => row.id === parts[1]);
      if (index < 0) return { response: json({ error: "Rule not found" }, 404), status: 404, owner };
      const target = input.move === "up" ? index - 1 : index + 1;
      if (target >= 0 && target < rows.length) {
        [rows[index], rows[target]] = [rows[target], rows[index]];
        tx(db, () => {
          const update = db.prepare("UPDATE firewall_rules SET priority = ? WHERE owner_id = ? AND id = ?");
          rows.forEach((row, rank) => update.run(rank + 1, owner, row.id));
          publish(db, owner, "configuration.updated", parts[1], { resource: "firewall_rule", id: parts[1], moved: input.move });
        });
      }
      return { response: json({ ok: true, rules: listRules(db, owner) }), status: 200, owner };
    }
    const editFields = ["name", "action", "matchKey", "matchOp", "matchValue", "headerName", "limitCount", "windowSec"];
    const editing = editFields.some((field) => input[field] !== undefined);
    const existing = db.prepare(
      "SELECT name, action, match_key AS matchKey, match_op AS matchOp, match_value AS matchValue, header_name AS headerName, limit_count AS limitCount, window_sec AS windowSec FROM firewall_rules WHERE owner_id = ? AND id = ?",
    ).get(owner, parts[1]) as {
      name: string; action: string; matchKey: string; matchOp: string; matchValue: string;
      headerName: string | null; limitCount: number | null; windowSec: number | null;
    } | undefined;
    if (!existing) return { response: json({ error: "Rule not found" }, 404), status: 404, owner };
    const candidate = editing ? {
      name: input.name === undefined ? existing.name : str(input.name).trim().slice(0, 80),
      action: input.action === undefined ? existing.action : str(input.action),
      matchKey: input.matchKey === undefined ? existing.matchKey : str(input.matchKey),
      matchOp: input.matchOp === undefined ? existing.matchOp : str(input.matchOp),
      matchValue: input.matchValue === undefined ? existing.matchValue : str(input.matchValue).trim().slice(0, 200),
      headerName: input.headerName === undefined ? existing.headerName : str(input.headerName).trim(),
      limitCount: input.limitCount === undefined ? existing.limitCount : Math.min(10000, Math.max(1, Number(input.limitCount) || 60)),
      windowSec: input.windowSec === undefined ? existing.windowSec : Math.min(86400, Math.max(1, Number(input.windowSec) || 60)),
    } : null;
    if (candidate) {
      if (!candidate.name || !candidate.matchValue) return { response: json({ error: "Name and match value are required" }, 400), status: 400, owner };
      if (!["allow", "deny", "log", "rate_limit", "challenge"].includes(candidate.action)) return { response: json({ error: "Unknown action" }, 400), status: 400, owner };
      if (!["path", "ip", "header", "ja4", "user_agent", "host", "method"].includes(candidate.matchKey)
        || !["equals", "starts_with", "contains", "cidr"].includes(candidate.matchOp)) {
        return { response: json({ error: "Unknown match" }, 400), status: 400, owner };
      }
      if (candidate.matchOp === "cidr" && (candidate.matchKey !== "ip" || !isValidIpCidr(candidate.matchValue))) {
        return { response: json({ error: "Enter a valid IPv4 or IPv6 CIDR range for an IP rule" }, 400), status: 400, owner };
      }
      if (candidate.matchKey === "header" && !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(candidate.headerName ?? "")) {
        return { response: json({ error: "Enter a valid HTTP header name" }, 400), status: 400, owner };
      }
    }
    const enabled = input.enabled;
    if (enabled !== undefined && enabled !== 0 && enabled !== 1 && enabled !== true && enabled !== false) {
      return { response: json({ error: "enabled must be true or false" }, 400), status: 400, owner };
    }
    const priority = input.priority as number | undefined;
    if (priority !== undefined && (!Number.isInteger(priority) || Number(priority) < 0 || Number(priority) > 1_000_000)) {
      return { response: json({ error: "priority must be an integer from 0 to 1000000" }, 400), status: 400, owner };
    }
    if (enabled === undefined && priority === undefined && !candidate) {
      return { response: json({ error: "Provide a rule update" }, 400), status: 400, owner };
    }
    const on = enabled === undefined ? null : enabled === 1 || enabled === true ? 1 : 0;
    const updates = ["enabled = COALESCE(?, enabled)", "priority = COALESCE(?, priority)"];
    const values: SQLInputValue[] = [on, priority ?? null];
    if (candidate) {
      updates.push("name = ?", "action = ?", "match_key = ?", "match_op = ?", "match_value = ?", "header_name = ?", "limit_count = ?", "window_sec = ?");
      values.push(candidate.name, candidate.action, candidate.matchKey, candidate.matchOp, candidate.matchValue,
        candidate.matchKey === "header" ? candidate.headerName : null,
        candidate.action === "rate_limit" ? candidate.limitCount : null,
        candidate.action === "rate_limit" ? candidate.windowSec : null);
    }
    values.push(owner, parts[1]);
    tx(db, () => {
      db.prepare(`UPDATE firewall_rules SET ${updates.join(", ")} WHERE owner_id = ? AND id = ?`).run(...values);
      publish(db, owner, "configuration.updated", parts[1], {
        resource: "firewall_rule", id: parts[1], enabled: on, priority: priority ?? null, edited: Boolean(candidate),
      });
    });
    return { response: json({ ok: true, enabled: on, priority: priority ?? null }), status: 200, owner };
  }
  if (method === "DELETE" && parts[0] === "firewall" && parts[1] && parts[1] !== "traffic") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may delete firewall rules.");
    const existing = db.prepare("SELECT name FROM firewall_rules WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { name: string }
      | undefined;
    if (!existing) return { response: json({ error: "Rule not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM firewall_rules WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
      publish(db, owner, "configuration.updated", parts[1], { resource: "firewall_rule", id: parts[1], name: existing.name, deleted: true });
    });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST builds") {
    const input = await body(req);
    const target = str(input.target);
    if (!["android", "web", "repository"].includes(target)) {
      return { response: json({ error: "Target must be android, web or repository" }), status: 400, owner };
    }
    if (target === "repository") {
      const repository = findRepository(db, owner, str(input.repositoryId) || str(input.repository_id));
      if (!repository) return { response: json({ error: "Repository not found" }), status: 404, owner };
      const connection = readConnection(db, owner);
      if (!connection) return { response: json({ error: "Connect GitHub first" }), status: 409, owner };
      const [repoOwner, repoName] = String(repository.fullName).split("/");
      const branch = str(input.branch) || String(repository.defaultBranch);
      const tree = await fetchTree(connection.accessToken, repoOwner, repoName, branch);
      const files = await Promise.all(
        tree.slice(0, 200).map(async (entry) => ({
          path: entry.path,
          content: await fetchFile(connection.accessToken, repoOwner, repoName, branch, entry.path),
        })),
      );
      let manifest: unknown = null;
      const manifestEntry = files.find((file) => file.path === "package.json");
      if (manifestEntry) manifest = safeJson(manifestEntry.content);
      const started = startBuild(db, {
        ownerId: owner,
        projectId: repository.importedProjectId ?? null,
        projectName: String(repository.fullName),
        target: "repository",
        triggerSource: "console",
        repositoryId: String(repository.id),
        branch,
        commit: str(input.commit) || null,
        note: `Analysis of ${repository.fullName}@${branch}`,
        files,
        manifest,
      });
      return { response: json({ ok: true, buildId: started.id }), status: 202, owner };
    }
    const project = db.prepare("SELECT id, name, repo_url AS repoUrl FROM projects WHERE owner_id = ? AND id = ?")
      .get(owner, str(input.projectId)) as { id: string; name: string; repoUrl: string | null } | undefined;
    if (!project) return { response: json({ error: "Project not found" }), status: 404, owner };
    const started = startBuild(db, {
      ownerId: owner,
      projectId: project.id,
      projectName: project.name,
      target: target as "web" | "android",
      triggerSource: "console",
      note: `${project.name} ${target}`,
    });
    return { response: json({ ok: true, buildId: started.id }), status: 202, owner };
  }

  if (method === "GET" && parts[0] === "builds" && !parts[1]) {
    return { response: json({ builds: listAccountBuilds(db, owner) }), status: 200, owner };
  }

  if (method === "GET" && parts[0] === "builds" && parts[1]) {
    const detail = readBuild(db, owner, parts[1]);
    if (!detail) return { response: json({ error: "Build not found" }), status: 404, owner };
    const after = Number(new URL(req.url).searchParams.get("after") ?? 0);
    return {
      response: json({ ...detail, events: readBuildEvents(db, parts[1], Number.isFinite(after) ? after : 0) }),
      status: 200,
      owner,
    };
  }

  if (method === "POST" && parts[0] === "github" && parts[1] === "connection") {
    const session = authenticate(req, db);
    if (!session) throw new RequestError(401, "Sign in to connect GitHub.");
    requireCsrf(req, session);
    const config = githubConfig();
    if (!config) throw new RequestError(503, "GitHub is not configured on this server.");
    const state = beginAuthorization(db, session.user.id);
    return {
      response: new Response(null, { status: 302, headers: { location: authorizationUrl(config, state) } }),
      status: 302,
      owner: session.user.id,
    };
  }

  if (method === "GET" && parts[0] === "github" && parts[1] === "callback") {
    const config = githubConfig();
    if (!config) throw new RequestError(503, "GitHub is not configured on this server.");
    const params = new URL(req.url).searchParams;
    const code = str(params.get("code"));
    const state = str(params.get("state"));
    if (!code || !state) throw new RequestError(400, "GitHub did not return a code.");
    const owner = consumeAuthorization(db, state);
    if (!owner) throw new RequestError(400, "That authorization has expired. Start again.");
    const token = await exchangeCode(config, code);
    const viewer = await fetchViewer(token.accessToken);
    saveConnection(db, owner, viewer, token);
    syncRepositories(db, owner, await fetchRepositories(token.accessToken));
    log(owner, "info", "github", `connected ${viewer.login}`);
    const target = new URL("/github", originOf(req));
    return { response: new Response(null, { status: 302, headers: { location: target.toString() } }), status: 302, owner };
  }

  if (method === "GET" && parts[0] === "github" && parts[1] === "status") {
    const connection = readConnection(db, owner);
    return {
      response: json({
        connected: Boolean(connection),
        login: connection?.login ?? null,
        avatarUrl: connection?.avatarUrl ?? null,
        scopes: connection?.scopes ?? null,
        repositories: listRepositories(db, owner).length,
      }),
      status: 200,
      owner,
    };
  }

  if (method === "GET" && parts[0] === "github" && parts[1] === "repos") {
    return { response: json({ repositories: listRepositories(db, owner) }), status: 200, owner };
  }

  if (method === "POST" && parts[0] === "github" && parts[1] === "sync") {
    const connection = readConnection(db, owner);
    if (!connection) return { response: json({ error: "Connect GitHub first" }), status: 409, owner };
    syncRepositories(db, owner, await fetchRepositories(connection.accessToken));
    return { response: json({ repositories: listRepositories(db, owner) }), status: 200, owner };
  }

  if (method === "GET" && parts[0] === "github" && parts[1] === "tree") {
    const connection = readConnection(db, owner);
    if (!connection) return { response: json({ error: "Connect GitHub first" }), status: 409, owner };
    const params = new URL(req.url).searchParams;
    const repository = findRepository(db, owner, params.get("repository") ?? "");
    if (!repository) return { response: json({ error: "Repository not found" }), status: 404, owner };
    const [repoOwner, repoName] = String(repository.fullName).split("/");
    const tree = await fetchTree(connection.accessToken, repoOwner, repoName, params.get("ref") || String(repository.defaultBranch));
    return { response: json({ files: tree }), status: 200, owner };
  }

  if (method === "GET" && parts[0] === "github" && parts[1] === "file") {
    const connection = readConnection(db, owner);
    if (!connection) return { response: json({ error: "Connect GitHub first" }), status: 409, owner };
    const params = new URL(req.url).searchParams;
    const repository = findRepository(db, owner, params.get("repository") ?? "");
    if (!repository) return { response: json({ error: "Repository not found" }), status: 404, owner };
    const path = params.get("path") ?? "";
    if (!path || path.length > 512) return { response: json({ error: "A file path is required" }), status: 400, owner };
    const [repoOwner, repoName] = String(repository.fullName).split("/");
    const content = await fetchFile(connection.accessToken, repoOwner, repoName, params.get("ref") || String(repository.defaultBranch), path);
    return { response: json({ path, content }), status: 200, owner };
  }

  if (method === "POST" && parts[0] === "github" && parts[1] === "import") {
    const input = await body(req, 8192);
    const repository = findRepository(db, owner, str(input.repositoryId) || str(input.repository_id));
    if (!repository) return { response: json({ error: "Repository not found" }), status: 404, owner };
    if (repository.importedProjectId) {
      return { response: json({ ok: true, projectId: repository.importedProjectId, alreadyImported: true }), status: 200, owner };
    }
    const name = safeSlug(str(input.name) || String(repository.name), "Project name");
    const projectId = newId();
    tx(db, () => {
      db.prepare(
        "INSERT INTO projects (id, owner_id, name, framework, target, repo_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        projectId,
        owner,
        name,
        str(input.framework) || String(repository.language ?? "unknown").toLowerCase(),
        "web",
        String(repository.url ?? `https://github.com/${repository.fullName}`),
        Date.now(),
      );
      db.prepare("UPDATE repositories SET imported_project_id = ? WHERE id = ?").run(projectId, repository.id);
    });
    publish(db, owner, "configuration.updated", projectId, { resource: "project", id: projectId, name, imported: true });
    log(owner, "info", "github", `imported ${repository.fullName} as ${name}`);
    return { response: json({ ok: true, projectId }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "github" && parts[1] === "connection") {
    deleteConnection(db, owner);
    log(owner, "info", "github", "disconnected");
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST workflows") {
    if (!runtimeEnabled()) throw new RequestError(503, RUNTIME_DISABLED);
    const input = await body(req);
    const name = safeSlug(str(input.name), "Workflow name");
    const steps = parseSteps(input.steps);
    const id = newId();
    tx(db, () => {
      db.prepare("INSERT INTO workflows (id, owner_id, name, steps, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, owner, name, JSON.stringify(steps), Date.now());
      publish(db, owner, "configuration.updated", id, { resource: "workflow", id, name, steps: steps.length });
    });
    log(owner, "info", "workflows", `saved ${name} with ${steps.length} step${steps.length === 1 ? "" : "s"}`);
    return { response: json({ ok: true, steps: steps.length }), status: 201, owner };
  }
  if (method === "POST" && parts[0] === "workflows" && parts[2] === "run") {
    if (!runtimeEnabled()) throw new RequestError(503, RUNTIME_DISABLED);
    const row = db.prepare("SELECT id, name, steps FROM workflows WHERE owner_id = ? AND id = ?")
      .get(owner, parts[1]) as { id: string; name: string; steps: string | null } | undefined;
    if (!row) return { response: json({ error: "Workflow not found" }, 404), status: 404, owner };
    const cap = quotaBreach(db, owner, "workflow_runs");
    if (cap) {
      log(owner, "warn", "workflows", `${row.name} was blocked by the run spend cap (${cap.used}/${cap.limit})`);
      throw new RequestError(429, quotaMessage(cap));
    }
    const outcome = runWorkflow(db, owner, row);
    const id = newId();
    tx(db, () => {
      db.prepare(
        "INSERT INTO workflow_runs (id, owner_id, workflow_id, status, note, at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, owner, row.id, outcome.status, outcome.note, Date.now());
      recordUsage(db, owner, "workflow_runs", 1, row.id);
      publish(db, owner, "configuration.updated", row.id, { resource: "workflow_run", id, workflowId: row.id, workflow: row.name, status: outcome.status, note: outcome.note });
    });
    log(owner, outcome.status === "succeeded" ? "info" : "warn", "workflows", `${row.name}: ${outcome.note}`);
    return { response: json({ ok: outcome.status === "succeeded", status: outcome.status, note: outcome.note, steps: outcome.steps }), status: 200, owner };
  }

  if (key === "POST drives") {
    const name = safeSlug(str((await body(req)).name), "Drive name");
    const existing = db.prepare("SELECT id FROM drives WHERE owner_id = ? AND name = ?").get(owner, name);
    if (existing) return { response: json({ error: "A drive with this name already exists" }, 409), status: 409, owner };
    const dir = join(dataRoot(), "drives", owner, name);
    mkdirSync(dir, { recursive: true });
    const id = newId();
    tx(db, () => {
      db.prepare("INSERT INTO drives (id, owner_id, name, path, created_at) VALUES (?, ?, ?, ?, ?)").run(id, owner, name, dir, Date.now());
      publish(db, owner, "configuration.updated", id, { resource: "drive", id, name });
    });
    log(owner, "info", "drives", `created local directory ${name}`);
    return { response: json({ ok: true, id }), status: 201, owner };
  }

  if (method === "GET" && parts[0] === "drives" && parts[1] && parts[2] === "files" && parts[3] === "download") {
    const drive = db.prepare("SELECT id, name, path FROM drives WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!drive) return { response: json({ error: "Drive not found" }, 404), status: 404, owner };
    const fileParam = new URL(req.url).searchParams.get("name") ?? "";
    const target = resolveSafeDriveFile(drive.path, fileParam);
    if (!existsSync(target) || statSync(target).isDirectory()) return { response: json({ error: "File not found" }, 404), status: 404, owner };
    const bytes = readFileSync(target);
    const filename = basename(target).replace(/[^A-Za-z0-9_.-]/g, "_") || "file.bin";
    return {
      response: new Response(bytes, {
        status: 200,
        headers: new Headers({
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${filename}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        }),
      }),
      status: 200,
      owner,
    };
  }

  if (method === "GET" && parts[0] === "drives" && parts[1] && parts[2] === "files" && !parts[3]) {
    const drive = db.prepare("SELECT id, name, path FROM drives WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!drive) return { response: json({ error: "Drive not found" }, 404), status: 404, owner };
    mkdirSync(drive.path, { recursive: true });
    const entries = readdirSync(drive.path, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const info = statSync(join(drive.path, entry.name));
        return { name: entry.name, bytes: info.size, modifiedAt: Math.round(info.mtimeMs) };
      });
    return { response: json({ drive: { id: drive.id, name: drive.name }, files: entries }), status: 200, owner };
  }

  if (method === "POST" && parts[0] === "drives" && parts[1] && parts[2] === "files" && !parts[3]) {
    const drive = db.prepare("SELECT id, name, path FROM drives WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!drive) return { response: json({ error: "Drive not found" }, 404), status: 404, owner };
    const input = await body(req, 1_350_000);
    const name = str(input.name);
    const target = resolveSafeDriveFile(drive.path, name);
    const content = str(input.contentBase64);
    if (!content || content.length > 1_333_336) throw new RequestError(400, "Provide base64 file content up to 1 MB");
    const bytes = Buffer.from(content, "base64");
    if (bytes.length > 1_000_000 || bytes.toString("base64") !== content) throw new RequestError(400, "Provide base64 file content up to 1 MB");
    mkdirSync(drive.path, { recursive: true });
    writeFileSync(target, bytes);
    tx(db, () => publish(db, owner, "configuration.updated", drive.id, { resource: "drive_file", id: drive.id, name }));
    return { response: json({ ok: true, name: basename(target), bytes: bytes.length }), status: 201, owner };
  }

  if (method === "DELETE" && parts[0] === "drives" && parts[1] && parts[2] === "files" && !parts[3]) {
    const drive = db.prepare("SELECT id, name, path FROM drives WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!drive) return { response: json({ error: "Drive not found" }, 404), status: 404, owner };
    const fileParam = new URL(req.url).searchParams.get("name") ?? "";
    const target = resolveSafeDriveFile(drive.path, fileParam);
    if (!existsSync(target)) return { response: json({ error: "File not found" }, 404), status: 404, owner };
    rmSync(target, { force: true });
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (method === "DELETE" && parts[0] === "drives" && parts[1] && !parts[2]) {
    const drive = db.prepare("SELECT id, name, path FROM drives WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as
      | { id: string; name: string; path: string }
      | undefined;
    if (!drive) return { response: json({ error: "Drive not found" }, 404), status: 404, owner };
    tx(db, () => {
      db.prepare("DELETE FROM drives WHERE owner_id = ? AND id = ?").run(owner, drive.id);
      publish(db, owner, "configuration.updated", drive.id, { resource: "drive", id: drive.id, deleted: true });
    });
    try { rmSync(drive.path, { recursive: true, force: true }); } catch { /* Best-effort directory removal */ }
    log(owner, "warn", "drives", `deleted local directory ${drive.name}`);
    return { response: json({ ok: true }), status: 200, owner };
  }

  if (key === "POST terminal/ticket") {
    if (role !== "owner") throw new RequestError(403, "Only an account owner may open a full device terminal session.");
    const engineUrl = process.env.MOBILECLOUD_ENGINE?.trim().replace(/\/$/, "");
    const operatorToken = process.env.MOBILECLOUD_OPERATOR_TOKEN?.trim();
    if (!engineUrl || !operatorToken) {
      throw new RequestError(503, "Core engine terminal gateway is not configured (set MOBILECLOUD_ENGINE and MOBILECLOUD_OPERATOR_TOKEN).");
    }
    const ticketRes = await fetch(`${engineUrl}/terminal/ticket`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${operatorToken}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!ticketRes.ok) {
      throw new RequestError(502, `Core engine terminal ticket request failed (HTTP ${ticketRes.status}).`);
    }
    const data = await ticketRes.json() as { ticket?: string; expires_in?: number; subprotocol?: string };
    const wsBase = engineUrl.replace(/^http/i, "ws");
    return {
      response: json({
        ticket: data.ticket,
        expires_in: data.expires_in ?? 30,
        subprotocol: data.subprotocol ?? "mobilecloud.terminal.v1",
        gateway: `${wsBase}/terminal/ws`,
      }),
      status: 200,
      owner,
    };
  }

  if (key === "POST shell") {
    const command = str((await body(req)).command);
    const [bin, arg] = command.split(/\s+/);
    let output = "";
    if (bin === "help") output = "help, whoami, status, projects, deployments, domains, builds, databases, metrics, zones";
    else if (bin === "status") {
      const m = collectMetrics(db, owner, operatorMetrics);
      output = `user: ${user.email} (${user.role})\nprojects: ${listProjects(owner).length}\ndeployments: ${listDeployments(owner).length}\ndomains: ${listDomains(owner).length}\ndatabases: ${listDatabases(owner).length}\nuptime: ${m.processUptimeSec}s`;
    } else if (bin === "zones") {
      const rows = db.prepare("SELECT name, policy FROM dns_zones WHERE owner_id = ? ORDER BY name").all(owner) as { name: string; policy: string }[];
      output = rows.length ? rows.map((zone) => `${zone.name} ${zone.policy}`).join("\n") : "no zones";
    } else if (bin === "whoami") output = `${user.name} <${user.email}> ${user.role}`;
    else if (bin === "projects") {
      const rows = listProjects(owner);
      output = rows.length ? rows.map((p) => `${p.name} (${p.framework})`).join("\n") : "no projects";
    } else if (bin === "deployments") {
      const rows = listDeployments(owner);
      output = rows.length ? rows.map((d) => `${d.project} ${d.status}`).join("\n") : "no deployments";
    } else if (bin === "domains") {
      const rows = listDomains(owner);
      output = rows.length ? rows.map((d) => `${d.host} [${d.status}]`).join("\n") : "no domains";
    } else if (bin === "builds") {
      const rows = listAccountBuilds(db, owner);
      output = rows.length ? rows.slice(0, 10).map((b) => `${b.id} ${b.target} ${b.status}`).join("\n") : "no builds";
    } else if (bin === "databases") {
      const rows = listDatabases(owner);
      output = rows.length ? rows.map((d) => `${d.name}.sqlite (${d.bytes ?? 0} bytes)`).join("\n") : "no databases";
    } else if (bin === "metrics") {
      const m = collectMetrics(db, owner, operatorMetrics);
      output = `uptime ${m.processUptimeSec}s\nmemory ${m.memoryUsedPct ?? "n/a"}%\nresponse ${m.responseAvgMs ?? "n/a"} ms (${m.responseSamples} samples)`;
    } else if (bin === "deploy" && arg) {
      output = "Use POST /api/deployments or the Deploy button; or open the full PTY CloudShell for host build commands.";
    } else output = `unknown command: ${bin || "(empty)"}`;
    log(owner, "info", "shell", `$ ${command || "(empty)"}`);
    return { response: json({ output }), status: 200, owner };
  }

  // The DNS control plane handles its provider-neutral routes first: record
  // writes go through the engine's validation and conflict checks, while the
  // legacy ecosystem routes below keep serving zones, resolve, health and the
  // other operator surfaces unchanged.
  const hub = await dnshubRoute(db, owner, method, parts, req);
  if (hub) return { response: json(hub.body, hub.status), status: hub.status, owner };

  const ecosystem = await ecosystemRoute(db, owner, method, parts, req);
  if (ecosystem) return { response: json(ecosystem.body, ecosystem.status), status: ecosystem.status, owner };

  return { response: json({ error: "Not found" }, 404), status: 404, owner };
}

/**
 * The relying party a passkey ceremony is bound to.
 *
 * The relying party id is the host of the console, and the origin is the
 * console's public address. Both come from the server's own configuration
 * when there is one, so a request cannot talk the server into accepting a
 * passkey for somebody else's site.
 */
function passkeyConfig(req: Request): { rpId: string; rpName: string; origin: string; androidApkHashes: string[] } {
  const policy = originPolicy();
  // The expected client origin is the origin the browser is actually on, but
  // only when the operator approved it. An unapproved origin cannot become the
  // expected origin, so a ceremony started from one fails on the client-data
  // check instead of being quietly accepted.
  const origin = approvedRequestOrigin(req, policy) ?? policy.canonical;
  if (!origin) {
    throw new RequestError(503, "Configure the public origin before starting a passkey ceremony.");
  }
  const rpId = relyingPartyId(origin, process.env.MOBILECLOUD_WEBAUTHN_RP_ID);
  if (!rpId) {
    throw new RequestError(503, "MOBILECLOUD_WEBAUTHN_RP_ID must be a bare hostname of this console or one of its parent domains.");
  }
  // Android Credential Manager reports `android:apk-key-hash:<sha256>`. Only
  // operator-pinned certificate hashes are accepted as an app origin.
  const androidApkHashes = (process.env.MOBILECLOUD_ANDROID_APK_HASHES ?? "")
    .split(",")
    .map((value) => value.trim().replace(/^sha256\//i, ""))
    .filter((value) => /^[A-Za-z0-9_-]{43}$/.test(value) || /^[a-fA-F0-9]{64}$/.test(value))
    .map((value) => (value.length === 64 ? value.toLowerCase() : value));
  return { rpId, rpName: "MobileCloud", origin, androidApkHashes };
}

/** The address a request came from, when the deployment can be trusted for it. */
function requestIp(req: Request): string | null {
  // Identity/risk decisions use one dedicated header set by a trusted ingress.
  // Never accept a caller-controlled X-Forwarded-For/X-Real-IP here: doing so
  // lets an attacker erase new-IP/new-country risk factors and poison audit.
  if (process.env.MOBILECLOUD_TRUST_PROXY !== "1") return null;
  const address = req.headers.get("x-mobilecloud-client-ip")?.trim() ?? "";
  return isIP(address) ? address : null;
}

/**
 * Locks an account after a run of failed password attempts.
 *
 * Ten failures inside fifteen minutes close the account for fifteen minutes.
 * The account, not the address, is what gets locked, so a shared address
 * cannot lock an account out and a distributed attempt cannot spread over it.
 */
function lockIfRepeatedFailures(db: DatabaseSync, userId: string): void {
  const current = db.prepare("SELECT locked_until FROM users WHERE id = ?").get(userId) as { locked_until: number | null } | undefined;
  // Do not extend an active lockout: otherwise one attempt every 14 minutes
  // can keep the legitimate owner locked out indefinitely.
  if (current?.locked_until && current.locked_until > Date.now()) return;
  const failures = db.prepare(
    "SELECT COUNT(*) AS n FROM auth_events WHERE user_id = ? AND event_type = 'auth.login.failed' AND created_at > ?",
  ).get(userId, Date.now() - 15 * 60_000) as { n: number };
  if (Number(failures?.n ?? 0) < 10) return;
  db.prepare("UPDATE users SET failed_attempts = failed_attempts + 1, locked_until = ? WHERE id = ?").run(Date.now() + 15 * 60_000, userId);
  logAuthEvent(db, {
    userId,
    eventType: "auth.suspicious.brute_force",
    clientType: "web",
    credentialType: "password",
    outcome: "suspicious",
    riskScore: "critical",
    failureReason: "account_locked",
  });
  notify(db, userId, "auth.suspicious", "Account locked", "Too many failed sign-in attempts. The account was locked for 15 minutes.");
}

/** The timezone an account records, used by the unusual hour risk factor. */
function userTimezone(db: DatabaseSync, userId: string): string | null {
  const row = db.prepare("SELECT timezone FROM users WHERE id = ?").get(userId) as { timezone: string | null } | undefined;
  return row?.timezone ?? null;
}

/**
 * Records the device a passkey belongs to.
 *
 * A phone that registers a passkey becomes a linked device with its own
 * durable credential, so it can be listed and revoked like any other device.
 */
function linkPasskeyDevice(db: DatabaseSync, userId: string, name: string, platform: string, credentialId: string): string {
  const existing = db.prepare(
    "SELECT id FROM connected_devices WHERE owner_id = ? AND platform = ? AND revoked = 0 AND method = 'passkey' ORDER BY created_at DESC LIMIT 1",
  ).get(userId, platform) as { id: string } | undefined;
  const now = Date.now();
  if (existing) {
    db.prepare("UPDATE connected_devices SET name = ?, last_active = ? WHERE id = ?").run(name.slice(0, 60), now, existing.id);
    return existing.id;
  }
  const issued = createToken(db, userId, `device: ${name}`.slice(0, 60), 30);
  const deviceId = newId();
  db.prepare(
    `INSERT INTO connected_devices (id, owner_id, token_id, name, platform, method, created_at, paired_at, last_active, revoked)
     VALUES (?, ?, ?, ?, ?, 'passkey', ?, ?, ?, 0)`,
  ).run(deviceId, userId, issued.id, name.slice(0, 60), platform, now, now, now);
  db.prepare("UPDATE credentials SET device_name = ? WHERE id = ? AND user_id = ?").run(name.slice(0, 60), credentialId, userId);
  return deviceId;
}

/** Caller holds the transaction for credential issuance and its outbox rows. */
function startSession(
  db: DatabaseSync,
  userId: string,
  req: Request,
  deviceId: string | null = null,
  clientType: ClientType = "web",
  credentialId: string | null = null,
): Headers {
  const build = () => {
    const created = createSession(db, {
      userId,
      clientType,
      userAgent: req.headers.get("user-agent") ?? "unknown",
      deviceId,
      credentialId,
      ipAddress: requestIp(req),
    });
    const maxAge = Math.max(1, Math.floor((created.expiresAt - Date.now()) / 1000));
    notify(db, userId, "auth.session", "New session", req.headers.get("user-agent") ?? "unknown");
    const headers = new Headers();
    headers.append("set-cookie", cookieHeader(req, created.token, maxAge));
    headers.append("set-cookie", csrfCookieHeader(req, created.csrf, maxAge));
    return headers;
  };
  // The session row and the event that announces it belong together.
  return db.isTransaction ? build() : tx(db, build);
}

function issueSession(db: DatabaseSync, userId: string, req: Request) {
  const headers = tx(db, () => startSession(db, userId, req));
  const user = db.prepare("SELECT id, email, name, role, plan FROM users WHERE id = ?").get(userId);
  return { response: json({ user }, 200, headers), status: 200, owner: userId };
}

function listProjects(owner: string) {
  return openDb().prepare(
    "SELECT id, name, framework, target, repo_url AS repoUrl, created_at AS createdAt FROM projects WHERE owner_id = ? ORDER BY created_at DESC",
  ).all(owner);
}

function listDeployments(owner: string) {
  return openDb().prepare(
    `SELECT d.id, d.project_id AS projectId, p.name AS project, d.status, d.note, d.created_at AS createdAt
     FROM deployments d JOIN projects p ON p.id = d.project_id
     WHERE d.owner_id = ? ORDER BY d.created_at DESC LIMIT 100`,
  ).all(owner);
}

type DomainRow = {
  id: string;
  owner_id: string;
  host: string;
  project: string;
  detail: string;
  status: string;
  dns_provider: string | null;
  dns_status: string | null;
  ssl_status: string | null;
  health_status: string | null;
  dns_verified_at: number | null;
  ssl_expires_at: number | null;
  ssl_issuer: string | null;
  tunnel_target: string | null;
  verification_token: string | null;
  verification_method: string | null;
  propagation: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

/** The Cloudflare Tunnel target the platform routes through, when configured. */
function domainTunnelTarget(): string | null {
  const id = process.env.CLOUDFLARE_TUNNEL_ID?.trim();
  return id ? `${id}.cfargotunnel.com` : null;
}

function parseDomainJson<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/**
 * Projects a database row onto the public `Domain` contract.
 *
 * The lifecycle `status` is always *derived* from the three independent signals
 * so a stale stored value can never make the clients report a false success.
 */
function rowToDomain(row: DomainRow): Domain {
  const now = Date.now();
  const dnsStatus = (row.dns_status || "pending") as DnsSignal;
  const sslStatus = (row.ssl_status || "none") as SslSignal;
  const healthStatus = (row.health_status || "unknown") as HealthSignal;
  return {
    id: row.id,
    host: row.host,
    project: row.project,
    status: deriveStatus({
      dnsStatus,
      sslStatus,
      healthStatus,
      sslExpiresAt: row.ssl_expires_at,
      now,
      suspended: row.status === "suspended",
      deleting: row.status === "deleting",
    }),
    detail: row.detail,
    dnsProvider: row.dns_provider,
    dnsStatus,
    sslStatus,
    healthStatus,
    dnsVerifiedAt: row.dns_verified_at,
    sslExpiresAt: row.ssl_expires_at,
    sslIssuer: row.ssl_issuer,
    tunnelTarget: row.tunnel_target,
    verificationToken: row.verification_token,
    verificationMethod: (row.verification_method || "cname") as VerificationMethod,
    propagation: parseDomainJson<DomainPropagation>(row.propagation),
    lastError: parseDomainJson<DomainLastError>(row.last_error),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const DOMAIN_COLUMNS = `d.id, d.owner_id, d.host, p.name AS project, d.detail, d.status,
  d.dns_provider, d.dns_status, d.ssl_status, d.health_status,
  d.dns_verified_at, d.ssl_expires_at, d.ssl_issuer, d.tunnel_target,
  d.verification_token, d.verification_method, d.propagation, d.last_error,
  d.created_at, d.updated_at`;

function readDomain(db: DatabaseSync, owner: string, id: string): DomainRow | undefined {
  return db.prepare(
    `SELECT ${DOMAIN_COLUMNS} FROM domains d JOIN projects p ON p.id = d.project_id WHERE d.owner_id = ? AND d.id = ?`,
  ).get(owner, id) as DomainRow | undefined;
}

function listDomains(owner: string): Domain[] {
  const rows = openDb().prepare(
    `SELECT ${DOMAIN_COLUMNS} FROM domains d JOIN projects p ON p.id = d.project_id WHERE d.owner_id = ? ORDER BY d.created_at DESC`,
  ).all(owner) as DomainRow[];
  return rows.map(rowToDomain);
}

function listDatabases(owner: string) {
  const rows = openDb().prepare("SELECT id, name, path, created_at AS createdAt FROM db_files WHERE owner_id = ?").all(owner) as { id: string; name: string; path: string; createdAt: number }[];
  return rows.map((row) => {
    let bytes: number | null = null;
    try {
      bytes = statSync(row.path).size;
    } catch {
      bytes = null;
    }
    return { id: row.id, name: row.name, engine: "sqlite" as const, path: row.path, bytes };
  });
}

function listFunctions(owner: string) {
  return openDb().prepare(
    "SELECT id, name, route, invocations, source IS NOT NULL AS hasSource FROM functions WHERE owner_id = ? ORDER BY created_at DESC",
  ).all(owner).map((row) => {
    const item = row as { id: string; name: string; route: string; invocations: number; hasSource: number };
    return { ...item, hasSource: item.hasSource === 1 };
  });
}

function listObjects(owner: string) {
  return openDb().prepare(
    "SELECT id, bucket, key, bytes FROM objects WHERE owner_id = ? ORDER BY created_at DESC",
  ).all(owner);
}

function listLogs(owner: string) {
  return openDb().prepare(
    "SELECT id, level, source, message, at FROM logs WHERE owner_id = ? ORDER BY at DESC LIMIT 100",
  ).all(owner);
}

function ensureOwnerTeam(db: DatabaseSync, user: User): string {
  const existing = db.prepare("SELECT id FROM teams WHERE owner_id = ? ORDER BY created_at ASC LIMIT 1").get(user.id) as { id: string } | undefined;
  if (existing) return existing.id;
  const teamId = newId();
  const slug = `team-${user.id.slice(0, 12)}-${randomBytes(3).toString("hex")}`;
  const now = Date.now();
  tx(db, () => {
    db.prepare("INSERT INTO teams (id, owner_id, name, slug, plan, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(teamId, user.id, `${user.name}'s Workspace`, slug, user.plan, now, now);
    db.prepare(
      "INSERT OR IGNORE INTO team_members (id, team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'owner', ?, ?)",
    ).run(newId(), teamId, user.id, now, now);
  });
  return teamId;
}

function findScopedTeamMember(
  db: DatabaseSync,
  owner: string,
  targetUserId: string,
): { id: string; name: string; email: string; role: string } | undefined {
  return db.prepare(
    `SELECT u.id, u.name, u.email, tm.role
     FROM team_members tm
     JOIN teams t ON t.id = tm.team_id
     JOIN users u ON u.id = tm.user_id
     WHERE t.owner_id = ? AND u.id = ?
     LIMIT 1`,
  ).get(owner, targetUserId) as { id: string; name: string; email: string; role: string } | undefined;
}

function countScopedOwners(db: DatabaseSync, owner: string): number {
  const row = db.prepare(
    `SELECT COUNT(*) AS n
     FROM team_members tm
     JOIN teams t ON t.id = tm.team_id
     JOIN users u ON u.id = tm.user_id
     WHERE t.owner_id = ? AND tm.role = 'owner' AND u.active = 1`,
  ).get(owner) as { n: number };
  return Number(row?.n ?? 0);
}

function revokeAccountCredentials(db: DatabaseSync, userId: string, reason: string): void {
  const now = Date.now();
  const sessions = db.prepare("SELECT id FROM sessions WHERE user_id = ?").all(userId) as { id: string | null }[];
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  db.prepare("UPDATE access_tokens SET expires_at = ? WHERE owner_id = ? AND (expires_at IS NULL OR expires_at > ?)").run(now, userId, now);
  db.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?").run(userId);
  db.prepare("UPDATE connected_devices SET revoked = 1, revoked_at = ? WHERE owner_id = ? AND revoked = 0").run(now, userId);
  for (const s of sessions) {
    if (s.id) publish(db, userId, "session.revoked", s.id, { sessionId: s.id, reason });
  }
}

function resolveSafeDriveFile(driveRoot: string, fileName: string): string {
  const clean = fileName.trim();
  if (!clean || clean.length > 120 || clean.includes("/") || clean.includes("\\") || clean.includes("\0") || clean === "." || clean === "..") {
    throw new RequestError(400, "Enter a valid single filename without directory separators");
  }
  const rootAbs = resolve(driveRoot);
  const full = resolve(rootAbs, clean);
  if (!full.startsWith(rootAbs + (process.platform === "win32" ? "\\" : "/")) && full !== rootAbs) {
    throw new RequestError(400, "Invalid drive file path");
  }
  return full;
}

function listTeam(owner: string) {
  const db = openDb();
  const self = db.prepare("SELECT id, name, email, role FROM users WHERE id = ?").get(owner) as { id: string; name: string; email: string; role: string };
  const members = db.prepare(
    `SELECT DISTINCT u.id, u.name, u.email, tm.role
     FROM team_members tm
     JOIN teams t ON t.id = tm.team_id
     JOIN users u ON u.id = tm.user_id
     WHERE t.owner_id = ? AND u.id != ? AND u.active = 1
     ORDER BY u.created_at ASC`,
  ).all(owner, owner) as { id: string; name: string; email: string; role: string }[];
  const invites = db.prepare(
    "SELECT id, name, email, role, email_sent AS emailSent FROM invites WHERE owner_id = ? ORDER BY created_at DESC",
  ).all(owner) as { id: string; name: string; email: string; role: string; emailSent: number }[];
  return [
    { ...self, emailSent: true },
    ...members.map((row) => ({ ...row, emailSent: true })),
    ...invites.map((row) => ({ ...row, emailSent: row.emailSent === 1 })),
  ];
}

function listSettings(owner: string) {
  const row = openDb().prepare("SELECT value FROM settings WHERE owner_id = ? AND key = 'recordPageViews'").get(owner) as { value: string } | undefined;
  return { recordPageViews: row ? row.value === "1" : true };
}

function readStellarExecutions() {
  const path = process.env.MOBILECLOUD_STELLAR_DB?.trim();
  if (!path) {
    return {
      configured: false,
      network: "paper",
      mainnet: "disabled",
      records: [],
      note: "The trading engine has no execution database configured. This page does not sign or submit.",
    };
  }
  if (!existsSync(path)) {
    return { configured: true, network: "paper", mainnet: "disabled", records: [], note: "The execution database file does not exist yet." };
  }
  try {
    const stellar = new DatabaseSync(path, { readOnly: true });
    const rows = stellar.prepare(
      "SELECT intent_id, network, phase, destination, asset, amount_stroops, fee_stroops, tx_hash, ledger, reason, attempts, reconcile_attempts, submitted_unix FROM stellar_intents ORDER BY rowid DESC LIMIT 50",
    ).all() as Array<Record<string, string | number | null | bigint>>;
    stellar.close();
    return {
      configured: true,
      network: "read from the engine database",
      mainnet: "disabled",
      records: rows.map((row) => ({
        intentId: row.intent_id,
        network: row.network,
        phase: row.phase,
        destination: row.destination,
        asset: row.asset,
        amountStroops: Number(row.amount_stroops),
        feeStroops: Number(row.fee_stroops),
        hash: typeof row.tx_hash === "string" && /^[a-f0-9]{64}$/i.test(row.tx_hash) ? row.tx_hash : null,
        ledger: row.ledger == null ? null : Number(row.ledger),
        reason: row.reason,
        attempts: row.attempts == null ? 0 : Number(row.attempts),
        reconcileAttempts: row.reconcile_attempts == null ? 0 : Number(row.reconcile_attempts),
        submittedUnix: row.submitted_unix == null ? null : Number(row.submitted_unix),
        // A hash is a hash. It is not a confirmation, and the console says so
        // by showing the phase rather than implying success.
        settled: row.phase === "confirmed",
        // The link points at the testnet explorer, and only for a row the
        // engine recorded on testnet with a well-formed hash.
        explorer:
          typeof row.tx_hash === "string" && row.network === "testnet" && /^[a-f0-9]{64}$/i.test(row.tx_hash)
            ? `https://stellar.expert/explorer/testnet/tx/${row.tx_hash}`
            : null,
      })),
      note: "Hashes are shown only when the engine stored one. Refresh reads the database again and does not submit a payment.",
    };
  } catch (error) {
    return { configured: true, network: "paper", mainnet: "disabled", records: [], note: error instanceof Error ? error.message : "The execution database could not be read." };
  }
}

function billing(user: User) {
  const stripeKey = process.env.MOBILECLOUD_STRIPE_SECRET_KEY?.trim();
  return {
    plan: user.plan,
    provider: stripeKey ? "stripe" : null,
    charged: false,
    detail: stripeKey
      ? "Stripe billing is configured. Use /api/billing/checkout to start a paid plan subscription."
      : "No payment provider is configured. Changing the plan only stores a preference and does not bill a card.",
  };
}
