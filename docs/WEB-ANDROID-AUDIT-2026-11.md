# Web console and Android app — findings register

**Date:** 2026-11-29
**Scope:** `apps/web-dashboard/` and `android-app/`, plus the engine and edge paths those clients depend on.
**Published baseline:** `origin/main` at `8b769d0`.
**Working tree:** the same commit plus uncommitted edits. Those edits are not on GitHub. A finding that is fixed only in the working tree is still **Open** for the published tree.
**Method:** source reading with file and line evidence. `node --test lib/server/ecosystem.test.ts` passed earlier in this workspace (4 tests). `cargo test`, the Android Gradle build, and a browser pass of every route were **not** run for this register. Anything not executed is marked **Not verified**.
**Scale:** the same P0–P9 scale as `docs/SECURITY-AUDIT-2026-11.md`. That older report still describes `8305cee` and is stale where this file disagrees with it.

| Level | Meaning |
| :--- | :--- |
| P0 | Unauthenticated remote access to another party's data, or disclosure at scale. |
| P1 | Authenticated compromise, a bypassed control, or a false statement shown as fact. |
| P2 | A control that is easy to get wrong, or a material product gap between the two clients. |
| P3 | Limited-impact weakness. |
| P4 | Hardening. The control exists and is easy to misconfigure. |
| P5 | A control that fails under load, error, or restart. |
| P6 | Hygiene. |
| P7 | The repository states something the code does not do. |
| P8 | A safe pattern that becomes dangerous if copied. |
| P9 | Informational. |

---

## Summary

Remediation in this working tree (still uncommitted, so GitHub `main` stays Open):

- P0-01: the deployment listener requires a project token or the operator token. A single-project engine is public only when `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`.
- P1-01: preview strips `set-cookie` and `set-cookie2`.
- P1-02: the image route canonicalises and stays under `static/`.
- P1-03: the shield crate **is** mounted — on the engine's operator API, on the deployment listener and on the relay's public listener. This line was stale until the 2026-11-29 pass; see [FULL-CODEBASE-AUDIT-2026-11.md](FULL-CODEBASE-AUDIT-2026-11.md) (F-25).
- P1-04: Android has DNS, Regions, CDN, Fleet, FurlPay, and Compliance screens that call the same stored-record API. They do not publish DNS or enroll a phone.
- P2-01: the web bottom bar and the Android bottom bar both name DNS. The other Network pages stay under More.
- P2-02: web zone, record, region, cache, ledger, and compliance deletes ask before they run. Android deletes use the same confirm dialog.
- P2-03: the web reserve page says an unverified payload is not a checked reserve. The Android reserve screen no longer shows specimen balances.
- P3-01: login and operation throttles persist in SQLite (`auth_throttle`). A restart no longer clears them. A second database still has its own counter.
- P3-02: CloudShell states the allowed commands and that it is not a host shell.
- P4-01: closed unless the operator sets `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`.
- P4-02: the fleet form sends the stored CPU and bandwidth limits when the fields were not edited.
- P5-01: latency routing ignores a probe older than five minutes. There is still no background re-probe.
- P6-01 and P8-01: left as one handler. No second policy layer was added.
- P7-01: this file and a pointer in the older audit name which tree is which.
- P7-02: the DNS and Edge Shield badges no longer say those systems are running.
- P9-01: unchanged.

