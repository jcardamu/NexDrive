import type { components } from '@/api/schema';

export type ErrorEnvelope = components['schemas']['ErrorEnvelope'];
export type PaginationMeta = components['schemas']['PaginationMeta'];
export type HealthResponse = components['schemas']['HealthResponse'];
export type SystemStatus = components['schemas']['SystemStatus'];
export type SetupRequest = components['schemas']['SetupRequest'];
export type User = components['schemas']['User'];
export type UserSummary = components['schemas']['UserSummary'];
export type AuthResponse = components['schemas']['AuthResponse'] & {
  mfa_trust_token?: string;
  mfa_trust_expires_at?: string;
  auth_method?: string;
};
export type TwoFactorChallengeResponse = components['schemas']['TwoFactorChallengeResponse'];
export type TwoFactorVerifyRequest = Omit<
  components['schemas']['TwoFactorVerifyRequest'],
  'trust_device' | 'device_name'
> & {
  trust_device?: boolean;
  device_name?: string;
};
export type TwoFactorSetupResponse = components['schemas']['TwoFactorSetupResponse'];
export type TwoFactorConfirmRequest = Omit<
  components['schemas']['TwoFactorConfirmRequest'],
  'trust_device' | 'device_name'
> & {
  trust_device?: boolean;
  device_name?: string;
};
export type TwoFactorConfirmResponse = components['schemas']['TwoFactorConfirmResponse'];
export type TwoFactorDisableRequest = components['schemas']['TwoFactorDisableRequest'];
export type RecoveryCodesRegenerateResponse = components['schemas']['RecoveryCodesRegenerateResponse'];
export type UserSessionInfo = components['schemas']['UserSessionInfo'];
export type SudoRequest = components['schemas']['SudoRequest'];
export type SudoResponse = components['schemas']['SudoResponse'];
export type ChangePasswordRequest = components['schemas']['ChangePasswordRequest'];
export type CSRFTokenResponse = components['schemas']['CSRFTokenResponse'];
export type Mandatory2FASetupResponse = components['schemas']['Mandatory2FASetupResponse'];
export type TwoFactorRotateStartResponse = components['schemas']['TwoFactorRotateStartResponse'];
export type TwoFactorRotateConfirmRequest = components['schemas']['TwoFactorRotateConfirmRequest'];
export type TwoFactorRotateConfirmResponse = components['schemas']['TwoFactorRotateConfirmResponse'];
export type BrowserSessionSlot = components['schemas']['BrowserSessionSlot'];
export type BrowserSessionsResponse = components['schemas']['BrowserSessionsResponse'];
export type SwitchBrowserSessionRequest = components['schemas']['SwitchBrowserSessionRequest'];
export type OAuthProvider = components['schemas']['OAuthProvider'];
export type OAuthExchangeRequest = components['schemas']['OAuthExchangeRequest'] & {
  mfa_trust_token?: string;
  device_name?: string;
};
export type OAuthAccount = components['schemas']['OAuthAccount'];
export type OAuthAccountsResponse = components['schemas']['OAuthAccountsResponse'];
export type OAuthLinkStartResponse = components['schemas']['OAuthLinkStartResponse'];
export type AdminOAuthProviderConfig = components['schemas']['AdminOAuthProviderConfig'];
export type AdminOAuthSettings = components['schemas']['AdminOAuthSettingsResponse'];
export type AdminOAuthProviderUpdate = components['schemas']['AdminOAuthProviderUpdate'];
export type AdminOAuthSettingsUpdateRequest = components['schemas']['AdminOAuthSettingsUpdateRequest'];
export type QRInitResponse = components['schemas']['QRInitResponse'];
export type QRScanRequest = components['schemas']['QRScanRequest'];
export type QRScanResponse = components['schemas']['QRScanResponse'];
export type QRApproveRequest = components['schemas']['QRApproveRequest'];
export type QRRejectRequest = components['schemas']['QRRejectRequest'];
export type QRStatusResponse = components['schemas']['QRStatusResponse'];
export type QRExchangeRequest = components['schemas']['QRExchangeRequest'];
export type QREventPayload = components['schemas']['QREventPayload'];
export type PinStatusResponse = components['schemas']['PinStatusResponse'];
export type SetPinRequest = components['schemas']['SetPinRequest'];
export type VerifyPinRequest = components['schemas']['VerifyPinRequest'];
export type VerifyPinResponse = components['schemas']['VerifyPinResponse'];
export type ForgotPasswordRequest = components['schemas']['ForgotPasswordRequest'];
export type ResetPasswordRequest = components['schemas']['ResetPasswordRequest'];
export type RefreshTokenRequest = components['schemas']['RefreshTokenRequest'];
export type RegisterDeviceRequest = components['schemas']['RegisterDeviceRequest'];
export type DeviceToken = components['schemas']['DeviceToken'];
export type SetupResult = AuthResponse | Mandatory2FASetupResponse;
export type LoginResult = AuthResponse | TwoFactorChallengeResponse | Mandatory2FASetupResponse;
export type OAuthExchangeResult = AuthResponse | TwoFactorChallengeResponse | Mandatory2FASetupResponse;
export type RegisterRequest = components['schemas']['RegisterRequest'];
export type LoginRequest = components['schemas']['LoginRequest'] & {
  mfa_trust_token?: string;
  device_name?: string;
};
export type UpdateMeRequest = components['schemas']['UpdateMeRequest'];
export type AdminCreateUserRequest = components['schemas']['AdminCreateUserRequest'];
export type AdminUpdateUserRequest = components['schemas']['AdminUpdateUserRequest'];
export type SystemSettings = components['schemas']['SystemSettings'];
export type UpdateSystemSettingsRequest = components['schemas']['UpdateSystemSettingsRequest'];
export type SecuritySummary = components['schemas']['SecuritySummary'];
export type SecurityAuditLog = components['schemas']['SecurityAuditLog'];
export type LockoutRecord = components['schemas']['LockoutRecord'];
export type AdminUnlockRequest = components['schemas']['AdminUnlockRequest'];
export type AdminStats = components['schemas']['AdminStats'];
export type Space = components['schemas']['Space'];
export type CreateSpaceRequest = components['schemas']['CreateSpaceRequest'];
export type UpdateSpaceRequest = components['schemas']['UpdateSpaceRequest'];
export type SpaceMember = components['schemas']['SpaceMember'];
export type AddSpaceMemberRequest = components['schemas']['AddSpaceMemberRequest'];
export type UpdateSpaceMemberRequest = components['schemas']['UpdateSpaceMemberRequest'];
export type BreadcrumbItem = components['schemas']['BreadcrumbItem'];
export type DriveNode = components['schemas']['Node'];
export type NodeListResponse = components['schemas']['NodeListResponse'];
export type CreateFolderRequest = components['schemas']['CreateFolderRequest'];
export type UpdateNodeRequest = components['schemas']['UpdateNodeRequest'];
export type CopyNodeRequest = components['schemas']['CopyNodeRequest'];
export type BatchNodesRequest = components['schemas']['BatchNodesRequest'];
export type BatchNodesResponse = components['schemas']['BatchNodesResponse'];
export type NodeVersion = components['schemas']['NodeVersion'];
export type DownloadZipRequest = components['schemas']['DownloadZipRequest'];
export type CreateUploadRequest = components['schemas']['CreateUploadRequest'];
export type CreatePublicUploadRequest = components['schemas']['CreatePublicUploadRequest'];
export type UploadSession = components['schemas']['UploadSession'];
export type NodeShare = components['schemas']['NodeShare'];
export type CreateNodeShareRequest = components['schemas']['CreateNodeShareRequest'];
export type UpdateNodeShareRequest = components['schemas']['UpdateNodeShareRequest'];
export type PublicLink = components['schemas']['PublicLink'];
export type CreatePublicLinkRequest = components['schemas']['CreatePublicLinkRequest'];
export type UpdatePublicLinkRequest = components['schemas']['UpdatePublicLinkRequest'];
export type PublicLinkInfo = components['schemas']['PublicLinkInfo'];
export type PublicVerifyRequest = components['schemas']['PublicVerifyRequest'];
export type PublicVerifyResponse = components['schemas']['PublicVerifyResponse'];
export type BackgroundJob = components['schemas']['BackgroundJob'] & {
  input_node_name?: string;
  output_node_name?: string;
  target_format?: string;
  detail_summary?: string;
};
export type CreateJobRequest = components['schemas']['CreateJobRequest'];
export type ProcessorDescriptor = components['schemas']['ProcessorDescriptor'];
export type UserSignature = components['schemas']['UserSignature'];
export type CreateSignatureRequest = components['schemas']['CreateSignatureRequest'];
export type ConvertFormatRule = components['schemas']['ConvertFormatRule'];
export type ConvertFormatsResponse = components['schemas']['ConvertFormatsResponse'];
export type ConvertOptions = components['schemas']['ConvertOptions'];
export type ConvertRequest = components['schemas']['ConvertRequest'];
export type ConvertResponse = components['schemas']['ConvertResponse'];
export type PdfSaveMode = components['schemas']['PdfSaveMode'];
export type PdfCompressRequest = components['schemas']['PdfCompressRequest'];
export type PdfProtectRequest = components['schemas']['PdfProtectRequest'];
export type PdfUnlockRequest = components['schemas']['PdfUnlockRequest'];
export type PdfWatermarkRequest = components['schemas']['PdfWatermarkRequest'];
export type PdfPageNumbersRequest = components['schemas']['PdfPageNumbersRequest'];
export type PdfExtractRequest = components['schemas']['PdfExtractRequest'];
export type PdfMergeRequest = components['schemas']['PdfMergeRequest'];
export type PdfOcrRequest = components['schemas']['PdfOcrRequest'];
export type ArchiveCompressRequest = components['schemas']['ArchiveCompressRequest'];
export type ArchiveExtractRequest = components['schemas']['ArchiveExtractRequest'];

