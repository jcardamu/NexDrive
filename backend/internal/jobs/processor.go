package jobs

import (
	"context"
	"errors"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/storage"
)

// ProcessorDescriptor describes a registered FileProcessor exposed at GET /api/v1/jobs/processors.
type ProcessorDescriptor struct {
	Type               string         `json:"type"`
	Name               string         `json:"name"`
	Description        string         `json:"description"`
	SupportedMimeTypes []string       `json:"supported_mime_types"`
	Enabled            bool           `json:"enabled"`
	ParamsSchema       map[string]any `json:"params_schema,omitempty"`
}

// ProgressReporter persists progress updates and publishes job.updated SSE events.
type ProgressReporter func(ctx context.Context, progress int) error

// ProcessRequest is passed to a FileProcessor when executing a background job.
type ProcessRequest struct {
	JobID       uuid.UUID
	UserID      uuid.UUID
	InputNodeID *uuid.UUID
	Payload     json.RawMessage
	Report      ProgressReporter
}

// ProcessResult holds the optional output node and structured metadata produced by a FileProcessor.
type ProcessResult struct {
	OutputNodeID *uuid.UUID
	ResultJSON   map[string]any
}

// SavedOutput describes a persisted output node or new file version.
type SavedOutput struct {
	NodeID    uuid.UUID
	VersionID uuid.UUID
	SpaceID   uuid.UUID
	ParentID  *uuid.UUID
	Name      string
	MimeType  string
	SizeBytes int64
}

// FileProcessor is the Phase 2 backend plugin interface for durable background file tasks.
type FileProcessor interface {
	Type() string
	Descriptor() ProcessorDescriptor
	Process(ctx context.Context, req ProcessRequest) (ProcessResult, error)
}

// ProcessorDeps provides shared backend dependencies to FileProcessor implementations.
type ProcessorDeps struct {
	Pool        *pgxpool.Pool
	Storage     *storage.LocalStorage
	Perm        *permissions.Evaluator
	Events      *events.Publisher
	Jobs        *Client
	TempJobsDir string
}

// ReadableNodeInfo describes an authorized input node and its physical blob path.
type ReadableNodeInfo struct {
	Node        permissions.NodeRecord
	StoragePath string
}

// MimeByExtension resolves a canonical MIME type from a filename extension, covering media & office types.
func MimeByExtension(filename string) string {
	ext := strings.ToLower(strings.TrimSpace(filepath.Ext(filename)))
	switch ext {
	case ".pdf":
		return "application/pdf"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".bmp":
		return "image/bmp"
	case ".tif", ".tiff":
		return "image/tiff"
	case ".heic":
		return "image/heic"
	case ".heif":
		return "image/heif"
	case ".avif":
		return "image/avif"
	case ".svg":
		return "image/svg+xml"
	case ".ico":
		return "image/x-icon"
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".mkv":
		return "video/x-matroska"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	case ".avi":
		return "video/x-msvideo"
	case ".flv":
		return "video/x-flv"
	case ".wmv":
		return "video/x-ms-wmv"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	case ".flac":
		return "audio/flac"
	case ".ogg":
		return "audio/ogg"
	case ".opus":
		return "audio/opus"
	case ".m4a":
		return "audio/mp4"
	case ".aac":
		return "audio/aac"
	case ".wma":
		return "audio/x-ms-wma"
	case ".txt", ".rst", ".tex":
		return "text/plain; charset=utf-8"
	case ".md":
		return "text/markdown; charset=utf-8"
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	case ".tsv":
		return "text/tab-separated-values; charset=utf-8"
	case ".rtf":
		return "application/rtf"
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".doc":
		return "application/msword"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".xls":
		return "application/vnd.ms-excel"
	case ".pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	case ".ppt":
		return "application/vnd.ms-powerpoint"
	case ".odt":
		return "application/vnd.oasis.opendocument.text"
	case ".ods":
		return "application/vnd.oasis.opendocument.spreadsheet"
	case ".odp":
		return "application/vnd.oasis.opendocument.presentation"
	case ".epub":
		return "application/epub+zip"
	case ".zip":
		return "application/zip"
	case ".tar":
		return "application/x-tar"
	case ".gz", ".tgz":
		return "application/gzip"
	case ".7z":
		return "application/x-7z-compressed"
	}
	if m := mime.TypeByExtension(ext); m != "" {
		return m
	}
	return "application/octet-stream"
}

