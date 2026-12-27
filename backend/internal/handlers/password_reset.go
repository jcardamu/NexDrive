package handlers

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/mail"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

const passwordResetTokenTTL = 30 * time.Minute

// PostForgotPassword handles POST /api/v1/auth/password/forgot.
// Always returns a generic 200 anti-enumeration response when SMTP is configured.
func (h *Handler) PostForgotPassword(w http.ResponseWriter, r *http.Request) {
	if h.Mailer == nil || !h.Mailer.Configured() {
		models.WriteError(w, http.StatusServiceUnavailable, "SMTP_NOT_CONFIGURED", "Password reset email delivery is not configured on this server")
		return
	}

	var req models.ForgotPasswordRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	email := strings.ToLower(strings.TrimSpace(req.Email))
	genericResp := map[string]any{
		"ok":      true,
		"message": "If an account exists for that email, a reset link has been sent.",
	}
	if email == "" {
		models.WriteJSON(w, http.StatusOK, genericResp)
		return
	}
	if addr, err := mail.ParseAddress(email); err != nil || addr.Address != email {
		models.WriteJSON(w, http.StatusOK, genericResp)
		return
	}

	var userID uuid.UUID
	var userName string
	var isActive bool
	err := h.Pool.QueryRow(r.Context(), `
		SELECT id, name, is_active FROM users WHERE LOWER(email) = LOWER($1)
	`, email).Scan(&userID, &userName, &isActive)
	if err != nil || !isActive {
		// Anti-enumeration: identical 200 response for nonexistent or inactive accounts.
		models.WriteJSON(w, http.StatusOK, genericResp)
		return
	}

	rawToken, err := generateRandomTokenB64(32)
	if err != nil {
		models.WriteJSON(w, http.StatusOK, genericResp)
		return
	}
	tokenHash := auth.HashToken(rawToken)
	expiresAt := time.Now().UTC().Add(passwordResetTokenTTL)

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteJSON(w, http.StatusOK, genericResp)
		return
	}
	defer tx.Rollback(r.Context())

	_, _ = tx.Exec(r.Context(), `
		UPDATE password_reset_tokens SET used_at = NOW()
		WHERE user_id = $1 AND used_at IS NULL
	`, userID)
	if _, err := tx.Exec(r.Context(), `
		INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
		VALUES ($1, $2, $3)
	`, userID, tokenHash, expiresAt); err != nil {
		models.WriteJSON(w, http.StatusOK, genericResp)
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteJSON(w, http.StatusOK, genericResp)
		return
	}

	publicBase := ""
	if h.Cfg != nil {
		publicBase = strings.TrimRight(strings.TrimSpace(h.Cfg.PublicURL), "/")
	}
	resetURL := fmt.Sprintf("%s/login/reset-password?token=%s", publicBase, url.QueryEscape(rawToken))
	subject := "NexDrive password reset request"
	body := fmt.Sprintf(
		"Hello %s,\n\nWe received a request to reset your NexDrive password.\nUse the link below within 30 minutes:\n\n%s\n\nNote: Resetting your password will NOT disable your two-factor authentication.\nIf you did not request this, you can safely ignore this email.\n",
		userName,
		resetURL,
	)

	go func() {
		if sendErr := h.Mailer.Send(email, subject, body); sendErr != nil {
			slog.Warn("failed to send password reset email", "user_id", userID, "err", sendErr)
		}
	}()

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventPasswordResetRequested, &userID, "user:"+userID.String(), map[string]any{
		"email": email,
	})
	models.WriteJSON(w, http.StatusOK, genericResp)
}

// PostResetPassword handles POST /api/v1/auth/password/reset.
// Revokes all active sessions and refresh tokens, clears login lockout, and NEVER disables 2FA.
func (h *Handler) PostResetPassword(w http.ResponseWriter, r *http.Request) {
	var req models.ResetPasswordRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	rawToken := strings.TrimSpace(req.Token)
	if len(rawToken) < 16 {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_RESET_TOKEN", "Invalid or expired password reset token")
		return
	}

	tokenHash := auth.HashToken(rawToken)
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var tokenID, userID uuid.UUID
	var expiresAt time.Time
	var usedAt *time.Time
	err = tx.QueryRow(r.Context(), `
		SELECT id, user_id, expires_at, used_at
		FROM password_reset_tokens
		WHERE token_hash = $1
		FOR UPDATE
	`, tokenHash).Scan(&tokenID, &userID, &expiresAt, &usedAt)
	if errors.Is(err, pgx.ErrNoRows) || usedAt != nil || !expiresAt.After(time.Now().UTC()) {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_RESET_TOKEN", "Invalid or expired password reset token")
		return
	}
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to validate reset token")
		return
	}

	var email, name string
	if err := tx.QueryRow(r.Context(), `SELECT email, name FROM users WHERE id = $1`, userID).Scan(&email, &name); err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_RESET_TOKEN", "Invalid reset token")
		return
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

	if _, err := tx.Exec(r.Context(), `UPDATE password_reset_tokens SET used_at = NOW() WHERE id = $1`, tokenID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to consume reset token")
		return
	}
	// NEVER touch totp_enabled, totp_secret_enc, totp_pending_secret_enc, or user_recovery_codes!
	if _, err := tx.Exec(r.Context(), `UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1`, userID, newHash); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update password")
		return
	}
	if _, err := tx.Exec(r.Context(), `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, userID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke sessions")
		return
	}
	if _, err := tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, userID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke refresh tokens")
		return
	}
	if err := h.revokeAllMFATrustedDevicesTx(r.Context(), tx, userID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke trusted MFA devices")
		return
	}
	if err := h.revokeAllBiometricCredentialsTx(r.Context(), tx, userID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to revoke biometric credentials")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit password reset")
		return
	}

	auth.ClearMFATrustCookie(w, h.cookieSecure())

	if h.Lockout != nil {
		_, _ = h.Lockout.UnlockUser(r.Context(), email)
	}

	h.auditLog(r.Context(), r, security.SeverityHigh, security.EventPasswordResetCompleted, &userID, "user:"+userID.String(), map[string]any{
		"email": email,
	})
	w.WriteHeader(http.StatusNoContent)
}
