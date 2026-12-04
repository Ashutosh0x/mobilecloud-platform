/* eslint-disable no-undef */
/**
 * FurlPay MobileCloud — Service Worker.
 *
 * Responsibilities (Report §5.3.B):
 *  1. App Shell precache + fetch strategy.
 *     - API/edge calls: network-first, explicit offline failure (never cached).
 *     - Navigations:  app-shell fallback.
 *     - Static assets only (JS/CSS/fonts/icons/shell): cache-first + revalidation.
 *     - Everything else same-origin: NOT intercepted (WEB-02).
 *  2. Background Sync: flush the IndexedDB outbox DIRECTLY inside the SW, even when
 *     every browser tab is closed.  Guarded by the Web Locks API so the SW and any
 *     open tabs never upload the same queued mutation twice.
 *  3. Manual flush via `postMessage({ type: 'FLUSH_OUTBOX' })`.
 *
 * The outbox and its configuration are owned by `src/syncClient.ts`; this file must
 * stay wire-compatible with it (same DB name/version/stores, same REST contract,
 * same at-rest AES-GCM encryption, same bearer auth, same lock name).
 *
 * References (MDN):
 *  - Background Synchronization API  https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API
 *  - Web Locks API                   https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API
 *  - Service Worker API              https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API
 *  - Web Crypto (SubtleCrypto)       https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto
 */

const SHELL_CACHE = 'furlpay-shell-v2026-13';
const RUNTIME_CACHE = 'furlpay-runtime-v2026-13';
const SHELL_ASSETS = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon.svg'];

// Must match the values in src/syncClient.ts.
const DB_NAME = 'furlpay_pwa_db';
const DB_VERSION = 2;
const OUTBOX_STORE = 'outbox';
const META_STORE = 'meta';
const LAST_SEQ_KEY = 'last_seq';
const LAST_SYNCED_AT_KEY = 'last_synced_at';
const CRYPTO_KEY_META = 'crypto_key';
const SW_CONFIG_KEY = 'sw_config';
const LOCK_LEASE_KEY = 'outbox_flush_lease';
const LOCK_NAME = 'furlpay-outbox-flush';
const CHANNEL_NAME = 'furlpay-sync';
const SYNC_TAG = 'furlpay-outbox';

const OUTBOX_MAX_RECORDS = 500;
const CONFIRMED_TTL_MS = 24 * 60 * 60 * 1000;
const LOCK_LEASE_TTL_MS = 15_000;

// Only these response codes are genuine, permanent validation conflicts (WEB-15);
// everything else (401/403/408/429/5xx) is transient and must be retried.
const CONFLICT_STATUSES = new Set([400, 409, 422]);

/* -------------------------------------------------------------------------
 * Lifecycle
 * ----------------------------------------------------------------------- */

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(SHELL_ASSETS);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE && key !== RUNTIME_CACHE)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

/* -------------------------------------------------------------------------
 * Fetch strategy (WEB-02)
 * ----------------------------------------------------------------------- */

function isApiRequest(url) {
  return (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/healthz' ||
    url.pathname.startsWith('/ops/') ||
    url.hostname === 'edge.furlpay.example'
  );
}

const SHELL_PATHS = new Set(['/', '/index.html', '/manifest.webmanifest']);
const STATIC_ASSET_PREFIXES = ['/assets/', '/icons/'];
const STATIC_EXTENSIONS = /\.(?:js|mjs|css|woff2?|ttf|otf|svg|png|jpg|jpeg|gif|webp|avif|ico|json|webmanifest)$/i;
const STATIC_DESTINATIONS = new Set(['script', 'style', 'font', 'image']);

/**
 * Cache ONLY known app-shell / static assets. Any other same-origin GET (future
 * `/session`, `/me`, proxied user JSON, …) is left untouched by the SW so private
 * or credentialed responses are never persisted or served stale.
 */
