package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/office"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

// WOPICheckFileInfoResponse is the WOPI CheckFileInfo JSON payload consumed by Collabora Online.
type WOPICheckFileInfoResponse struct {
	BaseFileName            string `json:"BaseFileName"`
	OwnerId                 string `json:"OwnerId"`
	Size                    int64  `json:"Size"`
	UserId                  string `json:"UserId"`
	UserFriendlyName        string `json:"UserFriendlyName"`
	Version                 string `json:"Version"`
	LastModifiedTime        string `json:"LastModifiedTime"`
	UserCanWrite            bool   `json:"UserCanWrite"`
	UserCanNotWriteRelative bool   `json:"UserCanNotWriteRelative"`
	SupportsUpdate          bool   `json:"SupportsUpdate"`
	SupportsRename          bool   `json:"SupportsRename"`
	SupportsLocks           bool   `json:"SupportsLocks"`
	SupportsGetLock         bool   `json:"SupportsGetLock"`
	ReadOnly                bool   `json:"ReadOnly"`
	PostMessageOrigin       string `json:"PostMessageOrigin,omitempty"`
	BreadcrumbBrandName     string `json:"BreadcrumbBrandName,omitempty"`
	DisablePrint            bool   `json:"DisablePrint"`
	DisableExport           bool   `json:"DisableExport"`
	EnableOwnerTermination  bool   `json:"EnableOwnerTermination"`
}

// WOPIPutFileResponse is the JSON payload returned on successful WOPI PutFile.
type WOPIPutFileResponse struct {
	LastModifiedTime string `json:"LastModifiedTime"`
	ItemVersion      string `json:"ItemVersion"`
}

type wopiFileMetadata struct {
	Node          permissions.NodeRecord
	VersionNumber int
	StorageKey    string
}

type wopiSaveResult struct {
	Updated       permissions.NodeRecord
	VersionID     uuid.UUID
	VersionNumber int
	HTTPStatus    int
	ErrorCode     string
	ErrorMsg      string
}

type wopiBackend interface {
	ValidatePublicLink(ctx context.Context, linkID uuid.UUID) (int, string, string)
	LoadFile(ctx context.Context, nodeID uuid.UUID) (wopiFileMetadata, int, string, string)
	CanWrite(ctx context.Context, userID, nodeID uuid.UUID) (bool, error)
	ServeFile(w http.ResponseWriter, r *http.Request, meta wopiFileMetadata, versionStr string) error
	StageDir() string
	SaveNewVersion(ctx context.Context, actorID uuid.UUID, node permissions.NodeRecord, tmpPath string, size int64, shaHex string) wopiSaveResult
	AfterSave(ctx context.Context, r *http.Request, actorID uuid.UUID, res wopiSaveResult, size int64)
}

type pgWOPIBackend struct {
	h *Handler
}

func (b pgWOPIBackend) ValidatePublicLink(ctx context.Context, linkID uuid.UUID) (int, string, string) {
	var expiresAt *time.Time
	if err := b.h.Pool.QueryRow(ctx, `SELECT expires_at FROM public_links WHERE id = $1`, linkID).Scan(&expiresAt); err != nil {
		return http.StatusForbidden, "LINK_REVOKED", "Public link no longer exists"
	}
	if expiresAt != nil && time.Now().UTC().After(*expiresAt) {
		return http.StatusGone, "LINK_EXPIRED", "Public link has expired"
	}
	return 0, "", ""
}

