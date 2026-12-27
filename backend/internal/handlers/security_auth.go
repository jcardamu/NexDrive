package handlers

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

const sudoWindow = 10 * time.Minute

func (h *Handler) passwordPolicy() *security.PasswordPolicy {
	if h.Passwords != nil {
		return h.Passwords
	}
	minLen := 12
	if h.Cfg != nil && h.Cfg.PasswordMinLength > 0 {
		minLen = h.Cfg.PasswordMinLength
	}
	return security.NewPasswordPolicy(minLen)
}

func (h *Handler) totpService() *security.TOTPService {
	if h.TOTP != nil {
		return h.TOTP
	}
	return security.NewTOTPService("NexDrive")
}

func (h *Handler) auditLog(
	ctx context.Context,
	r *http.Request,
	severity security.Severity,
	eventType string,
	actorUserID *uuid.UUID,
	targetResource string,
	metadata map[string]any,
) {
	if h.Audit == nil {
		return
	}
	var ip, ua string
	if r != nil {
		if h.Cfg != nil {
			ip = auth.ClientIP(r, h.Cfg.TrustedProxies)
		} else {
			ip = r.RemoteAddr
		}
		ua = r.UserAgent()
		if len(ua) > 512 {
			ua = ua[:512]
		}
	}
	_ = h.Audit.Log(ctx, security.AuditEvent{
		Timestamp:      time.Now().UTC(),
		Severity:       severity,
		EventType:      eventType,
		ActorUserID:    actorUserID,
		TargetResource: targetResource,
		IPAddress:      ip,
		UserAgent:      ua,
		Metadata:       metadata,
	})
}

func (h *Handler) requireSudoMode(ctx context.Context, sessionID uuid.UUID) (bool, error) {
	if sessionID == uuid.Nil {
		return false, nil
	}
	var sudoAt *time.Time
	err := h.Pool.QueryRow(ctx, `
		SELECT sudo_verified_at FROM user_sessions
		WHERE id = $1 AND revoked_at IS NULL
	`, sessionID).Scan(&sudoAt)
	if err != nil || sudoAt == nil {
		return false, err
	}
	return time.Since(*sudoAt) <= sudoWindow, nil
}

// GetAuthCSRF issues or refreshes a double-submit CSRF cookie and returns its token.
func (h *Handler) GetAuthCSRF(w http.ResponseWriter, r *http.Request) {
	cookieName := auth.CSRFCookieNameFor(h.Cfg.CookieSecure)
	if c, err := r.Cookie(cookieName); err == nil && strings.TrimSpace(c.Value) != "" {
		models.WriteJSON(w, http.StatusOK, models.CSRFTokenResponse{CSRFToken: strings.TrimSpace(c.Value)})
		return
	}
	fallbackName := auth.CSRFCookieName
	if !h.Cfg.CookieSecure {
		fallbackName = auth.HostCSRFCookieName
	}
	if c, err := r.Cookie(fallbackName); err == nil && strings.TrimSpace(c.Value) != "" {
		tok := strings.TrimSpace(c.Value)
		auth.SetCSRFCookie(w, tok, h.Cfg.CookieSecure)
		models.WriteJSON(w, http.StatusOK, models.CSRFTokenResponse{CSRFToken: tok})
		return
	}

	token, err := security.GenerateCSRFToken()
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate CSRF token")
		return
	}
	auth.SetCSRFCookie(w, token, h.Cfg.CookieSecure)
	models.WriteJSON(w, http.StatusOK, models.CSRFTokenResponse{CSRFToken: token})
}

