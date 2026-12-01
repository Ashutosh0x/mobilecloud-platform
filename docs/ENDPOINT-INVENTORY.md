# MobileCloud - Complete HTTP Endpoint Inventory
**Audited commit:** `acbd4c3800ed47d12ee6d97ce2c31964c16da99c`  
**Date:** 2026-12-01  
**Scope:** inbound HTTP route definitions in this repository. Outbound provider calls and WebSocket protocol messages are excluded.
## Totals

| Surface | Method/path pairs |
| :--- | ---: |
| Next.js console API (`apps/web-dashboard`) | **170** |
| Rust core engine / DNS authority / fleet mesh | **33** |
| **Total** | **203** |

**Unique URL paths:** 170; **method/path pairs:** 202. The duplicate `/metrics` paths belong to two separate Rust services.

Next.js method split: `GET 54`, `POST 84`, `PUT 2`, `PATCH 10`, `DELETE 20`.  
Rust method split: `GET 17`, `POST 12`, `PUT 1`, `PATCH 0`, `DELETE 3`.

> The Next.js app uses one catch-all route file, `apps/web-dashboard/app/api/[...path]/route.ts`. The paths below are dispatched by `apps/web-dashboard/lib/server/api.ts`; `:id`/`:idN` are path parameters. `/api/saml/sso`, `/api/scim/v2/*`, `/api/admin/*`, health, discovery, and OAuth endpoints have their own authentication rules.

### .well-known

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/.well-known/jwks.json` | `api.ts:2247` |
| `GET` | `/api/.well-known/openid-configuration` | `api.ts:2243` |

### SSO administration

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/admin/oidc-clients` | `api.ts:2821` |
| `POST` | `/api/admin/oidc-clients` | `api.ts:2824` |
| `DELETE` | `/api/admin/oidc-clients/:id` | `api.ts:2840` |
| `GET` | `/api/admin/saml-sps` | `api.ts:2847` |
| `POST` | `/api/admin/saml-sps` | `api.ts:2850` |
| `DELETE` | `/api/admin/saml-sps/:id` | `api.ts:2868` |
| `GET` | `/api/admin/scim-tokens` | `api.ts:2875` |
| `POST` | `/api/admin/scim-tokens` | `api.ts:2879` |
| `DELETE` | `/api/admin/scim-tokens/:id` | `api.ts:2885` |
| `GET` | `/api/admin/signing-keys` | `api.ts:2795` |
| `POST` | `/api/admin/signing-keys/rotate` | `api.ts:2800` |
| `GET` | `/api/admin/sso` | `api.ts:2813` |

### Authentication, sessions and passkeys

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/auth/consents` | `api.ts:2685` |
| `DELETE` | `/api/auth/consents/:id2` | `api.ts:2695` |
| `POST` | `/api/auth/device/code` | `api.ts:1195` |
| `POST` | `/api/auth/device/token` | `api.ts:1200` |
| `GET` | `/api/auth/events` | `api.ts:2575` |
| `POST` | `/api/auth/forgot-password` | `api.ts:1099` |
| `POST` | `/api/auth/login` | `api.ts:872` |
| `POST` | `/api/auth/logout` | `api.ts:1301` |
| `GET` | `/api/auth/me` | `api.ts:1334` |
| `POST` | `/api/auth/passkey/login/begin` | `api.ts:1492` |
| `POST` | `/api/auth/passkey/login/finish` | `api.ts:1504` |
| `POST` | `/api/auth/passkey/register/begin` | `api.ts:1407` |
| `POST` | `/api/auth/passkey/register/finish` | `api.ts:1461` |
| `GET` | `/api/auth/passkeys` | `api.ts:1737` |
| `DELETE` | `/api/auth/passkeys/:id2` | `api.ts:1743` |
| `PATCH` | `/api/auth/passkeys/:id2` | `api.ts:1777` |
| `GET` | `/api/auth/qr-login/:id2/:id3` | `api.ts:1687` |
| `POST` | `/api/auth/qr-login/:id2/approve` | `api.ts:1630` |
| `POST` | `/api/auth/qr-login/:id2/deny` | `api.ts:1677` |
| `POST` | `/api/auth/qr-login/:id2/scan` | `api.ts:1619` |
| `POST` | `/api/auth/qr-login/init` | `api.ts:1587` |
| `POST` | `/api/auth/refresh` | `api.ts:2581` |
| `POST` | `/api/auth/register` | `api.ts:989` |
| `POST` | `/api/auth/resend-verification` | `api.ts:1073` |
| `POST` | `/api/auth/reset-password` | `api.ts:1151` |
| `GET` | `/api/auth/sessions` | `api.ts:2641` |
| `DELETE` | `/api/auth/sessions/:id2` | `api.ts:2648` |
| `POST` | `/api/auth/signup` | `api.ts:821` |
| `POST` | `/api/auth/step-up/begin` | `api.ts:1927` |
| `POST` | `/api/auth/step-up/verify` | `api.ts:1973` |
| `POST` | `/api/auth/totp/confirm` | `api.ts:1832` |
| `POST` | `/api/auth/totp/disable` | `api.ts:1880` |
| `POST` | `/api/auth/totp/enroll` | `api.ts:1814` |
| `POST` | `/api/auth/totp/recovery/regenerate` | `api.ts:1904` |
| `GET` | `/api/auth/totp/status` | `api.ts:1808` |
| `POST` | `/api/auth/totp/verify` | `api.ts:1852` |
| `POST` | `/api/auth/verify-email` | `api.ts:1044` |
| `POST` | `/api/auth/verify-reset-otp` | `api.ts:1130` |

### Billing and usage

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/billing` | `api.ts:3859` |

