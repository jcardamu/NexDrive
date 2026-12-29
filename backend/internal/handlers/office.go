package handlers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/office"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

const (
	officeAPIJSURL      = "/office/web-apps/apps/api/documents/api.js"
	maxNodeContentSz    = 10 * 1024 * 1024 // 10 MiB
	maxCustomTemplateSz = 50 * 1024 * 1024 // 50 MiB
)

var errFileTooLarge = errors.New("file exceeds maximum allowed size")

func readBoundedFile(diskPath string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(diskPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	if info.Size() > maxBytes {
		return nil, errFileTooLarge
	}

	b, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > maxBytes {
		return nil, errFileTooLarge
	}
	return b, nil
}

type officeTemplateDTO struct {
	ID          string     `json:"id"`
	Source      string     `json:"source"`
	UserID      *uuid.UUID `json:"user_id,omitempty"`
	Name        string     `json:"name"`
	Description string     `json:"description"`
	Category    string     `json:"category"`
	DocType     string     `json:"doc_type"`
	Extension   string     `json:"extension"`
	MimeType    string     `json:"mime_type"`
	SizeBytes   int64      `json:"size_bytes"`
	CreatedAt   *time.Time `json:"created_at,omitempty"`
}

type createOfficeTemplateReq struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Category    string `json:"category"`
}

type createOfficeDocumentReq struct {
	Name       string     `json:"name"`
	SpaceID    uuid.UUID  `json:"space_id"`
	ParentID   *uuid.UUID `json:"parent_id"`
	TemplateID *string    `json:"template_id"`
	DocType    *string    `json:"doc_type"`
}

type officeEditorConfigResp struct {
	Engine             string                        `json:"engine"`
	ActionURL          string                        `json:"action_url,omitempty"`
	WOPIAccessToken    string                        `json:"wopi_access_token,omitempty"`
	WOPIAccessTokenTTL int64                         `json:"wopi_access_token_ttl,omitempty"`
	APIJSURL           string                        `json:"api_js_url,omitempty"`
	DocumentKey        string                        `json:"document_key"`
	VersionNumber      int                           `json:"version_number,omitempty"`
	CanEdit            bool                          `json:"can_edit"`
	Token              string                        `json:"token,omitempty"`
	ActiveEditors      []events.OfficeEditorPresence `json:"active_editors,omitempty"`
	Config             map[string]any                `json:"config,omitempty"`
}

func firstForwardedValue(raw string) string {
	for _, part := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func requestOwnOrigin(r *http.Request) string {
	if r == nil {
		return ""
	}
	proto := strings.ToLower(firstForwardedValue(r.Header.Get("X-Forwarded-Proto")))
	if proto != "http" && proto != "https" {
		if r.TLS != nil {
			proto = "https"
		} else {
			proto = "http"
		}
	}

	host := firstForwardedValue(r.Header.Get("X-Forwarded-Host"))
	if host == "" {
		host = strings.TrimSpace(r.Host)
	}
	if host == "" || strings.ContainsAny(host, " \t\r\n/@\\") {
		return ""
	}

	u, err := url.Parse(proto + "://" + host)
	if err != nil || u.Scheme != proto || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return ""
	}
	hostname := strings.ToLower(strings.TrimSpace(u.Hostname()))
	port := strings.TrimSpace(u.Port())
	if hostname == "" || hostname == "backend" {
		return ""
	}
	if hostname == "127.0.0.1" && port == "" {
		return ""
	}
	return strings.TrimRight(u.Scheme+"://"+u.Host, "/")
}

func (h *Handler) resolveRequestPostMessageOrigin(r *http.Request) string {
	var publicURL string
	var enableMobile bool
	var mobileOrigins []string
	if h.Cfg != nil {
		publicURL = strings.TrimRight(strings.TrimSpace(h.Cfg.PublicURL), "/")
		enableMobile = h.Cfg.EnableMobileAPI
		mobileOrigins = h.Cfg.MobileAllowedOrigins
	}
	ownOrigin := requestOwnOrigin(r)
	origin := strings.TrimRight(strings.TrimSpace(r.Header.Get("Origin")), "/")
	if origin != "" {
		if publicURL != "" && strings.EqualFold(origin, publicURL) {
			return origin
		}
		if enableMobile {
			for _, allowed := range mobileOrigins {
				norm := strings.TrimRight(strings.TrimSpace(allowed), "/")
				if norm != "" && norm != "*" && strings.EqualFold(origin, norm) {
					return origin
				}
			}
		}
		if ownOrigin != "" && strings.EqualFold(origin, ownOrigin) {
			return origin
		}
	}
	if ownOrigin != "" {
		return ownOrigin
	}
	return publicURL
}

func (h *Handler) lookupVersionNumber(ctx context.Context, versionID *uuid.UUID) int {
	if versionID == nil {
		return 0
	}
	var verNum int
	if err := h.Pool.QueryRow(ctx, `SELECT version_number FROM node_versions WHERE id = $1`, *versionID).Scan(&verNum); err != nil {
		return 0
	}
	return verNum
}

func parseOfficeUIThemeAndType(r *http.Request) (uiTheme, editorType string) {
	if strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("theme")), "dark") {
		uiTheme = "theme-dark"
	} else {
		uiTheme = "theme-classic-light"
	}
	if strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("type")), "mobile") {
		editorType = "mobile"
	} else {
		editorType = "desktop"
	}
	return uiTheme, editorType
}

type officeCallbackAction struct {
	Type   int    `json:"type"`
	UserID string `json:"userid"`
}

type officeCallbackReq struct {
	Key        string                 `json:"key"`
	Status     int                    `json:"status"`
	URL        string                 `json:"url"`
	ChangesURL string                 `json:"changesurl"`
	Users      []string               `json:"users"`
	Actions    []officeCallbackAction `json:"actions"`
	Token      string                 `json:"token"`
	Userdata   string                 `json:"userdata"`
}

