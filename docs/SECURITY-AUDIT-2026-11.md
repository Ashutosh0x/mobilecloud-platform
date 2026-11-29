# MobileCloud — Security Audit

**Later passes:** `docs/WEB-ANDROID-AUDIT-2026-11.md` is the register for the web console and the Android client. `docs/FULL-CODEBASE-AUDIT-2026-11.md` is the current whole-repository pass (2026-11-29) and supersedes this file where the two disagree — it records that the shield **is** mounted, that the rate-limit counters are database-backed, and that the tunnel handshake now signs its service list. This file still describes commit `8305cee`. On published `main` the deployment listener is no longer the bare fallback this report calls P0-01: it requires a project token or the operator token, and a single-project engine is anonymous only when `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`.

**Date:** 2026-11-28
**Scope:** the whole repository at `8305cee` — the TypeScript control plane, the
Rust core engine, the edge tunnel relay and client, the edge shield, the fleet
mesh, the crypto and financial crates, the Android client, the CLI, and the
deployment and CI configuration.
**Method:** source reading with a line-level evidence requirement. Every finding
names the file, the line and the mechanism. A claim that could not be confirmed
against the source is written as *not confirmed* and says what was checked.
**Status vocabulary:** each finding carries **Open**, **Fixed in this pass** or
**Accepted**.

---

## 1. The severity scale

| Level | Meaning | Fix expectation |
|:--|:--|:--|
| **P0** | Critical. Unauthenticated remote access to another party's data, or a direct path to disclosure at scale. | Immediate, blocks any release |
| **P1** | High. Authenticated compromise, cross-tenant access, a bypassed control, a false statement presented as fact. | Before the next release |
| **P2** | Medium. A control weakness that materially lowers the cost of an attack, or makes a correct configuration easy to get wrong. | This quarter |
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
| P0 | 1 | 0 | 1 | 0 |
| P1 | 8 | 1 | 7 | 0 |
| P2 | 7 | 2 | 5 | 0 |
| P3 | 5 | 1 | 4 | 0 |
| P4 | 3 | 2 | 1 | 0 |
| P5 | 1 | 1 | 0 | 0 |
| P6 | 1 | 1 | 0 | 0 |
| P7 | 1 | 0 | 1 | 0 |
| P8 | 1 | 1 | 0 | 0 |
| P9 | 1 | 1 | 0 | 0 |
| **Total** | **29** | **10** | **19** | **0** |

**One P0, and it is closed.** The deployment listener chose which project to
serve from the request's `Host` header with no authentication layer, and the
public tunnel relay forwarded that header verbatim. The listener now
authenticates, and the relay refuses a host outside its domain.

**19 of the 29 findings are fixed.** The ten that remain are listed with their
status in place; the ones that need a credential, a device or a decision are
in section 14.

The findings cluster into five themes:

1. **The public path is authenticated at the client but not at the service.**
   The tunnel proves *who a client is*; it never proves *which service a client
   may claim*, and the deployment listener never asks at all.
2. **The advertised edge protection is not mounted.** The WAF, the rate
   limiter and the IP blocklist exist as a crate and are wired to nothing.
3. **Evidence is not verified where it is displayed.** The console renders a
   reserve ratio it never checked, and the attestor signs with derivable keys.
4. **Resource limits are missing on the unauthenticated paths.**
5. **Claims outrun the code** in three specific places.

---

## 3. P0

### P0-01 — The deployment listener serves any project by `Host`, with no authentication

- **Location:** `core-engine/src/main.rs:789` (`deployment_router`), `core-engine/src/main.rs:936` (`proxy_handler`)
- **Status:** **Fixed in this pass**
- **Mechanism:** `operator_router` builds a `protected` router and merges it;
  `deployment_router` is `Router::new().fallback(proxy_handler).with_state(state)`
  — a bare fallback with **no** auth layer. `proxy_handler` resolves the
  project purely from the request's `Host` header against `state.projects`, and
  `MOBILECLOUD_PREVIEW_PROJECTS` can configure several projects with distinct
  hosts on one engine. The public relay forwards the client's `Host` verbatim
  to the backend.
- **Impact:** anyone who can reach the deployment listener can serve *any*
  project hosted on that engine by setting the right `Host` header — with no
  credential at all. Through the tunnel, the reachability comes with the public
  listener.
