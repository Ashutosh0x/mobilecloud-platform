import { useState } from 'react';
import { StatusHeader } from './components/StatusHeader';
import { OverviewView } from './components/OverviewView';
import { SendView } from './components/SendView';
import { ActivityView } from './components/ActivityView';
import { FleetOpsView } from './components/FleetOpsView';
import { useSyncClient } from './hooks/useSyncClient';

type Tab = 'overview' | 'send' | 'activity' | 'fleet';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'send', label: 'Send / Pay' },
  { id: 'activity', label: 'Activity' },
  { id: 'fleet', label: 'Fleet Ops' },
];

export function App() {
  const sync = useSyncClient();
  const [tab, setTab] = useState<Tab>('overview');

  return (
    <div className="app-shell">
      <StatusHeader
        state={sync.state}
        pendingCount={sync.pendingCount}
        lastSeq={sync.lastSeq}
        lastSyncedAt={sync.lastSyncedAt}
        catchingUp={sync.catchingUp}
      />

      <nav className="tabs" aria-label="Primary">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab ${tab === t.id ? 'tab--active' : ''}`}
            aria-current={tab === t.id}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.id === 'activity' && sync.pendingCount > 0 && (
              <span className="tab-badge">{sync.pendingCount}</span>
            )}
          </button>
        ))}
      </nav>

      <main className="content">
        {tab === 'overview' && (
          <OverviewView
            online={sync.online}
            lastSyncedAt={sync.lastSyncedAt}
            socketStatus={sync.socketStatus}
            onRetrySync={sync.retrySync}
          />
        )}
        {tab === 'send' && <SendView online={sync.online} outbox={sync.outbox} onEnqueue={sync.enqueue} />}
        {tab === 'activity' && (
          <ActivityView
            outbox={sync.outbox}
            pendingCount={sync.pendingCount}
            conflictCount={sync.conflictCount}
            onFlush={sync.flush}
            onRetry={sync.retryMutation}
            onDiscard={sync.discardMutation}
          />
        )}
        {tab === 'fleet' && (
          <FleetOpsView
            fleet={sync.fleet}
            pendingCount={sync.pendingCount}
            lastSeq={sync.lastSeq}
            pcAgentUrl={sync.pcAgentUrl}
            onPcAgentUrlChange={sync.setPcAgentUrl}
            onDrain={sync.drainPc}
          />
        )}
      </main>
    </div>
  );
}
