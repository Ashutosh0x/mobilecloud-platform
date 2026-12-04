-- 0004: GitHub App integration (task module C).
-- The existing `repositories` and `github_connections` tables remain the
-- repository/connection catalog; these tables add GitHub App installations,
-- webhook delivery tracking, commit statuses/checks and sync jobs.
-- No private key or installation token is ever stored in plaintext: only
-- envelope-encrypted ciphertext columns are used.

CREATE TABLE IF NOT EXISTS github_installations (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL,
  installation_id     INTEGER NOT NULL UNIQUE,   -- GitHub numeric id
  account_login       TEXT NOT NULL,
  account_id          INTEGER NOT NULL,
  account_type        TEXT NOT NULL DEFAULT 'Organization', -- User|Organization
  repository_selection TEXT NOT NULL DEFAULT 'selected',    -- all|selected
  permissions         TEXT NOT NULL DEFAULT '{}',
  suspended           INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_github_installations_owner ON github_installations (owner_id, created_at);

CREATE TABLE IF NOT EXISTS github_accounts (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  github_login  TEXT NOT NULL,
  github_id     INTEGER NOT NULL UNIQUE,
  avatar_url    TEXT,
  type          TEXT NOT NULL DEFAULT 'User',
  linked_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_github_accounts_owner ON github_accounts (owner_id);

CREATE TABLE IF NOT EXISTS github_repository_permissions (
  id             TEXT PRIMARY KEY,
  repository_id  TEXT NOT NULL,
  permissions    TEXT NOT NULL DEFAULT '{}',
  updated_at     INTEGER NOT NULL,
  UNIQUE (repository_id)
);

-- Which repository deploys which MobileCloud project (and on which branch).
CREATE TABLE IF NOT EXISTS github_repository_connections (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  installation_id INTEGER,
  repository_id   TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  branch          TEXT NOT NULL DEFAULT 'main',
  deploy_on_push  INTEGER NOT NULL DEFAULT 1,
  preview_prs     INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (repository_id, branch)
);
CREATE INDEX IF NOT EXISTS idx_gh_conn_owner_project ON github_repository_connections (owner_id, project_id);

CREATE TABLE IF NOT EXISTS github_repository_branches (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  name          TEXT NOT NULL,
  commit_sha    TEXT NOT NULL,
  protected     INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL,
  UNIQUE (repository_id, name)
);

CREATE TABLE IF NOT EXISTS github_repository_commits (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  sha           TEXT NOT NULL,
  branch        TEXT,
  author        TEXT,
  message       TEXT,
  committed_at  INTEGER NOT NULL,
  UNIQUE (repository_id, sha)
);
CREATE INDEX IF NOT EXISTS idx_gh_commits_repo_time ON github_repository_commits (repository_id, committed_at);

CREATE TABLE IF NOT EXISTS github_pull_requests (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  number        INTEGER NOT NULL,
  title         TEXT,
  head_sha      TEXT,
  base_branch   TEXT,
  state         TEXT NOT NULL DEFAULT 'open',
  author        TEXT,
  updated_at    INTEGER NOT NULL,
  UNIQUE (repository_id, number)
);

CREATE TABLE IF NOT EXISTS github_webhook_subscriptions (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  github_hook_id INTEGER,
  repository_id TEXT,
  events        TEXT NOT NULL DEFAULT '["push","pull_request"]',
  secret_cipher TEXT,                                -- envelope-encrypted
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_hooks_owner ON github_webhook_subscriptions (owner_id);

-- Inbound webhook events. (delivery_id) is UNIQUE so a GitHub redelivery of the
-- same event is idempotent (replay prevention). Signature is verified before
-- the row is accepted; the raw body hash supports later forensics.
CREATE TABLE IF NOT EXISTS github_webhook_events (
  id             TEXT PRIMARY KEY,
  delivery_id    TEXT NOT NULL UNIQUE,
  event_type     TEXT NOT NULL,
  hook_id        INTEGER,
  installation_id INTEGER,
  repository_id  TEXT,
  signature_valid INTEGER NOT NULL DEFAULT 0,
  payload        TEXT NOT NULL,
  body_sha256    TEXT,
  received_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_webhook_events_type ON github_webhook_events (event_type, received_at);
CREATE INDEX IF NOT EXISTS idx_gh_webhook_events_repo ON github_webhook_events (repository_id, received_at);

-- Outbound webhook deliveries to GitHub (statuses/checks), with retry state.
CREATE TABLE IF NOT EXISTS github_webhook_deliveries (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL,
  repository_id  TEXT NOT NULL,
  event_type     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending',
  attempts       INTEGER NOT NULL DEFAULT 0,
  response_status INTEGER,
  last_error     TEXT,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_deliveries_due ON github_webhook_deliveries (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS github_deploy_keys_metadata (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  key_id        INTEGER,
  title         TEXT,
  fingerprint   TEXT,
  read_only     INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  UNIQUE (repository_id, key_id)
);

CREATE TABLE IF NOT EXISTS github_checks (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  name          TEXT NOT NULL,
  head_sha      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'queued',
  conclusion    TEXT,
  details_url   TEXT,
  external_id   TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_checks_repo_sha ON github_checks (repository_id, head_sha);

CREATE TABLE IF NOT EXISTS github_check_runs (
  id            TEXT PRIMARY KEY,
  check_id      TEXT NOT NULL,
  deployment_id TEXT,
  status        TEXT NOT NULL DEFAULT 'queued',
  conclusion    TEXT,
  started_at    INTEGER,
  completed_at  INTEGER,
  output        TEXT,
  FOREIGN KEY (check_id) REFERENCES github_checks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gh_check_runs_check ON github_check_runs (check_id);

CREATE TABLE IF NOT EXISTS github_commit_statuses (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  sha           TEXT NOT NULL,
  state         TEXT NOT NULL,                    -- error|failure|pending|success
  context       TEXT NOT NULL,
  description   TEXT,
  target_url    TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_commit_status_sha ON github_commit_statuses (repository_id, sha, created_at);

CREATE TABLE IF NOT EXISTS github_deployment_statuses (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  environment   TEXT NOT NULL,
  state         TEXT NOT NULL,
  log_url       TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_deploy_status_dep ON github_deployment_statuses (deployment_id);

-- Installation access tokens are short-lived; only envelope-encrypted ciphertext
-- and its expiry are stored, never the plaintext token.
CREATE TABLE IF NOT EXISTS github_app_tokens_metadata (
  id                TEXT PRIMARY KEY,
  installation_id   INTEGER NOT NULL,
  token_ciphertext  TEXT NOT NULL,
  token_iv          TEXT NOT NULL,
  token_tag         TEXT NOT NULL,
  permissions       TEXT NOT NULL DEFAULT '{}',
  expires_at        INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_tokens_install ON github_app_tokens_metadata (installation_id, expires_at);

CREATE TABLE IF NOT EXISTS github_sync_jobs (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  installation_id INTEGER,
  kind          TEXT NOT NULL,                    -- repositories|branches|commits|prs
  status        TEXT NOT NULL DEFAULT 'queued',
  cursor        TEXT,
  processed     INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  started_at    INTEGER,
  finished_at   INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gh_sync_status ON github_sync_jobs (status, created_at);
