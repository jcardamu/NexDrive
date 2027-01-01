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
	ID                uuid.UUID  `json:"id"`
	Email             string     `json:"email"`
	Name              string     `json:"name"`
	Role              string     `json:"role"`
	IsActive          bool       `json:"is_active"`
	StorageQuotaBytes *int64     `json:"storage_quota_bytes"`
	StorageUsedBytes  int64      `json:"storage_used_bytes"`
	TOTPEnabled       bool       `json:"totp_enabled"`
	HasPassword       bool       `json:"has_password"`
	HasSecurityPIN    bool       `json:"has_security_pin"`
	LastLoginAt       *time.Time `json:"last_login_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
	UpdatedAt         time.Time  `json:"updated_at"`
}

type UserSummary struct {
	ID    uuid.UUID `json:"id"`
	Email string    `json:"email"`
	Name  string    `json:"name"`
}

type AuthResponse struct {
	AccessToken      string     `json:"access_token"`
	TokenType        string     `json:"token_type"`
	ExpiresIn        int        `json:"expires_in"`
	User             User       `json:"user"`
	Requires2FA      bool       `json:"requires_2fa,omitempty"`
	ChallengeToken   string     `json:"challenge_token,omitempty"`
	Requires2FASetup bool       `json:"requires_2fa_setup,omitempty"`
	SessionExpiresAt *time.Time `json:"session_expires_at,omitempty"`
	IdleTimeoutAt    *time.Time `json:"idle_timeout_at,omitempty"`
	RefreshToken      string     `json:"refresh_token,omitempty"`
	MFAVerified       bool       `json:"mfa_verified"`
	ClientType        string     `json:"client_type,omitempty"`
	AuthMethod        string     `json:"auth_method,omitempty"`
	MFATrustToken     string     `json:"mfa_trust_token,omitempty"`
	MFATrustExpiresAt *time.Time `json:"mfa_trust_expires_at,omitempty"`
}

type StreamTicketResponse struct {
	Ticket    string `json:"ticket"`
	ExpiresIn int    `json:"expires_in"`
}

type Mandatory2FASetupResponse struct {
	MFASetupRequired bool         `json:"mfa_setup_required"`
	SetupToken       string       `json:"setup_token"`
	ExpiresIn        int          `json:"expires_in"`
	User             *UserSummary `json:"user,omitempty"`
}

type TwoFactorRotateStartResponse struct {
	Secret     string `json:"secret"`
	OtpauthURL string `json:"otpauth_url"`
}

type TwoFactorRotateConfirmRequest struct {
	CurrentCode string `json:"current_code"`
	NewCode     string `json:"new_code"`
}

type TwoFactorRotateConfirmResponse struct {
	Rotated       bool     `json:"rotated"`
	RecoveryCodes []string `json:"recovery_codes"`
}

type BrowserSessionSlot struct {
	SlotID            uuid.UUID   `json:"slot_id"`
	User              UserSummary `json:"user"`
	IsActive          bool        `json:"is_active"`
	MFAVerified       bool        `json:"mfa_verified"`
	AuthMethod        string      `json:"auth_method"`
	CreatedAt         time.Time   `json:"created_at"`
	LastUsedAt        time.Time   `json:"last_used_at"`
	AbsoluteExpiresAt time.Time   `json:"absolute_expires_at"`
	ExpiresInSeconds  int         `json:"expires_in_seconds"`
}

type BrowserSessionsResponse struct {
	Items []BrowserSessionSlot `json:"items"`
}

type SwitchBrowserSessionRequest struct {
	SlotID uuid.UUID `json:"slot_id"`
}

type OAuthExchangeRequest struct {
	ExchangeCode  string `json:"exchange_code"`
	ClientType    string `json:"client_type"`
	MFATrustToken string `json:"mfa_trust_token"`
}

type OAuthAccount struct {
	ID            uuid.UUID `json:"id"`
	Provider      string    `json:"provider"`
	ProviderEmail string    `json:"provider_email"`
	AvatarURL     string    `json:"avatar_url"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

type OAuthAccountsResponse struct {
	Items       []OAuthAccount `json:"items"`
	HasPassword bool           `json:"has_password"`
}

