# MobileCloud — Android & Web Security / UX Audit

**Date:** 2026-12-01  
**Revision audited:** `32121d6` (plus the working-tree changes present at audit time; unrelated `trading-engine/` and `deploy/dual/` edits were not part of this review)  
**Scope:** `android-app/app/src/main`, `apps/web-dashboard/{app,components,lib,server,public,next.config.mjs}`, and the server-side FurlPay adapter.  
**Method:** manual source review, call-graph tracing, targeted reproductions, and the existing automated checks.

> **Fix status:** see [SECURITY-UX-AUDIT-FIXES.md](SECURITY-UX-AUDIT-FIXES.md) for what was fixed, mitigated or left open after this report.
>
> **Bottom line:** the code is generally careful about transport, CSRF, PKCE, SSRF, token hashing and WebAuthn signature checks, and **356 web tests pass**. That is not the same as being safe. This audit found **one critical authentication bypass**, **three high-impact authorization/sandbox issues on the web**, **five high-impact Android/UX defects**, and a large number of medium/low issues — especially around biometrics being a UI gate rather than a cryptographic one, terminal clipboard access, tenant scoping, and misleading error states.

---

## 1. Severity summary

| Severity | Count | Areas |
| :--- | ---: | :--- |
| **Critical** | 1 | Passkey registration bypasses 2FA and account lockout |
| **High** | 9 | SCIM tenant escape, global role escalation, `vm` escape, forged Android approval intents, OSC-52 clipboard exfiltration, Notifications crash, state loss on rotation, broken Back navigation, invisible secondary buttons |
| **Medium** | 29 | Credential overwrite, ignored risk action, lockout DoS, spoofable XFF, QR login CSRF, enumeration, step-up replay, firewall lockout, biometric `CryptoObject` omission, unreachable app lock, TOTP intent leak, screenshots, one-time secrets, double submits, destructive actions, touch targets, contrast, form labels/charts, PWA cache, dialogs, error/loading states, PWA/current-page accessibility, overflow |
| **Low** | 22 | Logout CSRF, introspection scope, SAML unsigned requests, registration oracle, unbounded form body, IPv6 SSRF edge cases, plan self-assignment, PoR write authorization, builder URL leak, dependency ranges, i18n, proguard, pinning, chart keyboard access, stale build detail, native confirms, reset-form dead end |

**Tests/checks at audit time:** `npm test` → **356 pass / 0 fail**; `tsc --noEmit` → clean; Android compilation was **not** possible in this environment (no usable JDK), so Android findings are static-review findings unless explicitly marked reproduced.

---

## 2. Critical

### WEB-01 — Passkey registration is an unauthenticated 2FA and lockout bypass

**Severity:** Critical · **Category:** Authentication / account takeover  
**Evidence:**

- Password login correctly gates on TOTP: `apps/web-dashboard/lib/server/api.ts:932` (`if (totpRequired(db, row.id))`).
- The passkey **registration begin** endpoint accepts an email and password, but never checks `totpRequired` or `locked_until`: `api.ts:1384-1406`.
- The passkey **registration finish** endpoint is unauthenticated and immediately creates a full session: `api.ts:1411-1425`.
- No TOTP check exists anywhere between those two calls.

**Attack:**

1. Attacker obtains the victim's password (reuse, phishing, breach).
2. `POST /api/auth/passkey/register/begin` with `{email, password}` — this succeeds even though the account has TOTP enabled and even if the account is locked.
3. Attacker completes a WebAuthn registration with their own authenticator.
4. `POST /api/auth/passkey/register/finish` returns `Set-Cookie: mc_session=…` and the attacker is signed in.
5. The attacker never needs the TOTP code. The same path is a password oracle that ignores account lockout.

**Why the tests miss it:** the 356 tests exercise passkey registration and password+TOTP login separately; there is no test for “passkey registration on a TOTP-protected account must not mint a session”.

**Fix:** Require an authenticated, recent session for `register/begin`; or require a completed TOTP/step-up challenge on the same pending login. Check `locked_until` and use the normal login state machine. Do not issue a session from `register/finish` when the registration was bootstrapped by a password unless the second factor was completed. Log failures with the resolved `userId`.

---

## 3. High

### WEB-02 — SCIM is not tenant-scoped: one token can enumerate and delete every account

