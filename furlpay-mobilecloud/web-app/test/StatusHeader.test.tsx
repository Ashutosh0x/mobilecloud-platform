import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusHeader } from '../src/components/StatusHeader';

describe('StatusHeader pill reflects plane state', () => {
  it('renders PC Primary • Synced', () => {
    render(
      <StatusHeader state="PC_PRIMARY_SYNCED" pendingCount={0} lastSeq={42} lastSyncedAt={Date.now()} />,
    );
    expect(screen.getByText('PC Primary • Synced')).toBeInTheDocument();
    expect(screen.getByText('Cursor #42')).toBeInTheDocument();
  });

  it('renders Mobile Edge Failover', () => {
    render(
      <StatusHeader state="MOBILE_FAILOVER_ACTIVE" pendingCount={0} lastSeq={99} lastSyncedAt={null} />,
    );
    expect(screen.getByText('Mobile Edge Failover')).toBeInTheDocument();
  });

  it('renders Offline • X Queued with the real pending count', () => {
    render(
      <StatusHeader state="LOCAL_FIRST_QUEUE" pendingCount={3} lastSeq={10} lastSyncedAt={null} />,
    );
    expect(screen.getByText('Offline • 3 Queued')).toBeInTheDocument();
    expect(screen.getByText('3 pending')).toBeInTheDocument();
  });

  it('renders Catching Up... during replay', () => {
    render(
      <StatusHeader
        state="PC_PRIMARY_SYNCED"
        pendingCount={2}
        lastSeq={100}
        lastSyncedAt={null}
        catchingUp
      />,
    );
    expect(screen.getByText('Catching Up...')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAttribute('data-catching-up', 'true');
  });
});