// requireOfficeEnabled returns 503 OFFICE_SUITE_DISABLED when ENABLE_OFFICE_SUITE=false.
func (h *Handler) requireOfficeEnabled(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h.Office == nil || !h.Office.Enabled() {
			models.WriteError(w, http.StatusServiceUnavailable, "OFFICE_SUITE_DISABLED", "Office suite is disabled")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// GetOfficeStatus serves GET /api/v1/office/status (authenticated, always 200 OK).
func (h *Handler) GetOfficeStatus(w http.ResponseWriter, r *http.Request) {
	if h.Office == nil {
		models.WriteJSON(w, http.StatusOK, office.StatusResponse{
			Engine:              "collabora",
			Enabled:             false,
			Ready:               false,
			Starting:            false,
			Status:              "disabled",
			Message:             "Office suite is disabled (ENABLE_OFFICE_SUITE=false)",
			CheckedAt:           nil,
			SupportedExtensions: []string{},
		})
		return
	}
	models.WriteJSON(w, http.StatusOK, h.Office.HealthCache.Status(r.Context()))
}

// PostOfficeWake serves POST /api/v1/office/wake (authenticated).
// Wakes a sleeping ONLYOFFICE container on demand and invalidates the health cache.
func (h *Handler) PostOfficeWake(w http.ResponseWriter, r *http.Request) {
	if h.Office.AutoSleepEnabled() {
		if _, err := h.Office.AutoSleep.Wake(r.Context()); err != nil {
			slog.Warn("office wake request failed", "err", err)
			models.WriteError(w, http.StatusBadGateway, "OFFICE_WAKE_FAILED", "No se pudo iniciar la suite ofimática: "+err.Error())
			return
		}
		h.Office.HealthCache.Invalidate()
		h.Office.Discovery.Invalidate()
	}
	st := h.Office.HealthCache.Status(r.Context())
	code := http.StatusAccepted
	if st.Ready {
		code = http.StatusOK
	}
	models.WriteJSON(w, code, st)
}

// PostOfficeSleep serves POST /api/v1/office/sleep (admin-only).
// Gracefully stops ONLYOFFICE immediately to free RAM/CPU.
func (h *Handler) PostOfficeSleep(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if u.Role != "admin" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Admin permission required")
		return
	}
	if !h.Office.AutoSleepEnabled() {
		models.WriteError(w, http.StatusBadRequest, "AUTOSLEEP_DISABLED", "OFFICE_AUTOSLEEP is not enabled")
		return
	}
	force := strings.EqualFold(r.URL.Query().Get("force"), "true") || r.URL.Query().Get("force") == "1"
	if _, err := h.Office.AutoSleep.Sleep(r.Context(), force); err != nil {
		if errors.Is(err, office.ErrActiveEditors) {
			models.WriteError(w, http.StatusConflict, "ACTIVE_EDITORS", "Hay usuarios editando documentos ahora mismo. Usa force=true para suspender igualmente.")
			return
		}
		slog.Warn("office sleep request failed", "err", err)
		models.WriteError(w, http.StatusBadGateway, "OFFICE_SLEEP_FAILED", "No se pudo suspender la suite ofimática: "+err.Error())
		return
	}
	h.Office.HealthCache.Invalidate()
	h.Office.Discovery.Invalidate()
	models.WriteJSON(w, http.StatusOK, h.Office.HealthCache.Status(r.Context()))
}

// ListOfficeTemplates serves GET /api/v1/office/templates.
func (h *Handler) ListOfficeTemplates(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	builtins := make([]officeTemplateDTO, 0)
	for _, m := range office.BuiltinTemplates() {
		builtins = append(builtins, officeTemplateDTO{
			ID:          m.ID,
			Source:      "builtin",
			Name:        m.Name,
			Description: m.Description,
			Category:    m.Category,
			DocType:     m.DocType,
			Extension:   m.Extension,
			MimeType:    m.MimeType,
			SizeBytes:   m.SizeBytes,
		})
	}

	customs := make([]officeTemplateDTO, 0)
	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, user_id, name, description, category, doc_type, extension, mime_type, size_bytes, created_at
		FROM office_templates
		WHERE user_id = $1
		ORDER BY created_at DESC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load custom templates")
		return
	}
	defer rows.Close()

	for rows.Next() {
		var t officeTemplateDTO
		var id, uid uuid.UUID
		var createdAt time.Time
		if err := rows.Scan(&id, &uid, &t.Name, &t.Description, &t.Category, &t.DocType, &t.Extension, &t.MimeType, &t.SizeBytes, &createdAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan custom template")
			return
		}
		t.ID = id.String()
		t.Source = "custom"
		t.UserID = &uid
		t.CreatedAt = &createdAt
		customs = append(customs, t)
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"builtin": builtins,
		"custom":  customs,
	})
}

// CreateOfficeTemplateFromNode serves POST /api/v1/office/templates/from-node/{nodeId}.
func (h *Handler) CreateOfficeTemplateFromNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "nodeId")
	if !ok {
		return
	}

	var req createOfficeTemplateReq
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" || len([]rune(name)) > 120 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "name must be between 1 and 120 characters")
		return
	}
	desc := strings.TrimSpace(req.Description)
	if len([]rune(desc)) > 500 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "description cannot exceed 500 characters")
		return
	}
	cat := strings.TrimSpace(req.Category)
	if cat == "" {
		cat = "custom"
	}
	if len([]rune(cat)) > 64 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "category cannot exceed 64 characters")
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Read permission required")
		return
	}
	if node.IsFolder || node.TrashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active file not found")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	ext := office.ExtFromFilename(node.Name)
	if !office.IsTemplateSourceExt(ext) {
		models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_EXTENSION", "Only .docx, .xlsx, and .pptx files can be saved as templates")
		return
	}
	docType, _ := office.DocTypeForExt(ext)
	mimeType := office.MimeForExt(ext)

	if node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "File has no active version")
		return
	}

	var srcKey string
	var srcSize int64
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT storage_key, size_bytes FROM node_versions WHERE id = $1
	`, *node.CurrentVersionID).Scan(&srcKey, &srcSize); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load source version")
		return
	}

	tplID := uuid.New()
	dstKey := storage.TemplateStorageKey(u.ID, tplID, ext)
	if err := h.Storage.CopyBlobToKey(srcKey, dstKey); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to copy template file")
		return
	}

	var createdAt time.Time
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO office_templates (id, user_id, name, description, category, doc_type, extension, mime_type, size_bytes, storage_key)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		RETURNING created_at
	`, tplID, u.ID, name, desc, cat, docType, ext, mimeType, srcSize, dstKey).Scan(&createdAt)
	if err != nil {
		_ = h.Storage.DeleteBlob(dstKey)
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save template metadata")
		return
	}

	h.emitAudit(r.Context(), r, security.SeverityInfo, security.EventOfficeTemplateCreated, &u.ID, "office_template:"+tplID.String(), map[string]any{
		"source_node_id": nodeID.String(),
		"extension":      ext,
		"name":           name,
	})

	uid := u.ID
	models.WriteJSON(w, http.StatusCreated, officeTemplateDTO{
		ID:          tplID.String(),
		Source:      "custom",
		UserID:      &uid,
		Name:        name,
		Description: desc,
		Category:    cat,
		DocType:     docType,
		Extension:   ext,
		MimeType:    mimeType,
		SizeBytes:   srcSize,
		CreatedAt:   &createdAt,
	})
}

// DeleteOfficeTemplate serves DELETE /api/v1/office/templates/{id}.
func (h *Handler) DeleteOfficeTemplate(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	tplID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var ownerID uuid.UUID
	var storageKey string
	err := h.Pool.QueryRow(r.Context(), `
		SELECT user_id, storage_key FROM office_templates WHERE id = $1
	`, tplID).Scan(&ownerID, &storageKey)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Template not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to look up template")
		return
	}

	if ownerID != u.ID && u.Role != "admin" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Only the template owner or an admin can delete this template")
		return
	}

	if _, err := h.Pool.Exec(r.Context(), `DELETE FROM office_templates WHERE id = $1`, tplID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete template")
		return
	}
	_ = h.Storage.DeleteBlob(storageKey)
	w.WriteHeader(http.StatusNoContent)
}

