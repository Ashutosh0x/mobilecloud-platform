/**
 * The provider-agnostic DNS control-plane contract.
 *
 * Nothing in this file knows a vendor name. A provider is a descriptor in the
 * registry that declares what it can do (capabilities) and hands back adapters
 * that implement two narrow interfaces: a registrar (portfolio and
 * delegation) and an authoritative DNS host (zone records). The engine in
 * dnshub.ts reasons only about these shapes, so adding a provider means
 * adding one adapter file, one descriptor, and tests — never touching the
 * engine.
 *
 * Capability honesty is a requirement, not a nicety: an operation a provider
 * cannot perform is refused with an explicit, typed refusal rather than
 * approximated, and every capability the UI shows comes from this
 * declaration instead of being assumed.
 */

// ---------------------------------------------------------------------------
// Capability model
// ---------------------------------------------------------------------------

export type ProviderCategory = "registrar" | "dns" | "infrastructure" | "certificate";

export type ProviderCapabilities = {
  /** Record types the provider can write. Read-only types never appear here. */
  writableRecordTypes: readonly string[];
  /** The provider replaces the whole zone on every write (setHosts-style). */
  wholeZoneWrites: boolean;
  /** Single-record create/update/delete are available. */
  granularUpdates: boolean;
  /** The provider manages registrar delegation (nameserver switching). */
  nameserverManagement: boolean;
  /** Domain portfolio discovery is available. */
  domainDiscovery: boolean;
  /** Health/failover routing exists at the provider. */
  failoverRouting: boolean;
  /** Geographic routing exists at the provider. */
  geographicRouting: boolean;
  /** DNSSEC signing is available at the provider. */
  dnssec: boolean;
  /** TLS certificate issuance is available through this provider. */
  certificateIssuance: boolean;
  minTtlSeconds: number;
  maxTtlSeconds: number;
  /** The provider's own rate limits, surfaced to the UI as guidance. */
  rateLimitNote: string | null;
};

export const REFUSAL = {
  wholeZoneOnly: "This provider replaces the whole zone on every write; single-record edits are refused. Preview and publish the zone instead.",
  granularOnly: "This provider supports single-record edits; whole-zone writes are refused.",
} as const;

export function canWriteType(capabilities: ProviderCapabilities, type: string): boolean {
  return capabilities.writableRecordTypes.map((entry) => entry.toUpperCase()).includes(type.toUpperCase());
}

// ---------------------------------------------------------------------------
// Normalized record model
// ---------------------------------------------------------------------------

/**
 * One DNS record in the engine's own vocabulary. Provider adapters map to and
 * from this shape; the value field carries the type-specific payload (an
 * address for A, a target for CNAME, a quoted-pair list for TXT, an
 * RFC-quoted value for CAA, "priority weight port target" for SRV).
 */
export type NormalizedRecord = {
  /** Owner name: "@" for the apex, a relative label otherwise, "*." for wildcards. */
  name: string;
  type: string;
  value: string;
  ttl: number;
  /** MX preference or SRV priority. */
  priority?: number;
  /** SRV weight. */
  weight?: number;
  /** SRV port. */
  port?: number;
};

/** The writable record types the engine itself understands and validates. */
export const ENGINE_RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "CAA", "SRV", "ALIAS"] as const;

