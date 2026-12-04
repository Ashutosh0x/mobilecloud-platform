import { useEffect, useState } from 'react';
import {
  fetchBalances,
  getCachedBalances,
  type CachedBalances,
  type SocketStatus,
} from '../syncClient';

export interface OverviewViewProps {
  online: boolean;
  lastSyncedAt: number | null;
  socketStatus: SocketStatus;
  onRetrySync: () => void;
}

function formatCents(cents: number, currency: string): string {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
}

function socketLabel(status: SocketStatus): string {
  if (status.connected) return 'Sync socket connected — new deltas stream live.';
  if (status.reconnectExhausted) return 'Sync socket gave up reconnecting.';
  return 'Sync socket reconnecting…';
}

export function OverviewView({
  online,
  lastSyncedAt,
  socketStatus,
  onRetrySync,
}: OverviewViewProps) {
  const [balances, setBalances] = useState<CachedBalances | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const cached = await getCachedBalances();
      if (alive && cached) setBalances(cached);

      if (!online) {
        if (alive) setNotice('Offline — showing the last cached balances until the Cloud Ledger is reachable.');
        return;
      }
      try {
        const fresh = await fetchBalances();
        if (alive) {
          setBalances(fresh);
          setNotice(null);
        }
      } catch {
        if (alive) setNotice('Cloud ledger unreachable — showing the last cached balances.');
      }
    })();
    return () => {
      alive = false;
    };
  }, [online]);

  return (
    <section className="view">
      <h2 className="view-title">Overview &amp; Cached Balances</h2>

      <div className="card balance-card">
        {balances ? (
          <>
            <div className="balance-main">
              <span className="balance-label">Available</span>
              <span className="balance-value">
                {formatCents(balances.available_cents, balances.currency)}
              </span>
            </div>
            <div className="balance-sub">
              <span>Pending settlement: {formatCents(balances.pending_cents, balances.currency)}</span>
              <span>Authoritative seq #{balances.authoritative_seq}</span>
            </div>
            <p className="timestamp">
              Cloud-authoritative as of {new Date(balances.updated_at).toLocaleString()}
            </p>
          </>
        ) : (
          <p className="empty-state">
            No cached balances available yet. Connect to the Cloud Ledger to load your balance —
            values are never fabricated offline.
          </p>
        )}
      </div>

      <div className="card">
        <h3 className="card-title">Sync freshness</h3>
        <p className="timestamp">
          {lastSyncedAt
            ? `Last authoritative sync at ${new Date(lastSyncedAt).toLocaleString()}`
            : 'No authoritative sync recorded on this device yet.'}
        </p>
        <p className="muted">
          {online ? 'Connected — new deltas stream live from the Sync Coordinator.' : 'Offline — mutations are queued locally and replayed on reconnect.'}
        </p>
        <p className="muted" data-socket-connected={socketStatus.connected}>
          {socketLabel(socketStatus)}
        </p>
        {socketStatus.reconnectExhausted && (
          <button className="btn" onClick={onRetrySync}>
            Reconnect
          </button>
        )}
      </div>

      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}
