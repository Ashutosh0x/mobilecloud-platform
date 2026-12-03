import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

/**
 * FurlPay MobileCloud — offline-first sync client.
 *
 * Implements the shared interface contract:
 *  - REST:    POST https://edge.furlpay.example/api/v1/mutations
 *             body {idempotency_key, kind, payload, origin_node, base_seq}
 *             ->   {seq, authoritative}
 *  - WS:      wss://edge.furlpay.example/api/v1/sync  (see FurlPaySyncSocket)
 *
 * Design references (MDN, 2026):
 *  - IndexedDB via `idb`:      https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API
 *  - Web Locks API:            https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API
 *  - BroadcastChannel API:     https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API
 *  - Background Synchronization: https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API
 */

/* --------------------------------------------------------------------------------------------
 * Domain types
 * ------------------------------------------------------------------------------------------ */

/** The four system-wide operating modes (Report §2.1 / §5.1). */
export type PlaneState =
  | 'PC_PRIMARY_SYNCED'
  | 'PC_ACTIVE_MOBILE_OFFLINE'
  | 'MOBILE_FAILOVER_ACTIVE'
  | 'LOCAL_FIRST_QUEUE';

/** Local outbox lifecycle for an idempotent mutation. */
export type OutboxState = 'LOCAL_QUEUED' | 'SYNCING' | 'CLOUD_CONFIRMED' | 'CONFLICT';

export interface OutboxMutation {
  idempotency_key: string;
  kind: string;
  payload: unknown;
  base_seq: number;
  state: OutboxState;
  retry_count: number;
  created_at: number;
}

/** Wire shape accepted by the Sync Coordinator REST endpoint. */
export interface MutationEnvelope {
  idempotency_key: string;
  kind: string;
  payload: unknown;
  origin_node: string;
  base_seq: number;
}

/** Wire shape returned by the Sync Coordinator REST endpoint. */
export interface MutationResult {
  seq: number;
  authoritative: boolean;
}

/** A single durable delta-log event as returned by the DO. */
export interface SyncEvent {
  seq: number;
  event_id: string;
  kind: string;
  payload: unknown;
  origin_node: string;
  authoritative: boolean;
  created_at: number;
}

/** WebSocket envelopes (client <-> Durable Object). */
export type SyncEnvelope =
  | { type: 'SYNC_HELLO'; node_id: string; role: string; last_seq: number }
  | { type: 'MUTATION_PUSH'; idempotency_key: string; kind: string; payload: unknown; origin_node: string; base_seq: number }
  | { type: 'SYNC_DELTAS'; events: SyncEvent[]; head_seq: number }
  | { type: 'SYNC_CAUGHT_UP'; head_seq: number }
  | { type: 'MUTATION_ACK'; idempotency_key: string; seq: number; authoritative: boolean }
  | { type: 'SYNC_EVENT_LIVE'; event: SyncEvent };

export interface SyncSnapshot {
  pendingCount: number;
  conflictCount: number;
  lastSeq: number;
  lastSyncedAt: number | null;
  outbox: OutboxMutation[];
}

/** Cross-context notification payload (local listeners + BroadcastChannel). */
export type SyncMessage =
  | { type: 'OUTBOX_CHANGED' }
  | { type: 'SYNC_COMPLETED'; confirmed: number };

export interface FlushResult {
  attempted: number;
  confirmed: number;
}

/** Input to the plane-state derivation (Report §2.1). */
export interface DeriveStateInput {
  online: boolean;
  pcHealthy: boolean;
  mobileHealthy?: boolean;
  pendingCount?: number;
}

/* --------------------------------------------------------------------------------------------
 * Configuration
 * ------------------------------------------------------------------------------------------ */

export interface SyncClientConfig {
  dbName: string;
  mutationsUrl: string;
  syncUrl: string;
  balancesUrl: string;
  originNode: string;
  role: string;
  lockName: string;
  channelName: string;
  syncTag: string;
  fetchImpl: typeof fetch;
}