func (b pgWOPIBackend) LoadFile(ctx context.Context, nodeID uuid.UUID) (wopiFileMetadata, int, string, string) {
	var meta wopiFileMetadata
	err := b.h.Pool.QueryRow(ctx, `
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path, n.created_at, n.updated_at,
		       COALESCE(nv.version_number, 1), COALESCE(nv.storage_key, '')
		FROM nodes n
		LEFT JOIN node_versions nv ON nv.id = n.current_version_id
		WHERE n.id = $1 AND n.is_folder = FALSE
	`, nodeID).Scan(
		&meta.Node.ID, &meta.Node.SpaceID, &meta.Node.ParentID, &meta.Node.Name, &meta.Node.IsFolder, &meta.Node.MimeType, &meta.Node.SizeBytes,
		&meta.Node.Sha256, &meta.Node.CurrentVersionID, &meta.Node.ThumbnailStatus, &meta.Node.ScanStatus, &meta.Node.QuarantinedAt, &meta.Node.CreatedBy,
		&meta.Node.TrashedAt, &meta.Node.TrashedBy, &meta.Node.OriginalParentID, &meta.Node.OriginalPath, &meta.Node.CreatedAt, &meta.Node.UpdatedAt,
		&meta.VersionNumber, &meta.StorageKey,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return meta, http.StatusNotFound, "NOT_FOUND", "File not found"
		}
		return meta, http.StatusInternalServerError, "DB_ERROR", "Failed to load file metadata"
	}
	if meta.Node.TrashedAt != nil {
		return meta, http.StatusNotFound, "NOT_FOUND", "File is in trash"
	}
	if meta.Node.ScanStatus == "infected" {
		return meta, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection"
	}
	if meta.Node.CurrentVersionID == nil || meta.StorageKey == "" {
		return meta, http.StatusNotFound, "NOT_FOUND", "File has no active version"
	}
	return meta, 0, "", ""
}

func (b pgWOPIBackend) CanWrite(ctx context.Context, userID, nodeID uuid.UUID) (bool, error) {
	capab, node, err := b.h.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		return false, err
	}
	if node.IsFolder || node.TrashedAt != nil || node.ScanStatus == "infected" {
		return false, nil
	}
	return capab.CanWrite, nil
}

func (b pgWOPIBackend) ServeFile(w http.ResponseWriter, r *http.Request, meta wopiFileMetadata, versionStr string) error {
	diskPath, err := b.h.Storage.ResolveStorageKey(meta.StorageKey)
	if err != nil {
		return err
	}
	mimeType := strings.TrimSpace(meta.Node.MimeType)
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	w.Header().Set("X-WOPI-ItemVersion", versionStr)
	return storage.ServeFileContent(w, r, diskPath, meta.Node.Name, mimeType, meta.Node.UpdatedAt, false)
}

func (b pgWOPIBackend) StageDir() string {
	return b.h.Storage.UploadsDir()
}

func (b pgWOPIBackend) SaveNewVersion(ctx context.Context, actorID uuid.UUID, node permissions.NodeRecord, tmpPath string, size int64, shaHex string) wopiSaveResult {
	updated, newVerID, newVerNum, status, code, msg := b.h.saveNewVersionFromTempFile(ctx, actorID, node, tmpPath, size, shaHex, nil)
	return wopiSaveResult{
		Updated:       updated,
		VersionID:     newVerID,
		VersionNumber: newVerNum,
		HTTPStatus:    status,
		ErrorCode:     code,
		ErrorMsg:      msg,
	}
}

func (b pgWOPIBackend) AfterSave(ctx context.Context, r *http.Request, actorID uuid.UUID, res wopiSaveResult, size int64) {
	actorPtr := &actorID
	b.h.emitAudit(ctx, r, security.SeverityInfo, security.EventOfficeDocSaved, actorPtr, "node:"+res.Updated.ID.String(), map[string]any{
		"engine":         "collabora",
		"protocol":       "wopi",
		"version_id":     res.VersionID.String(),
		"version_number": res.VersionNumber,
		"size_bytes":     size,
	})
	if b.h.Events != nil {
		b.h.Events.PublishToSpace(ctx, res.Updated.SpaceID, events.Envelope{
			Event:         "office.saved",
			SpaceID:       res.Updated.SpaceID.String(),
			NodeID:        res.Updated.ID.String(),
			VersionID:     res.VersionID.String(),
			VersionNumber: res.VersionNumber,
			Name:          res.Updated.Name,
		})
	}
	b.h.publishNodeEvent(ctx, "node.updated", res.Updated.SpaceID, res.Updated.ID, res.Updated.ParentID, &res.Updated.IsFolder, res.Updated.Name, nil)
}

