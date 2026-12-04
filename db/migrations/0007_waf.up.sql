-- 0007: Web Application Firewall (WAF).
--
-- Policies hold rules; rules are tested against samples; matches emit security
-- events; exceptions suppress false positives. No plaintext secrets are stored.

CREATE TABLE IF NOT EXISTS waf_policies (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL,
  project_id     TEXT,
  name           TEXT NOT NULL,
  mode           TEXT NOT NULL DEFAULT 'monitor',  -- off|monitor|block
  paranoia_level INTEGER NOT NULL DEFAULT 1,        -- 1..4
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (owner_id, name)
);
CREATE INDEX IF NOT EXISTS idx_waf_policies_project ON waf_policies (project_id);

CREATE TABLE IF NOT EXISTS waf_rules (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  policy_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL,   -- sqli|xss|path_traversal|rce|scanner|bot|custom
  severity    TEXT NOT NULL DEFAULT 'medium',  -- low|medium|high|critical
  expression  TEXT NOT NULL,   -- safe matcher DSL or literal target
  target      TEXT NOT NULL DEFAULT 'any',     -- any|path|query|body|header|cookie
  action      TEXT NOT NULL DEFAULT 'log',     -- allow|deny|log|challenge
  priority    INTEGER NOT NULL DEFAULT 100,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (policy_id, name)
);
CREATE INDEX IF NOT EXISTS idx_waf_rules_policy   ON waf_rules (policy_id, priority);
CREATE INDEX IF NOT EXISTS idx_waf_rules_category ON waf_rules (category, enabled);

CREATE TABLE IF NOT EXISTS waf_rule_tests (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL,
  rule_id        TEXT NOT NULL,
  sample         TEXT NOT NULL,
  expected_match INTEGER NOT NULL DEFAULT 0,
  matched        INTEGER,
  detail         TEXT,
  at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waf_rule_tests_rule ON waf_rule_tests (rule_id, at);

-- Security events stored redacted: never the full sensitive query string.
CREATE TABLE IF NOT EXISTS waf_security_events (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL,
  project_id     TEXT,
  policy_id      TEXT,
  rule_id        TEXT,
  category       TEXT NOT NULL,
  severity       TEXT NOT NULL,
  action         TEXT NOT NULL,        -- allow|deny|log|challenge
  enforced       INTEGER NOT NULL DEFAULT 0,
  path           TEXT NOT NULL,
  method         TEXT,
  host           TEXT,
  ip             TEXT,
  ja4            TEXT,
  user_agent     TEXT,
  request_id     TEXT,
  matched_redacted TEXT,               -- redacted excerpt only
  at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waf_events_owner    ON waf_security_events (owner_id, at);
CREATE INDEX IF NOT EXISTS idx_waf_events_category ON waf_security_events (category, at);
CREATE INDEX IF NOT EXISTS idx_waf_events_ip       ON waf_security_events (ip, at);

CREATE TABLE IF NOT EXISTS waf_exceptions (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL,
  policy_id  TEXT,
  rule_id    TEXT,
  kind       TEXT NOT NULL DEFAULT 'path',  -- path|ip|param|host
  value      TEXT NOT NULL,
  reason     TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waf_exceptions_lookup ON waf_exceptions (owner_id, rule_id, kind);
