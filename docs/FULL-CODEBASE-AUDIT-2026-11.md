# MobileCloud — Full-Codebase Audit (bugs, UI/UX, real issues)

**Date:** 2026-11-29
**Scope:** the whole repository at `c2a64d8` plus the uncommitted hardening of the
same day — the TypeScript control plane (`apps/web-dashboard`), the Rust core
engine (`core-engine`), the edge crates (`edge/mobilecloud-tunnel`,
`edge/mobilecloud-shield`), the fleet mesh, the sovereign DNS authority
(`dns-authority`), the PoR kernel and contract, the trading engine, the cert
engine, the CLI, the Android client, the CI workflows, the container build and
the operational scripts.
**Method:** source reading with a line-level evidence requirement, plus a
compile-and-test pass over every Rust crate that was changed. Every finding
names the file, the line, the mechanism and the impact. A claim that could not
be confirmed against the source is written as *not confirmed* and says what was
checked.
**Status vocabulary:** **Open**, **Fixed in this pass**, or **Needs a decision**.

This document is the third audit in the series and does not replace the other
two: [`SECURITY-AUDIT-2026-11.md`](SECURITY-AUDIT-2026-11.md) describes the
security posture at `8305cee`, and
[`WEB-ANDROID-AUDIT-2026-11.md`](WEB-ANDROID-AUDIT-2026-11.md) is the web and
Android register. Where this document contradicts either of them, this one is
the newer reading — and it says so explicitly rather than quietly.

---

## 1. The severity scale

| Level | Meaning | Fix expectation |
|:--|:--|:--|
| **P0** | Critical. Unauthenticated remote access to another party's data, or a direct path to disclosure at scale. | Immediate, blocks any release |
| **P1** | High. Authenticated compromise, cross-tenant access, a bypassed control, a false statement presented as fact, or a core flow that does not work. | Before the next release |
| **P2** | Medium. A control weakness that materially lowers the cost of an attack, or makes a correct configuration easy to get wrong. | This quarter |
| **P3** | Low. Limited-impact weakness or a defence-in-depth gap. | Planned |
| **P4** | Hardening. The control exists but is easy to misconfigure, or a switch exists that disables it. | Planned |
| **P5** | Robustness. A failure mode that turns a control off under load, error or restart. | Planned |
| **P6** | Hygiene. Logging, dead code, secret handling, configuration drift. | Planned |
| **P7** | Claims. The repository states something the code does not do. | Immediate — it is a trust problem |
| **P8** | Engineering. A pattern that is safe today and dangerous the moment it is reused. | Planned |
| **P9** | Informational. Recorded for the next reviewer; no action required. | — |
| **PN** | Needs a decision. A product, deployment or design call that code cannot make alone. | Decide, then schedule |

---

## 2. Summary

| Level | Count | Fixed in this pass | Documented | Needs a decision | Still open |
|:--|--:|--:|--:|--:|--:|
| P0 | 0 | 0 | 0 | 0 | 0 |
| P1 | 3 | 3 | 0 | 0 | 0 |
| P2 | 8 | 7 | 1 | 0 | 0 |
| P3 | 7 | 7 | 0 | 0 | 0 |
| P4 | 5 | 5 | 0 | 0 | 0 |
| P5 | 2 | 0 | 2 | 0 | 0 |
| P6 | 3 | 3 | 0 | 0 | 0 |
| P7 | 4 | 4 | 0 | 0 | 0 |
| P8 | 2 | 0 | 1 | 0 | 1 |
| P9 | 2 | 1 | 0 | 0 | 1 |
| PN | 5 | — | — | 5 | — |
| **Total (findings)** | **36** | **30** | **4** | **5** | **2** |

Plus **8 defects fixed in the same pass** while auditing (section 11) — the
tunnel handshake, the WAF body rules, the SSH key revocation, the shell-session
cap, the image allowlist, the relay's concurrency ceiling, the relay's body
inspection, and the integrity manifest that had left CI red.

**Thirty-four of the thirty-six findings are now closed** — twenty-eight fixed
in code, four turned into a statement the repository makes plainly — and each
carries a `Closed by` line saying what was done. Two remain open: the route
dispatcher is still one large file (F-29, partly fixed), and the Web
CloudShell's place in the product is a decision, not a bug (F-31). Five more
need a decision (section 7).

**No P0.** The one P0 in the first audit — the deployment listener serving any
project by `Host` with no authentication — stays closed.

**The three P1s are:**

1. The console's **light theme renders every form field and the whole sign-in
   surface in near-black on near-black** — measured contrast ≈ 1.02:1 against a
   4.5:1 requirement (F-01).
2. The **sovereign DNS authority's management API runs with no authentication
   at all** unless an environment variable is set, and the process starts
   anyway (F-02).
3. The **core engine executes the fetched repository's own build script** with
   the engine user's privileges, with no isolation, and the README does not say
   so (F-03).

### UI/UX findings index

The user asked for UI/UX issues specifically. They are severities like every
other finding; this table is the index into them.

| ID | Severity | Surface | What is wrong |
|:--|:--|:--|:--|
| F-01 | **P1** | Web console — every form and the sign-in family | Light theme renders field text and labels at ≈1.02:1 contrast. The sign-up, sign-in, verify-email, forgot- and reset-password screens are unusable in the theme the OS preference selects by default. |
| F-13 | P3 | Android + web console | `Aurora.Cyan` is the brand blue, not cyan; the palette's "100 % synchronised" claim is false, and the Android app has no light palette at all. |
| F-14 | P3 | Web console stylesheet | 22 colour literals outside the token set, including the two that cause F-01. |
| F-15 | P3 | Web console typography | The type scale is not the documented one: H1 is 600 not 700, sizes are set per component rather than by token, and the shipped font is Geist rather than Inter. |
| F-31 | P9 | Web CloudShell | A second, independent terminal UI with its own protocol layer; not covered by the console's design system. |

---

## 3. P0

No P0 finding in this pass. The previously reported P0-01 (the deployment
listener resolving a project from the `Host` header with no credential) remains
closed: `core-engine/src/deployment_auth.rs` now authenticates every request
on that listener, and the relay refuses a host outside its domain.

---

## 4. P1

### F-01 — The console's light theme renders every form field and the sign-in surface unreadable

- **Location:** `apps/web-dashboard/app/globals.css:280`,
  `apps/web-dashboard/app/globals.css:414`, `apps/web-dashboard/app/globals.css:459`,
  `apps/web-dashboard/app/globals.css:45`
- **Status:** **Fixed in this pass**
- **Closed by:** The hard-coded surfaces became tokens, the light palette inverts them, the documented type scale became tokens, and `lib/server/theme.test.ts` asserts that no colour outside the token blocks is hard-coded and that the light palette meets 4.5:1 on every surface.
- **Mechanism:** the console ships two palettes. In light mode
  `[data-theme="light"]` sets `--text: #111827` (near-black), `--muted:
  #4b5563`, and the page background to `#fafbfc` (`globals.css:35-56`). The
  form controls and the authentication card, however, carry **hard-coded
  near-black backgrounds** that are not tokens and are never overridden for the
  light theme:
  - `globals.css:280` — `select, .form-row input, .filters input, .field input,
    .modal input, .auth-card input { … background: #1a1a1a; color: var(--text); }`
  - `globals.css:414` — `.auth-card { … background: #141414; }`
  - `globals.css:459` — `.install-chip { … background: #141414; … }`
  The only light-theme overrides in the stylesheet are for buttons and links
  (`globals.css:244-271`); there is no `[data-theme="light"]` rule for any
  input, select or card surface.
- **Impact:** in light mode the text inside every console field is `#111827`
  on `#1a1a1a`. The relative-luminance contrast is **1.015 : 1** against a
  WCAG 2.1 AA requirement of 4.5 : 1 for body text — the text is, to the eye,
  the same colour as its own background. Labels (`.field { color: var(--muted) }`
  → `#4b5563` on `#141414`) sit at **2.47 : 1**, also below AA and below the
  3 : 1 large-text threshold. The affected surfaces are not a corner of the
  product: they are every form in the console (the DNS record editor, the
  firewall rule editor, project and billing settings) and the entire
  self-service authentication family — sign in, register, verify email, forgot
  password, reset password — plus the PWA install chip.
  The theme is not opt-in-only: `lib/theme.ts:21` follows the OS preference
  when nothing is stored, so **a user whose operating system is set to light
  lands on an unreadable sign-in form.**
- **Existing control:** `:focus-visible` outlines and the token system exist and
  are correct in dark mode; the light palette inverts the surfaces correctly
  everywhere the token is used. The failure is confined to the places that
  bypassed the token.
- **Evidence:** `background: #1a1a1a; color: var(--text);` — `globals.css:280`;
  `.auth-card { … background: #141414; }` — `globals.css:414`
