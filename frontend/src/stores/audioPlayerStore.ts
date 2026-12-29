import { create } from 'zustand';
import type { DriveNode } from '@/types/api';

export interface AudioTrack {
  node: DriveNode;
  url: string;
}

interface AudioPlayerState {
  track: AudioTrack | null;
  queue: AudioTrack[];
  playing: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  playTrack: (node: DriveNode, url: string, queue?: AudioTrack[]) => void;
  setPlaying: (playing: boolean) => void;
  togglePlay: () => void;
  setProgress: (currentTime: number, duration: number) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  close: () => void;
}

export const useAudioPlayerStore = create<AudioPlayerState>((set) => ({
  track: null,
  queue: [],
  playing: false,
  currentTime: 0,
  duration: 0,
  volume: 0.9,
  muted: false,
  playTrack: (node, url, queue) =>
    set((state) => ({
      track: { node, url },
      queue: queue ?? state.queue,
      playing: true,
      currentTime: 0,
      duration: 0,
    })),
  setPlaying: (playing) => set({ playing }),
  togglePlay: () => set((state) => ({ playing: !state.playing })),
  setProgress: (currentTime, duration) =>
    set({
      currentTime: Number.isFinite(currentTime) ? currentTime : 0,
      duration: Number.isFinite(duration) ? duration : 0,
    }),
  setVolume: (volume) =>
    set({ volume: Math.max(0, Math.min(1, volume)), muted: volume === 0 }),
  toggleMute: () => set((state) => ({ muted: !state.muted })),
  close: () => set({ track: null, playing: false, currentTime: 0, duration: 0 }),
}));
