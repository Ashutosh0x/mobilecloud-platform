import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { Env } from "../src/index";
import type { FurlPaySyncCoordinatorDO } from "../src/sync-coordinator";

const testEnv = env as unknown as Env;

interface Frame {
  type: string;
  head_seq?: number;
  seq?: number;
  deduplicated?: boolean;
  authoritative?: boolean;
  idempotency_key?: string;
  events?: Array<{
    seq: number;
    event_id: string;
    kind: string;
    payload: unknown;
    origin_node: string;
    authoritative: boolean;
    created_at: number;
  }>;
}

let nameCounter = 0;

/**
 * Each test runs against its own Durable Object instance name so the SQLite
 * delta log never leaks between tests (the 2026 vitest pool does not isolate
 * Durable Object storage by default).
 */
function freshCoordinator(): DurableObjectStub<FurlPaySyncCoordinatorDO> {
  nameCounter += 1;
  const ns = testEnv.FURPAY_SYNC_COORDINATOR_DO;
  return ns.get(ns.idFromName(`test-${nameCounter}-${Date.now()}-${Math.random().toString(36).slice(2)}`));
}

function decodeFrame(data: string | ArrayBuffer): Frame {
  return JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as Frame;
}

async function postMutation(
  stub: DurableObjectStub<FurlPaySyncCoordinatorDO>,
  body: Record<string, unknown>
): Promise<Frame> {
  const resp = await stub.fetch("https://do/api/v1/mutations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await resp.json()) as Frame;
}

async function openSyncSocket(
  stub: DurableObjectStub<FurlPaySyncCoordinatorDO>,
  nodeId: string,
  role: string
): Promise<WebSocket> {
  const resp = await stub.fetch(`https://do/api/v1/sync?node_id=${nodeId}&role=${role}`, {
    headers: { Upgrade: "websocket" },
  });
  const ws = resp.webSocket;
  if (!ws) throw new Error("expected 101 websocket response");
  ws.accept();
  return ws;
}

/** Collect frames until `until` returns true (or a 2s guard fires). */
function collectUntil(ws: WebSocket, until: (frames: Frame[]) => boolean): Promise<Frame[]> {
  const frames: Frame[] = [];
  return new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error(`timed out waiting for frames; got ${JSON.stringify(frames)}`)), 2000);
    ws.addEventListener("message", (event) => {
      frames.push(decodeFrame((event as MessageEvent).data as string | ArrayBuffer));
      if (until(frames)) {
        clearTimeout(guard);
        resolve(frames);
      }
    });
  });
}

