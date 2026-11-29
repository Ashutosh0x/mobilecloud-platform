"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import * as echarts from "echarts";
import { useCloud, type RangeKey } from "@/lib/store";
import { Icon } from "./Icons";
import { Select } from "./Select";
import { SecurityScorePanel } from "./SecurityScore";
import { ClientTime } from "./Time";

type FirewallRule = {
  id: string; name: string; action: string; matchKey: string; matchOp: string;
  matchValue: string; headerName: string | null; limitCount: number | null;
  windowSec: number | null; enabled: number; priority: number;
};
type FirewallEvent = {
  id: string; ruleId: string | null; ruleName?: string | null; action: string;
  path: string; ip: string; at: number; method?: string | null; requestId?: string | null;
  userAgent?: string | null; host?: string | null; ja4?: string | null;
};
type TrafficRank = { value: string; count: number; country?: string | null; asn?: number | null; asnName?: string | null };
type TrafficBucket = { start: number; requests: number; allowed: number; denied: number; logged: number; rateLimited: number; challenged: number };
type TrafficFirewall = { evaluated: number; allowed: number; denied: number; logged: number; rateLimited: number; challenged: number };
type Traffic = {
  window: string; requests: number; firewall: TrafficFirewall;
  buckets: TrafficBucket[]; topPaths: TrafficRank[];
  topAgents: TrafficRank[]; topJa4: TrafficRank[]; topIps: TrafficRank[];
  topAsns: { asn: number | null; name: string | null; count: number }[];
  distributionTotals: { path: number; ip: number; user_agent: number; ja4: number };
  crawlerTokens: TrafficRank[]; notes: string[];
};

type ActionKey = "all" | "allowed" | "denied" | "challenged" | "logged" | "rateLimited";
type TabKey = "overview" | "traffic" | "rules" | "audit";

const RANGES: { key: RangeKey; label: string }[] = [
  { key: "5m", label: "Last 5m" },
  { key: "15m", label: "Last 15m" },
  { key: "30m", label: "Last 30m" },
  { key: "1h", label: "Last hour" },
  { key: "6h", label: "Last 6h" },
  { key: "24h", label: "Last 24h" },
  { key: "7d", label: "Last 7d" },
  { key: "30d", label: "Last 30d" },
];

const SERIES_META: Record<Exclude<ActionKey, "all">, { label: string; color: string }> = {
  allowed: { label: "Allowed", color: "#20c878" },
  denied: { label: "Denied", color: "#ff5364" },
  challenged: { label: "Challenged", color: "#ffad42" },
  logged: { label: "Logged", color: "#a678ff" },
  rateLimited: { label: "Rate limited", color: "#ff8a3d" },
};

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
  const [tab, setTab] = useState<TabKey>("overview");
  const [range, setRange] = useState<RangeKey>("24h");
  const [traffic, setTraffic] = useState<Traffic | null>(state.firewall.traffic ?? null);
  const [trafficError, setTrafficError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [live, setLive] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<number>(Date.now());

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const result = await call(`firewall/traffic?range=${range}`);
      setTraffic(result as Traffic);
      setTrafficError(null);
      setLastUpdated(Date.now());
    } catch (reason: unknown) {
      setTrafficError(reason instanceof Error ? reason.message : "Traffic could not be loaded");
    } finally {
      setRefreshing(false);
    }
  }, [call, range]);

  useEffect(() => {
    void refresh();
    if (!live) return;
    const timer = window.setInterval(() => { void refresh(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [refresh, live]);

  return (
    <div className="firewall-page">
      <header className="fw-header">
        <div className="fw-header-main">
          <h2 className="fw-page-title"><Icon name="shield" size={22} weight="bold" />Firewall</h2>
          <p className="fw-subtitle">Request protection and security activity for this MobileCloud control plane.</p>
        </div>
        <div className="fw-header-actions">
          <span className={`fw-status ${state.firewall.rules.some((r) => r.enabled && r.action !== "log") ? "is-active" : ""}`}>
            <i />{state.firewall.rules.some((r) => r.enabled && r.action !== "log") ? "Protection active" : "Rules engine ready"}
          </span>
          <span className="fw-updated"><Icon name="clock" size={12} />{lastUpdated ? <ClientTime ts={lastUpdated} /> : "—"}</span>
          <button className="fw-ghost-btn" type="button" onClick={() => setLive((v) => !v)} aria-pressed={live} title="Toggle live updates">
            <Icon name={live ? "pause" : "play"} size={13} />{live ? "Live" : "Paused"}
          </button>
          <button className="fw-ghost-btn" type="button" onClick={() => { void refresh(); }} disabled={refreshing} title="Refresh">
            <span className={refreshing ? "is-spinning" : ""}><Icon name="arrow-clockwise" size={13} /></span>Refresh
          </button>
          <button className="fw-primary-btn" type="button" onClick={() => setTab("rules")}>
            <Icon name="plus" size={14} weight="bold" />Create rule
          </button>
        </div>
      </header>

      <div className="fw-scope">
        <span className="fw-scope-mark"><Icon name="shield" size={13} weight="bold" /></span>
        <span><b>Control-plane scope</b> · Rules protect authenticated API routes handled by this process. They are not a global edge WAF.</span>
      </div>

      <nav className="fw-tabs" role="tablist" aria-label="Firewall sections">
        {([
          ["overview", "Overview", "gauge"],
          ["traffic", "Traffic", "chart"],
          ["rules", `Rules${state.firewall.rules.length ? ` · ${state.firewall.rules.length}` : ""}`, "shield"],
          ["audit", "Audit log", "logs"],
        ] as const).map(([key, label, icon]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "on" : ""} onClick={() => setTab(key)}>
            <Icon name={icon} size={15} />{label}
          </button>
        ))}
        <div className="fw-tabs-spacer" />
        <div className="fw-range-group" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r.key} type="button" className={range === r.key ? "on" : ""} onClick={() => setRange(r.key)}>{r.label}</button>
          ))}
        </div>
      </nav>

      {tab === "overview" && (
        <OverviewTab
          traffic={traffic}
          range={range}
          rules={state.firewall.rules}
          events={state.firewall.events}
          onJumpTraffic={() => setTab("traffic")}
          onJumpAudit={() => setTab("audit")}
          error={trafficError}
        />
      )}

      {tab === "traffic" && (
        <TrafficTab
          traffic={traffic}
          events={state.firewall.events}
          range={range}
          live={live}
          error={trafficError}
        />
      )}

      {tab === "rules" && <RulesTab />}
      {tab === "audit" && <AuditLog events={state.firewall.events} />}
    </div>
  );
}

