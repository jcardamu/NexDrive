ALTER TABLE system_settings
    DROP COLUMN IF EXISTS bg_remover_browser_fallback,
    DROP COLUMN IF EXISTS bg_remover_idle_timeout_minutes,
    DROP COLUMN IF EXISTS bg_remover_default_profile;