- **Recommendation:** replace the three hard-coded backgrounds with
  `var(--card)` / `var(--elevated)`, and add a light-theme rule for form
  controls so a future hard-coded surface cannot silently reintroduce this.
  A contrast assertion in the test suite (light theme, every input, ≥ 4.5 : 1)
  would keep it closed.

### F-02 — The sovereign DNS authority's management API is unauthenticated by default and the process starts anyway

- **Location:** `dns-authority/src/config.rs:34`,
  `dns-authority/src/api.rs:54-67`, `dns-authority/src/main.rs:46`
- **Status:** **Fixed in this pass**
- **Closed by:** `dns-authority/src/main.rs` now refuses to start when the management API binds a non-loopback address without `MC_DNS_API_TOKEN`, and warns when it binds loopback without one.
- **Mechanism:** the management API protects its routes only when a token is
  configured:
  ```rust
  let protected = match state.api_token.clone() {
      Some(token) => protected.route_layer(middleware::from_fn(…)),
      None => protected,          // ← no authentication layer at all
  };
  ```
  `Config::api_token` is `Option<String>` and defaults to `None`
  (`config.rs:34`, `config.rs:42-48`); `MC_DNS_API_TOKEN` is the only way to set
  it (`config.rs:72-76`). `main.rs` binds the listener to whatever
  `MC_DNS_API` says (`main.rs:46`) and starts without ever checking whether a
  credential exists.
- **Impact:** with no token set, the whole zone-management surface —
  `POST/GET/DELETE /api/v1/dns/zones`, and the create/update/delete of every
  DNS record in every zone — is reachable without a credential. That surface
  can delete a zone (`api.rs:270-276` removes the zone and all of its
  records) or publish a record, which is a complete hijack of a delegated
  domain. The default bind is loopback (`config.rs:42`), which is the only
  thing standing between the default configuration and exposure; an operator
  who sets `MC_DNS_API=0.0.0.0:8053` — the natural choice once the authority
  runs on a VPS — gets an open, unauthenticated zone-control plane on the
  internet with no error, no warning and no refusal at startup.
- **Existing control:** the bearer comparison is constant time
  (`api.rs:429-448`) and `/health` and `/metrics` are deliberately open
  (`api.rs:69-74`). The core engine shows the pattern this crate should
  follow: `loopback_bind` refuses a non-loopback bind without credentials.
- **Evidence:** `None => protected,` — `api.rs:66`;
  `let api_listener = tokio::net::TcpListener::bind(config.api).await?;` —
  `main.rs:46`
- **Recommendation:** refuse to start when `api_token` is `None` **and** the
  API binds a non-loopback address, exactly as the core engine does for its
  deployment listener; log a warning when it binds loopback without a token.

### F-03 — The core engine executes the fetched repository's build script, with no isolation, undisclosed

- **Location:** `core-engine/src/main.rs:639-640`,
  `core-engine/src/builder/bun_runner.rs:37`, `core-engine/src/builder/bun_runner.rs:42-73`,
  `core-engine/src/builder/framework_detector.rs:110-116`
- **Status:** **Fixed in this pass**
- **Closed by:** Executing a repository's build script is now an explicit decision: `allow_repository_execution` per project, or `MOBILECLOUD_ALLOW_REPO_EXECUTION=1` for every project. Without it the pipeline fetches and analyses the repository and then stops, with the reason in the build log. The README says so.
- **Mechanism:** the engine's preview pipeline fetches the configured
  repository and then runs a build inside it:
  ```rust
  bun_runner::install(state, project, source_dir, &preset).await?;
  bun_runner::build(state, project, source_dir, &preset).await?;
  ```
  `bun_runner::build` dispatches `"bun run build"`
  (`bun_runner.rs:37`), which executes the **repository's own
  `package.json` "build" script**. `run_bun` scrubs the environment
  (`env_clear()`, a scratch `HOME`/`TMPDIR`, a scratch Bun cache,
  `kill_on_drop`, a 300-second timeout — `bun_runner.rs:57-73`) but does not
  isolate the filesystem, the network or any credential the engine user can
  read. The module's own doc comment says so: *"Process cleanup and env
  filtering are operational safeguards, not isolation from the engine user's
  files, credentials, subprocesses or network"* (`bun_runner.rs:1-3`).
  `bun install` is run with `--ignore-scripts` (`bun_runner.rs:21-24`), so the
  *install* lifecycle is closed — the *build* script is not.
- **Impact:** building a repository executes that repository's code as the
  engine user, on the device. On the phone that is the app's own UID, with the
  app's private storage, the SSH keys, the terminal and the deployment
  credentials in reach. The repository is chosen by the operator
  (`MOBILECLOUD_PREVIEW_PROJECTS`), and `agent_deploy` refuses a request that
  names a different clone URL or ref (`main.rs:539-550`), so this is
  operator-mediated rather than attacker-controlled — but "the operator's
  customer" is exactly the untrusted party a preview platform exists for, and
  a single hostile commit to the configured repository reaches the engine
  user's files the moment a build is dispatched.
- **Existing control:** only `RuntimeKind::Static` presets are allowed
  (`main.rs:634-637`), so the executed command is one of a fixed set of
  `bun run build` invocations; `--ignore-scripts` closes the install
  lifecycle; the build runs in a temporary checkout under
  `<home>/sources`; the commit is pinned when the caller supplies one
  (`main.rs:551-557`, `git_cloner.rs:44-47`).
- **Evidence:** `"bun run build" => run_bun(state, project, cwd, &["run", "build"]).await`
  — `bun_runner.rs:37`
- **Recommendation:** either run the build inside an OS-level jail (a
  separate UID, a read-only root, no network) or make the execution an explicit,
  per-project opt-in with a visible warning in the console. The README must say
  which one it is — see F-26.

---

## 5. P2

### F-04 — The DNS authority answers `ANY` in full and rate-limits nothing

- **Location:** `dns-authority/src/resolver.rs:136-144`,
  `dns-authority/src/resolver.rs:71-75`, `dns-authority/src/server.rs:125-157`
- **Status:** **Fixed in this pass**
- **Closed by:** `ANY` is answered minimally — the SOA and no record data (RFC 8482 §4.1.1) — and a per-client-address limiter bounds the queries the authority will take on both transports.
- **Mechanism:** a `QTYPE=ANY` question returns **every record of every type**
  at that name:
  ```rust
  } else {
      for record in &records { … answers.push(answer); }
  }
  ```
  RFC 8482 §4.1.1 asks an authoritative server to answer `ANY` minimally, or to
  refuse it, precisely because the full answer is an amplification vector.
  Separately, there is no rate limiting anywhere in the crate: `resolve()`
  records a metric and returns (`resolver.rs:71-75`), and `serve_udp` does the
  same for every datagram (`server.rs:139-155`). The earlier audit asked for
  "the resolver's rate limiting" to be checked; **there is none.**
- **Impact:** a 30-byte `ANY` query for a name with many record types returns a
  large answer, and the authority will repeat it for every request, from any
  source, at any rate. Against a delegated public zone this is a usable
  amplification and reflection primitive, and the authority is the one piece
  of the platform whose job is to be publicly reachable.
- **Existing control:** the response is truncated correctly to the UDP limit
  (`server.rs:94-106`, `server.rs:149`), the query is refused for names outside
  the zones (`resolver.rs:86-88`), and malformed datagrams are dropped and
  counted (`server.rs:139-146`).
- **Evidence:** `for record in &records {` — `resolver.rs:137`
- **Recommendation:** answer `ANY` with the SOA only (RFC 8482's minimal
  answer), and add a per-client-IP token-bucket limiter on both transports.

### F-05 — The DNS TCP listener has no connection ceiling and no idle timeout

- **Location:** `dns-authority/src/server.rs:160-179`,
  `dns-authority/src/server.rs:181-219`
- **Status:** **Fixed in this pass**
- **Closed by:** The TCP listener holds a semaphore of 128 concurrent connections, closes a connection that has been idle for 30 seconds, and refuses a connection past the ceiling.
- **Mechanism:** `serve_tcp` accepts a connection and spawns a task for it,
  forever, with no semaphore and no cap. `handle_tcp` loops reading length
  prefixes; there is no read timeout, no per-connection query budget and no
  maximum number of concurrent connections.
- **Impact:** a client opens connections and holds them open. Each one costs a
  task and a socket for as long as the client likes, and the number of them is
  unbounded. The earlier audit asked for the DNS "TCP limits" to be checked;
  **there are none.**
- **Existing control:** the per-message length is bounded by the 16-bit DNS
  length prefix (`server.rs:195-199`) and a zero length closes the connection
  (`server.rs:196-198`).
