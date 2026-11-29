import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle } from "./api.ts";
import { openDb } from "./db.ts";
import { setNamecheapFetch } from "./namecheap.ts";
import { getProvider } from "./dns-providers.ts";

/**
 * The DNS control plane, end to end, against an in-memory provider.
 *
 * The fetch seam is replaced with a tiny XML-API lookalike that keeps state:
 * getHosts reads it, setHosts replaces it, and every assertion about
 * preservation runs against what the fake provider actually stored — the
 * same contract a real provider's zone follows.
 */

const root = mkdtempSync(join(tmpdir(), "mc-dnshub-"));
process.env.MOBILECLOUD_DB = join(root, "dnshub.db");
process.env.MOBILECLOUD_DATA_ROOT = root;
process.env.MOBILECLOUD_BOOTSTRAP_EMAIL = "operator@example.test";
process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD = "test-operator-password";
process.env.MOBILECLOUD_PUBLIC_ORIGIN = "https://console.example.test";

const origin = process.env.MOBILECLOUD_PUBLIC_ORIGIN;
const credentials = { email: process.env.MOBILECLOUD_BOOTSTRAP_EMAIL, password: process.env.MOBILECLOUD_BOOTSTRAP_PASSWORD };

function xmlEnvelope(commandType: string, inner: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><ApiResponse Status="OK" xmlns="http://api.namecheap.com/xml.response"><Errors /><Warnings /><RequestedCommand>namecheap.${commandType}</RequestedCommand><CommandResponse Type="namecheap.${commandType}">${inner}</CommandResponse><Server>TEST</Server><GMTTimeDifference>--5:00</GMTTimeDifference><ExecutionTime>0.01</ExecutionTime></ApiResponse>`;
}

type FakeHost = { name: string; type: string; address: string; mxPref: number; ttl: number; hostId: string };

/** The fake provider's zone for apollo.example — the only mutable state. */
const providerZone: { domain: string; hosts: FakeHost[]; failSetHosts: boolean; authFail: boolean } = {
  domain: "apollo.example",
  failSetHosts: false,
  authFail: false,
  hosts: [
    { name: "@", type: "A", address: "203.0.113.5", mxPref: 10, ttl: 1800, hostId: "101" },
    { name: "mail", type: "A", address: "203.0.113.6", mxPref: 10, ttl: 1800, hostId: "102" },
    { name: "@", type: "MX", address: "mail.apollo.example.", mxPref: 10, ttl: 1800, hostId: "103" },
    { name: "@", type: "MXE", address: "mail.apollo.example.", mxPref: 10, ttl: 1800, hostId: "104" },
  ],
};

let nextHostId = 200;

function hostsXml(hosts: FakeHost[]): string {
  return `<DomainDNSGetHostsResult Domain="${providerZone.domain}" EmailVerificationType="NONE" IsUsingOurDNS="true">` +
    hosts.map((host) =>
      `<host HostId="${host.hostId}" Name="${host.name}" Type="${host.type}" Address="${host.address}" MXPref="${host.mxPref}" TTL="${host.ttl}" AssociatedAppTitle="" FriendlyName="" IsActive="true" IsOverridable="true" IsUsingPreset="false"/>`,
    ).join("") + `</DomainDNSGetHostsResult>`;
}

/** The lookalike provider: one endpoint, XML responses, full-replacement setHosts. */
setNamecheapFetch(async (url) => {
  const params = new URL(url).searchParams;
  const command = params.get("Command") ?? "";
  if (providerZone.authFail || params.get("ApiKey") !== "test-key") {
    return { status: 200, text: async () => `<?xml version="1.0"?><ApiResponse Status="ERROR"><Errors><Error Number="2011166" >API Key is invalid or API access has not been enabled</Error></Errors></ApiResponse>` };
  }
  if (command === "namecheap.domains.getList") {
    return {
      status: 200,
      text: async () => xmlEnvelope(
        "domains.getList",
        `<DomainGetListResult><Domain ID="1" Name="apollo.example" Expires="10/09/2027" IsExpired="false" IsLocked="true" AutoRenew="true" WhoisGuard="ENABLED" IsPremium="false" IsOurDNSRecording="true"/><Domain ID="2" Name="gemini.example" Expires="11/01/2027" IsExpired="false" IsLocked="false" AutoRenew="false" WhoisGuard="NONE" IsPremium="true"/></DomainGetListResult>`,
      ),
    };
  }
  if (command === "namecheap.domains.dns.getList") {
    const domain = `${params.get("SLD")}.${params.get("TLD")}`;
    const using = domain === providerZone.domain ? "true" : "false";
    return {
      status: 200,
      text: async () => xmlEnvelope("domains.dns.getList", `<DomainDNSGetListResult Domain="${domain}" IsUsingOurDNS="${using}">${using === "true" ? '<Nameserver>dns1.registrar-servers.com</Nameserver><Nameserver>dns2.registrar-servers.com</Nameserver>' : ""}</DomainDNSGetListResult>`),
    };
  }
  if (command === "namecheap.domains.dns.getHosts") {
    return { status: 200, text: async () => xmlEnvelope("domains.dns.getHosts", hostsXml(providerZone.hosts)) };
  }
  if (command === "namecheap.domains.dns.setHosts") {
    if (providerZone.failSetHosts) {
      return { status: 200, text: async () => `<?xml version="1.0"?><ApiResponse Status="ERROR"><Errors><Error Number="2030858">The domain is not using our DNS</Error></Errors></ApiResponse>` };
    }
    const hosts: FakeHost[] = [];
    for (let n = 1; params.get(`HostName${n}`) !== null; n += 1) {
      hosts.push({
        name: params.get(`HostName${n}`)!,
        type: params.get(`RecordType${n}`)!,
        address: params.get(`Address${n}`)!,
        mxPref: Number(params.get(`MXPref${n}`) ?? 10),
        ttl: Number(params.get(`TTL${n}`) ?? 1800),
        hostId: String(nextHostId++),
      });
    }
    providerZone.hosts = hosts;
    return { status: 200, text: async () => xmlEnvelope("domains.dns.setHosts", `<DomainDNSSetHostsResult Domain="${providerZone.domain}" IsSaved="true" />`) };
  }
  return { status: 200, text: async () => `<?xml version="1.0"?><ApiResponse Status="ERROR"><Errors><Error Number="9999999">Unknown command in the fake provider: ${command}</Error></Errors></ApiResponse>` };
});

function request(path: string, method = "GET", body?: object, headers?: HeadersInit) {
  const all = new Headers(headers);
  if (body) all.set("content-type", "application/json");
  const [pathname] = path.split("?");
  return handle(new Request(`${origin}/api/${path}`, { method, headers: all, body: body && JSON.stringify(body) }), pathname.split("/"));
}

type Browser = { cookie: string; "x-mc-csrf": string };

async function login(): Promise<Browser> {
  const response = await request("auth/login", "POST", credentials, { origin });
  assert.equal(response.status, 200, `login failed: ${response.status}`);
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith("mc_session="))!.split(";")[0];
  const me = await (await request("auth/me", "GET", undefined, { cookie })).json();
  return { cookie, "x-mc-csrf": me.csrfToken as string };
}

const VALID = { provider: "namecheap", label: "Test account", sandbox: true, credentials: { apiUser: "apiuser", apiKey: "test-key", userName: "accountuser", clientIp: "127.0.0.1" } };

let browser: Browser;

test("setup: sign in and connect the provider", async () => {
  browser = await login();
  const good = await request("dns/providers/connect", "POST", VALID, browser);
  assert.equal(good.status, 201);
  const body = (await good.json()) as { validated: boolean; id: string };
  assert.equal(body.validated, true);

  // The credentials are sealed at rest: the row never contains the key.
  const db = openDb();
  const row = db.prepare("SELECT credentials_sealed FROM dns_provider_connections WHERE id = ?").get(body.id) as { credentials_sealed: string };
  assert.ok(!row.credentials_sealed.includes("test-key"), "the API key must not be stored in plaintext");
  assert.ok(row.credentials_sealed.includes("."), "the credential blob is the sealed envelope");
});

test("the provider catalog and connections expose capabilities, never credentials", async () => {
  const response = await request("dns/providers", "GET", undefined, browser);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { providers: { id: string; capabilities: { wholeZoneWrites: boolean } }[]; connections: { id: string }[] };
  const catalogued = body.providers.find((entry) => entry.id === "namecheap");
  assert.ok(catalogued, "the registered provider appears in the catalog");
  assert.equal(catalogued.capabilities?.wholeZoneWrites, true);
  assert.ok(!JSON.stringify(body).includes("test-key"), "no response may carry a credential");
});

test("connect refuses invalid credentials with the provider's own message", async () => {
  const bad = await request("dns/providers/connect", "POST", { ...VALID, label: "Bad", credentials: { ...VALID.credentials, apiKey: "wrong-key" } }, browser);
  assert.equal(bad.status, 422);
  const body = (await bad.json()) as { validated: boolean; detail: string };
  assert.equal(body.validated, false);
  assert.match(body.detail, /API Key is invalid/);
  assert.ok(!JSON.stringify(body).includes("wrong-key"), "the error must not echo the submitted key");
});

test("discovery classifies a zone from the registrar's delegation answer", async () => {
  const response = await request("dns/domains/discover", "POST", { domain: "apollo.example", connectionId: null }, browser);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { dnsType: string; confidence: string; nameservers: string[]; evidence: { source: string }[] };
  assert.equal(body.dnsType, "provider-dns");
  assert.equal(body.confidence, "confirmed");
  assert.ok(body.nameservers.includes("dns1.registrar-servers.com"));
  assert.ok(body.evidence.some((entry) => entry.source === "registrar delegation query"));
});

test("import stores the provider's records as confirmed and reports what it skipped", async () => {
  const response = await request("dns/domains/import", "POST", { domain: "apollo.example" }, browser);
  assert.equal(response.status, 201);
  const body = (await response.json()) as { zoneId: string; imported: number; confirmed: number; skipped: { type: string }[] };
  // The provider holds 4 records; MXE is provider-specific and is skipped.
  assert.equal(body.imported, 3);
  assert.equal(body.confirmed, 0);
  assert.deepEqual(body.skipped.map((row) => row.type), ["MXE"]);

  const db = openDb();
  const states = db.prepare("SELECT publish_state, origin, COUNT(*) AS n FROM dns_records WHERE zone_id = ? GROUP BY publish_state, origin").all(body.zoneId) as { publish_state: string; origin: string; n: number }[];
  const published = states.find((row) => row.publish_state === "published");
  assert.ok(published && published.n === 3, "imported records are provider-confirmed");
});

test("a second import confirms instead of duplicating", async () => {
  const response = await request("dns/domains/import", "POST", { domain: "apollo.example" }, browser);
  assert.equal(response.status, 201);
  const body = (await response.json()) as { imported: number; confirmed: number };
  assert.equal(body.imported, 0);
  assert.equal(body.confirmed, 3);
});

test("the publish preview preserves records this console did not create", async () => {
  const overview = (await (await request("dns/overview", "GET", undefined, browser)).json()) as { zones: { id: string; name: string }[] };
  const zone = overview.zones.find((entry) => entry.name === "apollo.example")!;
  const response = await request(`dns/zones/${zone.id}/publish-preview`, "POST", {}, browser);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { preserve: { type: string; value: string }[]; publish: { type: string; name: string }[]; canPublish: boolean; mode: string };
  assert.equal(body.mode, "whole-zone");
  // The provider-owned TXT is not in the local database, so it must be preserved.
  const preserved = body.preserve.find((row) => row.type === "MXE");
  assert.ok(preserved, "the provider-specific record the engine skipped at import is preserved verbatim");
  // The local A at @ matches what the provider already serves; it publishes as-is.
  assert.ok(body.publish.some((row) => row.type === "A" && row.name === "@"));
  assert.equal(body.canPublish, true);
});

test("publish writes the complete set — preserved records included — and verifies", async () => {
  const overview = (await (await request("dns/overview", "GET", undefined, browser)).json()) as { zones: { id: string; name: string }[] };
  const zone = overview.zones.find((entry) => entry.name === "apollo.example")!;

  // Add a new local record first, so the write really changes the zone.
  const added = await request("dns/records", "POST", { zoneId: zone.id, type: "AAAA", name: "@", value: "2001:db8::10", ttl: 300 }, browser);
  assert.equal(added.status, 201);

  const before = providerZone.hosts.length;
  const response = await request(`dns/zones/${zone.id}/publish`, "POST", {}, browser);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { ok: boolean; detail: string; providerRecords: number };
  assert.equal(body.ok, true, body.detail);
  // 4 provider records + 1 new = 5 submitted; the provider-owned TXT survived.
  assert.equal(providerZone.hosts.length, before + 1);
  assert.ok(providerZone.hosts.some((host) => host.type === "MXE"), "the unmanaged MXE record survived the whole-zone write");
  assert.ok(providerZone.hosts.some((host) => host.type === "AAAA" && host.address === "2001:db8::10"), "the new record reached the provider");
  assert.equal(body.providerRecords, 5);
});

test("records the provider cannot write are refused before anything is submitted", async () => {
  const overview = (await (await request("dns/overview", "GET", undefined, browser)).json()) as { zones: { id: string; name: string }[] };
  const zone = overview.zones.find((entry) => entry.name === "apollo.example")!;
  // SRV is not on the provider's writable vocabulary.
  const added = await request("dns/records", "POST", { zoneId: zone.id, type: "SRV", name: "_xmpp._tcp", value: "10 5 5222 xmpp.apollo.example" }, browser);
  assert.equal(added.status, 201, "the engine stores SRV locally even though the provider cannot write it");

  const preview = await request(`dns/zones/${zone.id}/publish-preview`, "POST", {}, browser);
  const body = (await preview.json()) as { canPublish: boolean; refused: { type: string; reason: string }[] };
  assert.equal(body.canPublish, false);
  assert.ok(body.refused.some((row) => row.type === "SRV" && /not writable/.test(row.reason)));

  const hostsBefore = providerZone.hosts.length;
  const attempt = await request(`dns/zones/${zone.id}/publish`, "POST", {}, browser);
  const attemptBody = (await attempt.json()) as { ok: boolean; detail: string };
  assert.equal(attemptBody.ok, false);
  assert.equal(providerZone.hosts.length, hostsBefore, "the provider zone is untouched by a refused publish");
});

test("CNAME coexistence is enforced at record time", async () => {
  const overview = (await (await request("dns/overview", "GET", undefined, browser)).json()) as { zones: { id: string; name: string }[] };
  const zone = overview.zones.find((entry) => entry.name === "apollo.example")!;
  const clash = await request("dns/records", "POST", { zoneId: zone.id, type: "CNAME", name: "mail", value: "other.example" }, browser);
  assert.equal(clash.status, 409, "a CNAME cannot coexist with the existing A at the same owner name");
});

test("sync detects provider-side drift and marks the record for attention", async () => {
  const overview = (await (await request("dns/overview", "GET", undefined, browser)).json()) as { zones: { id: string; name: string }[] };
  const zone = overview.zones.find((entry) => entry.name === "apollo.example")!;

  // The provider's record changed out from under this database.
  const current = providerZone.hosts.find((host) => host.type === "A" && host.name === "@")!;
  current.address = "203.0.113.99";

  const response = await request(`dns/zones/${zone.id}/sync`, "POST", {}, browser);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { drift: { kind: string; provider: string }[] };
  assert.ok(body.drift.some((row) => row.kind === "provider-differs" && row.provider === "203.0.113.99"));

  const db = openDb();
  const marked = db.prepare("SELECT publish_state FROM dns_records WHERE zone_id = ? AND type = 'A' AND name = '@'").get(zone.id) as { publish_state: string };
  assert.equal(marked.publish_state, "mismatch");
});

test("an unsupported DNS configuration is reported honestly", async () => {
  const response = await request("dns/domains/discover", "POST", { domain: "gemini.example", connectionId: null }, browser);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { dnsType: string; hostedByProvider: boolean | null; unsupportedReason: string | null };
  // gemini.example is premium and its delegation query says external DNS.
  assert.equal(body.hostedByProvider, false);
  assert.ok(body.unsupportedReason, "the classification names the limitation instead of pretending");
});

test("the connection catalog hides credentials and the registry entry is capability-declared", async () => {
  const descriptor = getProvider("namecheap");
  assert.ok(descriptor);
  assert.ok(descriptor.capabilities);
  assert.ok(!descriptor.capabilities.writableRecordTypes.includes("SRV"), "the capability declaration matches the provider's documented vocabulary");
  const catalog = await request("dns/providers", "GET", undefined, browser);
  assert.ok(!JSON.stringify(await catalog.json()).includes("wrong-key"));
});

test("dns routes require an authenticated session", async () => {
  const anonymous = await request("dns/providers/connect", "POST", VALID);
  assert.equal(anonymous.status, 401);
  const overview = await request("dns/overview", "GET");
  assert.equal(overview.status, 401);
});
