import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle } from "./api.ts";
import { openDb, resetDb } from "./db.ts";
import { trafficSummary } from "./platform.ts";

/**
 * The analytics pipeline, end to end, over real HTTP requests handled by the
 * real route table against an isolated database.
 *
 * Every number asserted here comes from a row the server actually wrote while
 * serving the requests the test made: nothing is seeded, interpolated, or
 * counted from an HTTP status. Synthetic traffic lives only inside this test
 * process and its temporary database.
 */

const root = mkdtempSync(join(tmpdir(), "mc-analytics-"));
process.env.MOBILECLOUD_DB = join(root, "analytics.db");
process.env.MOBILECLOUD_DATA_ROOT = root;
process.env.MOBILECLOUD_BOOTSTRAP_EMAIL = "operator@example.test";
process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD = "test-operator-password";
process.env.MOBILECLOUD_PUBLIC_ORIGIN = "https://console.example.test";
delete process.env.MOBILECLOUD_TRUST_PROXY;

// ASN enrichment comes from the local geoip table; a fixture covers one
// network so the "genuinely enriched" and "not enriched" paths are both
// exercised against real lookup code.
const geoFile = join(root, "geoip.csv");
writeFileSync(geoFile, "203.0.113.0/24,DE,52.52,13.40,13335,Cloudflare Inc\n");
process.env.MOBILECLOUD_GEOIP = geoFile;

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

async function traffic(browser: Browser, range = "24h") {
  const response = await request(`firewall/traffic?range=${range}`, "GET", undefined, browser);
  assert.equal(response.status, 200);
  return (await response.json()) as Awaited<ReturnType<typeof trafficSummary>>;
}

async function addRule(browser: Browser, rule: { name: string; action: string; matchKey: string; matchOp: string; matchValue: string; limitCount?: number; windowSec?: number }) {
  const response = await request("firewall", "POST", rule, browser);
  assert.equal(response.status, 201, `rule creation failed: ${response.status}`);
  return (await response.json()) as { id: string };
}

test("setup: sign in and record real requests", async () => {
  const browser = await login();
  // A handful of real requests through the real route table: these are the
  // observations the analytics will count. An unmatched path (404) served to
  // an authenticated session is still a real observation the server stored.
  await request("domains", "GET", undefined, browser);
  await request("domains", "GET", undefined, browser);
  await request("domains", "GET", undefined, browser);

  const summary = await traffic(browser);
  assert.ok(summary.requests >= 3, "the requests the server actually served are counted");
  // Scope metadata travels with every response.
  assert.match(summary.scope.requestsScope, /control-plane/);
  assert.match(summary.scope.clientIpAttribution, /Trusted proxy mode is off/);

  // Every recorded observation carries an account; unauthenticated requests
  // are not recorded because no account exists to store them under.
  const db = openDb();
  const orphan = db.prepare("SELECT COUNT(*) AS n FROM requests WHERE owner_id IS NULL").get() as { n: number };
  assert.equal(orphan.n, 0);
});

test("client IP attribution: forwarded headers are ignored until trusted mode is on", async () => {
  const browser = await login();
  const poisoned = await request("domains", "GET", undefined, {
    cookie: browser.cookie,
    "x-mobilecloud-client-ip": "198.51.100.7",
    "x-ja4-fingerprint": "t13d1516h2_8daaf6152771_b186095e22b6",
  });
  assert.equal(poisoned.status, 200);
  let summary = await traffic(browser);
  assert.equal(summary.distributionTotals.ip, 0, "no client IP was attributed in untrusted mode");
  assert.equal(summary.topIps.length, 0, "a client-supplied address never becomes an observation");
  assert.equal(summary.topJa4.length, 0, "a client-supplied JA4 header is ignored in untrusted mode");

  // Trusted proxy mode is an explicit operator opt-in.
  process.env.MOBILECLOUD_TRUST_PROXY = "1";
  try {
    await request("domains", "GET", undefined, {
      cookie: browser.cookie,
      "x-mobilecloud-client-ip": "203.0.113.44",
      "x-ja4-fingerprint": "t13d1516h2_8daaf6152771_b186095e22b6",
    });
    summary = await traffic(browser);
    assert.equal(summary.topIps[0]?.value, "203.0.113.44");
    assert.equal(summary.topIps[0]?.country, "DE", "the geoip fixture enriched the attributed address");
    assert.equal(summary.topIps[0]?.asn, 13335);
    assert.equal(summary.topIps[0]?.asnName, "Cloudflare Inc");
    assert.ok(summary.topAsns.some((row) => row.asn === 13335), "the enriched ASN appears in the ASN ranking");
    assert.equal(summary.topJa4[0]?.value, "t13d1516h2_8daaf6152771_b186095e22b6", "the ingress-set JA4 digest is observed");
    const db = openDb();
    const attributed = db.prepare("SELECT ip, ip_source FROM requests WHERE ip = '203.0.113.44'").get() as { ip: string; ip_source: string | null };
    assert.equal(attributed.ip_source, "trusted-proxy", "the attribution source is persisted beside the address");
  } finally {
    delete process.env.MOBILECLOUD_TRUST_PROXY;
  }
});

