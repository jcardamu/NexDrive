package handlers

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

var serverStartTime = time.Now().UTC()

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

	h.enrichAuditLogs(r.Context(), items)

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

	h.enrichAuditLogs(r.Context(), items)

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
		targetDisplay := it.TargetResource
		if it.TargetLabel != "" && (targetDisplay == "transfer:move" || targetDisplay == "transfer:copy" || auditUUIDRe.MatchString(targetDisplay)) {
			targetDisplay = it.TargetLabel
		}
		metaBytes, _ := json.Marshal(it.MetadataJSON)
		_ = cw.Write([]string{
			it.ID.String(),
			it.Timestamp.UTC().Format(time.RFC3339),
			it.Severity,
			it.EventType,
			actorUID,
			sanitizeCSVCell(actorEmail),
			sanitizeCSVCell(targetDisplay),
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

// resolveGeoLocation classifies an IP address as local/private network.
// Public IPs return empty string when no GeoIP database is configured.
func resolveGeoLocation(rawIP string) string {
	s := strings.TrimSpace(rawIP)
	if s == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	s = strings.Trim(s, "[]")
	ip := net.ParseIP(s)
	if ip == nil {
		return ""
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
		return "Red local"
	}
	return ""
}

func formatAuditTargetLabel(tr string) string {
	switch {
	case tr == "auth_settings":
		return "Ajustes de autenticación"
	case tr == "config:google":
		return "Configuración OAuth (Google)"
	case tr == "config:github":
		return "Configuración OAuth (GitHub)"
	case tr == "webhook_config":
		return "Configuración de alertas Webhook"
	case tr == "system_settings:bg_remover":
		return "Ajustes del módulo IA Fondo"
	case tr == "bg_remove:copy":
		return "Eliminación de fondo IA (copias)"
	case tr == "bg_remove:new_version":
		return "Eliminación de fondo IA (nueva versión)"
	case strings.HasPrefix(tr, "qr:"):
		return "Sesión QR móvil"
	default:
		return ""
	}
}

var auditUUIDRe = regexp.MustCompile(`(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)

func extractAuditStringSlice(meta map[string]any, key string) []string {
	if len(meta) == 0 {
		return nil
	}
	raw, ok := meta[key]
	if !ok || raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case []string:
		return v
	case []any:
		out := make([]string, 0, len(v))
		for _, elem := range v {
			if s, ok := elem.(string); ok {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

var adminActionLabels = map[string]string{
	"admin_delete_user":     "Eliminar usuario",
	"admin_create_user":     "Crear usuario",
	"admin_update_user":     "Actualizar usuario",
	"admin_update_settings": "Actualizar configuración",
	"admin_update_oauth":    "Actualizar configuración OAuth",
	"admin_unlock":          "Desbloquear cuenta",
	"admin_retry_job":       "Reintentar tarea",
	"admin_delete_job":        "Eliminar tarea",
	"admin_backup":            "Copia de seguridad del sistema",
	"admin_update_bg_remover": "Actualizar módulo IA Fondo",
	"admin_sleep_bg_remover":  "Poner en reposo motor IA Fondo",
}

func extractAuditIntField(meta map[string]any, key string) int {
	if len(meta) == 0 {
		return 0
	}
	raw, ok := meta[key]
	if !ok || raw == nil {
		return 0
	}
	switch v := raw.(type) {
	case int:
		return v
	case int64:
		return int(v)
	case float64:
		return int(v)
	default:
		return 0
	}
}

func deriveAuditFallbackFromMetadata(meta map[string]any) string {
	actionRaw := extractStringField(meta, "action")
	emailRaw := extractStringField(meta, "email")
	if translated, ok := adminActionLabels[strings.ToLower(strings.TrimSpace(actionRaw))]; ok {
		if emailRaw != "" && !auditUUIDRe.MatchString(emailRaw) {
			return fmt.Sprintf("%s (%s)", translated, emailRaw)
		}
		return translated
	}
	for _, key := range []string{"email", "name", "target_folder", "filename", "action"} {
		s := extractStringField(meta, key)
		if s != "" && !auditUUIDRe.MatchString(s) {
			return s
		}
	}
	return ""
}

func fallbackAuditTargetLabel(tr string) string {
	switch {
	case strings.HasPrefix(tr, "user:"):
		return "Usuario eliminado"
	case strings.HasPrefix(tr, "node:"):
		return "Archivo eliminado"
	case strings.HasPrefix(tr, "public_link:"):
		return "Enlace público"
	case strings.HasPrefix(tr, "session:"):
		return "Sesión"
	case strings.HasPrefix(tr, "job:"):
		return "Tarea"
	case tr == "transfer:move":
		return "Transferencia (mover)"
	case tr == "transfer:copy":
		return "Transferencia (copiar)"
	default:
		return "Recurso del sistema"
	}
}

func formatBgRemoveAuditTarget(targetResource string, meta map[string]any) string {
	saveMode := strings.ToLower(strings.TrimSpace(extractStringField(meta, "save_mode")))
	if saveMode == "" {
		saveMode = strings.TrimPrefix(targetResource, "bg_remove:")
	}
	modeLabel := "copia"
	if saveMode == "new_version" {
		modeLabel = "nueva versión"
	}
	fileNames := extractAuditStringSlice(meta, "file_names")
	cleanNames := make([]string, 0, len(fileNames))
	for _, fn := range fileNames {
		trimmed := strings.TrimSpace(fn)
		if trimmed != "" && !auditUUIDRe.MatchString(trimmed) {
			cleanNames = append(cleanNames, trimmed)
		}
	}
	if len(cleanNames) == 1 {
		return fmt.Sprintf("Fondo eliminado (%s): %s", modeLabel, cleanNames[0])
	}
	if len(cleanNames) > 1 {
		return fmt.Sprintf("Fondo eliminado (%s): %d imágenes (%s, ...)", modeLabel, len(cleanNames), cleanNames[0])
	}
	if count := extractAuditIntField(meta, "succeeded_count"); count > 0 {
		return fmt.Sprintf("Fondo eliminado (%s): %d imágenes", modeLabel, count)
	}
	return fmt.Sprintf("Eliminación de fondo IA (%s)", modeLabel)
}

func (h *Handler) enrichAuditLogs(ctx context.Context, items []models.SecurityAuditLog) {
	if len(items) == 0 {
		return
	}

	userIDSet := make(map[uuid.UUID]struct{})
	nodeIDSet := make(map[uuid.UUID]struct{})
	linkIDSet := make(map[uuid.UUID]struct{})

	for i := range items {
		items[i].GeoLocation = resolveGeoLocation(items[i].IPAddress)
		tr := strings.TrimSpace(items[i].TargetResource)
		if items[i].EventType == security.EventImageBgRemoved {
			items[i].TargetLabel = formatBgRemoveAuditTarget(tr, items[i].MetadataJSON)
			continue
		}
		if label := formatAuditTargetLabel(tr); label != "" {
			items[i].TargetLabel = label
			continue
		}
		if items[i].EventType == security.EventNodesTransferred {
			if tr == "transfer:move" || tr == "transfer:copy" {
				op := extractStringField(items[i].MetadataJSON, "operation")
				if op == "" {
					op = strings.TrimPrefix(tr, "transfer:")
				}
				targetFolder := extractStringField(items[i].MetadataJSON, "target_folder")
				fileNames := extractAuditStringSlice(items[i].MetadataJSON, "file_names")
				merged := extractAuditIntField(items[i].MetadataJSON, "merged")
				items[i].TargetLabel = formatTransferAuditTargetWithMerge(op, targetFolder, fileNames, merged)
				continue
			}
			if tr != "" && !auditUUIDRe.MatchString(tr) {
				items[i].TargetLabel = tr
				continue
			}
		}
		switch {
		case strings.HasPrefix(tr, "user:"):
			rest := strings.TrimPrefix(tr, "user:")
			if uid, err := uuid.Parse(rest); err == nil {
				userIDSet[uid] = struct{}{}
			} else if strings.Contains(rest, "@") && !auditUUIDRe.MatchString(rest) {
				items[i].TargetLabel = rest
			}
		case strings.HasPrefix(tr, "node:"):
			if nid, err := uuid.Parse(strings.TrimPrefix(tr, "node:")); err == nil {
				nodeIDSet[nid] = struct{}{}
			}
		case strings.HasPrefix(tr, "public_link:"):
			if lid, err := uuid.Parse(strings.TrimPrefix(tr, "public_link:")); err == nil {
				linkIDSet[lid] = struct{}{}
			}
		}
	}

	userLabels := make(map[uuid.UUID]string, len(userIDSet))
	nodeLabels := make(map[uuid.UUID]string, len(nodeIDSet))
	linkLabels := make(map[uuid.UUID]string, len(linkIDSet))

	if h.Pool != nil {
		if len(userIDSet) > 0 {
			ids := make([]uuid.UUID, 0, len(userIDSet))
			for id := range userIDSet {
				ids = append(ids, id)
			}
			if rows, err := h.Pool.Query(ctx, `SELECT id, email FROM users WHERE id = ANY($1)`, ids); err == nil {
				for rows.Next() {
					var id uuid.UUID
					var email string
					if err := rows.Scan(&id, &email); err == nil {
						userLabels[id] = email
					}
				}
				rows.Close()
			}
		}

		if len(nodeIDSet) > 0 {
			ids := make([]uuid.UUID, 0, len(nodeIDSet))
			for id := range nodeIDSet {
				ids = append(ids, id)
			}
			if rows, err := h.Pool.Query(ctx, `SELECT id, name FROM nodes WHERE id = ANY($1)`, ids); err == nil {
				for rows.Next() {
					var id uuid.UUID
					var name string
					if err := rows.Scan(&id, &name); err == nil {
						nodeLabels[id] = name
					}
				}
				rows.Close()
			}
		}

		if len(linkIDSet) > 0 {
			ids := make([]uuid.UUID, 0, len(linkIDSet))
			for id := range linkIDSet {
				ids = append(ids, id)
			}
			if rows, err := h.Pool.Query(ctx, `
				SELECT pl.id, n.name
				FROM public_links pl
				JOIN nodes n ON n.id = pl.node_id
				WHERE pl.id = ANY($1)
			`, ids); err == nil {
				for rows.Next() {
					var id uuid.UUID
					var name string
					if err := rows.Scan(&id, &name); err == nil {
						linkLabels[id] = name
					}
				}
				rows.Close()
			}
		}
	}

	for i := range items {
		if items[i].TargetLabel != "" {
			continue
		}
		tr := strings.TrimSpace(items[i].TargetResource)
		switch {
		case strings.HasPrefix(tr, "user:"):
			if uid, err := uuid.Parse(strings.TrimPrefix(tr, "user:")); err == nil {
				items[i].TargetLabel = userLabels[uid]
			}
		case strings.HasPrefix(tr, "node:"):
			if nid, err := uuid.Parse(strings.TrimPrefix(tr, "node:")); err == nil {
				items[i].TargetLabel = nodeLabels[nid]
			}
		case strings.HasPrefix(tr, "public_link:"):
			if lid, err := uuid.Parse(strings.TrimPrefix(tr, "public_link:")); err == nil {
				items[i].TargetLabel = linkLabels[lid]
			}
		}
		if items[i].TargetLabel == "" {
			if metaLabel := deriveAuditFallbackFromMetadata(items[i].MetadataJSON); metaLabel != "" {
				items[i].TargetLabel = metaLabel
			} else if tr != "" &&
				!auditUUIDRe.MatchString(tr) &&
				!strings.HasPrefix(tr, "user:") &&
				!strings.HasPrefix(tr, "node:") &&
				!strings.HasPrefix(tr, "public_link:") &&
				!strings.HasPrefix(tr, "session:") &&
				!strings.HasPrefix(tr, "job:") &&
				tr != "transfer:move" &&
				tr != "transfer:copy" {
				items[i].TargetLabel = tr
			} else {
				items[i].TargetLabel = fallbackAuditTargetLabel(tr)
			}
		}
	}
}

// ListAdminJobs handles GET /api/v1/admin/jobs (filterable by status and type, paginated).
func (h *Handler) ListAdminJobs(w http.ResponseWriter, r *http.Request) {
	limit, offset := parsePagination(r, 50, 200)
	statusFilter := strings.TrimSpace(r.URL.Query().Get("status"))
	typeFilter := strings.TrimSpace(r.URL.Query().Get("type"))

	var total int64
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*)
		FROM background_jobs
		WHERE ($1 = '' OR status = $1)
		  AND ($2 = '' OR type = $2)
	`, statusFilter, typeFilter).Scan(&total); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count jobs")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, user_id, type, status, progress, input_node_id, output_node_id, payload_json, result_json, error, created_at, updated_at
		FROM background_jobs
		WHERE ($1 = '' OR status = $1)
		  AND ($2 = '' OR type = $2)
		ORDER BY created_at DESC
		LIMIT $3 OFFSET $4
	`, statusFilter, typeFilter, limit, offset)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list jobs")
		return
	}
	defer rows.Close()

	items := make([]models.BackgroundJob, 0)
	for rows.Next() {
		j, err := scanJobRow(rows)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan job")
			return
		}
		items = append(items, j)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate jobs")
		return
	}

	h.enrichJobs(r.Context(), items)

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"pagination": models.PaginationMeta{
			Total:  total,
			Limit:  limit,
			Offset: offset,
		},
	})
}

// ClearCompletedAdminJobs handles DELETE /api/v1/admin/jobs/completed.
func (h *Handler) ClearCompletedAdminJobs(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	tag, err := h.Pool.Exec(r.Context(), `
		DELETE FROM background_jobs
		WHERE status IN ('completed', 'cancelled')
	`)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to clear completed jobs")
		return
	}
	deleted := tag.RowsAffected()
	if deleted > 0 {
		h.auditLog(r.Context(), r, security.SeverityLow, security.EventAdminAction, &actor.ID, "jobs:completed", map[string]any{
			"action":  "clear_completed_jobs",
			"deleted": deleted,
		})
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"deleted": deleted})
}

// RetryAdminJob handles POST /api/v1/admin/jobs/{id}/retry.
func (h *Handler) RetryAdminJob(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	jobID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var status string
	err := h.Pool.QueryRow(r.Context(), `SELECT status FROM background_jobs WHERE id = $1`, jobID).Scan(&status)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Job not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load job")
		return
	}
	if status != "failed" && status != "cancelled" {
		models.WriteError(w, http.StatusConflict, "JOB_NOT_RETRYABLE", "Only failed or cancelled jobs can be retried")
		return
	}

	row := h.Pool.QueryRow(r.Context(), `
		UPDATE background_jobs
		SET status = 'queued', progress = 0, error = NULL, updated_at = NOW()
		WHERE id = $1
		RETURNING id, user_id, type, status, progress, input_node_id, output_node_id, payload_json, result_json, error, created_at, updated_at
	`, jobID)
	j, err := scanJobRow(row)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to reset job status")
		return
	}

	if h.Jobs != nil {
		if err := h.Jobs.EnqueueProcessorJob(r.Context(), jobID); err != nil {
			_, _ = h.Pool.Exec(r.Context(), `UPDATE background_jobs SET status = 'failed', error = $2, updated_at = NOW() WHERE id = $1`, jobID, err.Error())
			models.WriteError(w, http.StatusInternalServerError, "QUEUE_ERROR", "Failed to re-enqueue job")
			return
		}
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "job:"+jobID.String(), map[string]any{
		"action":   "retry_job",
		"job_type": j.Type,
	})
	models.WriteJSON(w, http.StatusOK, j)
}

func isAdminJobDeletable(status string) bool {
	return status != "running"
}

// DeleteAdminJob handles DELETE /api/v1/admin/jobs/{id}.
func (h *Handler) DeleteAdminJob(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	jobID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var status, jobType string
	err := h.Pool.QueryRow(r.Context(), `SELECT status, type FROM background_jobs WHERE id = $1`, jobID).Scan(&status, &jobType)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Job not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load job")
		return
	}
	if !isAdminJobDeletable(status) {
		models.WriteError(w, http.StatusConflict, "JOB_RUNNING", "No se puede eliminar una tarea en ejecución")
		return
	}

	tag, err := h.Pool.Exec(r.Context(), `DELETE FROM background_jobs WHERE id = $1 AND status <> 'running'`, jobID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete job")
		return
	}
	if tag.RowsAffected() == 0 {
		var curStatus string
		if qErr := h.Pool.QueryRow(r.Context(), `SELECT status FROM background_jobs WHERE id = $1`, jobID).Scan(&curStatus); qErr == nil && !isAdminJobDeletable(curStatus) {
			models.WriteError(w, http.StatusConflict, "JOB_RUNNING", "No se puede eliminar una tarea en ejecución")
			return
		}
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Job not found")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventAdminAction, &actor.ID, "job:"+jobID.String(), map[string]any{
		"action":   "delete_job",
		"job_type": jobType,
		"status":   status,
	})
	w.WriteHeader(http.StatusNoContent)
}

// GetAdminSystemMetrics handles GET /api/v1/admin/system-metrics.
func (h *Handler) GetAdminSystemMetrics(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)

	metrics := models.AdminSystemMetrics{
		UptimeSeconds:    int64(time.Since(serverStartTime).Seconds()),
		GoVersion:        runtime.Version(),
		NumGoroutine:     runtime.NumGoroutine(),
		MemoryAllocBytes: ms.Alloc,
		MemorySysBytes:   ms.Sys,
		DBStatus:         "error",
		RedisStatus:      "error",
		ClamAVStatus:     "disabled",
		GotenbergStatus:  "disabled",
		OCRStatus:        "disabled",
		BGRemoverStatus:  h.buildBGRemoverStatus(ctx).Status,
		CollectedAt:      time.Now().UTC(),
	}

	if h.Cfg != nil {
		if h.Cfg.EnableAntivirus {
			metrics.ClamAVStatus = "configured"
		}
		if strings.TrimSpace(h.Cfg.GotenbergURL) != "" {
			metrics.GotenbergStatus = "configured"
		}
		if h.Cfg.EnableOCR {
			metrics.OCRStatus = "enabled"
		}
		if dir := strings.TrimSpace(h.Cfg.StorageDir); dir != "" {
			var fs syscall.Statfs_t
			if err := syscall.Statfs(dir, &fs); err == nil {
				total := fs.Blocks * uint64(fs.Bsize)
				free := fs.Bavail * uint64(fs.Bsize)
				metrics.DiskTotalBytes = total
				metrics.DiskFreeBytes = free
				if total >= free {
					metrics.DiskUsedBytes = total - free
				}
			}
		}
	}

	if h.Pool != nil {
		stat := h.Pool.Stat()
		metrics.DBConnections = int(stat.TotalConns())
		if err := h.Pool.Ping(ctx); err == nil {
			metrics.DBStatus = "ok"
		}
		_ = h.Pool.QueryRow(ctx, `
			SELECT
				COUNT(*) FILTER (WHERE status = 'queued'),
				COUNT(*) FILTER (WHERE status = 'running'),
				COUNT(*) FILTER (WHERE status = 'failed')
			FROM background_jobs
		`).Scan(&metrics.JobsPending, &metrics.JobsRunning, &metrics.JobsFailed)
	}

	if h.RDB != nil {
		if err := h.RDB.Ping(ctx).Err(); err == nil {
			metrics.RedisStatus = "ok"
			if info, iErr := h.RDB.Info(ctx, "memory").Result(); iErr == nil {
				for _, line := range strings.Split(info, "\n") {
					line = strings.TrimSpace(line)
					if strings.HasPrefix(line, "used_memory:") {
						if val, pErr := strconv.ParseInt(strings.TrimPrefix(line, "used_memory:"), 10, 64); pErr == nil {
							metrics.RedisMemoryBytes = val
						}
						break
					}
				}
			}
		}
	}

	models.WriteJSON(w, http.StatusOK, metrics)
}

// PostAdminBackup handles POST /api/v1/admin/backup (Sudo Mode required).
// Streams a structured JSON metadata snapshot of non-secret tables.
func (h *Handler) PostAdminBackup(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	sudoOK, err := h.requireSudoMode(r.Context(), actor.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to verify sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	ctx := r.Context()
	snapshot := map[string]any{
		"generated_at": time.Now().UTC().Format(time.RFC3339),
		"version":      "nexdrive-backup-v1",
	}

	queryRowsAsMaps := func(sql string) ([]map[string]any, error) {
		rows, err := h.Pool.Query(ctx, sql)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		descs := rows.FieldDescriptions()
		out := make([]map[string]any, 0)
		for rows.Next() {
			vals, err := rows.Values()
			if err != nil {
				return nil, err
			}
			m := make(map[string]any, len(descs))
			for i, d := range descs {
				m[string(d.Name)] = vals[i]
			}
			out = append(out, m)
		}
		return out, rows.Err()
	}

	tables := []struct {
		key string
		sql string
	}{
		{
			key: "users",
			sql: `SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at FROM users ORDER BY created_at ASC`,
		},
		{
			key: "spaces",
			sql: `SELECT id, name, slug, type, owner_id, storage_quota_bytes, storage_used_bytes, created_at, updated_at FROM spaces ORDER BY created_at ASC`,
		},
		{
			key: "nodes",
			sql: `SELECT id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, current_version_id, thumbnail_status, scan_status, is_vault, created_by, trashed_at, trashed_by, original_parent_id, original_path, created_at, updated_at FROM nodes ORDER BY created_at ASC`,
		},
		{
			key: "tags",
			sql: `SELECT id, user_id, name, color, created_at FROM tags ORDER BY created_at ASC`,
		},
		{
			key: "node_tags",
			sql: `SELECT node_id, tag_id, created_at FROM node_tags ORDER BY created_at ASC`,
		},
		{
			key: "node_shares",
			sql: `SELECT id, node_id, shared_by, shared_with_user_id, permission, created_at FROM node_shares ORDER BY created_at ASC`,
		},
		{
			key: "system_settings",
			sql: `SELECT id, registration_open, default_quota_bytes, max_upload_chunk_mb, trash_retention_days, require_2fa_for_admins, require_2fa_for_all, public_link_max_ttl_days, public_link_require_password, webhook_url, webhook_format, webhook_chat_id, updated_at FROM system_settings ORDER BY id ASC`,
		},
	}

	for _, t := range tables {
		rows, qErr := queryRowsAsMaps(t.sql)
		if qErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", fmt.Sprintf("Failed to snapshot %s", t.key))
			return
		}
		snapshot[t.key] = rows
	}

	h.auditLog(ctx, r, security.SeverityHigh, security.EventAdminAction, &actor.ID, "system:backup", map[string]any{
		"action": "metadata_backup_export",
	})

	filename := fmt.Sprintf("nexdrive-backup-%s.json", time.Now().UTC().Format("20060102-150405"))
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(snapshot)
}

func (h *Handler) loadEffectiveWebhookConfig(ctx context.Context) (settings models.AdminWebhookSettings, plainToken string, err error) {
	var dbURL, dbFmt, dbTokEnc, dbChat *string
	qErr := h.Pool.QueryRow(ctx, `
		SELECT webhook_url, webhook_format, webhook_token_enc, webhook_chat_id
		FROM system_settings WHERE id = 1
	`).Scan(&dbURL, &dbFmt, &dbTokEnc, &dbChat)
	if qErr != nil && !errors.Is(qErr, pgx.ErrNoRows) {
		return settings, "", qErr
	}

	settings.Format = "generic"
	settings.Source = "none"

	if dbURL != nil && strings.TrimSpace(*dbURL) != "" {
		settings.WebhookURL = strings.TrimSpace(*dbURL)
		settings.Source = "db"
		if dbFmt != nil && strings.TrimSpace(*dbFmt) != "" {
			settings.Format = strings.ToLower(strings.TrimSpace(*dbFmt))
		}
		if dbChat != nil {
			settings.ChatID = strings.TrimSpace(*dbChat)
		}
		if dbTokEnc != nil && strings.TrimSpace(*dbTokEnc) != "" {
			settings.HasToken = true
			if h.Crypto != nil {
				if dec, dErr := h.Crypto.DecryptAESGCM(strings.TrimSpace(*dbTokEnc)); dErr == nil {
					plainToken = string(dec)
				}
			}
		}
		settings.Configured = true
		return settings, plainToken, nil
	}

	if h.Cfg != nil && strings.TrimSpace(h.Cfg.SecurityWebhookURL) != "" {
		settings.WebhookURL = strings.TrimSpace(h.Cfg.SecurityWebhookURL)
		if f := strings.ToLower(strings.TrimSpace(h.Cfg.SecurityWebhookFormat)); f != "" {
			settings.Format = f
		}
		settings.ChatID = strings.TrimSpace(h.Cfg.SecurityWebhookChatID)
		plainToken = strings.TrimSpace(h.Cfg.SecurityWebhookToken)
		settings.HasToken = plainToken != ""
		settings.Source = "env"
		settings.Configured = true
	}

	return settings, plainToken, nil
}

// GetAdminWebhookSettings handles GET /api/v1/admin/security/webhook.
func (h *Handler) GetAdminWebhookSettings(w http.ResponseWriter, r *http.Request) {
	settings, _, err := h.loadEffectiveWebhookConfig(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load webhook settings")
		return
	}
	models.WriteJSON(w, http.StatusOK, settings)
}

// UpdateAdminWebhookSettings handles PUT /api/v1/admin/security/webhook (Sudo Mode required).
func (h *Handler) UpdateAdminWebhookSettings(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	sudoOK, err := h.requireSudoMode(r.Context(), actor.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to verify sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var req models.UpdateAdminWebhookRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	var curURL, curFmt, curTokEnc, curChat *string
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT webhook_url, webhook_format, webhook_token_enc, webhook_chat_id
		FROM system_settings WHERE id = 1
	`).Scan(&curURL, &curFmt, &curTokEnc, &curChat); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read current webhook settings")
		return
	}

	if req.WebhookURL != nil {
		trimmed := strings.TrimSpace(*req.WebhookURL)
		if trimmed == "" {
			curURL = nil
		} else {
			if err := validateExternalWebhookURL(trimmed); err != nil {
				models.WriteError(w, http.StatusBadRequest, "INVALID_WEBHOOK_URL", err.Error())
				return
			}
			curURL = &trimmed
		}
	}

	if req.Format != nil {
		f := strings.ToLower(strings.TrimSpace(*req.Format))
		switch f {
		case "", "generic", "discord", "ntfy", "telegram":
			if f == "" {
				f = "generic"
			}
			curFmt = &f
		default:
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "format must be generic, discord, ntfy, or telegram")
			return
		}
	}

	if req.ClearToken {
		curTokEnc = nil
	} else if req.Token != nil {
		tok := strings.TrimSpace(*req.Token)
		if tok != "" {
			if h.Crypto == nil {
				models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Encryption service not configured")
				return
			}
			enc, encErr := h.Crypto.EncryptAESGCM([]byte(tok))
			if encErr != nil {
				models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to encrypt webhook token")
				return
			}
			curTokEnc = &enc
		}
	}

	if req.ChatID != nil {
		c := strings.TrimSpace(*req.ChatID)
		if c == "" {
			curChat = nil
		} else {
			curChat = &c
		}
	}

	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE system_settings
		SET webhook_url = $1,
		    webhook_format = $2,
		    webhook_token_enc = $3,
		    webhook_chat_id = $4,
		    updated_at = NOW()
		WHERE id = 1
	`, curURL, curFmt, curTokEnc, curChat); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save webhook settings")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityHigh, security.EventAdminAction, &actor.ID, "system_settings:webhook", map[string]any{
		"action":     "update_webhook_settings",
		"configured": curURL != nil && *curURL != "",
	})

	out, _, err := h.loadEffectiveWebhookConfig(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to reload webhook settings")
		return
	}
	models.WriteJSON(w, http.StatusOK, out)
}

// TestAdminWebhook handles POST /api/v1/admin/security/webhook/test.
func (h *Handler) TestAdminWebhook(w http.ResponseWriter, r *http.Request) {
	settings, plainToken, err := h.loadEffectiveWebhookConfig(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load webhook settings")
		return
	}
	if !settings.Configured || settings.WebhookURL == "" {
		models.WriteError(w, http.StatusBadRequest, "WEBHOOK_NOT_CONFIGURED", "Security webhook URL is not configured")
		return
	}
	if err := validateExternalWebhookURL(settings.WebhookURL); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_WEBHOOK_URL", err.Error())
		return
	}

	targetURL := settings.WebhookURL
	var body []byte
	contentType := "application/json"
	headers := map[string]string{}
	nowStr := time.Now().UTC().Format(time.RFC3339)

	switch settings.Format {
	case "discord":
		body, _ = json.Marshal(map[string]any{
			"embeds": []map[string]any{
				{
					"title":       "[TEST] NexDrive Security Webhook",
					"description": "Test notification dispatched from NexDrive Admin Security panel.",
					"color":       3447003,
					"timestamp":   nowStr,
				},
			},
		})
	case "ntfy":
		contentType = "text/plain; charset=utf-8"
		body = []byte("NexDrive Security Webhook test notification at " + nowStr)
		headers["Title"] = "NexDrive Security Test"
		if plainToken != "" {
			headers["Authorization"] = "Bearer " + plainToken
		}
	case "telegram":
		if plainToken != "" && !strings.Contains(targetURL, "/bot") && !strings.HasSuffix(targetURL, "/sendMessage") {
			targetURL = strings.TrimRight(targetURL, "/") + "/bot" + plainToken + "/sendMessage"
		}
		body, _ = json.Marshal(map[string]any{
			"chat_id": settings.ChatID,
			"text":    "[NexDrive TEST] Security webhook test notification (" + nowStr + ")",
		})
	default:
		body, _ = json.Marshal(map[string]any{
			"event_type": "WEBHOOK_TEST",
			"severity":   "INFO",
			"message":    "NexDrive security webhook test notification",
			"timestamp":  nowStr,
		})
		if plainToken != "" {
			headers["Authorization"] = "Bearer " + plainToken
		}
	}

	reqCtx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, targetURL, bytes.NewReader(body))
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_WEBHOOK_URL", err.Error())
		return
	}
	req.Header.Set("Content-Type", contentType)
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	client := newSafeExternalHTTPClient(8 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		models.WriteError(w, http.StatusBadGateway, "WEBHOOK_TEST_FAILED", "Failed to deliver test webhook: "+err.Error())
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		models.WriteError(w, http.StatusBadGateway, "WEBHOOK_TEST_FAILED", fmt.Sprintf("Webhook returned HTTP %d", resp.StatusCode))
		return
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"message": fmt.Sprintf("Notificación de prueba enviada (HTTP %d)", resp.StatusCode),
	})
}

func isDisallowedExternalIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		ip = ip4
	}
	return ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified()
}

func validateExternalWebhookURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return errors.New("webhook URL must be a valid http or https URL")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return errors.New("webhook URL scheme must be http or https")
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return errors.New("webhook URL host is required")
	}
	lowerHost := strings.ToLower(host)
	if lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") || strings.HasSuffix(lowerHost, ".internal") {
		return errors.New("webhook URL cannot target local or internal hosts")
	}
	if ip := net.ParseIP(host); ip != nil && isDisallowedExternalIP(ip) {
		return errors.New("webhook URL cannot target private, loopback, or link-local IP addresses")
	}
	return nil
}

func newSafeExternalHTTPClient(timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("failed to resolve host %q", host)
			}
			for _, ipAddr := range ips {
				if isDisallowedExternalIP(ipAddr.IP) {
					return nil, fmt.Errorf("refusing connection to disallowed IP %s", ipAddr.IP.String())
				}
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}
