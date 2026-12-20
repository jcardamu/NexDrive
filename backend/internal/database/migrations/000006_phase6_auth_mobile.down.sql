-- NexDrive Phase 6: Ultra-Secure Auth & Mobile Migration (Rollback)

DROP INDEX IF EXISTS idx_user_sessions_user_client_active;
DROP INDEX IF EXISTS idx_user_sessions_browser_slot_id;

ALTER TABLE user_sessions
    DROP CONSTRAINT IF EXISTS chk_user_sessions_client_type,
    DROP COLUMN IF EXISTS browser_slot_id,
    DROP COLUMN IF EXISTS auth_method,
    DROP COLUMN IF EXISTS client_type,
    DROP COLUMN IF EXISTS mfa_verified;

DROP INDEX IF EXISTS idx_qr_login_challenges_approver_user;
DROP INDEX IF EXISTS idx_qr_login_challenges_status_expires;
DROP TABLE IF EXISTS qr_login_challenges;

DROP INDEX IF EXISTS idx_device_tokens_push_token;
DROP INDEX IF EXISTS idx_device_tokens_session_id;
DROP INDEX IF EXISTS idx_device_tokens_user_id;
DROP TABLE IF EXISTS device_tokens;

DROP INDEX IF EXISTS idx_browser_session_slots_session_id;
DROP INDEX IF EXISTS idx_browser_session_slots_user_id;
DROP INDEX IF EXISTS idx_browser_session_slots_browser_last_used;
DROP TABLE IF EXISTS browser_session_slots;

DROP INDEX IF EXISTS idx_password_reset_tokens_active;
DROP INDEX IF EXISTS idx_password_reset_tokens_user_id;
DROP TABLE IF EXISTS password_reset_tokens;

DROP TABLE IF EXISTS user_security_pins;

DROP INDEX IF EXISTS idx_oauth_accounts_provider_email_lower;
DROP INDEX IF EXISTS idx_oauth_accounts_user_id;
DROP TABLE IF EXISTS oauth_accounts;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM users WHERE password_hash IS NULL) THEN
        ALTER TABLE users ALTER COLUMN password_hash SET NOT NULL;
    END IF;
END $$;