// CreateOfficeDocument serves POST /api/v1/office/documents.
func (h *Handler) CreateOfficeDocument(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	var req createOfficeDocumentReq
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	rawName, err := validateNodeName(req.Name)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}

	// Verify write permission on target space or parent folder.
	effRole := "editor"
	if req.ParentID != nil {
		capab, parentNode, err := h.Perm.CheckNode(r.Context(), u.ID, *req.ParentID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite || !parentNode.IsFolder || parentNode.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission on active parent folder required")
			return
		}
		if parentNode.SpaceID != req.SpaceID {
			models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "parent_id does not belong to space_id")
			return
		}
		effRole = capab.EffectiveRole
	} else {
		capab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, req.SpaceID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission on target space required")
			return
		}
		effRole = capab.EffectiveRole
	}

	var data []byte
	var ext, mimeType string

	if req.TemplateID != nil && strings.TrimSpace(*req.TemplateID) != "" {
		tplIDStr := strings.TrimSpace(*req.TemplateID)
		if meta, b, bErr := office.ReadBuiltinTemplate(tplIDStr); bErr == nil {
			data = b
			ext = meta.Extension
			mimeType = meta.MimeType
		} else {
			customID, parseErr := uuid.Parse(tplIDStr)
			if parseErr != nil {
				models.WriteError(w, http.StatusNotFound, "TEMPLATE_NOT_FOUND", "Template not found")
				return
			}
			var ownerID uuid.UUID
			var storageKey string
			err := h.Pool.QueryRow(r.Context(), `
				SELECT user_id, extension, mime_type, storage_key
				FROM office_templates WHERE id = $1
			`, customID).Scan(&ownerID, &ext, &mimeType, &storageKey)
			if err != nil {
				models.WriteError(w, http.StatusNotFound, "TEMPLATE_NOT_FOUND", "Custom template not found")
				return
			}
			if ownerID != u.ID && u.Role != "admin" {
				models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot use another user's private template")
				return
			}
			diskPath, rErr := h.Storage.ResolveStorageKey(storageKey)
			if rErr != nil {
				models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Invalid template storage path")
				return
			}
			b, rErr := readBoundedFile(diskPath, maxCustomTemplateSz)
			if rErr != nil {
				if errors.Is(rErr, errFileTooLarge) {
					models.WriteError(w, http.StatusRequestEntityTooLarge, "CONTENT_TOO_LARGE", "Custom template exceeds maximum size of 50 MiB")
					return
				}
				models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to read custom template file")
				return
			}
			data = b
		}
	} else {
		docType := "word"
		if req.DocType != nil && strings.TrimSpace(*req.DocType) != "" {
			docType = strings.ToLower(strings.TrimSpace(*req.DocType))
		}
		switch docType {
		case "word":
			meta, b, err := office.ReadBuiltinTemplate("blank-docx")
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "TEMPLATE_ERROR", err.Error())
				return
			}
			data, ext, mimeType = b, meta.Extension, meta.MimeType
		case "cell":
			meta, b, err := office.ReadBuiltinTemplate("blank-xlsx")
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "TEMPLATE_ERROR", err.Error())
				return
			}
			data, ext, mimeType = b, meta.Extension, meta.MimeType
		case "slide":
			meta, b, err := office.ReadBuiltinTemplate("blank-pptx")
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "TEMPLATE_ERROR", err.Error())
				return
			}
			data, ext, mimeType = b, meta.Extension, meta.MimeType
		case "markdown":
			title := strings.TrimSuffix(rawName, filepath.Ext(rawName))
			data = []byte("# " + title + "\n\n")
			ext = "md"
			mimeType = office.MimeForExt("md")
		default:
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "doc_type must be word, cell, slide, or markdown")
			return
		}
	}

	finalName := rawName
	if !strings.HasSuffix(strings.ToLower(finalName), "."+ext) {
		finalName = finalName + "." + ext
	}
	if _, err := validateNodeName(finalName); err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}

	nodeRec, httpStatus, code, msg := h.createNewFileNodeFromBytes(r.Context(), u.ID, req.SpaceID, req.ParentID, finalName, mimeType, data)
	if code != "" {
		models.WriteError(w, httpStatus, code, msg)
		return
	}

	if ext != "md" {
		h.Office.WakeAsync()
	}
	h.logActivity(r.Context(), h.Pool, &nodeRec.SpaceID, &nodeRec.ID, &u.ID, "office.document_created", map[string]any{
		"name":      nodeRec.Name,
		"extension": ext,
	})
	h.publishNodeEvent(r.Context(), "node.created", nodeRec.SpaceID, nodeRec.ID, nodeRec.ParentID, &nodeRec.IsFolder, nodeRec.Name, nil)
	models.WriteJSON(w, http.StatusCreated, nodeRecordToModel(nodeRec, false, effRole, nil))
}