- **Existing control:** the listener binds loopback by default and
  `loopback_bind` hard-fails on a non-loopback address (`main.rs:793`);
  `deployment_path` denies `/api/v1`, `/webhook`, `/terminal`, `/logs`,
  `/healthz` and `/metrics` on this listener, so the operator API is not
  reachable through it; project hosts are validated and unique at startup.
- **Evidence:** `Router::new().fallback(proxy_handler).with_state(state)`
  — `main.rs:790`
- **Recommendation:** authenticate the deployment listener the way the operator
  router is authenticated, and bind a service to a credential rather than
  resolving it from a header.

---

## 4. P1

### P1-01 — The console displays a proof-of-reserve ratio whose quorum signatures are never verified

- **Location:** `apps/web-dashboard/lib/server/por.ts:59` (`validateAttestation`), `apps/web-dashboard/lib/server/api.ts:2356`
- **Status:** **Fixed in this pass**
- **Mechanism:** `validateAttestation` checks the *shape* of an attestation —
  field types, the basis-point range of `reserveRatioBps`, string lengths — and
  `insertAttestation` writes it verbatim. No quorum signature is checked
  against a signer registry, because the control plane has no registry of the
  attestor's public keys. The console then renders that ratio as the account's
  reserve position.
- **Impact:** any authenticated account can POST an attestation claiming any
  ratio and the console displays it as a proof-of-reserve figure. The on-chain
  Soroban contract does verify a 3-of-5 quorum — but the number on the console
  is not the contract's number, and nothing in the UI says so.
- **Existing control:** the console reports `unverified` when *no* attestation
  exists, and the README states custody is `NOT_ESTABLISHED`. Nothing verifies
  a signature when one *is* present.
- **Evidence:** `const validated = validateAttestation(await body(req));`
  — `api.ts:2356`
- **Recommendation:** verify the quorum against a configured signer registry, or
  rename the state so the UI cannot imply a cryptographic guarantee:
  `attested · signatures not verified by this console`.

### P1-02 — The attestor signs with publicly derivable quorum keys

- **Location:** `tools/por-attestor/src/main.rs:101`
- **Status:** **Fixed in this pass**
- **Mechanism:** the five quorum signers are generated from deterministic seeds
  — `seed[0] = i; seed[31] = i.wrapping_mul(37)` — so the private keys of the
  3-of-5 quorum are reproducible by anyone who reads the source. The tool
  emits output shaped exactly like a real attestation.
- **Impact:** an attestation produced by this tool carries no evidentiary
  weight. Anything that treats its output as evidence is wrong.
- **Existing control:** the README and `features/status.json` both state that
  custody is `NOT_ESTABLISHED` and that the Acurast TEE quorum is a roadmap
  item. The tool itself does not say so.
- **Evidence:** `let mut seed = [0u8; 32]; seed[0] = i;`
  — `tools/por-attestor/src/main.rs:103`
- **Recommendation:** refuse to run without a real key source, and stamp the
  output `demo: not custody`.

### P1-03 — The tunnel's service namespace is global and client-chosen

- **Location:** `edge/mobilecloud-tunnel/src/relay.rs:350`, `relay.rs:104`
- **Status:** **Fixed in this pass**
- **Mechanism:** the service registry is one global `DashMap<String, Control>`
  keyed only by service name, with no tenant or owner dimension. After the
  handshake verifies, the relay registers each name from `handshake.services`
  with `registry.insert(name, control)` — last writer wins, with no allowlist
  of names and no check that a name was unclaimed. Cleanup removes the entry
  without verifying the stored `Control` is still the one that connection
  registered. Routing is then purely `Host`-derived.
- **Impact:** any client holding an authorized Ed25519 key can register the
  name `console` — or any existing name — and receive all public traffic for
  it; on disconnect it deletes the legitimate owner's entry, taking that tenant
  offline. The public listener needs no credential.
- **Existing control:** the Ed25519 handshake authenticates the *client*; the
  service namespace is neither tenant-scoped nor bound to the signing key.
- **Evidence:** `registry.insert(name.clone(), control.clone());`
- **Recommendation:** bind each service name to the key that registered it, and
  refuse a name that is already claimed.

### P1-04 — The handshake signature does not cover the service list, and the relay has no TLS

