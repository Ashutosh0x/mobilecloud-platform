import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle } from "./api.ts";
import { hashPassword, newId, openDb, tokenHash } from "./db.ts";

const root = mkdtempSync(join(tmpdir(), "mc-api-"));
process.env.MOBILECLOUD_DB = join(root, "t.db");
process.env.MOBILECLOUD_DATA_ROOT = root;
process.env.MOBILECLOUD_BOOTSTRAP_EMAIL = "operator@example.test";
process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD = "test-operator-password";
process.env.MOBILECLOUD_PUBLIC_ORIGIN = "https://console.example.test";

const origin = process.env.MOBILECLOUD_PUBLIC_ORIGIN;
const credentials = { email: process.env.MOBILECLOUD_BOOTSTRAP_EMAIL, password: process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD };

function request(path: string, method = "GET", body?: object, headers?: HeadersInit) {
  const all = new Headers(headers);
  if (body) all.set("content-type", "application/json");
  return handle(new Request(`${origin}/api/${path}`, { method, headers: all, body: body && JSON.stringify(body) }), path.split("/"));
}

async function login() {
  const response = await request("auth/login", "POST", credentials, { origin });
  assert.equal(response.status, 200);
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.ok(cookies.every((cookie) => cookie.includes("; Secure")));
  const cookie = cookies.find((value) => value.startsWith("mc_session="))!.split(";")[0];
  // Native flow can send the token from auth/me even without a CSRF cookie.
  const me = await request("auth/me", "GET", undefined, { cookie });
  const { user, csrfToken } = await me.json();
  assert.ok(user);
  assert.match(csrfToken, /^[a-f0-9]{64}$/);
  return { cookie, "x-mc-csrf": csrfToken as string, userId: user.id as string };
}

async function loginAs(email: string, password: string) {
  const response = await request("auth/login", "POST", { email, password }, { origin });
  assert.equal(response.status, 200);
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith("mc_session="))!.split(";")[0];
  const { user, csrfToken } = await (await request("auth/me", "GET", undefined, { cookie })).json();
  return { cookie, "x-mc-csrf": csrfToken as string, userId: user.id as string, role: user.role as string };
}

test("public signup is disabled while operator provisioning and HTTPS discovery work", async () => {
  const blocked = await request("auth/signup", "POST", { email: "new@example.test", password: "test-only-example" });
  assert.equal(blocked.status, 403);
  const { userId } = await login();
  assert.ok(userId);
  const count = openDb().prepare("SELECT COUNT(*) AS n FROM users").get();
  assert.equal(count?.n, 1);
  const { realtime } = await (await request("health")).json();
  assert.equal(realtime.path, "/api/realtime");
  assert.equal(realtime.url, "wss://console.example.test/api/realtime");
  assert.ok(realtime.port > 0);
});

