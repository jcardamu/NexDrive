export type MobileNavTab = 'drive' | 'spaces' | 'shared' | 'jobs' | 'account';

export type MobileModalKind =
  | 'qrScanner'
  | 'docScanner'
  | 'offlineFiles'
  | 'photoBackup'
  | 'serverSwitcher'
  | 'shareIntent'
  | null;

export interface QRScanResult {
  challenge_id: string;
  status: 'scanned';
  requester_ip: string;
  requester_user_agent: string;
  expires_in: number;
  has_security_pin: boolean;
}

export interface QRStatusResult {
  challenge_id: string;
  status: 'pending' | 'scanned' | 'approved' | 'rejected' | 'exchanged' | 'expired';
}

export interface PinStatusResult {
  configured: boolean;
  locked: boolean;
  locked_until?: string | null;
  updated_at?: string | null;
}

export interface SharedIntentFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** Native content:// or file:// URI when delivered by Android/iOS Share Sheet */
  uri?: string;
  /** Optional base64 payload or Blob fallback */
  base64?: string;
  blob?: Blob;
}

export interface OfflineFileEntry {
  nodeId: string;
  spaceId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  localPath: string;
  pinnedAt: string;
  lastSyncedAt: string;
  versionUpdatedAt?: string;
  status: 'synced' | 'syncing' | 'stale' | 'error';
  error?: string;
}

export interface PhotoBackupConfig {
  enabled: boolean;
  targetSpaceId: string | null;
  targetParentId: string | null;
  targetFolderName: string;
  albumName: string;
  wifiOnly: boolean;
  chargingOnly: boolean;
  includeVideos: boolean;
  lastRunAt: string | null;
  uploadedCount: number;
}

export interface PhotoBackupCandidate {
  id: string;
  name: string;
  mimeType: string;
  blob: Blob;
  takenAt?: string;
}

export interface ScannedPage {
  id: string;
  dataUrl: string;
  rotation: 0 | 90 | 180 | 270;
  cropMarginPercent: number;
  mimeType: 'image/jpeg' | 'image/png';
}

export interface AppLockConfig {
  enabled: boolean;
  biometricEnabled: boolean;
  timeoutSeconds: number;
  pinHash: string | null;
  pinSalt: string | null;
}

export interface NetworkStatusSnapshot {
  connected: boolean;
  connectionType: 'wifi' | 'cellular' | 'none' | 'unknown';
}

export interface DeviceInfoPayload {
  platform: 'android' | 'ios';
  device_name: string;
  app_version: string;
  push_token?: string | null;
}