// Phase 4: Capabilities, Office Suite & Fast Content Save
export type BgRemoverProfile = 'balanced' | 'portrait' | 'product' | 'anime';
export type BgRemoverStatus = 'ready' | 'sleeping' | 'loading' | 'disabled' | 'unavailable';

export interface BgRemoverProfileInfo {
  id: BgRemoverProfile;
  label?: string;
  description?: string;
  model?: string;
}

export interface BgRemoverStatusResponse {
  enabled: boolean;
  service_enabled: boolean;
  status: BgRemoverStatus;
  default_profile: BgRemoverProfile;
  autosleep_minutes: number;
  browser_fallback: boolean;
  loaded_models: string[];
  cached_models: string[];
  seconds_until_sleep: number | null;
  rss_mb: number | null;
  profiles: Array<BgRemoverProfile | BgRemoverProfileInfo>;
}

export interface AdminBgRemoverModuleResponse extends BgRemoverStatusResponse {
  service_configured: boolean;
  service_url_configured: boolean;
}

export interface UpdateAdminBgRemoverModuleRequest {
  default_profile: BgRemoverProfile;
  autosleep_minutes: number;
  browser_fallback: boolean;
}

export interface RemoveBgMaskRequest {
  profile?: BgRemoverProfile;
  alpha_matting?: boolean;
  fg_threshold?: number;
  bg_threshold?: number;
  erode_size?: number;
  force_refresh?: boolean;
}

