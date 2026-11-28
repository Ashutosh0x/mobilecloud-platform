# MobileCloud — Security Audit

**Date:** 2026-11-28
**Scope:** the whole repository at `543f113` — the TypeScript control plane, the
Rust engine, the edge tunnel and shield, the fleet mesh, the crypto and
financial crates, the Android client, the CLI, the deployment and CI
configuration.
**Method:** source reading with a line-level evidence requirement. Every finding
below names the file, the line and the mechanism. A claim that could not be
confirmed against the source is written as *not confirmed* and says what was
checked.
**Status vocabulary:** each finding carries **Open**, **Fixed in this pass** or
**Accepted**.

---

## 1. The severity scale

| Level | Meaning | Fix expectation |
|:--|:--|:--|
| **P0** | Critical. Unauthenticated remote compromise, credential or key disclosure at scale, or a direct path to moving funds. | Immediate, blocks any release |
| **P1** | High. Authenticated compromise, privilege escalation, a bypassed security control, or a false statement of fact presented as fact. | Before the next release |
| **P2** | Medium. A control weakness that materially lowers the cost of an attack or makes a correct configuration easy to get wrong. | This quarter |
| **P3** | Low. Limited-impact weakness or a defence-in-depth gap. | Planned |
| **P4** | Hardening. The control exists but is easy to misconfigure, or a switch exists that disables it. | Planned |
| **P5** | Robustness. A failure mode that turns a control off under load, error or restart. | Planned |
| **P6** | Hygiene. Logging, secret handling, configuration drift. | Planned |
| **P7** | Claims. The repository states something the code does not do. | Immediate — it is a trust problem |
| **P8** | Engineering. A pattern that is safe today and dangerous the moment it is reused. | Planned |
| **P9** | Informational. Recorded for the next reviewer; no action required. | — |

---

## 2. Summary

| Level | Count | Open | Fixed | Accepted |
|:--|--:|--:|--:|--:|
| P0 | 0 | 0 | 0 | 0 |
| P1 | 2 | 2 | 0 | 0 |
| P2 | 1 | 1 | 0 | 0 |
| P3 | 1 | 1 | 0 | 0 |
| P4 | 2 | 1 | 1 | 0 |
| P5 | 1 | 1 | 0 | 0 |
| P6 | 1 | 1 | 0 | 0 |
| P7 | 0 | 0 | 0 | 0 |
| P8 | 1 | 1 | 0 | 0 |
| P9 | 1 | 1 | 0 | 0 |
| **Total** | **10** | **9** | **1** | **0** |

**No P0.** The identity plane's credential handling, its origin policy and its
SSRF client hold up under reading. The two P1 findings are both about
*evidence*: the platform can display a number that nothing in this repository
cryptographically vouches for.

---

## 3. Findings

### P1-01 — The console displays a proof-of-reserve ratio whose quorum signatures are never verified

- **Location:** `apps/web-dashboard/lib/server/por.ts:59` (`validateAttestation`), `apps/web-dashboard/lib/server/api.ts:2356`
- **Status:** Open
- **Mechanism:** `validateAttestation` checks the *shape* of an attestation —
  field types, the basis-point range of `reserveRatioBps`, string lengths — and
  `insertAttestation` writes it verbatim. No quorum signature is checked
  against a signer registry, because the control plane has no registry of the
  attestor's public keys. The console then renders that ratio as the account's
  reserve position.
- **Impact:** any authenticated account can POST an attestation claiming any
  ratio (for example `10000` bps) and the console displays it as a
  proof-of-reserve figure. The on-chain Soroban contract does verify a 3-of-5
  quorum — but the number on the console is not the contract's number, and
  nothing in the UI says so.
- **Existing control:** the console reports `unverified` when *no* attestation
  exists, and the README states custody is `NOT_ESTABLISHED`. Nothing verifies
  a signature when one *is* present.
- **Evidence:** `const validated = validateAttestation(await body(req));`
  — `api.ts:2356`
- **Recommendation:** either verify the quorum in the control plane against a
  configured signer registry, or rename the state so the UI cannot imply a
  cryptographic guarantee: `attested · signatures not verified by this console`.

### P1-02 — The attestor signs with publicly derivable quorum keys

