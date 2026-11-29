export type BlockchainProbeStatus = "healthy" | "degraded" | "down";

/** One labelled on-chain value that a probe actually read. */
export type ChainReading = { label: string; value: string };

/**
 * The account/execution model a chain belongs to. The dashboard groups and
 * labels chains by family rather than pretending every network is EVM:
 * Solana keeps its slot/epoch model, Bitcoin keeps its UTXO tip model, and
 * TRON keeps its own block/account model.
 */
export type ChainFamily = "stellar" | "xrpl" | "evm" | "solana" | "tron" | "bitcoin";

export type BlockchainProbe = {
  id: string;
  name: string;
  asset: string;
  network: string;
  family: ChainFamily;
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

type ProbeRequest = { method: "GET" | "POST"; body?: object };

type ProbePayload = { json: unknown; text: string };

/**
 * A read-only probe definition. Every adapter names the single method it
 * calls, the public endpoint it calls it on, and how it turns the response
 * into the on-chain values it actually read. Nothing here signs, submits, or
 * holds a key.
 */
type ProbeDefinition = {
  id: string;
  name: string;
  asset: string;
  network: string;
  family: ChainFamily;
  method: string;
  endpoint: string;
  url: string;
  request: ProbeRequest;
  parse: (payload: ProbePayload) => ParsedResponse | null;
};

const PROBE_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function grouped(value: number): string {
  return value.toLocaleString("en-US");
}

/** Parses a JSON-RPC hex quantity (e.g. `0x1500000`) into a safe integer. */
function hexToNumber(value: unknown): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 16);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * The EVM tiles. Each is an independent JSON-RPC endpoint reached with the
 * standard `eth_blockNumber` method. These are Ethereum-compatible chains, so
 * they share one adapter; nothing here implies the chains are interchangeable
 * for settlement or execution.
 */
const EVM_CHAINS: { id: string; name: string; asset: string; endpoint: string; url: string }[] = [
  { id: "ethereum", name: "Ethereum", asset: "ETH", endpoint: "ethereum-rpc.publicnode.com", url: "https://ethereum-rpc.publicnode.com" },
  { id: "base", name: "Base", asset: "ETH", endpoint: "base-rpc.publicnode.com", url: "https://base-rpc.publicnode.com" },
  { id: "arbitrum", name: "Arbitrum One", asset: "ETH", endpoint: "arbitrum-one-rpc.publicnode.com", url: "https://arbitrum-one-rpc.publicnode.com" },
  { id: "optimism", name: "OP Mainnet", asset: "ETH", endpoint: "optimism-rpc.publicnode.com", url: "https://optimism-rpc.publicnode.com" },
  { id: "polygon", name: "Polygon", asset: "POL", endpoint: "polygon-bor-rpc.publicnode.com", url: "https://polygon-bor-rpc.publicnode.com" },
  { id: "bnb", name: "BNB Smart Chain", asset: "BNB", endpoint: "bsc-rpc.publicnode.com", url: "https://bsc-rpc.publicnode.com" },
  { id: "avalanche", name: "Avalanche C-Chain", asset: "AVAX", endpoint: "avalanche-c-chain-rpc.publicnode.com", url: "https://avalanche-c-chain-rpc.publicnode.com" },
];

/** The `eth_blockNumber` adapter, parameterised by the chain name it reports. */
function evmParse(name: string) {
  return ({ json }: ProbePayload): ParsedResponse | null => {
    if (!isRecord(json) || json.error !== undefined) return null;
    const height = hexToNumber(json.result);
    if (height === null || height <= 0) return null;
    return {
      detail: `eth_blockNumber returned a live ${name} block height.`,
      readings: [{ label: "Block height", value: `#${grouped(height)}` }],
    };
  };
}

/**
 * Every chain this platform can read right now, one read-only method each:
 *
 *   - Stellar: the public Soroban JSON-RPC (`getLatestLedger`).
 *   - XRP Ledger: the Cloudflare-fronted Clio cluster (`server_info`).
 *   - EVM chains: `eth_blockNumber` on each chain's public RPC.
 *   - Solana: `getEpochInfo` on the public mainnet-beta RPC (slot/epoch model).
 *   - TRON: `getnowblock` on TronGrid's public HTTP API (no API key is sent).
 *   - Bitcoin: the Blockstream Esplora tip height (a plain-text GET).
 *
 * A probe reports the on-chain values it read, so the dashboard shows a real
 * block or ledger height beside the round-trip latency. Nothing here submits a
 * transaction or measures consensus, inclusion, or settlement.
 */