const DEFAULT_CONFIG: SyncClientConfig = {
  dbName: 'furlpay_pwa_db',
  mutationsUrl: 'https://edge.furlpay.example/api/v1/mutations',
  syncUrl: 'wss://edge.furlpay.example/api/v1/sync',
  balancesUrl: 'https://edge.furlpay.example/api/v1/balances',
  originNode: 'web-pwa',
  role: 'web-client',
  lockName: 'furlpay-outbox-flush',
  channelName: 'furlpay-sync',
  syncTag: 'furlpay-outbox',
  fetchImpl: (...args: Parameters<typeof fetch>) => fetch(...args),
};

let config: SyncClientConfig = { ...DEFAULT_CONFIG };

/** Override configuration (used by tests and per-environment bootstrap). */
export function configureSyncClient(partial: Partial<SyncClientConfig>): void {
  config = { ...config, ...partial };
  dbPromise = null;
  channel = null;
}

export function getSyncConfig(): Readonly<SyncClientConfig> {
  return config;
}

/* --------------------------------------------------------------------------------------------
 * IndexedDB
 * ------------------------------------------------------------------------------------------ */

interface FurlPayDB extends DBSchema {
  outbox: { key: string; value: OutboxMutation };
  meta: { key: string; value: unknown };
}

const LAST_SEQ_KEY = 'last_seq';
const LAST_SYNCED_AT_KEY = 'last_synced_at';
const BALANCES_KEY = 'cached_balances';

let dbPromise: Promise<IDBPDatabase<FurlPayDB>> | null = null;

function getDb(): Promise<IDBPDatabase<FurlPayDB>> {
  if (!dbPromise) {
    dbPromise = openDB<FurlPayDB>(config.dbName, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', { keyPath: 'idempotency_key' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta');
        }
      },
    });
  }
  return dbPromise;
}

export async function getLastSeq(): Promise<number> {
  const db = await getDb();
  const value = await db.get('meta', LAST_SEQ_KEY);
  return typeof value === 'number' ? value : 0;
}

export async function setLastSeq(seq: number): Promise<void> {
  const db = await getDb();
  await db.put('meta', seq, LAST_SEQ_KEY);
  await db.put('meta', Date.now(), LAST_SYNCED_AT_KEY);
}

export async function getLastSyncedAt(): Promise<number | null> {
  const db = await getDb();
  const value = await db.get('meta', LAST_SYNCED_AT_KEY);
  return typeof value === 'number' ? value : null;
}

/* --------------------------------------------------------------------------------------------
 * Cached balances (authoritative, cached for offline read)
 * ------------------------------------------------------------------------------------------ */

export interface CachedBalances {
  currency: string;
  available_cents: number;
  pending_cents: number;
  authoritative_seq: number;
  updated_at: number;
}

export async function getCachedBalances(): Promise<CachedBalances | null> {
  const db = await getDb();
  const value = await db.get('meta', BALANCES_KEY);
  return (value as CachedBalances | undefined) ?? null;
}

export async function cacheBalances(balances: CachedBalances): Promise<void> {
  const db = await getDb();
  await db.put('meta', balances, BALANCES_KEY);
}

export async function fetchBalances(url: string = config.balancesUrl): Promise<CachedBalances> {
  const res = await config.fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new HttpStatusError(res.status);
  const body = (await res.json()) as CachedBalances;
  await cacheBalances(body);
  return body;
}

/* --------------------------------------------------------------------------------------------
 * Cross-tab notifications (local listeners + BroadcastChannel)
 * ------------------------------------------------------------------------------------------ */

const localListeners = new Set<(message: SyncMessage) => void>();
let channel: BroadcastChannel | null = null;

function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!channel) {
    channel = new BroadcastChannel(config.channelName);
  }
  return channel;
}

function notify(message: SyncMessage): void {
  for (const listener of localListeners) {
    try {
      listener(message);
    } catch {
      /* listener errors must never break the outbox */
    }
  }
  const ch = getChannel();
  if (ch) {
    try {
      ch.postMessage(message);
    } catch {
      /* serialization failures are non-fatal */
    }
  }
}

