package models

import (
	"bytes"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// Optional represents a JSON field that distinguishes omitted vs explicit null vs value.
type Optional[T any] struct {
	Set   bool
	Valid bool
	Value T
}

func (o *Optional[T]) UnmarshalJSON(data []byte) error {
	o.Set = true
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		o.Valid = false
		var zero T
		o.Value = zero
		return nil
	}
	o.Valid = true
	return json.Unmarshal(data, &o.Value)
}

type ErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Details any    `json:"details,omitempty"`
}

type ErrorEnvelope struct {
	Error ErrorBody `json:"error"`
}

type PaginationMeta struct {
	Total  int64 `json:"total"`
	Limit  int   `json:"limit"`
	Offset int   `json:"offset"`
}

type HealthResponse struct {
	Status   string `json:"status"`
	Database string `json:"database"`
	Redis    string `json:"redis"`
	Version  string `json:"version"`
}

type SystemStatus struct {
	NeedsSetup       bool   `json:"needs_setup"`
	RegistrationOpen bool   `json:"registration_open"`
	MaxUploadChunkMB int    `json:"max_upload_chunk_mb"`
	PublicURL        string `json:"public_url"`
}

type SetupRequest struct {
	Email    string `json:"email"`
	Name     string `json:"name"`
	Password string `json:"password"`
}

type User struct {
	ID                uuid.UUID `json:"id"`
	Email             string    `json:"email"`
	Name              string    `json:"name"`
	Role              string    `json:"role"`
	IsActive          bool      `json:"is_active"`
	StorageQuotaBytes *int64    `json:"storage_quota_bytes"`
	StorageUsedBytes  int64     `json:"storage_used_bytes"`
	CreatedAt         time.Time `json:"created_at"`
	UpdatedAt         time.Time `json:"updated_at"`
}

type UserSummary struct {
	ID    uuid.UUID `json:"id"`
	Email string    `json:"email"`
	Name  string    `json:"name"`
}

type AuthResponse struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type"`
	ExpiresIn   int    `json:"expires_in"`
	User        User   `json:"user"`
}

type RegisterRequest struct {
	Email    string `json:"email"`
	Name     string `json:"name"`
	Password string `json:"password"`
}

type LoginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

type UpdateMeRequest struct {
	Name            *string `json:"name"`
	CurrentPassword *string `json:"current_password"`
	NewPassword     *string `json:"new_password"`
}

type AdminCreateUserRequest struct {
	Email             string `json:"email"`
	Name              string `json:"name"`
	Password          string `json:"password"`
	Role              string `json:"role"`
	StorageQuotaBytes *int64 `json:"storage_quota_bytes"`
}

type AdminUpdateUserRequest struct {
	Name              *string         `json:"name"`
	Role              *string         `json:"role"`
	IsActive          *bool           `json:"is_active"`
	StorageQuotaBytes Optional[int64] `json:"storage_quota_bytes"`
	Password          *string         `json:"password"`
}

type SystemSettings struct {
	RegistrationOpen   bool      `json:"registration_open"`
	DefaultQuotaBytes  int64     `json:"default_quota_bytes"`
	MaxUploadChunkMB   int       `json:"max_upload_chunk_mb"`
	TrashRetentionDays int       `json:"trash_retention_days"`
	UpdatedAt          time.Time `json:"updated_at"`
}

type UpdateSystemSettingsRequest struct {
	RegistrationOpen   *bool  `json:"registration_open"`
	DefaultQuotaBytes  *int64 `json:"default_quota_bytes"`
	MaxUploadChunkMB   *int   `json:"max_upload_chunk_mb"`
	TrashRetentionDays *int   `json:"trash_retention_days"`
}

type AdminStats struct {
	TotalUsers            int64 `json:"total_users"`
	ActiveUsers           int64 `json:"active_users"`
	TotalSpaces           int64 `json:"total_spaces"`
	TotalFiles            int64 `json:"total_files"`
	TotalFolders          int64 `json:"total_folders"`
	TotalStorageUsedBytes int64 `json:"total_storage_used_bytes"`
	ActiveJobs            int64 `json:"active_jobs"`
}

type Space struct {
	ID                uuid.UUID `json:"id"`
	Name              string    `json:"name"`
	Slug              string    `json:"slug"`
	Type              string    `json:"type"`
	OwnerID           uuid.UUID `json:"owner_id"`
	MyRole            *string   `json:"my_role"`
	StorageQuotaBytes *int64    `json:"storage_quota_bytes"`
	StorageUsedBytes  int64     `json:"storage_used_bytes"`
	CreatedAt         time.Time `json:"created_at"`
	UpdatedAt         time.Time `json:"updated_at"`
}

