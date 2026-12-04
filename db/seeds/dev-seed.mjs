#!/usr/bin/env node
// Development-only seed data for MobileCloud.
//
// SAFETY CONTRACT (see docs/DATABASE-ARCHITECTURE.md):
//   * Every row is clearly synthetic: ids are prefixed `demo-`, emails use the
//     reserved `@example.test` TLD, and names/details say "synthetic demo".
//   * It never writes real GitHub credentials, real user domains, private keys
//     or production secrets. Tokens/hashes here are obviously fake placeholders.
//   * It is idempotent: fixed ids + INSERT OR IGNORE, so re-running is safe.
//   * It refuses to run when MOBILECLOUD_ENV=production unless --force is given.
//
// Usage:
//   node db/seeds/dev-seed.mjs                 # seed the default database
//   node db/seeds/dev-seed.mjs --db .tmp/demo.db
//   node db/seeds/dev-seed.mjs --force         # override the production guard
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..", "..");
function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const force = process.argv.includes("--force");
if ((process.env.MOBILECLOUD_ENV ?? "").toLowerCase() === "production" && !force) {
  console.error("refusing to seed: MOBILECLOUD_ENV=production (pass --force to override)");
  process.exit(1);
}

const target = flag("--db");
const { openDb, hashPassword } = await import("../../apps/web-dashboard/lib/server/db.ts");
const db = openDb(target ? resolve(repoRoot, target) : undefined);

const now = Date.now();
const day = 86_400_000;
const DEMO_PASSWORD = "synthetic-demo-password-only"; // dev fixture, never a real secret

