import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { useUploadStore, type UploadItem } from '@/stores/uploadStore';

const MAX_CONCURRENT_FILES = 3;

export function useUploadQueue() {
  const items = useUploadStore((s) => s.items);
  const queryClient = useQueryClient();
  const activeControllersRef = useRef<Map<string, AbortController>>(new Map());
  const runningIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    // Abort any running uploads whose status was switched to paused or cancelled
    for (const item of items) {
      if (
        (item.status === 'paused' || item.status === 'cancelled') &&
        activeControllersRef.current.has(item.localId)
      ) {
        activeControllersRef.current.get(item.localId)?.abort();
        activeControllersRef.current.delete(item.localId);
        runningIdsRef.current.delete(item.localId);
        if (item.status === 'cancelled' && item.sessionId) {
          void api.abortUploadSession(item.sessionId, item.publicAccessToken).catch(() => {});
        }
      }
    }

    const activeCount = runningIdsRef.current.size;
    if (activeCount >= MAX_CONCURRENT_FILES) return;

    const queued = items.filter(
      (i) => i.status === 'queued' && !runningIdsRef.current.has(i.localId)
    );
    const slots = MAX_CONCURRENT_FILES - activeCount;
    for (const nextItem of queued.slice(0, slots)) {
      void runUploadItem(nextItem.localId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  async function runUploadItem(localId: string) {
    if (runningIdsRef.current.has(localId)) return;
    runningIdsRef.current.add(localId);

    const controller = new AbortController();
    activeControllersRef.current.set(localId, controller);

    const store = useUploadStore.getState();
    const getLatest = (): UploadItem | undefined =>
      useUploadStore.getState().items.find((i) => i.localId === localId);

    let item = getLatest();
    if (!item || item.status !== 'queued') {
      runningIdsRef.current.delete(localId);
      activeControllersRef.current.delete(localId);
      return;
    }

    store.updateItem(localId, { status: 'uploading', error: undefined });

    try {
      let sessionId = item.sessionId;
      let uploadedSet = new Set<number>(item.uploadedChunks);
      let chunkSize = item.chunkSize;
      let totalChunks = item.totalChunks;

      // Resume check if we already have an upload session ID
      if (sessionId) {
        try {
          const existing = await api.getUploadSession(sessionId, item.publicAccessToken);
          if (existing.status === 'active') {
            uploadedSet = new Set(existing.uploaded_chunks);
            chunkSize = existing.chunk_size;
            totalChunks = existing.total_chunks;
          } else {
            sessionId = undefined;
            uploadedSet.clear();
          }
        } catch {
          sessionId = undefined;
          uploadedSet.clear();
        }
      }

      if (!sessionId) {
        const created = item.publicToken
          ? await api.createPublicUploadSession(
              item.publicToken,
              {
                relative_path: item.relativePath,
                filename: item.filename,
                mime_type: item.mimeType,
                total_size: item.totalSize,
                chunk_size: item.chunkSize,
                conflict_strategy:
                  item.conflictStrategy === 'fail' ? 'fail' : 'rename',
              },
              item.publicAccessToken
            )
          : await api.createUploadSession({
              space_id: item.spaceId!,
              parent_id: item.parentId ?? null,
              relative_path: item.relativePath,
              filename: item.filename,
              mime_type: item.mimeType,
              total_size: item.totalSize,
              chunk_size: item.chunkSize,
              conflict_strategy: item.conflictStrategy,
            });
        sessionId = created.id;
        chunkSize = created.chunk_size;
        totalChunks = created.total_chunks;
        uploadedSet = new Set(created.uploaded_chunks);
        store.updateItem(localId, {
          sessionId,
          chunkSize,
          totalChunks,
          uploadedChunks: Array.from(uploadedSet),
        });
      }

      const startedAt = performance.now();
      let bytesSentThisSession = 0;

      const calcBytesForChunk = (idx: number) => {
        if (item!.totalSize === 0) return 0;
        const start = idx * chunkSize;
        const end = Math.min(item!.totalSize, start + chunkSize);
        return Math.max(0, end - start);
      };

      let initialDoneBytes = 0;
      uploadedSet.forEach((idx) => {
        initialDoneBytes += calcBytesForChunk(idx);
      });

      store.updateItem(localId, {
        bytesUploaded: initialDoneBytes,
        progress:
          item.totalSize === 0
            ? 0
            : Math.min(99, Math.round((initialDoneBytes / item.totalSize) * 100)),
      });

      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        const latest = getLatest();
        if (!latest || latest.status === 'paused' || latest.status === 'cancelled') {
          return;
        }
        if (uploadedSet.has(chunkIndex)) continue;

        const start = chunkIndex * chunkSize;
        const end = Math.min(latest.totalSize, start + chunkSize);
        const slice = latest.file.slice(start, end);

        const updatedSession = await api.uploadChunk(
          sessionId,
          chunkIndex,
          slice,
          controller.signal,
          latest.publicAccessToken
        );

        uploadedSet = new Set(updatedSession.uploaded_chunks);
        uploadedSet.add(chunkIndex);
        bytesSentThisSession += slice.size;

        const totalDoneBytes = Math.min(latest.totalSize, initialDoneBytes + bytesSentThisSession);
        const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
        const speedBps = bytesSentThisSession / elapsedSec;
        const remainingBytes = Math.max(0, latest.totalSize - totalDoneBytes);
        const etaSeconds = speedBps > 0 ? remainingBytes / speedBps : 0;
        const progress =
          latest.totalSize === 0
            ? 95
            : Math.min(99, Math.round((totalDoneBytes / latest.totalSize) * 100));

        store.updateItem(localId, {
          uploadedChunks: Array.from(uploadedSet),
          bytesUploaded: totalDoneBytes,
          speedBps,
          etaSeconds,
          progress,
        });
      }

      // Final check before completing
      const beforeComplete = getLatest();
      if (
        !beforeComplete ||
        beforeComplete.status === 'paused' ||
        beforeComplete.status === 'cancelled'
      ) {
        return;
      }

      await api.completeUploadSession(sessionId, beforeComplete.publicAccessToken);

      store.updateItem(localId, {
        status: 'completed',
        progress: 100,
        bytesUploaded: beforeComplete.totalSize,
        speedBps: 0,
        etaSeconds: 0,
      });

      toast.success(`Subida completada: ${beforeComplete.filename}`);
      void queryClient.invalidateQueries({ queryKey: ['nodes'] });
      void queryClient.invalidateQueries({ queryKey: ['spaces'] });
      void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      if (beforeComplete.publicToken) {
        void queryClient.invalidateQueries({ queryKey: ['public-link', beforeComplete.publicToken] });
      }
    } catch (err) {
      const latest = getLatest();
      if (!latest || latest.status === 'paused' || latest.status === 'cancelled') {
        return;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        store.updateItem(localId, {
          status: 'conflict',
          speedBps: 0,
          etaSeconds: 0,
          error: 'Ya existe un archivo con el mismo nombre',
        });
        return;
      }
      const message = err instanceof Error ? err.message : 'Error al subir archivo';
      store.updateItem(localId, {
        status: 'error',
        speedBps: 0,
        etaSeconds: 0,
        error: message,
      });
      toast.error(`Error subiendo ${latest.filename}: ${message}`);
    } finally {
      runningIdsRef.current.delete(localId);
      activeControllersRef.current.delete(localId);
    }
  }
}
