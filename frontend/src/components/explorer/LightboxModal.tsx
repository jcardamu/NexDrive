import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Download,
  Headphones,
  Loader2,
  MapPin,
  Pause,
  Play,
  Puzzle,
  ShieldAlert,
  Subtitles,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import {
  downloadAuthenticatedFile,
  useStreamTicketUrl,
} from '@/lib/authenticatedMedia';
import { getFileCategory } from '@/lib/format';
import { pluginRegistry, type PluginContext } from '@/plugins';
import { OFFICE_STUDIO_PLUGIN_ID } from '@/plugins/builtins/officeStudio';
import { OfficeStudioModal } from '@/components/studios/office/OfficeStudioModal';
import { useAudioPlayerStore } from '@/stores/audioPlayerStore';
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
  initialEditorTab?: 'crop' | 'adjust' | 'resize' | 'background';
  initialAutoExtractBg?: boolean;
  initialExifOpen?: boolean;
  /** Optional public share credentials for anonymous read-only Office preview */
  publicShareToken?: string;
  publicAccessToken?: string;
  /** Optional share handler surfaced in Office Studio header */
  onShareNode?: (node: DriveNode) => void;
}

function srtToVtt(srt: string): string {
  const normalized = srt.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const converted = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return converted.startsWith('WEBVTT') ? converted : `WEBVTT\n\n${converted}`;
}

