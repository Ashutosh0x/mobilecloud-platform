import { useState } from 'react';
import type { DrainResult, FleetHealth, NodeStatus } from '../fleetOps';

export interface FleetOpsViewProps {
  fleet: FleetHealth | null;
  pendingCount: number;
  lastSeq: number;
  pcAgentUrl: string;
  onPcAgentUrlChange: (url: string) => void;
  onDrain: () => Promise<DrainResult>;
}

const STATUS_CLASS: Record<NodeStatus, string> = {
  online: 'node--online',
  offline: 'node--offline',
  draining: 'node--draining',
  catching_up: 'node--catching',
  unknown: 'node--unknown',
};

function NodeCard({ title, status, detail }: { title: string; status: NodeStatus; detail?: string }) {
  return (
    <div className={`card node-card ${STATUS_CLASS[status]}`}>
      <h3 className="card-title">{title}</h3>
      <p className="node-status">{status.replace('_', ' ').toUpperCase()}</p>
      {detail && <p className="muted">{detail}</p>}
    </div>
  );
}

export function FleetOpsView({
  fleet,
  pendingCount,
  lastSeq,
  pcAgentUrl,
  onPcAgentUrlChange,
  onDrain,
}: FleetOpsViewProps) {
  const [draining, setDraining] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const drain = async (): Promise<void> => {
    setDraining(true);
    setResult(null);
    try {
      const res = await onDrain();
      setResult(
        res.ok
          ? `PC node draining — /healthz now returns 503 while localSeq catches up to headSeq. Traffic shifts to the Android edge node.`
          : `Drain request returned HTTP ${res.status}.`,
      );
    } catch (error) {
      setResult(`Drain request failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setDraining(false);
    }
  };

  return (
    <section className="view">
      <h2 className="view-title">MobileCloud Fleet Ops Console</h2>

      <div className="node-grid">
        <NodeCard
          title="Windows 11 Primary PC"
          status={fleet?.pc.status ?? 'unknown'}
          detail={fleet ? `Reported ${new Date(fleet.fetchedAt).toLocaleTimeString()}` : 'Edge health unreachable'}
        />
        <NodeCard
          title="Android Secondary Edge Node"
          status={fleet?.android.status ?? 'unknown'}
          detail={fleet?.headSeq != null ? `Coordinator head seq #${fleet.headSeq}` : undefined}
        />
      </div>

      <div className="card">
        <h3 className="card-title">Cluster matrix</h3>
        <ul className="matrix">
          <li>
            <span>Local sync cursor</span>
            <span>#{lastSeq}</span>
          </li>
          <li>
            <span>Cloud coordinator head</span>
            <span>{fleet?.headSeq != null ? `#${fleet.headSeq}` : 'unknown'}</span>
          </li>
          <li>
            <span>Pending outbox</span>
            <span>{pendingCount}</span>
          </li>
        </ul>
      </div>

      <div className="card">
        <h3 className="card-title">Planned maintenance</h3>
        <p className="muted">
          Drain the PC before Windows Update reboots it. The node returns 503
          <code> {"{status:\"draining\"}"} </code> while it flushes and waits for
          <code> localSeq == headSeq</code>, letting Cloudflare shift users to the Android node.
        </p>

        <label className="field">
          <span>PC agent base URL</span>
          <input
            type="text"
            value={pcAgentUrl}
            onChange={(e) => onPcAgentUrlChange(e.target.value)}
            placeholder="http://127.0.0.1:8080"
          />
        </label>

        <button className="btn btn--danger" disabled={draining} onClick={() => void drain()}>
          {draining ? 'Draining…' : 'Drain PC Node'}
        </button>

        {result && <div className="notice">{result}</div>}
      </div>
    </section>
  );
}