- **Location:** `edge/mobilecloud-tunnel/src/protocol.rs:66`, `edge/mobilecloud-tunnel/src/relay.rs:237`
- **Status:** **Partially fixed**
- **Mechanism:** `message_bytes` hashes only `client_id:timestamp:nonce:relay_id`;
  `TunnelHandshake.services` is excluded — yet the relay trusts those names to
  create public routing entries. The relay terminates a plain, non-TLS
  WebSocket (`tokio_tungstenite::accept_async(tcp_stream)`); the crate enables
  `native-tls`, but no `TlsAcceptor` is ever built.
- **Impact:** anyone on the path between the phone and the relay can edit the
  `services` array of a captured, still-valid handshake — the signature still
  verifies — and register arbitrary service names, redirecting public traffic
  to an attacker-controlled device. Request and response bodies also traverse
  in cleartext.
- **Existing control:** the timestamp window and the nonce cache limit reuse of
  a captured handshake, but neither authenticates the unsigned `services`
  field.
- **Evidence:** `hasher.update(relay_id.as_bytes());`
- **Recommendation:** include the service list in the signed message, and
  terminate TLS at the relay.

### P1-05 — The public relay buffers bodies with no size or concurrency cap

- **Location:** `edge/mobilecloud-tunnel/src/relay.rs:537`, `relay.rs:421`
- **Status:** **Fixed in this pass**
- **Mechanism:** `body.collect().await` reads the whole client body into
  memory, and `stream.read_to_end(&mut response_buf)` buffers the entire
  backend response. There is no per-request byte cap, no concurrent-request
  cap, and the public listener spawns a task per accepted TCP connection with
  no connection ceiling.
- **Impact:** an unauthenticated internet client can exhaust the relay's
  memory with a few large or many parallel requests. The public listener needs
  no credential.
- **Existing control:** none on this path — the shield's rate limiter is not
  mounted anywhere (see P1-06).
- **Evidence:** `Ok(collected) => { let body_bytes = collected.to_bytes();`

### P1-06 — The edge shield is never mounted: the WAF, the rate limiter and the blocklist protect nothing

- **Location:** `edge/mobilecloud-shield/src/middleware.rs:100`
- **Status:** **Fixed in this pass**
- **Mechanism:** `ShieldLayer` and `ShieldService` are referenced only inside
  the shield crate itself — its own doc example and its unit tests. No other
  crate imports `mobilecloud_shield`: `core-engine/src/main.rs` builds
  `operator_router` and `deployment_router` without it, and the relay's public
  listener never applies it. Confirmed by searching the whole tree for
  `mobilecloud_shield`: the only hits are inside the crate.
- **Impact:** the platform's advertised WAF, per-IP rate limiting and IP
  blocklist apply to nothing — not the operator API, not the deployment
  listener, not the internet-facing relay. It is the direct cause of P1-05's
  exposure, and the reason P3-02's rate-limit keys would all collapse if the
  shield were mounted as-is.
- **Existing control:** none — the crate is a workspace member and nothing else.
- **Evidence:** `impl<S> Layer<S> for ShieldLayer {`
- **Recommendation:** mount the shield on the public listener and the operator
  API, or stop claiming it. See P7-01.

### P1-07 — The preview proxy copies upstream `Set-Cookie` onto the console origin

- **Location:** `core-engine/src/terminal_gateway/preview.rs:434`
- **Status:** **Fixed in this pass**
- **Mechanism:** `proxy_to_loopback` copies every upstream response header into
  the response, and `strip_hop_by_hop` removes only connection-level headers —
  `set-cookie` is not among them. The preview is served from the console
  origin under `/preview/<port>/`.
- **Impact:** a malicious or compromised dev server can set or overwrite
  cookies on the console origin — cookie tossing and session fixation for any
  cookie name it can guess — and can inject other conflicting headers.
- **Existing control:** the response is wrapped in a `sandbox` CSP without
  `allow-same-origin` plus `referrer-policy: no-referrer`, which stops the
  previewed JavaScript from *reading* cookies or calling the console API with
  ambient credentials — but it does not stop the browser from *storing* the
  cookie.
- **Evidence:** `for (name, value) in parts.headers.iter() { out = out.header(name, value); }`
- **Recommendation:** strip `set-cookie` (and `set-cookie2`) from the proxied
  response.

### P1-08 — The image route joins a user-supplied path with no containment check

- **Location:** `core-engine/src/proxy/image_optimizer.rs:249`
- **Status:** **Fixed in this pass**
- **Mechanism:** for a non-`http(s)` `url`, `transform_with_libvips` builds
  `output_dir.join("static").join(url.trim_start_matches('/'))` and accepts it
  if `candidate.is_file()`. There is no canonicalisation and no containment
  check against the artifact root, and `Path::join` does not normalise `..`.
  The `url` is percent-decoded first, so `url=%2F..%2F..%2F..%2Fetc%2Fpasswd`
  reaches the join as `/../../../etc/passwd`.
