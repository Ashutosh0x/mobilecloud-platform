import { readdirSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "./db.ts";
import { lookupGeo } from "./geo.ts";

const EXEMPT = new Set(["overview", "metrics", "analytics", "events", "vitals", "host", "search"]);

const JA4 = /^[tqd]1[23][di]\d{4}[a-z0-9]{2}_[a-f0-9]{12}_[a-f0-9]{12}$/i;
const CRAWLERS = ["GPTBot", "ClaudeBot", "Bytespider", "Googlebot", "bingbot", "Amazonbot"];

export function clientIp(req: Request) {
  // Do not trust caller-provided forwarding headers. Only opt in behind a
  // private ingress that strips and sets this dedicated header on every request.
  if (process.env.MOBILECLOUD_TRUST_PROXY === "1") {
    const address = req.headers.get("x-mobilecloud-client-ip")?.trim() ?? "";
    if (isIP(address)) return address;
  }
  return "unknown";
}

export function observedJa4(req: Request) {
  const header = req.headers.get("x-ja4-fingerprint")?.trim() ?? "";
  return JA4.test(header) ? header.toLowerCase() : null;
}

type IpNumber = { bits: 32 | 128; value: bigint };

function ipNumber(address: string): IpNumber | null {
  const version = isIP(address);
  if (version === 4) {
    const value = address.split(".").reduce((total, part) => (total << BigInt(8)) | BigInt(part), BigInt(0));
    return { bits: 32, value };
  }
  if (version !== 6 || address.includes("%")) return null;

  let input = address.toLowerCase();
  const dotted = input.match(/(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const ipv4 = ipNumber(dotted[1]);
    if (!ipv4) return null;
    const high = Number((ipv4.value >> BigInt(16)) & BigInt(0xffff)).toString(16);
    const low = Number(ipv4.value & BigInt(0xffff)).toString(16);
    input = `${input.slice(0, -dotted[1].length)}${high}:${low}`;
  }

  const halves = input.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = [...left, ...right];
  if (groups.some((group) => !/^[\da-f]{1,4}$/.test(group))) return null;
  if (halves.length === 1 && groups.length !== 8) return null;
  if (halves.length === 2 && groups.length >= 8) return null;
  const expanded = halves.length === 2
    ? [...left, ...Array(8 - groups.length).fill("0"), ...right]
    : groups;
  const value = expanded.reduce((total, group) => (total << BigInt(16)) | BigInt(`0x${group}`), BigInt(0));
  return { bits: 128, value };
}

export function isValidIpCidr(value: string) {
  const [network, prefixText, ...extra] = value.trim().split("/");
  const parsed = ipNumber(network ?? "");
  const prefix = Number(prefixText);
  return extra.length === 0
    && Boolean(parsed)
    && /^\d+$/.test(prefixText ?? "")
    && Number.isInteger(prefix)
    && prefix >= 0
    && prefix <= (parsed?.bits ?? 0);
}

function matches(rule: Rule, req: Request, path: string) {
  let subject = "";
  if (rule.match_key === "path") subject = `/${path}`;
  else if (rule.match_key === "ip") subject = clientIp(req);
  else if (rule.match_key === "header") subject = req.headers.get(rule.header_name ?? "") ?? "";
  else if (rule.match_key === "ja4") subject = observedJa4(req) ?? "";
  else if (rule.match_key === "user_agent") subject = req.headers.get("user-agent") ?? "";
  else if (rule.match_key === "host") subject = req.headers.get("host") ?? "";
  else if (rule.match_key === "method") subject = req.method.toUpperCase();
  else return false;
  if (!subject) return false;
  if (rule.match_op === "cidr") return rule.match_key === "ip" && ipInCidr(subject, rule.match_value);
  const expected = rule.match_key === "ja4" ? rule.match_value.toLowerCase() : rule.match_key === "method" ? rule.match_value.toUpperCase() : rule.match_value;
  if (rule.match_op === "equals") return subject === expected;
  if (rule.match_op === "starts_with") return subject.startsWith(expected);
  if (rule.match_op === "contains") return subject.toLowerCase().includes(expected.toLowerCase());
  return false;
}

type Rule = {
  id: string;
  name: string;
  action: string;
  match_key: string;
  match_op: string;
  match_value: string;
  header_name: string | null;
  limit_count: number | null;
  window_sec: number | null;
  enabled: number;
  priority: number;
};

export function inspectRequest(
  db: DatabaseSync,
  owner: string,
  req: Request,
  path: string,
  requestId = newId(),
): { status: number; error: string } | null {
  if (EXEMPT.has(path) || path.startsWith("firewall") || path.startsWith("auth/")) return null;
  const rules = db.prepare(
    "SELECT id, name, action, match_key, match_op, match_value, header_name, limit_count, window_sec, enabled, priority FROM firewall_rules WHERE owner_id = ? AND enabled = 1 ORDER BY priority ASC, created_at ASC",
  ).all(owner) as Rule[];
  for (const rule of rules) {
    if (!matches(rule, req, path)) continue;
    const ip = clientIp(req);
    if (rule.action === "rate_limit") {
      const windowMs = Math.max(1, rule.window_sec ?? 60) * 1000;
      const count = db.prepare(
        "SELECT COUNT(*) AS n FROM firewall_events WHERE owner_id = ? AND rule_id = ? AND ip = ? AND at >= ?",
      ).get(owner, rule.id, ip, Date.now() - windowMs) as { n: number };
      db.prepare(
        "INSERT INTO firewall_events (id, owner_id, rule_id, action, path, ip, at, user_agent, host, ja4, method, request_id) VALUES (?, ?, ?, 'rate_limit', ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(newId(), owner, rule.id, `/${path}`, ip, Date.now(), req.headers.get("user-agent")?.slice(0, 180) ?? null, req.headers.get("host"), observedJa4(req), req.method.slice(0, 16), requestId);
      if (count.n + 1 > (rule.limit_count ?? 60)) {
        return { status: 429, error: `Rate limit "${rule.name}" exceeded` };
      }
      continue;
    }
    db.prepare(
      "INSERT INTO firewall_events (id, owner_id, rule_id, action, path, ip, at, user_agent, host, ja4, method, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(newId(), owner, rule.id, rule.action, `/${path}`, ip, Date.now(), req.headers.get("user-agent")?.slice(0, 180) ?? null, req.headers.get("host"), observedJa4(req), req.method.slice(0, 16), requestId);
    if (rule.action === "deny") return { status: 403, error: `Blocked by firewall rule "${rule.name}"` };
    if (rule.action === "allow") return null;
  }
  return null;
}

export function listRules(db: DatabaseSync, owner: string) {
  return db.prepare(
    "SELECT id, name, action, match_key AS matchKey, match_op AS matchOp, match_value AS matchValue, header_name AS headerName, limit_count AS limitCount, window_sec AS windowSec, enabled, priority, created_at AS createdAt FROM firewall_rules WHERE owner_id = ? ORDER BY priority ASC, created_at ASC",
  ).all(owner);
}

export function listFirewallEvents(db: DatabaseSync, owner: string) {
  return db.prepare(
    `SELECT e.id, e.rule_id AS ruleId, r.name AS ruleName, e.action, e.path, e.ip, e.at,
            e.user_agent AS userAgent, e.host, e.ja4, e.method, e.request_id AS requestId
     FROM firewall_events e
     LEFT JOIN firewall_rules r ON r.owner_id = e.owner_id AND r.id = e.rule_id
     WHERE e.owner_id = ? ORDER BY e.at DESC LIMIT 100`,
  ).all(owner);
}

const WINDOWS = {
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 3600_000,
  "6h": 6 * 3600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
} as const;
export type TrafficWindow = keyof typeof WINDOWS;

function bucketSize(window: TrafficWindow) {
  if (window === "5m") return 30_000;
  if (window === "15m") return 60_000;
  if (window === "30m") return 2 * 60_000;
  if (window === "1h") return 5 * 60_000;
  if (window === "6h") return 10 * 60_000;
  if (window === "24h") return 3600_000;
  if (window === "7d") return 6 * 3600_000;
  return 86_400_000;
}

function emptyBucket() {
  return { requests: 0, allowed: 0, denied: 0, logged: 0, rateLimited: 0 };
}

export function trafficSummary(db: DatabaseSync, owner: string, window: TrafficWindow = "24h") {
  const now = Date.now();
  const since = now - WINDOWS[window];
  const size = bucketSize(window);
  const bucketRows = db.prepare(`
    SELECT CAST(at / ? AS INTEGER) * ? AS start,
           COUNT(*) AS requests,
           SUM(CASE WHEN status < 400 AND status != 429 THEN 1 ELSE 0 END) AS allowed,
           SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END) AS rateLimited
    FROM requests
    WHERE owner_id = ? AND at >= ?
    GROUP BY start
  `).all(size, size, owner, since) as { start: number; requests: number; allowed: number; rateLimited: number }[];
  const buckets = new Map<number, ReturnType<typeof emptyBucket>>();
  const first = Math.floor(since / size) * size;
  for (let start = first; start <= now; start += size) buckets.set(start, emptyBucket());
  let requests = 0;
  let allowed = 0;
  let rateLimited = 0;
  for (const row of bucketRows) {
    const bucket = buckets.get(row.start) ?? emptyBucket();
    bucket.requests = Number(row.requests);
    bucket.allowed = Number(row.allowed ?? 0);
    bucket.rateLimited = Number(row.rateLimited ?? 0);
    buckets.set(row.start, bucket);
    requests += bucket.requests;
    allowed += bucket.allowed;
    rateLimited += bucket.rateLimited;
  }

  const eventRows = db.prepare(`
    SELECT action, CAST(at / ? AS INTEGER) * ? AS start, COUNT(*) AS count
    FROM firewall_events
    WHERE owner_id = ? AND at >= ?
    GROUP BY action, start
  `).all(size, size, owner, since) as { action: string; start: number; count: number }[];
  let denied = 0;
  let logged = 0;
  for (const event of eventRows) {
    const bucket = buckets.get(event.start) ?? emptyBucket();
    buckets.set(event.start, bucket);
    if (event.action === "deny") {
      denied += Number(event.count);
      bucket.denied += Number(event.count);
    } else if (event.action === "log") {
      logged += Number(event.count);
      bucket.logged += Number(event.count);
    }
  }
  const rank = (column: "path" | "user_agent" | "ja4" | "ip") => {
    const where = column === "ip" ? "AND ip IS NOT NULL AND ip != 'unknown'"
      : column === "ja4" ? "AND ja4 IS NOT NULL"
        : column === "user_agent" ? "AND user_agent IS NOT NULL" : "";
    return db.prepare(`
      SELECT ${column === "user_agent" ? "user_agent" : column} AS value, COUNT(*) AS count
      FROM requests
      WHERE owner_id = ? AND at >= ? ${where}
      GROUP BY value
      ORDER BY count DESC, value ASC
      LIMIT 100
    `).all(owner, since) as { value: string; count: number }[];
  };
  const topIps = rank("ip").map((row) => {
    const geo = lookupGeo(row.value);
    return geo ? { ...row, country: geo.country } : row;
  });
  const distributionTotals = {
    path: requests,
    ip: Number(db.prepare("SELECT COUNT(*) AS count FROM requests WHERE owner_id = ? AND at >= ? AND ip IS NOT NULL AND ip != 'unknown'").get(owner, since)?.count ?? 0),
    user_agent: Number(db.prepare("SELECT COUNT(*) AS count FROM requests WHERE owner_id = ? AND at >= ? AND user_agent IS NOT NULL").get(owner, since)?.count ?? 0),
    ja4: Number(db.prepare("SELECT COUNT(*) AS count FROM requests WHERE owner_id = ? AND at >= ? AND ja4 IS NOT NULL").get(owner, since)?.count ?? 0),
  };
  const crawlerTokens = CRAWLERS.map((token) => ({
    value: token,
    count: Number(db.prepare(`
      SELECT COUNT(*) AS count FROM requests
      WHERE owner_id = ? AND at >= ? AND instr(lower(user_agent), lower(?)) > 0
    `).get(owner, since, token)?.count ?? 0),
  })).filter((row) => row.count > 0);
  return {
    window,
    requests,
    allowed,
    denied,
    challenged: null as null,
    logged,
    rateLimited,
    buckets: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([start, bucket]) => ({ start, ...bucket })),
    topPaths: rank("path"),
    topAgents: rank("user_agent"),
    topJa4: rank("ja4"),
    topIps,
    distributionTotals,
    crawlerTokens,
    notes: [
      "Counts are API requests stored by this control-plane process. This is not internet-wide or upstream edge traffic.",
      "Allowed is a stored status below 400. Denied is a firewall deny event. Rate limited is a stored HTTP 429.",
      "Challenge is not implemented, so that figure stays empty.",
      "JA4 rows appear only when the request included an x-ja4-fingerprint header with JA4 shape.",
      "A country appears on an IP only when the local geoip.csv contains that network. ASN is not measured.",
      "Crawler rows are names found inside User-Agent. This process does not score bots.",
    ],
  };
}

function ipInCidr(address: string, cidr: string) {
  const [network, prefixText] = cidr.split("/");
  const ip = ipNumber(address);
  const base = ipNumber(network ?? "");
  const prefix = Number(prefixText);
  if (!ip || !base || ip.bits !== base.bits || !Number.isInteger(prefix) || prefix < 0 || prefix > ip.bits) return false;
  const mask = prefix === 0 ? BigInt(0) : ((BigInt(1) << BigInt(prefix)) - BigInt(1)) << BigInt(ip.bits - prefix);
  return (ip.value & mask) === (base.value & mask);
}

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function collectObservability(db: DatabaseSync, owner: string) {
  const since = Date.now() - 24 * 3600 * 1000;
  const rows = db.prepare(
    "SELECT status, duration_ms AS duration FROM requests WHERE owner_id = ? AND at >= ?",
  ).all(owner, since) as { status: number; duration: number }[];
  const durations = rows.map((row) => row.duration).sort((a, b) => a - b);
  const statuses = { s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 };
  for (const row of rows) {
    if (row.status >= 500) statuses.s5xx += 1;
    else if (row.status >= 400) statuses.s4xx += 1;
    else if (row.status >= 300) statuses.s3xx += 1;
    else statuses.s2xx += 1;
  }
  return {
    collectedAt: Date.now(),
    samples: rows.length,
    window: "24h",
    statuses,
    p50: percentile(durations, 50),
    p95: percentile(durations, 95),
    p99: percentile(durations, 99),
    unavailable: [
      "OpenTelemetry traces are not exported from this process.",
      "JA4 is read only from an x-ja4-fingerprint header. This process does not parse a TLS ClientHello.",
      "Geographic country is not measured.",
    ],
  };
}

export function summarizeVitals(db: DatabaseSync, owner: string) {
  const since = Date.now() - 24 * 3600 * 1000;
  const rows = db.prepare(
    "SELECT metric, value FROM vitals WHERE owner_id = ? AND at >= ?",
  ).all(owner, since) as { metric: string; value: number }[];
  const groups = new Map<string, number[]>();
  for (const row of rows) {
    const list = groups.get(row.metric) ?? [];
    list.push(row.value);
    groups.set(row.metric, list);
  }
  const metrics = ["LCP", "INP", "CLS", "FCP", "TTFB"].map((metric) => {
    const values = (groups.get(metric) ?? []).sort((a, b) => a - b);
    return { metric, samples: values.length, p75: percentile(values, 75) };
  });
  const enough = metrics.filter((item) => item.metric !== "FCP" && item.metric !== "TTFB").every((item) => item.samples > 0);
  return {
    collectedAt: Date.now(),
    metrics,
    res: enough ? score(metrics) : null,
    note: enough ? "Score uses only vitals posted by this browser." : "No Real Experience Score until LCP, INP, and CLS samples exist.",
  };
}

function score(metrics: { metric: string; p75: number | null }[]) {
  const bands: Record<string, [number, number]> = { LCP: [2500, 4000], INP: [200, 500], CLS: [0.1, 0.25] };
  let total = 0;
  let n = 0;
  for (const item of metrics) {
    const band = bands[item.metric];
    if (!band || item.p75 == null) continue;
    const [good, poor] = band;
    const value = item.p75 <= good ? 100 : item.p75 >= poor ? 0 : Math.round(100 * (1 - (item.p75 - good) / (poor - good)));
    total += value;
    n += 1;
  }
  return n ? Math.round(total / n) : null;
}

export function listBuilds(db: DatabaseSync, owner: string) {
  return db.prepare(
    `SELECT b.id, p.name AS project, b.target, b.status, b.note, b.created_at AS createdAt
     FROM builds b JOIN projects p ON p.id = b.project_id
     WHERE b.owner_id = ? ORDER BY b.created_at DESC LIMIT 50`,
  ).all(owner);
}

export function listWorkflows(db: DatabaseSync, owner: string) {
  const rows = db.prepare(
    "SELECT id, name, steps, created_at AS createdAt FROM workflows WHERE owner_id = ? ORDER BY created_at DESC",
  ).all(owner) as { id: string; name: string; steps: string | null; createdAt: number }[];
  return rows.map((row) => {
    const last = db.prepare(
      "SELECT status, note, at FROM workflow_runs WHERE owner_id = ? AND workflow_id = ? ORDER BY at DESC LIMIT 1",
    ).get(owner, row.id) as { status: string; note: string; at: number } | undefined;
    let stepCount = 0;
    try {
      const parsed = JSON.parse(row.steps ?? "[]");
      if (Array.isArray(parsed)) stepCount = parsed.length;
    } catch { /* an unreadable step list counts as zero */ }
    return { id: row.id, name: row.name, createdAt: row.createdAt, stepCount, lastRun: last ?? null };
  });
}

function dirBytes(path: string): number | null {
  try {
    const entries = readdirSync(path, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        const nested = dirBytes(full);
        total += nested ?? 0;
      } else total += statSync(full).size;
    }
    return total;
  } catch {
    return null;
  }
}

export function listDrives(db: DatabaseSync, owner: string) {
  const rows = db.prepare(
    "SELECT id, name, path, created_at AS createdAt FROM drives WHERE owner_id = ?",
  ).all(owner) as { id: string; name: string; path: string; createdAt: number }[];
  return rows.map((row) => ({ id: row.id, name: row.name, bytes: dirBytes(row.path), createdAt: row.createdAt }));
}

export function capabilities() {
  return [
    { name: "Request firewall", state: "active", detail: "Rules run in this API process for the signed-in account. They are not a global anycast WAF." },
    { name: "Measured latency", state: "active", detail: "Percentiles come from requests this server recorded." },
    { name: "Browser vitals", state: "active", detail: "LCP, INP, CLS, FCP, and TTFB are posted by this browser when the browser reports them." },
    { name: "JA4 header", state: "active", detail: "Rules can match x-ja4-fingerprint when it has JA4 shape. This process does not compute the digest and does not fill one in." },
    { name: "JA4 from TLS", state: "unavailable", detail: "Node does not expose the ClientHello. No edge proxy is running in front of this server." },
    { name: "Bot scoring", state: "unavailable", detail: "No BotID challenge is configured. Known crawler names are counted only when they appear in the User-Agent." },
    { name: "Host shell", state: "unavailable", detail: "CloudShell stays on a fixed command list. A PTY is not attached because this server is reachable beyond localhost." },
    { name: "Firecracker sandboxes", state: "unavailable", detail: "No microVM runtime is installed, so untrusted code is not executed." },
    { name: "Mobile CI runners", state: "unavailable", detail: "No bare-metal ARM64 pool, Gradle daemon snapshot, or Android SDK runner is configured." },
    { name: "Play Integrity and App Attest", state: "unavailable", detail: "No attestation credentials are configured." },
    { name: "AI Gateway", state: "unavailable", detail: "No model provider key is configured." },
    { name: "Workflow worker", state: "active", detail: "A workflow stores an ordered step list and runs each step against your own functions in this process, stopping at the first failure." },
    { name: "Webhook delivery", state: "active", detail: "A delivery is queued in the same transaction as its event, signed with HMAC-SHA256, retried with exponential backoff up to 5 attempts, and recorded in a delivery log." },
    { name: "Console screen privacy", state: "active", detail: "The optional screen password does not authorize API requests." },
    { name: "Local resource records", state: "active", detail: "Functions execute in a bounded in-process runtime. DNS, team invites, and billing are not provisioned; storage and databases have limited local-only lifecycles." },
    { name: "GeoDNS records", state: "active", detail: "Zones and routing decisions are stored and resolved in this database. They are not served on port 53." },
    { name: "Region probes", state: "active", detail: "A health URL you enter is fetched once when you press Probe. There is no anycast map." },
    { name: "CDN cache", state: "unavailable", detail: "Cache rules can be saved. No edge cache is connected to this process." },
    { name: "Fleet mesh", state: "unavailable", detail: "An opt-in policy can be saved. No phone is serving traffic, and earnings are not calculated." },
    { name: "FurlPay settlement", state: "unavailable", detail: "Ledger rows are notes you enter. No stablecoin, chain, or payout is connected." },
    { name: "BGP", state: "unavailable", detail: "This process has no ASN and no BGP session." },
  ];
}