/* ---------------------------------------------------------------- Overview */

function OverviewTab({ traffic, range, rules, events, onJumpTraffic, onJumpAudit, error }: {
  traffic: Traffic | null; rules: FirewallRule[]; events: FirewallEvent[]; range: RangeKey;
  onJumpTraffic: () => void; onJumpAudit: () => void; error: string | null;
}) {
  const active = rules.filter((r) => r.enabled).length;
  const protectionActive = rules.some((r) => r.enabled && r.action !== "log");
  const recent = events.slice(0, 5);
  const rangeLabel = RANGES.find((r) => r.key === range)?.label ?? range;

  return (
    <>
      <SecurityScorePanel />
      <section className="fw-metrics" aria-label="Firewall metrics">
        <Metric label="Requests observed" value={traffic?.requests} detail={`Control-plane API · ${rangeLabel}`} tone="blue" icon="chart" />
        <Metric label="Enabled rules" value={active} detail={`${rules.length - active} disabled`} tone="green" icon="shield" />
        <Metric label="Blocked" value={traffic?.firewall.denied} detail="Enforced deny rules" tone="red" icon="cross" />
        <Metric label="Rate limited" value={traffic?.firewall.rateLimited} detail="Rate-limit matches that returned 429" tone="amber" icon="gauge" />
      </section>

      <section className="fw-chart-card">
        <div className="fw-chart-card-head">
          <div>
            <h3><Icon name="chart" size={16} />Request volume</h3>
            <p className="sub">Time-bucketed requests by observed status and rule action</p>
          </div>
          <button className="fw-ghost-btn" type="button" onClick={onJumpTraffic}>Open Traffic <Icon name="arrow-right" size={12} /></button>
        </div>
        {error ? <p className="banner bad" role="alert">{error}</p> : <TrafficChart traffic={traffic} height={260} compact />}
      </section>

      <section className="fw-overview-grid">
        <article className="panel fw-capabilities">
          <div className="panel-head"><h3><Icon name="shield" size={16} />Protection layers</h3><span className="sub">Current process</span></div>
          <Capability label="Custom rules" icon="shield" state={active ? "active" : "ready"} detail={`${active} enabled · ordered evaluation`} />
          <Capability label="IP and CIDR matching" icon="globe" state="active" detail="Trusted ingress address only" />
          <Capability label="Rate limiting" icon="gauge" state={rules.some((r) => r.enabled && r.action === "rate_limit") ? "active" : "ready"} detail="Per rule and client address" />
          <Capability label="Bot scoring / managed rules" icon="warning" state="unavailable" detail="Not configured; no bot score is claimed" />
          <Capability label="JA4" icon="passkey" state="limited" detail="Matches a validated upstream header; TLS is not parsed here" />
          <div className="fw-cap-footnote"><span className={`fw-dot ${protectionActive ? "is-green" : "is-amber"}`} />{protectionActive ? "At least one enforcing rule is active" : "No enforcing rule is active; only logging"}</div>
        </article>
        <article className="panel fw-recent">
          <div className="panel-head"><h3><Icon name="activity" size={16} />Recent rule matches</h3><button className="fw-ghost-btn" type="button" onClick={onJumpAudit}>View audit log <Icon name="arrow-right" size={12} /></button></div>
          {recent.map((event) => (
            <div key={event.id} className="fw-event-row">
              <ActionBadge action={event.action} />
              <div className="fw-event-copy"><b>{event.path}</b><span>{event.method ?? "—"} · {event.ip} · <ClientTime ts={event.at} /></span></div>
            </div>
          ))}
          {!recent.length && <p className="empty">No matching request has been recorded yet.</p>}
        </article>
      </section>
    </>
  );
}

