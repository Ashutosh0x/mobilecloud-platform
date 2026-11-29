"use client";

import { FormEvent, Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { emailProblem, authRequest, type ApiError } from "@/lib/auth-client";

/**
 * The password recovery entry.
 *
 * The server answers identically whether or not the address is registered,
 * so the console always advances to the verification screen on a valid
 * submission — a user who mistyped their address discovers it the same way
 * an attacker would: nothing arrives.
 */

function ForgotPasswordInner() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState(params.get("email") ?? "");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    // A completed reset flow leaves no stale handoff behind.
    sessionStorage.removeItem("mc_reset");
  }, []);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const issue = emailProblem(email);
    if (issue) {
      setFieldError(issue);
      return;
    }
    setFieldError(null);
    setPending(true);
    try {
      await authRequest("auth/forgot-password", { email: email.trim() });
      router.push(`/verify-email?email=${encodeURIComponent(email.trim())}&flow=reset`);
    } catch (caught) {
      setError((caught as ApiError).message);
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="auth">
      <div className="panel auth-card">
        <h1>MobileCloud</h1>
        <h2 className="auth-title">Reset your password</h2>
        <p className="sub">Enter the email address associated with your MobileCloud account. We'll send you a verification code.</p>

        <form onSubmit={onSubmit} noValidate>
          <label className="field">
            Email address
            <input
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              maxLength={254}
              onChange={(event) => setEmail(event.target.value)}
              aria-invalid={fieldError ? true : undefined}
              required
            />
          </label>
          {fieldError && <p className="field-error" role="alert">{fieldError}</p>}

          <button className="primary" type="submit" disabled={pending}>
            {pending ? "Sending code…" : "Send verification code"}
          </button>
        </form>

        <p className="auth-footer">
          Remembered it? <Link className="auth-link" href="/login">Back to sign in</Link>
        </p>

        {error && <p className="banner bad" role="alert">{error}</p>}
      </div>
    </main>
  );
}

export default function ForgotPasswordPage() {
  return (
    <Suspense fallback={<main className="auth"><div className="panel auth-card"><h1>MobileCloud</h1><p className="sub">Loading…</p></div></main>}>
      <ForgotPasswordInner />
    </Suspense>
  );
}
