package handlers

import (
	"context"
	"errors"
	"net/http"
	"net/mail"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
)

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

	email, name, err := validateRegistrationFields(req.Email, req.Name, req.Password)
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
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, created_at, updated_at
	`, userID, email, name, hash).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.CreatedAt, &user.UpdatedAt,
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

	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit setup")
		return
	}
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

	email, name, err := validateRegistrationFields(req.Email, req.Name, req.Password)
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
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, created_at, updated_at
	`, userID, email, name, hash, quota).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.CreatedAt, &user.UpdatedAt,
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

	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit registration")
		return
	}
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

	var user models.User
	var passwordHash string
	err := h.Pool.QueryRow(r.Context(), `
		SELECT id, email, name, password_hash, role, is_active, storage_quota_bytes, storage_used_bytes, created_at, updated_at
		FROM users
		WHERE LOWER(email) = LOWER($1)
	`, email).Scan(
		&user.ID, &user.Email, &user.Name, &passwordHash, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "Invalid email or password")
		return
	}
	if !user.IsActive {
		models.WriteError(w, http.StatusUnauthorized, "ACCOUNT_DISABLED", "This user account has been disabled")
		return
	}
	ok, err := auth.VerifyPassword(req.Password, passwordHash)
	if err != nil || !ok {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", "Invalid email or password")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start session")
		return
	}
	defer tx.Rollback(r.Context())

	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to persist session")
		return
	}

	models.WriteJSON(w, http.StatusOK, authResp)
}

func (h *Handler) PostAuthRefresh(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie(auth.RefreshCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		models.WriteError(w, http.StatusUnauthorized, "MISSING_REFRESH_TOKEN", "Refresh cookie is missing")
		return
	}
	tokenHash := auth.HashToken(strings.TrimSpace(cookie.Value))

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var tokenID, userID uuid.UUID
	var expiresAt time.Time
	var revokedAt *time.Time
	err = tx.QueryRow(r.Context(), `
		SELECT id, user_id, expires_at, revoked_at
		FROM refresh_tokens
		WHERE token_hash = $1
		FOR UPDATE
	`, tokenHash).Scan(&tokenID, &userID, &expiresAt, &revokedAt)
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
		// Reuse detection: immediately revoke all active refresh tokens for this user.
		_, _ = tx.Exec(r.Context(), `
			UPDATE refresh_tokens SET revoked_at = NOW()
			WHERE user_id = $1 AND revoked_at IS NULL
		`, userID)
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
		models.WriteError(w, http.StatusUnauthorized, "TOKEN_REUSE_DETECTED", "Refresh token reuse detected; all sessions revoked")
		return
	}

	if expiresAt.Before(time.Now().UTC()) {
		_, _ = tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`, tokenID)
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
		models.WriteError(w, http.StatusUnauthorized, "REFRESH_TOKEN_EXPIRED", "Refresh token has expired")
		return
	}

	if _, err := tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`, tokenID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to rotate refresh token")
		return
	}

	var user models.User
	err = tx.QueryRow(r.Context(), `
		SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, created_at, updated_at
		FROM users WHERE id = $1
	`, userID).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil || !user.IsActive {
		_ = tx.Commit(r.Context())
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
		models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "User account is inactive")
		return
	}

	authResp, err := h.issueTokensTx(r.Context(), tx, w, r, user)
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
	if cookie, err := r.Cookie(auth.RefreshCookieName); err == nil && strings.TrimSpace(cookie.Value) != "" {
		tokenHash := auth.HashToken(strings.TrimSpace(cookie.Value))
		_, _ = h.Pool.Exec(r.Context(), `
			UPDATE refresh_tokens SET revoked_at = NOW()
			WHERE token_hash = $1 AND revoked_at IS NULL
		`, tokenHash)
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

	var currentHash string
	var currentName string
	err := h.Pool.QueryRow(r.Context(), `SELECT name, password_hash FROM users WHERE id = $1`, u.ID).Scan(&currentName, &currentHash)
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
		if len(*req.NewPassword) < 8 || len(*req.NewPassword) > 256 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "New password must be between 8 and 256 characters")
			return
		}
		hVal, err := auth.HashPassword(*req.NewPassword)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash password")
			return
		}
		newHash = hVal
	}

	var user models.User
	err = h.Pool.QueryRow(r.Context(), `
		UPDATE users
		SET name = $2, password_hash = $3, updated_at = NOW()
		WHERE id = $1
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, created_at, updated_at
	`, u.ID, newName, newHash).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update profile")
		return
	}
	models.WriteJSON(w, http.StatusOK, user)
}

func (h *Handler) issueTokensTx(ctx context.Context, tx pgx.Tx, w http.ResponseWriter, r *http.Request, user models.User) (models.AuthResponse, error) {
	accessTok, err := h.JWT.GenerateAccessToken(user.ID, user.Role, user.Email)
	if err != nil {
		return models.AuthResponse{}, err
	}
	rawRefresh, hashRefresh, err := auth.GenerateRefreshToken()
	if err != nil {
		return models.AuthResponse{}, err
	}
	expiresAt := time.Now().UTC().Add(auth.RefreshTokenTTL)
	ua := r.UserAgent()
	if len(ua) > 512 {
		ua = ua[:512]
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO refresh_tokens (user_id, token_hash, expires_at, user_agent, ip_address)
		VALUES ($1, $2, $3, $4, $5)
	`, user.ID, hashRefresh, expiresAt, ua, r.RemoteAddr); err != nil {
		return models.AuthResponse{}, err
	}

	auth.SetAuthCookies(w, accessTok, rawRefresh, h.Cfg.CookieSecure)
	return models.AuthResponse{
		AccessToken: accessTok,
		TokenType:   "Bearer",
		ExpiresIn:   int(auth.AccessTokenTTL.Seconds()),
		User:        user,
	}, nil
}

func (h *Handler) loadUserByID(ctx context.Context, id uuid.UUID) (models.User, error) {
	var user models.User
	err := h.Pool.QueryRow(ctx, `
		SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, created_at, updated_at
		FROM users WHERE id = $1
	`, id).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.CreatedAt, &user.UpdatedAt,
	)
	return user, err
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
	if len(password) < 8 || len(password) > 256 {
		return "", "", errors.New("password must be between 8 and 256 characters")
	}
	return email, name, nil
}
