export type BlockchainProbeStatus = "healthy" | "degraded" | "down";

/** One labelled on-chain value that a probe actually read. */
export type ChainReading = { label: string; value: string };

export type BlockchainProbe = {
  id: "stellar" | "xrpl";
  name: string;
  asset: string;
  network: "mainnet";
  method: string;
  endpoint: string;
  url: string;
  status: BlockchainProbeStatus;
  latencyMs: number | null;
  checkedAt: number;
  detail: string;
  readings: ChainReading[];
};

type ParsedResponse = { detail: string; readings: ChainReading[] };

type ProbeDefinition = {
  id: BlockchainProbe["id"];
  name: string;
  asset: string;
  network: "mainnet";
  method: string;
  endpoint: string;
  url: string;
  body: object;
  parse: (body: unknown) => ParsedResponse | null;
};

/**
 * The two networks this platform settles on, each probed with a single
 * read-only method against its primary mainnet endpoint:
 *
 *   - Stellar: the public Soroban JSON-RPC (`getLatestLedger`).
 *   - XRP Ledger: the Cloudflare-fronted Clio cluster (`server_info`).
 *
 * A probe reports the on-chain values it read, so the dashboard shows a real
 * ledger height and server state beside the round-trip latency. Nothing here
 * submits a transaction or measures consensus or settlement.
 */
const PROBES: ProbeDefinition[] = [
  {
    id: "stellar",
    name: "Stellar",
    asset: "XLM",
    network: "mainnet",
    method: "getLatestLedger",
    endpoint: "mainnet.sorobanrpc.com",
    url: "https://mainnet.sorobanrpc.com",
    body: { jsonrpc: "2.0", id: 1, method: "getLatestLedger" },
    parse: (body) => {
      if (!isRecord(body) || !isRecord(body.result)) return null;
      const { sequence, protocolVersion, id } = body.result;
      if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) return null;
      const readings: ChainReading[] = [{ label: "Ledger", value: `#${grouped(sequence)}` }];
      if (typeof protocolVersion === "number") readings.push({ label: "Protocol", value: `v${protocolVersion}` });
      if (typeof id === "string" && id.length > 12) readings.push({ label: "Ledger hash", value: `${id.slice(0, 12)}…` });
      return { detail: "getLatestLedger returned a live Soroban mainnet ledger.", readings };
    },
  },
  {
    id: "xrpl",
    name: "XRP Ledger",
    asset: "XRP",
    network: "mainnet",
    method: "server_info",
    endpoint: "xrplcluster.com",
    url: "https://xrplcluster.com/",
    body: { method: "server_info", params: [{}] },
    parse: (body) => {
      if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.info)) return null;
      const info = body.result.info;
      const ledger = isRecord(info.validated_ledger) ? info.validated_ledger.seq : undefined;
      if (typeof ledger !== "number" || !Number.isSafeInteger(ledger) || ledger <= 0) {
        if (typeof info.server_state !== "string") return null;
        return { detail: "server_info returned a live Clio node without a validated ledger.", readings: [{ label: "Server state", value: info.server_state }] };
      }
      const readings: ChainReading[] = [{ label: "Validated ledger", value: `#${grouped(ledger)}` }];
      if (typeof info.server_state === "string") readings.push({ label: "Server state", value: info.server_state });
      if (typeof info.build_version === "string") readings.push({ label: "Build", value: info.build_version });
      return { detail: "server_info returned a live Clio mainnet node.", readings };
    },
  },
];

const PROBE_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function grouped(value: number): string {
  return value.toLocaleString("en-US");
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
    const latencyMs = Math.round(performance.now() - startedAt);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        ...toPublicProbe(definition),
        status: response.status >= 500 ? "down" : "degraded",
        latencyMs,
        checkedAt,
        detail: response.ok ? "RPC returned an invalid JSON response" : `RPC returned HTTP ${response.status}`,
        readings: [],
      };
    }

    if (!response.ok) {
      return {
        ...toPublicProbe(definition),
        status: response.status >= 500 ? "down" : "degraded",
        latencyMs,
        checkedAt,
        detail: `RPC returned HTTP ${response.status}`,
        readings: [],
      };
    }

    const parsed = definition.parse(body);
    if (!parsed) {
      return {
        ...toPublicProbe(definition),
        status: "degraded",
        latencyMs,
        checkedAt,
        detail: "RPC response did not pass health validation",
        readings: [],
      };
    }
    return {
      ...toPublicProbe(definition),
      status: "healthy",
      latencyMs,
      checkedAt,
      detail: parsed.detail,
      readings: parsed.readings,
    };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      ...toPublicProbe(definition),
      status: "down",
      latencyMs: null,
      checkedAt,
      detail: timedOut ? `No RPC response within ${PROBE_TIMEOUT_MS} ms` : "RPC endpoint is unreachable",
      readings: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

function toPublicProbe(definition: ProbeDefinition): Pick<BlockchainProbe, "id" | "name" | "asset" | "network" | "method" | "endpoint" | "url"> {
  return {
    id: definition.id,
    name: definition.name,
    asset: definition.asset,
    network: definition.network,
    method: definition.method,
    endpoint: definition.endpoint,
    url: definition.url,
  };
}

/**
 * Measures a validated, read-only mainnet RPC round trip from this
 * control-plane host and returns the on-chain values each method reported.
 */
export async function collectBlockchainHealth(
  fetcher: typeof fetch = fetch,
  checkedAt = Date.now(),
): Promise<{ checkedAt: number; origin: "control_plane"; probes: BlockchainProbe[] }> {
  const probes = await Promise.all(PROBES.map((definition) => probe(definition, fetcher, checkedAt)));
  return { checkedAt, origin: "control_plane", probes };
}
