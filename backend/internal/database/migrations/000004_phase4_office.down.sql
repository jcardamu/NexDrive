-- Revert NexDrive Phase 4 Modular Office Suite Migration

DROP INDEX IF EXISTS idx_office_templates_user_created;
DROP TABLE IF EXISTS office_templates;