func sanitizeProcessedNodeName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || len(trimmed) > 255 {
		return "", fmt.Errorf("invalid node name %q", name)
	}
	if trimmed == "." || trimmed == ".." || strings.ContainsAny(trimmed, "/\\\x00") {
		return "", fmt.Errorf("unsafe node name %q", name)
	}
	return trimmed, nil
}

func (d ProcessorDeps) checkTargetWriteAccess(ctx context.Context, userID, spaceID uuid.UUID, parentID *uuid.UUID) error {
	if parentID != nil {
		capab, parent, err := d.Perm.CheckNode(ctx, userID, *parentID)
		if err != nil {
			return err
		}
		if !capab.CanWrite || !parent.IsFolder || parent.TrashedAt != nil || parent.SpaceID != spaceID {
			return permissions.ErrForbidden
		}
		return nil
	}
	capab, _, err := d.Perm.CheckSpace(ctx, userID, spaceID)
	if err != nil {
		return err
	}
	if !capab.CanWrite {
		return permissions.ErrForbidden
	}
	return nil
}

// GetReadableNodePath verifies user read permission and resolves the current version blob path.
func (d ProcessorDeps) GetReadableNodePath(ctx context.Context, userID, nodeID uuid.UUID) (permissions.NodeRecord, string, error) {
	capab, node, err := d.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		return node, "", err
	}
	if !capab.CanRead || node.TrashedAt != nil {
		return node, "", permissions.ErrForbidden
	}
	if node.IsFolder || node.CurrentVersionID == nil {
		return node, "", fmt.Errorf("input node has no file content")
	}
	var storageKey string
	if err := d.Pool.QueryRow(ctx, `SELECT storage_key FROM node_versions WHERE id = $1`, *node.CurrentVersionID).Scan(&storageKey); err != nil {
		return node, "", fmt.Errorf("load version storage key: %w", err)
	}
	diskPath, err := d.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		return node, "", err
	}
	return node, diskPath, nil
}

