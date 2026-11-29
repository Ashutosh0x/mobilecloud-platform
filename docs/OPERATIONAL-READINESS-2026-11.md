# Operational Readiness — 2026-11

**Purpose.** A single, honest statement of where the platform stands after the
operational-readiness milestone: what the repository actually contains, what
this pass changed, what was verified and how, and what is still missing before a
controlled real-world deployment of FurlPay on top of MobileCloud.

**Method.** Work against the existing repository, not a theoretical report. No
new subsystems were invented, no unreachable feature was claimed, and nothing
downstream of a boundary this repository does not control (a credential, a
device, a fleet, an auditor) is presented as done.

Status tags used below: `IMPLEMENTED` · `PARTIAL` · `ABSENT` · `NOT_ESTABLISHED`
(no evidence; must not be presented as delivered).

---

## 1. Repository audit summary

The workspace is a Rust workspace plus a Next.js console:

| Area | What it is | Maturity |
| :--- | :--- | :--- |
| `core-engine` | Operator API, deployment listener, terminal gateway (SSH + WebSocket), image optimizer, atomic deploy/rollback | `IMPLEMENTED`, single-host |
| `edge/mobilecloud-shield` | Reusable blocklist, per-IP rate limiter and regex WAF crate used by the engine and the relay | `PARTIAL` |
| `edge/mobilecloud-tunnel` | Ed25519-authenticated yamux/WSS tunnel with a public relay | `PARTIAL`, not exercised on real hardware |
| `apps/web-dashboard` | Identity console and control plane; OIDC/SAML/SCIM, passkeys, RBAC, functions, workflows, webhooks, chain health | `IMPLEMENTED` / `PARTIAL` per component |
| `por-kernel`, `contracts/por-verifier`, `tools/*` | Proof-of-reserve reconciliation kernel, Soroban verifier contract and attestor/submitter tools | `PARTIAL` |
| `trading-engine` | Order/paper engine | `PARTIAL` (paper only) |
| `dns-authority`, `fleet-mesh`, `cli` | DNS authority, node registry/heartbeats, CLI | `PARTIAL` |

`features/status.json` → `docs/FEATURE-STATUS.md` is the authoritative
component-by-component status: **29 components — 10 implemented, 13 partial, 6
absent.** This document does not restate that table; it records the milestone.

### Gaps the audit re-confirmed

1. **CI did not run the test suites of the crates this milestone hardened.**
   `.github/workflows/ci.yml` tested `por-kernel`, `por-verifier`,
   `core-engine` and `trading-engine` only. `mobilecloud-shield` and
   `mobilecloud-tunnel` — the two crates carrying the edge security work — were
   never compiled or tested in CI. Fixed in this pass (§3).
2. **The integrity manifest had drifted.** `INTEGRITY_MANIFEST.sha256` was last
   written at commit `8748db9`; `Cargo.lock` (`c2a64d8`), `README.md` and
   `docs/INDEX.md` (`2c55f35`) were changed afterwards without regenerating it.
   The `docs-integrity` CI job was therefore red on `main`. Fixed in this pass.
3. **The WAF inspected request heads, not bodies.** SQL injection, XSS and
   traversal payloads in a JSON body or form post passed the shield untouched.
4. **The tunnel handshake signature bound the client identity but not the
   service list.** The relay creates public routing entries from that list, so
   an edited list could claim another hostname.
5. **Shell sessions and public relay requests had no concurrency ceiling** — an
   unauthenticated path that a few thousand connections could exhaust.
6. **SSH authorized keys were read once at startup**, so a revoked key kept
   working until the daemon restarted.

---

## 2. What this pass changed

### Edge shield — inspect the body, not only the head

- `edge/mobilecloud-shield/src/waf.rs`: `WafEngine::inspect` now prepares each
  haystack (URL, query, headers, **body**) once and scans the body up to
  `MAX_INSPECTED_BODY_BYTES` (256 KB). Percent-decoding runs up to three rounds
  until the text stops changing, which defeats double-encoded
  (`%252e%252e%252f`) evasion. New `body_rules()` add SQLi/XSS/traversal/command
  injection rules for the body; the shell-metacharacter and relative-path rules
  **log** rather than block, because a body is far more often prose or JSON than
  a command line.
- `edge/mobilecloud-shield/src/middleware.rs`: `evaluate` takes an optional
  body; new `evaluate_body` runs only the WAF for the relay's second phase, so
  the rate limiter is not charged twice for one request.
- `core-engine/src/main.rs`, `core-engine/src/deployment_auth.rs`: the operator
  API and the deployment listener read the body under an explicit limit (16 KiB
  and 1 MiB) and pass those bytes to the shield. An oversized body is refused
  `413` before it reaches the WAF.