// ConvertOfficeEditable serves POST /api/v1/office/files/{nodeId}/convert-editable.
func (h *Handler) ConvertOfficeEditable(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "nodeId")
	if !ok {
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required to create an editable copy")
		return
	}
	if node.IsFolder || node.TrashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active file not found")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}
	if node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "File has no active version")
		return
	}

	srcExt := office.ExtFromFilename(node.Name)
	dstExt, convertible := office.EditableTargetExt(srcExt)
	if !convertible {
		models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_CONVERSION", "File extension cannot be converted to an editable OOXML copy")
		return
	}

	st := h.Office.HealthCache.Status(r.Context())
	if !st.Ready {
		h.Office.Discovery.Invalidate()
		if h.Office.AutoSleepEnabled() {
			h.Office.WakeAsync()
		}
		models.WriteError(w, http.StatusServiceUnavailable, "OFFICE_STARTING", "Collabora Online se está iniciando. Espera unos segundos.")
		return
	}
	if h.Office.AutoSleepEnabled() {
		h.Office.TouchAsync()
	}

	var srcKey string
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT storage_key FROM node_versions WHERE id = $1
	`, *node.CurrentVersionID).Scan(&srcKey); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load source version")
		return
	}

	diskPath, err := h.Storage.ResolveStorageKey(srcKey)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Invalid source storage key")
		return
	}

	srcBytes, err := readBoundedFile(diskPath, office.MaxDownloadBytes)
	if err != nil {
		if errors.Is(err, errFileTooLarge) {
			models.WriteError(w, http.StatusRequestEntityTooLarge, "CONTENT_TOO_LARGE", "Source file exceeds maximum conversion size")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to read source file content")
		return
	}

	data, err := h.Office.ConvertToEditable(r.Context(), node.Name, srcBytes, dstExt)
	if err != nil {
		slog.Warn("office convert-editable failed", "node_id", node.ID, "src_ext", srcExt, "dst_ext", dstExt, "err", err)
		models.WriteError(w, http.StatusBadGateway, "CONVERSION_FAILED", "Collabora Online failed to convert the document: "+err.Error())
		return
	}

	baseStem := strings.TrimSuffix(node.Name, filepath.Ext(node.Name))
	targetName := baseStem + "." + dstExt
	finalName, err := h.pickNonConflictingName(r.Context(), node.SpaceID, node.ParentID, targetName)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve target filename")
		return
	}

	nodeRec, status, code, msg := h.createNewFileNodeFromBytes(r.Context(), u.ID, node.SpaceID, node.ParentID, finalName, office.MimeForExt(dstExt), data)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}

	h.publishNodeEvent(r.Context(), "node.created", nodeRec.SpaceID, nodeRec.ID, nodeRec.ParentID, &nodeRec.IsFolder, nodeRec.Name, nil)
	models.WriteJSON(w, http.StatusCreated, nodeRecordToModel(nodeRec, false, capab.EffectiveRole, nil))
}

// GetOfficeConfig serves GET /api/v1/office/files/{nodeId}/config.
func (h *Handler) GetOfficeConfig(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "nodeId")
	if !ok {
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Read permission required")
		return
	}
	if node.IsFolder || node.TrashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active file not found")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}
	if node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "File has no active version")
		return
	}

	ext := office.ExtFromFilename(node.Name)
	docType, supported := office.DocTypeForExt(ext)
	if !supported || !office.IsOfficeExtension(ext) {
		models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_EXTENSION", "File type is not supported by Collabora Online")
		return
	}

	st := h.Office.HealthCache.Status(r.Context())
	if !st.Ready {
		h.Office.Discovery.Invalidate()
		if h.Office.AutoSleepEnabled() {
			h.Office.WakeAsync()
		}
		models.WriteError(w, http.StatusServiceUnavailable, "OFFICE_STARTING", "Collabora Online se está iniciando. Espera unos segundos.")
		return
	}
	if h.Office.AutoSleepEnabled() {
		h.Office.TouchAsync()
	}

	reqMode := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("mode")))
	if reqMode == "" {
		reqMode = "edit"
	}
	canEdit := capab.CanWrite && office.CanEditDirectly(ext) && reqMode != "view"
	uiTheme, editorType := parseOfficeUIThemeAndType(r)
	verNum := h.lookupVersionNumber(r.Context(), node.CurrentVersionID)

	var docKey string
	if canEdit && h.Office.HasActiveEditors(r.Context(), node.ID) {
		docKey = h.Office.GetActiveDocKey(r.Context(), node.ID)
	}
	if docKey == "" {
		docKey = office.DocumentKey(node.ID, *node.CurrentVersionID, node.UpdatedAt)
		if canEdit {
			h.Office.SetActiveDocKey(r.Context(), node.ID, docKey)
		}
	}

	rawActionURL, discErr := h.Office.Discovery.ResolveActionURL(r.Context(), ext, canEdit)
	if discErr != nil {
		slog.Warn("collabora discovery resolve failed", "node_id", node.ID, "ext", ext, "err", discErr)
		if h.Office.AutoSleepEnabled() {
			h.Office.WakeAsync()
		}
		models.WriteError(w, http.StatusServiceUnavailable, "OFFICE_STARTING", "Collabora Online no está listo todavía. Espera unos segundos.")
		return
	}

	wopiSrc := fmt.Sprintf("%s/api/v1/wopi/files/%s", strings.TrimRight(h.Cfg.InternalBackendURL, "/"), node.ID.String())
	actionURL, bErr := office.BuildActionURLWithTheme(rawActionURL, wopiSrc, "es", canEdit, uiTheme == "theme-dark")
	if bErr != nil {
		models.WriteError(w, http.StatusInternalServerError, "DISCOVERY_ERROR", "Failed to build Collabora action URL")
		return
	}

	var displayName, email string
	_ = h.Pool.QueryRow(r.Context(), `SELECT name, email FROM users WHERE id = $1`, u.ID).Scan(&displayName, &email)
	if displayName == "" {
		displayName = email
	}
	if displayName == "" {
		displayName = "Usuario"
	}

	wopiTTL := office.ComputeWOPITokenTTL(h.Cfg.SessionMaxAgeHours)
	wopiTok, wopiTTLMs, err := office.SignWOPIToken(h.Cfg.OfficeJWTSecret, office.WOPIClaims{
		NodeID:        node.ID.String(),
		UserID:        u.ID.String(),
		UserName:      displayName,
		CanEdit:       canEdit,
		VersionNumber: verNum,
		PublicOrigin:  h.resolveRequestPostMessageOrigin(r),
	}, wopiTTL)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "TOKEN_ERROR", "Failed to sign WOPI access token")
		return
	}

	modeStr := "view"
	if canEdit {
		modeStr = "edit"
	}

	cfg := map[string]any{
		"type":         editorType,
		"documentType": docType,
		"document": map[string]any{
			"fileType": ext,
			"key":      docKey,
			"title":    node.Name,
			"permissions": map[string]any{
				"edit":     canEdit,
				"download": true,
				"print":    true,
			},
		},
		"editorConfig": map[string]any{
			"mode":   modeStr,
			"lang":   "es",
			"region": "es-ES",
			"user": map[string]any{
				"id":   u.ID.String(),
				"name": displayName,
			},
			"customization": map[string]any{
				"uiTheme": uiTheme,
			},
		},
	}

	editors, _ := h.Office.ListEditors(r.Context(), node.ID)
	models.WriteJSON(w, http.StatusOK, officeEditorConfigResp{
		Engine:             "collabora",
		ActionURL:          actionURL,
		WOPIAccessToken:    wopiTok,
		WOPIAccessTokenTTL: wopiTTLMs,
		DocumentKey:        docKey,
		VersionNumber:      verNum,
		CanEdit:            canEdit,
		Token:              wopiTok,
		ActiveEditors:      editors,
		Config:             cfg,
	})
}

// GetPublicOfficeConfig serves GET /api/v1/office/public/{token}/config (read-only public viewer).
func (h *Handler) GetPublicOfficeConfig(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	link, rootNode, unlocked, err := h.Perm.CheckPublicLink(r.Context(), token, h.JWT, auth.ExtractPublicToken(r))
	if err != nil {
		writePermError(w, err)
		return
	}
	if !unlocked {
		models.WriteError(w, http.StatusUnauthorized, "PUBLIC_PASSWORD_REQUIRED", "Password verification required")
		return
	}

	targetNode := rootNode
	if rawNodeID := strings.TrimSpace(r.URL.Query().Get("node_id")); rawNodeID != "" {
		childID, parseErr := uuid.Parse(rawNodeID)
		if parseErr != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "Invalid node_id")
			return
		}
		if childID != rootNode.ID {
			if !rootNode.IsFolder {
				models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Public link does not grant access to this node")
				return
			}
			inSubtree, subErr := h.Perm.IsDescendantOrSelf(r.Context(), rootNode.ID, childID)
			if subErr != nil || !inSubtree {
				models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Node is outside the shared folder")
				return
			}
			var loaded permissions.NodeRecord
			if qErr := h.Pool.QueryRow(r.Context(), `
				SELECT id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
				       sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
				       trashed_at, trashed_by, original_parent_id, original_path, created_at, updated_at
				FROM nodes WHERE id = $1
			`, childID).Scan(
				&loaded.ID, &loaded.SpaceID, &loaded.ParentID, &loaded.Name, &loaded.IsFolder, &loaded.MimeType, &loaded.SizeBytes,
				&loaded.Sha256, &loaded.CurrentVersionID, &loaded.ThumbnailStatus, &loaded.ScanStatus, &loaded.QuarantinedAt, &loaded.CreatedBy,
				&loaded.TrashedAt, &loaded.TrashedBy, &loaded.OriginalParentID, &loaded.OriginalPath, &loaded.CreatedAt, &loaded.UpdatedAt,
			); qErr != nil {
				models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found")
				return
			}
			targetNode = loaded
		}
	}

	if targetNode.IsFolder || targetNode.TrashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active file not found")
		return
	}
	if targetNode.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}
	if targetNode.CurrentVersionID == nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "File has no active version")
		return
	}

	ext := office.ExtFromFilename(targetNode.Name)
	docType, supported := office.DocTypeForExt(ext)
	if !supported || !office.IsOfficeExtension(ext) {
		models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_EXTENSION", "File type is not supported by Collabora Online")
		return
	}

	st := h.Office.HealthCache.Status(r.Context())
	if !st.Ready {
		h.Office.Discovery.Invalidate()
		if h.Office.AutoSleepEnabled() {
			h.Office.WakeAsync()
		}
		models.WriteError(w, http.StatusServiceUnavailable, "OFFICE_STARTING", "Collabora Online se está iniciando. Espera unos segundos.")
		return
	}
	if h.Office.AutoSleepEnabled() {
		h.Office.TouchAsync()
	}

	uiTheme, editorType := parseOfficeUIThemeAndType(r)
	verNum := h.lookupVersionNumber(r.Context(), targetNode.CurrentVersionID)
	// Prefix read-only public key so anonymous viewers stay distinct from edit sessions.
	docKey := "ro" + office.DocumentKey(targetNode.ID, *targetNode.CurrentVersionID, targetNode.UpdatedAt)[:38]

	rawActionURL, discErr := h.Office.Discovery.ResolveActionURL(r.Context(), ext, false)
	if discErr != nil {
		slog.Warn("collabora discovery resolve failed (public)", "node_id", targetNode.ID, "ext", ext, "err", discErr)
		if h.Office.AutoSleepEnabled() {
			h.Office.WakeAsync()
		}
		models.WriteError(w, http.StatusServiceUnavailable, "OFFICE_STARTING", "Collabora Online no está listo todavía. Espera unos segundos.")
		return
	}

	wopiSrc := fmt.Sprintf("%s/api/v1/wopi/files/%s", strings.TrimRight(h.Cfg.InternalBackendURL, "/"), targetNode.ID.String())
	actionURL, bErr := office.BuildActionURLWithTheme(rawActionURL, wopiSrc, "es", false, uiTheme == "theme-dark")
	if bErr != nil {
		models.WriteError(w, http.StatusInternalServerError, "DISCOVERY_ERROR", "Failed to build Collabora action URL")
		return
	}

	wopiTTL := office.ComputeWOPITokenTTL(h.Cfg.SessionMaxAgeHours)
	wopiTok, wopiTTLMs, err := office.SignWOPIToken(h.Cfg.OfficeJWTSecret, office.WOPIClaims{
		NodeID:        targetNode.ID.String(),
		UserID:        "public-viewer",
		UserName:      "Invitado",
		CanEdit:       false,
		ShareToken:    token,
		PublicLinkID:  link.ID.String(),
		VersionNumber: verNum,
		PublicOrigin:  h.resolveRequestPostMessageOrigin(r),
	}, wopiTTL)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "TOKEN_ERROR", "Failed to sign WOPI access token")
		return
	}

	cfg := map[string]any{
		"type":         editorType,
		"documentType": docType,
		"document": map[string]any{
			"fileType": ext,
			"key":      docKey,
			"title":    targetNode.Name,
			"permissions": map[string]any{
				"edit":     false,
				"download": true,
				"print":    true,
			},
		},
		"editorConfig": map[string]any{
			"mode":   "view",
			"lang":   "es",
			"region": "es-ES",
			"user": map[string]any{
				"id":   "public-viewer",
				"name": "Invitado",
			},
			"customization": map[string]any{
				"uiTheme": uiTheme,
			},
		},
	}

	models.WriteJSON(w, http.StatusOK, officeEditorConfigResp{
		Engine:             "collabora",
		ActionURL:          actionURL,
		WOPIAccessToken:    wopiTok,
		WOPIAccessTokenTTL: wopiTTLMs,
		DocumentKey:        docKey,
		VersionNumber:      verNum,
		CanEdit:            false,
		Token:              wopiTok,
		Config:             cfg,
	})
}

// GetOfficeFileContent serves GET /api/v1/office/files/{nodeId}/content?token={scopedJwt}.
func (h *Handler) GetOfficeFileContent(w http.ResponseWriter, r *http.Request) {
	nodeID, ok := parseUUIDParam(w, r, "nodeId")
	if !ok {
		return
	}
	rawToken := strings.TrimSpace(r.URL.Query().Get("token"))
	claims, err := office.VerifyScopedToken(h.Cfg.OfficeJWTSecret, rawToken)
	if err != nil || claims.Action != "content" || claims.NodeID != nodeID.String() {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_OFFICE_TOKEN", "Invalid or expired Office content token")
		return
	}

	// Re-check public link expiration if issued for /s/{token}.
	if claims.PublicLinkID != "" {
		linkID, pErr := uuid.Parse(claims.PublicLinkID)
		if pErr != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Invalid public link reference")
			return
		}
		var expiresAt *time.Time
		if err := h.Pool.QueryRow(r.Context(), `SELECT expires_at FROM public_links WHERE id = $1`, linkID).Scan(&expiresAt); err != nil {
			models.WriteError(w, http.StatusForbidden, "LINK_REVOKED", "Public link no longer exists")
			return
		}
		if expiresAt != nil && time.Now().UTC().After(*expiresAt) {
			models.WriteError(w, http.StatusGone, "LINK_EXPIRED", "Public link has expired")
			return
		}
	}

	var name, mimeType, scanStatus, storageKey string
	var trashedAt *time.Time
	var updatedAt time.Time
	err = h.Pool.QueryRow(r.Context(), `
		SELECT n.name, n.mime_type, n.scan_status, n.trashed_at, n.updated_at, nv.storage_key
		FROM nodes n
		JOIN node_versions nv ON nv.id = n.current_version_id
		WHERE n.id = $1 AND n.is_folder = FALSE
	`, nodeID).Scan(&name, &mimeType, &scanStatus, &trashedAt, &updatedAt, &storageKey)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load file metadata")
		return
	}
	if trashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File is in trash")
		return
	}
	if scanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Invalid storage key")
		return
	}
	if err := storage.ServeFileContent(w, r, diskPath, name, mimeType, updatedAt, false); err != nil {
		models.WriteError(w, http.StatusNotFound, "FILE_MISSING", "Stored file content not found")
	}
}

// PostOfficeCallback serves POST /api/v1/office/callback (CSRF exempt, HS256 verified).
func (h *Handler) PostOfficeCallback(w http.ResponseWriter, r *http.Request) {
	reject := func(status int, reason string, nodeIDStr string, actor *uuid.UUID, extra map[string]any) {
		meta := map[string]any{"reason": reason}
		for k, v := range extra {
			meta[k] = v
		}
		h.emitAudit(r.Context(), r, security.SeverityHigh, security.EventOfficeCallbackRejected, actor, "node:"+nodeIDStr, meta)
		models.WriteJSON(w, status, map[string]int{"error": 1})
	}

	nodeIDStr := strings.TrimSpace(r.URL.Query().Get("nodeId"))
	nodeID, err := uuid.Parse(nodeIDStr)
	if err != nil {
		reject(http.StatusForbidden, "invalid_node_id", nodeIDStr, nil, nil)
		return
	}

	queryTok := strings.TrimSpace(r.URL.Query().Get("token"))
	claims, err := office.VerifyScopedToken(h.Cfg.OfficeJWTSecret, queryTok)
	if err != nil || claims.Action != "callback" || claims.NodeID != nodeID.String() {
		reject(http.StatusUnauthorized, "invalid_scoped_token", nodeIDStr, nil, nil)
		return
	}

	var actorPtr *uuid.UUID
	if claims.UserID != "" {
		if uid, pErr := uuid.Parse(claims.UserID); pErr == nil {
			actorPtr = &uid
		}
	}

	bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		reject(http.StatusBadRequest, "body_read_error", nodeIDStr, actorPtr, nil)
		return
	}
	var cb officeCallbackReq
	if len(bytes.TrimSpace(bodyBytes)) > 0 {
		if err := json.Unmarshal(bodyBytes, &cb); err != nil {
			reject(http.StatusBadRequest, "invalid_json", nodeIDStr, actorPtr, nil)
			return
		}
	}

	// Verify ONLYOFFICE Authorization: Bearer token and/or body token.
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	headerTok := ""
	if len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ") {
		headerTok = strings.TrimSpace(authz[7:])
	}
	bodyTok := strings.TrimSpace(cb.Token)

	verifiedOnlyOfficeJWT := false
	if headerTok != "" {
		mc, vErr := office.VerifyMapToken(h.Cfg.OfficeJWTSecret, headerTok)
		if vErr != nil {
			reject(http.StatusForbidden, "invalid_bearer_jwt", nodeIDStr, actorPtr, nil)
			return
		}
		applyWrappedCallbackPayload(&cb, mc)
		verifiedOnlyOfficeJWT = true
	}
	if bodyTok != "" {
		mc, vErr := office.VerifyMapToken(h.Cfg.OfficeJWTSecret, bodyTok)
		if vErr != nil {
			reject(http.StatusForbidden, "invalid_body_jwt", nodeIDStr, actorPtr, nil)
			return
		}
		applyWrappedCallbackPayload(&cb, mc)
		verifiedOnlyOfficeJWT = true
	}
	if !verifiedOnlyOfficeJWT && h.Cfg.IsProduction {
		reject(http.StatusForbidden, "missing_onlyoffice_jwt", nodeIDStr, actorPtr, nil)
		return
	}

	h.Office.TouchAsync()

	// Lookup node space for SSE notifications
	var spaceID uuid.UUID
	var nodeName string
	if err := h.Pool.QueryRow(r.Context(), `SELECT space_id, name FROM nodes WHERE id = $1`, nodeID).Scan(&spaceID, &nodeName); err != nil {
		reject(http.StatusForbidden, "node_not_found", nodeIDStr, actorPtr, nil)
		return
	}

	switch cb.Status {
	case 1: // Document is being edited
		if cb.Key != "" {
			h.Office.SetActiveDocKey(r.Context(), nodeID, cb.Key)
		}
		editors := h.syncCallbackPresence(r.Context(), nodeID, cb)
		if h.Events != nil {
			h.Events.PublishToSpace(r.Context(), spaceID, events.Envelope{
				Event:         "office.editing",
				SpaceID:       spaceID.String(),
				NodeID:        nodeID.String(),
				Name:          nodeName,
				ActiveEditors: editors,
			})
		}
		models.WriteJSON(w, http.StatusOK, map[string]int{"error": 0})
		return

	case 4: // Closed with no changes
		if len(cb.Users) > 0 {
			for _, uid := range cb.Users {
				_, _ = h.Office.RemoveEditor(r.Context(), nodeID, uid)
			}
		} else {
			h.Office.ClearEditors(r.Context(), nodeID)
		}
		editors, _ := h.Office.ListEditors(r.Context(), nodeID)
		if len(editors) == 0 {
			h.Office.ClearActiveDocKey(r.Context(), nodeID)
		}
		if h.Events != nil {
			h.Events.PublishToSpace(r.Context(), spaceID, events.Envelope{
				Event:         "office.editing",
				SpaceID:       spaceID.String(),
				NodeID:        nodeID.String(),
				Name:          nodeName,
				ActiveEditors: editors,
			})
		}
		models.WriteJSON(w, http.StatusOK, map[string]int{"error": 0})
		return

	case 3, 7: // Saving / ForceSave error
		errMsg := fmt.Sprintf("ONLYOFFICE reported save error (status %d)", cb.Status)
		slog.Warn("office callback save error", "node_id", nodeID, "status", cb.Status)
		if h.Events != nil {
			h.Events.PublishToSpace(r.Context(), spaceID, events.Envelope{
				Event:   "office.save_error",
				SpaceID: spaceID.String(),
				NodeID:  nodeID.String(),
				Name:    nodeName,
				Error:   &errMsg,
			})
		}
		models.WriteJSON(w, http.StatusOK, map[string]int{"error": 0})
		return

	case 2, 6: // Ready for saving / ForceSave
		if !claims.CanEdit || actorPtr == nil {
			reject(http.StatusForbidden, "readonly_token_write_attempt", nodeIDStr, actorPtr, map[string]any{"status": cb.Status})
			return
		}
		capab, node, pErr := h.Perm.CheckNode(r.Context(), *actorPtr, nodeID)
		if pErr != nil || !capab.CanWrite || node.IsFolder || node.TrashedAt != nil || node.ScanStatus == "infected" {
			reject(http.StatusForbidden, "permission_revoked_on_save", nodeIDStr, actorPtr, map[string]any{"status": cb.Status})
			return
		}
		trustedPublicHosts := []string{claims.PublicHost, office.HostnameFromURL(h.Cfg.PublicURL)}
		downloadURL, sErr := office.ResolveOnlyOfficeDownloadURL(cb.URL, h.Cfg.OnlyOfficeInternalURL, h.Office.AllowedHosts, trustedPublicHosts)
		if sErr != nil {
			reject(http.StatusForbidden, "ssrf_blocked", nodeIDStr, actorPtr, map[string]any{"url": cb.URL, "err": sErr.Error()})
			return
		}

		// Stream saved file into a temp file with strict Anti-SSRF client & size cap (O(1) RAM).
		tmpPath, size, shaHex, dErr := h.downloadSafeToTempFile(r.Context(), downloadURL, office.MaxDownloadBytes)
		if dErr != nil {
			if errors.Is(dErr, office.ErrSSRFBlocked) {
				reject(http.StatusForbidden, "ssrf_redirect_blocked", nodeIDStr, actorPtr, map[string]any{"url": cb.URL, "err": dErr.Error()})
				return
			}
			slog.Warn("office callback download failed", "node_id", nodeID, "err", dErr)
			models.WriteJSON(w, http.StatusBadGateway, map[string]int{"error": 1})
			return
		}
		defer os.Remove(tmpPath)

		updated, newVerID, newVerNum, status, code, msg := h.saveNewVersionFromTempFile(r.Context(), *actorPtr, node, tmpPath, size, shaHex, nil)
		if code != "" {
			slog.Warn("office callback save failed", "node_id", nodeID, "code", code, "msg", msg, "http_status", status)
			models.WriteJSON(w, status, map[string]int{"error": 1})
			return
		}

		if cb.Status == 2 {
			h.Office.ClearEditors(r.Context(), nodeID)
			h.Office.ClearActiveDocKey(r.Context(), nodeID)
		} else if cb.Status == 6 && cb.Key != "" {
			h.Office.SetActiveDocKey(r.Context(), nodeID, cb.Key)
		}

		h.emitAudit(r.Context(), r, security.SeverityInfo, security.EventOfficeDocSaved, actorPtr, "node:"+nodeID.String(), map[string]any{
			"status":         cb.Status,
			"version_id":     newVerID.String(),
			"version_number": newVerNum,
			"size_bytes":     size,
		})
		if h.Events != nil {
			h.Events.PublishToSpace(r.Context(), updated.SpaceID, events.Envelope{
				Event:         "office.saved",
				SpaceID:       updated.SpaceID.String(),
				NodeID:        updated.ID.String(),
				VersionID:     newVerID.String(),
				VersionNumber: newVerNum,
				Name:          updated.Name,
			})
		}
		h.publishNodeEvent(r.Context(), "node.updated", updated.SpaceID, updated.ID, updated.ParentID, &updated.IsFolder, updated.Name, nil)
		models.WriteJSON(w, http.StatusOK, map[string]int{"error": 0})
		return

	default:
		models.WriteJSON(w, http.StatusOK, map[string]int{"error": 0})
		return
	}
}

// ForceSaveOfficeFile serves POST /api/v1/office/files/{nodeId}/forcesave.
func (h *Handler) ForceSaveOfficeFile(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "nodeId")
	if !ok {
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required")
		return
	}
	if node.IsFolder || node.TrashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active file not found")
		return
	}

	h.Office.TouchAsync()
	// Under Collabora Online WOPI, explicit saves are triggered client-side via Action_Save postMessage.
	docKey := ""
	if node.CurrentVersionID != nil {
		docKey = office.DocumentKey(node.ID, *node.CurrentVersionID, node.UpdatedAt)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{
		"requested":    false,
		"document_key": docKey,
		"error_code":   0,
		"engine":       "collabora",
	})
}

func applyWrappedCallbackPayload(cb *officeCallbackReq, mc map[string]any) {
	src := mc
	if inner, ok := mc["payload"].(map[string]any); ok {
		src = inner
	}
	if v, ok := src["key"].(string); ok && v != "" {
		cb.Key = v
	}
	if v, ok := src["status"].(float64); ok {
		cb.Status = int(v)
	}
	if v, ok := src["url"].(string); ok && v != "" {
		cb.URL = v
	}
	if v, ok := src["changesurl"].(string); ok && v != "" {
		cb.ChangesURL = v
	}
	if v, ok := src["userdata"].(string); ok && v != "" {
		cb.Userdata = v
	}
	if arr, ok := src["users"].([]any); ok {
		users := make([]string, 0, len(arr))
		for _, item := range arr {
			if s, ok := item.(string); ok {
				users = append(users, s)
			}
		}
		cb.Users = users
	}
}

func (h *Handler) syncCallbackPresence(ctx context.Context, nodeID uuid.UUID, cb officeCallbackReq) []events.OfficeEditorPresence {
	for _, action := range cb.Actions {
		if action.UserID == "" || action.UserID == "public-viewer" {
			continue
		}
		if action.Type == 0 { // disconnect
			_, _ = h.Office.RemoveEditor(ctx, nodeID, action.UserID)
		} else if action.Type == 1 { // connect
			name, email := h.lookupEditorIdentity(ctx, action.UserID)
			_, _ = h.Office.MarkEditing(ctx, nodeID, events.OfficeEditorPresence{
				UserID: action.UserID,
				Name:   name,
				Email:  email,
			})
		}
	}
	for _, uid := range cb.Users {
		if uid == "" || uid == "public-viewer" {
			continue
		}
		name, email := h.lookupEditorIdentity(ctx, uid)
		_, _ = h.Office.MarkEditing(ctx, nodeID, events.OfficeEditorPresence{
			UserID: uid,
			Name:   name,
			Email:  email,
		})
	}
	editors, _ := h.Office.ListEditors(ctx, nodeID)
	return editors
}

func (h *Handler) lookupEditorIdentity(ctx context.Context, userIDStr string) (string, string) {
	uid, err := uuid.Parse(userIDStr)
	if err != nil {
		return "Usuario", ""
	}
	var name, email string
	_ = h.Pool.QueryRow(ctx, `SELECT name, email FROM users WHERE id = $1`, uid).Scan(&name, &email)
	if name == "" {
		name = email
	}
	if name == "" {
		name = "Usuario"
	}
	return name, email
}

func (h *Handler) downloadSafeBytes(ctx context.Context, rawURL string, maxBytes int64) ([]byte, error) {
	if _, err := office.ValidateAllowedURL(rawURL, h.Office.AllowedHosts); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	res, err := h.Office.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("unexpected status %d", res.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > maxBytes {
		return nil, fmt.Errorf("downloaded file exceeds max limit of %d bytes", maxBytes)
	}
	return b, nil
}

func (h *Handler) downloadSafeToTempFile(ctx context.Context, rawURL string, maxBytes int64) (string, int64, string, error) {
	if _, err := office.ValidateAllowedURL(rawURL, h.Office.AllowedHosts); err != nil {
		return "", 0, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", 0, "", err
	}
	res, err := h.Office.HTTPClient.Do(req)
	if err != nil {
		return "", 0, "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", 0, "", fmt.Errorf("unexpected status %d", res.StatusCode)
	}

	tmpDir := h.Storage.UploadsDir()
	f, err := os.CreateTemp(tmpDir, "office-save-*.tmp")
	if err != nil {
		return "", 0, "", err
	}
	tmpPath := f.Name()

	hasher := sha256.New()
	mw := io.MultiWriter(f, hasher)
	n, copyErr := io.Copy(mw, io.LimitReader(res.Body, maxBytes+1))
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(tmpPath)
		return "", 0, "", copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		return "", 0, "", closeErr
	}
	if n > maxBytes {
		_ = os.Remove(tmpPath)
		return "", 0, "", fmt.Errorf("downloaded file exceeds max limit of %d bytes", maxBytes)
	}
	return tmpPath, n, hex.EncodeToString(hasher.Sum(nil)), nil
}

func (h *Handler) pickNonConflictingName(ctx context.Context, spaceID uuid.UUID, parentID *uuid.UUID, desired string) (string, error) {
	ext := filepath.Ext(desired)
	stem := strings.TrimSuffix(desired, ext)
	candidate := desired
	for i := 1; i <= 50; i++ {
		var exists bool
		err := h.Pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM nodes
				WHERE space_id = $1
				  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)
				  AND LOWER(name) = LOWER($3)
				  AND trashed_at IS NULL
			)
		`, spaceID, parentID, candidate).Scan(&exists)
		if err != nil {
			return "", err
		}
		if !exists {
			return candidate, nil
		}
		candidate = fmt.Sprintf("%s (%d)%s", stem, i, ext)
	}
	return fmt.Sprintf("%s-%s%s", stem, uuid.NewString()[:8], ext), nil
}

