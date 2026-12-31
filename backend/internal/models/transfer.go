package models

import (
	"time"

	"github.com/google/uuid"
)

// TransferPreflightRequest describes a preflight inspection request for moving or copying nodes.
type TransferPreflightRequest struct {
	Operation      string              `json:"operation"`
	NodeIDs        []uuid.UUID         `json:"node_ids"`
	TargetSpaceID  *uuid.UUID          `json:"target_space_id"`
	TargetParentID Optional[uuid.UUID] `json:"target_parent_id"`
	TargetFolderID Optional[uuid.UUID] `json:"target_folder_id"`
}

// TransferBlockedError describes a hard blocker that prevents a transfer from proceeding.
type TransferBlockedError struct {
	Code     string     `json:"code"`
	NodeID   *uuid.UUID `json:"node_id"`
	NodeName string     `json:"node_name"`
	Message  string     `json:"message"`
}

// TransferNoOpItem describes a node moved to the exact same space and parent folder.
type TransferNoOpItem struct {
	NodeID   uuid.UUID `json:"node_id"`
	Name     string    `json:"name"`
	IsFolder bool      `json:"is_folder"`
}

// TransferAutoDuplicateItem describes a node copied into the exact same space and parent folder.
type TransferAutoDuplicateItem struct {
	NodeID       uuid.UUID `json:"node_id"`
	OriginalName string    `json:"original_name"`
	PlannedName  string    `json:"planned_name"`
	IsFolder     bool      `json:"is_folder"`
}

// TransferConflictNodeMeta contains metadata for one side of a transfer collision.
type TransferConflictNodeMeta struct {
	ID        uuid.UUID `json:"id"`
	Name      string    `json:"name"`
	SizeBytes int64     `json:"size_bytes"`
	UpdatedAt time.Time `json:"updated_at"`
	MimeType  string    `json:"mime_type"`
	Sha256    *string   `json:"sha256"`
	IsFolder  bool      `json:"is_folder"`
}

// TransferConflict describes a detected collision between a source node and an existing destination node.
type TransferConflict struct {
	ConflictID         string                   `json:"conflict_id"`
	ConflictKey        string                   `json:"conflict_key"`
	ParentConflictID   *string                  `json:"parent_conflict_id"`
	SourceNodeID       uuid.UUID                `json:"source_node_id"`
	TargetNodeID       uuid.UUID                `json:"target_node_id"`
	ConflictType       string                   `json:"conflict_type"`
	RelativePath       string                   `json:"relative_path"`
	SourceMeta         TransferConflictNodeMeta `json:"source_meta"`
	TargetMeta         TransferConflictNodeMeta `json:"target_meta"`
	IsIdenticalContent bool                     `json:"is_identical_content"`
	AllowedActions     []string                 `json:"allowed_actions"`
}

// TransferPreflightResponse is returned by POST /api/v1/nodes/transfer/preflight.
type TransferPreflightResponse struct {
	Operation                string                      `json:"operation"`
	TargetSpaceID            uuid.UUID                   `json:"target_space_id"`
	TargetParentID           *uuid.UUID                  `json:"target_parent_id"`
	TargetFolderName         string                      `json:"target_folder_name"`
	CanProceed               bool                        `json:"can_proceed"`
	TotalBytesRequired       int64                       `json:"total_bytes_required"`
	AvailableQuotaBytes      *int64                      `json:"available_quota_bytes"`
	BlockedErrors            []TransferBlockedError      `json:"blocked_errors"`
	SameFolderNoOps          []TransferNoOpItem          `json:"same_folder_no_ops"`
	SameFolderAutoDuplicates []TransferAutoDuplicateItem `json:"same_folder_auto_duplicates"`
	Conflicts                []TransferConflict          `json:"conflicts"`
}

// TransferExecuteRequest executes a move or copy with explicit per-conflict resolutions.
type TransferExecuteRequest struct {
	Operation         string              `json:"operation"`
	NodeIDs           []uuid.UUID         `json:"node_ids"`
	TargetSpaceID     *uuid.UUID          `json:"target_space_id"`
	TargetParentID    Optional[uuid.UUID] `json:"target_parent_id"`
	TargetFolderID    Optional[uuid.UUID] `json:"target_folder_id"`
	DefaultResolution string              `json:"default_resolution"`
	Resolutions       map[string]string   `json:"resolutions"`
}

// TransferExecuteSummary summarizes the outcome counts of a transfer execution.
type TransferExecuteSummary struct {
	Succeeded         int `json:"succeeded"`
	ReplacedAsVersion int `json:"replaced_as_version"`
	Merged            int `json:"merged"`
	Renamed           int `json:"renamed"`
	Skipped           int `json:"skipped"`
	Failed            int `json:"failed"`
}

// TransferExecuteItem describes the execution result for a single transferred item.
type TransferExecuteItem struct {
	SourceNodeID uuid.UUID  `json:"source_node_id"`
	ResultNodeID *uuid.UUID `json:"result_node_id"`
	Name         string     `json:"name"`
	Action       string     `json:"action"`
	Error        string     `json:"error"`
}

// TransferExecuteResponse is returned with 200 OK by POST /api/v1/nodes/transfer/execute.
type TransferExecuteResponse struct {
	Operation      string                 `json:"operation"`
	TargetSpaceID  uuid.UUID              `json:"target_space_id"`
	TargetParentID *uuid.UUID             `json:"target_parent_id"`
	Summary        TransferExecuteSummary `json:"summary"`
	Items          []TransferExecuteItem  `json:"items"`
}

// TransferConflictErrorResponse is returned with 409 Conflict when TOCTOU conflicts are detected.
type TransferConflictErrorResponse struct {
	Error     ErrorBody                 `json:"error"`
	Preflight TransferPreflightResponse `json:"preflight"`
}
