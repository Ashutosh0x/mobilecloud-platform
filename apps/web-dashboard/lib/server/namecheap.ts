import { DOMParser, Element as XmlElement } from "@xmldom/xmldom";
import {
  canWriteType,
  type AuthCheck,
  type DnsZoneAdapter,
  type ProviderCapabilities,
  type ProviderDescriptor,
  type ProviderRecord,
  type ProviderWriteResult,
  type RegistrarAdapter,
  type RegistrarDomain,
  type ZoneRef,
  REFUSAL,
} from "./dns-providers.ts";

/**
 * The Namecheap XML API adapter — vendor protocol detail behind the generic
 * provider contract in dns-providers.ts.
 *
 * Namecheap's registrar API is a GET-everything protocol: one endpoint, one
 * XML response, credentials in the query string, and `setHosts` replacing a
 * zone's *entire* record set. This module speaks that protocol and maps it
 * onto the generic shapes. Every policy decision (what to preserve, when to
 * refuse) belongs to the engine in dnshub.ts.
 *
 * Deliberate limits, straight from the provider's documentation:
 *
 *   - the API needs account access enabled and the caller's IPv4 whitelisted,
 *     so `clientIp` is part of every request and comes from configuration
 *   - responses are XML; parse failures and `<Errors>` become typed errors
 *   - zones on tiers this API cannot manage are refused, not approximated
 *   - `setHosts` accepts a fixed type vocabulary, declared in CAPABILITIES
 */

export const NAMECHEAP_SANDBOX_URL = "https://api.sandbox.namecheap.com/xml.response";
export const NAMECHEAP_PRODUCTION_URL = "https://api.namecheap.com/xml.response";

/** Record types the provider's zone-write API documents. SRV and PTR are not among them. */
export const NAMECHEAP_SET_HOSTS_TYPES = new Set([
  "A", "AAAA", "ALIAS", "CAA", "CNAME", "MX", "MXE", "NS", "TXT", "URL", "URL301", "FRAME",
]);

const CAPABILITIES: ProviderCapabilities = {
  writableRecordTypes: [...NAMECHEAP_SET_HOSTS_TYPES],
  wholeZoneWrites: true,
  granularUpdates: false,
  nameserverManagement: true,
  domainDiscovery: true,
  failoverRouting: false,
  geographicRouting: false,
  dnssec: false,
  certificateIssuance: false,
  minTtlSeconds: 60,
  maxTtlSeconds: 60_000,
  rateLimitNote: "Access is whitelisted per IPv4 address and rate limited by the provider; publish on explicit approvals.",
};

export class NamecheapError extends Error {
  number: string | null;
  status: number;
  constructor(message: string, options?: { number?: string | null; status?: number }) {
    super(message);
    this.number = options?.number ?? null;
    this.status = options?.status ?? 502;
  }
}

/** A test seam: the module's HTTP layer, replaceable with recorded fixtures. */
type FetchLike = (url: string) => Promise<{ status: number; text: () => Promise<string> }>;
let fetchOverride: FetchLike | null = null;

export function setNamecheapFetch(impl: FetchLike | null): void {
  fetchOverride = impl;
}

async function httpGet(url: string): Promise<string> {
  const doFetch = fetchOverride ?? ((target: string) => fetch(target, { signal: AbortSignal.timeout(20_000) }));
  const response = await doFetch(url);
  const body = await response.text();
  if (response.status >= 400) {
    throw new NamecheapError(`The provider API answered HTTP ${response.status}`, { status: 502 });
  }
  return body;
}

function textOf(element: XmlElement | null): string {
  return element?.textContent?.trim() ?? "";
}

function childOf(parent: XmlElement, name: string): XmlElement | null {
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as XmlElement).tagName === name) return node as XmlElement;
  }
  return null;
}

function childrenOf(parent: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as XmlElement).tagName === name) found.push(node as XmlElement);
  }
  return found;
}

