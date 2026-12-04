import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { BALANCES_URL, MUTATIONS_URL, SYNC_AUTH_TOKEN, SYNC_URL } from './config';

/**
 * FurlPay MobileCloud — offline-first sync client.
 *
 * Implements the shared interface contract:
 *  - REST:    POST https://edge.furlpay.example/api/v1/mutations
 *             Authorization: Bearer <session token>   (WEB-01)
 *             body {idempotency_key, kind, payload, origin_node, base_seq}
 *             ->   {seq, authoritative}
 *  - WS:      wss://edge.furlpay.example/api/v1/sync  (see FurlPaySyncSocket)
 *
 * Design references (MDN, 2026):
 *  - IndexedDB via `idb`:      https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API
 *  - Web Locks API:            https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API
 *  - BroadcastChannel API:     https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API
 *  - Background Synchronization: https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API
 *  - Web Crypto (SubtleCrypto): https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto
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

/** AES-GCM ciphertext blob persisted instead of a plaintext payload (WEB-10). */
export interface EncryptedBlob {
  iv: string;
  ct: string;
}

export interface OutboxMutation {
  idempotency_key: string;
  kind: string;
  /** Plaintext in memory only; stripped and replaced by `enc` before persisting. */
  payload: unknown;
  base_seq: number;
  state: OutboxState;
  retry_count: number;
  created_at: number;
  /** Present when `payload` is encrypted at rest. */
  enc?: EncryptedBlob;
  /** Human-readable reason for the last failure (surfaced for CONFLICT rows). */
  last_error?: string;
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
  | { type: 'SYNC_HELLO'; node_id: string; role: string; last_seq: number; token?: string }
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

/** Options for the (paginated) outbox snapshot (WEB-06). */
export interface SnapshotOptions {
  limit?: number;
  offset?: number;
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

/** Runtime validation of an untrusted cross-tab message (WEB-07). */
export function isSyncMessage(value: unknown): value is SyncMessage {
  if (!value || typeof value !== 'object') return false;
  const type = (value as { type?: unknown }).type;
  if (type === 'OUTBOX_CHANGED') return true;
  if (type === 'SYNC_COMPLETED') {
    return typeof (value as { confirmed?: unknown }).confirmed === 'number';
  }
  return false;
}

function isSyncEvent(value: unknown): value is SyncEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.seq === 'number' &&
    typeof event.event_id === 'string' &&
    typeof event.kind === 'string' &&
    typeof event.origin_node === 'string' &&
    typeof event.authoritative === 'boolean' &&
    typeof event.created_at === 'number'
  );
}

/** Runtime validation of an inbound WebSocket envelope before it is trusted (WEB-04). */
export function isSyncEnvelope(value: unknown): value is SyncEnvelope {
  if (!value || typeof value !== 'object') return false;
  const msg = value as Record<string, unknown>;
  switch (msg.type) {
    case 'SYNC_DELTAS':
      return (
        typeof msg.head_seq === 'number' &&
        Array.isArray(msg.events) &&
        msg.events.every(isSyncEvent)
      );
    case 'SYNC_CAUGHT_UP':
      return typeof msg.head_seq === 'number';
    case 'MUTATION_ACK':
      return (
        typeof msg.idempotency_key === 'string' &&
        typeof msg.seq === 'number' &&
        typeof msg.authoritative === 'boolean'
      );
    case 'SYNC_EVENT_LIVE':
      return isSyncEvent(msg.event);
    default:
      return false;
  }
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
  /** Bearer credential attached to sync REST + hello (WEB-01). */
  authToken: string;
  /** When true, refuse to push/sync without a configured token (fail closed). */
  requireAuth: boolean;
  fetchImpl: typeof fetch;
}

