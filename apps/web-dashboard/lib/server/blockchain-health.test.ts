import assert from "node:assert/strict";
import test from "node:test";
import { collectBlockchainHealth } from "./blockchain-health.ts";

test("the mainnet probes read Stellar Soroban and the XRP Ledger and parse on-chain readings", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, body });
    return url.includes("sorobanrpc")
      ? Response.json({ jsonrpc: "2.0", id: 1, result: { sequence: 5978933, protocolVersion: 30, id: "abc123def4567890wxyz" } })
      : Response.json({ result: { info: { server_state: "full", build_version: "3.4.1", validated_ledger: { seq: 108640330 } } } });
  };

  const report = await collectBlockchainHealth(fetcher, 123);
  assert.equal(report.origin, "control_plane");
  assert.equal(report.checkedAt, 123);
  assert.deepEqual(report.probes.map(({ id, status }) => [id, status]), [
    ["stellar", "healthy"],
    ["xrpl", "healthy"],
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.method, "getLatestLedger");
  assert.equal(calls[1].body.method, "server_info");

  const stellar = report.probes.find((probe) => probe.id === "stellar");
  assert.equal(stellar?.asset, "XLM");
  assert.equal(stellar?.readings.find((reading) => reading.label === "Ledger")?.value, "#5,978,933");
  assert.equal(stellar?.readings.find((reading) => reading.label === "Protocol")?.value, "v30");

  const xrpl = report.probes.find((probe) => probe.id === "xrpl");
  assert.equal(xrpl?.readings.find((reading) => reading.label === "Validated ledger")?.value, "#108,640,330");
  assert.equal(xrpl?.readings.find((reading) => reading.label === "Server state")?.value, "full");
  assert.ok(report.probes.every((probe) => probe.latencyMs !== null && probe.checkedAt === 123));
});

test("an HTTP success with an invalid RPC result is degraded, not healthy", async () => {
  const fetcher: typeof fetch = async () => Response.json({ result: "some response" });
  const report = await collectBlockchainHealth(fetcher, 456);
  assert.ok(report.probes.every((probe) => probe.status === "degraded" && probe.readings.length === 0));
});

test("RPC failures and rate limits are represented without inventing successful latency", async () => {
  const unavailable: typeof fetch = async () => {
    throw new Error("network unavailable");
  };
  const down = await collectBlockchainHealth(unavailable, 789);
  assert.ok(down.probes.every((probe) => probe.status === "down" && probe.latencyMs === null));

  const rateLimited: typeof fetch = async () => new Response("rate limited", { status: 429 });
  const limited = await collectBlockchainHealth(rateLimited, 987);
  assert.ok(limited.probes.every((probe) => probe.status === "degraded" && probe.latencyMs !== null));
});
