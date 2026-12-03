/**
 * FurlPay MobileCloud 2026 - Mobile Edge Tunnel Durable Object.
 *
 * The Android secondary edge node cannot run `cloudflared` (Go DNS/netlink
 * assumptions fail inside the unprivileged app sandbox), so it connects
 * outbound over mTLS `wss://` to this Durable Object. When the Windows PC
 * primary origin is unhealthy the router dispatches HTTP requests here; the DO
 * multiplexes them onto the phone socket using correlation IDs and resolves the
 * originating HTTP request with the phone's response frame.
 *
 * Uses the 2026 WebSocket Hibernation API (`this.ctx.acceptWebSocket`) so idle
 * tunnel sockets cost zero CPU. Correlation IDs are validated against an
 * in-flight map; unmatched / late responses are dropped and un-answered RPCs
 * resolve with HTTP 504.
 *
 * @see FurlPay_MobileCloud_2026_Architecture_and_Implementation_Report.md (7.1, 7.2)
 */
import { DurableObject } from "cloudflare:workers";

export type NodeRole = "primary" | "secondary" | "cloud-ledger";

export interface TunnelEnv {
  PC_ORIGIN_URL?: string;
}

/** Fields persisted against the socket via serializeAttachment(). */
export interface TunnelAttachment {
  node_id: string;
  role: NodeRole;
  connected_at: number;
}

/** In-flight RPC awaiting a matching response from the edge node. */
interface PendingRpc {
  ws: WebSocket;
  resolve: (response: Response) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Metadata for two-frame (metadata + binary body) responses. */
  meta?: { status: number; headers: Record<string, string> };
}

/** Response frame sent by the edge node over the tunnel. */
interface TunnelResponseFrame {
  corr_id?: string;
  id?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  body_base64?: string;
  /** Signals that the body arrives in the immediately following binary frame. */
  binary?: boolean;
}

const DEFAULT_RPC_TIMEOUT_MS = 4000;

function jsonResponse(body: unknown, status = 200, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(extra ?? {}) },
  });
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function fromBase64(text: string): ArrayBuffer {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer as ArrayBuffer;
}

/** Flatten a Headers instance into a plain object (workers-types Headers is not iterable). */
function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export class MobileEdgeTunnelDO extends DurableObject<TunnelEnv> {
  /** corr_id -> pending RPC. */
  private pending = new Map<string, PendingRpc>();
  /** corr_id currently expecting a binary body frame. */
  private awaitingBinary: string | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // ---- Tunnel registration (Android node / PC watchdog connects here) ----
    if (request.headers.get("Upgrade") === "websocket") {
      const nodeId = url.searchParams.get("node_id") ?? url.searchParams.get("nodeId") ?? "android-unknown";
      const role = (url.searchParams.get("role") as NodeRole | null) ?? "secondary";

      const pair = new WebSocketPair();
      const client = pair[0] as WebSocket;
      const server = pair[1] as WebSocket;

      this.ctx.acceptWebSocket(server, [nodeId]);
      server.serializeAttachment({ node_id: nodeId, role, connected_at: Date.now() } satisfies TunnelAttachment);

      return new Response(null, { status: 101, webSocket: client });
    }

    // ---- RPC multiplexing onto a connected edge node socket ----
    const requestedNode = request.headers.get("x-tunnel-node-id");
    const sockets = requestedNode ? this.ctx.getWebSockets(requestedNode) : this.ctx.getWebSockets();

    if (sockets.length === 0) {
      return jsonResponse(
        { error: "edge_unavailable", ledger_status: "cloud_only" },
        503,
        { "retry-after": "15" }
      );
    }

    const activeWs = sockets[0];
    const corrId = crypto.randomUUID();
    const timeoutMs = Number(request.headers.get("x-tunnel-rpc-timeout-ms")) || DEFAULT_RPC_TIMEOUT_MS;

    let bodyBase64: string | null = null;
    if (request.method !== "GET" && request.method !== "HEAD") {
      const buffer = await request.arrayBuffer();
      if (buffer.byteLength > 0) {
        bodyBase64 = toBase64(buffer);
      }
    }

    const responsePromise = new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(corrId);
        if (this.awaitingBinary === corrId) this.awaitingBinary = null;
        resolve(jsonResponse({ error: "edge_timeout", corr_id: corrId }, 504));
      }, timeoutMs);

      this.pending.set(corrId, { ws: activeWs, resolve, timer });
    });

    activeWs.send(
      JSON.stringify({
        type: "HTTP_REQUEST",
        corr_id: corrId,
        method: request.method,
        path: url.pathname + url.search,
        headers: headersToObject(request.headers),
        body_base64: bodyBase64,
      })
    );

    return responsePromise;
  }

  // -------------------------------------------------------------------------
  // WebSocket Hibernation handlers.
  // -------------------------------------------------------------------------
  async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string") {
      this.handleTextFrame(message);
      return;
    }
    this.handleBinaryFrame(message);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.failPendingFor(ws, jsonResponse({ error: "edge_node_disconnected" }, 502));
    try {
      ws.close(code || 1000, reason || "closed");
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.failPendingFor(ws, jsonResponse({ error: "edge_node_error" }, 502));
  }

  /** Resolve every pending RPC that targeted the given socket. */
  private failPendingFor(ws: WebSocket, response: Response): void {
    for (const [corrId, rpc] of this.pending) {
      if (rpc.ws !== ws) continue;
      this.pending.delete(corrId);
      if (this.awaitingBinary === corrId) this.awaitingBinary = null;
      clearTimeout(rpc.timer);
      rpc.resolve(response);
    }
  }

  private handleTextFrame(text: string): void {
    let frame: TunnelResponseFrame;
    try {
      frame = JSON.parse(text) as TunnelResponseFrame;
    } catch {
      return; // Ignore malformed frames.
    }

    const corrId = frame.corr_id ?? frame.id;
    if (!corrId) return;

    const rpc = this.pending.get(corrId);
    if (!rpc) return; // Late / unknown correlation id.

    // Two-frame protocol: metadata now, raw body in the next binary frame.
    if (frame.binary === true) {
      rpc.meta = { status: Number(frame.status ?? 200), headers: frame.headers ?? {} };
      this.awaitingBinary = corrId;
      return;
    }

    this.pending.delete(corrId);
    clearTimeout(rpc.timer);
    rpc.resolve(frameToResponse(frame, rpc.meta));
  }

  private handleBinaryFrame(data: ArrayBuffer): void {
    const corrId = this.awaitingBinary;
    if (!corrId) return;

    const rpc = this.pending.get(corrId);
    this.awaitingBinary = null;
    if (!rpc || !rpc.meta) return;

    this.pending.delete(corrId);
    clearTimeout(rpc.timer);
    rpc.resolve(new Response(data, { status: rpc.meta.status, headers: rpc.meta.headers }));
  }
}

function frameToResponse(frame: TunnelResponseFrame, _meta?: PendingRpc["meta"]): Response {
  const status = Number(frame.status ?? 200);
  const headers = frame.headers ?? { "content-type": "application/json" };

  if (typeof frame.body_base64 === "string") {
    return new Response(fromBase64(frame.body_base64), { status, headers });
  }
  return new Response(frame.body ?? "", { status, headers });
}