func (h *Handler) getWOPIBackend() wopiBackend {
	if h.WOPI != nil {
		return h.WOPI
	}
	return pgWOPIBackend{h: h}
}

func (h *Handler) verifyWOPIRequest(w http.ResponseWriter, r *http.Request, backend wopiBackend) (uuid.UUID, *office.WOPIClaims, bool) {
	nodeID, ok := parseUUIDParam(w, r, "nodeId")
	if !ok {
		return uuid.Nil, nil, false
	}

	rawToken := office.ExtractWOPIToken(r)
	if rawToken == "" {
		models.WriteError(w, http.StatusUnauthorized, "MISSING_WOPI_TOKEN", "Missing WOPI access token")
		return uuid.Nil, nil, false
	}
	secret := ""
	if h.Cfg != nil {
		secret = h.Cfg.OfficeJWTSecret
	}
	claims, err := office.VerifyWOPIToken(secret, rawToken)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_WOPI_TOKEN", "Invalid or expired WOPI access token")
		return uuid.Nil, nil, false
	}
	if !strings.EqualFold(claims.NodeID, nodeID.String()) {
		models.WriteError(w, http.StatusUnauthorized, "WOPI_NODE_MISMATCH", "WOPI access token does not match node ID")
		return uuid.Nil, nil, false
	}

	if claims.PublicLinkID != "" {
		linkID, pErr := uuid.Parse(claims.PublicLinkID)
		if pErr != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Invalid public link reference")
			return uuid.Nil, nil, false
		}
		if status, code, msg := backend.ValidatePublicLink(r.Context(), linkID); code != "" {
			models.WriteError(w, status, code, msg)
			return uuid.Nil, nil, false
		}
	}

	if h.Office != nil {
		h.Office.TouchAsync()
	}
	return nodeID, claims, true
}

func formatWOPIVersion(verNum int) string {
	if verNum <= 0 {
		verNum = 1
	}
	return strconv.Itoa(verNum)
}

func (h *Handler) resolveWOPIPostMessageOrigin(claims *office.WOPIClaims) string {
	if claims != nil && strings.TrimSpace(claims.PublicOrigin) != "" {
		return strings.TrimSpace(claims.PublicOrigin)
	}
	if h.Cfg != nil && strings.TrimSpace(h.Cfg.PublicURL) != "" {
		return strings.TrimRight(strings.TrimSpace(h.Cfg.PublicURL), "/")
	}
	return ""
}

// WOPICheckFileInfo serves GET /api/v1/wopi/files/{nodeId}.
func (h *Handler) WOPICheckFileInfo(w http.ResponseWriter, r *http.Request) {
	backend := h.getWOPIBackend()
	nodeID, claims, ok := h.verifyWOPIRequest(w, r, backend)
	if !ok {
		return
	}

	meta, status, code, msg := backend.LoadFile(r.Context(), nodeID)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}

	canWrite := claims.CanEdit && claims.PublicLinkID == ""
	if canWrite {
		if actorID, err := uuid.Parse(claims.UserID); err == nil {
			allowed, wErr := backend.CanWrite(r.Context(), actorID, nodeID)
			canWrite = wErr == nil && allowed
		} else {
			canWrite = false
		}
	}

	ownerID := ""
	if meta.Node.CreatedBy != nil {
		ownerID = meta.Node.CreatedBy.String()
	}
	verStr := formatWOPIVersion(meta.VersionNumber)
	w.Header().Set("X-WOPI-ItemVersion", verStr)

	models.WriteJSON(w, http.StatusOK, WOPICheckFileInfoResponse{
		BaseFileName:            meta.Node.Name,
		OwnerId:                 ownerID,
		Size:                    meta.Node.SizeBytes,
		UserId:                  claims.UserID,
		UserFriendlyName:        claims.UserName,
		Version:                 verStr,
		LastModifiedTime:        meta.Node.UpdatedAt.UTC().Format(time.RFC3339),
		UserCanWrite:            canWrite,
		UserCanNotWriteRelative: true,
		SupportsUpdate:          true,
		SupportsRename:          false,
		SupportsLocks:           false,
		SupportsGetLock:         false,
		ReadOnly:                !canWrite,
		PostMessageOrigin:       h.resolveWOPIPostMessageOrigin(claims),
		BreadcrumbBrandName:     "NexDrive",
		DisablePrint:            false,
		DisableExport:           false,
		EnableOwnerTermination:  false,
	})
}

