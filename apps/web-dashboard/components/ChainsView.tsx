"use client";

import { useCallback, useEffect, useState } from "react";
import { request } from "@/lib/store";
import { Icon } from "./Icons";
import { StatusPill } from "./StatusPill";
import { ClientTime } from "./Time";

type ChainReading = { label: string; value: string };

type ProbeHistoryPoint = { at: number; status: "healthy" | "degraded" | "down"; latencyMs: number | null };

type ProbeHistory = {
  windowMinutes: number;
  samples: number;
  healthy: number;
  degraded: number;
  down: number;
  availabilityPct: number | null;
  transitions: number;
  lastTransition: { from: string; to: string; at: number } | null;
  consecutiveFailures: number;
  lastLatencyMs: number | null;
  recent: ProbeHistoryPoint[];
};

type BlockchainProbe = {
  id: string;
  name: string;
  asset: string;
  network: string;
  family: "stellar" | "xrpl" | "evm" | "solana" | "tron" | "bitcoin";
  method: string;
  endpoint: string;
  url: string;
  status: "healthy" | "degraded" | "down";
  latencyMs: number | null;
  checkedAt: number;
  detail: string;
  readings: ChainReading[];
  history: ProbeHistory;
};

type ChainAlert = { probeId: string; name: string; level: "warning" | "critical"; reason: string };

type BlockchainHealthReport = {
  checkedAt: number;
  origin: "control_plane";
  source: "probe" | "cache";
  measuredFrom: string;
  windowMinutes: number;
  minIntervalMs: number;
  probes: BlockchainProbe[];
  alerts: ChainAlert[];
};

/**
 * Each chain id maps to its brand glyph. Every EVM chain shares the Ethereum
 * mark because they are Ethereum-compatible; Solana, TRON and Bitcoin keep
 * their own marks because they are not.
 */
const ICON: Record<string, string> = {
  stellar: "stellar",
  xrpl: "xrp",
  solana: "solana",
  tron: "tron",
  bitcoin: "bitcoin",
  ethereum: "ethereum",
  base: "ethereum",
  arbitrum: "ethereum",
  optimism: "ethereum",
  polygon: "ethereum",
  bnb: "ethereum",
  avalanche: "ethereum",
};

const FAMILY_LABEL: Record<BlockchainProbe["family"], string> = {
  stellar: "Soroban · settlement",
  xrpl: "XRP Ledger · settlement",
  evm: "EVM · Ethereum-compatible",
  solana: "Solana · slot/epoch",
  tron: "TRON · account model",
  bitcoin: "Bitcoin · UTXO",
};

/**
 * The Chains page.
 *
 * It shows a live, read-only read of every chain this control-plane host can
 * reach — Stellar (Soroban), the XRP Ledger (Clio), the supported EVM chains,
 * Solana, TRON and Bitcoin — with the block or ledger height each endpoint
 * reported beside the round-trip latency. Availability and transitions are
 * computed from observations this control-plane host actually recorded, not
 * assumed. Nothing here submits a transaction, and monitoring a chain is not
 * a claim that it supports transaction execution.
 */
