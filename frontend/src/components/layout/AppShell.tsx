import React, { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Popover from '@radix-ui/react-popover';
import {
  Bell,
  Clock,
  Cloud,
  FolderPlus,
  HardDrive,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
  Shield,
  Star,
  Sun,
  Trash2,
  Upload,
  UploadCloud,
  User as UserIcon,
  Users,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatBytes } from '@/lib/format';
import { extractFilesFromInputList } from '@/lib/uploadTraversal';
import { useAuthStore } from '@/stores/authStore';
import { useThemeStore } from '@/stores/themeStore';
import { useUploadStore } from '@/stores/uploadStore';
import { useJobStore } from '@/stores/jobStore';
import { useUploadQueue } from '@/hooks/useUploadQueue';
import { useEventStream } from '@/hooks/useEventStream';
import { SearchModal } from '@/components/modals/SearchModal';
import { ProfileModal } from '@/components/modals/ProfileModal';
import { UploadManager } from '@/components/upload/UploadManager';
import type { DriveNode } from '@/types/api';

interface AppShellProps {
  children: (ctx: {
    personalSpaceId?: string;
    activeSpaceId?: string;
    activeFolderId?: string | null;
    createFolderOpen: boolean;
    setCreateFolderOpen: (open: boolean) => void;
    triggerFileUpload: () => void;
    triggerFolderUpload: () => void;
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
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const clearAuth = useAuthStore((s) => s.clearAuth);

  const { mode: themeMode, cycleMode } = useThemeStore();
  const enqueue = useUploadStore((s) => s.enqueue);
  const { jobs, unreadCount, setJobs, markRead } = useJobStore();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [createFolderOpen, setCreateFolderOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  useUploadQueue();
  useEventStream(Boolean(user));

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
    enabled: Boolean(user),
  });

  const jobsQuery = useQuery({
    queryKey: ['jobs'],
    queryFn: () => api.listJobs({ limit: 25 }),
    enabled: Boolean(user),
  });

  useEffect(() => {
    if (jobsQuery.data?.items) {
      setJobs(jobsQuery.data.items);
    }
  }, [jobsQuery.data, setJobs]);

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

  const quotaUsed = user?.storage_used_bytes ?? 0;
  const quotaMax = user?.storage_quota_bytes;
  const quotaPct =
    quotaMax && quotaMax > 0
      ? Math.min(100, Math.round((quotaUsed / quotaMax) * 100))
      : 0;

  const navItems = [
    { to: '/drive', label: 'Mi Unidad', icon: HardDrive, exact: true },
    { to: '/spaces', label: 'Espacios', icon: Users, exact: false },
    { to: '/shared', label: 'Compartido conmigo', icon: Cloud, exact: true },
    { to: '/recent', label: 'Recientes', icon: Clock, exact: true },
    { to: '/starred', label: 'Destacados', icon: Star, exact: true },
    { to: '/trash', label: 'Papelera', icon: Trash2, exact: true },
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
              className="z-50 w-52 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl text-xs"
            >
              <DropdownMenu.Item
                onSelect={() => {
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
                onSelect={() => fileInputRef.current?.click()}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <Upload className="w-4 h-4 text-primary" />
                <span>Subir archivo</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => folderInputRef.current?.click()}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-accent focus:outline-none"
              >
                <UploadCloud className="w-4 h-4 text-indigo-500" />
                <span>Subir carpeta</span>
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto px-2.5 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = item.exact
            ? location.pathname === item.to
            : location.pathname.startsWith(item.to);
          return (
            <NavLink
              key={item.to}
              to={item.to}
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

        {user?.role === 'admin' && (
          <div className="pt-3 mt-3 border-t">
            <NavLink
              to="/admin"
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

      {/* Storage Quota Bar */}
      {!collapsed && (
        <div className="p-4 border-t bg-muted/20 space-y-2 shrink-0">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-muted-foreground">Almacenamiento</span>
            {quotaMax && quotaMax > 0 && (
              <span className="text-[11px] font-semibold">{quotaPct}%</span>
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
        </div>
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
        <header className="h-16 border-b bg-card/50 backdrop-blur-sm px-4 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 rounded-xl hover:bg-accent"
              aria-label="Abrir menú"
            >
              <Menu className="w-5 h-5" />
            </button>
          </div>

          {/* Centered Ctrl+K Search Trigger */}
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="flex-1 max-w-xl flex items-center justify-between gap-3 px-4 py-2 rounded-2xl border bg-muted/50 hover:bg-muted text-muted-foreground text-sm transition-colors"
          >
            <span className="flex items-center gap-2.5 truncate">
              <Search className="w-4 h-4 shrink-0" />
              <span className="truncate">Buscar en NexDrive...</span>
            </span>
            <kbd className="hidden sm:inline-flex items-center gap-0.5 px-2 py-0.5 text-[11px] font-mono rounded-md border bg-background">
              Ctrl K
            </kbd>
          </button>

          {/* Right Controls */}
          <div className="flex items-center gap-1.5">
            {/* Theme Switcher */}
            <button
              type="button"
              onClick={cycleMode}
              title={`Tema: ${themeMode === 'light' ? 'Claro' : themeMode === 'dark' ? 'Oscuro' : 'Sistema'}`}
              className="p-2 rounded-xl hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
            >
              {themeMode === 'light' ? (
                <Sun className="w-4 h-4" />
              ) : themeMode === 'dark' ? (
                <Moon className="w-4 h-4" />
              ) : (
                <Monitor className="w-4 h-4" />
              )}
            </button>

            {/* Jobs & Notifications Popover */}
            <Popover.Root
              onOpenChange={(o) => {
                if (o) markRead();
              }}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  title="Trabajos y notificaciones"
                  className="relative p-2 rounded-xl hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                >
                  <Bell className="w-4 h-4" />
                  {unreadCount > 0 && (
                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-primary" />
                  )}
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  sideOffset={8}
                  align="end"
                  className="z-50 w-80 rounded-2xl border bg-popover text-popover-foreground shadow-2xl p-3 space-y-2"
                >
                  <div className="flex items-center justify-between px-1">
                    <span className="text-xs font-semibold">Trabajos en segundo plano</span>
                    <span className="text-[11px] text-muted-foreground">
                      {jobs.length} recientes
                    </span>
                  </div>
                  <div className="max-h-72 overflow-y-auto divide-y">
                    {jobs.length === 0 ? (
                      <p className="py-6 text-center text-xs text-muted-foreground">
                        Sin trabajos activos o recientes
                      </p>
                    ) : (
                      jobs.map((job) => (
                        <div key={job.id} className="py-2.5 px-1 space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium truncate">{job.type}</span>
                            <span className="capitalize text-[11px] px-1.5 py-0.5 rounded bg-muted">
                              {job.status}
                            </span>
                          </div>
                          {(job.status === 'queued' || job.status === 'running') && (
                            <div className="flex items-center gap-2">
                              <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden">
                                <div
                                  className="h-full bg-primary transition-all"
                                  style={{ width: `${job.progress}%` }}
                                />
                              </div>
                              <button
                                type="button"
                                onClick={() => void api.cancelJob(job.id)}
                                className="text-[11px] text-destructive hover:underline"
                              >
                                Cancelar
                              </button>
                            </div>
                          )}
                          {job.error && (
                            <p className="text-[11px] text-destructive truncate">{job.error}</p>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            {/* User Profile Menu */}
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className="flex items-center gap-2 pl-1.5 pr-2.5 py-1 rounded-full border hover:bg-accent transition-colors"
                >
                  <div className="w-7 h-7 rounded-full bg-primary/15 text-primary flex items-center justify-center text-xs font-bold">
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

        {/* View Content */}
        <main className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {children({
            personalSpaceId: personalSpace?.id,
            activeSpaceId: targetSpaceId,
            activeFolderId: targetParentId,
            createFolderOpen,
            setCreateFolderOpen,
            triggerFileUpload: () => fileInputRef.current?.click(),
            triggerFolderUpload: () => folderInputRef.current?.click(),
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
      <UploadManager />
    </div>
  );
};
