"use client";

import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type { Deployment, Domain } from "@/lib/types";
import { formatBytes } from "@/lib/format";
import { useCloud } from "@/lib/store";
import { Select } from "@/components/Select";
import { PasskeyPanel } from "@/components/PasskeyPanel";
import { TotpPanel } from "@/components/TotpPanel";
import { NotificationPreferences } from "@/components/NotificationPreferences";
import { ClientTime, Duration } from "./Time";
import { DomainAnnouncer, DomainDnsCard, SignalTiles, StatusPill } from "./DomainDnsCard";
import { TimeseriesChart } from "./UiKit";
import { TrafficBoard } from "./PlatformViews";
import { GithubDeployments } from "./GithubDeployments";

function useFiltered<T>(rows: T[], pick: (row: T) => string) {
  const { state } = useCloud();
  const q = state.query.trim().toLowerCase();
  return rows.filter((row) => !q || pick(row).toLowerCase().includes(q));
}

async function run(action: () => Promise<unknown>, setToast: (m: string | null) => void, ok: string) {
  try {
    const result = await action();
    const note = result && typeof result === "object" && "note" in result && typeof result.note === "string" ? result.note : ok;
    setToast(note);
  } catch (error) {
    setToast(error instanceof Error ? error.message : "Request failed");
  }
}

/* A fast, inline mirror of the server's lib/server/domain-validation.ts. The
 * server re-validates every hostname before storing it, so this exists only to
 * give the operator feedback without a round-trip — never as the authority. */
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const RESERVED_SUFFIXES = [".local", ".localhost", ".internal", ".test", ".invalid", ".example", ".home", ".lan", ".onion"];

function hostValidationMessage(raw: string, existing: string[]): string | null {
  if (!raw.trim()) return null; // An untouched field is not yet an error.
  const host = raw.trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^\*\./, "")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  if (!host) return "Enter a hostname like app.example.com.";
  if (host.length > 253) return "A hostname cannot be longer than 253 characters.";
  if (host.includes(" ")) return "A hostname cannot contain spaces.";
  const labels = host.split(".");
  if (labels.length < 2) return "Enter a full hostname like app.example.com.";
  for (const label of labels) {
    if (!label) return "A hostname cannot contain an empty label.";
    if (label.length > 63) return "Each part must be 63 characters or fewer.";
    if (!HOST_LABEL.test(label)) return "Use letters, digits and hyphens only, and do not start or end a part with a hyphen.";
  }
  if (!/^[a-z]{2,}$/.test(labels[labels.length - 1])) return "Enter a hostname with a valid public suffix, like .com.";
  if (host === "localhost" || host === "local" || RESERVED_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
    return "That hostname is reserved and cannot be configured.";
  }
  if (existing.some((candidate) => candidate.trim().toLowerCase() === host)) return `${host} is already configured on this account.`;
  return null;
}

export function ProjectsView() {
  const { state, call, setToast } = useCloud();
  const [name, setName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [framework, setFramework] = useState("Next.js");
  const [drop, setDrop] = useState<string | null>(null);
  const rows = useFiltered(state.projects, (p) => `${p.name} ${p.framework}`);

  return (
    <>
      <header className="page-head">
        <div>
          <h2>Projects</h2>
          <p>Records stored in this server’s database. A project does not deploy by itself.</p>
        </div>
        <form className="form-row" onSubmit={(e) => {
          e.preventDefault();
          if (saving) return;
          setSaving(true);
          void run(async () => {
            const result = await call("projects", { method: "POST", body: JSON.stringify({ name, framework, repoUrl }) });
            setName((value) => value === name ? "" : value);
            setRepoUrl((value) => value === repoUrl ? "" : value);
            return result;
          }, setToast, "Project saved").finally(() => setSaving(false));
        }}>
          <input aria-label="Project name" placeholder="project-name" value={name} onChange={(e) => setName(e.target.value)} required />
          <Select
            ariaLabel="Framework"
            value={framework}
            options={["Next.js", "Vite", "Astro", "Nuxt", "Remix", "React"].map((f) => ({ value: f, label: f }))}
            onValueChange={setFramework}
          />
          <input aria-label="HTTPS repository URL (optional)" type="url" placeholder="HTTPS repository URL (optional)" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} />
          <button className="primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Create"}</button>
        </form>
      </header>
      <div className="cards">
        {rows.map((p) => {
          const last = state.deployments.find((d) => d.projectId === p.id);
          return (
            <article key={p.id} className="panel card-block">
              <div className="name">{p.name}</div>
              <div className="sub">{p.framework} · {p.target}</div>
              <p className="sub">{last ? `${last.status} · ${last.note}` : "No deployment recorded"}</p>
              <div className="form-row">
                <button className="primary" type="button" disabled={!p.repoUrl} onClick={() => run(() => call("deployments", { method: "POST", body: JSON.stringify({ projectId: p.id }) }), setToast, "Deployment request recorded")}>Request deploy</button>
                <button className="danger" type="button" onClick={() => setDrop(p.id)}>Delete</button>
              </div>
            </article>
          );
        })}
      </div>
      {rows.length === 0 && <p className="empty">No projects stored for this account.</p>}
      {drop && (
        <Confirm title="Delete this project?" body="Deployments and domain records for it are removed. Files already written are left on disk." onCancel={() => setDrop(null)} onYes={() => {
          const id = drop;
          setDrop(null);
          run(() => call(`projects/${id}`, { method: "DELETE" }, (s) => ({
            // Optimistic: hide it immediately, restore it if the server refuses.
            projects: s.projects.filter((p) => p.id !== id),
          })), setToast, "Project deleted");
        }} />
      )}
    </>
  );
}

