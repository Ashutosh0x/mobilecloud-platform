# MobileCloud — Implementation Inventory (Phase 1)

**Status:** Phase 1 repository audit deliverable — the inventory that gates all later phases.
**Audit date:** 2026-12-03.
**Method:** repository inspection (LS/Glob/Grep/Read). No claim below is aspirational; each row names the
artifact that evidences it. Test counts are from the committed suites (see §5 for the executed baseline).

Scope rule for this program: MobileCloud is a **deployment / hosting / infrastructure / analytics /
security platform**. The pre-existing `trading-engine/`, `por-kernel/`, `contracts/por-verifier/` and
`tools/por-*` crates are **out of scope for new work**. They are recorded here for completeness and
**must be preserved unchanged**; nothing in this program extends them.

Classification legend (the 7 classes required by the task):

| # | Class | Meaning |
| :-: | :--- | :--- |
| 1 | Implemented & tested | Real code, exercised by a committed test or build. |
| 2 | Implemented, incomplete | Real code, a documented production path is missing. |
| 3 | UI only | A view exists with no backing behaviour. |
| 4 | API only | A route exists with no UI. |
| 5 | Partially integrated | Two halves exist but are not wired together. |
| 6 | Missing | No implementation in this repository. |
| 7 | Security-sensitive | Exists but needs remediation/review before it can be trusted. |

---

## 1. Repository inventory (verified)

| Path | Kind | Language | Verified tests | Class | Notes |
| :--- | :--- | :--- | ---: | :-: | :--- |
| `core-engine/` | Binary (axum) | Rust | 39 | 2 | Build pipeline, Build-Output-v3 proxy, terminal gateway. Not sandboxed (documented). Operator API `:3000`, deployment server `:3001`. |
| `edge/mobilecloud-shield/` | Library | Rust | 11 | 2 | Blocklist, sliding-window rate limiter, regex WAF (head+body, multi-round percent-decode). |
| `edge/mobilecloud-tunnel/` | Binaries | Rust | 7 | 2 | Ed25519 handshake, yamux mux, WSS. Not exercised on real hardware. |
| `dns-authority/` | Binary | Rust | (build) | 2 | Authoritative resolver, wire protocol, geo, metrics, store. |
| `cert-engine/` | Library | Rust | (build) | 2 | ACME client, challenge handling, config. |
| `fleet-mesh/` | Library | Rust | 43 | 2 | Node registry, signed heartbeats, placement. No peer transport. |
| `cli/` | Binary | Rust | (build) | 2 | Device grant + PKCE login. |
| `apps/web-dashboard/` | Next.js 15 app | TypeScript | 371 (44 files) | 1 | Console, realtime gateway, SQLite data plane, identity/SSO, GitHub, builds, DNS, firewall, analytics, webhook outbox. |
| `android-app/` | Android app | Kotlin 2.0 | build+lint | 2 | Compose console, JNI `forkpty` terminal. No JVM unit-test suite. |
| `web-cloudshell/` | Vite app | TypeScript | build only | 2 | Xterm.js browser PTY, file manager. |
| `por-kernel/`, `contracts/por-verifier/`, `tools/por-*`, `trading-engine/` | Crates | Rust | 45+13 / 25 / 4 / 17 | — | **Out of scope — preserve unchanged.** |
| `docs/` | Documentation | Markdown | n/a | — | 40+ guides. Authoritative status: `docs/FEATURE-STATUS.md`. |

**Workspace:** `Cargo.toml` members = 11 Rust crates (9 default). TypeScript apps are standalone
(`apps/web-dashboard`, `web-cloudshell`). There is **no root `docker-compose.yml`**, **no `db/` directory**,
and **no `package.json` workspace root**.

---

## 2. Data layer (the foundation the task targets)

### 2.1 What exists

