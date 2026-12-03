import type { OutboxState } from './syncClient';

/** Financial-honesty badge labels — NEVER "Completed". */
export interface StateBadge {
  label: string;
  tone: 'queued' | 'relayed' | 'settled' | 'conflict';
}

const BADGES: Record<OutboxState, StateBadge> = {
  LOCAL_QUEUED: { label: 'Queued Locally', tone: 'queued' },
  SYNCING: { label: 'Relayed to Cloud Ledger', tone: 'relayed' },
  CLOUD_CONFIRMED: { label: 'Settled & Signed', tone: 'settled' },
  CONFLICT: { label: 'Needs Review', tone: 'conflict' },
};

export function outboxBadge(state: OutboxState): StateBadge {
  return BADGES[state];
}

/** True only when the Cloud Ledger has authoritatively confirmed the mutation. */
export function isSettled(state: OutboxState): boolean {
  return state === 'CLOUD_CONFIRMED';
}