function insert(table, columns, values) {
  const placeholders = columns.map(() => "?").join(", ");
  db.prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`).run(
    ...values,
  );
}

db.exec("BEGIN");
try {
  // ---- Accounts ------------------------------------------------------------
  const ownerId = "demo-owner";
  const devId = "demo-developer";
  const pw = hashPassword(DEMO_PASSWORD);
  insert(
    "users",
    ["id", "email", "name", "password_hash", "role", "plan", "active", "created_at", "email_verified"],
    [ownerId, "owner@example.test", "Synthetic Demo Owner", pw, "owner", "pro", 1, now - 30 * day, 1],
  );
  insert(
    "users",
    ["id", "email", "name", "password_hash", "role", "plan", "active", "created_at", "email_verified"],
    [devId, "developer@example.test", "Synthetic Demo Developer", pw, "developer", "community", 1, now - 20 * day, 1],
  );

  // ---- Project -------------------------------------------------------------
  const projectId = "demo-project";
  insert(
    "projects",
    ["id", "owner_id", "name", "framework", "target", "repo_url", "created_at"],
    [projectId, ownerId, "demo-next-app", "Next.js", "production", "https://github.com/example-org/demo-next-app.git", now - 25 * day],
  );

  // ---- GitHub repository metadata (no real credentials) --------------------
  insert(
    "github_connections",
    ["id", "owner_id", "github_id", "login", "avatar_url", "access_token", "scopes", "created_at", "updated_at"],
    ["demo-gh-conn", ownerId, "0", "example-org", null, "demo-not-a-real-token", "repo,read:user", now - 24 * day, now - day],
  );
  insert(
    "repositories",
    ["id", "owner_id", "github_id", "full_name", "name", "owner_name", "private", "default_branch", "language", "stars", "description", "pushed_at", "url", "imported_project_id", "created_at", "updated_at"],
    ["demo-repo", ownerId, "0", "example-org/demo-next-app", "demo-next-app", "example-org", 0, "main", "TypeScript", 12, "Synthetic demo repository (example only)", now - 2 * day, "https://github.com/example-org/demo-next-app", projectId, now - 24 * day, now - 2 * day],
  );

  // ---- Deployments + build history -----------------------------------------
  const depReady = "demo-deployment-ready";
  const depFailed = "demo-deployment-failed";
  insert(
    "deployments",
    ["id", "owner_id", "project_id", "status", "note", "created_at"],
    [depReady, ownerId, projectId, "ready", "Synthetic demo deployment", now - 2 * day],
  );
  insert(
    "deployments",
    ["id", "owner_id", "project_id", "status", "note", "created_at"],
    [depFailed, ownerId, projectId, "failed", "Synthetic demo failed deployment", now - day],
  );
  const buildId = "demo-build-ready";
  insert(
    "builds",
    ["id", "owner_id", "project_id", "target", "status", "note", "created_at", "repository_id", "branch", "commit_sha", "started_at", "finished_at", "duration_ms", "progress", "trigger_source"],
    [buildId, ownerId, projectId, "production", "ready", "Synthetic demo build", now - 2 * day, "demo-repo", "main", "0000000000000000000000000000000000000000", now - 2 * day, now - 2 * day + 42_000, 42_000, 100, "github"],
  );
  const steps = [
    ["install", "success", 0],
    ["build", "success", 1],
    ["upload", "success", 2],
    ["deploy", "success", 3],
  ];
  steps.forEach(([name, status, ordinal], i) => {
    insert(
      "build_steps",
      ["id", "build_id", "name", "status", "ordinal", "started_at", "finished_at", "duration_ms"],
      [`demo-step-${name}`, buildId, name, status, ordinal, now - 2 * day + i * 10_000, now - 2 * day + (i + 1) * 10_000, 10_000],
    );
  });
  db.prepare("DELETE FROM build_events WHERE build_id = ?").run(buildId);
  const lines = [
    ["log", "Installing dependencies…"],
    ["log", "Compiling application…"],
    ["progress", null],
    ["log", "Uploading immutable artifact…"],
    ["complete", "Deployment is ready."],
  ];
  lines.forEach(([type, line], i) => {
    db.prepare(
      "INSERT INTO build_events (build_id, type, at, stream, line, percentage) VALUES (?, ?, ?, 'stdout', ?, ?)",
    ).run(buildId, type, now - 2 * day + i * 8_000, line, Math.round(((i + 1) / lines.length) * 100));
  });

  // ---- Domains + DNS -------------------------------------------------------
  const domainId = "demo-domain";
  insert(
    "domains",
    ["id", "owner_id", "project_id", "host", "status", "detail", "created_at", "dns_provider", "dns_status", "ssl_status", "health_status", "verification_method", "updated_at"],
    [domainId, ownerId, projectId, "demo.example.test", "ready", "Synthetic demo domain.", now - 20 * day, "cloudflare", "verified", "active", "healthy", "cname", now - day],
  );
  const zoneId = "demo-zone";
  insert(
    "dns_zones",
    ["id", "owner_id", "name", "ttl", "policy", "created_at", "dns_type", "nameservers"],
    [zoneId, ownerId, "example.test", 300, "authoritative", now - 20 * day, "authoritative", JSON.stringify(["ns1.example.test", "ns2.example.test"])],
  );
  insert(
    "dns_records",
    ["id", "owner_id", "zone_id", "type", "name", "value", "ttl", "weight", "priority", "created_at", "origin", "publish_state", "updated_at"],
    ["demo-dns-cname", ownerId, zoneId, "CNAME", "demo", "edge.mobilecloud.example.test", 300, 1, 100, now - 20 * day, "user", "published", now - day],
  );
  insert(
    "dns_records",
    ["id", "owner_id", "zone_id", "type", "name", "value", "ttl", "weight", "priority", "created_at", "origin", "publish_state", "updated_at"],
    ["demo-dns-txt", ownerId, zoneId, "TXT", "_mobilecloud-verify.demo", "mc-verify=demotokenonly000000", 300, 1, 100, now - 20 * day, "system", "published", now - day],
  );

  // ---- WAF + firewall ------------------------------------------------------
  insert("waf_policies", ["id", "owner_id", "project_id", "name", "mode", "paranoia_level", "enabled", "created_at", "updated_at"],
    ["demo-waf-policy", ownerId, projectId, "demo-baseline", "monitor", 1, 1, now - 18 * day, now - day]);
  const wafRules = [
    ["demo-waf-sqli", "sql-injection-basic", "sqli", "high", "deny"],
    ["demo-waf-xss", "xss-basic", "xss", "high", "deny"],
    ["demo-waf-traversal", "path-traversal-basic", "path_traversal", "critical", "deny"],
    ["demo-waf-scanner", "known-scanner-agent", "scanner", "low", "log"],
  ];
  wafRules.forEach(([id, name, category, severity, action], i) => {
    insert("waf_rules", ["id", "owner_id", "policy_id", "name", "category", "severity", "expression", "target", "action", "priority", "enabled", "created_at", "updated_at"],
      [id, ownerId, "demo-waf-policy", name, category, severity, name, "any", action, 100 + i, 1, now - 18 * day, now - day]);
  });
  const fwRules = [
    ["demo-fw-allow", "allow-office", "allow", "ip", "in", "203.0.113.0/24", 10],
    ["demo-fw-block", "block-bad-actor", "deny", "ip", "in", "198.51.100.7", 5],
    ["demo-fw-rate", "rate-limit-api", "rate_limit", "path", "prefix", "/api/", 20],
  ];
  fwRules.forEach(([id, name, action, match_key, match_op, match_value, priority]) => {
    insert("firewall_rules", ["id", "owner_id", "name", "action", "match_key", "match_op", "match_value", "enabled", "created_at", "priority"],
      [id, ownerId, name, action, match_key, match_op, match_value, 1, now - 17 * day, priority]);
  });

  // ---- Traffic + analytics aggregates --------------------------------------
  // Raw request sample (high-volume table) — just a handful for demos.
  db.prepare("DELETE FROM requests WHERE owner_id = ? AND request_id LIKE 'demo-%'").run(ownerId);
  for (let i = 0; i < 12; i++) {
    db.prepare(
      "INSERT INTO requests (id, owner_id, path, status, duration_ms, at, user_agent, host, ip, method, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(`demo-req-${i}`, ownerId, i % 3 === 0 ? "/" : "/api/health", 200, 30 + i, now - i * 3_600_000, "Mozilla/5.0 (synthetic)", "demo.example.test", "203.0.113.10", "GET", `demo-${i}`);
  }
  db.prepare("DELETE FROM firewall_events WHERE owner_id = ? AND request_id LIKE 'demo-%'").run(ownerId);
  for (let i = 0; i < 4; i++) {
    db.prepare(
      "INSERT INTO firewall_events (id, owner_id, rule_id, action, path, ip, at, user_agent, host, method, request_id, enforced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
    ).run(`demo-fwe-${i}`, ownerId, "demo-fw-block", "deny", "/admin", "198.51.100.7", now - i * 6_000_000, "curl/8", "demo.example.test", "GET", `demo-fwe-${i}`);
  }
  db.prepare("DELETE FROM analytics_aggregates WHERE owner_id = ?").run(ownerId);
  const scopes = [
    ["pageview", "hour", "/", 128.0, 128],
    ["pageview", "hour", "/pricing", 42.0, 42],
    ["referrer", "day", "https://news.example.test", 33.0, 33],
    ["route", "day", "/api/health", 512.0, 512],
    ["device", "day", "mobile", 240.0, 240],
    ["country", "day", "US", 180.0, 180],
  ];
  scopes.forEach(([scope, bucket, key, value, count], i) => {
    insert("analytics_aggregates", ["id", "owner_id", "project_id", "scope", "bucket", "bucket_start", "key", "value", "count", "updated_at"],
      [`demo-agg-${i}`, ownerId, projectId, scope, bucket, now - day, key, value, count, now]);
  });
  const realtimeWindow = Math.floor(now / 60_000) * 60_000;
  insert("analytics_realtime", ["id", "owner_id", "project_id", "window_start", "visitors", "pageviews", "updated_at"],
    ["demo-realtime", ownerId, projectId, realtimeWindow, 7, 19, now]);
  insert("analytics_visitors", ["id", "owner_id", "project_id", "visitor_hash", "first_seen", "last_seen", "sessions"],
    ["demo-visitor", ownerId, projectId, "synthetic-visitor-hash", now - 3 * day, now, 4]);

  // ---- Edge nodes + service health -----------------------------------------
  const pops = [
    ["demo-pop-sin", "ap-southeast-1", "Singapore", "SG", "Asia"],
    ["demo-pop-iad", "us-east-1", "Ashburn", "US", "North America"],
  ];
  pops.forEach(([id, region, name, country, continent]) => {
    insert("pops", ["id", "owner_id", "region_id", "name", "country", "continent", "address", "sovereignty", "healthy", "latency_ms", "checked_at", "created_at"],
      [id, ownerId, region, name, country, continent, "synthetic", "demo", 1, 24, now, now - 30 * day]);
  });
  ["edge-router", "build-worker", "realtime-gateway"].forEach((service, i) => {
    insert("service_health", ["id", "service", "status", "latency_ms", "detail", "checked_at"],
      [`demo-health-${service}`, service, "ok", 12 + i, "Synthetic demo health", now]);
  });

  // ---- Usage metering ------------------------------------------------------
  const meters = [
    ["usage-builds", "builds", 42],
    ["usage-build_minutes", "build_minutes", 128],
    ["usage-deployments", "deployments", 40],
    ["usage-requests", "requests", 185_000],
    ["usage-bandwidth", "bandwidth_bytes", 734_003_200],
    ["usage-storage", "storage_bytes", 52_428_800],
  ];
  meters.forEach(([id, meter, qty]) => {
    insert("usage_events", ["id", "owner_id", "meter", "qty", "resource_id", "at"],
      [id, ownerId, meter, qty, projectId, now - day]);
  });
  const dayStart = Math.floor(now / day) * day;
  meters.forEach(([id, meter, qty]) => {
    insert("usage_daily", ["id", "owner_id", "project_id", "meter", "day", "qty", "updated_at"],
      [`${id}-daily`, ownerId, projectId, meter, dayStart, qty, now]);
  });

  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}

const count = db.prepare("SELECT COUNT(*) AS n FROM users WHERE id LIKE 'demo-%'").get();
console.log(`seeded synthetic demo data (demo users: ${count.n})`);
console.log("demo login: owner@example.test / developer@example.test (password: synthetic-demo-password-only)");
db.close();
