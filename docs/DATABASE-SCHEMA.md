# Database Schema

Single SQLite database (WAL, `foreign_keys = ON`), file
`apps/web-dashboard/data/mobilecloud.db` (override with `MOBILECLOUD_DB`).
Shared by the web console and the Android app.

**Measured (fresh install after all migrations):** 148 tables, 132 indexes,
1 trigger, `foreign_key_check` = 0 violations, `integrity_check` = ok.

## Conventions

* Primary keys are `TEXT` (application-generated ids).
* Timestamps are `INTEGER` epoch milliseconds (`at`, `created_at`, `updated_at`).
* Every user-scoped table carries `owner_id TEXT NOT NULL`; all console queries
  filter by `owner_id` first (account isolation).
* Secrets/tokens are stored **hashed or encrypted only** — never plaintext.

## Table inventory by module

### Identity & access
`users`, `sessions`, `refresh_tokens`, `access_tokens`, `credentials`
(passkeys), `webauthn_challenges`, `totp_enrollments`, `recovery_codes`,
`pending_2fa`, `step_up_challenges`, `device_codes`, `connected_devices`,
`pairing_sessions`, `qr_login_challenges`, `email_otps`, `auth_events`,
`auth_throttle`, `identity_consents`, `external_identity_links`,
`oauth_clients`, `oauth_authorization_codes`, `oauth_device_codes`,
`oauth_states`, `saml_service_providers`, `saml_request_replays`,
`scim_tokens`, `scim_groups`, `scim_group_members`, `signing_keys`.

### Tenancy & authorization
`teams`, `team_members`, `team_invitations`, `roles`, `permissions`,
`role_permissions`, `audit_logs`, `invites`.

### Projects & GitHub
`projects`, `repositories`, `github_connections`, `github_installations`,
`github_accounts`, `github_repository_permissions`,
`github_repository_connections`, `github_repository_branches`,
`github_repository_commits`, `github_pull_requests`,
`github_webhook_subscriptions`, `github_webhook_events`,
`github_webhook_deliveries`, `github_deploy_keys_metadata`,
`github_app_tokens_metadata`, `github_checks`, `github_check_runs`,
`github_commit_statuses`, `github_deployment_statuses`, `github_sync_jobs`.

### Deployments & builds
`deployments`, `deployment_events`, `deployment_artifacts`, `deployment_files`,
`deployment_routes`, `deployment_domains`, `deployment_rollbacks`,
`deployment_aliases`, `deployment_promotions`, `deployment_checks`,
`deployment_previews`, `deployment_protection`, `deployment_tokens`,
`deployment_agents`, `deployment_performance`; `builds`, `build_steps`,
`build_events`, `build_logs`, `build_artifacts`, `build_cache_metadata`,
`build_environments`, `build_resource_usage`, `build_cancellations`,
`build_queue`, `build_workers`, `build_worker_heartbeats`,
`build_failure_reports`, `functions`, `workflows`, `workflow_runs`.

### Domains, DNS & TLS
`domains`, `dns_zones`, `dns_records`, `dns_provider_connections`,
`dns_change_events`, `dns_previews`, `dns_confirmation_jobs`,
`domain_verifications`, `certificates`, `certificate_events`.

### WAF & firewall
`waf_policies`, `waf_rules`, `waf_rule_tests`, `waf_security_events`,
`waf_exceptions`; `firewall_rules`, `firewall_events`, `compliance_rules`,
`security_events`.

### Analytics, observability & usage
`requests`, `vitals`, `logs`, `analytics_aggregates`, `analytics_realtime`,
`analytics_visitors`, `analytics_archives`, `retention_policies`,
`data_retention_runs`; `incidents`, `incident_updates`, `error_events`,
`service_health`, `worker_health_snapshots`, `health_checks`;
`usage_events`, `usage_meters`, `usage_quotas`, `usage_daily`.

### Edge, storage & cache
`pops`, `edge_routes`, `edge_health`, `objects`, `drives`, `db_files`,
`cache_rules`, `cache_entries`, `fleet_policies`.

### Eventing
`events` (transactional outbox, monotonic `seq`), `event_cursors`,
`webhooks`, `webhook_deliveries`, `notifications`, `notification_preferences`.

### Ledger/chain (preserved, out-of-scope)
`ledger_entries`, `por_attestations`, `chain_probe_observations`, `secrets`,
`settings`, `control_plane_migrations`, `schema_migrations`.

## Key indexes (representative)

| Purpose | Index |
| --- | --- |
| Account-scoped listings | `idx_projects_owner_created`, `idx_deployments_owner_created`, `idx_builds_owner_created` |
| Deployment history | `idx_deployments_project_status`, `idx_builds_project_status` |
| Time-series scans | `idx_requests_owner_at`, `idx_logs_owner_at`, `idx_vitals_owner_metric_at` |
| Pagination | `idx_build_logs_build_seq`, `idx_deployment_events_dep` |
| Webhook idempotency | `github_webhook_events(delivery_id)` UNIQUE, `idx_notifications_dedupe` |
| Analytics aggregation | `idx_analytics_agg_lookup`, `idx_analytics_realtime_lookup`, `idx_analytics_visitors_seen` |
| Firewall events | `idx_firewall_events_ip_at`, `idx_waf_events_owner`, `idx_waf_events_category`, `idx_security_events_kind` |
| Edge routing | `idx_edge_routes_host`, `idx_domains_host` |

## Relationships (foreign keys)

Foreign keys are declared where a parent is unambiguous and enforcement is safe:
`deployment_files.artifact_id → deployment_artifacts(id) ON DELETE CASCADE`,
`build_events.build_id → builds(id) ON DELETE CASCADE`, `build_steps.build_id →
builds(id)`. Owner-scoped tables are additionally protected **at the
application layer**: every mutation is authorized server-side against
`owner_id`, and cross-account reads return 404 (see `SECURITY-ARCHITECTURE.md`).

## Retention

`retention_policies` defines per-owner, per-dataset windows; `data_retention_runs`
records each sweep; `analytics_archives` holds compacted buckets before raw rows
are deleted. See `ANALYTICS-ARCHITECTURE.md` for defaults and the sweep job.
