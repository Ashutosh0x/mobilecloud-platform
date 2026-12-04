/**
 * FurlPay MobileCloud — Fleet Ops console data layer.
 *
 * Node health is read from the edge health endpoint; the maintenance "Drain PC Node"
 * action calls the Windows PC agent directly (Report §5.2). Endpoints come from the
 * shared environment configuration (`src/config.ts`).
 */

import {
  EDGE_HEALTH_URL,
  PC_AGENT_ALLOWED_HOSTS,
  PC_AGENT_URL,
} from './config';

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
export const DEFAULT_PC_AGENT_URL = PC_AGENT_URL;
export const DEFAULT_EDGE_HEALTH_URL = EDGE_HEALTH_URL;

type FetchLike = typeof fetch;

/** Loopback hosts permitted over plaintext `http:` for local development only. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Validate a PC-agent base URL before it is used as a POST target (WEB-09). Only
 * `https:` targets are allowed in production; `http:` is tolerated exclusively for
 * loopback hosts (local dev). Any additional hosts must be explicitly allowlisted
 * via `VITE_PC_AGENT_ALLOWED_HOSTS`. Fails closed (throws) on an invalid target.
 */
export function assertAllowedPcAgentUrl(baseUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`invalid PC agent URL: ${baseUrl}`);
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname);
  const hostAllowed = isLoopback || PC_AGENT_ALLOWED_HOSTS.includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('PC agent URL must use https (http is allowed for loopback only)');
  }
  if (!hostAllowed) {
    throw new Error(`PC agent host not allowlisted: ${parsed.hostname}`);
  }
  return parsed;
}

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
  const target = assertAllowedPcAgentUrl(baseUrl);
  const response = await fetchImpl(`${target.origin}${target.pathname.replace(/\/$/, '')}/ops/drain`, {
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
  let origin: string;
  try {
    origin = assertAllowedPcAgentUrl(baseUrl).origin;
  } catch (error) {
    return { status: 'offline', detail: error instanceof Error ? error.message : String(error) };
  }
  try {
    const response = await fetchImpl(`${origin}/healthz`, {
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
