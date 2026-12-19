import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { API_BASE, refreshAccessToken } from '@/api/client';
import { getJobOutputNodeId, getJobTypeLabel, parseJobResult } from '@/lib/jobHelpers';
import { showJobCompletedToast } from '@/components/layout/JobCenter';
import { useAuthStore } from '@/stores/authStore';
import { useJobStore } from '@/stores/jobStore';
import { useOfficeStore } from '@/stores/officeStore';
import type {
  SseJobEvent,
  SseNodeEvent,
  SseOfficeEditingEvent,
  SseOfficeSavedEvent,
  SseOfficeSaveErrorEvent,
  SseThumbnailEvent,
} from '@/types/api';

const SILENT_JOB_TYPES = new Set(['thumbnail.generate', 'trash.purge']);

export function useEventStream(enabled: boolean) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const upsertFromEvent = useJobStore((s) => s.upsertFromEvent);
  const setPreviewNode = useJobStore((s) => s.setPreviewNode);
  const setActiveEditors = useOfficeStore((s) => s.setActiveEditors);
  const markOfficeSaved = useOfficeStore((s) => s.markSaved);
  const markOfficeSaveError = useOfficeStore((s) => s.markSaveError);
  const toastedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!enabled || !userId) return;

    let es: EventSource | null = null;
    let closed = false;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      es = new EventSource(`${API_BASE}/events`, { withCredentials: true });

      const invalidateDrive = (nodeId?: string) => {
        void queryClient.invalidateQueries({ queryKey: ['nodes'] });
        void queryClient.invalidateQueries({ queryKey: ['spaces'] });
        void queryClient.invalidateQueries({ queryKey: ['search'] });
        void queryClient.invalidateQueries({ queryKey: ['node-versions'] });
        if (nodeId) {
          void queryClient.invalidateQueries({ queryKey: ['node', nodeId] });
          void queryClient.invalidateQueries({ queryKey: ['node-versions', nodeId] });
        }
      };

      es.addEventListener('node.created', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseNodeEvent;
          invalidateDrive(data.node_id);
          void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
        } catch {
          invalidateDrive();
        }
      });

      es.addEventListener('node.updated', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseNodeEvent;
          invalidateDrive(data.node_id);
        } catch {
          invalidateDrive();
        }
      });

      es.addEventListener('node.deleted', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseNodeEvent;
          invalidateDrive(data.node_id);
          void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
        } catch {
          invalidateDrive();
        }
      });

      es.addEventListener('thumbnail.ready', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseThumbnailEvent;
          invalidateDrive(data.node_id);
        } catch {
          invalidateDrive();
        }
      });

      es.addEventListener('office.editing', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseOfficeEditingEvent;
          if (data.node_id) {
            setActiveEditors(data.node_id, data.active_editors ?? []);
          }
        } catch {
          // ignore malformed payload
        }
      });

      es.addEventListener('office.saved', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseOfficeSavedEvent;
          if (data.node_id) {
            markOfficeSaved(
              data.node_id,
              data.version_id,
              data.timestamp,
              data.version_number
            );
            invalidateDrive(data.node_id);
            void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
          }
        } catch {
          invalidateDrive();
        }
      });

      es.addEventListener('office.save_error', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseOfficeSaveErrorEvent;
          const message = data.error || data.reason || 'Error al guardar el documento en Office Studio';
          if (data.node_id) {
            markOfficeSaveError(data.node_id, message, data.timestamp);
          }
          toast.error(message);
        } catch {
          // ignore malformed payload
        }
      });

      es.addEventListener('job.updated', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseJobEvent;
          upsertFromEvent(data);
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });

          if (data.status === 'completed') {
            const result = parseJobResult(data.result_json);
            const outputNodeId = getJobOutputNodeId({
              output_node_id: data.output_node_id ?? null,
              result_json: data.result_json,
            });

            invalidateDrive(outputNodeId ?? undefined);
            if (data.input_node_id) {
              void queryClient.invalidateQueries({
                queryKey: ['node-versions', data.input_node_id],
              });
            }
            void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });

            const key = `${data.job_id}:completed`;
            if (!SILENT_JOB_TYPES.has(data.type) && !toastedRef.current.has(key)) {
              toastedRef.current.add(key);
              showJobCompletedToast({
                jobId: data.job_id,
                type: data.type,
                result,
                outputNodeId,
                onOpenNode: (node) => setPreviewNode(node),
                onNavigateFolder: (url) => navigate(url),
              });
            }
          } else if (data.status === 'failed') {
            const key = `${data.job_id}:failed`;
            if (!SILENT_JOB_TYPES.has(data.type) && !toastedRef.current.has(key)) {
              toastedRef.current.add(key);
              const label = getJobTypeLabel(data.type);
              const msg = data.error
                ? data.error.length > 140
                  ? `${data.error.slice(0, 140)}...`
                  : data.error
                : 'Error desconocido al procesar';
              toast.error(`${label}: ${msg}`);
            }
          }
        } catch {
          // ignore malformed payload
        }
      });

      es.onerror = () => {
        if (es) {
          es.close();
          es = null;
        }
        if (!closed) {
          reconnectTimer = window.setTimeout(async () => {
            await refreshAccessToken();
            connect();
          }, 3000);
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (es) {
        es.close();
      }
    };
  }, [
    enabled,
    userId,
    queryClient,
    upsertFromEvent,
    setPreviewNode,
    setActiveEditors,
    markOfficeSaved,
    markOfficeSaveError,
    navigate,
  ]);
}