export function DeploymentsView() {
  const { state, call, setToast } = useCloud();
  const [status, setStatus] = useState("All");
  const badges: Record<Deployment["status"], string> = { blocked: "warn", failed: "error", queued: "building", rolled_back: "info" };
  const rows = useFiltered(state.deployments, (d) => `${d.project} ${d.status} ${d.note}`).filter((d) => status === "All" || d.status === status);
  return (
    <>
      <header className="page-head">
        <div>
          <h2>Deployments</h2>
          <p>A request is stored as blocked unless a build runner accepts it. Nothing is marked ready from a timer.</p>
        </div>
        <Select
          ariaLabel="Status"
          value={status}
          options={["All", ...Object.keys(badges)].map((s) => ({ value: s, label: s }))}
          onValueChange={setStatus}
        />
      </header>
      <GithubDeployments />
      <article className="panel">
        <table className="table">
          <thead><tr><th>PROJECT</th><th>STATUS</th><th>WHEN</th><th>NOTE</th><th>ACTION</th></tr></thead>
          <tbody>
            {rows.map((d) => {
              const proj = state.projects.find((p) => p.name === d.project || p.id === d.projectId);
              const deployIdMatch = d.note.match(/dpl_[a-f0-9]{24}/i)?.[0] ?? d.id;
              return (
                <tr key={d.id}>
                  <td>{d.project}</td>
                  <td><span className={`badge ${badges[d.status] ?? "warn"}`}>{d.status}</span></td>
                  <td><ClientTime ts={d.createdAt} /></td>
                  <td>{d.note}</td>
                  <td>
                    {proj && d.status !== "blocked" ? (
                      <button
                        className="ghost"
                        type="button"
                        onClick={() => run(() => call(`deployments/${d.id}/rollback`, {
                          method: "POST",
                          body: JSON.stringify({ projectId: proj.id, deployId: deployIdMatch }),
                        }), setToast, "Rollback requested")}
                      >
                        Rollback
                      </button>
                    ) : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 && <p className="empty">No deployment records match.</p>}
      </article>
    </>
  );
}

export function DomainsView() {
  const { state, call, setToast, refresh } = useCloud();
  const [host, setHost] = useState("");
  const [selectedProject, setProject] = useState("");
  const [saving, setSaving] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [drop, setDrop] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<string | null>(null);
  const project = state.projects.find((item) => item.name === selectedProject)?.name ?? state.projects[0]?.name ?? "";
  const rows = useFiltered(state.domains, (d) => `${d.host} ${d.project}`);
  const typed = host.trim().toLowerCase();
  const clientError = hostValidationMessage(typed, state.domains.map((d) => d.host));
  const apexHint = !clientError && typed.split(".").length === 2;
  const canSubmit = Boolean(project) && !clientError && !saving;

  async function verifyDomain(id: string) {
    setVerifyingId(id);
    await run(async () => {
      const result = await call(`domains/${id}/verify`, { method: "POST" });
      const domain = result && typeof result === "object" && "domain" in result ? (result as { domain: Domain }).domain : null;
      if (domain) setAnnouncement(domain.dnsStatus === "verified" ? `${domain.host} DNS verified.` : `${domain.host} is still ${domain.status.replace(/_/g, " ")}.`);
      return result;
    }, setToast, "DNS re-checked").finally(() => setVerifyingId(null));
  }

  return (
    <>
      <DomainAnnouncer message={announcement} />
      <header className="page-head">
        <div>
          <h2>Domains</h2>
          <p>Point a hostname at this platform’s tunnel, then verify. DNS, SSL and health are reported separately, and only after each one actually passes.</p>
        </div>
        <form className="form-row" onSubmit={(e) => {
          e.preventDefault();
          if (!canSubmit) return;
          setSaving(true);
          void run(async () => {
            const result = await call("domains", { method: "POST", body: JSON.stringify({ host: typed, project }) });
            setHost((value) => value.trim().toLowerCase() === typed ? "" : value);
            return result;
          }, setToast, "Domain added").finally(() => setSaving(false));
        }}>
          <input
            aria-label="Hostname"
            placeholder="app.example.com"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            aria-invalid={clientError ? true : undefined}
            aria-describedby={clientError ? "domain-host-error" : apexHint ? "domain-host-hint" : undefined}
            required
          />
          <Select
            ariaLabel="Project"
            value={project}
            options={state.projects.map((p) => ({ value: p.name, label: p.name }))}
            onValueChange={setProject}
          />
          <button className="primary" type="submit" disabled={!canSubmit}>{saving ? "Adding…" : "Add domain"}</button>
        </form>
      </header>
      {clientError
        ? <p className="banner bad" id="domain-host-error" role="alert">{clientError}</p>
        : apexHint && <p className="sub" id="domain-host-hint">That looks like an apex domain. Add a subdomain such as www or app, or point the apex through the Cloudflare integration.</p>}

      {state.status === "loading" && <article className="panel"><p className="empty">Loading domains…</p></article>}
      {state.status === "error" && (
        <p className="banner bad" role="alert">
          Domains could not be loaded. <button className="ghost" type="button" onClick={() => void refresh()}>Retry</button>
        </p>
      )}

      {state.status === "ready" && (
        <article className="panel">
          {rows.map((d) => (
            <div key={d.id} className="list-row domain-row" style={{ gridTemplateColumns: "1fr" }}>
              <div className="domain-row-head">
                <div>
                  <div className="name">{d.host}</div>
                  <div className="sub">{d.project} · added <ClientTime ts={d.createdAt} /></div>
                </div>
                <StatusPill status={d.status} />
              </div>
              <SignalTiles domain={d} />
              <div className="form-row">
                <button className="ghost" type="button" aria-expanded={openId === d.id} onClick={() => setOpenId((current) => current === d.id ? null : d.id)}>
                  {openId === d.id ? "Hide records" : "Configure DNS"}
                </button>
                <button className="ghost" type="button" disabled={verifyingId === d.id} aria-busy={verifyingId === d.id} onClick={() => void verifyDomain(d.id)}>
                  {verifyingId === d.id ? "Checking…" : "Verify DNS"}
                </button>
                <button className="danger" type="button" onClick={() => setDrop(d.id)}>Remove</button>
              </div>
              {openId === d.id && (
                <DomainDnsCard
                  domain={d}
                  verifying={verifyingId === d.id}
                  onVerify={() => void verifyDomain(d.id)}
                  onCopied={(message) => { setAnnouncement(message); setToast(message); }}
                />
              )}
            </div>
          ))}
          {rows.length === 0 && (
            <div className="empty">
              <p>No domains yet.</p>
              <p className="sub">Add a hostname above to see the DNS records to publish.</p>
            </div>
          )}
        </article>
      )}

      {drop && (
        <Confirm
          title="Remove this domain?"
          body="The local record and its verification state are deleted. DNS records you added at your provider are not touched."
          onCancel={() => setDrop(null)}
          onYes={() => { const id = drop; setDrop(null); run(() => call(`domains/${id}`, { method: "DELETE" }, (s) => ({ domains: s.domains.filter((d) => d.id !== id) })), setToast, "Domain removed"); }}
        />
      )}
    </>
  );
}

export function DatabasesView() {
  const { state, call, setToast } = useCloud();
  const [name, setName] = useState("");
  const [selectedDb, setSelectedDb] = useState("");
  const [sql, setSql] = useState("SELECT key, value FROM _mobilecloud_meta;");
  const [queryOut, setQueryOut] = useState<string | null>(null);
  const rows = useFiltered(state.databases, (d) => d.name);
  const activeId = rows.find((d) => d.id === selectedDb)?.id ?? rows[0]?.id ?? "";

  return (
    <>
      <header className="page-head">
        <div><h2>Databases</h2><p>Each database is an initialized SQLite file on this server. Size is read from the filesystem.</p></div>
        <form className="form-row" onSubmit={(e) => { e.preventDefault(); run(() => call("databases", { method: "POST", body: JSON.stringify({ name }) }), setToast, "Database initialized"); setName(""); }}>
          <input aria-label="Database name" placeholder="ledger" value={name} onChange={(e) => setName(e.target.value)} required />
          <button className="primary" type="submit">Create database</button>
        </form>
      </header>
      <article className="panel">
        {rows.map((d) => (
          <div key={d.id} className="list-row">
            <div>
              <div className="name">{d.name}</div>
              <div className="sub">{d.engine} · {d.bytes == null ? "file missing" : formatBytes(d.bytes)}</div>
            </div>
            <div className="form-row">
              <a className="ghost" href={`/api/databases/${d.id}/download`}>Download</a>
              <button className="danger" type="button" onClick={() => run(() => call(`databases/${d.id}`, { method: "DELETE" }), setToast, "Database removed")}>Delete</button>
            </div>
          </div>
        ))}
        {rows.length === 0 && <p className="empty">No database files yet.</p>}
      </article>
      {rows.length > 0 && (
        <form className="panel" onSubmit={async (e) => {
          e.preventDefault();
          try {
            const res = await call(`databases/${activeId}/query`, { method: "POST", body: JSON.stringify({ sql, readOnly: true }) });
            setQueryOut(JSON.stringify(res, null, 2));
          } catch (error) {
            setQueryOut(error instanceof Error ? error.message : "Query failed");
          }
        }}>
          <h3>Read-only SQL console</h3>
          <div className="form-row">
            <Select
              ariaLabel="Database"
              value={activeId}
              options={rows.map((d) => ({ value: d.id, label: d.name }))}
              onValueChange={setSelectedDb}
            />
            <input aria-label="SQL query" value={sql} onChange={(e) => setSql(e.target.value)} required />
            <button className="primary" type="submit">Run query</button>
          </div>
          {queryOut && <pre className="code">{queryOut}</pre>}
        </form>
      )}
    </>
  );
}

const DEFAULT_SOURCE = `module.exports.handler = (req) => ({
  status: 200,
  body: { ok: true, route: req.path, received: req.body },
});`;

export function FunctionsView() {
  const { state, call, setToast } = useCloud();
  const [name, setName] = useState("");
  const [route, setRoute] = useState("/api/");
  const [source, setSource] = useState(DEFAULT_SOURCE);
  const [invokeInput, setInvokeInput] = useState("{}");
  const [output, setOutput] = useState<string | null>(null);
  const rows = useFiltered(state.functions, (f) => `${f.name} ${f.route}`);
  return (
    <>
      <header className="page-head">
        <div><h2>Functions</h2><p>A function stores a JavaScript handler and runs in a bounded in-process runtime with no filesystem, network, or timer access. It must return synchronously from <code>module.exports.handler</code>.</p></div>
        <form className="form-row" onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await call("functions", { method: "POST", body: JSON.stringify({ name, route, source }) });
            setName((value) => value === name ? "" : value);
          }, setToast, "Function registered");
        }}>
          <input aria-label="Function name" placeholder="quote" value={name} onChange={(e) => setName(e.target.value)} required />
          <input aria-label="Route" value={route} onChange={(e) => setRoute(e.target.value)} required />
          <button className="primary" type="submit">Register</button>
        </form>
      </header>
      <article className="panel">
        <label className="sub" htmlFor="fn-source">Handler source</label>
        <textarea id="fn-source" className="code" rows={6} value={source} onChange={(e) => setSource(e.target.value)} spellCheck={false} />
      </article>
      <article className="panel">
        {rows.map((f) => (
          <div key={f.id} className="list-row" style={{ gridTemplateColumns: "1fr auto" }}>
            <div><div className="name">{f.name}</div><div className="sub">{f.route} · source {f.hasSource ? "stored" : "missing"} · {f.invocations} invocations</div></div>
            <button className="ghost" type="button" disabled={!f.hasSource} onClick={() => {
              let payload: unknown;
              try {
                payload = JSON.parse(invokeInput || "{}");
              } catch {
                setToast("Invoke body must be valid JSON");
                return;
              }
              setOutput(null);
              void run(async () => {
                const data = await call(`functions/${f.id}/invoke`, { method: "POST", body: JSON.stringify(payload) });
                setOutput(JSON.stringify(data, null, 2));
                return { note: `${f.name} returned ${(data as { status?: number })?.status ?? 200}` };
              }, setToast, "Invoked");
            }}>Invoke</button>
          </div>
        ))}
        {rows.length === 0 && <p className="empty">No functions registered.</p>}
      </article>
      <article className="panel">
        <label className="sub" htmlFor="fn-input">Invoke body (JSON)</label>
        <textarea id="fn-input" className="code" rows={3} value={invokeInput} onChange={(e) => setInvokeInput(e.target.value)} spellCheck={false} />
        {output && <pre className="code">{output}</pre>}
      </article>
    </>
  );
}

