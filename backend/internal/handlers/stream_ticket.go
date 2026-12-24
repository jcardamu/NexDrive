package handlers

import (
	"net/http"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
)

// PostAuthStreamTicket handles POST /api/v1/auth/stream-ticket.
// Requires a fully authenticated (and MFA-verified when mandatory) session.
// Returns a short-lived opaque base64url ticket (5m TTL) stored in Redis strictly as SHA-256 -> {user_id, session_id}.
func (h *Handler) PostAuthStreamTicket(w http.ResponseWriter, r *http.Request) {
	u, ok := auth.UserFromContext(r.Context())
	if !ok || u.ID == uuid.Nil || u.SessionID == uuid.Nil {
		models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required")
		return
	}
	if h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "STREAM_TICKET_UNAVAILABLE", "Stream ticket service is unavailable")
		return
	}

	ticket, expiresIn, err := auth.IssueStreamTicket(r.Context(), h.RDB, u.ID, u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STREAM_TICKET_ERROR", "Failed to issue stream ticket")
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	models.WriteJSON(w, http.StatusOK, models.StreamTicketResponse{
		Ticket:    ticket,
		ExpiresIn: expiresIn,
	})
}
