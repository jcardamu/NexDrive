package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/models"
)

func (h *Handler) ListJobProcessors(w http.ResponseWriter, r *http.Request) {
	models.WriteJSON(w, http.StatusOK, map[string]any{
		"items": h.Registry.List(),
	})
}

func (h *Handler) ListJobs(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	limit, offset := parsePagination(r, 50, 200)

	var total int64
	if err := h.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM background_jobs WHERE user_id = $1`, u.ID).Scan(&total); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count jobs")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, user_id, type, status, progress, input_node_id, output_node_id, payload_json, result_json, error, created_at, updated_at
		FROM background_jobs
		WHERE user_id = $1
		ORDER BY created_at DESC
		LIMIT $2 OFFSET $3
	`, u.ID, limit, offset)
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
	for i := range items {
		items[i].Error = sanitizeUserJobError(items[i].Error)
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

// ClearCompletedUserJobs handles DELETE /api/v1/jobs/completed.
func (h *Handler) ClearCompletedUserJobs(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	includeFailed := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("include_failed")))
	var query string
	if includeFailed == "true" || includeFailed == "1" {
		query = `
			DELETE FROM background_jobs
			WHERE user_id = $1 AND status IN ('completed', 'cancelled', 'failed')
		`
	} else {
		query = `
			DELETE FROM background_jobs
			WHERE user_id = $1 AND status IN ('completed', 'cancelled')
		`
	}
	tag, err := h.Pool.Exec(r.Context(), query, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to clear completed jobs")
		return
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"deleted": tag.RowsAffected()})
}

func (h *Handler) CreateJob(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.CreateJobRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	proc, ok := h.Registry.Get(req.Type)
	if !ok {
		models.WriteError(w, http.StatusBadRequest, "UNKNOWN_PROCESSOR", "Requested job processor type is not registered")
		return
	}
	if !proc.Descriptor().Enabled {
		models.WriteError(w, http.StatusBadRequest, "PROCESSOR_DISABLED", "Requested job processor is currently disabled")
		return
	}

	if req.InputNodeID != nil {
		capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, *req.InputNodeID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanRead || node.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot access input node")
			return
		}
		if node.ScanStatus == "infected" {
			models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
			return
		}
	}

	payloadMap := req.PayloadJSON
	if payloadMap == nil {
		payloadMap = map[string]any{}
	}
	payloadRaw, err := json.Marshal(payloadMap)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Invalid payload_json")
		return
	}

	jobID := uuid.New()
	var j models.BackgroundJob
	var outPayloadRaw, outResultRaw []byte
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO background_jobs (id, user_id, type, status, progress, input_node_id, payload_json)
		VALUES ($1, $2, $3, 'queued', 0, $4, $5)
		RETURNING id, user_id, type, status, progress, input_node_id, output_node_id, payload_json, result_json, error, created_at, updated_at
	`, jobID, u.ID, req.Type, req.InputNodeID, payloadRaw).Scan(
		&j.ID, &j.UserID, &j.Type, &j.Status, &j.Progress,
		&j.InputNodeID, &j.OutputNodeID, &outPayloadRaw, &outResultRaw, &j.Error, &j.CreatedAt, &j.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create job")
		return
	}
	j.PayloadJSON = decodePayloadMap(outPayloadRaw)
	j.ResultJSON = decodePayloadMap(outResultRaw)

	if err := h.Jobs.EnqueueProcessorJob(r.Context(), jobID); err != nil {
		_, _ = h.Pool.Exec(r.Context(), `UPDATE background_jobs SET status = 'failed', error = $2 WHERE id = $1`, jobID, err.Error())
		models.WriteError(w, http.StatusInternalServerError, "QUEUE_ERROR", "Failed to enqueue background job")
		return
	}

	if h.Events != nil {
		p := 0
		var inStr *string
		if j.InputNodeID != nil {
			s := j.InputNodeID.String()
			inStr = &s
		}
		h.Events.PublishToUser(r.Context(), u.ID, events.Envelope{
			Event:     "job.updated",
			JobID:     j.ID.String(),
			JobType:   j.Type,
			Status:    j.Status,
			Progress:  &p,
			InputID:   inStr,
			Timestamp: time.Now().UTC(),
		})
	}

	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) GetJob(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	jobID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	row := h.Pool.QueryRow(r.Context(), `
		SELECT id, user_id, type, status, progress, input_node_id, output_node_id, payload_json, result_json, error, created_at, updated_at
		FROM background_jobs WHERE id = $1
	`, jobID)
	j, err := scanJobRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Job not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load job")
		return
	}
	if (j.UserID == nil && u.Role != "admin") || (j.UserID != nil && *j.UserID != u.ID && u.Role != "admin") {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Job belongs to another user")
		return
	}
	j.Error = sanitizeUserJobError(j.Error)
	models.WriteJSON(w, http.StatusOK, j)
}

func (h *Handler) CancelJob(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	jobID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var ownerID *uuid.UUID
	var status, jobType string
	err := h.Pool.QueryRow(r.Context(), `SELECT user_id, status, type FROM background_jobs WHERE id = $1`, jobID).Scan(&ownerID, &status, &jobType)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Job not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load job")
		return
	}
	if (ownerID == nil && u.Role != "admin") || (ownerID != nil && *ownerID != u.ID && u.Role != "admin") {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Job belongs to another user")
		return
	}

	if status == "queued" || status == "running" {
		_, _ = h.Pool.Exec(r.Context(), `UPDATE background_jobs SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, jobID)
		h.Jobs.SignalCancel(r.Context(), jobID)
		if h.Events != nil && ownerID != nil {
			p := 0
			h.Events.PublishToUser(r.Context(), *ownerID, events.Envelope{
				Event:    "job.updated",
				JobID:    jobID.String(),
				JobType:  jobType,
				Status:   "cancelled",
				Progress: &p,
			})
		}
	} else if status == "completed" || status == "failed" || status == "cancelled" {
		_, _ = h.Pool.Exec(r.Context(), `DELETE FROM background_jobs WHERE id = $1 AND status IN ('completed', 'failed', 'cancelled')`, jobID)
	}
	w.WriteHeader(http.StatusNoContent)
}

