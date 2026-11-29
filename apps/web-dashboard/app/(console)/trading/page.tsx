"use client";

import { useEffect, useState } from "react";
import { request } from "@/lib/store";

type Execution = {
  intentId: string;
  network: string;
  phase: string;
  destination: string;
  asset: string;
  amountStroops: number;
  feeStroops: number;
  hash: string | null;
  ledger: number | null;
  reason: string;
  attempts: number;
  reconcileAttempts: number;
  submittedUnix: number | null;
  settled: boolean;
  explorer: string | null;
};

type Report = {
  configured: boolean;
  network: string;
  mainnet: string;
  records: Execution[];
  note: string;
};

/**
 * The engine's phase → a human label and a badge tone.
 *
 * The distinction the engine draws is the one this page has to keep: a hash
 * is not a confirmation. Only `confirmed` means an independent read showed
 * the transaction in a ledger.
 */
const PHASE_LABEL: Record<string, string> = {
  created: "Created",
  authorized: "Authorized",
  validated: "Validated",
  reserved: "Reserved",
  signed: "Signed, not submitted",
  submitting: "Submitting — outcome unknown",
  submitted: "Submitted",
  unknown: "Outcome unknown",
  pending: "Pending confirmation",
  confirmed: "Confirmed in a ledger",
  unconfirmed: "Not confirmed — polling stopped",
  "needs-resign": "Rejected — may be signed again",
  paper: "Paper record",
  failed: "Failed",
};

const PHASE_TONE: Record<string, string> = {
  confirmed: "ok",
  failed: "bad",
  submitting: "warn",
  unknown: "warn",
  unconfirmed: "warn",
  "needs-resign": "warn",
  pending: "warn",
  paper: "info",
};

export default function Page() {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");

  function load() {
    request("trading/executions")
      .then((body: Report) => { setReport(body); setError(""); })
      .catch(() => setError("The execution list could not be loaded."));
  }

  useEffect(() => { load(); }, []);

  return (
    <>
      <header className="page-head">
        <div>
          <h2>Trading</h2>
          <p>Native XLM payments only. This console does not hold a signing key and cannot change the engine network.</p>
        </div>
        <button className="ghost" type="button" onClick={load}>Refresh status</button>
      </header>
      <section className="stats">
        <article className="stat"><div><b>{report?.configured ? report.network : "Paper"}</b><span>Network</span></div></article>
        <article className="stat"><div><b>XLM</b><span>Native payments</span></div></article>
        <article className="stat"><div><b>Disabled</b><span>Mainnet</span></div></article>
        <article className="stat"><div><b>{report?.records.length ?? "—"}</b><span>Stored intents</span></div></article>
      </section>
      <article className="panel">
        <h3>Execution</h3>
        <p>{error || report?.note || "Loading the engine record."}</p>
        {report?.records.length ? (
          <table>
            <thead>
              <tr><th>Intent</th><th>Network</th><th>Phase</th><th>Asset</th><th>Stroops</th><th>Destination</th><th>Hash</th><th>Ledger</th><th>Reads</th></tr>
            </thead>
            <tbody>
              {report.records.map((row) => (
                <tr key={row.intentId}>
                  <td>{row.intentId}</td>
                  <td>{row.network}</td>
                  <td>
                    <span className={`badge ${PHASE_TONE[row.phase] ?? ""}`}>{PHASE_LABEL[row.phase] ?? row.phase}</span>
                    <div className="sub">{row.reason}</div>
                  </td>
                  <td>{row.asset}</td>
                  <td>{row.amountStroops}</td>
                  <td>{row.destination}</td>
                  <td>{row.hash ? (row.explorer ? <a href={row.explorer} title={row.hash}>{row.hash.slice(0, 12)}…</a> : <span title={row.hash}>{row.hash.slice(0, 12)}…</span>) : "—"}</td>
                  <td>{row.ledger ?? "—"}</td>
                  <td>{row.reconcileAttempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="sub">No stored intent. A paper record is not a transaction, and a missing hash is not a confirmation.</p>}
      </article>
    </>
  );
}
