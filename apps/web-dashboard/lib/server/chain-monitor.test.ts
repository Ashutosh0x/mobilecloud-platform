import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chainMonitorConfig, collectChainHealth, readHistory, resetChainMonitor } from "./chain-monitor.ts";
import { openDb } from "./db.ts";

function freshDb() {
  const file = join(mkdtempSync(join(tmpdir(), "mc-chain-")), "t.db");
  return openDb(file);
}

const STELLAR_BODY = { jsonrpc: "2.0", id: 1, result: { sequence: 5978933, protocolVersion: 30, id: "abc123def4567890wxyz" } };
const XRPL_BODY = { result: { info: { server_state: "full", build_version: "3.4.1", validated_ledger: { seq: 108640330 } } } };

function healthyFetcher(counter: { calls: number }): typeof fetch {
  return async (input) => {
    counter.calls += 1;
    return String(input).includes("sorobanrpc") ? Response.json(STELLAR_BODY) : Response.json(XRPL_BODY);
  };
}

const downFetcher: typeof fetch = async () => {
  throw new Error("network unavailable");
};

test("overlapping callers share a single probe run", async () => {
  resetChainMonitor();
  const db = freshDb();
  const counter = { calls: 0 };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetcher: typeof fetch = async (input) => {
    counter.calls += 1;
    await gate;
    return String(input).includes("sorobanrpc") ? Response.json(STELLAR_BODY) : Response.json(XRPL_BODY);
  };
  const config = chainMonitorConfig();

  const first = collectChainHealth(db, { fetcher, now: 1_000, config });
  const second = collectChainHealth(db, { fetcher, now: 1_000, config });
  release();
  const [a, b] = await Promise.all([first, second]);

  // One request per chain, not two callers times two chains.
  assert.equal(counter.calls, 2);
  assert.equal(a.source, "probe");
  assert.deepEqual(a.probes.map((probe) => probe.id).sort(), ["stellar", "xrpl"]);
  assert.equal(b.checkedAt, a.checkedAt);
});

test("a call inside the minimum interval is cached, and force re-probes", async () => {
  resetChainMonitor();
  const db = freshDb();
  const counter = { calls: 0 };
  const config = { ...chainMonitorConfig(), minIntervalMs: 10_000 };

  const first = await collectChainHealth(db, { fetcher: healthyFetcher(counter), now: 5_000, config });
  assert.equal(first.source, "probe");
  assert.equal(counter.calls, 2);

  const second = await collectChainHealth(db, { fetcher: healthyFetcher(counter), now: 8_000, config });
  assert.equal(second.source, "cache");
  assert.equal(counter.calls, 2);

  const forced = await collectChainHealth(db, { fetcher: healthyFetcher(counter), now: 8_000, config, force: true });
  assert.equal(forced.source, "probe");
  assert.equal(counter.calls, 4);
});

test("availability and transitions are derived from recorded observations", async () => {
  resetChainMonitor();
  const db = freshDb();
  const config = chainMonitorConfig();

  await collectChainHealth(db, { fetcher: healthyFetcher({ calls: 0 }), now: 10_000, config, host: "test-host" });
  await collectChainHealth(db, { fetcher: downFetcher, now: 20_000, config, host: "test-host" });

  const history = readHistory(db, "stellar", 20_000, config);
  assert.equal(history.samples, 2);
  assert.equal(history.healthy, 1);
  assert.equal(history.down, 1);
  assert.equal(history.availabilityPct, 50);
  assert.equal(history.transitions, 1);
  assert.deepEqual(history.lastTransition, { from: "healthy", to: "down", at: 20_000 });
  assert.equal(history.consecutiveFailures, 1);
  // The newest recorded round trip is the healthy sample; the down sample recorded none.
  assert.ok(history.lastLatencyMs !== null && history.lastLatencyMs >= 0);

  const report = await collectChainHealth(db, { fetcher: downFetcher, now: 30_000, config, host: "test-host" });
  assert.equal(report.measuredFrom, "test-host");
  assert.equal(report.source, "probe");
  assert.equal(report.probes.find((probe) => probe.id === "stellar")?.history.samples, 3);
  assert.equal(report.probes.find((probe) => probe.id === "stellar")?.history.consecutiveFailures, 2);
});

test("an invalid RPC result is recorded as degraded, never healthy", async () => {
  resetChainMonitor();
  const db = freshDb();
  const config = chainMonitorConfig();
  const fetcher: typeof fetch = async () => Response.json({ result: "nope" });

  await collectChainHealth(db, { fetcher, now: 100, config });
  const history = readHistory(db, "stellar", 100, config);
  assert.equal(history.healthy, 0);
  assert.equal(history.degraded, 1);
  assert.equal(history.availabilityPct, 0);
});

test("a consecutive-failure streak raises a configurable alert", async () => {
  resetChainMonitor();
  const db = freshDb();
  const config = { ...chainMonitorConfig(), alertAfterFailures: 2, minIntervalMs: 1 };

  await collectChainHealth(db, { fetcher: downFetcher, now: 1_000, config });
  const report = await collectChainHealth(db, { fetcher: downFetcher, now: 2_000, config });

  assert.equal(report.alerts.length, 2);
  assert.ok(report.alerts.every((alert) => alert.level === "critical"));
  assert.match(report.alerts[0].reason, /consecutive non-healthy/);
});

test("a healthy chain raises no alert", async () => {
  resetChainMonitor();
  const db = freshDb();
  const config = { ...chainMonitorConfig(), alertAfterFailures: 1 };
  const report = await collectChainHealth(db, { fetcher: healthyFetcher({ calls: 0 }), now: 100, config });
  assert.equal(report.alerts.length, 0);
});