export class RecordValidationError extends Error {
  field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

/** Validates one normalized record; every rule is RFC-shaped and explicit. */
export function validateNormalizedRecord(record: NormalizedRecord, zoneName: string): void {
  if (!record.name) throw new RecordValidationError("name", "A record owner name is required");
  if (record.name !== "@" && !record.name.startsWith("*.")) {
    if (!/^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/i.test(record.name)) {
      throw new RecordValidationError("name", "The record name may use letters, digits, dots, hyphens and underscores");
    }
  }
  if (!record.type) throw new RecordValidationError("type", "A record type is required");
  if (!record.value) throw new RecordValidationError("value", "A record value is required");
  if (record.value.length > 4096) throw new RecordValidationError("value", "The record value is too long");
  if (!Number.isInteger(record.ttl) || record.ttl < 30 || record.ttl > 86_400) {
    throw new RecordValidationError("ttl", "TTL must be between 30 and 86400 seconds");
  }
  const value = record.value.trim();
  switch (record.type) {
    case "A":
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) throw new RecordValidationError("value", "An A record needs an IPv4 address");
      break;
    case "AAAA":
      if (!/^[0-9a-f:]{2,45}$/i.test(value) || !value.includes(":")) throw new RecordValidationError("value", "An AAAA record needs an IPv6 address");
      break;
    case "CNAME":
    case "ALIAS":
      if (record.name === "@") throw new RecordValidationError("name", `A ${record.type} record cannot sit on the zone apex; use an A/AAAA or ALIAS-capable provider`);
      if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(value.replace(/\.$/, ""))) throw new RecordValidationError("value", "The target must be a hostname");
      break;
    case "MX":
      if (record.priority === undefined || record.priority < 0 || record.priority > 65_535) {
        throw new RecordValidationError("priority", "MX records need a priority between 0 and 65535");
      }
      if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(value.replace(/\.$/, ""))) throw new RecordValidationError("value", "The mail target must be a hostname");
      break;
    case "NS":
      if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(value.replace(/\.$/, ""))) throw new RecordValidationError("value", "A nameserver target must be a hostname");
      break;
    case "CAA":
      if (!/^\d+\s+(issue|issuewild|iodef)\s+"[^"]*"$/i.test(value)) {
        throw new RecordValidationError("value", 'A CAA record looks like: 0 issue "letsencrypt.org"');
      }
      break;
    case "SRV": {
      if (record.name === "@") throw new RecordValidationError("name", "An SRV record belongs on a _service._proto name");
      const parts = value.split(/\s+/);
      if (parts.length !== 4 || !parts.every(Boolean)) throw new RecordValidationError("value", "An SRV value looks like: priority weight port target");
      const [priority, weight, port] = parts.map(Number);
      if (![priority, weight, port].every((n) => Number.isInteger(n) && n >= 0)) {
        throw new RecordValidationError("value", "SRV priority, weight and port must be non-negative integers");
      }
      if (port > 65_535) throw new RecordValidationError("value", "The SRV port must be 65535 or less");
      break;
    }
    case "TXT":
      break;
    default:
      throw new RecordValidationError("type", `${record.type} records are not part of the engine's vocabulary`);
  }
  void zoneName;
}

/**
 * CNAME coexistence: RFC 1034 §3.6.2 — a CNAME at an owner name excludes any
 * other data at that name. Returns the conflicting records for the caller to
 * report precisely.
 */
export function cnameConflicts(record: NormalizedRecord, siblings: NormalizedRecord[]): NormalizedRecord[] {
  if (record.type !== "CNAME") return [];
  return siblings.filter((other) => other.name === record.name && other.type !== "CNAME");
}

/** Two records collide when they occupy the same owner name and type with different values. */
export function exactConflicts(record: NormalizedRecord, siblings: NormalizedRecord[]): NormalizedRecord[] {
  return siblings.filter((other) =>
    other.name === record.name && other.type === record.type && normalizeValue(other) !== normalizeValue(record),
  );
}

function normalizeValue(record: NormalizedRecord): string {
  if (record.type === "CNAME" || record.type === "NS" || record.type === "ALIAS" || record.type === "MX") {
    return record.value.trim().toLowerCase().replace(/\.$/, "") + (record.priority !== undefined ? `#${record.priority}` : "");
  }
  return record.value.trim();
}

// ---------------------------------------------------------------------------
// Provider interfaces
// ---------------------------------------------------------------------------

/** The result of checking credentials. A failure message is operator-safe. */
export type AuthCheck = { ok: boolean; detail: string };

export type RegistrarDomain = {
  name: string;
  expiresAt: string | null;
  locked: boolean;
  autoRenew: boolean;
  /** Provider-specific flags that refine DNS classification (free/premium tiers). */
  tier: string | null;
};

export type DelegationState = {
  nameservers: string[];
  /** True when the provider's own DNS hosts the zone; null when unknown. */
  hostedByProvider: boolean | null;
};

/**
 * The registrar half: portfolio discovery and delegation. A DNS-only provider
 * implements none of this and its descriptor omits the registrar adapter.
 */
export interface RegistrarAdapter {
  authenticate(): Promise<AuthCheck>;
  listDomains(): Promise<RegistrarDomain[]>;
  getDelegation(domain: string): Promise<DelegationState>;
  updateNameservers?(domain: string, nameservers: string[]): Promise<void>;
}

/** A record as the provider holds it, with whatever identity the provider uses. */
export type ProviderRecord = NormalizedRecord & {
  /** The provider's own identifier, when it issues one. */
  externalId: string | null;
};

