-- Rollback NexDrive Phase 2 schema additions

ALTER TABLE background_jobs DROP COLUMN IF EXISTS result_json;

DROP INDEX IF EXISTS idx_user_signatures_user_id;
DROP TABLE IF EXISTS user_signatures;
