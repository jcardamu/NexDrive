package handlers

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

const (
	qrChallengeTTL      = 120 * time.Second
	qrExchangeTTL       = 30 * time.Second
	qrRedisKeyPrefix    = "nexdrive:qr:"
	qrExchangeKeyPrefix = "nexdrive:qr:exchange:"
	qrEventsChanPrefix  = "nexdrive:qr:events:"
)

var securityPINRegex = regexp.MustCompile(`^[0-9]{6}$`)

type qrChallengeState struct {
	Status            string    `json:"status"`
	InitSecretHash    string    `json:"init_secret_hash"`
	RequesterIP       string    `json:"requester_ip"`
	RequesterUA       string    `json:"requester_ua"`
	BrowserIDHash     string    `json:"browser_id_hash,omitempty"`
	ApproverUserID    string    `json:"approver_user_id,omitempty"`
	ApproverSessionID string    `json:"approver_session_id,omitempty"`
	ApproverMFA       bool      `json:"approver_mfa,omitempty"`
	ExpiresAt         time.Time `json:"expires_at"`
}

type qrExchangeRecord struct {
	ExchangeCodeHash string `json:"exchange_code_hash"`
	UserID           string `json:"user_id"`
	MFAVerified      bool   `json:"mfa_verified"`
}

func (h *Handler) qrEnabled() bool {
	return h.Cfg == nil || h.Cfg.QRLoginEnabled
}

// GetPinStatus handles GET /api/v1/auth/pin/status.
func (h *Handler) GetPinStatus(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	var lockedUntil *time.Time
	var updatedAt *time.Time
	err := h.Pool.QueryRow(r.Context(), `
		SELECT locked_until, updated_at FROM user_security_pins WHERE user_id = $1
	`, u.ID).Scan(&lockedUntil, &updatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		models.WriteJSON(w, http.StatusOK, models.PinStatusResponse{
			Configured: false,
			Locked:     false,
		})
		return
	}
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load PIN status")
		return
	}

	locked := lockedUntil != nil && lockedUntil.After(time.Now().UTC())
	if h.Lockout != nil {
		clientIP := auth.ClientIP(r, h.Cfg.TrustedProxies)
		if st, lErr := h.Lockout.CheckPIN(r.Context(), u.ID.String(), clientIP); lErr == nil && st.Locked {
			locked = true
			if st.LockedUntil != nil {
				lockedUntil = st.LockedUntil
			}
		}
	}

	models.WriteJSON(w, http.StatusOK, models.PinStatusResponse{
		Configured:  true,
		Locked:      locked,
		LockedUntil: lockedUntil,
		UpdatedAt:   updatedAt,
	})
}