/** Parses one API response envelope, or throws the documented error shape. */
function parseEnvelope(body: string): XmlElement {
  let parsed: ReturnType<DOMParser["parseFromString"]>;
  try {
    parsed = new DOMParser().parseFromString(body, "text/xml");
  } catch {
    throw new NamecheapError("The provider returned a response that is not valid XML");
  }
  const root = parsed.documentElement;
  if (!root || root.tagName !== "ApiResponse") {
    throw new NamecheapError("The provider returned an unexpected response shape");
  }
  if (root.getAttribute("Status") === "ERROR") {
    const errors = childOf(root, "Errors");
    const first = errors ? childrenOf(errors, "Error")[0] : null;
    const number = first?.getAttribute("Number") ?? null;
    const detail = textOf(first) || "The provider rejected the request";
    // 2011166 / 2010329: invalid credentials or disabled API access —
    // configuration problems, not outages.
    const status = number === "2011166" || number === "2010329" ? 400 : 502;
    throw new NamecheapError(detail, { number, status });
  }
  const commandResponse = childOf(root, "CommandResponse");
  if (!commandResponse) throw new NamecheapError("The provider response has no command result");
  return commandResponse;
}

// ---------------------------------------------------------------------------
// In-memory credentials. The engine owns storage and sealing; these values
// exist only while a request URL is being built and are never logged.
// ---------------------------------------------------------------------------

export type ApiCredentials = {
  apiUser: string;
  apiKey: string;
  userName: string;
  clientIp: string;
  sandbox: boolean;
};

function requestUrl(credentials: ApiCredentials, command: string, params: Record<string, string | number>): string {
  const base = credentials.sandbox ? NAMECHEAP_SANDBOX_URL : NAMECHEAP_PRODUCTION_URL;
  const query = new URLSearchParams({
    ApiUser: credentials.apiUser,
    ApiKey: credentials.apiKey,
    UserName: credentials.userName,
    ClientIp: credentials.clientIp,
    Command: command,
    ...Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)])),
  });
  return `${base}?${query.toString()}`;
}

/** Runs one command and returns its CommandResponse element. */
export async function namecheapCommand(
  credentials: ApiCredentials,
  command: string,
  params: Record<string, string | number> = {},
): Promise<XmlElement> {
  const body = await httpGet(requestUrl(credentials, command, params));
  return parseEnvelope(body);
}

// ---------------------------------------------------------------------------
// Protocol-level operations
// ---------------------------------------------------------------------------

export type DiscoveredDomain = {
  name: string;
  expires: string | null;
  locked: boolean;
  autoRenew: boolean;
  whoisGuard: string | null;
  isPremium: boolean;
};

function splitDomain(domain: string): { sld: string; tld: string } {
  const clean = domain.trim().toLowerCase().replace(/\.$/, "");
  const dot = clean.lastIndexOf(".");
  if (dot <= 0) throw new NamecheapError(`${domain} is not a registrable domain`, { status: 400 });
  return { sld: clean.slice(0, dot), tld: clean.slice(dot + 1) };
}

/** The page-by-page domain portfolio. The provider caps PageSize at 100. */
export async function listDomainsRaw(credentials: ApiCredentials, maxPages = 10): Promise<DiscoveredDomain[]> {
  const found: DiscoveredDomain[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await namecheapCommand(credentials, "namecheap.domains.getList", { Page: page, PageSize: 100 });
    const result = childOf(response, "DomainGetListResult");
    const domains = result ? childrenOf(result, "Domain") : [];
    for (const domain of domains) {
      found.push({
        name: domain.getAttribute("Name")?.toLowerCase() ?? "",
        expires: domain.getAttribute("Expires") ?? null,
        locked: domain.getAttribute("IsLocked") === "true",
        autoRenew: domain.getAttribute("AutoRenew") === "true",
        whoisGuard: domain.getAttribute("WhoisGuard") ?? null,
        isPremium: domain.getAttribute("IsPremium") === "true",
      });
    }
    if (domains.length < 100) break;
  }
  return found.filter((domain) => domain.name);
}

export async function domainNameservers(credentials: ApiCredentials, domain: string): Promise<{ hostedByProvider: boolean | null; nameservers: string[] }> {
  const { sld, tld } = splitDomain(domain);
  const response = await namecheapCommand(credentials, "namecheap.domains.dns.getList", { SLD: sld, TLD: tld });
  const result = childOf(response, "DomainDNSGetListResult");
  if (!result) return { hostedByProvider: null, nameservers: [] };
  const nameservers = childrenOf(result, "Nameserver").map((ns) => textOf(ns).toLowerCase().replace(/\.$/, "")).filter(Boolean);
  const attr = result.getAttribute("IsUsingOurDNS");
  return { hostedByProvider: attr === null ? null : attr === "true", nameservers };
}

export type ProviderHost = {
  hostId: string | null;
  name: string;
  type: string;
  address: string;
  mxPref: number;
  ttl: number;
};

