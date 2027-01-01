import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  Eye,
  Filter,
  FileSpreadsheet,
  FolderArchive,
  FolderInput,
  FolderPlus,
  Headphones,
  ImagePlus,
  Images,
  Info,
  LayoutGrid,
  LayoutTemplate,
  List,
  Loader2,
  MoreHorizontal,
  MoreVertical,
  Pencil,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Scissors,
  Share2,
  ShieldCheck,
  Sparkles,
  Star,
  Tag as TagIcon,
  Trash2,
  Upload,
  UploadCloud,
  Wand2,
  Wrench,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { downloadAuthenticatedFile } from '@/lib/authenticatedMedia';
import { isNativeApp } from '@/lib/platform';
import { formatBytes, formatRelativeDate, getFileCategory } from '@/lib/format';
import { useAudioPlayerStore } from '@/stores/audioPlayerStore';
import {
  createLongPressController,
  registerTap,
  shouldFireOpen,
  shouldSuppressPostLongPressClick,
  type OpenGuardState,
  type TapTrackerState,
} from './explorerGestures';
import {
  areAllImageNodes,
  canConvertNode,
  getCommonTargetFormats,
  isSupportedArchive,
} from '@/lib/convertHelpers';
import { extractFilesFromDataTransfer, type TraversedFile } from '@/lib/uploadTraversal';
import { ExplorerFilterBar } from './ExplorerFilterBar';
import {
  EMPTY_EXPLORER_FILTERS,
  hasActiveExplorerFilters,
  matchesExplorerFilters,
  type ExplorerFilterState,
} from '@/lib/explorerFilters';
import { pluginRegistry, type PluginContext } from '@/plugins';
import { useAuthStore } from '@/stores/authStore';
import {
  isTemplateEligibleFile,
  useCapabilitiesStore,
} from '@/stores/capabilitiesStore';
import { useUploadStore } from '@/stores/uploadStore';
import { useClipboardStore } from '@/stores/clipboardStore';
import { extractConflictPreflight, formatTransferSummaryToast } from '@/lib/transferFlow';
import { FileTypeIcon, NodeThumbnail } from '@/components/ui/FileIcon';
import { CreateFolderModal } from '@/components/modals/CreateFolderModal';
import { RenameModal } from '@/components/modals/RenameModal';
import { DestinationModal } from '@/components/modals/DestinationModal';
import { ConflictResolutionModal } from '@/components/modals/ConflictResolutionModal';
import type {
  BreadcrumbItem,
  DriveNode,
  DriveView,
  ProcessorDescriptor,
  SortField,
  SortOrder,
  TransferExecuteRequest,
  TransferOperation,
  TransferPreflightResponse,
  TransferResolutionAction,
} from '@/types/api';

const ShareModal = React.lazy(() =>
  import('@/components/modals/ShareModal').then((m) => ({ default: m.ShareModal }))
);
const SaveAsTemplateModal = React.lazy(() =>
  import('@/components/modals/SaveAsTemplateModal').then((m) => ({
    default: m.SaveAsTemplateModal,
  }))
);
const ConvertModal = React.lazy(() =>
  import('@/components/modals/ConvertModal').then((m) => ({ default: m.ConvertModal }))
);
const BatchRemoveBgModal = React.lazy(() =>
  import('@/components/modals/BatchRemoveBgModal').then((m) => ({
    default: m.BatchRemoveBgModal,
  }))
);
const CompressArchiveModal = React.lazy(() =>
  import('@/components/modals/ArchiveModals').then((m) => ({
    default: m.CompressArchiveModal,
  }))
);
const ExtractArchiveModal = React.lazy(() =>
  import('@/components/modals/ArchiveModals').then((m) => ({
    default: m.ExtractArchiveModal,
  }))
);
const ArchivePreviewModal = React.lazy(() =>
  import('@/components/modals/ArchivePreviewModal').then((m) => ({
    default: m.ArchivePreviewModal,
  }))
);
const FolderRulesModal = React.lazy(() =>
  import('@/components/modals/FolderRulesModal').then((m) => ({
    default: m.FolderRulesModal,
  }))
);
const PdfToolsModal = React.lazy(() =>
  import('@/components/studios/pdf/PdfToolsModal').then((m) => ({
    default: m.PdfToolsModal,
  }))
);
const DetailsPanel = React.lazy(() =>
  import('./DetailsPanel').then((m) => ({ default: m.DetailsPanel }))
);
const LightboxModal = React.lazy(() =>
  import('./LightboxModal').then((m) => ({ default: m.LightboxModal }))
);

const NODES_PAGE_SIZE = 200;

function localizeToolLabel(label: string): string {
  return label
    .replace(/Thumbnail Generator/gi, 'Generar miniatura')
    .replace(/PDF Studio/gi, 'Editor de PDF')
    .replace(/Quick Image Studio/gi, 'Estudio de imagen');
}

function formatParentPath(path?: string | null): string {
  if (!path) return '';
  return path.replace(/^My Drive(?=\/|$)/, 'Mi Unidad');
}

const TAG_PALETTE = ['#2563eb', '#16a34a', '#e11d48', '#d97706', '#7c3aed', '#0891b2'];

interface FileExplorerProps {
  title: string;
  view: DriveView;
  spaceId?: string;
  parentId?: string | null;
  activeTagId?: string | null;
  onClearTagFilter?: () => void;
  onNavigateFolder?: (folderId: string | null) => void;
  /** Allow creating folders & uploading into the current view */
  canCreateHere?: boolean;
  /** Triggered from sidebar "+ Nuevo" */
  externalCreateFolderOpen?: boolean;
  onExternalCreateFolderOpenChange?: (open: boolean) => void;
  onTriggerFileUpload?: () => void;
  onTriggerFolderUpload?: () => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  node: DriveNode | null; // null = empty workspace menu
}

interface MarqueeRect {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

export const FileExplorer: React.FC<FileExplorerProps> = ({
  title,
  view,
  spaceId,
  parentId = null,
  activeTagId = null,
  onClearTagFilter,
  onNavigateFolder,
  canCreateHere = false,
  externalCreateFolderOpen,
  onExternalCreateFolderOpenChange,
  onTriggerFileUpload,
  onTriggerFolderUpload,
}) => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const officeEnabled = useCapabilitiesStore((s) => s.officeEnabled);
  useCapabilitiesStore((s) => s.officeReady);
  const enqueue = useUploadStore((s) => s.enqueue);
  const playAudioTrack = useAudioPlayerStore((s) => s.playTrack);
  const clipboardMode = useClipboardStore((s) => s.mode);
  const clipboardNodes = useClipboardStore((s) => s.nodes);
  const setClipboard = useClipboardStore((s) => s.setClipboard);
  const clearClipboard = useClipboardStore((s) => s.clearClipboard);
  const isCutNode = useClipboardStore((s) => s.isCutNode);

