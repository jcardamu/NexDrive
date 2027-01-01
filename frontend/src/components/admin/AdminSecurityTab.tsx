import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  BellRing,
  ChevronLeft,
  ChevronRight,
  FileJson,
  FileSpreadsheet,
  KeyRound,
  Loader2,
  Lock,
  MapPin,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatDateTime } from '@/lib/format';
import { formatLockoutCountdown } from '@/lib/passwordPolicy';
import { useAuthStore } from '@/stores/authStore';
import { SudoModal } from '@/components/security/SudoModal';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import type { LockoutRecord, SecurityAuditLog } from '@/types/api';

const SEVERITY_OPTIONS: Array<SecurityAuditLog['severity']> = [
  'INFO',
  'LOW',
  'MEDIUM',
  'HIGH',
  'CRITICAL',
];

const EVENT_TYPE_OPTIONS = [
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'ACCOUNT_LOCKED',
  'ACCOUNT_UNLOCKED',
  'SESSION_REVOKED',
  'TOKEN_REUSE_DETECTED',
  '2FA_ENABLED',
  '2FA_DISABLED',
  'PASSWORD_CHANGED',
  'PUBLIC_SHARE_CREATED',
  'PUBLIC_SHARE_LOCKED',
  'PERMISSION_CHANGED',
  'ADMIN_ACTION',
  'MASS_DELETE',
  'IMAGE_BG_REMOVED',
];

const EVENT_TYPE_LABELS: Record<string, string> = {
  IMAGE_BG_REMOVED: 'Fondo eliminado con IA',
};

function getEventTypeLabel(eventType: string): string {
  return EVENT_TYPE_LABELS[eventType] ?? eventType;
}

function severityBadgeClass(sev: SecurityAuditLog['severity']): string {
  switch (sev) {
    case 'CRITICAL':
      return 'bg-rose-600 text-white';
    case 'HIGH':
      return 'bg-destructive/15 text-destructive border border-destructive/30';
    case 'MEDIUM':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30';
    case 'LOW':
      return 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30';
    default:
      return 'bg-muted text-muted-foreground';
  }
}

function lockoutScopeLabel(scope: LockoutRecord['scope']): string {
  switch (scope) {
    case 'login_user':
      return 'Usuario (Login)';
    case 'login_ip':
      return 'IP (Login)';
    case 'share_token':
      return 'Enlace público';
    case 'share_ip':
      return 'IP (Enlace público)';
  }
}

function buildAuditTargetTooltip(log: SecurityAuditLog): string {
  if (log.event_type === 'NODES_TRANSFERRED') {
    const meta = log.metadata_json as Record<string, unknown> | undefined;
    const rawFiles = meta?.file_names;
    const files = Array.isArray(rawFiles)
      ? rawFiles.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : [];
    if (files.length > 0) {
      const op = typeof meta?.operation === 'string' ? meta.operation.toLowerCase() : '';
      const merged = typeof meta?.merged === 'number' ? meta.merged : 0;
      const verb =
        op === 'move'
          ? merged > 0
            ? 'Mover (fusión) a'
            : 'Mover a'
          : op === 'copy'
            ? merged > 0
              ? 'Copiar (fusión) a'
              : 'Copiar a'
            : 'Transferir a';
      const folder =
        typeof meta?.target_folder === 'string' && meta.target_folder.trim()
          ? meta.target_folder.trim()
          : 'Mi Unidad';
      return `${verb} «${folder}»: ${files.join(', ')}`;
    }
  }
  return log.target_label || log.target_resource || '';
}

