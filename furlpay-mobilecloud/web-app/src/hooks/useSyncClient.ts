import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FurlPaySyncSocket,
  derivePlaneState,
  describePlaneState,
  discardMutation,
  enqueueMutation,
  flushOutbox,
  getSnapshot,
  retryMutation,
  subscribe,
  type FlushResult,
  type OutboxMutation,
  type PlaneState,
  type SocketStatus,
  type SyncSnapshot,
} from '../syncClient';
import {
  DEFAULT_EDGE_HEALTH_URL,
  DEFAULT_PC_AGENT_URL,
  drainPcNode,
  fetchFleetHealth,
  type DrainResult,
  type FleetHealth,
} from '../fleetOps';
import { requestServiceWorkerFlush } from '../registerSW';

const EMPTY_SNAPSHOT: SyncSnapshot = {
  pendingCount: 0,
  conflictCount: 0,
  lastSeq: 0,
  lastSyncedAt: null,
  outbox: [],
};

const DISCONNECTED: SocketStatus = { connected: false, reconnectExhausted: false };

export interface UseSyncClientOptions {
  edgeHealthUrl?: string;
  pcAgentUrl?: string;
  healthPollMs?: number;
}

export interface UseSyncClientResult {
  state: PlaneState;
  pillLabel: string;
  online: boolean;
  pendingCount: number;
  conflictCount: number;
  lastSeq: number;
  headSeq: number;
  catchingUp: boolean;
  lastSyncedAt: number | null;
  outbox: OutboxMutation[];
  fleet: FleetHealth | null;
  pcAgentUrl: string;
  setPcAgentUrl: (url: string) => void;
  socketStatus: SocketStatus;
  enqueue: (kind: string, payload: unknown) => Promise<OutboxMutation>;
  flush: () => Promise<FlushResult>;
  refresh: () => Promise<void>;
  drainPc: () => Promise<DrainResult>;
  retrySync: () => void;
  retryMutation: (idempotencyKey: string) => Promise<void>;
  discardMutation: (idempotencyKey: string) => Promise<void>;
}

/** React binding over src/syncClient.ts — real outbox, real plane state, no mock data. */
export function useSyncClient(options: UseSyncClientOptions = {}): UseSyncClientResult {
  const edgeHealthUrl = options.edgeHealthUrl ?? DEFAULT_EDGE_HEALTH_URL;
  const healthPollMs = options.healthPollMs ?? 5000;

  const [online, setOnlineState] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  );
  const [snapshot, setSnapshot] = useState<SyncSnapshot>(EMPTY_SNAPSHOT);
  const [fleet, setFleet] = useState<FleetHealth | null>(null);
  const [headSeq, setHeadSeq] = useState(0);
  const [pcAgentUrl, setPcAgentUrl] = useState(options.pcAgentUrl ?? DEFAULT_PC_AGENT_URL);
  const [socketStatus, setSocketStatus] = useState<SocketStatus>(DISCONNECTED);
  const socketRef = useRef<FurlPaySyncSocket | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    setSnapshot(await getSnapshot());
  }, []);

  useEffect(() => {
    void refresh();
    const unsubscribe = subscribe(() => {
      void refresh();
    });
    const onOnline = (): void => {
      setOnlineState(true);
      void refresh();
    };
    const onOffline = (): void => {
      setOnlineState(false);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      unsubscribe();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [refresh]);

  useEffect(() => {
    let alive = true;
    const poll = async (): Promise<void> => {
      try {
        const health = await fetchFleetHealth(edgeHealthUrl);
        if (!alive) return;
        setFleet(health);
        if (typeof health.headSeq === 'number') setHeadSeq(health.headSeq);
      } catch {
        if (alive) setFleet(null);
      }
    };
    void poll();
    const id = setInterval(() => void poll(), healthPollMs);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [edgeHealthUrl, healthPollMs]);

  useEffect(() => {
    const socket = new FurlPaySyncSocket({
      onDeltas: (_events, head) => {
        setHeadSeq(head);
        void refresh();
      },
      onCaughtUp: (head) => {
        setHeadSeq(head);
        void refresh();
      },
      onAck: () => void refresh(),
      onLive: () => void refresh(),
      onStatusChange: (status) => setSocketStatus(status),
    });
    socketRef.current = socket;
    void socket.connect();
    return () => {
      socketRef.current = null;
      socket.close();
    };
  }, [refresh]);

  const pcHealthy = fleet ? fleet.pc.status === 'online' : true;
  const mobileHealthy = fleet ? fleet.android.status === 'online' : true;

  const state = useMemo(
    () =>
      derivePlaneState({
        online,
        pcHealthy,
        mobileHealthy,
        pendingCount: snapshot.pendingCount,
      }),
    [online, pcHealthy, mobileHealthy, snapshot.pendingCount],
  );

  const catchingUp = online && headSeq > snapshot.lastSeq;
  const pillLabel = describePlaneState(state, snapshot.pendingCount, catchingUp);

  const enqueue = useCallback(
    async (kind: string, payload: unknown): Promise<OutboxMutation> => {
      const record = await enqueueMutation(kind, payload);
      await refresh();
      void requestServiceWorkerFlush();
      return record;
    },
    [refresh],
  );

  const flush = useCallback(async (): Promise<FlushResult> => {
    const result = await flushOutbox();
    await refresh();
    return result;
  }, [refresh]);

  const retrySync = useCallback((): void => {
    socketRef.current?.retry();
  }, []);

  const retryConflict = useCallback(
    async (idempotencyKey: string): Promise<void> => {
      await retryMutation(idempotencyKey);
      await refresh();
    },
    [refresh],
  );

  const discardConflict = useCallback(
    async (idempotencyKey: string): Promise<void> => {
      await discardMutation(idempotencyKey);
      await refresh();
    },
    [refresh],
  );

  const drainPc = useCallback((): Promise<DrainResult> => drainPcNode(pcAgentUrl), [pcAgentUrl]);

  return {
    state,
    pillLabel,
    online,
    pendingCount: snapshot.pendingCount,
    conflictCount: snapshot.conflictCount,
    lastSeq: snapshot.lastSeq,
    headSeq,
    catchingUp,
    lastSyncedAt: snapshot.lastSyncedAt,
    outbox: snapshot.outbox,
    fleet,
    pcAgentUrl,
    setPcAgentUrl,
    socketStatus,
    enqueue,
    flush,
    refresh,
    drainPc,
    retrySync,
    retryMutation: retryConflict,
    discardMutation: discardConflict,
  };
}
