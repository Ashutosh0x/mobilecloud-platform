"use client";

import { FormEvent, useEffect, useState } from "react";
import { request, useCloud } from "@/lib/store";
import { Select } from "@/components/Select";

/**
 * The DNS control center.
 *
 * Provider-neutral by construction: every provider name the UI shows comes
 * from the registry catalog, never from a hardcoded string. Publication is
 * always previewed before it is executed, and every state the UI renders —
 * stored locally, provider-confirmed, drifted, propagated — is a state the
 * server actually measured.
 */

type ProviderCatalogEntry = {
  id: string;
  category: string;
  displayName: string;
  sandboxAvailable: boolean;
  authFields: { name: string; label: string; secret: boolean; required: boolean; help: string | null }[];
  capabilities: {
    writableRecordTypes: string[];
    wholeZoneWrites: boolean;
    granularUpdates: boolean;
    nameserverManagement: boolean;
    domainDiscovery: boolean;
    minTtlSeconds: number;
    maxTtlSeconds: number;
    rateLimitNote: string | null;
  } | null;
};

type Connection = {
  id: string;
  provider: string;
  providerName: string;
  label: string;
  sandbox: boolean;
  lastCheckedAt: number | null;
  lastError: string | null;
};

type ZoneSummary = {
  id: string;
  name: string;
  policy: string;
  dnsType: string;
  providerName: string | null;
  lastSyncAt: number | null;
  lastPublishAt: number | null;
  recordCounts: { total: number; published: number; pending: number; failed: number };
};

type RecordRow = {
  id: string;
  zoneId: string;
  type: string;
  name: string;
  value: string;
  ttl: number;
  country: string | null;
  priority: number;
  origin: string;
  publishState: string;
  lastError: string | null;
};

type Overview = {
  providers: ProviderCatalogEntry[];
  connections: Connection[];
  zones: ZoneSummary[];
  records: RecordRow[];
  totals: { published: number; pending: number; failed: number; connections: number };
  authority: string;
};

type Classification = {
  domain: string;
  dnsType: string;
  confidence: string;
  nameservers: string[];
  hostedByProvider: boolean | null;
  unsupportedReason: string | null;
  evidence: { source: string; detail: string }[];
  registrar: { nameservers: string[]; hostedByProvider: boolean | null } | null;
};

type PublishPreview = {
  zoneId: string;
  domain: string;
  providerName: string | null;
  mode: string;
  preserve: { name: string; type: string; value: string; ttl: number }[];
  publish: { name: string; type: string; value: string; ttl: number; priority?: number }[];
  refused: { name: string; type: string; reason: string }[];
  conflicts: { name: string; type: string; reason: string }[];
  warnings: string[];
  canPublish: boolean;
  blockReason: string | null;
};

type PropagationReport = {
  domain: string;
  nameservers: string[];
  checkedAt: number;
  note: string;
  records: {
    name: string;
    type: string;
    expected: string;
    status: string;
    authoritative: { server: string; match: boolean; value: string | null; latencyMs: number | null; error: string | null }[];
    resolvers: { name: string; server: string; match: boolean; value: string | null; error: string | null }[];
  }[];
};

const RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "CAA", "SRV", "ALIAS"];

function stateBadge(state: string) {
  if (state === "published") return <span className="badge ok">provider-confirmed</span>;
  if (state === "pending") return <span className="badge warn">pending</span>;
  if (state === "failed" || state === "mismatch") return <span className="badge bad">attention</span>;
  return <span className="badge">local only</span>;
}

