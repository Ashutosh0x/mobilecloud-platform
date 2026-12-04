import type { DatabaseSync } from "node:sqlite";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { newId } from "./db.ts";
import { publish } from "./events.ts";
import { openSecret, sealSecret } from "./github.ts";
import { safeRequest } from "./ssrf.ts";
import { defaultResolver, detectDnsProvider, extractApex, resolveDns, type DnsResolver } from "./dns.ts";
import {
  cnameConflicts,
  describeProvider,
  exactConflicts,
  getProvider,
  listProviders,
  registerProvider,
  validateNormalizedRecord,
  type DiscoveryEvidence,
  type NormalizedRecord,
  type ProviderDescriptor,
  type ProviderRecord,
  type ZoneClassification,
} from "./dns-providers.ts";
import { namecheapProvider } from "./namecheap.ts";
import { cloudflareProvider } from "./cloudflare.ts";
import { dnsChange } from "./dns-audit.ts";

/**
 * The DNS control plane engine.
 *
 * This file is deliberately provider-blind: it reasons about zones, records,
 * capabilities and evidence, and asks the registry for adapters that do the
 * network work. It never names a vendor, never speaks a vendor protocol, and
 * never treats "the API accepted our write" as "the world can resolve it" —
 * propagation has its own engine below.
 *
 * The three planes stay separate:
 *
 *   - control plane (this file): providers, zones, records, publishing
 *   - data plane: NOT this process; a published zone is served by the
 *     provider's nameservers, not by MobileCloud
 *   - application network: reverse proxy and TLS live elsewhere; this engine
 *     verifies and reports, it does not terminate traffic
 */

registerProvider(namecheapProvider);
registerProvider(cloudflareProvider);

export class HubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Record types the engine can store, validate and hand to any adapter. */
const ENGINE_TYPES = new Set(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "CAA", "SRV", "ALIAS"]);

// ---------------------------------------------------------------------------
// Provider connections (engine-owned storage, sealed credentials)
// ---------------------------------------------------------------------------

export type StoredConnection = {
  id: string;
  provider: string;
  label: string;
  sandbox: boolean;
  lastCheckedAt: number | null;
  lastError: string | null;
};

/** Opens the stored credential set of a connection, in memory only. */
function openCredentials(db: DatabaseSync, owner: string, connectionId: string): { connection: StoredConnection; credentials: Record<string, string> } | null {
  const row = db.prepare(
    `SELECT id, provider, label, credentials_sealed, sandbox, last_checked_at AS lastCheckedAt, last_error AS lastError
     FROM dns_provider_connections WHERE owner_id = ? AND id = ?`,
  ).get(owner, connectionId) as { id: string; provider: string; label: string; credentials_sealed: string; sandbox: number; lastCheckedAt: number | null; lastError: string | null } | undefined;
  if (!row) return null;
  const raw = openSecret(db, row.credentials_sealed);
  if (!raw) return null;
  try {
    return {
      connection: { id: row.id, provider: row.provider, label: row.label, sandbox: row.sandbox === 1, lastCheckedAt: row.lastCheckedAt, lastError: row.lastError },
      credentials: JSON.parse(raw) as Record<string, string>,
    };
  } catch {
    return null;
  }
}

