"use client";

import { useCallback, useEffect, useState } from "react";
import { request } from "@/lib/store";
import { Icon } from "./Icons";
import { StatusPill } from "./StatusPill";
import { ClientTime } from "./Time";

type ChainReading = { label: string; value: string };

type BlockchainProbe = {
  id: "stellar" | "xrpl";
  name: string;
  asset: string;
  network: "mainnet";
  method: string;
  endpoint: string;
  url: string;
  status: "healthy" | "degraded" | "down";
  latencyMs: number | null;
  checkedAt: number;
  detail: string;
  readings: ChainReading[];
};

type BlockchainHealthReport = { checkedAt: number; origin: "control_plane"; probes: BlockchainProbe[] };

const ICON: Record<BlockchainProbe["id"], string> = { stellar: "stellar", xrpl: "xrp" };

/**
 * The Chains page.
 *
 * It shows a live, read-only read of the two mainnet networks this platform
 * settles on — Stellar (Soroban) and the XRP Ledger (Clio) — with the ledger
 * height and server state each endpoint reported beside the round-trip
 * latency. Every figure was measured by the control-plane host; nothing here
 * submits a transaction or claims settlement.
 */
export function ChainsView() {
  const [report, setReport] = useState<BlockchainHealthReport | null>(null);
  const [probeError, setProbeError] = useState(false);

  const load = useCallback(async () => {
    try {
      setReport((await request("blockchain/latency")) as BlockchainHealthReport);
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
          <p>Live mainnet reads for Stellar (Soroban) and the XRP Ledger (Clio). Latency is a network round trip from this control-plane host, not a regional PoP figure.</p>
        </div>
        <button className="ghost" type="button" onClick={() => void load()}>Probe now</button>
      </header>

      <article className="panel">
        <p className="sub">Each card runs one read-only health method and reports the on-chain values it returned. These readings do not measure transaction inclusion, consensus, or settlement, and no live execution service is connected.</p>
      </article>

      {probeError && <p className="notice">The latest probe request failed. The most recent observations are shown if any were recorded.</p>}

      {!report ? (
        <p className="skeleton" aria-busy="true" />
      ) : (
        <section className="grid-2" style={{ marginTop: 16 }}>
          {report.probes.map((probe) => {
            const fresh = now - probe.checkedAt >= 0 && now - probe.checkedAt <= 60_000;
            const status = fresh ? probe.status : "stale";
            const tone = status === "healthy" ? "healthy" : status === "down" ? "down" : status === "stale" ? "unknown" : "degraded";
            const statusText = status === "healthy" ? "Healthy" : status === "down" ? "Down" : status === "stale" ? "Stale" : "Degraded";
            return (
              <article key={probe.id} className="panel">
                <div className="panel-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span className="glyph" style={{ color: "var(--cyan)" }}><Icon name={ICON[probe.id]} size={22} /></span>
                    <div>
                      <h3 style={{ margin: 0 }}>{probe.name}</h3>
                      <p className="sub" style={{ margin: 0 }}>{probe.asset} · Mainnet · {probe.method}</p>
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

                <div className="sub" style={{ marginTop: 8 }}>
                  {probe.endpoint} · checked <ClientTime ts={probe.checkedAt} />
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
