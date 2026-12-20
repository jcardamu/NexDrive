package handlers

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

// attachBrowserSlotTx ensures the caller has a nexdrive_browser_id cookie, inserts a
// browser_session_slots row, and sets user_sessions.browser_slot_id for the new web session.
func (h *Handler) attachBrowserSlotTx(ctx context.Context, tx pgx.Tx, w http.ResponseWriter, r *http.Request, sessionID, userID uuid.UUID) error {
	rawBID := auth.ExtractBrowserID(r)
	if rawBID == "" {
		generated, err := generateRandomTokenB64(32)
		if err != nil {
			return err
		}
		rawBID = generated
		auth.SetBrowserIDCookie(w, rawBID, h.Cfg.CookieSecure)
		// Attach to request so multiple calls within the same request reuse it.
		r.AddCookie(&http.Cookie{
			Name:  auth.BrowserIDCookieNameFor(h.Cfg.CookieSecure),
			Value: rawBID,
		})
	}
	bidHash := auth.HashToken(rawBID)

	var slotID uuid.UUID
	err := tx.QueryRow(ctx, `
		INSERT INTO browser_session_slots (browser_id_hash, session_id, user_id, created_at, last_used_at)
		VALUES ($1, $2, $3, NOW(), NOW())
		ON CONFLICT (browser_id_hash, session_id) DO UPDATE
		SET last_used_at = NOW()
		RETURNING id
	`, bidHash, sessionID, userID).Scan(&slotID)
	if err != nil {
		return err
	}

	_, err = tx.Exec(ctx, `
		UPDATE user_sessions SET browser_slot_id = $2 WHERE id = $1
	`, sessionID, slotID)
	return err
}

func (h *Handler) currentSessionIDFromRequest(r *http.Request) uuid.UUID {
	if rawAccess := auth.ExtractAccessToken(r); rawAccess != "" {
		if claims, err := h.JWT.ParseAccessToken(rawAccess); err == nil {
			if sid, pErr := uuid.Parse(claims.SessionID); pErr == nil {
				return sid
			}
		}
	}
	if rawRefresh := auth.ExtractRefreshToken(r); rawRefresh != "" {
		var sid *uuid.UUID
		if err := h.Pool.QueryRow(r.Context(), `
			SELECT session_id FROM refresh_tokens WHERE token_hash = $1 AND revoked_at IS NULL
		`, auth.HashToken(rawRefresh)).Scan(&sid); err == nil && sid != nil {
			return *sid
		}
	}
	return uuid.Nil
}

// ListBrowserSessions handles GET /api/v1/auth/browser-sessions.
func (h *Handler) ListBrowserSessions(w http.ResponseWriter, r *http.Request) {
	rawBID := auth.ExtractBrowserID(r)
	if rawBID == "" {
		models.WriteJSON(w, http.StatusOK, models.BrowserSessionsResponse{Items: []models.BrowserSessionSlot{}})
		return
	}
	bidHash := auth.HashToken(rawBID)
	activeSID := h.currentSessionIDFromRequest(r)
	idleSeconds := int(h.sessionIdleTimeout().Seconds())

	rows, err := h.Pool.Query(r.Context(), `
		SELECT b.id, b.session_id, b.created_at, b.last_used_at,
		       u.id, u.email, u.name,
		       s.mfa_verified, s.auth_method, s.absolute_expires_at
		FROM browser_session_slots b
		JOIN user_sessions s ON s.id = b.session_id
		JOIN users u ON u.id = b.user_id
		WHERE b.browser_id_hash = $1
		  AND u.is_active = TRUE
		  AND s.revoked_at IS NULL
		  AND s.absolute_expires_at > NOW()
		  AND s.last_active_at + ($2 * INTERVAL '1 second') > NOW()
		ORDER BY b.last_used_at DESC
	`, bidHash, idleSeconds)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list browser sessions")
		return
	}
	defer rows.Close()

	now := time.Now().UTC()
	items := make([]models.BrowserSessionSlot, 0)
	for rows.Next() {
		var slot models.BrowserSessionSlot
		var sessID uuid.UUID
		if err := rows.Scan(
			&slot.SlotID, &sessID, &slot.CreatedAt, &slot.LastUsedAt,
			&slot.User.ID, &slot.User.Email, &slot.User.Name,
			&slot.MFAVerified, &slot.AuthMethod, &slot.AbsoluteExpiresAt,
		); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan browser session slot")
			return
		}
		slot.IsActive = (activeSID != uuid.Nil && sessID == activeSID)
		rem := int(slot.AbsoluteExpiresAt.Sub(now).Seconds())
		if rem < 0 {
			rem = 0
		}
		slot.ExpiresInSeconds = rem
		items = append(items, slot)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read browser sessions")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.BrowserSessionsResponse{Items: items})
}