// PostAuth2FAVerify completes login using a 2FA challenge_token + TOTP code or single-use recovery code.
func (h *Handler) PostAuth2FAVerify(w http.ResponseWriter, r *http.Request) {
	var req models.TwoFactorVerifyRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if strings.TrimSpace(req.ChallengeToken) == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "challenge_token is required")
		return
	}
	code := strings.TrimSpace(req.Code)
	recoveryCode := strings.TrimSpace(req.RecoveryCode)
	if code == "" && recoveryCode == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Either code or recovery_code is required")
		return
	}

	chalClaims, uid, err := h.JWT.ParseChallengeTokenClaims(strings.TrimSpace(req.ChallengeToken))
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid or expired 2FA challenge token")
		return
	}

	clientType := h.normalizeClientType(req.ClientType)
	if req.ClientType == "" && chalClaims.ClientType != "" {
		clientType = h.normalizeClientType(chalClaims.ClientType)
	}
	authMethod := chalClaims.AuthMethod
	if authMethod == "" {
		authMethod = "password"
	}

	var user models.User
	var secretEnc *string
	var lastUsedStep *int64
	err = h.Pool.QueryRow(r.Context(), `
		SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes,
		       totp_enabled, totp_secret_enc, totp_last_used_step,
		       (password_hash IS NOT NULL AND password_hash <> ''),
		       EXISTS(SELECT 1 FROM user_security_pins p WHERE p.user_id = users.id),
		       created_at, updated_at
		FROM users WHERE id = $1
	`, uid).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled,
		&secretEnc, &lastUsedStep, &user.HasPassword, &user.HasSecurityPIN,
		&user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil || !user.IsActive || !user.TOTPEnabled || secretEnc == nil {
		models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "2FA verification is not available for this account")
		return
	}

	clientIP := auth.ClientIP(r, h.Cfg.TrustedProxies)
	if h.Lockout != nil {
		if st, err := h.Lockout.CheckLogin(r.Context(), user.Email, clientIP); err == nil && st.Locked {
			writeLockoutResponse(w, st)
			return
		}
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	methodUsed := "totp"
	verified := false

	if code != "" {
		if h.Crypto == nil {
			models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Encryption service not configured")
			return
		}
		plainSecret, err := h.Crypto.DecryptAESGCM(*secretEnc)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to decrypt 2FA secret")
			return
		}
		var prevStep int64
		if lastUsedStep != nil {
			prevStep = *lastUsedStep
		}
		valid, matchedStep, err := h.totpService().VerifyCode(string(plainSecret), code, prevStep)
		if err == nil && valid {
			tag, uErr := tx.Exec(r.Context(), `
				UPDATE users
				SET totp_last_used_step = $2
				WHERE id = $1 AND (totp_last_used_step IS NULL OR totp_last_used_step < $2)
			`, user.ID, matchedStep)
			if uErr == nil && tag.RowsAffected() == 1 {
				verified = true
			}
		}
	} else {
		methodUsed = "recovery_code"
		codeHash := h.totpService().HashRecoveryCode(recoveryCode)
		var rcID uuid.UUID
		err := tx.QueryRow(r.Context(), `
			UPDATE user_recovery_codes
			SET used_at = NOW()
			WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL
			RETURNING id
		`, user.ID, codeHash).Scan(&rcID)
		if err == nil {
			verified = true
		}
	}

	if !verified {
		_ = tx.Rollback(r.Context())
		if h.Lockout != nil {
			st, lErr := h.Lockout.RecordLoginFailure(r.Context(), user.Email, clientIP)
			h.auditLog(r.Context(), r, security.SeverityMedium, security.EventLoginFailed, &user.ID, "user:"+user.Email, map[string]any{
				"email":           user.Email,
				"reason":          "invalid_2fa",
				"method":          methodUsed,
				"failed_attempts": st.FailedAttempts,
			})
			if lErr == nil && st.Locked {
				h.auditLog(r.Context(), r, security.SeverityHigh, security.EventAccountLocked, &user.ID, "user:"+user.Email, map[string]any{
					"email":               user.Email,
					"ip":                  clientIP,
					"reason":              st.Reason,
					"escalation_count":    st.EscalationCount,
					"retry_after_seconds": st.RetryAfterSeconds,
				})
				writeLockoutResponse(w, st)
				return
			}
		}
		models.WriteError(w, http.StatusUnauthorized, "INVALID_2FA_CODE", "Invalid authentication code")
		return
	}

	if h.Lockout != nil {
		_ = h.Lockout.ResetLogin(r.Context(), user.Email, clientIP)
	}

	var trustRaw string
	var trustExp *time.Time
	if shouldTrustDevice(req.TrustDevice, h.mfaTrustDays()) {
		var tErr error
		trustRaw, trustExp, tErr = h.issueMFATrustDeviceTx(r.Context(), tx, w, r, user.ID, clientType, req.DeviceName)
		if tErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save trusted device")
			return
		}
	}

	authResp, err := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{}, issueTokenOptions{
		ClientType:        clientType,
		AuthMethod:        authMethod,
		MFAVerified:       true,
		MFATrustToken:     trustRaw,
		MFATrustExpiresAt: trustExp,
	})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit 2FA login")
		return
	}

	if trustExp != nil {
		h.auditLog(r.Context(), r, security.SeverityLow, security.EventMFATrustedDeviceCreated, &user.ID, "user:"+user.ID.String(), map[string]any{
			"client_type": clientType,
			"device_name": truncateString(strings.TrimSpace(req.DeviceName), maxDeviceNameLen),
			"expires_at":  trustExp.UTC().Format(time.RFC3339),
		})
	}
	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventLoginSuccess, &user.ID, "user:"+user.ID.String(), map[string]any{
		"2fa":         true,
		"method":      methodUsed,
		"auth_method": authMethod,
		"client_type": clientType,
		"trusted":     trustExp != nil,
	})
	models.WriteJSON(w, http.StatusOK, authResp)
}