| Level | ID | Status on `origin/main` | Working tree |
| :--- | :--- | :--- | :--- |
| P0 | P0-01 | Open | Fixed in uncommitted engine code. Not on GitHub. |
| P1 | P1-01 | Open | Fixed in uncommitted `preview.rs`. Not on GitHub. |
| P1 | P1-02 | Open | Fixed in uncommitted `image_optimizer.rs`. Not on GitHub. |
| P1 | P1-03 | Open | Claim removed. Crate still unmounted. |
| P1 | P1-04 | Open | Android Network screens added. Not on GitHub. |
| P2 | P2-01 | Open | DNS is on both bottom bars. |
| P2 | P2-02 | Open | Confirm step added on web and Android. |
| P2 | P2-03 | Open | Unverified copy on web; specimen balances removed on Android. |
| P3 | P3-01 | Open | Counter moved to SQLite. Still one database. |
| P3 | P3-02 | Open | Shell copy corrected. |
| P4 | P4-01 | Open | Public only with `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. |
| P4 | P4-02 | Open | Fleet form keeps stored limits. |
| P5 | P5-01 | Open | Stale latency ignored after five minutes. No scheduler. |
| P6 | P6-01 | Open | Deferred. One handler remains. |
| P7 | P7-01 | Open | Pointer added. The old report still describes `8305cee`. |
| P7 | P7-02 | Open | DNS and shield badges no longer claim those systems are running. |
| P8 | P8-01 | Open | Deferred. One handler remains. |
| P9 | P9-01 | Informational | Android manifest is tight for a console client. |

Counts that are **Open on the published tree:** 1×P0, 4×P1, 3×P2, 2×P3, 2×P4, 1×P5, 1×P6, 2×P7, 1×P8, 1×P9.

---

## P0

### P0-01 — The published deployment listener serves a project from `Host` alone

- **Component:** `core-engine`, reached by the web console's deploy and preview path and by the public tunnel.
- **Status:** Open on `origin/main`. A fix exists only as uncommitted files.
- **Evidence:** `git show origin/main:core-engine/src/main.rs` defines `deployment_router` as `Router::new().fallback(proxy_handler).with_state(state)`. There is no auth layer. The working tree adds `core-engine/src/deployment_auth.rs` and mounts it at `core-engine/src/main.rs` line 800. That file is untracked (`?? core-engine/src/deployment_auth.rs`).
- **Impact:** Anything that can reach the listener and set `Host` to a configured project host receives that project's files. The public relay forwards `Host`.
- **What the uncommitted fix does:** A project listed in `MOBILECLOUD_PROJECT_TOKENS` requires that token. Every other configured host requires the operator token. A single-project engine is anonymous only when `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. An unknown host returns 404.
- **Verification:** Diff `origin/main` against the working tree for `deployment_router`. Do not treat the working tree as released.

---

## P1

### P1-01 — Preview responses can set cookies on the console origin

- **Component:** web console preview, `core-engine/src/terminal_gateway/preview.rs`.
- **Status:** Open on `origin/main`. The working tree strips `set-cookie` and `set-cookie2` in `strip_hop_by_hop` (around line 495). `git show origin/main:.../preview.rs` has no `set-cookie` match. The file is modified and not committed.
- **Impact:** A previewed dev server can plant or overwrite a cookie for the console origin, including the session cookie.
- **Verification:** On published `main`, a preview upstream that returns `Set-Cookie` is not stripped in source. Re-test after the working-tree change is committed.

### P1-02 — The image route joins a user-supplied path

- **Component:** `core-engine/src/proxy/image_optimizer.rs`, used when the web console asks the engine to optimise an image.
- **Status:** Open on `origin/main` (`canonicalize` is absent). The working tree, around line 247, canonicalises the candidate and requires it to stay under `static/`. That change is not committed.
- **Impact:** A path such as `/../../../../etc/passwd` can escape the artifact root on the published engine. `Path::join` does not normalise `..`.
- **Verification:** Commit the canonicalise check and add a test that a `..` path is refused. Not executed in this pass.

### P1-03 — The edge shield protects no listener

- **Component:** `edge/mobilecloud-shield`. The web firewall page is a separate in-process rules engine and is not this crate.
- **Status:** Open on both trees.
- **Evidence:** `ShieldLayer` is constructed in `edge/mobilecloud-shield/src/lib.rs` and `middleware.rs`. A search for `mobilecloud_shield` and `ShieldLayer` outside that crate returns no production mount. The web console's Firewall page (`apps/web-dashboard`) matches rules inside the Node API for the signed-in account. It does not wrap the engine, the tunnel, or DNS.
- **Impact:** WAF, rate limit, and blocklist code in the shield crate never sees a request. The console can look as if edge protection is on when only the local API rules ran.
- **Verification:** Confirm no binary depends on the crate, then either mount the layer or stop presenting it as deployed. Not executed beyond the source search.

### P1-04 — Android does not implement the Network console the web app shipped

- **Component:** `android-app` versus `apps/web-dashboard` at `8b769d0`.
- **Status:** Open.
- **Evidence:** Web routes exist at `app/(console)/dns`, `regions`, `cdn`, `fleet`, `furlpay`, and `compliance`, wired in `components/Shell.tsx`. A search of `android-app/**/*.kt` for `dns/zones`, `furlpay`, `fleet`, `compliance`, and `ecosystem` finds nothing. `ConsoleRoot.kt` still signs in and renders `ConsoleShell` for the older console pages.
- **Impact:** A phone user cannot see or edit zones, region probes, cache rules, the fleet opt-in, the ledger, or compliance notes. The two clients are not the same product for those features. This is a product gap, not an auth bypass.
- **Verification:** Open those six paths in the web app and confirm the Android navigation has no equivalent. Browser and device passes were not run in this pass.

---

## P2

### P2-01 — The web Network group is missing from the phone-width navigation

