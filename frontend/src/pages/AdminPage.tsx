import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Ban,
  CheckCircle2,
  Cpu,
  Database,
  Download,
  FileCode2,
  Files,
  FileText,
  Folder,
  HardDrive,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatBytes, formatRelativeDate } from '@/lib/format';
import { getJobTypeLabel } from '@/lib/jobHelpers';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { AppShell } from '@/components/layout/AppShell';
import { Dialog } from '@/components/ui/Dialog';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { AdminSecurityTab } from '@/components/admin/AdminSecurityTab';
import { AdminOAuthSection } from '@/components/admin/AdminOAuthSection';
import { SudoModal } from '@/components/security/SudoModal';
import { PasswordStrengthMeter } from '@/components/security/PasswordStrengthMeter';
import { evaluatePasswordStrength } from '@/lib/passwordPolicy';
import { isSudoRequiredError } from '@/api/client';
import type { BgRemoverProfile, BgRemoverStatus, User } from '@/types/api';

function formatUptime(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m ${s % 60}s`;
}

const POSITIVE_SERVICE_STATUSES = new Set([
  'ok',
  'ready',
  'healthy',
  'online',
  'connected',
  'active',
  'configured',
  'enabled',
  'up',
]);

function isPositiveStatus(status: string | undefined): boolean {
  return POSITIVE_SERVICE_STATUSES.has((status || '').toLowerCase());
}

function getJobStatusLabel(status: string): string {
  switch (status) {
    case 'completed':
      return 'Completada';
    case 'failed':
      return 'Fallida';
    case 'running':
      return 'En curso';
    case 'queued':
      return 'En cola';
    case 'cancelled':
      return 'Cancelada';
    default:
      return status;
  }
}

function statusPillClass(status: string | undefined): string {
  const s = (status || '').toLowerCase();
  if (POSITIVE_SERVICE_STATUSES.has(s) || s === 'lista' || s === 'activo' || s === 'configurado') {
    return 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400';
  }
  if (s === 'sleeping' || s === 'suspendida') {
    return 'bg-sky-500/15 text-sky-600 dark:text-sky-400';
  }
  if (
    s === 'disabled' ||
    s === 'none' ||
    s === 'off' ||
    s === 'inactive' ||
    s === 'inactivo' ||
    s === 'desactivado' ||
    s === 'desactivada' ||
    s === 'unavailable'
  ) {
    return 'bg-muted text-muted-foreground';
  }
  return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
}

function getServiceBadgeInfo(
  service: 'PostgreSQL' | 'Redis' | 'Collabora' | 'Gotenberg' | 'ClamAV' | 'OCR' | 'IA Fondo',
  status: string | undefined
): { label: string; cls: string } {
  const s = (status || '').toLowerCase();
  if (service === 'PostgreSQL' || service === 'Redis') {
    const active = isPositiveStatus(s);
    return {
      label: active ? 'Activo' : 'Inactivo',
      cls: statusPillClass(active ? 'activo' : 'inactivo'),
    };
  }
  if (service === 'Collabora') {
    if (s === 'ready' || s === 'ok' || s === 'online' || s === 'active') {
      return { label: 'Lista', cls: statusPillClass('lista') };
    }
    if (s === 'sleeping' || s === 'suspended') {
      return { label: 'Suspendida', cls: statusPillClass('suspendida') };
    }
    return { label: 'Desactivada', cls: statusPillClass('desactivada') };
  }
  if (service === 'IA Fondo') {
    if (s === 'ready' || s === 'ok' || s === 'online' || s === 'active') {
      return { label: 'Lista', cls: statusPillClass('lista') };
    }
    if (s === 'sleeping' || s === 'suspended') {
      return { label: 'En reposo', cls: statusPillClass('sleeping') };
    }
    if (s === 'loading' || s === 'starting') {
      return { label: 'Cargando', cls: statusPillClass('loading') };
    }
    if (s === 'unavailable') {
      return { label: 'No disponible', cls: statusPillClass('unavailable') };
    }
    return { label: 'Desactivada', cls: statusPillClass('desactivada') };
  }
  if (service === 'Gotenberg') {
    const configured = isPositiveStatus(s);
    return {
      label: configured ? 'Configurado' : 'Inactivo',
      cls: statusPillClass(configured ? 'configurado' : 'inactivo'),
    };
  }
  const active = isPositiveStatus(s);
  return {
    label: active ? 'Activo' : 'Desactivado',
    cls: statusPillClass(active ? 'activo' : 'desactivado'),
  };
}

function getBgRemoverBadgeInfo(status: BgRemoverStatus | undefined): {
  label: string;
  cls: string;
  dot: string;
} {
  switch (status) {
    case 'ready':
      return {
        label: 'Lista',
        cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
        dot: 'bg-emerald-500',
      };
    case 'sleeping':
      return {
        label: 'En reposo',
        cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
        dot: 'bg-sky-500',
      };
    case 'loading':
      return {
        label: 'Cargando',
        cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
        dot: 'bg-amber-500 animate-pulse',
      };
    case 'unavailable':
      return {
        label: 'No disponible',
        cls: 'bg-destructive/15 text-destructive',
        dot: 'bg-destructive',
      };
    default:
      return {
        label: 'Desactivada',
        cls: 'bg-muted text-muted-foreground',
        dot: 'bg-muted-foreground',
      };
  }
}

function localizeOfficeMessage(message: string): string {
  return message.replace(/Collabora Online is ready\.?/gi, 'Collabora Online lista');
}

export const AdminPage: React.FC = () => {
  const queryClient = useQueryClient();
  const currentUser = useAuthStore((s) => s.user);
  const setSystemStatus = useAuthStore((s) => s.setSystemStatus);
  const systemStatus = useAuthStore((s) => s.systemStatus);

  const [activeTab, setActiveTab] = useState<'overview' | 'security' | 'system'>('overview');
  const [jobStatusFilter, setJobStatusFilter] = useState('');
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [deletingJobId, setDeletingJobId] = useState<string | null>(null);
  const [clearingAdminJobs, setClearingAdminJobs] = useState(false);
  const [downloadingBackup, setDownloadingBackup] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [createUserOpen, setCreateUserOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<User | null>(null);

  // Create user form
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<'user' | 'admin'>('user');
  const [newQuotaGb, setNewQuotaGb] = useState('');

  // Edit user form
  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState<'user' | 'admin'>('user');
  const [editActive, setEditActive] = useState(true);
  const [editQuotaGb, setEditQuotaGb] = useState('');
  const [editPassword, setEditPassword] = useState('');

  // Settings form
  const [regOpen, setRegOpen] = useState(false);
  const [defaultQuotaGb, setDefaultQuotaGb] = useState('0');
  const [chunkMb, setChunkMb] = useState('10');
  const [trashDays, setTrashDays] = useState('30');
  const [savingSettings, setSavingSettings] = useState(false);

  const isAdmin = currentUser?.role === 'admin';

  const statsQuery = useQuery({
    queryKey: ['admin', 'stats'],
    queryFn: () => api.getAdminStats(),
    refetchInterval: 15_000,
    enabled: isAdmin,
  });

  const [officeActionBusy, setOfficeActionBusy] = useState<'wake' | 'sleep' | null>(null);

  const officeStatusQuery = useQuery({
    queryKey: ['office', 'status'],
    queryFn: () => api.getOfficeStatus(),
    refetchInterval: (query) =>
      query.state.data?.status === 'starting' ? 3_000 : 30_000,
    enabled: isAdmin,
  });

  const bgRemoverQuery = useQuery({
    queryKey: ['admin', 'modules', 'bg-remover'],
    queryFn: () => api.getAdminBgRemoverModule(),
    enabled: isAdmin,
    refetchInterval: (query) =>
      query.state.data?.status === 'loading' ? 3_000 : 30_000,
  });

  const [bgDefaultProfile, setBgDefaultProfile] = useState<BgRemoverProfile>('balanced');
  const [bgAutosleepMinutes, setBgAutosleepMinutes] = useState('15');
  const [bgBrowserFallback, setBgBrowserFallback] = useState(false);
  const [bgSaving, setBgSaving] = useState(false);
  const [bgSleeping, setBgSleeping] = useState(false);
  const [bgSudoOpen, setBgSudoOpen] = useState(false);

  useEffect(() => {
    const data = bgRemoverQuery.data;
    if (!data) return;
    setBgDefaultProfile(data.default_profile || 'balanced');
    setBgAutosleepMinutes(String(data.autosleep_minutes ?? 15));
    setBgBrowserFallback(Boolean(data.browser_fallback));
  }, [bgRemoverQuery.data]);

  const capabilities = useCapabilitiesStore();

  const usersQuery = useQuery({
    queryKey: ['admin', 'users', userSearch],
    queryFn: () => api.listAdminUsers({ q: userSearch.trim() || undefined, limit: 100 }),
    enabled: isAdmin,
  });

  const settingsQuery = useQuery({
    queryKey: ['admin', 'settings'],
    queryFn: () => api.getAdminSettings(),
    enabled: isAdmin,
  });

  const systemMetricsQuery = useQuery({
    queryKey: ['admin', 'system-metrics'],
    queryFn: () => api.getAdminSystemMetrics(),
    enabled: isAdmin && activeTab === 'system',
    refetchInterval: activeTab === 'system' ? 10_000 : false,
  });

  const adminJobsQuery = useQuery({
    queryKey: ['admin', 'jobs', jobStatusFilter],
    queryFn: () =>
      api.listAdminJobs({
        status: jobStatusFilter || undefined,
        limit: 50,
      }),
    enabled: isAdmin && activeTab === 'system',
    refetchInterval: activeTab === 'system' ? 10_000 : false,
  });

  useEffect(() => {
    if (settingsQuery.data) {
      setRegOpen(settingsQuery.data.registration_open);
      setDefaultQuotaGb(
        String(
          +(settingsQuery.data.default_quota_bytes / (1024 * 1024 * 1024)).toFixed(2)
        )
      );
      setChunkMb(String(settingsQuery.data.max_upload_chunk_mb));
      setTrashDays(String(settingsQuery.data.trash_retention_days));
    }
  }, [settingsQuery.data]);

  if (!isAdmin) {
    return (
      <AppShell>
        {() => (
          <div className="flex-1 flex items-center justify-center p-6 text-center">
            <div className="space-y-2">
              <Shield className="w-10 h-10 text-destructive mx-auto" />
              <h1 className="text-xl font-bold">Acceso restringido</h1>
              <p className="text-sm text-muted-foreground">
                Solo los administradores pueden acceder a este panel.
              </p>
            </div>
          </div>
        )}
      </AppShell>
    );
  }

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const strength = evaluatePasswordStrength(newPassword, {
      email: newEmail.trim(),
      name: newName.trim(),
      minLength: 12,
    });
    if (!strength.checks.isValid) {
      toast.error(
        'La contraseña debe tener al menos 12 caracteres, incluir 3 tipos de caracteres y no coincidir con el correo o nombre.'
      );
      return;
    }
    try {
      const quotaBytes =
        newQuotaGb.trim() && Number(newQuotaGb) > 0
          ? Math.round(Number(newQuotaGb) * 1024 * 1024 * 1024)
          : null;
      await api.createAdminUser({
        email: newEmail.trim(),
        name: newName.trim(),
        password: newPassword,
        role: newRole,
        storage_quota_bytes: quotaBytes,
      });
      toast.success('Usuario creado');
      setCreateUserOpen(false);
      setNewEmail('');
      setNewName('');
      setNewPassword('');
      setNewRole('user');
      setNewQuotaGb('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'users'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'stats'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al crear usuario');
    }
  };

  const openEditUser = (u: User) => {
    setEditingUser(u);
    setEditName(u.name);
    setEditRole(u.role);
    setEditActive(u.is_active);
    setEditQuotaGb(
      u.storage_quota_bytes && u.storage_quota_bytes > 0
        ? String(+(u.storage_quota_bytes / (1024 * 1024 * 1024)).toFixed(2))
        : ''
    );
    setEditPassword('');
  };

  const handleUpdateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    if (editPassword.trim()) {
      const strength = evaluatePasswordStrength(editPassword, {
        email: editingUser.email,
        name: editName.trim() || editingUser.name,
        minLength: 12,
      });
      if (!strength.checks.isValid) {
        toast.error(
          'La nueva contraseña debe tener al menos 12 caracteres, incluir 3 tipos de caracteres y no coincidir con el correo o nombre.'
        );
        return;
      }
    }
    try {
      const quotaBytes =
        editQuotaGb.trim() && Number(editQuotaGb) > 0
          ? Math.round(Number(editQuotaGb) * 1024 * 1024 * 1024)
          : null;
      await api.updateAdminUser(editingUser.id, {
        name: editName.trim(),
        role: editRole,
        is_active: editActive,
        storage_quota_bytes: quotaBytes,
        ...(editPassword.trim() ? { password: editPassword.trim() } : {}),
      });
      toast.success('Usuario actualizado');
      setEditingUser(null);
      await queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al actualizar usuario');
    }
  };

  const handleDeleteUser = async (u: User) => {
    if (!window.confirm(`¿Eliminar al usuario "${u.email}" y todos sus archivos personales?`)) {
      return;
    }
    try {
      await api.deleteAdminUser(u.id);
      toast.success('Usuario eliminado');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'users'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'stats'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al eliminar usuario');
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const updated = await api.updateAdminSettings({
        registration_open: regOpen,
        default_quota_bytes: Math.max(
          0,
          Math.round((Number(defaultQuotaGb) || 0) * 1024 * 1024 * 1024)
        ),
        max_upload_chunk_mb: Math.min(100, Math.max(1, Number(chunkMb) || 10)),
        trash_retention_days: Math.max(1, Number(trashDays) || 30),
      });
      if (systemStatus) {
        setSystemStatus({
          ...systemStatus,
          registration_open: updated.registration_open,
          max_upload_chunk_mb: updated.max_upload_chunk_mb,
        });
      }
      toast.success('Configuración global guardada');
      await queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al guardar ajustes');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRetryJob = async (jobId: string) => {
    setRetryingJobId(jobId);
    try {
      await api.retryAdminJob(jobId);
      toast.success('Trabajo reencolado para reintento');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-metrics'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'system-metrics'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo reintentar el trabajo');
    } finally {
      setRetryingJobId(null);
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    setDeletingJobId(jobId);
    try {
      await api.deleteAdminJob(jobId);
      toast.success('Tarea eliminada');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-metrics'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'system-metrics'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo eliminar la tarea');
    } finally {
      setDeletingJobId(null);
    }
  };

  const handleClearAdminCompletedJobs = async () => {
    setClearingAdminJobs(true);
    try {
      const res = await api.clearAdminCompletedJobs();
      const deleted = res?.deleted ?? 0;
      toast.success(
        deleted === 1
          ? '1 tarea completada eliminada'
          : `${deleted} tareas completadas eliminadas`
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-metrics'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'system-metrics'] }),
      ]);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudieron limpiar las tareas completadas'
      );
    } finally {
      setClearingAdminJobs(false);
    }
  };

  const handleDownloadBackup = async () => {
    setDownloadingBackup(true);
    try {
      await api.downloadAdminBackup();
      toast.success('Copia de seguridad de la base de datos descargada');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo descargar la copia de seguridad'
      );
    } finally {
      setDownloadingBackup(false);
    }
  };

  const handleSaveBgRemoverSettings = async () => {
    setBgSaving(true);
    try {
      const updated = await api.updateAdminBgRemoverModule({
        default_profile: bgDefaultProfile,
        autosleep_minutes: Math.max(0, Math.floor(Number(bgAutosleepMinutes) || 0)),
        browser_fallback: bgBrowserFallback,
      });
      queryClient.setQueryData(['admin', 'modules', 'bg-remover'], updated);
      toast.success('Configuración de Eliminación de fondo IA guardada');
      await capabilities.fetchCapabilities();
    } catch (err) {
      if (isSudoRequiredError(err)) {
        setBgSudoOpen(true);
        return;
      }
      toast.error(
        err instanceof Error
          ? err.message
          : 'Error al guardar la configuración de IA de fondo'
      );
    } finally {
      setBgSaving(false);
    }
  };

  const handleSleepBgRemover = async () => {
    setBgSleeping(true);
    try {
      const updated = await api.sleepAdminBgRemover();
      queryClient.setQueryData(['admin', 'modules', 'bg-remover'], updated);
      toast.success('RAM del microservicio de fondo liberada');
      await capabilities.fetchCapabilities();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : 'No se pudo liberar la RAM del microservicio'
      );
    } finally {
      setBgSleeping(false);
    }
  };

  const stats = statsQuery.data;
  const officeStatus = officeStatusQuery.data;
  const bgRemoverData = bgRemoverQuery.data;
  const bgBadge = getBgRemoverBadgeInfo(bgRemoverData?.status ?? capabilities.bgRemoverStatus);
  const users = usersQuery.data?.items ?? [];
  const metrics = systemMetricsQuery.data;
  const adminJobs = adminJobsQuery.data?.items ?? [];
  const diskPct =
    metrics && metrics.disk_total_bytes > 0
      ? Math.min(100, Math.round((metrics.disk_used_bytes / metrics.disk_total_bytes) * 100))
      : 0;

  const officeBadge = (() => {
    const st = officeStatus?.status ?? (capabilities.officeEnabled ? (capabilities.officeReady ? 'ready' : 'starting') : 'disabled');
    if (st === 'ready') {
      return {
        label: 'Activa y lista',
        cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
        dot: 'bg-emerald-500',
      };
    }
    if (st === 'sleeping') {
      return {
        label: 'En suspensión · 0 MB RAM',
        cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
        dot: 'bg-sky-500',
      };
    }
    if (st === 'starting') {
      return {
        label: 'Iniciando...',
        cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
        dot: 'bg-amber-500 animate-pulse',
      };
    }
    if (st === 'unavailable') {
      return {
        label: 'No disponible',
        cls: 'bg-destructive/15 text-destructive',
        dot: 'bg-destructive',
      };
    }
    return {
      label: 'Desactivada en docker-compose.yml',
      cls: 'bg-muted text-muted-foreground',
      dot: 'bg-muted-foreground',
    };
  })();

  return (
    <AppShell>
      {() => (
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold tracking-tight">Panel de Administración</h1>
              <p className="text-sm text-muted-foreground">
                Métricas de la instancia, gestión de usuarios, configuración y seguridad.
              </p>
            </div>

            <div className="inline-flex flex-wrap rounded-xl border p-1 bg-muted/40 text-xs">
              <button
                type="button"
                data-testid="admin-tab-overview"
                onClick={() => setActiveTab('overview')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg font-medium transition-colors ${
                  activeTab === 'overview'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                Resumen y Usuarios
              </button>
              <button
                type="button"
                data-testid="admin-tab-security"
                onClick={() => setActiveTab('security')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg font-medium transition-colors ${
                  activeTab === 'security'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Seguridad y Auditoría
              </button>
              <button
                type="button"
                data-testid="admin-tab-system"
                onClick={() => setActiveTab('system')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg font-medium transition-colors ${
                  activeTab === 'system'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Server className="w-3.5 h-3.5" />
                Cola de tareas y Sistema
              </button>
            </div>
          </div>

          {activeTab === 'security' ? (
            <AdminSecurityTab />
          ) : activeTab === 'system' ? (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">
                  Supervisión en vivo de recursos del servidor, estado de servicios y cola de tareas
                  en segundo plano.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      void systemMetricsQuery.refetch();
                      void adminJobsQuery.refetch();
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        systemMetricsQuery.isFetching || adminJobsQuery.isFetching
                          ? 'animate-spin'
                          : ''
                      }`}
                    />
                    Actualizar
                  </button>
                  <button
                    type="button"
                    data-testid="admin-download-backup"
                    disabled={downloadingBackup}
                    onClick={() => void handleDownloadBackup()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
                  >
                    {downloadingBackup ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    Descargar copia de seguridad BD
                  </button>
                </div>
              </div>

              {/* System Metrics Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3.5">
                <div className="rounded-2xl border bg-card p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Memoria Go</span>
                    <Cpu className="w-4 h-4 text-primary" />
                  </div>
                  <p className="text-xl font-bold">
                    {metrics ? formatBytes(metrics.memory_alloc_bytes) : '—'}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Sistema: {metrics ? formatBytes(metrics.memory_sys_bytes) : '—'}
                  </p>
                </div>

                <div className="rounded-2xl border bg-card p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Goroutines</span>
                    <Activity className="w-4 h-4 text-sky-500" />
                  </div>
                  <p className="text-2xl font-bold">{metrics?.num_goroutine ?? '—'}</p>
                  <p className="text-[11px] text-muted-foreground truncate">
                    {metrics?.go_version || '—'} ·{' '}
                    {metrics ? formatUptime(metrics.uptime_seconds) : '—'}
                  </p>
                </div>

                <div className="rounded-2xl border bg-card p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Base de datos</span>
                    <Database className="w-4 h-4 text-indigo-500" />
                  </div>
                  <p className="text-lg font-bold">
                    {metrics
                      ? getServiceBadgeInfo('PostgreSQL', metrics.db_status).label
                      : '—'}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {metrics ? `${metrics.db_connections} conexiones activas` : '—'}
                  </p>
                </div>

                <div className="rounded-2xl border bg-card p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Redis</span>
                    <Server className="w-4 h-4 text-emerald-500" />
                  </div>
                  <p className="text-lg font-bold">
                    {metrics
                      ? getServiceBadgeInfo('Redis', metrics.redis_status).label
                      : '—'}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {metrics && metrics.redis_memory_bytes > 0
                      ? formatBytes(metrics.redis_memory_bytes)
                      : 'Caché / cola'}
                  </p>
                </div>

                <div className="rounded-2xl border bg-card p-4 space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Disco libre / total</span>
                    <HardDrive className="w-4 h-4 text-amber-500" />
                  </div>
                  <p className="text-sm font-bold leading-snug">
                    {metrics ? formatBytes(metrics.disk_free_bytes) : '—'}{' '}
                    <span className="text-xs font-normal text-muted-foreground">
                      / {metrics ? formatBytes(metrics.disk_total_bytes) : '—'}
                    </span>
                  </p>
                  <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                    <div
                      className={`h-full rounded-full ${
                        diskPct > 90 ? 'bg-destructive' : 'bg-primary'
                      }`}
                      style={{ width: `${diskPct}%` }}
                    />
                  </div>
                </div>

                <div className="rounded-2xl border bg-card p-4 space-y-1">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Trabajos activos</span>
                    <Activity className="w-4 h-4 text-rose-500" />
                  </div>
                  <p className="text-2xl font-bold">
                    {metrics ? metrics.jobs_running + metrics.jobs_pending : '—'}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {metrics
                      ? `${metrics.jobs_pending} en cola · ${metrics.jobs_failed} fallidos`
                      : '—'}
                  </p>
                </div>
              </div>

              {/* Auxiliary Services Status */}
              {metrics && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground font-medium mr-1">Servicios:</span>
                  {(
                    [
                      { name: 'PostgreSQL', status: metrics.db_status },
                      { name: 'Redis', status: metrics.redis_status },
                      {
                        name: 'Collabora',
                        status:
                          officeStatus?.status ??
                          (capabilities.officeEnabled
                            ? capabilities.officeReady
                              ? 'ready'
                              : 'sleeping'
                            : 'disabled'),
                      },
                      { name: 'Gotenberg', status: metrics.gotenberg_status },
                      { name: 'ClamAV', status: metrics.clamav_status },
                      { name: 'OCR', status: metrics.ocr_status },
                      {
                        name: 'IA Fondo',
                        status:
                          metrics.bg_remover_status ??
                          bgRemoverData?.status ??
                          capabilities.bgRemoverStatus,
                      },
                    ] as const
                  ).map((svc) => {
                    const info = getServiceBadgeInfo(svc.name, svc.status);
                    return (
                      <span
                        key={svc.name}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${info.cls}`}
                      >
                        <span>
                          {svc.name}: {info.label}
                        </span>
                      </span>
                    );
                  })}
                </div>
              )}

              {/* Admin Jobs Queue Table */}
              <section className="rounded-2xl border bg-card overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b">
                  <h2 className="font-semibold text-base flex items-center gap-2">
                    <Activity className="w-4 h-4 text-primary" /> Cola de tareas
                  </h2>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="admin-clear-completed-jobs"
                      disabled={clearingAdminJobs}
                      onClick={() => void handleClearAdminCompletedJobs()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50"
                    >
                      {clearingAdminJobs ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                      Limpiar completadas
                    </button>
                    <select
                      value={jobStatusFilter}
                      onChange={(e) => setJobStatusFilter(e.target.value)}
                      aria-label="Filtrar trabajos por estado"
                      className="px-3 py-1.5 rounded-xl border bg-background text-xs"
                    >
                      <option value="">Todos los estados</option>
                      <option value="queued">En cola</option>
                      <option value="running">En curso</option>
                      <option value="completed">Completada</option>
                      <option value="failed">Fallida</option>
                      <option value="cancelled">Cancelada</option>
                    </select>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/40 text-muted-foreground border-b">
                      <tr>
                        <th className="text-left px-4 py-2.5 font-medium">Tipo</th>
                        <th className="text-left px-4 py-2.5 font-medium">Estado</th>
                        <th className="text-left px-4 py-2.5 font-medium">Progreso</th>
                        <th className="text-left px-4 py-2.5 font-medium">Actualizado</th>
                        <th className="text-left px-4 py-2.5 font-medium">Detalle</th>
                        <th className="text-right px-4 py-2.5 font-medium">Acción</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {adminJobsQuery.isLoading ? (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-muted-foreground">
                            Cargando cola de tareas...
                          </td>
                        </tr>
                      ) : adminJobs.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-muted-foreground">
                            No hay tareas registradas para este filtro.
                          </td>
                        </tr>
                      ) : (
                        adminJobs.map((job) => {
                          const detailText =
                            job.detail_summary ||
                            (job.output_node_name ? `Salida: ${job.output_node_name}` : '');
                          return (
                            <tr key={job.id} className="hover:bg-accent/30">
                              <td className="px-4 py-3 font-medium">
                                {job.input_node_name ? (
                                  <>
                                    <p className="truncate max-w-[260px]">
                                      {job.input_node_name}
                                      {job.target_format
                                        ? ` → ${job.target_format.toUpperCase()}`
                                        : ''}
                                    </p>
                                    <p className="text-[10px] font-normal text-muted-foreground">
                                      {getJobTypeLabel(job.type)} · {job.id.slice(0, 8)}
                                    </p>
                                  </>
                                ) : (
                                  <>
                                    {getJobTypeLabel(job.type)}
                                    <p className="font-mono text-[10px] text-muted-foreground">
                                      {job.id.slice(0, 8)}
                                    </p>
                                  </>
                                )}
                              </td>
                              <td className="px-4 py-3">
                                <span
                                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                                    job.status === 'completed'
                                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                      : job.status === 'failed'
                                        ? 'bg-destructive/15 text-destructive'
                                        : job.status === 'running'
                                          ? 'bg-primary/15 text-primary'
                                          : 'bg-muted text-muted-foreground'
                                  }`}
                                >
                                  {job.status === 'completed' && (
                                    <CheckCircle2 className="w-3 h-3" />
                                  )}
                                  {job.status === 'failed' && <XCircle className="w-3 h-3" />}
                                  {job.status === 'running' && (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  )}
                                  {job.status === 'cancelled' && <Ban className="w-3 h-3" />}
                                  {getJobStatusLabel(job.status)}
                                </span>
                              </td>
                              <td className="px-4 py-3 tabular-nums">{job.progress ?? 0}%</td>
                              <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">
                                {formatRelativeDate(job.updated_at)}
                              </td>
                              <td className="px-4 py-3 max-w-[260px]">
                                {job.status === 'failed' ? (
                                  <p
                                    className="text-destructive truncate"
                                    title={job.error || undefined}
                                  >
                                    {job.error || '—'}
                                  </p>
                                ) : detailText ? (
                                  <p
                                    className="text-muted-foreground truncate"
                                    title={detailText}
                                  >
                                    {detailText}
                                  </p>
                                ) : (
                                  <span className="text-muted-foreground">—</span>
                                )}
                              </td>
                              <td className="px-4 py-3 text-right">
                                {job.status === 'running' ? (
                                  <span className="text-muted-foreground">—</span>
                                ) : (
                                  <div className="inline-flex items-center justify-end gap-1.5">
                                    {job.status === 'failed' && (
                                      <button
                                        type="button"
                                        disabled={retryingJobId === job.id || deletingJobId === job.id}
                                        onClick={() => void handleRetryJob(job.id)}
                                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-medium hover:bg-primary hover:text-primary-foreground transition-colors disabled:opacity-50"
                                      >
                                        {retryingJobId === job.id ? (
                                          <Loader2 className="w-3 h-3 animate-spin" />
                                        ) : (
                                          <RotateCw className="w-3 h-3" />
                                        )}
                                        Reintentar
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={deletingJobId === job.id || retryingJobId === job.id}
                                      onClick={() => void handleDeleteJob(job.id)}
                                      title="Eliminar"
                                      aria-label="Eliminar tarea"
                                      className="inline-flex items-center justify-center p-1.5 rounded-lg border text-muted-foreground hover:text-destructive hover:bg-destructive/10 hover:border-destructive/30 transition-colors disabled:opacity-50"
                                    >
                                      {deletingJobId === job.id ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <Trash2 className="w-3.5 h-3.5" />
                                      )}
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          ) : (
            <div className="space-y-8">

          {/* Stats Grid */}
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3.5">
            <div className="rounded-2xl border bg-card p-4 space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Usuarios</span>
                <Users className="w-4 h-4 text-primary" />
              </div>
              <p className="text-2xl font-bold">{stats?.total_users ?? '—'}</p>
              <p className="text-[11px] text-muted-foreground">
                {stats?.active_users ?? 0} activos
              </p>
            </div>
            <div className="rounded-2xl border bg-card p-4 space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Espacios</span>
                <Database className="w-4 h-4 text-indigo-500" />
              </div>
              <p className="text-2xl font-bold">{stats?.total_spaces ?? '—'}</p>
            </div>
            <div className="rounded-2xl border bg-card p-4 space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Archivos</span>
                <Files className="w-4 h-4 text-sky-500" />
              </div>
              <p className="text-2xl font-bold">{stats?.total_files ?? '—'}</p>
            </div>
            <div className="rounded-2xl border bg-card p-4 space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Carpetas</span>
                <Folder className="w-4 h-4 text-amber-500" />
              </div>
              <p className="text-2xl font-bold">{stats?.total_folders ?? '—'}</p>
            </div>
            <div className="rounded-2xl border bg-card p-4 space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Uso total</span>
                <Database className="w-4 h-4 text-emerald-500" />
              </div>
              <p className="text-xl font-bold">
                {stats ? formatBytes(stats.total_storage_used_bytes) : '—'}
              </p>
            </div>
            <div className="rounded-2xl border bg-card p-4 space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Trabajos activos</span>
                <Activity className="w-4 h-4 text-rose-500" />
              </div>
              <p className="text-2xl font-bold">{stats?.active_jobs ?? '—'}</p>
            </div>
          </div>

          {/* Módulos y Estado del Sistema */}
          <section className="rounded-2xl border bg-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold text-base flex items-center gap-2">
                <Cpu className="w-4 h-4 text-primary" /> Módulos y Estado del Sistema
              </h2>
              <button
                type="button"
                onClick={() => {
                  void officeStatusQuery.refetch();
                  void bgRemoverQuery.refetch();
                  void capabilities.fetchCapabilities();
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    officeStatusQuery.isFetching || bgRemoverQuery.isFetching ? 'animate-spin' : ''
                  }`}
                />
                Comprobar estado
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5 gap-3">
              {/* Collabora Online Suite */}
              <div className="rounded-xl border bg-muted/20 p-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-xs font-semibold">
                    <FileText className="w-4 h-4 text-blue-500" />
                    Suite Ofimática (Collabora Online)
                  </span>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${officeBadge.cls}`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${officeBadge.dot}`} />
                  {officeBadge.label}
                </span>
                {officeStatus?.message && (
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    {localizeOfficeMessage(officeStatus.message)}
                  </p>
                )}
                {officeStatus?.autosleep_enabled && (
                  <div className="pt-1 space-y-2">
                    <p className="text-[11px] text-muted-foreground">
                      Auto-Sleep: {officeStatus.idle_shutdown_minutes ?? 20} min sin uso
                      {typeof officeStatus.seconds_until_sleep === 'number' && officeStatus.ready
                        ? ` · Se suspende en ${Math.ceil(officeStatus.seconds_until_sleep / 60)} min`
                        : ''}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {(officeStatus.status === 'sleeping' || !officeStatus.ready) && (
                        <button
                          type="button"
                          disabled={officeActionBusy !== null}
                          onClick={async () => {
                            setOfficeActionBusy('wake');
                            try {
                              await api.wakeOfficeSuite();
                              toast.success('Despertando Collabora Online…');
                              await Promise.all([
                                officeStatusQuery.refetch(),
                                capabilities.fetchCapabilities(),
                              ]);
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : 'No se pudo despertar Collabora Online');
                            } finally {
                              setOfficeActionBusy(null);
                            }
                          }}
                          className="px-2.5 py-1 rounded-lg border bg-background text-[11px] font-medium hover:bg-accent disabled:opacity-50"
                        >
                          {officeActionBusy === 'wake' ? 'Despertando…' : 'Despertar ahora'}
                        </button>
                      )}
                      {officeStatus.ready && (
                        <button
                          type="button"
                          disabled={officeActionBusy !== null}
                          onClick={async () => {
                            setOfficeActionBusy('sleep');
                            try {
                              await api.sleepOfficeSuite(false);
                              toast.success('Collabora Online suspendido (0 MB RAM)');
                              await Promise.all([
                                officeStatusQuery.refetch(),
                                capabilities.fetchCapabilities(),
                              ]);
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : 'No se pudo suspender Collabora Online');
                            } finally {
                              setOfficeActionBusy(null);
                            }
                          }}
                          className="px-2.5 py-1 rounded-lg border bg-background text-[11px] font-medium hover:bg-accent disabled:opacity-50"
                        >
                          {officeActionBusy === 'sleep' ? 'Suspendiendo…' : 'Suspender ahora'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Native Markdown Editor */}
              <div className="rounded-xl border bg-muted/20 p-4 space-y-2">
                <span className="inline-flex items-center gap-2 text-xs font-semibold">
                  <FileCode2 className="w-4 h-4 text-sky-500" />
                  Editor Markdown / Código
                </span>
                <div>
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                    Siempre activo
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  CodeMirror 6 integrado con vista previa GFM segura. Sin dependencia de contenedores extra.
                </p>
              </div>

              {/* Converter */}
              <div className="rounded-xl border bg-muted/20 p-4 space-y-2">
                <span className="inline-flex items-center gap-2 text-xs font-semibold">
                  <RefreshCw className="w-4 h-4 text-indigo-500" />
                  Conversor de archivos
                </span>
                <div>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${
                      capabilities.converterEnabled
                        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        capabilities.converterEnabled ? 'bg-emerald-500' : 'bg-muted-foreground'
                      }`}
                    />
                    {capabilities.converterEnabled ? 'Activo' : 'Desactivado'}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Exportación a PDF y conversión universal (Gotenberg / Pandoc).
                </p>
              </div>

              {/* Antivirus */}
              <div className="rounded-xl border bg-muted/20 p-4 space-y-2">
                <span className="inline-flex items-center gap-2 text-xs font-semibold">
                  <ShieldCheck className="w-4 h-4 text-emerald-500" />
                  Antivirus (ClamAV)
                </span>
                <div>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${
                      capabilities.antivirusEnabled
                        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        capabilities.antivirusEnabled ? 'bg-emerald-500' : 'bg-muted-foreground'
                      }`}
                    />
                    {capabilities.antivirusEnabled
                      ? 'Activo'
                      : 'Desactivado en docker-compose.yml'}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Escaneo automático y cuarentena de archivos infectados.
                </p>
              </div>

              {/* AI Background Removal Module */}
              <div className="rounded-xl border bg-muted/20 p-4 space-y-2.5 md:col-span-2 lg:col-span-2 2xl:col-span-1">
                <span className="inline-flex items-center gap-2 text-xs font-semibold">
                  <Sparkles className="w-4 h-4 text-primary" />
                  Eliminación de fondo con IA
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${bgBadge.cls}`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${bgBadge.dot}`} />
                    {bgBadge.label}
                  </span>
                  {typeof bgRemoverData?.rss_mb === 'number' && bgRemoverData.rss_mb > 0 && (
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      RAM: {Math.round(bgRemoverData.rss_mb)} MB
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 2xl:grid-cols-1 gap-2.5 text-[11px] pt-0.5">
                  <div>
                    <label className="block text-muted-foreground mb-0.5">
                      Modelo por defecto
                    </label>
                    <select
                      aria-label="Modelo por defecto IA de fondo"
                      value={bgDefaultProfile}
                      onChange={(e) => setBgDefaultProfile(e.target.value as BgRemoverProfile)}
                      className="w-full rounded-lg border bg-background px-2 py-1.5 text-xs"
                    >
                      <option value="balanced">Automático (Equilibrado)</option>
                      <option value="portrait">Retratos y cabello</option>
                      <option value="product">Productos y objetos</option>
                      <option value="anime">Ilustración / Anime</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-muted-foreground mb-0.5">
                      Auto-Sleep (min)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={240}
                      aria-label="Auto-Sleep minutos IA de fondo"
                      value={bgAutosleepMinutes}
                      onChange={(e) => setBgAutosleepMinutes(e.target.value)}
                      className="w-full rounded-lg border bg-background px-2 py-1.5 text-xs"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-0.5 sm:col-span-2 2xl:col-span-1">
                    <span className="text-muted-foreground">Fallback local en navegador</span>
                    <ToggleSwitch
                      size="sm"
                      checked={bgBrowserFallback}
                      onCheckedChange={setBgBrowserFallback}
                      aria-label="Fallback local en navegador"
                    />
                  </div>

                  <div className="flex flex-wrap gap-2 pt-1 sm:col-span-2 2xl:col-span-1">
                    <button
                      type="button"
                      disabled={bgSaving}
                      onClick={() => void handleSaveBgRemoverSettings()}
                      className="flex-1 inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-[11px] font-medium hover:opacity-95 disabled:opacity-50 whitespace-nowrap"
                    >
                      {bgSaving && <Loader2 className="w-3 h-3 animate-spin" />}
                      Guardar configuración
                    </button>
                    <button
                      type="button"
                      disabled={
                        bgSleeping ||
                        (bgRemoverData?.status !== 'ready' && bgRemoverData?.status !== 'loading')
                      }
                      onClick={() => void handleSleepBgRemover()}
                      className="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg border bg-background text-[11px] font-medium hover:bg-accent disabled:opacity-50 whitespace-nowrap"
                    >
                      {bgSleeping && <Loader2 className="w-3 h-3 animate-spin" />}
                      Liberar RAM ahora
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
            {/* Users Table */}
            <section className="xl:col-span-2 rounded-2xl border bg-card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b">
                <h2 className="font-semibold text-base flex items-center gap-2">
                  <Users className="w-4 h-4 text-primary" /> Usuarios
                </h2>
                <div className="flex items-center gap-2">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      value={userSearch}
                      onChange={(e) => setUserSearch(e.target.value)}
                      placeholder="Filtrar usuarios..."
                      className="pl-8 pr-3 py-1.5 rounded-xl border bg-background text-xs w-44"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setCreateUserOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium"
                  >
                    <Plus className="w-3.5 h-3.5" /> Nuevo usuario
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-muted/40 text-muted-foreground border-b">
                    <tr>
                      <th className="text-left px-4 py-2.5 font-medium">Usuario</th>
                      <th className="text-left px-4 py-2.5 font-medium">Rol</th>
                      <th className="text-left px-4 py-2.5 font-medium">2FA</th>
                      <th className="text-left px-4 py-2.5 font-medium">Último acceso</th>
                      <th className="text-left px-4 py-2.5 font-medium">Uso / Cuota</th>
                      <th className="text-left px-4 py-2.5 font-medium">Estado</th>
                      <th className="text-right px-4 py-2.5 font-medium">Acciones</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {usersQuery.isLoading ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-muted-foreground">
                          Cargando usuarios...
                        </td>
                      </tr>
                    ) : (
                      users.map((u) => (
                        <tr key={u.id} className="hover:bg-accent/40">
                          <td className="px-4 py-3">
                            <p className="font-medium">{u.name}</p>
                            <p className="text-muted-foreground">{u.email}</p>
                          </td>
                          <td className="px-4 py-3 capitalize">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                                u.role === 'admin'
                                  ? 'bg-primary/15 text-primary'
                                  : 'bg-muted text-muted-foreground'
                              }`}
                            >
                              {u.role}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                                u.totp_enabled
                                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                  : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {u.totp_enabled ? 'Activo' : 'Pendiente'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">
                            {u.last_login_at ? formatRelativeDate(u.last_login_at) : 'Nunca'}
                          </td>
                          <td className="px-4 py-3">
                            {formatBytes(u.storage_used_bytes)} /{' '}
                            {u.storage_quota_bytes && u.storage_quota_bytes > 0
                              ? formatBytes(u.storage_quota_bytes)
                              : 'Ilimitado'}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                                u.is_active
                                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                  : 'bg-destructive/15 text-destructive'
                              }`}
                            >
                              {u.is_active ? 'Activo' : 'Suspendido'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right space-x-1">
                            <button
                              type="button"
                              onClick={() => openEditUser(u)}
                              className="p-1.5 rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground"
                              title="Editar"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            {u.id !== currentUser?.id && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteUser(u)}
                                className="p-1.5 rounded-lg hover:bg-accent text-muted-foreground hover:text-destructive"
                                title="Eliminar"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* System Settings */}
            <section className="rounded-2xl border bg-card p-5 space-y-4">
              <h2 className="font-semibold text-base flex items-center gap-2">
                <Settings className="w-4 h-4 text-primary" /> Ajustes globales
              </h2>
              <form onSubmit={handleSaveSettings} className="space-y-4 text-xs">
                <div className="flex items-center justify-between gap-3 p-3 rounded-xl border bg-muted/20">
                  <div>
                    <p className="font-medium text-sm">Registro abierto</p>
                    <p className="text-muted-foreground">
                      Permite que nuevos usuarios se registren libremente.
                    </p>
                  </div>
                  <ToggleSwitch
                    size="sm"
                    checked={regOpen}
                    onCheckedChange={setRegOpen}
                    aria-label="Registro abierto"
                  />
                </div>

                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Cuota por defecto (GB, 0 = ilimitado)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.5"
                    value={defaultQuotaGb}
                    onChange={(e) => setDefaultQuotaGb(e.target.value)}
                    className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Tamaño de chunk de subida (MB, 1-100)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={chunkMb}
                    onChange={(e) => setChunkMb(e.target.value)}
                    className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Retención de papelera (días)
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={trashDays}
                    onChange={(e) => setTrashDays(e.target.value)}
                    className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                  />
                </div>

                <button
                  type="submit"
                  disabled={savingSettings}
                  className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-medium"
                >
                  {savingSettings && <Loader2 className="w-4 h-4 animate-spin" />}
                  Guardar configuración
                </button>
              </form>
            </section>
          </div>

          <AdminOAuthSection />

          {/* Create User Modal */}
          <Dialog
            open={createUserOpen}
            onOpenChange={setCreateUserOpen}
            title="Nuevo usuario"
            maxWidthClass="max-w-md"
          >
            <form onSubmit={handleCreateUser} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-muted-foreground mb-1">Nombre</label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block font-medium text-muted-foreground mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block font-medium text-muted-foreground mb-1">
                  Contraseña (mínimo 12 caracteres)
                </label>
                <input
                  type="password"
                  required
                  minLength={12}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                />
                <PasswordStrengthMeter
                  password={newPassword}
                  email={newEmail}
                  name={newName}
                  minLength={12}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-muted-foreground mb-1">Rol</label>
                  <select
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value as 'user' | 'admin')}
                    className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                  >
                    <option value="user">Usuario</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Cuota GB (opcional)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.5"
                    value={newQuotaGb}
                    onChange={(e) => setNewQuotaGb(e.target.value)}
                    placeholder="Ilimitado"
                    className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateUserOpen(false)}
                  className="px-4 py-2 rounded-xl border text-sm font-medium"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium"
                >
                  Crear usuario
                </button>
              </div>
            </form>
          </Dialog>

          {/* Edit User Modal */}
          <Dialog
            open={Boolean(editingUser)}
            onOpenChange={(o) => {
              if (!o) setEditingUser(null);
            }}
            title={`Editar ${editingUser?.email ?? ''}`}
            maxWidthClass="max-w-md"
          >
            <form onSubmit={handleUpdateUser} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-muted-foreground mb-1">Nombre</label>
                <input
                  type="text"
                  required
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-muted-foreground mb-1">Rol</label>
                  <select
                    value={editRole}
                    onChange={(e) => setEditRole(e.target.value as 'user' | 'admin')}
                    className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                  >
                    <option value="user">Usuario</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Cuota GB (vacío = ilimitado)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.5"
                    value={editQuotaGb}
                    onChange={(e) => setEditQuotaGb(e.target.value)}
                    className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                  />
                </div>
              </div>
              <div>
                <label className="block font-medium text-muted-foreground mb-1">
                  Nueva contraseña (opcional, mínimo 12 caracteres)
                </label>
                <input
                  type="password"
                  minLength={12}
                  value={editPassword}
                  onChange={(e) => setEditPassword(e.target.value)}
                  placeholder="Dejar vacío para no cambiar"
                  className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
                />
                {editPassword.length > 0 && (
                  <PasswordStrengthMeter
                    password={editPassword}
                    email={editingUser?.email}
                    name={editName || editingUser?.name}
                    minLength={12}
                  />
                )}
              </div>
              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-sm font-medium">Cuenta activa</span>
                <ToggleSwitch
                  size="sm"
                  checked={editActive}
                  onCheckedChange={setEditActive}
                  aria-label="Cuenta activa"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="px-4 py-2 rounded-xl border text-sm font-medium"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium"
                >
                  Guardar cambios
                </button>
              </div>
            </form>
          </Dialog>
          <SudoModal
            open={bgSudoOpen}
            onOpenChange={setBgSudoOpen}
            description="Modificar la configuración del módulo IA de fondo requiere confirmar tu identidad."
            onVerified={() => void handleSaveBgRemoverSettings()}
          />
            </div>
          )}
        </div>
      )}
    </AppShell>
  );
};
