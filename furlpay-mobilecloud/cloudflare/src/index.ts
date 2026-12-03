/**
 * FurlPay MobileCloud 2026 - Edge Router Worker.
 *
 * Responsibilities:
 *   - Terminate Cloudflare Zero Trust mTLS for `/edge/connect` and hand the
 *     upgrade to `MobileEdgeTunnelDO`.
 *   - Route the sync WebSocket (`/api/v1/sync`) and REST mutations
 *     (`POST /api/v1/mutations`) to the single global `FurlPaySyncCoordinatorDO`.
 *   - Proxy every other request to the Windows PC primary origin with a hard 3s
 *     timeout; on network failure / 5xx dynamically fail over to the Android
 *     edge node via `MobileEdgeTunnelDO` (GET + `/api/v1/edge/*`), otherwise
 *     return a structured `503 cloud_only` for write routes.
 *
 * @see FurlPay_MobileCloud_2026_Architecture_and_Implementation_Report.md (7.2)
 */
import { MobileEdgeTunnelDO } from "./tunnel-do";
import { FurlPaySyncCoordinatorDO } from "./sync-coordinator";

export { MobileEdgeTunnelDO, FurlPaySyncCoordinatorDO };

export interface Env {
  MOBILE_EDGE_TUNNEL_DO: DurableObjectNamespace<MobileEdgeTunnelDO>;
  FURPAY_SYNC_COORDINATOR_DO: DurableObjectNamespace<FurlPaySyncCoordinatorDO>;
  PC_ORIGIN_URL: string;
}

/** Subset of the Zero Trust client-auth fields exposed on `request.cf`. */
interface TlsClientAuth {
  certVerified?: string;
  certRevoked?: string;
  certIssuerDN?: string;
}

const PC_PROXY_TIMEOUT_MS = 3000;
/** Single named instance shared by every client of the control plane. */
const COORDINATOR_INSTANCE_NAME = "global";
/** Single named tunnel instance shared by the router and the Android node. */
const TUNNEL_INSTANCE_NAME = "global";

function coordinatorStub(env: Env): DurableObjectStub<FurlPaySyncCoordinatorDO> {
  return env.FURPAY_SYNC_COORDINATOR_DO.get(
    env.FURPAY_SYNC_COORDINATOR_DO.idFromName(COORDINATOR_INSTANCE_NAME)
  );
}

function tunnelStub(env: Env): DurableObjectStub<MobileEdgeTunnelDO> {
  return env.MOBILE_EDGE_TUNNEL_DO.get(env.MOBILE_EDGE_TUNNEL_DO.idFromName(TUNNEL_INSTANCE_NAME));
}

/** Flatten a Headers instance into a plain object (workers-types Headers is not iterable). */
function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function jsonError(status: number, payload: Record<string, unknown>, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...(extra ?? {}) },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // ---------------------------------------------------------------------
    // Health probe consumed by the Cloudflare Load Balancing Monitor.
    // ---------------------------------------------------------------------
    if (url.pathname === "/healthz") {
      return Response.json({
        status: "healthy",
        service: "furlpay-edge-router",
        pc_origin_configured: Boolean(env.PC_ORIGIN_URL),
        timestamp: Date.now(),
      });
    }

    // ---------------------------------------------------------------------
    // 1. Sync stream (WebSocket upgrade) + REST mutation endpoint -> DO.
    // ---------------------------------------------------------------------
    if (url.pathname === "/api/v1/sync" || url.pathname === "/api/v1/mutations") {
      return coordinatorStub(env).fetch(request);
    }

    // ---------------------------------------------------------------------
    // 2. Android edge node tunnel registration, gated by Zero Trust mTLS.
    // ---------------------------------------------------------------------
    if (url.pathname === "/edge/connect") {
      const tls = (request.cf as { tlsClientAuth?: TlsClientAuth } | undefined)?.tlsClientAuth;
      if (!tls || tls.certVerified !== "SUCCESS" || tls.certRevoked === "1") {
        return jsonError(
          403,
          {
            error: "mtls_required",
            message: "Cloudflare Zero Trust mTLS client certificate is required (and must not be revoked).",
          },
          { "www-authenticate": "mutual" }
        );
      }
      return tunnelStub(env).fetch(request);
    }

    // ---------------------------------------------------------------------
    // 3. Default: proxy to the Windows PC primary origin with a hard timeout.
    // ---------------------------------------------------------------------
    let failoverReason = "network_error";
    try {
      const target = new URL(url.pathname + url.search, env.PC_ORIGIN_URL);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PC_PROXY_TIMEOUT_MS);
      let pcResponse: Response;
      try {
        pcResponse = await fetch(new Request(target.toString(), request.clone() as unknown as RequestInit), {
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (pcResponse.status < 500) {
        return pcResponse;
      }
      failoverReason = `origin_status_${pcResponse.status}`;
    } catch (err) {
      failoverReason = err instanceof Error ? `network_error:${err.name}` : "network_error";
    }

    // ---------------------------------------------------------------------
    // 4. Failover to the Android edge node (reads + edge API only).
    // ---------------------------------------------------------------------
    if (request.method === "GET" || url.pathname.startsWith("/api/v1/edge/")) {
      const failoverRequest = new Request(request, {
        headers: { ...headersToObject(request.headers), "x-failover-reason": failoverReason },
      });
      return tunnelStub(env).fetch(failoverRequest);
    }

    // Write routes cannot be safely served by an isolated personal node.
    return jsonError(
      503,
      { error: "edge_unavailable", ledger_status: "cloud_only" },
      { "retry-after": "15" }
    );
  },
} satisfies ExportedHandler<Env>;