- **Component:** `apps/web-dashboard/components/Shell.tsx`.
- **Evidence:** The sidebar lists a Network group (DNS, Regions, CDN, Fleet, FurlPay, Compliance). The bottom bar maps only `GROUPS[0]`, the Project group, plus More. More opens the drawer, so the pages are reachable, but the primary mobile bar never names them.
- **Impact:** On a narrow viewport the new pages are easy to miss. Android lacks them entirely (P1-04).
- **Verification:** Resize the console below the bottom-nav breakpoint and count the tabs. Not run in this pass.

### P2-02 — Destructive Network actions have no confirm step

- **Component:** `apps/web-dashboard/components/EcosystemViews.tsx`.
- **Evidence:** Zone, record, region, cache-rule, ledger, and compliance deletes call `remove()` immediately from the button. Other console deletes use a confirm dialog.
- **Impact:** One tap drops a stored zone and its records. The data is local, so the blast radius is the account's SQLite rows, not public DNS.
- **Verification:** Click Delete on a zone with no dialog. Not run in this pass.

### P2-03 — Proof-of-reserve on the web is only as strong as the signer registry

- **Component:** `apps/web-dashboard/lib/server/por.ts`, the Reserve page, and the Android solvency widget.
- **Evidence:** `por.ts` verifies a quorum when `MOBILECLOUD_POR_SIGNERS` is configured and otherwise stores the row as unverified. The file header says a missing registry must not be shown as verified. The widget and the page still surface reserve state, so a deployment with no registry can show a figure next to an unverified marker.
- **Impact:** A reader who skips the marker can treat an unverified attestation as a checked reserve. Custody and a CPA attestation are not in this process.
- **Verification:** Load `/reserve` with an empty signer registry and read the status string. Not run in this pass. Signature verification itself was not re-executed here.

---

## P3

### P3-01 — Login rate limiting for the web API is in-process memory

- **Component:** `apps/web-dashboard` auth paths. The older audit records this as in-process (`docs/SECURITY-AUDIT-2026-11.md` P2-01). It still applies to the console the Android app calls.
- **Impact:** A second Node process, or a restart, resets the counter. It does not stop a distributed attempt.
- **Verification:** Not re-executed. The control is not shared storage.

### P3-02 — CloudShell in the web app is a fixed command list, and the UI can still read as a terminal

- **Component:** `apps/web-dashboard/lib/server/api.ts` `POST shell`, around the `help` / `zones` branch.
- **Evidence:** Allowed commands are `help`, `whoami`, `projects`, `deployments`, `metrics`, `zones`, plus an explicit refusal for `deploy`. There is no host shell. The Android app's terminal service is a separate PTY path and is not this whitelist.
- **Impact:** A user who expects a shell can confuse "zones listed" with a remote host. The command list does say what it accepts. The Android foreground service is for the engine terminal, which this console build does not start from `MainActivity` (`MainActivity.kt` line 17: the console client does not provision a node).
- **Verification:** `POST /api/shell` with `command: "id"` returns `unknown command`. Not run in this pass.

---

## P4

### P4-01 — A one-project engine stays public only when the operator opts in

- **Component:** `core-engine/src/deployment_auth.rs` in the working tree.
- **Evidence:** Anonymous access requires `MOBILECLOUD_DEPLOYMENT_PUBLIC=1` (or `true`) and a host that is not shared. Otherwise the operator token is required.
- **Impact:** The common single-project bind is no longer public by default. Setting the flag restores the old behaviour on purpose.
- **Verification:** `cargo test -p core-engine --bin mobilecloud-core deployment_listener_serves_only_static_routes_on_configured_hosts` passed. Anonymous `GET /api/example.txt` is 401. The same request with the operator bearer is 200.

### P4-02 — Fleet opt-in on the web can wipe stored limits

- **Component:** `EcosystemViews.tsx` `FleetView`.
- **Evidence:** The fields start empty, then display `data.fleet.cpuLimit` and `data.fleet.bandwidthMb` until the operator types. Submit sends those displayed values.
- **Impact:** Toggling opt-in no longer clears a saved cap. No phone is enrolled either way.
- **Verification:** Source reading. Not clicked in a browser.

---

## P5

### P5-01 — Health probes and region probes have no schedule

- **Component:** `lib/server/ecosystem.ts` `probeUrl`, called only from `POST health/:id/probe` and `POST pops/:id/probe`.
- **Evidence:** Nothing in the web process re-probes on an interval. A region stays at the last manual result until the process is asked again. A failed probe stores `healthy = 0` and a latency that includes the error time.
- **Impact:** Routing that prefers "lowest stored probe" can keep a stale success. The UI does say "not probed" until the first run. There is no failover in the network.
- **Verification:** Code path only. No long-running probe test.

---

## P6

### P6-01 — `api.ts` and the console store are the only place new routes are safe

