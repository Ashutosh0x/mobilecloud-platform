# Auto-Start & Recovery Architecture

**Applies to:** MobileCloud Windows Node (repository A: `mobilecloud-platform/furlpay-mobilecloud/`),
FurlPay edge node, and the cloud control plane.

This document describes *how* the platform comes back by itself after a reboot,
a crash, a network outage or a power loss — and, just as importantly, where the
operating system says "no".

---

## 1. Design goals

| # | Goal | How it is met |
|---|------|---------------|
| 1 | Windows starts → node starts automatically | The supervisor is a real SCM service with `delayed-auto` start |
| 2 | Windows restarts → services recover | SCM recovery actions + the supervisor's own component supervision |
| 3 | An application crashes → it is restarted | Per-component bounded exponential backoff with jitter |
| 4 | Android restarts → background work resumes | `BOOT_COMPLETED` receiver re-arms WorkManager and the foreground service |
| 5 | Screen locked → eligible work continues | `specialUse` foreground service with an ongoing notification |
| 6 | Internet drops → apps enter reconnect mode | Connectivity monitor drives `RECONNECTING` |
| 7 | Internet returns → devices reconnect | Bounded backoff reconnect loops on every transport |
| 8 | Cloud server restarts → apps reconnect | Same reconnect machinery, client side |
| 9 | Container crashes → containers recover | `restart: unless-stopped` + `autoheal` sidecar + supervisor |
| 10 | PC is off → cloud services stay up | Public traffic terminates at Linux cloud origins, never on the PC |

The brief explicitly asks us *not* to promise literally unstoppable operation.
Section 10 lists every place where the operating system, the hardware or a
policy decision stops us.

---

## 2. One recovery state machine for the whole mesh

The Windows supervisor, the Android edge node and the cloud control plane all
speak the same nine states. The vocabulary is defined once, in
`windows-node/supervisor/src/state.rs`, and the transition table is explicit —
an illegal transition is logged, never silently applied.

```
                     ┌──────────────────────────────────────────┐
                     │                                          │
                     ▼                                          │
        ┌────────────────────┐                                │
        │   INITIALIZING     │  config loaded, nothing started  │
        └─────────┬──────────┘                                │
                  │                                           │
                  ▼                                           │
        ┌────────────────────┐                                │
        │      STARTING      │  dependency-ordered boot       │
        └─────────┬──────────┘                                │
                  │                                           │
                  ▼                                           │
        ┌────────────────────┐    control plane unreachable  │
        │     CONNECTING     ├────────────────────────────┐   │
        └─────────┬──────────┘                            │   │
                  │                                       │   │
      ┌───────────┴───────────┐                           │   │
      ▼                       ▼                           │   │
┌───────────┐        ┌─────────────┐                     │   │
│  ONLINE   │        │  DEGRADED   │◄──── non-critical ──┘   │
└─────┬─────┘        └──────┬──────┘     failure             │
      │                     │                                │
      │ link lost            │ component crashed             │
      ▼                     ▼                                │
┌───────────────┐    ┌──────────────┐                        │
│ RECONNECTING  │    │  RECOVERING  │────────────────────────┘
└───────┬───────┘    └──────┬───────┘
        │                   │
        └─────────┬─────────┘
                  ▼
          ┌─────────────┐
          │   STOPPED   │  administrative stop — never auto-resurrected
          └─────────────┘

        ┌─────────────┐
        │    ERROR    │  critical component failed and the restart budget is spent
        └─────────────┘
```

Rules encoded in the table:

* `STOPPED` can only be left through `STARTING`, i.e. an explicit operator
  action. The supervisor never transitions itself out of `STOPPED`.
* `ERROR` is sticky for the rest of the process lifetime. The SCM recovery
  action restarts the *process*, which is the correct level of escalation.
* `DEGRADED` means "running, but something non-critical is wrong". The node
  keeps serving; it does not thrash.

The same `RecoveryState` enum is serialised as `SCREAMING_SNAKE_CASE`
(`"RECONNECTING"`) so that the Windows status file, the Android UI and the
cloud control plane can be compared field by field.

---

## 3. Windows node topology

