# FurlPay MobileCloud (2026)

![Status](https://img.shields.io/badge/status-active%20development-00DDB5?style=for-the-badge)
![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20Android%20%C2%B7%20Web-0A0A0A?style=for-the-badge)
![Security](https://img.shields.io/badge/traffic-mTLS%20%2F%20TLS%201.3-005571?style=for-the-badge&logo=letsencrypt&logoColor=white)
![Ledger](https://img.shields.io/badge/ledger-isolated%20to%20control--plane-FFB020?style=for-the-badge)

Self-recovering, multi-device infrastructure for FurlPay: a **durable cloud
control/ledger plane** plus **ephemeral, self-healing edge nodes** (a Windows 11
PC as the `primary` compute node and an Android phone as the `secondary` edge).
Every "always-on" guarantee is backed by a deterministic recovery path rather
than an assumption that a device stays up.
 **Download the signed Android edge build:** [`mobilecloud-edge-1.0.0-autostart.apk`](https://github.com/Ashutosh0x/mobilecloud-platform/releases/download/mobilecloud-edge-v1.0.0-autostart/mobilecloud-edge-1.0.0-autostart.apk) · [release notes & checksums](https://github.com/Ashutosh0x/mobilecloud-platform/releases/tag/mobilecloud-edge-v1.0.0-autostart) · Windows installs as a boot-start service ([§3.6](#36-boot-time-autostart-power-on--serving-without-a-logon)).


> **Core rule — financial isolation.** Authoritative ledgers, settlement logic
> and signing keys live **only** in `control-plane/`. Edge nodes never hold
> ledger-write privileges; they receive short-lived, scoped JWTs
> (`edge:serve`, `cache:read`, `health:report`) from heartbeats. The only
> ledger-capable role is `cloud-ledger` (`ledger:intent:create`).

---

## Tech stack

**Control plane & security**

![Go](https://img.shields.io/badge/Go-1.22+-00ADD8?style=for-the-badge&logo=go&logoColor=white)
![ES256 JWT](https://img.shields.io/badge/JWT-ES256%20%C2%B7%20ECDSA%20P--256-000000?style=for-the-badge&logo=jsonwebtokens&logoColor=white)
![mTLS](https://img.shields.io/badge/mTLS-TLS%201.3-005571?style=for-the-badge&logo=letsencrypt&logoColor=white)

**Edge (Cloudflare)**

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare%20Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Durable Objects](https://img.shields.io/badge/Durable%20Objects-SQLite%20%2B%20WS%20Hibernation-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Wrangler](https://img.shields.io/badge/Wrangler-4.x-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)

**Windows primary node**

![Windows 11](https://img.shields.io/badge/Windows%2011-24H2%2F25H2%2F26H2-0078D4?style=for-the-badge&logo=windows11&logoColor=white)
![WSL2](https://img.shields.io/badge/WSL2-systemd-4D4D4D?style=for-the-badge&logo=linux&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-CE-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![PowerShell](https://img.shields.io/badge/PowerShell-5391FE?style=for-the-badge&logo=powershell&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-26-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)

**Android secondary edge**

![Kotlin](https://img.shields.io/badge/Kotlin-2.1-7F52FF?style=for-the-badge&logo=kotlin&logoColor=white)
![Android](https://img.shields.io/badge/Android-15%2F16%2F17%20%2B%20QPR2-3DDC84?style=for-the-badge&logo=android&logoColor=white)
![Jetpack Compose](https://img.shields.io/badge/Jetpack%20Compose-Material%203-4285F4?style=for-the-badge&logo=jetpackcompose&logoColor=white)
![Room](https://img.shields.io/badge/Room-SQLite%20SSOT-3DDC84?style=for-the-badge&logo=android&logoColor=white)
![WorkManager](https://img.shields.io/badge/WorkManager-3DDC84?style=for-the-badge&logo=android&logoColor=white)

**Web PWA**

![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?style=for-the-badge&logo=vite&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![PWA](https://img.shields.io/badge/PWA-IndexedDB%20%2B%20SW%20Sync-5A0FC8?style=for-the-badge&logo=pwa&logoColor=white)

---

## Project status

| Subsystem | State | Verified |
| :--- | :--- | :--- |
| `control-plane/` | Implemented | `go vet` clean · **21 tests pass / 0 fail** |
| `cloudflare/` | Implemented | `tsc` clean · **18 tests pass** |
| `windows-node/` | Implemented | agent `tsc` clean · 6 PowerShell scripts parse OK |
| `android-app/` | Implemented | `assembleDebug` + `assembleRelease` **BUILD SUCCESSFUL** (R8 + `lintVitalRelease` clean) · **67 unit tests / 0 fail** |
| `web-app/` | Implemented | `tsc` clean · **13 tests pass** · `vite build` OK |

All five subsystems are scaffolded, wired to the shared interface contract
below, and independently verified. See [§7](#7-verified-test-evidence).

---

## 1. Repository layout

| Subsystem | Path | Stack | Role |
| :--- | :--- | :--- | :--- |
| A. Control Plane | [`control-plane/`](control-plane/) | Go 1.22+ | mTLS node registry, scope-token issuer, ledger-isolation boundary |
| B. Cloudflare Edge | [`cloudflare/`](cloudflare/) | Workers + Durable Objects (SQLite) | L7 router, sync coordinator, reverse tunnel to the mobile edge |
| C. Windows Node | [`windows-node/`](windows-node/) | PowerShell + WSL2 systemd + Docker CE + Node/TS | Pre-login primary compute + readiness gate |
| D. Android App | [`android-app/`](android-app/) | Kotlin + Compose M3 + Room + WorkManager | Native secondary edge (foreground service + SSOT) |
| E. Web PWA | [`web-app/`](web-app/) | React 19 + TS + Vite | Offline-first client + Fleet Ops console |

---

## 2. Interfaces that interlock the subsystems

These contracts are the seams that every subsystem implements. They are the
authoritative interface definition — treat changes here as breaking.

### 2.1 Roles, scopes and tokens

| Role | Granted scopes |
| :--- | :--- |
| `primary` | `edge:serve`, `cache:read`, `health:report` |
| `secondary` | `edge:serve`, `cache:read`, `health:report` |
| `cloud-ledger` | `ledger:intent:create`, `health:report` |

Tokens are **ES256** JWTs (ECDSA P-256 + SHA-256), issuer
`furlpay-control-plane`, default TTL 5 minutes. `kid` defaults to `cp-2026-01`.

### 2.2 Control-plane HTTP surface (mTLS required on `/v1/*`)

| Method + Path | Purpose |
| :--- | :--- |
| `GET /healthz` | Liveness (no mTLS). |
| `POST /v1/nodes/register` | Register a node by role. |
| `POST /v1/nodes/heartbeat` | Heartbeat; returns `ttl_sec`, `allowed_scopes`, signed `token`, `head_seq`. |
| `GET /v1/nodes/topology` | Current node topology view. |
| `POST /v1/ledger/intents` | Create a ledger intent — **requires `ledger:intent:create`** (else `403 scope_denied`). |

The node id in the body must equal the client certificate `Subject.CommonName`,
otherwise the request is rejected `403 node_id_cn_mismatch`.

### 2.3 Edge router surface (`cloudflare/`)

| Route | Behaviour |
| :--- | :--- |
| `/healthz` | Worker liveness. |
| `/api/v1/sync` | WebSocket upgrade → `FurlPaySyncCoordinatorDO`. |
| `/api/v1/mutations` | REST mutation push → `FurlPaySyncCoordinatorDO`. |
| `/edge/connect` | mTLS terminate (`certVerified == "SUCCESS"` and not revoked). |
| `GET` / `/api/v1/edge/*` | Reverse tunnel to the PC origin via `MobileEdgeTunnelDO`; falls back to `cloud_only` on timeout. |

### 2.4 Sync protocol (JSON envelopes)

Client → Coordinator:

- `SYNC_HELLO { type, node_id, role, last_seq }`
- `MUTATION_PUSH { type, idempotency_key, kind, payload, origin_node, base_seq }`

Coordinator → client:

- `SYNC_DELTAS { type, events, head_seq }`
- `SYNC_CAUGHT_UP { type, head_seq }`
- `MUTATION_ACK { type, idempotency_key, seq, authoritative }`
- `SYNC_EVENT_LIVE { type, event }`
- `ERROR { type, code, message }`

Delta log replay is `WHERE seq > last_seq LIMIT 500`. `authoritative = 1` only
when `origin_node === "cloud-ledger"`.

### 2.5 Anti-split-brain readiness gate (PC + agent)

The PC must **not** serve stale state after a crash. `/healthz` holds traffic
off until the node has replayed all missed deltas:

| Condition | HTTP | Body |
| :--- | :---: | :--- |
| `local_seq >= head_seq` and not draining | `200` | `{"status":"healthy","local_seq":N,"head_seq":N}` |
| replaying missed deltas (`local_seq < head_seq`) | `503` | `{"status":"catching_up","local_seq":N,"head_seq":M}` |
| drain / maintenance enabled | `503` | `{"status":"draining","local_seq":N,"head_seq":N}` |

`POST /ops/drain` (Bearer `OPS_TOKEN`) with `{"drain":true|false}` returns
`{"draining":bool}`.

---

## 3. Setup

Prerequisites (verified toolchain: Go 1.22.4, Node 26.x / npm 12.x, `wrangler`
4.x; Java 17 + Android SDK 36 for the Android app).

### 3.1 Control plane (`control-plane/`)

```bash
cd control-plane
go vet ./...
go test ./...
go run ./cmd/controlplane
```

Configuration is via environment variables:

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `CONTROL_PLANE_ADDR` | `:9443` | mTLS listener address |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | — | Server certificate/key (PEM) |
| `CLIENT_CA_FILE` | — | CA bundle used to verify node client certs |
| `SIGNING_KEY_FILE` | ephemeral | PKCS#8 PEM ECDSA P-256 signing key |
| `SIGNING_KEY_ID` | `cp-2026-01` | JWT `kid` |
| `TOKEN_TTL` | `5m` | Scope-token lifetime |
| `NODE_TTL` | `35s` | Heartbeat staleness window (2× ⇒ `UNHEALTHY`) |
| `REAP_INTERVAL` | `10s` | Background reaper interval |

### 3.2 Cloudflare edge (`cloudflare/`)

```bash
cd cloudflare
npm install
npm run typecheck
npm test
npm run build     # wrangler deploy --dry-run --outdir=dist
npm run deploy    # wrangler deploy
```

Bindings (see [`wrangler.toml`](cloudflare/wrangler.toml)):
`MOBILE_EDGE_TUNNEL_DO` → `MobileEdgeTunnelDO`,
`FURPAY_SYNC_COORDINATOR_DO` → `FurlPaySyncCoordinatorDO`, var `PC_ORIGIN_URL`.
Both DO classes are `new_sqlite_classes` (WebSocket hibernation + `ctx.storage.sql`).

### 3.3 Windows node (`windows-node/`)

Full step-by-step instructions live in
[`windows-node/README.md`](windows-node/README.md). Order: power policy →
WSL2 config → Docker CE in WSL2 → compose stack → agent → TPM mTLS →
cloudflared service → boot task → watchdog. Key point: **Docker Desktop cannot
host containers before an interactive logon**, so production runs Docker Engine
inside a `systemd`-enabled WSL2 distribution started at boot.

### 3.4 Android app (`android-app/`)

```bash
cd android-app
./gradlew :app:assembleDebug
./gradlew :app:testDebugUnitTest
```

`namespace`/`applicationId` = `com.furlpay.edge`, `compileSdk`/`targetSdk` = 36,
`minSdk` = 31. The Android 17 QPR2 (API 37) declarative `<memory-budget>` tags
are isolated in `app/src/qpr2/AndroidManifest.xml` and only merged with
`-Pfurlpay.qpr2MemoryBudget=true`.

Prebuilt, signed artifact: [`mobilecloud-edge-v1.0.0-autostart.apk`](https://github.com/Ashutosh0x/mobilecloud-platform/releases/tag/mobilecloud-edge-v1.0.0-autostart)
attached to the releases page (install notes, checksums and signing fingerprint there).

### 3.5 Web PWA (`web-app/`)

```bash
cd web-app
npm install
npm run typecheck
npm test
npm run build
npm run dev
```

### 3.6 Boot-time autostart (power-on → serving, without a logon)

Both edge nodes are designed to come back by themselves after a power loss, but
the OS mechanism differs and neither can be faked.

**Windows 11 — a service, never a shortcut.** Only a Windows service (or a
scheduled task with the `AtStartup` trigger) runs before an interactive logon; a
Startup-folder entry is logon-only and therefore unsuitable for an unattended
node. Register the node supervisor with:

| Setting | Value |
| :--- | :--- |
| Start type | `Automatic` — starts at boot in Session 0 |
| Account | `LocalSystem` (needed to depend on `WslService`) |
| Recovery | `sc.exe failure <svc> reset= 86400 actions= restart/5000/restart/15000/restart/60000` |
| Dependency | `WslService` when the Docker stack runs inside WSL2 |
| Health probe | `http://127.0.0.1:8080/healthz` (loopback only, `/metrics` alongside) |
| Data | `%ProgramData%\<node>\` with SYSTEM + Administrators ACL only |

The supervisor is the only component allowed to own long-lived children
(`cloudflared`, the WSL stack): it spawns them with `CREATE_NO_WINDOW` and no
stdio pipes, restarts them with capped exponential backoff, drains them on
`Stop-Service`, and reports readiness independently of the heartbeat so a dead
tunnel cannot stall the health loop. Measured idle cost on Windows 11: ~10 MB
working set, one thread, 0 % CPU over a 10 s sample — the heartbeat parks while
`control_plane_url` is still a placeholder, and the loopback tunnel probe only
runs when a probe target is configured.

**Android 12–17 — `BOOT_COMPLETED` receiver → permitted foreground service.**
`RECEIVE_BOOT_COMPLETED` plus a non-exported receiver that starts the node:

- the receiver may start the `specialUse` FGS directly — Android 15's boot
  restriction only bans `dataSync`, `camera`, `mediaPlayback`, `phoneCall`,
  `mediaProjection` and `microphone`, and throws
  `ForegroundServiceStartNotAllowedException` for those;
- an OS refusal falls back to an expedited **unique** `WorkManager` job, while a
  15-minute unique periodic sweep (network-constrained) stays armed as the
  safety net;
- an explicit user pause is **durable**: it cancels both work requests and
  survives reboots and package updates, so the watchdog can never resurrect a
  node the user switched off;
- the heartbeat cadence is adaptive rather than fixed — 60 s while healthy,
  120 s in power-save or at moderate thermal status, and exponential backoff to
  a 10-minute cap after consecutive failures;
- a force-stopped app is not resurrected (that is the OS contract); the UI says
  so instead of pretending otherwise.

Acceptance for both platforms: reboot, do **not** log in, wait two heartbeat
intervals, then check `GET /healthz` on the PC and the control plane's "last
seen" for the phone.

**Release artifact.** Tag
[`mobilecloud-edge-v1.0.0-autostart`](https://github.com/Ashutosh0x/mobilecloud-platform/releases/tag/mobilecloud-edge-v1.0.0-autostart)
ships `mobilecloud-edge-1.0.0-autostart.apk` — R8-minified, signed with the
project's release key, SHA-256 published next to it. Sideload with
`adb install -r mobilecloud-edge-1.0.0-autostart.apk`, open the app once, and
accept the battery-exemption prompt the onboarding screen shows; from then on a
reboot brings the node back without any interaction.

---

## 4. Certificate provisioning (private PKI for development)

Production identities are hardware-backed: **Windows TPM 2.0**
(`Microsoft Platform Crypto Provider`, NonExportable) and **Android
`AndroidKeyStore` EC P-256 StrongBox** (TEE fallback). Both present client
certificates to the control plane and to the Cloudflare `/edge/connect`
endpoint, which enforce `tls.RequireAndVerifyClientCert` + `tls.VersionTLS13`.

For local development, mint a throwaway PKI with [`step-ca`](https://smallstep.com/docs/step-ca/):

```bash
# 1. Bring up a local CA
step ca init --name "FurlPay Dev CA" --dns localhost --address 127.0.0.1:9000 \
  --provisioner dev --password-file ./pki/ca.pw
step-ca ./pki/config/ca.json --password-file ./pki/ca.pw &

# 2. Server certificate for the control plane (mTLS listener on :9443)
step ca certificate "control-plane.furlpay.internal" ./pki/server.crt ./pki/server.key \
  --ca-url https://127.0.0.1:9000 --root ./pki/root_ca.crt

# 3. Client certificate for an edge node — the CN MUST equal the node_id
step ca certificate "pc-win11-primary-01" ./pki/node.crt ./pki/node.key \
  --ca-url https://127.0.0.1:9000 --root ./pki/root_ca.crt

# 4. Point the control plane at the PKI
export TLS_CERT_FILE=./pki/server.crt
export TLS_KEY_FILE=./pki/server.key
export CLIENT_CA_FILE=./pki/root_ca.crt
export SIGNING_KEY_FILE=./pki/signing_key.pem   # optional; else ephemeral
go run ./cmd/controlplane
```

The agent rejects any request whose certificate CN differs from the node id it
claims, so keep `--cn`/SAN aligned with the registry identity.

To generate a **NonExportable TPM-backed** client certificate on Windows, run
[`windows-node/scripts/provision-tpm-mtls.ps1`](windows-node/scripts/provision-tpm-mtls.ps1);
record the printed thumbprint and supply it to the agent via
`TLS_CERT_THUMBPRINT` (+ `TLS_MATERIAL_DIR`).

---

## 5. Deployment

1. **Control plane** — build and run behind the private CA (TLS 1.3, client
   cert required). Scale horizontally; state lives in the registry/ledger.
2. **Cloudflare edge** — `npm run deploy` in `cloudflare/`. Provision the load
   balancer / failover pool with
   [`cloudflare/scripts/setup-load-balancer.sh`](cloudflare/scripts/setup-load-balancer.sh).
   Set `PC_ORIGIN_URL` to the tunnel origin.
3. **Windows node** — follow `windows-node/README.md` Steps 0–8. The
   `FurlPay-WSL2-Headless-Boot` task starts the stack at boot before any logon;
   the watchdog keeps cloudflared + the WSL2 stack healthy and heartbeats the
   control plane (default every 10s over mTLS).
4. **Android node** — install the APK; the onboarding wizard enrols the
   StrongBox key and starts the `specialUse` foreground service.
5. **Web PWA** — ship the Vite build to static hosting; the service worker
   (`public/sw.js`) handles Background Sync for the `furlpay-outbox` tag.

---

## 6. Failure-mode verification checklist

Run these against a staging mesh before trusting the "always-on" claim.

**A. PC power loss → gate stays `503` until caught up (anti-split-brain)**
1. While healthy: `curl http://127.0.0.1:8443/healthz` → `200 {"status":"healthy",...}`.
2. With the PC off, create activity so the coordinator advances (`head_seq` ↑).
3. Power on. As soon as `/healthz` answers it MUST return
   `503 {"status":"catching_up","local_seq":N,"head_seq":M}` with `N < M`.
4. `/healthz` flips to `200` **only after** `local_seq >= head_seq`.

**B. Drain (planned reboot / patch)**
1. `curl -XPOST -H "Authorization: Bearer $OPS_TOKEN" -d '{"drain":true}' http://127.0.0.1:8443/ops/drain` → `{"draining":true}`.
2. `/healthz` returns `503 {"status":"draining",...}` even when caught up.
3. `{"drain":false}` → back to `200` once caught up. Cloudflare should have
   shifted traffic to the Android secondary with no dropped connections.

**C. cloudflared crash recovery**
1. `Stop-Service cloudflared`.
2. SCM restarts it after 5s (then 15s, 30s). Verify with
   `sc.exe qfailure cloudflared` and `Get-Service cloudflared`.

**D. WSL2 / container self-heal**
1. `wsl -d Ubuntu-24.04 -u root -- docker stop furlpay-edge-api`.
2. `autoheal` (or the watchdog's `docker compose up -d`) restarts it; `/healthz`
   returns `200` once the agent re-syncs.

**E. Android network handoff (Wi-Fi ⇄ cellular)**
1. With the app in `PC_ACTIVE_MOBILE_OFFLINE`, drop Wi-Fi to force a handoff.
2. The foreground service reconnects; queued mutations flush and badges advance
   `Queued Locally` → `Relayed to Cloud Ledger`.

**F. Android Force Stop (user-initiated)**
1. Settings → App → **Force stop** the app.
2. Confirm the service does **not** restart itself until the user relaunches
   (Force Stop must never be defeated) — verify via `ActivityManager` /
   `ApplicationExitInfo` and the absence of a self-rebooting service.
3. Relaunch: the WorkManager watchdog resumes and re-syncs from `last_seq`.

**G. Offline PWA replay**
1. Load the app, go offline, queue a mutation (badge: `Queued Locally`).
2. Confirm the outbox write lands in IndexedDB and the flush is guarded by
   `navigator.locks("furlpay-outbox-flush")`.
3. Return online: the Service Worker (`furlpay-outbox` tag) or the
   `online`/focus fallback replays the mutation; the badge advances through
   `Relayed to Cloud Ledger` → `Settled & Signed` (never "Completed" while
   offline). Cross-tab state stays consistent via `BroadcastChannel("furlpay-sync")`.


**H. Windows power-on → serving, no logon**
1. Reboot and stay on the sign-in screen (do not sign in).
2. The node service is `Running` (`Get-Service <node-service>`) and
   `curl http://127.0.0.1:8080/healthz` answers `200`.
3. `sc.exe qfailure <node-service>` shows the 5 s / 15 s / 60 s restart policy;
   kill the process and confirm the SCM restarts it.

**I. Android reboot → node online**
1. Reboot the phone and do not open the app.
2. `adb shell dumpsys activity services com.furlpay.edge` shows the `specialUse`
   foreground service and its persistent notification.
3. The control plane's last-seen for the node advances within one heartbeat
   interval; `dumpsys deviceidle whitelist` confirms the battery exemption.

---

## 7. Verified test evidence

Outputs below were observed by actually running the commands, not predicted.

The Android edge app and the web PWA were additionally hardened in a 2026-12-04
audit pass (fail-closed mTLS certificate pinning, strict non-lenient frame
decoding with a size cap, idempotent outbox ACKs, bounded recovery retries,
non-exported boot receiver, read-only battery-settings flow, Room schema
export + real v1→v2 migration). Both clients were re-built and re-tested after
the change; the results below are from that verified state.

| Subsystem | Command | Observed result |
| :--- | :--- | :--- |
| `control-plane` | `go vet ./...` | clean (no findings) |
| `control-plane` | `go test ./...` | all 4 packages `ok`; **21 passed, 0 failed** |
| `cloudflare` | `npx tsc --noEmit` | exit 0 |
| `cloudflare` | `npm test` | **3 files, 18 tests passed** |
| `web-app` | `npx tsc --noEmit` | exit 0 |
| `web-app` | `npm test` | **4 files, 13 tests passed** |
| `web-app` | `npm run build` | exit 0 (Vite production build) |
| `windows-node` | `npx tsc --noEmit` (agent) | exit 0 |
| `windows-node` | PowerShell parse of 6 scripts | all `OK` |
| `android-app` | `./gradlew :app:assembleDebug` | **BUILD SUCCESSFUL** (APK produced) |
| `android-app` | `./gradlew :app:assembleRelease` | **BUILD SUCCESSFUL** (R8 minify + `lintVitalRelease` clean; APK produced) |
| `android-app` | `./gradlew :app:testDebugUnitTest` | **67 tests, 0 failures** (NodeStatusMigrationTest 1, SyncDaoTest 6, EdgeEndpointsTest 3, CloudEventRouterTest 7, WatchdogWorkerTest 2, DeviceSessionPolicyTest 13, SyncFramesTest 9, FurlPayViewModelTest 2, NodeStatusDerivationTest 24) |

---

## 8. Non-negotiable platform rules honoured

- **Android foreground service** uses `specialUse` (with
  `PROPERTY_SPECIAL_USE_FGS_SUBTYPE`), **not** `dataSync`; `onTimeout` is
  implemented and Force Stop is never defeated (no self-broadcast keepalive).
- **No native `cloudflared` on Android** — the phone dials **outbound mTLS
  `wss://`** only.
- **Windows** runs Docker Engine inside `systemd`-enabled **WSL2** (not Docker
  Desktop) so containers can start **pre-login**; sleep is disabled on **AC
  power only**.
- **Financial keys and the authoritative ledger never leave `control-plane/`.**