// createNewFileNodeFromBytes creates a new file node with strict users -> spaces FOR UPDATE lock order.
func (h *Handler) createNewFileNodeFromBytes(ctx context.Context, actorID, spaceID uuid.UUID, parentID *uuid.UUID, name, mimeType string, data []byte) (permissions.NodeRecord, int, string, string) {
	var empty permissions.NodeRecord
	size := int64(len(data))

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return empty, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction"
	}
	defer tx.Rollback(ctx)

	// Strict lock order: users -> spaces
	var uQuota *int64
	var uUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, actorID).Scan(&uQuota, &uUsed); err != nil {
		return empty, http.StatusInternalServerError, "DB_ERROR", "Failed to lock user quota"
	}
	if uQuota != nil && *uQuota > 0 && uUsed+size > *uQuota {
		return empty, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "User storage quota exceeded"
	}

	var sQuota *int64
	var sUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, spaceID).Scan(&sQuota, &sUsed); err != nil {
		return empty, http.StatusInternalServerError, "DB_ERROR", "Failed to lock space quota"
	}
	if sQuota != nil && *sQuota > 0 && sUsed+size > *sQuota {
		return empty, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "Space storage quota exceeded"
	}

	var exists bool
	_ = tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM nodes
			WHERE space_id = $1
			  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)
			  AND LOWER(name) = LOWER($3)
			  AND trashed_at IS NULL
		)
	`, spaceID, parentID, name).Scan(&exists)
	if exists {
		return empty, http.StatusConflict, "NAME_CONFLICT", "A file or folder with this name already exists"
	}

	storageKey, err := storage.ResolveNodeActiveKey(ctx, tx, spaceID, parentID, name)
	if err != nil {
		return empty, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to resolve node storage path"
	}

	written, shaHex, err := h.Storage.SaveStreamToKey(storageKey, bytes.NewReader(data))
	if err != nil {
		return empty, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to persist document bytes"
	}

	nodeID := uuid.New()
	verID := uuid.New()
	thumbStatus := "none"
	if jobs.IsPreviewableMime(mimeType) {
		thumbStatus = "pending"
	}
	scanStatus := "clean"
	if h.Cfg != nil && h.Cfg.EnableAntivirus {
		scanStatus = "pending"
	}

	var committed permissions.NodeRecord
	err = tx.QueryRow(ctx, `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, scan_status, quarantined_at, created_by)
		VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9, NULL, $10)
		RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
		          trashed_at, trashed_by, original_parent_id, original_path, created_at, updated_at
	`, nodeID, spaceID, parentID, name, mimeType, written, shaHex, thumbStatus, scanStatus, actorID).Scan(
		&committed.ID, &committed.SpaceID, &committed.ParentID, &committed.Name, &committed.IsFolder, &committed.MimeType, &committed.SizeBytes,
		&committed.Sha256, &committed.CurrentVersionID, &committed.ThumbnailStatus, &committed.ScanStatus, &committed.QuarantinedAt, &committed.CreatedBy,
		&committed.TrashedAt, &committed.TrashedBy, &committed.OriginalParentID, &committed.OriginalPath, &committed.CreatedAt, &committed.UpdatedAt,
	)
	if err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		if isUniqueViolation(err) {
			return empty, http.StatusConflict, "NAME_CONFLICT", "A file or folder with this name already exists"
		}
		return empty, http.StatusInternalServerError, "DB_ERROR", "Failed to insert document node"
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, 1, $3, $4, $5, $6)
	`, verID, nodeID, written, shaHex, storageKey, actorID); err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		return empty, http.StatusInternalServerError, "DB_ERROR", "Failed to insert initial version"
	}

	if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, nodeID, verID); err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		return empty, http.StatusInternalServerError, "DB_ERROR", "Failed to link current version"
	}
	committed.CurrentVersionID = &verID

	if written > 0 {
		_, _ = tx.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, actorID, written)
		_, _ = tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, spaceID, written)
	}

	if err := tx.Commit(ctx); err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		return empty, http.StatusInternalServerError, "DB_ERROR", "Failed to commit document creation"
	}

	if thumbStatus == "pending" {
		_ = h.Jobs.EnqueueThumbnail(ctx, committed.ID, verID)
	}
	if scanStatus == "pending" {
		_ = h.Jobs.EnqueueClamAVScan(ctx, committed.ID, verID)
	}
	return committed, 0, "", ""
}

