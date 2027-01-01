ALTER TABLE system_settings
    ADD COLUMN IF NOT EXISTS bg_remover_default_profile TEXT NULL
        CHECK (bg_remover_default_profile IS NULL OR bg_remover_default_profile IN ('balanced', 'portrait', 'product', 'anime')),
    ADD COLUMN IF NOT EXISTS bg_remover_idle_timeout_minutes INT NULL
        CHECK (bg_remover_idle_timeout_minutes IS NULL OR (bg_remover_idle_timeout_minutes >= 1 AND bg_remover_idle_timeout_minutes <= 120)),
    ADD COLUMN IF NOT EXISTS bg_remover_browser_fallback BOOLEAN NULL;
