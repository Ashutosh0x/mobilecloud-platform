-- 0005: Deployment and build engine (task modules E, F).
-- Extends the existing `deployments`, `builds`, `build_steps` and `build_events`
-- tables. Deployment states used across these tables:
--   queued, initializing, cloning, installing, building, uploading,
--   deploying, ready, failed, canceled, rolled_back.

-- ---- Deployment engine -----------------------------------------------------
CREATE TABLE IF NOT EXISTS deployment_events (
  id            TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  owner_id      TEXT NOT NULL,
  state         TEXT NOT NULL,
  message       TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deployment_events_dep ON deployment_events (deployment_id, at);

-- Immutable artifacts: one content-addressed bundle per deployment.
CREATE TABLE IF NOT EXISTS deployment_artifacts (
  id             TEXT PRIMARY KEY,
  deployment_id  TEXT NOT NULL,
  owner_id       TEXT NOT NULL,
  manifest_hash  TEXT NOT NULL,
  total_bytes    INTEGER NOT NULL DEFAULT 0,
  file_count     INTEGER NOT NULL DEFAULT 0,
  storage_path   TEXT NOT NULL,
  integrity_hash TEXT,                     -- sha256 of the artifact manifest
  verified       INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  UNIQUE (deployment_id)
);
CREATE INDEX IF NOT EXISTS idx_deployment_artifacts_manifest ON deployment_artifacts (manifest_hash);

CREATE TABLE IF NOT EXISTS deployment_files (
  id            TEXT PRIMARY KEY,
  artifact_id   TEXT NOT NULL,
  path          TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  content_type  TEXT,
  UNIQUE (artifact_id, path),
  FOREIGN KEY (artifact_id) REFERENCES deployment_artifacts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_deployment_files_artifact ON deployment_files (artifact_id);

CREATE TABLE IF NOT EXISTS deployment_routes (
  id            TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  pattern       TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'static',  -- static|dynamic|function|redirect|rewrite
  target        TEXT,
  status        INTEGER,
  UNIQUE (deployment_id, pattern)
);

CREATE TABLE IF NOT EXISTS deployment_domains (
  id            TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  host          TEXT NOT NULL,
  is_primary    INTEGER NOT NULL DEFAULT 0,
  UNIQUE (deployment_id, host)
);
CREATE INDEX IF NOT EXISTS idx_deployment_domains_host ON deployment_domains (host);

CREATE TABLE IF NOT EXISTS deployment_rollbacks (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  from_deployment TEXT NOT NULL,
  to_deployment   TEXT NOT NULL,
  reason          TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deployment_rollbacks_project ON deployment_rollbacks (project_id, created_at);

-- Aliases point a stable name (production, preview-*) at an immutable deployment.
CREATE TABLE IF NOT EXISTS deployment_aliases (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  alias         TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (project_id, alias)
);

CREATE TABLE IF NOT EXISTS deployment_promotions (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  deployment_id   TEXT NOT NULL,
  from_alias      TEXT,
  actor           TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deployment_promotions_project ON deployment_promotions (project_id, created_at);

CREATE TABLE IF NOT EXISTS deployment_checks (
  id            TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending|running|passed|failed|skipped
  detail        TEXT,
  started_at    INTEGER,
  finished_at   INTEGER,
  UNIQUE (deployment_id, name)
);

CREATE TABLE IF NOT EXISTS deployment_previews (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  pull_request  INTEGER,
  branch        TEXT,
  host          TEXT,
  token_hash    TEXT,
  expires_at    INTEGER,
  created_at    INTEGER NOT NULL,
  UNIQUE (deployment_id)
);
CREATE INDEX IF NOT EXISTS idx_deployment_previews_project ON deployment_previews (project_id, created_at);

CREATE TABLE IF NOT EXISTS deployment_protection (
  id            TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  method        TEXT NOT NULL DEFAULT 'password',  -- password|sso|token
  secret_hash   TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  UNIQUE (deployment_id)
);

CREATE TABLE IF NOT EXISTS deployment_tokens (
  id            TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  scope         TEXT NOT NULL DEFAULT 'preview:read',
  expires_at    INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS deployment_agents (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'local',    -- local|remote
  endpoint      TEXT,
  token_hash    TEXT,
  last_seen_at  INTEGER,
  status        TEXT NOT NULL DEFAULT 'unknown',
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deployment_agents_owner ON deployment_agents (owner_id);

-- ---- Build engine ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS build_logs (
  id        TEXT PRIMARY KEY,
  build_id  TEXT NOT NULL,
  stream    TEXT NOT NULL DEFAULT 'stdout',
  line      TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_build_logs_build_seq ON build_logs (build_id, seq);

CREATE TABLE IF NOT EXISTS build_artifacts (
  id           TEXT PRIMARY KEY,
  build_id     TEXT NOT NULL,
  path         TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (build_id, path)
);

CREATE TABLE IF NOT EXISTS build_cache_metadata (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  key         TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  hits        INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at  INTEGER NOT NULL,
  UNIQUE (project_id, key)
);

CREATE TABLE IF NOT EXISTS build_environments (
  id         TEXT PRIMARY KEY,
  build_id   TEXT NOT NULL,
  key        TEXT NOT NULL,
  -- Values are stored as references, not secret plaintext, for sensitive names.
  value_ref  TEXT,
  sensitive  INTEGER NOT NULL DEFAULT 0,
  UNIQUE (build_id, key)
);

CREATE TABLE IF NOT EXISTS build_resource_usage (
  id           TEXT PRIMARY KEY,
  build_id     TEXT NOT NULL,
  cpu_ms       INTEGER NOT NULL DEFAULT 0,
  max_rss_kb   INTEGER NOT NULL DEFAULT 0,
  disk_kb      INTEGER NOT NULL DEFAULT 0,
  network_kb   INTEGER NOT NULL DEFAULT 0,
  duration_ms  INTEGER NOT NULL DEFAULT 0,
  sampled_at   INTEGER NOT NULL,
  UNIQUE (build_id)
);

CREATE TABLE IF NOT EXISTS build_cancellations (
  id         TEXT PRIMARY KEY,
  build_id   TEXT NOT NULL,
  requested_by TEXT,
  reason     TEXT,
  at         INTEGER NOT NULL,
  UNIQUE (build_id)
);

CREATE TABLE IF NOT EXISTS build_queue (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  deployment_id TEXT,
  priority      INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'queued',
  worker_id     TEXT,
  enqueued_at   INTEGER NOT NULL,
  claimed_at    INTEGER,
  finished_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_build_queue_status ON build_queue (status, priority DESC, enqueued_at);

CREATE TABLE IF NOT EXISTS build_workers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'local',
  capacity      INTEGER NOT NULL DEFAULT 1,
  active_builds INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'offline',
  started_at    INTEGER,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS build_worker_heartbeats (
  id          TEXT PRIMARY KEY,
  worker_id   TEXT NOT NULL,
  active_builds INTEGER NOT NULL DEFAULT 0,
  cpu_load    REAL,
  mem_used_kb INTEGER,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_build_worker_hb ON build_worker_heartbeats (worker_id, at);

CREATE TABLE IF NOT EXISTS build_failure_reports (
  id          TEXT PRIMARY KEY,
  build_id    TEXT NOT NULL,
  step        TEXT,
  exit_code   INTEGER,
  summary     TEXT NOT NULL,
  log_excerpt TEXT,
  created_at  INTEGER NOT NULL,
  UNIQUE (build_id)
);