### blockchain

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/blockchain/latency` | `api.ts:2938` |

### builder

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/builder` | `api.ts:3136` |
| `GET` | `/api/builder/deployments/:id2` | `api.ts:3154` |

### Builds

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/builds` | `api.ts:4021` |
| `GET` | `/api/builds/:id` | `api.ts:4073` |

### Databases

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/databases` | `api.ts:3370` |

### Deployments and GitHub Actions

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/deployments` | `api.ts:3071` |
| `GET` | `/api/deployments/github` | `api.ts:3045` |
| `POST` | `/api/deployments/github/:id2/cancel` | `api.ts:3061` |
| `POST` | `/api/deployments/github/dispatch` | `api.ts:3049` |
| `POST` | `/api/deployments/rollback` | `api.ts:3117` |

### Device pairing and QR login

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/device/approve` | `api.ts:2635` |
| `POST` | `/api/device/pairing` | `api.ts:3633` |
| `DELETE` | `/api/device/pairing/:id2` | `api.ts:3686` |
| `GET` | `/api/device/pairing/:id2` | `api.ts:3657` |
| `POST` | `/api/device/pairing/:id2/approve` | `api.ts:3670` |
| `POST` | `/api/device/pairing/:id2/claim` | `api.ts:1254` |
| `POST` | `/api/device/pairing/:id2/scan` | `api.ts:1215` |
| `POST` | `/api/device/pairing/:id2/status` | `api.ts:1244` |

### devices

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/devices` | `api.ts:3697` |
| `DELETE` | `/api/devices/:id` | `api.ts:3711` |
| `PATCH` | `/api/devices/:id` | `api.ts:3701` |

### Domains and DNS

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/domains` | `api.ts:3202` |
| `POST` | `/api/domains` | `api.ts:3206` |
| `DELETE` | `/api/domains/:id` | `api.ts:3357` |
| `GET` | `/api/domains/:id` | `api.ts:3239` |
| `PUT` | `/api/domains/:id` | `api.ts:3269` |
| `GET` | `/api/domains/:id/certificate` | `api.ts:3245` |
| `GET` | `/api/domains/:id/propagation` | `api.ts:3263` |
| `POST` | `/api/domains/:id/verify` | `api.ts:3294` |
| `POST` | `/api/domains/detect-provider` | `api.ts:3178` |

### Drives

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/drives` | `api.ts:4241` |

### Events

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/events` | `api.ts:2989` |

### Firewall

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/firewall` | `api.ts:3893` |
| `DELETE` | `/api/firewall/:id` | `api.ts:4008` |
| `PATCH` | `/api/firewall/:id` | `api.ts:3925` |

### Functions

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/functions` | `api.ts:3385` |
| `POST` | `/api/functions/invoke` | `api.ts:3402` |

### GitHub integration

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/github/callback` | `api.ts:4102` |
| `DELETE` | `/api/github/connection` | `api.ts:4198` |
| `POST` | `/api/github/connection` | `api.ts:4088` |
| `POST` | `/api/github/device/code` | `api.ts:1381` |
| `POST` | `/api/github/device/token` | `api.ts:1388` |
| `GET` | `/api/github/file` | `api.ts:4157` |
| `POST` | `/api/github/import` | `api.ts:4170` |
| `GET` | `/api/github/repos` | `api.ts:4135` |
| `GET` | `/api/github/status` | `api.ts:4120` |
| `POST` | `/api/github/sync` | `api.ts:4139` |
| `GET` | `/api/github/tree` | `api.ts:4146` |
| `POST` | `/api/github/webhook` | `api.ts:1350` |

### Health and discovery

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/health` | `api.ts:822` |
| `GET` | `/api/health/live` | `api.ts:851` |
| `GET` | `/api/health/ready` | `api.ts:854` |
| `GET` | `/api/health/subsystems` | `api.ts:2927` |

