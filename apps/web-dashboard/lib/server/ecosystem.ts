import type { DatabaseSync } from "node:sqlite";
import { isIP } from "node:net";
import { newId } from "./db.ts";
import { safeRequest, SsrfError } from "./ssrf.ts";

const POLICIES = ["geolocation", "latency", "weighted", "failover"] as const;
const TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "NS"] as const;
const CONTINENTS = ["AF", "AN", "AS", "EU", "NA", "OC", "SA"];

export type RouteCandidate = {
  id: string;
  country: string | null;
  value: string;
  weight: number;
  priority: number;
  latencyMs: number | null;
  healthy: boolean | null;
};

export type RouteDecision = { value: string | null; reason: string };

/**
 * Picks one stored address. A missing measurement never becomes a zero, a
 * price, or a guessed city. Cost-based routing is refused because this
 * process has no transit bill.
 */
/** A stored probe older than this is not a latency measurement. */
export const PROBE_FRESH_MS = 5 * 60 * 1000;

export function freshLatency(checkedAt: number | null, latencyMs: number | null, now = Date.now()): number | null {
  if (checkedAt == null || latencyMs == null) return null;
  if (now - checkedAt > PROBE_FRESH_MS) return null;
  return latencyMs;
}

export function chooseEndpoint(policy: string, country: string | null, records: RouteCandidate[]): RouteDecision {
  const usable = records.filter((record) => record.healthy !== false);
  if (policy === "cost") {
    return { value: null, reason: "No transit bill is measured, so a cheaper region cannot be chosen." };
  }
  if (policy === "latency") {
    const probed = usable.filter((record) => record.latencyMs !== null);
    if (!probed.length) return { value: null, reason: "Latency routing needs a completed health probe. None is stored." };
    const best = [...probed].sort((a, b) => (a.latencyMs! - b.latencyMs!) || a.id.localeCompare(b.id))[0];
    return { value: best.value, reason: `Lowest stored probe: ${best.latencyMs} ms.` };
  }
  if (policy === "failover") {
    if (!usable.length) return { value: null, reason: "Every candidate is marked unhealthy." };
    const best = [...usable].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))[0];
    return { value: best.value, reason: `Failover uses stored priority ${best.priority}.` };
  }
  if (policy === "weighted") {
    if (!usable.length) return { value: null, reason: "No healthy candidate is stored." };
    const best = [...usable].sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))[0];
    return { value: best.value, reason: `Highest stored weight ${best.weight}.` };
  }
  const wanted = country?.toUpperCase() ?? "";
  const scoped = wanted ? usable.filter((record) => record.country?.toUpperCase() === wanted) : [];
  const pool = scoped.length ? scoped : usable.filter((record) => !record.country);
  if (!pool.length) return { value: null, reason: wanted ? `No record for ${wanted} and no default record.` : "No default record is stored." };
  const best = [...pool].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))[0];
  return { value: best.value, reason: scoped.length ? `Matched country ${wanted}.` : "No country match, so the default record is used." };
}

export function ecosystemSnapshot(db: DatabaseSync, owner: string) {
  return {
    authority: "Records stay in this database until you publish a zone to its connected provider. This process is not an authoritative nameserver; published zones are served by the provider's own DNS.",
    zones: db.prepare("SELECT id, name, ttl, policy, created_at AS createdAt FROM dns_zones WHERE owner_id = ? ORDER BY name").all(owner),
    records: db.prepare(
      "SELECT id, zone_id AS zoneId, type, name, value, ttl, country, weight, priority FROM dns_records WHERE owner_id = ? ORDER BY name",
    ).all(owner),
    checks: db.prepare(
      "SELECT id, name, url, last_status AS lastStatus, last_latency_ms AS lastLatencyMs, last_error AS lastError, checked_at AS checkedAt FROM health_checks WHERE owner_id = ? ORDER BY created_at DESC",
    ).all(owner),
    pops: db.prepare(
      `SELECT id, region_id AS regionId, name, country, continent, address, health_url AS healthUrl,
              sovereignty, cost_note AS costNote, healthy, latency_ms AS latencyMs, checked_at AS checkedAt
       FROM pops WHERE owner_id = ? ORDER BY region_id`,
    ).all(owner).map((row) => {
      const item = row as { healthy: number | null };
      return { ...item, healthy: item.healthy === null ? null : item.healthy === 1 };
    }),
    cache: db.prepare("SELECT id, path, ttl_seconds AS ttlSeconds FROM cache_rules WHERE owner_id = ? ORDER BY path").all(owner),
    fleet: fleetState(db, owner),
    ledger: ledgerState(db, owner),
    compliance: db.prepare(
      "SELECT id, region, regulation, note, created_at AS createdAt FROM compliance_rules WHERE owner_id = ? ORDER BY created_at DESC",
    ).all(owner),
    unavailable: [
      { name: "Authoritative nameserver", detail: "Port 53 is not served here. Publishing goes through connected providers' DNS; see the DNS control plane." },
      { name: "BGP and ASN", detail: "This process has no routing session and no autonomous system." },
      { name: "Global CDN", detail: "Cache rules are saved. No edge cache is connected." },
      { name: "Phone mesh", detail: "A policy can be saved. No phone is serving traffic from here." },
      { name: "Stablecoin rail", detail: "Ledger rows are notes you enter. Nothing is sent or settled." },
      { name: "Edge AI", detail: "No model runtime or phone NPU is attached." },
    ],
  };
}