- **Location:** `tools/por-attestor/src/main.rs:101`
- **Status:** Open
- **Mechanism:** the five quorum signers are generated from deterministic
  seeds — `seed[0] = i; seed[31] = i.wrapping_mul(37)` — so the private keys
  of the 3-of-5 quorum are reproducible by anyone who reads the source. The
  tool emits output shaped exactly like a real attestation.
- **Impact:** an attestation produced by this tool carries no evidentiary
  weight whatsoever. Anything that treats its output as evidence is wrong.
- **Existing control:** the README and `features/status.json` both state that
  custody is `NOT_ESTABLISHED` and that the Acurast TEE quorum is a roadmap
  item — the claim is honest. The tool itself does not say so.
- **Evidence:** `let mut seed = [0u8; 32]; seed[0] = i;`
  — `tools/por-attestor/src/main.rs:103`
- **Recommendation:** make the tool refuse to run unless a real key source is
  configured, and stamp its output `demo: not custody`.

### P2-01 — Rate limiting is in-process and in memory

- **Location:** `apps/web-dashboard/lib/server/api.ts:437`
- **Status:** Open
- **Mechanism:** the throttle is a `Map` inside the API process. The budget is
  per process, so a restart resets it and each instance (operator, demo,
  production) enforces its own. The per-target budget for a login is 12 per
  minute and the operation-wide budget is 240 per minute.
- **Impact:** credential stuffing against a multi-instance deployment gets the
  budget multiplied by the instance count, and a crash-looping process resets
  the counters entirely.
- **Existing control:** every credential-consuming endpoint calls `throttle`
  — login, device code, device token, pairing create/scan/status/claim,
  passkey register/finish/login, QR login init/approve, OAuth device code,
  OAuth token, device approve and the protection gate. That coverage is
  complete; only the store is per-process.
- **Evidence:** `if (attempts.size >= 2048) return false;`
  — `api.ts:444` (the map is capped, and the cap *refuses* rather than
  allows, so the overflow behaviour is fail-closed)
- **Recommendation:** move the counters into the database, or state the
  single-node limit in the deployment notes.

### P3-01 — The tunnel relay authenticates clients, not services

- **Location:** `edge/mobilecloud-tunnel/src/relay.rs:254`, `relay.rs:461`
- **Status:** Open
- **Mechanism:** a public request is routed by the `Host` header: the relay
  extracts the service name (`console.furlpay.com` → `console`) and looks it
  up in the registry. The registry is populated from the services a client
  declares in its handshake. The handshake itself is verified against the
  authorized Ed25519 keys — but a client that passes that check may declare
  *any* service name, and there is no per-service binding to the key.
- **Impact:** with one operator this is a trust model, not a vulnerability.
  The moment a second tenant is added to the same relay, an authorized client
  can claim another tenant's subdomain and receive its traffic.
- **Existing control:** the Ed25519 handshake, the nonce replay cache and the
  authorized-key allowlist all apply before a client may register anything.
- **Evidence:** `services = ?handshake.services.iter().map(|s| &s.name)...`
  — `relay.rs:254`
- **Recommendation:** bind each service name to the key that registered it
  before a second tenant is onboarded.

### P4-01 — One environment variable disables the SSRF address validation for every webhook

- **Location:** `apps/web-dashboard/lib/server/webhook.ts` (the `allowPrivate`
  flag passed to `safeRequest`)
- **Status:** **Fixed in this pass**
- **Mechanism:** `MOBILECLOUD_WEBHOOK_ALLOW_PRIVATE=1` told the shared SSRF
  client to accept any address, including loopback and link-local. It was
  meant for local testing, but it applied in production too.
- **Impact:** a single environment variable on a production deployment turns
  off the private-address refusal for every outbound webhook.