### Host metrics

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/host` | `api.ts:2945` |

### Metrics

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/metrics` | `api.ts:2944` |

### notification-preferences

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/notification-preferences` | `api.ts:3817` |
| `PATCH` | `/api/notification-preferences` | `api.ts:3821` |

### Notifications

| Method | Path | Source |
| :--- | :--- | :--- |
| `DELETE` | `/api/notifications/:id` | `api.ts:3808` |
| `PATCH` | `/api/notifications/:id` | `api.ts:3850` |
| `PATCH` | `/api/notifications/read-all` | `api.ts:3797` |
| `GET` | `/api/notifications/unread-count` | `api.ts:3793` |

### OAuth / OIDC provider

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/oauth/authorize` | `api.ts:2175` |
| `POST` | `/api/oauth/authorize` | `api.ts:2191` |
| `POST` | `/api/oauth/device/:id2/approve` | `api.ts:2073` |
| `POST` | `/api/oauth/device/:id2/deny` | `api.ts:2100` |
| `POST` | `/api/oauth/device/code` | `api.ts:2024` |
| `POST` | `/api/oauth/device/verify` | `api.ts:2051` |
| `POST` | `/api/oauth/introspect` | `api.ts:2277` |
| `GET` | `/api/oauth/logout` | `api.ts:2346` |
| `POST` | `/api/oauth/logout` | `api.ts:2358` |
| `POST` | `/api/oauth/revoke` | `api.ts:2268` |
| `POST` | `/api/oauth/token` | `api.ts:2113` |

### overview

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/overview` | `api.ts:2891` |

### Proof of reserve

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/por` | `api.ts:2947` |
| `POST` | `/api/por` | `api.ts:2948` |

### Profile

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/profile` | `api.ts:3871` |

### Projects

| Method | Path | Source |
| :--- | :--- | :--- |
| `PATCH` | `/api/projects` | `api.ts:3018` |
| `POST` | `/api/projects` | `api.ts:2997` |
| `DELETE` | `/api/projects/:id` | `api.ts:3030` |

### Protection

| Method | Path | Source |
| :--- | :--- | :--- |
| `DELETE` | `/api/protection` | `api.ts:3748` |
| `POST` | `/api/protection` | `api.ts:2636` |
| `POST` | `/api/protection/unlock` | `api.ts:3737` |

### SAML IdP

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/saml/metadata` | `api.ts:2425` |
| `GET` | `/api/saml/sso` | `api.ts:2434` |
| `POST` | `/api/saml/sso` | `api.ts:2434` |

### SCIM 2.0 provisioning

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/scim/v2/Groups` | `api.ts:2530` |
| `POST` | `/api/scim/v2/Groups` | `api.ts:2534` |
| `DELETE` | `/api/scim/v2/Groups/:id` | `api.ts:2549` |
| `GET` | `/api/scim/v2/Groups/:id` | `api.ts:2539` |
| `PATCH` | `/api/scim/v2/Groups/:id` | `api.ts:2544` |
| `GET` | `/api/scim/v2/ServiceProviderConfig` | `api.ts:2492` |
| `GET` | `/api/scim/v2/Users` | `api.ts:2497` |
| `POST` | `/api/scim/v2/Users` | `api.ts:2500` |
| `DELETE` | `/api/scim/v2/Users/:id` | `api.ts:2519` |
| `GET` | `/api/scim/v2/Users/:id` | `api.ts:2505` |
| `PATCH` | `/api/scim/v2/Users/:id` | `api.ts:2514` |
| `PUT` | `/api/scim/v2/Users/:id` | `api.ts:2510` |

### Search

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/search` | `api.ts:2984` |

### sessions

| Method | Path | Source |
| :--- | :--- | :--- |
| `DELETE` | `/api/sessions/:id` | `api.ts:3574` |

### Settings

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/settings` | `api.ts:3562` |

### shell

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/shell` | `api.ts:4254` |

### Object storage

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/storage` | `api.ts:3434` |

### Realtime sync

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/sync/changes` | `api.ts:2881` |

### Team and RBAC

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/team` | `api.ts:3475` |
| `DELETE` | `/api/team/:id` | `api.ts:3533` |
| `PATCH` | `/api/team/:id` | `api.ts:3499` |

### API tokens

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/tokens` | `api.ts:3589` |
| `DELETE` | `/api/tokens/:id` | `api.ts:3604` |