- **Engine:** `node:sqlite` `DatabaseSync` ([db.ts](file:///C:/Users/ashut/Downloads/Mobile%20cloud/mobilecloud-platform/apps/web-dashboard/lib/server/db.ts)).
- **Pragmas (already correct):** `journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 4000`,
  `synchronous = NORMAL` — satisfies §2's SQLite requirements.
- **Single DB file:** `apps/web-dashboard/data/mobilecloud.db` (override `MOBILECLOUD_DB`).
- **Migrations:** an **inline** ledger, `control_plane_migrations(version INTEGER PRIMARY KEY)`, applied in
  `openDb()` inside one `BEGIN IMMEDIATE` transaction. Versions **1–20** exist (most recent: `email_otps`,
  `dns_provider_connections`, `dns_change_events`, `totp_enrollments`, `recovery_codes`, `pending_2fa`,
  `notification_preferences`). `addColumns()` is a guarded idempotent ALTER helper.
- **Table count:** **71** `CREATE TABLE IF NOT EXISTS` statements in `db.ts` (§2.2).

**This inline ledger is a working migration system, but it is not the ordered-file system §5 asks for.**
Phase 2 will extract it into `db/migrations/*.sql` with up/down/checksum/version tracking **without
breaking existing databases** (they already carry the `control_plane_migrations` rows).

### 2.2 Existing tables (71) mapped to the task's modules

| Task module | Existing tables | Class |
| :--- | :--- | :-: |
| A Identity & Auth | `users`, `accounts`(implicit: single-owner), `sessions`, `access_tokens`, `device_codes`, `pairing_sessions`, `connected_devices`, `credentials`, `webauthn_challenges`, `refresh_tokens`, `oauth_device_codes`, `oauth_authorization_codes`, `oauth_clients`, `oauth_states`, `signing_keys`, `saml_service_providers`, `saml_request_replays`, `scim_tokens`, `scim_groups`, `scim_group_members`, `identity_consents`, `external_identity_links`, `step_up_challenges`, `qr_login_challenges`, `auth_events`, `email_otps`, `totp_enrollments`, `recovery_codes`, `pending_2fa`, `auth_throttle` | 1 |
| B Teams & Permissions | RBAC is code-level (`rbac.ts`, owner/member/viewer); **no `teams`/`team_members`/`roles`/`permissions` tables** | 5 |
| C GitHub | `github_connections`, `repositories`, `oauth_states` | 2 |
| D Projects | `projects`, `settings`, `secrets` (no `project_*` split) | 2 |
| E Deployments | `deployments`, `builds` (no artifact/route/rollback tables) | 2 |
| F Build engine | `builds`, `build_steps`, `build_events` | 2 |
| G Domains & DNS | `domains`, `dns_zones`, `dns_records`, `dns_provider_connections`, `dns_change_events` | 2 |
| H Hosting & Edge | `health_checks`, `pops`, `cache_rules` | 2 |
| I WAF | **none** (edge Rust regex WAF only) | 6 |
| J Firewall | `firewall_rules`, `firewall_events` | 2 |
| K Analytics | `vitals`, `requests` (raw) | 2 |
| L Traffic analytics | `requests`, `firewall_events` | 2 |
| M Observability | `logs`, `chain_probe_observations` | 2 |
| N Storage | `objects`, `db_files`, `drives` | 2 |
| O Functions/Workflows | `functions`, `workflows`, `workflow_runs` | 2 |
| P Webhooks/Events | `webhooks`, `webhook_deliveries`, `events`, `event_cursors` | 1 |
| Q Usage/Billing | `usage_events`, `por_attestations` | 2 |
| R Notifications | `notifications`, `notification_preferences` | 2 |
| — Misc | `invites`, `fleet_policies`, `ledger_entries`, `compliance_rules` | — |

### 2.3 Cache / message tier

**Nothing.** No Redis, Valkey, ioredis, or memcached client anywhere (the only `redis` string match is a
false positive in `OtpInput.tsx`). All §4 work is greenfield.

---

## 3. Application surface

### 3.1 API

- One **catch-all** route file: `app/api/[...path]/route.ts`, dispatched by
  `lib/server/api.ts`. **170** Next.js method/path pairs (documented in `docs/ENDPOINT-INVENTORY.md`).
- Auth surfaces: session cookie + CSRF, API bearer tokens, OAuth/OIDC, SAML, SCIM, device grant, QR login.
- Per-account scoping by `owner_id` is present; RBAC enforced in `rbac.ts`.

### 3.2 Console pages (33)

`analytics, billing, builds, cdn, chains, compliance, databases, deployments, device, dns, domains,
firewall, fleet, functions, furlpay, github, logs, monitoring, observability, projects, regions, reserve,
security, settings, shell, speed, storage, team, trading, workflows` + auth pages. Most are **Class 2**
(real data, incomplete depth); `regions/cdn/fleet/compliance/speed` are closer to **Class 3** (thin UI).

### 3.3 Server modules (`lib/server/*`, 90+ files, 44 test files)

Implemented & tested: `db`, `config`, `api`, `auth`, `passkey`, `twofactor`, `totp`, `otp`, `qrlogin`,
`pairing`, `sessions`, `oauth`, `oidc`, `saml`, `scim`, `ssrf`, `csrf`, `origins`, `throttle`, `audit`,
`events`, `webhook`, `builds`, `builder`, `runtime`, `isolate`, `github`, `github-deploy`, `dns`, `dnshub`,
`dns-providers`, `dns-audit`, `namecheap`, `domain-status`, `domain-validation`, `firewall`, `analytics`,
`metrics`, `health`, `geo`, `metering`, `rbac`, `notifications`, `platform`, `ecosystem`, `theme`,
`workflows`, `realtime`, `blockchain-health`, `chain-monitor`.

### 3.4 Realtime & workers

- `server/realtime.mjs` — authenticated WebSocket gateway; `events` outbox + monotonic `seq` + `event_cursors`
  already give cursor recovery/dedup (outbox is Class 1).
- `server/worker.ts` / `server/run.mjs` / `server/build.mjs` — process runner + build.

### 3.5 Android / CloudShell

- `android-app/`: Compose console, QR-approval intent routed via `MainActivity`/`ConsoleRoot` (Class 2 —
  end-to-end device flow not exercised in CI).
- `web-cloudshell/`: browser PTY (Class 2).

---

## 4. Consolidated classification (roll-up)

| Class | Subsystems |
| :--- | :--- |
| **1 Implemented & tested** | SQLite data plane (WAL/FK), identity/SSO (passkey, OIDC, SAML, SCIM, TOTP, QR, device grant, step-up), webhook/event outbox, RBAC, chain health, CLI auth, FurlPay RP adapter. |
| **2 Implemented, incomplete** | GitHub (OAuth, not App), builds, deployments, domains/DNS, hosting/edge, firewall, analytics, observability, storage, functions/workflows, usage, notifications, Android, CloudShell, functions/workflows runtimes, edge tunnel/shield, fleet mesh, cert/DNS engines. |
| **3 UI only** | `regions`, `cdn`, `fleet`, `compliance`, `speed`, parts of `billing`, `reserve`. |
| **4 API only** | Several `/api/*` endpoints without a dedicated page. |
| **5 Partially integrated** | Teams/RBAC (code matrix, no tables); dashboard→engine dispatch (opt-in, disabled by default). |
| **6 Missing** | **WAF tables**, cache tier (Valkey/Redis), Docker Compose, standalone migration files/seeds/backup scripts, most §3 aggregate/analytics tables, edge/cert/TLS tables, observability tables, billing tables, support tables. |
| **7 Security-sensitive** | Local build preview runs in the plain app UID (documented, not sandboxed); no CI dependency scan; inline migrations have no checksum/down path. |

---

## 5. Executed baseline (must not regress)

`docs/IMPLEMENTATION_AUDIT.md` records: `cargo test` (default members) **175 passed**, `-p por-verifier`
**25 passed**, `por-xdr-toolkit` **4 passed**, dashboard `npm test` **58 tests**. Dashboard suite has since
grown to **44 files / ~371 cases**. Baseline for this program: **zero failing tests**.

---

## 6. What Phase 1 concludes

The platform is a **coherent, tested local build** whose *core* (identity, projects, deployments, builds,
DNS, firewall, analytics, outbox) already exists in a **single SQLite data plane shared by web + Android** —
which is exactly the "one account, one source of truth, one event stream" property the task demands.

The work is therefore **additive, not a rewrite**:

1. **Phase 2** — extract the inline ledger into `db/migrations/*.sql` (+`seeds`, `schema`, `scripts/*`),
   with version tracking, checksums, safe down-migrations, backup/restore, and **no data loss** for
   existing DBs; add the missing §3 tables (WAF, analytics aggregates, observability, edge, billing, teams).
2. **Phase 3** — Valkey (`:6379`) + Redis (`:6380`) + Docker Compose + `.env.example` + `scripts/*-databases.*`.
3. **Phases 4–10** — GitHub App, worker/deployment engine, DNS/TLS, WAF/firewall, analytics/observability,
   webhooks/outbox/workers, web+Android sync.
4. **Phases 11–12** — security hardening + the required test matrix, then the named docs and final report.

**Do not duplicate** any table in §2.2 or any module in §3.3 — extend them.
