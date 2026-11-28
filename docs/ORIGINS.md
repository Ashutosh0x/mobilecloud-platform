# Trusted Origins, Relying Party IDs and Reverse Proxies

**Audience:** platform engineers and operators.

This is the reference for one question: *which addresses may talk to this
identity plane, and how does a passkey decide which site it belongs to?*

---

## 1. The two identifiers

They are related and they are not the same.

| | What it is | Example | Configured by |
|:--|:--|:--|:--|
| **Origin** | scheme + host + port | `https://auth.furlpay.com` | `MOBILECLOUD_PUBLIC_ORIGIN`, `MOBILECLOUD_TRUSTED_ORIGINS` |
| **Relying party id** | a bare hostname | `furlpay.com` | `MOBILECLOUD_WEBAUTHN_RP_ID` |

An origin decides **which pages may send state-changing requests to this
server**. A relying party id decides **which site a passkey belongs to**: the
browser refuses a credential whose RP id is not a registrable-domain suffix of
the page's origin.

A relying party id is never a URL. `MOBILECLOUD_WEBAUTHN_RP_ID=https://furlpay.com`
is invalid and the deployment refuses to start.

---

## 2. Where trust comes from

`lib/server/origins.ts` owns the decision. Trust comes from the environment
only, in three places:

1. **`MOBILECLOUD_PUBLIC_ORIGIN`** — the canonical origin. HTTPS in
   production. It is also the origin the server uses when it builds an
   absolute URL for a redirect.
2. **`MOBILECLOUD_TRUSTED_ORIGINS`** — additional approved origins, comma or
   whitespace separated. Exact matches only. A wildcard entry is rejected.
3. **Loopback** — `http://localhost:<port>`, `http://127.0.0.1:<port>` and
   `http://[::1]:<port>`, where `<port>` is the console's own port.
   Development only, and refused when the deployment tried to configure a
   canonical origin and got it wrong: a broken configuration fails closed
   rather than falling back to a weaker rule.

### What never creates trust

The browser's `Origin` header, the `Host` header, `X-Forwarded-Host`,
`X-Forwarded-Proto` and `Forwarded` are **attacker-controlled**. They may
*select* among the approved origins; they can never introduce a new one.

That is the whole design: the request says "I am `https://x`", and the server
answers "yes" only if `https://x` is in the approved set, or "no".

---

## 3. Behind a reverse proxy or a tunnel

A Cloudflare Tunnel terminates TLS and forwards the request to the console.
The console still sees plain HTTP on its own port, and the browser still sees
the tunnel's hostname. Two consequences:

- The tunnel hostname must be **approved explicitly**. A quick tunnel's
  hostname is random per start, so it is read from the tunnel's log and passed
  to the console as `MOBILECLOUD_TRUSTED_ORIGINS`. An arbitrary
  `trycloudflare.com` host is still refused.
- Cookies are marked `Secure` when the approved origin is HTTPS, even though
  the console itself listens on plain HTTP behind the tunnel.

For production, the tunnel's hostname is the canonical origin and nothing else
is needed:

```bash
MOBILECLOUD_PUBLIC_ORIGIN=https://auth.furlpay.com
```

### Development with a tunnel

```powershell
# Starts the tunnel, reads its hostname and approves exactly that origin.
.\scripts\start-demo.ps1 -Tunnel
```

The console then trusts `https://<the-hostname-the-tunnel-reported>` and
nothing else. A second quick tunnel gets a different hostname and is refused
until it is approved too.

---

## 4. What each authentication path uses

| Path | Origin policy | Notes |
|:--|:--|:--|
| Web sign-in (password) | The browser's origin must be approved | Cross-site requests are refused even with no `Origin` header |
| Passkey registration and sign-in | The approved request origin becomes the *expected* `clientDataJSON.origin` | The relying party id is the hostname of that origin, or a configured parent domain |
| QR login from the phone | The phone's assertion is checked against the *stored* origin | The browser side is a plain page load |
| CLI device grant | **Not** coupled to the browser policy | The CLI is a native client: no `Origin` header, and the device code is redeemed by polling |

An unapproved origin cannot become the expected WebAuthn origin, so a
ceremony started from one fails on the client-data check instead of being
quietly accepted.

---

## 5. Failures and what they mean

### "Unable to verify this sign-in request. Please refresh the page and try again."

The browser's origin is not in the approved set, or the request was
cross-site. The message is deliberately vague: it must not tell an attacker
which origins are accepted. The operator's log carries the detail:

```json
{"level":"warn","service":"identity","category":"origin_rejected","reason":"origin_not_trusted",
 "route":"/api/auth/login","observedOrigin":"https://…","expectedOrigin":"https://auth.furlpay.com",
 "trustedOriginCount":1,"environment":"production","correlationId":"…"}
```

The log never contains a password, a token, a cookie, a challenge or a
credential.

| `reason` | Meaning |
|:--|:--|
| `origin_not_trusted` | The request's origin is not in the approved set |
| `cross_site_request` | The request came from another site (`Sec-Fetch-Site: cross-site`) |

### Troubleshooting

| Symptom | Cause | Fix |
|:--|:--|:--|
| Sign-in works on localhost, not on the tunnel | The tunnel hostname is not approved | Add it to `MOBILECLOUD_TRUSTED_ORIGINS`, or use `start-demo.ps1 -Tunnel` |
| A tunnel hostname is refused after a restart | Quick tunnels get a new hostname each start | Approve the new hostname |
| "MOBILECLOUD_TRUSTED_ORIGINS has invalid entries" | A wildcard, a path, or an HTTP origin in production | Use a bare HTTPS origin |
| "MOBILECLOUD_WEBAUTHN_RP_ID must be a bare hostname" | A URL was configured | Use `furlpay.com`, not `https://furlpay.com` |
| Passkeys registered on localhost do not appear on the tunnel | Different origins are different relying parties | Expected: register the passkey on the origin you use |

---

## 6. Tests

The matrix lives in two places:

- `lib/server/origins.test.ts` — the policy: parsing, wildcards, the canonical
  origin, approved and unapproved origins, loopback, host-header and
  forwarded-header spoofing, and the relying party id rules.
- `lib/server/api.test.ts` — the behaviour: an unapproved origin is refused
  with the friendly message and no session, a forged host or forwarded header
  changes nothing, an approved tunnel origin signs in while another tunnel
  host does not, and the CLI device grant is unaffected by the browser policy.

```bash
cd apps/web-dashboard
node --experimental-strip-types --test lib/server/origins.test.ts lib/server/api.test.ts
```

---

## 7. The configuration contract

| Variable | Required | Meaning |
|:--|:--|:--|
| `MOBILECLOUD_PUBLIC_ORIGIN` | production | The canonical HTTPS origin. Also the default issuer and the origin used for redirects. |
| `MOBILECLOUD_ISSUER` | production (defaults to the public origin) | The OIDC issuer identifier. |
| `MOBILECLOUD_TRUSTED_ORIGINS` | optional | Extra approved origins, exact matches, comma or space separated. |
| `MOBILECLOUD_WEBAUTHN_RP_ID` | optional | A bare hostname for passkeys; must be the console's hostname or a parent domain. |
| `PORT` | — | The console's own port. Loopback origins are derived from it. |

Invalid production configuration fails the deployment at startup with a list of
every problem, rather than starting with a weaker rule.