  const [layout, setLayout] = useState<'grid' | 'list' | 'gallery'>(() => {
    const saved = window.localStorage.getItem('nexdrive_layout');
    return saved === 'list' || saved === 'gallery' ? saved : 'grid';
  });
  const [sort, setSort] = useState<SortField>('name');
  const [order, setOrder] = useState<SortOrder>('asc');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastSelectedIdx, setLastSelectedIdx] = useState<number | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [previewNode, setPreviewNode] = useState<DriveNode | null>(null);
  const [previewMode, setPreviewMode] = useState<'view' | 'edit'>('view');
  const [previewEditorTab, setPreviewEditorTab] = useState<
    'crop' | 'adjust' | 'resize' | 'background' | undefined
  >(undefined);
  const [previewAutoExtractBg, setPreviewAutoExtractBg] = useState(false);
  const [previewExifOpen, setPreviewExifOpen] = useState(false);
  const [batchRemoveBgNodes, setBatchRemoveBgNodes] = useState<DriveNode[]>([]);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const [filters, setFilters] = useState<ExplorerFilterState>(EMPTY_EXPLORER_FILTERS);
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [newTagName, setNewTagName] = useState('');

  const [pdfToolsNode, setPdfToolsNode] = useState<DriveNode | null>(null);
  const [convertModal, setConvertModal] = useState<{
    open: boolean;
    nodes: DriveNode[];
    mergeImages?: boolean;
  }>({ open: false, nodes: [] });
  const [compressNodes, setCompressNodes] = useState<DriveNode[]>([]);
  const [extractNode, setExtractNode] = useState<DriveNode | null>(null);
  const [archivePreviewNode, setArchivePreviewNode] = useState<DriveNode | null>(null);
  const [rulesFolder, setRulesFolder] = useState<DriveNode | null>(null);

  const [internalCreateFolderOpen, setInternalCreateFolderOpen] = useState(false);
  const createFolderOpen = externalCreateFolderOpen ?? internalCreateFolderOpen;
  const setCreateFolderOpen = onExternalCreateFolderOpenChange ?? setInternalCreateFolderOpen;

  const [renameNode, setRenameNode] = useState<DriveNode | null>(null);
  const [shareNode, setShareNode] = useState<DriveNode | null>(null);
  const [templateNode, setTemplateNode] = useState<DriveNode | null>(null);
  const [destModal, setDestModal] = useState<{
    open: boolean;
    mode: 'move' | 'copy';
    nodeIds: string[];
  }>({ open: false, mode: 'move', nodeIds: [] });

  const [conflictState, setConflictState] = useState<{
    preflight: TransferPreflightResponse;
    nodeIds: string[];
    fromCutClipboard?: boolean;
    clearSelection?: boolean;
  } | null>(null);
  const [transferSubmitting, setTransferSubmitting] = useState(false);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const [contextMenuPos, setContextMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [dragOverDesktop, setDragOverDesktop] = useState(false);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  // Marquee selection
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);

  // Touch/pointer gesture state (double-tap open + long-press select)
  const longPressRef = useRef(createLongPressController());
  const tapTrackerRef = useRef<TapTrackerState>({ lastId: null, lastTime: 0 });
  const openGuardRef = useRef<OpenGuardState>({ lastId: null, lastTime: 0 });
  const suppressNextClickRef = useRef(false);
  const lastLongPressAtRef = useRef(0);
  const lastPointerTypeRef = useRef<string>('mouse');
  const longPressContextSuppressUntilRef = useRef(0);

  useEffect(() => {
    const controller = longPressRef.current;
    return () => controller.cancel();
  }, []);

  const nodesQuery = useInfiniteQuery({
    queryKey: ['nodes', view, spaceId ?? '', parentId ?? '', sort, order],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.listNodes({
        space_id: spaceId,
        parent_id: parentId ?? undefined,
        view,
        sort,
        order,
        limit: NODES_PAGE_SIZE,
        offset: pageParam,
      }),
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((sum, p) => sum + p.items.length, 0);
      return loaded < lastPage.pagination.total ? loaded : undefined;
    },
    enabled: view !== 'files' || Boolean(spaceId),
  });

  const processorsQuery = useQuery({
    queryKey: ['job-processors'],
    queryFn: () => api.listJobProcessors(),
    staleTime: 60_000,
  });

  const formatsQuery = useQuery({
    queryKey: ['convert-formats'],
    queryFn: () => api.getConvertFormats(),
    staleTime: 60_000,
  });

  const tagsQuery = useQuery({
    queryKey: ['tags'],
    queryFn: () => api.listTags(),
    staleTime: 60_000,
  });
  const allTags = useMemo(() => tagsQuery.data?.items ?? [], [tagsQuery.data]);

  const rawItems = useMemo(() => {
    const pages = nodesQuery.data?.pages ?? [];
    if (pages.length === 0) return [];
    if (pages.length === 1) return pages[0].items;
    const seen = new Set<string>();
    const merged: DriveNode[] = [];
    for (const page of pages) {
      for (const node of page.items) {
        if (!seen.has(node.id)) {
          seen.add(node.id);
          merged.push(node);
        }
      }
    }
    return merged;
  }, [nodesQuery.data]);

  const filtersActive = hasActiveExplorerFilters(filters, activeTagId);

  const items = useMemo(() => {
    if (!filtersActive) return rawItems;
    return rawItems.filter((n) => matchesExplorerFilters(n, filters, activeTagId));
  }, [rawItems, filters, activeTagId, filtersActive]);

  const showParentPath =
    view === 'recent' || view === 'starred' || view === 'shared_with_me' || filtersActive;
  const totalItems =
    nodesQuery.data?.pages[nodesQuery.data.pages.length - 1]?.pagination.total ??
    items.length;
  const breadcrumbs: BreadcrumbItem[] =
    nodesQuery.data?.pages[0]?.breadcrumbs ?? [];
  const enabledProcessors: ProcessorDescriptor[] = useMemo(
    () =>
      (processorsQuery.data?.items ?? []).filter(
        (p) =>
          p.enabled &&
          !p.type.startsWith('pdf.') &&
          !p.type.startsWith('file.convert') &&
          p.type !== 'images.to_pdf' &&
          !p.type.startsWith('archive.')
      ),
    [processorsQuery.data]
  );

  // Reset selection & transient text filter when navigating
  useEffect(() => {
    setSelectedIds(new Set());
    setLastSelectedIdx(null);
    setContextMenu(null);
    setFilters((prev) => (prev.text ? { ...prev, text: '' } : prev));
  }, [view, spaceId, parentId]);

  useLayoutEffect(() => {
    if (!contextMenu) {
      setContextMenuPos(null);
      return;
    }
    const el = contextMenuRef.current;
    const rect = el?.getBoundingClientRect();
    const width = rect?.width || 240;
    const height = Math.min(rect?.height || 420, window.innerHeight - 24);
    const left = Math.max(8, Math.min(contextMenu.x, window.innerWidth - width - 12));
    // Dynamic upward flip if menu would clip past bottom edge
    const fitsBelow = contextMenu.y + height + 12 <= window.innerHeight;
    const top = fitsBelow
      ? Math.max(12, contextMenu.y)
      : Math.max(12, Math.min(contextMenu.y - height, window.innerHeight - height - 12));
    setContextMenuPos({ left, top });
  }, [contextMenu, tagMenuOpen]);

  useEffect(() => {
    window.localStorage.setItem('nexdrive_layout', layout);
  }, [layout]);

  const selectedNodes = useMemo(
    () => items.filter((n) => selectedIds.has(n.id)),
    [items, selectedIds]
  );

  const activeDetailNode =
    selectedNodes.length === 1 ? selectedNodes[0] : null;

  const toggleSort = (field: SortField) => {
    if (sort === field) {
      setOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    } else {
      setSort(field);
      setOrder(field === 'updated_at' || field === 'size' ? 'desc' : 'asc');
    }
  };

  const refreshNodes = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['nodes'] });
    void queryClient.invalidateQueries({ queryKey: ['spaces'] });
    void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
  }, [queryClient]);

  const handleOpenNode = useCallback(
    (node: DriveNode) => {
      if (view === 'trash') {
        toast.info('Restaura el elemento para abrirlo.');
        return;
      }
      if (node.is_folder) {
        if (onNavigateFolder) {
          onNavigateFolder(node.id);
        }
      } else {
        setPreviewMode('view');
        setPreviewNode(node);
      }
    },
    [view, onNavigateFolder]
  );

  const handleDownloadNodes = useCallback(async (nodes: DriveNode[]) => {
    if (nodes.length === 0) return;
    if (nodes.length === 1 && !nodes[0].is_folder) {
      await downloadAuthenticatedFile(
        api.getNodeDownloadUrl(nodes[0].id, false),
        nodes[0].name,
        nodes[0].mime_type || undefined
      );
      return;
    }
    try {
      const archiveName =
        nodes.length === 1 ? `${nodes[0].name}.zip` : 'nexdrive-seleccion.zip';
      await api.downloadNodesZip(
        nodes.map((n) => n.id),
        archiveName
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error descargando ZIP');
    }
  }, []);

  const handleTrashNodes = useCallback(
    async (nodes: DriveNode[]) => {
      if (nodes.length === 0) return;
      try {
        if (nodes.length === 1) {
          await api.deleteNode(nodes[0].id, false);
        } else {
          await api.batchNodes({
            action: 'trash',
            node_ids: nodes.map((n) => n.id),
          });
        }
        setSelectedIds(new Set());
        toast.success(
          nodes.length === 1
            ? `"${nodes[0].name}" movido a la papelera`
            : `${nodes.length} elementos movidos a la papelera`
        );
        refreshNodes();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Error al mover a papelera');
      }
    },
    [refreshNodes]
  );

  const handlePermanentDelete = useCallback(
    async (nodes: DriveNode[]) => {
      if (nodes.length === 0) return;
      const confirmed = window.confirm(
        nodes.length === 1
          ? `¿Eliminar permanentemente "${nodes[0].name}"? Esta acción no se puede deshacer.`
          : `¿Eliminar permanentemente ${nodes.length} elementos? Esta acción no se puede deshacer.`
      );
      if (!confirmed) return;
      try {
        if (nodes.length === 1) {
          await api.deleteNode(nodes[0].id, true);
        } else {
          await api.batchNodes({
            action: 'delete',
            node_ids: nodes.map((n) => n.id),
          });
        }
        setSelectedIds(new Set());
        toast.success('Eliminado permanentemente');
        refreshNodes();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Error al eliminar');
      }
    },
    [refreshNodes]
  );

  const handleRestoreNodes = useCallback(
    async (nodes: DriveNode[]) => {
      if (nodes.length === 0) return;
      try {
        if (nodes.length === 1) {
          await api.restoreTrashedNode(nodes[0].id);
        } else {
          await api.batchNodes({
            action: 'restore',
            node_ids: nodes.map((n) => n.id),
          });
        }
        setSelectedIds(new Set());
        toast.success('Elementos restaurados');
        refreshNodes();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Error al restaurar');
      }
    },
    [refreshNodes]
  );

  const handleEmptyTrash = async () => {
    const confirmed = window.confirm(
      '¿Vaciar toda la papelera? Todos los archivos y carpetas se eliminarán permanentemente.'
    );
    if (!confirmed) return;
    try {
      await api.emptyTrash(spaceId);
      toast.success('Papelera vaciada');
      refreshNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al vaciar papelera');
    }
  };

  const handleToggleStar = async (nodes: DriveNode[], star: boolean) => {
    if (nodes.length === 0) return;
    try {
      if (nodes.length === 1) {
        if (star) await api.starNode(nodes[0].id);
        else await api.unstarNode(nodes[0].id);
      } else {
        await api.batchNodes({
          action: star ? 'star' : 'unstar',
          node_ids: nodes.map((n) => n.id),
        });
      }
      toast.success(star ? 'Añadido a destacados' : 'Quitado de destacados');
      refreshNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al actualizar destacados');
    }
  };

  const showTransferBlockedToast = useCallback(
    (blockedErrors: TransferPreflightResponse['blocked_errors']) => {
      const vaultNotConfigured = blockedErrors.find(
        (e) => e.code === 'VAULT_NOT_CONFIGURED'
      );
      if (vaultNotConfigured) {
        toast.error(
          vaultNotConfigured.message || 'Primero configura un PIN en tu Caja Fuerte',
          {
            action: {
              label: 'Configurar PIN',
              onClick: () => navigate('/vault'),
            },
          }
        );
        return;
      }
      const vaultLocked = blockedErrors.find((e) => e.code === 'VAULT_LOCKED');
      if (vaultLocked) {
        toast.error(
          vaultLocked.message || 'Desbloquea tu Caja Fuerte para continuar',
          {
            action: {
              label: 'Abrir Caja Fuerte',
              onClick: () => navigate('/vault'),
            },
          }
        );
        return;
      }
      toast.error(
        blockedErrors[0]?.message || 'No se puede completar la transferencia'
      );
    },
    [navigate]
  );

  const invalidateAfterTransfer = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['nodes'] });
    void queryClient.invalidateQueries({ queryKey: ['spaces'] });
    void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
    void queryClient.invalidateQueries({ queryKey: ['storage-analytics'] });
    void queryClient.invalidateQueries({ queryKey: ['node-versions'] });
  }, [queryClient]);

  const executeTransfer = useCallback(
    async (
      payload: TransferExecuteRequest,
      opts?: { fromCutClipboard?: boolean; clearSelection?: boolean }
    ) => {
      setTransferSubmitting(true);
      try {
        const res = await api.transferExecute(payload);
        setConflictState(null);
        if (payload.operation === 'move' || opts?.clearSelection) {
          setSelectedIds(new Set());
        }
        if (
          opts?.fromCutClipboard &&
          res.summary.succeeded > 0 &&
          res.summary.failed < payload.node_ids.length
        ) {
          clearClipboard();
        }
        invalidateAfterTransfer();
        const message = formatTransferSummaryToast(res);
        if (res.summary.succeeded === 0 && res.summary.failed > 0) {
          toast.error(message);
        } else if (res.summary.succeeded === 0) {
          toast.info(message);
        } else {
          toast.success(message);
        }
      } catch (err) {
        const refreshedPreflight = extractConflictPreflight(err);
        if (refreshedPreflight) {
          setConflictState({
            preflight: refreshedPreflight,
            nodeIds: payload.node_ids,
            fromCutClipboard: opts?.fromCutClipboard,
            clearSelection: opts?.clearSelection,
          });
          toast.info('Se detectaron nuevos conflictos. Revisa tus opciones.');
          return;
        }
        if (err instanceof ApiError && err.code === 'VAULT_NOT_CONFIGURED') {
          toast.error(err.message || 'Primero configura un PIN en tu Caja Fuerte', {
            action: {
              label: 'Configurar PIN',
              onClick: () => navigate('/vault'),
            },
          });
        } else if (err instanceof ApiError && err.code === 'VAULT_LOCKED') {
          toast.error(err.message || 'Desbloquea tu Caja Fuerte para continuar', {
            action: {
              label: 'Abrir Caja Fuerte',
              onClick: () => navigate('/vault'),
            },
          });
        } else {
          toast.error(
            err instanceof Error ? err.message : 'No se pudo completar la operación'
          );
        }
      } finally {
        setTransferSubmitting(false);
      }
    },
    [clearClipboard, invalidateAfterTransfer, navigate]
  );

  const runTransferFlow = useCallback(
    async (
      operation: TransferOperation,
      nodeIds: string[],
      targetSpaceId: string,
      targetParentId: string | null,
      opts?: { fromCutClipboard?: boolean; clearSelection?: boolean }
    ) => {
      if (nodeIds.length === 0) return;
      try {
        const preflight = await api.transferPreflight({
          operation,
          node_ids: nodeIds,
          target_space_id: targetSpaceId,
          target_parent_id: targetParentId,
        });

        if (preflight.blocked_errors.length > 0) {
          showTransferBlockedToast(preflight.blocked_errors);
          return;
        }

        if (preflight.conflicts.length > 0) {
          setConflictState({
            preflight,
            nodeIds,
            fromCutClipboard: opts?.fromCutClipboard,
            clearSelection: opts?.clearSelection,
          });
          return;
        }

        if (
          operation === 'move' &&
          preflight.same_folder_no_ops.length > 0 &&
          preflight.same_folder_no_ops.length >= nodeIds.length
        ) {
          toast.info(
            nodeIds.length === 1
              ? 'El elemento ya está en esta carpeta'
              : 'Los elementos ya están en esta carpeta'
          );
          return;
        }

        await executeTransfer(
          {
            operation,
            node_ids: nodeIds,
            target_space_id: targetSpaceId,
            target_parent_id: targetParentId,
            resolutions: {},
          },
          opts
        );
      } catch (err) {
        toast.error(
          err instanceof Error
            ? err.message
            : 'Error al comprobar conflictos de transferencia'
        );
      }
    },
    [executeTransfer, showTransferBlockedToast]
  );

  const handleCopyToClipboard = useCallback(
    (nodes: DriveNode[]) => {
      if (nodes.length === 0 || view === 'trash') return;
      setClipboard('copy', nodes, spaceId ?? null, parentId ?? null);
      toast.success(
        nodes.length === 1
          ? `"${nodes[0].name}" copiado al portapapeles`
          : `${nodes.length} elementos copiados al portapapeles`
      );
    },
    [parentId, setClipboard, spaceId, view]
  );

  const handleCutToClipboard = useCallback(
    (nodes: DriveNode[]) => {
      if (nodes.length === 0 || view === 'trash') return;
      const writable = nodes.every(
        (n) => n.effective_permission === 'manager' || n.effective_permission === 'editor'
      );
      if (!writable) {
        toast.error('No tienes permiso para mover uno o más elementos seleccionados');
        return;
      }
      setClipboard('cut', nodes, spaceId ?? null, parentId ?? null);
      toast.success(
        nodes.length === 1
          ? `"${nodes[0].name}" cortado. Elige un destino para pegar`
          : `${nodes.length} elementos cortados. Elige un destino para pegar`
      );
    },
    [parentId, setClipboard, spaceId, view]
  );

  const handlePasteHere = useCallback(async () => {
    if (!canCreateHere || !spaceId || !clipboardMode || clipboardNodes.length === 0) {
      return;
    }
    const operation: TransferOperation = clipboardMode === 'cut' ? 'move' : 'copy';
    await runTransferFlow(
      operation,
      clipboardNodes.map((n) => n.id),
      spaceId,
      parentId ?? null,
      { fromCutClipboard: clipboardMode === 'cut' }
    );
  }, [canCreateHere, clipboardMode, clipboardNodes, parentId, runTransferFlow, spaceId]);

  const enqueueTraversedFiles = useCallback(
    (traversed: TraversedFile[]) => {
      if (!spaceId || traversed.length === 0) return;
      const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
      const existingNames = new Set(
        items.filter((i) => !i.is_folder).map((i) => i.name.toLowerCase())
      );

      enqueue(
        traversed.map(({ file, relativePath }) => {
          const isDirectSingle = !relativePath;
          const hasConflict =
            isDirectSingle && existingNames.has(file.name.toLowerCase());
          return {
            file,
            spaceId,
            parentId,
            relativePath,
            chunkSize: chunkBytes,
            conflictStrategy: hasConflict ? 'fail' : 'rename',
            initialStatus: hasConflict ? 'conflict' : 'queued',
          };
        })
      );
    },
    [spaceId, parentId, systemStatus, items, enqueue]
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        previewNode ||
        renameNode ||
        shareNode ||
        createFolderOpen ||
        destModal.open ||
        Boolean(conflictState) ||
        Boolean(pdfToolsNode) ||
        convertModal.open ||
        compressNodes.length > 0 ||
        Boolean(extractNode) ||
        Boolean(archivePreviewNode) ||
        Boolean(rulesFolder) ||
        Boolean(templateNode) ||
        Boolean(document.querySelector('[role="dialog"]'))
      ) {
        return;
      }

      if (e.key === 'Escape') {
        if (contextMenu) {
          setContextMenu(null);
        } else {
          setSelectedIds(new Set());
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelectedIds(new Set(items.map((n) => n.id)));
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'c' &&
        view !== 'trash' &&
        selectedNodes.length > 0 &&
        !window.getSelection()?.toString()
      ) {
        e.preventDefault();
        handleCopyToClipboard(selectedNodes);
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'x' &&
        view !== 'trash' &&
        selectedNodes.length > 0 &&
        !window.getSelection()?.toString()
      ) {
        e.preventDefault();
        handleCutToClipboard(selectedNodes);
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'v' &&
        view !== 'trash' &&
        canCreateHere &&
        clipboardNodes.length > 0
      ) {
        e.preventDefault();
        void handlePasteHere();
      } else if (e.key === 'Delete' && selectedNodes.length > 0) {
        e.preventDefault();
        if (view === 'trash') {
          void handlePermanentDelete(selectedNodes);
        } else {
          void handleTrashNodes(selectedNodes);
        }
      } else if (e.key === 'F2' && selectedNodes.length === 1 && view !== 'trash') {
        e.preventDefault();
        setRenameNode(selectedNodes[0]);
      } else if (e.key === 'Enter' && selectedNodes.length === 1) {
        e.preventDefault();
        handleOpenNode(selectedNodes[0]);
      } else if (
        (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowLeft') &&
        items.length > 0
      ) {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
        const current = lastSelectedIdx ?? -1;
        const nextIdx = Math.max(0, Math.min(items.length - 1, current + delta));
        setSelectedIds(new Set([items[nextIdx].id]));
        setLastSelectedIdx(nextIdx);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    items,
    selectedNodes,
    lastSelectedIdx,
    view,
    previewNode,
    renameNode,
    shareNode,
    createFolderOpen,
    destModal.open,
    conflictState,
    pdfToolsNode,
    convertModal.open,
    compressNodes.length,
    extractNode,
    archivePreviewNode,
    rulesFolder,
    templateNode,
    contextMenu,
    canCreateHere,
    clipboardNodes.length,
    handleCopyToClipboard,
    handleCutToClipboard,
    handlePasteHere,
    handleTrashNodes,
    handlePermanentDelete,
    handleOpenNode,
  ]);

  // Close context menu and overflow menus on global click
  useEffect(() => {
    if (!contextMenu && !moreActionsOpen) return;
    const close = () => {
      setContextMenu(null);
      setTagMenuOpen(false);
      setMoreActionsOpen(false);
    };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [contextMenu, moreActionsOpen]);

  const handleToggleTagOnNode = async (node: DriveNode, tagId: string, hasTag: boolean) => {
    try {
      if (hasTag) {
        await api.removeNodeTag(node.id, tagId);
      } else {
        await api.addNodeTag(node.id, tagId);
      }
      refreshNodes();
      toast.success(hasTag ? 'Etiqueta quitada' : 'Etiqueta asignada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al actualizar etiqueta');
    }
  };

  const handleCreateAndAssignTag = async (node: DriveNode) => {
    const clean = newTagName.trim();
    if (!clean) return;
    try {
      const color = TAG_PALETTE[allTags.length % TAG_PALETTE.length];
      const created = await api.createTag({ name: clean, color });
      await api.addNodeTag(node.id, created.id);
      setNewTagName('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tags'] }),
        queryClient.invalidateQueries({ queryKey: ['nodes'] }),
      ]);
      toast.success(`Etiqueta "${created.name}" creada y asignada`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al crear etiqueta');
    }
  };

  const handleMoveToVault = async (node: DriveNode) => {
    try {
      await api.toggleNodeVault(node.id, { is_vault: true });
      setSelectedIds(new Set());
      toast.success(`"${node.name}" movido a la Caja Fuerte`);
      refreshNodes();
      void queryClient.invalidateQueries({ queryKey: ['vault-status'] });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      const msg = err instanceof Error ? err.message : '';
      const isNotConfigured =
        code === 'VAULT_NOT_CONFIGURED' || /pin|vault|caja fuerte/i.test(msg);
      if (isNotConfigured) {
        toast.error('Primero configura un PIN en tu Caja Fuerte', {
          action: {
            label: 'Configurar PIN',
            onClick: () => navigate('/vault'),
          },
        });
      } else {
        toast.error(msg || 'No se pudo mover a la Caja Fuerte');
      }
    }
  };

  const triggerOpenNode = useCallback(
    (node: DriveNode) => {
      if (!shouldFireOpen(openGuardRef.current, node.id, Date.now())) {
        return;
      }
      handleOpenNode(node);
    },
    [handleOpenNode]
  );

  const toggleItemSelection = useCallback((nodeId: string, idx: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
    setLastSelectedIdx(idx);
  }, []);

  const handleItemPointerDown = useCallback(
    (e: React.PointerEvent, node: DriveNode, idx: number) => {
      // A brand-new press is never the trailing click of an earlier long-press.
      suppressNextClickRef.current = false;
      lastPointerTypeRef.current = e.pointerType || 'mouse';
      // Only track primary mouse button or touch/pen
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // Ignore presses starting on nested action buttons / checkbox
      if ((e.target as HTMLElement).closest('button, [data-item-checkbox]')) return;
      longPressRef.current.start(node.id, e.clientX, e.clientY, () => {
        const now = Date.now();
        lastLongPressAtRef.current = now;
        suppressNextClickRef.current = true;
        tapTrackerRef.current.lastId = null;
        tapTrackerRef.current.lastTime = 0;
        longPressContextSuppressUntilRef.current = now + 800;
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          navigator.vibrate(15);
        }
        toggleItemSelection(node.id, idx);
      });
    },
    [toggleItemSelection]
  );

  const handleItemPointerMove = useCallback((e: React.PointerEvent) => {
    longPressRef.current.move(e.clientX, e.clientY);
  }, []);

  const handleItemPointerEnd = useCallback(() => {
    longPressRef.current.cancel();
  }, []);

  const handleItemContextMenu = useCallback(
    (e: React.MouseEvent, node: DriveNode, idx: number) => {
      e.preventDefault();
      e.stopPropagation();
      // Suppress browser-synthesized contextmenu from touch long-press
      if (
        lastPointerTypeRef.current === 'touch' ||
        Date.now() < longPressContextSuppressUntilRef.current
      ) {
        return;
      }
      setSelectedIds(new Set([node.id]));
      setLastSelectedIdx(idx);
      setContextMenu({ x: e.clientX, y: e.clientY, node });
    },
    []
  );

  const handlePostLongPressClickCapture = useCallback((e: React.MouseEvent) => {
    if (shouldSuppressPostLongPressClick(lastLongPressAtRef.current, Date.now())) {
      e.preventDefault();
      e.stopPropagation();
      suppressNextClickRef.current = false;
      tapTrackerRef.current.lastId = null;
      tapTrackerRef.current.lastTime = 0;
    }
  }, []);

  // Item click/tap logic:
  // - Long-press suppresses trailing click (plus 350ms post-long-press shield).
  // - Double-tap within 350ms opens immediately (deduped with onDoubleClick).
  // - Ctrl/Cmd/Shift performs standard multi/range selection.
  // - When selection mode is active (selectedIds.size > 0), single click toggles.
  // - When nothing is selected, single click does NOT hijack into select-first mode.
  const handleItemClick = (e: React.MouseEvent, node: DriveNode, idx: number) => {
    e.stopPropagation();
    setContextMenu(null);

    if (
      suppressNextClickRef.current ||
      shouldSuppressPostLongPressClick(lastLongPressAtRef.current, Date.now())
    ) {
      suppressNextClickRef.current = false;
      tapTrackerRef.current.lastId = null;
      tapTrackerRef.current.lastTime = 0;
      return;
    }

    if (e.shiftKey && lastSelectedIdx !== null) {
      tapTrackerRef.current.lastId = null;
      tapTrackerRef.current.lastTime = 0;
      const start = Math.min(lastSelectedIdx, idx);
      const end = Math.max(lastSelectedIdx, idx);
      const next = new Set(e.ctrlKey || e.metaKey ? selectedIds : []);
      for (let i = start; i <= end; i++) {
        next.add(items[i].id);
      }
      setSelectedIds(next);
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      tapTrackerRef.current.lastId = null;
      tapTrackerRef.current.lastTime = 0;
      toggleItemSelection(node.id, idx);
      return;
    }

    if (registerTap(tapTrackerRef.current, node.id, Date.now())) {
      triggerOpenNode(node);
      return;
    }

    if (selectedIds.size > 0) {
      toggleItemSelection(node.id, idx);
    }
  };

  // Drag & Drop (Internal move & Desktop file/folder drop)
  const handleWorkspaceDragOver = (e: React.DragEvent) => {
    if (!canCreateHere) return;
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDragOverDesktop(true);
    }
  };

  const handleWorkspaceDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setDragOverDesktop(false);
    }
  };

  const handleWorkspaceDrop = async (e: React.DragEvent) => {
    setDragOverDesktop(false);
    if (!canCreateHere) return;
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      const traversed = await extractFilesFromDataTransfer(e.dataTransfer);
      enqueueTraversedFiles(traversed);
    }
  };

  const handleItemDragStart = (e: React.DragEvent, node: DriveNode) => {
    const ids = selectedIds.has(node.id) ? Array.from(selectedIds) : [node.id];
    e.dataTransfer.setData('application/x-nexdrive-nodes', JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleFolderOrBreadcrumbDrop = async (
    e: React.DragEvent,
    targetFolderId: string | null
  ) => {
    setDropTargetId(null);
    const raw = e.dataTransfer.getData('application/x-nexdrive-nodes');
    if (!raw || !spaceId) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      const nodeIds = JSON.parse(raw) as string[];
      const filtered = nodeIds.filter((id) => id !== targetFolderId);
      if (filtered.length > 0) {
        await runTransferFlow('move', filtered, spaceId, targetFolderId);
      }
    } catch {
      // ignore invalid drag payload
    }
  };

  // Marquee drag box
  const handleWorkspaceMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-node-item]')) return;
    if (!workspaceRef.current) return;
    const rect = workspaceRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left + workspaceRef.current.scrollLeft;
    const y = e.clientY - rect.top + workspaceRef.current.scrollTop;
    setMarquee({ startX: x, startY: y, currentX: x, currentY: y });
    if (!e.ctrlKey && !e.metaKey) {
      setSelectedIds(new Set());
    }
  };

  useEffect(() => {
    if (!marquee) return;

    const onMouseMove = (ev: MouseEvent) => {
      if (!workspaceRef.current) return;
      const rect = workspaceRef.current.getBoundingClientRect();
      const x = ev.clientX - rect.left + workspaceRef.current.scrollLeft;
      const y = ev.clientY - rect.top + workspaceRef.current.scrollTop;
      const nextRect: MarqueeRect = { ...marquee, currentX: x, currentY: y };
      setMarquee(nextRect);

      const left = Math.min(nextRect.startX, nextRect.currentX);
      const top = Math.min(nextRect.startY, nextRect.currentY);
      const right = Math.max(nextRect.startX, nextRect.currentX);
      const bottom = Math.max(nextRect.startY, nextRect.currentY);

      if (right - left < 6 && bottom - top < 6) return;

      const hitIds = new Set<string>();
      itemRefs.current.forEach((el, id) => {
        const er = el.getBoundingClientRect();
        const elLeft = er.left - rect.left + workspaceRef.current!.scrollLeft;
        const elTop = er.top - rect.top + workspaceRef.current!.scrollTop;
        const elRight = elLeft + er.width;
        const elBottom = elTop + er.height;
        if (elLeft < right && elRight > left && elTop < bottom && elBottom > top) {
          hitIds.add(id);
        }
      });
      setSelectedIds(hitIds);
    };

    const onMouseUp = () => {
      setMarquee(null);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [marquee]);

  const pluginCtxForActions: PluginContext = {
    saveNodeContent: async (node, blob, options) => {
      const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
      const session = await api.createUploadSession({
        space_id: node.space_id,
        parent_id: node.parent_id,
        relative_path: '',
        filename: options?.filename ?? node.name,
        mime_type: options?.mimeType ?? node.mime_type,
        total_size: blob.size,
        chunk_size: chunkBytes,
        conflict_strategy: options?.conflictStrategy ?? 'replace',
      });
      for (let i = 0; i < session.total_chunks; i++) {
        const s = i * session.chunk_size;
        const end = Math.min(blob.size, s + session.chunk_size);
        await api.uploadChunk(session.id, i, blob.slice(s, end));
      }
      const updated = await api.completeUploadSession(session.id);
      refreshNodes();
      void queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] });
      void queryClient.invalidateQueries({ queryKey: ['spaces'] });
      void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      return updated;
    },
    enqueueJob: async (type, inputNodeId, payload) => {
      await api.createJob({ type, input_node_id: inputNodeId, payload_json: payload });
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    },
    toast: (msg, variant = 'info') => {
      if (variant === 'success') toast.success(msg);
      else if (variant === 'error') toast.error(msg);
      else toast.info(msg);
    },
    closeModal: () => setPreviewNode(null),
    downloadFile: (node) => void handleDownloadNodes([node]),
    openEditor: (node, opts) => {
      setPreviewMode('edit');
      setPreviewEditorTab(opts?.tab);
      setPreviewAutoExtractBg(Boolean(opts?.autoExtract));
      setPreviewNode(node);
    },
  };

  const canConvertSelection =
    selectedNodes.length >= 1 &&
    selectedNodes.every((n) => canConvertNode(n, formatsQuery.data)) &&
    getCommonTargetFormats(selectedNodes, formatsQuery.data).length > 0;

  const canMergeSelectionImages =
    selectedNodes.length >= 1 &&
    areAllImageNodes(selectedNodes, formatsQuery.data);

  const canWriteSelection = selectedNodes.every(
    (n) => n.effective_permission === 'manager' || n.effective_permission === 'editor'
  );
  const canDeleteSelection = selectedNodes.every(
    (n) => n.effective_permission === 'manager' || n.effective_permission === 'editor'
  );

  const marqueeStyle = marquee
    ? {
        left: Math.min(marquee.startX, marquee.currentX),
        top: Math.min(marquee.startY, marquee.currentY),
        width: Math.abs(marquee.currentX - marquee.startX),
        height: Math.abs(marquee.currentY - marquee.startY),
      }
    : null;

  return (
    <div
      className="flex flex-1 min-h-0 overflow-hidden"
      onClickCapture={handlePostLongPressClickCapture}
    >
      <div className="flex-1 flex flex-col min-w-0">
        {/* Sub-header: Breadcrumbs + View/Details Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3 px-3 sm:px-5 py-2.5 sm:py-3 border-b bg-card/40">
          <div className="flex items-center gap-1 text-sm font-medium min-w-0 max-w-full overflow-x-auto">
            <button
              type="button"
              onClick={() => onNavigateFolder?.(null)}
              onDragOver={(e) => {
                if (view === 'files' && e.dataTransfer.types.includes('application/x-nexdrive-nodes')) {
                  e.preventDefault();
                  setDropTargetId('__root__');
                }
              }}
              onDragLeave={() => setDropTargetId(null)}
              onDrop={(e) => handleFolderOrBreadcrumbDrop(e, null)}
              className={`px-2 py-1 rounded-lg transition-colors shrink-0 ${
                dropTargetId === '__root__'
                  ? 'bg-primary/20 text-primary ring-2 ring-primary'
                  : 'hover:bg-accent'
              }`}
            >
              {title}
            </button>
            {view === 'files' &&
              breadcrumbs.map((crumb) => (
                <React.Fragment key={crumb.id}>
                  <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                  <button
                    type="button"
                    onClick={() => onNavigateFolder?.(crumb.id)}
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes('application/x-nexdrive-nodes')) {
                        e.preventDefault();
                        setDropTargetId(crumb.id);
                      }
                    }}
                    onDragLeave={() => setDropTargetId(null)}
                    onDrop={(e) => handleFolderOrBreadcrumbDrop(e, crumb.id)}
                    className={`px-2 py-1 rounded-lg transition-colors truncate max-w-[180px] ${
                      dropTargetId === crumb.id
                        ? 'bg-primary/20 text-primary ring-2 ring-primary'
                        : 'hover:bg-accent'
                    }`}
                  >
                    {crumb.name}
                  </button>
                </React.Fragment>
              ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0">
            {view === 'trash' && items.length > 0 && (
              <button
                type="button"
                onClick={handleEmptyTrash}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-destructive text-destructive-foreground text-xs font-medium hover:opacity-90"
              >
                <Trash2 className="w-3.5 h-3.5" /> Vaciar papelera
              </button>
            )}

            {canCreateHere && (
              <div className="hidden sm:flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setCreateFolderOpen(true)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
                >
                  <FolderPlus className="w-3.5 h-3.5" /> Carpeta
                </button>
                {onTriggerFileUpload && (
                  <button
                    type="button"
                    onClick={onTriggerFileUpload}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:opacity-95"
                  >
                    <Upload className="w-3.5 h-3.5" /> Subir
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={refreshNodes}
              className="p-1.5 rounded-lg border hover:bg-accent text-muted-foreground hover:text-foreground"
              title="Actualizar"
            >
              <RefreshCw className={`w-4 h-4 ${nodesQuery.isFetching ? 'animate-spin' : ''}`} />
            </button>

            <div className="inline-flex rounded-lg border p-0.5 bg-muted/40">
              <button
                type="button"
                onClick={() => setLayout('grid')}
                className={`p-1.5 rounded-md ${
                  layout === 'grid' ? 'bg-background shadow-xs text-foreground' : 'text-muted-foreground'
                }`}
                title="Vista cuadrícula"
              >
                <LayoutGrid className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setLayout('list')}
                className={`p-1.5 rounded-md ${
                  layout === 'list' ? 'bg-background shadow-xs text-foreground' : 'text-muted-foreground'
                }`}
                title="Vista lista"
              >
                <List className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setLayout('gallery')}
                className={`p-1.5 rounded-md ${
                  layout === 'gallery' ? 'bg-background shadow-xs text-foreground' : 'text-muted-foreground'
                }`}
                title="Vista galería / álbum"
              >
                <Images className="w-4 h-4" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setDetailsOpen((o) => !o)}
              className={`p-1.5 rounded-lg border transition-colors ${
                detailsOpen
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'hover:bg-accent text-muted-foreground hover:text-foreground'
              }`}
              title="Panel de detalles (i)"
            >
              <Info className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Visual Filter Bar (no cryptic operators) */}
        <ExplorerFilterBar
          filters={filters}
          onChange={setFilters}
          rawItems={rawItems}
          filteredCount={items.length}
          tags={allTags}
          activeTagId={activeTagId}
          onClearActiveTag={onClearTagFilter}
          sort={sort}
          order={order}
          onSortChange={(nextSort, nextOrder) => {
            setSort(nextSort);
            setOrder(nextOrder);
          }}
          view={view}
        />

        {/* Dynamic Contextual Selection Toolbar (single-row with Más dropdown on desktop) */}
        {selectedNodes.length > 0 && (
          <div className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] inset-x-2 z-30 md:static md:inset-x-auto md:bottom-auto md:z-20 flex items-center justify-between gap-2 px-3 py-2 md:px-5 md:py-2 rounded-2xl md:rounded-none border md:border-0 md:border-b bg-background/95 md:bg-primary/10 backdrop-blur-md md:backdrop-blur-none shadow-2xl md:shadow-none text-xs">
            <div className="flex items-center gap-2 font-medium shrink-0">
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="p-1 rounded hover:bg-primary/15 shrink-0"
                title="Limpiar selección (Esc)"
              >
                <X className="w-4 h-4" />
              </button>
              <span className="whitespace-nowrap">
                {selectedNodes.length} seleccionado{selectedNodes.length > 1 ? 's' : ''}
              </span>
            </div>

            <div className="flex flex-nowrap items-center gap-1.5 overflow-x-auto md:overflow-visible [&_button]:shrink-0 [&_button]:whitespace-nowrap">
              {view === 'trash' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleRestoreNodes(selectedNodes)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-accent font-medium"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> Restaurar
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePermanentDelete(selectedNodes)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-destructive text-destructive-foreground font-medium hover:opacity-90"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Eliminar definitivamente
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void handleDownloadNodes(selectedNodes)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-accent font-medium"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {selectedNodes.length > 1 || selectedNodes[0].is_folder
                      ? 'Descargar ZIP'
                      : 'Descargar'}
                  </button>

                  {selectedNodes.length === 1 && canWriteSelection && (
                    <button
                      type="button"
                      onClick={() => setShareNode(selectedNodes[0])}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-accent font-medium"
                    >
                      <Share2 className="w-3.5 h-3.5" /> Compartir
                    </button>
                  )}

                  {canMergeSelectionImages && selectedNodes.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setBatchRemoveBgNodes(selectedNodes)}
                      className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-accent font-medium"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-primary" />
                      Quitar fondo
                    </button>
                  )}

                  {canConvertSelection && (
                    <button
                      type="button"
                      onClick={() =>
                        setConvertModal({
                          open: true,
                          nodes: selectedNodes,
                          mergeImages: false,
                        })
                      }
                      className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-accent font-medium"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5 text-primary" />
                      Convertir
                    </button>
                  )}

                  {canWriteSelection && (
                    <button
                      type="button"
                      onClick={() =>
                        setDestModal({
                          open: true,
                          mode: 'move',
                          nodeIds: selectedNodes.map((n) => n.id),
                        })
                      }
                      className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-accent font-medium"
                    >
                      <FolderInput className="w-3.5 h-3.5" /> Mover
                    </button>
                  )}

                  {canDeleteSelection && (
                    <button
                      type="button"
                      onClick={() => void handleTrashNodes(selectedNodes)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-destructive hover:text-destructive-foreground font-medium transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Eliminar
                    </button>
                  )}

                  {/* Overflow Más (⋯) menu so toolbar stays strictly single-row */}
                  <div className="relative">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMoreActionsOpen((v) => !v);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-background border hover:bg-accent font-medium"
                      aria-label="Más acciones"
                      title="Más acciones"
                    >
                      <MoreHorizontal className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Más</span>
                    </button>
                    {moreActionsOpen && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="absolute right-0 top-full mt-1.5 z-40 w-56 rounded-xl border bg-popover text-popover-foreground shadow-2xl py-1.5 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setMoreActionsOpen(false);
                            handleCopyToClipboard(selectedNodes);
                          }}
                          className="w-full flex items-center justify-between gap-2 px-3 py-2 hover:bg-accent text-left"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Copy className="w-3.5 h-3.5" />
                            Copiar
                          </span>
                          <span className="text-[10px] text-muted-foreground">Ctrl+C</span>
                        </button>
                        {canWriteSelection && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreActionsOpen(false);
                              handleCutToClipboard(selectedNodes);
                            }}
                            className="w-full flex items-center justify-between gap-2 px-3 py-2 hover:bg-accent text-left"
                          >
                            <span className="inline-flex items-center gap-2">
                              <Scissors className="w-3.5 h-3.5" />
                              Cortar
                            </span>
                            <span className="text-[10px] text-muted-foreground">Ctrl+X</span>
                          </button>
                        )}
                        <div className="border-t my-1" />
                        {canMergeSelectionImages && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreActionsOpen(false);
                              setBatchRemoveBgNodes(selectedNodes);
                            }}
                            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-accent text-left"
                          >
                            <Sparkles className="w-3.5 h-3.5 text-primary" />
                            Quitar fondo (lote)...
                          </button>
                        )}
                        {canMergeSelectionImages && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreActionsOpen(false);
                              setConvertModal({
                                open: true,
                                nodes: selectedNodes,
                                mergeImages: true,
                              });
                            }}
                            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-accent text-left"
                          >
                            <ImagePlus className="w-3.5 h-3.5 text-indigo-500" />
                            Combinar imágenes en PDF
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setMoreActionsOpen(false);
                            setCompressNodes(selectedNodes);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 hover:bg-accent text-left"
                        >
                          <Archive className="w-3.5 h-3.5" />
                          Comprimir en ZIP / TAR.GZ
                        </button>
                        {canWriteSelection && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreActionsOpen(false);
                              setDestModal({
                                open: true,
                                mode: 'move',
                                nodeIds: selectedNodes.map((n) => n.id),
                              });
                            }}
                            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-accent text-left lg:hidden"
                          >
                            <FolderInput className="w-3.5 h-3.5" />
                            Mover a...
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setMoreActionsOpen(false);
                            setDestModal({
                              open: true,
                              mode: 'copy',
                              nodeIds: selectedNodes.map((n) => n.id),
                            });
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 hover:bg-accent text-left"
                        >
                          <Copy className="w-3.5 h-3.5" />
                          Copiar a...
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMoreActionsOpen(false);
                            void handleToggleStar(
                              selectedNodes,
                              selectedNodes.some((n) => !n.is_starred)
                            );
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 hover:bg-accent text-left"
                        >
                          <Star className="w-3.5 h-3.5" />
                          {selectedNodes.some((n) => !n.is_starred)
                            ? 'Destacar'
                            : 'Quitar de destacados'}
                        </button>
                        {selectedNodes.length === 1 && canWriteSelection && (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreActionsOpen(false);
                              setRenameNode(selectedNodes[0]);
                            }}
                            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-accent text-left"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            Renombrar
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Workspace Canvas */}
        <div
          ref={workspaceRef}
          onDragOver={handleWorkspaceDragOver}
          onDragLeave={handleWorkspaceDragLeave}
          onDrop={handleWorkspaceDrop}
          onMouseDown={handleWorkspaceMouseDown}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest('[data-node-item]')) return;
            e.preventDefault();
            setContextMenu({ x: e.clientX, y: e.clientY, node: null });
          }}
          className={`relative flex-1 overflow-y-auto p-3 sm:p-5 select-none ${
            selectedNodes.length > 0 ? 'pb-36 md:pb-5' : ''
          }`}
        >
          {/* Desktop Drop Overlay */}
          {dragOverDesktop && (
            <div className="absolute inset-3 z-30 rounded-2xl border-2 border-dashed border-primary bg-primary/10 backdrop-blur-xs flex flex-col items-center justify-center gap-2 pointer-events-none">
              <UploadCloud className="w-12 h-12 text-primary animate-bounce" />
              <p className="text-sm font-semibold text-primary">
                Suelta archivos o carpetas aquí para subirlos
              </p>
            </div>
          )}

          {/* Marquee Box */}
          {marqueeStyle && marqueeStyle.width > 4 && marqueeStyle.height > 4 && (
            <div
              style={marqueeStyle}
              className="absolute z-20 border border-primary bg-primary/15 rounded pointer-events-none"
            />
          )}

          {nodesQuery.isLoading ? (
            <div className="h-64 flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin" /> Cargando archivos...
            </div>
          ) : items.length === 0 ? (
            rawItems.length > 0 && filtersActive ? (
              <div className="h-72 flex flex-col items-center justify-center text-center gap-3 text-muted-foreground">
                <div className="w-14 h-14 rounded-2xl bg-muted/60 flex items-center justify-center">
                  <Filter className="w-7 h-7 opacity-60" />
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">
                    Ningún elemento coincide con los filtros activos
                  </p>
                  <p className="text-xs">
                    Prueba a quitar alguno de los filtros o limpia la selección para ver los {rawItems.length} elemento(s).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setFilters(EMPTY_EXPLORER_FILTERS);
                    if (activeTagId && onClearTagFilter) onClearTagFilter();
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 transition-opacity"
                >
                  <X className="w-3.5 h-3.5" />
                  Limpiar filtros
                </button>
              </div>
            ) : (
            <div className="h-72 flex flex-col items-center justify-center text-center gap-3 text-muted-foreground">
              <div className="w-14 h-14 rounded-2xl bg-muted/60 flex items-center justify-center">
                <UploadCloud className="w-7 h-7 opacity-60" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {view === 'trash'
                    ? 'La papelera está vacía'
                    : view === 'starred'
                    ? 'Aún no tienes elementos destacados'
                    : view === 'shared_with_me'
                    ? 'Nadie ha compartido archivos contigo todavía'
                    : 'Esta carpeta está vacía'}
                </p>
                {canCreateHere && (
                  <p className="text-xs">
                    Arrastra archivos o carpetas aquí, o usa el botón "+ Nuevo".
                  </p>
                )}
              </div>
            </div>
            )
          ) : layout === 'grid' ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 gap-3.5">
              {items.map((node, idx) => {
                const isSelected = selectedIds.has(node.id);
                const isDropTarget = node.is_folder && dropTargetId === node.id;
                const isCut = isCutNode(node.id);
                return (
                  <div
                    key={node.id}
                    data-node-item
                    ref={(el) => {
                      if (el) itemRefs.current.set(node.id, el);
                      else itemRefs.current.delete(node.id);
                    }}
                    draggable={view !== 'trash' && !isNativeApp()}
                    onDragStart={(e) => handleItemDragStart(e, node)}
                    onDragOver={(e) => {
                      if (
                        node.is_folder &&
                        view === 'files' &&
                        e.dataTransfer.types.includes('application/x-nexdrive-nodes')
                      ) {
                        e.preventDefault();
                        setDropTargetId(node.id);
                      }
                    }}
                    onDragLeave={() => {
                      if (dropTargetId === node.id) setDropTargetId(null);
                    }}
                    onDrop={(e) => {
                      if (node.is_folder && view === 'files') {
                        void handleFolderOrBreadcrumbDrop(e, node.id);
                      }
                    }}
                    onPointerDown={(e) => handleItemPointerDown(e, node, idx)}
                    onPointerMove={handleItemPointerMove}
                    onPointerUp={handleItemPointerEnd}
                    onPointerCancel={handleItemPointerEnd}
                    onPointerLeave={handleItemPointerEnd}
                    onClick={(e) => handleItemClick(e, node, idx)}
                    onDoubleClick={() => triggerOpenNode(node)}
                    onContextMenu={(e) => handleItemContextMenu(e, node, idx)}
                    style={{ WebkitTouchCallout: 'none' }}
                    className={`group relative rounded-2xl border bg-card transition-all cursor-pointer overflow-hidden select-none ${
                      isCut ? 'opacity-50' : ''
                    } ${
                      isDropTarget
                        ? 'ring-2 ring-primary bg-primary/10 scale-[1.02]'
                        : isSelected
                        ? 'ring-2 ring-primary border-primary bg-primary/5 shadow-sm'
                        : 'hover:border-primary/40 hover:shadow-md'
                    }`}
                  >
                    <div className="h-32 w-full relative overflow-hidden border-b bg-muted/20">
                      <NodeThumbnail
                        node={node}
                        thumbnailUrl={api.getNodeThumbnailUrl(node.id, node.current_version_id ?? node.updated_at)}
                      />

                      {/* Selection indicator */}
                      <div
                        data-item-checkbox
                        className={`absolute top-2 left-2 w-5 h-5 rounded-md border flex items-center justify-center transition-opacity ${
                          isSelected
                            ? 'bg-primary border-primary text-primary-foreground opacity-100'
                            : selectedIds.size > 0
                            ? 'bg-background/85 opacity-70 sm:opacity-60 sm:group-hover:opacity-100'
                            : 'bg-background/80 opacity-0 sm:group-hover:opacity-100'
                        }`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleItemSelection(node.id, idx);
                        }}
                      >
                        {isSelected && <Check className="w-3.5 h-3.5" />}
                      </div>

                      {node.is_starred && (
                        <Star className="absolute top-2 right-2 w-4 h-4 text-amber-400 fill-amber-400 drop-shadow" />
                      )}
                    </div>

                    <div className="p-3 flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="text-xs font-medium truncate" title={node.name}>
                          {node.name}
                        </p>
                        <p className="text-[11px] text-muted-foreground truncate">
                          {node.is_folder ? 'Carpeta' : formatBytes(node.size_bytes)} ·{' '}
                          {formatRelativeDate(node.updated_at)}
                        </p>
                        {showParentPath && node.parent_path && (
                          <p
                            className="inline-block max-w-full truncate px-1.5 py-0.5 rounded bg-muted text-[10px] text-muted-foreground"
                            title={formatParentPath(node.parent_path)}
                          >
                            {formatParentPath(node.parent_path)}
                          </p>
                        )}
                        {(node.tags ?? []).length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {(node.tags ?? []).slice(0, 3).map((tag) => (
                              <span
                                key={tag.id}
                                className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-semibold text-white"
                                style={{ backgroundColor: tag.color || '#2563eb' }}
                              >
                                {tag.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setSelectedIds(new Set([node.id]));
                          setLastSelectedIdx(idx);
                          setContextMenu({ x: r.left, y: r.bottom + 4, node });
                        }}
                        className="p-1 rounded-lg opacity-100 sm:opacity-0 sm:group-hover:opacity-100 hover:bg-accent text-muted-foreground shrink-0"
                        aria-label={`Opciones de ${node.name}`}
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : layout === 'gallery' ? (
            /* Gallery / Album View optimized for photos */
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-2.5">
              {items.map((node, idx) => {
                const isSelected = selectedIds.has(node.id);
                const isCut = isCutNode(node.id);
                return (
                  <div
                    key={node.id}
                    data-node-item
                    ref={(el) => {
                      if (el) itemRefs.current.set(node.id, el);
                      else itemRefs.current.delete(node.id);
                    }}
                    onClick={(e) => handleItemClick(e, node, idx)}
                    onDoubleClick={() => triggerOpenNode(node)}
                    onContextMenu={(e) => handleItemContextMenu(e, node, idx)}
                    className={`group relative aspect-square rounded-2xl overflow-hidden border bg-muted/30 cursor-pointer transition-all ${
                      isCut ? 'opacity-50' : ''
                    } ${
                      isSelected ? 'ring-2 ring-primary border-primary scale-[0.98]' : 'hover:shadow-lg'
                    }`}
                  >
                    <NodeThumbnail
                      node={node}
                      thumbnailUrl={api.getNodeThumbnailUrl(node.id, node.current_version_id ?? node.updated_at)}
                      className="w-full h-full object-cover"
                    />
                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent p-2.5 text-white">
                      <p className="text-xs font-medium truncate">{node.name}</p>
                      <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                        {showParentPath && node.parent_path && (
                          <span className="text-[10px] text-white/80 truncate max-w-full">
                            {formatParentPath(node.parent_path)}
                          </span>
                        )}
                        {(node.tags ?? []).slice(0, 2).map((tag) => (
                          <span
                            key={tag.id}
                            className="px-1.5 py-0.5 rounded-full text-[9px] font-semibold text-white"
                            style={{ backgroundColor: tag.color || '#2563eb' }}
                          >
                            {tag.name}
                          </span>
                        ))}
                      </div>
                    </div>
                    {node.is_starred && (
                      <Star className="absolute top-2 right-2 w-4 h-4 text-amber-400 fill-amber-400 drop-shadow" />
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        const r = e.currentTarget.getBoundingClientRect();
                        setSelectedIds(new Set([node.id]));
                        setLastSelectedIdx(idx);
                        setContextMenu({ x: r.left, y: r.bottom + 4, node });
                      }}
                      className="absolute top-2 left-2 p-1 rounded-lg bg-black/50 text-white opacity-0 group-hover:opacity-100 transition-opacity"
                      aria-label={`Opciones de ${node.name}`}
                    >
                      <MoreVertical className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            /* List View */
            <div className="rounded-2xl border bg-card overflow-hidden">
              <div className="grid grid-cols-12 gap-3 px-4 py-2.5 border-b bg-muted/40 text-xs font-medium text-muted-foreground">
                <button
                  type="button"
                  onClick={() => toggleSort('name')}
                  className="col-span-6 sm:col-span-6 flex items-center gap-1 text-left hover:text-foreground"
                >
                  Nombre
                  {sort === 'name' &&
                    (order === 'asc' ? (
                      <ArrowUp className="w-3.5 h-3.5" />
                    ) : (
                      <ArrowDown className="w-3.5 h-3.5" />
                    ))}
                </button>
                <button
                  type="button"
                  onClick={() => toggleSort('updated_at')}
                  className="col-span-3 hidden sm:flex items-center gap-1 text-left hover:text-foreground"
                >
                  Modificado
                  {sort === 'updated_at' &&
                    (order === 'asc' ? (
                      <ArrowUp className="w-3.5 h-3.5" />
                    ) : (
                      <ArrowDown className="w-3.5 h-3.5" />
                    ))}
                </button>
                <button
                  type="button"
                  onClick={() => toggleSort('size')}
                  className="col-span-4 sm:col-span-2 flex items-center gap-1 text-left hover:text-foreground"
                >
                  Tamaño
                  {sort === 'size' &&
                    (order === 'asc' ? (
                      <ArrowUp className="w-3.5 h-3.5" />
                    ) : (
                      <ArrowDown className="w-3.5 h-3.5" />
                    ))}
                </button>
                <div className="col-span-2 sm:col-span-1 text-right">Acciones</div>
              </div>

              <div className="divide-y">
                {items.map((node, idx) => {
                  const isSelected = selectedIds.has(node.id);
                  const isDropTarget = node.is_folder && dropTargetId === node.id;
                  const isCut = isCutNode(node.id);
                  return (
                    <div
                      key={node.id}
                      data-node-item
                      ref={(el) => {
                        if (el) itemRefs.current.set(node.id, el);
                        else itemRefs.current.delete(node.id);
                      }}
                      draggable={view !== 'trash' && !isNativeApp()}
                      onDragStart={(e) => handleItemDragStart(e, node)}
                      onDragOver={(e) => {
                        if (
                          node.is_folder &&
                          view === 'files' &&
                          e.dataTransfer.types.includes('application/x-nexdrive-nodes')
                        ) {
                          e.preventDefault();
                          setDropTargetId(node.id);
                        }
                      }}
                      onDragLeave={() => {
                        if (dropTargetId === node.id) setDropTargetId(null);
                      }}
                      onDrop={(e) => {
                        if (node.is_folder && view === 'files') {
                          void handleFolderOrBreadcrumbDrop(e, node.id);
                        }
                      }}
                      onPointerDown={(e) => handleItemPointerDown(e, node, idx)}
                      onPointerMove={handleItemPointerMove}
                      onPointerUp={handleItemPointerEnd}
                      onPointerCancel={handleItemPointerEnd}
                      onPointerLeave={handleItemPointerEnd}
                      onClick={(e) => handleItemClick(e, node, idx)}
                      onDoubleClick={() => triggerOpenNode(node)}
                      onContextMenu={(e) => handleItemContextMenu(e, node, idx)}
                      style={{ WebkitTouchCallout: 'none' }}
                      className={`group grid grid-cols-12 gap-3 items-center px-4 py-2.5 text-sm cursor-pointer transition-colors select-none ${
                        isCut ? 'opacity-50' : ''
                      } ${
                        isDropTarget
                          ? 'bg-primary/15 ring-1 ring-inset ring-primary'
                          : isSelected
                          ? 'bg-primary/10'
                          : 'hover:bg-accent/60'
                      }`}
                    >
                      <div className="col-span-6 sm:col-span-6 flex items-center gap-3 min-w-0">
                        <button
                          type="button"
                          data-item-checkbox
                          aria-label={isSelected ? `Deseleccionar ${node.name}` : `Seleccionar ${node.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleItemSelection(node.id, idx);
                          }}
                          className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-opacity ${
                            isSelected
                              ? 'bg-primary border-primary text-primary-foreground opacity-100'
                              : selectedIds.size > 0
                              ? 'bg-background opacity-70'
                              : 'bg-background opacity-0 sm:group-hover:opacity-100 hidden sm:flex'
                          }`}
                        >
                          {isSelected && <Check className="w-3 h-3" />}
                        </button>
                        <FileTypeIcon node={node} />
                        <div className="min-w-0 flex flex-col">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate font-medium text-xs sm:text-sm">
                              {node.name}
                            </span>
                            {node.is_starred && (
                              <Star className="w-3.5 h-3.5 text-amber-400 fill-amber-400 shrink-0" />
                            )}
                            {(node.tags ?? []).slice(0, 2).map((tag) => (
                              <span
                                key={tag.id}
                                className="hidden md:inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-semibold text-white shrink-0"
                                style={{ backgroundColor: tag.color || '#2563eb' }}
                              >
                                {tag.name}
                              </span>
                            ))}
                          </div>
                          {showParentPath && node.parent_path && (
                            <span className="text-[10px] text-muted-foreground truncate">
                              {formatParentPath(node.parent_path)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="col-span-3 hidden sm:block text-xs text-muted-foreground truncate">
                        {formatRelativeDate(node.updated_at)}
                      </div>
                      <div className="col-span-4 sm:col-span-2 text-xs text-muted-foreground">
                        {node.is_folder ? '—' : formatBytes(node.size_bytes)}
                      </div>
                      <div className="col-span-2 sm:col-span-1 flex justify-end">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const r = e.currentTarget.getBoundingClientRect();
                            setSelectedIds(new Set([node.id]));
                            setLastSelectedIdx(idx);
                            setContextMenu({ x: r.left - 140, y: r.bottom + 4, node });
                          }}
                          className="p-1.5 rounded-lg hover:bg-accent text-muted-foreground"
                        >
                          <MoreVertical className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {totalItems > items.length && nodesQuery.hasNextPage && (
            <div className="flex flex-col items-center gap-1.5 pt-5 pb-2">
              <button
                type="button"
                disabled={nodesQuery.isFetchingNextPage}
                onClick={() => void nodesQuery.fetchNextPage()}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border bg-card hover:bg-accent text-xs font-medium transition-colors disabled:opacity-60"
              >
                {nodesQuery.isFetchingNextPage && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                Cargar más ({items.length} de {totalItems})
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Collapsible Right Details Panel */}
      {detailsOpen && (
        <Suspense fallback={null}>
          <DetailsPanel
            node={activeDetailNode}
            onClose={() => setDetailsOpen(false)}
            onOpenShare={(n) => setShareNode(n)}
            onPreview={(n) => setPreviewNode(n)}
          />
        </Suspense>
      )}

      {/* Right-click Context Menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          style={{
            left:
              contextMenuPos?.left ??
              Math.max(8, Math.min(contextMenu.x, window.innerWidth - 240)),
            top:
              contextMenuPos?.top ??
              Math.max(12, Math.min(contextMenu.y, window.innerHeight - 400)),
          }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-60 max-h-[calc(100vh-24px)] overflow-y-auto rounded-xl border bg-popover text-popover-foreground shadow-2xl py-1 text-xs"
        >
          {contextMenu.node ? (
            (() => {
              const target = contextMenu.node;
              const canWrite =
                target.effective_permission === 'manager' ||
                target.effective_permission === 'editor';
              const viewers = !target.is_folder
                ? pluginRegistry.getViewersForMime(target.mime_type, target.name)
                : [];
              const pluginActions = !target.is_folder
                ? pluginRegistry.getActions(target, canWrite)
                : [];
              const matchingProcessors = !target.is_folder
                ? enabledProcessors.filter((proc) =>
                    pluginRegistry.matchesMime(
                      proc.supported_mime_types,
                      target.mime_type,
                      target.name
                    )
                  )
                : [];

              if (view === 'trash') {
                return (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        void handleRestoreNodes([target]);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> Restaurar
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        void handlePermanentDelete([target]);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-destructive text-left"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Eliminar definitivamente
                    </button>
                  </>
                );
              }

              return (
                <>
                  {/* Compact 5-icon universal action bar */}
                  <div className="px-2 pb-1 mb-0.5 border-b flex items-center justify-between gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        void handleDownloadNodes([target]);
                      }}
                      title="Descargar"
                      aria-label="Descargar"
                      className="flex-1 flex items-center justify-center p-1.5 rounded-lg hover:bg-accent text-foreground transition-colors"
                    >
                      <Download className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={!canWrite}
                      onClick={() => {
                        setContextMenu(null);
                        setShareNode(target);
                      }}
                      title="Compartir"
                      aria-label="Compartir"
                      className="flex-1 flex items-center justify-center p-1.5 rounded-lg hover:bg-accent text-foreground transition-colors disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                    >
                      <Share2 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={!canWrite}
                      onClick={() => {
                        setContextMenu(null);
                        setRenameNode(target);
                      }}
                      title="Renombrar (F2)"
                      aria-label="Renombrar"
                      className="flex-1 flex items-center justify-center p-1.5 rounded-lg hover:bg-accent text-foreground transition-colors disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        void handleToggleStar([target], !target.is_starred);
                      }}
                      title={target.is_starred ? 'Quitar destacado' : 'Destacar'}
                      aria-label={target.is_starred ? 'Quitar destacado' : 'Destacar'}
                      className="flex-1 flex items-center justify-center p-1.5 rounded-lg hover:bg-accent transition-colors"
                    >
                      <Star
                        className={`w-4 h-4 ${
                          target.is_starred
                            ? 'text-amber-400 fill-amber-400'
                            : 'text-foreground'
                        }`}
                      />
                    </button>
                    <button
                      type="button"
                      disabled={!canWrite}
                      onClick={() => {
                        setContextMenu(null);
                        void handleTrashNodes([target]);
                      }}
                      title="Eliminar"
                      aria-label="Eliminar"
                      className="flex-1 flex items-center justify-center p-1.5 rounded-lg hover:bg-destructive/15 text-destructive transition-colors disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleOpenNode(target);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent font-medium text-left"
                  >
                    <Info className="w-3.5 h-3.5" />
                    {target.is_folder ? 'Abrir carpeta' : 'Vista previa'}
                  </button>

                  {viewers.length > 0 && (
                    <div className="border-t my-0.5 pt-0.5">
                      <p className="px-3 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                        <Puzzle className="w-3 h-3" /> Abrir con...
                      </p>
                      {viewers.map((v) => (
                        <button
                          key={v.id}
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            setPreviewMode('view');
                            setPreviewNode(target);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                        >
                          <span className="truncate">{localizeToolLabel(v.name)}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {(pluginActions.length > 0 ||
                    matchingProcessors.length > 0 ||
                    (officeEnabled && !target.is_folder && isTemplateEligibleFile(target.name)) ||
                    canConvertNode(target, formatsQuery.data) ||
                    isSupportedArchive(target) ||
                    (!target.is_folder &&
                      (target.mime_type === 'application/pdf' ||
                        target.name.toLowerCase().endsWith('.pdf')))) && (
                    <div className="border-t my-0.5 pt-0.5">
                      <p className="px-3 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                        <Wrench className="w-3 h-3" /> Herramientas
                      </p>
                      {pluginActions.map((pa) => (
                        <button
                          key={`${pa.pluginId}:${pa.action.id}`}
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            void pa.action.onExecute(target, pluginCtxForActions);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                        >
                          <Sparkles className="w-3.5 h-3.5 text-primary shrink-0" />
                          <span className="truncate">{localizeToolLabel(pa.action.label)}</span>
                        </button>
                      ))}
                      {officeEnabled && !target.is_folder && isTemplateEligibleFile(target.name) && (
                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            setTemplateNode(target);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                        >
                          <LayoutTemplate className="w-3.5 h-3.5 text-violet-500 shrink-0" />
                          <span className="truncate">Guardar como plantilla</span>
                        </button>
                      )}
                      {!target.is_folder &&
                        (target.mime_type === 'application/pdf' ||
                          target.name.toLowerCase().endsWith('.pdf')) && (
                          <button
                            type="button"
                            onClick={() => {
                              setContextMenu(null);
                              setPdfToolsNode(target);
                            }}
                            className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                          >
                            <Wrench className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                            <span className="truncate">Herramientas PDF</span>
                          </button>
                        )}
                      {canMergeSelectionImages && selectedIds.has(target.id) && (
                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            setBatchRemoveBgNodes(selectedNodes);
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                        >
                          <Sparkles className="w-3.5 h-3.5 text-primary shrink-0" />
                          <span className="truncate">Quitar fondo (lote)...</span>
                        </button>
                      )}
                      {canConvertNode(target, formatsQuery.data) && (
                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            setConvertModal({
                              open: true,
                              nodes: [target],
                              mergeImages: false,
                            });
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                        >
                          <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                          <span className="truncate">Convertir a...</span>
                        </button>
                      )}
                      {isSupportedArchive(target) && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setContextMenu(null);
                              setArchivePreviewNode(target);
                            }}
                            className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                          >
                            <Eye className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                            <span className="truncate">Ver contenido del archivo</span>
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              setContextMenu(null);
                              try {
                                await api.extractArchive({
                                  node_id: target.id,
                                  mode: 'here',
                                });
                                toast.success('Extracción encolada');
                                void queryClient.invalidateQueries({ queryKey: ['jobs'] });
                              } catch (err) {
                                toast.error(
                                  err instanceof Error ? err.message : 'Error al extraer'
                                );
                              }
                            }}
                            className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                          >
                            <FolderArchive className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                            <span className="truncate">Extraer aquí</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setContextMenu(null);
                              setExtractNode(target);
                            }}
                            className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                          >
                            <FolderArchive className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                            <span className="truncate">Extraer en carpeta...</span>
                          </button>
                        </>
                      )}
                      {matchingProcessors.map((proc) => (
                        <button
                          key={proc.type}
                          type="button"
                          onClick={async () => {
                            setContextMenu(null);
                            try {
                              await api.createJob({
                                type: proc.type,
                                input_node_id: target.id,
                                payload_json: {},
                              });
                              toast.success(`Trabajo "${proc.name}" encolado`);
                              void queryClient.invalidateQueries({ queryKey: ['jobs'] });
                            } catch (err) {
                              toast.error(
                                err instanceof Error ? err.message : 'Error al lanzar trabajo'
                              );
                            }
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                        >
                          <Sparkles className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                          <span className="truncate">{localizeToolLabel(proc.name)}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="border-t my-0.5" />

                  {!(!target.is_folder && isSupportedArchive(target)) && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        setCompressNodes([target]);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <Archive className="w-3.5 h-3.5" /> Comprimir en ZIP / TAR.GZ
                    </button>
                  )}

                  <div className="px-2 py-0.5 flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        handleCopyToClipboard([target]);
                      }}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-1 rounded-lg border bg-muted/40 hover:bg-accent text-foreground text-[11px] font-medium transition-colors"
                    >
                      <Copy className="w-3.5 h-3.5" /> Copiar
                    </button>
                    {canWrite && (
                      <button
                        type="button"
                        onClick={() => {
                          setContextMenu(null);
                          handleCutToClipboard([target]);
                        }}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-1 rounded-lg border bg-muted/40 hover:bg-accent text-foreground text-[11px] font-medium transition-colors"
                      >
                        <Scissors className="w-3.5 h-3.5" /> Cortar
                      </button>
                    )}
                  </div>

                  {canWrite && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        setDestModal({ open: true, mode: 'move', nodeIds: [target.id] });
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <FolderInput className="w-3.5 h-3.5" /> Mover a...
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      setDestModal({ open: true, mode: 'copy', nodeIds: [target.id] });
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                  >
                    <Copy className="w-3.5 h-3.5" /> Copiar a...
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      setSelectedIds(new Set([target.id]));
                      setDetailsOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                  >
                    <Info className="w-3.5 h-3.5" /> Ver detalles y versiones
                  </button>

                  {!target.is_folder &&
                    getFileCategory(target.mime_type, target.name, false) === 'image' && (
                      <button
                        type="button"
                        onClick={() => {
                          setContextMenu(null);
                          setPreviewMode('view');
                          setPreviewExifOpen(true);
                          setPreviewNode(target);
                        }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                      >
                        <Camera className="w-3.5 h-3.5 text-sky-500" /> Metadatos EXIF
                      </button>
                    )}

                  {!target.is_folder &&
                    getFileCategory(target.mime_type, target.name, false) === 'audio' && (
                      <button
                        type="button"
                        onClick={() => {
                          setContextMenu(null);
                          playAudioTrack(
                            target,
                            api.getNodeDownloadUrl(
                              target.id,
                              true,
                              target.current_version_id ?? target.updated_at
                            )
                          );
                          toast.success(`Reproduciendo "${target.name}"`);
                        }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                      >
                        <Headphones className="w-3.5 h-3.5 text-emerald-500" /> Reproducir en segundo plano
                      </button>
                    )}

                  {target.is_folder && canWrite && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        setRulesFolder(target);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <Wand2 className="w-3.5 h-3.5 text-violet-500" /> Reglas de automatización
                    </button>
                  )}

                  {/* Quick Tag Assign / Create Submenu */}
                  <div className="border-t my-0.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => setTagMenuOpen((v) => !v)}
                      className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <span className="inline-flex items-center gap-2">
                        <TagIcon className="w-3.5 h-3.5 text-primary" /> Etiquetas
                      </span>
                      <ChevronRight
                        className={`w-3.5 h-3.5 transition-transform ${tagMenuOpen ? 'rotate-90' : ''}`}
                      />
                    </button>
                    {tagMenuOpen && (
                      <div className="px-2.5 py-2 space-y-1.5 bg-muted/30">
                        <div className="flex flex-wrap gap-1">
                          {allTags.map((tag) => {
                            const hasTag = (target.tags ?? []).some((t) => t.id === tag.id);
                            return (
                              <button
                                key={tag.id}
                                type="button"
                                onClick={() => void handleToggleTagOnNode(target, tag.id, hasTag)}
                                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border transition-all ${
                                  hasTag ? 'text-white border-transparent' : 'bg-background text-foreground'
                                }`}
                                style={hasTag ? { backgroundColor: tag.color || '#2563eb' } : undefined}
                              >
                                {hasTag ? '✓ ' : '+ '}
                                {tag.name}
                              </button>
                            );
                          })}
                        </div>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleCreateAndAssignTag(target);
                          }}
                          className="flex gap-1"
                        >
                          <input
                            type="text"
                            value={newTagName}
                            onChange={(e) => setNewTagName(e.target.value)}
                            placeholder="Nueva etiqueta..."
                            className="flex-1 min-w-0 rounded border bg-background px-2 py-1 text-[10px]"
                          />
                          <button
                            type="submit"
                            className="p-1 rounded bg-primary text-primary-foreground shrink-0"
                            title="Crear y asignar"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                        </form>
                      </div>
                    )}
                  </div>

                  {canWrite && !target.is_vault && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        void handleMoveToVault(target);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <ShieldCheck className="w-3.5 h-3.5 text-amber-500" /> Mover a Caja Fuerte
                    </button>
                  )}
                </>
              );
            })()
          ) : (
            /* Workspace background context menu */
            <>
              {canCreateHere && clipboardNodes.length > 0 && clipboardMode && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      void handlePasteHere();
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left font-medium text-primary"
                  >
                    <ClipboardPaste className="w-3.5 h-3.5" /> Pegar aquí ({clipboardNodes.length})
                  </button>
                  <div className="border-t my-0.5" />
                </>
              )}
              {canCreateHere && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      setCreateFolderOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                  >
                    <FolderPlus className="w-3.5 h-3.5" /> Nueva carpeta
                  </button>
                  {onTriggerFileUpload && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        onTriggerFileUpload();
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <Upload className="w-3.5 h-3.5" /> Subir archivos
                    </button>
                  )}
                  {onTriggerFolderUpload && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        onTriggerFolderUpload();
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
                    >
                      <UploadCloud className="w-3.5 h-3.5" /> Subir carpeta
                    </button>
                  )}
                  <div className="border-t my-0.5" />
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  refreshNodes();
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Actualizar vista
              </button>
            </>
          )}
        </div>
      )}

      {/* Modals */}
      <CreateFolderModal
        open={createFolderOpen}
        onOpenChange={setCreateFolderOpen}
        onSubmit={async (name) => {
          if (!spaceId) return;
          try {
            await api.createFolder({
              space_id: spaceId,
              parent_id: parentId ?? null,
              name,
            });
            toast.success(`Carpeta "${name}" creada`);
            refreshNodes();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Error al crear carpeta');
            throw err;
          }
        }}
      />

      <RenameModal
        node={renameNode}
        onOpenChange={(o) => {
          if (!o) setRenameNode(null);
        }}
        onSubmit={async (target, newName) => {
          try {
            await api.updateNode(target.id, { name: newName });
            toast.success('Nombre actualizado');
            refreshNodes();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Error al renombrar');
            throw err;
          }
        }}
      />

      <Suspense fallback={null}>
        {shareNode && (
          <ShareModal
            node={shareNode}
            onOpenChange={(o) => {
              if (!o) setShareNode(null);
            }}
          />
        )}

        {templateNode && (
          <SaveAsTemplateModal
            node={templateNode}
            onOpenChange={(o) => {
              if (!o) setTemplateNode(null);
            }}
          />
        )}
      </Suspense>

      <DestinationModal
        open={destModal.open}
        onOpenChange={(o) => setDestModal((prev) => ({ ...prev, open: o }))}
        mode={destModal.mode}
        excludedNodeIds={destModal.mode === 'move' ? destModal.nodeIds : []}
        initialSpaceId={spaceId}
        onConfirm={async (targetSpaceId, targetParentId) => {
          await runTransferFlow(
            destModal.mode,
            destModal.nodeIds,
            targetSpaceId,
            targetParentId,
            { clearSelection: true }
          );
        }}
      />

      <ConflictResolutionModal
        open={Boolean(conflictState)}
        preflight={conflictState?.preflight ?? null}
        submitting={transferSubmitting}
        onCancel={() => {
          if (!transferSubmitting) setConflictState(null);
        }}
        onConfirm={async (resolutions: Record<string, TransferResolutionAction>) => {
          if (!conflictState) return;
          const { preflight, nodeIds, fromCutClipboard, clearSelection } = conflictState;
          await executeTransfer(
            {
              operation: preflight.operation,
              node_ids: nodeIds,
              target_space_id: preflight.target_space_id,
              target_parent_id: preflight.target_parent_id,
              resolutions,
            },
            { fromCutClipboard, clearSelection }
          );
        }}
      />

      {/* Floating Clipboard Indicator Bar */}
      {clipboardMode && clipboardNodes.length > 0 && view !== 'trash' && (
        <div
          className={`fixed left-1/2 -translate-x-1/2 z-30 flex items-center gap-2.5 px-3.5 py-2 rounded-2xl border bg-card/95 backdrop-blur-md shadow-xl text-xs max-w-[calc(100vw-1.5rem)] ${
            selectedNodes.length > 0
              ? 'bottom-[calc(8.5rem+env(safe-area-inset-bottom))] md:bottom-4'
              : 'bottom-[calc(4.5rem+env(safe-area-inset-bottom))] md:bottom-4'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground whitespace-nowrap">
            {clipboardMode === 'cut' ? (
              <Scissors className="w-3.5 h-3.5 text-amber-500 shrink-0" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-primary shrink-0" />
            )}
            {clipboardNodes.length}{' '}
            {clipboardNodes.length === 1 ? 'elemento' : 'elementos'}{' '}
            {clipboardMode === 'cut'
              ? clipboardNodes.length === 1
                ? 'cortado'
                : 'cortados'
              : clipboardNodes.length === 1
                ? 'copiado'
                : 'copiados'}
          </span>
          {canCreateHere && (
            <button
              type="button"
              disabled={transferSubmitting}
              onClick={() => void handlePasteHere()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-primary text-primary-foreground font-medium hover:opacity-95 transition-opacity whitespace-nowrap disabled:opacity-50"
            >
              <ClipboardPaste className="w-3.5 h-3.5" />
              Pegar aquí
            </button>
          )}
          <button
            type="button"
            onClick={clearClipboard}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border hover:bg-accent text-muted-foreground hover:text-foreground transition-colors whitespace-nowrap"
          >
            <X className="w-3.5 h-3.5" />
            Cancelar
          </button>
        </div>
      )}

      <Suspense fallback={null}>
        {previewNode && (
          <LightboxModal
            node={previewNode}
            files={items}
            initialMode={previewMode}
            initialEditorTab={previewEditorTab}
            initialAutoExtractBg={previewAutoExtractBg}
            initialExifOpen={previewExifOpen}
            onShareNode={(n) => setShareNode(n)}
            onSelectNode={(n) => {
              if (n.id !== previewNode?.id) {
                setPreviewMode('view');
                setPreviewEditorTab(undefined);
                setPreviewAutoExtractBg(false);
                setPreviewExifOpen(false);
              }
              setPreviewNode(n);
            }}
            onClose={() => {
              setPreviewNode(null);
              setPreviewMode('view');
              setPreviewEditorTab(undefined);
              setPreviewAutoExtractBg(false);
              setPreviewExifOpen(false);
            }}
          />
        )}

        {batchRemoveBgNodes.length > 0 && (
          <BatchRemoveBgModal
            open={batchRemoveBgNodes.length > 0}
            onOpenChange={(o) => {
              if (!o) setBatchRemoveBgNodes([]);
            }}
            nodes={batchRemoveBgNodes}
          />
        )}

        {archivePreviewNode && (
          <ArchivePreviewModal
            node={archivePreviewNode}
            onOpenChange={(o) => {
              if (!o) setArchivePreviewNode(null);
            }}
          />
        )}

        {rulesFolder && (
          <FolderRulesModal
            folder={rulesFolder}
            onOpenChange={(o) => {
              if (!o) setRulesFolder(null);
            }}
          />
        )}

        {pdfToolsNode && (
          <PdfToolsModal
            node={pdfToolsNode}
            open={Boolean(pdfToolsNode)}
            onOpenChange={(o) => {
              if (!o) setPdfToolsNode(null);
            }}
            canEdit={
              pdfToolsNode?.effective_permission === 'manager' ||
              pdfToolsNode?.effective_permission === 'editor'
            }
          />
        )}

        {convertModal.open && (
          <ConvertModal
            open={convertModal.open}
            onOpenChange={(o) => setConvertModal((prev) => ({ ...prev, open: o }))}
            nodes={convertModal.nodes}
            initialMergeImagesToPdf={convertModal.mergeImages}
            currentSpaceId={spaceId}
            currentParentId={parentId}
          />
        )}

        {compressNodes.length > 0 && (
          <CompressArchiveModal
            open={compressNodes.length > 0}
            onOpenChange={(o) => {
              if (!o) setCompressNodes([]);
            }}
            nodes={compressNodes}
            currentSpaceId={spaceId}
            currentParentId={parentId}
          />
        )}

        {extractNode && (
          <ExtractArchiveModal
            node={extractNode}
            onOpenChange={(o) => {
              if (!o) setExtractNode(null);
            }}
          />
        )}
      </Suspense>
    </div>
  );
};
