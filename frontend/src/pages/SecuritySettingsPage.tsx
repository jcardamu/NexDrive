import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  Download,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  RefreshCw,
  Shield,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatDateTime, formatRelativeDate } from '@/lib/format';
import {
  evaluatePasswordStrength,
  formatLockoutCountdown,
  parseUserAgentSummary,
} from '@/lib/passwordPolicy';
import { useAuthStore } from '@/stores/authStore';
import { AppShell } from '@/components/layout/AppShell';
import { Dialog } from '@/components/ui/Dialog';
import { PasswordStrengthMeter } from '@/components/security/PasswordStrengthMeter';
import { SudoModal } from '@/components/security/SudoModal';
import type { UserSessionInfo } from '@/types/api';

export const SecuritySettingsPage: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const clearAuth = useAuthStore((s) => s.clearAuth);
  const requires2FASetup = useAuthStore((s) => s.requires2FASetup);
  const sudoExpiresAt = useAuthStore((s) => s.sudoExpiresAt);
  const setSudoExpiresAt = useAuthStore((s) => s.setSudoExpiresAt);

  // Live clock for session countdowns
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // 2FA Setup wizard state
  const [setupSecret, setSetupSecret] = useState<string | null>(null);
  const [setupQrUrl, setSetupQrUrl] = useState<string | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [setupLoading, setSetupLoading] = useState(false);
  const [confirming2FA, setConfirming2FA] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);

  // One-time recovery codes modal
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [recoverySavedAck, setRecoverySavedAck] = useState(false);
  const [recoveryCopied, setRecoveryCopied] = useState(false);

  // Sudo gating for 2FA disable & recovery regenerate
  const [sudoOpen, setSudoOpen] = useState(false);
  const [pendingSudoAction, setPendingSudoAction] = useState<
    'disable-2fa' | 'regenerate-codes' | null
  >(null);
  const [disableDialogOpen, setDisableDialogOpen] = useState(false);
  const [disabling2FA, setDisabling2FA] = useState(false);
  const [regeneratingCodes, setRegeneratingCodes] = useState(false);

  // Sessions state
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  const sessionsQuery = useQuery({
    queryKey: ['auth', 'sessions'],
    queryFn: () => api.listAuthSessions(),
    enabled: Boolean(user),
    refetchInterval: 30_000,
  });

  const isSudoActive = Boolean(
    sudoExpiresAt && Date.parse(sudoExpiresAt) > nowMs
  );

  const refreshMe = async () => {
    try {
      const me = await api.getMe();
      setUser(me);
    } catch {
      // ignore
    }
  };

  const handleStart2FASetup = async () => {
    setSetupLoading(true);
    try {
      const res = await api.post2FASetup();
      const qrDataUrl = await QRCode.toDataURL(res.otpauth_url, {
        width: 220,
        margin: 2,
        color: { dark: '#0f172a', light: '#ffffff' },
      });
      setSetupSecret(res.secret);
      setSetupQrUrl(qrDataUrl);
      setSetupCode('');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo iniciar la configuración 2FA');
    } finally {
      setSetupLoading(false);
    }
  };

  const handleConfirm2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    setConfirming2FA(true);
    try {
      const res = await api.post2FAConfirm({ code: setupCode.trim() });
      setSetupSecret(null);
      setSetupQrUrl(null);
      setSetupCode('');
      setRecoveryCodes(res.recovery_codes);
      setRecoverySavedAck(false);
      await refreshMe();
      toast.success('Autenticación en dos pasos (2FA) activada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Código de verificación incorrecto');
    } finally {
      setConfirming2FA(false);
    }
  };

  const runRegenerateCodes = async () => {
    setRegeneratingCodes(true);
    try {
      const res = await api.post2FARecoveryRegenerate();
      setRecoveryCodes(res.recovery_codes);
      setRecoverySavedAck(false);
      toast.success('Códigos de recuperación regenerados');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudieron regenerar los códigos');
    } finally {
      setRegeneratingCodes(false);
    }
  };

  const runDisable2FA = async () => {
    setDisabling2FA(true);
    try {
      await api.post2FADisable();
      setDisableDialogOpen(false);
      await refreshMe();
      toast.success('Autenticación en dos pasos desactivada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo desactivar el 2FA');
    } finally {
      setDisabling2FA(false);
    }
  };

  const requestSudoThen = (action: 'disable-2fa' | 'regenerate-codes') => {
    if (isSudoActive) {
      if (action === 'disable-2fa') setDisableDialogOpen(true);
      else void runRegenerateCodes();
      return;
    }
    setPendingSudoAction(action);
    setSudoOpen(true);
  };

  const handleCopyRecoveryCodes = async () => {
    if (!recoveryCodes) return;
    await navigator.clipboard.writeText(recoveryCodes.join('\n'));
    setRecoveryCopied(true);
    toast.success('Códigos copiados al portapapeles');
    setTimeout(() => setRecoveryCopied(false), 2000);
  };

  const handleDownloadRecoveryCodes = () => {
    if (!recoveryCodes) return;
    const content = [
      'NexDrive — Códigos de recuperación 2FA (un solo uso)',
      `Cuenta: ${user?.email ?? ''}`,
      `Generado: ${new Date().toISOString()}`,
      '',
      ...recoveryCodes.map((c, idx) => `${String(idx + 1).padStart(2, '0')}. ${c}`),
      '',
      'Guarda este archivo en un lugar seguro. Cada código solo puede usarse una vez.',
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'nexdrive-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const handleRevokeSession = async (session: UserSessionInfo) => {
    setRevokingId(session.id);
    try {
      await api.revokeAuthSession(session.id);
      if (session.is_current) {
        clearAuth();
        queryClient.clear();
        toast.info('Has cerrado tu sesión actual');
        navigate('/login', { replace: true });
        return;
      }
      toast.success('Sesión cerrada');
      await queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo cerrar la sesión');
    } finally {
      setRevokingId(null);
    }
  };

  const handleRevokeOtherSessions = async () => {
    setRevokingOthers(true);
    try {
      await api.revokeOtherAuthSessions();
      toast.success('Se han cerrado todas las demás sesiones activas');
      await queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudieron cerrar las sesiones');
    } finally {
      setRevokingOthers(false);
    }
  };

  const pwStrength = evaluatePasswordStrength(newPassword, {
    email: user?.email,
    name: user?.name,
    minLength: 12,
  });

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pwStrength.checks.isValid) {
      toast.error('La nueva contraseña no cumple los requisitos mínimos de seguridad');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('Las contraseñas nuevas no coinciden');
      return;
    }
    setChangingPassword(true);
    try {
      if (currentPassword && !isSudoActive) {
        const sudoRes = await api.postAuthSudo({ password: currentPassword });
        setSudoExpiresAt(sudoRes.sudo_expires_at);
      }
      await api.postAuthPassword({
        ...(currentPassword ? { current_password: currentPassword } : {}),
        new_password: newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      toast.success('Contraseña actualizada. Las demás sesiones han sido cerradas.');
      await queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo actualizar la contraseña');
    } finally {
      setChangingPassword(false);
    }
  };

  const sessions = sessionsQuery.data?.items ?? [];
  const otherSessionsCount = sessions.filter((s) => !s.is_current).length;

  return (
    <AppShell>
      {() => (
        <div className="flex-1 overflow-y-auto p-6">
          <div className="max-w-4xl mx-auto space-y-6">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2.5">
                  <Shield className="w-6 h-6 text-primary" />
                  Seguridad de la cuenta
                </h1>
                <p className="text-sm text-muted-foreground">
                  Gestiona la autenticación en dos pasos (2FA), tus sesiones activas y tu contraseña.
                </p>
              </div>
              {isSudoActive && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-xs font-medium">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Modo Sudo activo
                </span>
              )}
            </div>

            {requires2FASetup && !user?.totp_enabled && (
              <div className="flex items-start gap-3 p-4 rounded-2xl border border-amber-500/30 bg-amber-500/10 text-sm">
                <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-amber-800 dark:text-amber-300">
                    Configuración de 2FA recomendada u obligatoria
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    La política de seguridad requiere que actives la autenticación en dos pasos (TOTP) en esta cuenta.
                  </p>
                </div>
              </div>
            )}

            {/* 2FA Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2.5">
                    <Smartphone className="w-5 h-5 text-primary" />
                    <h2 className="text-base font-semibold">Autenticación en dos pasos (2FA / TOTP)</h2>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                        user?.totp_enabled
                          ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {user?.totp_enabled ? 'Activado' : 'Desactivado'}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Protege tu cuenta solicitando un código temporal de 6 dígitos (Google Authenticator, Aegis, Bitwarden, etc.) al iniciar sesión.
                  </p>
                </div>

                {!user?.totp_enabled && !setupSecret && (
                  <button
                    type="button"
                    onClick={handleStart2FASetup}
                    disabled={setupLoading}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
                  >
                    {setupLoading ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <ShieldCheck className="w-4 h-4" />
                    )}
                    Activar 2FA
                  </button>
                )}

                {user?.totp_enabled && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => requestSudoThen('regenerate-codes')}
                      disabled={regeneratingCodes}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50"
                    >
                      {regeneratingCodes ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" />
                      )}
                      Regenerar códigos de recuperación
                    </button>
                    <button
                      type="button"
                      onClick={() => requestSudoThen('disable-2fa')}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-destructive/30 text-destructive text-xs font-medium hover:bg-destructive/10"
                    >
                      <ShieldOff className="w-3.5 h-3.5" />
                      Desactivar 2FA
                    </button>
                  </div>
                )}
              </div>

              {/* 2FA Enrollment Wizard */}
              {!user?.totp_enabled && setupSecret && setupQrUrl && (
                <div className="border-t pt-5 grid grid-cols-1 md:grid-cols-2 gap-6 items-center">
                  <div className="flex flex-col items-center p-4 rounded-2xl border bg-muted/20 space-y-3">
                    <img
                      src={setupQrUrl}
                      alt="Código QR para configurar 2FA"
                      className="w-48 h-48 rounded-xl bg-white p-2 border shadow-sm"
                    />
                    <div className="w-full space-y-1 text-center">
                      <p className="text-[11px] text-muted-foreground">
                        ¿No puedes escanear el código? Introduce esta clave manual:
                      </p>
                      <div className="flex items-center justify-center gap-1.5">
                        <code className="px-2.5 py-1 rounded-lg bg-background border font-mono text-xs select-all break-all">
                          {setupSecret}
                        </code>
                        <button
                          type="button"
                          onClick={async () => {
                            await navigator.clipboard.writeText(setupSecret);
                            setSecretCopied(true);
                            setTimeout(() => setSecretCopied(false), 1800);
                          }}
                          className="p-1.5 rounded-lg border bg-background hover:bg-accent"
                          title="Copiar clave"
                        >
                          {secretCopied ? (
                            <Check className="w-3.5 h-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  <form onSubmit={handleConfirm2FA} className="space-y-4">
                    <div className="space-y-1">
                      <h3 className="text-sm font-semibold">Paso 2: Verifica tu aplicación</h3>
                      <p className="text-xs text-muted-foreground">
                        Escanea el código QR con tu app de autenticación e introduce el código de 6 dígitos generado.
                      </p>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                        Código de 6 dígitos
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        required
                        autoFocus
                        value={setupCode}
                        onChange={(e) => setSetupCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-center text-lg font-mono tracking-[0.35em] focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setSetupSecret(null);
                          setSetupQrUrl(null);
                          setSetupCode('');
                        }}
                        className="px-4 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={confirming2FA || setupCode.length !== 6}
                        className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold disabled:opacity-50"
                      >
                        {confirming2FA && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        Verificar y activar
                      </button>
                    </div>
                  </form>
                </div>
              )}
            </section>

            {/* Active Sessions Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold flex items-center gap-2">
                    <Laptop className="w-5 h-5 text-primary" />
                    Dispositivos y sesiones activas
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Por seguridad, todas las sesiones tienen caducidad diaria máxima.
                  </p>
                </div>
                {otherSessionsCount > 0 && (
                  <button
                    type="button"
                    onClick={handleRevokeOtherSessions}
                    disabled={revokingOthers}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-destructive/30 text-destructive text-xs font-medium hover:bg-destructive/10 disabled:opacity-50"
                  >
                    {revokingOthers ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <LogOut className="w-3.5 h-3.5" />
                    )}
                    Cerrar sesión en todos los demás dispositivos
                  </button>
                )}
              </div>

              <div className="divide-y rounded-xl border overflow-hidden">
                {sessionsQuery.isLoading ? (
                  <div className="p-6 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" /> Cargando sesiones activas...
                  </div>
                ) : sessions.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    No hay sesiones activas registradas.
                  </div>
                ) : (
                  sessions.map((s) => {
                    const { browser, os } = parseUserAgentSummary(s.user_agent);
                    const absMs = Date.parse(s.absolute_expires_at);
                    const remainingSecs = !Number.isNaN(absMs)
                      ? Math.max(0, Math.floor((absMs - nowMs) / 1000))
                      : Math.max(0, s.expires_in_seconds);

                    return (
                      <div
                        key={s.id}
                        className="p-4 flex flex-wrap items-center justify-between gap-4 bg-card hover:bg-accent/20"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold">
                              {browser} en {os}
                            </span>
                            {s.is_current && (
                              <span className="px-2 py-0.5 rounded-full bg-primary/15 text-primary text-[11px] font-semibold">
                                Sesión actual
                              </span>
                            )}
                            <span className="font-mono text-xs text-muted-foreground">
                              {s.ip_address}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                            <span>Creada: {formatDateTime(s.created_at)}</span>
                            <span>Última actividad: {formatRelativeDate(s.last_active_at)}</span>
                            <span className="inline-flex items-center gap-1 text-foreground font-medium">
                              <Clock className="w-3 h-3 text-primary" />
                              Caduca en {formatLockoutCountdown(remainingSecs)}
                            </span>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => void handleRevokeSession(s)}
                          disabled={revokingId === s.id}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30 disabled:opacity-50"
                        >
                          {revokingId === s.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                          Cerrar esta sesión
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Change Password Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold flex items-center gap-2">
                  <KeyRound className="w-5 h-5 text-primary" />
                  Cambiar contraseña
                </h2>
                <p className="text-xs text-muted-foreground">
                  Al actualizar tu contraseña, todas las demás sesiones activas en otros dispositivos se cerrarán automáticamente.
                </p>
              </div>

              <form onSubmit={handleChangePassword} className="space-y-4 max-w-md text-xs">
                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Contraseña actual {isSudoActive ? '(opcional, Modo Sudo activo)' : ''}
                  </label>
                  <input
                    type="password"
                    required={!isSudoActive && !user?.totp_enabled}
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>

                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Nueva contraseña (mínimo 12 caracteres)
                  </label>
                  <input
                    type="password"
                    required
                    minLength={12}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                  <PasswordStrengthMeter
                    password={newPassword}
                    email={user?.email}
                    name={user?.name}
                    minLength={12}
                  />
                </div>

                <div>
                  <label className="block font-medium text-muted-foreground mb-1">
                    Confirmar nueva contraseña
                  </label>
                  <input
                    type="password"
                    required
                    minLength={12}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>

                <button
                  type="submit"
                  disabled={changingPassword}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
                >
                  {changingPassword && <Loader2 className="w-4 h-4 animate-spin" />}
                  Actualizar contraseña
                </button>
              </form>
            </section>
          </div>

          {/* One-time 10 Recovery Codes Modal */}
          <Dialog
            open={Boolean(recoveryCodes)}
            onOpenChange={(o) => {
              if (!o && recoverySavedAck) {
                setRecoveryCodes(null);
              }
            }}
            title="Códigos de recuperación (un solo uso)"
            maxWidthClass="max-w-lg"
          >
            <div className="space-y-4">
              <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Guarda estos 10 códigos de recuperación en un gestor de contraseñas o lugar seguro.{' '}
                  <strong>Solo se mostrarán una única vez.</strong>
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 p-3 rounded-xl bg-muted/40 border">
                {(recoveryCodes ?? []).map((code, idx) => (
                  <div
                    key={`${idx}-${code}`}
                    className="px-3 py-1.5 rounded-lg bg-background border font-mono text-xs text-center select-all"
                  >
                    {code}
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleCopyRecoveryCodes}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                >
                  {recoveryCopied ? (
                    <Check className="w-3.5 h-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  Copiar todos
                </button>
                <button
                  type="button"
                  onClick={handleDownloadRecoveryCodes}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                >
                  <Download className="w-3.5 h-3.5" />
                  Descargar .txt
                </button>
              </div>

              <label className="flex items-start gap-2.5 text-xs cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={recoverySavedAck}
                  onChange={(e) => setRecoverySavedAck(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-primary"
                />
                <span>
                  He guardado o descargado estos 10 códigos de recuperación y entiendo que no volverán a mostrarse.
                </span>
              </label>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  disabled={!recoverySavedAck}
                  onClick={() => setRecoveryCodes(null)}
                  className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
                >
                  Entendido, cerrar
                </button>
              </div>
            </div>
          </Dialog>

          {/* Disable 2FA Confirmation Dialog */}
          <Dialog
            open={disableDialogOpen}
            onOpenChange={setDisableDialogOpen}
            title="Desactivar autenticación en dos pasos"
            maxWidthClass="max-w-md"
          >
            <div className="space-y-4">
              <p className="text-xs text-muted-foreground leading-relaxed">
                ¿Estás seguro de que quieres desactivar la autenticación en dos pasos (2FA)? Tu cuenta quedará protegida únicamente por contraseña y tus códigos de recuperación dejarán de ser válidos.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDisableDialogOpen(false)}
                  className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={disabling2FA}
                  onClick={() => void runDisable2FA()}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-destructive text-destructive-foreground text-sm font-semibold disabled:opacity-50"
                >
                  {disabling2FA && <Loader2 className="w-4 h-4 animate-spin" />}
                  Desactivar 2FA
                </button>
              </div>
            </div>
          </Dialog>

          {/* Sudo Modal for 2FA actions */}
          <SudoModal
            open={sudoOpen}
            onOpenChange={(o) => {
              setSudoOpen(o);
              if (!o) setPendingSudoAction(null);
            }}
            onVerified={() => {
              const action = pendingSudoAction;
              setPendingSudoAction(null);
              if (action === 'disable-2fa') {
                setDisableDialogOpen(true);
              } else if (action === 'regenerate-codes') {
                void runRegenerateCodes();
              }
            }}
          />
        </div>
      )}
    </AppShell>
  );
};