/** The complete current record set at the provider — the input a whole-zone write must preserve. */
export async function getHosts(credentials: ApiCredentials, domain: string): Promise<ProviderHost[]> {
  const { sld, tld } = splitDomain(domain);
  const response = await namecheapCommand(credentials, "namecheap.domains.dns.getHosts", { SLD: sld, TLD: tld });
  const result = childOf(response, "DomainDNSGetHostsResult");
  if (!result) return [];
  return childrenOf(result, "host").map((host) => ({
    hostId: host.getAttribute("HostId") ?? null,
    name: host.getAttribute("Name") ?? "@",
    type: (host.getAttribute("Type") ?? "").toUpperCase(),
    address: host.getAttribute("Address") ?? "",
    mxPref: Number(host.getAttribute("MXPref") ?? 10),
    ttl: Number(host.getAttribute("TTL") ?? 1800),
  }));
}

export type HostInput = { name: string; type: string; address: string; mxPref?: number; ttl?: number };

/** Replaces the provider record set. The caller must hand over the complete desired set. */
export async function setHosts(credentials: ApiCredentials, domain: string, hosts: HostInput[]): Promise<void> {
  if (!hosts.length) throw new NamecheapError("Refusing to submit an empty record set to the provider", { status: 400 });
  const { sld, tld } = splitDomain(domain);
  const params: Record<string, string | number> = { SLD: sld, TLD: tld };
  hosts.forEach((host, index) => {
    const n = index + 1;
    params[`HostName${n}`] = host.name;
    params[`RecordType${n}`] = host.type;
    params[`Address${n}`] = host.address;
    params[`MXPref${n}`] = String(host.mxPref ?? 10);
    params[`TTL${n}`] = String(host.ttl ?? 1800);
  });
  const response = await namecheapCommand(credentials, "namecheap.domains.dns.setHosts", params);
  const result = childOf(response, "DomainDNSSetHostsResult");
  if (!result || result.getAttribute("IsSaved") !== "true") {
    throw new NamecheapError("The provider did not confirm the record set was saved");
  }
}

export async function setDefaultNameservers(credentials: ApiCredentials, domain: string): Promise<void> {
  const { sld, tld } = splitDomain(domain);
  const response = await namecheapCommand(credentials, "namecheap.domains.dns.setDefault", { SLD: sld, TLD: tld });
  if (!childOf(response, "DomainDNSSetDefaultResult")) throw new NamecheapError("The provider did not confirm the nameserver change");
}

export async function setCustomNameservers(credentials: ApiCredentials, domain: string, nameservers: string[]): Promise<void> {
  const { sld, tld } = splitDomain(domain);
  const params: Record<string, string | number> = { SLD: sld, TLD: tld };
  nameservers.forEach((ns, index) => { params[`Nameserver${index + 1}`] = ns; });
  const response = await namecheapCommand(credentials, "namecheap.domains.dns.setCustom", params);
  if (!childOf(response, "DomainDNSSetCustomResult")) throw new NamecheapError("The provider did not confirm the nameserver change");
}

// ---------------------------------------------------------------------------
// The generic contract
// ---------------------------------------------------------------------------

/** The provider expects relative labels with "@" for the apex; wildcards pass through. */
function toProviderName(name: string, domain: string): string {
  const clean = name.trim().toLowerCase().replace(/\.$/, "");
  if (clean === "@" || clean === domain) return "@";
  if (clean.endsWith(`.${domain}`)) return clean.slice(0, -(domain.length + 1));
  return clean;
}

function fromProviderName(name: string): string {
  const clean = (name || "@").trim().toLowerCase();
  return clean === "@" ? "@" : clean.replace(/\.$/, "");
}

/** TTLs outside the provider's documented window are clamped, never dropped. */
function clampTtl(ttl: number): number {
  return Math.min(CAPABILITIES.maxTtlSeconds, Math.max(CAPABILITIES.minTtlSeconds, ttl));
}

