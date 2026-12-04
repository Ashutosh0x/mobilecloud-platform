import { readdirSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "./db.ts";
import { lookupGeo } from "./geo.ts";

const EXEMPT = new Set(["overview", "metrics", "analytics", "events", "vitals", "host", "search"]);

const JA4 = /^[tqd]1[23][di]\d{4}[a-z0-9]{2}_[a-f0-9]{12}_[a-f0-9]{12}$/i;
const CRAWLERS = ["GPTBot", "ClaudeBot", "Bytespider", "Googlebot", "bingbot", "Amazonbot"];

export function clientIp(req: Request) {
  // Do not trust caller-provided forwarding headers. Only opt in behind a
  // private ingress that strips and sets this dedicated header on every
  // request. The attribution source travels with the address so analytics
  // can distinguish a trusted observation from an unattributed one.
  if (trustedProxyEnabled()) {
    const address = req.headers.get("x-mobilecloud-client-ip")?.trim() ?? "";
    if (isIP(address)) return { address, source: "trusted-proxy" as const };
  }
  return { address: "unknown", source: null };
}

export function trustedProxyEnabled(): boolean {
  return process.env.MOBILECLOUD_TRUST_PROXY === "1";
}

export function observedJa4(req: Request) {
  // A TLS fingerprint can only be observed by the TLS termination layer. The
  // header is accepted exclusively when a trusted ingress is configured and
  // is expected to have set it; a client-supplied value must never satisfy a
  // JA4 rule or appear in analytics.
  if (!trustedProxyEnabled()) return null;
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

/** The observable fields used to evaluate a rule, independent of a live Request. */
export type RuleContext = {
  path: string;
  ip: string;
  ja4: string | null;
  userAgent: string;
  host: string;
  method: string;
  header: (name: string) => string;
};

function requestContext(req: Request, path: string): RuleContext {
  return {
    path: `/${path}`,
    ip: clientIp(req).address,
    ja4: observedJa4(req),
    userAgent: req.headers.get("user-agent") ?? "",
    host: req.headers.get("host") ?? "",
    method: req.method.toUpperCase(),
    header: (name: string) => req.headers.get(name) ?? "",
  };
}

function matches(rule: Rule, ctx: RuleContext) {
  let subject = "";
  if (rule.match_key === "path") subject = ctx.path;
  else if (rule.match_key === "ip") subject = ctx.ip;
  else if (rule.match_key === "header") subject = ctx.header(rule.header_name ?? "");
  else if (rule.match_key === "ja4") subject = ctx.ja4 ?? "";
  else if (rule.match_key === "user_agent") subject = ctx.userAgent;
  else if (rule.match_key === "host") subject = ctx.host;
  else if (rule.match_key === "method") subject = ctx.method;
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

/**
 * Proof-of-work challenge for the `challenge` action.
 *
 * The control plane issues a nonce and a leading-zero-bits difficulty. The
 * client solves it by finding a hex solution such that
 * `sha256(nonce + solution)` starts with `difficulty` zero bits. The solution
 * is stateless: it is checked per request against the nonce the client echoes
 * back, so the server stores no challenge state. A failed or absent solution
 * keeps the request challenged (401) rather than allowing it.
 */
const POW_DIFFICULTY = Number(process.env.MOBILECLOUD_FW_POW_DIFFICULTY ?? 12);
const POW_SECRET = process.env.MOBILECLOUD_POW_SECRET?.trim() || randomBytes(32).toString("hex");
const POW_WINDOW_MS = 60_000;

function signPowNonce(owner: string, ruleId: string, ip: string, bucket: number): string {
  const mac = createHmac("sha256", POW_SECRET)
    .update(`${owner}:${ruleId}:${ip}:${bucket}`)
    .digest("hex")
    .slice(0, 24);
  return `${bucket}.${mac}`;
}

function verifyPow(
  nonce: string,
  solution: string,
  owner: string,
  ruleId: string,
  ip: string,
  difficulty = POW_DIFFICULTY,
): boolean {
  if (!nonce || !solution || difficulty < 0) return false;
  const dot = nonce.indexOf(".");
  if (dot <= 0) return false;
  const bucketStr = nonce.slice(0, dot);
  const tag = nonce.slice(dot + 1);
  if (!/^\d+$/.test(bucketStr) || !/^[a-f0-9]{24}$/i.test(tag)) return false;
  const bucket = Number(bucketStr);
  const nowBucket = Math.floor(Date.now() / POW_WINDOW_MS);
  // Accept current or immediately preceding 60s bucket only.
  if (bucket !== nowBucket && bucket !== nowBucket - 1) return false;
  const expected = signPowNonce(owner, ruleId, ip, bucket);
  if (nonce !== expected) return false;

  const digest = createHash("sha256").update(`${nonce}${solution}`).digest();
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) { bits += 8; continue; }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits >= difficulty;
}

export function inspectRequest(
  db: DatabaseSync,
  owner: string,
  req: Request,
  path: string,
  requestId = newId(),
): { status: number; error: string; body?: unknown } | null {
  if (EXEMPT.has(path) || path.startsWith("firewall") || path.startsWith("auth/")) return null;
  const ctx = requestContext(req, path);
  const powNonce = req.headers.get("x-mc-challenge-nonce")?.trim() ?? "";
  const powSolution = req.headers.get("x-mc-challenge-solution")?.trim() ?? "";
  const rules = db.prepare(
    "SELECT id, name, action, match_key, match_op, match_value, header_name, limit_count, window_sec, enabled, priority FROM firewall_rules WHERE owner_id = ? AND enabled = 1 ORDER BY priority ASC, created_at ASC",
  ).all(owner) as Rule[];
  for (const rule of rules) {
    if (!matches(rule, ctx)) continue;
    if (
      rule.action === "challenge" &&
      powNonce !== "" &&
      verifyPow(powNonce, powSolution, owner, rule.id, ctx.ip)
    ) {
      continue;
    }
    const ip = ctx.ip;
    const userAgent = ctx.userAgent.slice(0, 180) || null;
    const host = ctx.host || null;
    const ja4 = ctx.ja4;
    const method = ctx.method.slice(0, 16);
    if (rule.action === "rate_limit") {
      const windowMs = Math.max(1, rule.window_sec ?? 60) * 1000;
      const count = db.prepare(
        "SELECT COUNT(*) AS n FROM firewall_events WHERE owner_id = ? AND rule_id = ? AND ip = ? AND at >= ?",
      ).get(owner, rule.id, ip, Date.now() - windowMs) as { n: number };
      const throttled = count.n + 1 > (rule.limit_count ?? 60);
      db.prepare(
        "INSERT INTO firewall_events (id, owner_id, rule_id, action, path, ip, at, user_agent, host, ja4, method, request_id, enforced) VALUES (?, ?, ?, 'rate_limit', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(newId(), owner, rule.id, ctx.path, ip, Date.now(), userAgent, host, ja4, method, requestId, throttled ? 1 : 0);
      if (throttled) {
        return { status: 429, error: `Rate limit "${rule.name}" exceeded` };
      }
      continue;
    }
    db.prepare(
      "INSERT INTO firewall_events (id, owner_id, rule_id, action, path, ip, at, user_agent, host, ja4, method, request_id, enforced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
    ).run(newId(), owner, rule.id, rule.action, ctx.path, ip, Date.now(), userAgent, host, ja4, method, requestId);
    if (rule.action === "deny") return { status: 403, error: `Blocked by firewall rule "${rule.name}"` };
    if (rule.action === "challenge") {
      const nonce = signPowNonce(owner, rule.id, ip, Math.floor(Date.now() / POW_WINDOW_MS));
      return {
        status: 401,
        error: `Firewall challenge required by "${rule.name}"`,
        body: {
          challenge: {
            type: "proof_of_work",
            ruleId: rule.id,
            ruleName: rule.name,
            nonce,
            difficulty: POW_DIFFICULTY,
            algorithm: "sha256",
            hint: "Set x-mc-challenge-nonce and x-mc-challenge-solution (hex) so sha256(nonce+solution) has the required leading zero bits, then retry the same request.",
            stepUp: "A passkey step-up token is also accepted on financial actions; this control-plane challenge is proof-of-work only.",
          },
        },
      };
    }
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

/**
 * Replays a rule against recently stored firewall events without enforcing it.
 *
 * This is the "shadow mode" / dry-run: the rule's match logic is evaluated
 * against the last N observed events, and we report how many would have
 * matched and a sample of them. No new events are written and no response is
 * altered, so a rule can be safely validated before it is enabled.
 */
export function dryRunRule(db: DatabaseSync, owner: string, ruleId: string, limit = 1000) {
  const rule = db.prepare(
    "SELECT id, name, action, match_key, match_op, match_value, header_name, limit_count, window_sec, enabled, priority FROM firewall_rules WHERE owner_id = ? AND id = ?",
  ).get(owner, ruleId) as Rule | undefined;
  if (!rule) return null;
  const rows = db.prepare(
    "SELECT id, path, ip, user_agent AS userAgent, host, ja4, method, at FROM firewall_events WHERE owner_id = ? ORDER BY at DESC LIMIT ?",
  ).all(owner, limit) as { id: string; path: string; ip: string; userAgent: string | null; host: string | null; ja4: string | null; method: string | null; at: number }[];
  const matchedRows: { eventId: string; path: string; ip: string; method: string | null; at: number }[] = [];
  for (const row of rows) {
    const ctx: RuleContext = {
      path: row.path,
      ip: row.ip,
      ja4: row.ja4,
      userAgent: row.userAgent ?? "",
      host: row.host ?? "",
      method: row.method ?? "",
      header: () => "",
    };
    if (matches(rule, ctx)) {
      matchedRows.push({ eventId: row.id, path: row.path, ip: row.ip, method: row.method, at: row.at });
      if (matchedRows.length >= 20) break;
    }
  }
  return {
    ruleId: rule.id,
    ruleName: rule.name,
    action: rule.action,
    enabled: rule.enabled === 1,
    sampled: rows.length,
    matched: matchedRows.length,
    matchRate: rows.length > 0 ? matchedRows.length / rows.length : 0,
    wouldBlock: rule.action === "deny" || rule.action === "rate_limit" || rule.action === "challenge",
    sample: matchedRows,
    note: "Matches are computed against stored firewall_events only. Headers other than User-Agent/Host cannot be replayed, so header-based rules report a lower bound.",
  };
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
  return {
    requests: 0,
    // The firewall dimension counts actual rule matches recorded as events;
    // it is never derived from HTTP statuses.
    allowed: 0, denied: 0, logged: 0, rateLimited: 0, challenged: 0,
  };
}

/**
 * The traffic summary behind the analytics dashboard.
 *
 * Two dimensions that must never be conflated:
 *
 *   1. `requests` — authenticated control-plane API calls this process
 *      observed and persisted (path, status, duration). This is NOT traffic
 *      "protected by the firewall"; it is this server's own API surface.
 *   2. the firewall dimension — actual rule matches from `firewall_events`,
 *      each recorded by `inspectRequest` when a rule matched, with `enforced`
 *      telling whether the response was actually altered (deny, challenge,
 *      over-limit 429). An HTTP 200 is never counted as an allow.
 *
 * Every count comes from stored rows; nothing is interpolated, and empty
 * buckets are genuinely zero observations.
 */
export function trafficSummary(db: DatabaseSync, owner: string, window: TrafficWindow = "24h") {
  const now = Date.now();
  const since = now - WINDOWS[window];
  const size = bucketSize(window);
  const bucketRows = db.prepare(`
    SELECT CAST(at / ? AS INTEGER) * ? AS start,
           COUNT(*) AS requests
    FROM requests
    WHERE owner_id = ? AND at >= ?
    GROUP BY start
  `).all(size, size, owner, since) as { start: number; requests: number }[];
  const buckets = new Map<number, ReturnType<typeof emptyBucket>>();
  const first = Math.floor(since / size) * size;
  for (let start = first; start <= now; start += size) buckets.set(start, emptyBucket());
  let requests = 0;
  for (const row of bucketRows) {
    const bucket = buckets.get(row.start) ?? emptyBucket();
    bucket.requests = Number(row.requests);
    buckets.set(row.start, bucket);
    requests += bucket.requests;
  }

  // The firewall dimension: real rule matches, split by action, with the
  // enforced flag separating "the rule altered the response" from "the rule
  // matched and the request continued".
  const eventRows = db.prepare(`
    SELECT action, SUM(CASE WHEN enforced = 1 THEN 1 ELSE 0 END) AS enforcedCount,
           COUNT(*) AS count, CAST(at / ? AS INTEGER) * ? AS start
    FROM firewall_events
    WHERE owner_id = ? AND at >= ?
    GROUP BY action, start
  `).all(size, size, owner, since) as { action: string; enforcedCount: number; count: number; start: number }[];
  const firewall = { evaluated: 0, allowed: 0, denied: 0, logged: 0, rateLimited: 0, challenged: 0 };
  for (const event of eventRows) {
    const bucket = buckets.get(event.start) ?? emptyBucket();
    buckets.set(event.start, bucket);
    const enforced = Number(event.enforcedCount ?? 0);
    const matched = Number(event.count);
    firewall.evaluated += matched;
    if (event.action === "allow") { firewall.allowed += enforced; bucket.allowed += enforced; }
    else if (event.action === "deny") { firewall.denied += enforced; bucket.denied += enforced; }
    else if (event.action === "log") { firewall.logged += matched; bucket.logged += matched; }
    else if (event.action === "rate_limit") { firewall.rateLimited += enforced; bucket.rateLimited += enforced; }
    else if (event.action === "challenge") { firewall.challenged += enforced; bucket.challenged += enforced; }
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
    return geo
      ? { ...row, country: geo.country, asn: geo.asn?.number ?? null, asnName: geo.asn?.name ?? null }
      : { ...row, country: null, asn: null, asnName: null };
  });
  // ASN ranking is derived from the top IPs (the only IPs we resolve offline),
  // so it is an approximation over the most active networks, not every request.
  const asnAgg = new Map<string, { asn: number | null; name: string | null; count: number }>();
  for (const row of topIps) {
    const key = row.asn === null ? "unknown" : String(row.asn);
    const existing = asnAgg.get(key) ?? { asn: row.asn, name: row.asnName, count: 0 };
    existing.count += row.count;
    asnAgg.set(key, existing);
  }
  const topAsns = [...asnAgg.values()]
    .filter((row) => row.asn !== null)
    .sort((a, b) => b.count - a.count || (a.asn ?? 0) - (b.asn ?? 0))
    .map((row) => ({ asn: row.asn, name: row.name, count: row.count }));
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
  const attributedRows = db.prepare(
    "SELECT COUNT(*) AS count FROM requests WHERE owner_id = ? AND at >= ? AND ip_source = 'trusted-proxy'",
  ).get(owner, since) as { count: number };
  return {
    window,
    // Scope metadata: every displayed number has a definition and an
    // observation window the UI can show next to it.
    scope: {
      requestsScope: "Authenticated requests this control-plane process served and stored. This is not internet or upstream edge traffic, and it is not traffic protected by the firewall.",
      firewallScope: "Firewall rule matches on authenticated requests, recorded by this process. Requests that matched no rule, and exempt paths (auth, firewall, overview, metrics, analytics, events, vitals, host, search), produced no decision.",
      windowStart: since,
      windowEnd: now,
      generatedAt: now,
      clientIpAttribution: trustedProxyEnabled()
        ? `Trusted proxy mode: client IPs come from x-mobilecloud-client-ip set by the private ingress. ${attributedRows.count} of ${requests} stored requests carried one.`
        : "Trusted proxy mode is off: forwarded headers are ignored and client IPs are recorded as unattributed. Set MOBILECLOUD_TRUST_PROXY=1 behind a private ingress that owns this header.",
      ja4Source: trustedProxyEnabled()
        ? "JA4 digests come from x-ja4-fingerprint set by the trusted ingress."
        : "Trusted proxy mode is off: JA4 headers are ignored, so no JA4 observation can exist.",
      asnSource: "Country and ASN come from the local geoip.csv table (columns: CIDR, country, lat, lon, optional ASN number and name). An ASN appears only when that table covers the observed IP.",
      rateLimitDefinition: "Rate limited counts matches of rate-limit rules that actually returned 429 (enforced), not matches that stayed under the limit.",
      unrecordedScope: "Requests that failed authentication are not recorded, because no account exists to store them under.",
    },
    requests,
    firewall,
    buckets: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([start, bucket]) => ({ start, ...bucket })),
    topPaths: rank("path"),
    topAgents: rank("user_agent"),
    topJa4: rank("ja4"),
    topIps,
    topAsns,
    distributionTotals,
    crawlerTokens,
    notes: [
      "All traffic is authenticated control-plane API requests stored by this process. It is not internet-wide or upstream edge traffic.",
      "Firewall decisions come only from firewall_events: a rule matched and was recorded. A stored HTTP 200 is never counted as an allow.",
      "Allowed / Denied / Challenged / Rate limited count enforced decisions (the response was actually altered). Logged counts log-rule matches. Challenged counts proof-of-work challenges issued.",
      "Exempt paths (auth, firewall, overview, metrics, analytics, events, vitals, host, search) are never firewall-evaluated, so they cannot appear in the firewall dimension.",
      "Challenge returns 401 with a proof-of-work nonce (sha256, leading zero bits); a solved challenge is accepted on the next request and produces no event.",
      "JA4 rows appear only in trusted-proxy mode, from the ingress-set x-ja4-fingerprint header. Client-supplied fingerprints are ignored.",
      "A country and ASN appear on an IP only when the local geoip.csv contains that network. ASN is optional (columns 5 and 6 of geoip.csv).",
      "Top ASNs are aggregated from the top resolved IPs only, so they are an approximation over the most active networks, not every request.",
      "Crawler rows are names found inside User-Agent. This process does not score bots.",
      "Requests that failed authentication are not recorded, because no account exists to store them under.",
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