// PostAuth2FASetup generates a pending TOTP secret and otpauth provisioning URL.
func (h *Handler) PostAuth2FASetup(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if h.Crypto == nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Encryption service not configured")
		return
	}

	var totpEnabled bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT totp_enabled FROM users WHERE id = $1`, u.ID).Scan(&totpEnabled); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}
	if totpEnabled {
		models.WriteError(w, http.StatusConflict, "2FA_ALREADY_ENABLED", "Two-factor authentication is already enabled")
		return
	}

	secret, err := h.totpService().GenerateSecret()
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate TOTP secret")
		return
	}
	enc, err := h.Crypto.EncryptAESGCM([]byte(secret))
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to encrypt TOTP secret")
		return
	}

	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE users SET totp_pending_secret_enc = $2, updated_at = NOW() WHERE id = $1
	`, u.ID, enc); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to persist pending 2FA secret")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.TwoFactorSetupResponse{
		Secret:     secret,
		OtpauthURL: h.totpService().ProvisionURI(u.Email, secret),
	})
}

// PostAuth2FAConfirm validates a 6-digit TOTP code against the pending secret, enables 2FA, and returns 10 recovery codes.
func (h *Handler) PostAuth2FAConfirm(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if h.Crypto == nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Encryption service not configured")
		return
	}

	var req models.TwoFactorConfirmRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	code := strings.TrimSpace(req.Code)
	if len(code) != 6 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "code must be a 6-digit TOTP code")
		return
	}

	var totpEnabled bool
	var pendingEnc *string
	err := h.Pool.QueryRow(r.Context(), `
		SELECT totp_enabled, totp_pending_secret_enc FROM users WHERE id = $1
	`, u.ID).Scan(&totpEnabled, &pendingEnc)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}
	if totpEnabled {
		models.WriteError(w, http.StatusConflict, "2FA_ALREADY_ENABLED", "Two-factor authentication is already enabled")
		return
	}
	if pendingEnc == nil || *pendingEnc == "" {
		models.WriteError(w, http.StatusBadRequest, "2FA_SETUP_NOT_STARTED", "No pending 2FA setup found; call /auth/2fa/setup first")
		return
	}

	plainSecret, err := h.Crypto.DecryptAESGCM(*pendingEnc)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to decrypt pending TOTP secret")
		return
	}
	valid, matchedStep, err := h.totpService().VerifyCode(string(plainSecret), code, 0)
	if err != nil || !valid {
		models.WriteError(w, http.StatusBadRequest, "INVALID_2FA_CODE", "Invalid verification code")
		return
	}

	plainCodes, hashes, err := h.totpService().GenerateRecoveryCodes(10)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate recovery codes")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	if _, err := tx.Exec(r.Context(), `
		UPDATE users
		SET totp_enabled = TRUE,
		    totp_secret_enc = $2,
		    totp_pending_secret_enc = NULL,
		    totp_last_used_step = $3,
		    updated_at = NOW()
		WHERE id = $1
	`, u.ID, *pendingEnc, matchedStep); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to enable 2FA")
		return
	}

	if _, err := tx.Exec(r.Context(), `DELETE FROM user_recovery_codes WHERE user_id = $1`, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to clear old recovery codes")
		return
	}
	for _, hStr := range hashes {
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)
		`, u.ID, hStr); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to store recovery codes")
			return
		}
	}

	trustClientType := h.normalizeClientType(req.ClientType)
	if req.ClientType == "" && u.ClientType != "" {
		trustClientType = h.normalizeClientType(u.ClientType)
	}
	var trustRaw string
	var trustExp *time.Time
	if shouldTrustDevice(req.TrustDevice, h.mfaTrustDays()) {
		var tErr error
		trustRaw, trustExp, tErr = h.issueMFATrustDeviceTx(r.Context(), tx, w, r, u.ID, trustClientType, req.DeviceName)
		if tErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save trusted device")
			return
		}
	}

	var promotedAuth *models.AuthResponse
	if u.Scope == auth.TokenTypSetupOnly {
		var user models.User
		if qErr := tx.QueryRow(r.Context(), `
			SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled,
			       (password_hash IS NOT NULL AND password_hash <> ''),
			       EXISTS(SELECT 1 FROM user_security_pins p WHERE p.user_id = users.id),
			       created_at, updated_at
			FROM users WHERE id = $1
		`, u.ID).Scan(
			&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
			&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled,
			&user.HasPassword, &user.HasSecurityPIN, &user.CreatedAt, &user.UpdatedAt,
		); qErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load user for session promotion")
			return
		}
		authMethod := u.AuthMethod
		if authMethod == "" {
			authMethod = "password"
		}
		issued, iErr := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{}, issueTokenOptions{
			ClientType:        trustClientType,
			AuthMethod:        authMethod,
			MFAVerified:       true,
			MFATrustToken:     trustRaw,
			MFATrustExpiresAt: trustExp,
		})
		if iErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue MFA-verified session")
			return
		}
		promotedAuth = &issued
	} else if u.SessionID != uuid.Nil {
		_, _ = tx.Exec(r.Context(), `
			UPDATE user_sessions SET mfa_verified = TRUE WHERE id = $1 AND revoked_at IS NULL
		`, u.SessionID)
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit 2FA confirmation")
		return
	}

	if trustExp != nil {
		h.auditLog(r.Context(), r, security.SeverityLow, security.EventMFATrustedDeviceCreated, &u.ID, "user:"+u.ID.String(), map[string]any{
			"client_type": trustClientType,
			"device_name": truncateString(strings.TrimSpace(req.DeviceName), maxDeviceNameLen),
			"expires_at":  trustExp.UTC().Format(time.RFC3339),
		})
	}
	h.auditLog(r.Context(), r, security.SeverityMedium, security.Event2FAEnabled, &u.ID, "user:"+u.ID.String(), map[string]any{
		"promoted_from_setup": promotedAuth != nil,
		"trusted":             trustExp != nil,
	})
	models.WriteJSON(w, http.StatusOK, models.TwoFactorConfirmResponse{
		Enabled:       true,
		RecoveryCodes: plainCodes,
		Auth:          promotedAuth,
	})
}

