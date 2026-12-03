import { describe, it, expect } from 'vitest';
import { derivePlaneState, describePlaneState } from '../src/syncClient';

describe('plane-state derivation — the four operating modes (Report §2.1)', () => {
  it('offline → LOCAL_FIRST_QUEUE', () => {
    expect(derivePlaneState({ online: false, pcHealthy: true, pendingCount: 3 })).toBe(
      'LOCAL_FIRST_QUEUE',
    );
  });

  it('online + PC healthy → PC_PRIMARY_SYNCED', () => {
    expect(derivePlaneState({ online: true, pcHealthy: true, pendingCount: 0 })).toBe(
      'PC_PRIMARY_SYNCED',
    );
  });

  it('online + PC down → MOBILE_FAILOVER_ACTIVE', () => {
    expect(derivePlaneState({ online: true, pcHealthy: false, pendingCount: 0 })).toBe(
      'MOBILE_FAILOVER_ACTIVE',
    );
  });

  it('online + PC primary + mobile offline → PC_ACTIVE_MOBILE_OFFLINE', () => {
    expect(
      derivePlaneState({ online: true, pcHealthy: true, mobileHealthy: false, pendingCount: 0 }),
    ).toBe('PC_ACTIVE_MOBILE_OFFLINE');
  });
});

describe('pill label mapping — financial honesty (Report §5.1)', () => {
  it('maps each plane state to its honest label', () => {
    expect(describePlaneState('PC_PRIMARY_SYNCED', 0)).toBe('PC Primary • Synced');
    expect(describePlaneState('PC_ACTIVE_MOBILE_OFFLINE', 0)).toBe('PC Primary • Mobile Offline');
    expect(describePlaneState('MOBILE_FAILOVER_ACTIVE', 0)).toBe('Mobile Edge Failover');
    expect(describePlaneState('LOCAL_FIRST_QUEUE', 3)).toBe('Offline • 3 Queued');
  });

  it('shows "Catching Up..." while replaying missed deltas after reconnect', () => {
    expect(describePlaneState('PC_PRIMARY_SYNCED', 5, true)).toBe('Catching Up...');
  });

  it('never advertises "Completed" for offline financial intents', () => {
    const label = describePlaneState('LOCAL_FIRST_QUEUE', 2);
    expect(label).not.toMatch(/completed/i);
    expect(label).toBe('Offline • 2 Queued');
  });
});