// CreateProcessedFolder idempotently resolves a unique folder name, creates the folder in DB and on disk, and publishes node.created.
func (d ProcessorDeps) CreateProcessedFolder(ctx context.Context, userID, spaceID uuid.UUID, parentID *uuid.UUID, folderName string) (uuid.UUID, error) {
	cleanName, err := sanitizeProcessedNodeName(folderName)
	if err != nil {
		return uuid.Nil, err
	}
	if err := d.checkTargetWriteAccess(ctx, userID, spaceID, parentID); err != nil {
		return uuid.Nil, err
	}

	tx, err := d.Pool.Begin(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	defer tx.Rollback(ctx)

	finalName, err := ResolveUniqueNameTx(ctx, tx, spaceID, parentID, cleanName)
	if err != nil {
		return uuid.Nil, err
	}

	folderID := uuid.New()
	if _, err := tx.Exec(ctx, `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, thumbnail_status, created_by)
		VALUES ($1, $2, $3, $4, TRUE, 'inode/directory', 0, 'none', $5)
	`, folderID, spaceID, parentID, finalName, userID); err != nil {
		return uuid.Nil, err
	}

	folderKey, err := storage.ResolveNodeActiveKey(ctx, tx, spaceID, parentID, finalName)
	if err != nil {
		return uuid.Nil, err
	}
	if err := d.Storage.EnsureDir(folderKey); err != nil {
		return uuid.Nil, fmt.Errorf("create folder on disk: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return uuid.Nil, err
	}

	d.publishNodeCreated(ctx, spaceID, folderID, parentID, true, finalName)
	return folderID, nil
}

// EnsureProcessedSubfolder returns an existing active folder at (spaceID, parentID, folderName) or creates it cleanly.
func (d ProcessorDeps) EnsureProcessedSubfolder(ctx context.Context, userID, spaceID uuid.UUID, parentID *uuid.UUID, folderName string) (uuid.UUID, error) {
	cleanName, err := sanitizeProcessedNodeName(folderName)
	if err != nil {
		return uuid.Nil, err
	}
	if err := d.checkTargetWriteAccess(ctx, userID, spaceID, parentID); err != nil {
		return uuid.Nil, err
	}

	tx, err := d.Pool.Begin(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	defer tx.Rollback(ctx)

	var existingID uuid.UUID
	var isFolder bool
	err = tx.QueryRow(ctx, `
		SELECT id, is_folder FROM nodes
		WHERE space_id = $1
		  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)
		  AND LOWER(name) = LOWER($3)
		  AND trashed_at IS NULL
	`, spaceID, parentID, cleanName).Scan(&existingID, &isFolder)
	if err == nil {
		if isFolder {
			if folderKey, kErr := storage.ResolveNodeActiveKey(ctx, tx, spaceID, parentID, cleanName); kErr == nil {
				_ = d.Storage.EnsureDir(folderKey)
			}
			_ = tx.Commit(ctx)
			return existingID, nil
		}
		// Name collides with an existing file; pick a unique folder name instead.
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, err
	}

	finalName, err := ResolveUniqueNameTx(ctx, tx, spaceID, parentID, cleanName)
	if err != nil {
		return uuid.Nil, err
	}

	folderID := uuid.New()
	if _, err := tx.Exec(ctx, `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, thumbnail_status, created_by)
		VALUES ($1, $2, $3, $4, TRUE, 'inode/directory', 0, 'none', $5)
	`, folderID, spaceID, parentID, finalName, userID); err != nil {
		return uuid.Nil, err
	}

	folderKey, err := storage.ResolveNodeActiveKey(ctx, tx, spaceID, parentID, finalName)
	if err != nil {
		return uuid.Nil, err
	}
	if err := d.Storage.EnsureDir(folderKey); err != nil {
		return uuid.Nil, fmt.Errorf("create subfolder on disk: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return uuid.Nil, err
	}

	d.publishNodeCreated(ctx, spaceID, folderID, parentID, true, finalName)
	return folderID, nil
}

// SaveProcessedOutputNode persists a newly generated output file into the target space/parent with quota checks.
func (d ProcessorDeps) SaveProcessedOutputNode(ctx context.Context, userID, spaceID uuid.UUID, parentID *uuid.UUID, filename string, content io.Reader) (uuid.UUID, error) {
	out, err := d.SaveProcessedOutputNodeDetailed(ctx, userID, spaceID, parentID, filename, content)
	return out.NodeID, err
}

// SaveProcessedOutputNodeDetailed persists a newly generated output file and returns its metadata.
func (d ProcessorDeps) SaveProcessedOutputNodeDetailed(ctx context.Context, userID, spaceID uuid.UUID, parentID *uuid.UUID, filename string, content io.Reader) (SavedOutput, error) {
	cleanName, err := sanitizeProcessedNodeName(filename)
	if err != nil {
		return SavedOutput{}, err
	}
	if err := d.checkTargetWriteAccess(ctx, userID, spaceID, parentID); err != nil {
		return SavedOutput{}, err
	}

	nodeID := uuid.New()
	versionID := uuid.New()
	mimeType := MimeByExtension(cleanName)
	thumbStatus := "none"
	if IsPreviewableMime(mimeType) {
		thumbStatus = "pending"
	}

	tx, err := d.Pool.Begin(ctx)
	if err != nil {
		return SavedOutput{}, err
	}
	defer tx.Rollback(ctx)

	// Ensure unique filename in target folder.
	finalName, err := ResolveUniqueNameTx(ctx, tx, spaceID, parentID, cleanName)
	if err != nil {
		return SavedOutput{}, err
	}
	storageKey, err := storage.ResolveNodeActiveKey(ctx, tx, spaceID, parentID, finalName)
	if err != nil {
		return SavedOutput{}, err
	}
	sizeBytes, shaHex, err := d.Storage.SaveStreamToKey(storageKey, content)
	if err != nil {
		return SavedOutput{}, fmt.Errorf("save output stream: %w", err)
	}

	// Lock user and space rows for quota check.
	var userQuota *int64
	var userUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&userQuota, &userUsed); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}
	if userQuota != nil && *userQuota > 0 && userUsed+sizeBytes > *userQuota {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, fmt.Errorf("user storage quota exceeded")
	}

	var spaceQuota *int64
	var spaceUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, spaceID).Scan(&spaceQuota, &spaceUsed); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}
	if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+sizeBytes > *spaceQuota {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, fmt.Errorf("space storage quota exceeded")
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, created_by)
		VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9)
	`, nodeID, spaceID, parentID, finalName, mimeType, sizeBytes, shaHex, thumbStatus, userID); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, 1, $3, $4, $5, $6)
	`, versionID, nodeID, sizeBytes, shaHex, storageKey, userID); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}

	if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, nodeID, versionID); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}

	if _, err := tx.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, userID, sizeBytes); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, spaceID, sizeBytes); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return SavedOutput{}, err
	}

	if thumbStatus == "pending" && d.Jobs != nil {
		_ = d.Jobs.EnqueueThumbnail(ctx, nodeID, versionID)
	}
	d.publishNodeCreated(ctx, spaceID, nodeID, parentID, false, finalName)

	return SavedOutput{
		NodeID:    nodeID,
		VersionID: versionID,
		SpaceID:   spaceID,
		ParentID:  parentID,
		Name:      finalName,
		MimeType:  mimeType,
		SizeBytes: sizeBytes,
	}, nil
}