// PostAuth2FARotateStart generates a new pending TOTP secret for rotating an active authenticator (requires Sudo Mode).
func (h *Handler) PostAuth2FARotateStart(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if h.Crypto == nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Encryption service not configured")
		return
	}

	sudoOK, err := h.requireSudoMode(r.Context(), u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var totpEnabled bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT totp_enabled FROM users WHERE id = $1`, u.ID).Scan(&totpEnabled); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}
	if !totpEnabled {
		models.WriteError(w, http.StatusBadRequest, "2FA_NOT_ENABLED", "Two-factor authentication must be enabled before rotating")
		return
	}

	secret, err := h.totpService().GenerateSecret()
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate TOTP secret")
		return
	}
	enc, err := h.Crypto.EncryptAESGCM([]byte(secret))
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to encrypt TOTP secret")
		return
	}

	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE users SET totp_pending_secret_enc = $2, updated_at = NOW() WHERE id = $1
	`, u.ID, enc); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to persist pending 2FA secret")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.TwoFactorRotateStartResponse{
		Secret:     secret,
		OtpauthURL: h.totpService().ProvisionURI(u.Email, secret),
	})
}

// PostAuth2FARotateConfirm atomically rotates the user's TOTP secret after verifying both current and new codes.
func (h *Handler) PostAuth2FARotateConfirm(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if h.Crypto == nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Encryption service not configured")
		return
	}

	sudoOK, err := h.requireSudoMode(r.Context(), u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var req models.TwoFactorRotateConfirmRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	currentCode := strings.TrimSpace(req.CurrentCode)
	newCode := strings.TrimSpace(req.NewCode)
	if len(currentCode) != 6 || len(newCode) != 6 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Both current_code and new_code must be 6-digit TOTP codes")
		return
	}

	var totpEnabled bool
	var activeEnc, pendingEnc *string
	var lastUsedStep *int64
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT totp_enabled, totp_secret_enc, totp_pending_secret_enc, totp_last_used_step
		FROM users WHERE id = $1
	`, u.ID).Scan(&totpEnabled, &activeEnc, &pendingEnc, &lastUsedStep); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}
	if !totpEnabled || activeEnc == nil {
		models.WriteError(w, http.StatusBadRequest, "2FA_NOT_ENABLED", "Two-factor authentication is not enabled")
		return
	}
	if pendingEnc == nil || *pendingEnc == "" {
		models.WriteError(w, http.StatusBadRequest, "2FA_ROTATE_NOT_STARTED", "No pending TOTP rotation; call /auth/2fa/rotate/start first")
		return
	}

	activePlain, err := h.Crypto.DecryptAESGCM(*activeEnc)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to decrypt active TOTP secret")
		return
	}
	var prevStep int64
	if lastUsedStep != nil {
		prevStep = *lastUsedStep
	}
	curValid, curStep, err := h.totpService().VerifyCode(string(activePlain), currentCode, prevStep)
	if err != nil || !curValid {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_2FA_CODE", "Current TOTP code is invalid or already used")
		return
	}

	pendingPlain, err := h.Crypto.DecryptAESGCM(*pendingEnc)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to decrypt pending TOTP secret")
		return
	}
	newValid, newStep, err := h.totpService().VerifyCode(string(pendingPlain), newCode, 0)
	if err != nil || !newValid {
		models.WriteError(w, http.StatusBadRequest, "INVALID_2FA_CODE", "New TOTP code is invalid")
		return
	}

	plainCodes, hashes, err := h.totpService().GenerateRecoveryCodes(10)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate recovery codes")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	maxStep := newStep
	if curStep > maxStep {
		maxStep = curStep
	}
	tag, err := tx.Exec(r.Context(), `
		UPDATE users
		SET totp_secret_enc = $2,
		    totp_pending_secret_enc = NULL,
		    totp_last_used_step = $3,
		    updated_at = NOW()
		WHERE id = $1
		  AND (totp_last_used_step IS NULL OR totp_last_used_step < $4)
	`, u.ID, *pendingEnc, maxStep, curStep)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to rotate TOTP secret")
		return
	}
	if tag.RowsAffected() != 1 {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_2FA_CODE", "Current TOTP code was already used")
		return
	}

	if _, err := tx.Exec(r.Context(), `DELETE FROM user_recovery_codes WHERE user_id = $1`, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to clear old recovery codes")
		return
	}
	for _, hStr := range hashes {
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)
		`, u.ID, hStr); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to store recovery codes")
			return
		}
	}
	if err := h.revokeAllMFATrustedDevicesTx(r.Context(), tx, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke trusted MFA devices")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit 2FA rotation")
		return
	}

	auth.ClearMFATrustCookie(w, h.cookieSecure())
	h.auditLog(r.Context(), r, security.SeverityMedium, security.Event2FARotated, &u.ID, "user:"+u.ID.String(), nil)
	models.WriteJSON(w, http.StatusOK, models.TwoFactorRotateConfirmResponse{
		Rotated:       true,
		RecoveryCodes: plainCodes,
	})
}

