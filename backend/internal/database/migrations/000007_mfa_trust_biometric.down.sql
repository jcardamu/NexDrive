-- NexDrive Phase 7: MFA Device Trust & Biometric Login Migration (Rollback)

DROP INDEX IF EXISTS idx_biometric_login_credentials_token_hash_active;
DROP INDEX IF EXISTS idx_biometric_login_credentials_user_id;
DROP TABLE IF EXISTS biometric_login_credentials;

DROP INDEX IF EXISTS idx_trusted_mfa_devices_user_active;
DROP INDEX IF EXISTS idx_trusted_mfa_devices_token_hash_active;
DROP INDEX IF EXISTS idx_trusted_mfa_devices_user_id;
DROP TABLE IF EXISTS trusted_mfa_devices;