export function StorageView() {
  const { state, call, setToast } = useCloud();
  const [bucket, setBucket] = useState("assets");
  const [key, setKey] = useState("");
  const [content, setContent] = useState("");
  const rows = useFiltered(state.objects, (o) => `${o.bucket} ${o.key}`);
  const used = state.objects.reduce((sum, o) => sum + o.bytes, 0);
  return (
    <>
      <header className="page-head">
        <div><h2>Storage</h2><p>Uploads are written under the server data directory, up to 1 MB. Usage is the sum of stored file sizes: {formatBytes(used)}.</p></div>
      </header>
      <form className="panel form-row" onSubmit={(e) => {
        e.preventDefault();
        const bytes = new TextEncoder().encode(content);
        let bin = "";
        bytes.forEach((b) => { bin += String.fromCharCode(b); });
        run(() => call("storage", { method: "POST", body: JSON.stringify({ bucket, key, contentBase64: btoa(bin) }) }), setToast, "Object written");
        setContent("");
      }}>
        <input aria-label="Bucket" value={bucket} onChange={(e) => setBucket(e.target.value)} required />
        <input aria-label="Object key" placeholder="notes/readme.txt" value={key} onChange={(e) => setKey(e.target.value)} required />
        <input aria-label="Contents" placeholder="file contents" value={content} onChange={(e) => setContent(e.target.value)} required />
        <button className="primary" type="submit">Upload</button>
      </form>
      <article className="panel">
        {rows.map((o) => (
          <div key={o.id} className="list-row">
            <div>
              <div className="name">{o.bucket}/{o.key}</div>
              <div className="sub">{formatBytes(o.bytes)} on disk</div>
            </div>
            <div className="form-row">
              <a className="ghost" href={`/api/storage/${o.id}/download`}>Download</a>
              <button className="danger" type="button" onClick={() => run(() => call(`storage/${o.id}`, { method: "DELETE" }), setToast, "Object removed")}>Delete</button>
            </div>
          </div>
        ))}
        {rows.length === 0 && <p className="empty">No objects stored.</p>}
      </article>
    </>
  );
}

