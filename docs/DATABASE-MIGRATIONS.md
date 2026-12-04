# Database Migrations

MobileCloud uses a single, ordered, checksum-verified migration history in
[`db/migrations/`](../db/migrations). Both the web console and the Android app
share the same database and therefore the same migration history — there is no
separate mobile schema.

## Contract

| Rule | Detail |
| --- | --- |
| File naming | `NNNN_name.up.sql` with an optional `NNNN_name.down.sql` (`NNNN` = zero-padded integer). |
| Ledger | `schema_migrations (version, name, checksum, applied_at)`. |
| Checksum | SHA-256 of the up-SQL. Running a migration whose file changed after it was applied **fails loudly** (drift). |
| Transactions | Each migration runs inside its own `BEGIN IMMEDIATE`; the whole file applies or nothing does. |
| Baseline adoption | On a database created before the file ledger (rows in `control_plane_migrations`), `0001_baseline` is recorded as applied instead of executed — the inline schema already produced that state. |
| Additivity | Migrations are additive. No migration drops an existing table or column. Down-migrations drop only objects/columns that the same migration created. |
| Never edit history | New schema changes are **new files**. Never edit an applied migration or `lib/server/db.ts`'s inline `SCHEMA`. |

The runner lives in [`apps/web-dashboard/lib/server/migrations.ts`](../apps/web-dashboard/lib/server/migrations.ts)
and is invoked from `openDb()` after the inline schema + legacy ledger, so the
file history is the authoritative forward path for every environment.

## Applied history

| Version | Name | Contents |
| --- | --- | --- |
| 0001 | `baseline` | Generated full-schema snapshot (idempotent `CREATE … IF NOT EXISTS`). No down-file (never rolled back). |
| 0002 | `indexes` | 25 additive performance indexes: account-scoped, deployment history, time-series, firewall/auth events, identity, GitHub, DNS. |
| 0003 | `teams_permissions` | `teams`, `team_members`, `team_invitations`, `roles`, `permissions`, `role_permissions`, `audit_logs`; seeds 5 roles + 10 permissions. |
| 0004 | `github_integration` | 17 GitHub tables incl. `github_webhook_events` (`UNIQUE delivery_id` → replay prevention) and `github_app_tokens_metadata` (encrypted-only). |
| 0005 | `deployment_build_engine` | Deployment engine (artifacts, routes, aliases, promotions, previews, protection, rollbacks, checks) + build engine (logs with `seq`, queue, workers, heartbeats, failure reports). |
| 0006 | `domains_tls` | Domain extensions + `certificates`, `certificate_events`, `domain_verifications`, `dns_previews`, `dns_confirmation_jobs`. |
| 0007 | `waf` | `waf_policies`, `waf_rules`, `waf_rule_tests`, `waf_security_events`, `waf_exceptions`. |
| 0008 | `analytics` | `analytics_aggregates`, `analytics_realtime`, `analytics_visitors`, `retention_policies`, `data_retention_runs`, `analytics_archives`. |
| 0009 | `observability` | `incidents`, `incident_updates`, `error_events`, `service_health`, `worker_health_snapshots`, `deployment_performance`. |
| 0010 | `edge_storage` | `edge_routes`, `edge_health`, `cache_entries`; object integrity columns (`sha256`, `content_type`, `updated_at`). |
| 0011 | `usage_quota` | `usage_meters` (seeded), `usage_quotas`, `usage_daily`. |
| 0012 | `security_events` | `security_events` + audit/auth indexes. |

## Operations

```bash
# Apply all pending migrations to the default database
node scripts/db/migrate.mjs

# Apply up to a version / target a specific file
node scripts/db/migrate.mjs --to 6 --db .tmp/dev.db

# Roll back everything above a version (uses down-files)
node scripts/db/migrate.mjs --down 4

# Show applied / pending / drift
node scripts/db/migrate.mjs --status

# Verify integrity, foreign keys and checksum drift (exits non-zero on failure)
node scripts/db/verify.mjs
```

Shell wrappers: [`scripts/migrate.sh`](../scripts/migrate.sh),
[`scripts/rollback-migration.sh`](../scripts/rollback-migration.sh),
[`scripts/verify-schema.sh`](../scripts/verify-schema.sh).

## Failure modes

* **Checksum drift** — a previously applied file was edited. The run aborts with the two hashes; restore the original file or add a new migration.
* **Partial fixture** — a hand-built test database missing columns the baseline indexes reference. Solved by baseline adoption (see contract above).
* **Interrupted run** — because every migration is transactional, the database is left at the last fully-applied version; simply re-run.
* **Down-file missing** — rollback reports the version in `skippedNoDown` and keeps it applied; the baseline (0001) intentionally has no down-file.

## Verification

After any change, the following must pass:

```bash
node scripts/db/verify.mjs            # integrity + FK + drift
node --experimental-strip-types --test apps/web-dashboard/lib/server/db.test.ts
```

Expected (measured on a fresh install): `integrity_check: ok`,
`foreign_key_check: 0 violation(s)`, `12/12 applied, 0 drift, 0 pending`,
148 tables, 132 indexes, 1 trigger.