/* ------------------------------------------------------------------ Traffic */

function TrafficTab({ traffic, events, range, live, error }: {
  traffic: Traffic | null; events: FirewallEvent[]; range: RangeKey; live: boolean; error: string | null;
}) {
  const [action, setAction] = useState<ActionKey>("all");
  const [drawerIp, setDrawerIp] = useState<string | null>(null);
  const [drawerEvent, setDrawerEvent] = useState<FirewallEvent | null>(null);

  const totals = useMemo(() => ({
    all: traffic?.requests ?? 0,
    allowed: traffic?.firewall.allowed ?? 0,
    denied: traffic?.firewall.denied ?? 0,
    challenged: traffic?.firewall.challenged ?? 0,
    logged: traffic?.firewall.logged ?? 0,
    rateLimited: traffic?.firewall.rateLimited ?? 0,
  }), [traffic]);

  const rangeLabel = RANGES.find((r) => r.key === range)?.label ?? range;
  const ipDetail = useMemo(() => {
    if (!drawerIp) return null;
    const matches = events.filter((e) => e.ip === drawerIp);
    const paths = countBy(matches, (e) => e.path);
    const rules = countBy(matches, (e) => e.ruleName ?? e.ruleId ?? "Unknown rule");
    const actions = countBy(matches, (e) => e.action);
    const uas = countBy(matches, (e) => e.userAgent ?? "unknown");
    const ja4s = countBy(matches, (e) => e.ja4 ?? "none");
    const topIp = traffic?.topIps.find((r) => r.value === drawerIp);
    return { ip: drawerIp, country: topIp?.country, count: topIp?.count ?? matches.length, paths, rules, actions, uas, ja4s, lastSeen: matches[0]?.at };
  }, [drawerIp, events, traffic]);

  return (
    <div className="fw-traffic-page">
      <div className="fw-action-tabs" role="tablist" aria-label="Traffic by action">
        <ActionTab active={action === "all"} onClick={() => setAction("all")} icon="globe" label="All traffic" value={totals.all} color="#1685ff" />
        <ActionTab active={action === "allowed"} onClick={() => setAction("allowed")} icon="check" label="Allowed" value={totals.allowed} color={SERIES_META.allowed.color} />
        <ActionTab active={action === "denied"} onClick={() => setAction("denied")} icon="cross" label="Denied" value={totals.denied} color={SERIES_META.denied.color} />
        <ActionTab active={action === "challenged"} onClick={() => setAction("challenged")} icon="warning" label="Challenged" value={totals.challenged} color={SERIES_META.challenged.color} hint="Proof-of-work challenges issued" />
        <ActionTab active={action === "logged"} onClick={() => setAction("logged")} icon="logs" label="Logged" value={totals.logged} color={SERIES_META.logged.color} />
        <ActionTab active={action === "rateLimited"} onClick={() => setAction("rateLimited")} icon="gauge" label="Rate limited" value={totals.rateLimited} color={SERIES_META.rateLimited.color} />
      </div>

      {error && <p className="banner bad" role="alert">{error}</p>}
      {!traffic && !error && <div className="panel fw-loading"><div className="skeleton" style={{ height: 320 }} /></div>}

      {traffic && (
        <>
          <section className="fw-chart-card">
            <div className="fw-chart-card-head">
              <div>
                <h3><Icon name="chart" size={16} />Request volume · {action === "all" ? "all actions" : SERIES_META[action as Exclude<ActionKey, "all">].label}</h3>
                <p className="sub">{rangeLabel} · {live ? "updates every 30s" : "paused"}</p>
              </div>
            </div>
            <TrafficChart traffic={traffic} height={340} action={action} />
          </section>

          <div className="fw-rank-grid">
            <TopPanel title="Top IPs" icon="globe" rows={traffic.topIps} total={traffic.distributionTotals.ip} empty="No trusted client IPs stored." onSelect={(row) => setDrawerIp(row.value)} />
            <TopPanel title="Top JA4 digests" icon="passkey" rows={traffic.topJa4} total={traffic.distributionTotals.ja4} empty="No shaped JA4 header observed." />
            <TopPanel title="Top AS names" icon="globe" rows={[]} total={0} empty="ASN enrichment is not measured by this process." unsupported />
            <TopPanel title="Top user agents" icon="globe" rows={traffic.topAgents} total={traffic.distributionTotals.user_agent} empty="No User-Agent values stored." />
            <TopPanel title="Top request paths" icon="globe" rows={traffic.topPaths} total={traffic.distributionTotals.path} empty="No paths stored in this range." />
            <TopPanel title="Crawler tokens" icon="warning" rows={traffic.crawlerTokens} total={traffic.distributionTotals.user_agent} empty="No known crawler token in a stored User-Agent." />
          </div>

          <details className="panel fw-notes"><summary>Data scope and measurement notes</summary><ul>{traffic.notes.map((n) => <li key={n}>{n}</li>)}</ul></details>
        </>
      )}

      {ipDetail && (
        <Drawer title={`IP investigation`} onClose={() => setDrawerIp(null)}>
          <IPInvestigation detail={ipDetail} />
        </Drawer>
      )}
      {drawerEvent && (
        <Drawer title="Request inspection" onClose={() => setDrawerEvent(null)}>
          <RequestInspection event={drawerEvent} />
        </Drawer>
      )}
    </div>
  );
}