### Trading

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/trading/executions` | `api.ts:2620` |

### Usage

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/usage` | `api.ts:2946` |

### Vitals

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/vitals` | `api.ts:3881` |

### webhook-deliveries

| Method | Path | Source |
| :--- | :--- | :--- |
| `GET` | `/api/webhook-deliveries` | `api.ts:2971` |

### Webhooks

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/webhooks` | `api.ts:3759` |
| `DELETE` | `/api/webhooks/:id` | `api.ts:3781` |

### Workflows

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/workflows` | `api.ts:4204` |
| `POST` | `/api/workflows/run` | `api.ts:4218` |

## Rust HTTP surfaces

These are separate listeners from the Next.js console. `/metrics` exists independently on the core engine and the DNS authority.

| Method | Path | Source |
| :--- | :--- | :--- |
| `POST` | `/api/v1/deploy/agent` | `core-engine/src/main.rs` |
| `POST` | `/api/v1/deploy/rollback` | `core-engine/src/main.rs` |
| `POST` | `/api/v1/cache/revalidate` | `core-engine/src/main.rs` |
| `GET` | `/api/v1/deployments/:project` | `core-engine/src/main.rs` |
| `GET` | `/metrics` | `core-engine/src/main.rs` |
| `GET` | `/logs/:project` | `core-engine/src/main.rs` |
| `POST` | `/terminal/ticket` | `core-engine/src/main.rs` |
| `POST` | `/webhook/github` | `core-engine/src/main.rs` |
| `GET` | `/healthz` | `core-engine/src/main.rs` |
| `GET` | `/terminal/ws` | `core-engine/src/terminal_gateway/mod.rs` |
| `GET` | `/preview/:port/*path` | `core-engine/src/terminal_gateway/mod.rs` |
| `GET` | `/api/v1/terminal/files` | `core-engine/src/terminal_gateway/mod.rs` |
| `POST` | `/api/v1/terminal/upload` | `core-engine/src/terminal_gateway/mod.rs` |
| `GET` | `/api/v1/terminal/download` | `core-engine/src/terminal_gateway/mod.rs` |
| `DELETE` | `/api/v1/terminal/file` | `core-engine/src/terminal_gateway/mod.rs` |
| `POST` | `/api/v1/preview/session` | `core-engine/src/terminal_gateway/mod.rs` |
| `GET` | `/api/v1/preview/ports` | `core-engine/src/terminal_gateway/mod.rs` |
| `GET` | `/api/v1/dns/zones` | `dns-authority/src/api.rs` |
| `POST` | `/api/v1/dns/zones` | `dns-authority/src/api.rs` |
| `GET` | `/api/v1/dns/zones/:zone` | `dns-authority/src/api.rs` |
| `DELETE` | `/api/v1/dns/zones/:zone` | `dns-authority/src/api.rs` |
| `GET` | `/api/v1/dns/zones/:zone/records` | `dns-authority/src/api.rs` |
| `POST` | `/api/v1/dns/zones/:zone/records` | `dns-authority/src/api.rs` |
| `GET` | `/api/v1/dns/zones/:zone/records/:id` | `dns-authority/src/api.rs` |
| `PUT` | `/api/v1/dns/zones/:zone/records/:id` | `dns-authority/src/api.rs` |
| `DELETE` | `/api/v1/dns/zones/:zone/records/:id` | `dns-authority/src/api.rs` |
| `GET` | `/api/v1/dns/health` | `dns-authority/src/api.rs` |
| `GET` | `/metrics` | `dns-authority/src/api.rs` |
| `POST` | `/fleet/nodes/enroll` | `fleet-mesh/src/api.rs` |
| `POST` | `/fleet/nodes/:id/heartbeat` | `fleet-mesh/src/api.rs` |
| `POST` | `/fleet/nodes/:id/revoke` | `fleet-mesh/src/api.rs` |
| `GET` | `/fleet/nodes` | `fleet-mesh/src/api.rs` |
| `GET` | `/fleet/summary` | `fleet-mesh/src/api.rs` |

## Exclusions and caveats

- WebSocket upgrades are listed as HTTP routes: `GET /api/realtime` and `GET /terminal/ws`.
- Provider callbacks that do not have an inbound route in this repository are excluded, including outbound FurlPay OIDC calls.
- A route pattern does not prove a live deployment; several are conditionally enabled by configuration.
- `:idN` placeholders indicate a nested dispatcher parameter, not a literal path.
