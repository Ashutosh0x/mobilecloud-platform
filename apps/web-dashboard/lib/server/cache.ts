// Dependency-free cache tier for MobileCloud.
//
// Two modes, chosen automatically at connect time:
//   * "redis"  — a Valkey/Redis server reached with a minimal RESP2 client built
//                on node:net (no third-party dependency).
//   * "memory" — a process-local TTL map used as a graceful fallback when no
//                server is reachable, so the platform keeps working locally.
//
// All keys are namespaced (`mc:*` by default) so one server can back multiple
// consumers without collisions. Values are opaque strings; callers serialize.
import { createConnection, type Socket } from "node:net";

export type CacheMode = "redis" | "memory";

export interface CacheOptions {
  /** host:port of the Valkey/Redis server. */
  url?: string;
  /** Key namespace prefix. Defaults to "mc". */
  namespace?: string;
  /** Default TTL in seconds for `set` when none is given. 0 = no expiry. */
  ttlSeconds?: number;
  /** How long to wait for the initial handshake before falling back. */
  connectTimeoutMs?: number;
}

export interface CacheHealth {
  ok: boolean;
  mode: CacheMode;
  latencyMs: number;
  detail: string;
}

const DEFAULTS = {
  url: "127.0.0.1:6379",
  namespace: "mc",
  ttlSeconds: 60,
  connectTimeoutMs: 750,
};

interface MemoryEntry {
  value: string;
  expiresAt: number | null;
}

/** Minimal RESP2 client. Supports the command shapes the cache needs. */
class RespClient {
  private socket: Socket | null = null;
  private buffer = "";
  private pending: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
  private closed = false;

  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {}