describe("FurlPaySyncCoordinatorDO", () => {
  it("replays deltas (seq > last_seq) then emits SYNC_CAUGHT_UP", async () => {
    const stub = freshCoordinator();
    await postMutation(stub, { idempotency_key: "k1", kind: "PAYMENT_INTENT", payload: { amount: 500 }, origin_node: "android-1" });
    await postMutation(stub, { idempotency_key: "k2", kind: "DRAFT_NOTE", payload: "hello", origin_node: "web-pwa" });
    await postMutation(stub, { idempotency_key: "k3", kind: "LEDGER_SETTLED", payload: { ok: true }, origin_node: "cloud-ledger" });

    const ws = await openSyncSocket(stub, "android-1", "secondary");
    const framesPromise = collectUntil(ws, (frames) => frames.some((f) => f.type === "SYNC_CAUGHT_UP"));
    ws.send(JSON.stringify({ type: "SYNC_HELLO", node_id: "android-1", role: "secondary", last_seq: 0 }));
    const frames = await framesPromise;

    const deltas = frames.find((f) => f.type === "SYNC_DELTAS");
    expect(deltas).toBeDefined();
    expect(deltas?.events?.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(deltas?.head_seq).toBe(3);

    const caughtUp = frames.find((f) => f.type === "SYNC_CAUGHT_UP");
    expect(caughtUp?.head_seq).toBe(3);

    // payload round-trips as JSON and only cloud-ledger is authoritative.
    expect(deltas?.events?.[0].payload).toEqual({ amount: 500 });
    expect(deltas?.events?.[0].authoritative).toBe(false);
    expect(deltas?.events?.[2].authoritative).toBe(true);
  });

  it("returns only newer events when last_seq is set, then caught up", async () => {
    const stub = freshCoordinator();
    await postMutation(stub, { idempotency_key: "a", kind: "X", payload: 1, origin_node: "web-pwa" });
    await postMutation(stub, { idempotency_key: "b", kind: "X", payload: 2, origin_node: "web-pwa" });

    const ws = await openSyncSocket(stub, "web-1", "primary");
    const framesPromise = collectUntil(ws, (frames) => frames.some((f) => f.type === "SYNC_CAUGHT_UP"));
    ws.send(JSON.stringify({ type: "SYNC_HELLO", node_id: "web-1", role: "primary", last_seq: 1 }));
    const frames = await framesPromise;

    const deltas = frames.find((f) => f.type === "SYNC_DELTAS");
    expect(deltas?.events?.map((e) => e.seq)).toEqual([2]);
    expect(deltas?.head_seq).toBe(2);
  });

  it("emits an empty delta page + SYNC_CAUGHT_UP when already up to date", async () => {
    const stub = freshCoordinator();
    await postMutation(stub, { idempotency_key: "only", kind: "X", payload: null, origin_node: "web-pwa" });

    const ws = await openSyncSocket(stub, "web-2", "primary");
    const framesPromise = collectUntil(ws, (frames) => frames.some((f) => f.type === "SYNC_CAUGHT_UP"));
    ws.send(JSON.stringify({ type: "SYNC_HELLO", node_id: "web-2", role: "primary", last_seq: 1 }));
    const frames = await framesPromise;

    expect(frames.find((f) => f.type === "SYNC_DELTAS")?.events).toEqual([]);
    expect(frames.find((f) => f.type === "SYNC_CAUGHT_UP")?.head_seq).toBe(1);
  });

  it("deduplicates REST mutations by idempotency_key (same seq)", async () => {
    const stub = freshCoordinator();
    const first = await postMutation(stub, { idempotency_key: "dup-1", kind: "PAYMENT_INTENT", payload: { v: 1 }, origin_node: "android-9" });
    const second = await postMutation(stub, { idempotency_key: "dup-1", kind: "PAYMENT_INTENT", payload: { v: 999 }, origin_node: "android-9" });

    expect(first.seq).toBe(1);
    expect(first.deduplicated).toBe(false);
    expect(second.seq).toBe(first.seq);
    expect(second.deduplicated).toBe(true);
    expect(second.authoritative).toBe(false);
  });

  it("deduplicates MUTATION_PUSH over the WebSocket and broadcasts live events to peers", async () => {
    const stub = freshCoordinator();
    const peerA = await openSyncSocket(stub, "android-a", "secondary");
    const peerB = await openSyncSocket(stub, "android-b", "secondary");

    // peerB listens for the live broadcast.
    const livePromise = collectUntil(peerB, (frames) => frames.some((f) => f.type === "SYNC_EVENT_LIVE"));

    // peerA pushes a mutation.
    const ackPromise = collectUntil(peerA, (frames) => frames.some((f) => f.type === "MUTATION_ACK"));
    peerA.send(
      JSON.stringify({
        type: "MUTATION_PUSH",
        idempotency_key: "ws-dup-1",
        kind: "PAYMENT_INTENT",
        payload: { amount: 42 },
        origin_node: "android-a",
        base_seq: 0,
      })
    );

    const ackFrames = await ackPromise;
    const ack = ackFrames.find((f) => f.type === "MUTATION_ACK");
    expect(ack?.seq).toBe(1);
    expect(ack?.idempotency_key).toBe("ws-dup-1");
    expect(ack?.authoritative).toBe(false);

    const liveFrames = await livePromise;
    const live = liveFrames.find((f) => f.type === "SYNC_EVENT_LIVE");
    expect(live).toBeDefined();

    // Re-pushing the same key returns the same seq and is de-duplicated.
    const ack2Promise = collectUntil(peerA, (frames) => frames.some((f) => f.type === "MUTATION_ACK"));
    peerA.send(
      JSON.stringify({
        type: "MUTATION_PUSH",
        idempotency_key: "ws-dup-1",
        kind: "PAYMENT_INTENT",
        payload: { amount: 42 },
        origin_node: "android-a",
        base_seq: 0,
      })
    );
    const ack2 = (await ack2Promise).find((f) => f.type === "MUTATION_ACK");
    expect(ack2?.seq).toBe(1);
  });

  it("marks cloud-ledger origin mutations authoritative", async () => {
    const stub = freshCoordinator();
    const result = await postMutation(stub, { idempotency_key: "led-1", kind: "LEDGER_SETTLED", payload: {}, origin_node: "cloud-ledger" });
    expect(result.authoritative).toBe(true);
    expect(result.seq).toBe(1);
  });
});