export interface RemoveBgMaskResult {
  blob: Blob;
  width: number;
  height: number;
  modelUsed: string;
  inferenceMs: number;
  cached: boolean;
}

export interface RemoveBgBatchRequest {
  node_ids: string[];
  profile: BgRemoverProfile;
  alpha_matting: boolean;
  bg_mode: 'transparent' | 'solid';
  bg_color: string;
  auto_crop: boolean;
  padding_pct: number;
  output_format: 'png' | 'webp';
  quality: number;
  save_mode: 'copy' | 'new_version';
}

export type CapabilitiesResponse = components['schemas']['CapabilitiesResponse'] & {
  mfa_trust_days?: number;
  bg_remover_enabled?: boolean;
  bg_remover_service_enabled?: boolean;
  bg_remover_status?: BgRemoverStatus;
  bg_remover_default_profile?: BgRemoverProfile;
  bg_remover_autosleep_minutes?: number;
  bg_remover_browser_fallback?: boolean;
};

// Phase 7: 7-day MFA Device Trust & Native Biometric Login
export interface TrustedMFADevice {
  id: string;
  device_name: string;
  client_type: 'web' | 'mobile' | string;
  ip_address: string;
  user_agent: string;
  created_at: string;
  last_used_at?: string | null;
  expires_at: string;
  is_current: boolean;
}