function isCacheableStatic(request, url) {
  if (url.origin !== self.location.origin) return false;
  if (request.credentials === 'include') return false;
  if (SHELL_PATHS.has(url.pathname)) return true;
  if (STATIC_ASSET_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return true;
  return STATIC_EXTENSIONS.test(url.pathname) && STATIC_DESTINATIONS.has(request.destination);
}

/** Respect `Cache-Control: no-store` / `private` so we never pin sensitive responses. */
function isCacheableResponse(response) {
  const cacheControl = response.headers.get('cache-control') || '';
  return !/no-store|private/i.test(cacheControl);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // never cache/intercept mutations

  const url = new URL(request.url);

  if (isApiRequest(url)) {
    // Network-first, explicit offline failure; never serve a stale mutation response.
    // WEB-11: the offline body never echoes the request URL / query string.
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(JSON.stringify({ error: 'offline' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  // SPA navigations always resolve to the cached app shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cached = await caches.match('/index.html');
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok && isCacheableResponse(fresh)) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put('/index.html', fresh.clone());
          }
          return fresh;
        } catch {
          return cached || Response.error();
        }
      })(),
    );
    return;
  }

  // Non-static same-origin requests are not intercepted at all.
  if (!isCacheableStatic(request, url)) return;

  // Static assets: cache-first with background revalidation.
  event.respondWith(
    (async () => {
      const cached = await caches.match(request);
      const network = fetch(request)
        .then(async (response) => {
          if (response && response.ok && isCacheableResponse(response)) {
            const copy = response.clone();
            const cache = await caches.open(RUNTIME_CACHE);
            await cache.put(request, copy);
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })(),
  );
});

/* -------------------------------------------------------------------------
 * Raw IndexedDB helpers (Service Worker global scope has no `idb` bundle)
 * ----------------------------------------------------------------------- */

function openOutboxDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        db.createObjectStore(OUTBOX_STORE, { keyPath: 'idempotency_key' });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function idbGetAll(db, storeName) {
  const tx = db.transaction(storeName, 'readonly');
  return idbRequest(tx.objectStore(storeName).getAll());
}

function idbGetMeta(db, key) {
  const tx = db.transaction(META_STORE, 'readonly');
  return idbRequest(tx.objectStore(META_STORE).get(key));
}

function idbPut(db, storeName, value) {
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  return txDone(tx);
}

/** Atomic outbox write + cursor advance in a single transaction (WEB-14). */
function idbConfirm(db, item, seq) {
  const stored = { ...item, state: 'CLOUD_CONFIRMED' };
  delete stored.payload; // never persist a plaintext payload
  const tx = db.transaction([OUTBOX_STORE, META_STORE], 'readwrite');
  tx.objectStore(OUTBOX_STORE).put(stored);
  if (typeof seq === 'number') {
    tx.objectStore(META_STORE).put(seq, LAST_SEQ_KEY);
    tx.objectStore(META_STORE).put(Date.now(), LAST_SYNCED_AT_KEY);
  }
  return txDone(tx);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* -------------------------------------------------------------------------
 * Configuration + encryption (shared shape with src/syncClient.ts)
 * ----------------------------------------------------------------------- */

const DEFAULT_SW_CONFIG = {
  mutationsUrl: '/api/v1/mutations',
  authToken: '',
  requireAuth: false,
  originNode: 'sw-background-sync',
};

async function readSwConfig(db) {
  const stored = await idbGetMeta(db, SW_CONFIG_KEY);
  return { ...DEFAULT_SW_CONFIG, ...(stored || {}) };
}

function authHeaders(config, base) {
  return config.authToken ? { ...base, authorization: `Bearer ${config.authToken}` } : base;
}

function fromBase64(value) {
  const binary = atob(value);
  const arr = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) arr[i] = binary.charCodeAt(i);
  return arr;
}

const DECRYPT_FAILED = Symbol('decrypt-failed');

/** Inflate the at-rest ciphertext payload using the device-bound key (WEB-10). */
async function openPayload(db, item) {
  if (!item.enc) return item.payload;
  const key = await idbGetMeta(db, CRYPTO_KEY_META);
  if (!key || !self.crypto || !self.crypto.subtle) return DECRYPT_FAILED;
  try {
    const plain = await self.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(item.enc.iv) },
      key,
      fromBase64(item.enc.ct),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return DECRYPT_FAILED;
  }
}

/* -------------------------------------------------------------------------
 * Cross-context lease fallback (WEB-16) — used only when Web Locks is absent
 * ----------------------------------------------------------------------- */

async function acquireLease(db, owner) {
  const deadline = Date.now() + LOCK_LEASE_TTL_MS * 3;
  for (;;) {
    const tx = db.transaction(META_STORE, 'readwrite');
    const current = await idbRequest(tx.objectStore(META_STORE).get(LOCK_LEASE_KEY));
    const now = Date.now();
    if (!current || current.expires_at < now || current.owner === owner) {
      tx.objectStore(META_STORE).put({ owner, expires_at: now + LOCK_LEASE_TTL_MS }, LOCK_LEASE_KEY);
      await txDone(tx);
      return;
    }
    await txDone(tx);
    if (Date.now() > deadline) {
      throw new Error('outbox flush lock unavailable — another context is flushing');
    }
    await delay(50 + Math.floor(Math.random() * 50));
  }
}

async function releaseLease(db, owner) {
  const tx = db.transaction(META_STORE, 'readwrite');
  const current = await idbRequest(tx.objectStore(META_STORE).get(LOCK_LEASE_KEY));
  if (current && current.owner === owner) tx.objectStore(META_STORE).delete(LOCK_LEASE_KEY);
  await txDone(tx);
}

/* -------------------------------------------------------------------------
 * Notifications
 * ----------------------------------------------------------------------- */