### Edge tunnel — sign the service list, bound the relay

- `edge/mobilecloud-tunnel/src/protocol.rs`: the handshake gains a protocol
  version and a domain separator (`MC-TUNNEL-HS-V2`). The signed message now
  covers a **canonical, sorted encoding of the service list** as well as the
  client id, timestamp, nonce and relay id. `valid_service_name` restricts names
  to hostname labels. A version 1 handshake is refused (`protocol < 2`), because
  it cannot be trusted to say which hostname the client may claim.
- `edge/mobilecloud-tunnel/src/relay.rs`: validates the service list (labels,
  uniqueness) before trusting it, reads each public request body before
  forwarding it and runs the WAF body phase, and bounds concurrent public
  requests with a semaphore (`MOBILECLOUD_RELAY_MAX_CONCURRENT_REQUESTS`,
  default 64) so an unauthenticated client cannot make the relay hold unbounded
  memory.
- `edge/mobilecloud-tunnel/src/client.rs`: sends the protocol version and signs
  the service list.

### Engine — session ceilings and revocation that bites

- `core-engine/src/terminal_gateway/pty_session.rs`: a process-wide semaphore
  bounds concurrent shell sessions (`MOBILECLOUD_MAX_SHELL_SESSIONS`, default
  8); the permit is held for the life of the session.
- `core-engine/src/terminal_gateway/ssh_server.rs`: the authorized-keys file is
  re-read on every authentication attempt, so a key removed by the management
  path stops working at once instead of at the next restart.
- `core-engine/src/terminal_gateway/ws_handler.rs`: the browser CloudShell path
  takes the same session slot, and returns `429` when the ceiling is reached.
- `core-engine/src/proxy/image_optimizer.rs`: loopback hosts (`localhost`,
  `127.0.0.1`, `::1`) are **no longer inserted into every manifest's source
  allowlist**. Loopback used to pass the policy whatever the deployment
  declared, which would become an SSRF pivot into the engine's own listeners.

### Chain Health — from a snapshot to recorded monitoring

- `apps/web-dashboard/lib/server/chain-monitor.ts` (new): records every probe
  observation in `chain_probe_observations`, derives availability and status
  transitions from the recorded rows, raises a configurable alert after a
  consecutive-failure streak, and coalesces overlapping callers into one probe
  run (single-flight) with a minimum interval between probes.
- `api.ts` `GET blockchain/latency` now returns the monitored report (with
  `source`, `measuredFrom`, window, per-probe `history` and `alerts`); `?force=1`
  re-probes. `ChainsView.tsx` and `HomeDashboard.tsx` show alerts, an
  availability strip and a recorded-history bar chart. Trading readiness is
  still **not deployed**; the measurement origin is this single control-plane
  host, not a regional probe fleet.

### CI and integrity

- `.github/workflows/ci.yml`: the `rust` job now also runs
  `cargo test -p mobilecloud-shield --release` and
  `cargo test -p mobilecloud-tunnel --release`, so the edge security work is
  verified in CI rather than only on a developer machine.
- `INTEGRITY_MANIFEST.sha256`: regenerated (`--write`) after reviewing the
  three-line diff, restoring the `docs-integrity` job to green.

---

## 3. Verification

Everything below was run in this pass.

| Check | Command | Result |
| :--- | :--- | :--- |
| Full Rust workspace (default members) | `cargo test` | 266 pass, 0 fail |
| Edge shield tests | `cargo test -p mobilecloud-shield` | 21 pass, 0 fail (+1 doc-test) |
| Edge tunnel tests | `cargo test -p mobilecloud-tunnel` | 16 pass, 0 fail |
| Core engine tests | `cargo test -p core-engine` | 43 pass, 0 fail |
| Console server tests | `node --experimental-strip-types --test lib/server/*.test.ts` | 284 pass, 0 fail |
| Console production build | `npm run build` | success → `.next-production` |
| Feature status generated | `node scripts/render-feature-status.mjs --check` | ok, 29 components |
| Integrity manifest | `node scripts/integrity-manifest.mjs` | ok after `--write` |
| Documentation links | `node scripts/check-docs.mjs` | ok |

New tests added with the fixes: 4 in `waf.rs` (double-encoded traversal, SQLi in
body, body-traversal logged-not-blocked, body scan capped), 4 in `protocol.rs`
(tampered service list, order independence, name labels, legacy handshake
refused), 1 in `relay.rs` (service list well-formedness), 1 in `ssh_server.rs`
(revoked key), and 6 in `chain-monitor.test.ts`.

These are unit and build checks. No infrastructure was touched: no deployment
was executed, no funds were moved, no credential was used, and no production
system was modified.

---

## 4. Security findings