**Severity:** High (multi-account deployments) · **Category:** Authorization / tenant isolation  
**Evidence:** `api.ts:2388-2391` authenticates a SCIM writer but only uses `writer.ownerId` as the response owner. `createUser`, `listUsers`, `getUser`, `replaceUser`, `patchUser`, `deleteUser` are called with no owner predicate. The data layer queries the global `users` table (`scim.ts:605-632`, `767-787`). Self-registration is enabled, so an instance can contain multiple accounts.

**Impact:** any account's SCIM token can `GET /scim/v2/Users` to dump all users, then deprovision, overwrite or delete other accounts. Cascades remove sessions, tokens, passkeys and devices. This is cross-tenant takeover/DoS.

**Fix:** add an `owner_id`/tenant id to every SCIM-managed record or scope SCIM to a dedicated managed-user table; verify the owner on every read/write/delete; return 404 for cross-tenant ids.

### WEB-03 — Team roles are instance-global, enabling cross-account privilege escalation

**Severity:** High (multi-account deployments) · **Category:** Authorization  
**Evidence:** `api.ts:3387-3395` resolves the target user by global id and writes `UPDATE users SET role = ? WHERE id = ?`. Team membership is not scoped by tenant. Owner-only identity surfaces then become reachable for the promoted account: OAuth client CRUD (`api.ts:2620-2673`), SAML SP registry and signing-key rotation (`api.ts:2679-2743`), and SCIM (`WEB-02`).

**Impact:** an owner of one account can promote a user from another account to `owner`, rotate the IdP signing key, register an attacker-controlled OAuth client/SAML SP, or delete accounts. It also allows demoting the legitimate owner.

**Fix:** introduce per-tenant memberships and scope `/api/team/*`, OAuth clients, SAML SPs, SCIM tokens and signing keys by tenant; or explicitly restrict identity administration to one designated instance administrator with a separate bootstrap.

### WEB-04 — The `vm` function runtime is escapable; enabled functions are host RCE

**Severity:** High when functions are enabled (Critical impact; production default is fail-closed) · **Category:** Sandbox escape / RCE  
**Evidence:** `runtime.ts:57-76` injects host intrinsics (`Object`, `Array`, `String`, …) into the context. `runtime.ts:113-122` creates the context with `codeGeneration.strings:false`, but the host `Object.constructor` is reachable. The same pattern is copied into the isolated child bootstrap (`isolate.ts:64-77`).

**Reproduction (performed outside the repo, Node 26.7.0):**

```js
const sandbox = { Object, Array, String, Number, JSON, Math, console };
const context = createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
new Script('typeof Object.constructor("return process")()').runInContext(context);
// => "object"  (host process reached)
```

**Impact:** any authenticated `member` with `resources.write` can register a function and invoke it. In development (where in-process runtime is enabled by default) this is RCE in the API process: read the SQLite database (sessions, TOTP seeds, sealed tokens), read environment secrets, and reach loopback services. With `MOBILECLOUD_ISOLATED_RUNTIME=1` it is still arbitrary code execution in a child process with the same filesystem/network.

**Fix:** do not expose host-realm objects; create all intrinsics inside the context, or better execute untrusted handlers in a real container/microVM with no host filesystem, network or environment. Treat enabled functions as untrusted code execution.

### AND-01 — Exported `MainActivity` accepts forged approval intents

**Severity:** High · **Category:** Android / exported component / authentication  
**Evidence:**

- `AndroidManifest.xml:68-76`: `MainActivity` is `android:exported="true"` (launcher) with no permission.
- `MainActivity.kt:25` and `:49` call `AuthRequestIntent.read(intent)` for create and new intents.
- `AuthRequestNotifier.kt:135-153` trusts caller extras (`challenge`, `challenge_code`, `browser`, `server`, `expires`) and uses `requireFuture=false`.
- `LoginApprovalScreen.kt:107` approves with `LoginApprovalClient.approve(client, request, null)`; the only check is `serverOrigin == client.origin`, which the attacker can copy from the victim's console.
- `AuthRequestNotifier.post()` has **no caller** in the source tree; the normal notification path is not wired, so an external intent is currently the only way this screen appears.

**Attack:** a malicious installed app starts the exported activity with `action=com.mobilecloud.AUTH_APPROVAL` and the challenge/code from an attacker-initiated QR login. The victim sees a convincing “Web sign-in request” screen with attacker-controlled browser/server text and approves with biometrics. The approval is posted with the victim's session cookie, signing the attacker's browser into the victim's account.

