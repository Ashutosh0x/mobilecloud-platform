"use client";

import { useEffect, useState, type FormEvent } from "react";
import { formatBytes } from "@/lib/format";
import { useCloud, type RangeKey } from "@/lib/store";
import { Icon } from "./Icons";
import { Select } from "./Select";
import { SecurityScorePanel } from "./SecurityScore";
import { ClientTime } from "./Time";

async function run(action: () => Promise<unknown>, setToast: (message: string | null) => void, ok: string) {
  try {
    const result = await action();
    const note = result && typeof result === "object" && "note" in result && typeof result.note === "string" ? result.note : ok;
    setToast(note);
    return true;
  } catch (error) {
    setToast(error instanceof Error ? error.message : "Request failed");
    return false;
  }
}

export function FirewallView() {
  const { state, call, setToast } = useCloud();
  const [tab, setTab] = useState<"overview" | "rules" | "audit" | "traffic">("overview");
  const [name, setName] = useState("");
  const [action, setAction] = useState("log");
  const [matchKey, setMatchKey] = useState("path");
  const [matchOp, setMatchOp] = useState("starts_with");
  const [matchValue, setMatchValue] = useState("/api/");
  const [headerName, setHeaderName] = useState("");
  const [limitCount, setLimitCount] = useState("30");
  const [windowSec, setWindowSec] = useState("60");
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const active = state.firewall.rules.filter((rule) => rule.enabled).length;
  const protectionActive = state.firewall.rules.some((rule) => rule.enabled && rule.action !== "log");
  const blocked = state.firewall.traffic?.firewall.denied ?? 0;
  const rateLimited = state.firewall.traffic?.firewall.rateLimited ?? 0;
  const recentEvents = state.firewall.events.slice(0, 5);

  function resetRule() {
    setName("");
    setAction("log");
    setMatchKey("path");
    setMatchOp("starts_with");
    setMatchValue("/api/");
    setHeaderName("");
    setLimitCount("30");
    setWindowSec("60");
    setEditingId(null);
    setOpen(false);
  }

  function editRule(rule: typeof state.firewall.rules[number]) {
    setName(rule.name);
    setAction(rule.action);
    setMatchKey(rule.matchKey);
    setMatchOp(rule.matchOp);
    setMatchValue(rule.matchValue);
    setHeaderName(rule.headerName ?? "");
    setLimitCount(String(rule.limitCount ?? 30));
    setWindowSec(String(rule.windowSec ?? 60));
    setEditingId(rule.id);
    setOpen(true);
    setTab("rules");
  }

  function createRule() {
    setName("");
    setAction("log");
    setMatchKey("path");
    setMatchOp("starts_with");
    setMatchValue("/api/");
    setHeaderName("");
    setLimitCount("30");
    setWindowSec("60");
    setEditingId(null);
    setTab("rules");
    setOpen(true);
  }

  async function saveRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const payload = { name, action, matchKey, matchOp, matchValue, headerName, limitCount: Number(limitCount), windowSec: Number(windowSec) };
    const saved = await run(
      () => call(editingId ? `firewall/${editingId}` : "firewall", {
        method: editingId ? "PATCH" : "POST",
        body: JSON.stringify(payload),
      }),
      setToast,
      editingId ? "Rule updated" : "Rule saved",
    );
    if (saved) resetRule();
  }

  return (
    <div className="firewall-page">
      <header className="page-head firewall-heading">
        <div>
          <h2 className="fw-page-title"><Icon name="shield" size={22} weight="bold" />Firewall</h2>
          <p>Request protection and security activity for this MobileCloud control plane.</p>
        </div>
        <div className="firewall-heading-actions">
          <span className={`fw-status ${protectionActive ? "is-active" : ""}`}><i />{protectionActive ? "Protection active" : "Rules engine ready"}</span>
          <button className="primary" type="button" onClick={() => {
            if (open && tab === "rules") resetRule();
            else createRule();
          }}><Icon name={open && tab === "rules" ? "cross" : "plus"} size={15} weight="bold" />{open && tab === "rules" ? "Close editor" : "Create rule"}</button>
        </div>
      </header>
      <div className="firewall-scope">
        <span className="fw-scope-mark"><Icon name="shield" size={14} weight="bold" /></span>
        <span><b>Control-plane scope</b> · Rules protect authenticated API routes handled by this process. They are not a global edge WAF.</span>
      </div>
      <nav className="firewall-tabs" aria-label="Firewall sections" role="tablist">
        {([
          ["overview", "Overview", "gauge"],
          ["rules", `Rules${state.firewall.rules.length ? ` · ${state.firewall.rules.length}` : ""}`, "shield"],
          ["audit", "Audit log", "logs"],
          ["traffic", "Traffic", "chart"],
        ] as const).map(([key, label, icon]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "on" : ""} onClick={() => setTab(key)}><Icon name={icon} size={15} />{label}</button>
        ))}
      </nav>

      {tab === "overview" && (
        <>
          <SecurityScorePanel />
          <section className="fw-metrics" aria-label="Firewall metrics from the past day">
            <Metric label="Requests observed" value={state.firewall.traffic?.requests} detail="Control-plane API" tone="blue" icon="chart" />
            <Metric label="Enabled rules" value={active} detail={`${state.firewall.rules.length - active} disabled`} tone="green" icon="shield" />
            <Metric label="Blocked" value={blocked} detail="Matched deny rules" tone="red" icon="cross" />
            <Metric label="Rate limited" value={rateLimited} detail="HTTP 429 responses" tone="amber" icon="gauge" />
          </section>
          <TrafficChart traffic={state.firewall.traffic} />
          <section className="fw-overview-grid">
            <article className="panel fw-capabilities">
              <div className="panel-head"><h3><Icon name="shield" size={16} />Protection layers</h3><span className="sub">Current process</span></div>
              <Capability label="Custom rules" icon="shield" state={active ? "active" : "ready"} detail={`${active} enabled · ordered evaluation`} />
              <Capability label="IP and CIDR matching" icon="globe" state="active" detail="Trusted ingress address only" />
              <Capability label="Rate limiting" icon="gauge" state={state.firewall.rules.some((rule) => rule.enabled && rule.action === "rate_limit") ? "active" : "ready"} detail="Per rule and client address" />
              <Capability label="Bot scoring / managed rules" icon="warning" state="unavailable" detail="Not configured; no bot score is claimed" />
              <Capability label="JA4" icon="passkey" state="limited" detail="Matches a validated upstream header; TLS is not parsed here" />
            </article>
            <article className="panel fw-recent">
              <div className="panel-head"><h3><Icon name="activity" size={16} />Recent rule matches</h3><button className="ghost" type="button" onClick={() => setTab("audit")}>View audit log <Icon name="arrow-right" size={13} /></button></div>
              {recentEvents.map((event) => (
                <div key={event.id} className="fw-event-row">
                  <ActionBadge action={event.action} />
                  <div className="fw-event-copy"><b>{event.path}</b><span>{event.method ?? "—"} · {event.ip} · <ClientTime ts={event.at} /></span></div>
                </div>
              ))}
              {!recentEvents.length && <p className="empty">No matching request has been recorded yet.</p>}
            </article>
          </section>
        </>
      )}

      {tab === "rules" && (
        <>
          {open && (
            <form className="panel fw-rule-form" onSubmit={saveRule}>
              <div className="panel-head"><div><h3><Icon name={editingId ? "pencil" : "plus"} size={16} />{editingId ? "Edit rule" : "Create a rule"}</h3><p className="sub">Rules are evaluated in priority order; the first allow or deny match ends evaluation.</p></div><button className="ghost" type="button" onClick={resetRule}>Cancel</button></div>
              <div className="fw-form-grid">
                <label>Rule name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required placeholder="Block suspicious path" /></label>
                <label>Action<Select ariaLabel="Action" value={action} options={[{ value: "allow", label: "Allow and stop" }, { value: "deny", label: "Block" }, { value: "log", label: "Log and continue" }, { value: "rate_limit", label: "Rate limit" }] } onValueChange={ setAction } /></label>
                <label>Match field<Select ariaLabel="Match field" value={matchKey} options={[{ value: "path", label: "Request path" }, { value: "method", label: "HTTP method" }, { value: "ip", label: "Client IP" }, { value: "header", label: "HTTP header" }, { value: "ja4", label: "JA4 header" }, { value: "user_agent", label: "User-Agent" }, { value: "host", label: "Host" }] } onValueChange={setMatchKey} /></label>
                <label>Operator<Select ariaLabel="Operator" value={matchOp} options={[{ value: "starts_with", label: "Starts with" }, { value: "equals", label: "Equals" }, { value: "contains", label: "Contains" }, { value: "cidr", label: "CIDR range" }] } onValueChange={setMatchOp} /></label>
                {matchKey === "header" && <label>Header name<input value={headerName} onChange={(e) => setHeaderName(e.target.value)} required placeholder="x-forwarded-host" /></label>}
                <label className="fw-form-value">{matchKey === "ip" && matchOp === "cidr" ? "IPv4 or IPv6 CIDR" : "Match value"}
                  <input value={matchValue} onChange={(e) => setMatchValue(e.target.value)} required placeholder={matchKey === "ip" && matchOp === "cidr" ? "203.0.113.0/24" : "Enter value"} />
                </label>
                {action === "rate_limit" && <>
                  <label>Maximum requests<input type="number" min="1" max="10000" value={limitCount} onChange={(e) => setLimitCount(e.target.value)} required /></label>
                  <label>Window (seconds)<input type="number" min="1" max="86400" value={windowSec} onChange={(e) => setWindowSec(e.target.value)} required /></label>
                </>}
              </div>
              {action === "allow" && <p className="fw-warning">An allow rule skips every lower-priority custom rule for this request.</p>}
              {matchKey === "ip" && <p className="sub">Client IP is unknown unless a trusted private ingress sets the configured MobileCloud client IP header.</p>}
              <div className="fw-form-actions"><button className="primary" type="submit">{editingId ? "Save changes" : "Create rule"}</button></div>
            </form>
          )}
          <article className="panel fw-rules-panel">
            <div className="panel-head"><div><h3><Icon name="shield" size={16} />Custom rules</h3><p className="sub">{active} enabled · evaluated by priority, top to bottom</p></div><button className="ghost" type="button" onClick={() => open ? resetRule() : createRule()}><Icon name={open ? "cross" : "plus"} size={14} />{open ? "Close editor" : "Add rule"}</button></div>
            <div className="fw-rule-table-wrap"><table className="table fw-rule-table">
              <thead><tr><th>ORDER</th><th>RULE</th><th>WHEN</th><th>ACTION</th><th>STATUS</th><th>MANAGE</th></tr></thead>
              <tbody>{state.firewall.rules.map((rule, index) => (
                <tr key={rule.id}>
                  <td><span className="fw-priority">{String(index + 1).padStart(2, "0")}</span></td>
                  <td><b>{rule.name}</b></td>
                  <td><code>{rule.matchKey} {rule.matchOp} {rule.matchValue}{rule.action === "rate_limit" ? ` · ${rule.limitCount}/${rule.windowSec}s` : ""}</code></td>
                  <td><ActionBadge action={rule.action} /></td>
                  <td><span className={`fw-enabled ${rule.enabled ? "is-on" : ""}`}><i />{rule.enabled ? "Enabled" : "Paused"}</span></td>
                  <td><div className="fw-rule-actions">
                    <button className="fw-icon-button" title="Move up" type="button" aria-label={`Move ${rule.name} up`} disabled={index === 0} onClick={() => run(() => call(`firewall/${rule.id}`, { method: "PATCH", body: JSON.stringify({ move: "up" }) }), setToast, "Rule moved up")}><Icon name="arrow-up" size={14} /></button>
                    <button className="fw-icon-button" title="Move down" type="button" aria-label={`Move ${rule.name} down`} disabled={index === state.firewall.rules.length - 1} onClick={() => run(() => call(`firewall/${rule.id}`, { method: "PATCH", body: JSON.stringify({ move: "down" }) }), setToast, "Rule moved down")}><Icon name="arrow-down" size={14} /></button>
                    <button className="fw-icon-button" title="Edit" type="button" aria-label={`Edit ${rule.name}`} onClick={() => editRule(rule)}><Icon name="pencil" size={14} /></button>
                    <button className="fw-icon-button" title={rule.enabled ? "Pause" : "Enable"} type="button" aria-label={`${rule.enabled ? "Pause" : "Enable"} ${rule.name}`} onClick={() => run(() => call(`firewall/${rule.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !rule.enabled }) }), setToast, rule.enabled ? "Rule paused" : "Rule enabled")}><Icon name={rule.enabled ? "pause" : "play"} size={14} /></button>
                    <button className="fw-icon-button danger" title="Delete" type="button" aria-label={`Delete ${rule.name}`} onClick={() => run(() => call(`firewall/${rule.id}`, { method: "DELETE" }), setToast, "Rule deleted")}><Icon name="trash" size={14} /></button>
                  </div></td>
                </tr>
              ))}</tbody>
            </table></div>
            {!state.firewall.rules.length && <p className="empty">No custom rules yet. Create one to control matching requests.</p>}
          </article>
        </>
      )}

      {tab === "audit" && <AuditLog events={state.firewall.events} />}
      {tab === "traffic" && <TrafficBoard />}
    </div>
  );
}

function Metric({ label, value, detail, tone, icon }: { label: string; value: number | null | undefined; detail: string; tone: string; icon: string }) {
  const display = value == null ? "—" : new Intl.NumberFormat(undefined, { notation: value >= 10_000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(value);
  return (
    <article className={`panel fw-metric tone-${tone}`}>
      <span className="fw-metric-label"><Icon name={icon} size={15} weight="bold" />{label}</span>
      <strong>{display}</strong>
      <span className="sub">{detail}</span>
    </article>
  );
}

function Capability({ label, icon, state, detail }: { label: string; icon: string; state: "active" | "ready" | "limited" | "unavailable"; detail: string }) {
  const labels = { active: "Active", ready: "Ready", limited: "Limited", unavailable: "Unavailable" };
  return (
    <div className="fw-capability">
      <span className={`fw-cap-icon is-${state}`}><Icon name={icon} size={14} weight="bold" /></span>
      <div><b>{label}</b><span>{detail}</span></div>
      <small className={`fw-cap-state is-${state}`}>{labels[state]}</small>
    </div>
  );
}

function ActionBadge({ action }: { action: string }) {
  const normalized = action === "deny" ? "block" : action === "rate_limit" ? "rate limit" : action;
  const tone = action === "deny" ? "deny" : action === "rate_limit" ? "rate" : action;
  const icon = action === "deny" ? "cross" : action === "allow" ? "check" : action === "rate_limit" ? "gauge" : "logs";
  return <span className={`fw-action-badge is-${tone}`}><Icon name={icon} size={12} weight="bold" />{normalized}</span>;
}

function AuditLog({ events }: { events: ReturnType<typeof useCloud>["state"]["firewall"]["events"] }) {
  const [query, setQuery] = useState("");
  const [actionFilter, setActionFilter] = useState("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const filtered = events.filter((event) => {
    const matchesAction = actionFilter === "all" || event.action === actionFilter;
    const haystack = [event.path, event.ip, event.method, event.ruleName, event.userAgent, event.requestId]
      .filter(Boolean).join(" ").toLowerCase();
    return matchesAction && haystack.includes(query.trim().toLowerCase());
  });
  return (
    <article className="panel fw-audit-panel">
      <div className="panel-head fw-audit-head">
        <div><h3>Security audit log</h3><p className="sub">Persisted rule matches · newest first · {filtered.length} shown</p></div>
        <div className="fw-audit-tools">
          <input aria-label="Search audit events" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search path, IP, rule…" />
          <Select ariaLabel="Filter audit events by action" value={actionFilter} fill options={[{ value: "all", label: "All actions" }, { value: "allow", label: "Allow" }, { value: "deny", label: "Block" }, { value: "log", label: "Log" }, { value: "rate_limit", label: "Rate limit" }] } onValueChange={setActionFilter} />
        </div>
      </div>
      <div className="fw-audit-list">
        {filtered.map((event) => (
          <div className="fw-audit-item" key={event.id}>
            <button className="fw-audit-row" type="button" aria-expanded={expanded === event.id} onClick={() => setExpanded(expanded === event.id ? null : event.id)}>
              <ActionBadge action={event.action} />
              <span className="fw-audit-path"><b>{event.path}</b><small>{event.method ?? "—"} · {event.ruleName ?? "Deleted rule"}</small></span>
              <code>{event.ip}</code>
              <ClientTime ts={event.at} />
              <span className="fw-audit-chevron" aria-hidden="true">{expanded === event.id ? "−" : "+"}</span>
            </button>
            {expanded === event.id && (
              <dl className="fw-audit-details">
                <div><dt>Request ID</dt><dd>{event.requestId ?? "Not captured"}</dd></div>
                <div><dt>Matched rule</dt><dd>{event.ruleName ?? event.ruleId ?? "Rule no longer exists"}</dd></div>
                <div><dt>Host</dt><dd>{event.host ?? "Not captured"}</dd></div>
                <div><dt>JA4 header</dt><dd>{event.ja4 ?? "Not observed"}</dd></div>
                <div className="fw-audit-user-agent"><dt>User-Agent</dt><dd>{event.userAgent ?? "Not captured"}</dd></div>
              </dl>
            )}
          </div>
        ))}
      </div>
      {!filtered.length && <p className="empty">{events.length ? "No audit events match these filters." : "No rule matches have been recorded yet."}</p>}
      <p className="fw-audit-retention">Events are stored by this control-plane instance. This log does not include requests that bypass it.</p>
    </article>
  );
}

export function TrafficBoard() {
  const { call, state } = useCloud();
  const [range, setRange] = useState<RangeKey>("24h");
  const [traffic, setTraffic] = useState<typeof state.firewall.traffic>(state.firewall.traffic);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => call(`firewall/traffic?range=${range}`)
      .then((result) => {
        if (!live) return;
        setTraffic(result as typeof traffic);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (live) setError(reason instanceof Error ? reason.message : "Traffic could not be loaded");
      });
    void load();
    const timer = window.setInterval(() => { void load(); }, 30_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [call, range]);
  const labels: Record<string, string> = { "1h": "Past hour", "24h": "Past day", "7d": "Past 7 days", "30d": "Past 30 days" };
  return (
    <>
      <div className="fw-traffic-toolbar">
        <div><h3><Icon name="chart" size={17} />Request analytics</h3><p className="sub">Traffic recorded by this control-plane instance · refreshes every 30 seconds.</p></div>
        <div className="ranges">{(["1h", "24h", "7d", "30d"] as const).map((item) => <button key={item} type="button" className={range === item ? "on" : ""} onClick={() => setRange(item)}>{labels[item]}</button>)}</div>
      </div>
      {error && <p className="banner bad" role="alert">{error}</p>}
      {!traffic && !error && <div className="panel fw-traffic-loading"><p className="skeleton" aria-label="Loading traffic analytics" /></div>}
      {!traffic && error && <article className="panel"><p className="empty">Traffic analytics could not be loaded. Check the connection and try another time range.</p></article>}
      {traffic && (
        <>
          <article className="panel fw-traffic-scope">
            <p className="sub" role="note">
              Scope: {traffic.scope.requestsScope} Observation window: {new Date(traffic.scope.windowStart).toLocaleString()} – {new Date(traffic.scope.windowEnd).toLocaleString()}.
            </p>
            <p className="sub">{traffic.scope.clientIpAttribution}</p>
            <p className="sub">{traffic.scope.ja4Source}</p>
          </article>
          <section className="fw-metrics fw-traffic-metrics" aria-label={`Traffic metrics for ${labels[range].toLowerCase()}`}>
            <Metric label="Control-plane requests" value={traffic.requests} detail={`API requests stored · ${labels[range].toLowerCase()}`} tone="blue" icon="globe" />
            <Metric label="Allowed" value={traffic.firewall.allowed} detail="Allow rules matched (response continued)" tone="green" icon="check" />
            <Metric label="Denied" value={traffic.firewall.denied} detail="Deny rules enforced (403)" tone="red" icon="cross" />
            <Metric label="Challenged" value={traffic.firewall.challenged} detail="Proof-of-work challenges issued (401)" tone="neutral" icon="warning" />
            <Metric label="Logged" value={traffic.firewall.logged} detail="Log-rule matches" tone="purple" icon="logs" />
            <Metric label="Rate limited" value={traffic.firewall.rateLimited} detail="Rate-limit matches that returned 429" tone="amber" icon="gauge" />
          </section>
          <p className="sub">
            Firewall decisions come from recorded rule matches only — a stored HTTP 200 is never counted as an allow. {traffic.scope.firewallScope} {traffic.scope.rateLimitDefinition}
          </p>
          <TrafficChart traffic={traffic} />
          <div className="fw-rank-grid">
            <Rank title="Top IP addresses" rows={traffic.topIps} total={traffic.distributionTotals.ip} empty="No client IP was attributed in this range. Forwarded headers are ignored unless trusted proxy mode is enabled." />
            <Rank title="Top JA4 digests" rows={traffic.topJa4} total={traffic.distributionTotals.ja4} empty="No JA4 fingerprint was observed. Fingerprints are accepted only from the trusted ingress (see scope above)." />
            <Rank title="Top AS names" rows={traffic.topAsns.map((row) => ({ value: row.name || (row.asn != null ? `AS${row.asn}` : "unknown"), count: row.count }))} total={traffic.topAsns.reduce((sum, row) => sum + row.count, 0)} empty="No IP in this range was enriched with an ASN. The local geoip.csv has no ASN coverage for the observed networks." />
            <Rank title="Top user agents" rows={traffic.topAgents} total={traffic.distributionTotals.user_agent} empty="No User-Agent values were stored." />
            <Rank title="Top request paths" rows={traffic.topPaths} total={traffic.distributionTotals.path} empty="No paths were stored in this range." />
            <Rank title="Crawler tokens" rows={traffic.crawlerTokens} total={traffic.distributionTotals.user_agent} empty="No known crawler token appeared in a stored User-Agent." />
          </div>
          <details className="panel fw-traffic-notes"><summary>Data scope and measurement notes</summary><ul>{traffic.notes.map((note) => <li key={note}>{note}</li>)}</ul></details>
        </>
      )}
    </>
  );
}

function TrafficChart({ traffic }: { traffic?: { buckets: { start: number; requests: number; allowed: number; denied: number; logged: number; rateLimited: number; challenged: number }[] } }) {
  const stored = useCloud().state.firewall.traffic;
  const source = traffic ?? stored;
  const buckets = source?.buckets ?? [];
  const [hover, setHover] = useState<number | null>(null);
  if (!buckets.length) return <article className="panel"><div className="panel-head"><h3><Icon name="chart" size={16} />Request volume</h3></div><p className="empty">No request observations recorded for this period.</p></article>;
  const width = 760;
  const height = 228;
  const left = 42;
  const right = width - 12;
  const top = 14;
  const bottom = height - 30;
  const max = Math.max(1, ...buckets.map((bucket) => bucket.requests));
  const step = buckets.length > 1 ? (right - left) / (buckets.length - 1) : 0;
  const y = (value: number) => bottom - (bottom - top) * value / max;
  const lines = [
    { key: "allowed", label: "Allowed", color: "#20c878", value: (bucket: typeof buckets[number]) => bucket.allowed },
    { key: "denied", label: "Denied", color: "#ff5364", value: (bucket: typeof buckets[number]) => bucket.denied },
    { key: "challenged", label: "Challenged", color: "#ff8a3d", value: (bucket: typeof buckets[number]) => bucket.challenged },
    { key: "logged", label: "Logged", color: "#a678ff", value: (bucket: typeof buckets[number]) => bucket.logged },
    { key: "rateLimited", label: "Rate limited", color: "#ffad42", value: (bucket: typeof buckets[number]) => bucket.rateLimited },
    { key: "requests", label: "Control-plane requests", color: "#1685ff", value: (bucket: typeof buckets[number]) => bucket.requests },
  ];
  const line = (pick: (bucket: typeof buckets[number]) => number, color: string) => {
    const d = buckets.map((bucket, index) => `${index === 0 ? "M" : "L"}${left + index * step},${y(pick(bucket))}`).join(" ");
    return <path key={color} d={d} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" />;
  };
  const active = hover == null ? null : buckets[hover];
  const tick = (start: number) => buckets.length > 1 && buckets[buckets.length - 1].start - buckets[0].start >= 24 * 60 * 60 * 1000
    ? new Date(start).toLocaleDateString([], { month: "short", day: "numeric" })
    : new Date(start).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <article className="panel fw-traffic-chart">
      <div className="panel-head fw-chart-head">
        <div><h3><Icon name="chart" size={16} />Request volume</h3><p className="sub">Time-bucketed observations: control-plane requests (blue) vs firewall rule decisions from firewall events</p></div>
        {active && <div className="fw-chart-tooltip" role="status" aria-live="polite">
          <b>{new Date(active.start).toLocaleString()}</b>
          <span>{active.requests.toLocaleString()} control-plane requests</span>
          <span className="tooltip-allowed">{active.allowed.toLocaleString()} allowed by rule</span>
          <span className="tooltip-denied">{active.denied.toLocaleString()} denied</span>
          <span>{active.challenged.toLocaleString()} challenged</span>
          <span className="tooltip-logged">{active.logged.toLocaleString()} logged</span>
          <span className="tooltip-rate">{active.rateLimited.toLocaleString()} rate limited</span>
        </div>}
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Stored request volume" onMouseLeave={() => setHover(null)}>
        {[0, 0.25, 0.5, 0.75, 1].map((fraction) => {
          const value = Math.round(max * fraction);
          const pos = y(value);
          return <g key={fraction}><line x1={left} x2={right} y1={pos} y2={pos} stroke="var(--divider)" strokeWidth="1" /><text x={left - 8} y={pos + 4} textAnchor="end" className="fw-chart-axis">{value.toLocaleString()}</text></g>;
        })}
        {lines.map((series) => line(series.value, series.color))}
        {buckets.map((bucket, index) => (
          <rect key={bucket.start} x={Math.max(left, left + index * step - Math.max(step, 5) / 2)} y={top} width={Math.max(step, 5)} height={bottom - top} fill="transparent" onMouseEnter={() => setHover(index)} onFocus={() => setHover(index)}>
            <title>{`${new Date(bucket.start).toLocaleString()} · ${bucket.requests} control-plane requests · ${bucket.allowed} allowed · ${bucket.denied} denied · ${bucket.challenged} challenged · ${bucket.logged} logged · ${bucket.rateLimited} rate limited`}</title>
          </rect>
        ))}
        {buckets.length > 1 && <><text x={left} y={height - 6} className="fw-chart-axis">{tick(buckets[0].start)}</text><text x={right} y={height - 6} textAnchor="end" className="fw-chart-axis">{tick(buckets[buckets.length - 1].start)}</text></>}
      </svg>
      <div className="fw-chart-legend">{lines.map((series) => <span key={series.key}><i style={{ background: series.color }} />{series.label}</span>)}</div>
    </article>
  );
}

function Rank({ title, rows, total: totalCount, empty }: { title: string; rows: { value: string; count: number; country?: string | null }[]; total: number; empty: string }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"count" | "value">("count");
  const [descending, setDescending] = useState(true);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const pageSize = 5;
  const filtered = rows
    .filter((row) => {
      const q = query.trim().toLowerCase();
      return !q || row.value.toLowerCase().includes(q) || (row.country ?? "").toLowerCase().includes(q);
    })
    .sort((a, b) => (sort === "count" ? a.count - b.count : a.value.localeCompare(b.value)) * (descending ? -1 : 1));
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const shown = filtered.slice(page * pageSize, (page + 1) * pageSize);
  const total = totalCount || rows.reduce((sum, row) => sum + row.count, 0);
  return (
    <article className="panel fw-rank">
      <div className="fw-rank-head"><div><h3>{title}</h3><span className="sub">{total.toLocaleString()} observations</span></div><span className="fw-rank-count">{rows.length}</span></div>
      {rows.length > 0 && <>
        <div className="fw-rank-tools">
          <input aria-label={`Search ${title}`} type="search" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="Filter values…" />
          <button type="button" className="fw-sort-button" onClick={() => {
            if (sort === "count") setDescending((value) => !value);
            else { setSort("count"); setDescending(true); }
          }} aria-label={`Sort ${title} by request count`}>Requests {sort === "count" ? descending ? "↓" : "↑" : ""}</button>
          <button type="button" className="fw-sort-button" onClick={() => {
            if (sort === "value") setDescending((value) => !value);
            else { setSort("value"); setDescending(false); }
          }} aria-label={`Sort ${title} by value`}>Value {sort === "value" ? descending ? "↓" : "↑" : ""}</button>
        </div>
        <div className="fw-rank-list">{shown.map((row) => {
          const percent = total ? (row.count / total) * 100 : 0;
          const isSelected = selected === row.value;
          return (
            <div className={`fw-rank-item ${isSelected ? "is-expanded" : ""}`} key={row.value}>
              <button type="button" className="fw-rank-row" aria-expanded={isSelected} onClick={() => setSelected(isSelected ? null : row.value)}>
                <span className="fw-rank-value" title={row.value}>{row.value}</span>
                <span className="fw-rank-amount">{row.count.toLocaleString()}</span>
                <span className="fw-rank-percent">{percent.toFixed(percent < 1 && percent > 0 ? 1 : 0)}%</span>
              </button>
              <div className="fw-rank-bar"><i style={{ width: `${Math.min(100, percent)}%` }} /></div>
              {isSelected && <div className="fw-rank-detail"><span>Requests <b>{row.count.toLocaleString()}</b></span><span>Share <b>{percent.toFixed(2)}%</b></span>{row.country && <span>Local GeoIP country <b>{row.country}</b></span>}</div>}
            </div>
          );
        })}</div>
        {filtered.length > pageSize && <div className="fw-rank-pagination"><span>Page {page + 1} of {pages}</span><div><button type="button" disabled={page === 0} onClick={() => setPage((value) => value - 1)}>Previous</button><button type="button" disabled={page + 1 >= pages} onClick={() => setPage((value) => value + 1)}>Next</button></div></div>}
      </>}
      {shown.length === 0 && <p className="empty">{rows.length ? "No values match this filter." : empty}</p>}
    </article>
  );
}

export function ObservabilityView() {
  const { state } = useCloud();
  const data = state.observability;
  return (
    <>
      <header className="page-head"><div><h2>Observability</h2><p>Status counts and latency percentiles from requests this server stored in the last 24 hours.</p></div></header>
      {!data && <p className="empty">No observability sample yet.</p>}
      {data && (
        <>
          <section className="stats">
            <article className="stat"><div><b>{data.samples}</b><span>Requests</span></div></article>
            <article className="stat"><div><b>{data.p50 == null ? "No samples" : `${data.p50} ms`}</b><span>p50 duration</span></div></article>
            <article className="stat"><div><b>{data.p95 == null ? "No samples" : `${data.p95} ms`}</b><span>p95 duration</span></div></article>
            <article className="stat"><div><b>{data.p99 == null ? "No samples" : `${data.p99} ms`}</b><span>p99 duration</span></div></article>
          </section>
          <article className="panel">
            <div className="sub">2xx {data.statuses.s2xx} · 3xx {data.statuses.s3xx} · 4xx {data.statuses.s4xx} · 5xx {data.statuses.s5xx}</div>
            <ul>{data.unavailable.map((line) => <li key={line}>{line}</li>)}</ul>
          </article>
        </>
      )}
    </>
  );
}

export function SpeedView() {
  const { state } = useCloud();
  const vitals = state.vitals;
  return (
    <>
      <header className="page-head"><div><h2>Speed</h2><p>{vitals?.note}</p></div></header>
      <article className="panel"><h3>Real Experience Score</h3><b>{vitals?.res == null ? "No samples" : vitals.res}</b></article>
      <div className="cards">
        {vitals?.metrics.map((metric) => (
          <article key={metric.metric} className="panel">
            <h3>{metric.metric}</h3>
            <b>{metric.p75 == null ? "No samples" : metric.metric === "CLS" ? metric.p75.toFixed(3) : `${Math.round(metric.p75)} ms`}</b>
            <p className="sub">{metric.samples} samples · p75</p>
          </article>
        ))}
      </div>
    </>
  );
}

export function BuildsView() {
  const { state, call, setToast } = useCloud();
  const [selectedProject, setSelectedProject] = useState("");
  const [pending, setPending] = useState(false);
  const projects = state.projects.filter((project) => project.repoUrl);
  const projectId = projects.find((project) => project.id === selectedProject)?.id ?? projects[0]?.id ?? "";

  return (
    <>
      <header className="page-head">
        <div>
          <h2>Web builds</h2>
          <p>Build requests are recorded, but execution is disabled. Android builds and cache purges are not supported here.</p>
        </div>
        <form className="form-row" onSubmit={(e) => {
          e.preventDefault();
          if (!projectId || pending) return;
          setPending(true);
          void run(() => call("builds", { method: "POST", body: JSON.stringify({ projectId, target: "web" }) }), setToast, "Build request recorded").finally(() => setPending(false));
        }}>
          <Select
            ariaLabel="Project"
            value={projectId}
            disabled={!projects.length}
            fill
            placeholder={projects.length ? "Project" : "No project with a repository"}
            options={projects.map((project) => ({ value: project.id, label: project.name }))}
            onValueChange={setSelectedProject}
          />
          <button className="primary" type="submit" disabled={!projectId || pending}>{pending ? "Submitting…" : "Request web build"}</button>
        </form>
      </header>

      <article className="panel">
        {state.builds.map((build) => (
          <div key={build.id} className="list-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <div className="name"><strong>{build.project}</strong> · <span style={{ opacity: 0.8 }}>{build.target}</span> · <span style={{ color: build.status === "success" || build.status === "live" ? "#3ddc84" : "#ffaa00" }}>{build.status}</span></div>
              <div className="sub">{build.note} · <ClientTime ts={build.createdAt} /></div>
            </div>
          </div>
        ))}
        {state.builds.length === 0 && <p className="empty">No build requests stored.</p>}
      </article>
    </>
  );
}

export function WorkflowsView() {
  const { state, call, setToast } = useCloud();
  const [name, setName] = useState("");
  const [steps, setSteps] = useState('[{"function":"quote"}]');
  const [drive, setDrive] = useState("");
  return (
    <>
      <header className="page-head"><div><h2>Workflows and drives</h2><p>A workflow runs an ordered list of your functions and stops at the first failure. Drives are real directories on this server, not microVM volumes.</p></div></header>
      <form className="form-row" onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(steps || "[]");
          } catch {
            setToast("Steps must be a JSON array");
            return undefined;
          }
          const result = await call("workflows", { method: "POST", body: JSON.stringify({ name, steps: parsed }) });
          setName((value) => value === name ? "" : value);
          return result;
        }, setToast, "Workflow saved");
      }}>
        <input aria-label="Workflow name" placeholder="nightly-audit" value={name} onChange={(e) => setName(e.target.value)} required />
        <button className="primary" type="submit">Save workflow</button>
      </form>
      <article className="panel">
        <label className="sub" htmlFor="wf-steps">Steps: a JSON array of {"{"} function, input {"}"} referencing a function name or id</label>
        <textarea id="wf-steps" className="code" rows={3} value={steps} onChange={(e) => setSteps(e.target.value)} spellCheck={false} />
      </article>
      <article className="panel">
        {state.workflows.map((workflow) => (
          <div key={workflow.id} className="list-row" style={{ gridTemplateColumns: "1fr auto" }}>
            <div>
              <div className="name">{workflow.name}</div>
              <div className="sub">{workflow.stepCount ?? 0} step{workflow.stepCount === 1 ? "" : "s"} · {workflow.lastRun ? `${workflow.lastRun.status}: ${workflow.lastRun.note}` : "No run recorded"}</div>
            </div>
            <button className="ghost" type="button" onClick={() => run(() => call(`workflows/${workflow.id}/run`, { method: "POST" }), setToast, "Workflow ran")}>Run</button>
          </div>
        ))}
        {state.workflows.length === 0 && <p className="empty">No workflows stored.</p>}
      </article>
      <form className="form-row" onSubmit={(e) => { e.preventDefault(); void run(async () => { const result = await call("drives", { method: "POST", body: JSON.stringify({ name: drive }) }); setDrive((value) => value === drive ? "" : value); return result; }, setToast, "Directory created"); }}>
        <input aria-label="Drive name" placeholder="workspace" value={drive} onChange={(e) => setDrive(e.target.value)} required />
        <button className="primary" type="submit">Create drive directory</button>
      </form>
      <article className="panel">
        {state.drives.map((item) => <div key={item.id} className="list-row"><div className="name">{item.name}</div><div className="sub">{item.bytes == null ? "unreadable" : formatBytes(item.bytes)} on disk</div></div>)}
        {state.drives.length === 0 && <p className="empty">No drive directories yet.</p>}
      </article>
      <article className="panel">
        <h3>Platform boundaries</h3>
        {state.capabilities.map((item) => (
          <div key={item.name} className="list-row">
            <div className="name">{item.name}</div>
            <div className={`sub ${item.state === "unavailable" ? "notice" : ""}`}>{item.state} · {item.detail}</div>
          </div>
        ))}
      </article>
    </>
  );
}

/** Renders an 18-decimal u128 base-unit string without floating-point rounding. */
function baseUnits(raw: string): string {
  const digits = raw.replace(/^0+(?=\d)/, "");
  const padded = digits.padStart(19, "0");
  const whole = padded.slice(0, -18).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = padded.slice(-18).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

export function ProofOfReserveView() {
  const por = useCloud().state.por;
  const attestation = por.attestation;
  return (
    <>
      <header className="page-head">
        <div>
          <h2>Proof of reserve</h2>
          <p>Reconciliation runs in the Rust por-kernel; this console stores and serves its output read-only. It never computes a reserve ratio, so until an attestation is published the state is honestly unverified.</p>
        </div>
      </header>
      <article className="panel">
        <div className={`sub ${por.verified ? "" : "notice"}`}>{por.verified ? "verified" : "not verified by this console"} · {por.reason}</div>
      </article>
      {attestation && !por.verified && (
        <p className="banner bad">This console did not verify these signatures. The figures below are the stored payload, not a checked reserve.</p>
      )}
      {attestation && (
        <>
          <section className="stats">
            <article className="stat"><div><b>{attestation.status}</b><span>Reserve status</span></div></article>
            <article className="stat"><div><b>{(attestation.reserveRatioBps / 100).toFixed(2)}%</b><span>Reserve ratio</span></div></article>
            <article className="stat"><div><b>{attestation.evidenceAgeSec}s</b><span>Evidence age</span></div></article>
            <article className="stat"><div><b>{attestation.ledgerSequence ?? "—"}</b><span>Ledger sequence</span></div></article>
          </section>
          <article className="panel">
            <h3>Balance sheet (18-decimal base units)</h3>
            <div className="list-row"><div className="name">Total backing</div><div className="sub">{baseUnits(attestation.totalBackingBase)}</div></div>
            <div className="list-row"><div className="name">Total liabilities</div><div className="sub">{baseUnits(attestation.totalLiabilitiesBase)}</div></div>
            <div className="list-row"><div className="name">Net difference</div><div className="sub">{baseUnits(attestation.netDifferenceBase)}</div></div>
          </article>
          <article className="panel">
            <div className="list-row"><div className="name">Digest</div><div className="sub">{attestation.digest ?? "not provided"}</div></div>
            <div className="list-row"><div className="name">Quorum</div><div className="sub">{attestation.quorum ?? "not provided"}{attestation.quorum?.startsWith("verified:") ? " — checked by this console" : ""}</div></div>
            <div className="list-row"><div className="name">Observed</div><div className="sub"><ClientTime ts={attestation.observedAt} /></div></div>
            <div className="list-row"><div className="name">Recorded</div><div className="sub"><ClientTime ts={attestation.recordedAt} /></div></div>
          </article>
        </>
      )}
    </>
  );
}
