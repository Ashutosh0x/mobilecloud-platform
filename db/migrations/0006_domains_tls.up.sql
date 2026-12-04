-- 0006: Domains, DNS and TLS lifecycle.
--
-- Additive over the existing `domains`, `dns_zones`, `dns_records`,
-- `dns_provider_connections` and `dns_change_events` tables. New columns are
-- added with defaults so existing rows keep working; no column is dropped.

-- ---- domains extensions ----------------------------------------------------
ALTER TABLE domains ADD COLUMN is_primary  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE domains ADD COLUMN force_https INTEGER NOT NULL DEFAULT 1;
ALTER TABLE domains ADD COLUMN auto_renew  INTEGER NOT NULL DEFAULT 1;
ALTER TABLE domains ADD COLUMN tls_provider TEXT;
ALTER TABLE domains ADD COLUMN redirect_to  TEXT;
CREATE INDEX IF NOT EXISTS idx_domains_owner_created ON domains (owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_domains_project       ON domains (project_id);
CREATE INDEX IF NOT EXISTS idx_domains_host          ON domains (host);

CREATE INDEX IF NOT EXISTS idx_dns_zones_owner   ON dns_zones (owner_id, name);
CREATE INDEX IF NOT EXISTS idx_dns_records_zone  ON dns_records (zone_id, type);
CREATE INDEX IF NOT EXISTS idx_dns_records_owner ON dns_records (owner_id);

-- ---- TLS certificate lifecycle --------------------------------------------
CREATE TABLE IF NOT EXISTS certificates (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL,
  project_id        TEXT,
  domain_id         TEXT,
  host              TEXT NOT NULL,
  issuer            TEXT,
  serial            TEXT,
  subject_alt_names TEXT,
  key_type          TEXT NOT NULL DEFAULT 'ecdsa-p256',
  challenge_type    TEXT NOT NULL DEFAULT 'http-01',  -- http-01|dns-01|tls-alpn-01
  status            TEXT NOT NULL DEFAULT 'pending',   -- pending|issuing|active|renewing|expired|revoked|failed
  not_before        INTEGER,
  not_after         INTEGER,
  issued_at         INTEGER,
  renewed_at        INTEGER,
  revoked_at        INTEGER,
  auto_renew        INTEGER NOT NULL DEFAULT 1,
  last_error        TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_certificates_owner   ON certificates (owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_certificates_host    ON certificates (host);
CREATE INDEX IF NOT EXISTS idx_certificates_expiry  ON certificates (status, not_after);

CREATE TABLE IF NOT EXISTS certificate_events (
  id             TEXT PRIMARY KEY,
  certificate_id TEXT NOT NULL,
  owner_id       TEXT NOT NULL,
  type           TEXT NOT NULL,   -- requested|validated|issued|renewed|revoked|failed
  detail         TEXT,
  at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_certificate_events_cert ON certificate_events (certificate_id, at);

-- ---- Domain verification (safe token-hash only) ---------------------------
CREATE TABLE IF NOT EXISTS domain_verifications (
  id          TEXT PRIMARY KEY,
  domain_id   TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  host        TEXT NOT NULL,
  method      TEXT NOT NULL DEFAULT 'dns-txt',  -- dns-txt|dns-cname|http-file
  record_name TEXT,
  token_hash  TEXT NOT NULL,                    -- sha256 of the expected token
  status      TEXT NOT NULL DEFAULT 'pending',   -- pending|verified|failed|expired
  attempts    INTEGER NOT NULL DEFAULT 0,
  checked_at  INTEGER,
  expires_at  INTEGER,
  created_at  INTEGER NOT NULL,
  UNIQUE (domain_id, method)
);
CREATE INDEX IF NOT EXISTS idx_domain_verifications_owner ON domain_verifications (owner_id, status);

-- ---- DNS preview / confirmation -------------------------------------------
CREATE TABLE IF NOT EXISTS dns_previews (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  zone_id     TEXT,
  host        TEXT NOT NULL,
  provider    TEXT,
  proposed    TEXT NOT NULL,   -- JSON: proposed records
  diff        TEXT,            -- JSON: change set (add/update/delete)
  status      TEXT NOT NULL DEFAULT 'draft',  -- draft|ready|applied|failed
  created_at  INTEGER NOT NULL,
  applied_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dns_previews_owner ON dns_previews (owner_id, created_at);

CREATE TABLE IF NOT EXISTS dns_confirmation_jobs (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  domain_id   TEXT,
  preview_id  TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending|confirming|confirmed|failed
  detail      TEXT,
  created_at  INTEGER NOT NULL,
  checked_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dns_confirmation_owner ON dns_confirmation_jobs (owner_id, status);
