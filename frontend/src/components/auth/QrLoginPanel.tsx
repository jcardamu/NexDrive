import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  XCircle,
} from 'lucide-react';
import { api, ApiError } from '@/api/client';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { formatQrVerificationCode } from './accountSwitch';
import { LocalQrCode } from './LocalQrCode';
import type { AuthResponse, QREventPayload } from '@/types/api';

type QrPanelStatus =
  | 'idle'
  | 'loading'
  | 'pending'
  | 'scanned'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'disabled'
  | 'error';

interface QrLoginPanelProps {
  onAuthenticated: (auth: AuthResponse) => void;
}

/**
 * Right column of the unified 2-column LoginPage: displays a local SVG QR code
 * bound via the HttpOnly `nexdrive_qr_init` cookie and listens on the live SSE
 * stream (`/api/v1/auth/qr/{id}/events`) with deterministic cleanup.
 */
export const QrLoginPanel: React.FC<QrLoginPanelProps> = ({ onAuthenticated }) => {
  const qrLoginEnabled = useCapabilitiesStore((s) => s.qrLoginEnabled);
  const capabilitiesLoaded = useCapabilitiesStore((s) => s.loaded);

  const [status, setStatus] = useState<QrPanelStatus>('idle');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [qrPayload, setQrPayload] = useState<string | null>(null);
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);
  const [totalDurationSec, setTotalDurationSec] = useState(120);
  const [remainingSecs, setRemainingSecs] = useState(120);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const esRef = useRef<EventSource | null>(null);
  const mountedRef = useRef(true);
  const exchangeStartedRef = useRef(false);
  const onAuthenticatedRef = useRef(onAuthenticated);
  onAuthenticatedRef.current = onAuthenticated;

  const closeStream = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
  }, []);

  const startChallenge = useCallback(async () => {
    closeStream();
    exchangeStartedRef.current = false;
    setStatus('loading');
    setErrorMessage(null);

    try {
      const res = await api.postQRInit();
      if (!mountedRef.current) return;

      const ttl = res.expires_in && res.expires_in > 0 ? res.expires_in : 120;
      const expMs = res.expires_at ? Date.parse(res.expires_at) : Date.now() + ttl * 1000;
      const finalExpMs = Number.isNaN(expMs) ? Date.now() + ttl * 1000 : expMs;

      setChallengeId(res.challenge_id);
      setQrPayload(res.qr_payload);
      setTotalDurationSec(ttl);
      setExpiresAtMs(finalExpMs);
      setRemainingSecs(Math.max(0, Math.ceil((finalExpMs - Date.now()) / 1000)));
      setStatus('pending');

      const es = new EventSource(api.getQREventsUrl(res.challenge_id), {
        withCredentials: true,
      });
      esRef.current = es;

      const handleEvent = (raw: MessageEvent) => {
        if (!mountedRef.current) return;
        let payload: QREventPayload | null = null;
        try {
          payload = JSON.parse(raw.data) as QREventPayload;
        } catch {
          return;
        }
        if (!payload) return;

        if (payload.event === 'qr.scanned' || payload.status === 'scanned') {
          setStatus('scanned');
        } else if (payload.event === 'qr.rejected' || payload.status === 'rejected') {
          closeStream();
          setStatus('rejected');
        } else if (payload.event === 'qr.expired' || payload.status === 'expired') {
          closeStream();
          setStatus('expired');
          setRemainingSecs(0);
        } else if (payload.event === 'qr.approved' || payload.status === 'approved') {
          closeStream();
          if (!payload.exchange_code || exchangeStartedRef.current) return;
          exchangeStartedRef.current = true;
          setStatus('approved');

          void api
            .postQRExchange({
              challenge_id: res.challenge_id,
              exchange_code: payload.exchange_code,
            })
            .then((auth) => {
              if (!mountedRef.current) return;
              onAuthenticatedRef.current(auth);
            })
            .catch((err) => {
              if (!mountedRef.current) return;
              exchangeStartedRef.current = false;
              setStatus('error');
              setErrorMessage(
                err instanceof Error
                  ? err.message
                  : 'No se pudo completar el inicio de sesión con QR.'
              );
            });
        }
      };

      es.addEventListener('qr.scanned', (ev) => handleEvent(ev as MessageEvent));
      es.addEventListener('qr.approved', (ev) => handleEvent(ev as MessageEvent));
      es.addEventListener('qr.rejected', (ev) => handleEvent(ev as MessageEvent));
      es.addEventListener('qr.expired', (ev) => handleEvent(ev as MessageEvent));
      es.onmessage = handleEvent;

      es.onerror = () => {
        if (!mountedRef.current) return;
        // If already terminal or exchange started, keep that state
        if (exchangeStartedRef.current) return;
        closeStream();
        if (Date.now() >= finalExpMs) {
          setStatus('expired');
          setRemainingSecs(0);
        }
      };
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && (err.status === 503 || err.code === 'QR_LOGIN_DISABLED')) {
        setStatus('disabled');
        return;
      }
      setStatus('error');
      setErrorMessage(
        err instanceof Error ? err.message : 'No se pudo iniciar el código QR.'
      );
    }
  }, [closeStream]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      closeStream();
    };
  }, [closeStream]);

  // Only disable automatically if capabilities explicitly say QR login is off;
  // never fire POST /auth/qr/init on initial mount (on-demand generation).
  useEffect(() => {
    if (!capabilitiesLoaded) return;
    if (!qrLoginEnabled) {
      closeStream();
      setStatus('disabled');
    } else if (status === 'disabled') {
      setStatus('idle');
    }
  }, [capabilitiesLoaded, qrLoginEnabled, status, closeStream]);

  // Countdown timer synced to challenge expiration
  useEffect(() => {
    if (!expiresAtMs || (status !== 'pending' && status !== 'scanned')) return;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
      setRemainingSecs(left);
      if (left <= 0) {
        closeStream();
        setStatus('expired');
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [expiresAtMs, status, closeStream]);

  const progressPct =
    totalDurationSec > 0 ? Math.min(100, Math.max(0, (remainingSecs / totalDurationSec) * 100)) : 0;

  const mm = String(Math.floor(remainingSecs / 60)).padStart(1, '0');
  const ss = String(remainingSecs % 60).padStart(2, '0');

  const isOverlayActive =
    status === 'expired' || status === 'rejected' || status === 'approved' || status === 'scanned';

  return (
    <div className="flex flex-col items-center justify-center text-center h-full space-y-5">
      <div className="space-y-1">
        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-primary/10 text-primary text-[11px] font-semibold">
          <Smartphone className="w-3.5 h-3.5" />
          Acceso rápido móvil
        </div>
        <h2 className="text-lg font-bold tracking-tight">Inicia sesión desde tu móvil</h2>
      </div>

      {status === 'disabled' ? (
        <div className="w-full max-w-[260px] rounded-2xl border border-dashed bg-muted/30 p-6 space-y-2.5">
          <Smartphone className="w-8 h-8 mx-auto text-muted-foreground/70" />
          <p className="text-xs font-medium text-foreground">Acceso por QR desactivado</p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            El administrador ha deshabilitado el inicio de sesión mediante código QR en este
            servidor.
          </p>
        </div>
      ) : status === 'idle' ? (
        <div className="w-full max-w-[272px] rounded-3xl border bg-muted/25 p-6 space-y-4">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-primary/10 text-primary flex items-center justify-center shadow-inner">
            <QrCode className="w-8 h-8" />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-foreground">
              Escanea un código desde tu móvil
            </p>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              Genera un código QR seguro de un solo uso válido durante 2 minutos y apruébalo con tu
              PIN desde la app de NexDrive.
            </p>
          </div>
          <button
            type="button"
            data-testid="qr-show-button"
            onClick={() => void startChallenge()}
            disabled={!capabilitiesLoaded}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold shadow-sm hover:opacity-95 disabled:opacity-50"
          >
            {capabilitiesLoaded ? (
              <QrCode className="w-4 h-4" />
            ) : (
              <Loader2 className="w-4 h-4 animate-spin" />
            )}
            Mostrar código QR
          </button>
        </div>
      ) : status === 'error' ? (
        <div className="w-full max-w-[260px] rounded-2xl border border-destructive/25 bg-destructive/5 p-6 space-y-3">
          <AlertCircle className="w-8 h-8 mx-auto text-destructive" />
          <p className="text-xs text-destructive font-medium leading-relaxed">
            {errorMessage ?? 'Error al generar el código QR.'}
          </p>
          <button
            type="button"
            onClick={() => void startChallenge()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Generar nuevo código
          </button>
        </div>
      ) : (
        <>
          <div className="relative p-3.5 rounded-3xl bg-white border border-slate-200 shadow-lg">
            {status === 'loading' || !qrPayload ? (
              <div className="w-[184px] h-[184px] flex flex-col items-center justify-center gap-2 text-slate-500">
                <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                <span className="text-[11px] font-medium">Generando QR seguro...</span>
              </div>
            ) : (
              <LocalQrCode
                value={qrPayload}
                size={184}
                fgColor="#0f172a"
                bgColor="#ffffff"
                title="Código QR para iniciar sesión desde tu móvil"
                className={isOverlayActive ? 'opacity-20 transition-opacity' : 'transition-opacity'}
              />
            )}

            {status === 'scanned' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-3xl bg-white/85 backdrop-blur-[2px] p-4 text-slate-900">
                <ShieldCheck className="w-9 h-9 text-blue-600 animate-pulse" />
                <p className="text-xs font-semibold leading-snug">
                  Código escaneado, confirma en tu móvil...
                </p>
              </div>
            )}

            {status === 'approved' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-3xl bg-white/90 backdrop-blur-[2px] p-4 text-slate-900">
                <CheckCircle2 className="w-10 h-10 text-emerald-600" />
                <p className="text-xs font-semibold text-emerald-700">
                  ¡Acceso aprobado! Entrando...
                </p>
              </div>
            )}

            {status === 'rejected' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 rounded-3xl bg-white/92 backdrop-blur-[2px] p-4 text-slate-900">
                <XCircle className="w-9 h-9 text-rose-600" />
                <p className="text-xs font-semibold text-rose-700">Acceso rechazado</p>
                <button
                  type="button"
                  onClick={() => void startChallenge()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 text-white text-[11px] font-semibold hover:bg-blue-700"
                >
                  <RefreshCw className="w-3 h-3" />
                  Generar nuevo código
                </button>
              </div>
            )}

            {status === 'expired' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 rounded-3xl bg-white/92 backdrop-blur-[2px] p-4 text-slate-900">
                <AlertCircle className="w-9 h-9 text-amber-600" />
                <p className="text-xs font-semibold text-slate-800">Expirado</p>
                <button
                  type="button"
                  onClick={() => void startChallenge()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 text-white text-[11px] font-semibold hover:bg-blue-700"
                >
                  <RefreshCw className="w-3 h-3" />
                  Generar nuevo código
                </button>
              </div>
            )}
          </div>

          {/* 2-minute countdown bar */}
          <div className="w-full max-w-[220px] space-y-1.5">
            <div className="h-1 w-full rounded-full bg-muted overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  remainingSecs <= 20 ? 'bg-amber-500' : 'bg-primary'
                }`}
                style={{ width: `${status === 'pending' || status === 'scanned' ? progressPct : 0}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span className="truncate font-medium">
                {status === 'pending' && 'Esperando escaneo'}
                {status === 'scanned' && 'Confirmando en móvil...'}
                {status === 'approved' && '¡Acceso aprobado!'}
                {status === 'rejected' && 'Acceso rechazado'}
                {status === 'expired' && 'Código expirado'}
                {status === 'loading' && 'Iniciando...'}
              </span>
              {(status === 'pending' || status === 'scanned') && (
                <span className="font-mono tabular-nums shrink-0 ml-2">
                  {mm}:{ss}
                </span>
              )}
            </div>
          </div>

          {/* Instructions + XXXX-XXXX verification code */}
          <div className="space-y-2.5 max-w-[260px]">
            <p className="text-xs text-muted-foreground leading-relaxed">
              Abre <strong className="text-foreground">NexDrive</strong> en tu móvil, ve a{' '}
              <span className="text-foreground font-medium">Seguridad → Escanear un código</span> y
              confirma con tu PIN de 6 dígitos.
            </p>

            {challengeId && (
              <div className="inline-flex flex-col items-center gap-0.5 px-4 py-2 rounded-xl border bg-muted/40">
                <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
                  Código de verificación
                </span>
                <code
                  data-testid="qr-verification-code"
                  className="font-mono text-base font-bold tracking-[0.2em] text-foreground select-all"
                >
                  {formatQrVerificationCode(challengeId)}
                </code>
              </div>
            )}

            {(status === 'pending' || status === 'scanned') && (
              <div>
                <button
                  type="button"
                  onClick={() => void startChallenge()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent"
                >
                  <RefreshCw className="w-3 h-3" />
                  Generar nuevo código
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
