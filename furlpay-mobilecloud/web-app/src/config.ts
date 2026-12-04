/// <reference types="vite/client" />

/**
 * FurlPay MobileCloud — runtime endpoint configuration.
 *
 * Every edge / PC-agent endpoint resolves from a Vite environment variable
 * (`VITE_*`) at build time, falling back to the documented `.example`
 * placeholders so the app stays runnable locally without any configuration.
 * This replaces the previously hardcoded endpoints (audit "Placeholder endpoints").
 */

function readEnv(key: string): string | undefined {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const value = env?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** Edge origin shared by the REST + WebSocket endpoints (e.g. `edge.furlpay.example`). */
export const EDGE_ORIGIN = readEnv('VITE_EDGE_ORIGIN') ?? 'edge.furlpay.example';

export const MUTATIONS_URL =
  readEnv('VITE_MUTATIONS_URL') ?? `https://${EDGE_ORIGIN}/api/v1/mutations`;
export const SYNC_URL = readEnv('VITE_SYNC_URL') ?? `wss://${EDGE_ORIGIN}/api/v1/sync`;
export const BALANCES_URL =
  readEnv('VITE_BALANCES_URL') ?? `https://${EDGE_ORIGIN}/api/v1/balances`;
export const EDGE_HEALTH_URL =
  readEnv('VITE_EDGE_HEALTH_URL') ?? `https://${EDGE_ORIGIN}/api/v1/health`;

/** Windows Fleet-Ops PC agent base URL (loopback by default; keep it that way). */
export const PC_AGENT_URL = readEnv('VITE_PC_AGENT_URL') ?? 'http://127.0.0.1:8080';

/**
 * Optional bearer credential for the sync surface (audit WEB-01). Empty means the
 * deployment does not (yet) require client authentication — see `requireAuth`.
 */
export const SYNC_AUTH_TOKEN = readEnv('VITE_SYNC_AUTH_TOKEN') ?? '';

/** Extra hosts (comma-separated) the PC-agent drain URL is allowed to target (WEB-09). */
export const PC_AGENT_ALLOWED_HOSTS = (readEnv('VITE_PC_AGENT_ALLOWED_HOSTS') ?? '')
  .split(',')
  .map((host) => host.trim())
  .filter((host) => host.length > 0);
