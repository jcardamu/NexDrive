-- NexDrive PostgreSQL 16 Canonical Schema
-- Ready to run cleanly via psql or as the initial embedded migration (000001_init.up.sql).

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------------
-- 1. System Settings (Singleton Row)
-- ---------------------------------------------------------------------------
CREATE TABLE system_settings (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    registration_open BOOLEAN NOT NULL DEFAULT FALSE,
    default_quota_bytes BIGINT NOT NULL DEFAULT 10737418240 CHECK (default_quota_bytes >= 0),
    max_upload_chunk_mb INTEGER NOT NULL DEFAULT 10 CHECK (max_upload_chunk_mb BETWEEN 1 AND 100),
    trash_retention_days INTEGER NOT NULL DEFAULT 30 CHECK (trash_retention_days >= 1),
    require_2fa_for_admins BOOLEAN NOT NULL DEFAULT FALSE,
    require_2fa_for_all BOOLEAN NOT NULL DEFAULT FALSE,
    public_link_max_ttl_days INT NULL CHECK (public_link_max_ttl_days IS NULL OR public_link_max_ttl_days >= 1),
    public_link_require_password BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO system_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Users & Refresh Tokens
-- ---------------------------------------------------------------------------
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    storage_quota_bytes BIGINT NULL CHECK (storage_quota_bytes IS NULL OR storage_quota_bytes >= 0),
    storage_used_bytes BIGINT NOT NULL DEFAULT 0 CHECK (storage_used_bytes >= 0),
    totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    totp_secret_enc TEXT NULL,
    totp_last_used_step BIGINT NULL,
    totp_pending_secret_enc TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_users_email_lower ON users (LOWER(email));

CREATE TABLE user_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_id UUID NOT NULL,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    ip_address TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    absolute_expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NULL,
    sudo_verified_at TIMESTAMPTZ NULL
);

CREATE INDEX idx_user_sessions_user_id ON user_sessions (user_id);
CREATE INDEX idx_user_sessions_family_id ON user_sessions (family_id);
CREATE INDEX idx_user_sessions_abs_expires ON user_sessions (absolute_expires_at);
CREATE INDEX idx_user_sessions_active ON user_sessions (user_id, last_active_at DESC) WHERE revoked_at IS NULL;

CREATE TABLE user_recovery_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_recovery_codes_user_id ON user_recovery_codes (user_id);
CREATE INDEX idx_user_recovery_codes_unused ON user_recovery_codes (user_id) WHERE used_at IS NULL;

-- Refresh token rotation chain (linked to user_sessions & family_id for reuse detection).
CREATE TABLE refresh_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id UUID NULL REFERENCES user_sessions(id) ON DELETE CASCADE,
    family_id UUID NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    ip_address TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_refresh_tokens_user_id ON refresh_tokens (user_id);
CREATE INDEX idx_refresh_tokens_expires_at ON refresh_tokens (expires_at);
CREATE INDEX idx_refresh_tokens_family_id ON refresh_tokens (family_id);

-- ---------------------------------------------------------------------------
-- 3. Spaces & Memberships
-- ---------------------------------------------------------------------------
CREATE TABLE spaces (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK (type IN ('personal', 'shared')),
    owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    storage_quota_bytes BIGINT NULL CHECK (storage_quota_bytes IS NULL OR storage_quota_bytes >= 0),
    storage_used_bytes BIGINT NOT NULL DEFAULT 0 CHECK (storage_used_bytes >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_spaces_one_personal_per_owner ON spaces (owner_id) WHERE type = 'personal';
CREATE INDEX idx_spaces_owner_id ON spaces (owner_id);

CREATE TABLE space_members (
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('manager', 'editor', 'viewer')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (space_id, user_id)
);

CREATE INDEX idx_space_members_user_id ON space_members (user_id);

-- ---------------------------------------------------------------------------
-- 4. Nodes (Files & Folders) & Versions
-- ---------------------------------------------------------------------------
CREATE TABLE nodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id UUID NULL REFERENCES nodes(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    is_folder BOOLEAN NOT NULL DEFAULT FALSE,
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    sha256 TEXT NULL,
    current_version_id UUID NULL,
    thumbnail_status TEXT NOT NULL DEFAULT 'none' CHECK (thumbnail_status IN ('none', 'pending', 'ready', 'failed')),
    scan_status TEXT NOT NULL DEFAULT 'clean' CHECK (scan_status IN ('pending', 'clean', 'infected', 'error', 'skipped')),
    quarantined_at TIMESTAMPTZ NULL,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    trashed_at TIMESTAMPTZ NULL,
    trashed_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    original_parent_id UUID NULL,
    original_path TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce case-insensitive name uniqueness among active (non-trashed) siblings within a space.
CREATE UNIQUE INDEX idx_nodes_unique_active_name
    ON nodes (space_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), LOWER(name))
    WHERE trashed_at IS NULL;

-- Fast trigram search on file/folder names.
CREATE INDEX idx_nodes_name_trgm ON nodes USING GIN (name gin_trgm_ops);

CREATE INDEX idx_nodes_space_parent_active ON nodes (space_id, parent_id) WHERE trashed_at IS NULL;
CREATE INDEX idx_nodes_space_trashed ON nodes (space_id, trashed_at) WHERE trashed_at IS NOT NULL;
CREATE INDEX idx_nodes_recent ON nodes (space_id, updated_at DESC) WHERE trashed_at IS NULL AND is_folder = FALSE;
CREATE INDEX idx_nodes_created_by ON nodes (created_by);
CREATE INDEX idx_nodes_scan_status ON nodes (scan_status) WHERE scan_status != 'clean';

CREATE TABLE node_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    version_number INTEGER NOT NULL CHECK (version_number >= 1),
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    sha256 TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (node_id, version_number)
);

CREATE INDEX idx_node_versions_node_id ON node_versions (node_id, version_number DESC);

ALTER TABLE nodes
    ADD CONSTRAINT fk_nodes_current_version
    FOREIGN KEY (current_version_id) REFERENCES node_versions(id)
    ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

-- ---------------------------------------------------------------------------
-- 5. Stars & Sharing (Internal + Public Links)
-- ---------------------------------------------------------------------------
CREATE TABLE user_stars (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, node_id)
);

