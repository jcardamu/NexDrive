import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Clock,
  Cloud,
  KeyRound,
  Loader2,
  LogIn,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { formatLockoutCountdown } from '@/lib/passwordPolicy';
import { useAuthStore } from '@/stores/authStore';

export const LoginPage: React.FC = () => {
  const navigate = useNavigate();
  const { setAuth, systemStatus, sessionNotice, setSessionNotice } = useAuthStore();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 2FA challenge state
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');

  // 429 Lockout live countdown state (seconds)
  const [lockoutRemaining, setLockoutRemaining] = useState(0);

  useEffect(() => {
    if (lockoutRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setLockoutRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutRemaining]);

  const handleLockoutOrError = (err: unknown, fallbackMessage: string) => {
    if (err instanceof ApiError && err.status === 429) {
      const secs = err.retryAfterSeconds && err.retryAfterSeconds > 0 ? err.retryAfterSeconds : 60;
      setLockoutRemaining(secs);
      setError(null);
      return;
    }
    setError(err instanceof Error ? err.message : fallbackMessage);
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (lockoutRemaining > 0) return;
    setError(null);
    setSessionNotice(null);
    setSubmitting(true);
    try {
      const res = await api.postLogin({
        email: email.trim(),
        password,
      });

      if ('requires_2fa' in res && res.requires_2fa && res.challenge_token) {
        setChallengeToken(res.challenge_token);
        setUseRecoveryCode(false);
        setTotpCode('');
        setRecoveryCode('');
        return;
      }

      if ('access_token' in res && res.user) {
        setAuth(res);
        toast.success(`Hola, ${res.user.name}`);
        navigate('/drive', { replace: true });
      }
    } catch (err) {
      handleLockoutOrError(err, 'Credenciales inválidas');
    } finally {
      setSubmitting(false);
    }
  };

  const handle2FASubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challengeToken || lockoutRemaining > 0) return;
    setError(null);
    setSubmitting(true);
    try {
      const auth = await api.post2FAVerify(
        useRecoveryCode
          ? { challenge_token: challengeToken, recovery_code: recoveryCode.trim() }
          : { challenge_token: challengeToken, code: totpCode.trim() }
      );
      setAuth(auth);
      toast.success(`Hola, ${auth.user.name}`);
      navigate('/drive', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code === 'CHALLENGE_EXPIRED') {
        setChallengeToken(null);
        setError('La verificación 2FA ha expirado. Inicia sesión de nuevo.');
        return;
      }
      handleLockoutOrError(err, 'Código de verificación inválido');
    } finally {
      setSubmitting(false);
    }
  };

  const isLocked = lockoutRemaining > 0;

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-background via-background to-primary/5">
      <div className="w-full max-w-md rounded-3xl border bg-card text-card-foreground shadow-2xl p-8 space-y-6">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-lg">
            {challengeToken ? <ShieldCheck className="w-6 h-6" /> : <Cloud className="w-6 h-6" />}
          </div>
          <h1 className="text-2xl font-bold tracking-tight">
            {challengeToken ? 'Verificación en dos pasos' : 'Iniciar sesión en NexDrive'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {challengeToken
              ? `Introduce el código de seguridad para ${email.trim() || 'tu cuenta'}.`
              : 'Accede a tus archivos, espacios y documentos compartidos.'}
          </p>
        </div>

        {sessionNotice && (
          <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-700 dark:text-amber-300 font-medium">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{sessionNotice}</span>
          </div>
        )}

        {isLocked && (
          <div
            role="alert"
            className="flex items-start gap-2.5 p-3.5 rounded-xl bg-destructive/10 border border-destructive/25 text-xs text-destructive font-medium"
          >
            <Clock className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              Demasiados intentos fallidos. Acceso bloqueado temporalmente. Inténtalo de nuevo en{' '}
              <strong className="font-mono tabular-nums">
                {formatLockoutCountdown(lockoutRemaining)}
              </strong>
              .
            </span>
          </div>
        )}

        {error && !isLocked && (
          <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium">
            {error}
          </div>
        )}

        {!challengeToken ? (
          <form onSubmit={handleLoginSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                Correo electrónico
              </label>
              <input
                type="email"
                required
                autoFocus
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="tu@correo.com"
                className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                Contraseña
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <button
              type="submit"
              disabled={submitting || isLocked}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <LogIn className="w-4 h-4" />
              )}
              {isLocked ? 'Acceso bloqueado temporalmente' : 'Entrar'}
            </button>
          </form>
        ) : (
          <form onSubmit={handle2FASubmit} className="space-y-4">
            {!useRecoveryCode ? (
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                  Código de verificación (6 dígitos)
                </label>
                <div className="relative">
                  <Smartphone className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    inputMode="numeric"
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
                <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                  Código de recuperación de un solo uso
                </label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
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

            <button
              type="submit"
              disabled={submitting || isLocked}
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
                onClick={() => {
                  setChallengeToken(null);
                  setError(null);
                }}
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
                {useRecoveryCode
                  ? 'Usar código TOTP de 6 dígitos'
                  : 'Usar código de recuperación'}
              </button>
            </div>
          </form>
        )}

        {!challengeToken && systemStatus?.registration_open && (
          <p className="text-center text-xs text-muted-foreground">
            ¿No tienes cuenta?{' '}
            <Link to="/register" className="text-primary font-medium hover:underline">
              Crear una cuenta
            </Link>
          </p>
        )}
      </div>
    </div>
  );
};
