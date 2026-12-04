-- Rollback for 0010.
DROP INDEX IF EXISTS idx_cache_entries_expiry;
DROP TABLE IF EXISTS cache_entries;
DROP INDEX IF EXISTS idx_objects_lookup;
DROP INDEX IF EXISTS idx_edge_health_pop;
DROP TABLE IF EXISTS edge_health;
DROP INDEX IF EXISTS idx_edge_routes_host;
DROP TABLE IF EXISTS edge_routes;
-- Drop only the columns this migration added (non-destructive to existing data
-- columns); this keeps the up-migration re-appliable after a rollback.
ALTER TABLE objects DROP COLUMN updated_at;
ALTER TABLE objects DROP COLUMN content_type;
ALTER TABLE objects DROP COLUMN sha256;