// PostAuth2FADisable disables 2FA for the authenticated user (requires Sudo Mode).
// Returns 403 MFA_MANDATORY when mandatory 2FA applies to the user.
func (h *Handler) PostAuth2FADisable(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	if h.is2FAMandatoryForRole(r.Context(), h.Pool, u.Role) {
		models.WriteError(w, http.StatusForbidden, "MFA_MANDATORY", "Two-factor authentication is mandatory and cannot be disabled")
		return
	}

	sudoOK, err := h.requireSudoMode(r.Context(), u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var req models.TwoFactorDisableRequest
	if r.ContentLength > 0 {
		if err := models.DecodeJSON(w, r, &req); err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
			return
		}
	}

	if req.Password != "" {
		var passHash *string
		if err := h.Pool.QueryRow(r.Context(), `SELECT password_hash FROM users WHERE id = $1`, u.ID).Scan(&passHash); err != nil {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
			return
		}
		if passHash == nil || *passHash == "" {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "No local password is set for this account")
			return
		}
		ok, vErr := auth.VerifyPassword(req.Password, *passHash)
		if vErr != nil || !ok {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "Incorrect password")
			return
		}
	} else if strings.TrimSpace(req.Code) != "" && h.Crypto != nil {
		var secretEnc *string
		var lastStep *int64
		if err := h.Pool.QueryRow(r.Context(), `SELECT totp_secret_enc, totp_last_used_step FROM users WHERE id = $1`, u.ID).Scan(&secretEnc, &lastStep); err == nil && secretEnc != nil {
			plain, dErr := h.Crypto.DecryptAESGCM(*secretEnc)
			if dErr != nil {
				models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to decrypt 2FA secret")
				return
			}
			var prev int64
			if lastStep != nil {
				prev = *lastStep
			}
			valid, _, vErr := h.totpService().VerifyCode(string(plain), req.Code, prev)
			if vErr != nil || !valid {
				models.WriteError(w, http.StatusUnauthorized, "INVALID_2FA_CODE", "Invalid TOTP code")
				return
			}
		}
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	if _, err := tx.Exec(r.Context(), `
		UPDATE users
		SET totp_enabled = FALSE,
		    totp_secret_enc = NULL,
		    totp_pending_secret_enc = NULL,
		    totp_last_used_step = NULL,
		    updated_at = NOW()
		WHERE id = $1
	`, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to disable 2FA")
		return
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM user_recovery_codes WHERE user_id = $1`, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete recovery codes")
		return
	}
	if err := h.revokeAllMFATrustedDevicesTx(r.Context(), tx, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke trusted MFA devices")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit 2FA disable")
		return
	}

	auth.ClearMFATrustCookie(w, h.cookieSecure())
	h.auditLog(r.Context(), r, security.SeverityHigh, security.Event2FADisabled, &u.ID, "user:"+u.ID.String(), nil)
	w.WriteHeader(http.StatusNoContent)
}

// PostAuth2FARecoveryRegenerate rotates all 10 single-use recovery codes (requires Sudo Mode).
func (h *Handler) PostAuth2FARecoveryRegenerate(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	sudoOK, err := h.requireSudoMode(r.Context(), u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var totpEnabled bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT totp_enabled FROM users WHERE id = $1`, u.ID).Scan(&totpEnabled); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}
	if !totpEnabled {
		models.WriteError(w, http.StatusBadRequest, "2FA_NOT_ENABLED", "Two-factor authentication must be enabled first")
		return
	}

	plainCodes, hashes, err := h.totpService().GenerateRecoveryCodes(10)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate recovery codes")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	if _, err := tx.Exec(r.Context(), `DELETE FROM user_recovery_codes WHERE user_id = $1`, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to clear old recovery codes")
		return
	}
	for _, hStr := range hashes {
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)
		`, u.ID, hStr); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to store new recovery codes")
			return
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit recovery codes regeneration")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.Event2FAEnabled, &u.ID, "user:"+u.ID.String(), map[string]any{
		"action": "recovery_codes_regenerated",
	})
	models.WriteJSON(w, http.StatusOK, models.RecoveryCodesRegenerateResponse{RecoveryCodes: plainCodes})
}

// ListAuthSessions returns all active sessions for the current user.
func (h *Handler) ListAuthSessions(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	idle := h.sessionIdleTimeout()
	idleSeconds := int(idle.Seconds())

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, ip_address, user_agent, created_at, last_active_at, absolute_expires_at, sudo_verified_at
		FROM user_sessions
		WHERE user_id = $1
		  AND revoked_at IS NULL
		  AND absolute_expires_at > NOW()
		  AND last_active_at + ($2 * INTERVAL '1 second') > NOW()
		ORDER BY last_active_at DESC
	`, u.ID, idleSeconds)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list sessions")
		return
	}
	defer rows.Close()

	now := time.Now().UTC()
	items := make([]models.UserSessionInfo, 0)
	for rows.Next() {
		var s models.UserSessionInfo
		var sudoAt *time.Time
		if err := rows.Scan(&s.ID, &s.IPAddress, &s.UserAgent, &s.CreatedAt, &s.LastActiveAt, &s.AbsoluteExpiresAt, &sudoAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan session")
			return
		}
		s.IsCurrent = (s.ID == u.SessionID)
		rem := int(s.AbsoluteExpiresAt.Sub(now).Seconds())
		if rem < 0 {
			rem = 0
		}
		s.ExpiresInSeconds = rem
		s.SudoActive = (sudoAt != nil && now.Sub(*sudoAt) <= sudoWindow)
		items = append(items, s)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read sessions")
		return
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

// RevokeOtherAuthSessions revokes all active sessions except the current one.
func (h *Handler) RevokeOtherAuthSessions(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	tag, err := tx.Exec(r.Context(), `
		UPDATE user_sessions SET revoked_at = NOW()
		WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL
	`, u.ID, u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke sessions")
		return
	}
	if _, err := tx.Exec(r.Context(), `
		UPDATE refresh_tokens SET revoked_at = NOW()
		WHERE user_id = $1 AND (session_id IS NULL OR session_id != $2) AND revoked_at IS NULL
	`, u.ID, u.SessionID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke refresh tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit session revocation")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventSessionRevoked, &u.ID, "user:"+u.ID.String(), map[string]any{
		"scope":         "others",
		"revoked_count": tag.RowsAffected(),
	})
	w.WriteHeader(http.StatusNoContent)
}

