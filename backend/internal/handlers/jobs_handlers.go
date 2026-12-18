package handlers

import (
	"encoding/json"
	"errors"
	"net/http"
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

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"pagination": models.PaginationMeta{
			Total:  total,
			Limit:  limit,
			Offset: offset,
		},
	})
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
	}
	w.WriteHeader(http.StatusNoContent)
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

func decodePayloadMap(raw []byte) map[string]any {
	m := make(map[string]any)
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &m)
	}
	return m
}
