-- Rollback for 0007.
DROP INDEX IF EXISTS idx_waf_exceptions_lookup;
DROP TABLE IF EXISTS waf_exceptions;
DROP INDEX IF EXISTS idx_waf_events_ip;
DROP INDEX IF EXISTS idx_waf_events_category;
DROP INDEX IF EXISTS idx_waf_events_owner;
DROP TABLE IF EXISTS waf_security_events;
DROP INDEX IF EXISTS idx_waf_rule_tests_rule;
DROP TABLE IF EXISTS waf_rule_tests;
DROP INDEX IF EXISTS idx_waf_rules_category;
DROP INDEX IF EXISTS idx_waf_rules_policy;
DROP TABLE IF EXISTS waf_rules;
DROP INDEX IF EXISTS idx_waf_policies_project;
DROP TABLE IF EXISTS waf_policies;