// WOPIGetFile serves GET /api/v1/wopi/files/{nodeId}/contents.
func (h *Handler) WOPIGetFile(w http.ResponseWriter, r *http.Request) {
	backend := h.getWOPIBackend()
	nodeID, _, ok := h.verifyWOPIRequest(w, r, backend)
	if !ok {
		return
	}

	meta, status, code, msg := backend.LoadFile(r.Context(), nodeID)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}

	verStr := formatWOPIVersion(meta.VersionNumber)
	if err := backend.ServeFile(w, r, meta, verStr); err != nil {
		models.WriteError(w, http.StatusNotFound, "FILE_MISSING", "Stored file content not found")
	}
}

// WOPIPutFile serves POST /api/v1/wopi/files/{nodeId}/contents.
func (h *Handler) WOPIPutFile(w http.ResponseWriter, r *http.Request) {
	backend := h.getWOPIBackend()
	nodeID, claims, ok := h.verifyWOPIRequest(w, r, backend)
	if !ok {
		return
	}

	if !claims.CanEdit || claims.PublicLinkID != "" {
		models.WriteError(w, http.StatusForbidden, "READ_ONLY", "WOPI token does not grant write permission")
		return
	}

	actorID, err := uuid.Parse(claims.UserID)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_WOPI_TOKEN", "Invalid user ID in WOPI token")
		return
	}

	allowed, err := backend.CanWrite(r.Context(), actorID, nodeID)
	if err != nil || !allowed {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission revoked or unavailable")
		return
	}

	meta, status, code, msg := backend.LoadFile(r.Context(), nodeID)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}

	// Stage upload into a temporary file so active storage is never left partial on error.
	tmpFile, err := os.CreateTemp(backend.StageDir(), "wopi-save-*.tmp")
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to stage document bytes")
		return
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)

	hasher := sha256.New()
	mw := io.MultiWriter(tmpFile, hasher)
	written, copyErr := io.Copy(mw, io.LimitReader(r.Body, office.MaxDownloadBytes+1))
	closeErr := tmpFile.Close()
	if copyErr != nil {
		models.WriteError(w, http.StatusBadRequest, "READ_ERROR", "Failed to read request body")
		return
	}
	if closeErr != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to flush staged content")
		return
	}
	if written > office.MaxDownloadBytes {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "CONTENT_TOO_LARGE", fmt.Sprintf("File exceeds maximum size of %d bytes", office.MaxDownloadBytes))
		return
	}
	shaHex := hex.EncodeToString(hasher.Sum(nil))

	res := backend.SaveNewVersion(r.Context(), actorID, meta.Node, tmpPath, written, shaHex)
	if res.ErrorCode != "" {
		slog.Warn("wopi PutFile save failed", "node_id", nodeID, "code", res.ErrorCode, "msg", res.ErrorMsg, "http_status", res.HTTPStatus)
		models.WriteError(w, res.HTTPStatus, res.ErrorCode, res.ErrorMsg)
		return
	}

	backend.AfterSave(r.Context(), r, actorID, res, written)

	verStr := formatWOPIVersion(res.VersionNumber)
	w.Header().Set("X-WOPI-ItemVersion", verStr)
	models.WriteJSON(w, http.StatusOK, WOPIPutFileResponse{
		LastModifiedTime: res.Updated.UpdatedAt.UTC().Format(time.RFC3339),
		ItemVersion:      verStr,
	})
}