export const AdminSecurityTab: React.FC = () => {
  const queryClient = useQueryClient();
  const sudoExpiresAt = useAuthStore((s) => s.sudoExpiresAt);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Security Policy state
  const [require2FAAdmins, setRequire2FAAdmins] = useState(false);
  const [require2FAAll, setRequire2FAAll] = useState(false);
  const [publicLinkRequirePw, setPublicLinkRequirePw] = useState(false);
  const [publicLinkMaxTtlDays, setPublicLinkMaxTtlDays] = useState('');
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [sudoModalOpen, setSudoModalOpen] = useState(false);

  // Unlock state
  const [unlockingKey, setUnlockingKey] = useState<string | null>(null);

  // External webhook alerts state
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookFormat, setWebhookFormat] = useState('generic');
  const [webhookToken, setWebhookToken] = useState('');
  const [webhookChatId, setWebhookChatId] = useState('');
  const [webhookClearToken, setWebhookClearToken] = useState(false);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);

  // Audit Log filters
  const [eventTypeFilter, setEventTypeFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState<'' | SecurityAuditLog['severity']>('');
  const [searchFilter, setSearchFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [offset, setOffset] = useState(0);
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null);
  const limit = 25;

  const summaryQuery = useQuery({
    queryKey: ['admin', 'security', 'summary'],
    queryFn: () => api.getAdminSecuritySummary(),
    refetchInterval: 15_000,
  });

  const settingsQuery = useQuery({
    queryKey: ['admin', 'settings'],
    queryFn: () => api.getAdminSettings(),
  });

  const webhookQuery = useQuery({
    queryKey: ['admin', 'security', 'webhook'],
    queryFn: () => api.getAdminSecurityWebhook(),
  });

  useEffect(() => {
    if (webhookQuery.data) {
      setWebhookUrl(webhookQuery.data.webhook_url || '');
      setWebhookFormat(webhookQuery.data.format || 'generic');
      setWebhookChatId(webhookQuery.data.chat_id || '');
      setWebhookToken('');
      setWebhookClearToken(false);
    }
  }, [webhookQuery.data]);

  const lockoutsQuery = useQuery({
    queryKey: ['admin', 'security', 'lockouts'],
    queryFn: () => api.listAdminSecurityLockouts(),
    refetchInterval: 15_000,
  });

  const fromIso = fromDate ? new Date(`${fromDate}T00:00:00`).toISOString() : undefined;
  const toIso = toDate ? new Date(`${toDate}T23:59:59`).toISOString() : undefined;

  const logsQuery = useQuery({
    queryKey: [
      'admin',
      'security',
      'audit-logs',
      eventTypeFilter,
      severityFilter,
      searchFilter,
      fromIso ?? '',
      toIso ?? '',
      offset,
    ],
    queryFn: () =>
      api.listAdminSecurityAuditLogs({
        event_type: eventTypeFilter || undefined,
        severity: severityFilter || undefined,
        q: searchFilter.trim() || undefined,
        from: fromIso,
        to: toIso,
        limit,
        offset,
      }),
  });

  useEffect(() => {
    if (settingsQuery.data) {
      setRequire2FAAdmins(Boolean(settingsQuery.data.require_2fa_for_admins));
      setRequire2FAAll(Boolean(settingsQuery.data.require_2fa_for_all));
      setPublicLinkRequirePw(Boolean(settingsQuery.data.public_link_require_password));
      setPublicLinkMaxTtlDays(
        settingsQuery.data.public_link_max_ttl_days != null
          ? String(settingsQuery.data.public_link_max_ttl_days)
          : ''
      );
    }
  }, [settingsQuery.data]);

  const isSudoActive = Boolean(sudoExpiresAt && Date.parse(sudoExpiresAt) > nowMs);

  const commitPolicyUpdate = async () => {
    setSavingPolicy(true);
    try {
      const ttlTrimmed = publicLinkMaxTtlDays.trim();
      const parsedTtl = ttlTrimmed ? Math.max(1, Number.parseInt(ttlTrimmed, 10) || 1) : null;
      await api.updateAdminSettings({
        require_2fa_for_admins: require2FAAdmins,
        require_2fa_for_all: require2FAAll,
        public_link_require_password: publicLinkRequirePw,
        public_link_max_ttl_days: parsedTtl,
      });
      toast.success('Políticas de seguridad actualizadas');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'security', 'summary'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al guardar las políticas');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleSavePolicySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isSudoActive) {
      setSudoModalOpen(true);
      return;
    }
    void commitPolicyUpdate();
  };

  const handleUnlock = async (rec: LockoutRecord) => {
    const key = `${rec.scope}:${rec.subject}`;
    setUnlockingKey(key);
    try {
      const req =
        rec.scope === 'login_user'
          ? { scope: 'user' as const, target: rec.subject }
          : rec.scope === 'login_ip' || rec.scope === 'share_ip'
            ? { scope: 'ip' as const, target: rec.subject }
            : { scope: 'all' as const };
      const res = await api.unlockAdminSecurityLockout(req);
      toast.success(`Bloqueos eliminados: ${res.cleared}`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'security', 'lockouts'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'security', 'summary'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo desbloquear');
    } finally {
      setUnlockingKey(null);
    }
  };

  const handleUnlockAll = async () => {
    setUnlockingKey('__all__');
    try {
      const res = await api.unlockAdminSecurityLockout({ scope: 'all' });
      toast.success(`Se han eliminado ${res.cleared} bloqueos activos`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'security', 'lockouts'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'security', 'summary'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudieron limpiar los bloqueos');
    } finally {
      setUnlockingKey(null);
    }
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingWebhook(true);
    try {
      const updated = await api.updateAdminSecurityWebhook({
        webhook_url: webhookUrl.trim() || null,
        format: webhookFormat,
        ...(webhookToken.trim() ? { token: webhookToken.trim() } : {}),
        ...(webhookClearToken ? { clear_token: true } : {}),
        chat_id: webhookChatId.trim() || null,
      });
      queryClient.setQueryData(['admin', 'security', 'webhook'], updated);
      setWebhookToken('');
      setWebhookClearToken(false);
      toast.success('Configuración de alertas externas guardada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al guardar el webhook');
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    try {
      const res = await api.testAdminSecurityWebhook();
      toast.success(res.message || 'Alerta de prueba enviada correctamente');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo enviar la alerta de prueba');
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleExport = async (format: 'csv' | 'json') => {
    setExporting(format);
    try {
      await api.exportAdminSecurityAuditLogs({
        format,
        event_type: eventTypeFilter || undefined,
        severity: severityFilter || undefined,
        from: fromIso,
        to: toIso,
      });
      toast.success(`Registro exportado en formato ${format.toUpperCase()}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al exportar registros');
    } finally {
      setExporting(null);
    }
  };

  const summary = summaryQuery.data;
  const lockouts = lockoutsQuery.data?.items ?? [];
  const logs = logsQuery.data?.items ?? [];
  const pagination = logsQuery.data?.pagination;

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="rounded-2xl border bg-card p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Inicios fallidos (24h)</span>
            <AlertTriangle className="w-4 h-4 text-amber-500" />
          </div>
          <p className="text-2xl font-bold">{summary?.failed_logins_24h ?? '—'}</p>
          <p className="text-[11px] text-muted-foreground">
            {summary?.high_critical_events_24h ?? 0} eventos críticos/altos
          </p>
        </div>

        <div className="rounded-2xl border bg-card p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Bloqueos activos</span>
            <Lock className="w-4 h-4 text-destructive" />
          </div>
          <p className="text-2xl font-bold">{summary?.active_lockouts_count ?? '—'}</p>
          <p className="text-[11px] text-muted-foreground">Protección fuerza bruta</p>
        </div>

        <div className="rounded-2xl border bg-card p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Sesiones activas</span>
            <Users className="w-4 h-4 text-primary" />
          </div>
          <p className="text-2xl font-bold">{summary?.active_sessions_count ?? '—'}</p>
          <p className="text-[11px] text-muted-foreground">Dispositivos conectados</p>
        </div>

        <div className="rounded-2xl border bg-card p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Usuarios con 2FA</span>
            <ShieldCheck className="w-4 h-4 text-emerald-500" />
          </div>
          <p className="text-2xl font-bold">
            {summary ? `${summary.users_with_2fa} / ${summary.total_users}` : '—'}
          </p>
          <p className="text-[11px] text-muted-foreground">
            {summary && summary.admins_without_2fa > 0
              ? `${summary.admins_without_2fa} admin(s) sin 2FA`
              : 'Todos los admins protegidos'}
          </p>
        </div>
      </div>

      {/* Security Policies & Active Lockouts */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
        {/* Security Policy Form */}
        <section className="rounded-2xl border bg-card p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold text-base flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-primary" /> Políticas de seguridad
            </h2>
            {isSudoActive && (
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                Sudo activo
              </span>
            )}
          </div>

          <form onSubmit={handleSavePolicySubmit} className="space-y-3.5 text-xs">
            <div className="flex items-center justify-between gap-3 p-3 rounded-xl border bg-muted/20">
              <div>
                <p className="font-medium text-sm">Exigir 2FA para admins</p>
                <p className="text-muted-foreground">
                  Requiere 2FA a todos los administradores.
                </p>
              </div>
              <ToggleSwitch
                size="sm"
                checked={require2FAAdmins}
                onCheckedChange={setRequire2FAAdmins}
                aria-label="Exigir 2FA para admins"
              />
            </div>

            <div className="flex items-center justify-between gap-3 p-3 rounded-xl border bg-muted/20">
              <div>
                <p className="font-medium text-sm">Exigir 2FA para todos</p>
                <p className="text-muted-foreground">
                  Solicita configurar 2FA a todos los usuarios.
                </p>
              </div>
              <ToggleSwitch
                size="sm"
                checked={require2FAAll}
                onCheckedChange={setRequire2FAAll}
                aria-label="Exigir 2FA para todos"
              />
            </div>

            <div className="flex items-center justify-between gap-3 p-3 rounded-xl border bg-muted/20">
              <div>
                <p className="font-medium text-sm">Contraseña obligatoria en enlaces públicos</p>
                <p className="text-muted-foreground">
                  Impide crear enlaces compartidos sin contraseña.
                </p>
              </div>
              <ToggleSwitch
                size="sm"
                checked={publicLinkRequirePw}
                onCheckedChange={setPublicLinkRequirePw}
                aria-label="Contraseña obligatoria en enlaces públicos"
              />
            </div>

            <div>
              <label className="block font-medium text-muted-foreground mb-1">
                Caducidad máxima de enlaces públicos (días, vacío = sin límite)
              </label>
              <input
                type="number"
                min={1}
                placeholder="Sin límite"
                value={publicLinkMaxTtlDays}
                onChange={(e) => setPublicLinkMaxTtlDays(e.target.value)}
                className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
              />
            </div>

            <button
              type="submit"
              disabled={savingPolicy}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
            >
              {savingPolicy && <Loader2 className="w-4 h-4 animate-spin" />}
              Guardar políticas
            </button>
          </form>
        </section>

        {/* Active Lockouts Table */}
        <section className="xl:col-span-2 rounded-2xl border bg-card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b">
            <h2 className="font-semibold text-base flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-destructive" /> Bloqueos activos
            </h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void lockoutsQuery.refetch()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Actualizar
              </button>
              {lockouts.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleUnlockAll()}
                  disabled={unlockingKey === '__all__'}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-destructive text-destructive-foreground text-xs font-semibold disabled:opacity-50"
                >
                  {unlockingKey === '__all__' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Unlock className="w-3.5 h-3.5" />
                  )}
                  Desbloquear todos
                </button>
              )}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-muted/40 text-muted-foreground border-b">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Sujeto</th>
                  <th className="text-left px-4 py-2.5 font-medium">Ámbito</th>
                  <th className="text-left px-4 py-2.5 font-medium">Nivel</th>
                  <th className="text-left px-4 py-2.5 font-medium">Tiempo restante</th>
                  <th className="text-right px-4 py-2.5 font-medium">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {lockoutsQuery.isLoading ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-muted-foreground">
                      Cargando bloqueos activos...
                    </td>
                  </tr>
                ) : lockouts.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-muted-foreground">
                      No hay cuentas, IPs ni enlaces bloqueados actualmente.
                    </td>
                  </tr>
                ) : (
                  lockouts.map((rec) => {
                    const key = `${rec.scope}:${rec.subject}`;
                    const targetMs = Date.parse(rec.locked_until);
                    const remSecs = !Number.isNaN(targetMs)
                      ? Math.max(0, Math.floor((targetMs - nowMs) / 1000))
                      : rec.retry_after_seconds;
                    return (
                      <tr key={key} className="hover:bg-accent/30">
                        <td className="px-4 py-3 font-mono font-medium">{rec.subject}</td>
                        <td className="px-4 py-3">{lockoutScopeLabel(rec.scope)}</td>
                        <td className="px-4 py-3">Nivel {rec.escalation_count}</td>
                        <td className="px-4 py-3 font-mono tabular-nums">
                          {formatLockoutCountdown(remSecs)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => void handleUnlock(rec)}
                            disabled={unlockingKey === key}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-medium hover:bg-primary hover:text-primary-foreground transition-colors disabled:opacity-50"
                          >
                            {unlockingKey === key ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Unlock className="w-3 h-3" />
                            )}
                            Desbloquear
                          </button>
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

      {/* External Webhook Alerts */}
      <section className="rounded-2xl border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="font-semibold text-base flex items-center gap-2">
              <BellRing className="w-4 h-4 text-primary" />
              Alertas externas (Webhook: Telegram / Discord / ntfy)
            </h2>
            <p className="text-xs text-muted-foreground">
              Recibe avisos inmediatos ante bloqueos por fuerza bruta, accesos sospechosos o
              eventos de seguridad críticos.
            </p>
          </div>
          {webhookQuery.data && (
            <span
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${
                webhookQuery.data.configured
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                  : 'bg-muted text-muted-foreground'
              }`}
            >
              {webhookQuery.data.configured ? 'Configurado' : 'Sin configurar'}
            </span>
          )}
        </div>

        <form onSubmit={handleSaveWebhook} className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div>
            <label className="block font-medium text-muted-foreground mb-1">
              Formato de alerta
            </label>
            <select
              value={webhookFormat}
              onChange={(e) => setWebhookFormat(e.target.value)}
              className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
            >
              <option value="generic">Genérico (JSON Webhook)</option>
              <option value="telegram">Telegram Bot</option>
              <option value="discord">Discord Webhook</option>
              <option value="ntfy">ntfy</option>
            </select>
          </div>

          <div>
            <label className="block font-medium text-muted-foreground mb-1">
              URL del webhook o servidor ntfy
            </label>
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder={
                webhookFormat === 'discord'
                  ? 'https://discord.com/api/webhooks/...'
                  : webhookFormat === 'ntfy'
                    ? 'https://ntfy.sh/tu-canal-privado'
                    : webhookFormat === 'telegram'
                      ? 'https://api.telegram.org (opcional)'
                      : 'https://tu-endpoint.com/webhook'
              }
              className="w-full rounded-xl border bg-background px-3 py-2 text-sm font-mono"
            />
          </div>

          <div className={webhookFormat === 'telegram' ? '' : 'md:col-span-2'}>
            <div className="flex items-center justify-between mb-1">
              <label className="font-medium text-muted-foreground">
                Token / Secreto Bearer (opcional)
              </label>
              {webhookQuery.data?.has_token && !webhookClearToken && (
                <button
                  type="button"
                  onClick={() => {
                    setWebhookClearToken(true);
                    setWebhookToken('');
                  }}
                  className="text-[11px] text-destructive hover:underline"
                >
                  Borrar token
                </button>
              )}
            </div>
            <input
              type="password"
              autoComplete="new-password"
              value={webhookToken}
              onChange={(e) => {
                setWebhookToken(e.target.value);
                setWebhookClearToken(false);
              }}
              placeholder={
                webhookClearToken
                  ? 'Se eliminará al guardar'
                  : webhookQuery.data?.has_token
                    ? '•••••••• (guardado — déjalo vacío para mantener)'
                    : 'Token de bot o cabecera Authorization'
              }
              className="w-full rounded-xl border bg-background px-3 py-2 text-sm font-mono"
            />
          </div>

          {webhookFormat === 'telegram' && (
            <div>
              <label className="block font-medium text-muted-foreground mb-1">
                Chat ID (solo Telegram)
              </label>
              <input
                type="text"
                value={webhookChatId}
                onChange={(e) => setWebhookChatId(e.target.value)}
                placeholder="-1001234567890"
                className="w-full rounded-xl border bg-background px-3 py-2 text-sm font-mono"
              />
            </div>
          )}

          <div className="md:col-span-2 flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid="webhook-test-button"
              onClick={() => void handleTestWebhook()}
              disabled={testingWebhook || !webhookQuery.data?.configured}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border text-xs font-semibold hover:bg-accent disabled:opacity-50"
            >
              {testingWebhook ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              Probar alerta
            </button>
            <button
              type="submit"
              disabled={savingWebhook}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {savingWebhook && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Guardar webhook
            </button>
          </div>
        </form>
      </section>

      {/* Audit Log Table */}
      <section className="rounded-2xl border bg-card overflow-hidden">
        <div className="p-4 border-b space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-semibold text-base flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-primary" /> Registro de auditoría de seguridad
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleExport('csv')}
                disabled={exporting !== null}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50"
              >
                {exporting === 'csv' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                )}
                Exportar CSV
              </button>
              <button
                type="button"
                onClick={() => void handleExport('json')}
                disabled={exporting !== null}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50"
              >
                {exporting === 'json' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FileJson className="w-3.5 h-3.5" />
                )}
                Exportar JSON
              </button>
            </div>
          </div>

          {/* Filters */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={searchFilter}
                onChange={(e) => {
                  setSearchFilter(e.target.value);
                  setOffset(0);
                }}
                placeholder="Buscar actor, IP o recurso..."
                className="w-full pl-8 pr-3 py-1.5 rounded-xl border bg-background"
              />
            </div>

            <select
              value={eventTypeFilter}
              onChange={(e) => {
                setEventTypeFilter(e.target.value);
                setOffset(0);
              }}
              className="w-full px-3 py-1.5 rounded-xl border bg-background"
            >
              <option value="">Todos los eventos</option>
              {EVENT_TYPE_OPTIONS.map((ev) => (
                <option key={ev} value={ev}>
                  {getEventTypeLabel(ev)}
                </option>
              ))}
            </select>

            <select
              value={severityFilter}
              onChange={(e) => {
                setSeverityFilter(e.target.value as '' | SecurityAuditLog['severity']);
                setOffset(0);
              }}
              className="w-full px-3 py-1.5 rounded-xl border bg-background"
            >
              <option value="">Todas las severidades</option>
              {SEVERITY_OPTIONS.map((sev) => (
                <option key={sev} value={sev}>
                  {sev}
                </option>
              ))}
            </select>

            <input
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setOffset(0);
              }}
              aria-label="Desde fecha"
              className="w-full px-3 py-1.5 rounded-xl border bg-background"
            />

            <input
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setOffset(0);
              }}
              aria-label="Hasta fecha"
              className="w-full px-3 py-1.5 rounded-xl border bg-background"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-muted/40 text-muted-foreground border-b">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Fecha</th>
                <th className="text-left px-4 py-2.5 font-medium">Severidad</th>
                <th className="text-left px-4 py-2.5 font-medium">Evento</th>
                <th className="text-left px-4 py-2.5 font-medium">Actor</th>
                <th className="text-left px-4 py-2.5 font-medium">Recurso / Ubicación e IP</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {logsQuery.isLoading ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-muted-foreground">
                    Cargando registros de auditoría...
                  </td>
                </tr>
              ) : logs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-muted-foreground">
                    No se encontraron eventos para los filtros seleccionados.
                  </td>
                </tr>
              ) : (
                logs.map((log) => (
                  <tr key={log.id} className="hover:bg-accent/30">
                    <td className="px-4 py-2.5 whitespace-nowrap text-muted-foreground">
                      {formatDateTime(log.timestamp)}
                    </td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold ${severityBadgeClass(
                          log.severity
                        )}`}
                      >
                        {log.severity}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 font-medium" title={log.event_type}>
                      {EVENT_TYPE_LABELS[log.event_type] ? (
                        <span>{EVENT_TYPE_LABELS[log.event_type]}</span>
                      ) : (
                        <span className="font-mono">{log.event_type}</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {log.actor_email || log.actor_user_id || (
                        <span className="text-muted-foreground">Sistema / Anónimo</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 space-y-0.5">
                      <p
                        className="font-medium text-foreground truncate max-w-[280px]"
                        title={buildAuditTargetTooltip(log)}
                      >
                        {log.target_label || log.target_resource || '—'}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                        <span className="text-foreground/80 font-mono">
                          {log.ip_address || '—'}
                        </span>
                        {log.geo_location &&
                          log.geo_location.trim() !== '' &&
                          log.geo_location.trim() !== 'Red pública' && (
                            <span className="inline-flex items-center gap-1 text-muted-foreground">
                              <MapPin className="w-3 h-3 shrink-0" />
                              {log.geo_location}
                            </span>
                          )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {pagination && pagination.total > 0 && (
          <div className="flex items-center justify-between px-4 py-3 border-t text-xs text-muted-foreground">
            <span>
              Mostrando {offset + 1}–{Math.min(offset + logs.length, pagination.total)} de{' '}
              {pagination.total} eventos
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset((o) => Math.max(0, o - limit))}
                className="p-1.5 rounded-lg border hover:bg-accent disabled:opacity-40"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={offset + limit >= pagination.total}
                onClick={() => setOffset((o) => o + limit)}
                className="p-1.5 rounded-lg border hover:bg-accent disabled:opacity-40"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </section>

      <SudoModal
        open={sudoModalOpen}
        onOpenChange={setSudoModalOpen}
        description="Modificar las políticas globales de seguridad requiere confirmar tu identidad."
        onVerified={() => void commitPolicyUpdate()}
      />
    </div>
  );
};