export function saveConnection(
  db: DatabaseSync,
  owner: string,
  input: { provider: string; label: string; credentials: Record<string, string>; sandbox: boolean },
): string {
  const id = newId();
  db.prepare(
    `INSERT INTO dns_provider_connections (id, owner_id, provider, label, credentials_sealed, sandbox, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, owner, input.provider, input.label.slice(0, 80), sealSecret(db, JSON.stringify(input.credentials)), input.sandbox ? 1 : 0, Date.now());
  return id;
}

type ConnectionRow = { id: string; provider: string; label: string; sandbox: number; lastCheckedAt: number | null; lastError: string | null };

export function listConnections(db: DatabaseSync, owner: string): StoredConnection[] {
  return (db.prepare(
    `SELECT id, provider, label, sandbox, last_checked_at AS lastCheckedAt, last_error AS lastError
     FROM dns_provider_connections WHERE owner_id = ? ORDER BY created_at DESC`,
  ).all(owner) as unknown as ConnectionRow[]).map((row) => ({
    id: row.id,
    provider: row.provider,
    label: row.label,
    sandbox: row.sandbox === 1,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
  }));
}

export function markConnection(db: DatabaseSync, owner: string, id: string, error: string | null): void {
  db.prepare("UPDATE dns_provider_connections SET last_checked_at = ?, last_error = ? WHERE owner_id = ? AND id = ?")
    .run(Date.now(), error, owner, id);
}

export function deleteConnection(db: DatabaseSync, owner: string, id: string): boolean {
  const result = db.prepare("DELETE FROM dns_provider_connections WHERE owner_id = ? AND id = ?").run(owner, id);
  return Number(result.changes) > 0;
}

export async function connectProvider(
  db: DatabaseSync,
  owner: string,
  input: { provider: string; label: string; credentials: Record<string, string>; sandbox: boolean },
): Promise<{ id: string; validated: boolean; detail: string }> {
  const descriptor = getProvider(input.provider);
  if (!descriptor) throw new HubError(400, "Unknown provider.");
  for (const field of descriptor.authFields) {
    if (field.required && !(input.credentials[field.name] ?? "").trim()) {
      throw new HubError(400, `${field.label} is required.`);
    }
  }
  const id = saveConnection(db, owner, input);
  const check = await descriptor.validate(input.credentials, input.sandbox);
  markConnection(db, owner, id, check.ok ? null : check.detail);
  return { id, validated: check.ok, detail: check.detail };
}

export async function testConnection(db: DatabaseSync, owner: string, connectionId: string): Promise<{ ok: boolean; detail: string }> {
  const opened = openCredentials(db, owner, connectionId);
  if (!opened) throw new HubError(404, "Provider connection not found.");
  const descriptor = getProvider(opened.connection.provider);
  if (!descriptor) throw new HubError(400, "The provider behind this connection is not registered.");
  const check = await descriptor.validate(opened.credentials, opened.connection.sandbox);
  markConnection(db, owner, connectionId, check.ok ? null : check.detail);
  return check;
}

type LiveAdapters = {
  descriptor: ProviderDescriptor;
  registrar: import("./dns-providers.ts").RegistrarAdapter | null;
  dns: import("./dns-providers.ts").DnsZoneAdapter | null;
};

/** Opens a zone's linked connection and builds its live adapters. */
export async function adaptersFor(db: DatabaseSync, owner: string, zone: ZoneRow): Promise<LiveAdapters | null> {
  if (!zone.provider_connection_id) return null;
  const opened = openCredentials(db, owner, zone.provider_connection_id);
  if (!opened) return null;
  const descriptor = getProvider(opened.connection.provider);
  if (!descriptor) return null;
  const adapters = await descriptor.connect(opened.credentials, opened.connection.sandbox);
  if (!adapters) return null;
  return { descriptor, registrar: adapters.registrar ?? null, dns: adapters.dns ?? null };
}

// ---------------------------------------------------------------------------
// Zone and record plumbing
// ---------------------------------------------------------------------------

type ZoneRow = {
  id: string; owner_id: string; name: string; ttl: number; policy: string;
  provider_connection_id: string | null; dns_type: string; nameservers: string | null;
  last_sync_at: number | null; last_publish_at: number | null; created_at: number;
};

function getZone(db: DatabaseSync, owner: string, zoneId: string): ZoneRow | null {
  return (db.prepare(
    `SELECT id, owner_id, name, ttl, policy, provider_connection_id, dns_type, nameservers,
            last_sync_at, last_publish_at, created_at
     FROM dns_zones WHERE owner_id = ? AND id = ?`,
  ).get(owner, zoneId) as ZoneRow | undefined) ?? null;
}

type LocalRecord = {
  id: string; type: string; name: string; value: string; ttl: number; country: string | null;
  weight: number; priority: number; origin: string; publish_state: string;
  provider_host_id: string | null; published_at: number | null; last_error: string | null; created_at: number;
};

function localRecords(db: DatabaseSync, owner: string, zoneId: string): LocalRecord[] {
  return db.prepare(
    `SELECT id, type, name, value, ttl, country, weight, priority, origin, publish_state,
            provider_host_id, published_at, last_error, created_at
     FROM dns_records WHERE owner_id = ? AND zone_id = ? ORDER BY name, type`,
  ).all(owner, zoneId) as unknown as LocalRecord[];
}

/** The stored row as the engine's normalized record shape. */
function asNormalized(row: LocalRecord): NormalizedRecord {
  const base: NormalizedRecord = { name: row.name, type: row.type, value: row.value, ttl: row.ttl };
  if (row.type === "MX") return { ...base, priority: row.priority };
  if (row.type === "SRV") {
    // The SRV payload lives in the value as "priority weight port target";
    // the stored columns mirror it for adapters that take fields.
    const [priority, weight, port] = row.value.split(/\s+/).map(Number);
    return { ...base, priority: row.priority || priority, weight: row.weight || weight, port: port || undefined };
  }
  return base;
}

function ownerFromLabel(name: string, zoneName: string): string {
  const clean = name.trim().toLowerCase().replace(/\.$/, "");
  if (!clean || clean === "@" || clean === zoneName) return "@";
  if (clean.endsWith(`.${zoneName}`)) return clean.slice(0, -(zoneName.length + 1)) || "@";
  return clean;
}

function fullName(label: string, zoneName: string): string {
  return label === "@" ? zoneName : `${label}.${zoneName}`;
}

function recordKey(record: NormalizedRecord): string {
  const target = record.value.trim().toLowerCase().replace(/\.$/, "");
  const priority = record.type === "MX" || record.type === "SRV" ? `#${record.priority ?? 0}` : "";
  return `${record.name}|${record.type}|${target}${priority}`;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export async function discoverDomain(
  db: DatabaseSync,
  owner: string,
  domain: string,
  connectionId: string | null,
  resolver: DnsResolver = defaultResolver,
): Promise<ZoneClassification & { domain: string; registrar: Record<string, unknown> | null; connectionIdUsed: string | null }> {
  const apex = extractApex(domain);
  const evidence: DiscoveryEvidence[] = [];
  let classification: ZoneClassification = {
    dnsType: "unknown",
    confidence: "unknown",
    evidence,
    nameservers: [],
    hostedByProvider: null,
    unsupportedReason: null,
  };

  // Signal 1: the public NS records — independent of any registrar.
  const detection = await detectDnsProvider(apex, resolver);
  if (detection.nameservers.length) {
    evidence.push({ source: "public NS query", detail: `Authoritative nameservers: ${detection.nameservers.join(", ")}` });
  }
  if (detection.provider) {
    evidence.push({ source: "nameserver fingerprint", detail: `The nameserver pattern belongs to ${detection.provider.name}.` });
  }

  // Signal 2: the registrar's own delegation answer. An explicit connection
  // is tried first; otherwise every connection is tried, newest first, and
  // the first one that answers wins — a stale or invalid credential on one
  // account must not silence a working one.
  let registrarData: Record<string, unknown> | null = null;
  let connectionIdUsed: string | null = connectionId ?? null;
  const candidates = connectionId
    ? [connectionId]
    : (db.prepare("SELECT id FROM dns_provider_connections WHERE owner_id = ? ORDER BY created_at DESC")
      .all(owner) as { id: string }[]).map((row) => row.id);

  for (const candidate of candidates) {
    const opened = openCredentials(db, owner, candidate);
    const descriptor = opened ? getProvider(opened.connection.provider) : null;
    if (!opened || !descriptor) continue;
    try {
      const adapters = await descriptor.connect(opened.credentials, opened.connection.sandbox);
      if (!adapters?.registrar) continue;
      const delegation = await adapters.registrar.getDelegation(apex);
      if (delegation.nameservers.length) {
        evidence.push({ source: "registrar delegation query", detail: `The registrar reports delegation to ${delegation.nameservers.join(", ")}.` });
      }
      if (delegation.hostedByProvider !== null) {
        evidence.push({
          source: "registrar delegation query",
          detail: delegation.hostedByProvider
            ? "The registrar confirms the zone is hosted on its own DNS."
            : "The registrar confirms the zone uses external DNS hosting.",
        });
      }
      registrarData = { nameservers: delegation.nameservers, hostedByProvider: delegation.hostedByProvider };
      connectionIdUsed = candidate;
      classification = { ...refineClassification(detection, delegation, descriptor.id), evidence };
      break;
    } catch (error) {
      evidence.push({ source: "registrar delegation query", detail: `Unavailable: ${error instanceof Error ? error.message : "failed"}` });
    }
  }
  if (!registrarData) {
    classification = { ...refineClassification(detection, null, null), evidence };
  }
  return { ...classification, domain: apex, registrar: registrarData, connectionIdUsed };
}

/** Combines the public and registrar signals into one typed verdict. */
function refineClassification(
  detection: Awaited<ReturnType<typeof detectDnsProvider>>,
  delegation: { nameservers: string[]; hostedByProvider: boolean | null } | null,
  connectedProviderId: string | null,
): ZoneClassification {
  const nameservers = delegation?.nameservers.length ? delegation.nameservers : detection.nameservers;
  const hostedByProvider = delegation?.hostedByProvider ?? null;
  let dnsType: ZoneClassification["dnsType"] = "unknown";
  let confidence: ZoneClassification["confidence"] = "unknown";
  let unsupportedReason: string | null = null;

  if (hostedByProvider === true) {
    dnsType = "provider-dns";
    confidence = "confirmed";
  } else if (hostedByProvider === false) {
    dnsType = detection.provider ? "thirdparty" : "custom";
    confidence = "confirmed";
    unsupportedReason = connectedProviderId
      ? `The zone is hosted on ${detection.provider?.name ?? "external nameservers"}, not on the connected provider's DNS. Records can be imported from DNS queries, but publishing must go through the zone's own DNS host.`
      : "The zone uses external DNS hosting. Connect its DNS provider to manage records here.";
  } else if (nameservers.length) {
    if (detection.provider) {
      dnsType = connectedProviderId && detection.provider.id === connectedProviderId ? "provider-dns" : "thirdparty";
      confidence = "highly-likely";
      if (dnsType === "thirdparty") {
        unsupportedReason = `The nameserver pattern looks like ${detection.provider.name}, which is not the connected provider.`;
      }
    } else {
      dnsType = "custom";
      confidence = "inferred";
      unsupportedReason = "No known provider pattern matched the nameservers. Records can be stored locally, but publishing needs the zone's own DNS host.";
    }
  } else if (detection.error) {
    unsupportedReason = detection.error;
  }
  return { dnsType, confidence, evidence: [], nameservers, hostedByProvider, unsupportedReason };
}

// ---------------------------------------------------------------------------
// Zone lifecycle: create, import, sync
// ---------------------------------------------------------------------------

export type ImportResult = {
  zoneId: string;
  domain: string;
  imported: number;
  confirmed: number;
  skipped: { name: string; type: string; reason: string }[];
};

/** Creates or relinks a zone row from a discovery verdict. */
export async function ensureZone(
  db: DatabaseSync,
  owner: string,
  domain: string,
  classification: ZoneClassification,
  connectionId: string | null,
): Promise<string> {
  const apex = extractApex(domain);
  const existing = db.prepare("SELECT id FROM dns_zones WHERE owner_id = ? AND name = ?").get(owner, apex) as { id: string } | undefined;
  if (existing) {
    db.prepare(
      "UPDATE dns_zones SET provider_connection_id = COALESCE(?, provider_connection_id), dns_type = ?, nameservers = ?, last_sync_at = ? WHERE id = ?",
    ).run(connectionId, classification.dnsType, JSON.stringify(classification.nameservers), Date.now(), existing.id);
    return existing.id;
  }
  const id = newId();
  db.prepare(
    `INSERT INTO dns_zones (id, owner_id, name, ttl, policy, provider_connection_id, dns_type, nameservers, last_sync_at, created_at)
     VALUES (?, ?, ?, 300, 'geolocation', ?, ?, ?, ?, ?)`,
  ).run(id, owner, apex, connectionId, classification.dnsType, JSON.stringify(classification.nameservers), Date.now(), Date.now());
  return id;
}

/**
 * Imports the provider's current record set into the local database.
 *
 * Every provider record lands with origin "imported" and publish_state
 * "published" — the provider is confirming them right now. Types the engine
 * cannot represent are reported as skipped, never dropped silently, and stay
 * at the provider untouched.
 */
export async function importZone(db: DatabaseSync, owner: string, zoneId: string): Promise<ImportResult> {
  const zone = getZone(db, owner, zoneId);
  if (!zone) throw new HubError(404, "Zone not found");
  const adapters = await adaptersFor(db, owner, zone);
  if (!adapters?.dns) throw new HubError(400, "This zone has no connected provider that exposes zone records.");

  const providerRecords = await adapters.dns.listRecords({ domain: zone.name });
  const existing = localRecords(db, owner, zoneId);
  const now = Date.now();
  let imported = 0;
  let confirmed = 0;
  const skipped: ImportResult["skipped"] = [];

  for (const record of providerRecords) {
    const localName = ownerFromLabel(record.name, zone.name);
    if (!ENGINE_TYPES.has(record.type)) {
      skipped.push({ name: localName, type: record.type, reason: `${record.type} is provider-specific and is not represented here; it stays at the provider untouched.` });
      continue;
    }
    const match = existing.find((row) => row.name === localName && row.type === record.type
      && row.value.trim().toLowerCase().replace(/\.$/, "") === record.value.trim().toLowerCase().replace(/\.$/, ""));
    if (match) {
      db.prepare(
        "UPDATE dns_records SET publish_state = 'published', provider_host_id = COALESCE(?, provider_host_id), published_at = ?, last_error = NULL WHERE id = ?",
      ).run(record.externalId, now, match.id);
      confirmed += 1;
      continue;
    }
    db.prepare(
      `INSERT INTO dns_records (id, owner_id, zone_id, type, name, value, ttl, country, weight, priority, origin, publish_state, provider_host_id, published_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'imported', 'published', ?, ?, ?, ?)`,
    ).run(newId(), owner, zoneId, record.type, localName, record.value, record.ttl, record.weight ?? 1, record.priority ?? 0, record.externalId, now, now, now);
    imported += 1;
  }

  db.prepare("UPDATE dns_zones SET last_sync_at = ? WHERE id = ?").run(now, zoneId);
  dnsChange(db, owner, zoneId, null, "import", { imported, confirmed, skipped: skipped.length, providerRecords: providerRecords.length });
  publish(db, owner, "dns.zone_synced", zoneId, { zoneId, domain: zone.name, imported });
  return { zoneId, domain: zone.name, imported, confirmed, skipped };
}

export type DriftReport = {
  zoneId: string;
  domain: string;
  providerRecords: number;
  localRecords: number;
  confirmed: number;
  drift: { name: string; type: string; kind: string; local?: string; provider?: string }[];
  localOnly: { name: string; type: string; value: string; publishState: string }[];
  unmanaged: { name: string; type: string; value: string }[];
};

/**
 * Compares local records with the provider's current set.
 *
 * The populations stay distinct: records the provider confirms, records that
 * changed out from under this database (drift), records waiting to publish
 * (local-only), and provider records this database never created (unmanaged —
 * preserved by every publish, never silently removed).
 */
export async function syncZone(db: DatabaseSync, owner: string, zoneId: string): Promise<DriftReport> {
  const zone = getZone(db, owner, zoneId);
  if (!zone) throw new HubError(404, "Zone not found");
  const adapters = await adaptersFor(db, owner, zone);
  if (!adapters?.dns) throw new HubError(400, "This zone has no connected provider that exposes zone records.");

  const providerRecords = await adapters.dns.listRecords({ domain: zone.name });
  const local = localRecords(db, owner, zoneId);
  const providerKeys = new Map(providerRecords.map((record) => [recordKey({ ...record, name: ownerFromLabel(record.name, zone.name) }), record]));
  const localKeys = new Map(local.map((row) => [recordKey(asNormalized(row)), row]));
  const now = Date.now();

  let confirmed = 0;
  const drift: DriftReport["drift"] = [];

  for (const row of local) {
    const key = recordKey(asNormalized(row));
    if (providerKeys.has(key)) {
      confirmed += 1;
      if (row.publish_state !== "published") {
        db.prepare("UPDATE dns_records SET publish_state = 'published', published_at = ?, last_error = NULL WHERE id = ?").run(now, row.id);
      }
      continue;
    }
    if (row.publish_state === "published") {
      // Once-confirmed but now absent or changed at the provider: drift.
      const altered = [...providerKeys.keys()].find((providerKey) => {
        const [name, type] = providerKey.split("|");
        return name === row.name && type === row.type;
      });
      if (altered) {
        const alteredRecord = providerKeys.get(altered)!;
        drift.push({ name: row.name, type: row.type, kind: "provider-differs", local: row.value, provider: alteredRecord.value });
        db.prepare("UPDATE dns_records SET publish_state = 'mismatch', last_error = ? WHERE id = ?")
          .run(JSON.stringify({ kind: "provider-differs", provider: alteredRecord.value, at: now }), row.id);
      } else {
        drift.push({ name: row.name, type: row.type, kind: "removed-at-provider", local: row.value });
        db.prepare("UPDATE dns_records SET publish_state = 'mismatch', last_error = ? WHERE id = ?")
          .run(JSON.stringify({ kind: "removed-at-provider", at: now }), row.id);
      }
    }
  }

  const unmanaged = providerRecords
    .filter((record) => !localKeys.has(recordKey({ ...record, name: ownerFromLabel(record.name, zone.name) })))
    .map((record) => ({ name: ownerFromLabel(record.name, zone.name), type: record.type, value: record.value }));

  db.prepare("UPDATE dns_zones SET last_sync_at = ? WHERE id = ?").run(now, zoneId);
  dnsChange(db, owner, zoneId, null, "verify", { confirmed, drift: drift.length, unmanaged: unmanaged.length });
  return {
    zoneId,
    domain: zone.name,
    providerRecords: providerRecords.length,
    localRecords: local.length,
    confirmed,
    drift,
    localOnly: local
      .filter((row) => !providerKeys.has(recordKey(asNormalized(row))) && row.publish_state !== "published")
      .map((row) => ({ name: row.name, type: row.type, value: row.value, publishState: row.publish_state })),
    unmanaged,
  };
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

export type PublishPreview = {
  zoneId: string;
  domain: string;
  providerName: string | null;
  mode: "whole-zone" | "granular" | "unavailable";
  preserve: { name: string; type: string; value: string; ttl: number }[];
  publish: { name: string; type: string; value: string; ttl: number; priority?: number; recordId: string }[];
  refused: { name: string; type: string; reason: string; recordId: string }[];
  conflicts: { name: string; type: string; reason: string }[];
  warnings: string[];
  canPublish: boolean;
  blockReason: string | null;
};

/**
 * Computes exactly what a publish would do, touching nothing.
 *
 * The whole-zone path builds the complete desired set — every provider record
 * this database did not create is preserved verbatim — and refuses the entire
 * write when any local record is unsupported or conflicts, because a partial
 * full-zone write is not a thing. Local deletions do NOT propagate here: a
 * record removed from this database simply stops being managed, and the sync
 * report shows its provider copy as unmanaged. Deletion at the provider is
 * always a separate, explicit decision.
 */
export async function previewPublish(db: DatabaseSync, owner: string, zoneId: string): Promise<PublishPreview> {
  const zone = getZone(db, owner, zoneId);
  if (!zone) throw new HubError(404, "Zone not found");
  const adapters = await adaptersFor(db, owner, zone);
  if (!adapters?.dns) {
    return {
      zoneId, domain: zone.name, providerName: null, mode: "unavailable",
      preserve: [], publish: [], refused: [], conflicts: [],
      warnings: ["No provider connection is linked to this zone. Records are stored locally only."],
      canPublish: false,
      blockReason: "Connect a DNS provider and link this zone before publishing.",
    };
  }
  const capabilities = adapters.dns.capabilities();
  const providerRecords = await adapters.dns.listRecords({ domain: zone.name });
  const local = localRecords(db, owner, zoneId);
  const localNormalized = local.map(asNormalized);
  const localKeys = new Set(localNormalized.map(recordKey));

  // Preserve everything at the provider this database does not manage.
  const preserve = providerRecords
    .filter((record) => !localKeys.has(recordKey({ ...record, name: ownerFromLabel(record.name, zone.name) })))
    .map((record) => ({ name: ownerFromLabel(record.name, zone.name), type: record.type, value: record.value, ttl: record.ttl }));

  const publishRows: PublishPreview["publish"] = [];
  const refused: PublishPreview["refused"] = [];
  const conflicts: PublishPreview["conflicts"] = [];
  const warnings: string[] = [];

  for (const row of local) {
    const record = asNormalized(row);
    if (!ENGINE_TYPES.has(record.type) || !capabilities.writableRecordTypes.map((t) => t.toUpperCase()).includes(record.type)) {
      refused.push({
        name: record.name, type: record.type, recordId: row.id,
        reason: `${record.type} is not writable through ${adapters.descriptor.displayName}'s zone API.`,
      });
      continue;
    }
    try {
      validateNormalizedRecord(record, zone.name);
    } catch (error) {
      refused.push({ name: record.name, type: record.type, recordId: row.id, reason: error instanceof Error ? error.message : "The record is invalid." });
      continue;
    }
    for (const other of cnameConflicts(record, localNormalized.filter((candidate) => candidate !== record))) {
      conflicts.push({ name: other.name, type: other.type, reason: `A CNAME at "${record.name}" cannot coexist with this ${other.type} record.` });
    }
    for (const other of exactConflicts(record, localNormalized.filter((candidate) => candidate !== record))) {
      conflicts.push({ name: other.name, type: other.type, reason: `Another ${record.type} record at "${other.name}" holds a different value (${other.value}).` });
    }
    if (record.ttl < capabilities.minTtlSeconds || record.ttl > capabilities.maxTtlSeconds) {
      warnings.push(`TTL ${record.ttl}s on "${record.name}" is outside the provider's ${capabilities.minTtlSeconds}-${capabilities.maxTtlSeconds}s window; the provider will clamp it.`);
    }
    publishRows.push({
      name: record.name,
      type: record.type,
      value: record.value,
      ttl: Math.min(capabilities.maxTtlSeconds, Math.max(capabilities.minTtlSeconds, record.ttl)),
      ...(record.priority !== undefined ? { priority: record.priority } : {}),
      recordId: row.id,
    });
  }

  const canPublish = refused.length === 0 && conflicts.length === 0 && (publishRows.length > 0 || preserve.length > 0);
  const blockReason = conflicts.length
    ? "Resolve the record conflicts before publishing."
    : refused.length
      ? "Remove or replace the refused records before publishing; a partial zone write is not possible."
      : canPublish
        ? null
        : "There is nothing to publish and nothing to preserve.";

  return {
    zoneId,
    domain: zone.name,
    providerName: adapters.descriptor.displayName,
    mode: capabilities.wholeZoneWrites ? "whole-zone" : capabilities.granularUpdates ? "granular" : "unavailable",
    preserve,
    publish: publishRows,
    refused,
    conflicts,
    warnings,
    canPublish,
    blockReason,
  };
}

export type PublishResult = {
  ok: boolean;
  detail: string;
  verified: number;
  failed: { name: string; type: string; reason: string }[];
  providerRecords: number;
};

/**
 * Executes the previewed publish: submit the complete desired set, read the
 * zone back, verify record by record, and only then mark rows published.
 */
export async function publishZone(db: DatabaseSync, owner: string, zoneId: string): Promise<PublishResult> {
  const preview = await previewPublish(db, owner, zoneId);
  if (!preview.canPublish) {
    return { ok: false, detail: preview.blockReason ?? "Publishing is not possible.", verified: 0, failed: [], providerRecords: 0 };
  }
  const zone = getZone(db, owner, zoneId);
  if (!zone) throw new HubError(404, "Zone not found");
  const adapters = await adaptersFor(db, owner, zone);
  if (!adapters?.dns) throw new HubError(400, "The provider connection could not be opened.");

  const desired: ProviderRecord[] = [
    ...preview.preserve.map((row) => ({ name: row.name, type: row.type, value: row.value, ttl: row.ttl, externalId: null })),
    ...preview.publish.map((row) => ({
      name: row.name, type: row.type, value: row.value, ttl: row.ttl, externalId: null,
      ...(row.priority !== undefined ? { priority: row.priority } : {}),
    })),
  ];

  const write = adapters.dns.writeZone
    ? await adapters.dns.writeZone({ domain: zone.name }, desired)
    : { ok: false as const, detail: "The provider exposes no whole-zone write." };

  if (!write.ok) {
    dnsChange(db, owner, zoneId, null, "publish", { ok: false, detail: write.detail, refused: write.refused ?? [] });
    return { ok: false, detail: write.detail, verified: 0, failed: write.refused ?? [], providerRecords: 0 };
  }

  // Verification: read the zone back and match each submitted record.
  const after = await adapters.dns.listRecords({ domain: zone.name });
  const afterKeys = new Set(after.map((record) => recordKey({ ...record, name: ownerFromLabel(record.name, zone.name) })));
  const now = Date.now();
  let verified = 0;
  const failed: PublishResult["failed"] = [];
  for (const row of preview.publish) {
    const key = recordKey({ name: row.name, type: row.type, value: row.value, ttl: row.ttl, priority: row.priority });
    if (afterKeys.has(key)) {
      db.prepare(
        "UPDATE dns_records SET publish_state = 'published', published_at = ?, last_error = NULL, updated_at = ? WHERE id = ?",
      ).run(now, now, row.recordId);
      verified += 1;
    } else {
      failed.push({ name: row.name, type: row.type, reason: "The record was not visible at the provider after the write." });
      db.prepare("UPDATE dns_records SET publish_state = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify({ kind: "verify-miss", at: now }), now, row.recordId);
    }
  }
  db.prepare("UPDATE dns_zones SET last_publish_at = ?, last_sync_at = ? WHERE id = ?").run(now, now, zoneId);
  dnsChange(db, owner, zoneId, null, "publish", {
    ok: verified > 0, submitted: preview.publish.length, verified, failed: failed.length, preserved: preview.preserve.length,
  });
  publish(db, owner, "dns.zone_published", zoneId, { zoneId, domain: zone.name, verified, failed: failed.length });

  return {
    ok: verified > 0,
    detail: `${verified}/${preview.publish.length} records confirmed at the provider; ${preview.preserve.length} unmanaged records preserved.`,
    verified,
    failed,
    providerRecords: after.length,
  };
}

// ---------------------------------------------------------------------------
// Propagation: what the world actually resolves
// ---------------------------------------------------------------------------

const PUBLIC_RESOLVERS = [
  { name: "Google Public DNS", server: "8.8.8.8" },
  { name: "Cloudflare Public DNS", server: "1.1.1.1" },
  { name: "Quad9", server: "9.9.9.9" },
];

export type PropagationRecord = {
  name: string;
  type: string;
  expected: string;
  authoritative: { server: string; match: boolean; value: string | null; latencyMs: number | null; error: string | null }[];
  resolvers: { name: string; server: string; match: boolean; value: string | null; error: string | null }[];
  status: "authoritative-confirmed" | "partially-visible" | "globally-verified" | "mismatch" | "not-visible" | "local-only";
};

export type PropagationReport = {
  zoneId: string;
  domain: string;
  nameservers: string[];
  checkedAt: number;
  records: PropagationRecord[];
  note: string;
};

/** One DNS question, asked of a resolver pinned to specific servers. */
async function askServers(servers: string[], host: string, type: string): Promise<{ found: boolean; value: string | null; error: string | null; latencyMs: number }> {
  const resolver = new Resolver({ timeout: 2500, tries: 1 });
  resolver.setServers(servers);
  const started = Date.now();
  try {
    let values: string[] = [];
    switch (type) {
      case "A": values = await resolver.resolve4(host); break;
      case "AAAA": values = await resolver.resolve6(host); break;
      case "CNAME": values = await resolver.resolveCname(host); break;
      case "NS": values = await resolver.resolveNs(host); break;
      case "MX": values = (await resolver.resolveMx(host)).map((mx) => `${mx.priority} ${mx.exchange}`); break;
      case "TXT": values = (await resolver.resolveTxt(host)).map((chunks) => chunks.join("")); break;
      case "CAA": values = (await resolver.resolveCaa(host)).map((caa) => `${caa.critical} ${caa.issue ?? caa.issuewild ?? caa.iodef ?? ""}`.trim()); break;
      case "SRV": values = (await resolver.resolveSrv(host)).map((srv) => `${srv.priority} ${srv.weight} ${srv.port} ${srv.name}`); break;
      default: return { found: false, value: null, error: null, latencyMs: Date.now() - started };
    }
    return { found: values.length > 0, value: values[0] ?? null, error: null, latencyMs: Date.now() - started };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
    const missing = code === "ENODATA" || code === "ENOTFOUND" || code === "ENODOMAIN";
    return { found: false, value: null, error: missing ? null : error instanceof Error ? error.message : "lookup failed", latencyMs: Date.now() - started };
  }
}

/** Nameserver hostnames to IPs, so authoritative answers can be asked directly. */
async function authoritativeServers(zone: ZoneRow): Promise<{ server: string; host: string }[]> {
  const stored: string[] = zone.nameservers ? JSON.parse(zone.nameservers) : [];
  let names = stored;
  if (!names.length) {
    const ns = await resolveDns<string>(zone.name, "NS", defaultResolver);
    names = ns.ok ? ns.values : [];
  }
  const out: { server: string; host: string }[] = [];
  for (const name of names.slice(0, 4)) {
    const ipv4 = await resolveDns<string>(name, "A", defaultResolver);
    const ipv6 = await resolveDns<string>(name, "AAAA", defaultResolver);
    for (const ip of [...(ipv4.ok ? ipv4.values : []), ...(ipv6.ok ? ipv6.values : [])].slice(0, 2)) {
      out.push({ server: ip, host: name });
    }
  }
  return out;
}

function normalizeAnswer(value: string | null, type: string): string {
  if (!value) return "";
  const clean = value.trim().toLowerCase().replace(/\.$/, "");
  if (type === "MX" || type === "SRV") return clean.replace(/\s+/g, " ");
  return clean;
}

/** The public, independent answer to "is it out there yet?". */
export async function propagationFor(db: DatabaseSync, owner: string, zoneId: string): Promise<PropagationReport> {
  const zone = getZone(db, owner, zoneId);
  if (!zone) throw new HubError(404, "Zone not found");
  const authoritative = await authoritativeServers(zone);
  const records = localRecords(db, owner, zoneId).filter((row) => ENGINE_TYPES.has(row.type) && row.type !== "SRV" && row.type !== "ALIAS");
  const out: PropagationRecord[] = [];

  for (const row of records) {
    const record = asNormalized(row);
    const host = fullName(record.name, zone.name);
    const expected = record.type === "MX" ? `${record.priority ?? 0} ${record.value.replace(/\.$/, "")}` : record.value;
    const authAnswers: PropagationRecord["authoritative"] = [];
    const resolverAnswers: PropagationRecord["resolvers"] = [];

    for (const server of authoritative) {
      const answer = await askServers([server.server], host, record.type);
      const match = answer.found && normalizeAnswer(answer.value, record.type) === normalizeAnswer(expected, record.type);
      authAnswers.push({ server: server.host, match, value: answer.value, latencyMs: answer.latencyMs, error: answer.error });
    }
    for (const resolver of PUBLIC_RESOLVERS) {
      const answer = await askServers([resolver.server], host, record.type);
      const match = answer.found && normalizeAnswer(answer.value, record.type) === normalizeAnswer(expected, record.type);
      resolverAnswers.push({ name: resolver.name, server: resolver.server, match, value: answer.value, error: answer.error });
    }

    const authOk = authoritative.length > 0 && authAnswers.some((answer) => answer.match);
    const resolverMatches = resolverAnswers.filter((answer) => answer.match).length;
    const resolverMismatch = resolverAnswers.filter((answer) => answer.value !== null && !answer.match).length;

    let status: PropagationRecord["status"];
    if (row.publish_state !== "published") status = "local-only";
    else if (authOk && resolverMatches === PUBLIC_RESOLVERS.length) status = "globally-verified";
    else if (authOk && resolverMatches > 0) status = "partially-visible";
    else if (authOk) status = "authoritative-confirmed";
    else if (resolverMismatch > 0) status = "mismatch";
    else status = "not-visible";
    out.push({ name: record.name, type: record.type, expected, authoritative: authAnswers, resolvers: resolverAnswers, status });
  }

  const checkedAt = Date.now();
  dnsChange(db, owner, zoneId, null, "verify", {
    kind: "propagation", records: out.length, globallyVerified: out.filter((entry) => entry.status === "globally-verified").length,
  });
  return {
    zoneId,
    domain: zone.name,
    nameservers: authoritative.map((entry) => entry.host),
    checkedAt,
    records: out,
    note: `Checked ${authoritative.length} authoritative nameserver addresses and ${PUBLIC_RESOLVERS.length} independent public resolvers. A small resolver sample shows visibility, not universal propagation.`,
  };
}

// ---------------------------------------------------------------------------
// Deployment: endpoint detection, guided preview, approved apply
// ---------------------------------------------------------------------------

export type DetectedEndpoints = {
  detected: { kind: string; value: string; detail: string }[];
  note: string;
};

/**
 * The outbound address this process appears as on the public internet.
 *
 * Deliberately labeled: an outbound address is NOT necessarily the inbound
 * address of the application (NAT, load balancers, proxies). It is a strong
 * candidate the user confirms, never a silent answer.
 */
export async function detectEndpoints(): Promise<DetectedEndpoints> {
  const detected: DetectedEndpoints["detected"] = [];
  for (const [kind, service] of [
    ["ipv4", "https://api.ipify.org"],
    ["ipv6", "https://api6.ipify.org"],
  ] as const) {
    try {
      const response = await safeRequest(service, { method: "GET" }, { timeoutMs: 5000, maxBytes: 128 });
      const value = response.body.trim();
      if ((kind === "ipv4" && isIP(value) === 4) || (kind === "ipv6" && isIP(value) === 6)) {
        detected.push({ kind, value, detail: "The address this server's outbound traffic appears as. Verify it is the application's inbound endpoint before publishing." });
      }
    } catch { /* absent connectivity for one family is normal */ }
  }
  return {
    detected,
    note: "Detection shows the outbound view. Behind NAT, a load balancer or a reverse proxy the public endpoint differs — enter it explicitly when detection cannot be trusted.",
  };
}

export type DeployPreview = {
  domain: string;
  endpoint: string;
  records: { name: string; type: string; value: string; ttl: number; rationale: string }[];
  conflicts: { name: string; type: string; reason: string }[];
  existing: { name: string; type: string; value: string; publishState: string }[];
  zoneId: string | null;
  warnings: string[];
};

/**
 * Generates the records that would expose an application, without storing or
 * publishing anything. On approval the records land as pending via
 * applyDeployment, and only publishZone touches the provider.
 */
export async function previewDeployment(
  db: DatabaseSync,
  owner: string,
  domain: string,
  endpoint: string,
  hostnames: string[],
): Promise<DeployPreview> {
  const apex = extractApex(domain);
  const zoneRow = db.prepare("SELECT id FROM dns_zones WHERE owner_id = ? AND name = ?").get(owner, apex) as { id: string } | undefined;
  const existing = zoneRow ? localRecords(db, owner, zoneRow.id) : [];
  const existingNormalized = existing.map(asNormalized);

  const records: DeployPreview["records"] = [];
  const warnings: string[] = [];
  const isAddress = isIP(endpoint) !== 0;

  const wanted = [...new Set(hostnames.map((hostname) => ownerFromLabel(hostname, apex)))].filter(Boolean);
  if (!wanted.length) throw new HubError(400, "Choose at least one hostname to expose.");
  if (!isAddress && endpoint.replace(/\.$/, "").toLowerCase() === apex) {
    throw new HubError(400, "The endpoint hostname cannot be the same domain being configured.");
  }

  for (const name of wanted) {
    if (name === "@") {
      if (isAddress) {
        records.push({ name: "@", type: "A", value: endpoint, ttl: 300, rationale: "The apex cannot be a CNAME; it points directly at the endpoint address." });
      } else {
        records.push({ name: "@", type: "ALIAS", value: endpoint, ttl: 300, rationale: "The apex with a hostname endpoint needs ALIAS support at the provider; publishing is refused when unsupported." });
        warnings.push("ALIAS records depend on provider support and may be refused at publish time.");
      }
    } else {
      records.push({
        name,
        type: isAddress ? "A" : "CNAME",
        value: endpoint,
        ttl: 300,
        rationale: isAddress ? `Points ${name} at the endpoint address.` : `Aliases ${name} to the endpoint hostname.`,
      });
    }
  }
  // A www recommendation when the apex was chosen and www was not.
  if (wanted.includes("@") && !wanted.includes("www")) {
    records.push({
      name: "www",
      type: isAddress ? "A" : "CNAME",
      value: isAddress ? endpoint : apex,
      ttl: 300,
      rationale: isAddress ? "www shares the apex address." : "www aliases the apex.",
    });
  }

  const conflicts: DeployPreview["conflicts"] = [];
  for (const candidate of records) {
    const record: NormalizedRecord = { name: candidate.name, type: candidate.type, value: candidate.value, ttl: candidate.ttl };
    try {
      validateNormalizedRecord(record, apex);
    } catch (error) {
      conflicts.push({ name: candidate.name, type: candidate.type, reason: error instanceof Error ? error.message : "The record is invalid." });
      continue;
    }
    for (const conflict of cnameConflicts(record, existingNormalized)) {
      conflicts.push({ name: conflict.name, type: conflict.type, reason: `A CNAME at "${conflict.name}" would conflict with the existing ${conflict.type} record.` });
    }
    for (const conflict of exactConflicts(record, existingNormalized)) {
      conflicts.push({ name: conflict.name, type: conflict.type, reason: `An existing ${conflict.type} record at "${conflict.name}" holds a different value (${conflict.value}).` });
    }
  }

  return {
    domain: apex,
    endpoint,
    records,
    conflicts,
    existing: existing.map((row) => ({ name: row.name, type: row.type, value: row.value, publishState: row.publish_state })),
    zoneId: zoneRow?.id ?? null,
    warnings,
  };
}

/** Stores the approved recommendation as pending records. */
export async function applyDeployment(
  db: DatabaseSync,
  owner: string,
  domain: string,
  records: DeployPreview["records"],
): Promise<{ zoneId: string; stored: number }> {
  const apex = extractApex(domain);
  const zoneRow = db.prepare("SELECT id FROM dns_zones WHERE owner_id = ? AND name = ?").get(owner, apex) as { id: string } | undefined;
  let zoneId = zoneRow?.id;
  if (!zoneId) {
    zoneId = newId();
    db.prepare("INSERT INTO dns_zones (id, owner_id, name, ttl, policy, created_at) VALUES (?, ?, ?, 300, 'geolocation', ?)")
      .run(zoneId, owner, apex, Date.now());
  }
  const existing = localRecords(db, owner, zoneId);
  let stored = 0;
  for (const candidate of records) {
    const record: NormalizedRecord = { name: candidate.name, type: candidate.type, value: candidate.value, ttl: candidate.ttl };
    validateNormalizedRecord(record, apex);
    const duplicate = existing.some((row) => row.name === record.name && row.type === record.type
      && row.value.trim().toLowerCase() === record.value.trim().toLowerCase());
    if (duplicate) continue;
    db.prepare(
      `INSERT INTO dns_records (id, owner_id, zone_id, type, name, value, ttl, country, weight, priority, origin, publish_state, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, 'recommended', 'pending', ?, ?)`,
    ).run(newId(), owner, zoneId, record.type, record.name, record.value, record.ttl, record.priority ?? 0, Date.now(), Date.now());
    stored += 1;
  }
  dnsChange(db, owner, zoneId, null, "deploy", { stored, domain: apex, endpoint: records[0]?.value ?? "" });
  publish(db, owner, "dns.deploy_stored", zoneId, { zoneId, domain: apex, stored });
  return { zoneId, stored };
}

// ---------------------------------------------------------------------------
// Record editing (engine-side, capability-checked at publish time)
// ---------------------------------------------------------------------------

export async function upsertRecord(
  db: DatabaseSync,
  owner: string,
  zoneId: string,
  input: { id?: string; type: string; name: string; value: string; ttl?: number; priority?: number; country?: string | null },
): Promise<{ id: string }> {
  const zone = getZone(db, owner, zoneId);
  if (!zone) throw new HubError(404, "Zone not found");
  const type = String(input.type ?? "").toUpperCase();
  if (!ENGINE_TYPES.has(type)) throw new HubError(400, `${type} records are not part of the engine's vocabulary.`);
  const ttl = input.ttl ?? 300;
  const record: NormalizedRecord = {
    name: ownerFromLabel(input.name, zone.name),
    type, value: String(input.value ?? "").trim(), ttl,
    ...(type === "MX" || type === "SRV" ? { priority: input.priority ?? 0 } : {}),
  };
  validateNormalizedRecord(record, zone.name);
  const siblings = localRecords(db, owner, zoneId)
    .filter((row) => row.id !== input.id)
    .map(asNormalized);
  for (const conflict of cnameConflicts(record, siblings)) {
    throw new HubError(409, `A CNAME at "${record.name}" cannot coexist with the existing ${conflict.type} record.`);
  }
  for (const conflict of exactConflicts(record, siblings)) {
    throw new HubError(409, `An existing ${conflict.type} record at "${conflict.name}" already holds a different value.`);
  }

  const country = input.country ? String(input.country).trim().toUpperCase() : null;
  if (country !== null && !/^[A-Z]{2}$/.test(country)) throw new HubError(400, "Country must be a two-letter code.");
  const now = Date.now();
  if (input.id) {
    const result = db.prepare(
      `UPDATE dns_records SET type = ?, name = ?, value = ?, ttl = ?, priority = ?, country = COALESCE(?, country), publish_state = 'pending',
         last_error = NULL, updated_at = ? WHERE owner_id = ? AND zone_id = ? AND id = ?`,
    ).run(record.type, record.name, record.value, record.ttl, record.priority ?? 0, country, now, owner, zoneId, input.id);
    if (Number(result.changes) === 0) throw new HubError(404, "Record not found");
    dnsChange(db, owner, zoneId, input.id, "deploy", { action: "update", name: record.name, type: record.type });
    return { id: input.id };
  }
  const id = newId();
  db.prepare(
    `INSERT INTO dns_records (id, owner_id, zone_id, type, name, value, ttl, country, weight, priority, origin, publish_state, updated_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'local', 'pending', ?, ?)`,
  ).run(id, owner, zoneId, record.type, record.name, record.value, record.ttl, country, record.priority ?? 0, now, now);
  dnsChange(db, owner, zoneId, id, "deploy", { action: "create", name: record.name, type: record.type });
  return { id };
}

export function deleteRecord(db: DatabaseSync, owner: string, recordId: string, zoneIdHint?: string): boolean {
  const row = (zoneIdHint
    ? db.prepare("SELECT id, zone_id, name, type FROM dns_records WHERE owner_id = ? AND zone_id = ? AND id = ?")
      .get(owner, zoneIdHint, recordId)
    : db.prepare("SELECT id, zone_id, name, type FROM dns_records WHERE owner_id = ? AND id = ?")
      .get(owner, recordId)) as { id: string; zone_id: string; name: string; type: string } | undefined;
  if (!row) return false;
  db.prepare("DELETE FROM dns_records WHERE id = ?").run(recordId);
  dnsChange(db, owner, row.zone_id, recordId, "deploy", { action: "delete", name: row.name, type: row.type, note: "Removed locally; the provider copy, if any, stays until an explicit provider deletion." });
  return true;
}

// ---------------------------------------------------------------------------
// Change history
// ---------------------------------------------------------------------------

export function changeHistory(db: DatabaseSync, owner: string, zoneId: string | null, limit = 100) {
  const rows = zoneId
    ? db.prepare(
      "SELECT id, zone_id AS zoneId, record_id AS recordId, action, detail, at FROM dns_change_events WHERE owner_id = ? AND zone_id = ? ORDER BY at DESC LIMIT ?",
    ).all(owner, zoneId, limit)
    : db.prepare(
      "SELECT id, zone_id AS zoneId, record_id AS recordId, action, detail, at FROM dns_change_events WHERE owner_id = ? ORDER BY at DESC LIMIT ?",
    ).all(owner, limit);
  return (rows as { id: string; zoneId: string; recordId: string | null; action: string; detail: string; at: number }[])
    .map((row) => {
      let detail: Record<string, unknown> = {};
      try { detail = JSON.parse(row.detail) as Record<string, unknown>; } catch { /* keep empty */ }
      return { ...row, detail };
    });
}

// ---------------------------------------------------------------------------
// Provider catalog and the HTTP surface
// ---------------------------------------------------------------------------

export function providerCatalog() {
  return listProviders().map((descriptor) => ({
    ...describeProvider(descriptor),
    capabilities: descriptor.capabilities ?? null,
  }));
}

export function connectionCatalog(db: DatabaseSync, owner: string) {
  return listConnections(db, owner).map((connection) => ({
    id: connection.id,
    provider: connection.provider,
    providerName: getProvider(connection.provider)?.displayName ?? connection.provider,
    label: connection.label,
    sandbox: connection.sandbox,
    lastCheckedAt: connection.lastCheckedAt,
    lastError: connection.lastError,
  }));
}

export type DnsOverview = {
  providers: ReturnType<typeof providerCatalog>;
  connections: ReturnType<typeof connectionCatalog>;
  zones: {
    id: string; name: string; policy: string; dnsType: string; providerName: string | null;
    lastSyncAt: number | null; lastPublishAt: number | null;
    recordCounts: { total: number; published: number; pending: number; failed: number };
  }[];
  records: {
    id: string; zoneId: string; type: string; name: string; value: string; ttl: number;
    country: string | null; priority: number; origin: string; publishState: string; lastError: string | null;
  }[];
  totals: { published: number; pending: number; failed: number; connections: number };
  authority: string;
};

export function dnsOverview(db: DatabaseSync, owner: string): DnsOverview {
  const zones = db.prepare(
    `SELECT id, name, policy, dns_type AS dnsType, provider_connection_id AS providerConnectionId,
            last_sync_at AS lastSyncAt, last_publish_at AS lastPublishAt
     FROM dns_zones WHERE owner_id = ? ORDER BY name`,
  ).all(owner) as { id: string; name: string; policy: string; dnsType: string; providerConnectionId: string | null; lastSyncAt: number | null; lastPublishAt: number | null }[];
  const connections = connectionCatalog(db, owner);
  const zoneRows = zones.map((zone) => {
    const records = localRecords(db, owner, zone.id);
    return {
      id: zone.id,
      name: zone.name,
      policy: zone.policy,
      dnsType: zone.dnsType,
      providerName: connections.find((connection) => connection.id === zone.providerConnectionId)?.providerName ?? null,
      lastSyncAt: zone.lastSyncAt,
      lastPublishAt: zone.lastPublishAt,
      recordCounts: {
        total: records.length,
        published: records.filter((row) => row.publish_state === "published").length,
        pending: records.filter((row) => row.publish_state === "pending").length,
        failed: records.filter((row) => row.publish_state === "failed" || row.publish_state === "mismatch").length,
      },
    };
  });
  const records = db.prepare(
    `SELECT id, zone_id AS zoneId, type, name, value, ttl, country, priority, origin,
            publish_state AS publishState, last_error AS lastError
     FROM dns_records WHERE owner_id = ? ORDER BY name, type`,
  ).all(owner) as DnsOverview["records"];
  return {
    providers: providerCatalog(),
    connections,
    zones: zoneRows,
    records,
    totals: {
      published: zoneRows.reduce((sum, zone) => sum + zone.recordCounts.published, 0),
      pending: zoneRows.reduce((sum, zone) => sum + zone.recordCounts.pending, 0),
      failed: zoneRows.reduce((sum, zone) => sum + zone.recordCounts.failed, 0),
      connections: connections.length,
    },
    authority:
      "Stored records stay in this database until you explicitly publish a zone to its connected provider. " +
      "Publishing writes through the provider's own DNS; this process is not an authoritative nameserver.",
  };
}

type RouteResult = { body: unknown; status: number } | null;

/**
 * The provider-neutral HTTP surface, in the project's route conventions.
 * Every mutation is owner-scoped and session-authenticated by the caller.
 */
export async function dnshubRoute(
  db: DatabaseSync,
  owner: string,
  method: string,
  parts: string[],
  req: Request,
): Promise<RouteResult> {
  if (parts[0] !== "dns") return null;
  // The body is read lazily and once: a request that falls through this
  // router to the ecosystem routes below must arrive with its body intact.
  let cachedBody: Promise<Record<string, unknown> | null> | null = null;
  const readBody = () => { cachedBody ??= readJson(req); return cachedBody; };

  if (method === "GET" && parts[1] === "overview" && !parts[2]) {
    return { body: dnsOverview(db, owner), status: 200 };
  }
  if (method === "GET" && parts[1] === "providers" && !parts[2]) {
    return { body: { providers: providerCatalog(), connections: connectionCatalog(db, owner) }, status: 200 };
  }
  if (method === "POST" && parts[1] === "providers" && parts[2] === "connect" && !parts[3]) {
    const input = await readBody();
    const result = await connectProvider(db, owner, {
      provider: String(input?.provider ?? ""),
      label: String(input?.label ?? "Connection"),
      credentials: (input?.credentials ?? {}) as Record<string, string>,
      sandbox: Boolean(input?.sandbox),
    });
    return { body: result, status: result.validated ? 201 : 422 };
  }
  if (method === "POST" && parts[1] === "providers" && parts[2] && parts[3] === "test") {
    const check = await testConnection(db, owner, parts[2]);
    return { body: check, status: check.ok ? 200 : 422 };
  }
  if (method === "DELETE" && parts[1] === "providers" && parts[2] && !parts[3]) {
    return { body: { ok: deleteConnection(db, owner, parts[2]) }, status: 200 };
  }
  if (method === "POST" && parts[1] === "domains" && parts[2] === "discover" && !parts[3]) {
    const input = await readBody();
    const domain = String(input?.domain ?? "").trim().toLowerCase();
    if (!domain) throw new HubError(400, "Enter a domain to discover.");
    const connectionId = input?.connectionId ? String(input.connectionId) : null;
    const classification = await discoverDomain(db, owner, domain, connectionId);
    return { body: classification, status: 200 };
  }
  if (method === "POST" && parts[1] === "domains" && parts[2] === "import" && !parts[3]) {
    const input = await readBody();
    const domain = String(input?.domain ?? "").trim().toLowerCase();
    if (!domain) throw new HubError(400, "Enter a domain to connect.");
    const connectionId = input?.connectionId ? String(input.connectionId) : null;
    const classification = await discoverDomain(db, owner, domain, connectionId);
    const zoneId = await ensureZone(db, owner, domain, classification, classification.connectionIdUsed ?? null);
    // Import only when a DNS adapter is actually reachable for the zone.
    try {
      const result = await importZone(db, owner, zoneId);
      return { body: { ...result, classification }, status: 201 };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Import failed";
      return { body: { zoneId, classification, imported: 0, confirmed: 0, skipped: [], detail }, status: 207 };
    }
  }
  if (parts[1] === "zones" && parts[2] && !parts[3]) {
    const zone = getZone(db, owner, parts[2]);
    if (!zone) return { body: { error: "Zone not found" }, status: 404 };
    if (method === "GET") {
      return {
        body: {
          zone: { ...zone, nameservers: zone.nameservers ? JSON.parse(zone.nameservers) : [] },
          records: localRecords(db, owner, zone.id),
        },
        status: 200,
      };
    }
  }
  if (parts[1] === "zones" && parts[2] && parts[3] === "sync" && method === "POST") {
    return { body: await syncZone(db, owner, parts[2]), status: 200 };
  }
  if (parts[1] === "zones" && parts[2] && parts[3] === "publish-preview" && method === "POST") {
    return { body: await previewPublish(db, owner, parts[2]), status: 200 };
  }
  if (parts[1] === "zones" && parts[2] && parts[3] === "publish" && method === "POST") {
    return { body: await publishZone(db, owner, parts[2]), status: 200 };
  }
  if (parts[1] === "zones" && parts[2] && parts[3] === "propagation" && method === "POST") {
    return { body: await propagationFor(db, owner, parts[2]), status: 200 };
  }
  if (parts[1] === "records" && method === "POST" && !parts[2]) {
    const input = await readBody();
    const result = await upsertRecord(db, owner, String(input?.zoneId ?? ""), {
      type: String(input?.type ?? ""), name: String(input?.name ?? ""), value: String(input?.value ?? ""),
      ttl: input?.ttl ? Number(input.ttl) : 300,
      priority: input?.priority != null ? Number(input.priority) : undefined,
      country: input?.country ? String(input.country) : null,
    });
    return { body: result, status: 201 };
  }
  if (parts[1] === "records" && parts[2] && method === "PATCH") {
    const input = await readBody();
    const zoneId = String(input?.zoneId ?? "");
    const result = await upsertRecord(db, owner, zoneId, {
      id: parts[2],
      type: String(input?.type ?? ""), name: String(input?.name ?? ""), value: String(input?.value ?? ""),
      ttl: input?.ttl ? Number(input.ttl) : 300,
      priority: input?.priority != null ? Number(input.priority) : undefined,
      country: input?.country ? String(input.country) : null,
    });
    return { body: result, status: 200 };
  }
  if (parts[1] === "records" && parts[2] && method === "DELETE") {
    const url = new URL(req.url);
    return { body: { ok: deleteRecord(db, owner, parts[2], url.searchParams.get("zoneId") ?? undefined) }, status: 200 };
  }
  if (method === "GET" && parts[1] === "detect-endpoints" && !parts[2]) {
    return { body: await detectEndpoints(), status: 200 };
  }
  if (method === "POST" && parts[1] === "deploy-preview" && !parts[2]) {
    const input = await readBody();
    const domain = String(input?.domain ?? "").trim();
    const endpoint = String(input?.endpoint ?? "").trim();
    if (!domain || !endpoint) throw new HubError(400, "A domain and an endpoint are required.");
    const hostnames = Array.isArray(input?.hostnames) ? (input?.hostnames as unknown[]).map(String) : ["@", "www"];
    return { body: await previewDeployment(db, owner, domain, endpoint, hostnames), status: 200 };
  }
  if (method === "POST" && parts[1] === "deploy-apply" && !parts[2]) {
    const input = await readBody();
    const domain = String(input?.domain ?? "").trim();
    const records = Array.isArray(input?.records) ? (input?.records as DeployPreview["records"]) : [];
    if (!domain || !records.length) throw new HubError(400, "An approved domain and record set are required.");
    return { body: await applyDeployment(db, owner, domain, records), status: 201 };
  }
  if (method === "GET" && parts[1] === "changes" && !parts[2]) {
    const url = new URL(req.url);
    const zoneId = url.searchParams.get("zoneId");
    return { body: { changes: changeHistory(db, owner, zoneId) }, status: 200 };
  }
  return null;
}

async function readJson(req: Request, maxBytes = 256 * 1024): Promise<Record<string, unknown> | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) throw new HubError(413, "Request body is too large.");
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
        throw new HubError(413, "Request body is too large.");
      }
      chunks.push(value);
    }
  }
  let value: unknown = null;
  try {
    value = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

