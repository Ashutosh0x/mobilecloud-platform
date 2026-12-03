import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { Env } from "../src/index";
import type { MobileEdgeTunnelDO } from "../src/tunnel-do";

const testEnv = env as unknown as Env;

interface TunnelFrame {
  type: string;
  corr_id?: string;
  method?: string;
  path?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  body_base64?: string | null;
}

let nameCounter = 0;

/**
 * Each test runs against its own Durable Object instance name so hibernated
 * edge-node sockets never leak between tests (the 2026 vitest pool does not
 * isolate Durable Object state by default).
 */
function freshTunnel(): DurableObjectStub<MobileEdgeTunnelDO> {
  nameCounter += 1;
  const ns = testEnv.MOBILE_EDGE_TUNNEL_DO;
  return ns.get(ns.idFromName(`test-${nameCounter}-${Date.now()}-${Math.random().toString(36).slice(2)}`));
}

function decode(data: string | ArrayBuffer): TunnelFrame {
  return JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as TunnelFrame;
}

/** Open the edge-node side of the tunnel (as the Android node would). */
async function connectNode(
  stub: DurableObjectStub<MobileEdgeTunnelDO>,
  nodeId = "android-1",
  role = "secondary"
): Promise<WebSocket> {
  const resp = await stub.fetch(`https://do/edge/connect?node_id=${nodeId}&role=${role}`, {
    headers: { Upgrade: "websocket" },
  });
  const ws = resp.webSocket;
  if (!ws) throw new Error("expected websocket upgrade");
  ws.accept();
  return ws;
}

function nextTunnelFrame(ws: WebSocket): Promise<TunnelFrame> {
  return new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("no tunnel frame received")), 2000);
    ws.addEventListener(
      "message",
      (event) => {
        clearTimeout(guard);
        resolve(decode((event as MessageEvent).data as string | ArrayBuffer));
      },
      { once: true }
    );
  });
}

describe("MobileEdgeTunnelDO", () => {
  it("returns 503 edge_unavailable when no edge node is connected", async () => {
    const resp = await freshTunnel().fetch("https://do/api/v1/edge/ping", { method: "GET" });
    expect(resp.status).toBe(503);
    const body = (await resp.json()) as { error: string; ledger_status: string };
    expect(body.error).toBe("edge_unavailable");
    expect(body.ledger_status).toBe("cloud_only");
  });

  it("multiplexes RPC by correlation id and resolves the HTTP request", async () => {
    const stub = freshTunnel();
    const ws = await connectNode(stub);
    const framePromise = nextTunnelFrame(ws);

    const rpcRequest = stub.fetch("https://do/api/v1/edge/status", {
      method: "GET",
      headers: { "x-tunnel-rpc-timeout-ms": "2000" },
    });

    const frame = await framePromise;
    expect(frame.type).toBe("HTTP_REQUEST");
    expect(frame.method).toBe("GET");
    expect(frame.path).toBe("/api/v1/edge/status");
    expect(typeof frame.corr_id).toBe("string");
    expect(frame.corr_id).toBeTruthy();

    // Respond with a matching correlation id.
    ws.send(
      JSON.stringify({
        corr_id: frame.corr_id,
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pong: true, node: "android-1" }),
      })
    );

    const resp = await rpcRequest;
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ pong: true, node: "android-1" });
  });

  it("returns 504 when the edge node does not answer within the timeout", async () => {
    const stub = freshTunnel();
    const ws = await connectNode(stub, "android-slow");

    // Fire the RPC first so the DO emits the outbound frame, then consume the
    // frame and deliberately never reply.
    const framePromise = nextTunnelFrame(ws);
    const rpcRequest = stub.fetch("https://do/api/v1/edge/slow", {
      method: "GET",
      headers: { "x-tunnel-rpc-timeout-ms": "50" },
    });

    const frame = await framePromise;
    expect(frame.type).toBe("HTTP_REQUEST");

    const resp = await rpcRequest;
    expect(resp.status).toBe(504);
    const body = (await resp.json()) as { error: string };
    expect(body.error).toBe("edge_timeout");
  });

  it("forwards POST request bodies and supports binary/metadata responses", async () => {
    const stub = freshTunnel();
    const ws = await connectNode(stub, "android-bin");
    const framePromise = nextTunnelFrame(ws);

    const rpcRequest = stub.fetch("https://do/api/v1/edge/upload", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-tunnel-rpc-timeout-ms": "2000" },
      body: "payload-bytes",
    });

    const frame = await framePromise;
    expect(frame.method).toBe("POST");
    expect(frame.body_base64).toBeTruthy();
    // body_base64 must decode back to the original payload.
    const decoded = atob(frame.body_base64 as string);
    expect(decoded).toBe("payload-bytes");

    // Two-frame response: metadata then binary body.
    ws.send(
      JSON.stringify({
        corr_id: frame.corr_id,
        status: 201,
        headers: { "content-type": "application/octet-stream" },
        binary: true,
      })
    );
    ws.send(new TextEncoder().encode("binary-body").buffer);

    const resp = await rpcRequest;
    expect(resp.status).toBe(201);
    expect(await resp.text()).toBe("binary-body");
  });

  it("rejects a second correlation-id response (late/unknown frames are dropped)", async () => {
    const stub = freshTunnel();
    const ws = await connectNode(stub, "android-late");
    const framePromise = nextTunnelFrame(ws);
    const rpcRequest = stub.fetch("https://do/api/v1/edge/once", {
      method: "GET",
      headers: { "x-tunnel-rpc-timeout-ms": "2000" },
    });
    const frame = await framePromise;

    ws.send(JSON.stringify({ corr_id: frame.corr_id, status: 200, body: "first" }));
    // An extra frame with an unknown corr_id must be ignored without throwing.
    ws.send(JSON.stringify({ corr_id: "does-not-exist", status: 500, body: "ignored" }));

    const resp = await rpcRequest;
    expect(await resp.text()).toBe("first");
  });
});
