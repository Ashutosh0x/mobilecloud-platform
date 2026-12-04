-- 0002: performance indexes on the existing data plane.
-- These are additive and idempotent; they never change stored data.
-- Grouped by the access patterns the console actually uses (account-scoped
-- lists, deployment history, time-series scans, webhook idempotency).

-- Account-scoped project / deployment / build listings.
CREATE INDEX IF NOT EXISTS idx_projects_owner_created      ON projects (owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_deployments_owner_created   ON deployments (owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_deployments_project_status  ON deployments (project_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_builds_owner_created        ON builds (owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_builds_project_status       ON builds (project_id, status, created_at);

-- Domain resolution is host-first on the hot path.
CREATE INDEX IF NOT EXISTS idx_domains_host                 ON domains (host);
CREATE INDEX IF NOT EXISTS idx_domains_owner_project        ON domains (owner_id, project_id);
CREATE INDEX IF NOT EXISTS idx_domains_status               ON domains (status, updated_at);

-- Time-series request / log / vital scans with retention sweeps.
CREATE INDEX IF NOT EXISTS idx_requests_owner_at            ON requests (owner_id, at);
CREATE INDEX IF NOT EXISTS idx_requests_status_at           ON requests (status, at);
CREATE INDEX IF NOT EXISTS idx_logs_owner_at                ON logs (owner_id, at);
CREATE INDEX IF NOT EXISTS idx_logs_level_at                ON logs (level, at);
CREATE INDEX IF NOT EXISTS idx_vitals_owner_metric_at       ON vitals (owner_id, metric, at);

-- Firewall / auth event investigations.
CREATE INDEX IF NOT EXISTS idx_firewall_events_ip_at        ON firewall_events (ip, at);
CREATE INDEX IF NOT EXISTS idx_auth_events_outcome          ON auth_events (outcome, created_at);

-- Identity lookups.
CREATE INDEX IF NOT EXISTS idx_sessions_user                ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires             ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_access_tokens_owner          ON access_tokens (owner_id);
CREATE INDEX IF NOT EXISTS idx_invites_owner_email          ON invites (owner_id, email);
CREATE INDEX IF NOT EXISTS idx_functions_owner              ON functions (owner_id);
CREATE INDEX IF NOT EXISTS idx_workflows_owner              ON workflows (owner_id);

-- GitHub lookups.
CREATE INDEX IF NOT EXISTS idx_github_connections_owner     ON github_connections (owner_id);
CREATE INDEX IF NOT EXISTS idx_repositories_owner           ON repositories (owner_id);

-- DNS lookups.
CREATE INDEX IF NOT EXISTS idx_dns_zones_owner              ON dns_zones (owner_id);
CREATE INDEX IF NOT EXISTS idx_dns_records_zone             ON dns_records (zone_id);
