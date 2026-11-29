"use client";

import { useCallback, useEffect, useState } from "react";
import { request, useCloud } from "@/lib/store";
import { Icon } from "@/components/Icons";

/**
 * Notification preferences, backed by `GET/PATCH /api/notification-preferences`.
 *
 * The toggles control the OPTIONAL categories only. Security notifications
 * (suspicious sign-ins, firewall blocks, password changes) are always
 * delivered and always persisted — they have no toggle anywhere, because
 * muting them would be muting the alarm.
 */

type Preferences = {
  sessions: boolean;
  passkeys: boolean;
  twofactor: boolean;
  tokens: boolean;
  webhooks: boolean;
  system: boolean;
  security: boolean;
};

const CATEGORIES: { key: keyof Omit<Preferences, "security">; label: string; detail: string }[] = [
  { key: "sessions", label: "Sign-ins and sessions", detail: "A new session, a sign-in from another device, a revocation." },
  { key: "passkeys", label: "Passkey activity", detail: "A passkey is registered, renamed, or removed." },
  { key: "twofactor", label: "Two-factor authentication", detail: "2FA enabled or disabled, recovery codes regenerated or used." },
  { key: "tokens", label: "API token activity", detail: "A personal access token is created or revoked." },
  { key: "webhooks", label: "Webhook failures", detail: "A delivery exhausts its retries permanently." },
  { key: "system", label: "General system activity", detail: "Deployments and other account-level events." },
];

export function NotificationPreferences() {
  const { setToast } = useCloud();
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPrefs((await request("notification-preferences")) as Preferences);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load notification preferences");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggle(key: keyof Omit<Preferences, "security">, current: boolean) {
    setBusy(key);
    setError(null);
    try {
      const next = (await request("notification-preferences", {
        method: "PATCH",
        body: JSON.stringify({ [key]: !current }),
      })) as Preferences;
      setPrefs(next);
      setToast("Notification preferences saved.");
    } catch (caught) {
      setToast(caught instanceof Error ? caught.message : "Could not save the preference");
    } finally {
      setBusy(null);
    }
  }

  return (
    <article className="panel">
      <div className="panel-head">
        <h3><Icon name="bell" size={18} /> Notification preferences</h3>
      </div>
      {error && <p className="banner bad" role="alert">{error}</p>}
      {prefs === null && <div className="skeleton" aria-label="Loading notification preferences" />}
      {prefs !== null && (
        <>
          {CATEGORIES.map(({ key, label, detail }) => (
            <div key={key} className="toggle">
              <div><b>{label}</b><div className="sub">{detail}</div></div>
              <button
                className={prefs[key] ? "primary" : "ghost"}
                type="button"
                disabled={busy === key}
                aria-pressed={prefs[key]}
                onClick={() => void toggle(key, prefs[key])}
              >
                {prefs[key] ? "On" : "Off"}
              </button>
            </div>
          ))}
          <div className="toggle">
            <div>
              <b>Security alerts</b>
              <div className="sub">
                Suspicious sign-ins, firewall blocks, and password changes are always delivered and always stored.
                They cannot be muted.
              </div>
            </div>
            <span className="badge ok">always on</span>
          </div>
          <p className="sub">
            Toggles control the notification feed only — the security audit log keeps recording every event regardless.
            These preferences cover in-app notifications; email and push delivery are not configured on this server, so
            nothing is sent beyond it.
          </p>
        </>
      )}
    </article>
  );
}