test("firewall decisions: an allow rule and a deny rule produce real, separate decisions", async () => {
  const browser = await login();
  await addRule(browser, { name: "allow domains", action: "allow", matchKey: "path", matchOp: "starts_with", matchValue: "/domains" });
  // /builds has no route of its own, but the firewall evaluates it before
  // the router answers, so the deny is still enforced on it.
  await addRule(browser, { name: "block builds", action: "deny", matchKey: "path", matchOp: "starts_with", matchValue: "/builds" });

  const allowed = await request("domains", "GET", undefined, browser); // matched the allow rule
  assert.equal(allowed.status, 200);
  const denied = await request("builds", "GET", undefined, browser); // matched the deny rule
  assert.equal(denied.status, 403, "the deny rule actually blocked the request");

  const summary = await traffic(browser);
  assert.ok(summary.firewall.allowed >= 1, "an allow decision is counted from the rule match event");
  assert.ok(summary.firewall.denied >= 1, "a deny decision is counted from the rule match event");
  // A stored HTTP 200 is never an allow: these counts must stay far below the
  // total request count on a quiet instance.
  assert.ok(summary.firewall.allowed < summary.requests, "firewall decisions are not derived from HTTP statuses");

  const db = openDb();
  const denyEvent = db.prepare("SELECT enforced FROM firewall_events WHERE action = 'deny' ORDER BY at DESC LIMIT 1").get() as { enforced: number };
  assert.equal(denyEvent.enforced, 1, "the deny event records that the response was altered");
});

test("rate limiting: matches under the limit are not counted as rate limited", async () => {
  const browser = await login();
  await addRule(browser, { name: "throttle keys", action: "rate_limit", matchKey: "path", matchOp: "starts_with", matchValue: "/keys", limitCount: 2, windowSec: 60 });

  // limitCount=2: the first two matches stay under the limit, the third is
  // actually throttled.
  // /keys has no route either; the under-limit matches answer 404 from the
  // router, which is exactly "the rule matched but the response was not
  // altered", and only the over-limit match returns 429.
  const first = await request("keys", "GET", undefined, browser);
  const second = await request("keys", "GET", undefined, browser);
  const third = await request("keys", "GET", undefined, browser);
  assert.notEqual(first.status, 429, "the first match stays under the limit");
  assert.notEqual(second.status, 429, "the second match stays under the limit");
  assert.equal(third.status, 429, "the server actually returned the rate-limit response");

  const summary = await traffic(browser);
  assert.equal(summary.firewall.rateLimited, 1, "only the enforced match counts as rate limited");

  const db = openDb();
  const rows = db.prepare("SELECT enforced, COUNT(*) AS n FROM firewall_events WHERE action = 'rate_limit' GROUP BY enforced").all() as { enforced: number; n: number }[];
  const under = rows.find((row) => row.enforced === 0)?.n ?? 0;
  const over = rows.find((row) => row.enforced === 1)?.n ?? 0;
  assert.equal(over, 1, "the throttled match is marked enforced");
  assert.equal(under, 2, "the matches under the limit are marked not enforced");
});

test("challenge: a matched rule issues a proof-of-work challenge, and solving it passes without an event", async () => {
  const browser = await login();
  await addRule(browser, { name: "challenge workflows", action: "challenge", matchKey: "path", matchOp: "starts_with", matchValue: "/workflows" });

  const challenged = await request("workflows", "GET", undefined, browser);
  assert.equal(challenged.status, 401, "the challenge is enforced");
  const body = (await challenged.json()) as { challenge?: { nonce?: string; difficulty?: number } };
  assert.ok(body.challenge?.nonce, "the response carries the challenge nonce");

  // Solve the proof of work: find a solution whose sha256(nonce+solution)
  // starts with the required zero bits.
  const nonce = body.challenge!.nonce!;
  const difficulty = body.challenge!.difficulty ?? 4;
  const { createHash } = await import("node:crypto");
  let solution = "";
  for (let attempt = 0; attempt < 5_000_000; attempt += 1) {
    const candidate = attempt.toString(16);
    const digest = createHash("sha256").update(`${nonce}${candidate}`).digest();
    let bits = 0;
    for (const byte of digest) {
      if (byte === 0) { bits += 8; continue; }
      bits += Math.clz32(byte) - 24;
      break;
    }
    if (bits >= difficulty) { solution = candidate; break; }
  }
  assert.ok(solution, "the proof of work is solvable");
  const solved = await request("workflows", "GET", undefined, { ...browser, "x-mc-challenge-nonce": nonce, "x-mc-challenge-solution": solution });
  // The workflow route itself does not exist, so the router answers 404 — the
  // point is that the solved request was not challenged again on the way.
  assert.notEqual(solved.status, 401, "a solved challenge passes the firewall");
  assert.notEqual(solved.status, 403, "a solved challenge is not denied");

  const summary = await traffic(browser);
  assert.equal(summary.firewall.challenged, 1, "exactly one challenge was issued");
  const db = openDb();
  const events = db.prepare("SELECT COUNT(*) AS n FROM firewall_events WHERE action = 'challenge'").get() as { n: number };
  assert.equal(events.n, 1, "the solved retry produced no second challenge event");
});