export function ChainsView() {
  const [report, setReport] = useState<BlockchainHealthReport | null>(null);
  const [probeError, setProbeError] = useState(false);

  const load = useCallback(async (force = false) => {
    try {
      setReport((await request(`blockchain/latency${force ? "?force=1" : ""}`)) as BlockchainHealthReport);
      setProbeError(false);
    } catch {
      setProbeError(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  const now = Date.now();

  return (
    <>
      <header className="page-head">
        <div>
          <h2>Chains</h2>
          <p>
            Live read-only mainnet reads for Stellar (Soroban), the XRP Ledger (Clio), the supported EVM chains, Solana,
            TRON and Bitcoin. Latency is a network round trip from this control-plane host{report ? ` (${report.measuredFrom})` : ""},
            not a regional PoP figure.
          </p>
        </div>
        <button className="ghost" type="button" onClick={() => void load(true)}>Probe now</button>
      </header>

      <article className="panel">
        <p className="sub">Each card runs one read-only health method and reports the on-chain values it returned — a block or ledger height, not a transaction. These readings do not measure transaction inclusion, consensus, or settlement, no live execution service is connected, and monitoring a chain is not a claim that it supports transaction execution.</p>
      </article>

      {probeError && <p className="notice">The latest probe request failed. The most recent observations are shown if any were recorded.</p>}

      {report && report.alerts.length > 0 && (
        <article className="panel" style={{ marginTop: 16, borderColor: "var(--red)" }}>
          <div className="panel-head"><h3>Chain alerts</h3></div>
          {report.alerts.map((alert) => (
            <div key={alert.probeId} className="list-row" style={{ gridTemplateColumns: "auto 1fr auto" }}>
              <span style={{ color: alert.level === "critical" ? "var(--red)" : "var(--amber)", display: "inline-flex" }}>
                <Icon name="warning" size={16} />
              </span>
              <div>
                <div className="name">{alert.name}</div>
                <div className="sub">{alert.reason}</div>
              </div>
              <span className={alert.level === "critical" ? "badge bad" : "badge warn"}>{alert.level === "critical" ? "Critical" : "Warning"}</span>
            </div>
          ))}
        </article>
      )}

      {!report ? (
        <p className="skeleton" aria-busy="true" />
      ) : (
        <section className="grid-2" style={{ marginTop: 16 }}>
          {report.probes.map((probe) => {
            const fresh = now - probe.checkedAt >= 0 && now - probe.checkedAt <= 60_000;
            const status = fresh ? probe.status : "stale";
            const tone = status === "healthy" ? "healthy" : status === "down" ? "down" : status === "stale" ? "unknown" : "degraded";
            const statusText = status === "healthy" ? "Healthy" : status === "down" ? "Down" : status === "stale" ? "Stale" : "Degraded";
            const history = probe.history;
            return (
              <article key={probe.id} className="panel">
                <div className="panel-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span className="glyph" style={{ color: "var(--cyan)" }}><Icon name={ICON[probe.id] ?? "globe"} size={22} /></span>
                    <div>
                      <h3 style={{ margin: 0 }}>{probe.name}</h3>
                      <p className="sub" style={{ margin: 0 }}>{probe.asset} · {probe.network} · {probe.method}</p>
                      <p className="sub" style={{ margin: 0 }}>{FAMILY_LABEL[probe.family] ?? "Read-only probe"}</p>
                    </div>
                  </div>
                  <StatusPill status={status} label={statusText} tone={tone} />
                </div>

                <div style={{ display: "flex", alignItems: "baseline", gap: 8, margin: "6px 0 2px" }}>
                  <strong style={{ fontSize: 30, color: probe.latencyMs == null ? "var(--faint)" : "var(--text)" }}>
                    {probe.latencyMs == null ? "—" : probe.latencyMs}
                  </strong>
                  <span className="sub">{probe.latencyMs == null ? "no latency measured" : "ms round trip"}</span>
                </div>
                <p className="sub">{probe.detail}</p>

                {probe.readings.length > 0 && (
                  <table className="table" style={{ marginTop: 8 }}>
                    <tbody>
                      {probe.readings.map((reading) => (
                        <tr key={reading.label}>
                          <td className="sub">{reading.label}</td>
                          <td style={{ textAlign: "right" }}>{reading.value}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                <div className="panel-head" style={{ marginTop: 12, marginBottom: 4 }}>
                  <h4 style={{ margin: 0, fontSize: 13 }}>Availability · last {history.windowMinutes} min</h4>
                  <span className="sub">{history.samples} sample{history.samples === 1 ? "" : "s"} recorded</span>
                </div>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                  <Stat label="Availability" value={history.availabilityPct == null ? "No samples" : `${history.availabilityPct}%`} />
                  <Stat label="Healthy" value={`${history.healthy}/${history.samples}`} />
                  <Stat label="Transitions" value={String(history.transitions)} />
                  <Stat label="Last change" value={history.lastTransition ? `${history.lastTransition.from}→${history.lastTransition.to}` : "None"} />
                </div>
                {history.consecutiveFailures > 0 && (
                  <p className="sub" style={{ marginTop: 4, color: "var(--amber)" }}>
                    {history.consecutiveFailures} consecutive non-healthy observation{history.consecutiveFailures === 1 ? "" : "s"}.
                  </p>
                )}
                {history.recent.length > 1 && <HistoryStrip points={history.recent} />}

                <div className="sub" style={{ marginTop: 8 }}>
                  {probe.endpoint} · checked <ClientTime ts={probe.checkedAt} />
                  {report.source === "cache" ? " · served from a recent probe" : ""}
                </div>
                <a className="ghost" href={probe.url} target="_blank" rel="noreferrer noopener" style={{ display: "inline-block", marginTop: 8 }}>Open endpoint</a>
              </article>
            );
          })}
        </section>
      )}

      <article className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head"><h3>Trading readiness</h3></div>
        <div className="list-row" style={{ gridTemplateColumns: "1fr auto" }}>
          <div>
            <div className="name">Live execution</div>
            <div className="sub">No trading service is connected to these endpoints. The reads above are the ones a live path would depend on; orders are not sent from this console.</div>
          </div>
          <span className="badge">Not deployed</span>
        </div>
        <div className="list-row" style={{ gridTemplateColumns: "1fr auto" }}>
          <div>
            <div className="name">Proof of reserve</div>
            <div className="sub">Soroban attestations are verified on Stellar; custody and on-chain state remain separate checks.</div>
          </div>
          <span className="badge">See reserve</span>
        </div>
      </article>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="sub">{label}</div>
      <div style={{ fontWeight: 600 }}>{value}</div>
    </div>
  );
}

/**
 * A compact strip of the most recent observations, oldest on the left. Height
 * tracks the recorded round trip and the colour tracks the status, so a gap or
 * a red run is visible without opening a chart.
 */
function HistoryStrip({ points }: { points: ProbeHistoryPoint[] }) {
  const peak = Math.max(1, ...points.map((point) => point.latencyMs ?? 0));
  const tone = (status: ProbeHistoryPoint["status"]) => status === "healthy" ? "var(--green)" : status === "down" ? "var(--red)" : "var(--amber)";
  return (
    <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 28, marginTop: 8 }}>
      {points.map((point) => (
        <span
          key={point.at}
          title={`${point.status}${point.latencyMs == null ? "" : ` · ${point.latencyMs} ms`}`}
          style={{
            flex: 1,
            minWidth: 2,
            height: point.latencyMs == null ? "100%" : `${Math.max(10, Math.round(((point.latencyMs ?? 0) / peak) * 100))}%`,
            background: point.latencyMs == null ? "transparent" : tone(point.status),
            border: point.latencyMs == null ? `1px dashed ${tone(point.status)}` : "none",
            borderRadius: 2,
          }}
        />
      ))}
    </div>
  );
}
