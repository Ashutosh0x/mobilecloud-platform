-- 0011: Usage metering, quotas and daily roll-ups.
--
-- `usage_events` stays the append-only raw feed; `usage_daily` is the cheap
-- aggregate for dashboards and quota checks, so meters never scan raw rows.

CREATE TABLE IF NOT EXISTS usage_meters (
  meter       TEXT PRIMARY KEY,
  unit        TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'general',
  description TEXT
);

CREATE TABLE IF NOT EXISTS usage_quotas (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  project_id  TEXT,
  meter       TEXT NOT NULL,
  limit_qty   INTEGER NOT NULL DEFAULT 0,
  window      TEXT NOT NULL DEFAULT 'month',  -- day|month
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (owner_id, project_id, meter, window)
);

CREATE TABLE IF NOT EXISTS usage_daily (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL,
  project_id TEXT,
  meter      TEXT NOT NULL,
  day        INTEGER NOT NULL,   -- epoch ms at UTC day start
  qty        INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner_id, project_id, meter, day)
);
CREATE INDEX IF NOT EXISTS idx_usage_daily_lookup ON usage_daily (owner_id, meter, day);

INSERT OR IGNORE INTO usage_meters (meter, unit, category, description) VALUES
  ('builds',            'count',      'build',     'Number of builds executed'),
  ('build_minutes',     'minutes',    'build',     'Total build wall-clock minutes'),
  ('deployments',       'count',      'deploy',    'Number of deployments created'),
  ('bandwidth_bytes',   'bytes',      'edge',      'Bytes served by the edge'),
  ('requests',          'count',      'edge',      'Edge request count'),
  ('function_calls',    'count',      'functions', 'Function invocations'),
  ('storage_bytes',     'bytes',      'storage',   'Object storage in use'),
  ('seats',             'count',      'account',   'Billable team seats');