// SetSecurityPIN handles POST /api/v1/auth/pin (requires Sudo Mode).
func (h *Handler) SetSecurityPIN(w http.ResponseWriter, r *http.Request) {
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

	var req models.SetPinRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	pin := strings.TrimSpace(req.PIN)
	if !securityPINRegex.MatchString(pin) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Security PIN must be exactly 6 digits")
		return
	}

	pinHash, err := auth.HashPassword(pin)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash security PIN")
		return
	}

	now := time.Now().UTC()
	var updatedAt time.Time
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO user_security_pins (user_id, pin_hash, failed_attempts, locked_until, updated_at)
		VALUES ($1, $2, 0, NULL, $3)
		ON CONFLICT (user_id) DO UPDATE
		SET pin_hash = EXCLUDED.pin_hash,
		    failed_attempts = 0,
		    locked_until = NULL,
		    updated_at = EXCLUDED.updated_at
		RETURNING updated_at
	`, u.ID, pinHash, now).Scan(&updatedAt)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save security PIN")
		return
	}

	if h.Lockout != nil {
		_, _ = h.Lockout.UnlockPINUser(r.Context(), u.ID.String())
	}

	models.WriteJSON(w, http.StatusOK, models.PinStatusResponse{
		Configured: true,
		Locked:     false,
		UpdatedAt:  &updatedAt,
	})
}

// VerifySecurityPIN handles POST /api/v1/auth/pin/verify.
func (h *Handler) VerifySecurityPIN(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.VerifyPinRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	pin := strings.TrimSpace(req.PIN)
	if !securityPINRegex.MatchString(pin) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Security PIN must be exactly 6 digits")
		return
	}

	ok, lockedSt, code, msg := h.checkAndVerifyPIN(r.Context(), r, u.ID, pin)
	if lockedSt != nil && lockedSt.Locked {
		writeLockoutResponse(w, *lockedSt)
		return
	}
	if !ok {
		status := http.StatusUnauthorized
		if code == "PIN_NOT_CONFIGURED" {
			status = http.StatusBadRequest
		}
		models.WriteError(w, status, code, msg)
		return
	}

	models.WriteJSON(w, http.StatusOK, models.VerifyPinResponse{Valid: true})
}

func (h *Handler) checkAndVerifyPIN(ctx context.Context, r *http.Request, userID uuid.UUID, pin string) (bool, *security.LockoutStatus, string, string) {
	clientIP := ""
	if h.Cfg != nil && r != nil {
		clientIP = auth.ClientIP(r, h.Cfg.TrustedProxies)
	}
	if h.Lockout != nil {
		if st, err := h.Lockout.CheckPIN(ctx, userID.String(), clientIP); err == nil && st.Locked {
			return false, &st, "ACCOUNT_LOCKED", "Too many failed PIN attempts"
		}
	}

	var pinHash string
	var failedAttempts int
	var lockedUntil *time.Time
	err := h.Pool.QueryRow(ctx, `
		SELECT pin_hash, failed_attempts, locked_until
		FROM user_security_pins WHERE user_id = $1
	`, userID).Scan(&pinHash, &failedAttempts, &lockedUntil)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, "PIN_NOT_CONFIGURED", "Configure a 6-digit Security PIN in Security Settings first"
	}
	if err != nil {
		return false, nil, "DB_ERROR", "Failed to verify PIN"
	}
	if lockedUntil != nil && lockedUntil.After(time.Now().UTC()) {
		rem := int(time.Until(*lockedUntil).Seconds())
		if rem < 1 {
			rem = 1
		}
		st := security.LockoutStatus{
			Locked:            true,
			RetryAfterSeconds: rem,
			LockedUntil:       lockedUntil,
			Reason:            "pin",
		}
		return false, &st, "ACCOUNT_LOCKED", "Security PIN is temporarily locked"
	}

	ok, vErr := auth.VerifyPassword(pin, pinHash)
	if vErr != nil || !ok {
		newFails := failedAttempts + 1
		var newLockedUntil *time.Time
		if h.Lockout != nil {
			st, lErr := h.Lockout.RecordPINFailure(ctx, userID.String(), clientIP)
			if lErr == nil && st.Locked {
				newLockedUntil = st.LockedUntil
				_, _ = h.Pool.Exec(ctx, `
					UPDATE user_security_pins SET failed_attempts = $2, locked_until = $3, updated_at = NOW()
					WHERE user_id = $1
				`, userID, newFails, newLockedUntil)
				h.auditLog(ctx, r, security.SeverityHigh, security.EventQRPINLocked, &userID, "pin:"+userID.String(), map[string]any{
					"failed_attempts":     newFails,
					"retry_after_seconds": st.RetryAfterSeconds,
					"ip":                  clientIP,
				})
				return false, &st, "ACCOUNT_LOCKED", "Too many failed PIN attempts"
			}
		}
		_, _ = h.Pool.Exec(ctx, `
			UPDATE user_security_pins SET failed_attempts = $2, locked_until = $3, updated_at = NOW()
			WHERE user_id = $1
		`, userID, newFails, newLockedUntil)
		return false, nil, "INVALID_PIN", "Invalid 6-digit Security PIN"
	}

	_, _ = h.Pool.Exec(ctx, `
		UPDATE user_security_pins SET failed_attempts = 0, locked_until = NULL, updated_at = NOW()
		WHERE user_id = $1
	`, userID)
	if h.Lockout != nil {
		_ = h.Lockout.ResetPIN(ctx, userID.String(), clientIP)
	}
	return true, nil, "", ""
}

// PostQRInit handles POST /api/v1/auth/qr/init.
func (h *Handler) PostQRInit(w http.ResponseWriter, r *http.Request) {
	if !h.qrEnabled() {
		models.WriteError(w, http.StatusServiceUnavailable, "QR_LOGIN_DISABLED", "QR login is disabled on this server")
		return
	}
	if h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "REDIS_UNAVAILABLE", "QR login store is unavailable")
		return
	}

	challengeID, err := generateRandomTokenB64(32)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to create QR challenge")
		return
	}
	initSecret, err := generateRandomTokenB64(32)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to create QR binding secret")
		return
	}

	now := time.Now().UTC()
	expiresAt := now.Add(qrChallengeTTL)
	ip := auth.ClientIP(r, h.Cfg.TrustedProxies)
	if len(ip) > 128 {
		ip = ip[:128]
	}
	ua := r.UserAgent()
	if len(ua) > 512 {
		ua = ua[:512]
	}
	var browserIDHash string
	if rawBID := auth.ExtractBrowserID(r); rawBID != "" {
		browserIDHash = auth.HashToken(rawBID)
	}

	st := qrChallengeState{
		Status:         "pending",
		InitSecretHash: auth.HashToken(initSecret),
		RequesterIP:    ip,
		RequesterUA:    ua,
		BrowserIDHash:  browserIDHash,
		ExpiresAt:      expiresAt,
	}
	rawState, _ := json.Marshal(st)
	challengeHash := auth.HashToken(challengeID)
	if err := h.RDB.Set(r.Context(), qrRedisKeyPrefix+challengeHash, rawState, qrChallengeTTL).Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "REDIS_ERROR", "Failed to store QR challenge")
		return
	}

	if h.Pool != nil {
		_, _ = h.Pool.Exec(r.Context(), `
			INSERT INTO qr_login_challenges (challenge_id_hash, status, requester_ip, requester_ua, expires_at, created_at)
			VALUES ($1, 'pending', $2, $3, $4, $5)
		`, challengeHash, ip, ua, expiresAt, now)
	}

	auth.SetQRInitCookie(w, initSecret, h.Cfg.CookieSecure, int(qrChallengeTTL.Seconds()))
	serverOrigin := ""
	if h.Cfg != nil {
		serverOrigin = strings.TrimRight(strings.TrimSpace(h.Cfg.PublicURL), "/")
	}
	qrPayload := fmt.Sprintf("nexdrive-qr://login?c=%s&s=%s", challengeID, serverOrigin)

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventQRInit, nil, "qr:"+challengeHash[:16], map[string]any{
		"ip": ip,
	})
	models.WriteJSON(w, http.StatusOK, models.QRInitResponse{
		ChallengeID: challengeID,
		QRPayload:   qrPayload,
		ExpiresIn:   int(qrChallengeTTL.Seconds()),
		ExpiresAt:   &expiresAt,
	})
}

// StreamQREvents handles GET /api/v1/auth/qr/{challenge_id}/events (SSE stream with deterministic expiry & cleanup).
func (h *Handler) StreamQREvents(w http.ResponseWriter, r *http.Request) {
	if !h.qrEnabled() || h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "QR_LOGIN_DISABLED", "QR login is disabled")
		return
	}
	challengeID := strings.TrimSpace(chi.URLParam(r, "challenge_id"))
	if challengeID == "" {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge not found")
		return
	}
	challengeHash := auth.HashToken(challengeID)

	rawState, err := h.RDB.Get(r.Context(), qrRedisKeyPrefix+challengeHash).Result()
	if err != nil || rawState == "" {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge not found or expired")
		return
	}
	var st qrChallengeState
	if err := json.Unmarshal([]byte(rawState), &st); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge invalid")
		return
	}

	initSecret := auth.ExtractQRInitSecret(r)
	if initSecret == "" || subtle.ConstantTimeCompare([]byte(auth.HashToken(initSecret)), []byte(st.InitSecretHash)) != 1 {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Invalid QR initiator binding")
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		models.WriteError(w, http.StatusInternalServerError, "SSE_UNSUPPORTED", "Streaming unsupported")
		return
	}

	ctx, cancel := context.WithDeadline(r.Context(), st.ExpiresAt)
	defer cancel()

	pubsub := h.RDB.Subscribe(ctx, qrEventsChanPrefix+challengeHash)
	defer pubsub.Close()

	// Confirm subscription before writing headers.
	if _, err := pubsub.Receive(ctx); err != nil {
		now := time.Now().UTC()
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
		writeSSEEvent(w, flusher, models.QREventPayload{
			Event:       "qr.expired",
			ChallengeID: challengeID,
			Status:      "expired",
			Timestamp:   &now,
		})
		return
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	_, _ = fmt.Fprintf(w, ": connected\n\n")
	flusher.Flush()

	// Re-check current state after subscribing to avoid race if event fired between GET and SUBSCRIBE.
	if curRaw, err := h.RDB.Get(ctx, qrRedisKeyPrefix+challengeHash).Result(); err == nil && curRaw != "" {
		var cur qrChallengeState
		if json.Unmarshal([]byte(curRaw), &cur) == nil && (cur.Status == "rejected" || cur.Status == "expired" || cur.Status == "exchanged") {
			now := time.Now().UTC()
			writeSSEEvent(w, flusher, models.QREventPayload{
				Event:       "qr." + cur.Status,
				ChallengeID: challengeID,
				Status:      cur.Status,
				Timestamp:   &now,
			})
			return
		}
	}

	ch := pubsub.Channel()
	for {
		select {
		case <-ctx.Done():
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				now := time.Now().UTC()
				writeSSEEvent(w, flusher, models.QREventPayload{
					Event:       "qr.expired",
					ChallengeID: challengeID,
					Status:      "expired",
					Timestamp:   &now,
				})
			}
			return
		case msg, open := <-ch:
			if !open {
				return
			}
			var evt models.QREventPayload
			if err := json.Unmarshal([]byte(msg.Payload), &evt); err != nil {
				continue
			}
			writeSSEEvent(w, flusher, evt)
			if evt.Event == "qr.approved" || evt.Event == "qr.rejected" || evt.Event == "qr.expired" {
				return
			}
		}
	}
}

func writeSSEEvent(w http.ResponseWriter, flusher http.Flusher, evt models.QREventPayload) {
	data, err := json.Marshal(evt)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", evt.Event, data)
	flusher.Flush()
}

// PostQRScan handles POST /api/v1/auth/qr/scan (authenticated, MFA-verified).
func (h *Handler) PostQRScan(w http.ResponseWriter, r *http.Request) {
	if !h.qrEnabled() || h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "QR_LOGIN_DISABLED", "QR login is disabled")
		return
	}
	u, _ := auth.UserFromContext(r.Context())
	var req models.QRScanRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	challengeID := strings.TrimSpace(req.ChallengeID)
	if challengeID == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "challenge_id is required")
		return
	}
	challengeHash := auth.HashToken(challengeID)
	key := qrRedisKeyPrefix + challengeHash

	raw, err := h.RDB.Get(r.Context(), key).Result()
	if err != nil || raw == "" {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge not found or expired")
		return
	}
	var st qrChallengeState
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge invalid")
		return
	}
	if st.Status != "pending" && !(st.Status == "scanned" && st.ApproverUserID == u.ID.String()) {
		models.WriteError(w, http.StatusConflict, "QR_STATE_INVALID", "QR challenge is no longer pending")
		return
	}

	remaining := time.Until(st.ExpiresAt)
	if remaining <= 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge expired")
		return
	}

	st.Status = "scanned"
	st.ApproverUserID = u.ID.String()
	st.ApproverSessionID = u.SessionID.String()
	st.ApproverMFA = u.MFAVerified

	updatedRaw, _ := json.Marshal(st)
	if err := h.RDB.Set(r.Context(), key, updatedRaw, remaining).Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "REDIS_ERROR", "Failed to update QR challenge")
		return
	}

	if h.Pool != nil {
		_, _ = h.Pool.Exec(r.Context(), `
			UPDATE qr_login_challenges
			SET status = 'scanned', approver_user_id = $2, approver_session_id = $3, approver_ip = $4
			WHERE challenge_id_hash = $1
		`, challengeHash, u.ID, u.SessionID, auth.ClientIP(r, h.Cfg.TrustedProxies))
	}

	now := time.Now().UTC()
	evtRaw, _ := json.Marshal(models.QREventPayload{
		Event:       "qr.scanned",
		ChallengeID: challengeID,
		Status:      "scanned",
		Timestamp:   &now,
	})
	_ = h.RDB.Publish(r.Context(), qrEventsChanPrefix+challengeHash, evtRaw).Err()

	var hasPIN bool
	_ = h.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM user_security_pins WHERE user_id = $1)`, u.ID).Scan(&hasPIN)

	models.WriteJSON(w, http.StatusOK, models.QRScanResponse{
		ChallengeID:        challengeID,
		Status:             "scanned",
		RequesterIP:        st.RequesterIP,
		RequesterUserAgent: st.RequesterUA,
		ExpiresIn:          int(remaining.Seconds()),
		HasSecurityPIN:     hasPIN,
	})
}