test("a GET must never end a session; OIDC logout requires POST", async () => {
  const response = await request("oauth/logout", "GET");
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("only the actual credential authorizes writes, and logout clears CSRF and revokes the session", async () => {
  const { userId, ...auth } = await login();
  const input = { name: "New name" };
  assert.equal((await request("profile", "POST", input, { cookie: auth.cookie })).status, 403);
  assert.equal((await request("profile", "POST", input, { ...auth, origin: "https://other.example.test" })).status, 403);
  assert.equal((await request("profile", "POST", input, { ...auth, authorization: "Bearer invalid" })).status, 401);
  assert.equal((await request("profile", "POST", input, auth)).status, 200);
  assert.equal((await request("auth/logout", "POST", undefined, { cookie: auth.cookie })).status, 403);
  const logout = await request("auth/logout", "POST", undefined, auth);
  assert.equal(logout.status, 200);
  for (const name of ["mc_session", "mc_csrf"]) assert.ok(logout.headers.getSetCookie().some((cookie) => cookie.startsWith(`${name}=`) && cookie.includes("Max-Age=0")));
  assert.equal((await request("overview", "GET", undefined, auth)).status, 401);
  assert.equal((await request("blockchain/latency")).status, 401);
});

test("cross-origin login and non-JSON login do not establish sessions", async () => {
  const crossOrigin = await request("auth/login", "POST", credentials, { origin: "https://other.example.test" });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.getSetCookie().length, 0);
  const wrongType = await handle(new Request(`${origin}/api/auth/login`, { method: "POST", body: "test", headers: { origin } }), ["auth", "login"]);
  assert.equal(wrongType.status, 415);
});

test("a rejected origin reports a friendly message and no session", async () => {
  const response = await request("auth/login", "POST", credentials, { origin: "https://evil.example" });
  assert.equal(response.status, 403);
  assert.equal(response.headers.getSetCookie().length, 0);
  const { error } = await response.json();
  // The message must not leak which origins are accepted.
  assert.match(error, /Unable to verify this sign-in request/);
  assert.doesNotMatch(error, /trycloudflare|console\.example\.test/);
});

test("a forged host or forwarded header cannot make an origin trusted", async () => {
  const forged = await request("auth/login", "POST", credentials, {
    origin: "https://evil.example",
    host: "console.example.test",
    "x-forwarded-host": "console.example.test",
    "x-forwarded-proto": "https",
    forwarded: "host=console.example.test;proto=https",
  });
  assert.equal(forged.status, 403);
  assert.equal(forged.headers.getSetCookie().length, 0);
});

test("an explicitly approved tunnel origin signs in, an arbitrary one does not", async (t) => {
  const previous = process.env.MOBILECLOUD_TRUSTED_ORIGINS;
  t.after(() => {
    if (previous === undefined) delete process.env.MOBILECLOUD_TRUSTED_ORIGINS;
    else process.env.MOBILECLOUD_TRUSTED_ORIGINS = previous;
  });
  process.env.MOBILECLOUD_TRUSTED_ORIGINS = "https://sandy-suggest-marsh-tribes.trycloudflare.com";

  const approved = await request("auth/login", "POST", credentials, { origin: "https://sandy-suggest-marsh-tribes.trycloudflare.com" });
  assert.equal(approved.status, 200);
  assert.ok(approved.headers.getSetCookie().some((cookie) => cookie.startsWith("mc_session=")));

  // Another tunnel host is still unapproved.
  const other = await request("auth/login", "POST", credentials, { origin: "https://some-other-host.trycloudflare.com" });
  assert.equal(other.status, 403);
  assert.equal(other.headers.getSetCookie().length, 0);
});

test("the CLI device grant is not coupled to the browser origin policy", async (t) => {
  const previous = process.env.MOBILECLOUD_TRUSTED_ORIGINS;
  t.after(() => {
    if (previous === undefined) delete process.env.MOBILECLOUD_TRUSTED_ORIGINS;
    else process.env.MOBILECLOUD_TRUSTED_ORIGINS = previous;
  });
  // Only the tunnel is trusted; the CLI still polls from its own machine.
  process.env.MOBILECLOUD_TRUSTED_ORIGINS = "https://sandy-suggest-marsh-tribes.trycloudflare.com";
  const code = await request("auth/device/code", "POST");
  assert.equal(code.status, 200);
  const { deviceCode, userCode } = await code.json();
  assert.ok(deviceCode);
  assert.ok(userCode);
});

test("only development permits default loopback browser origins", async (t) => {
  const env: Record<string, string | undefined> = process.env;
  const keys = ["NODE_ENV", "MOBILECLOUD_PUBLIC_ORIGIN", "PORT"];
  const previous = keys.map((key) => env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (previous[index] === undefined) delete env[key]; else env[key] = previous[index];
  }));
  const loginFrom = (origin?: string, site?: string) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (origin) headers.set("origin", origin);
    if (site) headers.set("sec-fetch-site", site);
    return handle(new Request("http://127.0.0.1:3210/api/auth/login", {
      method: "POST", headers, body: JSON.stringify(credentials),
    }), ["auth", "login"]);
  };
  delete env.MOBILECLOUD_PUBLIC_ORIGIN;
  env.PORT = "3210";
  env.NODE_ENV = "development";
  assert.equal((await loginFrom("http://localhost:3210")).status, 200);
  assert.equal((await loginFrom("http://localhost:3210", "cross-site")).status, 403);
  assert.equal((await loginFrom("http://localhost:3211")).status, 403);
  env.MOBILECLOUD_PUBLIC_ORIGIN = "not-an-origin";
  assert.equal((await loginFrom("http://localhost:3210")).status, 403);
  delete env.MOBILECLOUD_PUBLIC_ORIGIN;
  env.NODE_ENV = "production";
  assert.equal((await loginFrom("http://127.0.0.1:3210")).status, 403);
  const native = await loginFrom();
  assert.equal(native.status, 200);
  const cookies = native.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.ok(cookies.every((cookie) => cookie.includes("; Secure")));
});

