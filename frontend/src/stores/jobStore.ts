import { create } from 'zustand';
import type { BackgroundJob, DriveNode, SseJobEvent } from '@/types/api';

interface JobState {
  jobs: BackgroundJob[];
  unreadCount: number;
  previewNode: DriveNode | null;
  setJobs: (jobs: BackgroundJob[]) => void;
  upsertFromEvent: (ev: SseJobEvent) => void;
  markRead: () => void;
  clearCompletedJobs: () => void;
  setPreviewNode: (node: DriveNode | null) => void;
}

export const useJobStore = create<JobState>((set) => ({
  jobs: [],
  unreadCount: 0,
  previewNode: null,
  setJobs: (jobs) => set({ jobs }),
  upsertFromEvent: (ev) =>
    set((state) => {
      const idx = state.jobs.findIndex((j) => j.id === ev.job_id);
      const prev = idx >= 0 ? state.jobs[idx] : null;
      const mergedResult =
        ev.result_json && Object.keys(ev.result_json).length > 0
          ? { ...(prev?.result_json ?? {}), ...ev.result_json }
          : prev?.result_json ?? {};
      const updated: BackgroundJob = prev
        ? {
            ...prev,
            status: ev.status,
            progress: ev.progress,
            output_node_id: ev.output_node_id ?? prev.output_node_id,
            result_json: mergedResult,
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
            result_json: mergedResult,
            error: ev.error ?? null,
            created_at: ev.timestamp,
            updated_at: ev.timestamp,
          };
      const next =
        idx >= 0
          ? state.jobs.map((j, i) => (i === idx ? updated : j))
          : [updated, ...state.jobs];
      return {
        jobs: next.slice(0, 50),
        unreadCount: state.unreadCount + 1,
      };
    }),
  markRead: () => set({ unreadCount: 0 }),
  clearCompletedJobs: () =>
    set((state) => {
      const nextJobs = state.jobs.filter(
        (j) => j.status !== 'completed' && j.status !== 'cancelled'
      );
      const removedCount = state.jobs.length - nextJobs.length;
      return {
        jobs: nextJobs,
        unreadCount: Math.max(0, state.unreadCount - removedCount),
      };
    }),
  setPreviewNode: (node) => set({ previewNode: node }),
}));