const DEFAULT_CONFIG: SyncClientConfig = {
  dbName: 'furlpay_pwa_db',
  mutationsUrl: MUTATIONS_URL,
  syncUrl: SYNC_URL,
  balancesUrl: BALANCES_URL,
  originNode: 'web-pwa',
  role: 'web-client',
  lockName: 'furlpay-outbox-flush',
  channelName: 'furlpay-sync',
  syncTag: 'furlpay-outbox',
  authToken: SYNC_AUTH_TOKEN,
  requireAuth: false,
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
const CRYPTO_KEY_META = 'crypto_key';
const LOCK_LEASE_KEY = 'outbox_flush_lease';
/** Shared config the Service Worker reads to reach the endpoint with the same auth. */
const SW_CONFIG_KEY = 'sw_config';

/** Current schema version; bump + extend `upgrade` for future migrations (audit gap). */
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase<FurlPayDB>> | null = null;

/**
 * Publish the endpoint + bearer credential the Service Worker needs to flush the
 * outbox while every tab is closed (WEB-01). Kept in `meta` alongside the outbox.
 */
async function persistSwConfig(db: IDBPDatabase<FurlPayDB>): Promise<void> {
  await db.put(
    'meta',
    {
      mutationsUrl: config.mutationsUrl,
      authToken: config.authToken,
      requireAuth: config.requireAuth,
      originNode: config.originNode,
    },
    SW_CONFIG_KEY,
  );
}

function getDb(): Promise<IDBPDatabase<FurlPayDB>> {
  if (!dbPromise) {
    dbPromise = openDB<FurlPayDB>(config.dbName, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', { keyPath: 'idempotency_key' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta');
        }
        // v2 is additive: sensitive records are now encrypted at rest (WEB-10) using a
        // key persisted in `meta`; no destructive change is required on upgrade.
      },
    }).then(async (db) => {
      await persistSwConfig(db);
      return db;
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
  const tx = db.transaction('meta', 'readwrite');
  await tx.store.put(seq, LAST_SEQ_KEY);
  await tx.store.put(Date.now(), LAST_SYNCED_AT_KEY);
  await tx.done;
}

export async function getLastSyncedAt(): Promise<number | null> {
  const db = await getDb();
  const value = await db.get('meta', LAST_SYNCED_AT_KEY);
  return typeof value === 'number' ? value : null;
}

/* --------------------------------------------------------------------------------------------
 * Encryption at rest (WEB-10) — non-extractable AES-GCM key persisted in IndexedDB
 * ------------------------------------------------------------------------------------------ */

function webCrypto(): Crypto | null {
  const c = globalThis.crypto as Crypto | undefined;
  return c && c.subtle && typeof c.subtle.generateKey === 'function' ? c : null;
}

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of arr) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const arr = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) arr[i] = binary.charCodeAt(i);
  return arr;
}

/** Load (or lazily create) the device-bound, non-extractable AES-GCM key. */
async function getDataKey(): Promise<CryptoKey | null> {
  const c = webCrypto();
  if (!c) return null;
  const db = await getDb();
  const existing = (await db.get('meta', CRYPTO_KEY_META)) as CryptoKey | undefined;
  if (existing) return existing;
  const key = await c.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  await db.put('meta', key, CRYPTO_KEY_META);
  return key;
}

/** Encrypt `value`; returns `null` when WebCrypto is unavailable (documented degradation). */
async function seal(value: unknown): Promise<EncryptedBlob | null> {
  const c = webCrypto();
  const key = c ? await getDataKey() : null;
  if (!c || !key) return null;
  const iv = c.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value ?? null));
  const ct = await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return { iv: toBase64(iv), ct: toBase64(ct) };
}

async function unseal(blob: EncryptedBlob): Promise<unknown> {
  const c = webCrypto();
  const key = c ? await getDataKey() : null;
  if (!c || !key) return null;
  try {
    const plain = await c.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(blob.iv) },
      key,
      fromBase64(blob.ct),
    );
    return JSON.parse(new TextDecoder().decode(plain)) as unknown;
  } catch {
    return null;
  }
}

/** Build the at-rest shape of a record: plaintext payload replaced by ciphertext. */
async function sealForStorage(record: OutboxMutation): Promise<OutboxMutation> {
  if (record.enc) return { ...record, payload: undefined };
  const enc = await seal(record.payload);
  return enc ? { ...record, payload: undefined, enc } : record;
}

/** Inflate an at-rest record: ciphertext payload decrypted back to plaintext. */
async function openPayload(record: OutboxMutation): Promise<OutboxMutation> {
  if (!record.enc) return record;
  const payload = await unseal(record.enc);
  return { ...record, payload };
}

