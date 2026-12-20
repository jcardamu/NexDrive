/**
 * Photo Backup Service (Phase 6 Mobile)
 *
 * Optional camera roll backup with target folder selection, Wi-Fi-only and charging-only
 * constraints, and SHA-256 client-side deduplication index so photos are never re-uploaded.
 */
import { getNativePreferences, getNetworkStatus, showLocalNotification } from './nativeAdapter';
import { uploadBlobChunked } from './mobileApi';
import type { PhotoBackupCandidate, PhotoBackupConfig } from './types';

const CONFIG_KEY = 'nexdrive.mobile.photo_backup.config.v1';
const DEDUP_KEY = 'nexdrive.mobile.photo_backup.hashes.v1';
const MAX_STORED_HASHES = 10_000;

export const DEFAULT_PHOTO_BACKUP_CONFIG: PhotoBackupConfig = {
  enabled: false,
  targetSpaceId: null,
  targetParentId: null,
  targetFolderName: 'Fotos móviles',
  albumName: 'Cámara',
  wifiOnly: true,
  chargingOnly: false,
  includeVideos: false,
  lastRunAt: null,
  uploadedCount: 0,
};

async function computeSha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function readPref(key: string): Promise<string | null> {
  const prefs = getNativePreferences();
  if (prefs) {
    const res = await prefs.get({ key });
    return res?.value ?? null;
  }
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage.getItem(key);
  }
  return null;
}

async function writePref(key: string, value: string): Promise<void> {
  const prefs = getNativePreferences();
  if (prefs) {
    await prefs.set({ key, value });
    return;
  }
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(key, value);
  }
}

async function isDeviceCharging(): Promise<boolean> {
  try {
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<{ charging: boolean }>;
    };
    if (typeof nav.getBattery === 'function') {
      const battery = await nav.getBattery();
      return Boolean(battery.charging);
    }
  } catch {
    // Battery API unavailable (e.g. iOS WebKit) — allow gracefully
  }
  return true;
}

export class PhotoBackupService {
  static async loadConfig(): Promise<PhotoBackupConfig> {
    try {
      const raw = await readPref(CONFIG_KEY);
      if (raw) {
        return { ...DEFAULT_PHOTO_BACKUP_CONFIG, ...(JSON.parse(raw) as Partial<PhotoBackupConfig>) };
      }
    } catch {
      // fall back to default
    }
    return { ...DEFAULT_PHOTO_BACKUP_CONFIG };
  }

  static async saveConfig(patch: Partial<PhotoBackupConfig>): Promise<PhotoBackupConfig> {
    const current = await this.loadConfig();
    const next: PhotoBackupConfig = { ...current, ...patch };
    await writePref(CONFIG_KEY, JSON.stringify(next));
    return next;
  }

  static async loadUploadedHashes(): Promise<Set<string>> {
    try {
      const raw = await readPref(DEDUP_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr.filter((x): x is string => typeof x === 'string'));
      }
    } catch {
      // ignore corrupt set
    }
    return new Set();
  }

  private static async saveUploadedHashes(hashes: Set<string>): Promise<void> {
    const trimmed = Array.from(hashes).slice(-MAX_STORED_HASHES);
    await writePref(DEDUP_KEY, JSON.stringify(trimmed));
  }

  static async resetDeduplicationIndex(): Promise<void> {
    await writePref(DEDUP_KEY, '[]');
    await this.saveConfig({ uploadedCount: 0, lastRunAt: null });
  }

  /**
   * Checks whether current network & charging state allow backup uploads.
   */
  static async checkConstraints(
    config: PhotoBackupConfig
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (!config.enabled) {
      return { allowed: false, reason: 'La copia de seguridad de fotos está desactivada.' };
    }
    if (!config.targetSpaceId) {
      return { allowed: false, reason: 'Selecciona un espacio o carpeta de destino.' };
    }

    const net = await getNetworkStatus();
    if (!net.connected) {
      return { allowed: false, reason: 'Sin conexión a Internet.' };
    }
    if (config.wifiOnly && net.connectionType === 'cellular') {
      return { allowed: false, reason: 'Esperando conexión Wi-Fi (opción Solo Wi-Fi activa).' };
    }
    if (config.chargingOnly) {
      const charging = await isDeviceCharging();
      if (!charging) {
        return { allowed: false, reason: 'Esperando a que el dispositivo esté cargando.' };
      }
    }
    return { allowed: true };
  }

  /**
   * Uploads non-duplicate media items using SHA-256 deduplication and chunked uploads.
   */
  static async backupCandidates(
    candidates: PhotoBackupCandidate[],
    onProgress?: (done: number, total: number, currentName: string) => void
  ): Promise<{ uploaded: number; skippedDuplicates: number; skippedReason?: string }> {
    const config = await this.loadConfig();
    const check = await this.checkConstraints(config);
    if (!check.allowed || !config.targetSpaceId) {
      return { uploaded: 0, skippedDuplicates: 0, skippedReason: check.reason };
    }

    const hashes = await this.loadUploadedHashes();
    let uploaded = 0;
    let skippedDuplicates = 0;

    for (let i = 0; i < candidates.length; i += 1) {
      const item = candidates[i];
      if (!config.includeVideos && item.mimeType.startsWith('video/')) {
        continue;
      }

      onProgress?.(i, candidates.length, item.name);
      const sha256 = await computeSha256Hex(item.blob);
      if (hashes.has(sha256)) {
        skippedDuplicates += 1;
        continue;
      }

      await uploadBlobChunked({
        spaceId: config.targetSpaceId,
        parentId: config.targetParentId,
        filename: item.name,
        mimeType: item.mimeType || 'image/jpeg',
        blob: item.blob,
        conflictStrategy: 'rename',
      });

      hashes.add(sha256);
      uploaded += 1;
      await this.saveUploadedHashes(hashes);
    }

    onProgress?.(candidates.length, candidates.length, '');

    if (uploaded > 0) {
      await this.saveConfig({
        lastRunAt: new Date().toISOString(),
        uploadedCount: config.uploadedCount + uploaded,
      });
      await showLocalNotification(
        'Copia de fotos completada',
        `${uploaded} elemento${uploaded === 1 ? '' : 's'} guardado${uploaded === 1 ? '' : 's'} en ${config.targetFolderName}.`
      );
    }

    return { uploaded, skippedDuplicates };
  }
}
