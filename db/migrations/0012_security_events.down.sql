-- Rollback for 0012.
DROP INDEX IF EXISTS idx_auth_events_created;
DROP INDEX IF EXISTS idx_audit_logs_resource;
DROP INDEX IF EXISTS idx_audit_logs_owner_at;
DROP INDEX IF EXISTS idx_security_events_ip;
DROP INDEX IF EXISTS idx_security_events_kind;
DROP INDEX IF EXISTS idx_security_events_owner;
DROP TABLE IF EXISTS security_events;
