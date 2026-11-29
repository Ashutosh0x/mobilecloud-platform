"use client";

import { FormEvent, Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Eye as EyeIcon, EyeSlash as EyeSlashIcon } from "@phosphor-icons/react";
import { passwordProblem, authRequest, type ApiError } from "@/lib/auth-client";

/**
 * The final step of recovery: a new password, set against the code the user
 * just verified. The handoff — address plus code — arrives through
 * sessionStorage rather than a URL. After the server accepts, every session
 * on the account is evicted and this page shows the success state with the
 * way back to sign-in.
 */

type ResetHandoff = { email: string; code: string };

function ResetPasswordInner() {
  const router = useRouter();
  const params = useSearchParams();
  const [handoff, setHandoff] = useState<ResetHandoff | null>(null);
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ password?: string; confirm?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let stored: ResetHandoff | null = null;
    try {
      const raw = sessionStorage.getItem("mc_reset");
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ResetHandoff>;
        if (typeof parsed.email === "string" && typeof parsed.code === "string" && /^\d{6}$/.test(parsed.code)) {
          stored = { email: parsed.email, code: parsed.code };
        }
      }
    } catch {
      stored = null;
    }
    if (!stored) {
      // No verified code in hand: recovery starts at the beginning.
      router.replace("/forgot-password");
      return;
    }
    setHandoff(stored);
    setReady(true);
  }, [router]);

  function validate(): boolean {
    const next: { password?: string; confirm?: string } = {};
    if (!password) next.password = "Enter a new password";
    else {
      const issue = passwordProblem(password);
      if (issue) next.password = issue;
    }
    if (confirm !== password) next.confirm = "Passwords do not match";
    setFieldErrors(next);
    return Object.keys(next).length === 0;
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (!handoff || !validate()) return;
    setPending(true);
    try {
      await authRequest("auth/reset-password", {
        email: handoff.email,
        code: handoff.code,
        password,
        confirm,
      });
      // The code has been spent; nothing of it may survive a page revisit.
      sessionStorage.removeItem("mc_reset");
      setDone(true);
    } catch (caught) {
      const failure = caught as ApiError;
      setError(failure.message);
      // A wrong or over-tried code is burned server-side; offer the way back
      // rather than guessing that every 4xx was the code.
      if (failure.status === 429) {
        sessionStorage.removeItem("mc_reset");
      }
    } finally {
      setPending(false);
    }
  }

  if (done) {
    return (
      <main className="auth">
        <div className="panel auth-card">
          <h1>MobileCloud</h1>
          <h2 className="auth-title">Password reset</h2>
          <p className="sub">Your password has been changed. For safety, every signed-in device was signed out.</p>
          <Link className="primary" href="/login">Sign in</Link>
        </div>
      </main>
    );
  }

  return (
    <main className="auth">
      <div className="panel auth-card">
        <h1>MobileCloud</h1>
        <h2 className="auth-title">Set a new password</h2>
        <p className="sub">
          Choose a new password for <strong>{ready ? handoff?.email : "your account"}</strong>.
        </p>

        <form onSubmit={onSubmit} noValidate>
          <label className="field">
            New password
            <span className="password-field">
              <input
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                placeholder="At least 12 characters"
                value={password}
                maxLength={256}
                onChange={(event) => setPassword(event.target.value)}
                aria-invalid={fieldErrors.password ? true : undefined}
                aria-describedby="reset-password-rule"
                required
              />
              <button
                className="eye"
                type="button"
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((value) => !value)}
              >
                {showPassword ? <EyeSlashIcon size={18} aria-hidden="true" /> : <EyeIcon size={18} aria-hidden="true" />}
              </button>
            </span>
          </label>
          <p className="hint" id="reset-password-rule">At least 12 characters, with at least one letter and one number.</p>
          {fieldErrors.password && <p className="field-error" role="alert">{fieldErrors.password}</p>}

          <label className="field">
            Confirm new password
            <span className="password-field">
              <input
                type={showConfirm ? "text" : "password"}
                autoComplete="new-password"
                placeholder="Re-enter your new password"
                value={confirm}
                maxLength={256}
                onChange={(event) => setConfirm(event.target.value)}
                aria-invalid={fieldErrors.confirm ? true : undefined}
                required
              />
              <button
                className="eye"
                type="button"
                aria-label={showConfirm ? "Hide password" : "Show password"}
                aria-pressed={showConfirm}
                onClick={() => setShowConfirm((value) => !value)}
              >
                {showConfirm ? <EyeSlashIcon size={18} aria-hidden="true" /> : <EyeIcon size={18} aria-hidden="true" />}
              </button>
            </span>
          </label>
          {fieldErrors.confirm && <p className="field-error" role="alert">{fieldErrors.confirm}</p>}

          <button className="primary" type="submit" disabled={pending}>
            {pending ? "Resetting…" : "Reset password"}
          </button>
        </form>

        <p className="auth-footer">
          <Link className="auth-link" href="/forgot-password">Back to password recovery</Link>
        </p>

        {error && <p className="banner bad" role="alert">{error}</p>}
      </div>
    </main>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<main className="auth"><div className="panel auth-card"><h1>MobileCloud</h1><p className="sub">Loading…</p></div></main>}>
      <ResetPasswordInner />
    </Suspense>
  );
}