test("a configured engine is never used: builds run locally, deployments stay blocked", async (t) => {
  const original = process.env.MOBILECLOUD_BUILDER_URL;
  process.env.MOBILECLOUD_BUILDER_URL = "http://127.0.0.1:1";
  t.after(() => { if (original === undefined) delete process.env.MOBILECLOUD_BUILDER_URL; else process.env.MOBILECLOUD_BUILDER_URL = original; });
  const { userId, ...auth } = await login();
  const created = await request("projects", "POST", { name: "ledger", framework: "Next.js", repoUrl: "https://github.com/acme/ledger.git" }, auth);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  // A build is accepted and runs on the console host's own trusted targets; the
  // engine is not contacted, so a configured engine URL changes nothing here.
  const build = await request("builds", "POST", { projectId: id, target: "web" }, auth);
  assert.equal(build.status, 202);
  assert.ok((await build.json()).buildId);
  // Deployment dispatch stays blocked until isolated workers and authorized
  // management exist.
  const deploy = await request("deployments", "POST", { projectId: id, target: "web" }, auth);
  assert.equal(deploy.status, 403);
  assert.equal((await deploy.json()).status, "blocked");
  const info = await (await request("builder", "GET", undefined, auth)).json();
  assert.equal(info.enabled, false);
  assert.equal(info.reachable, false);
  assert.equal((await request(`builder/deployments/${id}`, "GET", undefined, auth)).status, 503);
  assert.equal((await request(`deployments/${id}/rollback`, "POST", { deployId: "old" }, auth)).status, 503);
});

test("access tokens are hashed, time limited and read-only; device codes redeem once", async () => {
  const { userId, ...auth } = await login();
  assert.equal((await request("tokens", "POST", { name: "old", days: 0 }, auth)).status, 400);
  const created = await request("tokens", "POST", { name: "ci", days: 7 }, auth);
  assert.equal(created.status, 201);
  const { token } = await created.json();
  assert.match(token, /^mc_/);
  const stored = openDb().prepare("SELECT token_hash FROM access_tokens WHERE token_hash = ?").get(tokenHash(token));
  assert.equal(stored?.token_hash, tokenHash(token));
  const bearer = { authorization: `Bearer ${token}` };
  assert.equal((await (await request("auth/me", "GET", undefined, bearer)).json()).user.id, userId);
  assert.equal((await request("profile", "POST", { name: "No" }, bearer)).status, 403);

  const codes = await (await request("auth/device/code", "POST")).json();
  const redeem = () => request("auth/device/token", "POST", { deviceCode: codes.deviceCode });
  assert.equal((await redeem()).status, 202);
  assert.equal((await request("device/approve", "POST", { userCode: codes.userCode }, auth)).status, 200);
  const results = await Promise.all([redeem(), redeem()]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 400]);
});

