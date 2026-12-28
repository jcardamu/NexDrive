ALTER TABLE system_settings
    DROP COLUMN IF EXISTS oauth_allowed_domains,
    DROP COLUMN IF EXISTS oauth_allowed_emails,
    DROP COLUMN IF EXISTS oauth_link_by_verified_email,
    DROP COLUMN IF EXISTS oauth_auto_register;

DROP TABLE IF EXISTS oauth_provider_settings;
