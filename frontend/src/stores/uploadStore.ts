import { create } from 'zustand';
import { inferMimeType } from '@/lib/format';
import type { UploadConflictItem } from '@/types/api';

export interface PendingUploadEntry {
  clientId: string;
  file: File;
  relativePath: string;
}

export interface PendingUploadConflictBatch {
  id: string;
  spaceId: string;
  parentId: string | null;
  chunkSize: number;
  targetFolderName: string;
  entries: PendingUploadEntry[];
  conflicts: UploadConflictItem[];
  totalFiles: number;
  newFilesCount: number;
  totalBytesRequired: number;
  availableQuotaBytes: number | null;
}

export type UploadStatus =
  | 'queued'
  | 'uploading'
  | 'paused'
  | 'completed'
  | 'error'
  | 'cancelled'
  | 'conflict';

export type ConflictStrategy = 'rename' | 'replace' | 'fail';

export interface UploadItem {
  localId: string;
  file: File;
  filename: string;
  mimeType: string;
  totalSize: number;
  spaceId?: string;
  parentId?: string | null;
  relativePath: string;
  publicToken?: string;
  publicAccessToken?: string;
  sessionId?: string;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: number[];
  bytesUploaded: number;
  progress: number;
  speedBps: number;
  etaSeconds: number;
  conflictStrategy: ConflictStrategy;
  status: UploadStatus;
  error?: string;
  createdAt: number;
}

export interface EnqueueUploadInput {
  file: File;
  spaceId?: string;
  parentId?: string | null;
  relativePath?: string;
  publicToken?: string;
  publicAccessToken?: string;
  chunkSize: number;
  conflictStrategy?: ConflictStrategy;
  initialStatus?: UploadStatus;
}

interface UploadState {
  items: UploadItem[];
  pendingConflictBatches: PendingUploadConflictBatch[];
  minimized: boolean;
  setMinimized: (minimized: boolean) => void;
  enqueue: (inputs: EnqueueUploadInput[]) => string[];
  addPendingConflictBatch: (batch: PendingUploadConflictBatch) => void;
  removePendingConflictBatch: (batchId: string) => void;
  updateItem: (localId: string, patch: Partial<UploadItem>) => void;
  pauseItem: (localId: string) => void;
  resumeItem: (localId: string) => void;
  cancelItem: (localId: string) => void;
  retryItem: (localId: string) => void;
  resolveConflict: (localId: string, strategy: 'replace' | 'rename') => void;
  resolveAllConflicts: (strategy: 'replace' | 'rename') => void;
  clearFinished: () => void;
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `up-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const useUploadStore = create<UploadState>((set) => ({
  items: [],
  pendingConflictBatches: [],
  minimized: false,
  setMinimized: (minimized) => set({ minimized }),
  addPendingConflictBatch: (batch) =>
    set((state) => ({
      pendingConflictBatches: [...state.pendingConflictBatches, batch],
    })),
  removePendingConflictBatch: (batchId) =>
    set((state) => ({
      pendingConflictBatches: state.pendingConflictBatches.filter((b) => b.id !== batchId),
    })),
  enqueue: (inputs) => {
    const ids: string[] = [];
    const created: UploadItem[] = inputs.map((input) => {
      const localId = makeId();
      ids.push(localId);
      const chunkSize = Math.max(1024 * 1024, input.chunkSize);
      const totalChunks = input.file.size <= 0 ? 1 : Math.ceil(input.file.size / chunkSize);
      return {
        localId,
        file: input.file,
        filename: input.file.name,
        mimeType: inferMimeType(input.file),
        totalSize: input.file.size,
        spaceId: input.spaceId,
        parentId: input.parentId ?? null,
        relativePath: input.relativePath ?? '',
        publicToken: input.publicToken,
        publicAccessToken: input.publicAccessToken,
        chunkSize,
        totalChunks,
        uploadedChunks: [],
        bytesUploaded: 0,
        progress: 0,
        speedBps: 0,
        etaSeconds: 0,
        conflictStrategy: input.conflictStrategy ?? 'rename',
        status: input.initialStatus ?? 'queued',
        createdAt: Date.now(),
      };
    });
    set((state) => ({
      items: [...created, ...state.items],
      minimized: false,
    }));
    return ids;
  },
  updateItem: (localId, patch) =>
    set((state) => ({
      items: state.items.map((item) => (item.localId === localId ? { ...item, ...patch } : item)),
    })),
  pauseItem: (localId) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.localId === localId && (item.status === 'uploading' || item.status === 'queued')
          ? { ...item, status: 'paused', speedBps: 0, etaSeconds: 0 }
          : item
      ),
    })),
  resumeItem: (localId) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.localId === localId && (item.status === 'paused' || item.status === 'error')
          ? { ...item, status: 'queued', error: undefined }
          : item
      ),
    })),
  cancelItem: (localId) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.localId === localId ? { ...item, status: 'cancelled', speedBps: 0, etaSeconds: 0 } : item
      ),
    })),
  retryItem: (localId) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.localId === localId
          ? { ...item, status: 'queued', error: undefined }
          : item
      ),
    })),
  resolveConflict: (localId, strategy) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.localId === localId && item.status === 'conflict'
          ? { ...item, conflictStrategy: strategy, status: 'queued', error: undefined }
          : item
      ),
    })),
  resolveAllConflicts: (strategy) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.status === 'conflict'
          ? { ...item, conflictStrategy: strategy, status: 'queued', error: undefined }
          : item
      ),
    })),
  clearFinished: () =>
    set((state) => ({
      items: state.items.filter(
        (item) => item.status !== 'completed' && item.status !== 'cancelled'
      ),
    })),
}));