function ActionTab({ active, onClick, icon, label, value, color, hint }: {
  active: boolean; onClick: () => void; icon: string; label: string; value: number; color: string; hint?: string;
}) {
  return (
    <button type="button" role="tab" aria-selected={active} className={`fw-action-tab ${active ? "on" : ""}`} onClick={onClick} style={{ "--ac": color } as CSSProperties}>
      <span className="fw-action-tab-head"><Icon name={icon} size={14} />{label}</span>
      <strong>{value == null ? "—" : new Intl.NumberFormat().format(value)}</strong>
      {hint && <span className="fw-action-tab-hint">{hint}</span>}
    </button>
  );
}

/* --------------------------------------------------------------- Traffic chart */

function TrafficChart({ traffic, height = 320, action = "all", compact = false }: {
  traffic: Traffic | null; height?: number; action?: ActionKey; compact?: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current, undefined, { renderer: "svg" });
    chartRef.current = chart;
    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    const ro = new ResizeObserver(onResize);
    ro.observe(ref.current);
    return () => {
      window.removeEventListener("resize", onResize);
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const buckets = traffic?.buckets ?? [];
    if (!buckets.length) {
      chart.clear();
      return;
    }
    const times = buckets.map((b) => b.start);
    const bucketValue = (b: TrafficBucket, key: keyof typeof SERIES_META) =>
      b[key as "allowed" | "denied" | "logged" | "rateLimited" | "challenged"];
    const seriesDefs = (Object.keys(SERIES_META) as (keyof typeof SERIES_META)[]).map((key) => {
      const meta = SERIES_META[key];
      return {
        name: meta.label,
        type: "line",
        smooth: true,
        symbol: "none",
        sampling: "lttb",
        lineStyle: { width: 1.6, color: meta.color },
        itemStyle: { color: meta.color },
        areaStyle: action === key ? { opacity: 0.12, color: meta.color } : undefined,
        data: buckets.map((b) => [b.start, bucketValue(b, key)]),
      };
    });
    const visible = action === "all" ? seriesDefs.map((s) => s.name) : [SERIES_META[action].label];

    chart.setOption({
      animation: false,
      backgroundColor: "transparent",
      grid: { left: 46, right: 18, top: 18, bottom: 30, containLabel: false },
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(10,16,18,0.96)",
        borderColor: "rgba(255,255,255,0.08)",
        textStyle: { color: "#e6edee", fontSize: 11 },
        axisPointer: { type: "line", lineStyle: { color: "rgba(255,255,255,0.18)", type: "dashed" }, label: { show: true, formatter: (p: { value: number }) => new Date(p.value).toLocaleString() } },
        formatter: (params: { axisValue: number; seriesName: string; value: number[] }[]) => {
          const lines = params.map((p) => `<div style="display:flex;justify-content:space-between;gap:14px"><span>${p.seriesName}</span><b>${p.value[1].toLocaleString()}</b></div>`);
          return `<div style="font-size:10px;color:#9aa6a9;margin-bottom:4px">${new Date(params[0].axisValue).toLocaleString()}</div>${lines.join("")}`;
        },
      },
      legend: compact ? { show: false } : {
        show: true, top: 0, right: 8, textStyle: { color: "#9aa6a9", fontSize: 11 }, itemWidth: 10, itemHeight: 10, itemGap: 14,
      },
      xAxis: {
        type: "time",
        axisLine: { lineStyle: { color: "rgba(255,255,255,0.08)" } },
        axisLabel: { color: "#6b777a", fontSize: 10, hideOverlap: true },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: "#6b777a", fontSize: 10, formatter: (v: number) => v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : String(v) },
        splitLine: { lineStyle: { color: "rgba(255,255,255,0.05)" } },
      },
      dataZoom: compact ? [] : [
        { type: "inside", xAxisIndex: 0, filterMode: "none" },
        { type: "slider", xAxisIndex: 0, height: 18, bottom: 4, borderColor: "transparent", backgroundColor: "rgba(255,255,255,0.03)", fillerColor: "rgba(22,133,255,0.12)", handleStyle: { color: "#1685ff" }, textStyle: { color: "#6b777a", fontSize: 9 } },
      ],
      series: seriesDefs,
    }, true);
    chart.dispatchAction({ type: "legendUnSelect" });
    visible.forEach((name) => chart.dispatchAction({ type: "legendSelect", name }));
  }, [traffic, action, compact]);

  return <div ref={ref} className="fw-echart" style={{ width: "100%", height }} aria-label="Request volume chart" />;
}

