"use client";

import { FormEvent, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eye as EyeIcon, EyeSlash as EyeSlashIcon } from "@phosphor-icons/react";
import { emailProblem, passwordProblem, authRequest, type ApiError } from "@/lib/auth-client";

/**
 * Self-service registration.
 *
 * The form validates exactly what the server validates — the two rule sets
 * mirror each other — and on success hands off to the verification screen
 * with the address that now owes a code. The server refuses registration
 * outright when the instance has no mail transport, and that configuration
 * error is shown as-is: the console never pretends a code was sent.
 */

type FieldErrors = { name?: string; email?: string; password?: string; confirm?: string };

export default function RegisterPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  function validate(): boolean {
    const next: FieldErrors = {};
    if (!name.trim()) next.name = "Enter your full name";
    else if (name.trim().length > 80) next.name = "Keep the name under 80 characters";
    const emailIssue = emailProblem(email);
    if (emailIssue) next.email = emailIssue;
    if (!password) next.password = "Enter a password";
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
    if (!validate()) return;
    setPending(true);
    try {
      const result = await authRequest<{ user: { email: string } }>("auth/register", {
        name: name.trim(),
        email: email.trim(),
        password,
        confirm,
      });
      const address = encodeURIComponent(result.user?.email ?? email.trim());
      router.push(`/verify-email?email=${address}&flow=signup`);
    } catch (caught) {
      const failure = caught as ApiError;
      // A duplicate address points at its own field; everything else is a
      // banner above the form.
      if (failure.status === 409) setFieldErrors({ email: failure.message });
      else setError(failure.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="auth">
      <div className="panel auth-card">
        <h1>MobileCloud</h1>
        <p className="sub">Create your account. You will confirm the address with a code before signing in.</p>

        <form onSubmit={onSubmit} noValidate>
          <label className="field">
            Full name
            <input
              type="text"
              autoComplete="name"
              placeholder="Your full name"
              value={name}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
              aria-invalid={fieldErrors.name ? true : undefined}
              required
            />
          </label>
          {fieldErrors.name && <p className="field-error" role="alert">{fieldErrors.name}</p>}

          <label className="field">
            Email address
            <input
              type="email"
              autoComplete="email"
              placeholder="Enter your email address"
              value={email}
              maxLength={254}
              onChange={(event) => setEmail(event.target.value)}
              aria-invalid={fieldErrors.email ? true : undefined}
              required
            />
          </label>
          {fieldErrors.email && <p className="field-error" role="alert">{fieldErrors.email}</p>}

          <label className="field">
            Password
            <span className="password-field">
              <input
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                placeholder="At least 12 characters"
                value={password}
                maxLength={256}
                onChange={(event) => setPassword(event.target.value)}
                aria-invalid={fieldErrors.password ? true : undefined}
                aria-describedby="password-rule"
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
          <p className="hint" id="password-rule">At least 12 characters, with at least one letter and one number.</p>
          {fieldErrors.password && <p className="field-error" role="alert">{fieldErrors.password}</p>}

          <label className="field">
            Confirm password
            <span className="password-field">
              <input
                type={showConfirm ? "text" : "password"}
                autoComplete="new-password"
                placeholder="Re-enter your password"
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
            {pending ? "Creating account…" : "Create account"}
          </button>
        </form>

        <p className="auth-footer">
          Already have an account? <Link className="auth-link" href="/login">Sign in</Link>
        </p>

        {error && <p className="banner bad" role="alert">{error}</p>}
      </div>
    </main>
  );
}