- **Component:** `apps/web-dashboard/lib/server/api.ts` (about 3,809 lines) and `lib/store.tsx`.
- **Evidence:** Auth, CSRF, viewer checks, and the new ecosystem routes all live in one handler. `ecosystemRoute` runs only after `owner` is set and after the viewer mutation gate (`viewerMayMutate` allows only `auth`, `profile`, and `notifications`). That part is correct. A future route added above the viewer gate, or a handler that trusts a resource id, would not be caught by a second layer.
- **Impact:** Maintainability. Not an open bypass in the routes read for this pass.
- **Verification:** `viewerMayMutate` in `lib/server/rbac.ts` lines 47–49. Ecosystem mutations were not given a dedicated test in `ecosystem.test.ts` (that file covers routing decisions only).

---

## P7

### P7-01 — The security audit document still describes a listener this tree has started to close

- **Component:** `docs/SECURITY-AUDIT-2026-11.md` section P0-01.
- **Evidence:** That file says the deployment router is a bare fallback and the finding is Open, at commit `8305cee`. The working tree mounts `deployment_auth`. `origin/main` does **not**. Both statements cannot be used as the current status without saying which tree.
- **Impact:** A reader of the audit can believe either that the hole is unfixed (true of GitHub `main`) or that the report is current (it is not). This register is the status for the web and Android pass.
- **Verification:** Compare the audit's cited lines with `git show origin/main:core-engine/src/main.rs`.

### P7-02 — README feature badges still outrun the web and Android clients

- **Component:** `README.md` badge row (Sovereign DNS, Edge Shield, Terminal PTY) versus the clients.
- **Evidence:** The release-status table, including the Network row added in `8b769d0`, is the accurate section. The badge row still names an authoritative DNS server and an edge shield. The web Network pages store records and say they are not published (`EcosystemViews.tsx`, `ecosystem.ts` `unavailable`). The shield is P1-03. The Android app is a console client (`MainActivity.kt` line 17) and does not run that DNS server.
- **Impact:** The badges contradict the status table in the same file.
- **Verification:** Read the badge line and the release-status table together.

---

## P8

### P8-01 — One Node handler owns every console mutation

- **Component:** `apps/web-dashboard/lib/server/api.ts`.
- **Evidence:** Same file as P6-01. Session issue, GitHub webhooks, SAML, SCIM, deploys, and ecosystem writes share one function. A mistake in an early return skips later checks for that request only, but reviewers cannot see a per-route policy.
- **Impact:** Review risk. The Android app calls this same API, so a hole here is a hole on both clients.
- **Verification:** File length and the single `route()` function. Not a vulnerability by itself.

---

## P9

### P9-01 — The Android manifest matches a console client

- **Component:** `android-app/app/src/main/AndroidManifest.xml`.
- **Evidence:** `allowBackup="false"`. Cleartext is off in `res/xml/network_security_config.xml` (`cleartextTrafficPermitted="false"`). The only `exported="true"` component found is `MainActivity`, the launcher. The terminal service and the widgets are `exported="false"`. Camera and biometric permissions are declared. There is no boot receiver in this manifest.
- **Impact:** None by itself. It does not prove the Compose screens are free of secret logging. Log inspection was not done in this pass.
- **Verification:** Manifest and network security config as cited.

---

## What was checked and is holding

These are source observations, not a fresh test run, except the ecosystem routing tests noted above.

- Web mutations require a session. A viewer cannot call the Network writes: `viewerMayMutate` does not include `dns`, `pops`, `cache`, `fleet`, `ledger`, or `compliance`.
- Network records stay in SQLite. `chooseEndpoint` refuses cost routing and refuses latency routing when no probe time is stored (`lib/server/ecosystem.test.ts`, 4 passed).
- Health and region probes go through `safeRequest` in `lib/server/ssrf.ts`.
- Android sign-in asks the user to confirm the server URL before sending the password (`ConsoleRoot.kt` `ConsoleLogin`).
- Android backup is disabled and cleartext HTTP is disabled (P9-01).

## What was not verified

- `cargo test`, Android lint, and an Android debug build.
- A browser pass of every web route, light and dark, desktop and mobile.
- A device pass of login, app lock, and QR approval.
- Cross-account requests against a running server.
- That the uncommitted engine fixes compile.

## Next five actions

1. Commit or discard the engine fixes as their own change: deployment auth, preview cookie strip, image canonicalise. Add tests. Until that lands, P0-01, P1-01, and P1-02 stay open on GitHub.
2. Leave single-project engines private unless `MOBILECLOUD_DEPLOYMENT_PUBLIC=1` (P4-01). That is the working-tree default.
3. Mount the shield or remove it from the README badges (P1-03, P7-02).
4. Add the six Network screens to Android, or remove them from the web information architecture until the phone can use them (P1-04).
5. Confirm zone and record deletes in the web UI (P2-02).
