import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Fingerprint,
  Flashlight,
  FlashlightOff,
  Loader2,
  Monitor,
  QrCode,
  ShieldAlert,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { mobileApi, MobileApiError } from './mobileApi';
import {
  checkBiometricAvailability,
  hasNativeBarcodeScanner,
  scanBarcodeNative,
  toggleNativeTorch,
  verifyBiometric,
} from './nativeAdapter';
import type { QRScanResult } from './types';

interface QRScannerApproveModalProps {
  open: boolean;
  initialChallengeId?: string | null;
  onClose: () => void;
}

function parseChallengeIdFromRaw(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('nexdrive-qr://') || trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      const fromParam = parsed.searchParams.get('c') || parsed.searchParams.get('challenge_id');
      if (fromParam) return fromParam;
    } catch {
      // fall through
    }
  }
  return trimmed;
}

function formatVerificationCode(challengeId: string): string {
  const cleaned = challengeId.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (cleaned.length >= 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
  }
  return cleaned.padEnd(8, '0').replace(/(.{4})(.{4})/, '$1-$2');
}

function parseUserAgentSummary(ua: string): string {
  if (!ua) return 'Navegador desconocido';
  let browser = 'Navegador';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  let os = 'SO desconocido';
  if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad/i.test(ua)) os = 'iOS';

  return `${browser} · ${os}`;
}