- **Fix:** the flag is now ignored when `NODE_ENV=production`. A target the
  SSRF client refuses now also fails the delivery immediately instead of
  consuming the retry budget five times — it will never become deliverable.
  Covered by `lib/server/webhook.test.ts` ("the private-target opt-in is
  refused in production").

### P4-02 — The build runner uses `shell: true` on Windows

- **Location:** `apps/web-dashboard/lib/server/builds.ts:373`
- **Status:** Open
- **Mechanism:** `spawn(plan.command, plan.args, { shell: process.platform === "win32" })`.
  On Windows the arguments are interpreted by `cmd.exe`, where metacharacters
  are meaningful.
- **Impact:** none today. `plan.command` and `plan.args` come from the fixed
  `TRUSTED_COMMANDS` table (`npm run build`, `gradlew.bat --offline
  :app:assembleDebug`) and no user-controlled value reaches them. The moment
  anyone adds a user-controlled argument — a branch name, a project name — it
  becomes a command injection on Windows.
- **Existing control:** the fixed command table *is* the control, and the
  isolation boundary holds: the `repository` target analyses a repository and
  never executes its code.
- **Evidence:** `child = spawn(plan.command, plan.args, { cwd: plan.cwd, shell: process.platform === "win32" });`
  — `builds.ts:373`
- **Recommendation:** drop `shell: true` (or resolve the `.cmd` shim explicitly
  on Windows) before the argument list ever grows.

### P5-01 — A restart resets every rate limit and a busy map refuses everything

- **Location:** `apps/web-dashboard/lib/server/api.ts:437`
- **Status:** Open
- **Mechanism:** the throttle map lives in the process. It is cleaned lazily on
  each call, and it is capped at 2048 keys — when the cap is reached,
  `consume` returns `false` and *every* request to that operation is refused
  with `429` until an entry expires.
- **Impact:** the cap is fail-closed, which is the right choice, but it turns
  a burst of distinct targets (for example a distributed credential-stuffing
  run across many emails) into a self-inflicted denial of service for the
  login endpoint. The reset-on-restart behaviour compounds it.
- **Existing control:** the refusal is deliberate — `return false` rather than
  allowing the request.
- **Recommendation:** separate the map per operation so one noisy operation
  cannot exhaust another's budget.

### P6-01 — Instance-specific paths leak into tracked files

- **Location:** `apps/web-dashboard/next-env.d.ts`, `apps/web-dashboard/tsconfig.json`
- **Status:** Open
- **Mechanism:** Next.js rewrites `next-env.d.ts` with the type path of
  whichever build directory the last process used (`.next-demo`,
  `.next-operator`, `.next-production`) and reformats `tsconfig.json` when it
  adds the include. Running two instances therefore leaves the tracked files
  dirty and makes them disagree with the committed state.
- **Impact:** churn in `git status`, and a reviewer cannot tell from the diff
  whether a configuration change was intentional.
- **Existing control:** the committed `tsconfig.json` now lists every
  instance's type directory, so the *content* is stable even though the
  formatting is not.
- **Recommendation:** generate both files into `.gitignore`d paths, or accept
  the churn and document it.

### P8-01 — Every route lives in one 3,784-line file

- **Location:** `apps/web-dashboard/lib/server/api.ts`
- **Status:** Open
- **Mechanism:** authentication, session management, domain lifecycle, storage,
  teams, billing, webhooks, builds, the PoR endpoint and the observability
  surface are all dispatched from a single module.
- **Impact:** every future change touches the same file; a review cannot be
  scoped; a merge conflict is certain. The file is also the reason this audit
  needed a sub-agent with a dedicated budget.
- **Recommendation:** split by resource, with the shared gate in one place.

### P9-01 — The operations scripts match processes by repository path

- **Location:** `scripts/lib/instances.ps1` (`Test-McOwnedProcess`)
- **Status:** Open
- **Mechanism:** a process is considered owned when its command line contains
  the repository path *and* the web-dashboard path. The scripts additionally
  require the process to own the instance's port, and the supervisor is stopped
  before its children so it cannot respawn them.
- **Impact:** a developer's unrelated process started from this repository
  directory could match the path test. The port check keeps this to a narrow
  window.
- **Recommendation:** match on the resolved executable plus the parent-child
  relationship rather than a path substring.

---

## 4. Audited and found sound

These were checked and are not findings. They are listed so the next reviewer
does not repeat the work.

**Credentials and sessions**
- Passwords are hashed with `scryptSync` and a per-password random salt, and
  compared with `timingSafeEqual` — `lib/server/db.ts:981`.
- Access and refresh tokens are stored as SHA-256 hashes, never in the clear;
  the plaintext is returned exactly once — `lib/server/db.ts`.
- Refresh tokens rotate on every use; a replay revokes the whole family
  (covered by the dashboard test suite).
- `isRetiredPassword` is a **blocklist** of known-bad passwords, not a bypass;
  the login path also runs the costly verifier for accounts that do not exist.
- Sessions are scoped per client type (`android`, `web`, `cli`, `api`), and
  logout clears both the cookie and the CSRF token.
- Every state-changing route passes the CSRF check, and the cookie is
  `HttpOnly`, `SameSite=Lax` and `Secure` behind an HTTPS origin.

**Request handling**
- The origin policy is centralised in `lib/server/origins.ts`: trust comes
  from the environment only, and `Origin`, `Host`, `X-Forwarded-Host` and
  `Forwarded` can select among approved origins but never create one.
- The SSRF client resolves the target itself, refuses every private and
  reserved address, pins the connection to the validated address and
  re-validates each redirect hop.
- SQL: every interpolated fragment is a code constant (`SP_COLUMNS`,
  `USER_COLUMNS`, a fixed `select` template); every value is bound. No
  user-controlled string reaches a query.
- The build runner executes only the two fixed commands. The `repository`
  target analyses and never executes repository code.

**WebAuthn**
- `alg` is pinned (PS256 for the Alpaca JWS), with no algorithm substitution.
- The challenge is stored hashed, single-use, with a five-minute TTL.
- User verification and the user-present flag are both required, and the
  relying-party-id hash is verified.

**Evidence and contracts**
- The ISO 20022 parser is a hand-written bounded subset: a `DOCTYPE` is
  refused outright, only the five predefined character references are expanded,
  and there is no general entity expansion — so neither XXE nor an entity
  expansion bomb is reachable.
- The Soroban contract separates the governance admin from the attestation
  path, protects against sequence replay and enforces the ascending-key
  quorum order.
- The trading engine produces an **unsigned** transaction; the signer is a
  relayer that is not part of this repository, and the engine holds no funded
  key.

**Client and platform**
- The Android manifest sets `allowBackup="false"`, exports only the launcher
  activity, and declares no cleartext traffic. The network security
  configuration forbids cleartext for every domain.
- The console's cookies are `Secure` whenever the effective origin is HTTPS,
  including behind a tunnel.
- CI fails when the generated feature status drifts from
  `features/status.json`, and when the integrity manifest does not match the
  tracked files.

---

## 5. Not audited in this pass

Stated plainly, because an audit that hides its gaps is worth less than one
that names them. These areas were **not** read line by line in this pass:

| Area | Why | Suggested next step |
|:--|:--|:--|
| `core-engine/src/proxy/` — the router, the image optimiser, the compression path | delegated to a sub-audit that failed on a provider billing error mid-run | audit the router's path handling and the optimiser's decompression limits |
| `core-engine/src/terminal_gateway/` — the PTY, the WebSocket origin check, the SSH daemon, file transfer | same | audit the ticket/`Origin` gate and the file-path confinement with symlink cases |
| `edge/mobilecloud-shield/` — the WAF regexes, the rate limiter, the trusted-proxy list | same | check every pattern for catastrophic backtracking and the double-decode order |
| `fleet-mesh/src/` — telemetry trust, revocation coverage, placement poisoning | same | audit the revocation check on every read path |
| `apps/web-dashboard/lib/server/saml.ts` and `scim.ts` in depth | read at a distance only | the signature-wrapping and filter paths deserve a focused pass |
| `.github/workflows/`, the `Dockerfile` and the compose file in depth | read at a distance only | check the action pinning and the image's runtime user |
| `dns-authority/` — the resolver's rate limiting, ANY handling, TCP limits | read at a distance only | this gates the cutover |

---

## 6. Remediation order

1. **P1-01** — decide, in writing, what a number in the console is allowed to
   mean. Either verify it or label it. This is a trust statement, not a bug.
2. **P1-02** — make the attestor refuse to sign without a real key source.
3. **P4-01** — done in this pass; keep the production guard.
4. **P2-01 / P5-01** — move the rate-limit counters out of the process.
5. **P3-01** — bind service names to keys before the second tenant.
6. **P4-02** — remove `shell: true` before the argument list grows.
7. Then commission the six un-audited areas in section 5.