export function DnsHubView() {
  const { setToast } = useCloud();
  const [data, setData] = useState<Overview | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Provider connect form
  const [providerId, setProviderId] = useState("");
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [sandbox, setSandbox] = useState(true);

  // Domain connect flow
  const [domainInput, setDomainInput] = useState("");
  const [classification, setClassification] = useState<Classification | null>(null);

  // Record form
  const [zoneId, setZoneId] = useState("");
  const [recordType, setRecordType] = useState("A");
  const [recordName, setRecordName] = useState("@");
  const [recordValue, setRecordValue] = useState("");
  const [recordTtl, setRecordTtl] = useState("300");
  const [recordPriority, setRecordPriority] = useState("10");
  const [recordCountry, setRecordCountry] = useState("");

  // Actions
  const [preview, setPreview] = useState<PublishPreview | null>(null);
  const [propagation, setPropagation] = useState<PropagationReport | null>(null);
  const [changes, setChanges] = useState<{ id: string; zoneId: string; action: string; detail: Record<string, unknown>; at: number }[]>([]);

  // Deployment helper
  const [deployDomain, setDeployDomain] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [deployHostnames, setDeployHostnames] = useState("@, www");
  const [deployPreview, setDeployPreview] = useState<{
    domain: string;
    endpoint: string;
    records: { name: string; type: string; value: string; ttl: number; rationale: string }[];
    conflicts: { name: string; type: string; reason: string }[];
    warnings: string[];
    zoneId: string | null;
  } | null>(null);
  const [detected, setDetected] = useState<{ kind: string; value: string; detail: string }[] | null>(null);

  async function reload() {
    const next = await request("dns/overview") as Overview;
    setData(next);
  }

  useEffect(() => {
    reload().catch((reason) => setFatal(reason instanceof Error ? reason.message : "The control plane is unreachable."));
  }, []);

  async function act(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (reason) {
      setToast(reason instanceof Error ? reason.message : "The request failed");
    } finally {
      setBusy(null);
    }
  }

  const provider = data?.providers.find((entry) => entry.id === providerId) ?? null;

  async function onConnect(event: FormEvent) {
    event.preventDefault();
    if (!providerId) return;
    await act("connect", async () => {
      const result = await request("dns/providers/connect", {
        method: "POST",
        body: JSON.stringify({ provider: providerId, label: provider?.displayName ?? providerId, credentials, sandbox }),
      }) as { validated: boolean; detail: string };
      setToast(result.detail);
      if (result.validated) {
        setCredentials({});
        await reload();
      }
    });
  }

  async function onDiscover(event: FormEvent) {
    event.preventDefault();
    await act("discover", async () => {
      const result = await request("dns/domains/discover", {
        method: "POST",
        body: JSON.stringify({ domain: domainInput, connectionId: data?.connections[0]?.id ?? null }),
      }) as Classification;
      setClassification(result);
    });
  }

  async function onImport() {
    await act("import", async () => {
      const result = await request("dns/domains/import", {
        method: "POST",
        body: JSON.stringify({ domain: domainInput, connectionId: data?.connections[0]?.id ?? null }),
      }) as { imported: number; confirmed: number; skipped: { name: string; type: string; reason: string }[]; detail?: string };
      const skippedNote = result.skipped.length ? ` ${result.skipped.length} provider-specific record(s) were left at the provider.` : "";
      setToast(result.detail ? `${result.detail}` : `Imported ${result.imported} new record(s), confirmed ${result.confirmed}.${skippedNote}`);
      setClassification(null);
      setDomainInput("");
      await reload();
    });
  }

  async function onSaveRecord(event: FormEvent) {
    event.preventDefault();
    if (!zoneId) { setToast("Choose a zone for the record."); return; }
    await act("record", async () => {
      await request("dns/records", {
        method: "POST",
        body: JSON.stringify({
          zoneId, type: recordType, name: recordName, value: recordValue,
          ttl: Number(recordTtl) || 300,
          ...(recordType === "MX" || recordType === "SRV" ? { priority: Number(recordPriority) || 0 } : {}),
          ...(recordCountry ? { country: recordCountry } : {}),
        }),
      });
      setToast("Record stored locally. Publish the zone to send it to the provider.");
      setRecordValue("");
      await reload();
    });
  }

  async function openPreview(zone: ZoneSummary) {
    await act(`preview-${zone.id}`, async () => {
      const result = await request(`dns/zones/${zone.id}/publish-preview`, { method: "POST", body: "{}" }) as PublishPreview;
      setPreview(result);
    });
  }

  async function onPublish() {
    if (!preview) return;
    await act("publish", async () => {
      const result = await request(`dns/zones/${preview.zoneId}/publish`, { method: "POST", body: "{}" }) as { ok: boolean; detail: string };
      setToast(result.detail);
      setPreview(null);
      await reload();
    });
  }

  async function onPropagation(zone: ZoneSummary) {
    await act(`propagation-${zone.id}`, async () => {
      const result = await request(`dns/zones/${zone.id}/propagation`, { method: "POST", body: "{}" }) as PropagationReport;
      setPropagation(result);
    });
  }

  async function detectEndpoints() {
    await act("detect", async () => {
      const result = await request("dns/detect-endpoints") as { detected: { kind: string; value: string; detail: string }[] };
      setDetected(result.detected);
      if (result.detected[0]) setEndpoint(result.detected[0].value);
    });
  }

  async function onDeployPreview(event: FormEvent) {
    event.preventDefault();
    await act("deploy-preview", async () => {
      const result = await request("dns/deploy-preview", {
        method: "POST",
        body: JSON.stringify({ domain: deployDomain, endpoint, hostnames: deployHostnames.split(",").map((entry) => entry.trim()).filter(Boolean) }),
      }) as { domain: string; endpoint: string; records: { name: string; type: string; value: string; ttl: number; rationale: string }[]; conflicts: { name: string; type: string; reason: string }[]; warnings: string[]; zoneId: string | null };
      setDeployPreview(result);
    });
  }

  async function onDeployApply() {
    if (!deployPreview) return;
    await act("deploy-apply", async () => {
      await request("dns/deploy-apply", {
        method: "POST",
        body: JSON.stringify({ domain: deployPreview.domain, records: deployPreview.records }),
      });
      setToast("Recommended records stored as pending. Review and publish the zone to apply them.");
      setDeployPreview(null);
      await reload();
    });
  }

  async function loadChanges() {
    await act("changes", async () => {
      const result = await request("dns/changes") as { changes: { id: string; zoneId: string; action: string; detail: Record<string, unknown>; at: number }[] };
      setChanges(result.changes);
    });
  }

  if (fatal) return <p className="banner bad">{fatal}</p>;
  if (!data) return <p className="skeleton" aria-busy="true" />;

  return (
    <>
      <header className="page-head"><div><h2>DNS</h2><p>{data.authority}</p></div></header>

      <article className="panel">
        <h3>Control plane</h3>
        <div className="stat-row">
          <div><div className="stat">{data.totals.connections}</div><div className="sub">provider connections</div></div>
          <div><div className="stat">{data.zones.length}</div><div className="sub">managed zones</div></div>
          <div><div className="stat">{data.totals.published}</div><div className="sub">provider-confirmed records</div></div>
          <div><div className="stat">{data.totals.pending}</div><div className="sub">pending publication</div></div>
          <div><div className="stat">{data.totals.failed}</div><div className="sub">need attention</div></div>
        </div>
      </article>

      <article className="panel">
        <h3>Provider connections</h3>
        {data.connections.map((connection) => (
          <div key={connection.id} className="list-row">
            <div>
              <div className="name">{connection.providerName} — {connection.label}</div>
              <div className="sub">
                {connection.sandbox ? "sandbox · " : "production · "}
                {connection.lastError ? `last check failed: ${connection.lastError}` : connection.lastCheckedAt ? `checked ${new Date(connection.lastCheckedAt).toLocaleString()}` : "not checked yet"}
              </div>
            </div>
            <div className="row-actions">
              <button
                className="ghost" type="button" disabled={busy !== null}
                onClick={() => void act(`test-${connection.id}`, async () => {
                  const result = await request(`dns/providers/${connection.id}/test`, { method: "POST", body: "{}" }) as { ok: boolean; detail: string };
                  setToast(result.detail);
                  await reload();
                })}
              >
                Test
              </button>
              <button
                className="ghost" type="button" disabled={busy !== null}
                onClick={() => void act(`disconnect-${connection.id}`, async () => {
                  await request(`dns/providers/${connection.id}`, { method: "DELETE" });
                  setToast("Connection removed. Zones it served stay stored locally.");
                  await reload();
                })}
              >
                Disconnect
              </button>
            </div>
          </div>
        ))}
        {data.connections.length === 0 && <p className="empty">No provider is connected yet. Connect a registrar or DNS host below to enable discovery and publishing.</p>}

        <form onSubmit={onConnect}>
          <div className="form-row">
            <Select
              ariaLabel="Provider"
              value={providerId}
              placeholder="Choose a provider…"
              options={data.providers.map((entry) => ({ value: entry.id, label: `${entry.displayName} (${entry.category})` }))}
              onValueChange={(next) => { setProviderId(next); setCredentials({}); }}
            />
            <label className="checkbox-row">
              <input type="checkbox" checked={sandbox} onChange={(e) => setSandbox(e.target.checked)} />
              Sandbox
            </label>
            <button className="primary" type="submit" disabled={busy !== null || !providerId}>
              {busy === "connect" ? "Connecting…" : "Connect"}
            </button>
          </div>
          {provider && (
            <div className="form-row">
              {provider.authFields.map((field) => (
                <input
                  key={field.name}
                  aria-label={field.label}
                  placeholder={field.label}
                  required={field.required}
                  type={field.secret ? "password" : "text"}
                  value={credentials[field.name] ?? ""}
                  onChange={(e) => setCredentials((current) => ({ ...current, [field.name]: e.target.value }))}
                />
              ))}
            </div>
          )}
          {provider?.capabilities && (
            <p className="sub">
              Writes {provider.capabilities.writableRecordTypes.join(", ")} · {"whole-zone" + (provider.capabilities.wholeZoneWrites ? " " : "no ")}replacement semantics
              {provider.capabilities.rateLimitNote ? ` · ${provider.capabilities.rateLimitNote}` : ""}
            </p>
          )}
        </form>
      </article>

      <article className="panel">
        <h3>Connect a domain</h3>
        <p className="sub">Discover the domain's authoritative nameservers, classify its DNS hosting, and import the records the provider already serves.</p>
        <form onSubmit={onDiscover}>
          <div className="form-row">
            <input aria-label="Domain" placeholder="example.com" value={domainInput} onChange={(e) => setDomainInput(e.target.value)} required />
            <button className="primary" type="submit" disabled={busy !== null}>
              {busy === "discover" ? "Discovering…" : "Discover"}
            </button>
            {classification && (
              <button className="ghost" type="button" disabled={busy !== null} onClick={() => void onImport()}>
                {busy === "import" ? "Importing…" : "Import this domain"}
              </button>
            )}
          </div>
        </form>
        {classification && (
          <div className="list-row">
            <div>
              <div className="name">
                {classification.domain} · {classification.dnsType}
                {classification.confidence === "confirmed" && <span className="badge ok">confirmed</span>}
                {classification.confidence === "highly-likely" && <span className="badge">highly likely</span>}
                {classification.confidence === "inferred" && <span className="badge warn">inferred</span>}
                {classification.confidence === "unknown" && <span className="badge warn">unknown</span>}
              </div>
              <div className="sub">
                {classification.nameservers.length ? `Nameservers: ${classification.nameservers.join(", ")}` : "No nameservers observed"}
                {classification.hostedByProvider === true ? " · hosted on the connected provider's DNS" : classification.hostedByProvider === false ? " · hosted elsewhere" : ""}
              </div>
              {classification.unsupportedReason && <div className="sub">{classification.unsupportedReason}</div>}
              {classification.evidence.map((entry, index) => (
                <div key={index} className="sub">{entry.source}: {entry.detail}</div>
              ))}
            </div>
          </div>
        )}
      </article>

      <form className="panel" onSubmit={onSaveRecord}>
        <h3>Record</h3>
        <div className="form-row">
          <Select
            ariaLabel="Zone"
            value={zoneId}
            placeholder="Zone"
            required
            options={data.zones.map((zone) => ({ value: zone.id, label: zone.name }))}
            onValueChange={setZoneId}
          />
          <div className="record-type-row" role="group" aria-label="Record type">
            <span className="type-label">Type</span>
            <div className="seg compact">
              {RECORD_TYPES.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={recordType === item ? "on" : ""}
                  aria-pressed={recordType === item}
                  onClick={() => setRecordType(item)}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
          <input aria-label="Record name" value={recordName} onChange={(e) => setRecordName(e.target.value)} required />
          <input aria-label="Record value" placeholder={recordType === "CAA" ? '0 issue "example.org"' : recordType === "SRV" ? "10 5 8080 target" : "Value"} value={recordValue} onChange={(e) => setRecordValue(e.target.value)} required />
          <input aria-label="TTL" type="number" min={30} max={86400} value={recordTtl} onChange={(e) => setRecordTtl(e.target.value)} />
          {(recordType === "MX" || recordType === "SRV") && (
            <input aria-label="Priority" type="number" min={0} max={65535} value={recordPriority} onChange={(e) => setRecordPriority(e.target.value)} />
          )}
          <input aria-label="Country" placeholder="geo (IN)" value={recordCountry} onChange={(e) => setRecordCountry(e.target.value)} maxLength={2} />
          <button className="primary" type="submit" disabled={busy !== null}>Save record</button>
        </div>
        {data.records.map((record) => (
          <div key={record.id} className="list-row">
            <div>
              <div className="name">{record.type} {record.name} {stateBadge(record.publishState)}</div>
              <div className="sub">
                {record.value} · TTL {record.ttl}s{record.priority !== null && (record.type === "MX" || record.type === "SRV") ? ` · priority ${record.priority}` : ""}
                {record.country ? ` · geo ${record.country}` : ""} · {record.origin === "imported" ? "imported from provider" : record.origin === "recommended" ? "recommended by deploy preview" : "added here"}
                {record.lastError ? ` · ${record.lastError}` : ""}
              </div>
            </div>
            <div className="row-actions">
              <button
                className="ghost" type="button" disabled={busy !== null}
                onClick={() => void act(`delete-${record.id}`, async () => {
                  await request(`dns/records/${record.id}`, { method: "DELETE" });
                  setToast("Removed locally. A provider copy, if one exists, is left until you publish and confirm.");
                  await reload();
                })}
              >
                Delete
              </button>
            </div>
          </div>
        ))}
        {data.records.length === 0 && <p className="empty">No records yet.</p>}
      </form>

      <article className="panel">
        <h3>Zones</h3>
        {data.zones.map((zone) => (
          <div key={zone.id} className="list-row">
            <div>
              <div className="name">{zone.name}</div>
              <div className="sub">
                {zone.dnsType} · {zone.policy} · {zone.recordCounts.published}/{zone.recordCounts.total} confirmed
                {zone.recordCounts.pending > 0 ? `, ${zone.recordCounts.pending} pending` : ""}
                {zone.recordCounts.failed > 0 ? `, ${zone.recordCounts.failed} need attention` : ""}
                {zone.providerName ? ` · via ${zone.providerName}` : " · no provider linked"}
                {zone.lastPublishAt ? ` · last published ${new Date(zone.lastPublishAt).toLocaleString()}` : ""}
              </div>
            </div>
            <div className="row-actions">
              <button className="ghost" type="button" disabled={busy !== null} onClick={() => void openPreview(zone)}>Publish…</button>
              <button
                className="ghost" type="button" disabled={busy !== null}
                onClick={() => void act(`sync-${zone.id}`, async () => {
                  const result = await request(`dns/zones/${zone.id}/sync`, { method: "POST", body: "{}" }) as { confirmed: number; drift: unknown[]; unmanaged: unknown[]; localOnly: unknown[] };
                  setToast(`Sync complete: ${result.confirmed} confirmed, ${result.drift.length} drifted, ${result.localOnly.length} local-only, ${result.unmanaged.length} unmanaged at provider.`);
                })}
              >
                Sync
              </button>
              <button className="ghost" type="button" disabled={busy !== null} onClick={() => void onPropagation(zone)}>Propagation</button>
            </div>
          </div>
        ))}
        {data.zones.length === 0 && <p className="empty">No zones yet. Connect a domain above or add one directly.</p>}
      </article>

      {preview && (
        <div className="modal-back" onClick={() => setPreview(null)}>
          <div className="modal" role="dialog" aria-label="Publish preview" onClick={(event) => event.stopPropagation()}>
            <h3>Publish {preview.domain}</h3>
            <p className="sub">Mode: {preview.mode} · via {preview.providerName ?? "no provider"}</p>
            <p className="sub"><strong>Publish ({preview.publish.length}):</strong> {preview.publish.map((row) => `${row.type} ${row.name} → ${row.value}`).join("; ") || "nothing"}</p>
            <p className="sub"><strong>Preserved ({preview.preserve.length}):</strong> {preview.preserve.map((row) => `${row.type} ${row.name}`).join("; ") || "none"} — records this console did not create are never touched.</p>
            {preview.refused.length > 0 && (
              <p className="banner bad">
                Refused: {preview.refused.map((row) => `${row.type} ${row.name} — ${row.reason}`).join("; ")}
              </p>
            )}
            {preview.conflicts.length > 0 && (
              <p className="banner bad">Conflicts: {preview.conflicts.map((row) => row.reason).join("; ")}</p>
            )}
            {preview.warnings.map((warning, index) => <p key={index} className="banner">{warning}</p>)}
            {preview.blockReason && <p className="banner bad">{preview.blockReason}</p>}
            <button className="primary" type="button" disabled={!preview.canPublish || busy !== null} onClick={() => void onPublish()}>
              {busy === "publish" ? "Publishing…" : "Publish now"}
            </button>
            <button className="ghost" type="button" onClick={() => setPreview(null)}>Cancel</button>
          </div>
        </div>
      )}

      {propagation && (
        <article className="panel">
          <h3>Propagation — {propagation.domain}</h3>
          <p className="sub">{propagation.note}</p>
          <p className="sub">Authoritative servers observed: {propagation.nameservers.join(", ") || "none"}</p>
          {propagation.records.map((record, index) => (
            <div key={index} className="list-row">
              <div>
                <div className="name">{record.type} {record.name} — {record.status.replace(/-/g, " ")}</div>
                <div className="sub">Expected: {record.expected}</div>
                <div className="sub">Authoritative: {record.authoritative.map((answer) => `${answer.server}: ${answer.match ? "match" : answer.error ? `error (${answer.error})` : "no match"}`).join(" · ") || "not queried"}</div>
                <div className="sub">Resolvers: {record.resolvers.map((answer) => `${answer.name}: ${answer.match ? "match" : answer.value ? "different answer" : "no answer"}`).join(" · ")}</div>
              </div>
            </div>
          ))}
          <button className="ghost" type="button" onClick={() => setPropagation(null)}>Hide</button>
        </article>
      )}

      <article className="panel">
        <h3>Expose an application</h3>
        <p className="sub">Generate the records a deployment endpoint needs. Nothing is written until you approve the preview and publish the zone.</p>
        <form onSubmit={onDeployPreview}>
          <div className="form-row">
            <input aria-label="Domain" placeholder="example.com" value={deployDomain} onChange={(e) => setDeployDomain(e.target.value)} required />
            <input aria-label="Endpoint" placeholder="203.0.113.10 or origin.example.net" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} required />
            <input aria-label="Hostnames" placeholder="@, www" value={deployHostnames} onChange={(e) => setDeployHostnames(e.target.value)} />
            <button className="ghost" type="button" disabled={busy !== null} onClick={() => void detectEndpoints()}>
              {busy === "detect" ? "Detecting…" : "Detect this server"}
            </button>
            <button className="primary" type="submit" disabled={busy !== null}>Preview records</button>
          </div>
        </form>
        {detected && (
          <p className="sub">Detected: {detected.map((entry) => `${entry.kind} ${entry.value}`).join(", ") || "none — enter the endpoint manually"}{detected[0] ? ` — ${detected[0].detail}` : ""}</p>
        )}
        {deployPreview && (
          <div className="list-row">
            <div>
              <div className="name">Recommended records for {deployPreview.domain}</div>
              {deployPreview.records.map((record, index) => (
                <div key={index} className="sub">{record.type} {record.name} → {record.value} (TTL {record.ttl}s) — {record.rationale}</div>
              ))}
              {deployPreview.conflicts.map((conflict, index) => <div key={index} className="banner bad">{conflict.reason}</div>)}
              {deployPreview.warnings.map((warning, index) => <div key={index} className="banner">{warning}</div>)}
            </div>
            <div className="row-actions">
              <button className="primary" type="button" disabled={busy !== null || deployPreview.conflicts.length > 0} onClick={() => void onDeployApply()}>
                Store as pending
              </button>
              <button className="ghost" type="button" onClick={() => setDeployPreview(null)}>Discard</button>
            </div>
          </div>
        )}
      </article>

      <article className="panel">
        <h3>Change history</h3>
        <button className="ghost" type="button" onClick={() => void loadChanges()} disabled={busy !== null}>
          {busy === "changes" ? "Loading…" : "Load recent changes"}
        </button>
        {changes.map((change) => (
          <div key={change.id} className="list-row">
            <div>
              <div className="name">{change.action} — {new Date(change.at).toLocaleString()}</div>
              <div className="sub">{JSON.stringify(change.detail)}</div>
            </div>
          </div>
        ))}
        {changes.length > 0 && <p className="sub">Credentials never appear in this history.</p>}
      </article>

      <RoutingPreviewPanel />
      <HealthChecksPanel />
    </>
  );
}

