-- Rollback NexDrive initial schema
DROP TABLE IF EXISTS activity_logs;
DROP TABLE IF EXISTS background_jobs;
DROP TABLE IF EXISTS upload_sessions;
DROP TABLE IF EXISTS public_links;
DROP TABLE IF EXISTS node_shares;
DROP TABLE IF EXISTS user_stars;
ALTER TABLE IF EXISTS nodes DROP CONSTRAINT IF EXISTS fk_nodes_current_version;
DROP TABLE IF EXISTS node_versions;
DROP TABLE IF EXISTS nodes;
DROP TABLE IF EXISTS space_members;
DROP TABLE IF EXISTS spaces;
DROP TABLE IF EXISTS refresh_tokens;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS system_settings;
