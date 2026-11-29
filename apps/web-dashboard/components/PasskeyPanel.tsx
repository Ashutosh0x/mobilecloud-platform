"use client";

import { useCallback, useEffect, useState } from "react";
import { request, useCloud } from "@/lib/store";
import { createPasskey, credentialToJson } from "@/lib/webauthn";
import { Icon } from "@/components/Icons";

/**
 * The passkey management panel, shared by Settings and the Security page.
 *
 * Registration runs the real WebAuthn ceremony against the first-party
 * server (`lib/server/passkey.ts`): user verification is required, the
 * challenge is single-use, and only the public credential is stored. The
 * private key never leaves the authenticator.
 */

export type Passkey = {
  id: string;
  deviceName: string | null;
  transports: string | null;
  aaguid: string | null;
  backedUp: number;
  createdAt: number;
  lastUsedAt: number | null;
};

function humanAaguid(aaguid: string | null): string | null {
  if (!aaguid) return null;
  // A handful of AAGUIDs the console can name; everything else shows the raw
  // id. Naming an authenticator the server cannot verify would be a guess.
  const known: Record<string, string> = {
    "00000000-0000-0000-0000-000000000000": "No attestation (single device)",
    "adce0002-35bc-c60a-648b-0b25f1f05503": "Chrome on Mac",
    "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
    "9ddd1817-af5a-4672-a2b9-3e3dd950fa1a": "Windows Hello",
    "6028b4a4-9e80-4614-a096-9e604f6822ad": "iCloud Keychain",
    "fbfc3007-154e-4ecc-8c0b-6e020dab3a53": "iCloud Keychain",
    "dd4ec28e-e765-4afa-b648-0955ffea0fbe": "1Password",
    "d548775e-876a-4a0e-8038-e9eee28d1237": "Bitwarden",
  };
  return known[aaguid.toLowerCase()] ?? null;
}

function transportLabel(transports: string | null): string | null {
  if (!transports) return null;
  const parts = transports.split(/[,\s]+/).filter(Boolean).map((entry) => {
    if (entry === "internal") return "built-in";
    if (entry === "hybrid") return "cross-device";
    if (entry === "usb") return "USB";
    if (entry === "nfc") return "NFC";
    if (entry === "ble") return "Bluetooth";
    return entry;
  });
  return parts.length ? parts.join(" · ") : null;
}

const EMBEDDED_BROWSER = /Electron\//.test(typeof navigator !== "undefined" ? navigator.userAgent : "");

/**
 * Turns a WebAuthn failure into an honest message.
 *
 * NotAllowedError covers two very different events — the user dismissing the
 * prompt, and the platform refusing to store the credential (Windows shows
 * "There was a problem saving your passkey"). The browser's own message is
 * the only thing that tells them apart, so it is always shown.
 */
function passkeyCreateError(caught: unknown): string {
  const message = caught instanceof Error && caught.message ? caught.message.trim() : "";
  const name = caught instanceof DOMException ? caught.name : "";
  if (name === "NotAllowedError" || name === "AbortError") {
    if (/cancel|dismiss|abort/i.test(message)) return "Passkey creation was cancelled.";
    if (message) return `Passkey creation did not complete: ${message}`;
    return "Passkey creation did not complete. The platform authenticator refused it.";
  }
  return message || "Could not add a passkey";
}