**Fix:** do not expose the approval entry point. Use a non-exported activity reached only by an app-owned `PendingIntent`, or require a signature-level permission. Do not trust `server`/`browser` strings from the intent; derive them from the server's challenge record. Require a server-minted, single-use, short-TTL approval token and `requireFuture=true`. Wire `AuthRequestNotifier.post()` from the real challenge listener.

### AND-02 — Terminal OSC 52 silently reads and writes the device clipboard

**Severity:** High · **Category:** Android / terminal data exfiltration  
**Evidence:** `TerminalEmulator.kt:915` dispatches OSC 52; `:923-937` handles `?` by reading the clipboard and replying with base64, and writes decoded clipboard data for non-`?` selectors. `TerminalSurfaceView.kt:104-105` wires callbacks directly to the system clipboard. No confirmation, allow-list, or rate limit exists.

**Impact:** any process that can write to the PTY (a malicious `npm install` postinstall script, `curl | sh`, a cloned build script, a remote tmux session) can read the user's clipboard — passwords, 2FA codes, wallet addresses — and can overwrite it to poison a payment address. Nothing is shown to the user.

**Fix:** disable OSC 52 reads by default; gate writes behind an explicit setting plus a visible confirmation/toast; strip control characters; consider disabling OSC 52 entirely in a banking-adjacent app.

### AND-03 — Notifications page crashes on open (`LazyColumn` inside `verticalScroll`)

**Severity:** High · **Category:** Android bug/crash  
**Evidence:** `ConsoleShell.kt:146-156` wraps non-shell routes in `Column(Modifier.verticalScroll(...))`; `NotificationsPage.kt:89` emits a `LazyColumn` directly into that unbounded-height parent. Compose throws `IllegalStateException: Vertically scrollable component was measured with an infinity maximum height constraints`.

**Impact:** the security-event feed (sign-ins, passkeys, 2FA, tokens) crashes every time it is opened. This is both a functional bug and a security-visibility problem.

**Fix:** use one scroll container (a `LazyColumn` with header items) for this route, or give the nested list a bounded height.

### AND-04 — Session and navigation state are lost on configuration change

**Severity:** High · **Category:** Android bug/UX  
**Evidence:** `ConsoleRoot.kt:68` creates `ConsoleStore` in `remember` (not a ViewModel); `CloudClient.kt:64` stores cookies only in an in-memory `LinkedHashMap`; `ConsoleStore.kt:45,390` persists only the origin URL. `ConsoleShell.kt:104` stores the route in plain `remember`. There are zero `rememberSaveable`/`ViewModel`/`SavedStateHandle` occurrences in the source.

**Impact:** rotating the phone, changing font/display size, dark mode, or entering split-screen recreates the activity, empties the cookie jar, signs the user out (including 2FA accounts), and resets the current page. The 30-day Android session lifetime is largely meaningless across process/activity recreation.

**Fix:** hold `ConsoleStore` in an activity-scoped `ViewModel` so cookies survive recreation; use `rememberSaveable` for route/overlay state. If cookie persistence is intentionally avoided, document that cold start always requires re-authentication and shorten the advertised lifetime.

### AND-05 — System Back exits the app from every page and overlay

**Severity:** High · **Category:** Android UX/navigation  
**Evidence:** zero `BackHandler`/`onBackPressed` occurrences in the source. `ConsoleShell.kt:104` uses plain route state; drawers/dropdowns/palettes are overlays rather than dialog back-stack entries. `ConsoleKit.kt:571-610` implements scrim-based modals without back interception.

**Impact:** Back on any subpage finishes `MainActivity` instead of returning to the previous page; Back with a drawer, notification panel, command palette or delete confirmation open exits the app. In-progress forms are lost. This is the most visible navigation defect in the Android build.

**Fix:** add a `BackHandler` that dismisses the topmost overlay, then pops the route; use a real navigation back stack.

### UI-01 — Secondary button labels are invisible in both themes

**Severity:** High · **Category:** Web UI / contrast  
**Evidence:** `app/globals.css:288` sets `.ghost, .ranges button, .seg button { color: var(--primary-ink) }`. In dark mode `--primary-ink` is `#000000` (`:41`); in light mode it is `#ffffff` (`:101`). The ghost background is transparent (`#0a0a0f` dark, `#fafbfc` light).