test("firewall validates JA4 and supports the ordered rule lifecycle", async () => {
  const { userId, ...auth } = await login();
  const digest = "t13d1516h2_8daaf6152771_02713d6af862";
  const rule = await request("firewall", "POST", { name: "ja4", action: "deny", matchKey: "ja4", matchOp: "equals", matchValue: digest }, auth);
  assert.equal(rule.status, 201);
  const probe = (ja4: string) => request("team", "POST", { name: "", email: "" }, { ...auth, "x-ja4-fingerprint": ja4 });
  // Untrusted mode: a client-supplied fingerprint is ignored. The route's own
  // validation (400 for the empty payload) proves no JA4 rule blocked it.
  assert.equal((await probe(digest)).status, 400);
  // Trusted mode: the ingress-set digest is observed and the deny rule fires.
  process.env.MOBILECLOUD_TRUST_PROXY = "1";
  try {
    assert.equal((await probe(digest)).status, 403);
    assert.equal((await probe("not-a-digest")).status, 400);
  } finally {
    delete process.env.MOBILECLOUD_TRUST_PROXY;
  }

  const invalidCidr = await request("firewall", "POST", {
    name: "invalid network",
    action: "deny",
    matchKey: "ip",
    matchOp: "cidr",
    matchValue: "2001:db8::/129",
  }, auth);
  assert.equal(invalidCidr.status, 400);

  const blockedRule = await request("firewall", "POST", {
    name: "block project creation",
    action: "deny",
    matchKey: "path",
    matchOp: "starts_with",
    matchValue: "/projects",
  }, auth);
  assert.equal(blockedRule.status, 201);
  const allowRule = await request("firewall", "POST", {
    name: "allow approved projects",
    action: "allow",
    matchKey: "path",
    matchOp: "starts_with",
    matchValue: "/projects",
  }, auth);
  assert.equal(allowRule.status, 201);
  const rules = await (await request("overview", "GET", undefined, auth)).json();
  const createdAllow = rules.firewall.rules.find((rule: { name: string }) => rule.name === "allow approved projects");
  assert.ok(createdAllow);

  assert.equal((await request(`firewall/${createdAllow.id}`, "PATCH", { move: "up" }, auth)).status, 200);
  assert.equal((await request(`firewall/${createdAllow.id}`, "PATCH", { name: "allow verified projects" }, auth)).status, 200);
  const created = await request("projects", "POST", { name: "firewall test project", framework: "Next.js" }, auth);
  assert.equal(created.status, 201);

  const after = await (await request("overview", "GET", undefined, auth)).json();
  const reordered = after.firewall.rules.find((rule: { id: string }) => rule.id === createdAllow.id);
  assert.equal(reordered.name, "allow verified projects");
  const allowEvent = after.firewall.events.find((event: { action: string; ruleId: string }) => event.action === "allow" && event.ruleId === createdAllow.id);
  assert.ok(allowEvent?.requestId);
  assert.equal(allowEvent.method, "POST");

  assert.equal((await request(`firewall/${createdAllow.id}`, "PATCH", { enabled: false }, auth)).status, 200);
  const paused = await (await request("overview", "GET", undefined, auth)).json();
  assert.equal(paused.firewall.rules.find((rule: { id: string }) => rule.id === createdAllow.id).enabled, 0);

  assert.equal((await request(`firewall/${createdAllow.id}`, "DELETE", undefined, auth)).status, 200);
  const createdBlock = after.firewall.rules.find((candidate: { name: string }) => candidate.name === "block project creation");
  assert.ok(createdBlock);
  assert.equal((await request(`firewall/${createdBlock.id}`, "DELETE", undefined, auth)).status, 200);
  const ja4Rule = paused.firewall.rules.find((candidate: { name: string }) => candidate.name === "ja4");
  assert.ok(ja4Rule);
  assert.equal((await request(`firewall/${ja4Rule.id}`, "DELETE", undefined, auth)).status, 200);
});

test("storage keeps distinct object keys in distinct opaque files", async () => {
  const { userId, ...auth } = await login();
  const upload = (key: string, content: string) => request("storage", "POST", { bucket: "test", key, contentBase64: Buffer.from(content).toString("base64") }, auth);
  assert.equal((await upload("a/b", "first")).status, 201);
  assert.equal((await upload("a__b", "second")).status, 201);
  assert.equal((await upload("a/b", "replacement")).status, 409);
  const paths = openDb().prepare("SELECT path FROM objects WHERE owner_id = ? ORDER BY key").all(userId);
  assert.deepEqual(paths.map((row) => readFileSync(String(row.path), "utf8")), ["first", "second"]);
});

