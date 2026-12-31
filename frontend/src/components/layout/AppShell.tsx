import React, { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Popover from '@radix-ui/react-popover';
import {
  Activity,
  AlertTriangle,
  Ban,
  Bell,
  Camera,
  CheckCheck,
  CheckCircle2,
  Clock,
  Cloud,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  FolderPlus,
  Globe,
  HardDrive,
  LayoutTemplate,
  Loader2,
  Lock,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PenTool,
  Plus,
  Presentation,
  Search,
  Settings,
  Shield,
  Star,
  Sun,
  Tag as TagIcon,
  Trash2,
  Upload,
  UploadCloud,
  User as UserIcon,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatBytes, formatRelativeDate } from '@/lib/format';
import {
  formatUserJobError,
  getJobFolderUrl,
  getJobOutputNodeId,
  getJobTypeLabel,
  parseJobResult,
} from '@/lib/jobHelpers';
import { extractFilesFromInputList } from '@/lib/uploadTraversal';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { useThemeStore } from '@/stores/themeStore';
import { useUploadStore } from '@/stores/uploadStore';
import { useJobStore } from '@/stores/jobStore';
import { useUploadQueue } from '@/hooks/useUploadQueue';
import { useEventStream } from '@/hooks/useEventStream';
import { SearchModal } from '@/components/modals/SearchModal';
import { ProfileModal } from '@/components/modals/ProfileModal';
import { ShareModal } from '@/components/modals/ShareModal';
import {
  NewDocumentModal,
  type NewDocType,
} from '@/components/modals/NewDocumentModal';
import { TemplateGalleryModal } from '@/components/modals/TemplateGalleryModal';
import { UploadManager } from '@/components/upload/UploadManager';
import { LightboxModal } from '@/components/explorer/LightboxModal';
import type { BackgroundJob, DriveNode } from '@/types/api';

const JOB_STATUS_LABELS: Record<BackgroundJob['status'], string> = {
  completed: 'Completada',
  failed: 'Fallida',
  running: 'En curso',
  queued: 'En cola',
  cancelled: 'Cancelada',
};

interface AppShellProps {
  children: (ctx: {
    personalSpaceId?: string;
    activeSpaceId?: string;
    activeFolderId?: string | null;
    createFolderOpen: boolean;
    setCreateFolderOpen: (open: boolean) => void;
    triggerFileUpload: () => void;
    triggerMediaUpload: () => void;
    triggerFolderUpload: () => void;
    openNewDocument: (docType: NewDocType) => void;
  }) => React.ReactNode;
  activeSpaceId?: string;
  activeFolderId?: string | null;
}

export const AppShell: React.FC<AppShellProps> = ({
  children,
  activeSpaceId,
  activeFolderId = null,
}) => {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const requires2FASetup = useAuthStore((s) => s.requires2FASetup);
  const clearAuth = useAuthStore((s) => s.clearAuth);

  const { mode: themeMode, cycleMode } = useThemeStore();
  const officeEnabled = useCapabilitiesStore((s) => s.officeEnabled);
  const enqueue = useUploadStore((s) => s.enqueue);
  const {
    jobs,
    unreadCount: jobUnreadCount,
    markRead: markJobsRead,
    setJobs,
    previewNode: jobPreviewNode,
    setPreviewNode: setJobPreviewNode,
  } = useJobStore();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [createFolderOpen, setCreateFolderOpen] = useState(false);
  const [newDocType, setNewDocType] = useState<NewDocType | null>(null);
  const [templateGalleryOpen, setTemplateGalleryOpen] = useState(false);
  const [shareModalNode, setShareModalNode] = useState<DriveNode | null>(null);
  const [previewInitialMode, setPreviewInitialMode] = useState<'view' | 'edit'>('view');
  const [centerOpen, setCenterOpen] = useState(false);
  const [centerTab, setCenterTab] = useState<'notifications' | 'jobs'>('notifications');
  const [cancellingJobIds, setCancellingJobIds] = useState<Set<string>>(new Set());
  const [clearingCompletedJobs, setClearingCompletedJobs] = useState(false);
  const [markingAllRead, setMarkingAllRead] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  useUploadQueue();
  useEventStream(Boolean(user));

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
    enabled: Boolean(user),
  });

  const meQuery = useQuery({
    queryKey: ['auth', 'me'],
    queryFn: () => api.getMe(),
    enabled: Boolean(user),
    staleTime: 10_000,
  });

  useEffect(() => {
    if (meQuery.data) {
      setUser(meQuery.data);
    }
  }, [meQuery.data, setUser]);

  const jobsQuery = useQuery({
    queryKey: ['jobs'],
    queryFn: () => api.listJobs({ limit: 25 }),
    enabled: Boolean(user),
  });

  const tagsQuery = useQuery({
    queryKey: ['tags'],
    queryFn: () => api.listTags(),
    enabled: Boolean(user),
    staleTime: 60_000,
  });

  const notificationsQuery = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.listNotifications({ limit: 30 }),
    enabled: Boolean(user),
    refetchInterval: 30_000,
  });

  useEffect(() => {
    if (jobsQuery.data?.items) {
      setJobs(jobsQuery.data.items);
    }
  }, [jobsQuery.data, setJobs]);

  // Allow mobile nav / external triggers to open the unified center
  useEffect(() => {
    const onOpenJobs = () => {
      setCenterTab('jobs');
      setCenterOpen(true);
      markJobsRead();
    };
    window.addEventListener('nexdrive:open-jobs', onOpenJobs);
    return () => window.removeEventListener('nexdrive:open-jobs', onOpenJobs);
  }, [markJobsRead]);

  // Global Ctrl+K / Cmd+K search shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const spaces = spacesQuery.data?.items ?? [];
  const personalSpace = spaces.find((s) => s.type === 'personal');
  const targetSpaceId = activeSpaceId ?? personalSpace?.id;
  const targetParentId = activeSpaceId ? activeFolderId : activeFolderId;

  const handleFilesSelected = (files: FileList | null, isFolder: boolean) => {
    if (!files || files.length === 0 || !targetSpaceId) return;
    const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
    const list = extractFilesFromInputList(files);
    enqueue(
      list.map(({ file, relativePath }) => ({
        file,
        spaceId: targetSpaceId,
        parentId: targetParentId ?? null,
        relativePath: isFolder ? relativePath : '',
        chunkSize: chunkBytes,
        conflictStrategy: 'rename',
      }))
    );
  };

  const handleLogout = async () => {
    try {
      await api.postLogout();
    } finally {
      clearAuth();
      queryClient.clear();
      navigate('/login', { replace: true });
    }
  };

  const handleSearchSelectNode = (node: DriveNode) => {
    if (node.is_folder) {
      navigate(`/drive/spaces/${node.space_id}?folder=${node.id}`);
    } else if (node.parent_id) {
      navigate(`/drive/spaces/${node.space_id}?folder=${node.parent_id}`);
    } else {
      navigate(`/drive/spaces/${node.space_id}`);
    }
  };

  const activeUser = meQuery.data ?? user;
  const quotaUsed = activeUser?.storage_used_bytes ?? 0;
  const quotaMax = activeUser?.storage_quota_bytes;
  const quotaPct =
    quotaMax && quotaMax > 0
      ? Math.min(100, Math.round((quotaUsed / quotaMax) * 100))
      : 0;

  const activeJobs = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
  const hasCompletedJobs = jobs.some((j) => j.status === 'completed' || j.status === 'cancelled');
  const hasFailedJobs = jobs.some((j) => j.status === 'failed');
  const hasHistoryJobs = hasCompletedJobs || hasFailedJobs;
  const notifications = notificationsQuery.data?.items ?? [];
  const notifUnreadCount = notificationsQuery.data?.unread_count ?? 0;
  const totalBadgeCount = activeJobs.length + notifUnreadCount;
  const hasAnyUnread = totalBadgeCount > 0 || jobUnreadCount > 0;
  const tags = tagsQuery.data?.items ?? [];
  const activeTagParam = new URLSearchParams(location.search).get('tag');

  const dispatchDriveToolEvent = (eventName: string) => {
    setMobileMenuOpen(false);
    const onDriveRoute =
      location.pathname === '/drive' || location.pathname.startsWith('/drive/spaces/');
    if (onDriveRoute) {
      window.dispatchEvent(new CustomEvent(eventName));
    } else {
      navigate('/drive');
      window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent(eventName));
      }, 150);
    }
  };

  const handleMarkAllNotificationsRead = async () => {
    setMarkingAllRead(true);
    try {
      await api.markAllNotificationsRead();
      markJobsRead();
      await queryClient.invalidateQueries({ queryKey: ['notifications'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudieron marcar como leídas');
    } finally {
      setMarkingAllRead(false);
    }
  };

  const handleMarkSingleRead = async (id: string) => {
    try {
      await api.markNotificationRead(id);
      await queryClient.invalidateQueries({ queryKey: ['notifications'] });
    } catch {
      // ignore non-critical error
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setCancellingJobIds((prev) => new Set(prev).add(jobId));
    try {
      await api.cancelJob(jobId);
      toast.info('Cancelando trabajo...');
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo cancelar');
    } finally {
      setCancellingJobIds((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  };

  const handleOpenJobOutput = async (nodeId: string) => {
    try {
      const node = await api.getNode(nodeId);
      setCenterOpen(false);
      setJobPreviewNode(node);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo abrir el archivo');
    }
  };

  const handleDismissJob = async (jobId: string) => {
    setCancellingJobIds((prev) => new Set(prev).add(jobId));
    try {
      await api.cancelJob(jobId);
      useJobStore.setState((state) => {
        const nextJobs = state.jobs.filter((j) => j.id !== jobId);
        const removed = state.jobs.length - nextJobs.length;
        return {
          jobs: nextJobs,
          unreadCount: Math.max(0, state.unreadCount - removed),
        };
      });
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo descartar la tarea');
    } finally {
      setCancellingJobIds((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  };

  const handleClearCompletedJobs = async (includeFailed = false) => {
    setClearingCompletedJobs(true);
    try {
      await api.clearCompletedJobs(includeFailed);
      if (includeFailed) {
        useJobStore.setState((state) => {
          const nextJobs = state.jobs.filter(
            (j) => j.status === 'queued' || j.status === 'running'
          );
          const removed = state.jobs.length - nextJobs.length;
          return {
            jobs: nextJobs,
            unreadCount: Math.max(0, state.unreadCount - removed),
          };
        });
      } else {
        useJobStore.getState().clearCompletedJobs();
      }
      await queryClient.invalidateQueries({ queryKey: ['jobs'] });
      toast.success(
        includeFailed ? 'Historial de tareas eliminado' : 'Tareas completadas eliminadas'
      );
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : includeFailed
            ? 'No se pudo limpiar el historial de tareas'
            : 'No se pudieron eliminar las tareas completadas'
      );
    } finally {
      setClearingCompletedJobs(false);
    }
  };

  const navItems = [
    { to: '/drive', label: 'Mi Unidad', icon: HardDrive, exact: true, testId: 'nav-drive' },
    { to: '/spaces', label: 'Espacios', icon: Users, exact: false, testId: 'nav-spaces' },
    { to: '/shared', label: 'Compartido conmigo', icon: Cloud, exact: true, testId: 'nav-shared' },
    { to: '/recent', label: 'Recientes', icon: Clock, exact: true, testId: 'nav-recent' },
    { to: '/starred', label: 'Destacados', icon: Star, exact: true, testId: 'nav-starred' },
    { to: '/vault', label: 'Caja Fuerte', icon: Lock, exact: true, testId: 'nav-vault' },
    { to: '/trash', label: 'Papelera', icon: Trash2, exact: true, testId: 'nav-trash' },
  ];

  const renderSidebarContent = (collapsed: boolean) => (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between px-4 h-16 border-b shrink-0">
        <Link to="/drive" className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-sm shrink-0">
            <Cloud className="w-4 h-4" />
          </div>
          {!collapsed && (
            <span className="font-bold text-base tracking-tight truncate">
              NexDrive
            </span>
          )}
        </Link>
        <button
          type="button"
          onClick={() => setSidebarCollapsed((c) => !c)}
          className="hidden lg:inline-flex p-1.5 rounded-lg hover:bg-accent text-muted-foreground"
          title={collapsed ? 'Expandir menú' : 'Contraer menú'}
        >
          {collapsed ? (
            <PanelLeftOpen className="w-4 h-4" />
          ) : (
            <PanelLeftClose className="w-4 h-4" />
          )}
        </button>
      </div>

      {/* "+ Nuevo" prominent dropdown */}
      <div className="p-3 shrink-0">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              data-testid="new-menu-button"
              aria-label="Crear o subir nuevo elemento"
              className={`w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-primary text-primary-foreground font-semibold text-sm shadow-md hover:opacity-95 transition-all ${
                collapsed ? 'h-11 px-0' : 'h-11 px-4'
              }`}
            >
              <Plus className="w-5 h-5 shrink-0" />
              {!collapsed && <span>Nuevo</span>}
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={6}
              align="start"
              className="z-50 w-60 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
            >
              <DropdownMenu.Item
                onSelect={() => {
                  setMobileMenuOpen(false);
                  if (!targetSpaceId) {
                    toast.info('Abre una unidad o espacio para crear una carpeta');
                    return;
                  }
                  setCreateFolderOpen(true);
                }}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <FolderPlus className="w-4 h-4 text-amber-500" />
                <span>Nueva carpeta</span>
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="my-1 h-px bg-border" />
              <DropdownMenu.Item
                onSelect={() => {
                  setMobileMenuOpen(false);
                  fileInputRef.current?.click();
                }}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <Upload className="w-4 h-4 text-primary" />
                <span>Subir archivo</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => {
                  setMobileMenuOpen(false);
                  folderInputRef.current?.click();
                }}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <UploadCloud className="w-4 h-4 text-indigo-500" />
                <span>Subir carpeta</span>
              </DropdownMenu.Item>

              <DropdownMenu.Separator className="my-1 h-px bg-border" />

              <DropdownMenu.Item
                data-testid="new-menu-markdown"
                onSelect={() => {
                  setMobileMenuOpen(false);
                  if (!targetSpaceId) {
                    toast.info('Abre una unidad o espacio para crear una nota');
                    return;
                  }
                  setNewDocType('markdown');
                }}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <FileCode2 className="w-4 h-4 text-sky-500" />
                <span>Nota Markdown (.md)</span>
              </DropdownMenu.Item>

              <DropdownMenu.Item
                data-testid="new-menu-diagram"
                onSelect={() => dispatchDriveToolEvent('nexdrive:open-diagram')}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <PenTool className="w-4 h-4 text-violet-500" />
                <span>Diagrama / Pizarra</span>
              </DropdownMenu.Item>

              <DropdownMenu.Item
                data-testid="new-menu-remote-fetch"
                onSelect={() => dispatchDriveToolEvent('nexdrive:open-remote-fetch')}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <Globe className="w-4 h-4 text-cyan-500" />
                <span>Importar desde URL</span>
              </DropdownMenu.Item>

              <DropdownMenu.Item
                data-testid="new-menu-scanner"
                onSelect={() => dispatchDriveToolEvent('nexdrive:open-scanner')}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <Camera className="w-4 h-4 text-emerald-500" />
                <span>Escáner de documentos</span>
              </DropdownMenu.Item>

              {officeEnabled && (
                <>
                  <DropdownMenu.Item
                    onSelect={() => {
                      setMobileMenuOpen(false);
                      if (!targetSpaceId) {
                        toast.info('Abre una unidad o espacio para crear un documento');
                        return;
                      }
                      setNewDocType('word');
                    }}
                    className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
                  >
                    <FileText className="w-4 h-4 text-blue-500" />
                    <span>Documento de Word (.docx)</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => {
                      setMobileMenuOpen(false);
                      if (!targetSpaceId) {
                        toast.info('Abre una unidad o espacio para crear una hoja');
                        return;
                      }
                      setNewDocType('cell');
                    }}
                    className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
                  >
                    <FileSpreadsheet className="w-4 h-4 text-emerald-500" />
                    <span>Hoja de cálculo Excel (.xlsx)</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => {
                      setMobileMenuOpen(false);
                      if (!targetSpaceId) {
                        toast.info('Abre una unidad o espacio para crear una presentación');
                        return;
                      }
                      setNewDocType('slide');
                    }}
                    className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
                  >
                    <Presentation className="w-4 h-4 text-orange-500" />
                    <span>Presentación PowerPoint (.pptx)</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="my-1 h-px bg-border" />
                  <DropdownMenu.Item
                    onSelect={() => {
                      setMobileMenuOpen(false);
                      if (!targetSpaceId) {
                        toast.info('Abre una unidad o espacio para usar una plantilla');
                        return;
                      }
                      setTemplateGalleryOpen(true);
                    }}
                    className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
                  >
                    <LayoutTemplate className="w-4 h-4 text-violet-500" />
                    <span>Crear desde plantilla...</span>
                  </DropdownMenu.Item>
                </>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto px-2.5 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = item.exact
            ? location.pathname === item.to && !(item.to === '/drive' && activeTagParam)
            : location.pathname.startsWith(item.to);
          return (
            <NavLink
              key={item.to}
              to={item.to}
              data-testid={item.testId}
              onClick={() => setMobileMenuOpen(false)}
              title={collapsed ? item.label : undefined}
              className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-colors ${
                isActive
                  ? 'bg-primary/12 text-primary'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </NavLink>
          );
        })}

        {/* Etiquetas */}
        {!collapsed && tags.length > 0 && (
          <div className="pt-3 mt-3 border-t space-y-1" data-testid="sidebar-tags">
            <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
              <TagIcon className="w-3 h-3" />
              Etiquetas
            </p>
            {tags.map((tag) => {
              const isTagActive = location.pathname === '/drive' && activeTagParam === tag.id;
              return (
                <button
                  key={tag.id}
                  type="button"
                  data-testid={`sidebar-tag-${tag.id}`}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    navigate(`/drive?tag=${encodeURIComponent(tag.id)}`);
                  }}
                  className={`w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl text-xs font-medium transition-colors text-left ${
                    isTagActive
                      ? 'bg-primary/12 text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: tag.color || '#3b82f6' }}
                  />
                  <span className="truncate">{tag.name}</span>
                </button>
              );
            })}
          </div>
        )}

        {user?.role === 'admin' && (
          <div className="pt-3 mt-3 border-t">
            <NavLink
              to="/admin"
              data-testid="nav-admin"
              onClick={() => setMobileMenuOpen(false)}
              title={collapsed ? 'Administración' : undefined}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-primary/12 text-primary'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`
              }
            >
              <Shield className="w-4 h-4 shrink-0" />
              {!collapsed && <span className="truncate">Administración</span>}
            </NavLink>
          </div>
        )}
      </nav>

      {/* Storage Quota Bar (clickable -> /storage analyzer) */}
      {!collapsed && (
        <button
          type="button"
          data-testid="sidebar-storage-meter"
          aria-label="Abrir analizador de almacenamiento"
          onClick={() => {
            setMobileMenuOpen(false);
            navigate('/storage');
          }}
          className="w-full text-left p-4 border-t bg-muted/20 hover:bg-accent/50 transition-colors space-y-2 shrink-0 group"
        >
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-muted-foreground group-hover:text-foreground transition-colors">
              Almacenamiento
            </span>
            {quotaMax && quotaMax > 0 ? (
              <span className="text-[11px] font-semibold">{quotaPct}%</span>
            ) : (
              <span className="text-[10px] font-medium text-primary opacity-80 group-hover:opacity-100">
                Analizar →
              </span>
            )}
          </div>
          <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                quotaPct > 90 ? 'bg-destructive' : 'bg-primary'
              }`}
              style={{
                width: quotaMax && quotaMax > 0 ? `${Math.max(3, quotaPct)}%` : '18%',
              }}
            />
          </div>
          <p className="text-[11px] text-muted-foreground">
            {formatBytes(quotaUsed)}{' '}
            {quotaMax && quotaMax > 0 ? `de ${formatBytes(quotaMax)}` : 'usados (Ilimitado)'}
          </p>
        </button>
      )}
    </div>
  );

  return (
    <div className="h-screen w-screen flex overflow-hidden bg-background text-foreground">
      {/* Hidden upload inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFilesSelected(e.target.files, false);
          e.target.value = '';
        }}
      />
      <input
        ref={mediaInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFilesSelected(e.target.files, false);
          e.target.value = '';
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        // @ts-expect-error webkitdirectory is standard in Chromium/Firefox/Safari
        webkitdirectory=""
        directory=""
        className="hidden"
        onChange={(e) => {
          handleFilesSelected(e.target.files, true);
          e.target.value = '';
        }}
      />

      {/* Desktop Sidebar */}
      <aside
        className={`hidden lg:flex flex-col border-r bg-card/70 transition-all duration-200 shrink-0 ${
          sidebarCollapsed ? 'w-[72px]' : 'w-64'
        }`}
      >
        {renderSidebarContent(sidebarCollapsed)}
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/50"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-64 max-w-[80vw] bg-card border-r h-full flex flex-col">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              className="absolute top-4 right-3 p-1.5 rounded-lg hover:bg-accent"
            >
              <X className="w-4 h-4" />
            </button>
            {renderSidebarContent(false)}
          </aside>
        </div>
      )}

      {/* Main Content Column */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* Topbar */}
        <header className="h-16 border-b bg-card/50 backdrop-blur-sm px-3 sm:px-5 flex items-center justify-between gap-2 sm:gap-4 shrink-0 min-w-0">
          <div className="flex items-center gap-2 shrink-0 lg:hidden">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="p-2 rounded-xl hover:bg-accent shrink-0"
              aria-label="Abrir menú"
            >
              <Menu className="w-5 h-5" />
            </button>
          </div>

          {/* Centered Ctrl+K Search Trigger */}
          <div className="flex-1 min-w-0 flex items-center justify-start sm:justify-center">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="Buscar en NexDrive"
              className="flex items-center justify-center sm:justify-between sm:w-full sm:max-w-xl sm:min-w-0 gap-2 sm:gap-3 p-2 sm:px-4 sm:py-2 rounded-xl sm:rounded-2xl border bg-muted/50 hover:bg-muted text-muted-foreground text-sm transition-colors shrink-0 sm:shrink"
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Search className="w-4 h-4 shrink-0" />
                <span className="hidden sm:inline truncate">Buscar en NexDrive...</span>
              </span>
              <kbd className="hidden sm:inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] font-mono rounded-md border bg-background shrink-0">
                Ctrl K
              </kbd>
            </button>
          </div>

          {/* Right Controls */}
          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {/* Theme Switcher */}
            <button
              type="button"
              onClick={cycleMode}
              title={`Tema: ${themeMode === 'light' ? 'Claro' : themeMode === 'dark' ? 'Oscuro' : 'Sistema'}`}
              className="p-2 rounded-xl hover:bg-accent text-muted-foreground hover:text-foreground transition-colors shrink-0"
            >
              {themeMode === 'light' ? (
                <Sun className="w-4 h-4" />
              ) : themeMode === 'dark' ? (
                <Moon className="w-4 h-4" />
              ) : (
                <Monitor className="w-4 h-4" />
              )}
            </button>

            {/* Unified Centro de Tareas y Notificaciones */}
            <div className="shrink-0">
              <Popover.Root
                open={centerOpen}
                onOpenChange={(nextOpen) => {
                  setCenterOpen(nextOpen);
                  if (nextOpen) {
                    markJobsRead();
                    void notificationsQuery.refetch();
                    if (activeJobs.length > 0 && notifUnreadCount === 0) {
                      setCenterTab('jobs');
                    }
                  }
                }}
              >
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    data-testid="notification-center-button"
                    title="Centro de Tareas y Notificaciones"
                    aria-label="Centro de Tareas y Notificaciones"
                    className="relative inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                  >
                    {activeJobs.length > 0 ? (
                      <Loader2 className="w-4 h-4 text-primary animate-spin" />
                    ) : (
                      <Bell className="w-4 h-4" />
                    )}
                    {totalBadgeCount > 0 ? (
                      <span
                        data-testid="notification-unread-badge"
                        className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-primary text-primary-foreground text-[10px] font-bold tabular-nums"
                      >
                        {totalBadgeCount > 99 ? '99+' : totalBadgeCount}
                      </span>
                    ) : (
                      hasAnyUnread && (
                        <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-primary" />
                      )
                    )}
                  </button>
                </Popover.Trigger>

                <Popover.Portal>
                  <Popover.Content
                    sideOffset={8}
                    align="end"
                    data-testid="notification-center-popover"
                    className="z-50 w-[380px] max-w-[calc(100vw-1rem)] rounded-2xl border bg-popover text-popover-foreground shadow-2xl overflow-hidden"
                  >
                    <div className="px-4 py-3 border-b bg-muted/30 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Bell className="w-4 h-4 text-primary shrink-0" />
                        <span className="text-xs font-semibold truncate">
                          Centro de Tareas y Notificaciones
                        </span>
                      </div>
                      {notifUnreadCount > 0 && (
                        <button
                          type="button"
                          data-testid="mark-all-notifications-read"
                          disabled={markingAllRead}
                          onClick={() => void handleMarkAllNotificationsRead()}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-primary hover:bg-primary/10 disabled:opacity-50 shrink-0"
                        >
                          <CheckCheck className="w-3.5 h-3.5" />
                          Marcar todas leídas
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-2 border-b text-xs font-medium bg-card">
                      <button
                        type="button"
                        onClick={() => setCenterTab('notifications')}
                        className={`py-2 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                          centerTab === 'notifications'
                            ? 'border-primary text-primary'
                            : 'border-transparent text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Bell className="w-3.5 h-3.5" />
                        Notificaciones ({notifUnreadCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => setCenterTab('jobs')}
                        className={`py-2 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                          centerTab === 'jobs'
                            ? 'border-primary text-primary'
                            : 'border-transparent text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Activity
                          className={`w-3.5 h-3.5 ${activeJobs.length > 0 ? 'animate-pulse' : ''}`}
                        />
                        Tareas ({activeJobs.length > 0 ? activeJobs.length : jobs.length})
                      </button>
                    </div>

                    <div className="max-h-80 overflow-y-auto divide-y">
                      {centerTab === 'notifications' ? (
                        notificationsQuery.isLoading ? (
                          <div className="py-10 px-4 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                            <Loader2 className="w-4 h-4 animate-spin" />
                            Cargando notificaciones...
                          </div>
                        ) : notifications.length === 0 ? (
                          <div className="py-10 px-4 text-center text-xs text-muted-foreground space-y-1">
                            <p className="font-medium text-foreground">Todo al día</p>
                            <p>No tienes notificaciones pendientes por revisar.</p>
                          </div>
                        ) : (
                          notifications.map((n) => {
                            const unread = !n.read_at;
                            return (
                              <button
                                key={n.id}
                                type="button"
                                onClick={() => {
                                  if (unread) {
                                    void handleMarkSingleRead(n.id);
                                  }
                                }}
                                className={`w-full text-left p-3.5 space-y-1 text-xs transition-colors hover:bg-accent/50 ${
                                  unread ? 'bg-primary/5' : ''
                                }`}
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <p className="font-semibold text-foreground flex items-center gap-1.5 min-w-0">
                                    {unread && (
                                      <span className="w-2 h-2 rounded-full bg-primary shrink-0" />
                                    )}
                                    <span className="truncate">{n.title}</span>
                                  </p>
                                  <span className="text-[10px] text-muted-foreground shrink-0">
                                    {formatRelativeDate(n.created_at)}
                                  </span>
                                </div>
                                {n.body && (
                                  <p className="text-[11px] text-muted-foreground leading-relaxed line-clamp-2">
                                    {n.body}
                                  </p>
                                )}
                              </button>
                            );
                          })
                        )
                      ) : jobs.length === 0 ? (
                        <div className="py-10 px-4 text-center text-xs text-muted-foreground space-y-1">
                          <p className="font-medium text-foreground">Sin tareas en curso</p>
                          <p>Las conversiones, descargas URL y tareas PDF aparecerán aquí.</p>
                        </div>
                      ) : (
                        <>
                          {hasHistoryJobs && (
                            <div className="px-3.5 py-2 bg-muted/20 flex items-center justify-between gap-2 flex-wrap">
                              <span className="text-[11px] text-muted-foreground">
                                Historial de tareas
                              </span>
                              <div className="flex items-center gap-1.5">
                                {hasCompletedJobs && (
                                  <button
                                    type="button"
                                    data-testid="clear-completed-jobs-button"
                                    disabled={clearingCompletedJobs}
                                    onClick={() => void handleClearCompletedJobs(false)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border bg-background hover:bg-accent text-[11px] font-medium disabled:opacity-50"
                                  >
                                    {clearingCompletedJobs ? (
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                    ) : (
                                      <Trash2 className="w-3 h-3" />
                                    )}
                                    Limpiar completadas
                                  </button>
                                )}
                                {hasFailedJobs && (
                                  <button
                                    type="button"
                                    data-testid="clear-all-jobs-button"
                                    disabled={clearingCompletedJobs}
                                    onClick={() => void handleClearCompletedJobs(true)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-destructive/30 bg-background hover:bg-destructive/10 text-destructive text-[11px] font-medium disabled:opacity-50"
                                  >
                                    {clearingCompletedJobs ? (
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                    ) : (
                                      <Trash2 className="w-3 h-3" />
                                    )}
                                    Limpiar todo
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                          {jobs.map((job) => {
                            const isActiveJob = job.status === 'queued' || job.status === 'running';
                            const pct = Math.max(0, Math.min(100, job.progress ?? 0));
                            const result = parseJobResult(job.result_json);
                            const outputNodeId = getJobOutputNodeId(job);
                            const folderUrl = getJobFolderUrl(result);
                            const outputName =
                              job.output_node_name ||
                              (typeof result.output_name === 'string'
                                ? result.output_name
                                : undefined);
                            const jobTitle = job.input_node_name
                              ? `${job.input_node_name}${job.target_format ? ` → ${job.target_format.toUpperCase()}` : ''}`
                              : getJobTypeLabel(job.type);
                            const statusLabel = JOB_STATUS_LABELS[job.status] ?? job.status;
                            const isCancelling = cancellingJobIds.has(job.id);
                            const displayError = formatUserJobError(job.error);

                            return (
                              <div key={job.id} className="p-3.5 space-y-2 text-xs">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    {isActiveJob ? (
                                      <Loader2 className="w-4 h-4 text-primary animate-spin shrink-0" />
                                    ) : job.status === 'completed' ? (
                                      <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                                    ) : job.status === 'failed' ? (
                                      <XCircle className="w-4 h-4 text-destructive shrink-0" />
                                    ) : (
                                      <Ban className="w-4 h-4 text-muted-foreground shrink-0" />
                                    )}
                                    <div className="min-w-0">
                                      <p className="font-semibold truncate" title={jobTitle}>
                                        {jobTitle}
                                      </p>
                                      <p className="text-[11px] text-muted-foreground truncate">
                                        {statusLabel}
                                        {job.input_node_name
                                          ? ` · ${getJobTypeLabel(job.type)}`
                                          : outputName
                                            ? ` · ${outputName}`
                                            : ''}
                                      </p>
                                    </div>
                                  </div>
                                  {isActiveJob ? (
                                    <span className="text-xs font-bold text-primary tabular-nums shrink-0">
                                      {pct}%
                                    </span>
                                  ) : (
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      <span className="text-[10px] text-muted-foreground">
                                        {formatRelativeDate(job.updated_at)}
                                      </span>
                                      <button
                                        type="button"
                                        aria-label="Descartar tarea"
                                        title="Descartar tarea"
                                        disabled={isCancelling}
                                        onClick={() => void handleDismissJob(job.id)}
                                        className="p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-50"
                                      >
                                        {isCancelling ? (
                                          <Loader2 className="w-3 h-3 animate-spin" />
                                        ) : (
                                          <X className="w-3 h-3" />
                                        )}
                                      </button>
                                    </div>
                                  )}
                                </div>

                                {isActiveJob && (
                                  <>
                                    <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                                      <div
                                        className="h-full bg-primary rounded-full transition-all duration-300"
                                        style={{ width: `${Math.max(4, pct)}%` }}
                                      />
                                    </div>
                                    <div className="flex justify-end">
                                      <button
                                        type="button"
                                        disabled={isCancelling}
                                        onClick={() => void handleCancelJob(job.id)}
                                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                                      >
                                        {isCancelling ? (
                                          <Loader2 className="w-3 h-3 animate-spin" />
                                        ) : (
                                          <Ban className="w-3 h-3" />
                                        )}
                                        Cancelar
                                      </button>
                                    </div>
                                  </>
                                )}

                                {displayError && (
                                  <p className="text-[11px] text-destructive pl-6 line-clamp-2">
                                    {displayError}
                                  </p>
                                )}

                                {job.status === 'completed' && (outputNodeId || folderUrl) && (
                                  <div className="flex items-center gap-2 pl-6">
                                    {outputNodeId && (
                                      <button
                                        type="button"
                                        onClick={() => void handleOpenJobOutput(outputNodeId)}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border bg-background hover:bg-accent text-[11px] font-medium"
                                      >
                                        <ExternalLink className="w-3 h-3" /> Abrir
                                      </button>
                                    )}
                                    {folderUrl && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setCenterOpen(false);
                                          navigate(folderUrl);
                                        }}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border bg-background hover:bg-accent text-[11px] font-medium"
                                      >
                                        <FolderOpen className="w-3 h-3" /> Carpeta
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </>
                      )}
                    </div>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </div>

            {/* User Profile Menu */}
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className="flex items-center gap-2 p-1 md:pl-1.5 md:pr-2.5 rounded-full border hover:bg-accent transition-colors shrink-0"
                >
                  <div className="w-7 h-7 rounded-full bg-primary/15 text-primary flex items-center justify-center text-xs font-bold shrink-0">
                    {user?.name?.charAt(0).toUpperCase() || 'U'}
                  </div>
                  <span className="hidden md:inline text-xs font-medium max-w-[120px] truncate">
                    {user?.name}
                  </span>
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  sideOffset={8}
                  align="end"
                  className="z-50 w-56 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
                >
                  <div className="px-3 py-2 border-b mb-1">
                    <p className="font-semibold truncate">{user?.name}</p>
                    <p className="text-muted-foreground truncate">{user?.email}</p>
                  </div>
                  <DropdownMenu.Item
                    onSelect={() => setProfileOpen(true)}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
                  >
                    <UserIcon className="w-3.5 h-3.5" />
                    <span>Mi perfil</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => navigate('/settings/security')}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Seguridad y 2FA</span>
                  </DropdownMenu.Item>
                  {user?.role === 'admin' && (
                    <DropdownMenu.Item
                      onSelect={() => navigate('/admin')}
                      className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
                    >
                      <Settings className="w-3.5 h-3.5" />
                      <span>Administración</span>
                    </DropdownMenu.Item>
                  )}
                  <DropdownMenu.Separator className="my-1 h-px bg-border" />
                  <DropdownMenu.Item
                    onSelect={handleLogout}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent text-destructive focus:outline-none"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Cerrar sesión</span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </header>

        {/* 2FA Setup Required Banner */}
        {requires2FASetup && !user?.totp_enabled && location.pathname !== '/settings/security' && (
          <div className="bg-amber-500/10 border-b border-amber-500/25 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs shrink-0">
            <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300 font-medium">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-500" />
              <span>
                Tu cuenta requiere activar la autenticación en dos pasos (2FA) para cumplir con la política de seguridad.
              </span>
            </div>
            <button
              type="button"
              onClick={() => navigate('/settings/security')}
              className="px-3 py-1 rounded-lg bg-amber-600 text-white font-semibold hover:bg-amber-700 transition-colors"
            >
              Configurar 2FA ahora
            </button>
          </div>
        )}

        {/* View Content */}
        <main className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {children({
            personalSpaceId: personalSpace?.id,
            activeSpaceId: targetSpaceId,
            activeFolderId: targetParentId,
            createFolderOpen,
            setCreateFolderOpen,
            triggerFileUpload: () => fileInputRef.current?.click(),
            triggerMediaUpload: () => mediaInputRef.current?.click(),
            triggerFolderUpload: () => folderInputRef.current?.click(),
            openNewDocument: (docType) => setNewDocType(docType),
          })}
        </main>
      </div>

      {/* Global Overlays */}
      <SearchModal
        open={searchOpen}
        onOpenChange={setSearchOpen}
        onSelectNode={handleSearchSelectNode}
      />
      <ProfileModal open={profileOpen} onOpenChange={setProfileOpen} />
      <NewDocumentModal
        open={newDocType !== null}
        onOpenChange={(o) => {
          if (!o) setNewDocType(null);
        }}
        docType={newDocType ?? 'markdown'}
        spaceId={targetSpaceId}
        parentId={targetParentId ?? null}
        onCreated={(created) => {
          setPreviewInitialMode('edit');
          setJobPreviewNode(created);
        }}
      />
      <TemplateGalleryModal
        open={templateGalleryOpen}
        onOpenChange={setTemplateGalleryOpen}
        spaceId={targetSpaceId}
        parentId={targetParentId ?? null}
        onCreated={(created) => {
          setPreviewInitialMode('edit');
          setJobPreviewNode(created);
        }}
      />
      <ShareModal
        node={shareModalNode}
        onOpenChange={(open) => {
          if (!open) setShareModalNode(null);
        }}
      />
      <UploadManager />
      <LightboxModal
        node={jobPreviewNode}
        files={jobPreviewNode ? [jobPreviewNode] : []}
        initialMode={previewInitialMode}
        onSelectNode={(n) => setJobPreviewNode(n)}
        onShareNode={(n) => setShareModalNode(n)}
        onClose={() => {
          setJobPreviewNode(null);
          setPreviewInitialMode('view');
        }}
      />
    </div>
  );
};
