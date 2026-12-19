-- NexDrive Phase 4 Modular Office Suite Migration (Custom User Templates)

CREATE TABLE IF NOT EXISTS office_templates (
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

CREATE INDEX IF NOT EXISTS idx_office_templates_user_created
    ON office_templates (user_id, created_at DESC);