```
                    ┌──────────────────────────────────────────┐
                    │   Service Control Manager               │
                    │   "MobileCloudSupervisor"                │
                    │   start = delayed-auto, account = SYSTEM │
                    │   recovery = restart/5s,15s,30s,60s      │
                    └───────────────────┬──────────────────────┘
                                        │ starts
                    ┌───────────────────▼──────────────────────┐
                    │        MobileCloud Supervisor (Rust)     │
                    │  • recovery state machine                │
                    │  • bounded exponential backoff + jitter  │
                    │  • connection manager (connectivity)     │
                    │  • health monitor (protocol probes)      │
                    │  • structured JSON logging               │
                    │  • single-instance mutex                │
                    │  • admin-stop semantics                  │
                    └──┬────────┬─────────┬──────────┬─────────┘
                       │        │         │          │
       ┌───────────────┘        │         │          └────────────────┐
       ▼                        ▼         ▼                           ▼
┌─────────────┐        ┌────────────┐ ┌──────────────┐      ┌────────────────┐
│ Docker      │        │ Core       │ │ WebSocket    │      │ cloudflared    │
│ stack (WSL2)│        │ Engine     │ │ Agent        │      │ (optional)     │
│             │        │ (Rust)     │ │ (Rust)       │      │ only on an     │
│ • edge API  │        │            │ │              │      │ intentional    │
│ • web tier  │        │            │ │              │      │ origin         │
│ • autoheal  │        │            │ │              │      │                │
└─────────────┘        └────────────┘ └──────────────┘      └────────────────┘
       │
       └── Node Agent (pc-sync-agent, containerised)

Cloud control plane  ◄── outbound mTLS WSS only ── no inbound port
```

Two of the seven required managed roles are implemented **inside** the
supervisor rather than as extra processes:

* **Connection Manager** — `src/net.rs`. TCP reachability probes, an offline
  grace counter that prevents flapping, and the state transitions that follow.
* **Health Monitor** — `src/health.rs`. Protocol-level probes (HTTP status
  code, TCP connect, `docker inspect` health state, SCM service state).

Spawning separate processes for those two would violate the "do not run
unnecessary copies" rule, and would add two more things that can crash.

---

## 4. The boot sequence

The supervisor is configuration-driven. The dependency graph in
`supervisor/config/mobilecloud-supervisor.toml` *is* the boot order:

```
Windows Boot
  └─ Service Manager
      └─ MobileCloudSupervisor (delayed-auto)
          └─ Docker Engine            [docker-stack]
              └─ Persistent Storage  [storage]
                  └─ Database Readiness [database]
                      └─ MobileCloud Node [node-agent]
                          └─ Rust Core Engine [core-engine]
                              └─ WebSocket Agent [websocket-agent]
                                  └─ Cloud Registration [cloud-registration]
                                      └─ READY
```

`docker-stack` is started first because the Node Agent is containerised, and
`core-engine` waits for the Node Agent because the core engine refuses to
register with the control plane until it can reach the node's sync cursor.

A dependent component is **not** started until every dependency reports
`RUNNING` — that is, until its health probe passes. The sequence therefore
reflects real readiness rather than just process spawn order.

`cloudflared` is declared with `autostart = false`. A node that is not an
intentional public origin never opens an inbound tunnel; the operator enables
it explicitly when the machine is meant to serve traffic.

---

## 5. Crash detection and bounded restart

For every process component the supervisor holds the `Child` handle and polls
`try_wait()` on each tick (500 ms). The moment the OS reports an exit:

1. The exit code is written to the structured log.
2. The component's state becomes `STOPPED`.
3. A restart is scheduled with the component's backoff policy.

The backoff policy (`src/backoff.rs`) is:

```
delay(attempt) = min(max_ms, base_ms × 2^(attempt−1)) + jitter
jitter          ∈ [0, jitter_ms], full-jitter style, seeded per attempt
```

with the shipped defaults of `base = 1 s`, `max = 60 s`, `jitter = 500 ms` and
`max_attempts = 5` (the Docker stack gets 8 attempts and a 120 s ceiling
because container pulls are slow).

Two properties are guaranteed and unit-tested:

* **The delay grows exponentially and is capped.** A component that crashes
  every second is not respawned every second.
* **The budget is finite.** After `max_attempts` the component transitions to
  `FAILED`, the supervisor stops restarting it, and — if the component is
  marked `critical` — the whole node escalates to `ERROR`. There is no
  infinite restart loop.

A component that stays healthy for `stabilization_sec` (120 s by default)
gets its restart budget refreshed, so a node that crashes once a week is not
eventually locked out by an accumulated budget.

Jitter matters more than it looks: without it, a control-plane outage that
kills every component on every node at the same instant produces a
thundering-herd reconnect storm.

---

## 6. Connectivity management

The connection manager probes `1.1.1.1:443` and `8.8.8.8:53` every 15 s with a
2 s timeout. A TCP connect is used rather than an HTTP request so that no
single provider being down can be mistaken for "no internet".