type CreateSpaceRequest struct {
	Name              string  `json:"name"`
	Slug              *string `json:"slug"`
	StorageQuotaBytes *int64  `json:"storage_quota_bytes"`
}

type UpdateSpaceRequest struct {
	Name              *string         `json:"name"`
	StorageQuotaBytes Optional[int64] `json:"storage_quota_bytes"`
}

type SpaceMember struct {
	SpaceID   uuid.UUID   `json:"space_id"`
	UserID    uuid.UUID   `json:"user_id"`
	Role      string      `json:"role"`
	User      UserSummary `json:"user"`
	CreatedAt time.Time   `json:"created_at"`
}

type AddSpaceMemberRequest struct {
	UserID uuid.UUID `json:"user_id"`
	Role   string    `json:"role"`
}

type UpdateSpaceMemberRequest struct {
	Role string `json:"role"`
}

type BreadcrumbItem struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

type Node struct {
	ID                  uuid.UUID        `json:"id"`
	SpaceID             uuid.UUID        `json:"space_id"`
	ParentID            *uuid.UUID       `json:"parent_id"`
	Name                string           `json:"name"`
	IsFolder            bool             `json:"is_folder"`
	MimeType            string           `json:"mime_type"`
	SizeBytes           int64            `json:"size_bytes"`
	Sha256              *string          `json:"sha256"`
	CurrentVersionID    *uuid.UUID       `json:"current_version_id"`
	ThumbnailStatus     string           `json:"thumbnail_status"`
	CreatedBy           *uuid.UUID       `json:"created_by"`
	IsStarred           bool             `json:"is_starred"`
	EffectivePermission string           `json:"effective_permission,omitempty"`
	TrashedAt           *time.Time       `json:"trashed_at"`
	TrashedBy           *uuid.UUID       `json:"trashed_by"`
	OriginalParentID    *uuid.UUID       `json:"original_parent_id"`
	OriginalPath        *string          `json:"original_path"`
	Breadcrumbs         []BreadcrumbItem `json:"breadcrumbs,omitempty"`
	CreatedAt           time.Time        `json:"created_at"`
	UpdatedAt           time.Time        `json:"updated_at"`
}

type NodeListResponse struct {
	Items       []Node           `json:"items"`
	Breadcrumbs []BreadcrumbItem `json:"breadcrumbs,omitempty"`
	Pagination  PaginationMeta   `json:"pagination"`
}

type CreateFolderRequest struct {
	SpaceID  uuid.UUID  `json:"space_id"`
	ParentID *uuid.UUID `json:"parent_id"`
	Name     string     `json:"name"`
}

type UpdateNodeRequest struct {
	Name     *string             `json:"name"`
	ParentID Optional[uuid.UUID] `json:"parent_id"`
	SpaceID  *uuid.UUID          `json:"space_id"`
}

type CopyNodeRequest struct {
	TargetSpaceID  *uuid.UUID          `json:"target_space_id"`
	TargetParentID Optional[uuid.UUID] `json:"target_parent_id"`
	Name           *string             `json:"name"`
}

type BatchNodesRequest struct {
	Action         string              `json:"action"`
	NodeIDs        []uuid.UUID         `json:"node_ids"`
	TargetSpaceID  *uuid.UUID          `json:"target_space_id"`
	TargetParentID Optional[uuid.UUID] `json:"target_parent_id"`
}

type BatchNodeFailure struct {
	NodeID  uuid.UUID `json:"node_id"`
	Code    string    `json:"code"`
	Message string    `json:"message"`
}

type BatchNodesResponse struct {
	SucceededIDs []uuid.UUID        `json:"succeeded_ids"`
	Failed       []BatchNodeFailure `json:"failed"`
}

type NodeVersion struct {
	ID            uuid.UUID  `json:"id"`
	NodeID        uuid.UUID  `json:"node_id"`
	VersionNumber int        `json:"version_number"`
	SizeBytes     int64      `json:"size_bytes"`
	Sha256        string     `json:"sha256"`
	CreatedBy     *uuid.UUID `json:"created_by"`
	CreatedAt     time.Time  `json:"created_at"`
}

type DownloadZipRequest struct {
	NodeIDs     []uuid.UUID `json:"node_ids"`
	ArchiveName string      `json:"archive_name"`
}

type CreateUploadRequest struct {
	SpaceID          uuid.UUID  `json:"space_id"`
	ParentID         *uuid.UUID `json:"parent_id"`
	RelativePath     string     `json:"relative_path"`
	Filename         string     `json:"filename"`
	MimeType         string     `json:"mime_type"`
	TotalSize        int64      `json:"total_size"`
	ChunkSize        *int       `json:"chunk_size"`
	ConflictStrategy string     `json:"conflict_strategy"`
}

