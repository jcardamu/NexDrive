-- NexDrive Phase 8: Tags, Comments, App Passwords (WebDAV), WebAuthn Passkeys,
-- Personal Vault, Folder Automation Rules, Notifications, Full-Text Search,
-- Enhanced Public Links, and Admin Security Webhook Settings

-- ---------------------------------------------------------------------------
-- 1. Extend existing tables
-- ---------------------------------------------------------------------------
ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS search_content TSVECTOR,
    ADD COLUMN IF NOT EXISTS is_vault BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_nodes_search_content_gin
    ON nodes USING GIN (search_content);

CREATE INDEX IF NOT EXISTS idx_nodes_vault
    ON nodes (space_id, is_vault)
    WHERE trashed_at IS NULL;

ALTER TABLE public_links
    ADD COLUMN IF NOT EXISTS allow_download BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS max_downloads INT NULL,
    ADD COLUMN IF NOT EXISTS watermark_text TEXT NULL,
    ADD COLUMN IF NOT EXISTS notify_on_access BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE system_settings
    ADD COLUMN IF NOT EXISTS webhook_url TEXT NULL,
    ADD COLUMN IF NOT EXISTS webhook_format TEXT NULL,
    ADD COLUMN IF NOT EXISTS webhook_token_enc TEXT NULL,
    ADD COLUMN IF NOT EXISTS webhook_chat_id TEXT NULL;

-- ---------------------------------------------------------------------------
-- 2. Tags & Node Tags
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tags (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_user_lower_name
    ON tags (user_id, LOWER(name));

CREATE TABLE IF NOT EXISTS node_tags (
    node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (node_id, tag_id)
);

-- ---------------------------------------------------------------------------
-- 3. Node Comments
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS node_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_node_comments_node_created
    ON node_comments (node_id, created_at);

-- ---------------------------------------------------------------------------
-- 4. App Passwords (WebDAV)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_passwords (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL DEFAULT 'webdav',
    last_used_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 5. WebAuthn Passkey Credentials
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    public_key_cose BYTEA NOT NULL,
    sign_count BIGINT NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    transports TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ NULL
);

-- ---------------------------------------------------------------------------
-- 6. Personal Vault Configuration
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vault_configs (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    pin_hash TEXT NOT NULL,
    auto_lock_minutes INT NOT NULL DEFAULT 10,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 7. Folder Automation Rules
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS folder_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    folder_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    trigger_mime_pattern TEXT NOT NULL,
    action_type TEXT NOT NULL,
    action_config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 8. Notifications
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    resource_id TEXT NULL,
    read_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created
    ON notifications (user_id, created_at DESC);
