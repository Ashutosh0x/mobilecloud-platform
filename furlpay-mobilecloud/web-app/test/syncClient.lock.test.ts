import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  __resetForTests,
  configureSyncClient,
  enqueueMutation,
  flushOutbox,
  getPendingCount,
} from '../src/syncClient';
import { setOnline } from './helpers';

describe('multi-tab Web Locks coordination', () => {
  beforeEach(() => {
    __resetForTests();
  });

  it('serializes two concurrent flushes on one lock — no duplicate upload of a queued payment', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let posts = 0;

    const fetchMock = vi.fn(async () => {
      inFlight += 1;
      posts += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inFlight -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ seq: 7, authoritative: false }),
      } as unknown as Response;
    });

    configureSyncClient({
      dbName: `furlpay_lock_${Math.random().toString(36).slice(2)}`,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Queue while offline so no automatic flush races the manual ones.
    setOnline(false);
    await enqueueMutation('PAYMENT_INTENT', { recipient: '@bob', amount_cents: 900 }, 0);
    expect(fetchMock).not.toHaveBeenCalled();

    // Two "tabs" (same shared lock) flush at the same instant.
    setOnline(true);
    const [first, second] = await Promise.all([flushOutbox(), flushOutbox()]);

    expect(posts).toBe(1); // exactly one upload for the single queued item
    expect(maxInFlight).toBe(1); // the lock prevented overlapping uploads
    expect(first.confirmed + second.confirmed).toBe(1);
    expect(await getPendingCount()).toBe(0);
  });
});
