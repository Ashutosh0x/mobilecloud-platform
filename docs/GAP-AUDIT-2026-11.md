# Gap Audit — Closure Status

**Date:** 2026-11-28
**Source:** the P1–P22 gap audit of this repository (claims-vs-gaps, README-scoped)
**Purpose:** record what was closed in code, what was closed in documentation, and
what still needs something this repository cannot provide on its own — a
credential, a device, an audit firm or a decision.

Nothing here claims more than the repository does. Each closed item names the
file that carries the fix and the test that proves it.

---

## Closed in this pass

### The origin rejection that blocked every sign-in through a tunnel

**Symptom:** `Request origin is not allowed` on the sign-in page for any
request that arrived through the Cloudflare Tunnel.

**Root cause:** the trusted-origin set was the canonical
`MOBILECLOUD_PUBLIC_ORIGIN` plus — only in development, and only when no
canonical origin was configured — the loopback addresses on the console's own
port. A tunnel hostname was in neither set, so the browser's own origin was
refused. The WebAuthn relying party id was derived from the same source, and
the redirect builder fell back to the request's own URL, which is a
host-header poisoning risk.

**Fix:** `apps/web-dashboard/lib/server/origins.ts` now owns the decision.

| Property | Before | After |
|:--|:--|:--|
| Source of trust | canonical origin + a hard-coded loopback fallback | canonical origin + an explicit `MOBILECLOUD_TRUSTED_ORIGINS` list + loopback in development |
| Wildcards | not possible | an entry with `*` is rejected, not expanded |
| `Host` / `X-Forwarded-*` | read for redirects | never read for a security decision |
| Relying party id | derived from the request URL | a bare hostname derived from the *approved* origin, validated against it |
| HTTP trusted origin | accepted everywhere | dropped in production |
| Broken canonical origin | fell back to loopback | fails closed |
| User-facing error | `Request origin is not allowed` | "Unable to verify this sign-in request. Please refresh the page and try again." |
| Diagnostics | none | a structured log entry: category, route, observed origin, expected origin, environment, correlation id — and no secret in it |

**Proof:** `lib/server/origins.test.ts` (12 tests) and four new cases in
`lib/server/api.test.ts`. Live, through the tunnel: the approved hostname
signs in with `200`; an arbitrary `trycloudflare.com` host and an external
origin are refused with `403` and no session cookie.

**Operator tooling:** `scripts/start-demo.ps1 -Tunnel` starts the tunnel,
reads the hostname it reported and approves exactly that origin.

---

### P2 — SSRF (partially closed)

**Finding:** the webhook target check looked at the *hostname string*. A name
that resolved to a private address, or a `302` into the cloud metadata
service, defeated it.

**Fix:** `apps/web-dashboard/lib/server/ssrf.ts` is the one client for
user-supplied URLs.

- It resolves the name itself and refuses **every** address that is private
  or reserved — RFC 1918, loopback, link-local (including `169.254.169.254`),
  CGNAT `100.64/10`, IPv6 ULA, IPv4-mapped IPv6, NAT64, multicast and the
  documentation ranges.
- It connects to the address it validated, so a name that changes its answer
  between the check and the connection cannot move the request.
- It follows redirects by hand and validates each hop; a redirect into a
  private address is refused.
- It caps the response body and the request time.
- It uses Node's own HTTP client with a pinned `lookup`, so no dependency was
  added and the TLS handshake still uses the real hostname.

**Wired in:** webhook delivery (`lib/server/webhook.ts`) and the OIDC
back-channel logout (`lib/server/oidc.ts`), which posts to a URI the client
registered.

**Not yet wired:** the engine and the DNS authority are reached through
`MOBILECLOUD_BUILDER_URL` and `MOBILECLOUD_DNS_API`, which the operator
configures — they are not user-supplied, so they are trusted by
configuration. The Competitor Radar fetcher and the planned origin probe are
not built yet; when they are, they must use this client.

**Proof:** `lib/server/ssrf.test.ts` (12 tests), including a rebinding
fixture, a redirect-to-private case, a redirect loop, a mixed public/private
resolution and a scheme check.

---

### P7 — README claims hygiene (partially closed)

Three conflicts the audit found between the README and the code:

