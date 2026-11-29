import { hostname } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "./db.ts";
import { tx } from "./events.ts";
import { collectBlockchainHealth, type BlockchainProbe, type BlockchainProbeStatus } from "./blockchain-health.ts";

/**
 * Operational monitoring on top of the read-only chain probes.
 *
 * `blockchain-health.ts` measures one round trip and reports what it saw.
 * This module turns a stream of those measurements into something an operator
 * can act on:
 *
 *   - it records every observation (status + latency) so availability is a
 *     fact about recorded samples, never an assumption;
 *   - it derives status transitions and a consecutive-failure streak;
 *   - it raises a configurable alert once a chain has failed often enough;
 *   - it coalesces overlapping callers so the RPC endpoints are not hammered
 *     by the page timer, the panel timer and a manual "Probe now" at once.
 *
 * It remains strictly read-only. It measures a network round trip from this
 * control-plane host and nothing else — no transaction, consensus, inclusion
 * or settlement figure is produced or implied.
 */

export type ProbeHistoryPoint = { at: number; status: BlockchainProbeStatus; latencyMs: number | null };

export type ProbeHistory = {
  windowMinutes: number;
  samples: number;
  healthy: number;
  degraded: number;
  down: number;
  /** Healthy samples / recorded samples over the window, to one decimal. Null with no samples. */
  availabilityPct: number | null;
  /** The number of status changes seen within the window. */
  transitions: number;
  /** The most recent status change within the window, if any. */
  lastTransition: { from: BlockchainProbeStatus; to: BlockchainProbeStatus; at: number } | null;
  /** Non-healthy observations at the head of the window, counting back from the newest. */
  consecutiveFailures: number;
  /** The newest recorded round trip within the window, independent of the live probe. */
  lastLatencyMs: number | null;
  /** The most recent recorded points, oldest first. */
  recent: ProbeHistoryPoint[];
};

export type ChainAlert = {
  probeId: BlockchainProbe["id"];
  name: string;
  level: "warning" | "critical";
  reason: string;
};

export type MonitoredProbe = BlockchainProbe & { history: ProbeHistory };

export type ChainHealthReport = {
  checkedAt: number;
  origin: "control_plane";
  /** Whether this report is a fresh measurement or a recently cached one. */
  source: "probe" | "cache";
  /** The control-plane host that measured these round trips. */
  measuredFrom: string;
  /** The history window in minutes. */
  windowMinutes: number;
  /** The minimum spacing between fresh probes, in milliseconds. */
  minIntervalMs: number;
  probes: MonitoredProbe[];
  alerts: ChainAlert[];
};

export type ChainMonitorConfig = {
  /** Fresh probes are not run more often than this; callers share the last result. */
  minIntervalMs: number;
  /** Availability, transitions and the recent series are computed over this window. */
  historyWindowMs: number;
  /** Observations older than this are pruned after each probe. */
  retentionMs: number;
  /** How many recent points to include per probe. */
  recentLimit: number;
  /** Raise an alert after this many consecutive non-healthy observations. */
  alertAfterFailures: number;
};

const DEFAULTS: ChainMonitorConfig = {
  minIntervalMs: 8_000,
  historyWindowMs: 60 * 60_000,
  retentionMs: 24 * 60 * 60_000,
  recentLimit: 40,
  alertAfterFailures: 3,
};

function positiveInt(value: string | undefined, fallback: number, min: number): number {
  const parsed = Number((value ?? "").trim());
  return Number.isFinite(parsed) && parsed >= min ? Math.floor(parsed) : fallback;
}

/** Reads the monitoring thresholds from the environment, falling back per value. */
export function chainMonitorConfig(env: NodeJS.ProcessEnv = process.env): ChainMonitorConfig {
  return {
    minIntervalMs: positiveInt(env.MOBILECLOUD_CHAIN_MIN_INTERVAL_MS, DEFAULTS.minIntervalMs, 1_000),
    historyWindowMs: positiveInt(env.MOBILECLOUD_CHAIN_HISTORY_MINUTES, 60, 1) * 60_000,
    retentionMs: positiveInt(env.MOBILECLOUD_CHAIN_RETENTION_HOURS, 24, 1) * 60 * 60_000,
    recentLimit: positiveInt(env.MOBILECLOUD_CHAIN_RECENT_POINTS, DEFAULTS.recentLimit, 1),
    alertAfterFailures: positiveInt(env.MOBILECLOUD_CHAIN_ALERT_FAILURES, DEFAULTS.alertAfterFailures, 1),
  };
}

// A single in-flight probe is shared by every concurrent caller, and a fresh
// result is reused for `minIntervalMs` so the page timer, the panel timer and
// a manual refresh cannot stack redundant RPC requests on the same endpoint.
let inFlight: Promise<ChainHealthReport> | null = null;
let cached: { at: number; report: ChainHealthReport } | null = null;

/** Clears the in-process probe cache. Used by tests. */
export function resetChainMonitor(): void {
  inFlight = null;
  cached = null;
}

type ObservationRow = { status: string; latency_ms: number | null; at: number };

function asStatus(value: string): BlockchainProbeStatus {
  return value === "healthy" || value === "degraded" ? value : "down";
}