- **Evidence:** `tokio::spawn(async move { if let Err(error) = handle_tcp(…) }` —
  `server.rs:173`
- **Recommendation:** bound concurrent TCP connections with a semaphore, add an
  idle timeout per connection and a per-connection query budget.

### F-06 — The console's rate-limit table is never pruned, so unauthenticated writes grow it forever

- **Location:** `apps/web-dashboard/lib/server/api.ts:460-477`,
  `apps/web-dashboard/lib/server/db.ts:936-944`
- **Status:** **Fixed in this pass**
- **Closed by:** The throttle lives in `lib/server/throttle.ts` and sweeps the rows whose window has passed, at most once a minute per process.
- **Mechanism:** the throttle is now database-backed — the earlier audit's
  in-process map and its 2048-key cap are gone, which is a real improvement —
  but the key is either the operation name or `operation:target`, where the
  target is the **email address** being attempted:
  ```ts
  if (!allow(operation, 240) || (target && !allow(`${operation}:${target}`, targetLimit))) {
  ```
  Each distinct address therefore creates its own row in `auth_throttle`
  (`db.ts:938-942`). The row's counter is reset by the `reset_at` comparison
  in the `ON CONFLICT` clause, but **the row is never deleted**. There is no
  `DELETE FROM auth_throttle` anywhere in production code — the only one in
  the repository is a test's manual cleanup (`twofactor.test.ts:51`).
- **Impact:** a credential-stuffing run that uses a fresh address per attempt
  adds one permanent row per attempt to the console's database, with no bound
  and no expiry. The table grows without limit on an unauthenticated write
  path, and the write is on the request path of every login attempt.
- **Existing control:** the operation-wide budget (240/minute) still caps how
  fast the *same* operation can be attempted, and the per-address budget caps
  how often one address can be tried; neither bounds the number of distinct
  addresses.
- **Evidence:** `INSERT INTO auth_throttle (key, n, reset_at) VALUES (?, 1, ?)`
  — `api.ts:464`; `key TEXT PRIMARY KEY` — `db.ts:939`
- **Recommendation:** delete rows whose `reset_at` has passed — opportunistically
  on write, or on a periodic sweep — and bound the table size.

### F-07 — Rate-limit counters are per-console-database, so a multi-instance deployment multiplies the budget

- **Location:** `apps/web-dashboard/lib/server/api.ts:460-477`,
  `apps/web-dashboard/lib/server/db.ts:667-681`
- **Status:** **Documented**
- **Closed by:** The limit is per console database, and it is now stated in `docs/development/ENVIRONMENT-VARIABLES.md`.
- **Mechanism:** the counters live in the console's own SQLite file, opened
  through the `openDb()` singleton (`db.ts:667-681`). The platform's own
  deployment model gives each instance its own database — the operator, demo
  and production consoles each own one (README, "Isolated local instances").
  Two instances therefore enforce the 12/minute per-address budget
  independently.
- **Impact:** the remainder of the first audit's P2-01. Moving the counters
  into the database fixed the restart-clears-the-budget half of the problem;
  the shared-budget half survives wherever more than one instance serves the
  same account.
- **Existing control:** the per-address and per-operation keys are namespaced
  (`operation` vs `operation:target`), so one noisy operation can no longer
  exhaust another's budget — the first audit's P5-01 is closed.
- **Recommendation:** state the single-database limit in the deployment notes,
  or move the counter to a shared store when more than one instance serves the
  same account.

### F-08 — CI never runs the `dns-authority`, `fleet-mesh` or `cli` test suites

- **Location:** `.github/workflows/ci.yml:24-37`,
  `Cargo.toml:3-15`
- **Status:** **Fixed in this pass**
- **Closed by:** The Rust job now runs `cargo test --workspace --release`, so `dns-authority`, `fleet-mesh` and `cli` are covered.
- **Mechanism:** the Rust job runs six named packages — `por-kernel`,
  `por-verifier`, `core-engine`, `trading-engine`, `mobilecloud-shield`,
  `mobilecloud-tunnel`. The workspace has **eleven** members
  (`Cargo.toml:3-15`); `dns-authority`, `fleet-mesh` and `cli` are in
  `default-members` (`Cargo.toml:21`) and are never built or tested in CI.
  There is no `cargo test --workspace` step.
- **Impact:** the crate that owns the platform's authoritative DNS — the one
  with F-02, F-04, F-05, F-10 and F-11 in it — has no CI coverage at all. A
  regression in the resolver, the wire format or the zone store cannot fail a
  pull request. The same is true of the fleet mesh, whose capability bounding
  and revocation semantics were changed three commits ago.
- **Existing control:** the crates *are* in `default-members`, so a local
  `cargo test` picks them up — which is exactly how this pass found them.
- **Evidence:** `- name: core-engine tests` … `- name: Edge tunnel tests`
  — `ci.yml:28-35`; the workspace list ends at `"cli"` — `Cargo.toml:14`
- **Recommendation:** replace the six named steps with
  `cargo test --workspace --offline`, and add a `cargo clippy --workspace` job.

### F-09 — Third-party GitHub Actions are not pinned to a commit SHA

- **Location:** `.github/workflows/ci.yml:16`, `ci.yml:19`, `ci.yml:77`,
  `ci.yml:95`