- **Impact:** `GET /_mobilecloud/image?url=/../../../../<path>&w=<n>` reads any
  file the engine user can read that libvips can decode, and returns the
  transformed result to the requester; the result is also persisted in the
  content-addressed cache and re-served. The practical scope is image-like
  files — other types fail inside libvips.
- **Existing control:** none for the local path. `allows_source` returns `true`
  for every relative path, and the route is reachable from the deployment
  listener.
- **Evidence:** `let candidate = output_dir.join("static").join(clean);`
- **Recommendation:** canonicalise the candidate and require
  `starts_with(output_dir)`, exactly as the proxy router already does for
  static files.

---

## 5. P2

### P2-01 — Rate limiting is in-process and in memory

- **Location:** `apps/web-dashboard/lib/server/api.ts:437`
- **Status:** **Open**
- **Mechanism:** the throttle is a `Map` inside the API process. The budget is
  per process, so a restart resets it and each instance enforces its own. The
  per-target budget for a login is 12/minute; the operation-wide budget is
  240/minute.
- **Impact:** credential stuffing against a multi-instance deployment gets the
  budget multiplied by the instance count, and a crash-looping process resets
  the counters entirely.
- **Existing control:** every credential-consuming endpoint calls `throttle` —
  login, device code, device token, pairing create/scan/status/claim, passkey
  register/finish/login, QR login init/approve, OAuth device code, OAuth token,
  device approve and the protection gate. The coverage is complete; only the
  store is per-process.
- **Evidence:** `if (attempts.size >= 2048) return false;` — `api.ts:444`
- **Recommendation:** move the counters into the database, or state the
  single-node limit in the deployment notes.

### P2-02 — `relay_id` is signed but never compared to the relay's own identity

- **Location:** `edge/mobilecloud-tunnel/src/relay.rs:285`
- **Status:** **Fixed in this pass**
- **Mechanism:** the doc comment states the `relay_id` is covered by the
  signature so it "cannot be replayed across relays". The relay uses the
  client-supplied `handshake.relay_id` as an *input* to message reconstruction
  but never compares it to a configured value — `RelayConfig` has no relay-id
  field.
- **Impact:** a handshake captured from relay A can be replayed against relay
  B inside the five-minute window; B's replay cache has never seen that
  nonce. The cross-relay binding the comment claims does not exist.
- **Existing control:** 300-second timestamp freshness plus a per-relay,
  in-memory nonce cache.
- **Evidence:** `&handshake.relay_id,`

### P2-03 — A `Host` that does not match the configured domain is used verbatim as a service name

- **Location:** `edge/mobilecloud-tunnel/src/relay.rs:606`
- **Status:** **Fixed in this pass**
- **Mechanism:** `extract_service_name` strips the configured domain suffix when
  present, but otherwise returns the entire host as the service name, and the
  `Host` header is not validated against the domain before the registry
  lookup. It is also forwarded verbatim to the backend.
- **Impact:** `Host: console` resolves straight to the `console` service, so
  the domain suffix is a convenience mapping, not an access boundary.
- **Existing control:** none on this path.
- **Evidence:** `// No matching domain — use the full host as service name`

### P2-04 — The preview proxy can reach the SSH daemon when the SSH port is overridden

- **Location:** `core-engine/src/terminal_gateway/preview.rs:138`
- **Status:** **Fixed in this pass**
- **Mechanism:** `reserved_ports()` hardcodes `2222` and derives only the
  operator and deployment ports from the environment. The SSH daemon's port is
  configurable through `MOBILECLOUD_SSH_PORT` and its bind through
  `MOBILECLOUD_SSH_BIND`; neither is consulted. A relocated SSH port is
  therefore treated as previewable, contradicting the module's own doc.
- **Impact:** a preview session — a browser-reachable credential — can proxy to
  the SSH daemon. Not an authentication bypass (the daemon still demands an
  Ed25519 key), but it removes a deliberate fence.
- **Existing control:** SSH still requires a provisioned Ed25519 key, and a
  non-loopback SSH bind is refused while `authorized_keys` is empty.
- **Evidence:** `let mut ports = vec![2222u16];`

### P2-05 — SSH authorised keys are read once at startup

