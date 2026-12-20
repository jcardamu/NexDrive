-- NexDrive Phase 6: Ultra-Secure Auth (OAuth2/PKCE, Mandatory 2FA, QR Login + PIN, Multi-Account Slots, Password Reset, Mobile Devices)

-- ---------------------------------------------------------------------------
-- 1. Allow OAuth-only users without a local password
-- ---------------------------------------------------------------------------
ALTER TABLE users
    ALTER COLUMN password_hash DROP NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Linked OAuth Accounts (Google, GitHub, future OIDC)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS oauth_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('google', 'github', 'oidc')),
    provider_user_id TEXT NOT NULL,
    provider_email TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_oauth_accounts_provider_user UNIQUE (provider, provider_user_id),
    CONSTRAINT uq_oauth_accounts_user_provider UNIQUE (user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user_id
    ON oauth_accounts (user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_provider_email_lower
    ON oauth_accounts (provider, LOWER(provider_email))
    WHERE provider_email <> '';

-- ---------------------------------------------------------------------------
-- 3. 6-Digit Security PIN (Argon2id hashed) for QR Login Approval
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_security_pins (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    pin_hash TEXT NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until TIMESTAMPTZ NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 4. Password Reset Tokens (SHA-256 hashed, single-use, never disables 2FA)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id
    ON password_reset_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_active
    ON password_reset_tokens (expires_at)
    WHERE used_at IS NULL;

-- ---------------------------------------------------------------------------
-- 5. Multi-Account Browser Session Slots (browser_id_hash -> active user_sessions)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS browser_session_slots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    browser_id_hash TEXT NOT NULL,
    session_id UUID NOT NULL REFERENCES user_sessions(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_browser_session_slots_browser_session UNIQUE (browser_id_hash, session_id)
);

CREATE INDEX IF NOT EXISTS idx_browser_session_slots_browser_last_used
    ON browser_session_slots (browser_id_hash, last_used_at DESC);
CREATE INDEX IF NOT EXISTS idx_browser_session_slots_user_id
    ON browser_session_slots (user_id);
CREATE INDEX IF NOT EXISTS idx_browser_session_slots_session_id
    ON browser_session_slots (session_id);

-- ---------------------------------------------------------------------------
-- 6. Mobile Device Registrations (Capacitor Android / iOS)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id UUID NULL REFERENCES user_sessions(id) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
    device_name TEXT NOT NULL DEFAULT '',
    app_version TEXT NOT NULL DEFAULT '',
    push_token TEXT NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_device_tokens_user_id
    ON device_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_device_tokens_session_id
    ON device_tokens (session_id)
    WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_device_tokens_push_token
    ON device_tokens (platform, push_token)
    WHERE push_token IS NOT NULL AND push_token <> '';

-- ---------------------------------------------------------------------------
-- 7. QR Login Challenge Audit Metadata (ephemeral state lives in Redis, 120s TTL)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS qr_login_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    challenge_id_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scanned', 'approved', 'rejected', 'exchanged', 'expired')),
    requester_ip TEXT NOT NULL DEFAULT '',
    requester_ua TEXT NOT NULL DEFAULT '',
    approver_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    approver_session_id UUID NULL REFERENCES user_sessions(id) ON DELETE SET NULL,
    approver_ip TEXT NOT NULL DEFAULT '',
    expires_at TIMESTAMPTZ NOT NULL,
    resolved_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_qr_login_challenges_status_expires
    ON qr_login_challenges (status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_qr_login_challenges_approver_user
    ON qr_login_challenges (approver_user_id, created_at DESC)
    WHERE approver_user_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 8. Extend user_sessions with MFA, client type, auth method, and browser slot
-- ---------------------------------------------------------------------------
ALTER TABLE user_sessions
    ADD COLUMN IF NOT EXISTS mfa_verified BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'web',
    ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT 'password',
    ADD COLUMN IF NOT EXISTS browser_slot_id UUID NULL REFERENCES browser_session_slots(id) ON DELETE SET NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_user_sessions_client_type'
          AND conrelid = 'user_sessions'::regclass
    ) THEN
        ALTER TABLE user_sessions
            ADD CONSTRAINT chk_user_sessions_client_type CHECK (client_type IN ('web', 'mobile'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_sessions_browser_slot_id
    ON user_sessions (browser_slot_id)
    WHERE browser_slot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_client_active
    ON user_sessions (user_id, client_type)
    WHERE revoked_at IS NULL;
