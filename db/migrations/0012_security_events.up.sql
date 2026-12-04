-- 0012: Security event stream and audit indexes.
--
-- One normalized security event table plus additive indexes on the existing
-- `audit_logs` / `auth_events` tables. Stores references and hashes only.

CREATE TABLE IF NOT EXISTS security_events (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT,
  kind        TEXT NOT NULL,   -- login_failed|token_replay|webhook_replay|ssrf_blocked|path_traversal|rate_limited|suspicious_ip
  severity    TEXT NOT NULL DEFAULT 'info',  -- info|low|medium|high|critical
  ip          TEXT,
  host        TEXT,
  actor       TEXT,
  resource    TEXT,
  detail      TEXT,            -- redacted detail only
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_events_owner ON security_events (owner_id, at);
CREATE INDEX IF NOT EXISTS idx_security_events_kind  ON security_events (kind, at);
CREATE INDEX IF NOT EXISTS idx_security_events_ip    ON security_events (ip, at);

CREATE INDEX IF NOT EXISTS idx_audit_logs_owner_at  ON audit_logs (owner_id, at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_resource  ON audit_logs (resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_auth_events_created  ON auth_events (created_at);