var (
	pdfToolErrorRe   = regexp.MustCompile(`(?i)(pdf|\bgs\b|qpdf)`)
	mediaToolErrorRe = regexp.MustCompile(`(?i)\b(ffmpeg|ffprobe)\b`)
	aiToolErrorRe    = regexp.MustCompile(`(?i)(bg[-_ ]remover|remove[-_ ]bg|onnx|alpha matting)`)
	connErrorRe      = regexp.MustCompile(`(?i)(dial tcp|connection refused|no such host|context deadline exceeded|i/o timeout)`)
)

// sanitizeUserJobError hides raw server/CLI execution errors from user-facing job API responses
// while keeping the original error intact in PostgreSQL for administrators.
func sanitizeUserJobError(raw *string) *string {
	if raw == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*raw)
	if trimmed == "" {
		return &trimmed
	}
	lower := strings.ToLower(trimmed)
	isRaw := strings.Contains(lower, "exec:") ||
		strings.Contains(lower, "executable file not found") ||
		strings.Contains(lower, "$path") ||
		strings.Contains(lower, "non-retryable job error:") ||
		strings.Contains(lower, "gs failed") ||
		strings.Contains(lower, "qpdf failed") ||
		strings.Contains(lower, "ffmpeg failed") ||
		strings.Contains(lower, "exit status") ||
		connErrorRe.MatchString(lower) ||
		aiToolErrorRe.MatchString(lower)
	if !isRaw {
		return &trimmed
	}
	var msg string
	switch {
	case aiToolErrorRe.MatchString(lower) || connErrorRe.MatchString(lower):
		if strings.Contains(lower, "unavailable") || connErrorRe.MatchString(lower) {
			msg = "El motor de IA del servidor no está disponible en este momento."
		} else {
			msg = "No se pudo procesar la imagen con el motor de IA."
		}
	case pdfToolErrorRe.MatchString(lower):
		msg = "No se pudo procesar el PDF (herramienta temporalmente no disponible)"
	case mediaToolErrorRe.MatchString(lower):
		msg = "No se pudo procesar el archivo multimedia en el servidor"
	default:
		msg = "Error interno al procesar el archivo"
	}
	return &msg
}

type scannable interface {
	Scan(dest ...any) error
}

func scanJobRow(row scannable) (models.BackgroundJob, error) {
	var j models.BackgroundJob
	var payloadRaw, resultRaw []byte
	err := row.Scan(
		&j.ID, &j.UserID, &j.Type, &j.Status, &j.Progress,
		&j.InputNodeID, &j.OutputNodeID, &payloadRaw, &resultRaw, &j.Error, &j.CreatedAt, &j.UpdatedAt,
	)
	if err != nil {
		return j, err
	}
	j.PayloadJSON = decodePayloadMap(payloadRaw)
	j.ResultJSON = decodePayloadMap(resultRaw)
	return j, nil
}