export function fleetState(db: DatabaseSync, owner: string) {
  const policy = db.prepare(
    "SELECT opted_in AS optedIn, cpu_limit AS cpuLimit, bandwidth_mb AS bandwidthMb FROM fleet_policies WHERE owner_id = ?",
  ).get(owner) as { optedIn: number; cpuLimit: number | null; bandwidthMb: number | null } | undefined;
  const devices = db.prepare(
    "SELECT id, name, platform, last_active AS lastActive FROM connected_devices WHERE owner_id = ? AND revoked = 0 ORDER BY paired_at DESC",
  ).all(owner);
  return {
    optedIn: policy?.optedIn === 1,
    cpuLimit: policy?.cpuLimit ?? null,
    bandwidthMb: policy?.bandwidthMb ?? null,
    devices,
    earnings: null as null,
    earningsDetail: "No contribution is metered, so there is no earnings figure.",
  };
}

export function ledgerState(db: DatabaseSync, owner: string) {
  const entries = db.prepare(
    "SELECT id, direction, amount, currency, memo, at FROM ledger_entries WHERE owner_id = ? ORDER BY at DESC LIMIT 100",
  ).all(owner) as { id: string; direction: string; amount: string; currency: string; memo: string; at: number }[];
  const totals = new Map<string, bigint>();
  for (const entry of entries) {
    const signed = (entry.direction === "out" ? BigInt(-1) : BigInt(1)) * toUnits(entry.amount);
    totals.set(entry.currency, (totals.get(entry.currency) ?? BigInt(0)) + signed);
  }
  return {
    entries,
    totals: [...totals.entries()].map(([currency, units]) => ({ currency, amount: fromUnits(units) })),
    settled: false,
    detail: "These totals add only the rows stored here. No wallet, chain, or payout exists.",
  };
}