type CreatePublicUploadRequest struct {
	RelativePath     string `json:"relative_path"`
	Filename         string `json:"filename"`
	MimeType         string `json:"mime_type"`
	TotalSize        int64  `json:"total_size"`
	ChunkSize        *int   `json:"chunk_size"`
	ConflictStrategy string `json:"conflict_strategy"`
}

type UploadSession struct {
	ID               uuid.UUID  `json:"id"`
	UserID           *uuid.UUID `json:"user_id"`
	PublicLinkID     *uuid.UUID `json:"public_link_id"`
	SpaceID          uuid.UUID  `json:"space_id"`
	ParentID         *uuid.UUID `json:"parent_id"`
	RelativePath     string     `json:"relative_path"`
	Filename         string     `json:"filename"`
	MimeType         string     `json:"mime_type"`
	TotalSize        int64      `json:"total_size"`
	ChunkSize        int        `json:"chunk_size"`
	TotalChunks      int        `json:"total_chunks"`
	UploadedChunks   []int      `json:"uploaded_chunks"`
	ConflictStrategy string     `json:"conflict_strategy"`
	Status           string     `json:"status"`
	ExpiresAt        time.Time  `json:"expires_at"`
	CreatedAt        time.Time  `json:"created_at"`
}

type NodeShare struct {
	ID               uuid.UUID    `json:"id"`
	NodeID           uuid.UUID    `json:"node_id"`
	SharedBy         uuid.UUID    `json:"shared_by"`
	SharedWithUserID uuid.UUID    `json:"shared_with_user_id"`
	SharedWithUser   *UserSummary `json:"shared_with_user,omitempty"`
	Permission       string       `json:"permission"`
	CreatedAt        time.Time    `json:"created_at"`
}

type CreateNodeShareRequest struct {
	SharedWithUserID uuid.UUID `json:"shared_with_user_id"`
	Permission       string    `json:"permission"`
}

type UpdateNodeShareRequest struct {
	Permission string `json:"permission"`
}

type PublicLink struct {
	ID            uuid.UUID  `json:"id"`
	NodeID        uuid.UUID  `json:"node_id"`
	Token         string     `json:"token"`
	URL           string     `json:"url"`
	CreatedBy     uuid.UUID  `json:"created_by"`
	Permission    string     `json:"permission"`
	HasPassword   bool       `json:"has_password"`
	ExpiresAt     *time.Time `json:"expires_at"`
	DownloadCount int64      `json:"download_count"`
	CreatedAt     time.Time  `json:"created_at"`
}

type CreatePublicLinkRequest struct {
	Permission string     `json:"permission"`
	Password   *string    `json:"password"`
	ExpiresAt  *time.Time `json:"expires_at"`
}

type UpdatePublicLinkRequest struct {
	Permission    *string             `json:"permission"`
	Password      *string             `json:"password"`
	ClearPassword bool                `json:"clear_password"`
	ExpiresAt     Optional[time.Time] `json:"expires_at"`
}

type PublicLinkInfo struct {
	Token            string           `json:"token"`
	Permission       string           `json:"permission"`
	RequiresPassword bool             `json:"requires_password"`
	IsUnlocked       bool             `json:"is_unlocked"`
	ExpiresAt        *time.Time       `json:"expires_at"`
	Node             *Node            `json:"node"`
	Children         []Node           `json:"children,omitempty"`
	Breadcrumbs      []BreadcrumbItem `json:"breadcrumbs,omitempty"`
}

type PublicVerifyRequest struct {
	Password string `json:"password"`
}

type PublicVerifyResponse struct {
	PublicToken string `json:"public_token"`
	ExpiresIn   int    `json:"expires_in"`
}

type BackgroundJob struct {
	ID           uuid.UUID      `json:"id"`
	UserID       *uuid.UUID     `json:"user_id"`
	Type         string         `json:"type"`
	Status       string         `json:"status"`
	Progress     int            `json:"progress"`
	InputNodeID  *uuid.UUID     `json:"input_node_id"`
	OutputNodeID *uuid.UUID     `json:"output_node_id"`
	PayloadJSON  map[string]any `json:"payload_json"`
	ResultJSON   map[string]any `json:"result_json"`
	Error        *string        `json:"error"`
	CreatedAt    time.Time      `json:"created_at"`
	UpdatedAt    time.Time      `json:"updated_at"`
}

type CreateJobRequest struct {
	Type        string         `json:"type"`
	InputNodeID *uuid.UUID     `json:"input_node_id"`
	PayloadJSON map[string]any `json:"payload_json"`
}

type UserSignature struct {
	ID        uuid.UUID `json:"id"`
	UserID    uuid.UUID `json:"user_id"`
	Name      string    `json:"name"`
	DataURL   string    `json:"data_url"`
	CreatedAt time.Time `json:"created_at"`
}