async function broadcast(message) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bus = new BroadcastChannel(CHANNEL_NAME);
      bus.postMessage(message);
      bus.close();
    }
  } catch {
    /* ignore */
  }
  try {
    const all = await self.clients.matchAll({ includeUncontrolled: true });
    for (const client of all) {
      client.postMessage(message);
    }
  } catch {
    /* ignore */
  }
}

/* -------------------------------------------------------------------------
 * Outbox flush
 * ----------------------------------------------------------------------- */

/** Delete aged CLOUD_CONFIRMED rows and enforce the store cap (WEB-06). */
async function pruneOutbox(db) {
  const all = await idbGetAll(db, OUTBOX_STORE);
  if (!all || all.length === 0) return;
  const now = Date.now();
  const tx = db.transaction(OUTBOX_STORE, 'readwrite');
  const store = tx.objectStore(OUTBOX_STORE);
  const survivors = [];
  for (const record of all) {
    if (record.state === 'CLOUD_CONFIRMED' && now - record.created_at > CONFIRMED_TTL_MS) {
      store.delete(record.idempotency_key);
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
      store.delete(record.idempotency_key);
      excess -= 1;
    }
  }
  await txDone(tx);
}

async function runFlush() {
  const db = await openOutboxDb();

  const execute = async () => {
    const config = await readSwConfig(db);
    if (config.requireAuth && !config.authToken) {
      // Fail closed: never push a financial mutation unauthenticated.
      await broadcast({ type: 'SYNC_BLOCKED', reason: 'auth-not-configured' });
      return;
    }

    const items = await idbGetAll(db, OUTBOX_STORE);
    const pending = (items || [])
      .filter((m) => m.state === 'LOCAL_QUEUED' || m.state === 'SYNCING')
      .sort((a, b) => a.created_at - b.created_at);

    let confirmed = 0;
    for (const item of pending) {
      const payload = await openPayload(db, item);
      if (payload === DECRYPT_FAILED) continue; // cannot upload what we cannot read

      // WEB-12: persist the intermediate "Relayed to Cloud Ledger" state.
      await idbPut(db, OUTBOX_STORE, { ...item, state: 'SYNCING' });

      let response;
      try {
        response = await fetch(config.mutationsUrl, {
          method: 'POST',
          headers: authHeaders(config, { 'content-type': 'application/json' }),
          body: JSON.stringify({
            idempotency_key: item.idempotency_key,
            kind: item.kind,
            payload,
            origin_node: config.originNode,
            base_seq: item.base_seq,
          }),
        });
      } catch {
        // Still offline — leave queued and stop the batch.
        break;
      }

      if (response.ok) {
        let seq;
        try {
          seq = (await response.json()).seq;
        } catch {
          seq = undefined;
        }
        await idbConfirm(db, item, typeof seq === 'number' ? seq : undefined);
        confirmed += 1;
      } else if (CONFLICT_STATUSES.has(response.status)) {
        await idbPut(db, OUTBOX_STORE, {
          ...item,
          state: 'CONFLICT',
          last_error: `HTTP ${response.status}`,
        });
      } else {
        await idbPut(db, OUTBOX_STORE, {
          ...item,
          state: 'LOCAL_QUEUED',
          retry_count: (item.retry_count || 0) + 1,
          last_error: `HTTP ${response.status}`,
        });
        break;
      }
    }

    if (confirmed > 0) {
      await broadcast({ type: 'SYNC_COMPLETED', confirmed });
      await broadcast({ type: 'OUTBOX_CHANGED' });
    }
    await pruneOutbox(db);
  };

  if (self.navigator && self.navigator.locks && typeof self.navigator.locks.request === 'function') {
    await self.navigator.locks.request(LOCK_NAME, { mode: 'exclusive' }, execute);
  } else {
    const owner = `sw-${Math.random().toString(36).slice(2)}`;
    await acquireLease(db, owner);
    try {
      await execute();
    } finally {
      await releaseLease(db, owner);
    }
  }
}

/* -------------------------------------------------------------------------
 * Background Sync + manual messages
 * ----------------------------------------------------------------------- */

self.addEventListener('sync', (event) => {
  if (event.tag === SYNC_TAG) {
    event.waitUntil(runFlush());
  }
});

/** WEB-08: only honor messages from controlled clients on our own origin. */
function isTrustedMessage(event) {
  const origin = event.origin;
  if (origin && origin !== self.location.origin) return false;
  const source = event.source;
  if (source == null) return true; // internal / same-worker
  if (typeof WindowClient !== 'undefined' && source instanceof WindowClient) return true;
  if (typeof Client !== 'undefined' && source instanceof Client) return true;
  return false;
}

self.addEventListener('message', (event) => {
  if (!isTrustedMessage(event)) return;
  const data = event.data || {};
  if (data.type === 'FLUSH_OUTBOX') {
    event.waitUntil(runFlush());
  } else if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