export type ZoneRef = { domain: string };

/** Why a write failed or a record was refused — surfaced verbatim to the user. */
export type ProviderWriteResult = { ok: boolean; detail: string; refused?: { name: string; type: string; reason: string }[] };

/**
 * The authoritative-DNS half. A provider either replaces whole zones
 * (`wholeZoneWrites`) or supports granular record operations — never both
 * silently: capabilities declare which, and the engine refuses the other.
 */
export interface DnsZoneAdapter {
  capabilities(): ProviderCapabilities;
  listRecords(zone: ZoneRef): Promise<ProviderRecord[]>;
  writeZone?(zone: ZoneRef, desired: ProviderRecord[]): Promise<ProviderWriteResult>;
  createRecord?(zone: ZoneRef, record: NormalizedRecord): Promise<ProviderWriteResult>;
  updateRecord?(zone: ZoneRef, record: ProviderRecord): Promise<ProviderWriteResult>;
  deleteRecord?(zone: ZoneRef, record: ProviderRecord): Promise<ProviderWriteResult>;
}

/**
 * The infrastructure half: what the deployment targets actually look like as
 * seen from the provider side. The engine refuses to invent endpoints.
 */
export interface InfrastructureAdapter {
  listPublicEndpoints(): Promise<{ kind: "ipv4" | "ipv6" | "hostname"; value: string; verified: boolean; detail: string }[]>;
}

/** A provider descriptor: identity, capability declaration, adapter factory. */
export type ProviderDescriptor = {
  id: string;
  category: ProviderCategory;
  displayName: string;
  /** The provider's own DNS capability declaration, when it hosts zones. */
  capabilities?: ProviderCapabilities;
  authFields: { name: string; label: string; secret: boolean; required: boolean; help?: string }[];
  sandboxAvailable: boolean;
  /**
   * Builds live adapters from opened credentials. The engine owns credential
   * storage and sealing; adapters receive plaintext credentials in memory
   * only, and never persist or log them.
   */
  connect: (credentials: Record<string, string>, sandbox: boolean) => Promise<{
    registrar?: RegistrarAdapter;
    dns?: DnsZoneAdapter;
    infrastructure?: InfrastructureAdapter;
  } | null>;
  /** True when the credentials work; one cheap authenticated read. */
  validate: (credentials: Record<string, string>, sandbox: boolean) => Promise<AuthCheck>;
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const registry = new Map<string, ProviderDescriptor>();

export function registerProvider(descriptor: ProviderDescriptor): void {
  if (registry.has(descriptor.id)) throw new Error(`Provider ${descriptor.id} is already registered`);
  registry.set(descriptor.id, descriptor);
}

export function getProvider(id: string): ProviderDescriptor | null {
  return registry.get(id) ?? null;
}

export function listProviders(): ProviderDescriptor[] {
  return [...registry.values()];
}

/** The provider-neutral shape API responses show: capabilities, never credentials. */
export function describeProvider(descriptor: ProviderDescriptor) {
  return {
    id: descriptor.id,
    category: descriptor.category,
    displayName: descriptor.displayName,
    sandboxAvailable: descriptor.sandboxAvailable,
    authFields: descriptor.authFields.map((field) => ({ name: field.name, label: field.label, secret: field.secret, required: field.required, help: field.help ?? null })),
  };
}

// ---------------------------------------------------------------------------
// Discovery confidence
// ---------------------------------------------------------------------------

/**
 * How strongly the engine believes a zone is manageable through a connected
 * provider. Registrar identity is NOT authoritative control: a domain can be
 * registered at one company and hosted on any other DNS. Every answer here
 * carries its evidence so the UI can show why.
 */
export type DetectionConfidence = "confirmed" | "highly-likely" | "inferred" | "unknown" | "unsupported";

export type DiscoveryEvidence = { source: string; detail: string };

export type ZoneClassification = {
  /** unknown | provider-dns | thirdparty | custom | parked */
  dnsType: "unknown" | "provider-dns" | "thirdparty" | "custom" | "parked";
  confidence: DetectionConfidence;
  evidence: DiscoveryEvidence[];
  /** The observed nameserver hostnames, verbatim. */
  nameservers: string[];
  /** Whether the connected provider's own DNS hosts this zone, when known. */
  hostedByProvider: boolean | null;
  /** Why the zone cannot be managed here, when that is the answer. */
  unsupportedReason: string | null;
};
