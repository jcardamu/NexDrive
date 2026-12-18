import { create } from 'zustand';
import type { BackgroundJob, SseJobEvent } from '@/types/api';

interface JobState {
  jobs: BackgroundJob[];
  unreadCount: number;
  setJobs: (jobs: BackgroundJob[]) => void;
  upsertFromEvent: (ev: SseJobEvent) => void;
  markRead: () => void;
}

export const useJobStore = create<JobState>((set) => ({
  jobs: [],
  unreadCount: 0,
  setJobs: (jobs) => set({ jobs }),
  upsertFromEvent: (ev) =>
    set((state) => {
      const idx = state.jobs.findIndex((j) => j.id === ev.job_id);
      const updated: BackgroundJob =
        idx >= 0
          ? {
              ...state.jobs[idx],
              status: ev.status,
              progress: ev.progress,
              output_node_id: ev.output_node_id ?? state.jobs[idx].output_node_id,
              error: ev.error ?? null,
              updated_at: ev.timestamp,
            }
          : {
              id: ev.job_id,
              type: ev.type,
              status: ev.status,
              progress: ev.progress,
              input_node_id: ev.input_node_id ?? null,
              output_node_id: ev.output_node_id ?? null,
              payload_json: {},
              error: ev.error ?? null,
              created_at: ev.timestamp,
              updated_at: ev.timestamp,
            };
      const next = idx >= 0 ? state.jobs.map((j, i) => (i === idx ? updated : j)) : [updated, ...state.jobs];
      return {
        jobs: next.slice(0, 50),
        unreadCount: state.unreadCount + 1,
      };
    }),
  markRead: () => set({ unreadCount: 0 }),
}));
