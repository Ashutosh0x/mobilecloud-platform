import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  __resetForTests,
  configureSyncClient,
  enqueueMutation,
  getPendingCount,
  getSnapshot,
  subscribe,
} from '../src/syncClient';
import { setOnline, until } from './helpers';

function uniqueDbName(): string {
  return `furlpay_test_${Math.random().toString(36).slice(2)}`;
}

describe('offline queue persistence (IndexedDB outbox)', () => {
  beforeEach(() => {
    __resetForTests();
  });

  it('enqueues a payment intent while offline, then flushes it on the "online" event', async () => {
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ seq: 42, authoritative: false }),
        }) as unknown as Response,
    );
    configureSyncClient({ dbName: uniqueDbName(), fetchImpl: fetchMock as unknown as typeof fetch });

    setOnline(false);
    const record = await enqueueMutation('PAYMENT_INTENT', {
      recipient: '@ada',
      amount_cents: 500,
    });

    expect(record.state).toBe('LOCAL_QUEUED');
    expect(await getPendingCount()).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();

    const listener = vi.fn();
    subscribe(listener);

    setOnline(true);
    window.dispatchEvent(new Event('online'));

    await until(async () => (await getPendingCount()) === 0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const snapshot = await getSnapshot();
    expect(snapshot.outbox[0]?.state).toBe('CLOUD_CONFIRMED');
    expect(snapshot.lastSeq).toBe(42);
    expect(snapshot.lastSyncedAt).not.toBeNull();

    // The mutation body carries the immutable idempotency key + origin node.
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://edge.furlpay.example/api/v1/mutations');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.idempotency_key).toBe(record.idempotency_key);
    expect(body.origin_node).toBe('web-pwa');
  });
});