/** Kept from the previous dashboard: internal routing decisions and HTTP probes. */
function RoutingPreviewPanel() {
  const [previewZone, setPreviewZone] = useState("");
  const [previewCountry, setPreviewCountry] = useState("");
  const [decision, setDecision] = useState<string | null>(null);
  return (
    <form className="panel" onSubmit={async (event) => {
      event.preventDefault();
      try {
        const result = await request(`dns/resolve?zone=${encodeURIComponent(previewZone)}&country=${encodeURIComponent(previewCountry)}`) as { value: string | null; reason: string };
        setDecision(result.value ? `${result.value} — ${result.reason}` : result.reason);
      } catch (reason) {
        setDecision(reason instanceof Error ? reason.message : "Resolve failed");
      }
    }}>
      <h3>Routing preview</h3>
      <p className="sub">This reads the stored A records. It does not query the public DNS and does not change any provider record.</p>
      <div className="form-row">
        <input aria-label="Preview zone" placeholder="example.com" value={previewZone} onChange={(e) => setPreviewZone(e.target.value)} required />
        <input aria-label="Preview country" placeholder="IN" value={previewCountry} onChange={(e) => setPreviewCountry(e.target.value)} maxLength={2} />
        <button className="primary" type="submit">Resolve</button>
      </div>
      {decision && <p className="banner">{decision}</p>}
    </form>
  );
}

