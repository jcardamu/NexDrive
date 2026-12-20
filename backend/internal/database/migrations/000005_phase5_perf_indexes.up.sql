-- NexDrive Phase 5 Performance Indexes Migration

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Fast default folder listing (root & subfolder) matching ORDER BY is_folder DESC, LOWER(name) ASC
CREATE INDEX IF NOT EXISTS idx_nodes_folder_sort_name
    ON nodes (space_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), is_folder DESC, LOWER(name) ASC)
    WHERE trashed_at IS NULL;

-- Fast folder listing sorted by updated_at DESC
CREATE INDEX IF NOT EXISTS idx_nodes_folder_sort_updated
    ON nodes (space_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), is_folder DESC, updated_at DESC)
    WHERE trashed_at IS NULL;

-- Fast active trash lookup for SubPlan / parent trashed check
CREATE INDEX IF NOT EXISTS idx_nodes_trashed_at_desc
    ON nodes (trashed_at DESC, id)
    WHERE trashed_at IS NOT NULL;

-- Sargable active session counting & expiry sweeps
CREATE INDEX IF NOT EXISTS idx_user_sessions_active_expiry
    ON user_sessions (last_active_at DESC, absolute_expires_at)
    WHERE revoked_at IS NULL;

-- Composite admin audit log filter & search (pg_trgm)
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_sev_type_ts
    ON security_audit_logs (severity, event_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_target_trgm
    ON security_audit_logs USING GIN (target_resource gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_event_trgm
    ON security_audit_logs USING GIN (event_type gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_ip_trgm
    ON security_audit_logs USING GIN (ip_address gin_trgm_ops);