/** Subscribe to outbox / sync notifications from this tab and any other open tab. */
export function subscribe(listener: (message: SyncMessage) => void): () => void {
  ensureConnectivityTriggers();
  localListeners.add(listener);
  const ch = getChannel();
  const onMessage = (event: MessageEvent): void => listener(event.data as SyncMessage);
  ch?.addEventListener('message', onMessage);
  return () => {
    localListeners.delete(listener);
    ch?.removeEventListener('message', onMessage);
  };
}

/* --------------------------------------------------------------------------------------------
 * Web Locks coordination
 * ------------------------------------------------------------------------------------------ */

/**
 * Runs `fn` while holding the shared `furlpay-outbox-flush` lock so that multiple
 * tabs (or the Service Worker) never upload the same queued payment twice.
 * Falls back to direct execution where Web Locks is unavailable.
 */
async function withOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks: LockManager | undefined =
    typeof navigator !== 'undefined' ? (navigator as Navigator).locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return (await locks.request(config.lockName, { mode: 'exclusive' }, fn)) as T;
  }
  return fn();
}

/* --------------------------------------------------------------------------------------------
 * Connectivity fallback triggers (Safari / Firefox without Background Sync)
 * ------------------------------------------------------------------------------------------ */

let triggersInstalled = false;

function ensureConnectivityTriggers(): void {
  if (triggersInstalled || typeof window === 'undefined') return;
  triggersInstalled = true;

  const onOnline = (): void => {
    void flushOutbox();
  };
  const onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void flushOutbox();
    }
  };

  window.addEventListener('online', onOnline);
  window.addEventListener('focus', onOnline);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }
}

/**
 * Register the Background Sync tag when available (Chromium). For browsers that do
 * not ship Background Synchronization (Safari / Firefox) install the documented
 * `online` + visibilitychange fallback so queued items still flush on reconnect.
 */
export async function registerBackgroundSync(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    ensureConnectivityTriggers();
    return false;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    const sync = (registration as ServiceWorkerRegistration & {
      sync?: { register(tag: string): Promise<void> };
    }).sync;
    if (sync && typeof sync.register === 'function') {
      await sync.register(config.syncTag);
      return true;
    }
  } catch {
    /* fall through to the online/visibility fallback */
  }
  ensureConnectivityTriggers();
  return false;
}

/* --------------------------------------------------------------------------------------------
 * Outbox operations
 * ------------------------------------------------------------------------------------------ */

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
  }
}

function isOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function newIdempotencyKey(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  // RFC 4122 v4 fallback for environments without crypto.randomUUID.
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex
    .slice(8, 10)
    .join('')}-${hex.slice(10, 16).join('')}`;
}

/**
 * Enqueue an idempotent mutation into the local outbox. Financial mutations are never
 * marked settled here — they remain `LOCAL_QUEUED` until the Cloud Ledger confirms.
 */
export async function enqueueMutation(
  kind: string,
  payload: unknown,
  baseSeq?: number,
): Promise<OutboxMutation> {
  const db = await getDb();
  const base_seq = baseSeq ?? (await getLastSeq());
  const record: OutboxMutation = {
    idempotency_key: newIdempotencyKey(),
    kind,
    payload,
    base_seq,
    state: 'LOCAL_QUEUED',
    retry_count: 0,
    created_at: Date.now(),
  };
  await db.put('outbox', record);
  notify({ type: 'OUTBOX_CHANGED' });

  await registerBackgroundSync();

  if (isOnline()) {
    // Fire-and-forget; the Web Lock serializes concurrent flushes across tabs.
    void flushOutbox();
  }
  return record;
}

let retryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRetry(retryCount: number): void {
  if (retryTimer !== null) return;
  const delay = Math.min(30_000, 1_000 * 2 ** Math.min(retryCount, 5));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushOutbox();
  }, delay);
}

async function postMutation(item: OutboxMutation): Promise<MutationResult> {
  const res = await config.fetchImpl(config.mutationsUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      idempotency_key: item.idempotency_key,
      kind: item.kind,
      payload: item.payload,
      origin_node: config.originNode,
      base_seq: item.base_seq,
    } satisfies MutationEnvelope),
  });
  if (!res.ok) throw new HttpStatusError(res.status);
  return (await res.json()) as MutationResult;
}

/**
 * Drain the outbox to the Sync Coordinator. Serialized by the Web Lock; retries with
 * exponential backoff on network/5xx failure; 4xx moves the item to `CONFLICT`.
 */
export async function flushOutbox(): Promise<FlushResult> {
  if (!isOnline()) return { attempted: 0, confirmed: 0 };

  return withOutboxLock(async () => {
    const db = await getDb();
    const all = await db.getAll('outbox');
    const pending = all
      .filter((m) => m.state === 'LOCAL_QUEUED' || m.state === 'SYNCING')
      .sort((a, b) => a.created_at - b.created_at);

    let confirmed = 0;
    for (const item of pending) {
      try {
        const result = await postMutation(item);
        item.state = 'CLOUD_CONFIRMED';
        await db.put('outbox', item);
        await setLastSeq(result.seq);
        confirmed += 1;
        notify({ type: 'OUTBOX_CHANGED' });
      } catch (error) {
        if (error instanceof HttpStatusError && error.status >= 400 && error.status < 500) {
          item.state = 'CONFLICT';
          await db.put('outbox', item);
          notify({ type: 'OUTBOX_CHANGED' });
          continue;
        }
        // Network failure or 5xx: keep queued and back off.
        item.state = 'LOCAL_QUEUED';
        item.retry_count += 1;
        await db.put('outbox', item);
        notify({ type: 'OUTBOX_CHANGED' });
        scheduleRetry(item.retry_count);
        break;
      }
    }

    if (confirmed > 0) notify({ type: 'SYNC_COMPLETED', confirmed });
    return { attempted: pending.length, confirmed };
  });
}

export async function getPendingCount(): Promise<number> {
  const db = await getDb();
  const all = await db.getAll('outbox');
  return all.filter((m) => m.state === 'LOCAL_QUEUED' || m.state === 'SYNCING').length;
}

export async function getSnapshot(): Promise<SyncSnapshot> {
  const db = await getDb();
  const all = await db.getAll('outbox');
  all.sort((a, b) => b.created_at - a.created_at);
  return {
    pendingCount: all.filter((m) => m.state === 'LOCAL_QUEUED' || m.state === 'SYNCING').length,
    conflictCount: all.filter((m) => m.state === 'CONFLICT').length,
    lastSeq: await getLastSeq(),
    lastSyncedAt: await getLastSyncedAt(),
    outbox: all,
  };
}

/* --------------------------------------------------------------------------------------------
 * Plane-state derivation & honest pill labels (Report §2.1 / §5.1)
 * ------------------------------------------------------------------------------------------ */

export function derivePlaneState(input: DeriveStateInput): PlaneState {
  if (!input.online) return 'LOCAL_FIRST_QUEUE';
  if (!input.pcHealthy) return 'MOBILE_FAILOVER_ACTIVE';
  if (input.mobileHealthy === false) return 'PC_ACTIVE_MOBILE_OFFLINE';
  return 'PC_PRIMARY_SYNCED';
}

/**
 * Honest status-pill label. Financial mutations are NEVER labelled "Completed" — an
 * offline/failover intent reads `Offline • N Queued` until the Cloud Ledger settles it.
 */
export function describePlaneState(
  state: PlaneState,
  pendingCount = 0,
  catchingUp = false,
): string {
  if (catchingUp) return 'Catching Up...';
  switch (state) {
    case 'PC_PRIMARY_SYNCED':
      return 'PC Primary • Synced';
    case 'PC_ACTIVE_MOBILE_OFFLINE':
      return 'PC Primary • Mobile Offline';
    case 'MOBILE_FAILOVER_ACTIVE':
      return 'Mobile Edge Failover';
    case 'LOCAL_FIRST_QUEUE':
      return `Offline • ${pendingCount} Queued`;
    default:
      return 'Unknown';
  }
}

/* --------------------------------------------------------------------------------------------
 * WebSocket sync session (SYNC_HELLO / SYNC_DELTAS / SYNC_CAUGHT_UP / MUTATION_ACK / SYNC_EVENT_LIVE)
 * ------------------------------------------------------------------------------------------ */

export interface SyncSocketHandlers {
  onDeltas?(events: SyncEvent[], headSeq: number): void;
  onCaughtUp?(headSeq: number): void;
  onAck?(ack: { idempotency_key: string; seq: number; authoritative: boolean }): void;
  onLive?(event: SyncEvent): void;
  onStatusChange?(connected: boolean, error?: string): void;
}

export interface SyncSocketOptions {
  url?: string;
  nodeId?: string;
  role?: string;
}

/** Continuous sync session against `wss://edge.furlpay.example/api/v1/sync`. */
export class FurlPaySyncSocket {
  private ws: WebSocket | null = null;
  private closedByUser = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSeq = 0;
  private headSeq = 0;