// saveNewVersionFromTempFile atomically archives the previous version into .versions/,
// writes the new blob to the node's POSIX active key, checks quotas with strict users -> spaces
// lock order, inserts a new node_versions row, and updates nodes.
func (h *Handler) saveNewVersionFromTempFile(ctx context.Context, actorID uuid.UUID, node permissions.NodeRecord, tmpPath string, newSize int64, shaHex string, expectedVersionID *uuid.UUID) (permissions.NodeRecord, uuid.UUID, int, int, string, string) {
	var empty permissions.NodeRecord

	tx2, err := h.Pool.Begin(ctx)
	if err != nil {
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction"
	}
	defer tx2.Rollback(ctx)

	// Strict deadlock-free lock order: users -> spaces -> nodes.
	var uQuota *int64
	var uUsed int64
	if err := tx2.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, actorID).Scan(&uQuota, &uUsed); err != nil {
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "DB_ERROR", "Failed to lock user quota"
	}

	var sQuota *int64
	var sUsed int64
	if err := tx2.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, node.SpaceID).Scan(&sQuota, &sUsed); err != nil {
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "DB_ERROR", "Failed to lock space quota"
	}

	var prevSize int64
	var curVerID *uuid.UUID
	var scanStatusCur string
	var trashedAt *time.Time
	err = tx2.QueryRow(ctx, `
		SELECT size_bytes, current_version_id, scan_status, trashed_at
		FROM nodes WHERE id = $1 FOR UPDATE
	`, node.ID).Scan(&prevSize, &curVerID, &scanStatusCur, &trashedAt)
	if err != nil {
		return empty, uuid.Nil, 0, http.StatusNotFound, "NOT_FOUND", "Node not found"
	}
	if trashedAt != nil {
		return empty, uuid.Nil, 0, http.StatusNotFound, "NOT_FOUND", "Node is in trash"
	}
	if scanStatusCur == "infected" {
		return empty, uuid.Nil, 0, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection"
	}
	if expectedVersionID != nil && (curVerID == nil || *curVerID != *expectedVersionID) {
		return empty, uuid.Nil, 0, http.StatusConflict, "VERSION_CONFLICT", "Document has been modified by another session"
	}

	delta := newSize - prevSize
	if delta > 0 {
		if uQuota != nil && *uQuota > 0 && uUsed+delta > *uQuota {
			return empty, uuid.Nil, 0, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "User storage quota exceeded"
		}
		if sQuota != nil && *sQuota > 0 && sUsed+delta > *sQuota {
			return empty, uuid.Nil, 0, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "Space storage quota exceeded"
		}
	}

	activeKey, err := storage.ResolveNodeActiveKey(ctx, tx2, node.SpaceID, node.ParentID, node.Name)
	if err != nil {
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to resolve active node path"
	}

	// Archive previous current version into .versions/ before overwriting activeKey.
	var archivedFrom, archivedTo string
	if curVerID != nil {
		var prevVerNum int
		var prevKey string
		if qErr := tx2.QueryRow(ctx, `SELECT version_number, storage_key FROM node_versions WHERE id = $1`, *curVerID).Scan(&prevVerNum, &prevKey); qErr == nil && prevKey != "" {
			archKey := storage.ArchivedVersionStorageKey(node.SpaceID, node.ID, *curVerID, prevVerNum, node.Name)
			if mvErr := h.Storage.MoveBlob(prevKey, archKey); mvErr == nil {
				archivedFrom = prevKey
				archivedTo = archKey
				if _, uErr := tx2.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *curVerID, archKey); uErr != nil {
					_ = h.Storage.MoveBlob(archKey, prevKey)
					return empty, uuid.Nil, 0, http.StatusInternalServerError, "DB_ERROR", "Failed to archive previous version"
				}
			}
		}
	}

	revertArchived := func() {
		if archivedFrom != "" && archivedTo != "" {
			_ = h.Storage.MoveBlob(archivedTo, archivedFrom)
		}
	}

	// Write new bytes to activeKey by streaming from tmpPath.
	srcFile, err := os.Open(tmpPath)
	if err != nil {
		revertArchived()
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to open staged content"
	}
	written, computedSha, saveErr := h.Storage.SaveStreamToKey(activeKey, srcFile)
	_ = srcFile.Close()
	if saveErr != nil {
		revertArchived()
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to save updated file content"
	}
	if shaHex == "" {
		shaHex = computedSha
	}

	var maxVer int
	_ = tx2.QueryRow(ctx, `SELECT COALESCE(MAX(version_number), 0) FROM node_versions WHERE node_id = $1`, node.ID).Scan(&maxVer)
	newVerNum := maxVer + 1

	newVerID := uuid.New()
	if _, err := tx2.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, newVerID, node.ID, newVerNum, written, shaHex, activeKey, actorID); err != nil {
		_ = h.Storage.DeleteBlob(activeKey)
		revertArchived()
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "DB_ERROR", "Failed to create new version record"
	}

	thumbStatus := "none"
	if jobs.IsPreviewableMime(node.MimeType) {
		thumbStatus = "pending"
	}
	scanStatus := "clean"
	if h.Cfg != nil && h.Cfg.EnableAntivirus {
		scanStatus = "pending"
	}

	var updated permissions.NodeRecord
	err = tx2.QueryRow(ctx, `
		UPDATE nodes
		SET current_version_id = $2, size_bytes = $3, sha256 = $4, thumbnail_status = $5, scan_status = $6, quarantined_at = NULL, updated_at = NOW()
		WHERE id = $1
		RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
		          trashed_at, trashed_by, original_parent_id, original_path, created_at, updated_at
	`, node.ID, newVerID, written, shaHex, thumbStatus, scanStatus).Scan(
		&updated.ID, &updated.SpaceID, &updated.ParentID, &updated.Name, &updated.IsFolder, &updated.MimeType, &updated.SizeBytes,
		&updated.Sha256, &updated.CurrentVersionID, &updated.ThumbnailStatus, &updated.ScanStatus, &updated.QuarantinedAt, &updated.CreatedBy,
		&updated.TrashedAt, &updated.TrashedBy, &updated.OriginalParentID, &updated.OriginalPath, &updated.CreatedAt, &updated.UpdatedAt,
	)
	if err != nil {
		_ = h.Storage.DeleteBlob(activeKey)
		revertArchived()
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "DB_ERROR", "Failed to update node metadata"
	}

	if delta != 0 {
		_, _ = tx2.Exec(ctx, `UPDATE users SET storage_used_bytes = GREATEST(0, storage_used_bytes + $2) WHERE id = $1`, actorID, delta)
		_, _ = tx2.Exec(ctx, `UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes + $2) WHERE id = $1`, node.SpaceID, delta)
	}

	if err := tx2.Commit(ctx); err != nil {
		_ = h.Storage.DeleteBlob(activeKey)
		revertArchived()
		return empty, uuid.Nil, 0, http.StatusInternalServerError, "DB_ERROR", "Failed to commit new file version"
	}

	if thumbStatus == "pending" {
		_ = h.Jobs.EnqueueThumbnail(ctx, updated.ID, newVerID)
	}
	if scanStatus == "pending" {
		_ = h.Jobs.EnqueueClamAVScan(ctx, updated.ID, newVerID)
	}
	return updated, newVerID, newVerNum, 0, "", ""
}

