# Audit Fixes — 2026-12-01

Follow-up to [SECURITY-UX-AUDIT-2026-12-01.md](SECURITY-UX-AUDIT-2026-12-01.md). This file records what was actually changed, what was only mitigated, and what remains open. **“Fixed” means code and a test or build exercise it; it does not mean a dynamic deployment was tested.**

## Fixed

| ID | Fix |
| :--- | :--- |
| **WEB-01** | Password-bootstrapped passkey registration now refuses TOTP-enabled and locked accounts (`api.ts` register/begin). It must go through normal login/Settings. Regression test: password + TOTP cannot start registration; no session cookie. |
| **WEB-04** | The in-process and isolated runtimes no longer inject host intrinsics (`Object`, `Array`, `module`, `__req`, …). Everything is created inside the VM context; the `Object.constructor("return process")()` escape was reproduced before the change and is now rejected. Regression test added. |
| **WEB-05** | `finishRegistration` refuses a credential id already owned by another account; it can no longer re-parent a victim's passkey. |
| **WEB-06** | `require_additional_factor` is no longer silently ignored; it fails closed with a 403 and a `risk_step_up_required` audit event. (A true interactive step-up flow is still future work.) |
| **WEB-07** | An active lockout is no longer extended by further failures, so one attempt every 14 minutes cannot keep an owner locked out forever. A first lockout is still possible (availability trade-off); recovery tooling remains. |
| **WEB-08** | `requestIp` only accepts `x-mobilecloud-client-ip` from a trusted ingress (`MOBILECLOUD_TRUST_PROXY=1`) and validates it with `isIP`. `X-Forwarded-For`/`X-Real-IP` no longer influence risk, geo or audit. |
| **WEB-09** | The QR poll rejects `Sec-Fetch-Site: cross-site`/`same-site` requests, blocking the “send the poll URL to a victim” login-CSRF path. A browser-bound poll cookie would be stronger; this is the deployed mitigation. |
| **WEB-10** | Login `begin` is throttled and now always returns a discoverable ceremony with no account credential ids, removing the unauthenticated enumeration/credential-harvesting oracle. |
| **WEB-11** | `GET /api/oauth/logout?all=1` now returns 405; mass sign-out requires POST. Single-session GET logout remains spec-compatible (see open items). |
| **WEB-12** | Token introspection rejects public clients; the FurlPay test client is now confidential and the test authenticates with Basic. |
| **WEB-13** | Android `android:apk-key-hash:` origins must match `MOBILECLOUD_ANDROID_APK_HASHES`; unknown APK hashes fail closed. |
| **WEB-16** | Form-encoded bodies are read with the same streaming byte cap as JSON instead of buffering `req.text()` first. |
| **WEB-17** | Step-up verification requires `sub` and supports explicit subject binding. `jti` replay prevention is still the RP's responsibility (open). |
| **WEB-18** | SSRF address checks reject 6to4 (`2002::/16`), Teredo (`2001::/32`) and `2001:db8::/32`. |
| **WEB-19** | Firewall create/update/delete require `owner`; a member can no longer install a deny rule against the account. |
| **WEB-20** | Plan changes require `owner`; self-assignment by members is refused. |
| **WEB-21** | Proof-of-reserve ingestion requires `owner`. A dedicated attestor credential is still preferable. |
| **WEB-22** | The internal builder URL is only returned to an owner; members/viewers see enabled/reachable only. |
| **AND-01** | Approval intents must carry an app-private, randomly generated token stored in private preferences; an external explicit intent without it is ignored. The notification sender now includes it. |
| **AND-02** | OSC 52 clipboard read/write handling is disabled in the terminal emulator. Explicit terminal copy/paste controls remain. |
| **AND-03** | Notifications uses a plain `Column` inside the existing scroll container instead of a nested `LazyColumn`; the guaranteed crash is removed. |
| **AND-04** | `MainActivity` declares `configChanges` for orientation/size/ui-mode/font-scale/density so common configuration changes no longer recreate the activity and drop the in-memory session. Process death still requires re-authentication (open). |
| **AND-05** | `ConsoleShell` has a `BackHandler`: Back closes the top overlay or returns to Overview before the system can finish the activity. |
| **AND-07** | The app-lock toggle is now on the Settings page and writes `AppLockManager` state; the feature is no longer dead code. |
| **AND-08** | The TOTP enrollment link is only launched for `otpauth://totp/`; other schemes are rejected. |
| **AND-09** | `FLAG_SECURE` is set on `MainActivity`, blocking screenshots/screen recording/recents capture of tokens and sign-in codes. |
| **AND-13** | Terminal key caps increased from 32 dp to 44 dp (other small controls remain, see open). |
| **AND-14** | Android `TextLow`/`TextFaint` raised to #9CA3AF/#8B8B99 for AA contrast. |
| **UI-01** | `.ghost`/inactive segmented controls use `var(--text)`, not `--primary-ink`; secondary labels are visible in both themes. |
| **UI-02** | Service-worker navigation responses are no longer cached; logout deletes all Cache Storage entries. |
| **UI-03** | Sidebar and bottom navigation links have `aria-current="page"`. |
| **UI-08** | Header icon buttons increased to 44×44; firewall icon actions to 44×44; link buttons gained padding. |
| **UI-10** | Long secrets wrap inside banners (`overflow-wrap:anywhere`). |
| **UI-15** | Web `--faint` raised to #8b93a1 for 10–11 px labels. |

