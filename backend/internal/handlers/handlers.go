package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/storage"
)

// Handler wires all HTTP API endpoints under /api/v1.
type Handler struct {
	Cfg      *config.Config
	Pool     *pgxpool.Pool
	RDB      *redis.Client
	JWT      *auth.JWTManager
	Storage  *storage.LocalStorage
	Perm     *permissions.Evaluator
	Events   *events.Publisher
	Hub      *events.Hub
	Jobs     *jobs.Client
	Registry *jobs.ProcessorRegistry
}

// Router builds the Chi v5 HTTP router implementing docs/openapi.yaml.
func (h *Handler) Router() http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(h.realIPMiddleware)
	r.Use(middleware.Recoverer)
	r.Use(middleware.Logger)

	r.Route("/api/v1", func(r chi.Router) {
		// Public / bootstrap endpoints
		r.Get("/health", h.GetHealth)
		r.Get("/system/status", h.GetSystemStatus)
		r.Post("/setup", h.PostSetup)

		// Auth endpoints
		r.Post("/auth/register", h.PostAuthRegister)
		r.Post("/auth/login", h.PostAuthLogin)
		r.Post("/auth/refresh", h.PostAuthRefresh)
		r.Post("/auth/logout", h.PostAuthLogout)

		// Public share endpoints
		r.Get("/public/{token}", h.GetPublicLinkInfo)
		r.Post("/public/{token}/verify", h.VerifyPublicLinkPassword)
		r.Get("/public/{token}/download", h.DownloadPublicLink)
		r.Get("/public/{token}/thumbnail", h.GetPublicLinkThumbnail)
		r.Post("/public/{token}/uploads", h.CreatePublicUploadSession)

		// Dual-auth upload session endpoints (user auth OR public file-drop session)
		r.Get("/uploads/{id}", h.GetUploadSession)
		r.Delete("/uploads/{id}", h.AbortUploadSession)
		r.Put("/uploads/{id}/chunks/{chunk_index}", h.UploadChunk)
		r.Post("/uploads/{id}/complete", h.CompleteUploadSession)

		// Authenticated endpoints
		r.Group(func(r chi.Router) {
			r.Use(auth.Authenticate(h.JWT, h.Pool))

			r.Get("/auth/me", h.GetAuthMe)
			r.Patch("/auth/me", h.PatchAuthMe)

			// Admin
			r.Route("/admin", func(r chi.Router) {
				r.Use(auth.RequireAdmin)
				r.Get("/users", h.ListAdminUsers)
				r.Post("/users", h.CreateAdminUser)
				r.Patch("/users/{id}", h.UpdateAdminUser)
				r.Delete("/users/{id}", h.DeleteAdminUser)
				r.Get("/settings", h.GetAdminSettings)
				r.Patch("/settings", h.UpdateAdminSettings)
				r.Get("/stats", h.GetAdminStats)
			})

			// Spaces
			r.Get("/spaces", h.ListSpaces)
			r.Post("/spaces", h.CreateSpace)
			r.Get("/spaces/{id}", h.GetSpace)
			r.Patch("/spaces/{id}", h.UpdateSpace)
			r.Delete("/spaces/{id}", h.DeleteSpace)
			r.Get("/spaces/{id}/members", h.ListSpaceMembers)
			r.Post("/spaces/{id}/members", h.AddSpaceMember)
			r.Patch("/spaces/{id}/members/{user_id}", h.UpdateSpaceMember)
			r.Delete("/spaces/{id}/members/{user_id}", h.RemoveSpaceMember)

			// Nodes & Trash & Search
			r.Get("/nodes", h.ListNodes)
			r.Post("/nodes/folder", h.CreateFolder)
			r.Post("/nodes/batch", h.BatchNodes)
			r.Post("/nodes/download-zip", h.DownloadNodesZip)
			r.Get("/nodes/{id}", h.GetNode)
			r.Patch("/nodes/{id}", h.UpdateNode)
			r.Delete("/nodes/{id}", h.DeleteNode)
			r.Post("/nodes/{id}/copy", h.CopyNode)
			r.Post("/nodes/{id}/star", h.StarNode)
			r.Delete("/nodes/{id}/star", h.UnstarNode)
			r.Get("/nodes/{id}/versions", h.ListNodeVersions)
			r.Post("/nodes/{id}/versions/{version_id}/restore", h.RestoreNodeVersion)
			r.Get("/nodes/{id}/versions/{version_id}/download", h.DownloadNodeVersion)
			r.Get("/nodes/{id}/download", h.DownloadNode)
			r.Get("/nodes/{id}/thumbnail", h.GetNodeThumbnail)

			r.Post("/trash/{id}/restore", h.RestoreTrashedNode)
			r.Delete("/trash", h.EmptyTrash)

			r.Get("/search", h.SearchNodes)

			// Authenticated upload initiation
			r.Post("/uploads", h.CreateUploadSession)

			// Sharing
			r.Get("/users/search", h.SearchUsers)
			r.Get("/nodes/{id}/shares", h.ListNodeShares)
			r.Post("/nodes/{id}/shares", h.CreateNodeShare)
			r.Patch("/shares/{share_id}", h.UpdateNodeShare)
			r.Delete("/shares/{share_id}", h.DeleteNodeShare)
			r.Get("/nodes/{id}/public-links", h.ListNodePublicLinks)
			r.Post("/nodes/{id}/public-links", h.CreateNodePublicLink)
			r.Patch("/public-links/{link_id}", h.UpdatePublicLink)
			r.Delete("/public-links/{link_id}", h.DeletePublicLink)

			// Background jobs & processors
			r.Get("/jobs/processors", h.ListJobProcessors)
			r.Get("/jobs", h.ListJobs)
			r.Post("/jobs", h.CreateJob)
			r.Get("/jobs/{id}", h.GetJob)
			r.Delete("/jobs/{id}", h.CancelJob)

			// Phase 2: Saved Signatures
			r.Get("/signatures", h.ListSignatures)
			r.Post("/signatures", h.CreateSignature)
			r.Delete("/signatures/{id}", h.DeleteSignature)

			// Phase 2: Universal Converter
			r.Get("/convert/formats", h.GetConvertFormats)
			r.Post("/convert", h.ConvertFiles)

			// Phase 2: PDF Tools
			r.Post("/pdf/compress", h.PdfCompress)
			r.Post("/pdf/protect", h.PdfProtect)
			r.Post("/pdf/unlock", h.PdfUnlock)
			r.Post("/pdf/watermark", h.PdfWatermark)
			r.Post("/pdf/page-numbers", h.PdfPageNumbers)
			r.Post("/pdf/extract", h.PdfExtract)
			r.Post("/pdf/merge", h.PdfMerge)
			r.Post("/pdf/ocr", h.PdfOcr)

			// Phase 2: Archives
			r.Post("/archives/compress", h.ArchiveCompress)
			r.Post("/archives/extract", h.ArchiveExtract)

			// SSE stream
			r.Get("/events", h.Hub.ServeSSE)
		})
	})

	r.NotFound(func(w http.ResponseWriter, r *http.Request) {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Endpoint not found")
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		models.WriteError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
	})

	return r
}