/* --------------------------------------------------------------------------------------------
 * Cached balances (authoritative, cached for offline read; encrypted at rest — WEB-10)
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
  const value = (await db.get('meta', BALANCES_KEY)) as
    | CachedBalances
    | { enc: EncryptedBlob }
    | undefined;
  if (!value) return null;
  if ('enc' in value && value.enc) {
    return (await unseal(value.enc)) as CachedBalances | null;
  }
  return value as CachedBalances;
}

export async function cacheBalances(balances: CachedBalances): Promise<void> {
  const db = await getDb();
  const enc = await seal(balances);
  await db.put('meta', enc ? { enc } : balances, BALANCES_KEY);
}

export async function fetchBalances(url: string = config.balancesUrl): Promise<CachedBalances> {
  const res = await config.fetchImpl(url, {
    headers: authHeaders({ accept: 'application/json' }),
  });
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
  const onMessage = (event: MessageEvent): void => {
    // Cross-tab messages are untrusted hints; validate before dispatching (WEB-07).
    if (!isSyncMessage(event.data)) return;
    listener(event.data);
  };
  ch?.addEventListener('message', onMessage);
  return () => {
    localListeners.delete(listener);
    ch?.removeEventListener('message', onMessage);
  };
}

/* --------------------------------------------------------------------------------------------
 * Web Locks coordination
 * ------------------------------------------------------------------------------------------ */

const LOCK_LEASE_TTL_MS = 15_000;

/**
 * IndexedDB lease fallback used when the Web Locks API is unavailable (WEB-16).
 * A transactional compare-and-set on `meta/outbox_flush_lease` gives a cross-tab
 * mutual exclusion that the previous bare `fn()` did not provide. Fails closed:
 * if the lease cannot be acquired within a bounded window it throws.
 */
async function withLeaseFallback<T>(fn: () => Promise<T>): Promise<T> {
  const db = await getDb();
  const owner = newIdempotencyKey();
  const deadline = Date.now() + LOCK_LEASE_TTL_MS * 3;
  for (;;) {
    const tx = db.transaction('meta', 'readwrite');
    const current = (await tx.store.get(LOCK_LEASE_KEY)) as
      | { owner: string; expires_at: number }
      | undefined;
    const now = Date.now();
    if (!current || current.expires_at < now || current.owner === owner) {
      await tx.store.put({ owner, expires_at: now + LOCK_LEASE_TTL_MS }, LOCK_LEASE_KEY);
      await tx.done;
      break;
    }
    await tx.done;
    if (Date.now() > deadline) {
      throw new Error('outbox flush lock unavailable — another context is flushing');
    }
    await new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 50)));
  }
  try {
    return await fn();
  } finally {
    const tx = db.transaction('meta', 'readwrite');
    const current = (await tx.store.get(LOCK_LEASE_KEY)) as { owner: string } | undefined;
    if (current?.owner === owner) await tx.store.delete(LOCK_LEASE_KEY);
    await tx.done;
  }
}

/**
 * Runs `fn` while holding the shared `furlpay-outbox-flush` lock so that multiple
 * tabs (or the Service Worker) never upload the same queued payment twice.
 * Falls back to a cross-tab IndexedDB lease where Web Locks is unavailable.
 */
async function withOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks: LockManager | undefined =
    typeof navigator !== 'undefined' ? (navigator as Navigator).locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return (await locks.request(config.lockName, { mode: 'exclusive' }, fn)) as T;
  }
  return withLeaseFallback(fn);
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

/** Raised (fail closed) when auth is required but no token is configured (WEB-01). */
class AuthConfigError extends Error {
  constructor() {
    super('sync authentication token is not configured');
    this.name = 'AuthConfigError';
  }
}

function isOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function authHeaders(base: Record<string, string> = {}): Record<string, string> {
  if (config.authToken) return { ...base, authorization: `Bearer ${config.authToken}` };
  return base;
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

/** Persist a record with its payload encrypted at rest when a key is available. */
async function saveRecord(db: IDBPDatabase<FurlPayDB>, record: OutboxMutation): Promise<void> {
  await db.put('outbox', await sealForStorage(record));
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
  await saveRecord(db, record);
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
  const base = Math.min(30_000, 1_000 * 2 ** Math.min(retryCount, 5));
  const delay = Math.round(base * (0.5 + Math.random() * 0.5));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushOutbox();
  }, delay);
}

