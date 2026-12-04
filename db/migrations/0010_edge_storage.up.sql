-- 0010: Edge routing and object storage metadata.
--
-- `pops` already models points of presence; `objects` already models stored
-- blobs. This migration adds edge routing rules and the integrity metadata the
-- artifact/static-hosting requirements need, without replacing either table.

CREATE TABLE IF NOT EXISTS edge_routes (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  project_id    TEXT,
  deployment_id TEXT,
  host          TEXT NOT NULL,
  path_prefix   TEXT NOT NULL DEFAULT '/',
  pop_id        TEXT,
  cache_policy  TEXT NOT NULL DEFAULT 'static',  -- static|dynamic|isr|no-store
  cache_ttl     INTEGER,
  compression   INTEGER NOT NULL DEFAULT 1,
  image_opt     INTEGER NOT NULL DEFAULT 0,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (owner_id, host, path_prefix)
);
CREATE INDEX IF NOT EXISTS idx_edge_routes_host ON edge_routes (host, path_prefix);

CREATE TABLE IF NOT EXISTS edge_health (
  id         TEXT PRIMARY KEY,
  pop_id     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'unknown',
  latency_ms INTEGER,
  rps        REAL,
  error_rate REAL,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edge_health_pop ON edge_health (pop_id, at);

-- Integrity metadata for stored objects (additive, defaults keep old rows valid).
ALTER TABLE objects ADD COLUMN sha256       TEXT;
ALTER TABLE objects ADD COLUMN content_type TEXT;
ALTER TABLE objects ADD COLUMN updated_at   INTEGER;
CREATE INDEX IF NOT EXISTS idx_objects_lookup ON objects (owner_id, bucket, key);

CREATE TABLE IF NOT EXISTS cache_entries (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  namespace   TEXT NOT NULL,   -- mc:* logical namespace
  cache_key   TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  ttl_seconds INTEGER,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER,
  UNIQUE (owner_id, namespace, cache_key)
);
CREATE INDEX IF NOT EXISTS idx_cache_entries_expiry ON cache_entries (expires_at);