const PROBES: ProbeDefinition[] = [
  {
    id: "stellar",
    name: "Stellar",
    asset: "XLM",
    network: "mainnet",
    family: "stellar",
    method: "getLatestLedger",
    endpoint: "mainnet.sorobanrpc.com",
    url: "https://mainnet.sorobanrpc.com",
    request: { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "getLatestLedger" } },
    parse: ({ json }) => {
      if (!isRecord(json) || !isRecord(json.result)) return null;
      const { sequence, protocolVersion, id } = json.result;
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
    family: "xrpl",
    method: "server_info",
    endpoint: "xrplcluster.com",
    url: "https://xrplcluster.com/",
    request: { method: "POST", body: { method: "server_info", params: [{}] } },
    parse: ({ json }) => {
      if (!isRecord(json) || !isRecord(json.result) || !isRecord(json.result.info)) return null;
      const info = json.result.info;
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
  ...EVM_CHAINS.map((chain) => ({
    id: chain.id,
    name: chain.name,
    asset: chain.asset,
    network: "mainnet",
    family: "evm" as const,
    method: "eth_blockNumber",
    endpoint: chain.endpoint,
    url: chain.url,
    request: { method: "POST" as const, body: { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] } },
    parse: evmParse(chain.name),
  })),
  {
    id: "solana",
    name: "Solana",
    asset: "SOL",
    network: "mainnet-beta",
    family: "solana",
    method: "getEpochInfo",
    endpoint: "api.mainnet-beta.solana.com",
    url: "https://api.mainnet-beta.solana.com",
    request: { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "getEpochInfo" } },
    parse: ({ json }) => {
      if (!isRecord(json) || json.error !== undefined || !isRecord(json.result)) return null;
      const { absoluteSlot, blockHeight, epoch } = json.result;
      if (typeof absoluteSlot !== "number" || !Number.isSafeInteger(absoluteSlot) || absoluteSlot <= 0) return null;
      const readings: ChainReading[] = [{ label: "Slot", value: `#${grouped(absoluteSlot)}` }];
      if (typeof blockHeight === "number" && Number.isSafeInteger(blockHeight) && blockHeight > 0) {
        readings.push({ label: "Block height", value: `#${grouped(blockHeight)}` });
      }
      if (typeof epoch === "number" && Number.isSafeInteger(epoch)) readings.push({ label: "Epoch", value: String(epoch) });
      return { detail: "getEpochInfo returned a live Solana mainnet-beta slot.", readings };
    },
  },
  {
    id: "tron",
    name: "TRON",
    asset: "TRX",
    network: "mainnet",
    family: "tron",
    method: "getnowblock",
    endpoint: "api.trongrid.io",
    url: "https://api.trongrid.io/wallet/getnowblock",
    // The public TronGrid HTTP API answers `getnowblock` without a key. No
    // TronGrid API key is embedded here; a keyed or self-hosted endpoint would
    // be a configuration change, not a hard-coded secret.
    request: { method: "POST", body: {} },
    parse: ({ json }) => {
      if (!isRecord(json) || !isRecord(json.block_header) || !isRecord(json.block_header.raw_data)) return null;
      const raw = json.block_header.raw_data;
      const number = raw.number;
      if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
      const readings: ChainReading[] = [{ label: "Block height", value: `#${grouped(number)}` }];
      if (typeof raw.timestamp === "number" && raw.timestamp > 0) {
        readings.push({ label: "Block timestamp", value: new Date(raw.timestamp).toISOString() });
      }
      return { detail: "getnowblock returned a live TRON mainnet block.", readings };
    },
  },
  {
    id: "bitcoin",
    name: "Bitcoin",
    asset: "BTC",
    network: "mainnet",
    family: "bitcoin",
    method: "blocks/tip/height",
    endpoint: "blockstream.info",
    url: "https://blockstream.info/api/blocks/tip/height",
    // Bitcoin has no account/EVM model; the Esplora tip height is a plain-text
    // GET, so this adapter parses text rather than a JSON-RPC envelope.
    request: { method: "GET" },
    parse: ({ text }) => {
      const trimmed = text.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      const height = Number.parseInt(trimmed, 10);
      if (!Number.isSafeInteger(height) || height <= 0) return null;
      return { detail: "blocks/tip/height returned a live Bitcoin mainnet tip.", readings: [{ label: "Block height", value: `#${grouped(height)}` }] };
    },
  },
];

async function probe(
  definition: ProbeDefinition,
  fetcher: typeof fetch,
  checkedAt: number,
): Promise<BlockchainProbe> {
  const startedAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { accept: "application/json, text/plain" };
    const init: RequestInit = { method: definition.request.method, headers, signal: controller.signal, redirect: "error" };
    if (definition.request.body) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(definition.request.body);
    }
    const response = await fetcher(definition.url, init);
    const latencyMs = Math.round(performance.now() - startedAt);
    const text = await response.text();

    if (!response.ok) {
      return {
        ...toPublicProbe(definition),
        status: response.status >= 500 ? "down" : "degraded",
        latencyMs,
        checkedAt,
        detail: `Endpoint returned HTTP ${response.status}`,
        readings: [],
      };
    }

    let json: unknown = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    const parsed = definition.parse({ json, text });
    if (!parsed) {
      return {
        ...toPublicProbe(definition),
        status: "degraded",
        latencyMs,
        checkedAt,
        detail: "Endpoint response did not pass health validation",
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
      detail: timedOut ? `No response within ${PROBE_TIMEOUT_MS} ms` : "Endpoint is unreachable",
      readings: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

function toPublicProbe(
  definition: ProbeDefinition,
): Pick<BlockchainProbe, "id" | "name" | "asset" | "network" | "family" | "method" | "endpoint" | "url"> {
  return {
    id: definition.id,
    name: definition.name,
    asset: definition.asset,
    network: definition.network,
    family: definition.family,
    method: definition.method,
    endpoint: definition.endpoint,
    url: definition.url,
  };
}

/**
 * Measures a validated, read-only round trip to every registered chain from
 * this control-plane host and returns the on-chain values each method reported.
 * These are monitoring reads only — no chain is reported as supporting
 * transaction execution.
 */
export async function collectBlockchainHealth(
  fetcher: typeof fetch = fetch,
  checkedAt = Date.now(),
): Promise<{ checkedAt: number; origin: "control_plane"; probes: BlockchainProbe[] }> {
  const probes = await Promise.all(PROBES.map((definition) => probe(definition, fetcher, checkedAt)));
  return { checkedAt, origin: "control_plane", probes };
}
