-- Rollback for 0003.
DROP INDEX IF EXISTS idx_audit_logs_resource;
DROP INDEX IF EXISTS idx_audit_logs_owner_at;
DROP TABLE IF EXISTS audit_logs;
DROP INDEX IF EXISTS idx_role_permissions_permission;
DROP TABLE IF EXISTS role_permissions;
DROP TABLE IF EXISTS permissions;
DROP TABLE IF EXISTS roles;
DROP INDEX IF EXISTS idx_team_invitations_team;
DROP TABLE IF EXISTS team_invitations;
DROP INDEX IF EXISTS idx_team_members_team_role;
DROP INDEX IF EXISTS idx_team_members_user;
DROP TABLE IF EXISTS team_members;
DROP INDEX IF EXISTS idx_teams_owner;
DROP TABLE IF EXISTS teams;
