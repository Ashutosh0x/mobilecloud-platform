import { useMemo, useState } from 'react';
import type { OutboxMutation } from '../syncClient';
import { outboxBadge } from '../badges';

export interface SendViewProps {
  online: boolean;
  outbox: OutboxMutation[];
  onEnqueue: (kind: string, payload: unknown) => Promise<OutboxMutation>;
}

interface PaymentPayload {
  recipient?: string;
  amount_cents?: number;
  currency?: string;
}

function formatCents(cents: number, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

export function SendView({ online, outbox, onEnqueue }: SendViewProps) {
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [submitting, setSubmitting] = useState(false);

  const intents = useMemo(
    () => outbox.filter((m) => m.kind === 'PAYMENT_INTENT'),
    [outbox],
  );

  const canSubmit = recipient.trim().length > 0 && Number(amount) > 0 && !submitting;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await onEnqueue('PAYMENT_INTENT', {
        recipient: recipient.trim(),
        amount_cents: Math.round(Number(amount) * 100),
        currency,
      });
      setRecipient('');
      setAmount('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="view">
      <h2 className="view-title">Send / Pay Intent</h2>

      <div className="card">
        <p className="honesty-note">
          {online
            ? 'Sent to the Cloud Ledger for authoritative settlement. The badge below stays honest until the ledger signs it.'
            : 'Offline: this intent is queued locally as an idempotent request and relayed when connectivity returns. It is never shown as “Completed” offline.'}
        </p>

        <div className="field-grid">
          <label className="field">
            <span>Recipient handle</span>
            <input
              type="text"
              value={recipient}
              placeholder="@handle or address"
              onChange={(e) => setRecipient(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Amount</span>
            <input
              type="number"
              min="0"
              step="0.01"
              value={amount}
              placeholder="0.00"
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <label className="field field--narrow">
            <span>Currency</span>
            <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
              <option value="USD">USD</option>
              <option value="EUR">EUR</option>
              <option value="GBP">GBP</option>
              <option value="USDC">USDC</option>
            </select>
          </label>
        </div>

        <button className="btn btn--primary" disabled={!canSubmit} onClick={() => void submit()}>
          {online ? 'Send via Cloud Ledger' : 'Queue Offline Intent'}
        </button>
      </div>

      <div className="card">
        <h3 className="card-title">Payment intents</h3>
        {intents.length === 0 ? (
          <p className="empty-state">No payment intents yet.</p>
        ) : (
          <ul className="intent-list">
            {intents.map((intent) => {
              const payload = (intent.payload ?? {}) as PaymentPayload;
              const badge = outboxBadge(intent.state);
              return (
                <li key={intent.idempotency_key} className="intent-row">
                  <div className="intent-main">
                    <span className="intent-recipient">{payload.recipient ?? 'Unknown recipient'}</span>
                    <span className="intent-amount">
                      {typeof payload.amount_cents === 'number'
                        ? formatCents(payload.amount_cents, payload.currency)
                        : '—'}
                    </span>
                  </div>
                  <div className="intent-meta">
                    <span className={`badge badge--${badge.tone}`}>{badge.label}</span>
                    <span className="muted">Key {intent.idempotency_key.slice(0, 8)}…</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
