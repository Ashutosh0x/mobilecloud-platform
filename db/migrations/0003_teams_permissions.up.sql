-- 0003: Teams, roles and permissions (task module B).
-- Adds first-class organisation membership alongside the existing code-level
-- RBAC (lib/server/rbac.ts). The single-account owner_id model is preserved;
-- these tables are additive and scoped by owner_id / team_id.

CREATE TABLE IF NOT EXISTS teams (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  plan        TEXT NOT NULL DEFAULT 'community',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_teams_owner ON teams (owner_id, created_at);

CREATE TABLE IF NOT EXISTS team_members (
  id          TEXT PRIMARY KEY,
  team_id     TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'member',   -- owner|administrator|developer|member|viewer
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL DEFAULT 0,
  UNIQUE (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members (user_id);
CREATE INDEX IF NOT EXISTS idx_team_members_team_role ON team_members (team_id, role);

CREATE TABLE IF NOT EXISTS team_invitations (
  id          TEXT PRIMARY KEY,
  team_id     TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'member',
  token_hash  TEXT NOT NULL UNIQUE,
  invited_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending|accepted|revoked|expired
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  UNIQUE (team_id, email)
);
CREATE INDEX IF NOT EXISTS idx_team_invitations_team ON team_invitations (team_id, status);

CREATE TABLE IF NOT EXISTS roles (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  system      INTEGER NOT NULL DEFAULT 0,       -- 1 for the built-in five roles
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS permissions (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE,             -- e.g. project:write, deployment:promote
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id       TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);
CREATE INDEX IF NOT EXISTS idx_role_permissions_permission ON role_permissions (permission_id);

-- Append-only team/account audit trail (distinct from auth_events, which is
-- authentication-specific).
CREATE TABLE IF NOT EXISTS audit_logs (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  team_id       TEXT,
  actor_id      TEXT,
  action        TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id   TEXT,
  metadata      TEXT,
  ip_address    TEXT,
  user_agent    TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_owner_at ON audit_logs (owner_id, at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs (resource_type, resource_id, at);

-- Seed the built-in roles and permission catalogue (idempotent).
INSERT OR IGNORE INTO roles (id, name, description, system, created_at) VALUES
  ('role_owner',         'owner',         'Full control of the team, billing and members', 1, 0),
  ('role_administrator', 'administrator', 'Manage projects, deployments, security and members', 1, 0),
  ('role_developer',     'developer',     'Create projects and deploy, no member management', 1, 0),
  ('role_member',        'member',        'Read and deploy within assigned projects', 1, 0),
  ('role_viewer',        'viewer',        'Read-only access', 1, 0);
INSERT OR IGNORE INTO permissions (id, key, description) VALUES
  ('perm_project_read',      'project:read',      'View projects'),
  ('perm_project_write',     'project:write',     'Create and edit projects'),
  ('perm_project_delete',    'project:delete',    'Delete projects'),
  ('perm_deployment_read',   'deployment:read',   'View deployments and logs'),
  ('perm_deployment_write',  'deployment:write',  'Create deployments'),
  ('perm_deployment_promote','deployment:promote','Promote and roll back deployments'),
  ('perm_domain_write',      'domain:write',      'Manage domains and DNS'),
  ('perm_security_write',    'security:write',    'Manage WAF and firewall rules'),
  ('perm_member_manage',     'member:manage',     'Invite and remove team members'),
  ('perm_billing_manage',    'billing:manage',    'Manage plan and spend caps');