/* ------------------------------------------------------------- Top panels */

function TopPanel({ title, icon, rows, total, empty, unsupported, onSelect }: {
  title: string; icon: string; rows: TrafficRank[]; total: number; empty: string; unsupported?: boolean; onSelect?: (row: TrafficRank) => void;
}) {
  const [q, setQ] = useState("");
  const max = Math.max(1, ...rows.map((r) => r.count));
  const filtered = rows.filter((r) => !q.trim() || r.value.toLowerCase().includes(q.toLowerCase()) || (r.country ?? "").toLowerCase().includes(q.toLowerCase()));
  const shown = filtered.slice(0, 6);
  return (
    <article className="panel fw-rank">
      <div className="fw-rank-head">
        <div><h3>{title}</h3><span className="sub">{total ? `${total.toLocaleString()} observations` : "—"}</span></div>
        <span className="fw-rank-count">{rows.length}</span>
      </div>
      {rows.length > 0 && (
        <>
          <div className="fw-rank-tools"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter…" aria-label={`Filter ${title}`} /></div>
          <div className="fw-rank-list">
            {shown.map((row) => {
              const pct = total ? (row.count / total) * 100 : 0;
              return (
                <div key={row.value} className="fw-rank-item">
                  <button type="button" className="fw-rank-row" onClick={() => onSelect?.(row)} disabled={!onSelect}>
                    <span className="fw-rank-value" title={row.value}>
                      {row.country && <span className="fw-flag" title={row.country}>{flagEmoji(row.country)}</span>}
                      {row.value}
                    </span>
                    <span className="fw-rank-bar-mini"><i style={{ width: `${(row.count / max) * 100}%` }} /></span>
                    <span className="fw-rank-amount">{row.count.toLocaleString()}</span>
                    <span className="fw-rank-percent">{pct.toFixed(pct < 1 && pct > 0 ? 1 : 0)}%</span>
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}
      {rows.length === 0 && <p className="empty">{unsupported ? empty : empty}</p>}
      {rows.length > 0 && !shown.length && <p className="empty">No values match this filter.</p>}
    </article>
  );
}

/* ----------------------------------------------------------- Investigation */

function IPInvestigation({ detail }: { detail: IpDetail }) {
  return (
    <div className="fw-invest">
      <div className="fw-invest-head">
        <code className="fw-invest-ip">{detail.ip}</code>
        {detail.country && <span className="fw-action-badge is-allow"><Icon name="globe" size={11} />{detail.country}</span>}
        <span className="fw-action-badge is-log">{detail.count.toLocaleString()} requests</span>
      </div>
      <InvestGroup title="Firewall actions">{kvRows(detail.actions)}</InvestGroup>
      <InvestGroup title="Matched rules">{kvRows(detail.rules)}</InvestGroup>
      <InvestGroup title="Request paths">{kvRows(detail.paths)}</InvestGroup>
      <InvestGroup title="User agents">{kvRows(detail.uas)}</InvestGroup>
      <InvestGroup title="JA4 digests">{kvRows(detail.ja4s)}</InvestGroup>
      {detail.lastSeen && <p className="sub">Last seen <ClientTime ts={detail.lastSeen} /></p>}
      <p className="fw-invest-note">Counts derive from stored audit events for this IP. Per-IP path/User-Agent breakdown is limited to events captured by rule matches, not every raw request.</p>
    </div>
  );
}

// helper type alias for the memo return
type IpDetail = { ip: string; country?: string | null; count: number; paths: [string, number][]; rules: [string, number][]; actions: [string, number][]; uas: [string, number][]; ja4s: [string, number][]; lastSeen?: number };

function RequestInspection({ event }: { event: FirewallEvent }) {
  return (
    <div className="fw-invest">
      <div className="fw-invest-head">
        <ActionBadge action={event.action} />
        <code className="fw-invest-path">{event.method ?? "—"} {event.path}</code>
      </div>
      <dl className="fw-inspect-grid">
        <Field label="Timestamp"><ClientTime ts={event.at} /></Field>
        <Field label="Request ID"><code>{event.requestId ?? "Not captured"}</code></Field>
        <Field label="Source IP"><code>{event.ip}</code></Field>
        <Field label="Host"><code>{event.host ?? "Not captured"}</code></Field>
        <Field label="Matched rule"><code>{event.ruleName ?? event.ruleId ?? "Rule no longer exists"}</code></Field>
        <Field label="JA4 digest"><code>{event.ja4 ?? "Not observed"}</code></Field>
        <Field label="User-Agent" full><code>{event.userAgent ?? "Not captured"}</code></Field>
      </dl>
      <p className="fw-invest-note">Query string, cookies and sensitive headers are intentionally not persisted by this control plane.</p>
    </div>
  );
}

function InvestGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="fw-invest-group">
      <h4>{title}</h4>
      {children}
    </div>
  );
}

function kvRows(map: [string, number][]) {
  if (!map.length) return <p className="empty">None recorded.</p>;
  return (
    <ul className="fw-kv-list">
      {map.slice(0, 8).map(([k, v]) => (
        <li key={k}><span className="fw-kv-key" title={k}>{k}</span><span className="fw-kv-val">{v.toLocaleString()}</span></li>
      ))}
    </ul>
  );
}

function Field({ label, children, full }: { label: string; children: ReactNode; full?: boolean }) {
  return (
    <div className={`fw-field ${full ? "is-full" : ""}`}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/* ----------------------------------------------------------------- Drawer */

function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fw-drawer-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <aside className="fw-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="fw-drawer-head">
          <h3>{title}</h3>
          <button className="fw-ghost-btn" type="button" onClick={onClose} aria-label="Close"><Icon name="cross" size={14} /></button>
        </div>
        <div className="fw-drawer-body">{children}</div>
      </aside>
    </div>
  );
}

/* ------------------------------------------------------------------- Rules */

function RulesTab() {
  const { state, call, setToast } = useCloud();
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", description: "", action: "log", matchKey: "path", matchOp: "starts_with", matchValue: "/api/", headerName: "", limitCount: "30", windowSec: "60" });
  const active = state.firewall.rules.filter((r) => r.enabled).length;

  function reset() { setForm({ name: "", description: "", action: "log", matchKey: "path", matchOp: "starts_with", matchValue: "/api/", headerName: "", limitCount: "30", windowSec: "60" }); setEditingId(null); setOpen(false); }
  function openNew() { reset(); setOpen(true); }
  function edit(rule: FirewallRule) {
    setForm({ name: rule.name, description: "", action: rule.action, matchKey: rule.matchKey, matchOp: rule.matchOp, matchValue: rule.matchValue, headerName: rule.headerName ?? "", limitCount: String(rule.limitCount ?? 30), windowSec: String(rule.windowSec ?? 60) });
    setEditingId(rule.id); setOpen(true);
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    const payload = { ...form, limitCount: Number(form.limitCount), windowSec: Number(form.windowSec) };
    const ok = await run(() => call(editingId ? `firewall/${editingId}` : "firewall", { method: editingId ? "PATCH" : "POST", body: JSON.stringify(payload) }), setToast, editingId ? "Rule updated" : "Rule saved");
    if (ok) reset();
  }
  const summary = `When ${form.matchKey} ${form.matchOp} "${form.matchValue}"${form.headerName ? ` (header ${form.headerName})` : ""} → ${form.action}${form.action === "rate_limit" ? ` ${form.limitCount}/${form.windowSec}s` : ""}`;

  return (
    <>
      {open && (
        <form className="panel fw-rule-form" onSubmit={save}>
          <div className="panel-head"><div><h3><Icon name={editingId ? "pencil" : "plus"} size={16} />{editingId ? "Edit rule" : "Create a rule"}</h3><p className="sub">Evaluated in priority order; the first allow or deny match ends evaluation.</p></div><button className="fw-ghost-btn" type="button" onClick={reset}>Cancel</button></div>
          <div className="fw-form-grid">
            <label>Rule name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={80} required placeholder="Block suspicious path" /></label>
            <label>Description<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} maxLength={160} placeholder="Optional note" /></label>
            <label>Action<Select ariaLabel="Action" value={form.action} options={[{ value: "allow", label: "Allow and stop" }, { value: "deny", label: "Block" }, { value: "log", label: "Log and continue" }, { value: "rate_limit", label: "Rate limit" }] } onValueChange={ (next) => setForm({ ...form, action: next }) } /></label>
            <label>Match field<Select ariaLabel="Match field" value={form.matchKey} options={[{ value: "path", label: "Request path" }, { value: "method", label: "HTTP method" }, { value: "ip", label: "Client IP" }, { value: "header", label: "HTTP header" }, { value: "ja4", label: "JA4 header" }, { value: "user_agent", label: "User-Agent" }, { value: "host", label: "Host" }] } onValueChange={(next) => setForm({ ...form, matchKey: next })} /></label>
            <label>Operator<Select ariaLabel="Operator" value={form.matchOp} options={[{ value: "starts_with", label: "Starts with" }, { value: "equals", label: "Equals" }, { value: "contains", label: "Contains" }, { value: "cidr", label: "CIDR range" }] } onValueChange={(next) => setForm({ ...form, matchOp: next })} /></label>
            {form.matchKey === "header" && <label>Header name<input value={form.headerName} onChange={(e) => setForm({ ...form, headerName: e.target.value })} required placeholder="x-forwarded-host" /></label>}
            <label className="fw-form-value">{form.matchKey === "ip" && form.matchOp === "cidr" ? "IPv4 or IPv6 CIDR" : "Match value"}
              <input value={form.matchValue} onChange={(e) => setForm({ ...form, matchValue: e.target.value })} required placeholder={form.matchKey === "ip" && form.matchOp === "cidr" ? "203.0.113.0/24" : "Enter value"} />
            </label>
            {form.action === "rate_limit" && <>
              <label>Maximum requests<input type="number" min="1" max="10000" value={form.limitCount} onChange={(e) => setForm({ ...form, limitCount: e.target.value })} required /></label>
              <label>Window (seconds)<input type="number" min="1" max="86400" value={form.windowSec} onChange={(e) => setForm({ ...form, windowSec: e.target.value })} required /></label>
            </>}
          </div>
          <div className="fw-rule-preview"><Icon name="eye" size={13} /><code>{summary}</code></div>
          {form.action === "allow" && <p className="fw-warning">An allow rule skips every lower-priority custom rule for this request.</p>}
          {form.matchKey === "ip" && <p className="sub">Client IP is unknown unless a trusted private ingress sets the configured MobileCloud client IP header.</p>}
          <div className="fw-form-actions"><button className="fw-primary-btn" type="submit">{editingId ? "Save changes" : "Create rule"}</button></div>
        </form>
      )}
      <article className="panel fw-rules-panel">
        <div className="panel-head"><div><h3><Icon name="shield" size={16} />Custom rules</h3><p className="sub">{active} enabled · evaluated by priority, top to bottom</p></div><button className="fw-ghost-btn" type="button" onClick={() => open ? reset() : openNew()}><Icon name={open ? "cross" : "plus"} size={14} />{open ? "Close editor" : "Add rule"}</button></div>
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
                <button className="fw-icon-btn" title="Move up" disabled={index === 0} onClick={() => run(() => call(`firewall/${rule.id}`, { method: "PATCH", body: JSON.stringify({ move: "up" }) }), setToast, "Rule moved up")}><Icon name="arrow-up" size={13} /></button>
                <button className="fw-icon-btn" title="Move down" disabled={index === state.firewall.rules.length - 1} onClick={() => run(() => call(`firewall/${rule.id}`, { method: "PATCH", body: JSON.stringify({ move: "down" }) }), setToast, "Rule moved down")}><Icon name="arrow-down" size={13} /></button>
                <button className="fw-icon-btn" title="Edit" onClick={() => edit(rule)}><Icon name="pencil" size={13} /></button>
                <button className="fw-icon-btn" title={rule.enabled ? "Pause" : "Enable"} onClick={() => run(() => call(`firewall/${rule.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !rule.enabled }) }), setToast, rule.enabled ? "Rule paused" : "Rule enabled")}><Icon name={rule.enabled ? "pause" : "play"} size={13} /></button>
                <button className="fw-icon-btn danger" title="Delete" onClick={() => run(() => call(`firewall/${rule.id}`, { method: "DELETE" }), setToast, "Rule deleted")}><Icon name="trash" size={13} /></button>
              </div></td>
            </tr>
          ))}</tbody>
        </table></div>
        {!state.firewall.rules.length && <p className="empty">No custom rules yet. Create one to control matching requests.</p>}
      </article>
    </>
  );
}

/* ------------------------------------------------------------------ Audit */

function AuditLog({ events }: { events: FirewallEvent[] }) {
  const [q, setQ] = useState("");
  const [af, setAf] = useState("all");
  const [sel, setSel] = useState<FirewallEvent | null>(null);
  const filtered = events.filter((e) => {
    const ma = af === "all" || e.action === af;
    const hay = [e.path, e.ip, e.method, e.ruleName, e.userAgent, e.requestId].filter(Boolean).join(" ").toLowerCase();
    return ma && hay.includes(q.trim().toLowerCase());
  });
  return (
    <article className="panel fw-audit-panel">
      <div className="panel-head fw-audit-head">
        <div><h3>Security audit log</h3><p className="sub">Persisted rule matches · newest first · {filtered.length} shown</p></div>
        <div className="fw-audit-tools">
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search path, IP, rule…" aria-label="Search audit events" />
          <Select ariaLabel="Filter by action" value={af} fill options={[{ value: "all", label: "All actions" }, { value: "allow", label: "Allow" }, { value: "deny", label: "Block" }, { value: "log", label: "Log" }, { value: "rate_limit", label: "Rate limit" }] } onValueChange={setAf} />
        </div>
      </div>
      <div className="fw-audit-list">
        {filtered.map((e) => (
          <div className="fw-audit-item" key={e.id}>
            <button className="fw-audit-row" type="button" onClick={() => setSel(e)}>
              <ActionBadge action={e.action} />
              <span className="fw-audit-path"><b>{e.path}</b><small>{e.method ?? "—"} · {e.ruleName ?? "Deleted rule"}</small></span>
              <code>{e.ip}</code>
              <ClientTime ts={e.at} />
              <span className="fw-audit-chevron" aria-hidden="true">›</span>
            </button>
          </div>
        ))}
      </div>
      {!filtered.length && <p className="empty">{events.length ? "No audit events match these filters." : "No rule matches have been recorded yet."}</p>}
      <p className="fw-audit-retention">Events are stored by this control-plane instance. This log does not include requests that bypass it.</p>
      {sel && <Drawer title="Request inspection" onClose={() => setSel(null)}><RequestInspection event={sel} /></Drawer>}
    </article>
  );
}

/* ----------------------------------------------------------- Shared helpers */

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
  return <span className={`fw-action-badge is-${tone}`}><Icon name={icon} size={11} weight="bold" />{normalized}</span>;
}

function countBy<T>(arr: T[], key: (item: T) => string): [string, number][] {
  const m = new Map<string, number>();
  for (const item of arr) {
    const k = key(item);
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function flagEmoji(country: string): string {
  const code = country.trim().toUpperCase().slice(0, 2);
  if (!/^[A-Z]{2}$/.test(code)) return "🏳️";
  return String.fromCodePoint(...[...code].map((c) => 127397 + c.charCodeAt(0)));
}
