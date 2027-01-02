import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import type { TraversedFile } from '@/lib/uploadTraversal';
import {
  useUploadStore,
  type PendingUploadConflictBatch,
  type PendingUploadEntry,
} from '@/stores/uploadStore';
import type {
  UploadConflictItem,
  UploadConflictResolutionAction,
  UploadPreflightItemRequest,
} from '@/types/api';

const PREFLIGHT_BATCH_SIZE = 500;
const MAX_CLIENT_HASH_BYTES = 50 * 1024 * 1024; // 50 MiB cap for local SHA-256 comparison
const HASH_CONCURRENCY = 4;
const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export type BulkUploadResolutionAction =
  | 'skip_identical'
  | 'replace_files'
  | 'keep_both'
  | 'skip';

function makeBatchId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `batch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function computeLocalFileSha256(file: File): Promise<string | null> {
  if (file.size === 0) return EMPTY_SHA256;
  if (file.size > MAX_CLIENT_HASH_BYTES) return null;
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  try {
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return null;
  }
}

export function buildInitialUploadResolutions(
  conflicts: UploadConflictItem[]
): Record<string, UploadConflictResolutionAction> {
  const out: Record<string, UploadConflictResolutionAction> = {};
  for (const c of conflicts) {
    if (c.conflict_type === 'file_vs_file' && c.is_identical_content && c.allowed_actions.includes('skip')) {
      out[c.client_id] = 'skip';
    } else if (c.conflict_type === 'file_vs_file' && c.allowed_actions.includes('keep_both')) {
      out[c.client_id] = 'keep_both';
    } else if (c.allowed_actions.includes('skip')) {
      out[c.client_id] = 'skip';
    } else {
      out[c.client_id] = c.allowed_actions[0] ?? 'skip';
    }
  }
  return out;
}

export function applyBulkUploadResolution(
  conflicts: UploadConflictItem[],
  current: Record<string, UploadConflictResolutionAction>,
  bulkAction: BulkUploadResolutionAction
): Record<string, UploadConflictResolutionAction> {
  const next: Record<string, UploadConflictResolutionAction> = { ...current };
  for (const c of conflicts) {
    const allowed = c.allowed_actions;
    switch (bulkAction) {
      case 'skip_identical':
        if (c.is_identical_content && allowed.includes('skip')) {
          next[c.client_id] = 'skip';
        }
        break;
      case 'replace_files':
        if (c.conflict_type === 'file_vs_file' && allowed.includes('replace_version')) {
          next[c.client_id] = 'replace_version';
        }
        break;
      case 'keep_both':
        if (allowed.includes('keep_both')) {
          next[c.client_id] = 'keep_both';
        }
        break;
      case 'skip':
        if (allowed.includes('skip')) {
          next[c.client_id] = 'skip';
        }
        break;
    }
  }
  return next;
}

export function summarizeUploadResolutions(
  conflicts: UploadConflictItem[],
  resolutions: Record<string, UploadConflictResolutionAction>,
  newFilesCount: number
): string {
  let replaceCount = 0;
  let keepBothCount = 0;
  let skipCount = 0;
  for (const c of conflicts) {
    const action = resolutions[c.client_id] ?? 'skip';
    if (action === 'replace_version') replaceCount += 1;
    else if (action === 'keep_both') keepBothCount += 1;
    else skipCount += 1;
  }

  const parts: string[] = [];
  if (replaceCount > 0) {
    parts.push(`${replaceCount} ${replaceCount === 1 ? 'reemplazado' : 'reemplazados'}`);
  }
  if (keepBothCount > 0) {
    parts.push(`${keepBothCount} ${keepBothCount === 1 ? 'renombrado' : 'renombrados'}`);
  }
  if (skipCount > 0) {
    parts.push(`${skipCount} ${skipCount === 1 ? 'omitido' : 'omitidos'}`);
  }
  if (newFilesCount > 0) {
    parts.push(
      `${newFilesCount} ${newFilesCount === 1 ? 'nuevo se subirá' : 'nuevos se subirán'}`
    );
  }
  return parts.join(' · ');
}

export async function enrichConflictsWithLocalSha256(
  conflicts: UploadConflictItem[],
  entriesById: Map<string, PendingUploadEntry>
): Promise<UploadConflictItem[]> {
  const candidates = conflicts.filter(
    (c) =>
      c.conflict_type === 'file_vs_file' &&
      c.target_meta.sha256 &&
      c.source_size_bytes === c.target_meta.size_bytes
  );
  if (candidates.length === 0) return conflicts;

  const identicalMap = new Map<string, boolean>();
  let cursor = 0;

  const worker = async () => {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const conflict = candidates[idx];
      const entry = entriesById.get(conflict.client_id);
      if (!entry) continue;
      const localSha = await computeLocalFileSha256(entry.file);
      if (localSha && conflict.target_meta.sha256) {
        identicalMap.set(
          conflict.client_id,
          localSha.toLowerCase() === conflict.target_meta.sha256.toLowerCase()
        );
      }
    }
  };

  const workerCount = Math.min(HASH_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return conflicts.map((c) =>
    identicalMap.has(c.client_id)
      ? { ...c, is_identical_content: identicalMap.get(c.client_id)! }
      : c
  );
}

export async function runUploadWithPreflight(params: {
  traversed: TraversedFile[];
  spaceId: string;
  parentId: string | null;
  chunkSize: number;
}): Promise<void> {
  const { traversed, spaceId, parentId, chunkSize } = params;
  if (!spaceId || traversed.length === 0) return;

  const entries: PendingUploadEntry[] = traversed.map((t, index) => ({
    clientId: String(index),
    file: t.file,
    relativePath: t.relativePath,
  }));
  const entriesById = new Map(entries.map((e) => [e.clientId, e]));

  const showCheckingToast = traversed.length >= 20;
  const checkingToastId = showCheckingToast
    ? toast.loading(`Comprobando ${traversed.length} archivos en destino…`)
    : undefined;

  try {
    let targetFolderName = 'destino';
    let availableQuotaBytes: number | null = null;
    let totalBytesRequired = 0;
    const allConflicts: UploadConflictItem[] = [];

    for (let offset = 0; offset < entries.length; offset += PREFLIGHT_BATCH_SIZE) {
      const chunk = entries.slice(offset, offset + PREFLIGHT_BATCH_SIZE);
      const items: UploadPreflightItemRequest[] = chunk.map((e) => ({
        client_id: e.clientId,
        relative_path: e.relativePath,
        filename: e.file.name,
        size_bytes: e.file.size,
        last_modified: e.file.lastModified || 0,
      }));
      const res = await api.uploadPreflight({
        space_id: spaceId,
        parent_id: parentId ?? null,
        items,
      });
      targetFolderName = res.target_folder_name || targetFolderName;
      availableQuotaBytes = res.available_quota_bytes;
      totalBytesRequired += res.total_bytes_required;
      allConflicts.push(...res.conflicts);
    }

    if (allConflicts.length === 0) {
      useUploadStore.getState().enqueue(
        entries.map((e) => ({
          file: e.file,
          spaceId,
          parentId,
          relativePath: e.relativePath,
          chunkSize,
          conflictStrategy: 'rename',
        }))
      );
      return;
    }

    const enrichedConflicts = await enrichConflictsWithLocalSha256(allConflicts, entriesById);
    const batch: PendingUploadConflictBatch = {
      id: makeBatchId(),
      spaceId,
      parentId,
      chunkSize,
      targetFolderName,
      entries,
      conflicts: enrichedConflicts,
      totalFiles: entries.length,
      newFilesCount: Math.max(0, entries.length - enrichedConflicts.length),
      totalBytesRequired,
      availableQuotaBytes,
    };
    useUploadStore.getState().addPendingConflictBatch(batch);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 400 || err.status === 401 || err.status === 403)) {
      toast.error(err.message || 'No tienes permiso para subir archivos aquí');
      return;
    }
    const message =
      err instanceof Error ? err.message : 'Error al comprobar conflictos en el destino';
    toast.error(`No se pudo comprobar si existen archivos duplicados: ${message}`);
  } finally {
    if (checkingToastId !== undefined) {
      toast.dismiss(checkingToastId);
    }
  }
}

export function resolvePendingUploadBatch(
  batch: PendingUploadConflictBatch,
  resolutions: Record<string, UploadConflictResolutionAction>
): { uploadedCount: number; skippedCount: number } {
  const conflictMap = new Map(batch.conflicts.map((c) => [c.client_id, c]));
  const toEnqueue: Parameters<ReturnType<typeof useUploadStore.getState>['enqueue']>[0] = [];
  let skippedCount = 0;

  for (const entry of batch.entries) {
    const conflict = conflictMap.get(entry.clientId);
    if (!conflict) {
      toEnqueue.push({
        file: entry.file,
        spaceId: batch.spaceId,
        parentId: batch.parentId,
        relativePath: entry.relativePath,
        chunkSize: batch.chunkSize,
        conflictStrategy: 'rename',
      });
      continue;
    }

    const action = resolutions[entry.clientId] ?? 'skip';
    if (action === 'skip') {
      skippedCount += 1;
      continue;
    }
    toEnqueue.push({
      file: entry.file,
      spaceId: batch.spaceId,
      parentId: batch.parentId,
      relativePath: entry.relativePath,
      chunkSize: batch.chunkSize,
      conflictStrategy: action === 'replace_version' ? 'replace' : 'rename',
    });
  }

  if (toEnqueue.length > 0) {
    useUploadStore.getState().enqueue(toEnqueue);
  }
  useUploadStore.getState().removePendingConflictBatch(batch.id);

  if (toEnqueue.length === 0 && skippedCount > 0) {
    toast.info(
      skippedCount === 1
        ? 'Archivo omitido: no se ha subido nada'
        : `${skippedCount} archivos omitidos: no se ha subido nada`
    );
  } else if (skippedCount > 0) {
    toast.info(
      `Subiendo ${toEnqueue.length} ${toEnqueue.length === 1 ? 'archivo' : 'archivos'} (${skippedCount} ${skippedCount === 1 ? 'omitido' : 'omitidos'})`
    );
  }

  return { uploadedCount: toEnqueue.length, skippedCount };
}
