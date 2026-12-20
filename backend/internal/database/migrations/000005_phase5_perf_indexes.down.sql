-- NexDrive Phase 5 Performance Indexes Migration (Rollback)

DROP INDEX IF EXISTS idx_security_audit_logs_ip_trgm;
DROP INDEX IF EXISTS idx_security_audit_logs_event_trgm;
DROP INDEX IF EXISTS idx_security_audit_logs_target_trgm;
DROP INDEX IF EXISTS idx_security_audit_logs_sev_type_ts;
DROP INDEX IF EXISTS idx_user_sessions_active_expiry;
DROP INDEX IF EXISTS idx_nodes_trashed_at_desc;
DROP INDEX IF EXISTS idx_nodes_folder_sort_updated;
DROP INDEX IF EXISTS idx_nodes_folder_sort_name;
