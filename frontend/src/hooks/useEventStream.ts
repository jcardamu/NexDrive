import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { API_BASE, refreshAccessToken } from '@/api/client';
import { useAuthStore } from '@/stores/authStore';
import { useJobStore } from '@/stores/jobStore';
import type { SseJobEvent, SseNodeEvent, SseThumbnailEvent } from '@/types/api';

export function useEventStream(enabled: boolean) {
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const upsertFromEvent = useJobStore((s) => s.upsertFromEvent);

  useEffect(() => {
    if (!enabled || !user) return;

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

      es.addEventListener('job.updated', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as SseJobEvent;
          upsertFromEvent(data);
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          if (data.status === 'completed') {
            invalidateDrive(data.output_node_id ?? undefined);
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
            // Refresh cookie token in case access cookie expired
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
  }, [enabled, user, queryClient, upsertFromEvent]);
}