type QRInitResponse struct {
	ChallengeID string     `json:"challenge_id"`
	QRPayload   string     `json:"qr_payload"`
	ExpiresIn   int        `json:"expires_in"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
}

type QRScanRequest struct {
	ChallengeID string `json:"challenge_id"`
}

type QRScanResponse struct {
	ChallengeID        string `json:"challenge_id"`
	Status             string `json:"status"`
	RequesterIP        string `json:"requester_ip"`
	RequesterUserAgent string `json:"requester_user_agent"`
	ExpiresIn          int    `json:"expires_in"`
	HasSecurityPIN     bool   `json:"has_security_pin"`
}

type QRApproveRequest struct {
	ChallengeID string `json:"challenge_id"`
	PIN         string `json:"pin"`
}

type QRRejectRequest struct {
	ChallengeID string `json:"challenge_id"`
}

type QRStatusResponse struct {
	ChallengeID string `json:"challenge_id"`
	Status      string `json:"status"`
}

type QRExchangeRequest struct {
	ChallengeID  string `json:"challenge_id"`
	ExchangeCode string `json:"exchange_code"`
	ClientType   string `json:"client_type"`
}

type QREventPayload struct {
	Event        string     `json:"event"`
	ChallengeID  string     `json:"challenge_id"`
	Status       string     `json:"status"`
	ExchangeCode string     `json:"exchange_code,omitempty"`
	Timestamp    *time.Time `json:"timestamp,omitempty"`
}

type PinStatusResponse struct {
	Configured  bool       `json:"configured"`
	Locked      bool       `json:"locked"`
	LockedUntil *time.Time `json:"locked_until,omitempty"`
	UpdatedAt   *time.Time `json:"updated_at,omitempty"`
}

type SetPinRequest struct {
	PIN string `json:"pin"`
}

type VerifyPinRequest struct {
	PIN string `json:"pin"`
}

type VerifyPinResponse struct {
	Valid bool `json:"valid"`
}

type ForgotPasswordRequest struct {
	Email string `json:"email"`
}

type ResetPasswordRequest struct {
	Token       string `json:"token"`
	NewPassword string `json:"new_password"`
}

type RefreshTokenRequest struct {
	RefreshToken string `json:"refresh_token"`
	ClientType   string `json:"client_type"`
}

type RegisterDeviceRequest struct {
	Platform   string  `json:"platform"`
	DeviceName string  `json:"device_name"`
	AppVersion string  `json:"app_version"`
	PushToken  *string `json:"push_token"`
}

type DeviceToken struct {
	ID         uuid.UUID  `json:"id"`
	UserID     uuid.UUID  `json:"user_id"`
	SessionID  *uuid.UUID `json:"session_id"`
	Platform   string     `json:"platform"`
	DeviceName string     `json:"device_name"`
	AppVersion string     `json:"app_version"`
	PushToken  *string    `json:"push_token"`
	LastSeenAt time.Time  `json:"last_seen_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

type TwoFactorChallengeResponse struct {
	Requires2FA    bool   `json:"requires_2fa"`
	ChallengeToken string `json:"challenge_token"`
	ExpiresIn      int    `json:"expires_in"`
}

type TwoFactorVerifyRequest struct {
	ChallengeToken string `json:"challenge_token"`
	Code           string `json:"code"`
	RecoveryCode   string `json:"recovery_code"`
	ClientType     string `json:"client_type"`
	TrustDevice    *bool  `json:"trust_device"`
	DeviceName     string `json:"device_name"`
}

type TwoFactorSetupResponse struct {
	Secret     string `json:"secret"`
	OtpauthURL string `json:"otpauth_url"`
}

type TwoFactorConfirmRequest struct {
	Code        string `json:"code"`
	ClientType  string `json:"client_type"`
	TrustDevice *bool  `json:"trust_device"`
	DeviceName  string `json:"device_name"`
}

type TwoFactorConfirmResponse struct {
	Enabled       bool          `json:"enabled"`
	RecoveryCodes []string      `json:"recovery_codes"`
	Auth          *AuthResponse `json:"auth,omitempty"`
}

type TwoFactorDisableRequest struct {
	Password string `json:"password"`
	Code     string `json:"code"`
}

type RecoveryCodesRegenerateResponse struct {
	RecoveryCodes []string `json:"recovery_codes"`
}

type UserSessionInfo struct {
	ID                uuid.UUID `json:"id"`
	IsCurrent         bool      `json:"is_current"`
	IPAddress         string    `json:"ip_address"`
	UserAgent         string    `json:"user_agent"`
	CreatedAt         time.Time `json:"created_at"`
	LastActiveAt      time.Time `json:"last_active_at"`
	AbsoluteExpiresAt time.Time `json:"absolute_expires_at"`
	ExpiresInSeconds  int       `json:"expires_in_seconds"`
	SudoActive        bool      `json:"sudo_active"`
}

type SudoRequest struct {
	Password string `json:"password"`
	TOTPCode string `json:"totp_code"`
}

type SudoResponse struct {
	SudoExpiresAt time.Time `json:"sudo_expires_at"`
	ExpiresIn     int       `json:"expires_in"`
}

type ChangePasswordRequest struct {
	CurrentPassword string `json:"current_password"`
	NewPassword     string `json:"new_password"`
}

type CSRFTokenResponse struct {
	CSRFToken string `json:"csrf_token"`
}

type RegisterRequest struct {
	Email    string `json:"email"`
	Name     string `json:"name"`
	Password string `json:"password"`
}

type LoginRequest struct {
	Email         string `json:"email"`
	Password      string `json:"password"`
	ClientType    string `json:"client_type"`
	MFATrustToken string `json:"mfa_trust_token"`
}

// Phase 7: Trusted MFA devices & mobile biometric login credentials

type TrustedMFADevice struct {
	ID         uuid.UUID `json:"id"`
	DeviceName string    `json:"device_name"`
	ClientType string    `json:"client_type"`
	IPAddress  string    `json:"ip_address"`
	UserAgent  string    `json:"user_agent"`
	IsCurrent  bool      `json:"is_current"`
	CreatedAt  time.Time `json:"created_at"`
	LastUsedAt time.Time `json:"last_used_at"`
	ExpiresAt  time.Time `json:"expires_at"`
}

type TrustedMFADevicesResponse struct {
	Items []TrustedMFADevice `json:"items"`
}

type BiometricLoginRequest struct {
	BiometricToken string `json:"biometric_token"`
	ClientType     string `json:"client_type"`
	MFATrustToken  string `json:"mfa_trust_token"`
}

type BiometricCredential struct {
	ID         uuid.UUID `json:"id"`
	DeviceName string    `json:"device_name"`
	Platform   string    `json:"platform"`
	IPAddress  string    `json:"ip_address"`
	UserAgent  string    `json:"user_agent"`
	CreatedAt  time.Time `json:"created_at"`
	LastUsedAt time.Time `json:"last_used_at"`
	ExpiresAt  time.Time `json:"expires_at"`
}

type BiometricCredentialsResponse struct {
	Items []BiometricCredential `json:"items"`
}

type BiometricEnrollRequest struct {
	DeviceName string `json:"device_name"`
	Platform   string `json:"platform"`
}

type BiometricEnrollResponse struct {
	ID             uuid.UUID `json:"id"`
	BiometricToken string    `json:"biometric_token"`
	DeviceName     string    `json:"device_name"`
	Platform       string    `json:"platform"`
	CreatedAt      time.Time `json:"created_at"`
	ExpiresAt      time.Time `json:"expires_at"`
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
	RegistrationOpen          bool      `json:"registration_open"`
	DefaultQuotaBytes         int64     `json:"default_quota_bytes"`
	MaxUploadChunkMB          int       `json:"max_upload_chunk_mb"`
	TrashRetentionDays        int       `json:"trash_retention_days"`
	Require2FAForAdmins       bool      `json:"require_2fa_for_admins"`
	Require2FAForAll          bool      `json:"require_2fa_for_all"`
	PublicLinkMaxTTLDays      *int      `json:"public_link_max_ttl_days"`
	PublicLinkRequirePassword bool      `json:"public_link_require_password"`
	UpdatedAt                 time.Time `json:"updated_at"`
}

type UpdateSystemSettingsRequest struct {
	RegistrationOpen          *bool         `json:"registration_open"`
	DefaultQuotaBytes         *int64        `json:"default_quota_bytes"`
	MaxUploadChunkMB          *int          `json:"max_upload_chunk_mb"`
	TrashRetentionDays        *int          `json:"trash_retention_days"`
	Require2FAForAdmins       *bool         `json:"require_2fa_for_admins"`
	Require2FAForAll          *bool         `json:"require_2fa_for_all"`
	PublicLinkMaxTTLDays      Optional[int] `json:"public_link_max_ttl_days"`
	PublicLinkRequirePassword *bool         `json:"public_link_require_password"`
}

type SecuritySummary struct {
	ActiveSessionsCount   int64 `json:"active_sessions_count"`
	ActiveLockoutsCount   int   `json:"active_lockouts_count"`
	FailedLogins24h       int64 `json:"failed_logins_24h"`
	HighCriticalEvents24h int64 `json:"high_critical_events_24h"`
	UsersWith2FA          int64 `json:"users_with_2fa"`
	TotalUsers            int64 `json:"total_users"`
	AdminsWithout2FA      int64 `json:"admins_without_2fa"`
	WebhookConfigured     bool  `json:"webhook_configured"`
	ClamAVConfigured      bool  `json:"clamav_configured"`
}

type SecurityAuditLog struct {
	ID             uuid.UUID      `json:"id"`
	Timestamp      time.Time      `json:"timestamp"`
	Severity       string         `json:"severity"`
	EventType      string         `json:"event_type"`
	ActorUserID    *uuid.UUID     `json:"actor_user_id"`
	ActorEmail     *string        `json:"actor_email"`
	TargetResource string         `json:"target_resource"`
	TargetLabel    string         `json:"target_label,omitempty"`
	GeoLocation    string         `json:"geo_location,omitempty"`
	IPAddress      string         `json:"ip_address"`
	UserAgent      string         `json:"user_agent"`
	MetadataJSON   map[string]any `json:"metadata_json"`
}

type AdminUnlockRequest struct {
	Scope  string `json:"scope"`
	Target string `json:"target"`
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
	ScanStatus          string           `json:"scan_status,omitempty"`
	QuarantinedAt       *time.Time       `json:"quarantined_at,omitempty"`
	CreatedBy           *uuid.UUID       `json:"created_by"`
	IsStarred           bool             `json:"is_starred"`
	EffectivePermission string           `json:"effective_permission,omitempty"`
	TrashedAt           *time.Time       `json:"trashed_at"`
	TrashedBy           *uuid.UUID       `json:"trashed_by"`
	OriginalParentID    *uuid.UUID       `json:"original_parent_id"`
	OriginalPath        *string          `json:"original_path"`
	ParentPath          string           `json:"parent_path,omitempty"`
	Tags                []Tag            `json:"tags,omitempty"`
	IsVault             bool             `json:"is_vault,omitempty"`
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
	ID             uuid.UUID  `json:"id"`
	NodeID         uuid.UUID  `json:"node_id"`
	Token          string     `json:"token"`
	URL            string     `json:"url"`
	CreatedBy      uuid.UUID  `json:"created_by"`
	Permission     string     `json:"permission"`
	HasPassword    bool       `json:"has_password"`
	ExpiresAt      *time.Time `json:"expires_at"`
	DownloadCount  int64      `json:"download_count"`
	AllowDownload  bool       `json:"allow_download"`
	MaxDownloads   *int       `json:"max_downloads"`
	WatermarkText  *string    `json:"watermark_text"`
	NotifyOnAccess bool       `json:"notify_on_access"`
	CreatedAt      time.Time  `json:"created_at"`
}

type CreatePublicLinkRequest struct {
	Permission     string     `json:"permission"`
	Password       *string    `json:"password"`
	ExpiresAt      *time.Time `json:"expires_at"`
	AllowDownload  *bool      `json:"allow_download"`
	MaxDownloads   *int       `json:"max_downloads"`
	WatermarkText  *string    `json:"watermark_text"`
	NotifyOnAccess *bool      `json:"notify_on_access"`
}

type UpdatePublicLinkRequest struct {
	Permission     *string             `json:"permission"`
	Password       *string             `json:"password"`
	ClearPassword  bool                `json:"clear_password"`
	ExpiresAt      Optional[time.Time] `json:"expires_at"`
	AllowDownload  *bool               `json:"allow_download"`
	MaxDownloads   Optional[int]       `json:"max_downloads"`
	WatermarkText  Optional[string]    `json:"watermark_text"`
	NotifyOnAccess *bool               `json:"notify_on_access"`
}

type PublicLinkInfo struct {
	Token            string           `json:"token"`
	Permission       string           `json:"permission"`
	RequiresPassword bool             `json:"requires_password"`
	IsUnlocked       bool             `json:"is_unlocked"`
	ExpiresAt        *time.Time       `json:"expires_at"`
	AllowDownload    bool             `json:"allow_download"`
	MaxDownloads     *int             `json:"max_downloads"`
	WatermarkText    *string          `json:"watermark_text"`
	NotifyOnAccess   bool             `json:"notify_on_access"`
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
	ID             uuid.UUID      `json:"id"`
	UserID         *uuid.UUID     `json:"user_id"`
	Type           string         `json:"type"`
	Status         string         `json:"status"`
	Progress       int            `json:"progress"`
	InputNodeID    *uuid.UUID     `json:"input_node_id"`
	OutputNodeID   *uuid.UUID     `json:"output_node_id"`
	InputNodeName  string         `json:"input_node_name,omitempty"`
	OutputNodeName string         `json:"output_node_name,omitempty"`
	TargetFormat   string         `json:"target_format,omitempty"`
	DetailSummary  string         `json:"detail_summary,omitempty"`
	PayloadJSON    map[string]any `json:"payload_json"`
	ResultJSON     map[string]any `json:"result_json"`
	Error          *string        `json:"error"`
	CreatedAt      time.Time      `json:"created_at"`
	UpdatedAt      time.Time      `json:"updated_at"`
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

// Phase 7B: DB-backed Admin OAuth2 Settings & Authenticated Link-Start
type OAuthLinkStartRequest struct {
	ClientType  string `json:"client_type,omitempty"`
	RedirectURI string `json:"redirect_uri,omitempty"`
}

type OAuthLinkStartResponse struct {
	AuthURL string `json:"auth_url"`
}

type AdminOAuthProviderConfig struct {
	Provider        string     `json:"provider"`
	Enabled         bool       `json:"enabled"`
	Configured      bool       `json:"configured"`
	ClientID        string     `json:"client_id"`
	HasClientSecret bool       `json:"has_client_secret"`
	Source          string     `json:"source"`
	CallbackURL     string     `json:"callback_url"`
	UpdatedAt       *time.Time `json:"updated_at,omitempty"`
}

type AdminOAuthSettingsResponse struct {
	Google              AdminOAuthProviderConfig `json:"google"`
	GitHub              AdminOAuthProviderConfig `json:"github"`
	PublicURL           string                   `json:"public_url"`
	AutoRegister        bool                     `json:"auto_register"`
	LinkByVerifiedEmail bool                     `json:"link_by_verified_email"`
	AllowedEmails       []string                 `json:"allowed_emails"`
	AllowedDomains      []string                 `json:"allowed_domains"`
}

type AdminOAuthProviderUpdate struct {
	Enabled           *bool   `json:"enabled,omitempty"`
	ClientID          *string `json:"client_id,omitempty"`
	ClientSecret      *string `json:"client_secret,omitempty"`
	ClearClientSecret bool    `json:"clear_client_secret,omitempty"`
}

type AdminOAuthSettingsUpdateRequest struct {
	Google              *AdminOAuthProviderUpdate `json:"google,omitempty"`
	GitHub              *AdminOAuthProviderUpdate `json:"github,omitempty"`
	AutoRegister        *bool                     `json:"auto_register,omitempty"`
	LinkByVerifiedEmail *bool                     `json:"link_by_verified_email,omitempty"`
	AllowedEmails       *[]string                 `json:"allowed_emails,omitempty"`
	AllowedDomains      *[]string                 `json:"allowed_domains,omitempty"`
}

// Phase 8: Tags, Comments, Activity, Storage Analytics, Archives, Remote Fetch,
// EXIF, Folder Rules, Notifications, App Passwords, WebAuthn Passkeys, Vault & Admin

type Tag struct {
	ID        uuid.UUID `json:"id"`
	UserID    uuid.UUID `json:"user_id"`
	Name      string    `json:"name"`
	Color     string    `json:"color"`
	CreatedAt time.Time `json:"created_at"`
}

type CreateTagRequest struct {
	Name  string `json:"name"`
	Color string `json:"color,omitempty"`
}

type NodeComment struct {
	ID        uuid.UUID   `json:"id"`
	NodeID    uuid.UUID   `json:"node_id"`
	UserID    uuid.UUID   `json:"user_id"`
	User      UserSummary `json:"user"`
	Body      string      `json:"body"`
	CreatedAt time.Time   `json:"created_at"`
	UpdatedAt time.Time   `json:"updated_at"`
}

type CreateCommentRequest struct {
	Body string `json:"body"`
}

type NodeActivityItem struct {
	ID          uuid.UUID      `json:"id"`
	EventType   string         `json:"event_type"`
	Severity    string         `json:"severity"`
	ActorUserID *uuid.UUID     `json:"actor_user_id"`
	ActorEmail  *string        `json:"actor_email"`
	Description string         `json:"description"`
	Metadata    map[string]any `json:"metadata,omitempty"`
	Timestamp   time.Time      `json:"timestamp"`
}

type StorageCategoryStat struct {
	Category   string `json:"category"`
	FileCount  int64  `json:"file_count"`
	TotalBytes int64  `json:"total_bytes"`
}

type DuplicateGroup struct {
	Sha256        string `json:"sha256"`
	FileSizeBytes int64  `json:"file_size_bytes"`
	Count         int    `json:"count"`
	WastedBytes   int64  `json:"wasted_bytes"`
	Nodes         []Node `json:"nodes"`
}

type StorageAnalyticsResponse struct {
	TotalUsedBytes   int64                 `json:"total_used_bytes"`
	ActiveFilesBytes int64                 `json:"active_files_bytes"`
	VersionsBytes    int64                 `json:"versions_bytes"`
	VaultBytes       int64                 `json:"vault_bytes"`
	QuotaBytes       *int64                `json:"quota_bytes"`
	TrashBytes       int64                 `json:"trash_bytes"`
	FileCount        int64                 `json:"file_count"`
	FolderCount      int64                 `json:"folder_count"`
	Categories       []StorageCategoryStat `json:"categories"`
	LargestFiles     []Node                `json:"largest_files"`
	DuplicateGroups  []DuplicateGroup      `json:"duplicate_groups"`
	DuplicateWasted  int64                 `json:"duplicate_wasted_bytes"`
}

type ArchiveEntry struct {
	Path           string     `json:"path"`
	Name           string     `json:"name"`
	IsDir          bool       `json:"is_dir"`
	SizeBytes      int64      `json:"size_bytes"`
	CompressedSize int64      `json:"compressed_size"`
	ModifiedAt     *time.Time `json:"modified_at,omitempty"`
}

type ArchiveContentsResponse struct {
	NodeID     uuid.UUID      `json:"node_id"`
	Format     string         `json:"format"`
	TotalFiles int            `json:"total_files"`
	TotalSize  int64          `json:"total_size"`
	Truncated  bool           `json:"truncated"`
	Entries    []ArchiveEntry `json:"entries"`
}

type RemoteFetchRequest struct {
	URL      string     `json:"url"`
	SpaceID  uuid.UUID  `json:"space_id"`
	ParentID *uuid.UUID `json:"parent_id"`
	Filename *string    `json:"filename,omitempty"`
}

type ExifMetadataResponse struct {
	NodeID      uuid.UUID      `json:"node_id"`
	HasExif     bool           `json:"has_exif"`
	HasGPS      bool           `json:"has_gps"`
	Make        string         `json:"make,omitempty"`
	Model       string         `json:"model,omitempty"`
	DateTime    string         `json:"date_time,omitempty"`
	Latitude    *float64       `json:"latitude,omitempty"`
	Longitude   *float64       `json:"longitude,omitempty"`
	Orientation *int           `json:"orientation,omitempty"`
	Width       *int           `json:"width,omitempty"`
	Height      *int           `json:"height,omitempty"`
	Exposure    string         `json:"exposure,omitempty"`
	FNumber     string         `json:"f_number,omitempty"`
	ISO         *int           `json:"iso,omitempty"`
	FocalLength string         `json:"focal_length,omitempty"`
	Software    string         `json:"software,omitempty"`
	Raw         map[string]any `json:"raw,omitempty"`
}

type FolderRule struct {
	ID                 uuid.UUID      `json:"id"`
	FolderID           uuid.UUID      `json:"folder_id"`
	CreatedBy          uuid.UUID      `json:"created_by"`
	TriggerMimePattern string         `json:"trigger_mime_pattern"`
	ActionType         string         `json:"action_type"`
	ActionConfigJSON   map[string]any `json:"action_config_json"`
	Enabled            bool           `json:"enabled"`
	CreatedAt          time.Time      `json:"created_at"`
}

type CreateFolderRuleRequest struct {
	TriggerMimePattern string         `json:"trigger_mime_pattern"`
	ActionType         string         `json:"action_type"`
	ActionConfigJSON   map[string]any `json:"action_config_json"`
	Enabled            *bool          `json:"enabled,omitempty"`
}

type NotificationItem struct {
	ID         uuid.UUID  `json:"id"`
	UserID     uuid.UUID  `json:"user_id"`
	Type       string     `json:"type"`
	Title      string     `json:"title"`
	Body       string     `json:"body"`
	ResourceID *string    `json:"resource_id,omitempty"`
	ReadAt     *time.Time `json:"read_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

type AppPassword struct {
	ID         uuid.UUID  `json:"id"`
	Name       string     `json:"name"`
	Scopes     string     `json:"scopes"`
	LastUsedAt *time.Time `json:"last_used_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

type CreateAppPasswordRequest struct {
	Name   string `json:"name"`
	Scopes string `json:"scopes,omitempty"`
}

type CreateAppPasswordResponse struct {
	ID        uuid.UUID `json:"id"`
	Name      string    `json:"name"`
	Scopes    string    `json:"scopes"`
	Password  string    `json:"password"`
	CreatedAt time.Time `json:"created_at"`
}

type WebAuthnCredentialInfo struct {
	ID           uuid.UUID  `json:"id"`
	CredentialID string     `json:"credential_id"`
	Name         string     `json:"name"`
	Transports   string     `json:"transports"`
	CreatedAt    time.Time  `json:"created_at"`
	LastUsedAt   *time.Time `json:"last_used_at"`
}

type VaultStatusResponse struct {
	Configured      bool `json:"configured"`
	Unlocked        bool `json:"unlocked"`
	AutoLockMinutes int  `json:"auto_lock_minutes"`
	ItemCount       int  `json:"item_count"`
}

type VaultSetupRequest struct {
	PIN             string `json:"pin"`
	CurrentPIN      string `json:"current_pin,omitempty"`
	AutoLockMinutes *int   `json:"auto_lock_minutes,omitempty"`
}

type VaultUnlockRequest struct {
	PIN string `json:"pin"`
}

type VaultUnlockResponse struct {
	VaultToken string    `json:"vault_token"`
	ExpiresAt  time.Time `json:"expires_at"`
	ExpiresIn  int       `json:"expires_in"`
}

type ToggleVaultRequest struct {
	IsVault bool `json:"is_vault"`
}

type AdminSystemMetrics struct {
	UptimeSeconds    int64     `json:"uptime_seconds"`
	GoVersion        string    `json:"go_version"`
	NumGoroutine     int       `json:"num_goroutine"`
	MemoryAllocBytes uint64    `json:"memory_alloc_bytes"`
	MemorySysBytes   uint64    `json:"memory_sys_bytes"`
	DiskTotalBytes   uint64    `json:"disk_total_bytes"`
	DiskUsedBytes    uint64    `json:"disk_used_bytes"`
	DiskFreeBytes    uint64    `json:"disk_free_bytes"`
	DBStatus         string    `json:"db_status"`
	DBConnections    int       `json:"db_connections"`
	RedisStatus      string    `json:"redis_status"`
	RedisMemoryBytes int64     `json:"redis_memory_bytes"`
	ClamAVStatus     string    `json:"clamav_status"`
	GotenbergStatus  string    `json:"gotenberg_status"`
	OCRStatus        string    `json:"ocr_status"`
	BGRemoverStatus  string    `json:"bg_remover_status"`
	JobsPending      int64     `json:"jobs_pending"`
	JobsRunning      int64     `json:"jobs_running"`
	JobsFailed       int64     `json:"jobs_failed"`
	CollectedAt      time.Time `json:"collected_at"`
}

type AdminWebhookSettings struct {
	Configured bool   `json:"configured"`
	WebhookURL string `json:"webhook_url"`
	Format     string `json:"format"`
	HasToken   bool   `json:"has_token"`
	ChatID     string `json:"chat_id"`
	Source     string `json:"source"`
}

type UpdateAdminWebhookRequest struct {
	WebhookURL *string `json:"webhook_url,omitempty"`
	Format     *string `json:"format,omitempty"`
	Token      *string `json:"token,omitempty"`
	ClearToken bool    `json:"clear_token,omitempty"`
	ChatID     *string `json:"chat_id,omitempty"`
}

// AI Background Removal (bg-remover)

type BGRemoverStatusResponse struct {
	Enabled           bool     `json:"enabled"`
	ServiceEnabled    bool     `json:"service_enabled"`
	Status            string   `json:"status"`
	DefaultProfile    string   `json:"default_profile"`
	AutoSleepMinutes  int      `json:"autosleep_minutes"`
	BrowserFallback   bool     `json:"browser_fallback"`
	LoadedModels      []string `json:"loaded_models"`
	CachedModels      []string `json:"cached_models"`
	SecondsUntilSleep int      `json:"seconds_until_sleep"`
	RSSMB             float64  `json:"rss_mb"`
	Profiles          []string `json:"profiles"`
}

type AdminBGRemoverStatusResponse struct {
	BGRemoverStatusResponse
	ServiceConfigured    bool `json:"service_configured"`
	ServiceURLConfigured bool `json:"service_url_configured"`
}

type UpdateAdminBGRemoverRequest struct {
	DefaultProfile   *string `json:"default_profile,omitempty"`
	AutoSleepMinutes *int    `json:"autosleep_minutes,omitempty"`
	BrowserFallback  *bool   `json:"browser_fallback,omitempty"`
}

type RemoveBgMaskRequest struct {
	Profile      string `json:"profile,omitempty"`
	AlphaMatting *bool  `json:"alpha_matting,omitempty"`
	FgThreshold  *int   `json:"fg_threshold,omitempty"`
	BgThreshold  *int   `json:"bg_threshold,omitempty"`
	ErodeSize    *int   `json:"erode_size,omitempty"`
	ForceRefresh bool   `json:"force_refresh,omitempty"`
}

type RemoveBgBatchRequest struct {
	NodeIDs      []uuid.UUID `json:"node_ids"`
	Profile      string      `json:"profile,omitempty"`
	AlphaMatting *bool       `json:"alpha_matting,omitempty"`
	FgThreshold  *int        `json:"fg_threshold,omitempty"`
	BgThreshold  *int        `json:"bg_threshold,omitempty"`
	ErodeSize    *int        `json:"erode_size,omitempty"`
	BgMode       string      `json:"bg_mode,omitempty"`
	BgColor      string      `json:"bg_color,omitempty"`
	AutoCrop     bool        `json:"auto_crop,omitempty"`
	PaddingPct   *int        `json:"padding_pct,omitempty"`
	OutputFormat string      `json:"output_format,omitempty"`
	Quality      *int        `json:"quality,omitempty"`
	SaveMode     string      `json:"save_mode,omitempty"`
}
