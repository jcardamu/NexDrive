-- NexDrive Phase 3 Security Hardening & Zero-Trust Audit Migration

-- ---------------------------------------------------------------------------
-- 1. User Sessions (Rotation Families, Idle/Absolute TTL, Sudo Mode)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_id UUID NOT NULL,
    refresh_token_hash TEXT UNIQUE NOT NULL,
    ip_address TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    absolute_expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NULL,
    sudo_verified_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_family_id ON user_sessions (family_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_abs_expires ON user_sessions (absolute_expires_at);
CREATE INDEX IF NOT EXISTS idx_user_sessions_active ON user_sessions (user_id, last_active_at DESC) WHERE revoked_at IS NULL;

-- Backfill any non-revoked, unexpired legacy refresh_tokens into user_sessions cleanly.
INSERT INTO user_sessions (
    id, user_id, family_id, refresh_token_hash, ip_address, user_agent,
    created_at, last_active_at, absolute_expires_at, revoked_at
)
SELECT
    rt.id,
    rt.user_id,
    rt.id,
    rt.token_hash,
    COALESCE(rt.ip_address, ''),
    COALESCE(rt.user_agent, ''),
    rt.created_at,
    rt.created_at,
    rt.expires_at,
    rt.revoked_at
FROM refresh_tokens rt
WHERE rt.revoked_at IS NULL AND rt.expires_at > NOW()
ON CONFLICT (refresh_token_hash) DO NOTHING;

ALTER TABLE refresh_tokens
    ADD COLUMN IF NOT EXISTS session_id UUID NULL REFERENCES user_sessions(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS family_id UUID NULL;

UPDATE refresh_tokens rt
SET session_id = us.id,
    family_id = us.family_id
FROM user_sessions us
WHERE us.refresh_token_hash = rt.token_hash AND rt.session_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family_id ON refresh_tokens (family_id);

-- ---------------------------------------------------------------------------
-- 2. Two-Factor Authentication (TOTP & Recovery Codes)
-- ---------------------------------------------------------------------------
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT NULL,
    ADD COLUMN IF NOT EXISTS totp_last_used_step BIGINT NULL,
    ADD COLUMN IF NOT EXISTS totp_pending_secret_enc TEXT NULL;

CREATE TABLE IF NOT EXISTS user_recovery_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_recovery_codes_user_id ON user_recovery_codes (user_id);
CREATE INDEX IF NOT EXISTS idx_user_recovery_codes_unused ON user_recovery_codes (user_id) WHERE used_at IS NULL;

-- ---------------------------------------------------------------------------
-- 3. Immutable Security Audit Logs
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS security_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    severity TEXT NOT NULL CHECK (severity IN ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    event_type TEXT NOT NULL,
    actor_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    target_resource TEXT NOT NULL DEFAULT '',
    ip_address TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_security_audit_logs_timestamp ON security_audit_logs (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_event_type ON security_audit_logs (event_type);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_severity ON security_audit_logs (severity);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_actor_user_id ON security_audit_logs (actor_user_id);

-- ---------------------------------------------------------------------------
-- 4. System Security Policies & Node Antivirus Quarantine Metadata
-- ---------------------------------------------------------------------------
ALTER TABLE system_settings
    ADD COLUMN IF NOT EXISTS require_2fa_for_admins BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS require_2fa_for_all BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS public_link_max_ttl_days INT NULL CHECK (public_link_max_ttl_days IS NULL OR public_link_max_ttl_days >= 1),
    ADD COLUMN IF NOT EXISTS public_link_require_password BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS scan_status TEXT NOT NULL DEFAULT 'clean' CHECK (scan_status IN ('pending', 'clean', 'infected', 'error', 'skipped')),
    ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_nodes_scan_status ON nodes (scan_status) WHERE scan_status != 'clean';