**Impact:** “Back”, “Cancel”, “Not now”, “Use email and password”, inactive range filters and many secondary actions are effectively invisible (≈1:1 contrast). This is a functional accessibility failure, not a cosmetic issue.

**Fix:** introduce `--ghost-ink: var(--text)` and use it for `.ghost`/inactive segmented controls; reserve `--primary-ink` for filled `.primary`/`.on` states.

---

## 4. Medium

### Web / identity

| ID | Finding | Evidence | Impact / fix |
| :--- | :--- | :--- | :--- |
| **WEB-05** | Passkey registration upsert can re-parent another account's credential | `passkey.ts:478-484` uses `ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, public_key = …`; unauthenticated `login/begin` discloses credential ids (`api.ts:1442-1450`, `passkey.ts:539-547`) | An attacker who knows their own password can submit a crafted attestation using a victim's credential id, replacing the victim's public key and locking a passkey-only account out. Reject conflicts whose existing `user_id` differs; use `DO NOTHING`/409; never return credential ids for unauthenticated email probes. |
| **WEB-06** | `require_additional_factor` risk decision is ignored | `audit.ts:253` returns the action; both login paths handle only `block`/`allow_with_notification` (`api.ts:876-889`, `:1484-1528`) | A score in the 0.6–0.79 step-up band signs the user straight in. Handle the third action explicitly (2FA/step-up challenge + notification) and test the mapping. |
| **WEB-07** | Account lockout is attacker-triggerable and extendable | `api.ts:845-867`, `:4210-4215`; `locked_until` is reset to `now + 15 min` on every failure | Anyone who knows an email can send 10 bad passwords; one attempt every 14 minutes keeps the owner locked out forever. Use capped exponential backoff, do not extend while already locked, add a recovery path and per-IP budget. |
| **WEB-08** | Forwarding headers are trusted for security decisions | `api.ts:4194-4201` reads `x-forwarded-for`/`x-real-ip` with no proxy allowlist/format validation; feeds `assessLoginRisk`, geo, audit and session IP | Attackers can spoof new-IP/country factors, evade impossible-travel detection and poison the security audit trail. Use `isIP()` and only honour headers behind `MOBILECLOUD_TRUST_PROXY` with a dedicated ingress-set header. |
| **WEB-09** | QR-login poll is an unauthenticated GET that sets a session (login CSRF/session fixation) | `api.ts:1629-1662` reads `?poll=` and calls `startSession` with `Set-Cookie` | An attacker can self-approve their own QR challenge and send the poll URL to a victim; the victim silently gets a session for the attacker's account and subsequent work lands in the attacker's tenant. Set the session only from a POST with CSRF/Origin checks and bind the poll to a browser-scoped cookie created at init. |
| **WEB-10** | Unauthenticated passkey enumeration and credential-id disclosure, no throttle | `api.ts:1442-1450`; `passkey.ts:525-548` returns `allowCredentials` only for known accounts | Unlimited account/passkey enumeration and credential harvesting for WEB-05. Use a uniform discoverable response and throttle. |
| **WEB-13** | Any Android APK hash is accepted as a WebAuthn origin | `passkey.ts:236-241` and `:659-663` accept `android:apk-key-hash:*` without an allowlist | Any Android app that obtains the password can mint a passkey and retain access after a password change. Pin trusted APK hashes. |
| **WEB-17** | Step-up tokens are replayable and not subject-bound by the verifier | `integrations/furlpay/src/oidc-client.ts:213-252` checks action/payload/exp but not `sub`/`jti`; issuance has a `jti` (`oidc.ts:270-281`) | A captured token works for five minutes for the same action/payload, and a token for user A is accepted for user B. Persist consumed `jti` values and compare `sub` to the acting account. |
| **WEB-19** | A low-privileged member can create a deny rule that locks the account | `api.ts:3772-3785` requires only `resources.write`; `platform.ts:14-24` returns `"unknown"` by default; a rule matching `ip == "unknown"` denies all protected routes | A member can create a self-inflicted (or deliberate) outage; IP rules are also ineffective unless the ingress sets the trusted header. Restrict firewall writes to owner/firewall.manage and reject `"unknown"` matches. |

### Android