export function MonitoringView() {
  const { state } = useCloud();
  const m = state.metrics;
  return (
    <>
      <header className="page-head"><div><h2>Monitoring</h2><p>Values come from the operating system and this process. Unmeasured signals are listed, not drawn as zero.</p></div></header>
      {!m && <p className="empty">Metrics are unavailable.</p>}
      {m && (
        <div className="cards">
          <article className="panel"><h3>CPU busy since boot</h3><b>{m.cpuBusySinceBootPct == null ? "Not measured" : `${m.cpuBusySinceBootPct}%`}</b><p className="sub">From os.cpus() times, not a live interval.</p></article>
          <article className="panel"><h3>Memory</h3><b>{m.memoryUsedPct == null ? "Not measured" : `${m.memoryUsedPct}%`}</b><p className="sub">{formatBytes(m.memoryUsedBytes)} of {formatBytes(m.memoryTotalBytes)}</p></article>
          <article className="panel"><h3>Disk</h3><b>{m.diskFreeBytes == null ? "Not measured" : `${formatBytes(m.diskFreeBytes)} free`}</b><p className="sub">{m.diskTotalBytes ? `of ${formatBytes(m.diskTotalBytes)}` : "statfs unread"} · data dir {formatBytes(m.dataDirBytes)}</p></article>
          <article className="panel"><h3>Responses</h3><b>{m.responseAvgMs == null ? "No samples" : `${m.responseAvgMs} ms`}</b><p className="sub">{m.responseSamples} logged requests in 24h · process <Duration seconds={m.processUptimeSec} /></p></article>
        </div>
      )}
      {m && <article className="panel"><h3>Not measured</h3><ul>{m.unavailable.map((line) => <li key={line}>{line}</li>)}</ul><p className="sub">Collected <ClientTime ts={m.collectedAt} /></p></article>}
    </>
  );
}

