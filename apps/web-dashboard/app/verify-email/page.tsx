"use client";

import { FormEvent, Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { OtpInput } from "@/components/OtpInput";
import { authRequest, type ApiError } from "@/lib/auth-client";

/**
 * The shared verification screen.
 *
 * `flow=signup` verifies a brand-new account: a valid code flips the
 * account's verified flag on the server and the browser returns to sign-in.
 * `flow=reset` pre-checks the password-reset code: the code itself stays
 * live, and this page hands it — with the address — to the reset screen
 * through `sessionStorage`, because a credential in a URL outlives the
 * moment it was needed.
 */

type Flow = "signup" | "reset";

const RESEND_SECONDS = 60;

function VerifyEmailInner() {
  const router = useRouter();
  const params = useSearchParams();
  const flow: Flow = params.get("flow") === "reset" ? "reset" : "signup";
  const email = (params.get("email") ?? "").trim();

  const [digits, setDigits] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [resending, setResending] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(RESEND_SECONDS);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!email) router.replace(flow === "reset" ? "/forgot-password" : "/register");
  }, [email, flow, router]);

  useEffect(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setSecondsLeft((value) => (value > 0 ? value - 1 : 0));
    }, 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  const startCountdown = useCallback((seconds: number) => {
    setSecondsLeft(seconds);
  }, []);

  const verify = useCallback(
    async (code: string) => {
      if (code.length !== 6) {
        setError("Enter the six-digit code from the email.");
        return;
      }
      setPending(true);
      setError(null);
      setNotice(null);
      try {
        if (flow === "signup") {
          await authRequest("auth/verify-email", { email, code });
          router.replace(`/login?verified=1&email=${encodeURIComponent(email)}`);
        } else {
          await authRequest("auth/verify-reset-otp", { email, code });
          // The code moves to the reset screen in session storage, not in a
          // URL: a query string survives history, logs and screen shares.
          sessionStorage.setItem("mc_reset", JSON.stringify({ email, code }));
          router.replace(`/reset-password?email=${encodeURIComponent(email)}`);
        }
      } catch (caught) {
        const failure = caught as ApiError;
        setDigits("");
        setError(failure.message);
        // A burned code needs a fresh one; restart the wait so the resend
        // button opens at the moment the server would actually send again.
        if (failure.status === 429 || failure.status === 400) startCountdown(RESEND_SECONDS);
      } finally {
        setPending(false);
      }
    },
    [email, flow, router, startCountdown],
  );

  async function resend() {
    setResending(true);
    setError(null);
    setNotice(null);
    try {
      if (flow === "signup") {
        await authRequest("auth/resend-verification", { email });
      } else {
        await authRequest("auth/forgot-password", { email });
      }
      setNotice("A new code is on its way.");
      startCountdown(RESEND_SECONDS);
    } catch (caught) {
      setError((caught as ApiError).message);
      startCountdown(RESEND_SECONDS);
    } finally {
      setResending(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void verify(digits);
  }

  const changeEmailHref = flow === "reset" ? "/forgot-password" : `/register?email=${encodeURIComponent(email)}`;

  return (
    <main className="auth">
      <div className="panel auth-card">
        <h1>MobileCloud</h1>
        <h2 className="auth-title">{flow === "reset" ? "Verify it's you" : "Verify your email"}</h2>
        <p className="sub">
          We've sent a verification code to <strong>{email || "your email"}</strong>. Enter the code below to
          {flow === "reset" ? " continue." : " verify your account."}
        </p>

        <form onSubmit={onSubmit}>
          <OtpInput value={digits} onChange={setDigits} onComplete={(code) => void verify(code)} disabled={pending} />
          <button className="primary" type="submit" disabled={pending || digits.length !== 6}>
            {pending ? "Verifying…" : flow === "reset" ? "Continue" : "Verify email"}
          </button>
        </form>

        <div className="auth-row">
          <span className="sub">
            {secondsLeft > 0 ? `Resend available in ${secondsLeft}s` : "Didn't get the code?"}
          </span>
          <button
            className="ghost"
            type="button"
            disabled={resending || secondsLeft > 0}
            onClick={() => void resend()}
          >
            {resending ? "Sending…" : "Resend code"}
          </button>
        </div>

        <p className="auth-footer">
          <Link className="auth-link" href={changeEmailHref}>
            {flow === "reset" ? "Use a different email address" : "Change email address"}
          </Link>
        </p>

        {notice && <p className="banner" role="status">{notice}</p>}
        {error && <p className="banner bad" role="alert">{error}</p>}
      </div>
    </main>
  );
}

export default function VerifyEmailPage() {
  // useSearchParams needs a suspense boundary during prerender.
  return (
    <Suspense fallback={<main className="auth"><div className="panel auth-card"><h1>MobileCloud</h1><p className="sub">Loading…</p></div></main>}>
      <VerifyEmailInner />
    </Suspense>
  );
}