export const LightboxModal: React.FC<LightboxModalProps> = ({
  node,
  files,
  onSelectNode,
  onClose,
  getDownloadUrl,
  readOnly = false,
  initialMode = 'view',
  initialEditorTab,
  initialAutoExtractBg = false,
  initialExifOpen = false,
  publicShareToken,
  publicAccessToken,
  onShareNode,
}) => {
  const queryClient = useQueryClient();
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const playAudioTrack = useAudioPlayerStore((s) => s.playTrack);
  // Subscribe to capabilities changes so plugin selection stays live
  useCapabilitiesStore((s) => s.officeEnabled);
  useCapabilitiesStore((s) => s.officeReady);

  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'edit'>(initialMode);
  const [editorTab, setEditorTab] = useState<'crop' | 'adjust' | 'resize' | 'background' | undefined>(
    initialEditorTab
  );
  const [autoExtractBg, setAutoExtractBg] = useState(initialAutoExtractBg);
  const [slideshowPlaying, setSlideshowPlaying] = useState(false);
  const [exifOpen, setExifOpen] = useState(initialExifOpen);
  const [strippingExif, setStrippingExif] = useState(false);
  const [subtitleUrl, setSubtitleUrl] = useState<string | null>(null);
  const [subtitleLabel, setSubtitleLabel] = useState<string | null>(null);
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);

  const previewableFiles = useMemo(
    () => files.filter((f) => !f.is_folder),
    [files]
  );

  const imageFiles = useMemo(
    () =>
      previewableFiles.filter(
        (f) => getFileCategory(f.mime_type, f.name, f.is_folder) === 'image'
      ),
    [previewableFiles]
  );

  const currentIdx = node
    ? previewableFiles.findIndex((f) => f.id === node.id)
    : -1;

  const hasPrev = currentIdx > 0;
  const hasNext = currentIdx >= 0 && currentIdx < previewableFiles.length - 1;

  const category = node ? getFileCategory(node.mime_type, node.name, node.is_folder) : 'other';
  const isImage = category === 'image';
  const isAudio = category === 'audio';
  const isVideo = category === 'video';

  useEffect(() => {
    setSelectedPluginId(null);
    setMode(initialMode);
    setEditorTab(initialEditorTab);
    setAutoExtractBg(initialAutoExtractBg);
  }, [node?.id, initialMode, initialEditorTab, initialAutoExtractBg]);

  useEffect(() => {
    setExifOpen(initialExifOpen);
  }, [initialExifOpen, node?.id]);

  // Revoke subtitle blob URL on unmount or file change
  useEffect(() => {
    return () => {
      if (subtitleUrl) {
        URL.revokeObjectURL(subtitleUrl);
      }
    };
  }, [subtitleUrl]);

  useEffect(() => {
    setSubtitleUrl(null);
    setSubtitleLabel(null);
  }, [node?.id]);

  // Slideshow auto-advance for images
  useEffect(() => {
    if (!slideshowPlaying || !isImage || imageFiles.length <= 1 || mode === 'edit') return;
    const timer = window.setInterval(() => {
      const idx = imageFiles.findIndex((f) => f.id === node?.id);
      const next = imageFiles[(idx + 1) % imageFiles.length];
      if (next) onSelectNode(next);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [slideshowPlaying, isImage, imageFiles, node?.id, mode, onSelectNode]);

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

  const versionTag = node ? (node.current_version_id ?? node.updated_at) : '';
  const inlineUrl = node
    ? getDownloadUrl
      ? getDownloadUrl(node, true)
      : api.getNodeDownloadUrl(node.id, true, versionTag)
    : '';
  const downloadUrl = node
    ? getDownloadUrl
      ? getDownloadUrl(node, false)
      : api.getNodeDownloadUrl(node.id, false, versionTag)
    : '';

  const videoStream = useStreamTicketUrl(isVideo && subtitleUrl ? inlineUrl : null);

  const exifQuery = useQuery({
    queryKey: ['node-exif', node?.id],
    queryFn: () => api.getNodeExif(node!.id),
    enabled: Boolean(node && isImage && exifOpen && !readOnly),
    retry: false,
  });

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

  const canEdit =
    !readOnly &&
    (node.effective_permission === 'manager' ||
      node.effective_permission === 'editor');

  const triggerDownload = (target: DriveNode) => {
    const url = getDownloadUrl
      ? getDownloadUrl(target, false)
      : api.getNodeDownloadUrl(target.id, false);
    void downloadAuthenticatedFile(url, target.name, target.mime_type);
  };

  const handleStripExif = async () => {
    if (!node || readOnly) return;
    setStrippingExif(true);
    try {
      const updated = await api.stripNodeExif(node.id);
      onSelectNode(updated);
      toast.success('Metadatos EXIF/GPS eliminados correctamente');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['node-exif', node.id] }),
        queryClient.invalidateQueries({ queryKey: ['nodes'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al eliminar metadatos EXIF');
    } finally {
      setStrippingExif(false);
    }
  };

  const handleSubtitlePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const raw = await file.text();
      const vtt = file.name.toLowerCase().endsWith('.srt') ? srtToVtt(raw) : raw;
      const blob = new Blob([vtt], { type: 'text/vtt;charset=utf-8' });
      if (subtitleUrl) URL.revokeObjectURL(subtitleUrl);
      setSubtitleUrl(URL.createObjectURL(blob));
      setSubtitleLabel(file.name);
      toast.success(`Subtítulos "${file.name}" adjuntados`);
    } catch {
      toast.error('No se pudo leer el archivo de subtítulos');
    }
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
    openEditor: (_target, opts) => {
      setEditorTab(opts?.tab);
      setAutoExtractBg(Boolean(opts?.autoExtract));
      setMode('edit');
    },
    onNodeUpdated: onSelectNode,
  };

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
        initialTab={editorTab}
        autoExtractBackground={autoExtractBg}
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
  const exif = exifQuery.data;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background/95 backdrop-blur-md">
      <input
        ref={subtitleInputRef}
        type="file"
        accept=".srt,.vtt,text/vtt"
        className="hidden"
        onChange={(e) => void handleSubtitlePicked(e)}
      />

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
          {isImage && imageFiles.length > 1 && (
            <button
              type="button"
              onClick={() => setSlideshowPlaying((p) => !p)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium ${
                slideshowPlaying
                  ? 'bg-primary/15 border-primary text-primary'
                  : 'hover:bg-accent'
              }`}
              title={slideshowPlaying ? 'Pausar presentación' : 'Iniciar presentación'}
            >
              {slideshowPlaying ? (
                <Pause className="w-3.5 h-3.5" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
              <span className="hidden md:inline">
                {slideshowPlaying ? 'Pausar' : 'Presentación'}
              </span>
            </button>
          )}

          {isImage && !readOnly && (
            <button
              type="button"
              onClick={() => setExifOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium ${
                exifOpen ? 'bg-primary/15 border-primary text-primary' : 'hover:bg-accent'
              }`}
              title="Metadatos EXIF / GPS"
            >
              <Camera className="w-3.5 h-3.5" />
              <span className="hidden md:inline">EXIF</span>
            </button>
          )}

          {isAudio && (
            <button
              type="button"
              onClick={() => {
                playAudioTrack(node, inlineUrl);
                toast.success('Reproduciendo en segundo plano');
                onClose();
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
              title="Reproducir en segundo plano"
            >
              <Headphones className="w-3.5 h-3.5 text-emerald-500" />
              <span className="hidden md:inline">Segundo plano</span>
            </button>
          )}

          {isVideo && (
            <button
              type="button"
              onClick={() => subtitleInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
              title="Adjuntar subtítulos .srt / .vtt"
            >
              <Subtitles className="w-3.5 h-3.5" />
              <span className="hidden md:inline">
                {subtitleLabel ? 'Cambiar subt.' : 'Subtítulos'}
              </span>
            </button>
          )}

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
              {item.action.label
                .replace('Quick Image Studio', 'Estudio de imagen')
                .replace('PDF Studio', 'Editor de PDF')}
            </button>
          ))}

          {!readOnly && (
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
          )}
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
          {isVideo && subtitleUrl ? (
            <div className="w-full h-full flex flex-col items-center justify-center bg-black p-4 gap-2">
              <video
                controls
                autoPlay
                crossOrigin="anonymous"
                src={videoStream.src ?? inlineUrl}
                className="max-h-full max-w-full rounded-xl shadow-2xl"
              >
                <track kind="subtitles" src={subtitleUrl} srcLang="es" label={subtitleLabel || 'Subtítulos'} default />
              </video>
              <span className="text-[11px] text-zinc-300">
                Subtítulos activos: {subtitleLabel}
              </span>
            </div>
          ) : ViewerComponent ? (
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

        {/* EXIF / GPS Drawer */}
        {isImage && exifOpen && !readOnly && (
          <aside className="w-72 sm:w-80 border-l bg-card p-4 overflow-y-auto shrink-0 space-y-4 text-xs z-20">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold flex items-center gap-1.5">
                <Camera className="w-4 h-4 text-primary" /> Metadatos EXIF / GPS
              </h3>
              <button
                type="button"
                onClick={() => setExifOpen(false)}
                className="p-1 rounded hover:bg-accent text-muted-foreground"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {exifQuery.isLoading ? (
              <div className="py-8 flex items-center justify-center gap-2 text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" /> Leyendo EXIF...
              </div>
            ) : !exif || !exif.has_exif ? (
              <p className="text-muted-foreground py-4">
                Esta imagen no contiene metadatos EXIF ni ubicación GPS.
              </p>
            ) : (
              <>
                <dl className="space-y-2">
                  {(exif.make || exif.model) && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Cámara</dt>
                      <dd className="font-medium text-right">{[exif.make, exif.model].filter(Boolean).join(' ')}</dd>
                    </div>
                  )}
                  {exif.date_time && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Fecha</dt>
                      <dd className="font-medium text-right">{exif.date_time}</dd>
                    </div>
                  )}
                  {exif.width && exif.height && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Dimensiones</dt>
                      <dd className="font-medium">{exif.width} × {exif.height}</dd>
                    </div>
                  )}
                  {exif.exposure && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Exposición</dt>
                      <dd className="font-medium">{exif.exposure}</dd>
                    </div>
                  )}
                  {exif.f_number && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Apertura</dt>
                      <dd className="font-medium">{exif.f_number}</dd>
                    </div>
                  )}
                  {exif.iso && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">ISO</dt>
                      <dd className="font-medium">{exif.iso}</dd>
                    </div>
                  )}
                  {exif.focal_length && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Focal</dt>
                      <dd className="font-medium">{exif.focal_length}</dd>
                    </div>
                  )}
                  {exif.software && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Software</dt>
                      <dd className="font-medium text-right break-all">{exif.software}</dd>
                    </div>
                  )}
                </dl>

                {exif.has_gps && exif.latitude != null && exif.longitude != null && (
                  <div className="p-3 rounded-xl border bg-amber-500/10 border-amber-500/30 space-y-1">
                    <p className="font-semibold text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5" /> Ubicación GPS detectada
                    </p>
                    <p className="font-mono text-[11px]">
                      {exif.latitude.toFixed(5)}, {exif.longitude.toFixed(5)}
                    </p>
                  </div>
                )}

                {canEdit && (
                  <button
                    type="button"
                    disabled={strippingExif}
                    onClick={() => void handleStripExif()}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-destructive text-destructive-foreground font-semibold hover:opacity-90 disabled:opacity-50"
                  >
                    {strippingExif ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ShieldAlert className="w-3.5 h-3.5" />
                    )}
                    Eliminar metadatos EXIF/GPS
                  </button>
                )}
              </>
            )}
          </aside>
        )}

        {hasNext && (
          <button
            type="button"
            onClick={() => onSelectNode(previewableFiles[currentIdx + 1])}
            className={`absolute ${isImage && exifOpen && !readOnly ? 'right-76 sm:right-84' : 'right-1.5 sm:right-3'} top-1/2 -translate-y-1/2 z-20 p-2 sm:p-2.5 rounded-full bg-card/90 border shadow-lg hover:bg-accent transition-colors`}
            title="Archivo siguiente (→)"
          >
            <ChevronRight className="w-4 h-4 sm:w-5 sm:h-5" />
          </button>
        )}
      </div>
    </div>
  );
};
