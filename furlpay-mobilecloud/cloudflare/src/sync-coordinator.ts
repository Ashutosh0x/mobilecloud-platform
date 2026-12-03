/**
 * FurlPay MobileCloud 2026 - Sync Coordinator Durable Object.
 *
 * Single named instance (`idFromName("global")`) that owns the authoritative,
 * monotonically ordered delta log backed by embedded SQLite
 * (`this.ctx.storage.sql`). All devices (Windows PC primary, Android secondary,
 * Web PWA, Cloud Ledger) reconcile through this log via the WebSocket
 * Hibernation API or the REST mutation endpoint.
 *
 * Shared interface contract (do not change without coordinating):
 *   Client -> DO : SYNC_HELLO {type, node_id, role, last_seq}
 *                  MUTATION_PUSH {type, idempotency_key, kind, payload, origin_node, base_seq}
 *   DO -> Client : SYNC_DELTAS {type, events:[...], head_seq}
 *                  SYNC_CAUGHT_UP {type, head_seq}
 *                  MUTATION_ACK {type, idempotency_key, seq, authoritative}
 *                  SYNC_EVENT_LIVE {type, event:{...}}
 *                  ERROR {type, code, message}
 *
 * @see FurlPay_MobileCloud_2026_Architecture_and_Implementation_Report.md (7.2)
 * @see FurlPay_MobileCloud_UI_UX_and_Continuous_Sync_Report.md (4.1, 4.2)
 */
import { DurableObject } from "cloudflare:workers";

export interface SyncEnv {
  PC_ORIGIN_URL?: string;
}

/** A single ordered entry of the delta log as exposed on the wire. */
export interface SyncEvent {
  seq: number;
  event_id: string;
  kind: string;
  payload: unknown;
  origin_node: string;
  authoritative: boolean;
  created_at: number;
}

/** Shape accepted by both MUTATION_PUSH frames and the REST endpoint. */
export interface MutationInput {
  idempotency_key: string;
  kind: string;
  payload: unknown;
  origin_node: string;
  base_seq?: number;
}

export interface AppendResult {
  idempotency_key: string;
  seq: number;
  authoritative: boolean;
  deduplicated: boolean;
}

/** Raw row shape returned by ctx.storage.sql for sync_events. */
interface SyncEventRow {
  seq: number;
  event_id: string;
  kind: string;
  payload: string;
  origin_node: string;
  authoritative: number;
  created_at: number;
}

const DELTA_PAGE_LIMIT = 500;
/** Only the durable Cloud Ledger may author authoritative financial events. */
const LEDGER_NODE = "cloud-ledger";

/**
 * Compute the current head sequence number (COALESCE(MAX(seq), 0)).
 * Exported so the router / control plane (and tests) can reuse it.
 */
export function computeHeadSeq(sql: SqlStorage): number {
  const row = sql.exec("SELECT COALESCE(MAX(seq), 0) AS head_seq FROM sync_events").one();
  return Number(row.head_seq ?? 0);
}

