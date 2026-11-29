import assert from "node:assert/strict";
import test from "node:test";
import { collectBlockchainHealth } from "./blockchain-health.ts";

/** Routes each endpoint to a representative live-looking response. */
function healthyFetcher(calls: { url: string; method: string; body: unknown }[]): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = null;
      }
    }
    calls.push({ url, method, body });

    if (url.includes("sorobanrpc")) {
      return Response.json({ jsonrpc: "2.0", id: 1, result: { sequence: 5978933, protocolVersion: 30, id: "abc123def4567890wxyz" } });
    }
    if (url.includes("xrplcluster")) {
      return Response.json({ result: { info: { server_state: "full", build_version: "3.4.1", validated_ledger: { seq: 108640330 } } } });
    }
    if (url.includes("solana")) {
      return Response.json({ jsonrpc: "2.0", id: 1, result: { absoluteSlot: 289000000, blockHeight: 287000000, epoch: 600 } });
    }
    if (url.includes("trongrid")) {
      return Response.json({ block_header: { raw_data: { number: 66000000, timestamp: 1795930316935 } } });
    }
    if (url.includes("blockstream")) {
      return new Response("870000\n", { status: 200 });
    }
    // Every remaining endpoint is an EVM chain answering eth_blockNumber.
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1500000" });
  };
}

test("every registered chain is probed with one read-only method and reports on-chain readings", async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const report = await collectBlockchainHealth(healthyFetcher(calls), 123);

  assert.equal(report.origin, "control_plane");
  assert.equal(report.checkedAt, 123);
  assert.equal(calls.length, report.probes.length);
  assert.ok(report.probes.every((probe) => probe.status === "healthy" && probe.checkedAt === 123));
  assert.ok(report.probes.every((probe) => probe.latencyMs !== null));

  const ids = report.probes.map((probe) => probe.id);
  for (const id of ["stellar", "xrpl", "ethereum", "base", "arbitrum", "optimism", "polygon", "bnb", "avalanche", "solana", "tron", "bitcoin"]) {
    assert.ok(ids.includes(id), `expected a probe for ${id}`);
  }

  const byId = new Map(report.probes.map((probe) => [probe.id, probe]));

  const stellar = byId.get("stellar");
  assert.equal(stellar?.family, "stellar");
  assert.equal(stellar?.asset, "XLM");
  assert.equal(stellar?.readings.find((reading) => reading.label === "Ledger")?.value, "#5,978,933");
  assert.equal(stellar?.readings.find((reading) => reading.label === "Protocol")?.value, "v30");

  const xrpl = byId.get("xrpl");
  assert.equal(xrpl?.readings.find((reading) => reading.label === "Validated ledger")?.value, "#108,640,330");
  assert.equal(xrpl?.readings.find((reading) => reading.label === "Server state")?.value, "full");

  const solana = byId.get("solana");
  assert.equal(solana?.family, "solana");
  assert.equal(solana?.readings.find((reading) => reading.label === "Slot")?.value, "#289,000,000");
  assert.equal(solana?.readings.find((reading) => reading.label === "Epoch")?.value, "600");

  const tron = byId.get("tron");
  assert.equal(tron?.family, "tron");
  assert.equal(tron?.readings.find((reading) => reading.label === "Block height")?.value, "#66,000,000");

  const bitcoin = byId.get("bitcoin");
  assert.equal(bitcoin?.family, "bitcoin");
  assert.equal(bitcoin?.readings.find((reading) => reading.label === "Block height")?.value, "#870,000");
  assert.equal(calls.find((call) => call.url.includes("blockstream"))?.method, "GET");

  const ethereum = byId.get("ethereum");
  assert.equal(ethereum?.family, "evm");
  assert.equal(ethereum?.method, "eth_blockNumber");
  assert.equal(ethereum?.readings.find((reading) => reading.label === "Block height")?.value, "#22,020,096");
});

test("an HTTP success with an invalid RPC result is degraded, not healthy", async () => {
  const fetcher: typeof fetch = async () => Response.json({ result: "some response" });
  const report = await collectBlockchainHealth(fetcher, 456);
  assert.ok(report.probes.every((probe) => probe.status === "degraded" && probe.readings.length === 0));
});

test("a plain-text endpoint that returns non-numeric text is degraded", async () => {
  const fetcher: typeof fetch = async () => new Response("<html>maintenance</html>", { status: 200 });
  const report = await collectBlockchainHealth(fetcher, 457);
  assert.ok(report.probes.every((probe) => probe.status === "degraded"));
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
