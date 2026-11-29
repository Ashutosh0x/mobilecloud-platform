"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { request, useCloud } from "@/lib/store";
import { Icon } from "@/components/Icons";
import { Copy as CopyIcon } from "@phosphor-icons/react";

/**
 * The two-factor authentication panel, shared by Settings.
 *
 * The flow is the standard TOTP enrollment: password confirmation, QR scan
 * (or manual secret entry), first code verified server-side, then recovery
 * codes shown exactly once. Nothing here fakes a state — every status comes
 * from `GET auth/totp/status`, which reads the stored enrollment.
 */

type TotpStatus = {
  enabled: boolean;
  label: string | null;
  confirmedAt: number | null;
  lastVerifiedAt: number | null;
  recoveryRemaining: number;
  pending: boolean;
};

type Enrollment = {
  uri: string;
  secret: string;
  displaySecret: string;
  qrDataUrl: string;
};

const CONFIRM_PASSWORD_NOTE = "Your password is required because this changes how your account signs in.";

export function TotpPanel() {
  const { setToast } = useCloud();
  const [status, setStatus] = useState<TotpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Enrollment state
  const [step, setStep] = useState<"idle" | "password" | "scan" | "recovery">("idle");
  const [password, setPassword] = useState("");
  const [label, setLabel] = useState("");
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [recoveryPassword, setRecoveryPassword] = useState("");
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = (await request("auth/totp/status")) as TotpStatus;
      setStatus(next);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load two-factor status");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function reset() {
    setStep("idle");
    setPassword("");
    setLabel("");
    setEnrollment(null);
    setCode("");
    setRecoveryPassword("");
  }

  async function beginEnrollment() {
    setBusy(true);
    setError(null);
    try {
      const result = (await request("auth/totp/enroll", {
        method: "POST",
        body: JSON.stringify({ password, label: label.trim() }),
      })) as Enrollment;
      setEnrollment(result);
      setStep("scan");
      setPassword("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start the setup");
    } finally {
      setBusy(false);
    }
  }

  async function confirmEnrollment(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = (await request("auth/totp/confirm", {
        method: "POST",
        body: JSON.stringify({ code: code.trim() }),
      })) as { enabled: boolean; recoveryCodes: string[] };
      setRecoveryCodes(result.recoveryCodes);
      setStep("recovery");
      setEnrollment(null);
      setCode("");
      setToast("Two-factor authentication is enabled.");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not verify the code");
    } finally {
      setBusy(false);
    }
  }

  async function disableTwoFactor() {
    if (!window.confirm("Disable two-factor authentication? Your authenticator and all recovery codes stop working, and password-only sign-in returns.")) return;
    setBusy(true);
    setError(null);
    try {
      await request("auth/totp/disable", { method: "POST", body: JSON.stringify({ password }) });
      setToast("Two-factor authentication disabled.");
      reset();
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not disable two-factor authentication");
    } finally {
      setBusy(false);
    }
  }

  async function regenerateRecoveryCodes() {
    if (!window.confirm("Regenerate recovery codes? Every previously issued code stops working.")) return;
    setBusy(true);
    setError(null);
    try {
      const result = (await request("auth/totp/recovery/regenerate", {
        method: "POST",
        body: JSON.stringify({ password: recoveryPassword }),
      })) as { recoveryCodes: string[] };
      setRecoveryCodes(result.recoveryCodes);
      setStep("recovery");
      setRecoveryPassword("");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not regenerate the recovery codes");
    } finally {
      setBusy(false);
    }
  }

  async function copy(text: string, tag: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(tag);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setToast("Copy failed — select the text and copy it manually.");
    }
  }

  function downloadRecoveryCodes() {
    const text = [
      "MobileCloud recovery codes",
      `Generated ${new Date().toLocaleString()}`,
      "Each code works once as a sign-in replacement for your authenticator.",
      "",
      ...recoveryCodes,
    ].join("\n");
    const blob = new Blob([text], { type: "text/plain" });
    const anchor = document.createElement("a");
    anchor.href = URL.createObjectURL(blob);
    anchor.download = "mobilecloud-recovery-codes.txt";
    anchor.click();
    URL.revokeObjectURL(anchor.href);
  }

  return (
    <article className="panel">
      <div className="panel-head">
        <h3><Icon name="shield" size={18} /> Two-factor authentication</h3>
        {status && <span className={`badge ${status.enabled ? "ok" : "warn"}`}>{status.enabled ? "Enabled" : "Disabled"}</span>}
      </div>

      {error && <p className="banner bad" role="alert">{error}</p>}
      {status === null && <div className="skeleton" aria-label="Loading two-factor status" />}

      {status && !status.enabled && step === "idle" && !status.pending && (
        <>
          <p className="sub">
            Add a second factor with any standard authenticator app — Google Authenticator, Microsoft Authenticator,
            Authy, 1Password, Bitwarden, KeePassXC. Scan a QR code, confirm one code, and password sign-ins will ask for
            a six-digit code from then on.
          </p>
          <form className="form-row" onSubmit={(event) => { event.preventDefault(); void beginEnrollment(); }}>
            <input
              aria-label="Account password"
              type="password"
              placeholder="Confirm your password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              autoComplete="current-password"
            />
            <input
              aria-label="Authenticator label"
              placeholder="Label (optional): My phone"
              value={label}
              maxLength={80}
              onChange={(event) => setLabel(event.target.value)}
            />
            <button className="primary" type="submit" disabled={busy}>
              {busy ? "Starting…" : "Set up authenticator"}
            </button>
          </form>
          <p className="sub">{CONFIRM_PASSWORD_NOTE}</p>
        </>
      )}

      {status && status.pending && step === "idle" && (
        <>
          <p className="banner">An authenticator setup was started but not confirmed. Finish it below, or start over.</p>
          <form className="form-row" onSubmit={(event) => { event.preventDefault(); void beginEnrollment(); }}>
            <input
              aria-label="Account password"
              type="password"
              placeholder="Confirm your password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              autoComplete="current-password"
            />
            <button className="primary" type="submit" disabled={busy}>Restart setup</button>
          </form>
        </>
      )}

      {step === "scan" && enrollment && (
        <>
          <p className="sub">Scan this QR code with your authenticator app, then enter the six-digit code it shows.</p>
          <div className="totp-enroll">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="totp-qr" src={enrollment.qrDataUrl} alt="QR code with the authenticator provisioning URI" width={220} height={220} />
            <div className="totp-manual">
              <p className="sub">Or enter this secret manually:</p>
              <code className="totp-secret">{enrollment.displaySecret}</code>
              <button className="ghost" type="button" onClick={() => void copy(enrollment.secret, "secret")}>
                <CopyIcon size={14} aria-hidden="true" /> {copied === "secret" ? "Copied" : "Copy secret"}
              </button>
            </div>
          </div>
          <form className="form-row" onSubmit={confirmEnrollment}>
            <input
              aria-label="Six digit verification code"
              inputMode="numeric"
              placeholder="123456"
              value={code}
              maxLength={6}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
              required
            />
            <button className="primary" type="submit" disabled={busy || code.length !== 6}>
              {busy ? "Verifying…" : "Verify and enable"}
            </button>
            <button className="ghost" type="button" onClick={reset}>Cancel</button>
          </form>
          <p className="sub">The code rotates every 30 seconds. Two-factor authentication activates only after this code verifies.</p>
        </>
      )}

      {step === "recovery" && (
        <>
          <p className="banner" role="status">
            Save these recovery codes now — each one works once, in place of your authenticator, and they are never shown
            again.
          </p>
          <div className="recovery-codes">
            {recoveryCodes.map((entry) => <code key={entry}>{entry}</code>)}
          </div>
          <div className="row-actions">
            <button className="ghost" type="button" onClick={() => void copy(recoveryCodes.join("\n"), "codes")}>
              <CopyIcon size={14} aria-hidden="true" /> {copied === "codes" ? "Copied" : "Copy codes"}
            </button>
            <button className="ghost" type="button" onClick={downloadRecoveryCodes}>Download as file</button>
            <button className="primary" type="button" onClick={reset}>Done</button>
          </div>
        </>
      )}

      {status?.enabled && step === "idle" && (
        <>
          <p className="sub">
            {status.label ? `Authenticator: ${status.label}. ` : ""}
            Enabled {status.confirmedAt ? new Date(status.confirmedAt).toLocaleDateString() : ""}
            {status.lastVerifiedAt ? ` · last verified ${new Date(status.lastVerifiedAt).toLocaleString()}` : ""}
            {" · "}{status.recoveryRemaining} unused recovery code{status.recoveryRemaining === 1 ? "" : "s"}.
          </p>
          <details className="totp-manage">
            <summary>Disable, replace the authenticator, or regenerate recovery codes</summary>
            <form className="form-row" onSubmit={(event) => { event.preventDefault(); void disableTwoFactor(); }}>
              <input
                aria-label="Password to disable two-factor"
                type="password"
                placeholder="Confirm your password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                autoComplete="current-password"
              />
              <button className="danger" type="submit" disabled={busy}>Disable 2FA</button>
            </form>
            <form className="form-row" onSubmit={(event) => { event.preventDefault(); void beginEnrollment(); }}>
              <input
                aria-label="Password to replace the authenticator"
                type="password"
                placeholder="Confirm your password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                autoComplete="current-password"
              />
              <button className="ghost" type="submit" disabled={busy}>Replace authenticator</button>
            </form>
            <form className="form-row" onSubmit={(event) => { event.preventDefault(); void regenerateRecoveryCodes(); }}>
              <input
                aria-label="Password to regenerate recovery codes"
                type="password"
                placeholder="Confirm your password"
                value={recoveryPassword}
                onChange={(event) => setRecoveryPassword(event.target.value)}
                required
                autoComplete="current-password"
              />
              <button className="ghost" type="submit" disabled={busy}>Regenerate recovery codes</button>
            </form>
            <p className="sub">
              Replacing the authenticator swaps the stored secret only after the new one confirms, and issues fresh
              recovery codes. {CONFIRM_PASSWORD_NOTE}
            </p>
          </details>
        </>
      )}
    </article>
  );
}