export interface TrustedMFADevicesResponse {
  items: TrustedMFADevice[];
}

export interface BiometricCredential {
  id: string;
  device_name: string;
  platform: 'android' | 'ios' | string;
  ip_address?: string;
  user_agent?: string;
  created_at: string;
  last_used_at?: string | null;
  expires_at: string;
}

export interface BiometricCredentialsResponse {
  items: BiometricCredential[];
}

export interface BiometricEnrollRequest {
  device_name?: string;
  platform?: 'android' | 'ios';
}

export interface BiometricEnrollResponse {
  id: string;
  biometric_token: string;
  device_name: string;
  platform: 'android' | 'ios' | string;
  created_at: string;
  expires_at: string;
}

export interface BiometricLoginRequest {
  biometric_token: string;
  client_type?: 'mobile';
  mfa_trust_token?: string;
}

export type BiometricLoginResult =
  | AuthResponse
  | TwoFactorChallengeResponse
  | Mandatory2FASetupResponse;
export type OfficeStatusResponse = components['schemas']['OfficeStatusResponse'];
export type OfficeTemplate = components['schemas']['OfficeTemplate'];
export type OfficeTemplatesResponse = components['schemas']['OfficeTemplatesResponse'];
export type CreateOfficeTemplateFromNodeRequest = components['schemas']['CreateOfficeTemplateFromNodeRequest'];
export type CreateOfficeDocumentRequest = components['schemas']['CreateOfficeDocumentRequest'];
export type OfficeEditorPresence = components['schemas']['OfficeEditorPresence'];
export type OfficeEditorConfigResponse = Omit<
  components['schemas']['OfficeEditorConfigResponse'],
  'api_js_url' | 'config' | 'can_edit' | 'version_number'
> & {
  api_js_url?: string;
  config?: Record<string, unknown>;
  engine?: 'collabora' | 'onlyoffice';
  action_url?: string; // e.g. "/office/browser/.../cool.html?WOPISrc=..."
  wopi_access_token?: string;
  wopi_access_token_ttl?: number; // Unix ms
  version_number?: number;
  can_edit?: boolean;
};
export type OfficeCallbackRequest = components['schemas']['OfficeCallbackRequest'];
export type OfficeCallbackResponse = components['schemas']['OfficeCallbackResponse'];
export type OfficeForceSaveResponse = components['schemas']['OfficeForceSaveResponse'];
export type PutNodeContentRequest = components['schemas']['PutNodeContentRequest'];