| ID | Finding | Evidence | Impact / fix |
| :--- | :--- | :--- | :--- |
| **AND-06** | Biometric prompts are UI gates, not crypto-bound authorization; app lock uses weak biometrics | `LoginApprovalScreen.kt:167-187` approves on `onAuthenticationSucceeded` with no `CryptoObject`; `AppLockScreen.kt:36-37` uses `BIOMETRIC_WEAK`; no `setUserAuthenticationRequired(true)` anywhere | Root/hooking or code in-process can bypass the callback; a weak face sensor is accepted. Wrap a Keystore key in `BiometricPrompt.CryptoObject`, use `BIOMETRIC_STRONG` for the app lock, and keep device-credential as an explicit fallback. |
| **AND-07** | The app-lock setting is unreachable dead code | `AppLockManager.setEnabled` has no caller; `SecurityScreen()` has no route (only `TradingScreen` is imported in `ConsoleRoutes`); `MainActivity` always sees `shouldLock()==false` | The advertised biometric app lock can never be enabled. Expose it on Settings or remove the feature/permission; add a test that the toggle writes the pref. |
| **AND-08** | TOTP seed is passed to an implicit `ACTION_VIEW` without a scheme allow-list | `SecurityExtras.kt:183-194` parses server `uri` and starts `ACTION_VIEW` with no `otpauth://` check | Any app registered for `otpauth`/`totp` can receive the 2FA seed; a compromised console response can launch arbitrary URIs. Allow only `otpauth://totp/` and use an explicit chooser. |
| **AND-09** | No `FLAG_SECURE`: tokens, TOTP seeds and sign-in codes leak via screenshots/recents | zero `FLAG_SECURE` in sources; `MainActivity.kt:22-44`; secrets at `SecurityPages.kt:359,426`, `SecurityExtras.kt:203-207`, `LoginApprovalScreen.kt:255-262` | Recents thumbnails, screen capture and ADB can capture one-time tokens/seeds. Set `FLAG_SECURE` at least on secret/approval screens and disable recents screenshots. |
| **AND-10** | One-time secrets cannot be copied | `SecurityPages.kt:357-360,424-427`; `SecurityExtras.kt:203-207` render secrets as non-selectable `Text` with no copy action, while a clipboard helper exists in `DnsCard.kt:94` | Users must transcribe 40+ character secrets or photograph the screen; the toast says “copy it now” but there is no control. Use `SelectionContainer` + a Copy button. |
| **AND-11** | Mutating buttons lack in-flight guards | `ConsoleActions.kt:20-31` `action()` has no re-entrancy check; `SecurityPages.kt:345-356` token create, `ProjectPages.kt:155-158` deploy, many infra/network pages | Double taps create duplicate tokens, domains, deploys, builds and webhooks; the second response can overwrite the first. Track a keyed pending flag and disable/load the button. |
| **AND-12** | Destructive actions often fire on one tap | `SecurityPages.kt:263-265,325-327,367-369,434-436,120-122`; `SecurityExtras.kt:287-312` 2FA disable; `ConsoleShell.kt:246-249` sign out | Accidental taps revoke devices/sessions/tokens, disable 2FA or sign out. Existing `ConfirmDialog` is used for projects/domains but not these. Route every destructive action through it. |
| **AND-13** | Touch targets below 48 dp | `VirtualKeyBar.kt:191` 32 dp terminal keys; `CloudShellScreen.kt:281` 30 dp; `ConsoleKit.kt:313-329` toggle 40×22; `:369-381` range tabs; `ConsoleRoot.kt:256-261` text buttons with 4 dp padding | Mis-taps send wrong control characters to a live shell and make core controls hard to hit. Use `minimumInteractiveComponentSize()`/48 dp hit areas. |
| **AND-14** | Dark palette fails WCAG AA | `Palette.kt:52-53` `TextLow #6B7280` (4.09:1 on bg), `TextFaint #52525B` (2.56:1); `Accent #0066FF` (4.09:1) used at 11–12sp | Timestamps, status labels, table headers and token expiry lines are unreadable for low-vision users. Raise `TextLow` to ≈#9CA3AF, `TextFaint` to ≈#8B8B99, and use a lighter accent for small text. |
| **AND-15** | Form fields lack accessible labels/autofill; charts lack text alternatives | `ConsoleKit.kt:274-303` renders a sibling label + bare `BasicTextField` with no semantics/contentType; `:493-522` Canvas charts have no `contentDescription` | TalkBack announces only a disappearing placeholder; password managers cannot identify fields; charts are invisible to screen readers. Add semantics labels/content types and chart summaries/data tables. |
| **AND-16** | “KEEP ON” reports success even when the foreground service fails | `TerminalSessionService.kt:153-158` swallows `startForegroundService` failures; `:168-176` `toggle()` returns true unconditionally; `CloudShellScreen.kt:253-258` uses that boolean | On Android 12+ a background start can throw; the UI says the session is pinned while it is not, so long builds are killed. Return a result, surface failures, and read actual service state. |

