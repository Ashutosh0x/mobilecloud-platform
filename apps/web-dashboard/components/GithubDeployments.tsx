"use client";

import { useCallback, useEffect, useState } from "react";
import { request, useCloud } from "@/lib/store";

type Job = {
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  steps: { name: string; status: string; conclusion: string | null }[];
};

type Run = {
  id: number;
  name: string;
  branch: string;
  sha: string;
  commit: string;
  actor: string;
  event: string;
  status: string;
  conclusion: string | null;
  runNumber: number;
  createdAt: string;
  updatedAt: string;
  url: string;
  jobs: Job[];
};

type Feed = {
  configured: boolean;
  repository: string | null;
  tokenConfigured?: boolean;
  checkedAt?: string;
  reason?: string;
  runs: Run[];
};

function tone(run: Run): string {
  if (run.status === "queued" || run.status === "in_progress" || run.status === "waiting") return "warn";
  if (run.conclusion === "success") return "ok";
  if (run.conclusion === "failure" || run.conclusion === "timed_out") return "bad";
  return "info";
}

function label(run: Run): string {
  if (run.status !== "completed") return run.status.replace(/_/g, " ");
  return run.conclusion ?? "completed";
}

export function GithubDeployments() {
  const { setToast } = useCloud();
  const [feed, setFeed] = useState<Feed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = (await request("deployments/github")) as Feed;
      setFeed(next);
      setError(next.reason ?? null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not read GitHub Actions");
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 10_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const latest = feed?.runs[0];
  const active = latest && latest.status !== "completed";

  async function dispatch(workflow: "ci" | "deploy") {
    if (!window.confirm(workflow === "deploy" ? "Start the production deploy workflow on main?" : "Start the CI workflow on main?")) return;
    setBusy(true);
    try {
      await request("deployments/github/dispatch", { method: "POST", body: JSON.stringify({ workflow, ref: "main" }) });
      setToast(workflow === "deploy" ? "Deploy workflow requested" : "CI workflow requested");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start the workflow");
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!latest || !window.confirm(`Cancel GitHub Actions run #${latest.runNumber}?`)) return;
    setBusy(true);
    try {
      await request(`deployments/github/${latest.id}/cancel`, { method: "POST" });
      setToast(`Cancel requested for run #${latest.runNumber}`);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cancel the workflow");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-head">
        <h3>
          <span className={`dot ${active ? "pending" : ""}`} style={{ marginRight: 8 }} />
          GitHub Actions
        </h3>
        <button className="ghost" type="button" onClick={() => void load()} disabled={!feed}>
          Refresh
        </button>
        <button className="primary" type="button" onClick={() => void dispatch("ci")} disabled={busy}>
          Run CI
        </button>
        <button className="ghost" type="button" onClick={() => void dispatch("deploy")} disabled={busy}>
          Deploy main
        </button>
        {active && (
          <button className="danger" type="button" onClick={() => void cancel()} disabled={busy}>
            Cancel run
          </button>
        )}
      </div>
      {!feed && <div className="skeleton" aria-label="Loading GitHub Actions runs" />}
      {error && <p className="banner bad" role="alert">{error}</p>}
      {feed?.configured === false && !error && (
        <p className="banner" role="note">
          GitHub Actions is not connected. Set <code>GITHUB_TOKEN</code> (optional for a public repository) and{" "}
          <code>GITHUB_REPOSITORY</code> on the server. No deployment status is invented.
        </p>
      )}
      {feed?.configured && latest && (
        <>
          <p className="sub">
            {feed.repository} · latest run <b>#{latest.runNumber}</b> · {label(latest)} ·{" "}
            {latest.branch} · {latest.sha.slice(0, 7)} · {latest.actor || "unknown actor"}
            {!feed.tokenConfigured && " · public API (no token: rate-limited)"}
          </p>
          <p className="sub">{latest.commit}</p>
          <div className="timeline" style={{ display: "grid", gap: 6, margin: "12px 0" }}>
            {latest.jobs.map((job) => (
              <div key={job.name} className="list-row" style={{ gridTemplateColumns: "1fr auto" }}>
                <div>
                  <b>{job.name}</b>
                  <div className="sub">
                    {job.steps.length
                      ? job.steps.map((step) => `${step.name}: ${step.conclusion ?? step.status}`).join(" · ")
                      : `${job.status}${job.conclusion ? ` / ${job.conclusion}` : ""}`}
                  </div>
                </div>
                <span className={`badge ${job.conclusion === "success" ? "ok" : job.conclusion ? "bad" : "warn"}`}>
                  {job.conclusion ?? job.status}
                </span>
              </div>
            ))}
            {latest.jobs.length === 0 && <p className="sub">No job detail returned for this run.</p>}
          </div>
        </>
      )}
      {feed?.runs?.length ? (
        <table className="table">
          <thead><tr><th>RUN</th><th>WORKFLOW</th><th>BRANCH</th><th>COMMIT</th><th>STATUS</th><th>STARTED</th><th>LOG</th></tr></thead>
          <tbody>
            {feed.runs.map((run) => (
              <tr key={run.id} onClick={() => setSelected(selected === run.id ? null : run.id)} style={{ cursor: "pointer" }}>
                <td>#{run.runNumber}</td>
                <td>{run.name}</td>
                <td>{run.branch}</td>
                <td title={run.sha}>{run.sha.slice(0, 7)}</td>
                <td><span className={`badge ${tone(run)}`}>{label(run)}</span></td>
                <td>{run.createdAt ? new Date(run.createdAt).toLocaleString() : "—"}</td>
                <td>
                  <a href={run.url} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
                    GitHub
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        feed?.configured && <p className="empty">No GitHub Actions runs returned.</p>
      )}
      <p className="sub">
        Logs are read from GitHub’s run page. Server-side log streaming is only enabled when a read-scoped{" "}
        <code>GITHUB_TOKEN</code> is configured; the token is never sent to the browser.
      </p>
    </article>
  );
}