export function LogsView() {
  const { state } = useCloud();
  const [level, setLevel] = useState("All");
  const rows = useFiltered(state.logs, (l) => `${l.source} ${l.message}`).filter((l) => level === "All" || l.level === level);
  return (
    <>
      <header className="page-head">
        <div><h2>Logs</h2><p>Entries written by this server for your account.</p></div>
        <Select
          ariaLabel="Level"
          value={level}
          options={["All", "info", "warn", "error"].map((l) => ({ value: l, label: l }))}
          onValueChange={setLevel}
        />
      </header>
      <article className="panel">
        {rows.map((l) => (
          <div key={l.id} className="list-row" style={{ gridTemplateColumns: "72px 1fr auto" }}>
            <span className={`badge ${l.level === "error" ? "error" : l.level === "warn" ? "warn" : "info"}`}>{l.level}</span>
            <div><div className="name">{l.message}</div><div className="sub">{l.source}</div></div>
            <ClientTime ts={l.at} />
          </div>
        ))}
        {rows.length === 0 && <p className="empty">No log lines match.</p>}
      </article>
    </>
  );
}

export function SettingsView() {
  const { state, call, setToast } = useCloud();
  const [name, setName] = useState(state.user?.name ?? "");
  const [tokenName, setTokenName] = useState("");
  const [days, setDays] = useState("30");
  const [shown, setShown] = useState<string | null>(null);
  const [hookUrl, setHookUrl] = useState("");
  const [hookSecret, setHookSecret] = useState<string | null>(null);
  const [gate, setGate] = useState("");
  const [device, setDevice] = useState("");
  return (
    <>
      <header className="page-head"><div><h2>Settings</h2><p>Sessions, tokens, and the identity providers this server can actually use.</p></div></header>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run(() => call("profile", { method: "POST", body: JSON.stringify({ name }) }), setToast, "Name saved"); }}>
        <label className="field">Display name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} /></label>
        <button className="primary" type="submit">Save name</button>
      </form>
      <PasskeyPanel />
      <TotpPanel />
      <NotificationPreferences />

      <article className="panel">
        <div className="toggle">
          <div><b>Record page views</b><div className="sub">When on, opening a page writes a log line and a request sample.</div></div>
          <button className={state.settings.recordPageViews ? "primary" : "ghost"} type="button" onClick={() => run(() => call("settings", { method: "POST", body: JSON.stringify({ recordPageViews: !state.settings.recordPageViews }) }), setToast, "Setting saved")}>{state.settings.recordPageViews ? "On" : "Off"}</button>
        </div>
      </article>

      <article className="panel">
        <h3>Sessions</h3>
        <p className="sub">This browser session stays until you sign out. Other sessions can be revoked.</p>
        {state.sessions.map((session) => (
          <div key={session.id} className="list-row">
            <div>
              <div className="name">{session.current ? "This browser" : "Other session"}</div>
              <div className="sub">{session.userAgent}</div>
            </div>
            {!session.current && <button className="ghost" type="button" onClick={() => run(() => call(`sessions/${session.id}`, { method: "DELETE" }), setToast, "Session revoked")}>Revoke</button>}
          </div>
        ))}
        {state.sessions.length === 0 && <p className="empty">No sessions recorded.</p>}
      </article>

      <form className="panel" onSubmit={async (e) => {
        e.preventDefault();
        try {
          const result = await call("tokens", { method: "POST", body: JSON.stringify({ name: tokenName, days: Number(days) }) }) as { token?: string };
          setShown(result.token ?? null);
          setTokenName("");
          setToast("Token created. Copy it now. It is stored only as a hash.");
        } catch (error) {
          setToast(error instanceof Error ? error.message : "Request failed");
        }
      }}>
        <h3>Access tokens</h3>
        <p className="sub">Tokens are read-only and expire. Sign in again if asked to confirm a credential change.</p>
        <div className="form-row">
          <input aria-label="Token name" placeholder="Name" value={tokenName} onChange={(e) => setTokenName(e.target.value)} required />
          <Select
            ariaLabel="Expiry"
            value={days}
            options={[{ value: "7", label: "7 days" }, { value: "30", label: "30 days" }, { value: "90", label: "90 days" }]}
            onValueChange={setDays}
          />
          <button className="primary" type="submit">Create</button>
        </div>
        {shown && <p className="banner">Shown once: <code>{shown}</code></p>}
        {state.tokens.map((token) => (
          <div key={token.id} className="list-row">
            <div><div className="name">{token.name}</div><div className="sub">{token.prefix}… · {token.expiresAt ? "expires" : "no expiry"}</div></div>
            <button className="ghost" type="button" onClick={() => run(() => call(`tokens/${token.id}`, { method: "DELETE" }), setToast, "Token revoked")}>Revoke</button>
          </div>
        ))}
      </form>

      <form className="panel" onSubmit={(e) => {
        e.preventDefault();
        const submitted = device;
        void run(async () => {
          await call("device/approve", { method: "POST", body: JSON.stringify({ userCode: submitted }) });
          setDevice((value) => value === submitted ? "" : value);
        }, setToast, "Device approved");
      }}>
        <h3>Approve a device code</h3>
        <p className="sub">A client calls the device-code API, then you confirm the code here. No password is entered in a shell.</p>
        <div className="form-row">
          <input aria-label="Device code" placeholder="ABCD-EFGH" value={device} onChange={(e) => setDevice(e.target.value)} required />
          <button className="primary" type="submit">Approve</button>
        </div>
      </form>

      <form className="panel" onSubmit={(e) => {
        e.preventDefault();
        const submitted = gate;
        void run(async () => {
          await call("protection", { method: "POST", body: JSON.stringify({ password: submitted }) });
          setGate((value) => value === submitted ? "" : value);
        }, setToast, "Screen lock password saved");
      }}>
        <h3>Browser screen lock</h3>
        <p className="sub">This password locks the browser screen only. It does not restrict access to the API.</p>
        <div className="form-row">
          <input aria-label="Screen lock password" type="password" autoComplete="new-password" placeholder="At least 8 characters" value={gate} onChange={(e) => setGate(e.target.value)} minLength={8} required />
          <button className="primary" type="submit">Set password</button>
        </div>
        {state.protection.required && <button className="ghost" type="button" onClick={() => run(() => call("protection", { method: "DELETE" }), setToast, "Screen lock password removed")}>Remove password</button>}
      </form>

      <form className="panel" onSubmit={async (e) => {
        e.preventDefault();
        try {
          const result = await call("webhooks", { method: "POST", body: JSON.stringify({ url: hookUrl }) }) as { secret?: string };
          setHookSecret(result.secret ?? null);
          setHookUrl("");
          setToast("Webhook saved. Copy the signing secret.");
        } catch (error) {
          setToast(error instanceof Error ? error.message : "Request failed");
        }
      }}>
        <h3>Webhooks</h3>
        <p className="sub">A queued delivery is signed with <code>HMAC-SHA256</code> over <code>{"${timestamp}.${body}"}</code> and retried with backoff. Loopback and private targets are refused unless the operator opts in.</p>
        <div className="form-row">
          <input aria-label="Webhook URL" placeholder="https://example.com/hooks" value={hookUrl} onChange={(e) => setHookUrl(e.target.value)} required />
          <button className="primary" type="submit">Add</button>
        </div>
        {hookSecret && <p className="banner">Signing secret, shown once: <code>{hookSecret}</code></p>}
        {state.webhooks.map((hook) => (
          <div key={hook.id} className="list-row">
            <div><div className="name">{hook.url}</div><div className="sub">{hook.events}</div></div>
            <button className="ghost" type="button" onClick={() => run(() => call(`webhooks/${hook.id}`, { method: "DELETE" }), setToast, "Webhook removed")}>Remove</button>
          </div>
        ))}
        {state.webhookDeliveries.length > 0 && (
          <>
            <h3>Recent deliveries</h3>
            {state.webhookDeliveries.map((delivery) => (
              <div key={delivery.id} className="list-row">
                <div>
                  <div className="name">{delivery.eventType}</div>
                  <div className="sub">{delivery.status} · attempt {delivery.attempts} · {delivery.responseStatus ?? delivery.lastError ?? "no response"}</div>
                </div>
                <div className="sub"><ClientTime ts={delivery.updatedAt} /></div>
              </div>
            ))}
          </>
        )}
      </form>

      <PasskeyPanel />

      <article className="panel">
        <h3>Identity providers</h3>
        {state.identity.map((item) => (
          <div key={item.name} className="list-row">
            <div><div className="name">{item.name}</div><div className="sub">{item.detail}</div></div>
            <span className={`badge ${item.state === "active" ? "ok" : "warn"}`}>{item.state}</span>
          </div>
        ))}
      </article>
    </>
  );
}