test("the role matrix keeps viewers read-only and reserves team management for owners", async () => {
  const db = openDb();
  const viewerPassword = "viewer-password-example";
  db.prepare("INSERT INTO users (id, email, name, password_hash, role, plan, created_at) VALUES (?, ?, ?, ?, 'viewer', 'community', ?)")
    .run(newId(), "viewer@example.test", "Viewer", hashPassword(viewerPassword), Date.now());
  const viewer = await loginAs("viewer@example.test", viewerPassword);
  assert.equal(viewer.role, "viewer");
  // A viewer reads and may still edit its own profile.
  assert.equal((await request("overview", "GET", undefined, viewer)).status, 200);
  assert.equal((await request("profile", "POST", { name: "Renamed viewer" }, viewer)).status, 200);
  // Account resources and admin surfaces are refused.
  assert.equal((await request("projects", "POST", { name: "nope", framework: "Next.js" }, viewer)).status, 403);
  assert.equal((await request("team", "POST", { name: "x", email: "x@example.test" }, viewer)).status, 403);
  assert.equal((await request("admin/apps", "POST", { name: "x" }, viewer)).status, 403);

  // Only an owner manages team roles.
  const owner = await login();
  assert.equal((await request("team", "POST", { name: "Owner invite", email: "o@example.test", role: "owner" }, owner)).status, 400);
  assert.equal((await request("team", "POST", { name: "Bad role", email: "b@example.test", role: "root" }, owner)).status, 400);
  const invite = await request("team", "POST", { name: "Dev", email: "dev@example.test", role: "viewer" }, owner);
  assert.equal(invite.status, 201);
  assert.equal((await invite.json()).role, "viewer");
  const inviteId = String((db.prepare("SELECT id FROM invites WHERE owner_id = ?").get(owner.userId) as { id: string }).id);
  assert.equal((await request(`team/${inviteId}`, "PATCH", { role: "member" }, owner)).status, 200);
  assert.equal((await request(`team/${inviteId}`, "PATCH", { role: "owner" }, owner)).status, 400);
  // The last owner cannot be demoted or removed.
  assert.equal((await request(`team/${owner.userId}`, "PATCH", { role: "viewer" }, owner)).status, 400);
  assert.equal((await request(`team/${owner.userId}`, "DELETE", undefined, owner)).status, 400);
  assert.equal((await request(`team/${inviteId}`, "DELETE", undefined, owner)).status, 200);
});

test("a fully configured engine receives the dispatch with its bearer token", async (t) => {
  const engineRequests: { url?: string; auth?: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.url === "/healthz") { res.writeHead(200); res.end("ok"); return; }
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      engineRequests.push({ url: req.url, auth: req.headers.authorization, body });
      // The engine is the authority and refuses projects it was not configured for.
      if (body.project === "engine-demo") { res.writeHead(202, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "queued" })); return; }
      res.writeHead(403, { "content-type": "text/plain" }); res.end("unknown preview project");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const previous = { url: process.env.MOBILECLOUD_BUILDER_URL, token: process.env.MOBILECLOUD_BUILDER_TOKEN };
  process.env.MOBILECLOUD_BUILDER_URL = `http://127.0.0.1:${port}`;
  process.env.MOBILECLOUD_BUILDER_TOKEN = "engine-shared-secret";
  t.after(() => {
    server.close();
    if (previous.url === undefined) delete process.env.MOBILECLOUD_BUILDER_URL; else process.env.MOBILECLOUD_BUILDER_URL = previous.url;
    if (previous.token === undefined) delete process.env.MOBILECLOUD_BUILDER_TOKEN; else process.env.MOBILECLOUD_BUILDER_TOKEN = previous.token;
  });

  const { userId, ...auth } = await login();
  const info = await (await request("builder", "GET", undefined, auth)).json();
  assert.equal(info.enabled, true);
  assert.equal(info.reachable, true);
  assert.equal(info.baseUrl, `http://127.0.0.1:${port}`);

  const ok = await request("projects", "POST", { name: "engine-demo", framework: "Next.js", repoUrl: "https://github.com/acme/demo.git" }, auth);
  assert.equal(ok.status, 201);
  const demo = await ok.json();
  const queued = await request("deployments", "POST", { projectId: demo.id }, auth);
  assert.equal(queued.status, 202);
  assert.equal((await queued.json()).status, "queued");

  const refused = await request("projects", "POST", { name: "engine-refused", framework: "Next.js", repoUrl: "https://github.com/acme/other.git" }, auth);
  const other = await refused.json();
  const failed = await request("deployments", "POST", { projectId: other.id }, auth);
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).status, "failed");

  assert.equal(engineRequests.length, 2);
  assert.equal(engineRequests[0].url, "/api/v1/deploy/agent");
  assert.equal(engineRequests[0].auth, "Bearer engine-shared-secret");
  assert.deepEqual(engineRequests[0].body, { project: "engine-demo", clone_url: "https://github.com/acme/demo.git", branch: "main", agent_id: "dashboard" });
  const recorded = openDb().prepare("SELECT status FROM deployments WHERE owner_id = ? AND project_id IN (?, ?)").all(userId, demo.id, other.id) as { status: string }[];
  assert.deepEqual(recorded.map((row) => row.status).sort(), ["failed", "queued"]);
});