CREATE INDEX idx_user_stars_node_id ON user_stars (node_id);

CREATE TABLE node_shares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    shared_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    shared_with_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission TEXT NOT NULL CHECK (permission IN ('viewer', 'editor')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (node_id, shared_with_user_id)
);

CREATE INDEX idx_node_shares_recipient ON node_shares (shared_with_user_id);
CREATE INDEX idx_node_shares_node_id ON node_shares (node_id);

CREATE TABLE public_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    node_id UUID NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission TEXT NOT NULL CHECK (permission IN ('viewer', 'upload')),
    password_hash TEXT NULL,
    expires_at TIMESTAMPTZ NULL,
    download_count BIGINT NOT NULL DEFAULT 0 CHECK (download_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_public_links_node_id ON public_links (node_id);
CREATE INDEX idx_public_links_expires_at ON public_links (expires_at) WHERE expires_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. Resumable Chunked Upload Sessions
-- ---------------------------------------------------------------------------
CREATE TABLE upload_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NULL REFERENCES users(id) ON DELETE CASCADE,
    public_link_id UUID NULL REFERENCES public_links(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id UUID NULL REFERENCES nodes(id) ON DELETE SET NULL,
    relative_path TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    total_size BIGINT NOT NULL CHECK (total_size >= 0),
    chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
    total_chunks INTEGER NOT NULL CHECK (total_chunks >= 1),
    uploaded_chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
    conflict_strategy TEXT NOT NULL DEFAULT 'rename' CHECK (conflict_strategy IN ('rename', 'replace', 'fail')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'aborted', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_upload_sessions_user_status ON upload_sessions (user_id, status);
CREATE INDEX idx_upload_sessions_expires_at ON upload_sessions (expires_at) WHERE status = 'active';

-- ---------------------------------------------------------------------------
-- 7. Background Jobs & Activity Logs
-- ---------------------------------------------------------------------------
CREATE TABLE background_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
    input_node_id UUID NULL REFERENCES nodes(id) ON DELETE SET NULL,
    output_node_id UUID NULL REFERENCES nodes(id) ON DELETE SET NULL,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    error TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_background_jobs_user_created ON background_jobs (user_id, created_at DESC);
CREATE INDEX idx_background_jobs_status ON background_jobs (status) WHERE status IN ('queued', 'running');

-- ---------------------------------------------------------------------------
-- 8. User Signatures (Phase 2 PDF Studio)
-- ---------------------------------------------------------------------------
CREATE TABLE user_signatures (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    data_url TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_signatures_user_id ON user_signatures (user_id, created_at DESC);

CREATE TABLE activity_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID NULL REFERENCES spaces(id) ON DELETE CASCADE,
    node_id UUID NULL REFERENCES nodes(id) ON DELETE SET NULL,
    actor_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_activity_logs_space_created ON activity_logs (space_id, created_at DESC);
CREATE INDEX idx_activity_logs_node_id ON activity_logs (node_id) WHERE node_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 9. Security Audit Logs (Phase 3 Zero-Trust Audit)
-- ---------------------------------------------------------------------------
CREATE TABLE security_audit_logs (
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

CREATE INDEX idx_security_audit_logs_timestamp ON security_audit_logs (timestamp DESC);
CREATE INDEX idx_security_audit_logs_event_type ON security_audit_logs (event_type);
CREATE INDEX idx_security_audit_logs_severity ON security_audit_logs (severity);
CREATE INDEX idx_security_audit_logs_actor_user_id ON security_audit_logs (actor_user_id);

-- ---------------------------------------------------------------------------
-- 10. Custom Office Templates (Phase 4 Modular Office Suite)
-- ---------------------------------------------------------------------------
CREATE TABLE office_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'custom',
    doc_type TEXT NOT NULL CHECK (doc_type IN ('word', 'cell', 'slide')),
    extension TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    storage_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_office_templates_user_created
    ON office_templates (user_id, created_at DESC);