export function PasskeyPanel() {
  const { setToast } = useCloud();
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const load = useCallback(async () => {
    try {
      const data = (await request("auth/passkeys")) as { passkeys: Passkey[] };
      setPasskeys(data.passkeys ?? []);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load passkeys");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function addPasskey() {
    setBusy(true);
    setError(null);
    try {
      const deviceName = newName.trim() || (navigator.userAgent.includes("Windows") ? "Windows device" : "This device");
      const begin = (await request("auth/passkey/register/begin", {
        method: "POST",
        body: JSON.stringify({ deviceName, devicePlatform: "web" }),
      })) as { challenge_id: string; publicKey: Record<string, unknown> };
      const credential = await createPasskey(begin.publicKey as never);
      await request("auth/passkey/register/finish", {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challenge_id,
          credential: credentialToJson(credential),
          deviceName,
          devicePlatform: "web",
        }),
      });
      setToast("Passkey added. Next sign-in can use your fingerprint, face, or device PIN.");
      setNewName("");
      await load();
    } catch (caught) {
      setError(passkeyCreateError(caught));
    } finally {
      setBusy(false);
    }
  }

  async function removePasskey(id: string) {
    if (!window.confirm("Remove this passkey? Any session authenticated with it will be signed out.")) return;
    setBusy(true);
    setError(null);
    try {
      await request(`auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" });
      setToast("Passkey removed");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not remove the passkey");
    } finally {
      setBusy(false);
    }
  }

  async function saveRename(id: string) {
    const next = renameValue.trim();
    if (!next) { setToast("Enter a name first."); return; }
    setBusy(true);
    setError(null);
    try {
      await request(`auth/passkeys/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ deviceName: next }) });
      setToast("Passkey renamed");
      setRenaming(null);
      setRenameValue("");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not rename the passkey");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="panel">
      <div className="panel-head">
        <h3><Icon name="passkey" size={18} /> Your passkeys</h3>
        <button className="primary" type="button" disabled={busy} onClick={() => void addPasskey()}>
          <span className="btn-icon"><Icon name="passkey" size={16} /></span>
          {busy ? "Waiting for biometrics…" : "Create passkey"}
        </button>
      </div>

      {EMBEDDED_BROWSER && (
        <p className="banner" role="note">
          This window is an embedded browser. Windows refuses to store platform passkeys (fingerprint, face, PIN) for
          embedded apps — open this same address in a regular Chrome or Edge window to create one, or plug in a security
          key here.
        </p>
      )}
      {error && <p className="banner bad" role="alert">{error}</p>}
      {passkeys === null && <div className="skeleton" aria-label="Loading passkeys" />}
      {passkeys !== null && passkeys.length === 0 && (
        <p className="empty">No passkeys yet. Create one to sign in with your fingerprint, face, or device PIN instead of a password.</p>
      )}

      {passkeys !== null && passkeys.map((passkey) => (
        <div className="list-row" key={passkey.id} style={{ gridTemplateColumns: "1fr auto" }}>
          <div>
            {renaming === passkey.id ? (
              <span className="rename-row">
                <input
                  aria-label="Passkey name"
                  value={renameValue}
                  maxLength={80}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") void saveRename(passkey.id); }}
                  autoFocus
                />
                <button className="primary" type="button" disabled={busy} onClick={() => void saveRename(passkey.id)}>Save</button>
                <button className="ghost" type="button" onClick={() => setRenaming(null)}>Cancel</button>
              </span>
            ) : (
              <b><Icon name="passkey" size={14} /> {passkey.deviceName ?? "Passkey"}</b>
            )}
            <div className="sub">
              {passkey.backedUp ? "Synced passkey" : "Device-bound passkey"}
              {humanAaguid(passkey.aaguid) ? ` · ${humanAaguid(passkey.aaguid)}` : ""}
              {transportLabel(passkey.transports) ? ` · ${transportLabel(passkey.transports)}` : ""}
              {" · "}created {new Date(passkey.createdAt).toLocaleDateString()}
              {" · "}{passkey.lastUsedAt ? `last used ${new Date(passkey.lastUsedAt).toLocaleString()}` : "never used"}
            </div>
          </div>
          <div className="row-actions">
            <button
              className="ghost" type="button" disabled={busy || renaming === passkey.id}
              onClick={() => { setRenaming(passkey.id); setRenameValue(passkey.deviceName ?? ""); }}
            >
              Rename
            </button>
            <button className="ghost" type="button" disabled={busy} onClick={() => void removePasskey(passkey.id)}>
              Remove
            </button>
          </div>
        </div>
      ))}

      <form
        className="form-row"
        onSubmit={(event) => { event.preventDefault(); void addPasskey(); }}
      >
        <input
          aria-label="Name for the new passkey"
          placeholder="Name (optional): Windows PC, YubiKey…"
          value={newName}
          maxLength={80}
          onChange={(event) => setNewName(event.target.value)}
        />
        <button className="ghost" type="submit" disabled={busy}>Create with this name</button>
      </form>
      <p className="sub">
        Add at least two passkeys, on separate devices, so losing one does not lock you out. Removal is blocked when it
        would leave the account with no passkey and no password.
      </p>
    </article>
  );
}
