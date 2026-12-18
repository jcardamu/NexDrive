-- Revert NexDrive Phase 3 Security Hardening & Zero-Trust Audit Migration

DROP INDEX IF EXISTS idx_nodes_scan_status;
ALTER TABLE nodes
    DROP COLUMN IF EXISTS quarantined_at,
    DROP COLUMN IF EXISTS scan_status;

ALTER TABLE system_settings
    DROP COLUMN IF EXISTS public_link_require_password,
    DROP COLUMN IF EXISTS public_link_max_ttl_days,
    DROP COLUMN IF EXISTS require_2fa_for_all,
    DROP COLUMN IF EXISTS require_2fa_for_admins;

DROP INDEX IF EXISTS idx_security_audit_logs_actor_user_id;
DROP INDEX IF EXISTS idx_security_audit_logs_severity;
DROP INDEX IF EXISTS idx_security_audit_logs_event_type;
DROP INDEX IF EXISTS idx_security_audit_logs_timestamp;
DROP TABLE IF EXISTS security_audit_logs;

DROP INDEX IF EXISTS idx_user_recovery_codes_unused;
DROP INDEX IF EXISTS idx_user_recovery_codes_user_id;
DROP TABLE IF EXISTS user_recovery_codes;

ALTER TABLE users
    DROP COLUMN IF EXISTS totp_pending_secret_enc,
    DROP COLUMN IF EXISTS totp_last_used_step,
    DROP COLUMN IF EXISTS totp_secret_enc,
    DROP COLUMN IF EXISTS totp_enabled;

DROP INDEX IF EXISTS idx_refresh_tokens_family_id;
ALTER TABLE refresh_tokens
    DROP COLUMN IF EXISTS family_id,
    DROP COLUMN IF EXISTS session_id;

DROP INDEX IF EXISTS idx_user_sessions_active;
DROP INDEX IF EXISTS idx_user_sessions_abs_expires;
DROP INDEX IF EXISTS idx_user_sessions_family_id;
DROP INDEX IF EXISTS idx_user_sessions_user_id;
DROP TABLE IF EXISTS user_sessions;
