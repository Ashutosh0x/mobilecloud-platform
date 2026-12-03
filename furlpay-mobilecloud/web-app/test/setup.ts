import 'fake-indexeddb/auto';
import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

/* ---------------------------------------------------------------------------
 * BroadcastChannel polyfill — jsdom does not implement the Broadcast Channel API.
 * Delivery is synchronous in-process so cross-tab tests are deterministic.
 * ------------------------------------------------------------------------- */
class InMemoryBroadcastChannel {
  static readonly registry = new Map<string, Set<InMemoryBroadcastChannel>>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  private readonly listeners = new Set<(event: MessageEvent) => void>();

  constructor(readonly name: string) {
    let set = InMemoryBroadcastChannel.registry.get(name);
    if (!set) {
      set = new Set();
      InMemoryBroadcastChannel.registry.set(name, set);
    }
    set.add(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (type === 'message') this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (type === 'message') this.listeners.delete(listener);
  }

  postMessage(data: unknown): void {
    const event = { data } as MessageEvent;
    const set = InMemoryBroadcastChannel.registry.get(this.name);
    if (!set) return;
    for (const peer of set) {
      if (peer === this) continue;
      peer.listeners.forEach((listener) => listener(event));
      peer.onmessage?.(event);
    }
  }

  close(): void {
    InMemoryBroadcastChannel.registry.get(this.name)?.delete(this);
  }
}
(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = InMemoryBroadcastChannel;

/* ---------------------------------------------------------------------------
 * Web Locks polyfill — jsdom does not implement the Web Locks API. This is a real
 * exclusive-lock queue shared process-wide, so two concurrent `request()` calls on
 * the same name genuinely serialize (used to prove multi-tab flush coordination).
 * ------------------------------------------------------------------------- */
interface LockLike {
  name: string;
  mode: string;
}

function createLockManager(): unknown {
  const tails = new Map<string, Promise<unknown>>();
  return {
    request(
      name: string,
      optionsOrCallback: unknown,
      maybeCallback?: unknown,
    ): Promise<unknown> {
      const callback = (
        typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback
      ) as (lock: LockLike) => unknown;
      const previous = tails.get(name) ?? Promise.resolve();
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      tails.set(name, previous.then(() => held));
      const run = previous.then(() => Promise.resolve(callback({ name, mode: 'exclusive' })));
      return run.finally(() => release());
    },
    query(): Promise<{ held: LockLike[]; pending: LockLike[] }> {
      return Promise.resolve({ held: [], pending: [] });
    },
  };
}

if (!('locks' in navigator)) {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: createLockManager(),
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