* **One failed probe is not enough.** The offline counter must reach
  `offline_grace` (2) before the link is declared down, which keeps a flaky
  Wi-Fi link from flapping the node between `ONLINE` and `RECONNECTING`.
* **Link down → `RECONNECTING`.** Components keep running; the transports
  retry with their own backoff.
* **Link up → `CONNECTING` → `ONLINE`** once the cloud control-plane probe
  (when configured) succeeds.

Each transport implements its own bounded backoff independently, so a failure
of the cloud link does not also stall the local database work.

---

## 7. Administrative stop is sticky

`mobilecloudctl stop --admin` writes a marker file to
`%ProgramData%\MobileCloud\admin-stop.marker` and stops the service.

While the marker exists:

* no component is started, even if the service is restarted;
* the supervisor logs `admin_stop_engaged` and reports `STOPPED`;
* removing the marker (or running `mobilecloudctl start`) resumes the node.

This is the mechanism that guarantees the rule *"never automatically restart a
service after an intentional administrative stop"*. Without it, an operator
stopping the node for maintenance would be undone by the next SCM recovery
action.

---

## 8. Graceful shutdown

On `Stop`, `Shutdown` or `Preshutdown` from the SCM, or on Ctrl+C in console
mode:

1. The supervisor reports `StopPending` to the SCM.
2. Components are stopped in **reverse dependency order** — the WebSocket
   agent before the core engine, the core engine before the Docker stack.
3. Each component gets its configured grace period before the process tree is
   forcibly killed (`taskkill /T /F`, so grandchildren die too).
4. The final status file is written and the supervisor reports `Stopped`.

The shutdown path is also the upgrade path: the installer stops the service,
replaces the binaries, re-registers the service and starts it again.

---

## 9. Structured logging

Every event is one JSON object per line, written to
`%ProgramData%\MobileCloud\logs\supervisor.log`:

```json
{"ts":"2026-12-04T04:19:04.589Z","level":"INFO","sev":20,"event":"component_started",
 "component":"core-engine","kind":"process","pid":12184}
```

The file rotates at 32 MB and seven generations are kept. The status file
(`%ProgramData%\MobileCloud\status.json`) is rewritten atomically on every
tick so that a reader never sees a half-written document.

---

## 10. Honest limits

These are real constraints, not caveats we would rather not mention:

| Limit | Reality |
|-------|---------|
| **Windows service cannot survive a power-off PC** | The node is a *primary* node. Public traffic must terminate at cloud origins so that the service stays available while the PC is off. Section 5 of the master brief is a cloud requirement, not a Windows one. |
| **WSL2 containers need WSL2 and Docker CE** | Docker Desktop cannot host containers before logon. The compose stack therefore runs inside a `systemd`-enabled WSL2 distribution. |
| **Battery / sleep** | The node is configured for AC-only operation. On battery the Windows host may suspend. |
| **Android force-stop** | A user force-stop is final. The app detects the force-stop on the next boot and says so in the UI rather than pretending it can defeat the OS. |
| **Android 15+ bans `dataSync` foreground services from boot** | The edge node uses `specialUse` with an explicit subtype justification instead. |
| **Android battery optimisation** | A user or OEM battery policy can still suspend the app. The app surfaces the exemption state in the UI. |
| **No cloud credentials are invented** | FCM is wired but inert without a real `google-services.json`; the node falls back to its outbound WebSocket channel. |
| **No "unstoppable" claims** | A supervisor cannot survive a kernel panic, a failing disk or a physical failure. The SCM recovery actions cover process-level failures, nothing more. |

---

## 11. Where the code lives

| Concern | File |
|---------|------|
| Recovery state machine | `windows-node/supervisor/src/state.rs` |
| Bounded backoff + jitter | `windows-node/supervisor/src/backoff.rs` |
| Orchestration | `windows-node/supervisor/src/supervisor.rs` |
| Configuration model | `windows-node/supervisor/src/config.rs` |
| Health probes | `windows-node/supervisor/src/health.rs` |
| Connectivity monitor | `windows-node/supervisor/src/net.rs` |
| SCM integration | `windows-node/supervisor/src/service.rs` |
| Operator CLI | `windows-node/supervisor/src/ctl.rs` |
| Shipped configuration | `windows-node/supervisor/config/mobilecloud-supervisor.toml` |
| Installer | `windows-node/installer/MobileCloud.nsi` |
| Android boot recovery | `android-app/.../recovery/BootAndPackageReceiver.kt` |
| Android foreground service | `android-app/.../service/FurlPayEdgeService.kt` |
| Android watchdog | `android-app/.../recovery/WatchdogWorker.kt` |