// SaveProcessedFromFile streams a local temp file directly to storage without buffering in RAM.
func (d ProcessorDeps) SaveProcessedFromFile(ctx context.Context, userID, spaceID uuid.UUID, parentID *uuid.UUID, filename, filePath string) (SavedOutput, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return SavedOutput{}, fmt.Errorf("open processed file: %w", err)
	}
	defer f.Close()
	return d.SaveProcessedOutputNodeDetailed(ctx, userID, spaceID, parentID, filename, f)
}

// SaveProcessedNewVersion archives the previous active version to .versions/, writes content as version N+1,
// checks quota, updates node metadata, enqueues thumbnail generation, and publishes node.updated.
func (d ProcessorDeps) SaveProcessedNewVersion(ctx context.Context, userID, nodeID uuid.UUID, content io.Reader) (SavedOutput, error) {
	capab, node, err := d.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		return SavedOutput{}, err
	}
	if !capab.CanWrite || node.IsFolder || node.TrashedAt != nil {
		return SavedOutput{}, permissions.ErrForbidden
	}

	tx, err := d.Pool.Begin(ctx)
	if err != nil {
		return SavedOutput{}, err
	}
	defer tx.Rollback(ctx)

	var spaceID uuid.UUID
	var parentID *uuid.UUID
	var name, mimeType string
	var prevVerID *uuid.UUID
	if err := tx.QueryRow(ctx, `
		SELECT space_id, parent_id, name, mime_type, current_version_id
		FROM nodes
		WHERE id = $1 AND trashed_at IS NULL AND is_folder = FALSE
		FOR UPDATE
	`, nodeID).Scan(&spaceID, &parentID, &name, &mimeType, &prevVerID); err != nil {
		return SavedOutput{}, fmt.Errorf("lock node for new version: %w", err)
	}

	var userQuota *int64
	var userUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&userQuota, &userUsed); err != nil {
		return SavedOutput{}, err
	}
	var spaceQuota *int64
	var spaceUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, spaceID).Scan(&spaceQuota, &spaceUsed); err != nil {
		return SavedOutput{}, err
	}

	var maxVer int
	if err := tx.QueryRow(ctx, `SELECT COALESCE(MAX(version_number), 0) FROM node_versions WHERE node_id = $1`, nodeID).Scan(&maxVer); err != nil {
		return SavedOutput{}, err
	}
	nextVer := maxVer + 1
	newVerID := uuid.New()

	activeKey, err := storage.ResolveNodeActiveKey(ctx, tx, spaceID, parentID, name)
	if err != nil {
		return SavedOutput{}, err
	}

	var archivedFrom, archivedTo string
	if prevVerID != nil {
		var prevVerNum int
		var prevKey string
		if err := tx.QueryRow(ctx, `SELECT version_number, storage_key FROM node_versions WHERE id = $1`, *prevVerID).Scan(&prevVerNum, &prevKey); err == nil && prevKey != "" {
			archKey := storage.ArchivedVersionStorageKey(spaceID, nodeID, *prevVerID, prevVerNum, name)
			if mvErr := d.Storage.MoveBlob(prevKey, archKey); mvErr == nil {
				archivedFrom = prevKey
				archivedTo = archKey
				if _, uErr := tx.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *prevVerID, archKey); uErr != nil {
					_ = d.Storage.MoveBlob(archKey, prevKey)
					return SavedOutput{}, uErr
				}
			}
		}
	}

	revertArchived := func() {
		if archivedFrom != "" && archivedTo != "" {
			_ = d.Storage.MoveBlob(archivedTo, archivedFrom)
		}
	}

	sizeBytes, shaHex, err := d.Storage.SaveStreamToKey(activeKey, content)
	if err != nil {
		revertArchived()
		return SavedOutput{}, fmt.Errorf("save new version stream: %w", err)
	}

	if userQuota != nil && *userQuota > 0 && userUsed+sizeBytes > *userQuota {
		_ = d.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, fmt.Errorf("user storage quota exceeded")
	}
	if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+sizeBytes > *spaceQuota {
		_ = d.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, fmt.Errorf("space storage quota exceeded")
	}

	thumbStatus := "none"
	if IsPreviewableMime(mimeType) {
		thumbStatus = "pending"
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, newVerID, nodeID, nextVer, sizeBytes, shaHex, activeKey, userID); err != nil {
		_ = d.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, err
	}

	if _, err := tx.Exec(ctx, `
		UPDATE nodes
		SET current_version_id = $2, size_bytes = $3, sha256 = $4, thumbnail_status = $5, updated_at = NOW()
		WHERE id = $1
	`, nodeID, newVerID, sizeBytes, shaHex, thumbStatus); err != nil {
		_ = d.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, err
	}

	if sizeBytes > 0 {
		if _, err := tx.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, userID, sizeBytes); err != nil {
			_ = d.Storage.DeleteBlob(activeKey)
			revertArchived()
			return SavedOutput{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, spaceID, sizeBytes); err != nil {
			_ = d.Storage.DeleteBlob(activeKey)
			revertArchived()
			return SavedOutput{}, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		_ = d.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, err
	}

	if thumbStatus == "pending" && d.Jobs != nil {
		_ = d.Jobs.EnqueueThumbnail(ctx, nodeID, newVerID)
	}
	if d.Events != nil {
		var pStr *string
		if parentID != nil {
			s := parentID.String()
			pStr = &s
		}
		isFolder := false
		d.Events.PublishToSpace(ctx, spaceID, events.Envelope{
			Event:     "node.updated",
			SpaceID:   spaceID.String(),
			NodeID:    nodeID.String(),
			ParentID:  pStr,
			VersionID: newVerID.String(),
			IsFolder:  &isFolder,
			Name:      name,
			ThumbStat: thumbStatus,
		})
	}

	return SavedOutput{
		NodeID:    nodeID,
		VersionID: newVerID,
		SpaceID:   spaceID,
		ParentID:  parentID,
		Name:      name,
		MimeType:  mimeType,
		SizeBytes: sizeBytes,
	}, nil
}