### Web UI/UX

| ID | Finding | Evidence | Impact / fix |
| :--- | :--- | :--- | :--- |
| **UI-02** | Service worker caches signed-in pages and never purges them | `public/sw.js:45-50` caches every successful navigation; `networkOnly()` omits console routes; `lib/store.tsx` logout clears state but not Cache Storage | Console pages and `/verify-email?email=…` URLs survive sign-out and are served offline on a shared device. Do not cache authenticated navigations; purge caches on logout. |
| **UI-03** | Current page is colour-only, no `aria-current` | `Shell.tsx:379` sidebar and `:403` bottom nav use only `active`/`on` classes | Screen-reader users cannot tell which page is current. Add `aria-current="page"`. |
| **UI-04** | Custom overlays claim dialog semantics without focus management | `Firewall.tsx:549` `role="dialog" aria-modal="true"` with no focus trap/restore; `EcosystemViews.tsx:55-56` `role="dialog"` with no `aria-modal`/Escape | Tab moves into background content; Escape cannot dismiss the delete dialog. Use `<dialog>` + `showModal()`, or implement trap/restore/Escape. |
| **UI-05** | API failures render as “nothing here” | `LiveBuilds.tsx:75-76` `catch { setBuilds([]) }` → “No build has run yet”; `GithubView.tsx:61-62` failure → “No GitHub account linked”; `HomeDashboard.tsx:35-36` failure leaves “Checking…” forever | Operators mistake outages for empty data and may re-create resources. Add explicit error state + Retry. |
| **UI-06** | Empty states render before first fetch resolves | `device/page.tsx:100` initial `[]` → “No devices linked yet”; `GithubView.tsx:251` empty files while loading; `LiveBuilds.tsx:169` | False “data loss” flash on every load. Use a loading skeleton until the first response. |
| **UI-07** | Mutations fire repeatedly while in flight | `HomeDashboard.tsx:244-251` “Request deploy”; `FeatureViews.tsx:514-535` token create; no pending/disabled state | Double-click creates duplicate deployments/tokens; only the last token secret is shown, so the first is lost. Add a `pending` guard. |
| **UI-08** | Primary tap targets below 44×44 | `globals.css:198` `.icon-btn,.avatar{width:36px;height:36px}`; `:837` `.fw-icon-btn{width:28px;height:28px}`; `:205` `.link-btn{padding:0}` | Phone users struggle to hit notifications/theme/account and firewall row actions. Enforce 44 dp hit areas. |
| **UI-09** | Destructive actions are inconsistently confirmed | `Firewall.tsx:626` rule delete; `FeatureViews.tsx:508` session revoke, `:541` token revoke; `device/page.tsx:392` device revoke — no confirm | One misclick deletes a rule, kills a session or revokes a CLI token. Reuse the existing Confirm dialog. |
| **UI-10** | One-time secrets overflow the card on mobile | `FeatureViews.tsx:537` and `:596` put long `mc_…` tokens in `.banner code`; `globals.css:447` has no `overflow-wrap` | Secrets are clipped or force horizontal scrolling and become unreadable. Add `overflow-wrap:anywhere` and a copy control. |

---

## 5. Low and hardening

### Web / backend

