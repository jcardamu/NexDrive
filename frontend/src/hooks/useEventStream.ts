import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { refreshAccessToken } from '@/api/client';
import { appendStreamTicket, getStreamTicket } from '@/lib/authenticatedMedia';
import { getApiBaseUrl, isNativeApp } from '@/lib/platform';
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
const INVALIDATE_DEBOUNCE_MS = 300;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;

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
    let reconnectAttempt = 0;
    let pausedForHidden = false;
    let pausedForUnsupportedTicket = false;

    let invalidateTimer: number | null = null;
    const pendingNodeIds = new Set<string>();
    let pendingDriveInvalidate = false;
    let pendingAuthMe = false;
    let pendingJobs = false;

    const flushInvalidations = () => {
      invalidateTimer = null;
      if (closed) return;

      if (pendingDriveInvalidate) {
        pendingDriveInvalidate = false;
        void queryClient.invalidateQueries({ queryKey: ['nodes'] });
        void queryClient.invalidateQueries({ queryKey: ['spaces'] });
        void queryClient.invalidateQueries({ queryKey: ['search'] });
        void queryClient.invalidateQueries({ queryKey: ['node-versions'] });
      }
      if (pendingNodeIds.size > 0) {
        const ids = Array.from(pendingNodeIds);
        pendingNodeIds.clear();
        for (const id of ids) {
          void queryClient.invalidateQueries({ queryKey: ['node', id] });
          void queryClient.invalidateQueries({ queryKey: ['node-versions', id] });
        }
      }
      if (pendingAuthMe) {
        pendingAuthMe = false;
        void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      }
      if (pendingJobs) {
        pendingJobs = false;
        void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      }
    };

    const scheduleFlush = () => {
      if (invalidateTimer !== null || closed) return;
      invalidateTimer = window.setTimeout(flushInvalidations, INVALIDATE_DEBOUNCE_MS);
    };

    const invalidateDrive = (nodeId?: string, opts?: { authMe?: boolean }) => {
      pendingDriveInvalidate = true;
      if (nodeId) pendingNodeIds.add(nodeId);
      if (opts?.authMe) pendingAuthMe = true;
      scheduleFlush();
    };

    const scheduleReconnect = () => {
      if (closed || pausedForUnsupportedTicket) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        pausedForHidden = true;
        return;
      }
      if (reconnectTimer !== null) return;
      reconnectAttempt += 1;
      const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(reconnectAttempt - 1, 5));
      const jitter = Math.floor(exp * 0.25 * (Math.random() * 2 - 1));
      const delay = Math.max(RECONNECT_BASE_MS, Math.min(RECONNECT_MAX_MS, exp + jitter));

      reconnectTimer = window.setTimeout(async () => {
        reconnectTimer = null;
        if (closed || pausedForUnsupportedTicket) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          pausedForHidden = true;
          return;
        }
        await refreshAccessToken();
        void connect(true);
      }, delay);
    };

    const connect = async (forceRefreshTicket = false) => {
      if (closed || es) return;
      pausedForHidden = false;
      const native = isNativeApp();
      const baseEventsUrl = `${getApiBaseUrl()}/events`;
      let streamUrl = baseEventsUrl;

      if (native) {
        const ticket = await getStreamTicket(forceRefreshTicket);
        if (closed || es) return;
        if (!ticket) {
          // Older backend lacking /auth/stream-ticket: pause cleanly without spamming 401 reconnects
          pausedForUnsupportedTicket = true;
          return;
        }
        pausedForUnsupportedTicket = false;
        streamUrl = appendStreamTicket(baseEventsUrl, ticket);
      }

      es = new EventSource(streamUrl, { withCredentials: !native });

      es.onopen = () => {
        reconnectAttempt = 0;
      };

      es.addEventListener('node.created', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseNodeEvent;
          invalidateDrive(data.node_id, { authMe: true });
        } catch {
          invalidateDrive(undefined, { authMe: true });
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
          invalidateDrive(data.node_id, { authMe: true });
        } catch {
          invalidateDrive(undefined, { authMe: true });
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
            invalidateDrive(data.node_id, { authMe: true });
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
          pendingJobs = true;
          scheduleFlush();

          if (data.status === 'completed') {
            const result = parseJobResult(data.result_json);
            const outputNodeId = getJobOutputNodeId({
              output_node_id: data.output_node_id ?? null,
              result_json: data.result_json,
            });

            if (data.input_node_id) {
              pendingNodeIds.add(data.input_node_id);
            }
            invalidateDrive(outputNodeId ?? undefined, { authMe: true });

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
        scheduleReconnect();
      };
    };

    const onVisibilityChange = () => {
      if (closed) return;
      if (document.visibilityState === 'hidden') {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
          pausedForHidden = true;
        }
        return;
      }
      if (document.visibilityState === 'visible' && (!es || pausedForHidden) && !pausedForUnsupportedTicket) {
        pausedForHidden = false;
        reconnectAttempt = 0;
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        void refreshAccessToken().then(() => {
          if (!closed && !es) void connect(true);
        });
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      void connect(false);
    } else {
      pausedForHidden = true;
    }

    return () => {
      closed = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      if (invalidateTimer !== null) {
        window.clearTimeout(invalidateTimer);
      }
      pendingNodeIds.clear();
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