// SaveProcessedNewVersionFromFile streams a local temp file as a new version of nodeID.
func (d ProcessorDeps) SaveProcessedNewVersionFromFile(ctx context.Context, userID, nodeID uuid.UUID, filePath string) (SavedOutput, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return SavedOutput{}, fmt.Errorf("open new version file: %w", err)
	}
	defer f.Close()
	return d.SaveProcessedNewVersion(ctx, userID, nodeID, f)
}

func (d ProcessorDeps) publishNodeCreated(ctx context.Context, spaceID, nodeID uuid.UUID, parentID *uuid.UUID, isFolder bool, name string) {
	if d.Events == nil {
		return
	}
	var pStr *string
	if parentID != nil {
		s := parentID.String()
		pStr = &s
	}
	d.Events.PublishToSpace(ctx, spaceID, events.Envelope{
		Event:    "node.created",
		SpaceID:  spaceID.String(),
		NodeID:   nodeID.String(),
		ParentID: pStr,
		IsFolder: &isFolder,
		Name:     name,
	})
}

// ProcessorRegistry stores registered FileProcessor instances by type.
type ProcessorRegistry struct {
	mu         sync.RWMutex
	processors map[string]FileProcessor
}

func NewProcessorRegistry() *ProcessorRegistry {
	return &ProcessorRegistry{
		processors: make(map[string]FileProcessor),
	}
}

func (r *ProcessorRegistry) Register(p FileProcessor) {
	r.mu.Lock()
	r.processors[p.Type()] = p
	r.mu.Unlock()
}

func (r *ProcessorRegistry) Get(typ string) (FileProcessor, bool) {
	r.mu.RLock()
	p, ok := r.processors[typ]
	r.mu.RUnlock()
	return p, ok
}

func (r *ProcessorRegistry) List() []ProcessorDescriptor {
	r.mu.RLock()
	out := make([]ProcessorDescriptor, 0, len(r.processors))
	for _, p := range r.processors {
		out = append(out, p.Descriptor())
	}
	r.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool {
		return out[i].Type < out[j].Type
	})
	return out
}
