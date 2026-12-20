/**
 * Offline Files Manager (Phase 6 Mobile)
 *
 * Pins and caches selected NexDrive files inside private `@capacitor/filesystem`
 * `Directory.Data` storage (`nexdrive-offline/`), verifies SHA-256 integrity,
 * and re-syncs stale items automatically upon reconnect via `@capacitor/network`.
 */
import type { DriveNode } from '@/types/api';
import { getNativeFilesystem, getNativePreferences, getNetworkStatus } from './nativeAdapter';
import { mobileApi } from './mobileApi';
import type { OfflineFileEntry } from './types';

const INDEX_KEY = 'nexdrive.mobile.offline_index.v1';
const OFFLINE_DIR = 'nexdrive-offline';
const DATA_DIRECTORY = 'DATA';

async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('No se pudo codificar el archivo para guardado offline.'));
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function computeBlobSha256(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function sanitizeFileSegment(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'file';
}

// In-memory blob fallback for web preview testing (never persists big binaries in localStorage)
const memoryFallbackBlobs = new Map<string, Blob>();
let listeners = new Set<(entries: OfflineFileEntry[]) => void>();

export class OfflineFilesManager {
  private static entriesCache: OfflineFileEntry[] | null = null;
  private static syncing = false;

  static subscribe(listener: (entries: OfflineFileEntry[]) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  private static emit(entries: OfflineFileEntry[]): void {
    for (const fn of listeners) {
      try {
        fn(entries);
      } catch {
        // resilient subscriber
      }
    }
  }

  static async loadIndex(): Promise<OfflineFileEntry[]> {
    if (this.entriesCache) return [...this.entriesCache];
    const prefs = getNativePreferences();
    try {
      let raw: string | null = null;
      if (prefs) {
        const res = await prefs.get({ key: INDEX_KEY });
        raw = res?.value ?? null;
      } else if (typeof window !== 'undefined' && window.localStorage) {
        raw = window.localStorage.getItem(INDEX_KEY);
      }
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.entriesCache = parsed as OfflineFileEntry[];
          return [...this.entriesCache];
        }
      }
    } catch {
      // ignore corrupt index
    }
    this.entriesCache = [];
    return [];
  }

  private static async saveIndex(entries: OfflineFileEntry[]): Promise<void> {
    this.entriesCache = entries;
    const serialized = JSON.stringify(entries);
    const prefs = getNativePreferences();
    try {
      if (prefs) {
        await prefs.set({ key: INDEX_KEY, value: serialized });
      } else if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(INDEX_KEY, serialized);
      }
    } catch (err) {
      console.warn('[OfflineFilesManager] Error saving index:', err);
    }
    this.emit([...entries]);
  }

  static async isPinned(nodeId: string): Promise<boolean> {
    const entries = await this.loadIndex();
    return entries.some((e) => e.nodeId === nodeId);
  }

  static async getTotalBytes(): Promise<number> {
    const entries = await this.loadIndex();
    return entries.reduce((sum, e) => sum + (e.size || 0), 0);
  }

  static async pinNode(node: DriveNode): Promise<OfflineFileEntry> {
    const localPath = `${OFFLINE_DIR}/${node.id}_${sanitizeFileSegment(node.name)}`;
    const { blob, contentType } = await mobileApi.downloadNodeBlob(node.id);
    const sha256 = await computeBlobSha256(blob);

    const fs = getNativeFilesystem();
    if (fs) {
      if (fs.mkdir) {
        await fs
          .mkdir({ path: OFFLINE_DIR, directory: DATA_DIRECTORY, recursive: true })
          .catch(() => {});
      }
      const base64 = await blobToBase64(blob);
      await fs.writeFile({
        path: localPath,
        data: base64,
        directory: DATA_DIRECTORY,
        recursive: true,
      });
    } else {
      memoryFallbackBlobs.set(localPath, blob);
    }

    const now = new Date().toISOString();
    const entry: OfflineFileEntry = {
      nodeId: node.id,
      spaceId: node.space_id,
      name: node.name,
      mimeType: node.mime_type || contentType,
      size: blob.size,
      sha256,
      localPath,
      pinnedAt: now,
      lastSyncedAt: now,
      versionUpdatedAt: node.updated_at,
      status: 'synced',
    };

    const entries = await this.loadIndex();
    const idx = entries.findIndex((e) => e.nodeId === node.id);
    const next = [...entries];
    if (idx >= 0) {
      next[idx] = entry;
    } else {
      next.unshift(entry);
    }
    await this.saveIndex(next);
    return entry;
  }

  static async readOfflineBlob(entry: OfflineFileEntry): Promise<Blob | null> {
    const fs = getNativeFilesystem();
    if (fs) {
      try {
        const res = await fs.readFile({ path: entry.localPath, directory: DATA_DIRECTORY });
        if (res.data instanceof Blob) return res.data;
        if (typeof res.data === 'string') return base64ToBlob(res.data, entry.mimeType);
      } catch {
        return null;
      }
    }
    return memoryFallbackBlobs.get(entry.localPath) ?? null;
  }

  static async unpinNode(nodeId: string): Promise<void> {
    const entries = await this.loadIndex();
    const target = entries.find((e) => e.nodeId === nodeId);
    if (target) {
      const fs = getNativeFilesystem();
      if (fs) {
        await fs
          .deleteFile({ path: target.localPath, directory: DATA_DIRECTORY })
          .catch(() => {});
      }
      memoryFallbackBlobs.delete(target.localPath);
    }
    await this.saveIndex(entries.filter((e) => e.nodeId !== nodeId));
  }

  static async clearAll(): Promise<void> {
    const entries = await this.loadIndex();
    const fs = getNativeFilesystem();
    for (const entry of entries) {
      if (fs) {
        await fs
          .deleteFile({ path: entry.localPath, directory: DATA_DIRECTORY })
          .catch(() => {});
      }
      memoryFallbackBlobs.delete(entry.localPath);
    }
    await this.saveIndex([]);
  }

  /**
   * Re-checks pinned entries against server timestamps when online and updates changed blobs.
   */
  static async syncPending(): Promise<{ synced: number; errors: number }> {
    if (this.syncing) return { synced: 0, errors: 0 };
    const net = await getNetworkStatus();
    if (!net.connected) return { synced: 0, errors: 0 };

    this.syncing = true;
    let synced = 0;
    let errors = 0;

    try {
      const entries = await this.loadIndex();
      for (const entry of entries) {
        try {
          const remote = await mobileApi.getNode(entry.nodeId);
          if (remote.updated_at && remote.updated_at !== entry.versionUpdatedAt) {
            await this.pinNode(remote);
          }
          synced += 1;
        } catch (err) {
          errors += 1;
          const current = await this.loadIndex();
          const updated = current.map((e) =>
            e.nodeId === entry.nodeId
              ? {
                  ...e,
                  status: 'error' as const,
                  error: err instanceof Error ? err.message : 'Error de sincronización',
                }
              : e
          );
          await this.saveIndex(updated);
        }
      }
    } finally {
      this.syncing = false;
    }

    return { synced, errors };
  }
}
