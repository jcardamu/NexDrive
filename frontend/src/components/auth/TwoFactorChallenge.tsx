import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Clock,
  KeyRound,
  Loader2,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { api, ApiError } from '@/api/client';
import { formatLockoutCountdown } from '@/lib/passwordPolicy';
import { getDeviceDisplayName } from '@/mobile/biometricLogin';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { AuthResponse } from '@/types/api';

interface TwoFactorChallengeProps {
  challengeToken: string;
  accountHint?: string;
  onSuccess: (auth: AuthResponse) => void;
  onBack: () => void;
  onExpired?: () => void;
}

/**
 * Reusable 6-digit TOTP or single-use recovery code challenge with live
 * 429 lockout countdown (`Retry-After`).
 */
export const TwoFactorChallenge: React.FC<TwoFactorChallengeProps> = ({
  challengeToken,
  accountHint,
  onSuccess,
  onBack,
  onExpired,
}) => {
  const mfaTrustDays = useCapabilitiesStore((s) => s.mfaTrustDays);
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [trustDevice, setTrustDevice] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockoutRemaining, setLockoutRemaining] = useState(0);

  useEffect(() => {
    if (lockoutRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setLockoutRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutRemaining]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (lockoutRemaining > 0) return;
    setError(null);
    setSubmitting(true);
    try {
      const trustPayload = {
        trust_device: mfaTrustDays > 0 ? trustDevice : false,
        device_name: getDeviceDisplayName(),
      };
      const auth = await api.post2FAVerify(
        useRecoveryCode
          ? { challenge_token: challengeToken, recovery_code: recoveryCode.trim(), ...trustPayload }
          : { challenge_token: challengeToken, code: totpCode.trim(), ...trustPayload }
      );
      onSuccess(auth);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const secs =
          err.retryAfterSeconds && err.retryAfterSeconds > 0 ? err.retryAfterSeconds : 60;
        setLockoutRemaining(secs);
        setError(null);
        return;
      }
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        (err.code === 'CHALLENGE_EXPIRED' || err.code === 'INVALID_CHALLENGE')
      ) {
        onExpired?.();
        setError('La verificación 2FA ha expirado. Inicia sesión de nuevo.');
        return;
      }
      setError(err instanceof Error ? err.message : 'Código de verificación inválido');
    } finally {
      setSubmitting(false);
    }
  };

  const isLocked = lockoutRemaining > 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-col items-center text-center space-y-2">
        <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-lg">
          <ShieldCheck className="w-6 h-6" />
        </div>
        <h2 className="text-xl font-bold tracking-tight">Verificación en dos pasos</h2>
        <p className="text-xs text-muted-foreground">
          {accountHint
            ? `Introduce el código de seguridad para ${accountHint}.`
            : 'Introduce el código temporal de tu aplicación autenticadora.'}
        </p>
      </div>

      {isLocked && (
        <div
          role="alert"
          className="flex items-start gap-2.5 p-3.5 rounded-xl bg-destructive/10 border border-destructive/25 text-xs text-destructive font-medium"
        >
          <Clock className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            Demasiados intentos fallidos. Inténtalo de nuevo en{' '}
            <strong className="font-mono tabular-nums">
              {formatLockoutCountdown(lockoutRemaining)}
            </strong>
            .
          </span>
        </div>
      )}

      {error && !isLocked && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium"
        >
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        {!useRecoveryCode ? (
          <div>
            <label
              htmlFor="totp-challenge-input"
              className="block text-xs font-medium text-muted-foreground mb-1.5"
            >
              Código de verificación (6 dígitos)
            </label>
            <div className="relative">
              <Smartphone className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                id="totp-challenge-input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                autoFocus
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full rounded-xl border bg-background pl-10 pr-4 py-2.5 text-center text-lg font-mono tracking-[0.35em] focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
          </div>
        ) : (
          <div>
            <label
              htmlFor="recovery-code-input"
              className="block text-xs font-medium text-muted-foreground mb-1.5"
            >
              Código de recuperación de un solo uso
            </label>
            <div className="relative">
              <KeyRound className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                id="recovery-code-input"
                type="text"
                required
                autoFocus
                minLength={6}
                maxLength={32}
                value={recoveryCode}
                onChange={(e) => setRecoveryCode(e.target.value)}
                placeholder="ABCD-EFGH-JKLM"
                className="w-full rounded-xl border bg-background pl-10 pr-4 py-2.5 font-mono text-sm uppercase tracking-wider focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
          </div>
        )}

        {mfaTrustDays > 0 && (
          <label className="flex items-start gap-2.5 p-3 rounded-xl border bg-muted/30 text-xs cursor-pointer select-none">
            <input
              id="trust-device-checkbox"
              type="checkbox"
              checked={trustDevice}
              onChange={(e) => setTrustDevice(e.target.checked)}
              className="mt-0.5 w-4 h-4 accent-primary rounded shrink-0"
            />
            <span className="space-y-0.5">
              <span className="font-medium text-foreground block">
                Confiar en este dispositivo durante {mfaTrustDays} {mfaTrustDays === 1 ? 'día' : 'días'}
              </span>
              <span className="text-[11px] text-muted-foreground block">
                No te volveremos a pedir Google Authenticator en este dispositivo durante este periodo.
              </span>
            </span>
          </label>
        )}

        <button
          type="submit"
          disabled={
            submitting ||
            isLocked ||
            (!useRecoveryCode && totpCode.length !== 6) ||
            (useRecoveryCode && recoveryCode.trim().length < 6)
          }
          className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
        >
          {submitting ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <ShieldCheck className="w-4 h-4" />
          )}
          Verificar y entrar
        </button>

        <div className="flex items-center justify-between text-xs pt-1">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Volver
          </button>
          <button
            type="button"
            onClick={() => {
              setUseRecoveryCode((v) => !v);
              setError(null);
            }}
            className="text-primary font-medium hover:underline"
          >
            {useRecoveryCode ? 'Usar código TOTP de 6 dígitos' : 'Usar código de recuperación'}
          </button>
        </div>
      </form>
    </div>
  );
};