**Addressed in this pass:** the six gaps in §1 (WAF body blind spot, unsigned
service list, unbounded shell sessions, re-read-once SSH keys, unbounded relay
concurrency, loopback SSRF allowlist) plus the CI/integrity gaps.

**Verified sound (re-checked, unchanged):** OIDC code+PKCE with nonce and `azp`,
JWKS verification, refresh rotation; explicit account linking without email
merging; WebAuthn origin/RP checks and counter-replay defence; RBAC fail-closed
on unknown roles; SSRF client that validates resolved addresses and each
redirect hop; per-meter spend caps; trusted-proxy-gated forwarded headers.

**The financial boundary holds.** MobileCloud identity alone cannot authorize a
FurlPay financial action. `integrations/furlpay/src/financial.ts` refuses
`payment.initiate`, `withdrawal.create`, `wallet.sign`, `agent.spend`, limit and
policy changes, card operations and KYC decisions unless the FurlPay session
carries a device-bound WebAuthn step-up completed within five minutes. The ID
token carries no financial scopes or claims. Identity federation is
authentication only.

**Residual risk (open):** the functions runtime is process/resource isolation,
not a filesystem or network jail; tenant isolation on the engine is not
implemented; the deployment body limit (1 MiB) is the WAF's real inspection
boundary, so a payload past 256 KB inside a 1 MiB body is not scanned; no
secret-manager integration and no automated secret scanning in CI.

---

## 5. Chain Health — validation results

- The probes are read-only: Stellar Soroban `getLatestLedger` and XRP Ledger
  Clio `server_info`, 5 s timeout, no credentials, no transaction submission.
- **Locked by test:** overlapping callers share one probe run; a min-interval
  cache serves a cached report and `force` re-probes; availability and
  transitions are derived from the recorded rows (not asserted from the wire);
  an invalid RPC response is `degraded`, never `healthy`; a consecutive-failure
  streak raises the configured alert; a healthy chain raises none.
- **Honest reporting preserved:** a missing measurement shows `—`/`null`, never
  a fabricated zero. The RPC round trip is never presented as transaction,
  consensus or settlement latency, and trading readiness remains "not
  deployed". The measurement origin is a single host and is labelled as such.

---

## 6. Deployment readiness

| Concern | Status | Note |
| :--- | :--- | :--- |
| Edge stack (relay + crowdsec + openobserve + caddy) | `IMPLEMENTED` | `edge/docker/docker-compose.yml`, `.env` overrides required |
| Deploy + atomic rollback | `IMPLEMENTED` | content-addressed promotion in `core-engine` |
| Health / metrics endpoints | `IMPLEMENTED` | excluded from public ingress |
| Staging environment | `ABSENT` | no staging manifests |
| Readiness probes / container healthchecks | `ABSENT` | only liveness |
| Backup, restore drill, RTO/RPO, DR runbook | `NOT_ESTABLISHED` | no documented procedure; no restore rehearsal was performed |
| Secret manager, rotation, secret scanning | `ABSENT` | env/CI secrets only; `OBS_PASSWORD:-changeme` default must be removed before launch |
| Supply chain (audit/deny/SBOM in CI, SHA-pinned actions) | `ABSENT` | SBOM generator exists, not wired |

**Assessment:** what is deployable today is a real single-host edge stack plus a
Next.js console and a Rust engine. A restore test and a staging environment were
**not** built in this pass and are the top operational blockers.

---

## 7. FurlPay integration status

| Item | Status |
| :--- | :--- |
| Relying-party adapter (`integrations/furlpay`) | `IMPLEMENTED` — discovery/JWKS/PKCE/nonce, explicit linking, financial boundary; 9 integration tests |
| OIDC provider end-to-end (browser + adapter) | `IMPLEMENTED` — 40 SSO tests |
| Financial step-up (`stepup.ts` + adapter verify) | `IMPLEMENTED` — 4 tests |
| Identity cannot authorize a transaction | `IMPLEMENTED` — asserted by the integration test |
| Staging round trip against a live FurlPay backend | `NOT_ESTABLISHED` — FurlPay's backend and credentials are not in this repository |
| Android PKCE/OIDC migration | `PARTIAL` — app session and CLI still use cookie/ticket paths |

**Assessment:** the MobileCloud side of the integration is built and tested; the
live callback into FurlPay's production account/session store is a contract and
a deployable module, not a verified live integration.

---

## 8. Proof-of-Reserve readiness

The reconciliation kernel, the Soroban verifier contract and a testnet baseline
exist (`docs/VERIFIED-BASELINE.md`). The contract rejects below-threshold,
duplicate-signer, replay, gap, forged-signature and unauthorized-signer
attestations, and the code path is exercised live on testnet.