// PostQRApprove handles POST /api/v1/auth/qr/approve (authenticated, MFA-verified, 6-digit Argon2id PIN).
func (h *Handler) PostQRApprove(w http.ResponseWriter, r *http.Request) {
	if !h.qrEnabled() || h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "QR_LOGIN_DISABLED", "QR login is disabled")
		return
	}
	u, _ := auth.UserFromContext(r.Context())
	var req models.QRApproveRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	challengeID := strings.TrimSpace(req.ChallengeID)
	pin := strings.TrimSpace(req.PIN)
	if challengeID == "" || !securityPINRegex.MatchString(pin) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "challenge_id and a 6-digit PIN are required")
		return
	}

	// Verify 6-digit PIN via Argon2id + shared 5-attempt lockout.
	ok, lockedSt, code, msg := h.checkAndVerifyPIN(r.Context(), r, u.ID, pin)
	if lockedSt != nil && lockedSt.Locked {
		writeLockoutResponse(w, *lockedSt)
		return
	}
	if !ok {
		status := http.StatusUnauthorized
		if code == "PIN_NOT_CONFIGURED" {
			status = http.StatusBadRequest
		}
		models.WriteError(w, status, code, msg)
		return
	}

	challengeHash := auth.HashToken(challengeID)
	key := qrRedisKeyPrefix + challengeHash
	raw, err := h.RDB.Get(r.Context(), key).Result()
	if err != nil || raw == "" {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge not found or expired")
		return
	}
	var st qrChallengeState
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge invalid")
		return
	}
	if st.Status != "scanned" || st.ApproverUserID != u.ID.String() {
		models.WriteError(w, http.StatusForbidden, "QR_STATE_INVALID", "QR challenge must be scanned by this account before approval")
		return
	}
	remaining := time.Until(st.ExpiresAt)
	if remaining <= 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge expired")
		return
	}

	exchangeCode, err := generateRandomTokenB64(32)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to create QR exchange code")
		return
	}

	exchRec := qrExchangeRecord{
		ExchangeCodeHash: auth.HashToken(exchangeCode),
		UserID:           u.ID.String(),
		MFAVerified:      u.MFAVerified,
	}
	exchRaw, _ := json.Marshal(exchRec)
	if err := h.RDB.Set(r.Context(), qrExchangeKeyPrefix+challengeHash, exchRaw, qrExchangeTTL).Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "REDIS_ERROR", "Failed to store QR exchange code")
		return
	}

	st.Status = "approved"
	updatedRaw, _ := json.Marshal(st)
	if remaining < qrExchangeTTL {
		remaining = qrExchangeTTL
	}
	_ = h.RDB.Set(r.Context(), key, updatedRaw, remaining).Err()

	if h.Pool != nil {
		_, _ = h.Pool.Exec(r.Context(), `
			UPDATE qr_login_challenges
			SET status = 'approved', resolved_at = NOW(), approver_ip = $2
			WHERE challenge_id_hash = $1
		`, challengeHash, auth.ClientIP(r, h.Cfg.TrustedProxies))
	}

	now := time.Now().UTC()
	evtRaw, _ := json.Marshal(models.QREventPayload{
		Event:        "qr.approved",
		ChallengeID:  challengeID,
		Status:       "approved",
		ExchangeCode: exchangeCode,
		Timestamp:    &now,
	})
	_ = h.RDB.Publish(r.Context(), qrEventsChanPrefix+challengeHash, evtRaw).Err()

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventQRApproved, &u.ID, "qr:"+challengeHash[:16], map[string]any{
		"requester_ip": st.RequesterIP,
	})
	models.WriteJSON(w, http.StatusOK, models.QRStatusResponse{
		ChallengeID: challengeID,
		Status:      "approved",
	})
}

