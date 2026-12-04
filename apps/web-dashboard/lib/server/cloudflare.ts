import {
  type AuthCheck,
  type DnsZoneAdapter,
  type NormalizedRecord,
  type ProviderCapabilities,
  type ProviderDescriptor,
  type ProviderRecord,
  type ProviderWriteResult,
  type ZoneRef,
} from "./dns-providers.ts";

/**
 * Cloudflare DNS v4 API adapter implementing the provider-neutral contract in
 * `dns-providers.ts`. Authenticates with scoped API Tokens (`Zone:Read`, `DNS:Edit`).
 */
export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

const WRITABLE_TYPES = ["A", "AAAA", "CAA", "CNAME", "MX", "NS", "SRV", "TXT"];

const CAPABILITIES: ProviderCapabilities = {
  writableRecordTypes: WRITABLE_TYPES,
  wholeZoneWrites: false,
  granularUpdates: true,
  nameserverManagement: false,
  domainDiscovery: true,
  failoverRouting: false,
  geographicRouting: false,
  dnssec: true,
  certificateIssuance: false,
  minTtlSeconds: 60,
  maxTtlSeconds: 86_400,
  rateLimitNote: "Cloudflare API v4 enforces 1200 requests per 5 minutes per user/token.",
};

export class CloudflareError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<{
  status: number;
  json: () => Promise<unknown>;
}>;

let fetchOverride: FetchLike | null = null;

export function setCloudflareFetch(impl: FetchLike | null): void {
  fetchOverride = impl;
}

type CfEnvelope<T> = {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: T;
};