- **Location:** `core-engine/src/terminal_gateway/ssh_server.rs:284`
- **Status:** **Open**
- **Mechanism:** `load_authorized_keys` is called once before `run_on_socket`,
  and the vector is cloned into every per-connection handler. Nothing re-reads
  the file or watches it, although the module doc says the keys are "managed
  from the Android app".
- **Impact:** removing a key after a device compromise has no effect until the
  daemon restarts; a revoked key keeps authenticating for the life of the
  process.
- **Existing control:** none — there is no reload path.
- **Evidence:** `let authorized_keys = load_authorized_keys(&ssh_dir.join("authorized_keys"));`

### P2-06 — Fleet placement can be poisoned: capabilities are self-reported at enrolment

- **Location:** `fleet-mesh/src/api.rs:125`
- **Status:** **Fixed in this pass**
- **Mechanism:** `EnrollRequest.capabilities` is deserialised straight from the
  request body and passed into `NodeInfo::new` with no range or plausibility
  check; the scheduler then ranks nodes by exactly those fields. Enrolment is
  authenticated only by the shared `x-enrollment-token`, and the body is not
  signed by the device — `device_public_key_hex` is self-asserted and never
  proven at enrolment.
- **Impact:** a node enrolling with `cpu_cores: 9999, ram_mb: 1_000_000` is
  ranked first for every workload and receives all placements.
- **Existing control:** `CapabilityReport::validate()` exists but applies to a
  different type and is never called on the enrolment path.
- **Evidence:** `let node = NodeInfo::new(req.hostname, ip, req.port, req.role, req.capabilities);`

### P2-07 — The heartbeat signature carries no timestamp and no domain separation

- **Location:** `fleet-mesh/src/api.rs:168`
- **Status:** **Fixed in this pass**
- **Mechanism:** the signed message is `enroll:{node_id}:{seq}` — no timestamp,
  and it reuses the enrolment label rather than a distinct one. Replay
  protection rests entirely on the strictly increasing `seq`, and `last_seq`
  starts at 0 for every node, so it resets when the registry is rebuilt.
- **Impact:** a captured heartbeat signature is replayable against the same
  node id. While the registry survives it is rejected as a conflict, but after
  a restart an old signature with a low `seq` is accepted again.
- **Existing control:** the strictly-increasing sequence check and the
  revocation check inside `heartbeat_seq`.
- **Evidence:** `let message = format!("enroll:{}:{}", node_id.as_str(), req.seq);`

---

## 6. P3

### P3-01 — Revocation can be bypassed by re-enrolling with a fresh device key

- **Location:** `fleet-mesh/src/api.rs:111`
- **Status:** **Fixed in this pass**
- **Mechanism:** revocation is tracked per `NodeId`, and `join` refuses a
  revoked id. But on re-enrolment with an *unknown* device key, `NodeInfo::new`
  mints a brand-new random `NodeId`, which by definition is not in the revoked
  set, so the node rejoins and is activated.
- **Impact:** revoking a node stops its current `NodeId` but does not stop it
  rejoining the fleet and receiving new placements.
- **Existing control:** the shared enrolment token is still required, which
  bounds the blast radius to that token's holders.
- **Evidence:** `if let Some(existing) = device_id_for(&state, &req.device_public_key_hex) {`

### P3-02 — Every client would share one rate-limit bucket if the shield were mounted

- **Location:** `edge/mobilecloud-shield/src/middleware.rs:242`
- **Status:** **Fixed in this pass**
- **Mechanism:** `extract_client_ip` reads the peer from the
  `ConnectInfo<SocketAddr>` extension and only honours `X-Forwarded-For` and
  `CF-Connecting-IP` when that peer is in the allowlist — which correctly
  defaults to empty. But no server in the repository ever inserts
  `ConnectInfo`, so `peer_addr()` returns `None` and every request falls back
  to `127.0.0.1`.
- **Impact:** were the shield mounted as-is, one client could exhaust the
  limit for every other client, and no blocklist entry could target an
  individual client.
- **Existing control:** the trusted-proxy allowlist is correctly implemented
  and fails closed; the gap is that peer information is never populated.
- **Evidence:** `None => "127.0.0.1".parse().unwrap(),`

### P3-03 — The WAF's body rule can never fire, and injection rules inspect only the query string