const ACCOUNT_ROLES = ["owner", "member", "viewer"] as const;
const INVITE_ROLES = ["member", "viewer"] as const;

export function TeamView() {
  const { state, call, setToast } = useCloud();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const rows = useFiltered(state.team, (m) => `${m.name} ${m.email}`);
  const selfId = state.user?.id;
  return (
    <>
      <header className="page-head"><div><h2>Team</h2><p>Invites are stored. SMTP is not configured, so no email is sent. Owners manage roles, members read and write the account, viewers are read-only.</p></div></header>
      <form className="form-row" onSubmit={(e) => { e.preventDefault(); run(() => call("team", { method: "POST", body: JSON.stringify({ name, email, role }) }), setToast, "Invite saved. No email was sent."); setName(""); setEmail(""); }}>
        <input aria-label="Name" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} required />
        <input aria-label="Email" type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <Select
          ariaLabel="Invite role"
          value={role}
          options={INVITE_ROLES.map((r) => ({ value: r, label: r }))}
          onValueChange={setRole}
        />
        <button className="primary" type="submit">Save invite</button>
      </form>
      <article className="panel">
        {rows.map((m) => {
          const isSelf = m.id === selfId;
          const options = m.emailSent ? ACCOUNT_ROLES : INVITE_ROLES;
          return (
            <div key={m.id} className="list-row">
              <div className="name">{m.name}</div>
              <div className="sub">{m.email} · {m.emailSent ? "account" : "invite stored, email not sent"}</div>
              <Select
                ariaLabel={`Role for ${m.email}`}
                value={m.role}
                disabled={isSelf}
                options={options.map((r) => ({ value: r, label: r }))}
                onValueChange={(next) => run(() => call(`team/${m.id}`, { method: "PATCH", body: JSON.stringify({ role: next }) }, (s) => ({ team: s.team.map((x) => (x.id === m.id ? { ...x, role: next } : x)) })), setToast, "Role updated")}
              />
              <button className="ghost" type="button" disabled={isSelf}
                onClick={() => run(() => call(`team/${m.id}`, { method: "DELETE" }, (s) => ({ team: s.team.filter((x) => x.id !== m.id) })), setToast, "Team member removed")}>Remove</button>
            </div>
          );
        })}
      </article>
    </>
  );
}

