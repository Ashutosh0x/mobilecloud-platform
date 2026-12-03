import { env, SELF } from "cloudflare:test";
import { describe, it, expect, afterEach, vi } from "vitest";
import type { Env } from "../src/index";
import type { MobileEdgeTunnelDO } from "../src/tunnel-do";

const testEnv = env as unknown as Env;

function tunnelStub(): DurableObjectStub<MobileEdgeTunnelDO> {
  const ns = testEnv.MOBILE_EDGE_TUNNEL_DO;
  return ns.get(ns.idFromName("global"));
}

/** Connect a fake Android edge node to the tunnel DO (same instance the router uses). */
async function connectNode(nodeId: string): Promise<WebSocket> {
  const resp = await tunnelStub().fetch(`https://do/edge/connect?node_id=${nodeId}&role=secondary`, {
    headers: { Upgrade: "websocket" },
  });
  const ws = resp.webSocket;
  if (!ws) throw new Error("expected websocket upgrade");
  ws.accept();
  return ws;
}

/** Auto-reply to every tunnel RPC with a fixed JSON body. */
function autoReply(ws: WebSocket, payload: Record<string, unknown>): void {
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse((event as MessageEvent).data as string) as { corr_id: string };
    ws.send(
      JSON.stringify({
        corr_id: frame.corr_id,
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
    );
  });
}

/** Replace the outbound `fetch` seen by the worker (PC origin proxy). */
function stubPcOrigin(handler: () => Promise<Response> | Response): void {
  vi.stubGlobal("fetch", vi.fn(handler));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Edge Router Worker", () => {
  it("GET /healthz returns a healthy JSON payload", async () => {
    const resp = await SELF.fetch("https://edge.furlpay.example/healthz");
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { status: string; service: string };
    expect(body.status).toBe("healthy");
    expect(body.service).toBe("furlpay-edge-router");
  });

  it("proxies to the PC origin on success", async () => {
    stubPcOrigin(
      () =>
        new Response(JSON.stringify({ from: "pc" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
    );
    const resp = await SELF.fetch("https://edge.furlpay.example/dashboard");
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ from: "pc" });
  });

  it("fails over to the tunnel DO when the PC origin returns 5xx", async () => {
    const phone = await connectNode("android-fo");
    autoReply(phone, { served_by: "android" });
    stubPcOrigin(() => new Response("bad gateway", { status: 502 }));

    const resp = await SELF.fetch("https://edge.furlpay.example/dashboard");
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ served_by: "android" });
  });

  it("fails over to the tunnel DO on a network error", async () => {
    const phone = await connectNode("android-ne");
    autoReply(phone, { served_by: "android" });
    stubPcOrigin(() => {
      throw new TypeError("network error");
    });

    const resp = await SELF.fetch("https://edge.furlpay.example/api/v1/edge/status");
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ served_by: "android" });
  });

  it("returns a structured 503 cloud_only for unavailable write routes", async () => {
    stubPcOrigin(() => new Response("boom", { status: 500 }));

    const resp = await SELF.fetch("https://edge.furlpay.example/api/v1/payouts", {
      method: "POST",
      body: "{}",
    });
    expect(resp.status).toBe(503);
    const body = (await resp.json()) as { error: string; ledger_status: string };
    expect(body.error).toBe("edge_unavailable");
    expect(body.ledger_status).toBe("cloud_only");
  });

  it("rejects /edge/connect without a verified mTLS client certificate", async () => {
    const resp = await SELF.fetch("https://edge.furlpay.example/edge/connect", {
      headers: { Upgrade: "websocket" },
    });
    expect(resp.status).toBe(403);
    const body = (await resp.json()) as { error: string };
    expect(body.error).toBe("mtls_required");
  });

  it("routes POST /api/v1/mutations to the sync coordinator DO", async () => {
    const resp = await SELF.fetch("https://edge.furlpay.example/api/v1/mutations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        idempotency_key: "router-1",
        kind: "PAYMENT_INTENT",
        payload: { x: 1 },
        origin_node: "web-pwa",
      }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { seq: number; authoritative: boolean };
    expect(body.seq).toBe(1);
    expect(body.authoritative).toBe(false);
  });
});
