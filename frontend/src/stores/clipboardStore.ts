import { create } from 'zustand';
import type { DriveNode } from '@/types/api';

export type ClipboardMode = 'copy' | 'cut';

interface ClipboardState {
  mode: ClipboardMode | null;
  nodes: DriveNode[];
  sourceSpaceId: string | null;
  sourceParentId: string | null;
  setClipboard: (
    mode: ClipboardMode,
    nodes: DriveNode[],
    sourceSpaceId: string | null,
    sourceParentId: string | null
  ) => void;
  clearClipboard: () => void;
  isCutNode: (nodeId: string) => boolean;
}

export const useClipboardStore = create<ClipboardState>((set, get) => ({
  mode: null,
  nodes: [],
  sourceSpaceId: null,
  sourceParentId: null,
  setClipboard: (mode, nodes, sourceSpaceId, sourceParentId) => {
    if (nodes.length === 0) {
      set({
        mode: null,
        nodes: [],
        sourceSpaceId: null,
        sourceParentId: null,
      });
      return;
    }
    set({
      mode,
      nodes,
      sourceSpaceId,
      sourceParentId,
    });
  },
  clearClipboard: () =>
    set({
      mode: null,
      nodes: [],
      sourceSpaceId: null,
      sourceParentId: null,
    }),
  isCutNode: (nodeId) => {
    const state = get();
    if (state.mode !== 'cut') return false;
    return state.nodes.some((n) => n.id === nodeId);
  },
}));
