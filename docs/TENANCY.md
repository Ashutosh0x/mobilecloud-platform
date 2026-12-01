# Tenancy boundary

MobileCloud is **single-tenant** in this release. An account is the tenant: every
project, domain, deployment, function, object, log and audit row is scoped by
`owner_id`. Team roles (`owner`, `member`, `viewer`) apply to that one account.

There is no `organization_id` / `tenant_id` on `users`, no membership table, and
no cross-account authorization layer. Do not describe or operate this build as
multi-tenant.

## Guard

`MOBILECLOUD_MULTI_TENANT=1` is rejected by runtime configuration validation.
Setting it prevents startup rather than silently accepting a flag that the
data model cannot enforce. `apps/web-dashboard/lib/server/config.ts` owns the
check; `config.test.ts` covers it.

## Before enabling multi-tenancy

1. Add explicit tenants and memberships, and backfill every existing account.
2. Add `tenant_id` to every tenant-owned table with foreign keys and indexes.
3. Scope every query/mutation and background job by the authenticated tenant.
4. Scope SCIM, OAuth clients, SAML SPs, audit logs, caches and realtime events.
5. Add two-tenant IDOR tests for every route and a reversible migration.
6. Obtain architecture/security approval before exposing the feature.