export async function ecosystemRoute(
  db: DatabaseSync,
  owner: string,
  method: string,
  parts: string[],
  req: Request,
): Promise<{ body: unknown; status: number } | null> {
  if (parts[0] === "ecosystem" && method === "GET") return { body: ecosystemSnapshot(db, owner), status: 200 };
  if (parts[0] === "dns" && parts[1] === "resolve" && method === "GET") {
    const url = new URL(req.url);
    const zone = db.prepare("SELECT id, policy FROM dns_zones WHERE owner_id = ? AND name = ?").get(owner, url.searchParams.get("zone") ?? "") as { id: string; policy: string } | undefined;
    if (!zone) return { body: { error: "Zone not found" }, status: 404 };
    const records = db.prepare(
      "SELECT id, country, value, weight, priority FROM dns_records WHERE owner_id = ? AND zone_id = ? AND type = 'A'",
    ).all(owner, zone.id) as { id: string; country: string | null; value: string; weight: number; priority: number }[];
    const pops = db.prepare("SELECT address, healthy, latency_ms AS latencyMs, checked_at AS checkedAt FROM pops WHERE owner_id = ?").all(owner) as { address: string; healthy: number | null; latencyMs: number | null; checkedAt: number | null }[];
    const now = Date.now();
    const decision = chooseEndpoint(zone.policy, url.searchParams.get("country"), records.map((record) => {
      const pop = pops.find((item) => item.address === record.value);
      const fresh = freshLatency(pop?.checkedAt ?? null, pop?.latencyMs ?? null, now);
      return {
        ...record,
        latencyMs: fresh,
        healthy: pop ? (pop.healthy === null ? null : pop.healthy === 1) : null,
      };
    }));
    return { body: { policy: zone.policy, ...decision }, status: 200 };
  }
  if (method === "POST" && parts[0] === "dns" && parts[1] === "zones") {
    const input = await read(req);
    const name = host(input.name);
    const policy = String(input.policy ?? "geolocation");
    const ttl = num(input.ttl, 300);
    if (!POLICIES.includes(policy as typeof POLICIES[number])) return { body: { error: "Unknown routing policy" }, status: 400 };
    if (ttl < 30 || ttl > 86400) return { body: { error: "TTL must be between 30 and 86400 seconds" }, status: 400 };
    db.prepare("INSERT INTO dns_zones (id, owner_id, name, ttl, policy, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(newId(), owner, name, ttl, policy, Date.now());
    return { body: { ok: true, published: false }, status: 201 };
  }
  if (method === "DELETE" && parts[0] === "dns" && parts[1] === "zones" && parts[2]) {
    db.prepare("DELETE FROM dns_records WHERE owner_id = ? AND zone_id = ?").run(owner, parts[2]);
    const result = db.prepare("DELETE FROM dns_zones WHERE owner_id = ? AND id = ?").run(owner, parts[2]);
    if (Number(result.changes) === 0) return { body: { error: "Zone not found" }, status: 404 };
    return { body: { ok: true }, status: 200 };
  }
  if (method === "POST" && parts[0] === "dns" && parts[1] === "records") {
    const input = await read(req);
    const zone = db.prepare("SELECT id FROM dns_zones WHERE owner_id = ? AND id = ?").get(owner, String(input.zoneId ?? ""));
    if (!zone) return { body: { error: "Zone not found" }, status: 404 };
    const type = String(input.type ?? "").toUpperCase();
    if (!TYPES.includes(type as typeof TYPES[number])) return { body: { error: "Unsupported record type" }, status: 400 };
    const name = label(input.name);
    const value = recordValue(type, input.value);
    const country = input.country ? countryCode(input.country) : null;
    const ttl = num(input.ttl, 300);
    const weight = num(input.weight, 1);
    const priority = num(input.priority, 100);
    db.prepare(
      "INSERT INTO dns_records (id, owner_id, zone_id, type, name, value, ttl, country, weight, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(newId(), owner, String(input.zoneId), type, name, value, ttl, country, weight, priority, Date.now());
    return { body: { ok: true, published: false }, status: 201 };
  }
  if (method === "DELETE" && parts[0] === "dns" && parts[1] === "records" && parts[2]) {
    const result = db.prepare("DELETE FROM dns_records WHERE owner_id = ? AND id = ?").run(owner, parts[2]);
    if (Number(result.changes) === 0) return { body: { error: "Record not found" }, status: 404 };
    return { body: { ok: true }, status: 200 };
  }
  if (method === "POST" && parts[0] === "health" && !parts[1]) {
    const input = await read(req);
    const name = text(input.name, "Name", 60);
    const url = httpUrl(input.url);
    db.prepare("INSERT INTO health_checks (id, owner_id, name, url, created_at) VALUES (?, ?, ?, ?, ?)").run(newId(), owner, name, url, Date.now());
    return { body: { ok: true }, status: 201 };
  }
  if (method === "POST" && parts[0] === "health" && parts[1] && parts[2] === "probe") {
    const row = db.prepare("SELECT id, url FROM health_checks WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as { id: string; url: string } | undefined;
    if (!row) return { body: { error: "Health check not found" }, status: 404 };
    const probe = await probeUrl(row.url);
    db.prepare("UPDATE health_checks SET last_status = ?, last_latency_ms = ?, last_error = ?, checked_at = ? WHERE id = ?").run(
      probe.status, probe.latencyMs, probe.error, Date.now(), row.id,
    );
    return { body: probe, status: 200 };
  }
  if (method === "DELETE" && parts[0] === "health" && parts[1]) {
    const result = db.prepare("DELETE FROM health_checks WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
    if (Number(result.changes) === 0) return { body: { error: "Health check not found" }, status: 404 };
    return { body: { ok: true }, status: 200 };
  }
  if (method === "POST" && parts[0] === "pops" && !parts[1]) {
    const input = await read(req);
    const country = countryCode(input.country);
    const continent = String(input.continent ?? "").toUpperCase();
    if (!CONTINENTS.includes(continent)) return { body: { error: "Continent must be AF, AN, AS, EU, NA, OC, or SA" }, status: 400 };
    const address = String(input.address ?? "").trim();
    if (isIP(address) === 0) return { body: { error: "Address must be an IP you operate" }, status: 400 };
    db.prepare(
      `INSERT INTO pops (id, owner_id, region_id, name, country, continent, address, health_url, sovereignty, cost_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(), owner, slug(input.regionId), text(input.name, "Name", 60), country, continent, address,
      input.healthUrl ? httpUrl(input.healthUrl) : null,
      input.sovereignty ? text(input.sovereignty, "Sovereignty", 80) : null,
      input.costNote ? text(input.costNote, "Cost note", 120) : null,
      Date.now(),
    );
    return { body: { ok: true, probed: false }, status: 201 };
  }
  if (method === "POST" && parts[0] === "pops" && parts[1] && parts[2] === "probe") {
    const row = db.prepare("SELECT id, health_url FROM pops WHERE owner_id = ? AND id = ?").get(owner, parts[1]) as { id: string; health_url: string | null } | undefined;
    if (!row) return { body: { error: "Region not found" }, status: 404 };
    if (!row.health_url) return { body: { error: "This region has no health URL, so it cannot be probed." }, status: 400 };
    const probe = await probeUrl(row.health_url);
    const healthy = probe.error ? 0 : probe.status >= 200 && probe.status < 400 ? 1 : 0;
    db.prepare("UPDATE pops SET healthy = ?, latency_ms = ?, checked_at = ? WHERE id = ?").run(healthy, probe.latencyMs, Date.now(), row.id);
    return { body: { ...probe, healthy: healthy === 1 }, status: 200 };
  }
  if (method === "DELETE" && parts[0] === "pops" && parts[1]) {
    const result = db.prepare("DELETE FROM pops WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
    if (Number(result.changes) === 0) return { body: { error: "Region not found" }, status: 404 };
    return { body: { ok: true }, status: 200 };
  }
  if (method === "POST" && parts[0] === "cache") {
    const input = await read(req);
    const path = String(input.path ?? "");
    if (!path.startsWith("/") || path.includes("..")) return { body: { error: "Path must start with /" }, status: 400 };
    const ttl = num(input.ttlSeconds, 60);
    if (ttl < 0 || ttl > 31536000) return { body: { error: "TTL is out of range" }, status: 400 };
    db.prepare("INSERT INTO cache_rules (id, owner_id, path, ttl_seconds, created_at) VALUES (?, ?, ?, ?, ?)").run(newId(), owner, path.slice(0, 200), ttl, Date.now());
    return { body: { ok: true, cached: false }, status: 201 };
  }
  if (method === "DELETE" && parts[0] === "cache" && parts[1]) {
    const result = db.prepare("DELETE FROM cache_rules WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
    if (Number(result.changes) === 0) return { body: { error: "Cache rule not found" }, status: 404 };
    return { body: { ok: true }, status: 200 };
  }
  if (method === "POST" && parts[0] === "fleet") {
    const input = await read(req);
    const cpu = input.cpuLimit === "" || input.cpuLimit == null ? null : num(input.cpuLimit, 0);
    const bandwidth = input.bandwidthMb === "" || input.bandwidthMb == null ? null : num(input.bandwidthMb, 0);
    db.prepare(
      `INSERT INTO fleet_policies (owner_id, opted_in, cpu_limit, bandwidth_mb, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET opted_in = excluded.opted_in, cpu_limit = excluded.cpu_limit, bandwidth_mb = excluded.bandwidth_mb, updated_at = excluded.updated_at`,
    ).run(owner, input.optedIn ? 1 : 0, cpu, bandwidth, Date.now());
    return { body: { ok: true, enrolledPhones: 0 }, status: 200 };
  }
  if (method === "POST" && parts[0] === "ledger") {
    const input = await read(req);
    const direction = input.direction === "out" ? "out" : input.direction === "in" ? "in" : "";
    if (!direction) return { body: { error: "Direction must be in or out" }, status: 400 };
    const amount = amountOf(input.amount);
    const currency = String(input.currency ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{2,8}$/.test(currency)) return { body: { error: "Currency must be 2 to 8 letters or digits" }, status: 400 };
    db.prepare(
      "INSERT INTO ledger_entries (id, owner_id, direction, amount, currency, memo, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(newId(), owner, direction, amount, currency, text(input.memo, "Memo", 160), Date.now());
    return { body: { ok: true, settled: false }, status: 201 };
  }
  if (method === "DELETE" && parts[0] === "ledger" && parts[1]) {
    const result = db.prepare("DELETE FROM ledger_entries WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
    if (Number(result.changes) === 0) return { body: { error: "Entry not found" }, status: 404 };
    return { body: { ok: true }, status: 200 };
  }
  if (method === "POST" && parts[0] === "compliance") {
    const input = await read(req);
    db.prepare(
      "INSERT INTO compliance_rules (id, owner_id, region, regulation, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(newId(), owner, text(input.region, "Region", 40), text(input.regulation, "Regulation", 80), text(input.note, "Note", 240), Date.now());
    return { body: { ok: true, certified: false }, status: 201 };
  }
  if (method === "DELETE" && parts[0] === "compliance" && parts[1]) {
    const result = db.prepare("DELETE FROM compliance_rules WHERE owner_id = ? AND id = ?").run(owner, parts[1]);
    if (Number(result.changes) === 0) return { body: { error: "Rule not found" }, status: 404 };
    return { body: { ok: true }, status: 200 };
  }
  return null;
}

async function probeUrl(url: string) {
  const started = Date.now();
  try {
    const response = await safeRequest(url, { method: "GET" }, { timeoutMs: 5000, maxBytes: 1024 });
    return { status: response.status, latencyMs: Date.now() - started, error: null as string | null };
  } catch (error) {
    const message = error instanceof SsrfError || error instanceof Error ? error.message : "Probe failed";
    return { status: 0, latencyMs: Date.now() - started, error: message };
  }
}

const SCALE = BigInt("100000000");

function toUnits(amount: string): bigint {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole) * SCALE + BigInt((fraction + "00000000").slice(0, 8));
}

function fromUnits(units: bigint): string {
  const negative = units < BigInt(0);
  const abs = negative ? -units : units;
  const whole = abs / SCALE;
  const fraction = (abs % SCALE).toString().padStart(8, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

async function read(req: Request, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  if (Number(req.headers.get("content-length")) > maxBytes) {
    throw Object.assign(new Error("Request body is too large"), { status: 413 });
  }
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
        throw Object.assign(new Error("Request body is too large"), { status: 413 });
      }
      chunks.push(value);
    }
  }
  let value: unknown = null;
  try {
    value = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
  } catch {
    value = null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error("JSON body is required"), { status: 400 });
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max: number): string {
  const clean = String(value ?? "").trim();
  if (!clean || clean.length > max) throw Object.assign(new Error(`${label} is required`), { status: 400 });
  return clean;
}

function num(value: unknown, fallback: number): number {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw Object.assign(new Error("A whole number is required"), { status: 400 });
  return parsed;
}

function host(value: unknown): string {
  const name = String(value ?? "").trim().toLowerCase();
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(name)) {
    throw Object.assign(new Error("Enter a domain like example.com"), { status: 400 });
  }
  return name;
}

function label(value: unknown): string {
  const name = String(value ?? "").trim().toLowerCase();
  if (name !== "@" && !/^[a-z0-9_][a-z0-9_.:-]{0,62}$/.test(name)) throw Object.assign(new Error("Record name is invalid"), { status: 400 });
  return name;
}

function recordValue(type: string, value: unknown): string {
  const clean = String(value ?? "").trim();
  if (!clean || clean.length > 500) throw Object.assign(new Error("Record value is required"), { status: 400 });
  if (type === "A" && isIP(clean) !== 4) throw Object.assign(new Error("An A record needs an IPv4 address"), { status: 400 });
  if (type === "AAAA" && isIP(clean) !== 6) throw Object.assign(new Error("An AAAA record needs an IPv6 address"), { status: 400 });
  return clean;
}

function countryCode(value: unknown): string {
  const code = String(value ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw Object.assign(new Error("Country must be a two-letter code"), { status: 400 });
  return code;
}

function slug(value: unknown): string {
  const clean = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(clean)) throw Object.assign(new Error("Region id must be a short slug"), { status: 400 });
  return clean;
}

function httpUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(String(value ?? ""));
  } catch {
    throw Object.assign(new Error("Enter an http or https URL"), { status: 400 });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw Object.assign(new Error("Enter an http or https URL"), { status: 400 });
  return url.toString();
}

function amountOf(value: unknown): string {
  const amount = String(value ?? "").trim();
  if (!/^\d{1,12}(\.\d{1,8})?$/.test(amount) || Number(amount) <= 0) {
    throw Object.assign(new Error("Amount must be a positive number"), { status: 400 });
  }
  return amount;
}