function HealthChecksPanel() {
  const { setToast } = useCloud();
  const [checks, setChecks] = useState<{ id: string; name: string; url: string; lastStatus: number | null; lastLatencyMs: number | null; lastError: string | null }[] | null>(null);
  const [checkName, setCheckName] = useState("");
  const [checkUrl, setCheckUrl] = useState("");

  async function reload() {
    const snapshot = await request("ecosystem") as { checks: typeof checks };
    setChecks(snapshot.checks ?? []);
  }
  useEffect(() => {
    reload().catch(() => setChecks([]));
  }, []);

  return (
    <form className="panel" onSubmit={async (event: FormEvent) => {
      event.preventDefault();
      try {
        await request("health", { method: "POST", body: JSON.stringify({ name: checkName, url: checkUrl }) });
        setToast("Health check saved. It has not been probed.");
        setCheckName("");
        setCheckUrl("");
        await reload();
      } catch (reason) {
        setToast(reason instanceof Error ? reason.message : "Request failed");
      }
    }}>
      <h3>Health checks</h3>
      <div className="form-row">
        <input aria-label="Check name" placeholder="Name" value={checkName} onChange={(e) => setCheckName(e.target.value)} required />
        <input aria-label="Check URL" placeholder="https://example.com/health" value={checkUrl} onChange={(e) => setCheckUrl(e.target.value)} required />
        <button className="primary" type="submit">Save</button>
      </div>
      {(checks ?? []).map((check) => (
        <div key={check.id} className="list-row">
          <div>
            <div className="name">{check.name}</div>
            <div className="sub">{check.url} · {check.lastStatus == null ? "not probed" : `HTTP ${check.lastStatus}${check.lastLatencyMs != null ? `, ${check.lastLatencyMs} ms` : ""}`}{check.lastError ? ` · ${check.lastError}` : ""}</div>
          </div>
          <button className="ghost" type="button" onClick={() => void request(`health/${check.id}/probe`, { method: "POST", body: "{}" }).then(reload).then(() => setToast("Probe finished")).catch((reason) => setToast(reason instanceof Error ? reason.message : "Probe failed"))}>Probe</button>
        </div>
      ))}
    </form>
  );
}
