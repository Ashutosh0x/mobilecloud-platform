-- Rollback for 0006.
DROP INDEX IF EXISTS idx_dns_confirmation_owner;
DROP TABLE IF EXISTS dns_confirmation_jobs;
DROP INDEX IF EXISTS idx_dns_previews_owner;
DROP TABLE IF EXISTS dns_previews;
DROP INDEX IF EXISTS idx_domain_verifications_owner;
DROP TABLE IF EXISTS domain_verifications;
DROP INDEX IF EXISTS idx_certificate_events_cert;
DROP TABLE IF EXISTS certificate_events;
DROP INDEX IF EXISTS idx_certificates_expiry;
DROP INDEX IF EXISTS idx_certificates_host;
DROP INDEX IF EXISTS idx_certificates_owner;
DROP TABLE IF EXISTS certificates;
DROP INDEX IF EXISTS idx_dns_records_owner;
DROP INDEX IF EXISTS idx_dns_records_zone;
DROP INDEX IF EXISTS idx_dns_zones_owner;
DROP INDEX IF EXISTS idx_domains_host;
DROP INDEX IF EXISTS idx_domains_project;
DROP INDEX IF EXISTS idx_domains_owner_created;
-- Drop only the columns this migration added, so the up-migration can be
-- re-applied cleanly. No pre-existing column is ever dropped.
ALTER TABLE domains DROP COLUMN redirect_to;
ALTER TABLE domains DROP COLUMN tls_provider;
ALTER TABLE domains DROP COLUMN auto_renew;
ALTER TABLE domains DROP COLUMN force_https;
ALTER TABLE domains DROP COLUMN is_primary;