async function cfRequest<T>(token: string, path: string, method = "GET", body?: unknown): Promise<T> {
  const impl = fetchOverride ?? ((url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }));
  const res = await impl(`${CLOUDFLARE_API_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null) as CfEnvelope<T> | null;
  if (res.status >= 400 || !payload?.success) {
    const errMsg = payload?.errors?.[0]?.message ?? `Cloudflare API answered HTTP ${res.status}`;
    throw new CloudflareError(errMsg, res.status >= 400 && res.status < 500 ? res.status : 502);
  }
  return payload.result as T;
}

type CfZone = { id: string; name: string; status: string; name_servers?: string[] };
type CfRecord = { id: string; name: string; type: string; content: string; ttl: number; priority?: number };

function mapRecord(zoneName: string, rec: CfRecord): ProviderRecord {
  const cleanZone = zoneName.toLowerCase();
  const full = rec.name.toLowerCase();
  const shortName = full === cleanZone ? "@" : full.endsWith(`.${cleanZone}`) ? full.slice(0, -(cleanZone.length + 1)) : full;
  return {
    externalId: rec.id,
    name: shortName,
    type: rec.type.toUpperCase(),
    value: rec.content,
    ttl: rec.ttl === 1 ? 300 : rec.ttl,
    priority: rec.priority,
  };
}

function toCfBody(zoneDomain: string, rec: NormalizedRecord): Record<string, unknown> {
  const fqdn = rec.name === "@" ? zoneDomain : `${rec.name}.${zoneDomain}`;
  const body: Record<string, unknown> = {
    type: rec.type.toUpperCase(),
    name: fqdn,
    content: rec.value,
    ttl: rec.ttl ?? 300,
  };
  if (rec.priority !== undefined) body.priority = rec.priority;
  return body;
}

export function createCloudflareAdapter(apiToken: string): DnsZoneAdapter {
  async function resolveZoneId(zone: ZoneRef): Promise<{ id: string; name: string }> {
    const zones = await cfRequest<CfZone[]>(apiToken, `/zones?name=${encodeURIComponent(zone.domain)}`);
    const match = zones.find((z) => z.name.toLowerCase() === zone.domain.toLowerCase()) ?? zones[0];
    if (!match) throw new CloudflareError(`Cloudflare zone "${zone.domain}" not found`, 404);
    return { id: match.id, name: match.name };
  }

  return {
    capabilities: () => CAPABILITIES,
    async listRecords(zone: ZoneRef) {
      const target = await resolveZoneId(zone);
      const records = await cfRequest<CfRecord[]>(apiToken, `/zones/${encodeURIComponent(target.id)}/dns_records?per_page=200`);
      return records.map((r) => mapRecord(target.name, r));
    },
    async createRecord(zone: ZoneRef, record: NormalizedRecord): Promise<ProviderWriteResult> {
      const target = await resolveZoneId(zone);
      const saved = await cfRequest<CfRecord>(
        apiToken,
        `/zones/${encodeURIComponent(target.id)}/dns_records`,
        "POST",
        toCfBody(target.name, record),
      );
      return { ok: true, detail: `Created ${record.type.toUpperCase()} record ${saved.name} (${saved.id}) in Cloudflare.` };
    },
    async updateRecord(zone: ZoneRef, record: ProviderRecord): Promise<ProviderWriteResult> {
      const target = await resolveZoneId(zone);
      let recordId = record.externalId;
      if (!recordId) {
        const existing = await cfRequest<CfRecord[]>(apiToken, `/zones/${encodeURIComponent(target.id)}/dns_records?per_page=200`);
        const hit = existing.find((r) => {
          const mapped = mapRecord(target.name, r);
          return mapped.name.toLowerCase() === record.name.toLowerCase() && mapped.type === record.type.toUpperCase();
        });
        recordId = hit?.id ?? null;
      }
      if (!recordId) {
        return { ok: false, detail: `Cloudflare record ID missing for ${record.name} (${record.type}); refresh zone first.` };
      }
      const saved = await cfRequest<CfRecord>(
        apiToken,
        `/zones/${encodeURIComponent(target.id)}/dns_records/${encodeURIComponent(recordId)}`,
        "PUT",
        toCfBody(target.name, record),
      );
      return { ok: true, detail: `Updated ${record.type.toUpperCase()} record ${saved.name} (${saved.id}) in Cloudflare.` };
    },
    async deleteRecord(zone: ZoneRef, record: ProviderRecord): Promise<ProviderWriteResult> {
      const target = await resolveZoneId(zone);
      let recordId = record.externalId;
      if (!recordId) {
        const existing = await cfRequest<CfRecord[]>(apiToken, `/zones/${encodeURIComponent(target.id)}/dns_records?per_page=200`);
        const hit = existing.find((r) => {
          const mapped = mapRecord(target.name, r);
          return mapped.name.toLowerCase() === record.name.toLowerCase() && mapped.type === record.type.toUpperCase();
        });
        recordId = hit?.id ?? null;
      }
      if (!recordId) {
        return { ok: false, detail: `Cloudflare record ID missing for ${record.name} (${record.type}).` };
      }
      await cfRequest<{ id?: string }>(
        apiToken,
        `/zones/${encodeURIComponent(target.id)}/dns_records/${encodeURIComponent(recordId)}`,
        "DELETE",
      );
      return { ok: true, detail: `Deleted ${record.type.toUpperCase()} record ${record.name} from Cloudflare.` };
    },
  };
}

async function validateCloudflareToken(credentials: Record<string, string>): Promise<AuthCheck> {
  const token = (credentials.apiToken ?? "").trim();
  if (!token) return { ok: false, detail: "A Cloudflare API token is required." };
  try {
    const verified = await cfRequest<{ status?: string }>(token, "/user/tokens/verify");
    if (verified.status && verified.status !== "active") {
      return { ok: false, detail: `Cloudflare token status is "${verified.status}".` };
    }
    return { ok: true, detail: "Cloudflare API token verified." };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : "Cloudflare validation failed." };
  }
}

export const cloudflareProvider: ProviderDescriptor = {
  id: "cloudflare",
  category: "dns",
  displayName: "Cloudflare DNS",
  capabilities: CAPABILITIES,
  sandboxAvailable: false,
  authFields: [
    { name: "apiToken", label: "API Token", secret: true, required: true, help: "Scoped token with Zone:Read and DNS:Edit permissions." },
  ],
  async validate(credentials) {
    return validateCloudflareToken(credentials);
  },
  async connect(credentials) {
    const token = (credentials.apiToken ?? "").trim();
    if (!token) return null;
    return { dns: createCloudflareAdapter(token) };
  },
};