  constructor(
    private readonly handlers: SyncSocketHandlers,
    private readonly options: SyncSocketOptions = {},
  ) {}

  get cursor(): { lastSeq: number; headSeq: number } {
    return { lastSeq: this.lastSeq, headSeq: this.headSeq };
  }

  async connect(): Promise<void> {
    this.closedByUser = false;
    this.lastSeq = await getLastSeq();
    if (typeof WebSocket === 'undefined') return;
    this.open();
  }

  push(mutation: MutationEnvelope): void {
    this.send({ type: 'MUTATION_PUSH', ...mutation });
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }

  private open(): void {
    try {
      this.ws = new WebSocket(this.options.url ?? config.syncUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    const ws = this.ws;
    ws.onopen = () => {
      this.reconnectAttempts = 0;
      this.handlers.onStatusChange?.(true);
      this.send({
        type: 'SYNC_HELLO',
        node_id: this.options.nodeId ?? config.originNode,
        role: this.options.role ?? config.role,
        last_seq: this.lastSeq,
      });
    };
    ws.onmessage = (event: MessageEvent) => this.dispatch(event.data);
    ws.onclose = () => {
      this.handlers.onStatusChange?.(false);
      if (!this.closedByUser) this.scheduleReconnect();
    };
    ws.onerror = () => {
      /* onclose fires next and drives reconnection */
    };
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let msg: SyncEnvelope;
    try {
      msg = JSON.parse(raw) as SyncEnvelope;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'SYNC_DELTAS': {
        this.headSeq = msg.head_seq;
        const last = msg.events[msg.events.length - 1];
        if (last) this.lastSeq = Math.max(this.lastSeq, last.seq);
        this.handlers.onDeltas?.(msg.events, msg.head_seq);
        if (this.lastSeq >= this.headSeq) this.handlers.onCaughtUp?.(this.headSeq);
        break;
      }
      case 'SYNC_CAUGHT_UP':
        this.headSeq = msg.head_seq;
        this.lastSeq = Math.max(this.lastSeq, msg.head_seq);
        this.handlers.onCaughtUp?.(msg.head_seq);
        break;
      case 'MUTATION_ACK':
        this.handlers.onAck?.(msg);
        break;
      case 'SYNC_EVENT_LIVE':
        this.lastSeq = Math.max(this.lastSeq, msg.event.seq);
        this.handlers.onLive?.(msg.event);
        break;
      default:
        break;
    }
  }

  private send(envelope: SyncEnvelope): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(envelope));
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempts, 5));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }
}

/* --------------------------------------------------------------------------------------------
 * Test-only reset helper
 * ------------------------------------------------------------------------------------------ */

export function __resetForTests(): void {
  dbPromise = null;
  channel?.close();
  channel = null;
  localListeners.clear();
  triggersInstalled = false;
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  config = { ...DEFAULT_CONFIG };
}