test("the domain lifecycle keeps its three signals honest until DNS actually verifies", async () => {
  const prevTunnel = process.env.CLOUDFLARE_TUNNEL_ID;
  delete process.env.CLOUDFLARE_TUNNEL_ID;
  try {
    const { userId, ...auth } = await login();
    assert.ok(userId);
    const project = await request("projects", "POST", { name: "furlpay-web", framework: "Next.js", repoUrl: "https://github.com/acme/furlpay.git" }, auth);
    assert.equal(project.status, 201);

    // A reserved hostname is refused with a message, before anything is stored.
    const bad = await request("domains", "POST", { host: "localhost", project: "furlpay-web" }, auth);
    assert.equal(bad.status, 400);

    const added = await request("domains", "POST", { host: "app.furlpay-example.com", project: "furlpay-web" }, auth);
    assert.equal(added.status, 201);
    const { domain } = await added.json();
    assert.equal(domain.status, "pending_dns");
    assert.equal(domain.dnsStatus, "pending");
    assert.equal(domain.sslStatus, "none");
    assert.equal(domain.healthStatus, "unknown");
    assert.equal(domain.verificationMethod, "cname");
    assert.equal(domain.sslExpiresAt, null);

    const list = await (await request("domains", "GET", undefined, auth)).json();
    assert.ok(list.domains.some((row: { id: string }) => row.id === domain.id));

    // With no published tunnel target the CNAME check cannot verify anything, so
    // the status must stay pending — never upgraded on a signal that did not pass.
    const verified = await request(`domains/${domain.id}/verify`, "POST", undefined, auth);
    assert.equal(verified.status, 200);
    const afterVerify = (await verified.json()).domain;
    assert.equal(afterVerify.dnsStatus, "pending");
    assert.equal(afterVerify.status, "pending_dns");

    const updated = await request(`domains/${domain.id}`, "PUT", { verificationMethod: "txt" }, auth);
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).domain.verificationMethod, "txt");

    assert.equal((await request(`domains/${domain.id}`, "DELETE", undefined, auth)).status, 200);
    const remaining = await (await request("domains", "GET", undefined, auth)).json();
    assert.ok(!remaining.domains.some((row: { id: string }) => row.id === domain.id));
  } finally {
    if (prevTunnel === undefined) delete process.env.CLOUDFLARE_TUNNEL_ID;
    else process.env.CLOUDFLARE_TUNNEL_ID = prevTunnel;
  }
});

test("self-registered verified users receive writable member role rather than viewer", async () => {
  const db = openDb();
  const userId = newId();
  const email = `member-${userId}@example.test`;
  const password = "member-correct-horse-battery";
  db.prepare(
    "INSERT INTO users (id, email, name, password_hash, role, plan, email_verified, created_at) VALUES (?, ?, 'Self User', ?, 'member', 'community', 1, ?)",
  ).run(userId, email, hashPassword(password), Date.now());

  const res = await request("auth/login", "POST", { email, password });
  assert.equal(res.status, 200);
  const cookie = res.headers.getSetCookie().find((v) => v.startsWith("mc_session="))!.split(";")[0];
  const me = await (await request("auth/me", "GET", undefined, { cookie })).json();
  assert.equal(me.user.role, "member");
  const proj = await request("projects", "POST", { name: `p-${userId.slice(0, 6)}`, framework: "Next.js" }, {
    cookie,
    "x-mc-csrf": me.csrfToken,
  });
  assert.equal(proj.status, 201);
});