// RevokeAuthSession revokes a specific session owned by the current user.
func (h *Handler) RevokeAuthSession(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	sid, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	tag, err := tx.Exec(r.Context(), `
		UPDATE user_sessions SET revoked_at = NOW()
		WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
	`, sid, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke session")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Session not found")
		return
	}
	if _, err := tx.Exec(r.Context(), `
		UPDATE refresh_tokens SET revoked_at = NOW()
		WHERE session_id = $1 AND revoked_at IS NULL
	`, sid); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke refresh tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit session revocation")
		return
	}

	if sid == u.SessionID {
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
	}
	h.auditLog(r.Context(), r, security.SeverityLow, security.EventSessionRevoked, &u.ID, "session:"+sid.String(), map[string]any{
		"scope": "single",
	})
	w.WriteHeader(http.StatusNoContent)
}

// PostAuthSudo activates a 10-minute Sudo Mode window after verifying password or TOTP code.
func (h *Handler) PostAuthSudo(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.SudoRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	var passHash *string
	var totpEnabled bool
	var secretEnc *string
	var lastUsedStep *int64
	err := h.Pool.QueryRow(r.Context(), `
		SELECT password_hash, totp_enabled, totp_secret_enc, totp_last_used_step
		FROM users WHERE id = $1
	`, u.ID).Scan(&passHash, &totpEnabled, &secretEnc, &lastUsedStep)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}

	verified := false
	if req.Password != "" {
		if passHash != nil && *passHash != "" {
			ok, vErr := auth.VerifyPassword(req.Password, *passHash)
			verified = (vErr == nil && ok)
		}
	} else if strings.TrimSpace(req.TOTPCode) != "" {
		if !totpEnabled || secretEnc == nil || h.Crypto == nil {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "TOTP is not enabled for this account")
			return
		}
		plainSecret, dErr := h.Crypto.DecryptAESGCM(*secretEnc)
		if dErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to decrypt TOTP secret")
			return
		}
		var prev int64
		if lastUsedStep != nil {
			prev = *lastUsedStep
		}
		valid, matchedStep, vErr := h.totpService().VerifyCode(string(plainSecret), req.TOTPCode, prev)
		if vErr == nil && valid {
			tag, uErr := h.Pool.Exec(r.Context(), `
				UPDATE users SET totp_last_used_step = $2
				WHERE id = $1 AND (totp_last_used_step IS NULL OR totp_last_used_step < $2)
			`, u.ID, matchedStep)
			if uErr == nil && tag.RowsAffected() == 1 {
				verified = true
			}
		}
	}

	if !verified {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "Invalid password or TOTP code")
		return
	}

	now := time.Now().UTC()
	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE user_sessions SET sudo_verified_at = $2 WHERE id = $1 AND revoked_at IS NULL
	`, u.SessionID, now); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to activate sudo mode")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.SudoResponse{
		SudoExpiresAt: now.Add(sudoWindow),
		ExpiresIn:     int(sudoWindow.Seconds()),
	})
}

// PostAuthPassword changes the user's password (requires Sudo Mode) and revokes all sibling sessions.
func (h *Handler) PostAuthPassword(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	sudoOK, err := h.requireSudoMode(r.Context(), u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to verify sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var req models.ChangePasswordRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	var email, name string
	var currentHash *string
	err = h.Pool.QueryRow(r.Context(), `
		SELECT email, name, password_hash FROM users WHERE id = $1
	`, u.ID).Scan(&email, &name, &currentHash)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load user")
		return
	}

	if req.CurrentPassword != "" && currentHash != nil && *currentHash != "" {
		ok, vErr := auth.VerifyPassword(req.CurrentPassword, *currentHash)
		if vErr != nil || !ok {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_PASSWORD", "Current password is incorrect")
			return
		}
	}

	if err := h.validatePasswordPolicy(req.NewPassword, email, name); err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}

	newHash, err := auth.HashPassword(req.NewPassword)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash password")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	if _, err := tx.Exec(r.Context(), `
		UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1
	`, u.ID, newHash); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update password")
		return
	}

	if _, err := tx.Exec(r.Context(), `
		UPDATE user_sessions SET revoked_at = NOW()
		WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL
	`, u.ID, u.SessionID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke sibling sessions")
		return
	}
	if _, err := tx.Exec(r.Context(), `
		UPDATE refresh_tokens SET revoked_at = NOW()
		WHERE user_id = $1 AND (session_id IS NULL OR session_id != $2) AND revoked_at IS NULL
	`, u.ID, u.SessionID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke sibling refresh tokens")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit password change")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventPasswordChanged, &u.ID, "user:"+u.ID.String(), map[string]any{
		"via": "auth_password",
	})
	w.WriteHeader(http.StatusNoContent)
}