// Phase 8: Tags, Comments, Activity, Storage Analytics, Archives, Remote Fetch,
// EXIF, Folder Rules, Notifications, App Passwords, Passkeys, Vault & Admin
export type Tag = components['schemas']['Tag'];
export type CreateTagRequest = components['schemas']['CreateTagRequest'];
export type NodeComment = components['schemas']['NodeComment'];
export type CreateCommentRequest = components['schemas']['CreateCommentRequest'];
export type NodeActivityItem = components['schemas']['NodeActivityItem'];
export type StorageCategoryStat = components['schemas']['StorageCategoryStat'];
export type DuplicateGroup = components['schemas']['DuplicateGroup'];
export type StorageAnalyticsResponse = components['schemas']['StorageAnalyticsResponse'] & {
  active_files_bytes?: number;
  versions_bytes?: number;
  vault_bytes?: number;
};
export type ArchiveEntry = components['schemas']['ArchiveEntry'];
export type ArchiveContentsResponse = components['schemas']['ArchiveContentsResponse'];
export type RemoteFetchRequest = components['schemas']['RemoteFetchRequest'];
export type ExifMetadataResponse = components['schemas']['ExifMetadataResponse'];
export type FolderRule = components['schemas']['FolderRule'];
export type CreateFolderRuleRequest = components['schemas']['CreateFolderRuleRequest'];
export type NotificationItem = components['schemas']['NotificationItem'];
export type AppPassword = components['schemas']['AppPassword'];
export type CreateAppPasswordRequest = components['schemas']['CreateAppPasswordRequest'];
export type CreateAppPasswordResponse = components['schemas']['CreateAppPasswordResponse'];
export type WebAuthnCredentialInfo = components['schemas']['WebAuthnCredentialInfo'];
export type VaultStatusResponse = components['schemas']['VaultStatusResponse'];
export type VaultSetupRequest = components['schemas']['VaultSetupRequest'];
export type VaultUnlockRequest = components['schemas']['VaultUnlockRequest'];
export type VaultUnlockResponse = components['schemas']['VaultUnlockResponse'];
export type ToggleVaultRequest = components['schemas']['ToggleVaultRequest'];
export type AdminSystemMetrics = components['schemas']['AdminSystemMetrics'] & {
  bg_remover_status?: BgRemoverStatus;
};
export type AdminWebhookSettings = components['schemas']['AdminWebhookSettings'];
export type UpdateAdminWebhookRequest = components['schemas']['UpdateAdminWebhookRequest'];

export interface JobResultJson {
  output_node_id?: string;
  output_node_ids?: string[];
  space_id?: string;
  parent_id?: string | null;
  folder_id?: string | null;
  output_name?: string;
  original_size?: number;
  output_size?: number;
  savings_percent?: number;
  entry_count?: number;
  extracted_count?: number;
  merged_count?: number;
  [key: string]: unknown;
}

export type DriveView = 'files' | 'recent' | 'starred' | 'shared_with_me' | 'trash';
export type SortField = 'name' | 'size' | 'updated_at' | 'created_at' | 'type';
export type SortOrder = 'asc' | 'desc';
export type SearchFileType = 'all' | 'folder' | 'image' | 'pdf' | 'video' | 'audio' | 'document' | 'archive' | 'code';

export interface SseNodeEvent {
  event: 'node.created' | 'node.updated' | 'node.deleted';
  space_id: string;
  node_id: string;
  parent_id?: string | null;
  is_folder?: boolean;
  name?: string;
  trashed_at?: string | null;
  timestamp: string;
}

export interface SseThumbnailEvent {
  event: 'thumbnail.ready';
  space_id: string;
  node_id: string;
  version_id?: string;
  thumbnail_status: 'none' | 'pending' | 'ready' | 'failed';
  timestamp: string;
}

export interface SseJobEvent {
  event: 'job.updated';
  job_id: string;
  type: string;
  status: BackgroundJob['status'];
  progress: number;
  input_node_id?: string | null;
  output_node_id?: string | null;
  result_json?: JobResultJson;
  error?: string | null;
  timestamp: string;
}

export interface SseOfficeEditingEvent {
  event: 'office.editing';
  space_id: string;
  node_id: string;
  active_editors: OfficeEditorPresence[];
  timestamp: string;
}

export interface SseOfficeSavedEvent {
  event: 'office.saved';
  space_id: string;
  node_id: string;
  version_id?: string;
  version_number?: number;
  name?: string;
  timestamp: string;
}

export interface SseOfficeSaveErrorEvent {
  event: 'office.save_error';
  space_id: string;
  node_id: string;
  error?: string;
  reason?: string;
  timestamp: string;
}

// Enterprise Transfer Flow (Preflight / Execute / Conflict Resolution)
export type TransferOperation = 'move' | 'copy';
export type TransferResolutionAction = 'replace_version' | 'merge' | 'keep_both' | 'skip';
export type TransferConflictType = 'file_vs_file' | 'folder_vs_folder' | 'type_mismatch';
export type TransferExecuteAction =
  | 'moved'
  | 'copied'
  | 'replaced_version'
  | 'merged'
  | 'renamed'
  | 'auto_duplicated'
  | 'no_op'
  | 'skipped'
  | 'failed';

