-- NexDrive Phase 7: 7-day Google Authenticator device trust + native mobile biometric login

-- ---------------------------------------------------------------------------
-- 1. Trusted MFA Devices (SHA-256 hashed, absolute expiry, never extended on login)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS trusted_mfa_devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    device_name TEXT NOT NULL DEFAULT '',
    client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'mobile')),
    ip_address TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_trusted_mfa_devices_user_id
    ON trusted_mfa_devices (user_id);
CREATE INDEX IF NOT EXISTS idx_trusted_mfa_devices_token_hash_active
    ON trusted_mfa_devices (token_hash)
    WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_trusted_mfa_devices_user_active
    ON trusted_mfa_devices (user_id, revoked_at);

-- ---------------------------------------------------------------------------
-- 2. Mobile Biometric Login Credentials (SHA-256 hashed, 90-day sliding expiry)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS biometric_login_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    device_name TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'ios')),
    ip_address TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_biometric_login_credentials_user_id
    ON biometric_login_credentials (user_id);
CREATE INDEX IF NOT EXISTS idx_biometric_login_credentials_token_hash_active
    ON biometric_login_credentials (token_hash)
    WHERE revoked_at IS NULL;