// SwitchBrowserSession handles POST /api/v1/auth/browser-sessions/switch.
func (h *Handler) SwitchBrowserSession(w http.ResponseWriter, r *http.Request) {
	rawBID := auth.ExtractBrowserID(r)
	if rawBID == "" {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "No browser session slots found")
		return
	}
	var req models.SwitchBrowserSessionRequest
	if err := models.DecodeJSON(w, r, &req); err != nil || req.SlotID == uuid.Nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", "Valid slot_id is required")
		return
	}

	bidHash := auth.HashToken(rawBID)
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var sessionID, familyID, userID uuid.UUID
	var revokedAt *time.Time
	var absExpiresAt, lastActiveAt time.Time
	var mfaVerified bool
	var authMethod string
	err = tx.QueryRow(r.Context(), `
		SELECT s.id, s.family_id, s.user_id, s.revoked_at, s.absolute_expires_at, s.last_active_at,
		       s.mfa_verified, s.auth_method
		FROM browser_session_slots b
		JOIN user_sessions s ON s.id = b.session_id
		WHERE b.id = $1 AND b.browser_id_hash = $2
		FOR UPDATE OF s
	`, req.SlotID, bidHash).Scan(&sessionID, &familyID, &userID, &revokedAt, &absExpiresAt, &lastActiveAt, &mfaVerified, &authMethod)
	if errors.Is(err, pgx.ErrNoRows) {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Browser session slot not found")
		return
	}
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load browser session slot")
		return
	}

	now := time.Now().UTC()
	if revokedAt != nil || !absExpiresAt.After(now) || !lastActiveAt.Add(h.sessionIdleTimeout()).After(now) {
		_, _ = tx.Exec(r.Context(), `DELETE FROM browser_session_slots WHERE id = $1`, req.SlotID)
		_ = tx.Commit(r.Context())
		models.WriteError(w, http.StatusUnauthorized, "SESSION_EXPIRED", "Target session slot has expired; please sign in again")
		return
	}

	var user models.User
	err = tx.QueryRow(r.Context(), `
		SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled,
		       (password_hash IS NOT NULL AND password_hash <> ''),
		       EXISTS(SELECT 1 FROM user_security_pins p WHERE p.user_id = users.id),
		       created_at, updated_at
		FROM users WHERE id = $1
	`, userID).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled,
		&user.HasPassword, &user.HasSecurityPIN, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil || !user.IsActive {
		models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Target account is inactive")
		return
	}

	// Revoke previous active refresh tokens for this session before issuing the rotated one (preserving absolute TTL).
	if _, err := tx.Exec(r.Context(), `
		UPDATE refresh_tokens SET revoked_at = NOW() WHERE session_id = $1 AND revoked_at IS NULL
	`, sessionID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to rotate slot refresh token")
		return
	}
	if _, err := tx.Exec(r.Context(), `
		UPDATE browser_session_slots SET last_used_at = NOW() WHERE id = $1
	`, req.SlotID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update slot timestamp")
		return
	}

	// Preserve existing sessionID, familyID, absExpiresAt, mfaVerified, authMethod!
	authResp, err := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, sessionID, familyID, absExpiresAt, issueTokenOptions{
		ClientType:   "web",
		AuthMethod:   authMethod,
		MFAVerified:  mfaVerified,
		SkipSlotLink: true,
	})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to switch session")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit session switch")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventSessionSlotSwitched, &user.ID, "slot:"+req.SlotID.String(), map[string]any{
		"session_id": sessionID.String(),
	})
	models.WriteJSON(w, http.StatusOK, authResp)
}

// DeleteBrowserSession handles DELETE /api/v1/auth/browser-sessions/{slot_id}.
func (h *Handler) DeleteBrowserSession(w http.ResponseWriter, r *http.Request) {
	rawBID := auth.ExtractBrowserID(r)
	if rawBID == "" {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Browser session slot not found")
		return
	}
	slotID, ok := parseUUIDParam(w, r, "slot_id")
	if !ok {
		return
	}
	bidHash := auth.HashToken(rawBID)
	activeSID := h.currentSessionIDFromRequest(r)

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var sessionID, userID uuid.UUID
	err = tx.QueryRow(r.Context(), `
		DELETE FROM browser_session_slots
		WHERE id = $1 AND browser_id_hash = $2
		RETURNING session_id, user_id
	`, slotID, bidHash).Scan(&sessionID, &userID)
	if errors.Is(err, pgx.ErrNoRows) {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Browser session slot not found")
		return
	}
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to remove browser session slot")
		return
	}

	_, _ = tx.Exec(r.Context(), `UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, sessionID)
	_, _ = tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE session_id = $1 AND revoked_at IS NULL`, sessionID)
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit slot removal")
		return
	}

	if activeSID != uuid.Nil && activeSID == sessionID {
		auth.ClearAuthCookies(w, h.Cfg.CookieSecure)
	}
	h.auditLog(r.Context(), r, security.SeverityLow, security.EventSessionRevoked, &userID, "slot:"+slotID.String(), map[string]any{
		"via": "browser_slot_delete",
	})
	w.WriteHeader(http.StatusNoContent)
}