func (h *Handler) realIPMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = auth.ClientIP(r, h.Cfg.TrustedProxies)
		next.ServeHTTP(w, r)
	})
}

func parseUUIDParam(w http.ResponseWriter, r *http.Request, name string) (uuid.UUID, bool) {
	raw := chi.URLParam(r, name)
	id, err := uuid.Parse(raw)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "Invalid UUID parameter: "+name)
		return uuid.Nil, false
	}
	return id, true
}

func parsePagination(r *http.Request, defaultLimit, maxLimit int) (int, int) {
	limit := defaultLimit
	offset := 0
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 1 {
			limit = v
		}
	}
	if limit > maxLimit {
		limit = maxLimit
	}
	if raw := strings.TrimSpace(r.URL.Query().Get("offset")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 0 {
			offset = v
		}
	}
	return limit, offset
}

func writePermError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, permissions.ErrNotFound):
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Resource not found")
	case errors.Is(err, permissions.ErrForbidden):
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Insufficient permissions")
	case errors.Is(err, permissions.ErrGone):
		models.WriteError(w, http.StatusGone, "LINK_EXPIRED", "Public link has expired")
	default:
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Internal server error")
	}
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func validateNodeName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || len(trimmed) > 255 {
		return "", errors.New("name must be between 1 and 255 characters")
	}
	if trimmed == "." || trimmed == ".." {
		return "", errors.New("name cannot be '.' or '..'")
	}
	if strings.ContainsAny(trimmed, "/\\\x00") {
		return "", errors.New("name cannot contain '/', '\\', or NUL bytes")
	}
	return trimmed, nil
}

func sanitizeRelativePath(raw string) ([]string, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	if strings.ContainsRune(raw, '\x00') {
		return nil, errors.New("relative_path cannot contain NUL bytes")
	}
	norm := strings.ReplaceAll(raw, "\\", "/")
	if strings.HasPrefix(norm, "/") || strings.HasSuffix(norm, "/") {
		return nil, errors.New("relative_path cannot start or end with a slash")
	}
	parts := strings.Split(norm, "/")
	out := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return nil, errors.New("relative_path contains invalid segment")
		}
		if len(seg) > 255 {
			return nil, errors.New("relative_path segment exceeds 255 characters")
		}
		out = append(out, seg)
	}
	return out, nil
}