| Conflict | Resolution |
|:--|:--|
| `mc-dns-authority` was described as 50 unit tests in the release table and 59 in the test matrix | The release table now says 59, which is what `cargo test` reports |
| The pitch claimed smartphones become edge servers while the release table said the APK does not run the edge engine | The pitch now says the *platform* does, and points at the release table for what the APK in this repository is today |
| Section 10 claimed the Android app discovers the control plane across loopback, the emulator alias and the device's `/24`, while the Quick Start said there was no discovery and section 4 said loopback was exempt from the cleartext ban | The code has no LAN discovery: `ConsoleDiscovery.kt` probes the exact HTTPS origin the operator enters, and `network_security_config.xml` sets `cleartextTrafficPermitted="false"` for every domain. Both sections now say that |

**Still open:** the README is long and hand-maintains numbers. Test counts
should be generated from the test runner's output and fail CI on drift, the
way the feature-status table already does.

---

## Still open, and why

### Needs a credential or an external service

| Item | What is missing |
|:--|:--|
| P1 — key custody | The GitHub sealing key lives in the same database as the sealed tokens, so a database copy yields both. A KMS provider is not implemented, and configuring one blocks startup. Moving the key to a secret manager is an infrastructure change, not a code change. |
| P1 — credential rotation | The audit assumes a credential was in git history. Rotating the APK keystore, the builder token, the OAuth client secret, the Cloudflare token and the bootstrap password needs the operator's authority. |
| P4 — backup and restore | A restore drill needs a scratch environment and somewhere to put the backup. |
| P9 — push transport | FCM/APNs need credentials from Google and Apple. |
| P22 — an independent audit | Needs a Soroban-experienced firm and a key ceremony. |

### Needs hardware or a fleet

| Item | What is missing |
|:--|:--|
| P8 — Android on hardware | The phone is PIN-locked; signing in on it and exercising pairing, reconnect and revocation needs an unlocked device. |
| P10 — thermal and energy | A phone left serving for 24–72 hours needs a device farm and instrumentation. |
| P15 — phone-as-edge-node | The engine has to be cross-compiled for `aarch64-linux-android` and supervised by the foreground service. That is a design and a build effort, not a setting. |
| P11 — instrumented and fuzzing | `cargo-fuzz` targets, a Playwright suite with a virtual WebAuthn authenticator and a device farm. |

### Needs a decision

| Item | The decision |
|:--|:--|
| P5 — tenant isolation | Stage A (make the isolated runner the only production path), Stage B (a WebAssembly runtime) and Stage C (per-tenant build sandboxes) are a programme, not a patch. |
| P16 — DNS cutover | DNSSEC, zone transfer, a second nameserver in another network, a shadow-diff and a rehearsed DS rollover. A cutover without those is a production outage. |
| P17 — accessibility and i18n | axe-core in a Playwright suite, a TalkBack pass, a contrast audit of the token set (gold `#FFD600` and cyan `#00D4FF` are below 3:1 on white), and string extraction. |
| P18 — organisations | `owner_id` is a single account today. The migration to orgs → projects → resources is a schema and a compatibility story. |
| P19 — data-plane scale | The gateway tails the SQLite WAL on one host. Staying single-node and documenting the ceiling is a legitimate answer; moving is a different one. |
| P20 — billing | A hosted checkout, idempotent payment webhooks, invoices and dunning — with the existing per-meter caps as the plan model. |
| P21 — scope | On-device AI/ML and the Competitor Radar console button are either built or removed from the positioning. |

### Workable in the repository, not yet done

| Item | What is left |
|:--|:--|
| P3 — supply chain | Sign the manifest and the tags, sign the image, attach SLSA provenance and a CycloneDX SBOM, add `cargo-deny`/`cargo-audit`/`npm audit` to CI, pin the actions by commit SHA, pin one Node version across the docs, the image and `.nvmrc`, and compile the TypeScript for production instead of stripping types. The SBOM generator already exists (`scripts/generate-sbom.mjs`). |
| P6 — governance | Branch protection, `CODEOWNERS`, a PR template, signed tags and a `CHANGELOG`. These are repository settings and a policy decision. |
| P12 — observability | `/metrics` on the console, the gateway and the relay; structured logs with a request id; alerts on 5xx rate, auth failures, outbox lag and webhook queue age. |
| P13 — domain lifecycle | An ACME client, sealed certificate storage, a renewal job, an origin probe and a propagation checker. |
| P14 — privacy | Retention windows per table, IP truncation, account export and deletion. |

---

## The rule the fixes follow

Every item above that was closed was closed by removing a decision from the
runtime and putting it in configuration or in code that can be tested. The
origin policy stopped asking the request where it came from. The SSRF client
stopped asking the name whether it was safe and checked the address instead.
Both are the same shape: **the platform decides, the request only proposes.**