| ID | Finding | Evidence / impact / fix |
| :--- | :--- | :--- |
| **WEB-11** | `GET /api/oauth/logout?all=1` changes state without CSRF | `api.ts:2273-2303` deletes sessions/tokens and triggers back-channel logout. A top-level navigation can sign a victim out of everything. Require POST + CSRF, or a signed `id_token_hint` for `all=1`. |
| **WEB-12** | Token introspection is usable by a public client and returns any token's claims | `api.ts:2207-2211`, `oauth.ts:242-251`; public `mobilecloud-cli` needs no secret. Require confidential-client auth and restrict responses to the caller's own tokens (or an introspection scope). |
| **WEB-14** | Unsigned SAML AuthnRequests are accepted; no IssueInstant/replay check | `saml.ts:304-313` accepts unsigned when the SP has no certificate; request IDs are not recorded. Require signatures (or fail closed), validate IssueInstant, replay-cache request IDs. |
| **WEB-15** | Registration is an account-existence oracle | `api.ts:969-972` returns 409 for existing addresses. Return a uniform envelope and only send verification mail for new addresses; require an invite or explicit bootstrap for owner creation. |
| **WEB-16** | Form-encoded bodies are buffered before the size check | `api.ts:649-658` calls `await req.text()` then checks size. A huge unauthenticated token request can exhaust memory. Stream with the same cap as `body()` or reject by `content-length` first. |
| **WEB-18** | SSRF filter misses IPv4-embedded IPv6 forms | `ssrf.ts:131-148` handles `::ffff:` and NAT64 but not 6to4 `2002::/16` or Teredo `2001::/32`. Reject those ranges and restrict to global unicast. |
| **WEB-20** | Any member can self-assign a plan with no payment | `api.ts:3739-3747` updates `users.plan` and answers `charged:false`. Gate on owner + entitlement webhook; derive plan from billing. |
| **WEB-21** | Proof-of-reserve ingestion is writable by any member session | `api.ts:2857-2877` uses only `resources.write`; newest attestation wins. Require an attestor token/mTLS and keep the latest verified attestation. |
| **WEB-22** | Internal builder URL and upstream errors leak to members | `api.ts:3018-3032`, `:3046`. Show only enabled/reachable to non-owners; log details server-side. |
| **WEB-23** | Security-sensitive dependencies use caret ranges | `package.json:16-25` (`next`, `xml-crypto`, `@xmldom/xmldom`). Pin/override the SAML XML stack and run `npm ci` with review. |

### Android

| ID | Finding | Evidence / impact / fix |
| :--- | :--- | :--- |
| **AND-17** | All UI copy is hardcoded; `supportsRtl="true"` is misleading | `strings.xml` has 5 strings; screens use literals and LTR padding. Move copy to resources and add locale/RTL passes. |
| **AND-18** | Diagnostics advise cleartext HTTP that the app rejects | `ConsoleShell.kt:755` placeholder `http://192.168.0.104:3210`; `CloudClient.kt` requires HTTPS and network config forbids cleartext. Use an HTTPS example and operator guidance. |
| **AND-19** | Long values clip without ellipsis | `ConsoleKit.kt:243-255,640-655`; `SecurityPages.kt:191,431` use `maxLines=1` without `TextOverflow.Ellipsis`. Add ellipsis/middle-ellipsis and full-value detail. |
| **AND-20** | Text fields have a 20 dp input line and non-clickable padding | `ConsoleKit.kt:272-303`; `minHeight` only applies to multi-line. Tapping the field border does not focus it. Use `heightIn(min=44.dp)` and focusable wrapper. |
| **AND-21** | Device identity is silently re-minted when the wrapped seed is unreadable | `HardwareAttestation.kt:212-237` generates a new Ed25519 key pair and reports `created=true` with no warning/audit. Distinguish “not provisioned” from “provisioned but unreadable”; require explicit rotation. |
| **AND-22** | Over-broad ProGuard keeps and unused alpha dependency | `proguard-rules.pro:6,9` keeps all app/Compose code; `security-crypto:1.1.0-alpha06` is declared but unused. Narrow keeps, remove unused dependency, review zxing maintenance. |
| **AND-23** | No certificate pinning for the control plane | `network_security_config.xml` has no `<pin-set>`; `CloudClient` uses default trust. A user-installed CA or compromised CA can intercept the session. Add an operator-configured pin for release builds or TOFU pinning. |

### Web UI

| ID | Finding | Evidence / impact / fix |
| :--- | :--- | :--- |
| **UI-11** | Charts are mouse-only | `UiKit.tsx:120-125` only `onMouseMove`; SVG has `role="img"` but no focus/keys/table. Add keyboard points or a visually hidden data table. |
| **UI-12** | Build detail can show another build's log | `LiveBuilds.tsx:80-89,115-121` `loadDetail` has no request identity; a slow A response overwrites B. Capture the id and compare/abort. |
| **UI-13** | Native `window.confirm` for 2FA/passkey changes | `TotpPanel.tsx:115,131`; `PasskeyPanel.tsx:131`. Blocking, unstyled, unreliable in installed webviews. Use the app's `<dialog>` confirm. |
| **UI-14** | Reset form silently does nothing without the session handoff | `reset-password/page.tsx:70,114`: `if (!handoff) return;` with no message and an enabled form. Show a blocking banner/skeleton and disable submit. |
| **UI-15** | 10–11px faint labels fail AA | `globals.css:20` `--faint:#6b7280`; bottom-nav 10px and nav-section 11px. ≈4.08:1 on `#0a0a0f`, ≈3.83:1 on card. Raise `--faint` or use `--muted`. |

