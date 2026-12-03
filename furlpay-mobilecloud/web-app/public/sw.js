/* eslint-disable no-undef */
/**
 * FurlPay MobileCloud — Service Worker.
 *
 * Responsibilities (Report §5.3.B):
 *  1. App Shell precache + fetch strategy (network-first for API, cache-first for shell).
 *  2. Background Sync: flush the IndexedDB outbox DIRECTLY inside the SW, even when
 *     every browser tab is closed.  Guarded by the Web Locks API so the SW and any
 *     open tabs never upload the same queued mutation twice.
 *  3. Manual flush via `postMessage({ type: 'FLUSH_OUTBOX' })`.
 *
 * References (MDN):
 *  - Background Synchronization API  https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API
 *  - Web Locks API                   https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API
 *  - Service Worker API              https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API
 */

const SHELL_CACHE = 'furlpay-shell-v2026-12';
const RUNTIME_CACHE = 'furlpay-runtime-v2026-12';
const SHELL_ASSETS = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon.svg'];

// Must match the values in src/syncClient.ts.
const DB_NAME = 'furlpay_pwa_db';
const DB_VERSION = 1;
const OUTBOX_STORE = 'outbox';
const META_STORE = 'meta';
const LAST_SEQ_KEY = 'last_seq';
const LOCK_NAME = 'furlpay-outbox-flush';
const CHANNEL_NAME = 'furlpay-sync';
const SYNC_TAG = 'furlpay-outbox';
const MUTATIONS_URL = 'https://edge.furlpay.example/api/v1/mutations';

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
 * Fetch strategy
 * ----------------------------------------------------------------------- */

function isApiRequest(url) {
  return (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/healthz' ||
    url.pathname.startsWith('/ops/') ||
    url.hostname === 'edge.furlpay.example'
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // never cache/intercept mutations

  const url = new URL(request.url);

  if (isApiRequest(url)) {
    // Network-first, explicit offline failure; never serve a stale mutation response.
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(JSON.stringify({ error: 'offline', url: request.url }), {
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
          const cache = await caches.open(SHELL_CACHE);
          cache.put('/index.html', fresh.clone());
          return fresh;
        } catch {
          return cached || Response.error();
        }
      })(),
    );
    return;
  }

  // Static assets: cache-first with background revalidation.
  event.respondWith(
    (async () => {
      const cached = await caches.match(request);
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(RUNTIME_CACHE).then((cache) => cache.put(request, copy));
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

function idbGetAll(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db, storeName, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbPutMeta(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, 'readwrite');
    tx.objectStore(META_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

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

async function runFlush() {
  const execute = async () => {
    const db = await openOutboxDb();
    const items = await idbGetAll(db, OUTBOX_STORE);
    const pending = (items || [])
      .filter((m) => m.state === 'LOCAL_QUEUED' || m.state === 'SYNCING')
      .sort((a, b) => a.created_at - b.created_at);

    let confirmed = 0;
    for (const item of pending) {
      let response;
      try {
        response = await fetch(MUTATIONS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            idempotency_key: item.idempotency_key,
            kind: item.kind,
            payload: item.payload,
            origin_node: 'sw-background-sync',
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
        item.state = 'CLOUD_CONFIRMED';
        await idbPut(db, OUTBOX_STORE, item);
        if (typeof seq === 'number') {
          await idbPutMeta(db, LAST_SEQ_KEY, seq);
        }
        confirmed += 1;
      } else if (response.status >= 400 && response.status < 500) {
        item.state = 'CONFLICT';
        item.retry_count = (item.retry_count || 0) + 1;
        await idbPut(db, OUTBOX_STORE, item);
      } else {
        item.retry_count = (item.retry_count || 0) + 1;
        await idbPut(db, OUTBOX_STORE, item);
        break;
      }
    }

    if (confirmed > 0) {
      await broadcast({ type: 'SYNC_COMPLETED', confirmed });
    }
  };

  if (navigator.locks && typeof navigator.locks.request === 'function') {
    await navigator.locks.request(LOCK_NAME, { mode: 'exclusive' }, execute);
  } else {
    await execute();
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

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'FLUSH_OUTBOX') {
    event.waitUntil(runFlush());
  } else if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
