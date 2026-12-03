import { describePlaneState, type PlaneState } from '../syncClient';

const TONE: Record<PlaneState, string> = {
  PC_PRIMARY_SYNCED: 'synced',
  PC_ACTIVE_MOBILE_OFFLINE: 'pc-only',
  MOBILE_FAILOVER_ACTIVE: 'failover',
  LOCAL_FIRST_QUEUE: 'offline',
};

export interface StatusHeaderProps {
  state: PlaneState;
  pendingCount: number;
  lastSeq: number;
  lastSyncedAt: number | null;
  catchingUp?: boolean;
}

export function StatusHeader({
  state,
  pendingCount,
  lastSeq,
  lastSyncedAt,
  catchingUp = false,
}: StatusHeaderProps) {
  const label = describePlaneState(state, pendingCount, catchingUp);
  const tone = catchingUp ? 'catching' : TONE[state];

  return (
    <header className="status-bar">
      <div className="brand">
        <span className="brand-mark">FurlPay</span>
        <span className="brand-sub">MobileCloud</span>
      </div>
      <div
        className={`pill pill--${tone}`}
        data-state={state}
        data-catching-up={catchingUp}
        role="status"
        aria-live="polite"
      >
        <span className="pill-dot" aria-hidden="true" />
        <span className="pill-label">{label}</span>
      </div>
      <div className="status-meta">
        <span className="meta-item">Cursor #{lastSeq}</span>
        <span className="meta-item">
          {lastSyncedAt
            ? `Last cloud sync ${new Date(lastSyncedAt).toLocaleTimeString()}`
            : 'No cloud sync yet'}
        </span>
        {pendingCount > 0 && <span className="meta-item meta-item--warn">{pendingCount} pending</span>}
      </div>
    </header>
  );
}