// PostQRReject handles POST /api/v1/auth/qr/reject.
func (h *Handler) PostQRReject(w http.ResponseWriter, r *http.Request) {
	if !h.qrEnabled() || h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "QR_LOGIN_DISABLED", "QR login is disabled")
		return
	}
	u, _ := auth.UserFromContext(r.Context())
	var req models.QRRejectRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	challengeID := strings.TrimSpace(req.ChallengeID)
	if challengeID == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "challenge_id is required")
		return
	}

	challengeHash := auth.HashToken(challengeID)
	key := qrRedisKeyPrefix + challengeHash
	raw, err := h.RDB.Get(r.Context(), key).Result()
	if err != nil || raw == "" {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge not found or expired")
		return
	}
	var st qrChallengeState
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "QR challenge invalid")
		return
	}
	if st.ApproverUserID != "" && st.ApproverUserID != u.ID.String() {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot reject a challenge scanned by another user")
		return
	}

	st.Status = "rejected"
	updatedRaw, _ := json.Marshal(st)
	_ = h.RDB.Set(r.Context(), key, updatedRaw, 30*time.Second).Err()
	_ = h.RDB.Del(r.Context(), qrExchangeKeyPrefix+challengeHash).Err()

	if h.Pool != nil {
		_, _ = h.Pool.Exec(r.Context(), `
			UPDATE qr_login_challenges
			SET status = 'rejected', approver_user_id = $2, resolved_at = NOW()
			WHERE challenge_id_hash = $1
		`, challengeHash, u.ID)
	}

	now := time.Now().UTC()
	evtRaw, _ := json.Marshal(models.QREventPayload{
		Event:       "qr.rejected",
		ChallengeID: challengeID,
		Status:      "rejected",
		Timestamp:   &now,
	})
	_ = h.RDB.Publish(r.Context(), qrEventsChanPrefix+challengeHash, evtRaw).Err()

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventQRRejected, &u.ID, "qr:"+challengeHash[:16], map[string]any{
		"requester_ip": st.RequesterIP,
	})
	models.WriteJSON(w, http.StatusOK, models.QRStatusResponse{
		ChallengeID: challengeID,
		Status:      "rejected",
	})
}

