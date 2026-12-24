import React, { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Puzzle,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { downloadAuthenticatedFile } from '@/lib/authenticatedMedia';
import { pluginRegistry, type PluginContext } from '@/plugins';
import { OFFICE_STUDIO_PLUGIN_ID } from '@/plugins/builtins/officeStudio';
import { OfficeStudioModal } from '@/components/studios/office/OfficeStudioModal';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { DriveNode } from '@/types/api';

interface LightboxModalProps {
  node: DriveNode | null;
  files: DriveNode[];
  onSelectNode: (node: DriveNode) => void;
  onClose: () => void;
  /** Optional custom URL builders for public share mode */
  getDownloadUrl?: (node: DriveNode, inline: boolean) => string;
  readOnly?: boolean;
  initialMode?: 'view' | 'edit';
  /** Optional public share credentials for anonymous read-only Office preview */
  publicShareToken?: string;
  publicAccessToken?: string;
  /** Optional share handler surfaced in Office Studio header */
  onShareNode?: (node: DriveNode) => void;
}

export const LightboxModal: React.FC<LightboxModalProps> = ({
  node,
  files,
  onSelectNode,
  onClose,
  getDownloadUrl,
  readOnly = false,
  initialMode = 'view',
  publicShareToken,
  publicAccessToken,
  onShareNode,
}) => {
  const queryClient = useQueryClient();
  const systemStatus = useAuthStore((s) => s.systemStatus);
  // Subscribe to capabilities changes so plugin selection stays live
  useCapabilitiesStore((s) => s.officeEnabled);
  useCapabilitiesStore((s) => s.officeReady);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'edit'>(initialMode);

  const previewableFiles = useMemo(
    () => files.filter((f) => !f.is_folder),
    [files]
  );

  const currentIdx = node
    ? previewableFiles.findIndex((f) => f.id === node.id)
    : -1;

  const hasPrev = currentIdx > 0;
  const hasNext = currentIdx >= 0 && currentIdx < previewableFiles.length - 1;

  useEffect(() => {
    setSelectedPluginId(null);
    setMode(initialMode);
  }, [node?.id, initialMode]);

  useEffect(() => {
    if (!node || mode === 'edit') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && hasPrev) {
        e.preventDefault();
        onSelectNode(previewableFiles[currentIdx - 1]);
      } else if (e.key === 'ArrowRight' && hasNext) {
        e.preventDefault();
        onSelectNode(previewableFiles[currentIdx + 1]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [node, mode, hasPrev, hasNext, currentIdx, previewableFiles, onSelectNode, onClose]);

  if (!node) return null;

  const matchingViewers = pluginRegistry.getViewersForMime(
    node.mime_type,
    node.name
  );
  const activePlugin =
    matchingViewers.find((p) => p.id === selectedPluginId) ??
    pluginRegistry.getViewer(node);

  const ViewerComponent = activePlugin
    ? pluginRegistry.getViewerComponent(activePlugin)
    : undefined;
  const editorPlugin = pluginRegistry.getEditor(node);
  const EditorComponent = editorPlugin?.Editor;

  const versionTag = node.current_version_id ?? node.updated_at;
  const inlineUrl = getDownloadUrl
    ? getDownloadUrl(node, true)
    : api.getNodeDownloadUrl(node.id, true, versionTag);
  const downloadUrl = getDownloadUrl
    ? getDownloadUrl(node, false)
    : api.getNodeDownloadUrl(node.id, false, versionTag);

  const canEdit =
    !readOnly &&
    (node.effective_permission === 'manager' ||
      node.effective_permission === 'editor');

  const triggerDownload = (target: DriveNode) => {
    const isPublic = Boolean(getDownloadUrl || publicShareToken || publicAccessToken);
    const url = getDownloadUrl
      ? getDownloadUrl(target, false)
      : api.getNodeDownloadUrl(target.id, false);
    if (isPublic) {
      // Do NOT attach user Bearer token for public share downloads
      const a = document.createElement('a');
      a.href = url;
      a.download = target.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    void downloadAuthenticatedFile(url, target.name);
  };

  const ctx: PluginContext = {
    saveNodeContent: async (targetNode, blob, options) => {
      const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
      const session = await api.createUploadSession({
        space_id: targetNode.space_id,
        parent_id: targetNode.parent_id,
        relative_path: '',
        filename: options?.filename ?? targetNode.name,
        mime_type: options?.mimeType ?? targetNode.mime_type,
        total_size: blob.size,
        chunk_size: chunkBytes,
        conflict_strategy: options?.conflictStrategy ?? 'replace',
      });
      const totalChunks = session.total_chunks;
      for (let i = 0; i < totalChunks; i++) {
        const start = i * session.chunk_size;
        const end = Math.min(blob.size, start + session.chunk_size);
        await api.uploadChunk(session.id, i, blob.slice(start, end));
      }
      const updated = await api.completeUploadSession(session.id);
      if ((options?.conflictStrategy ?? 'replace') === 'replace' && updated.id === targetNode.id) {
        onSelectNode(updated);
      }
      await queryClient.invalidateQueries({ queryKey: ['nodes'] });
      await queryClient.invalidateQueries({ queryKey: ['node-versions', targetNode.id] });
      await queryClient.invalidateQueries({ queryKey: ['spaces'] });
      await queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      return updated;
    },
    enqueueJob: async (type, inputNodeId, payload) => {
      await api.createJob({
        type,
        input_node_id: inputNodeId,
        payload_json: payload,
      });
      await queryClient.invalidateQueries({ queryKey: ['jobs'] });
    },
    toast: (message, variant = 'info') => {
      if (variant === 'success') toast.success(message);
      else if (variant === 'error') toast.error(message);
      else toast.info(message);
    },
    closeModal: onClose,
    downloadFile: triggerDownload,
    openEditor: () => setMode('edit'),
    onNodeUpdated: onSelectNode,
  };

  // Render Office Studio directly as a full-screen studio shell (avoids double headers)
  if (
    activePlugin?.id === OFFICE_STUDIO_PLUGIN_ID &&
    (mode === 'edit' || !selectedPluginId || selectedPluginId === OFFICE_STUDIO_PLUGIN_ID)
  ) {
    return (
      <OfficeStudioModal
        node={node}
        canEdit={canEdit}
        onClose={onClose}
        onNodeUpdated={(updated) => onSelectNode(updated)}
        onShare={onShareNode && !readOnly ? onShareNode : undefined}
        onDownload={triggerDownload}
        publicShareToken={publicShareToken}
        publicAccessToken={publicAccessToken}
      />
    );
  }

  if (mode === 'edit' && EditorComponent && canEdit) {
    return (
      <EditorComponent
        node={node}
        downloadUrl={downloadUrl}
        inlineUrl={inlineUrl}
        canEdit={canEdit}
        ctx={{
          ...ctx,
          closeModal: () => {
            if (initialMode === 'edit') {
              onClose();
            } else {
              setMode('view');
            }
          },
        }}
      />
    );
  }

  const actions = pluginRegistry.getActions(node, canEdit);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background/95 backdrop-blur-md">
      {/* Header bar */}
      <header className="flex items-center justify-between gap-2 sm:gap-4 px-2.5 sm:px-4 py-2 sm:py-3 border-b bg-card/80 shrink-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] flex items-center justify-center"
            title="Cerrar vista previa (Esc)"
            aria-label="Cerrar vista previa"
          >
            <X className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h2 className="text-xs sm:text-sm font-semibold truncate">{node.name}</h2>
            <p className="text-[11px] text-muted-foreground truncate">
              {currentIdx >= 0
                ? `${currentIdx + 1} de ${previewableFiles.length}`
                : node.mime_type}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {matchingViewers.length > 1 && (
            <div className="hidden sm:flex items-center gap-1.5 text-xs">
              <Puzzle className="w-3.5 h-3.5 text-muted-foreground" />
              <select
                value={activePlugin?.id ?? ''}
                onChange={(e) => setSelectedPluginId(e.target.value)}
                className="rounded-lg border bg-background px-2 py-1 text-xs"
              >
                {matchingViewers.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {actions.map((item) => (
            <button
              key={`${item.pluginId}:${item.action.id}`}
              type="button"
              onClick={() => item.action.onExecute(node, ctx)}
              className="hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
            >
              {item.action.label}
            </button>
          ))}

          <button
            type="button"
            onClick={() => triggerDownload(node)}
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:opacity-95 shrink-0 min-h-[34px] sm:min-h-0"
            title="Descargar"
            aria-label="Descargar"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden min-[340px]:inline">Descargar</span>
          </button>
        </div>
      </header>

      {/* Main viewer area */}
      <div className="relative flex-1 min-h-0 flex">
        {hasPrev && (
          <button
            type="button"
            onClick={() => onSelectNode(previewableFiles[currentIdx - 1])}
            className="absolute left-1.5 sm:left-3 top-1/2 -translate-y-1/2 z-20 p-2 sm:p-2.5 rounded-full bg-card/90 border shadow-lg hover:bg-accent transition-colors"
            title="Archivo anterior (←)"
          >
            <ChevronLeft className="w-4 h-4 sm:w-5 sm:h-5" />
          </button>
        )}

        <div className="flex-1 min-w-0 h-full">
          {ViewerComponent ? (
            <ViewerComponent
              node={node}
              downloadUrl={downloadUrl}
              inlineUrl={inlineUrl}
              ctx={ctx}
              canEdit={canEdit}
              onOpenEditor={EditorComponent && canEdit ? () => setMode('edit') : undefined}
            />
          ) : null}
        </div>

        {hasNext && (
          <button
            type="button"
            onClick={() => onSelectNode(previewableFiles[currentIdx + 1])}
            className="absolute right-1.5 sm:right-3 top-1/2 -translate-y-1/2 z-20 p-2 sm:p-2.5 rounded-full bg-card/90 border shadow-lg hover:bg-accent transition-colors"
            title="Archivo siguiente (→)"
          >
            <ChevronRight className="w-4 h-4 sm:w-5 sm:h-5" />
          </button>
        )}
      </div>
    </div>
  );
};