export const QRScannerApproveModal: React.FC<QRScannerApproveModalProps> = ({
  open,
  initialChallengeId,
  onClose,
}) => {
  const [step, setStep] = useState<'scan' | 'review' | 'done'>('scan');
  const [manualInput, setManualInput] = useState('');
  const [torchOn, setTorchOn] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanData, setScanData] = useState<QRScanResult | null>(null);
  const [pin, setPin] = useState('');
  const [biometricConfirmed, setBiometricConfirmed] = useState(false);
  const [bioAvailable, setBioAvailable] = useState(false);
  const [outcome, setOutcome] = useState<'approved' | 'rejected' | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep('scan');
    setError(null);
    setPin('');
    setScanData(null);
    setOutcome(null);
    setBiometricConfirmed(false);
    setManualInput('');
    void checkBiometricAvailability().then(setBioAvailable);

    if (initialChallengeId) {
      void submitScan(initialChallengeId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialChallengeId]);

  const submitScan = async (raw: string) => {
    const challengeId = parseChallengeIdFromRaw(raw);
    if (!challengeId) {
      setError('Código QR o desafío no válido.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await mobileApi.scanQRChallenge(challengeId);
      setScanData(result);
      setStep('review');
    } catch (err) {
      setError(
        err instanceof MobileApiError
          ? err.message
          : 'No se pudo validar el código QR. Puede haber caducado.'
      );
    } finally {
      setLoading(false);
    }
  };

  const handleNativeScan = async () => {
    setError(null);
    setLoading(true);
    try {
      const raw = await scanBarcodeNative();
      if (raw) {
        await submitScan(raw);
      } else {
        setError('Escáner nativo no disponible en este navegador. Usa el código manual.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al abrir la cámara.');
    } finally {
      setLoading(false);
    }
  };

  const handleToggleTorch = async () => {
    const next = !torchOn;
    const ok = await toggleNativeTorch(next);
    if (ok) {
      setTorchOn(next);
    } else {
      toast.info('Linterna disponible solo durante el escaneo en dispositivo nativo.');
    }
  };

  const handleBiometricStep = async () => {
    const ok = await verifyBiometric('Autorizar inicio de sesión web en NexDrive');
    if (ok) {
      setBiometricConfirmed(true);
      toast.success('Identidad biométrica confirmada. Introduce tu PIN de 6 dígitos.');
    }
  };

  const handleApprove = async () => {
    if (!scanData) return;
    if (!/^[0-9]{6}$/.test(pin)) {
      setError('Introduce tu PIN de seguridad de 6 dígitos.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await mobileApi.approveQRChallenge(scanData.challenge_id, pin);
      setOutcome('approved');
      setStep('done');
      toast.success('Inicio de sesión aprobado');
    } catch (err) {
      setPin('');
      if (err instanceof MobileApiError && err.status === 429) {
        setError(
          `Demasiados intentos fallidos. Bloqueado temporalmente${
            err.retryAfterSeconds ? ` (${err.retryAfterSeconds}s)` : ''
          }.`
        );
      } else {
        setError(err instanceof Error ? err.message : 'PIN incorrecto o sesión expirada.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleReject = async () => {
    if (!scanData) return;
    setLoading(true);
    setError(null);
    try {
      await mobileApi.rejectQRChallenge(scanData.challenge_id);
      setOutcome('rejected');
      setStep('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo rechazar la solicitud.');
    } finally {
      setLoading(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div
        className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-card text-card-foreground border shadow-2xl p-5 space-y-4 max-h-[92vh] overflow-y-auto"
        style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <QrCode className="w-5 h-5 text-primary" />
            <h2 className="text-base font-semibold">Inicio de sesión con QR</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="p-2 rounded-full hover:bg-accent text-muted-foreground"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* STEP 1: SCAN */}
        {step === 'scan' && (
          <div className="space-y-4">
            <div className="relative aspect-[4/3] w-full rounded-2xl bg-slate-950 border border-border overflow-hidden flex flex-col items-center justify-center text-white p-4">
              {/* Viewfinder corners */}
              <div className="absolute inset-8 pointer-events-none">
                <div className="w-7 h-7 border-t-4 border-l-4 border-primary rounded-tl-lg absolute top-0 left-0" />
                <div className="w-7 h-7 border-t-4 border-r-4 border-primary rounded-tr-lg absolute top-0 right-0" />
                <div className="w-7 h-7 border-b-4 border-l-4 border-primary rounded-bl-lg absolute bottom-0 left-0" />
                <div className="w-7 h-7 border-b-4 border-r-4 border-primary rounded-br-lg absolute bottom-0 right-0" />
              </div>

              <button
                type="button"
                onClick={() => void handleToggleTorch()}
                aria-label={torchOn ? 'Apagar linterna' : 'Encender linterna'}
                className="absolute top-3 right-3 p-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white"
              >
                {torchOn ? <Flashlight className="w-5 h-5" /> : <FlashlightOff className="w-5 h-5" />}
              </button>

              <QrCode className="w-12 h-12 text-white/60 mb-3" />
              <p className="text-xs text-white/80 text-center max-w-[230px]">
                Escanea el código QR que aparece en la pantalla de inicio de sesión web de NexDrive.
              </p>

              <button
                type="button"
                onClick={() => void handleNativeScan()}
                disabled={loading}
                className="mt-4 min-h-[44px] px-5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold flex items-center gap-2 disabled:opacity-50"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <QrCode className="w-4 h-4" />}
                {hasNativeBarcodeScanner() ? 'Abrir escáner de cámara' : 'Escanear QR'}
              </button>
            </div>

            {/* Manual fallback */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitScan(manualInput);
              }}
              className="space-y-2"
            >
              <label htmlFor="qr-manual-code" className="text-xs font-medium text-muted-foreground">
                ¿Problemas con la cámara? Introduce el código manual (XXXX-XXXX o payload)
              </label>
              <div className="flex gap-2">
                <input
                  id="qr-manual-code"
                  type="text"
                  value={manualInput}
                  onChange={(e) => setManualInput(e.target.value)}
                  placeholder="XXXX-XXXX o nexdrive-qr://..."
                  className="flex-1 min-h-[44px] px-3 rounded-xl border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                />
                <button
                  type="submit"
                  disabled={loading || !manualInput.trim()}
                  className="min-h-[44px] px-4 rounded-xl bg-secondary text-secondary-foreground font-medium text-sm disabled:opacity-50"
                >
                  Validar
                </button>
              </div>
            </form>

            {error && (
              <div className="flex items-start gap-2 p-3 rounded-xl bg-destructive/10 text-destructive text-xs">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}
          </div>
        )}

        {/* STEP 2: REVIEW & PIN APPROVAL */}
        {step === 'review' && scanData && (
          <div className="space-y-4">
            <div className="p-4 rounded-2xl border bg-muted/40 space-y-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-primary/15 text-primary flex items-center justify-center shrink-0">
                  <Monitor className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold truncate">
                    {parseUserAgentSummary(scanData.requester_user_agent)}
                  </p>
                  <p className="text-xs text-muted-foreground">IP: {scanData.requester_ip}</p>
                </div>
              </div>

              <div className="rounded-xl bg-background border p-3 text-center">
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  Código de verificación
                </p>
                <p className="text-2xl font-mono font-bold tracking-widest text-primary mt-0.5">
                  {formatVerificationCode(scanData.challenge_id)}
                </p>
                <p className="text-[11px] text-muted-foreground mt-1">
                  Confirma que el navegador web sea tuyo antes de aprobar.
                </p>
              </div>
            </div>

            {!scanData.has_security_pin ? (
              <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-300 text-xs">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Aún no has configurado un PIN de seguridad de 6 dígitos. Ve a Ajustes de seguridad
                  en tu cuenta para crearlo antes de aprobar sesiones por QR.
                </span>
              </div>
            ) : (
              <div className="space-y-3">
                {bioAvailable && !biometricConfirmed && (
                  <button
                    type="button"
                    onClick={() => void handleBiometricStep()}
                    className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl border border-primary/40 text-primary font-medium text-sm hover:bg-primary/5"
                  >
                    <Fingerprint className="w-4 h-4" />
                    Confirmar con biometría
                  </button>
                )}

                <div className="space-y-1.5">
                  <label htmlFor="qr-approve-pin" className="text-xs font-medium">
                    PIN de seguridad (6 dígitos)
                  </label>
                  <input
                    id="qr-approve-pin"
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    className="w-full min-h-[48px] text-center tracking-[0.6em] font-mono text-xl rounded-xl border bg-background focus:outline-none focus:ring-2 focus:ring-primary/50"
                  />
                </div>
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 p-3 rounded-xl bg-destructive/10 text-destructive text-xs">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={loading}
                onClick={() => void handleReject()}
                className="min-h-[46px] rounded-xl border border-destructive/40 text-destructive font-semibold text-sm hover:bg-destructive/10 disabled:opacity-50"
              >
                Rechazar
              </button>
              <button
                type="button"
                disabled={loading || !scanData.has_security_pin || pin.length !== 6}
                onClick={() => void handleApprove()}
                className="min-h-[46px] rounded-xl bg-primary text-primary-foreground font-semibold text-sm flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                Aprobar acceso
              </button>
            </div>
          </div>
        )}

        {/* STEP 3: DONE */}
        {step === 'done' && (
          <div className="py-6 text-center space-y-3">
            {outcome === 'approved' ? (
              <>
                <CheckCircle2 className="w-12 h-12 text-emerald-500 mx-auto" />
                <h3 className="text-base font-semibold">Sesión aprobada</h3>
                <p className="text-xs text-muted-foreground">
                  El navegador web iniciará sesión automáticamente en unos instantes.
                </p>
              </>
            ) : (
              <>
                <ShieldAlert className="w-12 h-12 text-amber-500 mx-auto" />
                <h3 className="text-base font-semibold">Solicitud rechazada</h3>
                <p className="text-xs text-muted-foreground">
                  No se ha concedido acceso al navegador solicitante.
                </p>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              className="mt-2 min-h-[44px] px-6 rounded-xl bg-primary text-primary-foreground font-semibold text-sm"
            >
              Listo
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