// PostQRExchange handles POST /api/v1/auth/qr/exchange.
func (h *Handler) PostQRExchange(w http.ResponseWriter, r *http.Request) {
	if !h.qrEnabled() || h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "QR_LOGIN_DISABLED", "QR login is disabled")
		return
	}
	var req models.QRExchangeRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	challengeID := strings.TrimSpace(req.ChallengeID)
	exchangeCode := strings.TrimSpace(req.ExchangeCode)
	if challengeID == "" || exchangeCode == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "challenge_id and exchange_code are required")
		return
	}

	challengeHash := auth.HashToken(challengeID)
	stateRaw, err := h.RDB.Get(r.Context(), qrRedisKeyPrefix+challengeHash).Result()
	if err != nil || stateRaw == "" {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_QR_EXCHANGE", "QR challenge expired or not found")
		return
	}
	var st qrChallengeState
	if err := json.Unmarshal([]byte(stateRaw), &st); err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_QR_EXCHANGE", "Invalid QR challenge state")
		return
	}

	clientType := h.normalizeClientType(req.ClientType)
	if clientType == "web" {
		initSecret := auth.ExtractQRInitSecret(r)
		if initSecret == "" || subtle.ConstantTimeCompare([]byte(auth.HashToken(initSecret)), []byte(st.InitSecretHash)) != 1 {
			models.WriteError(w, http.StatusForbidden, "QR_BINDING_INVALID", "Missing or invalid QR initiator cookie")
			return
		}
	}

	// Atomically consume single-use exchange code.
	exchRaw, err := h.RDB.GetDel(r.Context(), qrExchangeKeyPrefix+challengeHash).Result()
	if err != nil || exchRaw == "" {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_QR_EXCHANGE", "QR exchange code invalid or already used")
		return
	}
	var exchRec qrExchangeRecord
	if err := json.Unmarshal([]byte(exchRaw), &exchRec); err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_QR_EXCHANGE", "Invalid QR exchange payload")
		return
	}
	if subtle.ConstantTimeCompare([]byte(auth.HashToken(exchangeCode)), []byte(exchRec.ExchangeCodeHash)) != 1 {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_QR_EXCHANGE", "QR exchange code mismatch")
		return
	}

	userID, err := uuid.Parse(exchRec.UserID)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_QR_EXCHANGE", "Invalid approver user ID")
		return
	}
	user, err := h.loadUserByID(r.Context(), userID)
	if err != nil || !user.IsActive {
		models.WriteError(w, http.StatusForbidden, "ACCOUNT_INACTIVE", "Approver account is inactive")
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
		AuthMethod:  "qr",
		MFAVerified: exchRec.MFAVerified,
	})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit QR session")
		return
	}

	_ = h.RDB.Del(r.Context(), qrRedisKeyPrefix+challengeHash).Err()
	if h.Pool != nil {
		_, _ = h.Pool.Exec(r.Context(), `
			UPDATE qr_login_challenges SET status = 'exchanged', resolved_at = NOW()
			WHERE challenge_id_hash = $1
		`, challengeHash)
	}
	if clientType == "web" {
		auth.ClearQRInitCookie(w, h.Cfg.CookieSecure)
	}

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventLoginSuccess, &user.ID, "qr:"+challengeHash[:16], map[string]any{
		"auth_method": "qr",
		"client_type": clientType,
	})
	models.WriteJSON(w, http.StatusOK, authResp)
}