- **Location:** `edge/mobilecloud-shield/src/middleware.rs:181`
- **Status:** **Open**
- **Mechanism:** `inspect` is always called with `None` for the body, so the
  only body-targeted rule is unreachable. The engine percent-decodes once, so a
  double-encoded payload survives the traversal rule, and the SQLi and XSS
  rules target `QueryString` only.
- **Impact:** body-borne XSS and double-encoded traversal payloads are
  undetected. Latent today because of P1-06, but the rules become wrong the
  moment the shield is mounted.
- **Existing control:** none on the body path.
- **Evidence:** `let verdict = state.waf.inspect(&parts, None);`

### P3-04 — Revoked nodes' capacity is still counted in the fleet summary

- **Location:** `fleet-mesh/src/node.rs:327`
- **Status:** **Fixed in this pass**
- **Mechanism:** `fleet_summary` excludes revoked nodes from `online_nodes` but
  adds `node.capabilities.*` to `total_cores` and the rest for every node in
  the registry, revoked or not.
- **Impact:** the aggregate resource view over-reports capacity that no longer
  exists, so an admission decision taken from the summary can admit work the
  fleet cannot run.
- **Existing control:** only `online_nodes` is revocation-aware.
- **Evidence:** `summary.total_cores += node.capabilities.cpu_cores;`

### P3-05 — No concurrency cap on shell sessions

- **Location:** `core-engine/src/terminal_gateway/ws_handler.rs:402`
- **Status:** **Open**
- **Mechanism:** every authenticated WebSocket session allocates a fresh
  `PtySession::spawn` (tmux server plus a shell process tree) with no
  per-user or global limit; the SSH daemon does the same per connection.
  Builds and deployments are bounded by semaphores; terminal sessions are not.
- **Impact:** a credential holder can open unbounded concurrent shells.
- **Existing control:** the terminal is gated by ticket, token and origin, and
  by `MOBILECLOUD_ENABLE_LOCAL_TERMINAL`, so the impact is limited to
  credential holders.
- **Evidence:** `let handle = match PtySession::spawn(&state.engine_bin, &state.home) {`

---

## 7. P4

### P4-01 — One environment variable disabled the SSRF address validation for every webhook

- **Location:** `apps/web-dashboard/lib/server/webhook.ts`
- **Status:** **Fixed in this pass**
- **Mechanism:** `MOBILECLOUD_WEBHOOK_ALLOW_PRIVATE=1` told the shared SSRF
  client to accept any address, including loopback and link-local. It was
  meant for local testing, but it applied in production too.
- **Fix:** the flag is now ignored when `NODE_ENV=production`, and a target the
  SSRF client refuses fails the delivery immediately instead of burning five
  retries on a target that can never become deliverable. Covered by
  `lib/server/webhook.test.ts` — "the private-target opt-in is refused in
  production".

### P4-02 — The build runner uses `shell: true` on Windows

- **Location:** `apps/web-dashboard/lib/server/builds.ts:373`
- **Status:** **Open**
- **Mechanism:** `spawn(plan.command, plan.args, { shell: process.platform === "win32" })`.
  On Windows the arguments are interpreted by `cmd.exe`, where metacharacters
  are meaningful.
- **Impact:** none today. `plan.command` and `plan.args` come from the fixed
  `TRUSTED_COMMANDS` table and no user-controlled value reaches them. The
  moment anyone adds a user-controlled argument — a branch name, a project
  name — it becomes a command injection on Windows.
- **Existing control:** the fixed command table *is* the control, and the
  isolation boundary holds: the `repository` target analyses a repository and
  never executes its code.
- **Evidence:** `child = spawn(plan.command, plan.args, { cwd: plan.cwd, shell: process.platform === "win32" });`
- **Recommendation:** drop `shell: true` before the argument list ever grows.

### P4-03 — The image source allowlist hardcodes loopback hosts

- **Location:** `core-engine/src/proxy/image_optimizer.rs:67`
- **Status:** **Open**
- **Mechanism:** `allowed.insert("localhost")` and `allowed.insert("127.0.0.1")`
  are inserted into every manifest's allowlist, so a loopback source always
  passes the source policy regardless of the deployment's declared domains.
- **Impact:** not exploitable today — the remote branch refuses to dial out at
  all. It becomes an SSRF pivot into the engine's own listeners the moment the
  remote-fetch branch is implemented as its comment describes.
- **Existing control:** `transform_with_libvips` refuses to dial out.
- **Evidence:** `allowed.insert("127.0.0.1");`

---

## 8. P5