func (h *Handler) enrichJobs(ctx context.Context, items []models.BackgroundJob) {
	if len(items) == 0 {
		return
	}

	nodeIDSet := make(map[uuid.UUID]struct{})
	for i := range items {
		if items[i].InputNodeID != nil {
			nodeIDSet[*items[i].InputNodeID] = struct{}{}
		}
		if items[i].OutputNodeID != nil {
			nodeIDSet[*items[i].OutputNodeID] = struct{}{}
		}
	}

	nodeNames := make(map[uuid.UUID]string, len(nodeIDSet))
	if h.Pool != nil && len(nodeIDSet) > 0 {
		ids := make([]uuid.UUID, 0, len(nodeIDSet))
		for id := range nodeIDSet {
			ids = append(ids, id)
		}
		if rows, err := h.Pool.Query(ctx, `SELECT id, name FROM nodes WHERE id = ANY($1)`, ids); err == nil {
			for rows.Next() {
				var id uuid.UUID
				var name string
				if err := rows.Scan(&id, &name); err == nil {
					nodeNames[id] = name
				}
			}
			rows.Close()
		}
	}

	populateJobDerivedFields(items, nodeNames)
}

func populateJobDerivedFields(items []models.BackgroundJob, nodeNames map[uuid.UUID]string) {
	for i := range items {
		j := &items[i]
		if j.InputNodeID != nil {
			j.InputNodeName = nodeNames[*j.InputNodeID]
		}
		if j.OutputNodeID != nil {
			j.OutputNodeName = nodeNames[*j.OutputNodeID]
		}
		if j.OutputNodeName == "" {
			if outName := extractStringField(j.ResultJSON, "output_name"); outName != "" {
				j.OutputNodeName = outName
			} else if outName := extractStringField(j.PayloadJSON, "output_name"); outName != "" {
				j.OutputNodeName = outName
			}
		}

		if tf := extractStringField(j.PayloadJSON, "target_format"); tf != "" {
			j.TargetFormat = tf
		} else if tf := extractStringField(j.PayloadJSON, "format"); tf != "" {
			j.TargetFormat = tf
		}

		sizeBytes := extractInt64Field(j.ResultJSON, "size_bytes")
		if sizeBytes <= 0 {
			sizeBytes = extractInt64Field(j.ResultJSON, "output_size_bytes")
		}

		switch {
		case j.Type == "image.remove_bg_batch" && len(j.ResultJSON) > 0:
			total := extractInt64Field(j.ResultJSON, "total")
			okCount := extractInt64Field(j.ResultJSON, "succeeded_count")
			failCount := extractInt64Field(j.ResultJSON, "failed_count")
			if total > 0 {
				if failCount > 0 {
					j.DetailSummary = fmt.Sprintf("%d/%d imágenes procesadas (%d con error)", okCount, total, failCount)
				} else {
					j.DetailSummary = fmt.Sprintf("%d/%d imágenes procesadas", okCount, total)
				}
			} else if j.OutputNodeName != "" {
				j.DetailSummary = fmt.Sprintf("Creado: %s", j.OutputNodeName)
			}
		case j.OutputNodeName != "" && sizeBytes > 0:
			j.DetailSummary = fmt.Sprintf("Creado: %s (%s)", j.OutputNodeName, formatHumanBytes(sizeBytes))
		case j.OutputNodeName != "":
			j.DetailSummary = fmt.Sprintf("Creado: %s", j.OutputNodeName)
		case j.InputNodeName != "" && j.TargetFormat != "":
			j.DetailSummary = fmt.Sprintf("%s → %s", j.InputNodeName, strings.ToUpper(j.TargetFormat))
		case j.InputNodeName != "":
			j.DetailSummary = j.InputNodeName
		}
	}
}

func extractStringField(m map[string]any, key string) string {
	if len(m) == 0 {
		return ""
	}
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func extractInt64Field(m map[string]any, key string) int64 {
	if len(m) == 0 {
		return 0
	}
	v, ok := m[key]
	if !ok || v == nil {
		return 0
	}
	switch n := v.(type) {
	case int64:
		return n
	case int:
		return int64(n)
	case float64:
		return int64(n)
	case json.Number:
		if parsed, err := n.Int64(); err == nil {
			return parsed
		}
	case string:
		if parsed, err := strconv.ParseInt(strings.TrimSpace(n), 10, 64); err == nil {
			return parsed
		}
	}
	return 0
}

func formatHumanBytes(b int64) string {
	if b < 1024 {
		return fmt.Sprintf("%d B", b)
	}
	units := []string{"KB", "MB", "GB", "TB"}
	val := float64(b)
	for _, u := range units {
		val /= 1024.0
		if val < 1024.0 || u == "TB" {
			return fmt.Sprintf("%.1f %s", val, u)
		}
	}
	return fmt.Sprintf("%d B", b)
}

func decodePayloadMap(raw []byte) map[string]any {
	m := make(map[string]any)
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &m)
	}
	return m
}
