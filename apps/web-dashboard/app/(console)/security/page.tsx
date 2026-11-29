"use client";

import { useState } from "react";
import { request, useCloud } from "@/lib/store";
import { credentialToJson, getPasskey } from "@/lib/webauthn";
import { Icon } from "@/components/Icons";
import { PasskeyPanel } from "@/components/PasskeyPanel";

/**
 * Passkey management and a real WebAuthn step-up check.
 *
 * Adding a passkey always triggers the platform biometric/PIN prompt because
 * the server requires user verification. The step-up card performs the same
 * ceremony FurlPay uses for a payment, but never calls a payment API: it proves
 * the biometric authorization path works.
 */

const DEMO_PAYMENT = { amount: 10, currency: "USD", to: "demo-merchant" };

export default function SecurityPage() {
  const { setToast } = useCloud();
  const [busy, setBusy] = useState(false);
  const [stepUp, setStepUp] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function runStepUp() {
    setBusy(true);
    setError(null);
    setStepUp(null);
    try {
      const begin = (await request("auth/step-up/begin", {
        method: "POST",
        body: JSON.stringify({ action: "payment.initiate", payload: DEMO_PAYMENT, client_id: "mobilecloud-console" }),
      })) as { challenge_id: string; public_key: Record<string, unknown> };
      const credential = await getPasskey(begin.public_key as never);
      const verified = (await request("auth/step-up/verify", {
        method: "POST",
        body: JSON.stringify({
          challenge_id: begin.challenge_id,
          credential: credentialToJson(credential),
          payload: DEMO_PAYMENT,
        }),
      })) as { step_up_token: string; expires_at: number };
      setStepUp(verified.step_up_token);
      setToast("Biometric step-up verified for this exact payment payload.");
    } catch (caught) {
      const name = caught instanceof DOMException ? caught.name : "";
      if (name === "NotAllowedError" || name === "AbortError") setError("Step-up was cancelled.");
      else setError(caught instanceof Error ? caught.message : "Step-up failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header className="page-head">
        <div>
          <p className="crumb">Security</p>
          <h2>Passkeys &amp; biometrics</h2>
          <p>Fingerprint, face and device PIN unlock a private key that never leaves your device. The server stores only the public key.</p>
        </div>
      </header>

      {error && <p className="banner bad" role="alert">{error}</p>}

      <PasskeyPanel />

      <article className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head">
          <h3><Icon name="shield" size={18} /> Biometric step-up check</h3>
          <button className="ghost" type="button" disabled={busy} onClick={() => void runStepUp()}>
            <span className="btn-icon"><Icon name="passkey" size={16} /></span>
            Verify a $10 demo payment
          </button>
        </div>
        <p className="sub">
          This performs the same WebAuthn ceremony FurlPay requires before money moves: the challenge is bound to the exact
          amount, currency and recipient, user verification is required, and the resulting token is single-use and expires in
          five minutes. No payment is sent.
        </p>
        {stepUp && (
          <p className="banner">
            Step-up token issued: <code>{stepUp.slice(0, 32)}…</code>
          </p>
        )}
      </article>
    </>
  );
}