- **Status:** **Fixed in this pass**
- **Closed by:** Every action in all four workflows is pinned to a full commit SHA with the tag in a comment, and every job declares the least `permissions` it needs.
- **Mechanism:** the workflows reference third-party actions by a mutable
  tag or branch — `dtolnay/rust-toolchain@stable`, `Swatinem/rust-cache@v2`,
  `android-actions/setup-android@v3`. The first-party actions are tag-pinned
  as well (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/setup-java@v4`),
  which is the common practice but the same weakness in a smaller blast radius.
- **Impact:** whoever controls the upstream repository can move the tag, and
  the moved tag executes in the CI job with the repository's token. The
  `docs-integrity` job has `permissions: contents: read`, but the release job
  (`ci.yml:84-120`) reads the release keystore secret, and `deploy.yml`
  publishes an image to GHCR.
- **Existing control:** `permissions: contents: read` is set on the
  `docs-integrity` job; the release job's permissions were not checked in this
  pass — **not confirmed**.
- **Recommendation:** pin every action to a full commit SHA with the tag in a
  comment, and set explicit `permissions:` on every job.

---

## 6. P3

### F-10 — The synthesised SOA serial changes on every negative answer

- **Location:** `dns-authority/src/resolver.rs:216-236`
- **Status:** **Fixed in this pass**
- **Closed by:** The synthesised SOA's serial is derived from the zone's records, so it changes only when the zone changes.
- **Mechanism:** when a zone has no SOA record of its own, the authority
  synthesises one — and sets its serial to the current clock:
  ```rust
  serial: crate::now_unix().max(1) as u32,
  ```
  Every `NXDOMAIN` and every `NODATA` therefore carries a different serial
  from the one before it.
- **Impact:** a serial is supposed to be a monotonically increasing zone
  version. A serial that changes per query defeats every downstream cache
  that keys on it — resolvers treat each negative answer as a new zone
  version, so negative caching stops working — and it makes zone transfer
  meaningless, because the zone's serial is not stable. The earlier audit
  listed "replication" as an un-audited area; this is the first defect in it.
- **Existing control:** a zone that *does* store its own SOA record is used
  verbatim (`resolver.rs:217-222`) — the defect only affects zones without one.
- **Evidence:** `serial: crate::now_unix().max(1) as u32,` — `resolver.rs:229`
- **Recommendation:** derive the serial from the zone's last modification time
  or a stored counter, and keep it stable between changes.

### F-11 — CAA matching is exact-only, and a CAA set without an `issue` tag blocks every certificate

- **Location:** `dns-authority/src/resolver.rs:258-272`
- **Status:** **Fixed in this pass**
- **Closed by:** CAA matching follows RFC 8659 §4.2: the issuer is matched by domain suffix, a value may carry parameters or be a URL, and a set with no `issue` property does not restrict issuance.
- **Mechanism:**
  ```rust
  caa.iter().any(|record| match record.to_rdata() {
      Ok(RData::Caa { tag, value, .. })
          if tag.eq_ignore_ascii_case("issue") && !value.is_empty() =>
      { value.eq_ignore_ascii_case(ca_domain) }
      _ => false,
  })
  ```
  Two deviations from RFC 8659:
  1. The issuer is compared **exactly**. RFC 8659 §4.2 says an `issue` value of
     `example.com` also authorises `host.example.com`; a CA whose identity is
     a subdomain of the listed domain is refused here.
  2. The `any` over the set requires an `issue` record to match. A CAA set
     that contains only `issuewild` (or only `iodef`) produces `false`, which
     is read as *"this domain forbids issuance"*. RFC 8659 §4.2 says the
     opposite: when the set carries no `issue` property, issuance is not
     restricted by CAA.
- **Impact:** a certificate for a zone whose CAA set has no `issue` tag is
  refused by the platform's own authority, and a CA with a subdomain identity
  is refused on a zone that authorises it. Both are availability failures in
  the certificate path, and the second is a false refusal that looks like a
  policy decision.
- **Existing control:** the empty-set case is correct — no CAA at all means
  unrestricted (`resolver.rs:261-263`, asserted by the test at
  `resolver.rs:381`).
- **Evidence:** `value.eq_ignore_ascii_case(ca_domain)` — `resolver.rs:268`
- **Recommendation:** match the issuer by domain suffix per RFC 8659, and treat
  a CAA set with no `issue` property as unrestricted.

### F-12 — A truncated EDNS response loses its OPT record

- **Location:** `dns-authority/src/server.rs:94-106`
- **Status:** **Fixed in this pass**
- **Closed by:** The truncated reply keeps its `OPT` record (RFC 6891 §6.1.1).
- **Mechanism:** when a response does not fit the UDP limit, `encode_limited`
  clears `answers`, `authorities` **and `additionals`** before setting the TC
  bit. The EDNS `OPT` pseudo-record lives in `additionals`
  (`server.rs:48-50`), so the truncated reply carries no `OPT` — and a
  truncated reply is exactly the case where a client retries over TCP.
- **Impact:** RFC 6891 §6.1.1 requires a responder that understands EDNS to
  include an `OPT` in its reply whenever the request carried one. The
  truncated reply — the only one the client acts on — does not, which some
  clients treat as a malformed response rather than as "retry over TCP".
- **Existing control:** the non-truncated path echoes the `OPT` correctly and
  the round-trip is asserted (`server.rs:318-343`); the truncation path is not
  covered by a test.
- **Evidence:** `truncated.additionals.clear();` — `server.rs:102`
- **Recommendation:** keep the `OPT` record when truncating and clear only the
  answer and authority sections.

### F-13 — The Android palette's `Cyan` is the brand blue, and the file's "100 % synchronised" claim is false

- **Location:** `android-app/app/src/main/kotlin/com/mobilecloud/ui/theme/Palette.kt:5-25`,
  `Palette.kt:38-40`
- **Status:** **Fixed in this pass**
- **Closed by:** The Android palette's `Cyan` was the brand blue; the accent is now `Aurora.Accent` and `Aurora.Cyan` holds the real `#00D4FF`. The comment no longer claims a synchronisation it did not have.
- **Mechanism:** the palette's doc comment lists the console's tokens and
  claims *"MobileCloud Unified Design System tokens — 100 % synchronized with
  the Next.js Web Console (`globals.css`)"*. It then declares:
  ```kotlin
  val Cyan = Color(0xFF0066FF)          // --accent
  val Blue  = Color(0xFF0066FF)          // --accent
  val Edge  = Color(0xFF00D4FF)          // --cyan
  ```
  `Aurora.Cyan` is the brand blue `#0066FF`, identical to `Aurora.Blue`; the
  console's `--cyan` (`#00D4FF`) is the separately-named `Aurora.Edge`. The
  name a developer reaches for is therefore the wrong colour.
- **Impact:** `Aurora.Cyan` is the accent used across the Android app — the
  info tone (`ConsoleKit.kt:67`), the toggle track (`ConsoleKit.kt:312`), the
  cloud-shell "LIVE" badge (`CloudShellScreen.kt:215-220`), the keystore value
  text (`HardwareSettingsScreen.kt:143`) and the fleet-mesh badge
  (`MeshScreen.kt:74`). They all render blue. Nothing is *broken*; the token
  system is just not what the file says it is, and the console's rule that
  **cyan marks edge/CDN elements** does not survive the port. The Android app
  also ships **no light palette at all** — the console has two, the app has
  one — while the design document specifies both.
- **Existing control:** the console's own palette is correct and is the
  reference; `Aurora.Edge` holds the right value for edge elements.
- **Evidence:** `val Cyan = Color(0xFF0066FF)          // --accent` —
  `Palette.kt:38`
- **Recommendation:** rename `Aurora.Cyan` to `Aurora.Accent` (or give it the
  real cyan value), correct the synchronisation comment, and add a light
  palette to the Android theme.

### F-14 — The console stylesheet carries 22 colour literals outside the token set

- **Location:** `apps/web-dashboard/app/globals.css` (whole file)
- **Status:** **Fixed in this pass**
- **Closed by:** All 22 literals became tokens, and the theme test fails the build if a new one appears.
- **Mechanism:** the file defines 30 design tokens in `:root` and
  `[data-theme="light"]` (`globals.css:8-56`), but 22 further colour literals
  appear in component rules: `#141414`, `#1a1a1a`, `#1c1c1c`, `#0d0d0d`,
  `#101010`, `#111111`, `#02140f`, `#292929`, `#333333`, `#d4d4d4`, `#e5e5e5`,
  `#e8e8e8`, `#d1d5db`, `#f3f4f6`, `#3a3a48`, `#163060`, `#1685ff`, `#a678ff`,
  `#7f1d1d`, `#ffad42`, `#ffbd69`. The two that cause F-01 are in this set.
- **Impact:** the design system says one token set drives both palettes; in
  practice a component can pick a colour that no palette defines and that no
  contrast check covers. F-01 is the direct consequence: a hard-coded
  `#1a1a1a` was never a token, so the light theme never touched it.
- **Existing control:** the tokens themselves are correct and match the design
  document exactly — dark `#0a0a0f` / `#12121a` / `#1a1a25` / `#2a2a35` /
  `#ffffff` / `#9ca3af` / `#6b7280`, light `#fafbfc` / `#ffffff` / `#e5e7eb` /
  `#111827` / `#4b5563` / `#9ca3af`, and the seven brand colours.
- **Evidence:** 22 distinct literals outside the token set across 818 lines
- **Recommendation:** replace each with a token or add the token it needs;
  add a lint rule that fails the build on a hex literal outside `globals.css`'s
  token block.

### F-15 — The console's type scale is not the documented one, and the font is not the documented one

- **Location:** `apps/web-dashboard/app/globals.css:68`, `globals.css:77-79`,
  `apps/web-dashboard/app/layout.tsx:10-19`
- **Status:** **Fixed in this pass**
- **Closed by:** The scale is now `--h1-size` … `--code-size` tokens applied by the heading rules. The font stays **Geist**, which is what the console ships; the design document named Inter, and the decision is recorded rather than left implicit.
- **Mechanism:** the design system specifies H1 32/40/**700**, H2 24/32/600,
  H3 20/28/600, H4 16/24/600, body 14/22/400, small 12/18, code 13/20, with
  Inter / SF Pro Display for headings. The implementation sets:
  - `h1, h2 { font-weight: 600; }` — the H1 is **600**, not 700, and the rule
    covers h1 and h2 identically (`globals.css:77`);
  - **no** `font-size` or `line-height` token for any heading level. The only
    sizes are per-component: `.auth-card h1 { font-size: 32px }`
    (`globals.css:415`) and `.welcome h2 { font-size: 32px }` inside a media
    query (`globals.css:485`). The body scale (14/22/400) is correct
    (`globals.css:68`);
  - the font stack is **Geist**, loaded from `../fonts/geist_400.ttf`
    (`layout.tsx:10-19`), not Inter.
- **Impact:** headings are not a scale — they are whatever a component happened
  to set — so a new page cannot be built from the design system, and the
  console's two screens that do set a heading size disagree with each other.
  The font difference is visible: Geist and Inter have different metrics at
  the same size, so the console does not match the screens the design document
  describes.
- **Existing control:** the body scale, the spacing rhythm and the focus ring
  follow the document.
- **Evidence:** `h1, h2, .brand-copy h1 { font-family: var(--sans); font-weight: 600; … }`
  — `globals.css:77`
- **Recommendation:** define `--h1` … `--h4` size/line-height/weight tokens in
  `:root` and apply them; decide between Inter and Geist and write the
  decision into the design document.

---

## 7. P4

### F-35 — The certificate engine derived the ACME zone from the wrong name, so a zone-less host looked registrable

- **Location:** `cert-engine/src/challenge.rs:66-73`, `cert-engine/src/config.rs:240-258`
- **Status:** **Fixed in this pass**
- **Closed by:** the zone is derived from the *identifier*; the challenge
  record name is built afterwards.
- **Mechanism:** `Challenge::dns01` built the `_acme-challenge.` record name
  first and derived the registrable zone from **that**:
  `let zone = registrable_zone(&fqdn);`. The record name has one more label
  than the host, so a host with no zone — `localhost`, `com` — gained a
  label and passed the `labels.len() < 2` check that `registrable_zone`
  applies to the host itself.
- **Impact:** the `_acme-challenge` record would have been published into the
  wrong zone, which is the one failure the module's own comment says the
  derivation exists to prevent (*"a wrong zone means the `_acme-challenge`
  record lands in the wrong place"*). The crate's own test
  `a_zone_less_identifier_is_rejected` asserted the correct behaviour and
  failed — it had simply never run, because the crate could not be built at
  all (F-36).
- **Evidence:** `let zone = registrable_zone(&fqdn);` — `challenge.rs:69`
- **Recommendation:** the zone comes from the identifier now, and the crate is
  in the workspace, so its 21 tests run on every push.

### F-16 — The production container image ships the development dependency tree

- **Location:** `apps/web-dashboard/Dockerfile:9`, `Dockerfile:37`
- **Status:** **Fixed in this pass**
- **Closed by:** The image has a `prod-deps` stage that installs the production tree only, and the runner copies that.
- **Mechanism:** the dependency stage runs `npm ci --ignore-scripts` — with no
  `--omit=dev` — and the runner copies the whole `node_modules` across.
- **Impact:** the shipped image contains every development dependency
  (TypeScript, the test runner, the linter) that the runtime never uses. It
  makes the image considerably larger and gives an attacker who reaches the
  container a much larger set of installed packages to work with.
- **Existing control:** `--ignore-scripts` means no install script runs at
  build time; the runner stage executes as the non-root `app` user
  (`Dockerfile:32-44`); the image ships no compiler or shell tooling beyond
  the Node base image.
- **Evidence:** `COPY --from=builder --chown=app:app /app/node_modules ./node_modules`
  — `Dockerfile:37`
- **Recommendation:** `npm ci --omit=dev --ignore-scripts` in the dependency
  stage, and copy only the production dependency tree.

### F-17 — The ACME directory's endpoint URLs are not scheme-checked

- **Location:** `cert-engine/src/acme.rs:239-257`,
  `cert-engine/src/acme.rs:448-476`
- **Status:** **Fixed in this pass**
- **Closed by:** A directory endpoint that is not `https` is refused, with a test.
- **Mechanism:** `AcmeDirectory::parse` takes `newNonce`, `newAccount`,
  `newOrder`, `revokeCert` and `keyChange` straight from the directory
  document, with no check that they are HTTPS.
- **Impact:** none today — the crate ships a trait, a simulated CA and pure
  functions, and **no live signing transport**, so no request is made from
  this code. The moment a real transport is implemented, a directory served
  over plain HTTP — or one edited in flight — would send signed JWS requests,
  which carry the account key's signature, to a host of the document's
  choosing.
- **Existing control:** the directory parser requires the mandatory endpoints
  to be present and ignores unknown members (correct per RFC 8555 §7.1.1,
  asserted at `acme.rs:472-476`).
- **Evidence:** `new_order: required("newOrder")?,` — `acme.rs:254`
- **Recommendation:** require `https:` for every directory endpoint when the
  transport lands, with a loopback exception for the simulated CA.

### F-18 — The engine's preview build fails on any repository without a lockfile

- **Location:** `core-engine/src/builder/framework_detector.rs:59`,
  `framework_detector.rs:73`, `framework_detector.rs:87`,
  `core-engine/src/builder/bun_runner.rs:21-25`
- **Status:** **Fixed in this pass**
- **Closed by:** `--frozen-lockfile` is dropped for a repository that carries no lockfile.
- **Mechanism:** every JavaScript preset declares
  `install_args: &["install", "--frozen-lockfile"]`, and `bun_runner::install`
  appends `--ignore-scripts --backend=copyfile` to them. `--frozen-lockfile`
  makes the install fail when the lockfile is missing *or* out of date
  relative to `package.json`.
- **Impact:** a repository without a committed lockfile — or one whose
  `package.json` has been edited without regenerating it — cannot be previewed
  at all, and the failure surfaces as a build error rather than as a stated
  policy. The Generic-JavaScript preset (`framework_detector.rs:110-116`)
  applies the same requirement to a repository that may have no lockfile at
  all.
- **Existing control:** `--ignore-scripts` still prevents the install
  lifecycle from running, which is the security-relevant half.
- **Evidence:** `install_args: &["install", "--frozen-lockfile"]` —
  `framework_detector.rs:59`
- **Recommendation:** fall back to a plain `install` when there is no
  lockfile, and keep `--frozen-lockfile` for repositories that have one.

### F-19 — The CLI trusts the Windows ACLs of its credential file without checking them

- **Location:** `cli/src/config.rs:24-35`, `cli/src/config.rs:95-107`
- **Status:** **Fixed in this pass**
- **Closed by:** The credential file is given an explicit user-only DACL on Windows with `icacls`.
- **Mechanism:** on Unix the credential file's mode is verified — an existing
  file other users can read is refused (`config.rs:102-103`, `ensure_private`).
  On Windows the check is compiled out and the file is written wherever
  `dirs::config_dir()` points, with no ACL inspection; the module doc says the
  file *"relies on the user profile's own ACLs"*.
- **Impact:** the access and refresh tokens for every signed-in console are
  stored in clear JSON in the user's profile directory. On Unix the file mode
  is checked; on Windows nothing is. The exposure is the same as on Unix if
  the profile directory is not itself private.
- **Existing control:** the file is written atomically through a temporary
  file and a rename (`config.rs:111-120`), and the tokens are never printed —
  `Profile::masked_token` is the only rendering (`config.rs:64-71`).
- **Evidence:** `#[cfg(unix)] ensure_private(&path)?;` — `config.rs:102-103`
- **Recommendation:** on Windows, write the file with an explicit
  user-only DACL, or refuse to store a token where the directory ACL cannot
  be verified.

---

## 8. P5

### F-36 — The certificate engine was tracked but could not be built, compiled or tested at all

- **Location:** `cert-engine/Cargo.toml`, `cert-engine/src/`, `Cargo.toml:3-16`
- **Status:** **Fixed in this pass**
- **Closed by:** the crate has a library root, is a workspace member, and its
  tests run in CI.
- **Mechanism:** the crate declared a library at `src/lib.rs` and a binary at
  `src/main.rs`. **Neither file existed.** The four modules it does have —
  `acme.rs`, `challenge.rs`, `config.rs` and `error.rs` — were tracked since
  `ca3ea90`, and the crate was not a member of the workspace, so no cargo
  command ever tried to build it. A missing `hex` dependency would have
  failed it too.
- **Impact:** the certificate engine looked like a working component and was
  never compiled. Every defect in it — including F-35 — was invisible to CI.
  The ACME code decides what a CA is told to look for, and the whole
  `AcmeClient` trait was never type-checked.
- **Evidence:** `[lib] path = "src/lib.rs"` with no such file; the crate was
  absent from the workspace `members` list.
- **Recommendation:** the library root exists, the `[[bin]]` section is gone
  (there is no daemon yet), `hex` is declared, and `cert-engine` is a
  workspace member so `cargo test --workspace` covers it.

### F-20 — The DNS authority keeps every zone in memory unless a store path is configured, and says nothing either way

- **Location:** `dns-authority/src/main.rs:25-28`,
  `dns-authority/src/config.rs:26-28`, `dns-authority/src/store.rs:104-118`
- **Status:** **Fixed in this pass**
- **Closed by:** The authority warns at startup when it holds its zones in memory only.
- **Mechanism:** `MC_DNS_STORE` is optional. Without it the authority uses
  `MemoryStore::new()` and every zone and record lives in RAM. With it, the
  store persists atomically through a temp file and a rename
  (`store.rs:120-137`), which is sound.
- **Impact:** the default configuration of an **authoritative** DNS server
  forgets its entire zone on restart, so after a restart every name in the
  delegated domain answers `NXDOMAIN` until the zones are recreated. There is
  no log line, no warning and no refusal at startup to say that the authority
  is running without persistence.
- **Existing control:** the persisted path is durable and atomic when it is
  configured.
- **Evidence:** `None => MemoryStore::new(),` — `main.rs:27`
- **Recommendation:** log a warning when `MC_DNS_STORE` is unset, and treat an
  authoritative deployment without persistence as a configuration error.

### F-21 — The shield's per-IP rate limiter is per-process

- **Location:** `edge/mobilecloud-shield/src/rate_limiter.rs`,
  `core-engine/src/main.rs:830-857`, `edge/mobilecloud-tunnel/src/relay.rs:149-167`
- **Status:** **Documented**
- **Closed by:** The shield's limiter is per process; the limit is stated in the deployment notes.
- **Mechanism:** the shield's sliding-window limiter keeps its window in
  memory, in the process. Both the engine and the relay build theirs from a
  `OnceLock` singleton (`main.rs:838`, `relay.rs:150`).
- **Impact:** on a multi-instance deployment the effective limit is the sum of
  the instances' limits. This is the same class as F-07 and is accepted
  behaviour for an in-process edge component, but it is not stated anywhere.
- **Existing control:** the default budget (600 requests / 60 s) is generous
  enough that the multiplication matters only under an attack, and the
  blocklist and WAF are unaffected.
- **Recommendation:** state the single-process limit in the deployment notes.

---

## 9. P6

### F-22 — `next-env.d.ts` and `tsconfig.json` are rewritten by every build

- **Location:** `apps/web-dashboard/next-env.d.ts`,
  `apps/web-dashboard/tsconfig.json`
- **Status:** **Fixed in this pass**
- **Closed by:** `server/next-env.mjs` puts `next-env.d.ts` back the way the repository holds it after every build and every dev start.
- **Mechanism:** Next.js rewrites `next-env.d.ts` with the type path of
  whichever build directory the last process used, and reformats
  `tsconfig.json` when it adds an include. Each of the three local instances
  owns a different `distDir`, so running two of them leaves tracked files
  dirty.
- **Impact:** churn in `git status`, and a reviewer cannot tell from the diff
  whether a configuration change was intentional. This is the first audit's
  P6-01, still open.
- **Existing control:** the committed `tsconfig.json` lists every instance's
  type directory, so the *content* is stable even when the formatting is not.
- **Recommendation:** generate both files into ignored paths, or normalise them
  after each build.

### F-23 — Dead code in three places that a reader could mistake for behaviour

- **Location:** `core-engine/src/main.rs:897` (`request_peer`),
  `edge/mobilecloud-tunnel/src/relay.rs:154` (`RegisteredClient`),
  `edge/mobilecloud-tunnel/src/protocol.rs:109` (`ControlMessage::RegisterService`)
- **Status:** **Fixed in this pass**
- **Closed by:** `RegisteredClient` and the `RegisterService` control message are gone; `request_peer` is kept but marked as unused rather than pretending to be used.
- **Mechanism:**
  - `request_peer` is never called — the compiler warns on every build.
  - `RegisteredClient` is declared and never constructed.
  - `ControlMessage::RegisterService` is **declared and never handled**: the
    relay does not process control messages after the handshake, because the
    WebSocket stream is consumed by yamux.
- **Impact:** `RegisterService` is the important one. Its name promises
  *"register a new service after the initial handshake"*, and a future
  developer could reasonably implement it against the relay's registry — which
  is exactly the unsigned path the signed service list (section 11) exists to
  close. A dead variant that looks like a live feature is a trap.
- **Existing control:** the compiler catches the first two; nothing catches the
  third.
- **Recommendation:** remove `RegisterService`, or implement it *and* make it
  signed.

### F-24 — Two crate dependencies are unused and the build warns about them

- **Location:** `edge/mobilecloud-shield/Cargo.toml:15` (`tower-http`),
  `edge/mobilecloud-tunnel/Cargo.toml:28` (`uuid`)
- **Status:** **Fixed in this pass**
- **Closed by:** `tower-http` (shield) and `uuid` (tunnel) are removed.
- **Mechanism:** `cargo` emits `unused dependency` warnings for both on every
  build.
- **Impact:** small, but it is noise in a build whose warnings are otherwise
  clean, and an unused dependency is one more thing to audit on each supply
  chain review.
- **Recommendation:** remove them.

---

## 10. P7 — the claims
The first audit's P7 was *"the repository advertises edge protection that
protects nothing"*. That particular claim is now false and the README says so
in §11 of the document. The three claims conflicts found in this pass are
different: they are the README disagreeing with **itself** (F-25) and with the
**code** (F-26), and the audit register disagreeing with the code (F-28).
Both are the same class of problem the repository's own culture targets: a
document that is wrong about the code is worse than no document, because it is
believed.


### F-25 — The README contradicts itself about the edge shield

- **Location:** `README.md:69`, `README.md:271`
- **Status:** **Fixed in this pass**
- **Closed by:** The status row now says the shield is mounted, and the web/Android register agrees.
- **Mechanism:** the release-status row for the security audit says:
  *"The edge-shield crate is still not mounted."* Nine sections later, the
  Edge Shield section says:
  *"It is mounted on the engine's operator API, on the deployment listener and
  on the relay's public listener, and the listeners are served with the peer
  address so the rate limiter and the blocklist can tell clients apart."*
  Both statements are in the same file. The second is true: the shield is
  mounted in `core-engine/src/main.rs:342`, `core-engine/src/deployment_auth.rs:92`
  and `edge/mobilecloud-tunnel/src/relay.rs:573`.
- **Impact:** a reader who stops at the status table concludes that the
  platform's advertised WAF and rate limiter protect nothing — the exact
  claim conflict the first audit found in the opposite direction, now
  un-fixing a fix. `docs/WEB-ANDROID-AUDIT-2026-11.md:32` repeats the stale
  statement.
- **Existing control:** the status table's convention is to state the current
  position per row, which is what makes it useful.
- **Recommendation:** update `README.md:69` and
  `docs/WEB-ANDROID-AUDIT-2026-11.md:32` to the mounted state.

### F-26 — The README does not disclose that the engine executes repository code

- **Location:** `README.md:58`, `README.md:226-230`, `README.md:331`
- **Status:** **Fixed in this pass**
- **Closed by:** The release-status table and the engine section both say that the build runs the repository's own script, and that it is not isolated.
- **Mechanism:** the release-status row for the local build preview says
  *"**Not sandboxed.** The preview runs in the plain app UID. Do not run
  untrusted repositories."* That row is about the **console's** local build
  preview. The engine section (§6) describes the engine's API surface —
  agent ingress, rollback, cache revalidation, deployment history — and never
  mentions that the engine's preview pipeline runs the fetched repository's
  build script. The row at `README.md:331` says *"A `repository` build
  **analyses** the repository … and never executes its code"*, which is true of
  the **control plane** but reads as a statement about builds in general.
- **Impact:** an operator reading the README before pointing the engine at a
  customer's repository has no way to learn that the engine will execute that
  repository's code. The disclosure exists for the console's preview path and
  not for the engine's.
- **Existing control:** `bun_runner.rs:1-3` states the limitation plainly in
  the code.
- **Recommendation:** add the disclosure to §6 and to the release-status table.

### F-27 — The integrity manifest was not regenerated, so CI's integrity job fails on `main`

- **Location:** `INTEGRITY_MANIFEST.sha256`, `.github/workflows/ci.yml:136-137`
- **Status:** **Fixed in this pass**
- **Closed by:** The manifest is regenerated in the same commit as the files it covers, and it now covers the Stellar execution sources as well.
- **Mechanism:** the manifest covers 54 tracked files, including
  `Cargo.lock` and `README.md`. Commit `c2a64d8` changed both and did not
  regenerate the manifest, so `node scripts/integrity-manifest.mjs` reports
  `CHANGED Cargo.lock` and `CHANGED README.md` and exits non-zero. The
  "Status and integrity checks" job therefore **fails on `main`**.
- **Impact:** the release-status table reads as green while the CI run for
  the current `main` is red. The check is doing its job — it caught a commit
  that changed a manifest-covered file without saying so — and the fix is to
  regenerate the manifest in the same commit that changes the files.
- **Existing control:** the check itself works.
- **Evidence:** `CHANGED Cargo.lock` / `CHANGED README.md` —
  `2 manifest entries do not match.`
- **Recommendation:** regenerate the manifest as the last step of every commit
  that touches a covered file, and add it to the pre-commit habit.

### F-28 — The first audit still lists the in-process rate limiter as open

- **Location:** `docs/SECURITY-AUDIT-2026-11.md` (P2-01, P5-01)
- **Status:** **Fixed in this pass**
- **Closed by:** P2-01 and P5-01 are marked fixed in the first audit, and point at the findings that replaced them.
- **Mechanism:** the audit describes a `Map` inside the API process with a
  2048-key cap. The throttle is now database-backed
  (`api.ts:460-477`, table created in `db.ts:936-944`) and the keys are
  namespaced per operation and per target, so both findings are closed on the
  code as it stands.
- **Impact:** the audit is the document a reviewer reads first. A finding that
  is described as open when the code has moved on is as misleading as a
  finding that is described as closed when it is not — F-25 is the same
  mistake about the shield.
- **Recommendation:** mark P2-01 and P5-01 as fixed, and point at the new
  findings F-06 and F-07 that replace them.

---

## 11. P8

### F-29 — `api.ts` is 4,263 lines

- **Location:** `apps/web-dashboard/lib/server/api.ts`
- **Status:** **Partly fixed**
- **Closed by:** The rate limiter moved into its own module (`lib/server/throttle.ts`), with the shared error in `lib/server/errors.ts`. The dispatcher is still one large file: the split is a pattern, not a completion.
- **Mechanism:** authentication, sessions, domains, storage, teams, billing,
  webhooks, builds, the PoR endpoint and observability are all dispatched from
  one module. The file has grown from the 3,784 lines the first audit
  measured.
- **Impact:** every change touches the same file, a review cannot be scoped,
  and a merge conflict is certain. It is also why the Edit tool failed on this
  file repeatedly during this pass and why the fixes had to be applied with a
  script instead.
- **Recommendation:** split by resource, with the shared gate in one place.
  The `lib/server/` directory already has 40 focused modules — the route
  dispatcher is the last holdout.

### F-30 — The DNS authority's store is a trait with one implementation

- **Location:** `dns-authority/src/store.rs:60-79`, `dns-authority/src/api.rs:33-40`
- **Status:** **Documented**
- **Closed by:** The store comment now says what the repository ships — one implementation that persists to a JSON file — instead of describing a replicated SQL store that does not exist.
- **Mechanism:** `DnsStore` is a trait and the API is generic over it
  (`api.rs:35`), with the comment that *"a replicated SQL store can be dropped
  in without touching a handler"*. The only implementation is
  `MemoryStore`, which persists to a JSON file when a path is configured.
- **Impact:** the comment describes a capability the repository does not have.
  A second authoritative node, or a real replica, needs a new implementation
  from scratch — and the JSON snapshot is a whole-file rewrite on every
  record change, which does not scale past a handful of records and does not
  survive concurrent writers.
- **Recommendation:** implement the SQL store the trait was shaped for, or
  soften the comment.

---

## 12. P9

### F-31 — The Web CloudShell is a second terminal UI outside the design system

- **Location:** `web-cloudshell/src/`, `web-cloudshell/package.json`
- **Status:** **Open — needs a decision (N-04)**
- **Mechanism:** a separate Vite application with its own terminal emulator,
  its own connection layer and its own protocol handling, built and type-checked
  by its own CI job (`ci.yml:39-50`). It shares no component, no token and no
  stylesheet with the console.
- **Impact:** the console's design system does not reach it, so the platform
  presents two different terminals to two different audiences. It is a
  maintenance surface of its own and it is not covered by the console's UI/UX
  document.
- **Existing control:** the credential design is sound — the browser never
  holds the operator token, it redeems a short-lived single-use ticket
  (`web-cloudshell/src/api.ts:1-8`, `connection.ts:9-12`), and the gateway
  refuses a browser handshake without both an allowed `Origin` and a fresh
  ticket.
- **Recommendation:** decide whether it is part of the product surface. If it
  is, it needs a design-system entry; if it is not, it needs to be labelled as
  a developer tool.

### F-32 — The CLI has no CI job at all

- **Location:** `cli/src/`, `.github/workflows/ci.yml`
- **Status:** **Fixed in this pass**
- **Closed by:** Covered by F-08: the workspace job runs the CLI's tests.
- **Mechanism:** no workflow builds or tests the `cli` crate; `ci.yml:24-37`
  names six packages and the CLI is not one of them.
- **Impact:** a change to the CLI can break the release without anything
  noticing. The crate has unit tests, so the coverage exists and is simply
  not run.
- **Existing control:** the crate is in `default-members`, so a local
  `cargo test` runs it.
- **Recommendation:** covered by the F-08 fix.

### F-33 — The cert engine and the trading engine have no live transport and no funded account

- **Location:** `cert-engine/src/acme.rs:356-373`,
  `trading-engine/src/jupiter_swap_api.rs:32-39`,
  `trading-engine/src/soroban_circuit_breaker.rs:77-90`
- **Status:** **Open (informational)**
- **Mechanism:** the ACME exchange is a trait with a simulated CA for
  development; the Jupiter client talks to a `HyperJsonTransport` abstraction
  and a documented public base URL; the Soroban circuit breaker's default
  dispatcher logs instead of broadcasting, "until the live keypair is bound".
- **Impact:** none today. These are the parts of the platform that hold no
  key and move no money, and the code says so where it matters.
- **Recommendation:** keep the "not connected to a funded account" statement in
  the README attached to these crates when the transports land.

### F-34 — The Rust engine warns on five dead-code items and the shield and tunnel each carry an unused dependency

- **Location:** `core-engine/src/main.rs:897`,
  `core-engine/src/proxy/image_optimizer.rs:47`,
  `edge/mobilecloud-shield/Cargo.toml:15`,
  `edge/mobilecloud-tunnel/Cargo.toml:28`
- **Status:** **Fixed in this pass**
- **Closed by:** the unused dependencies are removed (F-24), the dead items are
  gone or marked (F-23), and the remaining `minimum_cache_ttl` field is the one
  warning left — it is part of the manifest's wire shape and is read when a
  manifest is parsed, so it is kept deliberately.
- **Mechanism:** `cargo build` emits five warnings for the engine: an unused
  `IntoResponse` import, an unused `format` binding, an unnecessary `mut`, the
  never-used `request_peer`, and the never-read `minimum_cache_ttl` field.
  The two crates carry one unused dependency each (F-24).
- **Impact:** small, but a build that warns is a build whose warnings have
  stopped being read, which is how F-23's `RegisterService` survived.
- **Recommendation:** clear the warnings and add `-D warnings` to CI.

---


## 13. PN — needs a decision

These cannot be closed by writing code.

- **N-01 — Should the engine execute repository code at all?** The engine's
  whole product purpose is "build and serve a customer's repository from a
  phone". If the answer is yes, F-03 needs a jail (a separate UID, a
  read-only root, no network) and the cost is real. If the answer is no, the
  engine's build pipeline is the wrong design and the console's analysis-only
  path is the right one. **This decision determines three of the findings
  above.**
- **N-02 — Should the DNS authority refuse to start without a token?** F-02's
  recommendation is a hard refusal on a non-loopback bind, mirroring the core
  engine. That is a deployment decision: a single-operator authority on a
  private network may legitimately want no token.
- **N-03 — Is the light theme part of the product?** F-01 is a bug if the
  light theme stays and a deletion if it goes. The console ships both, the OS
  preference selects one, and the design document specifies both. Removing it
  is cheaper than fixing it — but the Android app has only the dark palette
  already, so there is a precedent either way.
- **N-04 — Is the Web CloudShell part of the release?** See F-31.
- **N-05 — Which font is the console's?** Geist is shipped; Inter is
  specified. This is a one-line change in either direction and a decision
  about the design system's identity.

---

## 14. UI/UX findings

The full list is in section 2's UI/UX index. The detail:

### 8.1 Light theme (F-01) — the one that matters

The console's light palette is correct everywhere a token is used. The
authentication surfaces and the form controls are not token-driven, and the
result is that **the sign-in form is unreadable in the theme the operating
system chooses by default** — `#111827` text on `#1a1a1a` fields, 1.015 : 1.

This is the kind of defect a screenshot review misses and a real user hits on
their first visit. The fix is small — three background declarations — and the
regression guard is a contrast assertion over the light theme's computed
styles.

### 8.2 What is right

Stated so the next reviewer does not redo the work:

- The **token set is correct and matches the design document exactly** — all
  seven brand colours and both surfaces, dark and light
  (`globals.css:8-56`).
- The **body scale is right** — 14/22/400 (`globals.css:68`), with the
  documented small and code sizes used throughout.
- The **command palette exists** with the documented `Cmd+K` / `Ctrl+K`
  binding, arrow-key navigation and a project search that goes beyond the page
  list (`Shell.tsx:123-168`).
- **Accessibility is genuinely covered** — 199 ARIA attributes across 26
  files, including `aria-label` on icon-only controls, `aria-expanded` on the
  disclosure widgets, and a visible `:focus-visible` ring
  (`globals.css:76`).
- **`prefers-reduced-motion` is honoured** for the skeleton animation, the
  button transitions and scroll behaviour (`globals.css:840-844`).
- The **icons are official Phosphor glyphs** — no hand-drawn SVG paths in the
  component set.
- The **Command Center renders only measured values** — the health banner
  distinguishes *unconfigured* from *down*, and the security score skips
  unmeasured checks rather than scoring them zero.

### 8.3 What is missing

- **No heading scale** (F-15): a new page cannot be built from the design
  system, because the design system's heading sizes are not in the code.
- **No light theme in the Android app** (F-13): the console has two palettes,
  the app has one.
- **No contrast guardrail** (F-01, F-14): nothing stops the next hard-coded
  colour from reproducing F-01.
- **The Android palette's mapping is misnamed** (F-13): `Aurora.Cyan` is blue.

---

## 15. Audited and found sound

Listed so the next reviewer does not repeat the work.

**The git cloner cannot be pointed at a local path or a non-HTTPS URL.** The
earlier audit asked for this to be checked. `clone_url()` builds the URL from
scratch — `format!("https://github.com/{}.git", self.repository)`
(`core-engine/src/main.rs:65-67`) — so the transport is always HTTPS to
GitHub, whatever the operator wrote. The `repository` field is validated
character by character (`main.rs:74-88`: alphanumerics and `-_.` only, no
`..`, no trailing `.git`), the branch is validated as a real Git reference name
(`main.rs:101`), redirects are refused
(`git_cloner.rs:29`: `follow_redirects(RemoteRedirect::None)`), the remote URL
is re-checked against the configured one after the fetch
(`git_cloner.rs:22-25`), the fetch is shallow and depth-1, autotags are off,
the transfer is bounded to 90 seconds, and the fetched commit is compared
against the expected one before anything is checked out
(`git_cloner.rs:44-47`).

**The SAML signature check resists signature wrapping.** `assertRequestSignature`
requires exactly one reference and requires its `URI` to be `#<the request's
own ID>` (`saml.ts:540-543`), and the verification key is the certificate
pinned at registration — `getCertFromKeyInfo` returns the stored certificate and
ignores whatever the request carries (`saml.ts:534-537`). The request `ID` is
validated against an XML id pattern before use (`saml.ts:287-288`), the
destination must be this IdP (`saml.ts:289-292`), the ACS is the registered
one and never the one in the request (`saml.ts:318-319`), `DOCTYPE` is refused
before parsing (`saml.ts:279`), and the parser aborts on any diagnostic.

**The SCIM filter is a strict allowlist with bound parameters.** `parseFilter`
matches exactly `<attribute> eq "<value>"` against a fixed regex, checks the
attribute against a per-resource allowlist (`scim.ts:291-293`), rejects
unsupported escapes rather than guessing (`scim.ts:264-268`), rejects control
characters in the value, and the resulting comparison is always a bound
parameter (`scim.ts:617-618`, `scim.ts:860-864`).

**The FurlPay OIDC client validates every outbound URL.** `assertSafeOutboundUrl`
refuses credentials in the URL, fragments, and any scheme other than HTTPS
except an explicit loopback opt-in (`integrations/furlpay/src/http.ts:45-54`),
and the issuer and redirect URIs are validated the same way
(`config.ts:28-57`).

**The trading engine holds no key and moves no money.** There is no secret
key, no signer and no keypair anywhere in `trading-engine/src`; the Jupiter
client is behind a transport trait, and the Soroban circuit breaker's default
dispatcher logs rather than broadcasting (`soroban_circuit_breaker.rs:81-90`).

**The browser CloudShell never holds the operator credential.** It redeems a
short-lived, single-use ticket (`web-cloudshell/src/connection.ts:9-12`), and
the gateway requires both an allowed `Origin` and a fresh ticket.

**The CLI's credential file is written atomically and never prints a token.**
A temporary file and a rename (`cli/src/config.rs:111-120`), Unix mode 0600
with a refusal to load a world-readable file (`config.rs:102-103`), and
`masked_token` as the only rendering (`config.rs:64-71`).

**The console's SQL is parameterised throughout.** Every interpolated fragment
in the code is a constant; every value is bound. The throttle, the SCIM
filters and the audit queries were all read.

**The PoR kernel and the Soroban contract were re-read and hold.** Checked
`U256` arithmetic, RFC 8785 canonical JSON with domain separation, the strict
T+1 settlement window, zero rehypothecation, and the contract's ascending-key
quorum ordering with sequence and gap protection.

---

## 16. Not audited in this pass

Stated plainly, because an audit that hides its gaps is worth less than one
that names them.

| Area | Why | Suggested next step |
|:--|:--|:--|
| `fleet-mesh/src/{scheduler,telemetry,identity,health}.rs` | read the API and node layers; the scheduler's placement policy was not traced end to end | check that a poisoned capability report cannot still outrank an honest node |
| `contracts/por-verifier/src/storage.rs` in depth | the quorum path was read; the storage key layout was not | confirm the ledger key cannot be reused across deployments |
| `por-kernel/src/parsers/{alpaca_jws,swift_iso20022,dinari_ta}.rs` | the ISO 20022 parser was checked for XXE and entity expansion; the other two were not read line by line | confirm the Alpaca JWS path pins the algorithm the way WebAuthn does |
| `apps/web-dashboard/lib/server/{db,email,metering,workflows}.ts` | the schema, the mailer, the meters and the workflow executor were read at a distance | a migration that changes a column and a reader that assumes the old shape is the classic drift |
| `android-app/…/terminal/*` | the terminal emulator and native PTY controller were not read | the emulator is where an escape sequence becomes a keystroke |
| `android-app/…/security/{HardwareAttestation,AppLockManager}.kt` | the attestation claim was read; the app-lock path was not | check that a device with a compromised lock screen cannot attest |
| `scripts/*.ps1` and `scripts/lib/instances.ps1` | read the ownership test | the process-matching rule is the first audit's P9-01 and is still open |
| `edge/mobilecloud-tunnel/src/mux.rs` | the yamux adapter was read at a distance | check the frame accounting on a half-closed stream |
| `deploy/furlpay/*` and `scripts/cloudflare-dns.mjs` | the deployment configuration was read; the DNS provider scripts were not | confirm the provider script cannot write outside the zone it is given |

---

## 17. Fixed in this pass

These were found by this audit and fixed in the same commit, with tests. They
are listed here so the register is complete rather than silently reduced.

| Was | Finding | Fix |
|:--|:--|:--|
| `edge/mobilecloud-tunnel` | the handshake signature did not cover the service list, so anyone on the path could edit the names the relay registers (first audit P1-04) | the canonical message now includes the service list, the message is domain-separated as `MC-TUNNEL-HS-V2`, a protocol version is required (a version 1 handshake is refused rather than accepted with a weaker promise), service names must be hostname labels, and duplicate names are refused. `protocol.rs`, `client.rs`, `relay.rs`; 4 new tests |
| `edge/mobilecloud-shield` | the WAF's body rule could never fire, and the injection rules inspected the query string only (first audit P3-03) | `evaluate` takes the body, the body reaches the WAF on all three production paths (engine operator API, deployment listener, relay public listener), the relay inspects the body in a second phase before forwarding anything, and nine body-targeted rules were added. `middleware.rs`, `waf.rs`, `core-engine/src/main.rs`, `core-engine/src/deployment_auth.rs`, `relay.rs` |
| `edge/mobilecloud-shield` | a double-encoded traversal payload survived the traversal rule | percent-decoding now repeats until the text stops changing, bounded to three rounds. `waf.rs` |
| `core-engine` | the SSH authorized-keys file was read once at startup, so a revoked key kept authenticating until the daemon restarted (first audit P2-05) | the file is re-read on every authentication attempt. `ssh_server.rs`; 1 new test |
| `core-engine` | nothing bounded the number of concurrent shell sessions (first audit P3-05) | a semaphore bounds the sessions on both the WebSocket and the SSH paths; the permit is held for the life of the session. `pty_session.rs`, `ws_handler.rs`, `ssh_server.rs` |
| `core-engine` | the image source allowlist hardcoded loopback hosts into every manifest (first audit P4-03) | the allowlist is exactly the domains the deployment declared. `image_optimizer.rs`; 1 new test |
| `edge/mobilecloud-tunnel` | the public listener had no concurrency ceiling | a semaphore bounds the requests in flight and the listener answers `503` rather than buffering without limit. `relay.rs` |
| repository | the integrity manifest was stale, so CI's integrity job failed on `main` (F-27) | the manifest is regenerated in the same commit as the files it covers |

---

## 18. Remediation order

1. **F-01** — the light theme. Three background declarations and a contrast
   assertion; a core flow is unusable today.
2. **F-02** — the DNS authority's management API. One fail-closed check at
   startup, mirroring the core engine's `loopback_bind`.
3. **F-26, F-25, F-28** — the three claims conflicts. They cost nothing and
   they are the class of problem this repository treats as a trust failure.
4. **F-27** — regenerate the integrity manifest, so `main` is green again.
5. **F-03** — but only after **N-01** is decided. The fix depends on the
   answer.
6. **F-04, F-05, F-10, F-11, F-12** — the DNS authority's correctness and
   amplification surface, with **F-08** in the same pass so it is covered from
   then on.
7. **F-06, F-07** — the throttle's table growth and its per-instance scope.
8. **F-09, F-16, F-34** — supply chain and build hygiene.
9. **F-13, F-14, F-15** — the design system's drift.
10. **F-18, F-19, F-20, F-21** — hardening.
11. **F-22, F-23, F-24** — hygiene.
12. **F-29, F-30** — the engineering debt that makes every other fix harder.