export interface TransferNodeMeta {
  id: string;
  name: string;
  size_bytes: number;
  updated_at: string;
  mime_type: string;
  sha256?: string | null;
  is_folder: boolean;
}

export interface TransferBlockedError {
  code: string;
  node_id: string | null;
  node_name: string;
  message: string;
}

export interface TransferNoOpItem {
  node_id: string;
  name: string;
  is_folder: boolean;
}

export interface TransferAutoDuplicateItem {
  node_id: string;
  original_name: string;
  planned_name: string;
  is_folder: boolean;
}

export interface TransferConflictItem {
  conflict_id: string;
  conflict_key: string;
  parent_conflict_id: string | null;
  source_node_id: string;
  target_node_id: string;
  conflict_type: TransferConflictType;
  relative_path: string;
  source_meta: TransferNodeMeta;
  target_meta: TransferNodeMeta;
  is_identical_content: boolean;
  allowed_actions: TransferResolutionAction[];
}

export interface TransferPreflightRequest {
  operation: TransferOperation;
  node_ids: string[];
  target_space_id: string;
  target_parent_id: string | null;
}

export interface TransferPreflightResponse {
  operation: TransferOperation;
  target_space_id: string;
  target_parent_id: string | null;
  target_folder_name: string;
  can_proceed: boolean;
  total_bytes_required: number;
  available_quota_bytes: number | null;
  blocked_errors: TransferBlockedError[];
  same_folder_no_ops: TransferNoOpItem[];
  same_folder_auto_duplicates: TransferAutoDuplicateItem[];
  conflicts: TransferConflictItem[];
}

export interface TransferExecuteRequest {
  operation: TransferOperation;
  node_ids: string[];
  target_space_id: string;
  target_parent_id: string | null;
  default_resolution?: TransferResolutionAction | '';
  resolutions: Record<string, TransferResolutionAction>;
}

export interface TransferExecuteSummary {
  succeeded: number;
  replaced_as_version: number;
  merged: number;
  renamed: number;
  skipped: number;
  failed: number;
}

export interface TransferExecuteResultItem {
  source_node_id: string;
  result_node_id: string | null;
  name: string;
  action: TransferExecuteAction;
  error?: string;
}

export interface TransferExecuteResponse {
  operation: TransferOperation;
  target_space_id: string;
  target_parent_id: string | null;
  summary: TransferExecuteSummary;
  items: TransferExecuteResultItem[];
}

export interface TransferConflictErrorBody {
  error: {
    code: 'TRANSFER_CONFLICT';
    message: string;
  };
  preflight: TransferPreflightResponse;
}

// Upload Preflight & Conflict Resolution Types
export type UploadConflictResolutionAction = 'replace_version' | 'keep_both' | 'skip';

export interface UploadPreflightItemRequest {
  client_id: string;
  relative_path: string;
  filename: string;
  size_bytes: number;
  last_modified?: number;
  sha256?: string;
}

export interface UploadPreflightRequest {
  space_id: string;
  parent_id: string | null;
  items: UploadPreflightItemRequest[];
}

export interface UploadConflictTargetMeta {
  id: string;
  name: string;
  size_bytes: number;
  updated_at: string;
  mime_type: string;
  sha256?: string | null;
  is_folder: boolean;
}

export interface UploadConflictItem {
  client_id: string;
  relative_path: string;
  filename: string;
  source_size_bytes: number;
  source_updated_at?: string | null;
  conflict_type: 'file_vs_file' | 'type_mismatch';
  reason: 'name_collision' | 'target_is_folder' | 'path_segment_is_file' | string;
  blocking_segment?: string;
  target_meta: UploadConflictTargetMeta;
  is_identical_content: boolean;
  allowed_actions: UploadConflictResolutionAction[];
}

export interface UploadPreflightResponse {
  space_id: string;
  parent_id: string | null;
  target_folder_name: string;
  total_files: number;
  new_files_count: number;
  total_bytes_required: number;
  available_quota_bytes: number | null;
  conflicts: UploadConflictItem[];
}