// PutNodeContent serves PUT /api/v1/nodes/{id}/content (fast save <= 10 MiB for Markdown/Text/Code editor).
// Works identically in both Mode OFF and Mode ON.
func (h *Handler) PutNodeContent(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required")
		return
	}
	if node.IsFolder {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "Cannot write content to a folder")
		return
	}
	if node.TrashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node is in trash")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	var expectedVerID *uuid.UUID
	if rawExp := strings.TrimSpace(r.URL.Query().Get("expected_version_id")); rawExp != "" {
		parsed, pErr := uuid.Parse(rawExp)
		if pErr != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "Invalid expected_version_id")
			return
		}
		expectedVerID = &parsed
	} else if rawMatch := strings.Trim(strings.TrimSpace(r.Header.Get("If-Match")), `"`); rawMatch != "" {
		if parsed, pErr := uuid.Parse(rawMatch); pErr == nil {
			expectedVerID = &parsed
		}
	}

	// Enforce strict <= 10 MiB body limit.
	r.Body = http.MaxBytesReader(w, r.Body, maxNodeContentSz)
	rawBody, err := io.ReadAll(r.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			models.WriteError(w, http.StatusRequestEntityTooLarge, "CONTENT_TOO_LARGE", "Content exceeds maximum size of 10 MiB")
			return
		}
		models.WriteError(w, http.StatusBadRequest, "READ_ERROR", "Failed to read request body")
		return
	}

	var contentBytes []byte
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "application/json") {
		var payload struct {
			Content *string `json:"content"`
		}
		if err := json.Unmarshal(rawBody, &payload); err != nil || payload.Content == nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", "JSON body must contain a string 'content' field")
			return
		}
		contentBytes = []byte(*payload.Content)
	} else {
		contentBytes = rawBody
	}
	if int64(len(contentBytes)) > maxNodeContentSz {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "CONTENT_TOO_LARGE", "Content exceeds maximum size of 10 MiB")
		return
	}

	sum := sha256.Sum256(contentBytes)
	shaHex := hex.EncodeToString(sum[:])

	tmpFile, err := os.CreateTemp(h.Storage.UploadsDir(), "node-content-*.tmp")
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to stage content")
		return
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)
	if _, err := tmpFile.Write(contentBytes); err != nil {
		_ = tmpFile.Close()
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to write staged content")
		return
	}
	if err := tmpFile.Close(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to flush staged content")
		return
	}

	updated, newVerID, _, status, code, msg := h.saveNewVersionFromTempFile(r.Context(), u.ID, node, tmpPath, int64(len(contentBytes)), shaHex, expectedVerID)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}

	// Phase 8: best-effort full-text indexing for text/markdown/json/yaml/xml/code saves.
	if isTextIndexableFile(updated.Name, updated.MimeType) {
		h.updateNodeSearchContent(r.Context(), updated.ID, contentBytes)
	}

	h.logActivity(r.Context(), h.Pool, &updated.SpaceID, &updated.ID, &u.ID, "node.content_saved", map[string]any{
		"version_id": newVerID.String(),
		"size_bytes": len(contentBytes),
	})
	h.publishNodeEvent(r.Context(), "node.updated", updated.SpaceID, updated.ID, updated.ParentID, &updated.IsFolder, updated.Name, nil)
	models.WriteJSON(w, http.StatusOK, nodeRecordToModel(updated, h.isNodeStarred(r.Context(), u.ID, updated.ID), capab.EffectiveRole, nil))
}