export function BillingView() {
  const { state, call, setToast } = useCloud();
  const plans = ["community", "mesh", "hardware"];
  const usage = state.usage;
  return (
    <>
      <header className="page-head"><div><h2>Billing</h2><p>{state.billing?.detail}</p></div></header>
      <div className="plans">
        {plans.map((plan) => (
          <button key={plan} className={`panel plan${state.billing?.plan === plan ? " on" : ""}`} type="button" onClick={() => run(() => call("billing", { method: "POST", body: JSON.stringify({ plan }) }), setToast, "Plan preference saved. Nothing was charged.")}>
            <b>{plan}</b>
            <div className="sub">{state.billing?.plan === plan ? "Stored preference" : "Save as preference"}</div>
          </button>
        ))}
      </div>
      <article className="panel">
        <div className="name">Measured usage</div>
        <div className="sub">{usage ? `${usage.note} Period started ` : "No usage has been measured yet."}{usage && <ClientTime ts={usage.periodStart} />}</div>
        {usage?.metrics.map((metric) => (
          <div key={metric.meter} className="list-row" style={{ gridTemplateColumns: "1fr auto" }}>
            <div className="name">{metric.meter.replace(/_/g, " ")}</div>
            <div className="sub" style={metric.over ? { color: "var(--warn, #b45309)" } : undefined}>
              {metric.unit === "bytes" ? formatBytes(metric.value) : metric.value.toLocaleString()}
              {metric.limit !== null ? ` of ${metric.unit === "bytes" ? formatBytes(metric.limit) : metric.limit.toLocaleString()}` : ""}
              {metric.over ? " · over quota" : ""}
            </div>
          </div>
        ))}
      </article>
    </>
  );
}

