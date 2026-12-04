import type { OutboxMutation } from '../syncClient';
import { isSettled, outboxBadge } from '../badges';

export interface ActivityViewProps {
  outbox: OutboxMutation[];
  pendingCount: number;
  conflictCount: number;
  onFlush: () => Promise<unknown>;
  onRetry: (idempotencyKey: string) => Promise<void>;
  onDiscard: (idempotencyKey: string) => Promise<void>;
}

export function ActivityView({
  outbox,
  pendingCount,
  conflictCount,
  onFlush,
  onRetry,
  onDiscard,
}: ActivityViewProps) {
  return (
    <section className="view">
      <div className="view-head">
        <h2 className="view-title">Activity &amp; Sync Outbox Inspector</h2>
        <button className="btn" onClick={() => void onFlush()}>
          Flush now
        </button>
      </div>

      <div className="stat-row">
        <div className="stat">
          <span className="stat-value">{pendingCount}</span>
          <span className="stat-label">Queued</span>
        </div>
        <div className="stat">
          <span className="stat-value">{conflictCount}</span>
          <span className="stat-label">Needs review</span>
        </div>
        <div className="stat">
          <span className="stat-value">{outbox.length}</span>
          <span className="stat-label">Total records</span>
        </div>
      </div>

      <div className="card">
        {outbox.length === 0 ? (
          <p className="empty-state">Outbox is empty. All mutations are reconciled.</p>
        ) : (
          <table className="outbox-table">
            <thead>
              <tr>
                <th>Kind</th>
                <th>State</th>
                <th>Retries</th>
                <th>Base seq</th>
                <th>Created</th>
                <th>Idempotency key</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {outbox.map((item) => {
                const badge = outboxBadge(item.state);
                const settled = isSettled(item.state);
                return (
                  <tr
                    key={item.idempotency_key}
                    data-settled={settled}
                    className={settled ? 'outbox-row outbox-row--settled' : 'outbox-row'}
                  >
                    <td>{item.kind}</td>
                    <td>
                      <span className={`badge badge--${badge.tone}`}>{badge.label}</span>
                      {item.last_error && <span className="muted"> {item.last_error}</span>}
                    </td>
                    <td>{item.retry_count}</td>
                    <td>#{item.base_seq}</td>
                    <td>{new Date(item.created_at).toLocaleTimeString()}</td>
                    <td className="mono">{item.idempotency_key.slice(0, 8)}…</td>
                    <td>
                      {item.state === 'CONFLICT' ? (
                        <span className="row-actions">
                          <button
                            className="btn btn--small"
                            onClick={() => void onRetry(item.idempotency_key)}
                          >
                            Retry
                          </button>
                          <button
                            className="btn btn--small btn--danger"
                            onClick={() => void onDiscard(item.idempotency_key)}
                          >
                            Discard
                          </button>
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
