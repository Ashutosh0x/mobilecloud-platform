-- Rollback for 0008.
DROP INDEX IF EXISTS idx_analytics_archives_owner;
DROP TABLE IF EXISTS analytics_archives;
DROP INDEX IF EXISTS idx_retention_runs_dataset;
DROP TABLE IF EXISTS data_retention_runs;
DROP TABLE IF EXISTS retention_policies;
DROP INDEX IF EXISTS idx_analytics_visitors_seen;
DROP TABLE IF EXISTS analytics_visitors;
DROP INDEX IF EXISTS idx_analytics_realtime_lookup;
DROP TABLE IF EXISTS analytics_realtime;
DROP INDEX IF EXISTS idx_analytics_agg_lookup;
DROP TABLE IF EXISTS analytics_aggregates;