export function ShellPage() {
  const { state, call, pushShell, setToast } = useCloud();
  const [line, setLine] = useState("");
  // The full terminal (a real PTY on the phone) lives in the standalone
  // CloudShell app. The list below is the account-scoped command console.
  const cloudshellUrl = process.env.NEXT_PUBLIC_CLOUDSHELL_URL ?? "";
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const command = line;
    setLine("");
    pushShell(`$ ${command}`);
    try {
      const data = await call("shell", { method: "POST", body: JSON.stringify({ command }) }) as { output: string };
      pushShell(data.output);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Shell failed";
      pushShell(message);
      setToast(message);
    }
  }
  return (
    <>
      <header className="page-head">
        <div>
          <h2>CloudShell</h2>
          <p>Allowed commands: help, whoami, status, projects, deployments, domains, builds, databases, metrics, zones.</p>
        </div>
        <div className="form-row">
          <button
            className="ghost"
            type="button"
            onClick={() => void run(() => call("terminal/ticket", { method: "POST" }), setToast, "Terminal ticket minted")}
          >
            Mint PTY ticket
          </button>
          {cloudshellUrl ? (
            <a className="primary" href={cloudshellUrl} target="_blank" rel="noopener noreferrer">
              Open the full terminal →
            </a>
          ) : null}
        </div>
      </header>
      <div className="term">
        {state.shell.map((row, i) => <div key={`${i}-${row.slice(0, 12)}`} className={row.startsWith("$") ? "cmd" : ""}>{row}</div>)}
        <form onSubmit={onSubmit}>
          <span>$</span>
          <input aria-label="Command" value={line} onChange={(e) => setLine(e.target.value)} placeholder="help" />
        </form>
      </div>
    </>
  );
}

export function AnalyticsView() {
  const { state, setRange } = useCloud();
  const points = state.analytics?.points ?? [];
  const ticks = useMemo(() => points.filter((_, i) => i % Math.ceil(points.length / 6) === 0), [points]);
  return (
    <>
      <header className="page-head">
        <div><h2>Analytics</h2><p>Requests this server recorded for your account. {state.analytics ? `${state.analytics.total} in view.` : ""}</p></div>
        <div className="ranges">{(["1h", "24h", "7d", "30d"] as const).map((range) => <button key={range} type="button" className={state.range === range ? "on" : ""} onClick={() => setRange(range)}>{range}</button>)}</div>
      </header>
      <article className="panel">
        {!state.analytics && <p className="skeleton" />}
        {state.analytics && state.analytics.total === 0 && <p className="empty">No requests recorded in this window.</p>}
        {state.analytics && state.analytics.total > 0 && (
          <>
            <TimeseriesChart points={points} unit="requests" />
            <div className="sub" style={{ marginTop: 8 }}>{ticks.map((t) => t.label).join("  ·  ")}</div>
          </>
        )}
      </article>
      <section className="grid-2 even">
        <article className="panel">
          <div className="panel-head"><h3>Response percentiles</h3></div>
          {state.observability ? (
            <>
              <div className="stats">
                <article className="stat"><div><b>{state.observability.p50 ?? "—"}</b><span>p50 ms</span></div></article>
                <article className="stat"><div><b>{state.observability.p95 ?? "—"}</b><span>p95 ms</span></div></article>
                <article className="stat"><div><b>{state.observability.p99 ?? "—"}</b><span>p99 ms</span></div></article>
                <article className="stat"><div><b>{state.observability.samples}</b><span>Samples</span></div></article>
              </div>
              <p className="sub">Percentiles come from the requests this server recorded in the last 24 hours.</p>
            </>
          ) : <p className="empty">No request samples yet.</p>}
        </article>
        <article className="panel">
          <div className="panel-head"><h3>Status codes</h3></div>
          {state.observability ? (
            <div className="stats">
              <article className="stat"><div><b>{state.observability.statuses.s2xx}</b><span>2xx</span></div></article>
              <article className="stat"><div><b>{state.observability.statuses.s3xx}</b><span>3xx</span></div></article>
              <article className="stat"><div><b>{state.observability.statuses.s4xx}</b><span>4xx</span></div></article>
              <article className="stat"><div><b>{state.observability.statuses.s5xx}</b><span>5xx</span></div></article>
            </div>
          ) : <p className="empty">No request samples yet.</p>}
          <p className="sub">These are the console API calls this account made. They are not edge traffic.</p>
        </article>
      </section>
      <TrafficBoard />
    </>
  );
}

function Confirm({ title, body, onYes, onCancel }: { title: string; body: string; onYes: () => void; onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  function finish(action: () => void) {
    dialog.current?.close();
    action();
  }
  return (
    <dialog ref={dialog} className="modal" aria-label={title} onCancel={(event) => { event.preventDefault(); finish(onCancel); }}>
      <h3>{title}</h3>
      <p>{body}</p>
      <div className="form-row">
        <button className="ghost" type="button" onClick={() => finish(onCancel)}>Cancel</button>
        <button className="danger" type="button" onClick={() => finish(onYes)}>Confirm</button>
      </div>
    </dialog>
  );
}
