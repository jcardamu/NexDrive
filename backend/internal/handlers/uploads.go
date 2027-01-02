package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/storage"
)

const uploadSessionTTL = 24 * time.Hour

type uploadSessionRow struct {
	models.UploadSession
	UploadedSet map[int]bool
}

func (h *Handler) CreateUploadSession(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.CreateUploadRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	if req.ParentID != nil {
		capab, parent, err := h.Perm.CheckNode(r.Context(), u.ID, *req.ParentID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite || !parent.IsFolder || parent.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Target parent folder is not writable")
			return
		}
		if parent.SpaceID != req.SpaceID {
			models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "parent_id does not belong to space_id")
			return
		}
	} else {
		capab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, req.SpaceID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required in space")
			return
		}
	}

	sess, status, code, msg := h.initUploadSession(r.Context(), &u.ID, nil, req.SpaceID, req.ParentID, req.RelativePath, req.Filename, req.MimeType, req.TotalSize, req.ChunkSize, req.ConflictStrategy)
	if status != 0 {
		models.WriteError(w, status, code, msg)
		return
	}
	models.WriteJSON(w, http.StatusCreated, sess)
}

func (h *Handler) initUploadSession(
	ctx context.Context,
	userID *uuid.UUID,
	publicLinkID *uuid.UUID,
	spaceID uuid.UUID,
	parentID *uuid.UUID,
	relativePath, rawFilename, mimeType string,
	totalSize int64,
	reqChunkSize *int,
	conflictStrategy string,
) (models.UploadSession, int, string, string) {
	filename, err := validateNodeName(rawFilename)
	if err != nil {
		return models.UploadSession{}, http.StatusBadRequest, "VALIDATION_ERROR", err.Error()
	}
	if _, err := sanitizeRelativePath(relativePath); err != nil {
		return models.UploadSession{}, http.StatusBadRequest, "VALIDATION_ERROR", err.Error()
	}
	if totalSize < 0 {
		return models.UploadSession{}, http.StatusBadRequest, "VALIDATION_ERROR", "total_size must be >= 0"
	}

	if conflictStrategy == "" {
		conflictStrategy = "rename"
	}
	switch conflictStrategy {
	case "rename", "replace", "fail":
	default:
		return models.UploadSession{}, http.StatusBadRequest, "VALIDATION_ERROR", "conflict_strategy must be rename, replace, or fail"
	}

	if strings.TrimSpace(mimeType) == "" {
		mimeType = mime.TypeByExtension(filepath.Ext(filename))
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
	}

	settings, err := h.getSystemSettings(ctx)
	if err != nil {
		return models.UploadSession{}, http.StatusInternalServerError, "DB_ERROR", "Failed to load system settings"
	}
	minChunk := 1 << 20
	maxChunk := settings.MaxUploadChunkMB * 1024 * 1024

	chunkSize := maxChunk
	if reqChunkSize != nil {
		cs := *reqChunkSize
		if cs > maxChunk {
			return models.UploadSession{}, http.StatusRequestEntityTooLarge, "CHUNK_TOO_LARGE", fmt.Sprintf("chunk_size exceeds max %d bytes", maxChunk)
		}
		validSmall := totalSize < int64(minChunk) && totalSize > 0 && cs == int(totalSize)
		validZero := totalSize == 0 && cs >= 1
		if cs < minChunk && !validSmall && !validZero {
			return models.UploadSession{}, http.StatusBadRequest, "VALIDATION_ERROR", "chunk_size must be at least 1 MiB (or equal to total_size for smaller files)"
		}
		chunkSize = cs
	}

	totalChunks := 1
	if totalSize > 0 {
		totalChunks = int((totalSize + int64(chunkSize) - 1) / int64(chunkSize))
	}

	// Pre-flight quota check.
	var spaceOwnerID uuid.UUID
	var spaceQuota *int64
	var spaceUsed int64
	if err := h.Pool.QueryRow(ctx, `SELECT owner_id, storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1`, spaceID).
		Scan(&spaceOwnerID, &spaceQuota, &spaceUsed); err != nil {
		return models.UploadSession{}, http.StatusNotFound, "SPACE_NOT_FOUND", "Target space not found"
	}
	if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+totalSize > *spaceQuota {
		return models.UploadSession{}, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "Space storage quota exceeded"
	}

	quotaUserID := spaceOwnerID
	if userID != nil {
		quotaUserID = *userID
	}
	var userQuota *int64
	var userUsed int64
	if err := h.Pool.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1`, quotaUserID).
		Scan(&userQuota, &userUsed); err != nil {
		return models.UploadSession{}, http.StatusNotFound, "USER_NOT_FOUND", "Quota owner not found"
	}
	if userQuota != nil && *userQuota > 0 && userUsed+totalSize > *userQuota {
		return models.UploadSession{}, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "User storage quota exceeded"
	}

	uploadID := uuid.New()
	if err := h.Storage.CreateUploadFile(uploadID); err != nil {
		return models.UploadSession{}, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to create upload temporary file"
	}

	expiresAt := time.Now().UTC().Add(uploadSessionTTL)
	var sess models.UploadSession
	var chunksRaw []byte
	err = h.Pool.QueryRow(ctx, `
		INSERT INTO upload_sessions (
			id, user_id, public_link_id, space_id, parent_id, relative_path, filename, mime_type,
			total_size, chunk_size, total_chunks, uploaded_chunks, conflict_strategy, status, expires_at
		)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '[]'::jsonb, $12, 'active', $13)
		RETURNING id, user_id, public_link_id, space_id, parent_id, relative_path, filename, mime_type,
		          total_size, chunk_size, total_chunks, uploaded_chunks, conflict_strategy, status, expires_at, created_at
	`, uploadID, userID, publicLinkID, spaceID, parentID, strings.ReplaceAll(strings.TrimSpace(relativePath), "\\", "/"),
		filename, mimeType, totalSize, chunkSize, totalChunks, conflictStrategy, expiresAt).Scan(
		&sess.ID, &sess.UserID, &sess.PublicLinkID, &sess.SpaceID, &sess.ParentID, &sess.RelativePath,
		&sess.Filename, &sess.MimeType, &sess.TotalSize, &sess.ChunkSize, &sess.TotalChunks,
		&chunksRaw, &sess.ConflictStrategy, &sess.Status, &sess.ExpiresAt, &sess.CreatedAt,
	)
	if err != nil {
		_ = h.Storage.DeleteUploadFile(uploadID)
		return models.UploadSession{}, http.StatusInternalServerError, "DB_ERROR", "Failed to create upload session"
	}
	sess.UploadedChunks = decodeChunksJSON(chunksRaw)
	return sess, 0, "", ""
}

func (h *Handler) GetUploadSession(w http.ResponseWriter, r *http.Request) {
	sess, ok := h.authorizeUploadSession(w, r)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusOK, sess.UploadSession)
}

func (h *Handler) AbortUploadSession(w http.ResponseWriter, r *http.Request) {
	sess, ok := h.authorizeUploadSession(w, r)
	if !ok {
		return
	}
	_, _ = h.Pool.Exec(r.Context(), `UPDATE upload_sessions SET status = 'aborted', updated_at = NOW() WHERE id = $1 AND status = 'active'`, sess.ID)
	_ = h.Storage.DeleteUploadFile(sess.ID)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) UploadChunk(w http.ResponseWriter, r *http.Request) {
	sess, ok := h.authorizeUploadSession(w, r)
	if !ok {
		return
	}
	if sess.Status != "active" {
		models.WriteError(w, http.StatusBadRequest, "UPLOAD_NOT_ACTIVE", "Upload session is not active")
		return
	}
	if sess.ExpiresAt.Before(time.Now().UTC()) {
		models.WriteError(w, http.StatusBadRequest, "UPLOAD_EXPIRED", "Upload session has expired")
		return
	}

	chunkIdx, err := strconv.Atoi(chi.URLParam(r, "chunk_index"))
	if err != nil || chunkIdx < 0 || chunkIdx >= sess.TotalChunks {
		models.WriteError(w, http.StatusBadRequest, "INVALID_CHUNK_INDEX", "chunk_index out of range")
		return
	}

	var expectedBytes int64
	if sess.TotalSize == 0 {
		expectedBytes = 0
	} else if chunkIdx < sess.TotalChunks-1 {
		expectedBytes = int64(sess.ChunkSize)
	} else {
		expectedBytes = sess.TotalSize - int64(chunkIdx)*int64(sess.ChunkSize)
	}

	if r.ContentLength > expectedBytes {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "CHUNK_TOO_LARGE", "Chunk exceeds expected byte size")
		return
	}

	offset := int64(chunkIdx) * int64(sess.ChunkSize)
	r.Body = http.MaxBytesReader(w, r.Body, expectedBytes+1)
	if err := h.Storage.WriteChunk(sess.ID, offset, r.Body, expectedBytes); err != nil {
		if strings.Contains(err.Error(), "http: request body too large") {
			models.WriteError(w, http.StatusRequestEntityTooLarge, "CHUNK_TOO_LARGE", "Chunk exceeds expected byte size")
			return
		}
		models.WriteError(w, http.StatusBadRequest, "CHUNK_SIZE_MISMATCH", err.Error())
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start chunk commit")
		return
	}
	defer tx.Rollback(r.Context())

	var chunksRaw []byte
	var status string
	if err := tx.QueryRow(r.Context(), `
		SELECT uploaded_chunks, status FROM upload_sessions WHERE id = $1 FOR UPDATE
	`, sess.ID).Scan(&chunksRaw, &status); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found")
		return
	}
	if status != "active" {
		models.WriteError(w, http.StatusBadRequest, "UPLOAD_NOT_ACTIVE", "Upload session is no longer active")
		return
	}

	chunks := addChunkIndex(decodeChunksJSON(chunksRaw), chunkIdx)
	newRaw, _ := json.Marshal(chunks)
	if _, err := tx.Exec(r.Context(), `
		UPDATE upload_sessions SET uploaded_chunks = $2, updated_at = NOW() WHERE id = $1
	`, sess.ID, newRaw); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to record uploaded chunk")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit chunk")
		return
	}

	sess.UploadedChunks = chunks
	models.WriteJSON(w, http.StatusOK, sess.UploadSession)
}

func (h *Handler) CompleteUploadSession(w http.ResponseWriter, r *http.Request) {
	sess, ok := h.authorizeUploadSession(w, r)
	if !ok {
		return
	}
	if sess.Status != "active" {
		models.WriteError(w, http.StatusBadRequest, "UPLOAD_NOT_ACTIVE", "Upload session is not active")
		return
	}
	if sess.ExpiresAt.Before(time.Now().UTC()) {
		models.WriteError(w, http.StatusBadRequest, "UPLOAD_EXPIRED", "Upload session has expired")
		return
	}

	for i := 0; i < sess.TotalChunks; i++ {
		if !sess.UploadedSet[i] {
			models.WriteError(w, http.StatusBadRequest, "INCOMPLETE_UPLOAD", fmt.Sprintf("Missing chunk %d", i))
			return
		}
	}

	segments, err := sanitizeRelativePath(sess.RelativePath)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}
	// If relative_path includes the filename itself at the end (common from webkitRelativePath),
	// strip only intermediate folders? Wait: docs/architecture.md says:
	// "relative_path (optional, e.g. '2026/Vacation/IMG_01.jpg')" AND "Intermediate directory segments ('ProjectA', 'src') are resolved/created idempotently"
	// Let's handle both cleanly: if last segment == sess.Filename, treat segments[:len-1] as folder path; otherwise all segments are folder path?
	// Wait: what if someone uploads folder "a/b" with filename "b"? Checking strings.EqualFold(segments[len(segments)-1], sess.Filename) is standard for webkitRelativePath ("ProjectA/src/main.go" + filename "main.go").
	// Wait: let's re-read docs/architecture.md line 226 & 245:
	// Line 226: relative_path (optional, e.g. "2026/Vacation/IMG_01.jpg"), filename
	// Line 244: "The client sends relative POSIX paths such as 'ProjectA/src/main.go'."
	// Line 246: "Intermediate directory segments (ProjectA, src) are resolved/created idempotently"
	// That confirms! If relative_path ends with filename, intermediate dirs are segments[:len-1]! If relative_path doesn't end with filename (e.g. caller passed just dir path "ProjectA/src"), create all segments.
	folderSegs := segments
	if len(folderSegs) > 0 && strings.EqualFold(strings.TrimSpace(folderSegs[len(folderSegs)-1]), strings.TrimSpace(sess.Filename)) {
		folderSegs = folderSegs[:len(folderSegs)-1]
	}

	var tx pgx.Tx
	var quotaUserID uuid.UUID
	for attempt := 0; attempt < 3; attempt++ {
		tx, err = h.Pool.Begin(r.Context())
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
			return
		}

		var currentStatus string
		if err := tx.QueryRow(r.Context(), `SELECT status FROM upload_sessions WHERE id = $1 FOR UPDATE`, sess.ID).Scan(&currentStatus); err != nil {
			_ = tx.Rollback(r.Context())
			if isRetryableLockError(err) && attempt < 2 {
				time.Sleep(time.Duration(attempt+1) * 25 * time.Millisecond)
				continue
			}
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found")
			return
		}
		if currentStatus != "active" {
			_ = tx.Rollback(r.Context())
			models.WriteError(w, http.StatusConflict, "UPLOAD_ALREADY_FINALIZED", "Upload session is not active")
			return
		}

		// Determine quota-paying user before locking rows so lock order is strictly users -> spaces
		// (matching nodes.go and jobs/processor.go to avoid AB/BA deadlocks).
		if sess.UserID != nil {
			quotaUserID = *sess.UserID
		} else {
			if err := tx.QueryRow(r.Context(), `SELECT owner_id FROM spaces WHERE id = $1`, sess.SpaceID).Scan(&quotaUserID); err != nil {
				_ = tx.Rollback(r.Context())
				slog.Warn("complete upload failed to resolve space owner", "upload_id", sess.ID, "space_id", sess.SpaceID, "err", err)
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve target space owner")
				return
			}
		}

		var userQuota *int64
		var userUsed int64
		if err := tx.QueryRow(r.Context(), `
			SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE
		`, quotaUserID).Scan(&userQuota, &userUsed); err != nil {
			_ = tx.Rollback(r.Context())
			if isRetryableLockError(err) && attempt < 2 {
				time.Sleep(time.Duration(attempt+1) * 25 * time.Millisecond)
				continue
			}
			slog.Warn("complete upload failed to lock user quota", "upload_id", sess.ID, "user_id", quotaUserID, "err", err)
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to lock user quota")
			return
		}
		if userQuota != nil && *userQuota > 0 && userUsed+sess.TotalSize > *userQuota {
			_ = tx.Rollback(r.Context())
			models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "User storage quota exceeded")
			return
		}

		var spaceQuota *int64
		var spaceUsed int64
		if err := tx.QueryRow(r.Context(), `
			SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE
		`, sess.SpaceID).Scan(&spaceQuota, &spaceUsed); err != nil {
			_ = tx.Rollback(r.Context())
			if isRetryableLockError(err) && attempt < 2 {
				time.Sleep(time.Duration(attempt+1) * 25 * time.Millisecond)
				continue
			}
			slog.Warn("complete upload failed to lock target space", "upload_id", sess.ID, "space_id", sess.SpaceID, "err", err)
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to lock target space")
			return
		}
		if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+sess.TotalSize > *spaceQuota {
			_ = tx.Rollback(r.Context())
			models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "Space storage quota exceeded")
			return
		}
		break
	}
	defer tx.Rollback(r.Context())

	// Resolve intermediate folders idempotently.
	targetParentID := sess.ParentID
	for _, seg := range folderSegs {
		newFolderID := uuid.New()
		_, err := tx.Exec(r.Context(), `
			INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, thumbnail_status, created_by)
			VALUES ($1, $2, $3, $4, TRUE, 'inode/directory', 0, 'none', $5)
			ON CONFLICT (space_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), LOWER(name))
			WHERE trashed_at IS NULL
			DO NOTHING
		`, newFolderID, sess.SpaceID, targetParentID, seg, sess.UserID)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create intermediate folder")
			return
		}

		var resolvedID uuid.UUID
		var isFolder bool
		err = tx.QueryRow(r.Context(), `
			SELECT id, is_folder FROM nodes
			WHERE space_id = $1
			  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)
			  AND LOWER(name) = LOWER($3)
			  AND trashed_at IS NULL
		`, sess.SpaceID, targetParentID, seg).Scan(&resolvedID, &isFolder)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve intermediate folder")
			return
		}
		if !isFolder {
			models.WriteError(w, http.StatusConflict, "NAME_CONFLICT_FILE", fmt.Sprintf("Path segment %q conflicts with an existing file", seg))
			return
		}
		if dirKey, kErr := storage.ResolveNodeActiveKey(r.Context(), tx, sess.SpaceID, targetParentID, seg); kErr == nil {
			_ = h.Storage.EnsureDir(dirKey)
		}
		targetParentID = &resolvedID
	}

	// Check conflict in target folder.
	var existingID uuid.UUID
	var existingIsFolder bool
	err = tx.QueryRow(r.Context(), `
		SELECT id, is_folder FROM nodes
		WHERE space_id = $1
		  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)
		  AND LOWER(name) = LOWER($3)
		  AND trashed_at IS NULL
	`, sess.SpaceID, targetParentID, sess.Filename).Scan(&existingID, &existingIsFolder)

	exists := (err == nil)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check destination name")
		return
	}

	finalName := sess.Filename
	replacing := false
	nodeID := uuid.New()
	versionID := uuid.New()
	versionNumber := 1

	if exists {
		switch sess.ConflictStrategy {
		case "fail":
			models.WriteError(w, http.StatusConflict, "NODE_ALREADY_EXISTS", "A file or folder with that name already exists")
			return
		case "replace":
			if existingIsFolder {
				models.WriteError(w, http.StatusConflict, "NAME_CONFLICT_FOLDER", "Cannot replace an existing folder with a file")
				return
			}
			replacing = true
			nodeID = existingID
			var maxVer int
			_ = tx.QueryRow(r.Context(), `SELECT COALESCE(MAX(version_number), 0) FROM node_versions WHERE node_id = $1`, nodeID).Scan(&maxVer)
			versionNumber = maxVer + 1
		default: // rename
			finalName, err = jobs.ResolveUniqueNameTx(r.Context(), tx, sess.SpaceID, targetParentID, sess.Filename)
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve unique filename")
				return
			}
		}
	}

	storageKey, err := storage.ResolveNodeActiveKey(r.Context(), tx, sess.SpaceID, targetParentID, finalName)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Failed to resolve target storage path")
		return
	}

	// If replacing an existing file, archive its current version into .versions/ first so active path is clean.
	var archivedPrevFrom, archivedPrevTo string
	if replacing {
		var prevVerID *uuid.UUID
		var prevVerNum int
		var prevKey string
		var existingActualName string
		err := tx.QueryRow(r.Context(), `
			SELECT n.name, n.current_version_id, COALESCE(nv.version_number, 0), COALESCE(nv.storage_key, '')
			FROM nodes n
			LEFT JOIN node_versions nv ON nv.id = n.current_version_id
			WHERE n.id = $1
		`, nodeID).Scan(&existingActualName, &prevVerID, &prevVerNum, &prevKey)
		if err == nil && prevVerID != nil && prevKey != "" {
			archKey := storage.ArchivedVersionStorageKey(sess.SpaceID, nodeID, *prevVerID, prevVerNum, existingActualName)
			if mvErr := h.Storage.MoveBlob(prevKey, archKey); mvErr == nil {
				archivedPrevFrom = prevKey
				archivedPrevTo = archKey
				if _, uErr := tx.Exec(r.Context(), `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *prevVerID, archKey); uErr != nil {
					_ = h.Storage.MoveBlob(archKey, prevKey)
					models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to archive previous version key")
					return
				}
			}
		}
	}

	revertArchived := func() {
		if archivedPrevFrom != "" && archivedPrevTo != "" {
			_ = h.Storage.MoveBlob(archivedPrevTo, archivedPrevFrom)
		}
	}

	// Normalize real image MIME type (e.g. Image Studio saving a transparent PNG version)
	// and optionally re-encode PNGs losslessly if strictly smaller.
	effectiveMime := sess.MimeType
	finalSize := sess.TotalSize
	if uploadPath, pErr := h.Storage.UploadPath(sess.ID); pErr == nil {
		effectiveMime = normalizeUploadedImageMime(uploadPath, sess.MimeType)
		if optSize, optimized := maybeOptimizePNGFile(uploadPath, effectiveMime, sess.TotalSize); optimized {
			finalSize = optSize
		}
	}

	// Finalize physical blob (verifies exact byte size, computes SHA-256, moves atomically).
	shaHex, err := h.Storage.FinalizeUploadToKey(sess.ID, storageKey, finalSize)
	if err != nil {
		revertArchived()
		models.WriteError(w, http.StatusBadRequest, "FINALIZE_FAILED", err.Error())
		return
	}

	thumbStatus := "none"
	if jobs.IsPreviewableMime(effectiveMime) {
		thumbStatus = "pending"
	}
	scanStatus := "clean"
	if h.Cfg != nil && h.Cfg.EnableAntivirus {
		scanStatus = "pending"
	}

	var committed permissions.NodeRecord
	if !replacing {
		err = tx.QueryRow(r.Context(), `
			INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, scan_status, quarantined_at, created_by)
			VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9, NULL, $10)
			RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
			          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
			          trashed_at, trashed_by, original_parent_id, original_path,
			          created_at, updated_at
		`, nodeID, sess.SpaceID, targetParentID, finalName, effectiveMime, finalSize, shaHex, thumbStatus, scanStatus, sess.UserID).Scan(
			&committed.ID, &committed.SpaceID, &committed.ParentID, &committed.Name, &committed.IsFolder, &committed.MimeType, &committed.SizeBytes,
			&committed.Sha256, &committed.CurrentVersionID, &committed.ThumbnailStatus, &committed.ScanStatus, &committed.QuarantinedAt, &committed.CreatedBy,
			&committed.TrashedAt, &committed.TrashedBy, &committed.OriginalParentID, &committed.OriginalPath,
			&committed.CreatedAt, &committed.UpdatedAt,
		)
	} else {
		err = tx.QueryRow(r.Context(), `
			UPDATE nodes
			SET mime_type = $2, size_bytes = $3, sha256 = $4, thumbnail_status = $5, scan_status = $6, quarantined_at = NULL, updated_at = NOW()
			WHERE id = $1
			RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
			          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
			          trashed_at, trashed_by, original_parent_id, original_path,
			          created_at, updated_at
		`, nodeID, effectiveMime, finalSize, shaHex, thumbStatus, scanStatus).Scan(
			&committed.ID, &committed.SpaceID, &committed.ParentID, &committed.Name, &committed.IsFolder, &committed.MimeType, &committed.SizeBytes,
			&committed.Sha256, &committed.CurrentVersionID, &committed.ThumbnailStatus, &committed.ScanStatus, &committed.QuarantinedAt, &committed.CreatedBy,
			&committed.TrashedAt, &committed.TrashedBy, &committed.OriginalParentID, &committed.OriginalPath,
			&committed.CreatedAt, &committed.UpdatedAt,
		)
	}
	if err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save node record")
		return
	}

	if _, err := tx.Exec(r.Context(), `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, versionID, nodeID, versionNumber, finalSize, shaHex, storageKey, sess.UserID); err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to insert file version")
		return
	}

	if _, err := tx.Exec(r.Context(), `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, nodeID, versionID); err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to link current version")
		return
	}
	committed.CurrentVersionID = &versionID

	if _, err := tx.Exec(r.Context(), `UPDATE upload_sessions SET status = 'completed', updated_at = NOW() WHERE id = $1`, sess.ID); err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to mark upload completed")
		return
	}

	if finalSize > 0 {
		_, _ = tx.Exec(r.Context(), `UPDATE users SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, quotaUserID, finalSize)
		_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, sess.SpaceID, finalSize)
	}

	actionName := "file.uploaded"
	eventName := "node.created"
	if replacing {
		actionName = "file.version_uploaded"
		eventName = "node.updated"
	}
	h.logActivity(r.Context(), tx, &sess.SpaceID, &nodeID, sess.UserID, actionName, map[string]any{"name": finalName, "size_bytes": finalSize})

	if err := tx.Commit(r.Context()); err != nil {
		_ = h.Storage.DeleteBlob(storageKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit upload")
		return
	}

	thumbSyncReady := false
	if thumbStatus == "pending" {
		if h.Thumbs != nil && strings.HasPrefix(strings.ToLower(effectiveMime), "image/") && finalSize <= maxSyncThumbnailBytes {
			thumbCtx, thumbCancel := context.WithTimeout(r.Context(), 3*time.Second)
			tErr := h.Thumbs.ProcessNode(thumbCtx, nodeID, versionID)
			thumbCancel()
			if tErr == nil {
				var curThumbStatus string
				if qErr := h.Pool.QueryRow(r.Context(), `
					SELECT thumbnail_status FROM nodes WHERE id = $1 AND current_version_id = $2
				`, nodeID, versionID).Scan(&curThumbStatus); qErr == nil && curThumbStatus == "ready" {
					committed.ThumbnailStatus = "ready"
					thumbSyncReady = true
				}
			}
		}
		if !thumbSyncReady && h.Jobs != nil {
			_ = h.Jobs.EnqueueThumbnail(r.Context(), nodeID, versionID)
		}
	}
	if scanStatus == "pending" && h.Jobs != nil {
		_ = h.Jobs.EnqueueClamAVScan(r.Context(), nodeID, versionID)
	}

	// Phase 8: best-effort full-text indexing & folder automation rules.
	if diskPath, dErr := h.Storage.ResolveStorageKey(storageKey); dErr == nil {
		h.indexNodeFileBestEffort(r.Context(), nodeID, diskPath, finalName, effectiveMime)
	}
	if targetParentID != nil && h.Jobs != nil {
		ruleActor := quotaUserID
		if sess.UserID != nil {
			ruleActor = *sess.UserID
		}
		h.triggerFolderRulesBestEffort(r.Context(), *targetParentID, nodeID, ruleActor, finalName, effectiveMime)
	}

	isFolder := false
	if thumbSyncReady && h.Events != nil {
		if !replacing {
			h.publishNodeEvent(r.Context(), eventName, committed.SpaceID, committed.ID, committed.ParentID, &isFolder, committed.Name, nil)
		}
		var pStr *string
		if committed.ParentID != nil {
			s := committed.ParentID.String()
			pStr = &s
		}
		h.Events.PublishToSpace(r.Context(), committed.SpaceID, events.Envelope{
			Event:     "node.updated",
			SpaceID:   committed.SpaceID.String(),
			NodeID:    committed.ID.String(),
			ParentID:  pStr,
			VersionID: versionID.String(),
			IsFolder:  &isFolder,
			Name:      committed.Name,
			ThumbStat: "ready",
		})
	} else {
		h.publishNodeEvent(r.Context(), eventName, committed.SpaceID, committed.ID, committed.ParentID, &isFolder, committed.Name, nil)
	}

	effPerm := "editor"
	if sess.UserID != nil {
		if c, _, pErr := h.Perm.CheckNode(r.Context(), *sess.UserID, committed.ID); pErr == nil {
			effPerm = c.EffectiveRole
		}
	}
	models.WriteJSON(w, http.StatusCreated, nodeRecordToModel(committed, false, effPerm, nil))
}

func (h *Handler) authorizeUploadSession(w http.ResponseWriter, r *http.Request) (uploadSessionRow, bool) {
	var out uploadSessionRow
	uploadID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return out, false
	}

	var chunksRaw []byte
	err := h.Pool.QueryRow(r.Context(), `
		SELECT id, user_id, public_link_id, space_id, parent_id, relative_path, filename, mime_type,
		       total_size, chunk_size, total_chunks, uploaded_chunks, conflict_strategy, status, expires_at, created_at
		FROM upload_sessions
		WHERE id = $1
	`, uploadID).Scan(
		&out.ID, &out.UserID, &out.PublicLinkID, &out.SpaceID, &out.ParentID, &out.RelativePath,
		&out.Filename, &out.MimeType, &out.TotalSize, &out.ChunkSize, &out.TotalChunks,
		&chunksRaw, &out.ConflictStrategy, &out.Status, &out.ExpiresAt, &out.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found")
			return out, false
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load upload session")
		return out, false
	}

	out.UploadedChunks = decodeChunksJSON(chunksRaw)
	out.UploadedSet = make(map[int]bool, len(out.UploadedChunks))
	for _, c := range out.UploadedChunks {
		out.UploadedSet[c] = true
	}

	if out.UserID != nil {
		rawTok := auth.ExtractAccessToken(r)
		if rawTok == "" {
			models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required")
			return out, false
		}
		claims, err := h.JWT.ParseAccessToken(rawTok)
		if err != nil {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid or expired access token")
			return out, false
		}
		if claims.Subject != out.UserID.String() {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Upload session belongs to another user")
			return out, false
		}
		var isActive bool
		var userRole string
		if err := h.Pool.QueryRow(r.Context(), `SELECT is_active, role FROM users WHERE id = $1`, *out.UserID).Scan(&isActive, &userRole); err != nil || !isActive {
			models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "User account is inactive or does not exist")
			return out, false
		}
		if claims.SessionID == "" {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Token missing session identifier")
			return out, false
		}
		sid, err := uuid.Parse(claims.SessionID)
		if err != nil {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid session identifier")
			return out, false
		}
		idleSeconds := int64(6 * 3600)
		if h.Cfg != nil && h.Cfg.SessionIdleTimeoutHours > 0 {
			idleSeconds = int64(h.Cfg.SessionIdleTimeoutHours) * 3600
		}
		var mfaVerified bool
		err = h.Pool.QueryRow(r.Context(), `
			SELECT mfa_verified
			FROM user_sessions
			WHERE id = $1
			  AND user_id = $2
			  AND revoked_at IS NULL
			  AND absolute_expires_at > NOW()
			  AND last_active_at + ($3 * INTERVAL '1 second') > NOW()
		`, sid, *out.UserID, idleSeconds).Scan(&mfaVerified)
		sessionValid := err == nil
		if sessionValid && !mfaVerified && h.is2FAMandatoryForRole(r.Context(), h.Pool, userRole) {
			models.WriteError(w, http.StatusForbidden, "MFA_REQUIRED", "Two-factor authentication verification is required")
			return out, false
		}
		if err != nil || !sessionValid {
			models.WriteError(w, http.StatusUnauthorized, "SESSION_EXPIRED", "Session has been revoked or expired")
			return out, false
		}
		return out, true
	}

	if out.PublicLinkID != nil {
		var token string
		var perm string
		var passHash *string
		var expiresAt *time.Time
		var trashedAt *time.Time
		err := h.Pool.QueryRow(r.Context(), `
			SELECT l.token, l.permission, l.password_hash, l.expires_at, n.trashed_at
			FROM public_links l
			JOIN nodes n ON n.id = l.node_id
			WHERE l.id = $1
		`, *out.PublicLinkID).Scan(&token, &perm, &passHash, &expiresAt, &trashedAt)
		if err != nil || trashedAt != nil || perm != "upload" {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Public upload link is no longer valid")
			return out, false
		}
		if expiresAt != nil && expiresAt.Before(time.Now().UTC()) {
			models.WriteError(w, http.StatusGone, "LINK_EXPIRED", "Public link has expired")
			return out, false
		}
		if passHash != nil {
			pubTok := auth.ExtractPublicToken(r)
			claims, err := h.JWT.ParsePublicToken(pubTok)
			if err != nil || claims.LinkID != out.PublicLinkID.String() {
				models.WriteError(w, http.StatusUnauthorized, "PUBLIC_PASSWORD_REQUIRED", "Public link password verification required")
				return out, false
			}
		}
		return out, true
	}

	models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Upload session has no valid owner")
	return out, false
}

func isRetryableLockError(err error) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return false
	}
	return pgErr.Code == "40P01" || pgErr.Code == "40001"
}

func decodeChunksJSON(raw []byte) []int {
	var chunks []int
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &chunks)
	}
	if chunks == nil {
		chunks = make([]int, 0)
	}
	return chunks
}

const (
	maxLosslessPNGBytes   = 10 * 1024 * 1024
	maxSyncThumbnailBytes = 15 * 1024 * 1024
)

// reencodeLosslessPNG re-encodes PNG bytes with BestCompression and returns the
// new slice only when strictly smaller (preserving pixels and alpha channel).
func reencodeLosslessPNG(raw []byte) ([]byte, bool) {
	if len(raw) == 0 || len(raw) > maxLosslessPNGBytes {
		return nil, false
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, false
	}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestCompression}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, false
	}
	if buf.Len() >= len(raw) {
		return nil, false
	}
	return buf.Bytes(), true
}

func maybeOptimizePNGFile(diskPath, mimeType string, sizeBytes int64) (int64, bool) {
	baseMime := strings.ToLower(strings.TrimSpace(strings.SplitN(mimeType, ";", 2)[0]))
	if baseMime != "image/png" || sizeBytes <= 0 || sizeBytes > maxLosslessPNGBytes {
		return sizeBytes, false
	}
	raw, err := os.ReadFile(diskPath)
	if err != nil || int64(len(raw)) > maxLosslessPNGBytes {
		return sizeBytes, false
	}
	opt, ok := reencodeLosslessPNG(raw)
	if !ok {
		return sizeBytes, false
	}
	tmpPath := diskPath + ".pngopt"
	if err := os.WriteFile(tmpPath, opt, 0o644); err != nil {
		return sizeBytes, false
	}
	if err := os.Rename(tmpPath, diskPath); err != nil {
		_ = os.Remove(tmpPath)
		return sizeBytes, false
	}
	return int64(len(opt)), true
}

// normalizeUploadedImageMime ensures image uploads (including Image Studio version saves
// that may output PNG/WebP bytes over an existing filename) record the true MIME type from
// file magic bytes while leaving non-image MIME types untouched.
func normalizeUploadedImageMime(diskPath, declaredMime string) string {
	base := strings.ToLower(strings.TrimSpace(strings.SplitN(declaredMime, ";", 2)[0]))
	if base != "" && base != "application/octet-stream" && !strings.HasPrefix(base, "image/") {
		return declaredMime
	}
	if detected, ok := sniffSupportedImageMime(diskPath); ok {
		return detected
	}
	return declaredMime
}

func addChunkIndex(chunks []int, idx int) []int {
	for _, c := range chunks {
		if c == idx {
			return chunks
		}
	}
	out := append(chunks, idx)
	sort.Ints(out)
	return out
}
