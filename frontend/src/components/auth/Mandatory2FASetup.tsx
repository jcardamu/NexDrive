import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Clock,
  Copy,
  Download,
  Loader2,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { saveBlobToNativeDownloads } from '@/lib/authenticatedMedia';
import { formatLockoutCountdown } from '@/lib/passwordPolicy';
import { isNativeApp } from '@/lib/platform';
import { getDeviceDisplayName } from '@/mobile/biometricLogin';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { LocalQrCode } from './LocalQrCode';
import type { AuthResponse, UserSummary } from '@/types/api';

interface Mandatory2FASetupProps {
  setupToken?: string;
  userSummary?: UserSummary | null;
  expiresAtMs?: number | null;
  onComplete: (auth: AuthResponse) => void;
  onCancel?: () => void;
  standalone?: boolean;
}

/**
 * Mandatory Google Authenticator / TOTP enrollment flow driven by a scoped
 * `2fa_setup_only` Bearer JWT. Never exposes `/drive` until the 6-digit code
 * is verified AND the user acknowledges saving all 10 recovery codes.
 */
export const Mandatory2FASetup: React.FC<Mandatory2FASetupProps> = ({
  setupToken: propToken,
  userSummary: propUser,
  expiresAtMs: propExpiresAt,
  onComplete,
  onCancel,
  standalone = false,
}) => {
  const storeToken = useAuthStore((s) => s.mfaSetupToken);
  const storeUser = useAuthStore((s) => s.mfaSetupUser);
  const storeExpiresAt = useAuthStore((s) => s.mfaSetupExpiresAt);
  const clearMfaSetup = useAuthStore((s) => s.clearMfaSetup);
  const mfaTrustDays = useCapabilitiesStore((s) => s.mfaTrustDays);

  const setupToken = propToken ?? storeToken ?? '';
  const user = propUser ?? storeUser;
  const expiresAtMs = propExpiresAt ?? storeExpiresAt;

  const [loading, setLoading] = useState(true);
  const [secret, setSecret] = useState<string | null>(null);
  const [otpauthUrl, setOtpauthUrl] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);

  // Step 2: Recovery codes + pending AuthResponse waiting for explicit acknowledgment
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [pendingAuth, setPendingAuth] = useState<AuthResponse | null>(null);
  const [savedAck, setSavedAck] = useState(false);
  const [codesCopied, setCodesCopied] = useState(false);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAtMs || recoveryCodes) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [expiresAtMs, recoveryCodes]);

  const remainingSecs =
    expiresAtMs && !recoveryCodes
      ? Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000))
      : null;

  const initSetup = useCallback(async () => {
    if (!setupToken) {
      setError('Token de configuración inválido o ausente. Vuelve a iniciar sesión.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.post2FASetup(setupToken);
      setSecret(res.secret);
      setOtpauthUrl(res.otpauth_url);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError('El enlace temporal de configuración 2FA ha caducado. Inicia sesión de nuevo.');
      } else {
        setError(err instanceof Error ? err.message : 'No se pudo generar el código QR 2FA.');
      }
    } finally {
      setLoading(false);
    }
  }, [setupToken]);

  useEffect(() => {
    void initSetup();
  }, [initSetup]);

  const handleCancel = () => {
    clearMfaSetup();
    onCancel?.();
  };

  const handleCopySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setSecretCopied(true);
      toast.success('Clave manual copiada');
      setTimeout(() => setSecretCopied(false), 2000);
    } catch {
      toast.error('No se pudo copiar la clave');
    }
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupToken || code.length !== 6) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.post2FAConfirm(
        {
          code: code.trim(),
          trust_device: mfaTrustDays > 0,
          device_name: getDeviceDisplayName(),
        },
        setupToken
      );
      setRecoveryCodes(res.recovery_codes ?? []);
      setPendingAuth(res.auth ?? null);
      setSavedAck(false);
      toast.success('2FA activado. Guarda tus códigos de recuperación.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError(
          err.code === 'INVALID_TOTP' || err.code === 'INVALID_CODE'
            ? 'Código de 6 dígitos incorrecto. Comprueba la hora de tu móvil.'
            : 'La sesión temporal de configuración ha expirado. Vuelve a iniciar sesión.'
        );
      } else {
        setError(err instanceof Error ? err.message : 'Código de verificación incorrecto');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyCodes = async () => {
    if (!recoveryCodes) return;
    try {
      await navigator.clipboard.writeText(recoveryCodes.join('\n'));
      setCodesCopied(true);
      toast.success('Códigos copiados al portapapeles');
      setTimeout(() => setCodesCopied(false), 2000);
    } catch {
      toast.error('No se pudieron copiar los códigos');
    }
  };

  const handleDownloadCodes = async () => {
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
    if (isNativeApp()) {
      try {
        await saveBlobToNativeDownloads(
          blob,
          'nexdrive-recovery-codes.txt',
          'text/plain;charset=utf-8'
        );
      } catch {
        // Error toast already shown by saveBlobToNativeDownloads
      }
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'nexdrive-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const handleProceed = () => {
    if (!savedAck) return;
    if (pendingAuth) {
      onComplete(pendingAuth);
      return;
    }
    // Fallback if backend did not attach auth object (should always be present for setup_token)
    clearMfaSetup();
    onCancel?.();
  };

  const card = (
    <div className="w-full max-w-2xl rounded-3xl border bg-card text-card-foreground shadow-2xl p-6 sm:p-8 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-lg shrink-0">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight">
              {recoveryCodes
                ? 'Guarda tus códigos de recuperación'
                : 'Activa tu autenticación en dos pasos (obligatorio)'}
            </h1>
            <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">
              {recoveryCodes
                ? 'Estos 10 códigos de un solo uso son tu respaldo si pierdes el acceso a tu móvil.'
                : `Este servidor exige 2FA (TOTP) para proteger ${user?.email ?? 'tu cuenta'}.`}
            </p>
          </div>
        </div>
        {remainingSecs !== null && (
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono tabular-nums font-semibold ${
              remainingSecs <= 60
                ? 'bg-destructive/15 text-destructive'
                : 'bg-muted text-muted-foreground'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            {formatLockoutCountdown(remainingSecs)}
          </span>
        )}
      </div>

      {!recoveryCodes ? (
        loading ? (
          <div className="py-12 flex flex-col items-center justify-center gap-3 text-muted-foreground">
            <Loader2 className="w-6 h-6 animate-spin text-primary" />
            <p className="text-xs">Generando clave secreta local TOTP...</p>
          </div>
        ) : error && !otpauthUrl ? (
          <div className="space-y-4">
            <div
              role="alert"
              className="flex items-start gap-2.5 p-4 rounded-xl bg-destructive/10 border border-destructive/25 text-xs text-destructive font-medium"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
            <div className="flex items-center gap-2">
              {onCancel && (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
                >
                  <ArrowLeft className="w-4 h-4" />
                  Volver a iniciar sesión
                </button>
              )}
              <button
                type="button"
                onClick={() => void initSetup()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold"
              >
                Reintentar
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-center">
            <div className="flex flex-col items-center p-5 rounded-2xl border bg-muted/20 space-y-3">
              <div className="rounded-2xl bg-white p-3 shadow-sm border border-slate-200">
                {otpauthUrl && (
                  <LocalQrCode
                    value={otpauthUrl}
                    size={184}
                    title="Código QR TOTP para Google Authenticator"
                  />
                )}
              </div>
              <div className="w-full space-y-1.5 text-center">
                <p className="text-[11px] text-muted-foreground">
                  ¿No puedes escanear el código? Introduce esta clave manual:
                </p>
                <div className="flex items-center justify-center gap-1.5">
                  <code className="px-2.5 py-1.5 rounded-lg bg-background border font-mono text-[11px] select-all break-all">
                    {secret}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopySecret()}
                    className="p-2 rounded-lg border bg-background hover:bg-accent shrink-0"
                    title="Copiar clave manual"
                    aria-label="Copiar clave manual"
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

            <form onSubmit={handleConfirm} className="space-y-4">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold flex items-center gap-2">
                  <Smartphone className="w-4 h-4 text-primary" />
                  Paso 2: Verifica tu autenticador
                </h2>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Escanea el QR con Google Authenticator, Aegis, 1Password o Bitwarden e introduce
                  el código temporal de 6 dígitos que aparece en tu pantalla.
                </p>
              </div>

              {error && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium"
                >
                  {error}
                </div>
              )}

              <div>
                <label
                  htmlFor="mandatory-2fa-code"
                  className="block text-xs font-medium text-muted-foreground mb-1.5"
                >
                  Código de 6 dígitos
                </label>
                <input
                  id="mandatory-2fa-code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  autoFocus
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  className="w-full rounded-xl border bg-background px-3.5 py-3 text-center text-xl font-mono tracking-[0.4em] focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              {mfaTrustDays > 0 && (
                <div className="flex items-start gap-2 p-2.5 rounded-xl bg-primary/10 border border-primary/20 text-[11px] text-foreground">
                  <ShieldCheck className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
                  <span>
                    Este dispositivo quedará de confianza y no volveremos a pedirte Google
                    Authenticator durante{' '}
                    <strong>
                      {mfaTrustDays} {mfaTrustDays === 1 ? 'día' : 'días'}
                    </strong>
                    .
                  </span>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting || code.length !== 6 || remainingSecs === 0}
                className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <ShieldCheck className="w-4 h-4" />
                )}
                Verificar y continuar
              </button>

              {onCancel && (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="w-full inline-flex items-center justify-center gap-1.5 py-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Cancelar y volver al inicio de sesión
                </button>
              )}
            </form>
          </div>
        )
      ) : (
        <div className="space-y-4">
          <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-800 dark:text-amber-300">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              <strong>Solo se mostrarán una única vez.</strong> Guárdalos en un gestor de
              contraseñas o descarga el archivo <code className="font-mono">.txt</code>.
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 p-3.5 rounded-2xl bg-muted/40 border">
            {recoveryCodes.map((c, idx) => (
              <div
                key={`${idx}-${c}`}
                className="px-3 py-2 rounded-lg bg-background border font-mono text-xs sm:text-sm text-center select-all tracking-wide"
              >
                {c}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleCopyCodes()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
            >
              {codesCopied ? (
                <Check className="w-3.5 h-3.5 text-emerald-500" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              Copiar todos
            </button>
            <button
              type="button"
              onClick={() => void handleDownloadCodes()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
            >
              <Download className="w-3.5 h-3.5" />
              Descargar .txt
            </button>
          </div>

          <label className="flex items-start gap-2.5 p-3 rounded-xl border bg-background/60 text-xs cursor-pointer select-none">
            <input
              type="checkbox"
              checked={savedAck}
              onChange={(e) => setSavedAck(e.target.checked)}
              className="mt-0.5 w-4 h-4 accent-primary rounded"
            />
            <span>He guardado mis códigos de recuperación en un lugar seguro.</span>
          </label>

          <button
            type="button"
            disabled={!savedAck}
            onClick={handleProceed}
            className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
          >
            <ShieldCheck className="w-4 h-4" />
            Entrar a NexDrive
          </button>
        </div>
      )}
    </div>
  );

  if (standalone) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-background via-background to-primary/5">
        {card}
      </div>
    );
  }

  return card;
};
