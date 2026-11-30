# Documentation

The handbook for people is [`index.html`](index.html) (light background). GitHub Pages publishes this `docs/` folder. Setup starts at [`getting-started/INSTALLATION.md`](getting-started/INSTALLATION.md). The markdown map of the new tree is [`README.md`](README.md).

The web console and Android register is [WEB-ANDROID-AUDIT-2026-11.md](WEB-ANDROID-AUDIT-2026-11.md). [SECURITY-AUDIT-2026-11.md](SECURITY-AUDIT-2026-11.md) still describes commit `8305cee`. The current whole-repository pass is [FULL-CODEBASE-AUDIT-2026-11.md](FULL-CODEBASE-AUDIT-2026-11.md).

# FurlPay Proof-of-Reserve Documentation

**Audience:** custodians, CPAs, transfer agents, trading desks, and independent verifiers.
**Every factual claim in this documentation set is tagged with a status** — nothing
unstated is implied.

## Status taxonomy (used throughout)

| Tag | Meaning |
| :--- | :--- |
| `DEPLOYED` | Verified against the live Stellar testnet contract with transaction, state, and event evidence |
| `VERIFIED_SOURCE` | Verified in source and test suite (107 green tests), not necessarily exercised live |
| `NOT_ESTABLISHED` | No evidence exists yet — must never be presented as established |

## The one-paragraph summary

FurlPay publishes a machine-verifiable proof-of-reserve for tokenized assets
(case study: Dinari $ANT). A deterministic reconciliation kernel computes a
reserve ratio in basis points (10,000 = fully backed); 3-of-5 Ed25519 signers
produce a quorum over a domain-separated SHA-256 digest; a Soroban contract
(stellar-xdr 22.1.0, Protocol 30) verifies the quorum on-chain, enforces
monotonic sequences and freshness via `valid_until`, and commits an immutable,
non-retroactive status record (`HEALTHY` / `WARNING` / `CRITICAL`) with a
`POR_AUDIT` event per attestation. The full state machine was exercised live
on testnet on 2026-11-21 — including live rejections of six attack classes.

## Contract & identifiers

| Item | Value |
| :--- | :--- |
| Deployed contract (testnet) | `CDWNCMD6NG652YNX5PV2VLAWW4HMJGFICVE55NSDMSPS76H2VSLOEDPI` |
| WASM hash (on-chain instance) | `8ebcebc32894d39cbd50867249952f8fb0d9b04e6ae1251ccf34c26aad013648` |
| Network | Stellar Testnet (`Test SDF Network ; September 2015`), Protocol 30 |
| Toolchain | `soroban-sdk 22.0.11`, `stellar-xdr 22.1.0`, rpc `30.0.1-6b6ec60c` |

> Redeploying creates a **new contract ID** (no upgrade path); evidence is
> permanently bound to the ID above.

## Document map