---

## 6. Positive controls worth preserving

- **Password storage:** scrypt with per-user salt, constant-time compare, 12-char minimum, weak-password denylist, retired-password sentinel (`db.ts:1278-1309`).
- **Sessions:** 32-byte CSPRNG tokens, only SHA-256 stored, per-client lifetimes, `HttpOnly; SameSite=Lax; Secure` in production, device-bound sessions, revocation on reset (`sessions.ts`, `api.ts:256-258,1136-1143`).
- **CSRF/origin:** session-bound double-submit token with `timingSafeEqual`, strict Origin/`Sec-Fetch-Site` check for mutations, exact environment-backed origin allowlist with no wildcards (`api.ts:303-365`, `origins.ts`).
- **OAuth/OIDC:** authorization code + PKCE S256, single-use codes, exact redirect matching, rotating refresh tokens with family revocation, RS256 ID token checks, JWKS rotation overlap, SSRF-safe back-channel logout.
- **SSRF:** resolve-then-pin, private/reserved/CGNAT/metadata rejection, manual redirects revalidated (`ssrf.ts`).
- **WebAuthn:** hashed single-use challenges, type/challenge/origin/rpIdHash/UP/UV/signature/counter checks (`passkey.ts`).
- **SAML:** DOCTYPE/ENTITY rejection, fatal parse diagnostics, certificate pinned at registration, reference-URI checks, ACS always registered, XML escaping.
- **OTP:** unbiased CSPRNG codes, salted hashes, 5-attempt burn, cooldown, one live code, uniform forgot/resend responses.
- **Android transport:** HTTPS-only canonical origin, no redirects, in-memory cookie jar with name/value/domain allow-lists, CSRF header on mutations, response caps and path allow-list; immutable `PendingIntent`s; no WebView or dynamic code loading.
- **Android keystore:** StrongBox-first AES-256-GCM wrapping of the Ed25519 seed with TEE fallback and real security-level read-back (`HardwareAttestation.kt`).

---

## 7. Remediation order

1. **WEB-01 immediately** — 2FA bypass is the highest-impact finding and is reachable with a password alone.
2. **WEB-02/WEB-03** — if the instance is multi-account, tenant isolation is a takeover path; if it is intentionally single-tenant, document and enforce that (disable self-registration/team promotion).
3. **WEB-04** — keep functions disabled in production; do not rely on `vm` for untrusted code; move to a container/microVM.
4. **AND-01/AND-02** — forged approval intents and silent clipboard access are direct account/data compromise on Android.
5. **UI-01/AND-03/AND-04/AND-05** — invisible controls, a guaranteed crash, session loss on rotation and no Back navigation make the apps feel broken and hide security events.
6. **WEB-05/WEB-06/WEB-08/WEB-09/WEB-10** — close credential overwrite, ignored risk, spoofed IP, login CSRF and enumeration.
7. Then the medium UX/accessibility cluster and low hardening items.

---

## 8. Verification limits

- No Android device/emulator was available; Android findings are static-review findings. A JDK was not available, so `assembleDebug`/`compileDebugKotlin` could not be run. AND-03’s crash is deterministic by Compose’s measurement contract but was not executed here.
- The web unit/integration suite was run (356 pass), but it does not cover the 2FA bypass, tenant isolation, VM escape, QR login CSRF or the UI issues above.
- No dynamic DAST, dependency CVE scan (`npm audit`/`cargo audit`), or fuzzing was performed. No cloud deployment was tested.
- Uncommitted working-tree changes in `trading-engine/` and `deploy/dual/` are outside this audit’s scope; the web/Android source reviewed is the current checkout.
- Runtime-dependent findings (WEB-03 multi-tenant, WEB-04 functions enabled, WEB-18 IPv6 egress, WEB-17 caller behavior) are marked in their entries.
