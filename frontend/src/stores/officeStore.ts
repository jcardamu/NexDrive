import { create } from 'zustand';
import type { OfficeEditorPresence } from '@/types/api';

export interface OfficeSaveState {
  status: 'idle' | 'editing' | 'saving' | 'saved' | 'error';
  lastSavedAt?: string;
  lastVersionId?: string;
  lastVersionNumber?: number;
  error?: string;
}

interface OfficeStoreState {
  activeEditorsByNode: Record<string, OfficeEditorPresence[]>;
  saveStateByNode: Record<string, OfficeSaveState>;
  setActiveEditors: (nodeId: string, editors: OfficeEditorPresence[]) => void;
  markSaved: (
    nodeId: string,
    versionId?: string,
    timestamp?: string,
    versionNumber?: number
  ) => void;
  markSaveError: (nodeId: string, error: string, timestamp?: string) => void;
  setSaveStatus: (nodeId: string, status: OfficeSaveState['status'], error?: string) => void;
  resetTransientSaveState: (nodeId: string) => void;
  clearNode: (nodeId: string) => void;
}

export const useOfficeStore = create<OfficeStoreState>((set) => ({
  activeEditorsByNode: {},
  saveStateByNode: {},
  setActiveEditors: (nodeId, editors) =>
    set((state) => ({
      activeEditorsByNode: {
        ...state.activeEditorsByNode,
        [nodeId]: editors,
      },
      saveStateByNode:
        editors.length > 0 && state.saveStateByNode[nodeId]?.status !== 'saving'
          ? {
              ...state.saveStateByNode,
              [nodeId]: {
                ...state.saveStateByNode[nodeId],
                status: 'editing',
              },
            }
          : state.saveStateByNode,
    })),
  markSaved: (nodeId, versionId, timestamp, versionNumber) =>
    set((state) => ({
      saveStateByNode: {
        ...state.saveStateByNode,
        [nodeId]: {
          status: 'saved',
          lastSavedAt: timestamp ?? new Date().toISOString(),
          lastVersionId: versionId,
          lastVersionNumber:
            versionNumber ?? state.saveStateByNode[nodeId]?.lastVersionNumber,
          error: undefined,
        },
      },
    })),
  markSaveError: (nodeId, error) =>
    set((state) => ({
      saveStateByNode: {
        ...state.saveStateByNode,
        [nodeId]: {
          ...state.saveStateByNode[nodeId],
          status: 'error',
          error,
        },
      },
    })),
  setSaveStatus: (nodeId, status, error) =>
    set((state) => ({
      saveStateByNode: {
        ...state.saveStateByNode,
        [nodeId]: {
          ...state.saveStateByNode[nodeId],
          status,
          error,
        },
      },
    })),
  resetTransientSaveState: (nodeId) =>
    set((state) => {
      const cur = state.saveStateByNode[nodeId];
      if (!cur || (cur.status !== 'saving' && cur.status !== 'error')) {
        return state;
      }
      return {
        saveStateByNode: {
          ...state.saveStateByNode,
          [nodeId]: {
            ...cur,
            status: 'idle',
            error: undefined,
          },
        },
      };
    }),
  clearNode: (nodeId) =>
    set((state) => {
      const nextEditors = { ...state.activeEditorsByNode };
      const nextSave = { ...state.saveStateByNode };
      delete nextEditors[nodeId];
      delete nextSave[nodeId];
      return { activeEditorsByNode: nextEditors, saveStateByNode: nextSave };
    }),
}));