export class FurlPaySyncCoordinatorDO extends DurableObject<SyncEnv> {
  constructor(ctx: DurableObjectState, env: SyncEnv) {
    super(ctx, env);

    // One-time schema init under blockConcurrencyWhile so no request can
    // observe a half-created table.
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS sync_events (
           seq INTEGER PRIMARY KEY AUTOINCREMENT,
           event_id TEXT NOT NULL UNIQUE,
           kind TEXT NOT NULL,
           payload TEXT NOT NULL,
           origin_node TEXT NOT NULL,
           authoritative INTEGER NOT NULL DEFAULT 0,
           idempotency_key TEXT UNIQUE,
           created_at INTEGER NOT NULL
         );`
      );
    });
  }

  // -------------------------------------------------------------------------
  // HTTP entrypoint: REST mutations + WebSocket upgrade (hibernation).
  // -------------------------------------------------------------------------
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      const nodeId = url.searchParams.get("node_id") ?? "unknown";
      const role = url.searchParams.get("role") ?? "secondary";
      const pair = new WebSocketPair();
      const client = pair[0] as WebSocket;
      const server = pair[1] as WebSocket;

      // WebSocket Hibernation: connection is evicted from memory while idle and
      // automatically restored on inbound traffic (zero idle CPU cost).
      this.ctx.acceptWebSocket(server, [nodeId]);
      server.serializeAttachment({ node_id: nodeId, role });

      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST" && url.pathname === "/api/v1/mutations") {
      let body: Partial<MutationInput> & { type?: string };
      try {
        body = (await request.json()) as Partial<MutationInput>;
      } catch {
        return jsonError(400, "invalid_json", "Request body must be valid JSON");
      }

      if (typeof body.idempotency_key !== "string" || body.idempotency_key.length === 0) {
        return jsonError(400, "missing_idempotency_key", "idempotency_key is required");
      }
      if (typeof body.kind !== "string" || body.kind.length === 0) {
        return jsonError(400, "missing_kind", "kind is required");
      }

      const result = this.appendAndBroadcast({
        idempotency_key: body.idempotency_key,
        kind: body.kind,
        payload: body.payload,
        origin_node: body.origin_node ?? "web-pwa",
        base_seq: body.base_seq,
      });

      return Response.json({
        seq: result.seq,
        authoritative: result.authoritative,
        idempotency_key: result.idempotency_key,
        deduplicated: result.deduplicated,
      });
    }

    if (request.method === "GET" && (url.pathname === "/head" || url.pathname === "/api/v1/sync/head")) {
      return Response.json({ head_seq: computeHeadSeq(this.ctx.storage.sql) });
    }

    return jsonError(404, "not_found", `No handler for ${request.method} ${url.pathname}`);
  }

  // -------------------------------------------------------------------------
  // WebSocket Hibernation handlers.
  // -------------------------------------------------------------------------
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      ws.send(JSON.stringify({ type: "ERROR", code: "invalid_json", message: "Malformed JSON frame" }));
      return;
    }

    switch (msg.type) {
      case "SYNC_HELLO": {
        const nodeId = typeof msg.node_id === "string" ? msg.node_id : "unknown";
        const role = typeof msg.role === "string" ? msg.role : "secondary";
        ws.serializeAttachment({ node_id: nodeId, role });
        this.handleSyncHello(ws, toSeq(msg.last_seq));
        return;
      }
      case "MUTATION_PUSH": {
        if (typeof msg.idempotency_key !== "string" || msg.idempotency_key.length === 0) {
          ws.send(
            JSON.stringify({
              type: "ERROR",
              code: "missing_idempotency_key",
              message: "MUTATION_PUSH requires idempotency_key",
            })
          );
          return;
        }
        if (typeof msg.kind !== "string" || msg.kind.length === 0) {
          ws.send(
            JSON.stringify({ type: "ERROR", code: "missing_kind", message: "MUTATION_PUSH requires kind" })
          );
          return;
        }

        const result = this.appendAndBroadcast(
          {
            idempotency_key: msg.idempotency_key,
            kind: msg.kind,
            payload: msg.payload,
            origin_node: typeof msg.origin_node === "string" ? msg.origin_node : "unknown",
            base_seq: typeof msg.base_seq === "number" ? msg.base_seq : undefined,
          },
          ws
        );

        ws.send(
          JSON.stringify({
            type: "MUTATION_ACK",
            idempotency_key: result.idempotency_key,
            seq: result.seq,
            authoritative: result.authoritative,
          })
        );
        return;
      }
      default: {
        ws.send(
          JSON.stringify({
            type: "ERROR",
            code: "unknown_type",
            message: `Unsupported message type: ${String(msg.type)}`,
          })
        );
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close(1000, "closed");
    } catch {
      // The socket may already be closed by the peer; ignore.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "error");
    } catch {
      // ignore
    }
  }

  // -------------------------------------------------------------------------
  // Internals.
  // -------------------------------------------------------------------------

  /**
   * Replay all deltas after `lastSeq`, paged at DELTA_PAGE_LIMIT. When the page
   * is not full there is nothing further to catch up on, so SYNC_CAUGHT_UP is
   * emitted after SYNC_DELTAS.
   */
  private handleSyncHello(ws: WebSocket, lastSeq: number): void {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT seq, event_id, kind, payload, origin_node, authoritative, created_at
           FROM sync_events WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
        lastSeq,
        DELTA_PAGE_LIMIT
      )
      .toArray() as unknown as SyncEventRow[];

    const headSeq = computeHeadSeq(this.ctx.storage.sql);
    const events = rows.map((row) => rowToEvent(row));

    ws.send(JSON.stringify({ type: "SYNC_DELTAS", events, head_seq: headSeq }));

    if (events.length < DELTA_PAGE_LIMIT) {
      ws.send(JSON.stringify({ type: "SYNC_CAUGHT_UP", head_seq: headSeq }));
    }
  }

  /**
   * Idempotent append. If the idempotency_key already exists the existing seq is
   * returned unchanged. Anonymous (non "cloud-ledger") origins are never marked
   * authoritative. When a brand-new event is inserted the SYNC_EVENT_LIVE frame
   * is broadcast to every peer socket except the sender.
   */
  private appendAndBroadcast(input: MutationInput, senderWs?: WebSocket): AppendResult {
    const result = this.append(input);

    if (!result.deduplicated) {
      const event = this.getEventBySeq(result.seq);
      const frame = JSON.stringify({ type: "SYNC_EVENT_LIVE", event });
      for (const peer of this.ctx.getWebSockets()) {
        if (peer === senderWs) continue;
        try {
          peer.send(frame);
        } catch {
          // Peer may have disconnected between getWebSockets() and send().
        }
      }
    }

    return result;
  }

  private append(input: MutationInput): AppendResult {
    const existing = this.ctx.storage.sql
      .exec("SELECT seq, authoritative FROM sync_events WHERE idempotency_key = ?", input.idempotency_key)
      .toArray() as unknown as Array<{ seq: number; authoritative: number }>;

    if (existing.length > 0) {
      return {
        idempotency_key: input.idempotency_key,
        seq: Number(existing[0].seq),
        authoritative: Number(existing[0].authoritative) === 1,
        deduplicated: true,
      };
    }

    const authoritative = input.origin_node === LEDGER_NODE ? 1 : 0;
    const eventId = crypto.randomUUID();
    const now = Date.now();
    const payloadText = JSON.stringify(input.payload ?? null);

    this.ctx.storage.sql.exec(
      `INSERT INTO sync_events
         (event_id, kind, payload, origin_node, authoritative, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      eventId,
      input.kind,
      payloadText,
      input.origin_node,
      authoritative,
      input.idempotency_key,
      now
    );

    const inserted = this.ctx.storage.sql
      .exec("SELECT seq FROM sync_events WHERE event_id = ?", eventId)
      .one() as unknown as { seq: number };

    return {
      idempotency_key: input.idempotency_key,
      seq: Number(inserted.seq),
      authoritative: authoritative === 1,
      deduplicated: false,
    };
  }

  private getEventBySeq(seq: number): SyncEvent {
    const row = this.ctx.storage.sql
      .exec(
        `SELECT seq, event_id, kind, payload, origin_node, authoritative, created_at
           FROM sync_events WHERE seq = ?`,
        seq
      )
      .one() as unknown as SyncEventRow;
    return rowToEvent(row);
  }
}

/** Normalize an arbitrary value into a non-negative integer sequence. */
function toSeq(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/** Map a raw SQLite row into the wire event shape (payload re-hydrated). */
function rowToEvent(row: SyncEventRow): SyncEvent {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = row.payload;
  }
  return {
    seq: Number(row.seq),
    event_id: row.event_id,
    kind: row.kind,
    payload,
    origin_node: row.origin_node,
    authoritative: Number(row.authoritative) === 1,
    created_at: Number(row.created_at),
  };
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ type: "ERROR", code, message }), {
    status,
    headers: { "content-type": "application/json" },
  });
}
