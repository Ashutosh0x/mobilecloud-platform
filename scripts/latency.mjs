/**
 * Times every control-plane and engine endpoint.
 *
 * Each request is measured end to end — connection, TLS, handler, body — and
 * reported with its status. A warm pass runs first so the numbers show the
 * warm path rather than the first request.
 *
 *   node .tmp/latency.mjs
 */
import { performance } from "node:perf_hooks";

const CREDENTIALS = { email: "owner@mobilecloud.local", password: "mobilecloud-local-2026" };

const BASES = [
  { name: "operator :3210", url: "http://127.0.0.1:3210", auth: false },
  { name: "demo     :3220", url: "http://127.0.0.1:3220", auth: true },
  { name: "prod     :3230", url: "http://127.0.0.1:3230", auth: true },
  { name: "tunnel   https", url: "https://myrtle-ons-concord-fork.trycloudflare.com", auth: true },
];

const READS = [
  "health", "health/live", "health/ready", "health/subsystems",
  "auth/me", "auth/sessions", "auth/consents", "auth/passkeys",
  "overview", "metrics", "host", "usage", "por", "analytics?range=24h", "search?q=api",
  "projects", "deployments", "domains", "databases", "functions", "objects", "logs",
  "team", "settings", "firewall", "observability", "vitals", "builds", "workflows",
  "drives", "capabilities", "notifications", "tokens", "webhooks", "webhook-deliveries",
  "protection", "devices", "events", "github/repositories",
];

const PAGES = [
  "/", "/login", "/projects", "/deployments", "/builds", "/github", "/analytics",
  "/monitoring", "/observability", "/speed", "/firewall", "/security", "/device",
  "/settings", "/domains", "/storage", "/databases", "/functions", "/workflows",
  "/reserve", "/shell", "/node", "/team", "/billing", "/activate", "/authorize",
];

async function timed(url, options = {}) {
  const started = performance.now();
  try {
    const response = await fetch(url, { ...options, redirect: "manual" });
    const body = await response.text();
    return { ms: performance.now() - started, status: response.status, bytes: body.length };
  } catch (error) {
    return { ms: performance.now() - started, status: 0, bytes: 0, error: error.message };
  }
}

const rows = [];

for (const base of BASES) {
  try {
    const login = await timed(`${base.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base.url },
      body: JSON.stringify(CREDENTIALS),
    });
    rows.push({ base: base.name, path: "POST /api/auth/login", status: login.status, ms: login.ms });

    const cookies = [];
    try {
      const response = await fetch(`${base.url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base.url },
        body: JSON.stringify(CREDENTIALS),
      });
      for (const value of response.headers.getSetCookie()) cookies.push(value.split(";")[0]);
    } catch { /* the row above already recorded the failure */ }
    const cookie = cookies.join("; ");
    const headers = { cookie, origin: base.url };

    const targets = base.auth && cookie
      ? [...READS.map((path) => `/api/${path}`), ...PAGES]
      : ["/api/health", "/api/health/live", "/api/health/ready", "/login"];

    for (const path of targets) {
      await timed(`${base.url}${path}`, { headers });
      const result = await timed(`${base.url}${path}`, { headers });
      rows.push({ base: base.name, path, status: result.status, ms: result.ms, bytes: result.bytes });
    }
  } catch (error) {
    rows.push({ base: base.name, path: "(base failed)", status: 0, ms: 0, error: error.message });
  }
}

// The Rust engine.
try {
  await timed("http://127.0.0.1:3000/healthz");
  const result = await timed("http://127.0.0.1:3000/healthz");
  rows.push({ base: "engine   :3000", path: "/healthz", status: result.status, ms: result.ms, bytes: result.bytes });
} catch (error) {
  rows.push({ base: "engine   :3000", path: "/healthz", status: 0, ms: 0, error: error.message });
}

// ── report ────────────────────────────────────────────────────────────────
const groups = new Map();
for (const row of rows) {
  if (!groups.has(row.base)) groups.set(row.base, []);
  groups.get(row.base).push(row);
}

let slowest = null;
for (const [name, group] of groups) {
  const times = group.map((row) => row.ms).sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length * 0.5)] ?? 0;
  const p95 = times[Math.floor(times.length * 0.95)] ?? 0;
  const max = times[times.length - 1] ?? 0;
  const errors = group.filter((row) => row.status === 0 || row.status >= 500).length;
  const notFound = group.filter((row) => row.status === 404).length;
  console.log(`\n${name}  ${group.length} requests  p50 ${p50.toFixed(1)} ms  p95 ${p95.toFixed(1)} ms  max ${max.toFixed(1)} ms  errors ${errors}  404s ${notFound}`);
  for (const row of group) {
    console.log(`  ${String(row.status).padStart(4)}  ${row.ms.toFixed(1).padStart(7)} ms  ${row.path}${row.error ? `  (${row.error})` : ""}`);
    if (!slowest || row.ms > slowest.ms) slowest = { ...row, base: name };
  }
}
console.log(`\nSlowest single request: ${slowest?.base} ${slowest?.path} at ${slowest?.ms.toFixed(1)} ms`);
