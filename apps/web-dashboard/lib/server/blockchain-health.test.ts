import assert from "node:assert/strict";
import test from "node:test";
import { collectBlockchainHealth } from "./blockchain-health.ts";

test("the mainnet probes use read-only RPC methods and validate each network response", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, body });
    const result = url.includes("sorobanrpc")
      ? { status: "healthy" }
      : url.includes("ripple")
        ? { info: { server_state: "full" } }
        : url.includes("trongrid")
          ? null
          : "ok";
    return Response.json(url.includes("trongrid")
      ? { block_header: { raw_data: { number: 88416662 } } }
      : { result });
  };

  const report = await collectBlockchainHealth(fetcher, 123);
  assert.equal(report.origin, "control_plane");
  assert.equal(report.checkedAt, 123);
  assert.deepEqual(report.probes.map(({ id, status }) => [id, status]), [
    ["stellar", "healthy"],
    ["xrpl", "healthy"],
    ["solana", "healthy"],
    ["tron", "healthy"],
  ]);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(({ url, body }) => url.includes("trongrid")
    ? Object.keys(body).length === 0
    : body.method === "getHealth" || body.method === "server_info"));
  assert.ok(report.probes.every((probe) => probe.latencyMs !== null && probe.checkedAt === 123));
});

test("an HTTP success with an invalid RPC result is degraded, not healthy", async () => {
  const fetcher: typeof fetch = async () => Response.json({ result: "some response" });
  const report = await collectBlockchainHealth(fetcher, 456);
  assert.equal(report.probes.find((probe) => probe.id === "stellar")?.status, "degraded");
  assert.equal(report.probes.find((probe) => probe.id === "xrpl")?.status, "degraded");
  assert.equal(report.probes.find((probe) => probe.id === "solana")?.status, "degraded");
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
