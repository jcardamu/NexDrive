package handlers

import (
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
)

// RegisterMobileDevice handles POST /api/v1/mobile/devices.
func (h *Handler) RegisterMobileDevice(w http.ResponseWriter, r *http.Request) {
	if h.Cfg != nil && !h.Cfg.EnableMobileAPI {
		models.WriteError(w, http.StatusServiceUnavailable, "MOBILE_API_DISABLED", "Mobile API is disabled on this server")
		return
	}
	u, _ := auth.UserFromContext(r.Context())

	var req models.RegisterDeviceRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	platform := strings.ToLower(strings.TrimSpace(req.Platform))
	if platform != "android" && platform != "ios" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "platform must be android or ios")
		return
	}
	deviceName := strings.TrimSpace(req.DeviceName)
	if len(deviceName) > 120 {
		deviceName = deviceName[:120]
	}
	appVersion := strings.TrimSpace(req.AppVersion)
	if len(appVersion) > 40 {
		appVersion = appVersion[:40]
	}
	var pushToken *string
	if req.PushToken != nil {
		pt := strings.TrimSpace(*req.PushToken)
		if len(pt) > 512 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "push_token exceeds maximum length")
			return
		}
		if pt != "" {
			pushToken = &pt
		}
	}

	var existingID uuid.UUID
	err := h.Pool.QueryRow(r.Context(), `
		SELECT id FROM device_tokens
		WHERE user_id = $1 AND session_id = $2
		LIMIT 1
	`, u.ID, u.SessionID).Scan(&existingID)

	var dev models.DeviceToken
	if err == nil && existingID != uuid.Nil {
		err = h.Pool.QueryRow(r.Context(), `
			UPDATE device_tokens
			SET platform = $2, device_name = $3, app_version = $4, push_token = $5, last_seen_at = NOW()
			WHERE id = $1
			RETURNING id, user_id, session_id, platform, device_name, app_version, push_token, last_seen_at, created_at
		`, existingID, platform, deviceName, appVersion, pushToken).Scan(
			&dev.ID, &dev.UserID, &dev.SessionID, &dev.Platform, &dev.DeviceName,
			&dev.AppVersion, &dev.PushToken, &dev.LastSeenAt, &dev.CreatedAt,
		)
	} else {
		newID := uuid.New()
		err = h.Pool.QueryRow(r.Context(), `
			INSERT INTO device_tokens (id, user_id, session_id, platform, device_name, app_version, push_token, last_seen_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
			RETURNING id, user_id, session_id, platform, device_name, app_version, push_token, last_seen_at, created_at
		`, newID, u.ID, u.SessionID, platform, deviceName, appVersion, pushToken).Scan(
			&dev.ID, &dev.UserID, &dev.SessionID, &dev.Platform, &dev.DeviceName,
			&dev.AppVersion, &dev.PushToken, &dev.LastSeenAt, &dev.CreatedAt,
		)
	}
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to register mobile device")
		return
	}

	models.WriteJSON(w, http.StatusCreated, dev)
}

// DeleteMobileDevice handles DELETE /api/v1/mobile/devices/{id}.
func (h *Handler) DeleteMobileDevice(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	id, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	tag, err := h.Pool.Exec(r.Context(), `
		DELETE FROM device_tokens WHERE id = $1 AND user_id = $2
	`, id, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete mobile device")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Mobile device not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
