CREATE TABLE IF NOT EXISTS oauth_provider_settings (
    provider          TEXT PRIMARY KEY CHECK (provider IN ('google', 'github')),
    enabled           BOOLEAN NOT NULL DEFAULT FALSE,
    client_id         TEXT NOT NULL DEFAULT '',
    client_secret_enc TEXT NULL,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE system_settings
    ADD COLUMN IF NOT EXISTS oauth_auto_register BOOLEAN NULL,
    ADD COLUMN IF NOT EXISTS oauth_link_by_verified_email BOOLEAN NULL,
    ADD COLUMN IF NOT EXISTS oauth_allowed_emails TEXT NULL,
    ADD COLUMN IF NOT EXISTS oauth_allowed_domains TEXT NULL;