| Document | Contents |
| :--- | :--- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Dual-cadence assurance model, component dataflow, platform real-time plane |
| [REALTIME-SYNC.md](REALTIME-SYNC.md) | Unified Web ⇄ Android real-time sync: event envelope, transactional outbox, WebSocket gateway protocol, cursor recovery, discovery, cross-device auth, limits |
| [VERIFIED-BASELINE.md](VERIFIED-BASELINE.md) | T1–T12 testnet evidence: tx hashes, ledgers, live attack rejections |
| [SOLVENCY-MODEL.md](SOLVENCY-MODEL.md) | Basis-point scale, thresholds (10,000 / 9,950), ratio math |
| [PROTOCOL-30-XDR.md](PROTOCOL-30-XDR.md) | XDR wire-format invariants and the `Option<ScVec>` presence flag |
| [GOVERNANCE.md](GOVERNANCE.md) | Gate 7 per-asset policies, validation rules, non-retroactivity |
| [SECURITY-MODEL.md](SECURITY-MODEL.md) | Quorum design, digest scheme, threat matrix |
| [STELLAR-SOROBAN.md](STELLAR-SOROBAN.md) | Contract mechanics, TTL/archival behavior, events |
| [ACURAST-TEE.md](ACURAST-TEE.md) | Attestor signing architecture and TEE roadmap |
| [INTEGRATION-GUIDE.md](INTEGRATION-GUIDE.md) | How to read and independently verify the proof-of-reserve |
| [CLOUDSHELL.md](CLOUDSHELL.md) | The tri-modal terminal: Android app, browser CloudShell, SSH; credential model, web preview, file transfer, session durability |
| [DOMAIN-CONFIGURATION-UI-UX-2026.md](DOMAIN-CONFIGURATION-UI-UX-2026.md) | Domain configuration UX across the web console and Android app: DNS provider auto-detection, verification, SSL/TLS lifecycle, real-time sync, and the state/error matrix |
| [DOMAINS.md](DOMAINS.md) | Honest status ledger for the domain configuration lifecycle: what is implemented per phase, what is not, and how to verify it |
| [CHAINS.md](CHAINS.md) | Live read-only Stellar (Soroban) and XRP Ledger (Clio) mainnet chain health: the endpoints and methods, the refresh cadence, the status semantics, and the trading-readiness boundary |
| [STELLAR-EXECUTION.md](STELLAR-EXECUTION.md) | Native XLM payment execution: paper default, testnet authorization, mainnet rejection, the transaction-hash-before-submit rule, the intent lifecycle and what a confirmed hash means |
| [STELLAR-BENCHMARK.md](STELLAR-BENCHMARK.md) | The measured cost of the Stellar execution path: signing, hashing, the durable writes, a full execution and a reconciliation pass |
| [AUTH.md](AUTH.md) | Unified authentication: passkeys, Login with MobileCloud, CLI device and PKCE grants, scoped sessions, refresh rotation, audit and login risk |
| [ORIGINS.md](ORIGINS.md) | Trusted origins, relying party IDs and reverse proxies: the origin allowlist, WebAuthn RP IDs, tunnels and troubleshooting |
| [GAP-AUDIT-2026-11.md](GAP-AUDIT-2026-11.md) | The P1–P22 gap audit and its closure status: what was fixed in code, what needs a credential, a device or a decision |
| [SECURITY-AUDIT-2026-11.md](SECURITY-AUDIT-2026-11.md) | The security audit: 29 findings ranked P0–P9 with file-level evidence, what was checked and found sound, and the areas this pass did not cover |
| [FULL-CODEBASE-AUDIT-2026-11.md](FULL-CODEBASE-AUDIT-2026-11.md) | The whole-repository audit of 2026-11-29: 34 findings ranked P0–P9 and PN across the control plane, the engine, the edge crates, the DNS authority, the CI, the container build and both clients, with a separate UI/UX register and the eight defects fixed in the same pass |
| [SSO.md](SSO.md) | Custom SSO provider: OIDC discovery and PKCE, ID tokens and JWKS, SAML 2.0 IdP, SCIM 2.0 provisioning, single logout, client administration |
| [IDENTITY-ARCHITECTURE.md](IDENTITY-ARCHITECTURE.md) | Identity-provider boundary, components, client roles and planned work |
| [OIDC-PROVIDER.md](OIDC-PROVIDER.md) | OIDC endpoints, flows, claims, clients and consent |
| [FURLPAY-INTEGRATION.md](FURLPAY-INTEGRATION.md) | FurlPay relying-party integration, logout and financial boundary |
| [FURLPAY-DEPLOYMENT.md](FURLPAY-DEPLOYMENT.md) | furlpay.com DNS, Cloudflare Tunnel, Docker, PWA and deployment verification |
| [FURLPAY-DOMAIN-EXPOSURE-2026.md](FURLPAY-DOMAIN-EXPOSURE-2026.md) | Worldwide domain exposure model: Cloudflare Tunnel, GHCR CI/CD, SSO federation, security hardening and multi-region scaling |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Deploying the identity console: tunnel setup, repository secrets, the CI workflow, verification and operating notes |
| [GITHUB-INTEGRATION.md](GITHUB-INTEGRATION.md) | Linking a GitHub identity, the sealed token, webhook verification, the repository browser and the import flow |
| [BUILD-SYSTEM.md](BUILD-SYSTEM.md) | The live build system: the event protocol, the step timeline, the content-addressed cache decision and the isolation boundary |
| [ACCOUNT-LINKING.md](ACCOUNT-LINKING.md) | Explicit account linking without email merging |
| [SESSION-AND-LOGOUT.md](SESSION-AND-LOGOUT.md) | Session scopes, revocation and logout semantics |
| [KEY-MANAGEMENT.md](KEY-MANAGEMENT.md) | Signing keys, rotation overlap and KMS blocker |
| [IDENTITY-SECURITY.md](IDENTITY-SECURITY.md) | Identity threat controls and residual risks |
| [IDENTITY-OPERATIONS.md](IDENTITY-OPERATIONS.md) | Deployment, health, backup, monitoring and incident runbooks |
| [ROADMAP.md](ROADMAP.md) | Phase 1–6 plan with honest status tags |
| [AUDIT-EVIDENCE.md](AUDIT-EVIDENCE.md) | Integrity manifests, verification scripts, commit anchors |
| [FEATURE-REPORT.md](FEATURE-REPORT.md) | Verified feature-system inventory + cross-client execution audit (operational vs limited vs record-only vs mock vs absent) |
| [FEATURE-STATUS.md](FEATURE-STATUS.md) | Generated component status table; `features/status.json` is authoritative |
| [AUDIT-REMEDIATION-2026-11.md](AUDIT-REMEDIATION-2026-11.md) | Priority-tier audit remediation status: fixed, partial and open findings |
| [SECURITY-UX-AUDIT-2026-12-01.md](SECURITY-UX-AUDIT-2026-12-01.md) | Full Android + web security/UX audit with file-level evidence and remediation order |
| [SECURITY-UX-AUDIT-FIXES.md](SECURITY-UX-AUDIT-FIXES.md) | What was fixed, mitigated or left open after the audit |
| [PASSKEYS-BIOMETRICS.md](PASSKEYS-BIOMETRICS.md) | Passkeys, conditional UI, biometric step-up, app/domain binding and platform gaps |
| [IMPLEMENTATION_AUDIT.md](IMPLEMENTATION_AUDIT.md) | Phase 0 repository audit: component inventory, executed test baseline, and the honest list of absent subsystems |
| [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md) | The 12-phase engineering program with per-phase status, acceptance criteria, and the architecture decision record |
| [SECURITY_THREAT_MODEL.md](SECURITY_THREAT_MODEL.md) | Platform-plane assets, trust boundaries, threat table with control status, and the adversarial test plan |
| [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) | What is deployable today, secrets posture, health/backup/DR gaps, and the pre-launch checklist |
| [OPERATIONAL-READINESS-2026-11.md](OPERATIONAL-READINESS-2026-11.md) | The operational-readiness milestone: repository audit summary, the security-hardening and chain-monitoring changes, tests and results, and Milestones A–E |

## Engineering specs (internal)

- `specs/FP-ENG-2026-DOC-01.md` — Gate 7 governance specification (rev 2.0, post-audit corrected)
- `specs/FP-ENG-2026-QRP-01.md` — Quarterly reporting framework (rev 2.0)
- `specs/FP-ENG-2026-AUD-01.md` — Pre-publication audit & remediation record

## Verification posture (as of 2026-11-21)

- **110 green tests** across the default workspace members (35 core-engine,
  58 por-kernel, 17 trading-engine). The Soroban contract crate
  (`por-verifier`) builds for `wasm32-unknown-unknown` and is verified
  separately.
- **26 regression snapshots** (17 baseline byte-identical + 9 Gate 7).
- **Live:** 6 state-advancing transactions (seq 2→7 contiguous), 6 simulated
  attacks rejected pre-flight, tx ↔ state ↔ event triple-agreement, and an
  independent pure-Python RFC 8032 verification of the 3-of-5 quorum.
- **`NOT_ESTABLISHED` (do not assume):** CPA attestation, licensed custody,
  mainnet deployment, regulatory filings.