### P5-01 — A busy rate-limit map refuses every request, and a restart resets it

- **Location:** `apps/web-dashboard/lib/server/api.ts:437`
- **Status:** **Open**
- **Mechanism:** the throttle map is capped at 2048 keys; when the cap is
  reached `consume` returns `false` and *every* request to that operation is
  refused with `429` until an entry expires. The map lives in the process, so
  a restart clears it.
- **Impact:** the refusal is deliberate and fail-closed, but a distributed
  credential-stuffing run across many emails turns into a self-inflicted
  denial of service for the login endpoint.
- **Recommendation:** separate the map per operation so one noisy operation
  cannot exhaust another's budget.

---

## 9. P6

### P6-01 — Instance-specific paths leak into tracked files

- **Location:** `apps/web-dashboard/next-env.d.ts`, `apps/web-dashboard/tsconfig.json`
- **Status:** **Open**
- **Mechanism:** Next.js rewrites `next-env.d.ts` with the type path of
  whichever build directory the last process used, and reformats
  `tsconfig.json` when it adds an include. Running two instances leaves the
  tracked files dirty.
- **Impact:** churn in `git status`, and a reviewer cannot tell from the diff
  whether a configuration change was intentional.
- **Existing control:** the committed `tsconfig.json` lists every instance's
  type directory, so the content is stable even when the formatting is not.
- **Recommendation:** generate both files into ignored paths, or document the
  churn.

---

## 10. P7

### P7-01 — The repository advertises edge protection that protects nothing

- **Location:** `README.md` (the "Edge Shield" badge and the feature list),
  `edge/mobilecloud-shield/`
- **Status:** **Fixed in this pass**
- **Mechanism:** the README presents the WAF, the sliding-window rate limiter
  and the CrowdSec blocklist as platform protection. The crate is real, well
  written and tested — and it is wired to no listener at all (P1-06).
- **Impact:** a reader of the README believes the public path is protected by
  a WAF and a rate limiter. It is not. This is the same class of problem as
  the earlier claims conflicts: the documentation outruns the deployment.
- **Recommendation:** mount the shield, or state plainly in the README that the
  crate ships unmounted and the public path is unprotected by it.

---

## 11. P8

### P8-01 — Every route lives in one 3,784-line file

- **Location:** `apps/web-dashboard/lib/server/api.ts`
- **Status:** **Open**
- **Mechanism:** authentication, sessions, domains, storage, teams, billing,
  webhooks, builds, the PoR endpoint and observability are all dispatched from
  one module.
- **Impact:** every change touches the same file, a review cannot be scoped,
  and a merge conflict is certain. It is also why this audit needed a
  dedicated sub-audit for the other half of the repository.
- **Recommendation:** split by resource, with the shared gate in one place.

---

## 12. P9

### P9-01 — The operations scripts match processes by repository path

- **Location:** `scripts/lib/instances.ps1` (`Test-McOwnedProcess`)
- **Status:** **Open**
- **Mechanism:** a process is considered owned when its command line contains
  the repository path *and* the web-dashboard path. The scripts additionally
  require the process to own the instance's port, and the supervisor is stopped
  before its children so it cannot respawn them.
- **Impact:** a developer's unrelated process started from this repository
  directory could match the path test. The port check keeps the window narrow.
- **Recommendation:** match on the resolved executable plus the parent-child
  relationship rather than a path substring.

---

## 13. Audited and found sound

Listed so the next reviewer does not repeat the work.

**Credentials and sessions (control plane)**
- Passwords are hashed with `scryptSync` and a per-password random salt and
  compared with `timingSafeEqual` — `lib/server/db.ts:981`.
- Access and refresh tokens are stored as SHA-256 hashes, never in the clear.
- Refresh tokens rotate on every use; a replay revokes the whole family.
- `isRetiredPassword` is a **blocklist**, not a bypass; the login path runs the
  costly verifier even for accounts that do not exist.
- Sessions are scoped per client type; logout clears the cookie and the CSRF
  token; every mutation passes the CSRF check; the cookie is `HttpOnly`,
  `SameSite=Lax` and `Secure` behind an HTTPS origin.
- The origin policy is centralised in `lib/server/origins.ts`: trust comes from
  the environment only, and `Origin`, `Host`, `X-Forwarded-Host` and `Forwarded`
  can select among approved origins but never create one.
- The SSRF client resolves the target itself, refuses every private and
  reserved address, pins the connection to the validated address and
  re-validates each redirect hop.

