package handlers

import (
	"context"
	"crypto/rand"
	"encoding/base64"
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

const (
	biometricTokenTTL = 90 * 24 * time.Hour
	maxDeviceNameLen  = 120
)

func (h *Handler) mfaTrustDays() int {
	if h.Cfg != nil {
		return h.Cfg.MFATrustDays
	}
	return 7
}

func (h *Handler) cookieSecure() bool {
	return h.Cfg != nil && h.Cfg.CookieSecure
}

func shouldTrustDevice(trustDevice *bool, trustDays int) bool {
	if trustDays <= 0 {
		return false
	}
	if trustDevice == nil {
		return true
	}
	return *trustDevice
}

func generateOpaqueSecurityToken() (raw string, hash string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	raw = base64.RawURLEncoding.EncodeToString(buf)
	return raw, auth.HashToken(raw), nil
}

func truncateString(s string, maxLen int) string {
	if maxLen <= 0 || len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}

func (h *Handler) requestClientIPAndUA(r *http.Request) (ip, ua string) {
	if r == nil {
		return "", ""
	}
	if h.Cfg != nil {
		ip = auth.ClientIP(r, h.Cfg.TrustedProxies)
	} else {
		ip = requestIP(r)
	}
	ua = r.UserAgent()
	return truncateString(ip, 128), truncateString(ua, 512)
}

// issueMFATrustDeviceTx inserts a new trusted_mfa_devices record with absolute expiry NOW() + MFA_TRUST_DAYS.
// For web clients, it writes the HttpOnly cookie and returns an empty rawToken.
// For mobile clients, it returns rawToken so it can be placed in AuthResponse.mfa_trust_token.
func (h *Handler) issueMFATrustDeviceTx(
	ctx context.Context,
	tx pgx.Tx,
	w http.ResponseWriter,
	r *http.Request,
	userID uuid.UUID,
	clientType string,
	deviceName string,
) (rawToken string, expiresAt *time.Time, err error) {
	days := h.mfaTrustDays()
	if days <= 0 {
		return "", nil, nil
	}
	normClient := h.normalizeClientType(clientType)
	raw, hash, err := generateOpaqueSecurityToken()
	if err != nil {
		return "", nil, err
	}
	ip, ua := h.requestClientIPAndUA(r)
	cleanName := truncateString(strings.TrimSpace(deviceName), maxDeviceNameLen)
	now := time.Now().UTC()
	exp := now.Add(time.Duration(days) * 24 * time.Hour)

	// Revoke any existing active trust entries for the same browser/device + IP so
	// trusting the same client updates cleanly instead of accumulating duplicate rows.
	if _, err := tx.Exec(ctx, `
		UPDATE trusted_mfa_devices
		SET revoked_at = NOW()
		WHERE user_id = $1
		  AND client_type = $2
		  AND device_name = $3
		  AND ip_address = $4
		  AND revoked_at IS NULL
	`, userID, normClient, cleanName, ip); err != nil {
		return "", nil, err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO trusted_mfa_devices (
			user_id, token_hash, device_name, client_type, ip_address, user_agent, created_at, last_used_at, expires_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
	`, userID, hash, cleanName, normClient, ip, ua, now, exp); err != nil {
		return "", nil, err
	}

	if normClient == "mobile" {
		return raw, &exp, nil
	}
	auth.SetMFATrustCookie(w, raw, h.cookieSecure(), days*86400)
	return "", &exp, nil
}

// validateMFATrustDevice verifies the SHA-256 hash of a trust token for userID without extending expires_at.
func (h *Handler) validateMFATrustDevice(ctx context.Context, userID uuid.UUID, rawToken string) (expiresAt *time.Time, deviceID uuid.UUID, valid bool) {
	if h.mfaTrustDays() <= 0 || h.Pool == nil {
		return nil, uuid.Nil, false
	}
	trimmed := strings.TrimSpace(rawToken)
	if trimmed == "" {
		return nil, uuid.Nil, false
	}
	hash := auth.HashToken(trimmed)
	var id uuid.UUID
	var exp time.Time
	err := h.Pool.QueryRow(ctx, `
		UPDATE trusted_mfa_devices
		SET last_used_at = NOW()
		WHERE user_id = $1
		  AND token_hash = $2
		  AND revoked_at IS NULL
		  AND expires_at > NOW()
		RETURNING id, expires_at
	`, userID, hash).Scan(&id, &exp)
	if err != nil {
		return nil, uuid.Nil, false
	}
	return &exp, id, true
}

func (h *Handler) revokeAllMFATrustedDevicesTx(ctx context.Context, tx pgx.Tx, userID uuid.UUID) error {
	_, err := tx.Exec(ctx, `
		UPDATE trusted_mfa_devices SET revoked_at = NOW()
		WHERE user_id = $1 AND revoked_at IS NULL
	`, userID)
	return err
}

func (h *Handler) revokeAllBiometricCredentialsTx(ctx context.Context, tx pgx.Tx, userID uuid.UUID) error {
	_, err := tx.Exec(ctx, `
		UPDATE biometric_login_credentials SET revoked_at = NOW()
		WHERE user_id = $1 AND revoked_at IS NULL
	`, userID)
	return err
}

// PostBiometricLogin handles POST /api/v1/auth/biometric/login (public bootstrap route, mobile only).
func (h *Handler) PostBiometricLogin(w http.ResponseWriter, r *http.Request) {
	if h.Cfg != nil && !h.Cfg.EnableMobileAPI {
		models.WriteError(w, http.StatusServiceUnavailable, "MOBILE_API_DISABLED", "Mobile API is disabled on this server")
		return
	}

	var req models.BiometricLoginRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	clientIP := requestIP(r)
	if h.Cfg != nil {
		clientIP = auth.ClientIP(r, h.Cfg.TrustedProxies)
	}
	if h.Lockout != nil {
		if st, err := h.Lockout.CheckLogin(r.Context(), "", clientIP); err == nil && st.Locked {
			writeLockoutResponse(w, st)
			return
		}
	}

	rawToken := strings.TrimSpace(req.BiometricToken)
	if len(rawToken) < 16 {
		h.recordBiometricFailure(r.Context(), w, r, nil, clientIP, "missing_or_malformed")
		return
	}

	tokenHash := auth.HashToken(rawToken)
	var credID, userID uuid.UUID
	var user models.User
	err := h.Pool.QueryRow(r.Context(), `
		SELECT c.id, u.id, u.email, u.name, u.role, u.is_active,
		       u.storage_quota_bytes, u.storage_used_bytes, u.totp_enabled,
		       (u.password_hash IS NOT NULL AND u.password_hash <> ''),
		       EXISTS(SELECT 1 FROM user_security_pins p WHERE p.user_id = u.id),
		       u.created_at, u.updated_at
		FROM biometric_login_credentials c
		JOIN users u ON u.id = c.user_id
		WHERE c.token_hash = $1
		  AND c.revoked_at IS NULL
		  AND c.expires_at > NOW()
	`, tokenHash).Scan(
		&credID, &user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled,
		&user.HasPassword, &user.HasSecurityPIN, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to validate biometric credential")
			return
		}
		h.recordBiometricFailure(r.Context(), w, r, nil, clientIP, "invalid_or_expired")
		return
	}
	userID = user.ID

	if !user.IsActive {
		h.recordBiometricFailure(r.Context(), w, r, &userID, clientIP, "account_inactive")
		return
	}

	if h.Lockout != nil {
		if st, err := h.Lockout.CheckLogin(r.Context(), user.Email, clientIP); err == nil && st.Locked {
			writeLockoutResponse(w, st)
			return
		}
	}

	// Sliding 90-day expiry on successful biometric credential verification.
	_, _ = h.Pool.Exec(r.Context(), `
		UPDATE biometric_login_credentials
		SET last_used_at = NOW(),
		    expires_at = NOW() + INTERVAL '90 days'
		WHERE id = $1
	`, credID)

	const clientType = "mobile"
	const authMethod = "biometric"

	if user.TOTPEnabled {
		trustTok := auth.ExtractMFATrustToken(r, req.MFATrustToken)
		if trustExp, trustID, ok := h.validateMFATrustDevice(r.Context(), user.ID, trustTok); ok {
			if h.Lockout != nil {
				_ = h.Lockout.ResetLogin(r.Context(), user.Email, clientIP)
			}
			tx, err := h.Pool.Begin(r.Context())
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start session")
				return
			}
			defer tx.Rollback(r.Context())

			authResp, err := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{}, issueTokenOptions{
				ClientType:        clientType,
				AuthMethod:        authMethod,
				MFAVerified:       true,
				MFATrustExpiresAt: trustExp,
			})
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
				return
			}
			if err := tx.Commit(r.Context()); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to persist session")
				return
			}
			h.auditLog(r.Context(), r, security.SeverityInfo, security.EventMFATrustedDeviceUsed, &user.ID, "mfa_trusted_device:"+trustID.String(), map[string]any{
				"auth_method": authMethod,
				"client_type": clientType,
			})
			h.auditLog(r.Context(), r, security.SeverityInfo, security.EventBiometricLoginSuccess, &user.ID, "biometric:"+credID.String(), map[string]any{
				"2fa_remembered": true,
				"client_type":    clientType,
			})
			models.WriteJSON(w, http.StatusOK, authResp)
			return
		}

		challengeTok, err := h.JWT.GenerateChallengeToken(user.ID, authMethod, clientType)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to create 2FA challenge")
			return
		}
		models.WriteJSON(w, http.StatusOK, models.TwoFactorChallengeResponse{
			Requires2FA:    true,
			ChallengeToken: challengeTok,
			ExpiresIn:      int(auth.ChallengeTokenTTL.Seconds()),
		})
		return
	}

	if h.Lockout != nil {
		_ = h.Lockout.ResetLogin(r.Context(), user.Email, clientIP)
	}

	if h.requires2FASetup(r.Context(), h.Pool, user) {
		setupTok, err := h.JWT.GenerateSetupToken(user.ID, user.Email, authMethod, clientType)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to create 2FA setup token")
			return
		}
		models.WriteJSON(w, http.StatusOK, models.Mandatory2FASetupResponse{
			MFASetupRequired: true,
			SetupToken:       setupTok,
			ExpiresIn:        int(auth.SetupTokenTTL.Seconds()),
			User:             &models.UserSummary{ID: user.ID, Email: user.Email, Name: user.Name},
		})
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start session")
		return
	}
	defer tx.Rollback(r.Context())

	authResp, err := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{}, issueTokenOptions{
		ClientType:  clientType,
		AuthMethod:  authMethod,
		MFAVerified: false,
	})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to persist session")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventBiometricLoginSuccess, &user.ID, "biometric:"+credID.String(), map[string]any{
		"2fa_remembered": false,
		"client_type":    clientType,
	})
	models.WriteJSON(w, http.StatusOK, authResp)
}

func (h *Handler) recordBiometricFailure(ctx context.Context, w http.ResponseWriter, r *http.Request, actorID *uuid.UUID, clientIP, reason string) {
	if h.Lockout != nil {
		st, lErr := h.Lockout.RecordLoginFailure(ctx, "", clientIP)
		h.auditLog(ctx, r, security.SeverityMedium, security.EventBiometricLoginFailed, actorID, "biometric:login", map[string]any{
			"reason":          reason,
			"ip":              clientIP,
			"failed_attempts": st.FailedAttempts,
		})
		if lErr == nil && st.Locked {
			h.auditLog(ctx, r, security.SeverityHigh, security.EventAccountLocked, actorID, "ip:"+clientIP, map[string]any{
				"ip":                  clientIP,
				"reason":              st.Reason,
				"escalation_count":    st.EscalationCount,
				"retry_after_seconds": st.RetryAfterSeconds,
			})
			writeLockoutResponse(w, st)
			return
		}
	} else {
		h.auditLog(ctx, r, security.SeverityMedium, security.EventBiometricLoginFailed, actorID, "biometric:login", map[string]any{
			"reason": reason,
			"ip":     clientIP,
		})
	}
	models.WriteError(w, http.StatusUnauthorized, "INVALID_BIOMETRIC_TOKEN", "Invalid or expired biometric login credential")
}

// ListMFATrustedDevices handles GET /api/v1/auth/mfa-trusted-devices.
func (h *Handler) ListMFATrustedDevices(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var currentHash string
	if raw := auth.ExtractMFATrustToken(r); raw != "" {
		currentHash = auth.HashToken(raw)
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, token_hash, device_name, client_type, ip_address, user_agent, created_at, last_used_at, expires_at
		FROM trusted_mfa_devices
		WHERE user_id = $1
		  AND revoked_at IS NULL
		  AND expires_at > NOW()
		ORDER BY last_used_at DESC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list trusted MFA devices")
		return
	}
	defer rows.Close()

	items := make([]models.TrustedMFADevice, 0)
	for rows.Next() {
		var d models.TrustedMFADevice
		var tokHash string
		if err := rows.Scan(&d.ID, &tokHash, &d.DeviceName, &d.ClientType, &d.IPAddress, &d.UserAgent, &d.CreatedAt, &d.LastUsedAt, &d.ExpiresAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan trusted MFA device")
			return
		}
		d.IsCurrent = (currentHash != "" && tokHash == currentHash)
		items = append(items, d)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read trusted MFA devices")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.TrustedMFADevicesResponse{Items: items})
}

// RevokeMFATrustedDevice handles DELETE /api/v1/auth/mfa-trusted-devices/{id}.
func (h *Handler) RevokeMFATrustedDevice(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	deviceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var revokedHash string
	err := h.Pool.QueryRow(r.Context(), `
		UPDATE trusted_mfa_devices
		SET revoked_at = NOW()
		WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
		RETURNING token_hash
	`, deviceID, u.ID).Scan(&revokedHash)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Trusted MFA device not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke trusted MFA device")
		return
	}

	if raw := auth.ExtractMFATrustToken(r); raw != "" && auth.HashToken(raw) == revokedHash {
		auth.ClearMFATrustCookie(w, h.cookieSecure())
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventMFATrustedDeviceRevoked, &u.ID, "mfa_trusted_device:"+deviceID.String(), map[string]any{
		"scope": "single",
	})
	w.WriteHeader(http.StatusNoContent)
}

// RevokeAllMFATrustedDevices handles DELETE /api/v1/auth/mfa-trusted-devices.
func (h *Handler) RevokeAllMFATrustedDevices(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	tag, err := h.Pool.Exec(r.Context(), `
		UPDATE trusted_mfa_devices SET revoked_at = NOW()
		WHERE user_id = $1 AND revoked_at IS NULL
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke trusted MFA devices")
		return
	}
	auth.ClearMFATrustCookie(w, h.cookieSecure())

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventMFATrustedDeviceRevoked, &u.ID, "user:"+u.ID.String(), map[string]any{
		"scope":         "all",
		"revoked_count": tag.RowsAffected(),
	})
	w.WriteHeader(http.StatusNoContent)
}

// ListBiometricCredentials handles GET /api/v1/auth/biometric.
func (h *Handler) ListBiometricCredentials(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, device_name, platform, ip_address, user_agent, created_at, last_used_at, expires_at
		FROM biometric_login_credentials
		WHERE user_id = $1
		  AND revoked_at IS NULL
		  AND expires_at > NOW()
		ORDER BY last_used_at DESC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list biometric credentials")
		return
	}
	defer rows.Close()

	items := make([]models.BiometricCredential, 0)
	for rows.Next() {
		var c models.BiometricCredential
		if err := rows.Scan(&c.ID, &c.DeviceName, &c.Platform, &c.IPAddress, &c.UserAgent, &c.CreatedAt, &c.LastUsedAt, &c.ExpiresAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan biometric credential")
			return
		}
		items = append(items, c)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read biometric credentials")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.BiometricCredentialsResponse{Items: items})
}

// EnrollBiometricCredential handles POST /api/v1/auth/biometric/enroll.
func (h *Handler) EnrollBiometricCredential(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if h.Cfg != nil && !h.Cfg.EnableMobileAPI {
		models.WriteError(w, http.StatusServiceUnavailable, "MOBILE_API_DISABLED", "Mobile API is disabled on this server")
		return
	}

	var req models.BiometricEnrollRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	platform := strings.ToLower(strings.TrimSpace(req.Platform))
	if platform == "" {
		platform = "android"
	}
	if platform != "android" && platform != "ios" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "platform must be android or ios")
		return
	}
	deviceName := truncateString(strings.TrimSpace(req.DeviceName), maxDeviceNameLen)

	rawToken, tokenHash, err := generateOpaqueSecurityToken()
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate biometric token")
		return
	}

	ip, ua := h.requestClientIPAndUA(r)
	now := time.Now().UTC()
	expiresAt := now.Add(biometricTokenTTL)

	var id uuid.UUID
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO biometric_login_credentials (
			user_id, token_hash, device_name, platform, ip_address, user_agent, created_at, last_used_at, expires_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
		RETURNING id
	`, u.ID, tokenHash, deviceName, platform, ip, ua, now, expiresAt).Scan(&id)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to enroll biometric credential")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventBiometricEnrolled, &u.ID, "biometric:"+id.String(), map[string]any{
		"platform":    platform,
		"device_name": deviceName,
	})
	models.WriteJSON(w, http.StatusCreated, models.BiometricEnrollResponse{
		ID:             id,
		BiometricToken: rawToken,
		DeviceName:     deviceName,
		Platform:       platform,
		CreatedAt:      now,
		ExpiresAt:      expiresAt,
	})
}

// RevokeBiometricCredential handles DELETE /api/v1/auth/biometric/{id}.
func (h *Handler) RevokeBiometricCredential(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	credID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	tag, err := h.Pool.Exec(r.Context(), `
		UPDATE biometric_login_credentials
		SET revoked_at = NOW()
		WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
	`, credID, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke biometric credential")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Biometric credential not found")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventBiometricRevoked, &u.ID, "biometric:"+credID.String(), map[string]any{
		"scope": "single",
	})
	w.WriteHeader(http.StatusNoContent)
}

// RevokeAllBiometricCredentials handles DELETE /api/v1/auth/biometric.
func (h *Handler) RevokeAllBiometricCredentials(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	tag, err := h.Pool.Exec(r.Context(), `
		UPDATE biometric_login_credentials SET revoked_at = NOW()
		WHERE user_id = $1 AND revoked_at IS NULL
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke biometric credentials")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventBiometricRevoked, &u.ID, "user:"+u.ID.String(), map[string]any{
		"scope":         "all",
		"revoked_count": tag.RowsAffected(),
	})
	w.WriteHeader(http.StatusNoContent)
}
