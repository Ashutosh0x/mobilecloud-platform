import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { inspectRequest, isValidIpCidr, trafficSummary } from "./platform.ts";

function db() {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE firewall_rules (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, action TEXT NOT NULL,
      match_key TEXT NOT NULL, match_op TEXT NOT NULL, match_value TEXT NOT NULL,
      header_name TEXT, limit_count INTEGER, window_sec INTEGER, enabled INTEGER NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100, created_at INTEGER NOT NULL
    );
    CREATE TABLE firewall_events (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, rule_id TEXT, action TEXT NOT NULL,
      path TEXT NOT NULL, ip TEXT NOT NULL, at INTEGER NOT NULL, user_agent TEXT, host TEXT, ja4 TEXT,
      method TEXT, request_id TEXT, enforced INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE requests (
      id TEXT PRIMARY KEY, owner_id TEXT, path TEXT NOT NULL, status INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL, at INTEGER NOT NULL, user_agent TEXT, host TEXT, ja4 TEXT, ip TEXT, ip_source TEXT, method TEXT, request_id TEXT
    );
  `);
  return database;
}

test("a CIDR deny blocks an address inside the network", () => {
  const previous = process.env.MOBILECLOUD_TRUST_PROXY;
  process.env.MOBILECLOUD_TRUST_PROXY = "1";
  const database = db();
  database.prepare(
    "INSERT INTO firewall_rules (id, owner_id, name, action, match_key, match_op, match_value, enabled, created_at) VALUES ('r', 'owner', 'net', 'deny', 'ip', 'cidr', '203.0.113.0/24', 1, 1)",
  ).run();
  const blocked = inspectRequest(database, "owner", new Request("http://127.0.0.1/api/projects", { headers: { "x-mobilecloud-client-ip": "203.0.113.10" } }), "projects");
  assert.equal(blocked?.status, 403);
  const outside = inspectRequest(database, "owner", new Request("http://127.0.0.1/api/projects", { headers: { "x-mobilecloud-client-ip": "198.51.100.10" } }), "projects");
  assert.equal(outside, null);
  if (previous === undefined) delete process.env.MOBILECLOUD_TRUST_PROXY;
  else process.env.MOBILECLOUD_TRUST_PROXY = previous;
});

test("IPv4 and IPv6 CIDRs are validated and enforced", () => {
  assert.equal(isValidIpCidr("203.0.113.0/24"), true);
  assert.equal(isValidIpCidr("2001:db8:abcd::/48"), true);
  assert.equal(isValidIpCidr("2001:db8::/129"), false);
  assert.equal(isValidIpCidr("203.0.113.0/33"), false);
  assert.equal(isValidIpCidr("not-an-ip/24"), false);

  const database = db();
  database.prepare(
    "INSERT INTO firewall_rules (id, owner_id, name, action, match_key, match_op, match_value, enabled, priority, created_at) VALUES ('v6', 'owner', 'v6 range', 'deny', 'ip', 'cidr', '2001:db8:1::/48', 1, 1, 1)",
  ).run();
  const previous = process.env.MOBILECLOUD_TRUST_PROXY;
  process.env.MOBILECLOUD_TRUST_PROXY = "1";
  const blocked = inspectRequest(database, "owner", new Request("http://127.0.0.1/api/projects", {
    headers: { "x-mobilecloud-client-ip": "2001:db8:1::25" },
  }), "projects");
  assert.equal(blocked?.status, 403);
  if (previous === undefined) delete process.env.MOBILECLOUD_TRUST_PROXY;
  else process.env.MOBILECLOUD_TRUST_PROXY = previous;
});

test("the first matching priority rule wins and allow short-circuits later blocks", () => {
  const database = db();
  database.prepare(
    "INSERT INTO firewall_rules (id, owner_id, name, action, match_key, match_op, match_value, enabled, priority, created_at) VALUES ('allow', 'owner', 'allow health', 'allow', 'path', 'starts_with', '/projects', 1, 1, 2)",
  ).run();
  database.prepare(
    "INSERT INTO firewall_rules (id, owner_id, name, action, match_key, match_op, match_value, enabled, priority, created_at) VALUES ('deny', 'owner', 'block projects', 'deny', 'path', 'starts_with', '/projects', 1, 2, 1)",
  ).run();
  const result = inspectRequest(database, "owner", new Request("http://127.0.0.1/api/projects", { method: "POST" }), "projects", "req-audit-42");
  assert.equal(result, null);
  const event = database.prepare("SELECT action, method, request_id FROM firewall_events").get() as {
    action: string; method: string; request_id: string;
  };
  assert.deepEqual({ ...event }, { action: "allow", method: "POST", request_id: "req-audit-42" });
});

test("traffic separates control-plane requests from firewall decisions", () => {
  const database = db();
  const now = Date.now();
  // Two stored control-plane requests (a 200 and a 429) and one enforced deny
  // event. Under the honest contract, the successful 200 is NOT an allow:
  // the firewall dimension comes only from firewall_events.
  database.prepare("INSERT INTO requests (id, owner_id, path, status, duration_ms, at, ip) VALUES ('a', 'owner', '/projects', 200, 4, ?, '203.0.113.10')").run(now);
  database.prepare("INSERT INTO requests (id, owner_id, path, status, duration_ms, at, ip) VALUES ('b', 'owner', '/projects', 429, 4, ?, '203.0.113.10')").run(now);
  database.prepare("INSERT INTO firewall_events (id, owner_id, action, path, ip, at, enforced) VALUES ('e', 'owner', 'deny', '/projects', '203.0.113.10', ?, 1)").run(now);
  const summary = trafficSummary(database, "owner", "24h");
  assert.equal(summary.requests, 2);
  assert.equal(summary.firewall.allowed, 0, "a successful HTTP status is never a firewall allow");
  assert.equal(summary.firewall.denied, 1);
  assert.equal(summary.firewall.rateLimited, 0, "a stored 429 status is not a rate-limit decision");
  assert.equal(summary.firewall.challenged, 0);
  assert.equal(summary.topIps[0]?.value, "203.0.113.10");
  // An IP with no geo record carries explicit nulls rather than missing keys,
  // so every row of the ranking has the same shape.
  assert.deepEqual(
    summary.topIps[0] ? { country: summary.topIps[0].country, asn: summary.topIps[0].asn, asnName: summary.topIps[0].asnName } : null,
    { country: null, asn: null, asnName: null },
  );
  assert.ok(summary.buckets.length >= 24, "the chart should include empty time buckets");
  assert.equal(summary.buckets[0]?.requests, 0, "an empty bucket is zero observations, not interpolated traffic");
  assert.ok(summary.scope.requestsScope.length > 0, "the scope metadata names what was measured");
});
