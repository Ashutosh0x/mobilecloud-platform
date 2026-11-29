export type BlockchainProbeStatus = "healthy" | "degraded" | "down";

export type BlockchainProbe = {
  id: "stellar" | "xrpl" | "solana" | "tron";
  name: string;
  network: "mainnet";
  method: string;
  endpoint: string;
  status: BlockchainProbeStatus;
  latencyMs: number | null;
  checkedAt: number;
  detail: string;
};

type ProbeDefinition = Omit<BlockchainProbe, "status" | "latencyMs" | "checkedAt" | "detail"> & {
  url: string;
  body: object;
  isValid: (body: unknown) => boolean;
};

const PROBES: ProbeDefinition[] = [
  {
    id: "stellar",
    name: "Stellar (XLM)",
    network: "mainnet",
    method: "getHealth",
    endpoint: "mainnet.sorobanrpc.com",
    url: "https://mainnet.sorobanrpc.com",
    body: { jsonrpc: "2.0", id: 1, method: "getHealth" },
    isValid: (body) => {
      if (!isRecord(body) || !isRecord(body.result)) return false;
      return body.result.status === "healthy";
    },
  },
  {
    id: "xrpl",
    name: "XRP Ledger",
    network: "mainnet",
    method: "server_info",
    endpoint: "s1.ripple.com",
    url: "https://s1.ripple.com:51234/",
    body: { method: "server_info", params: [{}] },
    isValid: (body) => {
      if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.info)) return false;
      const info = body.result.info;
      return typeof info.server_state === "string" || isRecord(info.validated_ledger);
    },
  },
  {
    id: "solana",
    name: "Solana",
    network: "mainnet",
    method: "getHealth",
    endpoint: "api.mainnet-beta.solana.com",
    url: "https://api.mainnet-beta.solana.com",
    body: { jsonrpc: "2.0", id: 1, method: "getHealth" },
    isValid: (body) => isRecord(body) && body.result === "ok" && body.error == null,
  },
  {
    id: "tron",
    name: "TRON (TRX)",
    network: "mainnet",
    method: "getnowblock",
    endpoint: "api.trongrid.io",
    url: "https://api.trongrid.io/wallet/getnowblock",
    body: {},
    isValid: (body) => {
      if (!isRecord(body) || !isRecord(body.block_header) || !isRecord(body.block_header.raw_data)) return false;
      const height = body.block_header.raw_data.number;
      return typeof height === "number" && Number.isSafeInteger(height) && height > 0;
    },
  },
];

const PROBE_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function probe(
  definition: ProbeDefinition,
  fetcher: typeof fetch,
  checkedAt: number,
): Promise<BlockchainProbe> {
  const startedAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetcher(definition.url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(definition.body),
      signal: controller.signal,
      redirect: "error",
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      const latencyMs = Math.round(performance.now() - startedAt);
      return {
        ...toPublicProbe(definition),
        status: response.status >= 500 ? "down" : "degraded",
        latencyMs,
        checkedAt,
        detail: response.ok ? "RPC returned an invalid JSON response" : `RPC returned HTTP ${response.status}`,
      };
    }

    const latencyMs = Math.round(performance.now() - startedAt);
    if (!response.ok) {
      return {
        ...toPublicProbe(definition),
        status: response.status >= 500 ? "down" : "degraded",
        latencyMs,
        checkedAt,
        detail: `RPC returned HTTP ${response.status}`,
      };
    }

    const healthy = definition.isValid(body);
    return {
      ...toPublicProbe(definition),
      status: healthy ? "healthy" : "degraded",
      latencyMs,
      checkedAt,
      detail: healthy ? "Read-only RPC health method succeeded" : "RPC response did not pass health validation",
    };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      ...toPublicProbe(definition),
      status: "down",
      latencyMs: null,
      checkedAt,
      detail: timedOut ? `No RPC response within ${PROBE_TIMEOUT_MS} ms` : "RPC endpoint is unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

function toPublicProbe(definition: ProbeDefinition): Pick<BlockchainProbe, "id" | "name" | "network" | "method" | "endpoint"> {
  return {
    id: definition.id,
    name: definition.name,
    network: definition.network,
    method: definition.method,
    endpoint: definition.endpoint,
  };
}

/** Measures a validated, read-only mainnet RPC round trip from this control-plane host. */
export async function collectBlockchainHealth(
  fetcher: typeof fetch = fetch,
  checkedAt = Date.now(),
): Promise<{ checkedAt: number; origin: "control_plane"; probes: BlockchainProbe[] }> {
  const probes = await Promise.all(PROBES.map((definition) => probe(definition, fetcher, checkedAt)));
  return { checkedAt, origin: "control_plane", probes };
}
