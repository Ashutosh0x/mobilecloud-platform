-- Rollback for 0011.
DROP INDEX IF EXISTS idx_usage_daily_lookup;
DROP TABLE IF EXISTS usage_daily;
DROP TABLE IF EXISTS usage_quotas;
DROP TABLE IF EXISTS usage_meters;