test("security regressions: CSRF on oauth/logout, team isolation, unverified passkey, and SQLite CRUD", async () => {
  const db = openDb();
  const isolatedId = newId();
  const isolatedEmail = `sec-${isolatedId}@example.test`;
  const isolatedPass = "sec-regression-owner-pass-1";
  db.prepare(
    "INSERT INTO users (id, email, name, password_hash, role, plan, email_verified, created_at) VALUES (?, ?, 'Sec Owner', ?, 'owner', 'community', 1, ?)",
  ).run(isolatedId, isolatedEmail, hashPassword(isolatedPass), Date.now());
  const loginRes = await request("auth/login", "POST", { email: isolatedEmail, password: isolatedPass });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.getSetCookie().find((v) => v.startsWith("mc_session="))!.split(";")[0];
  const me = await (await request("auth/me", "GET", undefined, { cookie })).json();
  const ownerAuth = { userId: isolatedId, cookie, "x-mc-csrf": me.csrfToken as string };

  // 1. OAuth logout requires CSRF when called with a session cookie.
  const badLogout = await request("oauth/logout", "POST", {}, { cookie: ownerAuth.cookie });
  assert.equal(badLogout.status, 403);

  // 2. Unrelated user cannot be tampered via PATCH/DELETE /api/team/:id.
  const otherId = newId();
  db.prepare(
    "INSERT INTO users (id, email, name, password_hash, role, plan, email_verified, created_at) VALUES (?, ?, 'Other Tenant', ?, 'owner', 'community', 1, ?)",
  ).run(otherId, `other-${otherId}@example.test`, hashPassword("other-secret-pass-1"), Date.now());
  assert.equal((await request(`team/${otherId}`, "PATCH", { role: "viewer" }, ownerAuth)).status, 404);
  assert.equal((await request(`team/${otherId}`, "DELETE", undefined, ownerAuth)).status, 404);

  // 3. Pre-auth passkey registration refuses unverified email.
  const unverifiedId = newId();
  const unverifiedEmail = `unver-${unverifiedId}@example.test`;
  const pass = "passkey-test-secret-2";
  db.prepare(
    "INSERT INTO users (id, email, name, password_hash, role, plan, email_verified, created_at) VALUES (?, ?, 'Unverified', ?, 'member', 'community', 0, ?)",
  ).run(unverifiedId, unverifiedEmail, hashPassword(pass), Date.now());
  const pkRes = await request("auth/passkey/register/begin", "POST", { email: unverifiedEmail, password: pass });
  assert.equal(pkRes.status, 403);

  // 4. Databases create non-empty SQLite files, execute queries, and support delete.
  const createdDb = await request("databases", "POST", { name: `db-${ownerAuth.userId.slice(0, 6)}` }, ownerAuth);
  assert.equal(createdDb.status, 201);
  const createdBody = await createdDb.json();
  assert.ok(createdBody.bytes > 0);
  const qRes = await request(`databases/${createdBody.id}/query`, "POST", { sql: "SELECT key, value FROM _mobilecloud_meta" }, ownerAuth);
  assert.equal(qRes.status, 200);
  const qData = await qRes.json();
  assert.equal(qData.rows.length, 1);
  assert.equal((await request(`databases/${createdBody.id}`, "DELETE", undefined, ownerAuth)).status, 200);
});

test("a password-only passkey registration cannot bypass two-factor authentication", async () => {
  const db = openDb();
  const userId = newId();
  const email = `totp-${userId}@example.test`;
  const password = "correct-horse-battery-staple";
  db.prepare(
    "INSERT INTO users (id, email, name, password_hash, role, plan, email_verified, created_at) VALUES (?, ?, 'TOTP user', ?, 'member', 'community', 1, ?)",
  ).run(userId, email, hashPassword(password), Date.now());
  db.prepare(
    "INSERT INTO totp_enrollments (id, user_id, secret_sealed, enabled, created_at, confirmed_at) VALUES (?, ?, 'sealed', 1, ?, ?)",
  ).run(newId(), userId, Date.now(), Date.now());

  const response = await request("auth/passkey/register/begin", "POST", { email, password });
  assert.equal(response.status, 403);
  assert.equal(response.headers.getSetCookie().length, 0);
  assert.match((await response.json()).error, /two-factor/i);
});
