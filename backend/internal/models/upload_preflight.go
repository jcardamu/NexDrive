package models

import (
	"time"

	"github.com/google/uuid"
)

// UploadPreflightItem describes a single local file planned for upload.
type UploadPreflightItem struct {
	ClientID     string `json:"client_id"`
	RelativePath string `json:"relative_path"`
	Filename     string `json:"filename"`
	SizeBytes    int64  `json:"size_bytes"`
	LastModified int64  `json:"last_modified,omitempty"`
	Sha256       string `json:"sha256,omitempty"`
}

// UploadPreflightRequest inspects a batch of planned uploads against existing nodes
// without creating upload sessions or modifying any data.
type UploadPreflightRequest struct {
	SpaceID  uuid.UUID             `json:"space_id"`
	ParentID *uuid.UUID            `json:"parent_id"`
	Items    []UploadPreflightItem `json:"items"`
}

// UploadConflictTargetMeta describes the existing node in NexDrive colliding with an upload.
type UploadConflictTargetMeta struct {
	ID        uuid.UUID `json:"id"`
	Name      string    `json:"name"`
	SizeBytes int64     `json:"size_bytes"`
	UpdatedAt time.Time `json:"updated_at"`
	MimeType  string    `json:"mime_type"`
	Sha256    *string   `json:"sha256"`
	IsFolder  bool      `json:"is_folder"`
}

// UploadConflictItem describes one collision detected during upload preflight.
type UploadConflictItem struct {
	ClientID           string                   `json:"client_id"`
	RelativePath       string                   `json:"relative_path"`
	Filename           string                   `json:"filename"`
	SourceSizeBytes    int64                    `json:"source_size_bytes"`
	SourceUpdatedAt    *time.Time               `json:"source_updated_at"`
	ConflictType       string                   `json:"conflict_type"`
	Reason             string                   `json:"reason"`
	BlockingSegment    string                   `json:"blocking_segment,omitempty"`
	TargetMeta         UploadConflictTargetMeta `json:"target_meta"`
	IsIdenticalContent bool                     `json:"is_identical_content"`
	AllowedActions     []string                 `json:"allowed_actions"`
}

// UploadPreflightResponse is returned by POST /api/v1/uploads/preflight.
type UploadPreflightResponse struct {
	SpaceID             uuid.UUID            `json:"space_id"`
	ParentID            *uuid.UUID           `json:"parent_id"`
	TargetFolderName    string               `json:"target_folder_name"`
	TotalFiles          int                  `json:"total_files"`
	NewFilesCount       int                  `json:"new_files_count"`
	TotalBytesRequired  int64                `json:"total_bytes_required"`
	AvailableQuotaBytes *int64               `json:"available_quota_bytes"`
	Conflicts           []UploadConflictItem `json:"conflicts"`
}
