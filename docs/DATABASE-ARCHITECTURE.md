# Database Architecture

## One source of truth

The web console (Next.js) and the Android app are **clients of the same
control plane**: one backend, one SQLite database, one realtime event stream.
The Android app never creates its own competing database — it authenticates
against the same API and subscribes to the same authenticated WebSocket gateway.
See [`WEB-ANDROID-SYNC.md`](./WEB-ANDROID-SYNC.md).

```
        ┌──────────────┐        ┌──────────────┐
        │  Web console │        │ Android app  │
        │  (Next.js)   │        │ (Kotlin)     │
        └──────┬───────┘        └──────┬───────┘
               │  HTTPS (JSON API)     │  HTTPS + WebSocket
               ▼                       ▼
        ┌───────────────────────────────────────────┐
        │        Control plane (apps/web-dashboard)  │
        │  app/api/[...path] → lib/server/api.ts     │
        │  auth · CSRF · rate limit · audit          │
        │  realtime.mjs (authenticated WebSocket)    │
        └───────┬───────────────────────┬───────────┘
                │                       │
                ▼                       ▼
        ┌───────────────┐       ┌──────────────────┐
        │ SQLite (WAL)  │       │ Valkey / Redis   │
        │ 148 tables    │       │ cache tier       │
        │ 12 migrations │       │ (mc:* namespaces)│
        └───────────────┘       └──────────────────┘
```

## Why SQLite

The platform runs fully locally with zero external services. `node:sqlite`
(`DatabaseSync`, Node ≥ 22) provides a synchronous, in-process engine with:

* `journal_mode = WAL` — concurrent readers with a single writer.
* `foreign_keys = ON` — referential integrity enforced per connection.
* `busy_timeout = 4000` — writers wait instead of failing under contention.
* `synchronous = NORMAL` — durable enough for a control plane, fast.

## Connection model

`openDb()` in [`lib/server/db.ts`](../apps/web-dashboard/lib/server/db.ts) is the
single entry point. It:

1. sets pragmas,
2. applies the inline `SCHEMA` + legacy `control_plane_migrations` inside one
   `BEGIN IMMEDIATE`,
3. runs the file-based migrations (`db/migrations`) with checksums,
4. seeds configured OAuth clients + an operator (interactive servers only),
5. caches a singleton for the process.

Tests and scripts pass an explicit file path to get an isolated database.

## Growth control

High-volume tables (`requests`, `vitals`, `logs`, `firewall_events`,
`waf_security_events`, `usage_events`) are bounded three ways:

1. **Aggregation** — dashboards read `analytics_aggregates`,
   `analytics_realtime`, `usage_daily` instead of scanning raw rows.
2. **Retention** — `retention_policies` + `data_retention_runs` sweep old rows.
3. **Archival** — `analytics_archives` keeps compacted buckets before deletion.

## Backup & restore

```bash
node scripts/db/backup.mjs     # VACUUM INTO a verified copy; prunes to 10
node scripts/db/restore.mjs    # verify a backup, keep a pre-restore safety copy
```

See [`DATABASE-BACKUP-RESTORE.md`](./DATABASE-BACKUP-RESTORE.md).

## Development seeds

```bash
node db/seeds/dev-seed.mjs --db .tmp/demo.db   # or: scripts/seed-database.sh
```

Seeds are **synthetic and idempotent**: ids are prefixed `demo-`, emails use
`@example.test`, and no real credentials, domains, keys or secrets are written.
The script refuses to run when `MOBILECLOUD_ENV=production` unless `--force` is
passed. It covers demo accounts, project, GitHub repo metadata, deployments,
build events, domains, DNS, WAF rules, firewall rules, traffic/analytics
aggregates, edge nodes, service health and usage events.

## Failure modes

| Failure | Behaviour / mitigation |
| --- | --- |
| Concurrent writers | `busy_timeout` waits; WAL allows readers to proceed. |
| Interrupted migration | Transactional per-file → last consistent version; re-run resumes. |
| Checksum drift | Aborts with both hashes; never silently diverges. |
| Corrupt page | `PRAGMA integrity_check` gates via `scripts/db/verify.mjs`. |
| Unbounded growth | Retention + aggregation + archival (above). |
| Orphan rows | `foreign_key_check` in verify; cascades on child tables. |

## Operational instructions

* Verify: `node scripts/db/verify.mjs` (must print `0 violation(s)`, `0 drift`).
* Migrate: `node scripts/db/migrate.mjs` (or `scripts/migrate.sh`).
* Roll back: `node scripts/db/migrate.mjs --down <version>`.
* Back up: `node scripts/db/backup.mjs`.
* Do **not** edit `lib/server/db.ts`'s inline `SCHEMA` or any applied migration —
  add a new file under `db/migrations/`.