  connect(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("cache connect timeout"));
      }, timeoutMs);
      this.socket = socket;
      socket.setNoDelay(true);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        if (this.pending.length) this.rejectAll(error);
        else reject(error);
      });
      socket.once("close", () => {
        this.closed = true;
        this.rejectAll(new Error("cache connection closed"));
      });
      socket.on("data", (chunk) => this.onData(chunk.toString("utf8")));
    });
  }

  private rejectAll(error: Error) {
    const pending = this.pending;
    this.pending = [];
    for (const p of pending) p.reject(error);
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    for (;;) {
      const parsed = parseReply(this.buffer);
      if (!parsed) return;
      this.buffer = parsed.rest;
      const waiter = this.pending.shift();
      if (!waiter) return;
      if (parsed.error) waiter.reject(parsed.error);
      else waiter.resolve(parsed.value);
    }
  }

  command(...args: Array<string | number>): Promise<unknown> {
    if (!this.socket || this.closed) return Promise.reject(new Error("cache not connected"));
    let out = `*${args.length}\r\n`;
    for (const arg of args) {
      const value = String(arg);
      out += `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket!.write(out);
    });
  }

  close() {
    this.closed = true;
    this.socket?.destroy();
    this.socket = null;
    this.rejectAll(new Error("cache closed"));
  }
}

/** Parse one RESP2 reply from the front of [buffer]; null when incomplete. */
function parseReply(buffer: string): { value: unknown; rest: string; error?: Error } | null {
  if (buffer.length === 0) return null;
  const type = buffer[0];
  const lineEnd = buffer.indexOf("\r\n");
  if (lineEnd < 0) return null;
  const line = buffer.slice(1, lineEnd);
  const rest = buffer.slice(lineEnd + 2);
  switch (type) {
    case "+":
      return { value: line, rest };
    case "-":
      return { value: null, rest, error: new Error(line) };
    case ":":
      return { value: Number(line), rest };
    case "$": {
      const length = Number(line);
      if (length < 0) return { value: null, rest };
      if (rest.length < length + 2) return null;
      return { value: rest.slice(0, length), rest: rest.slice(length + 2) };
    }
    case "*": {
      const count = Number(line);
      if (count < 0) return { value: null, rest };
      // Nested arrays: parse element by element.
      const values: unknown[] = [];
      let cursor = rest;
      for (let i = 0; i < count; i++) {
        const next = parseReply(cursor);
        if (!next) return null;
        if (next.error) return { value: null, rest: next.rest, error: next.error };
        values.push(next.value);
        cursor = next.rest;
      }
      return { value: values, rest: cursor };
    }
    default:
      return { value: null, rest, error: new Error(`unknown RESP type ${type}`) };
  }
}

export class Cache {
  private mode: CacheMode = "memory";
  private client: RespClient | null = null;
  private memory = new Map<string, MemoryEntry>();
  private readonly options: Required<CacheOptions>;

  private constructor(options: Required<CacheOptions>) {
    this.options = options;
  }

  /** Connect, falling back to memory mode when the server is unreachable. */
  static async connect(options: CacheOptions = {}): Promise<Cache> {
    const merged: Required<CacheOptions> = { ...DEFAULTS, ...options };
    const cache = new Cache(merged);
    const [host, port] = splitUrl(merged.url);
    const client = new RespClient(host, port);
    try {
      await client.connect(merged.connectTimeoutMs);
      const pong = await client.command("PING");
      if (pong === "PONG" || pong === "pong") {
        cache.client = client;
        cache.mode = "redis";
        return cache;
      }
      client.close();
    } catch {
      client.close();
    }
    cache.mode = "memory";
    return cache;
  }

  get currentMode(): CacheMode {
    return this.mode;
  }

  private key(key: string): string {
    return `${this.options.namespace}:${key}`;
  }

  async get(key: string): Promise<string | null> {
    if (this.mode === "redis" && this.client) {
      const value = (await this.client.command("GET", this.key(key))) as string | null;
      return value ?? null;
    }
    const entry = this.memory.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.memory.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const ttl = ttlSeconds ?? this.options.ttlSeconds;
    if (this.mode === "redis" && this.client) {
      if (ttl > 0) await this.client.command("SET", this.key(key), value, "EX", ttl);
      else await this.client.command("SET", this.key(key), value);
      return;
    }
    this.memory.set(key, { value, expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : null });
  }

  async del(...keys: string[]): Promise<void> {
    if (this.mode === "redis" && this.client && keys.length) {
      await this.client.command("DEL", ...keys.map((k) => this.key(k)));
      return;
    }
    for (const key of keys) this.memory.delete(key);
  }

  async incr(key: string): Promise<number> {
    if (this.mode === "redis" && this.client) {
      return Number(await this.client.command("INCR", this.key(key)));
    }
    const entry = this.memory.get(key);
    const next = (entry && (!entry.expiresAt || entry.expiresAt > Date.now()) ? Number(entry.value) : 0) + 1;
    this.memory.set(key, { value: String(next), expiresAt: entry?.expiresAt ?? null });
    return next;
  }

  health(): Promise<CacheHealth> {
    const start = Date.now();
    if (this.mode === "redis" && this.client) {
      return this.client
        .command("PING")
        .then((): CacheHealth => ({ ok: true, mode: "redis", latencyMs: Date.now() - start, detail: "PONG" }))
        .catch((error: Error): CacheHealth => ({ ok: false, mode: "redis", latencyMs: Date.now() - start, detail: error.message }));
    }
    return Promise.resolve({ ok: true, mode: "memory", latencyMs: Date.now() - start, detail: "in-process fallback" });
  }

  close(): Promise<void> {
    this.client?.close();
    this.client = null;
    this.memory.clear();
    return Promise.resolve();
  }
}

function splitUrl(url: string): [string, number] {
  const clean = url.replace(/^rediss?:\/\//, "").replace(/^valkeys?:\/\//, "");
  const [host, port] = clean.split(":");
  return [host || "127.0.0.1", Number(port) || 6379];
}

let singleton: Promise<Cache> | null = null;

/** Process-wide cache singleton, configured from the environment. */
export function cache(): Promise<Cache> {
  if (!singleton) {
    singleton = Cache.connect({
      url: process.env.MOBILECLOUD_CACHE_URL ?? process.env.VALKEY_URL ?? process.env.REDIS_URL,
      namespace: process.env.MOBILECLOUD_CACHE_NAMESPACE,
      ttlSeconds: process.env.MOBILECLOUD_CACHE_TTL ? Number(process.env.MOBILECLOUD_CACHE_TTL) : undefined,
    });
  }
  return singleton;
}

export function resetCache() {
  singleton = null;
}

/**
 * Guarded cache read: returns null when the cache is unavailable so callers can
 * fall through to the database. Cache failures never break a request.
 */
export async function cacheGetJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await (await cache()).get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Guarded cache write: failures are swallowed (best-effort caching). */
export async function cacheSetJson(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
  try {
    await (await cache()).set(key, JSON.stringify(value), ttlSeconds);
  } catch {
    /* best-effort */
  }
}
