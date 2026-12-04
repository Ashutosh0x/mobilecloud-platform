-- Rollback for 0009.
DROP INDEX IF EXISTS idx_deployment_perf_owner;
DROP TABLE IF EXISTS deployment_performance;
DROP INDEX IF EXISTS idx_worker_health_lookup;
DROP TABLE IF EXISTS worker_health_snapshots;
DROP INDEX IF EXISTS idx_service_health_lookup;
DROP TABLE IF EXISTS service_health;
DROP INDEX IF EXISTS idx_error_events_owner;
DROP TABLE IF EXISTS error_events;
DROP INDEX IF EXISTS idx_incident_updates_incident;
DROP TABLE IF EXISTS incident_updates;
DROP INDEX IF EXISTS idx_incidents_status;
DROP INDEX IF EXISTS idx_incidents_owner;
DROP TABLE IF EXISTS incidents;
