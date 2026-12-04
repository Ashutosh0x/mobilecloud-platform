-- 0009: Observability — incidents, error events, service and worker health,
-- deployment performance. Reuses existing build_workers / health_checks / logs.

CREATE TABLE IF NOT EXISTS incidents (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  project_id  TEXT,
  title       TEXT NOT NULL,
  severity    TEXT NOT NULL DEFAULT 'minor',  -- minor|major|critical
  status      TEXT NOT NULL DEFAULT 'investigating',  -- investigating|identified|monitoring|resolved
  summary     TEXT,
  started_at  INTEGER NOT NULL,
  resolved_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incidents_owner  ON incidents (owner_id, started_at);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents (status, severity);

CREATE TABLE IF NOT EXISTS incident_updates (
  id          TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  status      TEXT NOT NULL,
  message     TEXT NOT NULL,
  actor       TEXT,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incident_updates_incident ON incident_updates (incident_id, at);

-- Grouped error events (stack-hash deduplicated) rather than raw rows.
CREATE TABLE IF NOT EXISTS error_events (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  project_id  TEXT,
  source      TEXT NOT NULL,           -- build|runtime|edge|worker|api
  level       TEXT NOT NULL DEFAULT 'error',
  message     TEXT NOT NULL,
  stack_hash  TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 1,
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  resolved    INTEGER NOT NULL DEFAULT 0,
  UNIQUE (owner_id, stack_hash)
);
CREATE INDEX IF NOT EXISTS idx_error_events_owner ON error_events (owner_id, last_seen);

CREATE TABLE IF NOT EXISTS service_health (
  id          TEXT PRIMARY KEY,
  service     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'unknown',  -- ok|degraded|down|unknown
  latency_ms  INTEGER,
  detail      TEXT,
  checked_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_service_health_lookup ON service_health (service, checked_at);

CREATE TABLE IF NOT EXISTS worker_health_snapshots (
  id            TEXT PRIMARY KEY,
  worker_id     TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'unknown',
  active_builds INTEGER NOT NULL DEFAULT 0,
  cpu_load      REAL,
  mem_used_kb   INTEGER,
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_health_lookup ON worker_health_snapshots (worker_id, at);

CREATE TABLE IF NOT EXISTS deployment_performance (
  id            TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  owner_id      TEXT NOT NULL,
  project_id    TEXT,
  build_ms      INTEGER NOT NULL DEFAULT 0,
  upload_ms     INTEGER NOT NULL DEFAULT 0,
  deploy_ms     INTEGER NOT NULL DEFAULT 0,
  total_ms      INTEGER NOT NULL DEFAULT 0,
  at            INTEGER NOT NULL,
  UNIQUE (deployment_id)
);
CREATE INDEX IF NOT EXISTS idx_deployment_perf_owner ON deployment_performance (owner_id, at);
