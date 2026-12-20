import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Clock,
  Laptop,
  Loader2,
  Lock,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';
import { formatLockoutCountdown, parseUserAgentSummary } from '@/lib/passwordPolicy';
import { isNativeApp } from '@/lib/platform';
import { extractChallengeId, formatQrVerificationCode } from './accountSwitch';
import type { QRScanResponse } from '@/types/api';

interface QrAuthorizeModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialChallengeId?: string;
  onNeedPinSetup?: () => void;
}

/**
 * Allows an authenticated user (mobile or web) to scan/enter a desktop QR
 * challenge ID, inspect requester browser/OS/IP + matching `XXXX-XXXX` code,
 * and approve (with their 6-digit Argon2id Security PIN) or reject the login.
 */
export const QrAuthorizeModal: React.FC<QrAuthorizeModalProps> = ({
  open,
  onOpenChange,
  initialChallengeId = '',
  onNeedPinSetup,
}) => {
  const [rawInput, setRawInput] = useState(initialChallengeId);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<QRScanResponse | null>(null);
  const [pin, setPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockoutRemaining, setLockoutRemaining] = useState(0);
  const [doneState, setDoneState] = useState<'approved' | 'rejected' | null>(null);

  useEffect(() => {
    if (open) {
      setRawInput(initialChallengeId);
      setScanResult(null);
      setPin('');
      setError(null);
      setDoneState(null);
      setLockoutRemaining(0);
    }
  }, [open, initialChallengeId]);

  useEffect(() => {
    if (lockoutRemaining <= 0) return;
    const t = window.setInterval(() => {
      setLockoutRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(t);
  }, [lockoutRemaining]);

  const handleOpenNativeScanner = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nexdrive:open-qr-scanner'));
    }
  };

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const challengeId = extractChallengeId(rawInput);
    if (!challengeId) {
      setError('Introduce el identificador del código QR o pega el enlace completo.');
      return;
    }
    setError(null);
    setScanning(true);
    try {
      const res = await api.postQRScan({ challenge_id: challengeId });
      setScanResult(res);
      setPin('');
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No se pudo validar el código QR. Puede haber expirado.'
      );
    } finally {
      setScanning(false);
    }
  };

  const handleApprove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scanResult || pin.length !== 6 || lockoutRemaining > 0) return;
    setError(null);
    setSubmitting(true);
    try {
      await api.postQRApprove({ challenge_id: scanResult.challenge_id, pin });
      setDoneState('approved');
      toast.success('Acceso aprobado para el navegador');
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const secs =
          err.retryAfterSeconds && err.retryAfterSeconds > 0 ? err.retryAfterSeconds : 60;
        setLockoutRemaining(secs);
        setError(null);
        return;
      }
      setError(
        err instanceof Error ? err.message : 'PIN incorrecto o solicitud expirada.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleReject = async () => {
    if (!scanResult) return;
    setError(null);
    setSubmitting(true);
    try {
      await api.postQRReject({ challenge_id: scanResult.challenge_id });
      setDoneState('rejected');
      toast.info('Solicitud de acceso rechazada');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo rechazar la solicitud.');
    } finally {
      setSubmitting(false);
    }
  };

  const uaSummary = scanResult ? parseUserAgentSummary(scanResult.requester_user_agent) : null;
  const isLocked = lockoutRemaining > 0;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Autorizar acceso PC"
      description="Confirma un inicio de sesión mediante código QR desde este dispositivo."
      maxWidthClass="max-w-md"
    >
      {doneState === 'approved' ? (
        <div className="space-y-4 text-center py-2">
          <CheckCircle2 className="w-11 h-11 mx-auto text-emerald-500" />
          <div className="space-y-1">
            <h3 className="text-base font-semibold">¡Acceso autorizado!</h3>
            <p className="text-xs text-muted-foreground">
              El otro navegador ya está iniciando sesión en tu cuenta.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold"
          >
            Listo
          </button>
        </div>
      ) : doneState === 'rejected' ? (
        <div className="space-y-4 text-center py-2">
          <XCircle className="w-11 h-11 mx-auto text-rose-500" />
          <div className="space-y-1">
            <h3 className="text-base font-semibold">Acceso rechazado</h3>
            <p className="text-xs text-muted-foreground">
              La solicitud ha sido cancelada y no se ha creado ninguna sesión.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="w-full py-2.5 rounded-xl border text-sm font-medium hover:bg-accent"
          >
            Cerrar
          </button>
        </div>
      ) : !scanResult ? (
        <form onSubmit={handleLookup} className="space-y-4">
          {isNativeApp() && (
            <button
              type="button"
              onClick={handleOpenNativeScanner}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl border border-primary/40 bg-primary/10 text-primary text-sm font-semibold hover:bg-primary/15"
            >
              <Camera className="w-4 h-4" />
              Escanear con la cámara
            </button>
          )}

          {error && (
            <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium">
              {error}
            </div>
          )}

          <div>
            <label
              htmlFor="qr-challenge-input"
              className="block text-xs font-medium text-muted-foreground mb-1.5"
            >
              Código del desafío o enlace QR
            </label>
            <input
              id="qr-challenge-input"
              data-autofocus="true"
              type="text"
              required
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              placeholder="nexdrive-qr://login?c=... o ID del desafío"
              className="w-full rounded-xl border bg-background px-3.5 py-2.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary"
            />
            <p className="text-[11px] text-muted-foreground mt-1.5">
              Escanea el código QR desde la app móvil o introduce el código mostrado bajo el QR.
            </p>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={scanning || !rawInput.trim()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
            >
              {scanning && <Loader2 className="w-4 h-4 animate-spin" />}
              Continuar
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={handleApprove} className="space-y-4">
          <div className="rounded-2xl border bg-muted/30 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Laptop className="w-4 h-4 text-primary" />
                <span>
                  {uaSummary?.browser} en {uaSummary?.os}
                </span>
              </div>
              <span className="font-mono text-xs text-muted-foreground">
                {scanResult.requester_ip}
              </span>
            </div>

            <div className="flex items-center justify-between rounded-xl border bg-background px-3.5 py-2">
              <span className="text-[11px] text-muted-foreground">Código de verificación</span>
              <code className="font-mono text-sm font-bold tracking-[0.18em]">
                {formatQrVerificationCode(scanResult.challenge_id)}
              </code>
            </div>

            <p className="text-[11px] text-muted-foreground">
              Comprueba que este código coincida exactamente con el que muestra la pantalla del PC.
            </p>
          </div>

          {!scanResult.has_security_pin ? (
            <div className="space-y-3">
              <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Aún no tienes configurado un PIN de seguridad de 6 dígitos. Configúralo antes de
                  autorizar accesos por QR.
                </span>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleReject()}
                  disabled={submitting}
                  className="flex-1 py-2.5 rounded-xl border border-destructive/30 text-destructive text-xs font-semibold hover:bg-destructive/10"
                >
                  Rechazar
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    onNeedPinSetup?.();
                  }}
                  className="flex-1 py-2.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold"
                >
                  Configurar PIN
                </button>
              </div>
            </div>
          ) : (
            <>
              {isLocked && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 p-3 rounded-xl bg-destructive/10 border border-destructive/25 text-xs text-destructive font-medium"
                >
                  <Clock className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    PIN bloqueado temporalmente. Inténtalo en{' '}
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

              <div>
                <label
                  htmlFor="qr-approve-pin"
                  className="block text-xs font-medium text-muted-foreground mb-1.5"
                >
                  Tu PIN de seguridad (6 dígitos)
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    id="qr-approve-pin"
                    type="password"
                    inputMode="numeric"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                    autoFocus
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    className="w-full rounded-xl border bg-background pl-10 pr-4 py-2.5 text-center text-lg font-mono tracking-[0.4em] focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleReject()}
                  disabled={submitting}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl border border-destructive/30 text-destructive text-sm font-semibold hover:bg-destructive/10 disabled:opacity-50"
                >
                  <XCircle className="w-4 h-4" />
                  Rechazar
                </button>
                <button
                  type="submit"
                  disabled={submitting || isLocked || pin.length !== 6}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-4 h-4" />
                  )}
                  Autorizar acceso
                </button>
              </div>
            </>
          )}
        </form>
      )}
    </Dialog>
  );
};
