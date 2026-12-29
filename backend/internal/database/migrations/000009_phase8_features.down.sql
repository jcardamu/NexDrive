-- Revert NexDrive Phase 8 schema additions

DROP INDEX IF EXISTS idx_notifications_user_created;
DROP TABLE IF EXISTS notifications;

DROP TABLE IF EXISTS folder_rules;

DROP TABLE IF EXISTS vault_configs;

DROP TABLE IF EXISTS webauthn_credentials;

DROP TABLE IF EXISTS app_passwords;

DROP INDEX IF EXISTS idx_node_comments_node_created;
DROP TABLE IF EXISTS node_comments;

DROP TABLE IF EXISTS node_tags;

DROP INDEX IF EXISTS idx_tags_user_lower_name;
DROP TABLE IF EXISTS tags;

ALTER TABLE system_settings
    DROP COLUMN IF EXISTS webhook_chat_id,
    DROP COLUMN IF EXISTS webhook_token_enc,
    DROP COLUMN IF EXISTS webhook_format,
    DROP COLUMN IF EXISTS webhook_url;

ALTER TABLE public_links
    DROP COLUMN IF EXISTS notify_on_access,
    DROP COLUMN IF EXISTS watermark_text,
    DROP COLUMN IF EXISTS max_downloads,
    DROP COLUMN IF EXISTS allow_download;

DROP INDEX IF EXISTS idx_nodes_vault;
DROP INDEX IF EXISTS idx_nodes_search_content_gin;

ALTER TABLE nodes
    DROP COLUMN IF EXISTS is_vault,
    DROP COLUMN IF EXISTS search_content;