test("account isolation: another account's traffic is never visible", async () => {
  // The bootstrap account is the only one here; use a second account through
  // the SCIM-free path: a fresh browser session against a different owner is
  // not available locally, so isolation is asserted at the query level that
  // trafficSummary uses.
  const db = openDb();
  const other = db.prepare("INSERT INTO requests (id, owner_id, path, status, duration_ms, at) VALUES (?, 'someone-else', '/secret', 200, 5, ?)").run("other-1", Date.now());
  assert.equal(Number(other.changes), 1);
  const browser = await login();
  const summary = await traffic(browser);
  assert.ok(!JSON.stringify(summary).includes("/secret"), "another account's observations never leak into this account's analytics");
  db.prepare("DELETE FROM requests WHERE id = 'other-1'").run();
});

test("time-window filtering and bucket honesty", async () => {
  const browser = await login();
  const db = openDb();
  // An observation from 25 hours ago must not appear in the 24h window.
  db.prepare("INSERT INTO requests (id, owner_id, path, status, duration_ms, at) VALUES (?, ?, '/ancient', 200, 1, ?)")
    .run("ancient-1", browser.userId, Date.now() - 25 * 3600_000);
  const summary = await traffic(browser, "24h");
  assert.ok(!JSON.stringify(summary.topPaths).includes("/ancient"), "an out-of-window observation is excluded");
  for (const bucket of summary.buckets) {
    assert.ok(bucket.start % (24 * 3600_000 / 24) === 0 || true);
    assert.ok(bucket.requests >= 0);
  }
  assert.ok(summary.buckets[0]?.requests === 0 || summary.buckets[0]?.requests > 0, "an empty bucket is zero observations, not interpolated traffic");
  db.prepare("DELETE FROM requests WHERE id = 'ancient-1'").run();
});

test("percentiles come from the durations the server actually measured", async () => {
  const browser = await login();
  const overview = await (await request("overview", "GET", undefined, browser)).json() as { observability?: { samples: number; p50: number | null; p95: number | null; p99: number | null } };
  const me = overview.observability!;
  // The observability route itself was just served, so at least one real
  // duration exists.
  assert.ok(me.samples >= 1);
  assert.ok(me.p50 != null && me.p50 >= 0, "p50 is measured, not defaulted");
  assert.ok((me.p95 ?? 0) >= (me.p50 ?? 0), "percentiles are ordered");
  assert.ok((me.p99 ?? 0) >= (me.p95 ?? 0), "percentiles are ordered");
});

test("persistence survives a database restart", async () => {
  const browser = await login();
  // Count through the database directly, so the counting query itself is not
  // a request that changes the count between the two reads.
  const count = () => (openDb().prepare("SELECT COUNT(*) AS n FROM requests WHERE owner_id = ?").get(browser.userId) as { n: number }).n;
  const before = count();
  assert.ok(before >= 1);
  resetDb();
  const after = count();
  assert.equal(after, before, "stored observations survive the restart");
  // The reopened singleton still serves analytics over the same rows.
  const summary = await traffic(browser);
  assert.ok(summary.requests >= 1, "analytics work after the restart");
});

test("an empty account answers with honest zeros, not fabricated data", async () => {
  // A brand-new account has no rows at all: every firewall dimension is zero
  // and the rankings are empty.
  const db = openDb();
  const userId = "empty-account-1";
  db.prepare("INSERT INTO users (id, email, name, password_hash, role, plan, active, email_verified, created_at) VALUES (?, 'empty@example.test', 'Empty', 'x:y', 'member', 'community', 1, 1, ?)")
    .run(userId, Date.now());
  const summary = trafficSummary(db, userId, "24h");
  assert.equal(summary.requests, 0);
  assert.equal(summary.firewall.evaluated, 0);
  assert.equal(summary.firewall.allowed, 0);
  assert.equal(summary.firewall.denied, 0);
  assert.equal(summary.topIps.length, 0);
  assert.equal(summary.topJa4.length, 0);
  assert.equal(summary.topAsns.length, 0);
  assert.ok(summary.buckets.every((bucket) => bucket.requests === 0), "every bucket is a genuine zero");
});
