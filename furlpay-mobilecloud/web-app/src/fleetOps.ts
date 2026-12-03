/**
 * FurlPay MobileCloud — Fleet Ops console data layer.
 *
 * Node health is read from the edge health endpoint; the maintenance "Drain PC Node"
 * action calls the Windows PC agent directly (Report §5.2).
 */

export type NodeStatus = 'online' | 'offline' | 'draining' | 'catching_up' | 'unknown';

export interface NodeHealth {
  status: NodeStatus;
  localSeq?: number;
  detail?: string;
}

export interface FleetHealth {
  pc: NodeHealth;
  android: NodeHealth;
  headSeq?: number;
  fetchedAt: number;
}

export interface DrainResult {
  ok: boolean;
  status: number;
  body: unknown;
}

/** Configurable PC agent base URL (Windows Fleet Ops, Report §5.2). */
export const DEFAULT_PC_AGENT_URL = 'http://127.0.0.1:8080';
export const DEFAULT_EDGE_HEALTH_URL = 'https://edge.furlpay.example/api/v1/health';

type FetchLike = typeof fetch;

function toStatus(value: unknown): NodeStatus {
  return value === 'online' ||
    value === 'offline' ||
    value === 'draining' ||
    value === 'catching_up'
    ? value
    : 'unknown';
}

/** Ask the Windows PC agent to enter maintenance `drain` mode (graceful failover). */
export async function drainPcNode(
  baseUrl: string = DEFAULT_PC_AGENT_URL,
  fetchImpl: FetchLike = fetch,
): Promise<DrainResult> {
  const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/ops/drain`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'planned-maintenance' }),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { ok: response.ok, status: response.status, body };
}

/** Read the PC node's own `/healthz` (503 while catching up / draining). */
export async function fetchPcHealth(
  baseUrl: string = DEFAULT_PC_AGENT_URL,
  fetchImpl: FetchLike = fetch,
): Promise<NodeHealth> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/healthz`, {
      headers: { accept: 'application/json' },
    });
    let body: { status?: unknown; localSeq?: number } = {};
    try {
      body = (await response.json()) as { status?: unknown; localSeq?: number };
    } catch {
      /* ignore */
    }
    return {
      status: toStatus(body.status),
      localSeq: typeof body.localSeq === 'number' ? body.localSeq : undefined,
    };
  } catch (error) {
    return { status: 'offline', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Read aggregate PC + Android node health from the edge health endpoint. */
export async function fetchFleetHealth(
  edgeUrl: string = DEFAULT_EDGE_HEALTH_URL,
  fetchImpl: FetchLike = fetch,
): Promise<FleetHealth> {
  const response = await fetchImpl(edgeUrl, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`health ${response.status}`);
  const body = (await response.json()) as {
    pc?: unknown;
    android?: unknown;
    headSeq?: number;
  };
  return {
    pc: { status: toStatus(body.pc) },
    android: { status: toStatus(body.android) },
    headSeq: typeof body.headSeq === 'number' ? body.headSeq : undefined,
    fetchedAt: Date.now(),
  };
}