/** Persists one observation per probe and prunes anything past the retention window. */
export function recordObservations(db: DatabaseSync, probes: BlockchainProbe[], at: number, config = chainMonitorConfig()): void {
  try {
    tx(db, () => {
      const insert = db.prepare(
        "INSERT INTO chain_probe_observations (id, probe_id, status, latency_ms, at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const probe of probes) insert.run(newId(), probe.id, probe.status, probe.latencyMs, at);
      db.prepare("DELETE FROM chain_probe_observations WHERE at < ?").run(at - config.retentionMs);
    });
  } catch {
    // A monitoring write must never fail the probe response. A dropped
    // observation is visible in the server log, not in a broken console.
    console.warn("Chain-health observation write failed");
  }
}

/** Derives availability, transitions and the recent series from recorded rows. */
export function readHistory(db: DatabaseSync, probeId: string, now: number, config = chainMonitorConfig()): ProbeHistory {
  const since = now - config.historyWindowMs;
  const rows = db.prepare(
    "SELECT status, latency_ms, at FROM chain_probe_observations WHERE probe_id = ? AND at >= ? ORDER BY at ASC",
  ).all(probeId, since) as ObservationRow[];

  let healthy = 0;
  let degraded = 0;
  let down = 0;
  let transitions = 0;
  let lastTransition: ProbeHistory["lastTransition"] = null;
  let previous: BlockchainProbeStatus | null = null;

  for (const row of rows) {
    const status = asStatus(row.status);
    if (status === "healthy") healthy += 1;
    else if (status === "degraded") degraded += 1;
    else down += 1;
    if (previous !== null && status !== previous) {
      transitions += 1;
      lastTransition = { from: previous, to: status, at: row.at };
    }
    previous = status;
  }

  let consecutiveFailures = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (asStatus(rows[index].status) === "healthy") break;
    consecutiveFailures += 1;
  }

  let lastLatencyMs: number | null = null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].latency_ms !== null) {
      lastLatencyMs = rows[index].latency_ms;
      break;
    }
  }

  const recentRows = rows.slice(-config.recentLimit);
  return {
    windowMinutes: Math.round(config.historyWindowMs / 60_000),
    samples: rows.length,
    healthy,
    degraded,
    down,
    availabilityPct: rows.length === 0 ? null : Math.round((healthy / rows.length) * 1000) / 10,
    transitions,
    lastTransition,
    consecutiveFailures,
    lastLatencyMs,
    recent: recentRows.map((row) => ({ at: row.at, status: asStatus(row.status), latencyMs: row.latency_ms })),
  };
}

/** Raises an alert per chain once its consecutive-failure streak reaches the threshold. */
export function evaluateAlerts(probes: MonitoredProbe[], config = chainMonitorConfig()): ChainAlert[] {
  const alerts: ChainAlert[] = [];
  for (const probe of probes) {
    if (probe.history.consecutiveFailures < config.alertAfterFailures) continue;
    const unreachable = probe.history.recent.slice(-config.alertAfterFailures).some((point) => point.status === "down")
      || probe.status === "down";
    alerts.push({
      probeId: probe.id,
      name: probe.name,
      level: unreachable ? "critical" : "warning",
      reason: `${probe.history.consecutiveFailures} consecutive non-healthy probe${probe.history.consecutiveFailures === 1 ? "" : "s"}`
        + (probe.status === "down" ? "; the endpoint is not answering" : "; the endpoint is answering but failing validation"),
    });
  }
  return alerts;
}

export type CollectChainHealthOptions = {
  fetcher?: typeof fetch;
  now?: number;
  /** Bypasses the minimum-interval cache; a manual "Probe now" still shares an in-flight run. */
  force?: boolean;
  config?: ChainMonitorConfig;
  /** The host label shown to the operator. Defaults to this machine's hostname. */
  host?: string;
};

/**
 * Measures the chains, records the observations and returns them with the
 * derived history and alerts. Overlapping callers share one probe run.
 */
export async function collectChainHealth(db: DatabaseSync, options: CollectChainHealthOptions = {}): Promise<ChainHealthReport> {
  const config = options.config ?? chainMonitorConfig();
  const now = options.now ?? Date.now();

  if (!options.force && cached && now - cached.at < config.minIntervalMs) {
    return { ...cached.report, source: "cache" };
  }
  if (inFlight) return inFlight;

  const run = (async () => {
    const raw = await collectBlockchainHealth(options.fetcher, now);
    recordObservations(db, raw.probes, raw.checkedAt, config);
    const probes: MonitoredProbe[] = raw.probes.map((probe) => ({
      ...probe,
      history: readHistory(db, probe.id, raw.checkedAt, config),
    }));
    const report: ChainHealthReport = {
      checkedAt: raw.checkedAt,
      origin: "control_plane",
      source: "probe",
      measuredFrom: options.host ?? hostname(),
      windowMinutes: Math.round(config.historyWindowMs / 60_000),
      minIntervalMs: config.minIntervalMs,
      probes,
      alerts: evaluateAlerts(probes, config),
    };
    cached = { at: raw.checkedAt, report };
    return report;
  })();

  inFlight = run.finally(() => {
    inFlight = null;
  });
  return inFlight;
}
