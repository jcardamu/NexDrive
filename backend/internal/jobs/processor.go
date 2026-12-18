package jobs

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"path/filepath"
	"sort"
	"sync"

	"github.com/google/uuid"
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

// ProcessResult holds the optional output node produced by a FileProcessor.
type ProcessResult struct {
	OutputNodeID *uuid.UUID
}

// FileProcessor is the Phase 2 backend plugin interface for durable background file tasks.
type FileProcessor interface {
	Type() string
	Descriptor() ProcessorDescriptor
	Process(ctx context.Context, req ProcessRequest) (ProcessResult, error)
}

// ProcessorDeps provides shared backend dependencies to FileProcessor implementations.
type ProcessorDeps struct {
	Pool    *pgxpool.Pool
	Storage *storage.LocalStorage
	Perm    *permissions.Evaluator
	Events  *events.Publisher
}

// ReadableNodeInfo describes an authorized input node and its physical blob path.
type ReadableNodeInfo struct {
	Node        permissions.NodeRecord
	StoragePath string
}

// GetReadableNodePath verifies user read permission and resolves the current version blob path.
func (d ProcessorDeps) GetReadableNodePath(ctx context.Context, userID, nodeID uuid.UUID) (permissions.NodeRecord, string, error) {
	capab, node, err := d.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		return node, "", err
	}
	if !capab.CanRead {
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

// SaveProcessedOutputNode persists a newly generated output file into the target space/parent with quota checks.
func (d ProcessorDeps) SaveProcessedOutputNode(ctx context.Context, userID, spaceID uuid.UUID, parentID *uuid.UUID, filename string, content io.Reader) (uuid.UUID, error) {
	capab, _, err := d.Perm.CheckSpace(ctx, userID, spaceID)
	if err != nil {
		return uuid.Nil, err
	}
	if !capab.CanWrite {
		return uuid.Nil, permissions.ErrForbidden
	}

	nodeID := uuid.New()
	versionID := uuid.New()
	sizeBytes, shaHex, err := d.Storage.SaveStream(spaceID, nodeID, versionID, content)
	if err != nil {
		return uuid.Nil, fmt.Errorf("save output stream: %w", err)
	}

	storageKey := storage.BlobStorageKey(spaceID, nodeID, versionID)
	mimeType := mime.TypeByExtension(filepath.Ext(filename))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	tx, err := d.Pool.Begin(ctx)
	if err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}
	defer tx.Rollback(ctx)

	// Lock user and space rows for quota check.
	var userQuota *int64
	var userUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&userQuota, &userUsed); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}
	if userQuota != nil && *userQuota > 0 && userUsed+sizeBytes > *userQuota {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, fmt.Errorf("user storage quota exceeded")
	}

	var spaceQuota *int64
	var spaceUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, spaceID).Scan(&spaceQuota, &spaceUsed); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}
	if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+sizeBytes > *spaceQuota {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, fmt.Errorf("space storage quota exceeded")
	}

	// Ensure unique filename in target folder.
	finalName, err := ResolveUniqueNameTx(ctx, tx, spaceID, parentID, filename)
	if err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, created_by)
		VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, 'none', $8)
	`, nodeID, spaceID, parentID, finalName, mimeType, sizeBytes, shaHex, userID); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, 1, $3, $4, $5, $6)
	`, versionID, nodeID, sizeBytes, shaHex, storageKey, userID); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}

	if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, nodeID, versionID); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}

	if _, err := tx.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, userID, sizeBytes); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}
	if _, err := tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, spaceID, sizeBytes); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		_ = d.Storage.DeleteBlob(storageKey)
		return uuid.Nil, err
	}

	if d.Events != nil {
		var pStr *string
		if parentID != nil {
			s := parentID.String()
			pStr = &s
		}
		isFolder := false
		d.Events.PublishToSpace(ctx, spaceID, events.Envelope{
			Event:    "node.created",
			SpaceID:  spaceID.String(),
			NodeID:   nodeID.String(),
			ParentID: pStr,
			IsFolder: &isFolder,
			Name:     finalName,
		})
	}

	return nodeID, nil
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