type CreateSignatureRequest struct {
	Name    string `json:"name"`
	DataURL string `json:"data_url"`
}

type ConvertFormatRule struct {
	SourceFormat     string   `json:"source_format"`
	Category         string   `json:"category"`
	TargetFormats    []string `json:"target_formats"`
	Engine           string   `json:"engine"`
	SupportedOptions []string `json:"supported_options,omitempty"`
}

type ConvertFormatsResponse struct {
	OCREnabled       bool                `json:"ocr_enabled"`
	GotenbergEnabled bool                `json:"gotenberg_enabled"`
	ImageFormats     []string            `json:"image_formats,omitempty"`
	DocumentFormats  []string            `json:"document_formats,omitempty"`
	PDFExportFormats []string            `json:"pdf_export_formats,omitempty"`
	VideoFormats     []string            `json:"video_formats,omitempty"`
	AudioFormats     []string            `json:"audio_formats,omitempty"`
	Rules            []ConvertFormatRule `json:"rules"`
}

type ConvertOptions struct {
	Quality     *int    `json:"quality,omitempty"`
	Width       *int    `json:"width,omitempty"`
	Height      *int    `json:"height,omitempty"`
	StripExif   *bool   `json:"strip_exif,omitempty"`
	DPI         *int    `json:"dpi,omitempty"`
	PageRange   *string `json:"page_range,omitempty"`
	Resolution  *string `json:"resolution,omitempty"`
	CRF         *int    `json:"crf,omitempty"`
	RemoveAudio *bool   `json:"remove_audio,omitempty"`
	StartTime   *string `json:"start_time,omitempty"`
	EndTime     *string `json:"end_time,omitempty"`
	Bitrate     *string `json:"bitrate,omitempty"`
}

type ConvertRequest struct {
	NodeID           *uuid.UUID      `json:"node_id"`
	NodeIDs          []uuid.UUID     `json:"node_ids"`
	TargetFormat     string          `json:"target_format"`
	MergeImagesToPDF bool            `json:"merge_images_to_pdf"`
	BatchOutputMode  string          `json:"batch_output_mode"`
	TargetSpaceID    *uuid.UUID      `json:"target_space_id"`
	TargetParentID   *uuid.UUID      `json:"target_parent_id"`
	OutputName       *string         `json:"output_name"`
	Options          *ConvertOptions `json:"options"`
}

type ConvertResponse struct {
	Job  *BackgroundJob  `json:"job,omitempty"`
	Jobs []BackgroundJob `json:"jobs"`
}

type PdfCompressRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Level          string     `json:"level"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
	OutputName     *string    `json:"output_name"`
}

type PdfProtectRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	UserPassword   string     `json:"user_password"`
	OwnerPassword  *string    `json:"owner_password"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
	OutputName     *string    `json:"output_name"`
}

type PdfUnlockRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Password       string     `json:"password"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
	OutputName     *string    `json:"output_name"`
}

type PdfWatermarkRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Text           string     `json:"text"`
	Angle          *float64   `json:"angle"`
	Opacity        *float64   `json:"opacity"`
	FontSize       *int       `json:"font_size"`
	Color          *string    `json:"color"`
	PageRange      *string    `json:"page_range"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
	OutputName     *string    `json:"output_name"`
}

type PdfPageNumbersRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Position       string     `json:"position"`
	Format         *string    `json:"format"`
	StartNumber    *int       `json:"start_number"`
	FontSize       *int       `json:"font_size"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
	OutputName     *string    `json:"output_name"`
}

type PdfExtractRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	PageRange      string     `json:"page_range"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
	OutputName     *string    `json:"output_name"`
}

type PdfMergeRequest struct {
	NodeIDs        []uuid.UUID `json:"node_ids"`
	TargetSpaceID  *uuid.UUID  `json:"target_space_id"`
	TargetParentID *uuid.UUID  `json:"target_parent_id"`
	OutputName     string      `json:"output_name"`
}

type PdfOcrRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Languages      *string    `json:"languages"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
	OutputName     *string    `json:"output_name"`
}

type ArchiveCompressRequest struct {
	NodeIDs        []uuid.UUID `json:"node_ids"`
	Format         string      `json:"format"`
	OutputName     string      `json:"output_name"`
	TargetSpaceID  *uuid.UUID  `json:"target_space_id"`
	TargetParentID *uuid.UUID  `json:"target_parent_id"`
}

type ArchiveExtractRequest struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Mode           string     `json:"mode"`
	FolderName     *string    `json:"folder_name"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id"`
	TargetParentID *uuid.UUID `json:"target_parent_id"`
}