function buildRegistrar(credentials: ApiCredentials): RegistrarAdapter {
  return {
    async authenticate(): Promise<AuthCheck> {
      try {
        await namecheapCommand(credentials, "namecheap.domains.getList", { Page: 1, PageSize: 1 });
        return { ok: true, detail: "Credentials accepted by the provider." };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : "The provider rejected the credentials." };
      }
    },
    async listDomains(): Promise<RegistrarDomain[]> {
      const raw = await listDomainsRaw(credentials);
      return raw.map((domain) => ({
        name: domain.name,
        expiresAt: domain.expires,
        locked: domain.locked,
        autoRenew: domain.autoRenew,
        // The premium flag refines DNS classification; it is tier data, not
        // control data — the delegation query decides manageability.
        tier: domain.isPremium ? "premium" : null,
      }));
    },
    async getDelegation(domain: string) {
      const state = await domainNameservers(credentials, domain);
      return { nameservers: state.nameservers, hostedByProvider: state.hostedByProvider };
    },
    async updateNameservers(domain: string, nameservers: string[]): Promise<void> {
      // Two shapes, two commands: an empty list means "back to the provider's
      // own DNS"; anything else is an explicit custom delegation.
      if (!nameservers.length) await setDefaultNameservers(credentials, domain);
      else await setCustomNameservers(credentials, domain, nameservers);
    },
  };
}

function buildDnsZoneAdapter(credentials: ApiCredentials): DnsZoneAdapter {
  return {
    capabilities: () => CAPABILITIES,
    async listRecords(zone: ZoneRef): Promise<ProviderRecord[]> {
      const hosts = await getHosts(credentials, zone.domain);
      return hosts.map((host) => ({
        externalId: host.hostId,
        name: fromProviderName(host.name),
        type: host.type,
        value: host.address,
        ttl: host.ttl,
        ...(host.type === "MX" ? { priority: host.mxPref } : {}),
      }));
    },
    async writeZone(zone: ZoneRef, desired: ProviderRecord[]): Promise<ProviderWriteResult> {
      const refused: { name: string; type: string; reason: string }[] = [];
      const writable: HostInput[] = [];
      for (const record of desired) {
        if (!canWriteType(CAPABILITIES, record.type)) {
          refused.push({ name: record.name, type: record.type, reason: `${record.type} records are not writable through this provider's zone API.` });
          continue;
        }
        if (record.type === "MX" && record.priority === undefined) {
          refused.push({ name: record.name, type: record.type, reason: "An MX record needs a priority." });
          continue;
        }
        writable.push({
          name: toProviderName(record.name, zone.domain),
          type: record.type,
          address: record.value,
          mxPref: record.priority ?? 10,
          ttl: clampTtl(record.ttl),
        });
      }
      if (refused.length) {
        return { ok: false, detail: "The change set contains records this provider cannot write; nothing was submitted.", refused };
      }
      if (!writable.length) {
        return { ok: false, detail: REFUSAL.wholeZoneOnly };
      }
      try {
        await setHosts(credentials, zone.domain, writable);
        return { ok: true, detail: `Submitted ${writable.length} records as one full-zone write.` };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : "The provider refused the zone write." };
      }
    },
  };
}

function connectionFromCredentials(input: Record<string, string>, sandbox: boolean): ApiCredentials | null {
  const apiUser = (input.apiUser ?? "").trim();
  const apiKey = (input.apiKey ?? "").trim();
  const userName = (input.userName ?? "").trim();
  const clientIp = (input.clientIp ?? "").trim();
  if (!apiUser || !apiKey || !userName || !clientIp) return null;
  return { apiUser, apiKey, userName, clientIp, sandbox };
}

/** The registry entry. Adapters are built from opened, in-memory credentials. */
export const namecheapProvider: ProviderDescriptor = {
  id: "namecheap",
  category: "registrar",
  displayName: "Namecheap",
  capabilities: CAPABILITIES,
  sandboxAvailable: true,
  authFields: [
    { name: "apiUser", label: "API user", secret: false, required: true },
    { name: "apiKey", label: "API key", secret: true, required: true, help: "Created in the provider's profile section; API access must be enabled there and this server's IPv4 address whitelisted." },
    { name: "userName", label: "Account user name", secret: false, required: true },
    { name: "clientIp", label: "Approved IPv4 address", secret: false, required: true, help: "The outbound IPv4 address whitelisted with the provider for this API key." },
  ],
  async connect(credentials, sandbox) {
    const parsed = connectionFromCredentials(credentials, sandbox);
    if (!parsed) return null;
    return { registrar: buildRegistrar(parsed), dns: buildDnsZoneAdapter(parsed) };
  },
  async validate(credentials, sandbox) {
    const parsed = connectionFromCredentials(credentials, sandbox);
    if (!parsed) return { ok: false, detail: "Every credential field is required." };
    return buildRegistrar(parsed).authenticate();
  },
};