`NOT_ESTABLISHED`: quorum key **independence**, licensed **custody**, mainnet
deployment and regulatory filings. **Code and a testnet run do not prove custody
or solvency**, and this document does not claim they do. An independent audit by
a Soroban-experienced firm and a key ceremony remain prerequisites.

---

## 9. Infrastructure maturity

DNS authority, fleet mesh, CloudShell, SSH, functions, workflows, webhooks and
the deployment engine all exist in the repository; none was exercised against a
real fleet in this pass. The chain-health feature is the only monitoring path
that records real observations, and it measures exactly one host. There is no
regional probe fleet, no cross-node mesh transport and no application-side
alert routing.

---

## 10. Milestones A–E

| Milestone | Scope | Status |
| :--- | :--- | :--- |
| **A — Security and foundation** | Edge shield body inspection, tunnel handshake v2 (signed service list), shell/relay concurrency ceilings, SSH revocation-on-read, image-optimizer SSRF fix, CI coverage for the hardened crates, integrity-manifest repair | **Done in this pass** |
| **B — Operational validation** | Backup + restore rehearsal with recorded RTO/RPO, a staging environment, one exercised deploy→rollback cycle, supply-chain gates, readiness probes, a reproducible benchmark suite | **Recommended next** (§11) |
| **C — FurlPay integration** | Adapter, OIDC provider and financial step-up are built and tested; the live staging round trip against FurlPay's backend remains | Pending FurlPay credentials |
| **D — Proof-of-reserve / transparency** | Kernel, contract and testnet baseline exist; quorum key independence, custody and an independent audit are `NOT_ESTABLISHED` | Pending external audit |
| **E — Platform maturity** | Org/tenant isolation, regional probe fleet, mesh transport, secrets manager, billing | Decision-gated programme |

---

## 11. Remaining blockers

- **Needs infrastructure access:** restore drill, staging environment, secret
  manager, regional probes, DNS cutover rehearsal.
- **Needs credentials:** live FurlPay round trip, FCM/APNs, KMS/HSM, an
  independent audit.
- **Needs a decision:** tenant-isolation programme (isolated runner → WASM →
  per-tenant sandboxes), single-node data-plane ceiling vs. scale-out, org
  model.
- **Workable in-repo, not yet done:** `cargo audit`/`npm audit`/`cargo deny` in
  CI, SHA-pinned actions, a reproducible benchmark suite with hardware
  provenance, application-side structured logs and alert rules, runbooks.

---

## 12. Recommended next milestone

**Milestone B — Operational validation.** In order: (a) an actual backup +
restore rehearsal with recorded RTO/RPO on a scratch host; (b) a staging
manifest and one exercised deploy→verify→rollback cycle; (c) supply-chain gates
(`cargo audit`, `npm audit`, SHA-pinned actions, SBOM) and the removal of the
`OBS_PASSWORD:-changeme` default; (d) readiness probes and container
healthchecks; (e) a reproducible benchmark suite that records hardware and
version provenance and never labels a target as achieved.

Milestone C (FurlPay staging round trip) and Milestone D (PoR independence
evidence) stay gated on FurlPay-side credentials and an external auditor, which
this repository cannot supply.

---

## 13. Prioritized remaining tasks

| # | Task | Why | Gate |
| :-- | :--- | :--- | :--- |
| 1 | Backup + restore rehearsal, documented RTO/RPO | The single largest unproven operational claim | scratch host |
| 2 | Staging environment manifests + rollback drill | Environment separation is `ABSENT` | manifests |
| 3 | Add `cargo audit`/`npm audit`/`cargo deny` + SHA-pinned actions | Supply chain | none |
| 4 | Remove the `changeme` default; wire a secret source | Pre-launch checklist item | secret source |
| 5 | Readiness probes + container healthchecks | Only liveness exists today | none |
| 6 | Application-side logging + alert rules into OpenObserve | Observability is backend-only | none |
| 7 | Reproducible benchmark suite with provenance | Needed before any performance claim | none |
| 8 | Tenant-isolation programme (Stage A: isolated runner as the only production path) | Functions runtime is not a jail | decision |
| 9 | Extend CI coverage to the remaining workspace crates (`dns-authority`, `fleet-mesh`, `cli`, `tools/*`) | Tests exist but do not run in CI | none |
| 10 | Live FurlPay staging round trip | Only remaining FurlPay item | FurlPay credentials |
| 11 | Independent PoR audit + key ceremony | Custody and quorum independence are `NOT_ESTABLISHED` | external auditor |

---

## The rule this pass follows

Every change above moves a decision out of the runtime and into configuration or
code that a test can hold: the WAF stopped trusting the head, the tunnel stopped
trusting the service list it did not sign, the shell bound its own concurrency,
and the SSH keys stopped being a startup snapshot. The platform decides; the
request only proposes.