func (h *Handler) getSystemSettings(ctx context.Context) (models.SystemSettings, error) {
	var s models.SystemSettings
	err := h.Pool.QueryRow(ctx, `
		SELECT registration_open, default_quota_bytes, max_upload_chunk_mb, trash_retention_days, updated_at
		FROM system_settings
		WHERE id = 1
	`).Scan(&s.RegistrationOpen, &s.DefaultQuotaBytes, &s.MaxUploadChunkMB, &s.TrashRetentionDays, &s.UpdatedAt)
	return s, err
}

func (h *Handler) logActivity(ctx context.Context, q interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}, spaceID *uuid.UUID, nodeID *uuid.UUID, actorID *uuid.UUID, action string, details map[string]any) {
	raw, err := json.Marshal(details)
	if err != nil || details == nil {
		raw = []byte("{}")
	}
	_, _ = q.Exec(ctx, `
		INSERT INTO activity_logs (space_id, node_id, actor_id, action, details_json)
		VALUES ($1, $2, $3, $4, $5)
	`, spaceID, nodeID, actorID, action, raw)
}

func nodeRecordToModel(n permissions.NodeRecord, isStarred bool, effectivePerm string, breadcrumbs []models.BreadcrumbItem) models.Node {
	return models.Node{
		ID:                  n.ID,
		SpaceID:             n.SpaceID,
		ParentID:            n.ParentID,
		Name:                n.Name,
		IsFolder:            n.IsFolder,
		MimeType:            n.MimeType,
		SizeBytes:           n.SizeBytes,
		Sha256:              n.Sha256,
		CurrentVersionID:    n.CurrentVersionID,
		ThumbnailStatus:     n.ThumbnailStatus,
		CreatedBy:           n.CreatedBy,
		IsStarred:           isStarred,
		EffectivePermission: effectivePerm,
		TrashedAt:           n.TrashedAt,
		TrashedBy:           n.TrashedBy,
		OriginalParentID:    n.OriginalParentID,
		OriginalPath:        n.OriginalPath,
		Breadcrumbs:         breadcrumbs,
		CreatedAt:           n.CreatedAt,
		UpdatedAt:           n.UpdatedAt,
	}
}

func (h *Handler) loadNodeBreadcrumbs(ctx context.Context, nodeID uuid.UUID, stopAtID *uuid.UUID) ([]models.BreadcrumbItem, error) {
	rows, err := h.Pool.Query(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id, name, 0 AS depth
			FROM nodes
			WHERE id = $1
			UNION ALL
			SELECT p.id, p.parent_id, p.name, a.depth + 1
			FROM nodes p
			JOIN anc a ON p.id = a.parent_id
			WHERE ($2::uuid IS NULL OR a.id != $2::uuid)
		)
		SELECT id, name
		FROM anc
		ORDER BY depth DESC
	`, nodeID, stopAtID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []models.BreadcrumbItem
	for rows.Next() {
		var b models.BreadcrumbItem
		if err := rows.Scan(&b.ID, &b.Name); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (h *Handler) isNodeStarred(ctx context.Context, userID, nodeID uuid.UUID) bool {
	var starred bool
	_ = h.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM user_stars WHERE user_id = $1 AND node_id = $2)`, userID, nodeID).Scan(&starred)
	return starred
}

func (h *Handler) publishNodeEvent(ctx context.Context, eventName string, spaceID uuid.UUID, nodeID uuid.UUID, parentID *uuid.UUID, isFolder *bool, name string, trashedAt *time.Time) {
	if h.Events == nil {
		return
	}
	var pStr *string
	if parentID != nil {
		s := parentID.String()
		pStr = &s
	}
	var tStr *string
	if trashedAt != nil {
		s := trashedAt.UTC().Format(time.RFC3339)
		tStr = &s
	}
	h.Events.PublishToSpace(ctx, spaceID, events.Envelope{
		Event:     eventName,
		SpaceID:   spaceID.String(),
		NodeID:    nodeID.String(),
		ParentID:  pStr,
		IsFolder:  isFolder,
		Name:      name,
		TrashedAt: tStr,
	})
}

func buildNodePathString(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, nodeID uuid.UUID) string {
	rows, err := q.Query(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id, name, 0 AS depth
			FROM nodes WHERE id = $1
			UNION ALL
			SELECT p.id, p.parent_id, p.name, a.depth + 1
			FROM nodes p JOIN anc a ON p.id = a.parent_id
		)
		SELECT name FROM anc ORDER BY depth DESC
	`, nodeID)
	if err != nil {
		return ""
	}
	defer rows.Close()
	var parts []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err == nil {
			parts = append(parts, name)
		}
	}
	return "/" + filepath.ToSlash(filepath.Join(parts...))
}
