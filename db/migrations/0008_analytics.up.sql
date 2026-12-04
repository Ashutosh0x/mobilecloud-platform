-- 0008: Analytics aggregation, realtime counters and retention.
--
-- The raw `requests`, `vitals`, `logs` and `usage_events` tables are high
-- volume. These aggregate tables keep queries O(aggregates) instead of O(raw),
-- and `retention_policies`/`data_retention_runs` bound growth.

-- Rolled-up metrics. `scope` is the grouping dimension; `key` is the grouped
-- value (a path, referrer, route, device class, country or event name).
CREATE TABLE IF NOT EXISTS analytics_aggregates (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL,
  project_id   TEXT,
  scope        TEXT NOT NULL,   -- pageview|referrer|route|device|country|event|status
  bucket       TEXT NOT NULL,   -- hour|day|month
  bucket_start INTEGER NOT NULL,
  key          TEXT NOT NULL,
  value        REAL NOT NULL DEFAULT 0,
  count        INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  UNIQUE (owner_id, project_id, scope, bucket, bucket_start, key)
);
CREATE INDEX IF NOT EXISTS idx_analytics_agg_lookup ON analytics_aggregates (owner_id, scope, bucket, bucket_start);

-- Realtime visitors, bucketed to a fixed window (e.g. 60s) for cheap upserts.
CREATE TABLE IF NOT EXISTS analytics_realtime (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL,
  project_id   TEXT,
  window_start INTEGER NOT NULL,
  visitors     INTEGER NOT NULL DEFAULT 0,
  pageviews    INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  UNIQUE (owner_id, project_id, window_start)
);
CREATE INDEX IF NOT EXISTS idx_analytics_realtime_lookup ON analytics_realtime (owner_id, window_start);

-- Deduplicated visitor identity so "unique visitors" is computed, not guessed.
CREATE TABLE IF NOT EXISTS analytics_visitors (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL,
  project_id   TEXT,
  visitor_hash TEXT NOT NULL,   -- salted hash; never a raw IP or PII
  first_seen   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL,
  sessions     INTEGER NOT NULL DEFAULT 1,
  UNIQUE (owner_id, project_id, visitor_hash)
);
CREATE INDEX IF NOT EXISTS idx_analytics_visitors_seen ON analytics_visitors (owner_id, last_seen);

-- Per-owner backing-store retention and archival windows.
CREATE TABLE IF NOT EXISTS retention_policies (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL,
  dataset           TEXT NOT NULL,             -- requests|vitals|logs|firewall_events|waf_security_events|usage_events
  retention_days    INTEGER NOT NULL DEFAULT 30,
  archive_after_days INTEGER,
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (owner_id, dataset)
);

CREATE TABLE IF NOT EXISTS data_retention_runs (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT,
  dataset       TEXT NOT NULL,
  cutoff_at     INTEGER NOT NULL,
  rows_archived INTEGER NOT NULL DEFAULT 0,
  rows_deleted  INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'running',  -- running|ok|failed
  detail        TEXT,
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_retention_runs_dataset ON data_retention_runs (dataset, started_at);

-- Compacted archives so raw rows can be safely deleted.
CREATE TABLE IF NOT EXISTS analytics_archives (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL,
  dataset      TEXT NOT NULL,
  bucket_start INTEGER NOT NULL,
  bucket_end   INTEGER NOT NULL,
  path         TEXT NOT NULL,
  rows         INTEGER NOT NULL DEFAULT 0,
  bytes        INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analytics_archives_owner ON analytics_archives (owner_id, dataset, bucket_start);