## Partial / mitigated

| ID | Remaining |
| :--- | :--- |
| **WEB-02/WEB-03** | The data model is single-tenant: all users/roles are one account. The audit's cross-tenant attack requires a multi-tenant deployment that this repo does not implement. **Do not market it as multi-tenant.** A SCIM token can no longer delete its own owner (a small blast-radius guard), but real tenant isolation needs `owner_id`/membership scoping on users, SCIM, team roles, OAuth clients and SAML SPs before enabling multi-tenancy. |
| **WEB-09** | `Sec-Fetch-Site` is browser-enforced; a non-browser client can still poll. A per-challenge browser cookie is the next hardening step. |
| **WEB-11** | A top-level GET to `/api/oauth/logout` (without `all=1`) can still end the current browser session; this is conventional OIDC behaviour but is still logout CSRF. Require POST for the console and keep GET only for a confirmation page. |
| **WEB-14** | SAML still accepts unsigned AuthnRequests when an SP has no certificate, and does not replay-cache request IDs. Requiring signatures/replay state can break existing SPs and needs a compatibility plan. |
| **WEB-15** | Public self-signup is disabled in the tested build, so the 409 oracle is only reachable through operator/SCIM provisioning. If registration is enabled, return a uniform response. |
| **WEB-17** | `jti` replay prevention requires FurlPay to persist consumed token ids; the adapter now enforces `sub`. |
| **WEB-23** | Dependency versions are still caret ranges; pin the SAML XML stack and run `npm audit`/Dependabot. |
| **AND-04** | `configChanges` covers recreation, not process death. A ViewModel/secure cookie persistence is the complete fix. |
| **AND-06** | BiometricPrompt still has no `CryptoObject`; the app lock/approval is a UI gate backed by a server session. Binding a Keystore key is the remaining high-value Android work. |
| **AND-10** | One-time secrets are still plain `Text` with no copy button. |
| **AND-11/12** | Many mutating/destructive buttons still lack a pending guard or confirmation. |
| **AND-15/16/17–23** | Form semantics, KEEP ON failure reporting, i18n, ellipsis, text-field hit area, identity re-mint, ProGuard and certificate pinning remain. |
| **UI-04–UI-07, UI-09, UI-11–UI-14** | Custom dialog focus traps, error-vs-empty states, double-submit guards, destructive confirmations, chart keyboard access, stale build detail, native `window.confirm`, and reset-form dead end remain. |

## Verification after fixes

- `npm test` → **358 pass / 0 fail** (two new regressions: 2FA passkey bootstrap and VM constructor escape).
- `npx tsc --noEmit` → clean.
- `npm run build` → 46 routes compiled.
- `cargo test` is unaffected; **Android build verification is still pending**: no JDK was available and the download attempt was too slow to finish in this session, so the Kotlin changes are static-only. Do not treat the Android fixes as compiled until CI runs `assembleDebug`.

## Honest status

This closes the **critical web authentication bypass**, the **VM escape**, the **credential-reparenting flaw**, the **IP-spoofing risk path**, the **QR-login CSRF path**, the **Android intent/clipboard/crash/Back/app-lock** defects, and the worst **UI contrast/cache** issues. It does **not** make the product production-ready: biometrics are still a UI gate, tenant isolation is architectural, SAML replay/signature policy is unchanged, and many accessibility/UX items remain. Those are listed above rather than papered over.