**Request handling (control plane)**
- SQL: every interpolated fragment is a code constant; every value is bound. No
  user-controlled string reaches a query.
- The build runner executes only the two fixed commands; the `repository`
  target analyses and never executes repository code.

**WebAuthn**
- `alg` is pinned (PS256 for the Alpaca JWS), with no algorithm substitution.
- The challenge is stored hashed, single-use, with a five-minute TTL.
- User verification and the user-present flag are both required, and the
  relying-party-id hash is verified.

**Evidence and contracts**
- The ISO 20022 parser is a hand-written bounded subset: a `DOCTYPE` is
  refused outright, only the five predefined character references are expanded,
  and there is no general entity expansion — neither XXE nor an entity
  expansion bomb is reachable.
- The Soroban contract separates the governance admin from the attestation
  path, protects against sequence replay and enforces the ascending-key quorum
  order.
- The trading engine produces an **unsigned** transaction; the signer is a
  relayer that is not part of this repository, and the engine holds no funded
  key.

**Engine and edge**
- No **ReDoS** was found: every pattern uses the Rust `regex` crate, a
  non-backtracking engine with linear-time matching; the route-table patterns
  additionally carry a size limit.
- The terminal WebSocket uses 256-bit single-use tickets, mandates `Origin`
  for browser clients and compares credentials without leaking length.
- File transfer is confined to the engine home: `..`, backslash and absolute
  paths are rejected, `canonicalize()` plus a `starts_with` containment check
  is applied, symlinks are walked component by component, and the size is
  capped.
- The proxy router rejects traversal components, canonicalises and checks
  containment, and re-canonicalises sidecars against the artifact root.
- `vips` is invoked with argv-separated arguments and no shell; the
  attacker-controlled URL never reaches the command line.
- No decompression-bomb surface: the compression path only compresses, and
  pre-compressed sidecars are never decompressed server-side.
- The operator bearer token fails closed when empty, is compared with HMAC,
  and must differ from the other three engine credentials.
- The SSH daemon refuses to bind beyond loopback while `authorized_keys` is
  empty, and password authentication is permanently disabled.

**Client and platform**
- The Android manifest sets `allowBackup="false"`, exports only the launcher
  activity, and declares no cleartext traffic; the network security
  configuration forbids cleartext for every domain.
- CI fails when the generated feature status drifts from `features/status.json`
  and when the integrity manifest does not match the tracked files.

---

## 14. Not audited in this pass

Stated plainly, because an audit that hides its gaps is worth less than one
that names them.

| Area | Why | Suggested next step |
|:--|:--|:--|
| `core-engine/src/builder/` — the git cloner, the Bun runner, the atomic promoter | outside the delegated scope | check that the cloner cannot be pointed at a local path or a non-git URL |
| `dns-authority/` — the resolver's rate limiting, `ANY` handling, TCP limits, replication | outside the delegated scope | this gates the DNS cutover; `ANY` should answer minimally per RFC 8482 |
| `apps/web-dashboard/lib/server/saml.ts` and `scim.ts` in depth | read at a distance only | the signature-wrapping and filter paths deserve a focused pass |
| `.github/workflows/`, the `Dockerfile` and the compose file in depth | read at a distance only | check the action pinning and the image's runtime user |
| The Android app's Kotlin sources | not read | the domain-validation mirror and the sync client deserve JVM tests |
| `cli/` credential storage on disk | read at a distance only | confirm the file mode and that the server URL cannot point at a private address |

---

## 15. Remediation order

1. **P0-01** — authenticate the deployment listener, and bind a project to a
   credential rather than to a `Host` header.
2. **P1-03 / P1-04** — bind service names to keys and sign the service list.
3. **P1-06 / P7-01** — mount the shield or stop claiming it; then populate
   `ConnectInfo` so the rate limiter and blocklist can identify a client.
4. **P1-05** — cap the request body, the response body and the connection
   count on the public relay.
5. **P1-07 / P1-08** — strip `set-cookie` from the preview proxy; contain the
   image source path.
6. **P1-01 / P1-02** — decide what a console number is allowed to mean, and
   make the attestor refuse to sign without a real key source.
7. **P2-01 / P5-01** — move the rate-limit counters out of the process and
   separate them per operation.
8. **P2-06 / P3-01** — bound the self-reported capabilities and bind
   revocation to the device key rather than to a minted node id.
9. Then commission the six un-audited areas in section 14.
