package handlers

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

func (h *Handler) GetAdminSecuritySummary(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	idleSeconds := int(h.sessionIdleTimeout().Seconds())

	var summary models.SecuritySummary
	if err := h.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM user_sessions
		WHERE revoked_at IS NULL
		  AND absolute_expires_at > NOW()
		  AND last_active_at > NOW() - ($1 * INTERVAL '1 second')
	`, idleSeconds).Scan(&summary.ActiveSessionsCount); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count active sessions")
		return
	}

	if err := h.Pool.QueryRow(ctx, `
		SELECT
			COUNT(*) FILTER (WHERE event_type = 'LOGIN_FAILED' AND timestamp >= NOW() - INTERVAL '24 hours'),
			COUNT(*) FILTER (WHERE severity IN ('HIGH', 'CRITICAL') AND timestamp >= NOW() - INTERVAL '24 hours')
		FROM security_audit_logs
	`).Scan(&summary.FailedLogins24h, &summary.HighCriticalEvents24h); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query security audit counts")
		return
	}

	if err := h.Pool.QueryRow(ctx, `
		SELECT
			COUNT(*) FILTER (WHERE totp_enabled),
			COUNT(*),
			COUNT(*) FILTER (WHERE role = 'admin' AND NOT totp_enabled)
		FROM users
	`).Scan(&summary.UsersWith2FA, &summary.TotalUsers, &summary.AdminsWithout2FA); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query 2FA adoption counts")
		return
	}

	if h.Lockout != nil {
		if lockouts, err := h.Lockout.ListLockouts(ctx); err == nil {
			summary.ActiveLockoutsCount = len(lockouts)
		}
	}
	if h.Cfg != nil {
		summary.WebhookConfigured = strings.TrimSpace(h.Cfg.SecurityWebhookURL) != ""
		summary.ClamAVConfigured = h.Cfg.EnableAntivirus
	}

	models.WriteJSON(w, http.StatusOK, summary)
}

func (h *Handler) ListAdminAuditLogs(w http.ResponseWriter, r *http.Request) {
	limit, offset := parsePagination(r, 50, 200)
	filter, errMsg := parseAuditFilter(r)
	if errMsg != "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", errMsg)
		return
	}

	var total int64
	searchQuery, searchArgs := buildAuditLogsQuery(filter, limit, offset)
	rows, err := h.Pool.Query(r.Context(), searchQuery, searchArgs...)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query audit logs")
		return
	}
	defer rows.Close()

	items := make([]models.SecurityAuditLog, 0)
	for rows.Next() {
		var item models.SecurityAuditLog
		var metaRaw []byte
		if err := rows.Scan(
			&item.ID, &item.Timestamp, &item.Severity, &item.EventType, &item.ActorUserID, &item.ActorEmail,
			&item.TargetResource, &item.IPAddress, &item.UserAgent, &metaRaw, &total,
		); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan audit log")
			return
		}
		item.MetadataJSON = map[string]any{}
		if len(metaRaw) > 0 {
			_ = json.Unmarshal(metaRaw, &item.MetadataJSON)
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate audit logs")
		return
	}

	if len(items) == 0 && offset > 0 {
		countQuery, countArgs := buildAuditLogsCountQuery(filter)
		if err := h.Pool.QueryRow(r.Context(), countQuery, countArgs...).Scan(&total); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count audit logs")
			return
		}
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"pagination": models.PaginationMeta{
			Total:  total,
			Limit:  limit,
			Offset: offset,
		},
	})
}

func (h *Handler) ExportAdminAuditLogs(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "csv"
	}
	if format != "csv" && format != "json" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "format must be csv or json")
		return
	}

	filter, errMsg := parseAuditFilter(r)
	if errMsg != "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", errMsg)
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT l.id, l.timestamp, l.severity, l.event_type, l.actor_user_id, u.email,
		       l.target_resource, l.ip_address, l.user_agent, l.metadata_json
		FROM security_audit_logs l
		LEFT JOIN users u ON u.id = l.actor_user_id
		WHERE ($1 = '' OR l.event_type = $1)
		  AND ($2 = '' OR l.severity = $2)
		  AND ($3::uuid IS NULL OR l.actor_user_id = $3::uuid)
		  AND ($4::timestamptz IS NULL OR l.timestamp >= $4::timestamptz)
		  AND ($5::timestamptz IS NULL OR l.timestamp <= $5::timestamptz)
		ORDER BY l.timestamp DESC
		LIMIT 10000
	`, filter.eventType, filter.severity, filter.actorID, filter.from, filter.to)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to export audit logs")
		return
	}
	defer rows.Close()

	items := make([]models.SecurityAuditLog, 0)
	for rows.Next() {
		var item models.SecurityAuditLog
		var metaRaw []byte
		if err := rows.Scan(
			&item.ID, &item.Timestamp, &item.Severity, &item.EventType, &item.ActorUserID, &item.ActorEmail,
			&item.TargetResource, &item.IPAddress, &item.UserAgent, &metaRaw,
		); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan audit log")
			return
		}
		item.MetadataJSON = map[string]any{}
		if len(metaRaw) > 0 {
			_ = json.Unmarshal(metaRaw, &item.MetadataJSON)
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read audit logs")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "audit_logs:export", map[string]any{
		"format": format,
		"count":  len(items),
	})

	if format == "json" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="nexdrive-audit-logs.json"`)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(items)
		return
	}

	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="nexdrive-audit-logs.csv"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)

	cw := csv.NewWriter(w)
	_ = cw.Write([]string{
		"id", "timestamp", "severity", "event_type", "actor_user_id",
		"actor_email", "target_resource", "ip_address", "user_agent", "metadata_json",
	})
	for _, it := range items {
		actorUID := ""
		if it.ActorUserID != nil {
			actorUID = it.ActorUserID.String()
		}
		actorEmail := ""
		if it.ActorEmail != nil {
			actorEmail = *it.ActorEmail
		}
		metaBytes, _ := json.Marshal(it.MetadataJSON)
		_ = cw.Write([]string{
			it.ID.String(),
			it.Timestamp.UTC().Format(time.RFC3339),
			it.Severity,
			it.EventType,
			actorUID,
			sanitizeCSVCell(actorEmail),
			sanitizeCSVCell(it.TargetResource),
			sanitizeCSVCell(it.IPAddress),
			sanitizeCSVCell(it.UserAgent),
			sanitizeCSVCell(string(metaBytes)),
		})
	}
	cw.Flush()
}

func (h *Handler) ListAdminLockouts(w http.ResponseWriter, r *http.Request) {
	if h.Lockout == nil {
		models.WriteJSON(w, http.StatusOK, map[string]any{"items": []security.LockoutRecord{}})
		return
	}
	items, err := h.Lockout.ListLockouts(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "REDIS_ERROR", "Failed to list lockouts")
		return
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) PostAdminUnlock(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	var req models.AdminUnlockRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	scope := strings.ToLower(strings.TrimSpace(req.Scope))
	target := strings.TrimSpace(req.Target)
	var cleared int64
	var err error

	if h.Lockout != nil {
		switch scope {
		case "user":
			if target == "" {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "target email is required for scope=user")
				return
			}
			cleared, err = h.Lockout.UnlockUser(r.Context(), target)
		case "ip":
			if target == "" || net.ParseIP(target) == nil {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "valid target IP address is required for scope=ip")
				return
			}
			cleared, err = h.Lockout.UnlockIP(r.Context(), target)
		case "all":
			cleared, err = h.Lockout.UnlockAll(r.Context())
		default:
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "scope must be user, ip, or all")
			return
		}
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "REDIS_ERROR", "Failed to clear lockouts")
			return
		}
	} else if scope != "user" && scope != "ip" && scope != "all" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "scope must be user, ip, or all")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventAccountUnlocked, &actor.ID, fmt.Sprintf("lockout:%s:%s", scope, target), map[string]any{
		"scope":   scope,
		"target":  target,
		"cleared": cleared,
	})
	models.WriteJSON(w, http.StatusOK, map[string]any{"cleared": cleared})
}

type auditLogFilter struct {
	eventType string
	severity  string
	actorID   *uuid.UUID
	from      *time.Time
	to        *time.Time
	q         string
}

func parseAuditFilter(r *http.Request) (auditLogFilter, string) {
	q := r.URL.Query()
	var f auditLogFilter
	f.eventType = strings.TrimSpace(q.Get("event_type"))
	f.severity = strings.ToUpper(strings.TrimSpace(q.Get("severity")))
	f.q = strings.TrimSpace(q.Get("q"))

	if f.severity != "" {
		switch f.severity {
		case "INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL":
		default:
			return f, "severity must be INFO, LOW, MEDIUM, HIGH, or CRITICAL"
		}
	}

	if rawActor := strings.TrimSpace(q.Get("actor_user_id")); rawActor != "" {
		parsed, err := uuid.Parse(rawActor)
		if err != nil {
			return f, "actor_user_id must be a valid UUID"
		}
		f.actorID = &parsed
	}
	if rawFrom := strings.TrimSpace(q.Get("from")); rawFrom != "" {
		t, err := time.Parse(time.RFC3339, rawFrom)
		if err != nil {
			return f, "from must be a valid RFC3339 timestamp"
		}
		f.from = &t
	}
	if rawTo := strings.TrimSpace(q.Get("to")); rawTo != "" {
		t, err := time.Parse(time.RFC3339, rawTo)
		if err != nil {
			return f, "to must be a valid RFC3339 timestamp"
		}
		f.to = &t
	}
	return f, ""
}

func buildAuditLogsQuery(filter auditLogFilter, limit, offset int) (string, []any) {
	if filter.q == "" {
		return `
			SELECT l.id, l.timestamp, l.severity, l.event_type, l.actor_user_id, u.email,
			       l.target_resource, l.ip_address, l.user_agent, l.metadata_json,
			       COUNT(*) OVER() AS total_count
			FROM security_audit_logs l
			LEFT JOIN users u ON u.id = l.actor_user_id
			WHERE ($1 = '' OR l.event_type = $1)
			  AND ($2 = '' OR l.severity = $2)
			  AND ($3::uuid IS NULL OR l.actor_user_id = $3::uuid)
			  AND ($4::timestamptz IS NULL OR l.timestamp >= $4::timestamptz)
			  AND ($5::timestamptz IS NULL OR l.timestamp <= $5::timestamptz)
			ORDER BY l.timestamp DESC
			LIMIT $6 OFFSET $7
		`, []any{filter.eventType, filter.severity, filter.actorID, filter.from, filter.to, limit, offset}
	}
	return `
		SELECT l.id, l.timestamp, l.severity, l.event_type, l.actor_user_id, u.email,
		       l.target_resource, l.ip_address, l.user_agent, l.metadata_json,
		       COUNT(*) OVER() AS total_count
		FROM security_audit_logs l
		LEFT JOIN users u ON u.id = l.actor_user_id
		WHERE ($1 = '' OR l.event_type = $1)
		  AND ($2 = '' OR l.severity = $2)
		  AND ($3::uuid IS NULL OR l.actor_user_id = $3::uuid)
		  AND ($4::timestamptz IS NULL OR l.timestamp >= $4::timestamptz)
		  AND ($5::timestamptz IS NULL OR l.timestamp <= $5::timestamptz)
		  AND (l.event_type ILIKE '%' || $6 || '%'
		       OR l.target_resource ILIKE '%' || $6 || '%'
		       OR l.ip_address ILIKE '%' || $6 || '%'
		       OR COALESCE(u.email, '') ILIKE '%' || $6 || '%'
		       OR l.metadata_json::text ILIKE '%' || $6 || '%')
		ORDER BY l.timestamp DESC
		LIMIT $7 OFFSET $8
	`, []any{filter.eventType, filter.severity, filter.actorID, filter.from, filter.to, filter.q, limit, offset}
}

func buildAuditLogsCountQuery(filter auditLogFilter) (string, []any) {
	if filter.q == "" {
		return `
			SELECT COUNT(*)
			FROM security_audit_logs l
			WHERE ($1 = '' OR l.event_type = $1)
			  AND ($2 = '' OR l.severity = $2)
			  AND ($3::uuid IS NULL OR l.actor_user_id = $3::uuid)
			  AND ($4::timestamptz IS NULL OR l.timestamp >= $4::timestamptz)
			  AND ($5::timestamptz IS NULL OR l.timestamp <= $5::timestamptz)
		`, []any{filter.eventType, filter.severity, filter.actorID, filter.from, filter.to}
	}
	return `
		SELECT COUNT(*)
		FROM security_audit_logs l
		LEFT JOIN users u ON u.id = l.actor_user_id
		WHERE ($1 = '' OR l.event_type = $1)
		  AND ($2 = '' OR l.severity = $2)
		  AND ($3::uuid IS NULL OR l.actor_user_id = $3::uuid)
		  AND ($4::timestamptz IS NULL OR l.timestamp >= $4::timestamptz)
		  AND ($5::timestamptz IS NULL OR l.timestamp <= $5::timestamptz)
		  AND (l.event_type ILIKE '%' || $6 || '%'
		       OR l.target_resource ILIKE '%' || $6 || '%'
		       OR l.ip_address ILIKE '%' || $6 || '%'
		       OR COALESCE(u.email, '') ILIKE '%' || $6 || '%'
		       OR l.metadata_json::text ILIKE '%' || $6 || '%')
	`, []any{filter.eventType, filter.severity, filter.actorID, filter.from, filter.to, filter.q}
}

func sanitizeCSVCell(v string) string {
	if v == "" {
		return v
	}
	switch v[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + v
	default:
		return v
	}
}
