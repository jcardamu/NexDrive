package handlers

import (
	"context"
	"errors"
	"net/http"
	"net/mail"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

// Valid Argon2id PHC hash used for constant-time dummy verification when an email is not found.
const dummyArgon2idHash = "$argon2id$v=19$m=65536,t=3,p=2$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

func (h *Handler) GetHealth(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	dbStatus := "ok"
	if err := h.Pool.Ping(ctx); err != nil {
		dbStatus = "error"
	}

	redisStatus := "ok"
	if err := h.RDB.Ping(ctx).Err(); err != nil {
		redisStatus = "error"
	}

	overall := "ok"
	if dbStatus != "ok" || redisStatus != "ok" {
		overall = "degraded"
	}

	models.WriteJSON(w, http.StatusOK, models.HealthResponse{
		Status:   overall,
		Database: dbStatus,
		Redis:    redisStatus,
		Version:  h.Cfg.Version,
	})
}

func (h *Handler) GetSystemStatus(w http.ResponseWriter, r *http.Request) {
	var userCount int64
	if err := h.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM users`).Scan(&userCount); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read system status")
		return
	}
	settings, err := h.getSystemSettings(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load system settings")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.SystemStatus{
		NeedsSetup:       userCount == 0,
		RegistrationOpen: settings.RegistrationOpen,
		MaxUploadChunkMB: settings.MaxUploadChunkMB,
		PublicURL:        h.Cfg.PublicURL,
	})
}

func (h *Handler) PostSetup(w http.ResponseWriter, r *http.Request) {
	var req models.SetupRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	email, name, err := h.validateRegistrationWithPolicy(req.Email, req.Name, req.Password)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}

	hash, err := auth.HashPassword(req.Password)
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

	if _, err := tx.Exec(r.Context(), `SELECT pg_advisory_xact_lock(784512002)`); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to acquire setup lock")
		return
	}

	var count int64
	if err := tx.QueryRow(r.Context(), `SELECT COUNT(*) FROM users`).Scan(&count); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check setup state")
		return
	}
	if count > 0 {
		models.WriteError(w, http.StatusConflict, "SETUP_ALREADY_COMPLETED", "Initial setup has already been completed")
		return
	}

	userID := uuid.New()
	var user models.User
	err = tx.QueryRow(r.Context(), `
		INSERT INTO users (id, email, name, password_hash, role, is_active, storage_quota_bytes)
		VALUES ($1, $2, $3, $4, 'admin', TRUE, NULL)
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
	`, userID, email, name, hash).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create admin user")
		return
	}

	if _, err := tx.Exec(r.Context(), `
		INSERT INTO spaces (id, name, slug, type, owner_id, storage_quota_bytes)
		VALUES ($1, 'My Drive', $2, 'personal', $3, NULL)
	`, uuid.New(), "personal-"+userID.String(), userID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create personal space")
		return
	}

	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit setup")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventLoginSuccess, &user.ID, "user:"+user.ID.String(), map[string]any{
		"flow": "setup",
	})
	models.WriteJSON(w, http.StatusCreated, authResp)
}

func (h *Handler) PostAuthRegister(w http.ResponseWriter, r *http.Request) {
	var req models.RegisterRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	settings, err := h.getSystemSettings(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load system settings")
		return
	}
	if !settings.RegistrationOpen {
		models.WriteError(w, http.StatusForbidden, "REGISTRATION_DISABLED", "Public user registration is disabled")
		return
	}

	email, name, err := h.validateRegistrationWithPolicy(req.Email, req.Name, req.Password)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}

	hash, err := auth.HashPassword(req.Password)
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

	userID := uuid.New()
	var quota *int64
	if settings.DefaultQuotaBytes > 0 {
		q := settings.DefaultQuotaBytes
		quota = &q
	}

	var user models.User
	err = tx.QueryRow(r.Context(), `
		INSERT INTO users (id, email, name, password_hash, role, is_active, storage_quota_bytes)
		VALUES ($1, $2, $3, $4, 'user', TRUE, $5)
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
	`, userID, email, name, hash, quota).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "EMAIL_ALREADY_EXISTS", "An account with this email already exists")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create user")
		return
	}

	if _, err := tx.Exec(r.Context(), `
		INSERT INTO spaces (id, name, slug, type, owner_id, storage_quota_bytes)
		VALUES ($1, 'My Drive', $2, 'personal', $3, $4)
	`, uuid.New(), "personal-"+userID.String(), userID, quota); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create personal space")
		return
	}

	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit registration")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventLoginSuccess, &user.ID, "user:"+user.ID.String(), map[string]any{
		"flow": "register",
	})
	models.WriteJSON(w, http.StatusCreated, authResp)
}

func (h *Handler) PostAuthLogin(w http.ResponseWriter, r *http.Request) {
	var req models.LoginRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	email := strings.ToLower(strings.TrimSpace(req.Email))
	if email == "" || req.Password == "" {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "Invalid email or password")
		return
	}

	clientIP := auth.ClientIP(r, h.Cfg.TrustedProxies)
	if h.Lockout != nil {
		if st, err := h.Lockout.CheckLogin(r.Context(), email, clientIP); err == nil && st.Locked {
			writeLockoutResponse(w, st)
			return
		}
	}

	var user models.User
	var passwordHash string
	err := h.Pool.QueryRow(r.Context(), `
		SELECT id, email, name, password_hash, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
		FROM users
		WHERE LOWER(email) = LOWER($1)
	`, email).Scan(
		&user.ID, &user.Email, &user.Name, &passwordHash, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)

	// Anti-enumeration: always perform Argon2id password verification even when email does not exist,
	// and verify password BEFORE checking IsActive so disabled accounts do not leak status.
	var verified bool
	var actorID *uuid.UUID
	if err != nil {
		_, _ = auth.VerifyPassword(req.Password, dummyArgon2idHash)
		verified = false
	} else {
		actorID = &user.ID
		ok, vErr := auth.VerifyPassword(req.Password, passwordHash)
		verified = (vErr == nil && ok && user.IsActive)
	}

	if !verified {
		if h.Lockout != nil {
			st, lErr := h.Lockout.RecordLoginFailure(r.Context(), email, clientIP)
			h.auditLog(r.Context(), r, security.SeverityMedium, security.EventLoginFailed, actorID, "user:"+email, map[string]any{
				"email":           email,
				"failed_attempts": st.FailedAttempts,
			})
			if lErr == nil && st.Locked {
				h.auditLog(r.Context(), r, security.SeverityHigh, security.EventAccountLocked, actorID, "user:"+email, map[string]any{
					"email":               email,
					"ip":                  clientIP,
					"reason":              st.Reason,
					"escalation_count":    st.EscalationCount,
					"retry_after_seconds": st.RetryAfterSeconds,
				})
				writeLockoutResponse(w, st)
				return
			}
		} else {
			h.auditLog(r.Context(), r, security.SeverityMedium, security.EventLoginFailed, actorID, "user:"+email, map[string]any{
				"email": email,
			})
		}
		models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "Invalid email or password")
		return
	}

	// If user has 2FA enabled, issue short-lived challenge token without creating a session yet.
	if user.TOTPEnabled {
		challengeTok, err := h.JWT.GenerateChallengeToken(user.ID)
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
		_ = h.Lockout.ResetLogin(r.Context(), email, clientIP)
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start session")
		return
	}
	defer tx.Rollback(r.Context())

	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to persist session")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventLoginSuccess, &user.ID, "user:"+user.ID.String(), map[string]any{
		"2fa": false,
	})
	models.WriteJSON(w, http.StatusOK, authResp)
}

func (h *Handler) PostAuthRefresh(w http.ResponseWriter, r *http.Request) {
	rawRefresh := auth.ExtractRefreshToken(r)
	if rawRefresh == "" {
		models.WriteError(w, http.StatusUnauthorized, "MISSING_REFRESH_TOKEN", "Refresh cookie is missing")
		return
	}
	tokenHash := auth.HashToken(rawRefresh)

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var tokenID, userID uuid.UUID
	var sessionID, familyID *uuid.UUID
	var expiresAt time.Time
	var revokedAt *time.Time
	err = tx.QueryRow(r.Context(), `
		SELECT id, user_id, session_id, family_id, expires_at, revoked_at
		FROM refresh_tokens
		WHERE token_hash = $1
		FOR UPDATE
	`, tokenHash).Scan(&tokenID, &userID, &sessionID, &familyID, &expiresAt, &revokedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
			models.WriteError(w, http.StatusUnauthorized, "INVALID_REFRESH_TOKEN", "Invalid refresh token")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to validate refresh token")
		return
	}

	if revokedAt != nil {
		// TOKEN REUSE DETECTED: revoke entire family across user_sessions and refresh_tokens.
		if familyID != nil {
			_, _ = tx.Exec(r.Context(), `
				UPDATE user_sessions SET revoked_at = NOW()
				WHERE family_id = $1 AND revoked_at IS NULL
			`, *familyID)
			_, _ = tx.Exec(r.Context(), `
				UPDATE refresh_tokens SET revoked_at = NOW()
				WHERE family_id = $1 AND revoked_at IS NULL
			`, *familyID)
		} else {
			_, _ = tx.Exec(r.Context(), `
				UPDATE user_sessions SET revoked_at = NOW()
				WHERE user_id = $1 AND revoked_at IS NULL
			`, userID)
			_, _ = tx.Exec(r.Context(), `
				UPDATE refresh_tokens SET revoked_at = NOW()
				WHERE user_id = $1 AND revoked_at IS NULL
			`, userID)
		}
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)

		var famStr string
		if familyID != nil {
			famStr = familyID.String()
		}
		h.auditLog(r.Context(), r, security.SeverityCritical, security.EventTokenReuseDetected, &userID, "session_family:"+famStr, map[string]any{
			"token_id":  tokenID.String(),
			"family_id": famStr,
		})
		models.WriteError(w, http.StatusUnauthorized, "TOKEN_REUSE_DETECTED", "Refresh token reuse detected; session family revoked")
		return
	}

	now := time.Now().UTC()
	if sessionID == nil || familyID == nil {
		_, _ = tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`, tokenID)
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
		models.WriteError(w, http.StatusUnauthorized, "SESSION_EXPIRED", "Session has expired")
		return
	}

	var sessRevokedAt *time.Time
	var absExpiresAt, lastActiveAt time.Time
	var sessFamilyID uuid.UUID
	err = tx.QueryRow(r.Context(), `
		SELECT family_id, revoked_at, absolute_expires_at, last_active_at
		FROM user_sessions
		WHERE id = $1
		FOR UPDATE
	`, *sessionID).Scan(&sessFamilyID, &sessRevokedAt, &absExpiresAt, &lastActiveAt)
	if err != nil {
		_, _ = tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`, tokenID)
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
		models.WriteError(w, http.StatusUnauthorized, "SESSION_EXPIRED", "Session not found")
		return
	}

	idleTimeout := h.sessionIdleTimeout()
	if sessRevokedAt != nil || !absExpiresAt.After(now) || !lastActiveAt.Add(idleTimeout).After(now) || !expiresAt.After(now) {
		_, _ = tx.Exec(r.Context(), `UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, *sessionID)
		_, _ = tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE session_id = $1 AND revoked_at IS NULL`, *sessionID)
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
		models.WriteError(w, http.StatusUnauthorized, "SESSION_EXPIRED", "Session has expired; please log in again")
		return
	}

	if _, err := tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`, tokenID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to rotate refresh token")
		return
	}

	var user models.User
	err = tx.QueryRow(r.Context(), `
		SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
		FROM users WHERE id = $1
	`, userID).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil || !user.IsActive {
		_, _ = tx.Exec(r.Context(), `UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, *sessionID)
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
		models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "User account is inactive")
		return
	}

	// Preserve existing sessionID, familyID, and absolute_expires_at on rotation!
	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user, *sessionID, sessFamilyID, absExpiresAt)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue rotated tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit token rotation")
		return
	}
	models.WriteJSON(w, http.StatusOK, authResp)
}

func (h *Handler) PostAuthLogout(w http.ResponseWriter, r *http.Request) {
	var actorID *uuid.UUID
	var sid uuid.UUID

	if rawRefresh := auth.ExtractRefreshToken(r); rawRefresh != "" {
		tokenHash := auth.HashToken(rawRefresh)
		var uid uuid.UUID
		var sID *uuid.UUID
		if err := h.Pool.QueryRow(r.Context(), `
			SELECT user_id, session_id FROM refresh_tokens WHERE token_hash = $1
		`, tokenHash).Scan(&uid, &sID); err == nil {
			actorID = &uid
			if sID != nil {
				sid = *sID
			}
		}
		_, _ = h.Pool.Exec(r.Context(), `
			UPDATE refresh_tokens SET revoked_at = NOW()
			WHERE token_hash = $1 AND revoked_at IS NULL
		`, tokenHash)
	}

	if sid == uuid.Nil {
		if rawAccess := auth.ExtractAccessToken(r); rawAccess != "" {
			if claims, err := h.JWT.ParseAccessToken(rawAccess); err == nil {
				if uid, err := uuid.Parse(claims.Subject); err == nil {
					actorID = &uid
				}
				if parsedSID, err := uuid.Parse(claims.SessionID); err == nil {
					sid = parsedSID
				}
			}
		}
	}

	if sid != uuid.Nil {
		_, _ = h.Pool.Exec(r.Context(), `UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, sid)
		_, _ = h.Pool.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE session_id = $1 AND revoked_at IS NULL`, sid)
		h.auditLog(r.Context(), r, security.SeverityLow, security.EventSessionRevoked, actorID, "session:"+sid.String(), map[string]any{
			"reason": "logout",
		})
	}
	if actorID != nil && h.Office != nil {
		h.Office.ForceSaveForUserAsync(*actorID)
	}

	auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) GetAuthMe(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	user, err := h.loadUserByID(r.Context(), u.ID)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}
	models.WriteJSON(w, http.StatusOK, user)
}

func (h *Handler) PatchAuthMe(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.UpdateMeRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	var currentEmail, currentName, currentHash string
	err := h.Pool.QueryRow(r.Context(), `SELECT email, name, password_hash FROM users WHERE id = $1`, u.ID).Scan(&currentEmail, &currentName, &currentHash)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}

	newName := currentName
	if req.Name != nil {
		trimmed := strings.TrimSpace(*req.Name)
		if trimmed == "" || len(trimmed) > 120 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Name must be between 1 and 120 characters")
			return
		}
		newName = trimmed
	}

	newHash := currentHash
	passwordChanged := false
	if req.NewPassword != nil {
		if req.CurrentPassword == nil || *req.CurrentPassword == "" {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "current_password is required when changing password")
			return
		}
		ok, err := auth.VerifyPassword(*req.CurrentPassword, currentHash)
		if err != nil || !ok {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_PASSWORD", "Current password is incorrect")
			return
		}
		if err := h.validatePasswordPolicy(*req.NewPassword, currentEmail, newName); err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return
		}
		hVal, err := auth.HashPassword(*req.NewPassword)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash password")
			return
		}
		newHash = hVal
		passwordChanged = true
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var user models.User
	err = tx.QueryRow(r.Context(), `
		UPDATE users
		SET name = $2, password_hash = $3, updated_at = NOW()
		WHERE id = $1
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
	`, u.ID, newName, newHash).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update profile")
		return
	}

	if passwordChanged {
		if _, err := tx.Exec(r.Context(), `
			UPDATE user_sessions SET revoked_at = NOW()
			WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL
		`, u.ID, u.SessionID); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke other sessions")
			return
		}
		if _, err := tx.Exec(r.Context(), `
			UPDATE refresh_tokens SET revoked_at = NOW()
			WHERE user_id = $1 AND (session_id IS NULL OR session_id != $2) AND revoked_at IS NULL
		`, u.ID, u.SessionID); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke other refresh tokens")
			return
		}
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit profile update")
		return
	}

	if passwordChanged {
		h.auditLog(r.Context(), r, security.SeverityMedium, security.EventPasswordChanged, &u.ID, "user:"+u.ID.String(), map[string]any{
			"via": "patch_me",
		})
	}
	models.WriteJSON(w, http.StatusOK, user)
}

func (h *Handler) issueTokensTx(
	ctx context.Context,
	tx pgx.Tx,
	w http.ResponseWriter,
	r *http.Request,
	user models.User,
	existingSessionID uuid.UUID,
	existingFamilyID uuid.UUID,
	existingAbsExp time.Time,
) (models.AuthResponse, error) {
	now := time.Now().UTC()
	sessionID := existingSessionID
	familyID := existingFamilyID
	absExp := existingAbsExp
	isNewSession := (sessionID == uuid.Nil)

	if isNewSession {
		sessionID = uuid.New()
		familyID = uuid.New()
		absExp = h.computeAbsoluteSessionExpiry(now)
	}

	accessTTL := h.accessTokenTTL()
	accessTok, err := h.JWT.GenerateAccessTokenWithTTL(user.ID, user.Role, user.Email, accessTTL, sessionID)
	if err != nil {
		return models.AuthResponse{}, err
	}
	rawRefresh, hashRefresh, err := auth.GenerateRefreshToken()
	if err != nil {
		return models.AuthResponse{}, err
	}

	ip := auth.ClientIP(r, h.Cfg.TrustedProxies)
	if len(ip) > 128 {
		ip = ip[:128]
	}
	ua := r.UserAgent()
	if len(ua) > 512 {
		ua = ua[:512]
	}

	if isNewSession {
		if _, err := tx.Exec(ctx, `
			INSERT INTO user_sessions (
				id, user_id, family_id, refresh_token_hash, ip_address, user_agent,
				created_at, last_active_at, absolute_expires_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
		`, sessionID, user.ID, familyID, hashRefresh, ip, ua, now, absExp); err != nil {
			return models.AuthResponse{}, err
		}
	} else {
		if _, err := tx.Exec(ctx, `
			UPDATE user_sessions
			SET refresh_token_hash = $2, ip_address = $3, user_agent = $4, last_active_at = $5
			WHERE id = $1
		`, sessionID, hashRefresh, ip, ua, now); err != nil {
			return models.AuthResponse{}, err
		}
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO refresh_tokens (user_id, session_id, family_id, token_hash, expires_at, user_agent, ip_address)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, user.ID, sessionID, familyID, hashRefresh, absExp, ua, ip); err != nil {
		return models.AuthResponse{}, err
	}

	refreshMaxAge := int(absExp.Sub(now).Seconds())
	if refreshMaxAge < 1 {
		refreshMaxAge = 1
	}
	auth.SetAuthCookies(w, accessTok, rawRefresh, h.Cfg.CookieSecure, refreshMaxAge)
	if csrfTok, err := security.GenerateCSRFToken(); err == nil {
		auth.SetCSRFCookie(w, csrfTok, h.Cfg.CookieSecure)
	}

	idleTimeoutAt := now.Add(h.sessionIdleTimeout())
	absExpCopy := absExp
	requires2FASetup := h.requires2FASetup(ctx, tx, user)

	return models.AuthResponse{
		AccessToken:      accessTok,
		TokenType:        "Bearer",
		ExpiresIn:        int(accessTTL.Seconds()),
		User:             user,
		Requires2FASetup: requires2FASetup,
		SessionExpiresAt: &absExpCopy,
		IdleTimeoutAt:    &idleTimeoutAt,
	}, nil
}

func (h *Handler) computeAbsoluteSessionExpiry(now time.Time) time.Time {
	maxAgeHours := h.Cfg.SessionMaxAgeHours
	if maxAgeHours <= 0 {
		maxAgeHours = 24
	}
	absExp := now.Add(time.Duration(maxAgeHours) * time.Hour)
	if h.Cfg.SessionForceMidnight {
		loc := time.UTC
		if h.Cfg.TZ != "" {
			if loaded, err := time.LoadLocation(h.Cfg.TZ); err == nil {
				loc = loaded
			}
		}
		localNow := now.In(loc)
		nextMidnight := time.Date(localNow.Year(), localNow.Month(), localNow.Day()+1, 0, 0, 0, 0, loc).UTC()
		if nextMidnight.Before(absExp) {
			absExp = nextMidnight
		}
	}
	return absExp
}

func (h *Handler) accessTokenTTL() time.Duration {
	if h.Cfg != nil && h.Cfg.JWTAccessTTLMinutes > 0 {
		return time.Duration(h.Cfg.JWTAccessTTLMinutes) * time.Minute
	}
	return auth.AccessTokenTTL
}

func (h *Handler) sessionIdleTimeout() time.Duration {
	if h.Cfg != nil && h.Cfg.SessionIdleTimeoutHours > 0 {
		return time.Duration(h.Cfg.SessionIdleTimeoutHours) * time.Hour
	}
	return 6 * time.Hour
}

func (h *Handler) requires2FASetup(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, user models.User) bool {
	if user.TOTPEnabled {
		return false
	}
	if h.Cfg != nil && h.Cfg.Require2FAForAdmins && user.Role == "admin" {
		return true
	}
	var reqAdmins, reqAll bool
	if err := q.QueryRow(ctx, `
		SELECT require_2fa_for_admins, require_2fa_for_all
		FROM system_settings WHERE id = 1
	`).Scan(&reqAdmins, &reqAll); err == nil {
		if reqAll {
			return true
		}
		if reqAdmins && user.Role == "admin" {
			return true
		}
	}
	return false
}

func (h *Handler) loadUserByID(ctx context.Context, id uuid.UUID) (models.User, error) {
	var user models.User
	err := h.Pool.QueryRow(ctx, `
		SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
		FROM users WHERE id = $1
	`, id).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)
	return user, err
}

func (h *Handler) validateRegistrationWithPolicy(rawEmail, rawName, password string) (string, string, error) {
	email := strings.ToLower(strings.TrimSpace(rawEmail))
	if email == "" {
		return "", "", errors.New("email is required")
	}
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email {
		return "", "", errors.New("invalid email address")
	}
	name := strings.TrimSpace(rawName)
	if len(name) < 1 || len(name) > 120 {
		return "", "", errors.New("name must be between 1 and 120 characters")
	}
	if err := h.validatePasswordPolicy(password, email, name); err != nil {
		return "", "", err
	}
	return email, name, nil
}

func (h *Handler) validatePasswordPolicy(password, email, name string) error {
	minLen := 12
	if h.Cfg != nil && h.Cfg.PasswordMinLength > 0 {
		minLen = h.Cfg.PasswordMinLength
	}
	return h.passwordPolicy().Validate(password, email, name, minLen)
}

func validateRegistrationFields(rawEmail, rawName, password string) (string, string, error) {
	email := strings.ToLower(strings.TrimSpace(rawEmail))
	if email == "" {
		return "", "", errors.New("email is required")
	}
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email {
		return "", "", errors.New("invalid email address")
	}
	name := strings.TrimSpace(rawName)
	if len(name) < 1 || len(name) > 120 {
		return "", "", errors.New("name must be between 1 and 120 characters")
	}
	if err := security.NewPasswordPolicy(12).Validate(password, email, name, 12); err != nil {
		return "", "", err
	}
	return email, name, nil
}

func writeLockoutResponse(w http.ResponseWriter, st security.LockoutStatus) {
	retryAfter := st.RetryAfterSeconds
	if retryAfter < 1 {
		retryAfter = 60
	}
	w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	models.WriteError(w, http.StatusTooManyRequests, "ACCOUNT_LOCKED", "Too many failed attempts; access temporarily locked", map[string]any{
		"retry_after_seconds": retryAfter,
		"escalation_count":    st.EscalationCount,
		"locked_until":        st.LockedUntil,
		"reason":              st.Reason,
	})
}