async function postMutation(item: OutboxMutation): Promise<MutationResult> {
  if (config.requireAuth && !config.authToken) throw new AuthConfigError();
  const res = await config.fetchImpl(config.mutationsUrl, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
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

/** True only for genuine validation conflicts; auth/rate-limit/transient codes retry (WEB-15). */
function isPermanentConflict(error: unknown): boolean {
  if (error instanceof AuthConfigError) return true;
  if (error instanceof HttpStatusError) return [400, 409, 422].includes(error.status);
  return false;
}

/** Atomic outbox write + cursor advance in a single transaction (WEB-14). */
async function confirmMutation(
  db: IDBPDatabase<FurlPayDB>,
  item: OutboxMutation,
  result: MutationResult,
): Promise<void> {
  const stored = await sealForStorage({ ...item, state: 'CLOUD_CONFIRMED' });
  const tx = db.transaction(['outbox', 'meta'], 'readwrite');
  await tx.objectStore('outbox').put(stored);
  await tx.objectStore('meta').put(result.seq, LAST_SEQ_KEY);
  await tx.objectStore('meta').put(Date.now(), LAST_SYNCED_AT_KEY);
  await tx.done;
}

const OUTBOX_MAX_RECORDS = 500;
const CONFIRMED_TTL_MS = 24 * 60 * 60 * 1000;

/** Delete aged CLOUD_CONFIRMED rows and enforce the store cap (WEB-06). */
async function pruneOutbox(db: IDBPDatabase<FurlPayDB>): Promise<void> {
  const all = await db.getAll('outbox');
  if (all.length === 0) return;
  const now = Date.now();
  const tx = db.transaction('outbox', 'readwrite');
  const store = tx.objectStore('outbox');
  const survivors: OutboxMutation[] = [];
  for (const record of all) {
    if (record.state === 'CLOUD_CONFIRMED' && now - record.created_at > CONFIRMED_TTL_MS) {
      await store.delete(record.idempotency_key);
    } else {
      survivors.push(record);
    }
  }
  if (survivors.length > OUTBOX_MAX_RECORDS) {
    const removable = survivors
      .filter((r) => r.state === 'CLOUD_CONFIRMED' || r.state === 'CONFLICT')
      .sort((a, b) => a.created_at - b.created_at);
    let excess = survivors.length - OUTBOX_MAX_RECORDS;
    for (const record of removable) {
      if (excess <= 0) break;
      await store.delete(record.idempotency_key);
      excess -= 1;
    }
  }
  await tx.done;
}

/**
 * Drain the outbox to the Sync Coordinator. Serialized by the Web Lock; marks the row
 * `SYNCING` (persisted) before upload; retries with jittered exponential backoff on
 * network/5xx/transient-4xx failure; true validation 4xx moves the item to `CONFLICT`.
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
    for (const raw of pending) {
      const item = await openPayload(raw);
      // WEB-12: persist the intermediate "Relayed to Cloud Ledger" state.
      item.state = 'SYNCING';
      await saveRecord(db, item);
      notify({ type: 'OUTBOX_CHANGED' });
      try {
        const result = await postMutation(item);
        await confirmMutation(db, item, result);
        confirmed += 1;
        notify({ type: 'OUTBOX_CHANGED' });
      } catch (error) {
        if (isPermanentConflict(error)) {
          item.state = 'CONFLICT';
          item.last_error = error instanceof Error ? error.message : String(error);
          await saveRecord(db, item);
          notify({ type: 'OUTBOX_CHANGED' });
          continue;
        }
        // Network failure, 5xx or transient 4xx: keep queued and back off.
        item.state = 'LOCAL_QUEUED';
        item.retry_count += 1;
        item.last_error = error instanceof Error ? error.message : String(error);
        await saveRecord(db, item);
        notify({ type: 'OUTBOX_CHANGED' });
        scheduleRetry(item.retry_count);
        break;
      }
    }

    await pruneOutbox(db);
    if (confirmed > 0) notify({ type: 'SYNC_COMPLETED', confirmed });
    return { attempted: pending.length, confirmed };
  });
}

/** Re-queue a CONFLICT row for another upload attempt (audit gap: resolve action). */
export async function retryMutation(idempotencyKey: string): Promise<void> {
  const db = await getDb();
  const record = await db.get('outbox', idempotencyKey);
  if (!record || record.state !== 'CONFLICT') return;
  const { last_error: _drop, ...rest } = record;
  await saveRecord(db, { ...rest, state: 'LOCAL_QUEUED', retry_count: 0 });
  notify({ type: 'OUTBOX_CHANGED' });
  if (isOnline()) void flushOutbox();
}

/** Discard a CONFLICT row the user has reviewed and rejected (audit gap). */
export async function discardMutation(idempotencyKey: string): Promise<void> {
  const db = await getDb();
  await db.delete('outbox', idempotencyKey);
  notify({ type: 'OUTBOX_CHANGED' });
}

export async function getPendingCount(): Promise<number> {
  const db = await getDb();
  const all = await db.getAll('outbox');
  return all.filter((m) => m.state === 'LOCAL_QUEUED' || m.state === 'SYNCING').length;
}

const SNAPSHOT_DEFAULT_LIMIT = 200;

export async function getSnapshot(options: SnapshotOptions = {}): Promise<SyncSnapshot> {
  const db = await getDb();
  await pruneOutbox(db);
  const all = await db.getAll('outbox');
  all.sort((a, b) => b.created_at - a.created_at);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, options.limit ?? SNAPSHOT_DEFAULT_LIMIT);
  const page = await Promise.all(all.slice(offset, offset + limit).map(openPayload));
  return {
    pendingCount: all.filter((m) => m.state === 'LOCAL_QUEUED' || m.state === 'SYNCING').length,
    conflictCount: all.filter((m) => m.state === 'CONFLICT').length,
    lastSeq: await getLastSeq(),
    lastSyncedAt: await getLastSyncedAt(),
    outbox: page,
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

export interface SocketStatus {
  connected: boolean;
  /** Populated when the socket gave up reconnecting or the handshake was rejected. */
  error?: string;
  /** True once the bounded reconnect budget is exhausted and a manual retry is required. */
  reconnectExhausted: boolean;
}

export interface SyncSocketHandlers {
  onDeltas?(events: SyncEvent[], headSeq: number): void;
  onCaughtUp?(headSeq: number): void;
  onAck?(ack: { idempotency_key: string; seq: number; authoritative: boolean }): void;
  onLive?(event: SyncEvent): void;
  onStatusChange?(status: SocketStatus): void;
}

export interface SyncSocketOptions {
  url?: string;
  nodeId?: string;
  role?: string;
}

/** Bounded reconnect budget before requiring a manual retry (WEB-13). */
const MAX_RECONNECT_ATTEMPTS = 8;
const MAX_RECONNECT_DELAY_MS = 30_000;

/** Continuous sync session against `wss://edge.furlpay.example/api/v1/sync`. */
export class FurlPaySyncSocket {
  private ws: WebSocket | null = null;
  private closedByUser = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectExhausted = false;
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
    this.reconnectExhausted = false;
    this.lastSeq = await getLastSeq();
    if (typeof WebSocket === 'undefined') return;
    this.open();
  }

  /** Manual reconnect after the bounded budget is exhausted (WEB-13). */
  retry(): void {
    this.reconnectExhausted = false;
    this.reconnectAttempts = 0;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (typeof WebSocket === 'undefined') return;
    this.open();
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
      this.reconnectExhausted = false;
      this.handlers.onStatusChange?.({ connected: true, reconnectExhausted: false });
      this.send({
        type: 'SYNC_HELLO',
        node_id: this.options.nodeId ?? config.originNode,
        role: this.options.role ?? config.role,
        last_seq: this.lastSeq,
        token: config.authToken || undefined,
      });
    };
    ws.onmessage = (event: MessageEvent) => this.dispatch(event.data);
    ws.onclose = () => {
      this.handlers.onStatusChange?.({
        connected: false,
        reconnectExhausted: this.reconnectExhausted,
      });
      if (!this.closedByUser) this.scheduleReconnect();
    };
    ws.onerror = () => {
      /* onclose fires next and drives reconnection */
    };
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isSyncEnvelope(parsed)) return;
    const msg = parsed;
    try {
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
    } catch {
      /* a malformed envelope must never break the socket */
    }
  }

  private send(envelope: SyncEnvelope): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(envelope));
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.closedByUser) return;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.reconnectExhausted = true;
      this.handlers.onStatusChange?.({
        connected: false,
        error: 'reconnect-exhausted',
        reconnectExhausted: true,
      });
      return;
    }
    const base = Math.min(MAX_RECONNECT_DELAY_MS, 1_000 * 2 ** Math.min(this.reconnectAttempts, 5));
    const delay = Math.round(base * (0.5 + Math.random() * 0.5)); // jitter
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
