import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Popover from '@radix-ui/react-popover';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Cloud,
  Eye,
  EyeOff,
  Fingerprint,
  HelpCircle,
  KeyRound,
  Loader2,
  LogIn,
  Server,
  ShieldCheck,
  Smartphone,
  UserCheck,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { completeAccountSwitch, getInitials } from '@/components/auth/accountSwitch';
import { ForgotPasswordModal } from '@/components/auth/ForgotPasswordModal';
import { Mandatory2FASetup } from '@/components/auth/Mandatory2FASetup';
import { OAuthButtons } from '@/components/auth/OAuthButtons';
import { OtpCodeInput } from '@/components/auth/OtpCodeInput';
import { QrLoginPanel } from '@/components/auth/QrLoginPanel';
import { PasswordStrengthMeter } from '@/components/security/PasswordStrengthMeter';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { evaluatePasswordStrength, formatLockoutCountdown } from '@/lib/passwordPolicy';
import { getApiBaseUrl, isNativeApp } from '@/lib/platform';
import {
  clearStoredBiometricCredential,
  getDeviceDisplayName,
  getStoredBiometricCredential,
  getStoredMfaTrustToken,
  type StoredBiometricCredential,
} from '@/mobile/biometricLogin';
import { checkBiometricAvailability, verifyBiometric } from '@/mobile/nativeAdapter';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { AuthResponse, BrowserSessionSlot, Mandatory2FASetupResponse } from '@/types/api';

const OAUTH_ERROR_LABELS: Record<string, string> = {
  invalid_state: 'La sesión OAuth ha caducado o no es válida. Inténtalo de nuevo.',
  oauth_denied: 'Has cancelado el inicio de sesión con el proveedor externo.',
  email_not_verified:
    'El correo de tu cuenta externa no está verificado. Verifica tu email e inténtalo de nuevo.',
  account_not_authorized:
    'Esta cuenta externa no está autorizada para acceder a este servidor privado.',
  provider_disabled: 'Este proveedor de inicio de sesión no está habilitado.',
};

function base64UrlToArrayBuffer(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = window.atob(padded + '='.repeat(padLen));
  const buf = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return buf;
}

function arrayBufferToBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function formatSlotExpiry(secs: number): string {
  if (secs <= 0) return 'Expirada';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h >= 1) return `Activa · ${h} h ${m} min`;
  return `Activa · ${Math.max(1, m)} min`;
}

export const LoginPage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { setMfaSetup, systemStatus, sessionNotice, setSessionNotice } = useAuthStore();
  const mfaTrustDays = useCapabilitiesStore((s) => s.mfaTrustDays);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [switchingSlotId, setSwitchingSlotId] = useState<string | null>(null);
  const [removingSlotId, setRemovingSlotId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nativeApp = isNativeApp();
  const currentServerUrl = nativeApp
    ? getApiBaseUrl().replace(/\/api\/v1$/, '')
    : '';

  // Mobile responsive tab switch (<md)
  const [mobileTab, setMobileTab] = useState<'credentials' | 'qr'>('credentials');

  // Forgot password modal
  const [forgotOpen, setForgotOpen] = useState(false);

  // 2FA challenge state
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [challengeAccountHint, setChallengeAccountHint] = useState<string | null>(null);
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [trustDevice, setTrustDevice] = useState(true);
  const [verifying2FA, setVerifying2FA] = useState(false);
  const [twoFactorError, setTwoFactorError] = useState<string | null>(null);

  // WebAuthn Passkey login state
  const passkeySupported =
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials?.get);
  const [passkeySubmitting, setPasskeySubmitting] = useState(false);

  // Native biometric login state
  const [bioAvailable, setBioAvailable] = useState(false);
  const [storedBioCred, setStoredBioCred] = useState<StoredBiometricCredential | null>(null);
  const [bioSubmitting, setBioSubmitting] = useState(false);

  // Mandatory 2FA setup inline state
  const [localMfaSetup, setLocalMfaSetup] = useState<Mandatory2FASetupResponse | null>(null);

  // OAuth exchange progress state
  const [exchangingOAuth, setExchangingOAuth] = useState(false);
  const oauthExchangedRef = useRef<string | null>(null);

  // Password reset state (`?reset_token=...` or `/login/reset-password?token=...`)
  const resetToken =
    searchParams.get('reset_token') ??
    (location.pathname.endsWith('/reset-password') ? searchParams.get('token') : null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [resetDone, setResetDone] = useState(false);

  // 429 Lockout live countdown state (seconds)
  const [lockoutRemaining, setLockoutRemaining] = useState(0);

  useEffect(() => {
    if (lockoutRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setLockoutRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutRemaining]);

  useEffect(() => {
    if (!nativeApp) return;
    let active = true;
    void (async () => {
      const [available, cred] = await Promise.all([
        checkBiometricAvailability(),
        getStoredBiometricCredential(currentServerUrl || undefined),
      ]);
      if (!active) return;
      setBioAvailable(available);
      setStoredBioCred(cred);
    })();
    return () => {
      active = false;
    };
  }, [nativeApp, currentServerUrl]);

  // Browser multi-account session slots (web only)
  const browserSessionsQuery = useQuery({
    queryKey: ['auth', 'browser-sessions'],
    queryFn: () => api.listBrowserSessions(),
    enabled: !nativeApp,
    staleTime: 15_000,
    retry: false,
  });

  const browserSlots = useMemo<BrowserSessionSlot[]>(
    () => (browserSessionsQuery.data?.items ?? []).filter((s) => s.expires_in_seconds > 0),
    [browserSessionsQuery.data]
  );

  // Live email match against active browser sessions
  const matchingBrowserSlot = useMemo(() => {
    const target = email.trim().toLowerCase();
    if (!target || !target.includes('@')) return null;
    return browserSlots.find((s) => s.user.email.trim().toLowerCase() === target) ?? null;
  }, [email, browserSlots]);

  const finishAuthenticated = (auth: AuthResponse) => {
    completeAccountSwitch(queryClient, auth);
    toast.success(`Hola, ${auth.user.name}`);
    navigate('/drive', { replace: true });
  };

  const handleAuthFlowResult = (
    res: AuthResponse | { requires_2fa: true; challenge_token: string } | Mandatory2FASetupResponse
  ) => {
    if ('mfa_setup_required' in res && res.mfa_setup_required && res.setup_token) {
      setMfaSetup(res);
      setLocalMfaSetup(res);
      return;
    }
    if ('requires_2fa' in res && res.requires_2fa && res.challenge_token) {
      setChallengeToken(res.challenge_token);
      setError(null);
      return;
    }
    if ('access_token' in res && res.user) {
      finishAuthenticated(res);
    }
  };

  const processOAuthCallback = (
    params: { code?: string | null; error?: string | null },
    onAfterExchange?: () => void
  ) => {
    const oauthErr = params.error;
    if (oauthErr) {
      setError(
        OAUTH_ERROR_LABELS[oauthErr] ??
          `No se pudo completar el inicio de sesión externo (${oauthErr}).`
      );
      onAfterExchange?.();
      return;
    }

    const oauthCode = params.code;
    if (!oauthCode || oauthExchangedRef.current === oauthCode) return;

    oauthExchangedRef.current = oauthCode;
    setExchangingOAuth(true);
    setError(null);

    void api
      .postOAuthExchange({
        exchange_code: oauthCode,
        ...(nativeApp ? { client_type: 'mobile' } : {}),
      })
      .then((res) => {
        onAfterExchange?.();
        handleAuthFlowResult(res);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 429) {
          setLockoutRemaining(
            err.retryAfterSeconds && err.retryAfterSeconds > 0 ? err.retryAfterSeconds : 60
          );
        } else {
          setError(
            err instanceof Error
              ? err.message
              : 'El enlace de acceso externo ha expirado. Inténtalo de nuevo.'
          );
        }
      })
      .finally(() => {
        setExchangingOAuth(false);
      });
  };

  // Handle OAuth callback params from web redirect (`?oauth_code=...`, `?exchange_code=...`, `?error=...`)
  useEffect(() => {
    const oauthErr = searchParams.get('error');
    const oauthCode = searchParams.get('oauth_code') ?? searchParams.get('exchange_code');
    if (!oauthErr && !oauthCode) return;
    processOAuthCallback({ code: oauthCode, error: oauthErr }, () => {
      const next = new URLSearchParams(searchParams);
      next.delete('error');
      next.delete('oauth_code');
      next.delete('exchange_code');
      setSearchParams(next, { replace: true });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Handle OAuth callback dispatched by native mobile deep link (`nexdrive://auth/oauth-callback`)
  useEffect(() => {
    type PendingOAuthWindow = {
      __nexdrivePendingOAuthCallback?: {
        exchange_code?: string;
        oauth_code?: string;
        error?: string;
      };
    };
    const win = window as unknown as PendingOAuthWindow;

    const consumePending = (detail?: {
      exchange_code?: string;
      oauth_code?: string;
      error?: string;
    }) => {
      const payload = detail ?? win.__nexdrivePendingOAuthCallback;
      delete win.__nexdrivePendingOAuthCallback;
      if (!payload) return;
      processOAuthCallback({
        code: payload.exchange_code ?? payload.oauth_code ?? null,
        error: payload.error ?? null,
      });
    };

    if (win.__nexdrivePendingOAuthCallback) {
      consumePending();
    }

    const onNativeOAuthCallback = (evt: Event) => {
      const detail = (evt as CustomEvent<{
        exchange_code?: string;
        oauth_code?: string;
        error?: string;
      }>).detail;
      consumePending(detail);
    };

    window.addEventListener('nexdrive:oauth-callback', onNativeOAuthCallback);
    return () => {
      window.removeEventListener('nexdrive:oauth-callback', onNativeOAuthCallback);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleLockoutOrError = (err: unknown, fallbackMessage: string) => {
    if (err instanceof ApiError && err.status === 429) {
      const secs =
        err.retryAfterSeconds && err.retryAfterSeconds > 0 ? err.retryAfterSeconds : 60;
      setLockoutRemaining(secs);
      setError(null);
      return;
    }
    setError(err instanceof Error ? err.message : fallbackMessage);
  };

  const handleSwitchSlot = async (slot: BrowserSessionSlot) => {
    setError(null);
    setSessionNotice(null);
    setSwitchingSlotId(slot.slot_id);
    try {
      const auth = await api.switchBrowserSession(slot.slot_id);
      finishAuthenticated(auth);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'La sesión guardada ha expirado. Introduce tu contraseña.'
      );
      void browserSessionsQuery.refetch();
    } finally {
      setSwitchingSlotId(null);
    }
  };

  const handleRemoveSlot = async (e: React.MouseEvent, slot: BrowserSessionSlot) => {
    e.stopPropagation();
    setRemovingSlotId(slot.slot_id);
    try {
      await api.deleteBrowserSession(slot.slot_id);
      await browserSessionsQuery.refetch();
      toast.success(`Sesión de ${slot.user.email} cerrada en este navegador`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo cerrar la sesión');
    } finally {
      setRemovingSlotId(null);
    }
  };

  const handleBiometricLogin = async () => {
    if (!storedBioCred || bioSubmitting || isLocked) return;
    setError(null);
    setSessionNotice(null);
    setBioSubmitting(true);
    try {
      const verified = await verifyBiometric('Inicia sesión en NexDrive con tu huella');
      if (!verified) {
        return;
      }
      const trustToken = await getStoredMfaTrustToken(
        currentServerUrl || undefined,
        storedBioCred.email || undefined
      );
      const res = await api.postBiometricLogin({
        biometric_token: storedBioCred.biometric_token,
        client_type: 'mobile',
        ...(trustToken ? { mfa_trust_token: trustToken } : {}),
      });
      if ('requires_2fa' in res && res.requires_2fa && res.challenge_token) {
        setChallengeAccountHint(storedBioCred.email || null);
      }
      handleAuthFlowResult(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await clearStoredBiometricCredential(currentServerUrl || undefined);
        setStoredBioCred(null);
        setError(
          'Tu huella dactilar guardada ha sido revocada o ha caducado. Inicia sesión con tu contraseña y vuelve a activarla en Seguridad.'
        );
        return;
      }
      handleLockoutOrError(err, 'No se pudo iniciar sesión con huella dactilar.');
    } finally {
      setBioSubmitting(false);
    }
  };

  const handlePasskeyLogin = async () => {
    if (!passkeySupported || passkeySubmitting || submitting || isLocked) return;
    setError(null);
    setSessionNotice(null);
    setPasskeySubmitting(true);
    try {
      const beginResp = await api.beginPasskeyLogin(email.trim() || undefined);
      const rawOptions = (
        beginResp && typeof beginResp === 'object' && 'publicKey' in beginResp
          ? (beginResp as { publicKey: Record<string, unknown> }).publicKey
          : beginResp
      ) as Record<string, unknown>;
      const challengeRaw = rawOptions.challenge;
      if (typeof challengeRaw !== 'string') {
        throw new Error('Respuesta de desafío Passkey inválida.');
      }
      const allowCredsRaw = Array.isArray(rawOptions.allowCredentials)
        ? rawOptions.allowCredentials
        : undefined;
      const publicKey: PublicKeyCredentialRequestOptions = {
        ...(rawOptions as unknown as PublicKeyCredentialRequestOptions),
        challenge: base64UrlToArrayBuffer(challengeRaw),
        ...(allowCredsRaw
          ? {
              allowCredentials: allowCredsRaw
                .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
                .map((c) => ({
                  type: 'public-key' as const,
                  id:
                    typeof c.id === 'string'
                      ? base64UrlToArrayBuffer(c.id)
                      : (c.id as BufferSource),
                  ...(Array.isArray(c.transports)
                    ? { transports: c.transports as AuthenticatorTransport[] }
                    : {}),
                })),
            }
          : {}),
      };
      const credential = (await navigator.credentials.get({
        publicKey,
      })) as PublicKeyCredential | null;
      if (!credential) {
        return;
      }
      const assertion = credential.response as AuthenticatorAssertionResponse;
      const sessionId =
        typeof (beginResp as Record<string, unknown>).session_id === 'string'
          ? (beginResp as Record<string, unknown>).session_id
          : undefined;
      const payload: Record<string, unknown> = {
        id: credential.id,
        rawId: arrayBufferToBase64Url(credential.rawId),
        type: credential.type,
        response: {
          authenticatorData: arrayBufferToBase64Url(assertion.authenticatorData),
          clientDataJSON: arrayBufferToBase64Url(assertion.clientDataJSON),
          signature: arrayBufferToBase64Url(assertion.signature),
          ...(assertion.userHandle
            ? { userHandle: arrayBufferToBase64Url(assertion.userHandle) }
            : {}),
        },
        clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
        ...(credential.authenticatorAttachment
          ? { authenticatorAttachment: credential.authenticatorAttachment }
          : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
      };
      const auth = await api.finishPasskeyLogin(payload);
      finishAuthenticated(auth);
    } catch (err) {
      if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
        return;
      }
      handleLockoutOrError(err, 'No se pudo iniciar sesión con llave de acceso (Passkey).');
    } finally {
      setPasskeySubmitting(false);
    }
  };

  const submitTwoFactorVerification = async (overrideTotp?: string) => {
    if (!challengeToken || verifying2FA || lockoutRemaining > 0) return;
    const codeValue = (overrideTotp ?? totpCode).trim();
    if (!useRecoveryCode && codeValue.length !== 6) return;
    if (useRecoveryCode && recoveryCode.trim().length < 6) return;
    setTwoFactorError(null);
    setVerifying2FA(true);
    try {
      const trustPayload = {
        trust_device: mfaTrustDays > 0 ? trustDevice : false,
        device_name: getDeviceDisplayName(),
      };
      const auth = await api.post2FAVerify(
        useRecoveryCode
          ? {
              challenge_token: challengeToken,
              recovery_code: recoveryCode.trim(),
              ...trustPayload,
            }
          : { challenge_token: challengeToken, code: codeValue, ...trustPayload }
      );
      finishAuthenticated(auth);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const secs =
          err.retryAfterSeconds && err.retryAfterSeconds > 0 ? err.retryAfterSeconds : 60;
        setLockoutRemaining(secs);
        setTwoFactorError(null);
        return;
      }
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        (err.code === 'CHALLENGE_EXPIRED' || err.code === 'INVALID_CHALLENGE')
      ) {
        setChallengeToken(null);
        setChallengeAccountHint(null);
        setTotpCode('');
        setRecoveryCode('');
        setTwoFactorError('La verificación 2FA ha expirado. Inicia sesión de nuevo.');
        return;
      }
      setTwoFactorError(err instanceof Error ? err.message : 'Código de verificación inválido');
    } finally {
      setVerifying2FA(false);
    }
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
        ...(nativeApp ? { device_name: getDeviceDisplayName() } : {}),
      });
      if ('requires_2fa' in res && res.requires_2fa && res.challenge_token) {
        setChallengeAccountHint(email.trim() || null);
      }
      handleAuthFlowResult(res);
    } catch (err) {
      handleLockoutOrError(err, 'Credenciales inválidas');
    } finally {
      setSubmitting(false);
    }
  };

  const resetPwStrength = evaluatePasswordStrength(newPassword, { minLength: 12 });

  const handleResetPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetToken) return;
    setError(null);
    if (!resetPwStrength.checks.isValid) {
      setError(
        'La nueva contraseña debe tener al menos 12 caracteres, incluir 3 tipos de caracteres y ser segura.'
      );
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setError('Las contraseñas no coinciden.');
      return;
    }
    setSubmitting(true);
    try {
      await api.postResetPassword({ token: resetToken, new_password: newPassword });
      setResetDone(true);
      toast.success('Contraseña restablecida. Inicia sesión con tu nueva clave y tu 2FA.');
    } catch (err) {
      handleLockoutOrError(err, 'El enlace de restablecimiento no es válido o ha expirado.');
    } finally {
      setSubmitting(false);
    }
  };

  // Dedicated mandatory 2FA onboarding view when `mfa_setup_required: true`
  if (localMfaSetup) {
    return (
      <Mandatory2FASetup
        standalone
        setupToken={localMfaSetup.setup_token}
        userSummary={localMfaSetup.user}
        expiresAtMs={Date.now() + (localMfaSetup.expires_in || 600) * 1000}
        onComplete={(auth) => {
          setLocalMfaSetup(null);
          finishAuthenticated(auth);
        }}
        onCancel={() => {
          setLocalMfaSetup(null);
          navigate('/login', { replace: true });
        }}
      />
    );
  }

  const isLocked = lockoutRemaining > 0;

  return (
    <div className="min-h-screen flex items-center justify-center p-4 sm:p-6 bg-gradient-to-br from-background via-background to-primary/5">
      <div className="w-full max-w-[920px] rounded-3xl border bg-card text-card-foreground shadow-2xl overflow-hidden">
        {/* Top bar: NexDrive logo + Security info popover */}
        <div className="flex items-center justify-between px-6 sm:px-8 pt-6 pb-4">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-md">
              <Cloud className="w-5 h-5" />
            </div>
            <div className="leading-tight">
              <span className="text-base font-bold tracking-tight block">NexDrive</span>
              <span className="text-[11px] text-muted-foreground">Tu nube privada segura</span>
            </div>
          </div>

          <Popover.Root>
            <Popover.Trigger asChild>
              <button
                type="button"
                aria-label="Información de seguridad"
                className="p-2 rounded-xl border bg-background/60 hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
              >
                <HelpCircle className="w-4 h-4" />
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                sideOffset={8}
                align="end"
                className="z-50 w-72 rounded-2xl border bg-card text-card-foreground shadow-xl p-4 space-y-2.5 text-xs"
              >
                <div className="flex items-center gap-2 font-semibold text-foreground">
                  <ShieldCheck className="w-4 h-4 text-primary" />
                  Protección de acceso NexDrive
                </div>
                <ul className="space-y-1.5 text-muted-foreground leading-relaxed">
                  <li>• Sesiones cifradas con caducidad automática diaria (24 h).</li>
                  <li>• Autenticación en dos pasos (TOTP) y códigos de recuperación.</li>
                  <li>• El acceso QR exige un PIN de 6 dígitos cifrado de forma segura.</li>
                  <li>• Las cuentas activas en este navegador se aíslan por completo.</li>
                </ul>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        </div>

        {/* Dedicated Reset Password view */}
        {resetToken ? (
          <div className="px-6 sm:px-8 pb-8 pt-2 max-w-md mx-auto space-y-5">
            <div className="text-center space-y-1.5">
              <div className="w-11 h-11 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mx-auto">
                <KeyRound className="w-5 h-5" />
              </div>
              <h1 className="text-xl font-bold tracking-tight">Crear nueva contraseña</h1>
              <p className="text-xs text-muted-foreground">
                Se cerrarán todas tus sesiones activas. Tu 2FA permanecerá activo.
              </p>
            </div>

            {resetDone ? (
              <div className="space-y-4">
                <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-800 dark:text-emerald-300">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    Contraseña actualizada correctamente. Ya puedes iniciar sesión con tu nueva
                    contraseña.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setResetDone(false);
                    setNewPassword('');
                    setConfirmNewPassword('');
                    navigate('/login', { replace: true });
                  }}
                  className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold"
                >
                  Ir a iniciar sesión
                </button>
              </div>
            ) : (
              <form onSubmit={handleResetPasswordSubmit} className="space-y-4">
                {isLocked && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 p-3 rounded-xl bg-destructive/10 border border-destructive/25 text-xs text-destructive font-medium"
                  >
                    <Clock className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>
                      Demasiados intentos. Inténtalo en{' '}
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
                  <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                    Nueva contraseña (mínimo 12 caracteres)
                  </label>
                  <input
                    type="password"
                    required
                    minLength={12}
                    autoFocus
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                  <PasswordStrengthMeter password={newPassword} minLength={12} />
                </div>

                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                    Confirmar nueva contraseña
                  </label>
                  <input
                    type="password"
                    required
                    minLength={12}
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>

                <button
                  type="submit"
                  disabled={submitting || isLocked}
                  className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
                >
                  {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  Guardar nueva contraseña
                </button>

                <button
                  type="button"
                  onClick={() => navigate('/login', { replace: true })}
                  className="w-full inline-flex items-center justify-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Volver al inicio de sesión
                </button>
              </form>
            )}
          </div>
        ) : exchangingOAuth ? (
          <div className="px-6 sm:px-8 py-16 flex flex-col items-center justify-center gap-3 text-muted-foreground">
            <Loader2 className="w-7 h-7 animate-spin text-primary" />
            <p className="text-sm font-medium text-foreground">Validando inicio de sesión externo...</p>
            <p className="text-xs">Comprobando seguridad de la cuenta y estado 2FA.</p>
          </div>
        ) : challengeToken ? (
          <div className="px-6 sm:px-8 pb-8 pt-2 max-w-md mx-auto">
            <div className="space-y-5">
              <div className="flex flex-col items-center text-center space-y-2">
                <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-lg">
                  <ShieldCheck className="w-6 h-6" />
                </div>
                <h2 className="text-xl font-bold tracking-tight">Verificación en dos pasos</h2>
                <p className="text-xs text-muted-foreground">
                  {challengeAccountHint || email.trim()
                    ? `Introduce el código de seguridad para ${challengeAccountHint || email.trim()}.`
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

              {twoFactorError && !isLocked && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium"
                >
                  {twoFactorError}
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitTwoFactorVerification();
                }}
                className="space-y-4"
              >
                {!useRecoveryCode ? (
                  <div className="space-y-2">
                    <label
                      htmlFor="login-totp-code"
                      className="block text-xs font-medium text-muted-foreground text-center"
                    >
                      Código de verificación (6 dígitos)
                    </label>
                    <OtpCodeInput
                      id="login-totp-code"
                      value={totpCode}
                      onChange={setTotpCode}
                      onComplete={(code) => void submitTwoFactorVerification(code)}
                      disabled={verifying2FA || isLocked}
                      autoFocus
                      data-testid="login-totp-otp"
                    />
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
                  <div className="flex items-start justify-between gap-3 p-3 rounded-xl border bg-muted/30 text-xs">
                    <span className="space-y-0.5">
                      <span className="font-medium text-foreground block">
                        Confiar en este dispositivo durante {mfaTrustDays}{' '}
                        {mfaTrustDays === 1 ? 'día' : 'días'}
                      </span>
                      <span className="text-[11px] text-muted-foreground block">
                        No te volveremos a pedir Google Authenticator en este dispositivo durante
                        este periodo.
                      </span>
                    </span>
                    <ToggleSwitch
                      size="sm"
                      checked={trustDevice}
                      onCheckedChange={setTrustDevice}
                      aria-label="Confiar en este dispositivo"
                      className="mt-0.5"
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={
                    verifying2FA ||
                    isLocked ||
                    (!useRecoveryCode && totpCode.length !== 6) ||
                    (useRecoveryCode && recoveryCode.trim().length < 6)
                  }
                  className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
                >
                  {verifying2FA ? (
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
                      setChallengeAccountHint(null);
                      setTotpCode('');
                      setRecoveryCode('');
                      setUseRecoveryCode(false);
                      setTwoFactorError(null);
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
                      setTwoFactorError(null);
                    }}
                    className="text-primary font-medium hover:underline"
                  >
                    {useRecoveryCode
                      ? 'Usar código TOTP de 6 dígitos'
                      : 'Usar código de recuperación'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        ) : (
          <div className="px-6 sm:px-8 pb-8 pt-1">
            {/* Mobile compact tab bar (web only; native app uses single-column credentials + server bar) */}
            {!nativeApp && (
              <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-muted/60 mb-5 md:hidden">
                <button
                  type="button"
                  onClick={() => setMobileTab('credentials')}
                  className={`inline-flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    mobileTab === 'credentials'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <LogIn className="w-3.5 h-3.5" />
                  Contraseña
                </button>
                <button
                  type="button"
                  onClick={() => setMobileTab('qr')}
                  className={`inline-flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    mobileTab === 'qr'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Smartphone className="w-3.5 h-3.5" />
                  Código QR
                </button>
              </div>
            )}

            <div
              className={
                nativeApp
                  ? 'max-w-md mx-auto flex flex-col justify-center'
                  : 'grid grid-cols-1 md:grid-cols-2 gap-8 md:gap-0 items-stretch'
              }
            >
              {/* LEFT COLUMN: Browser sessions + Password + OAuth */}
              <div
                className={
                  nativeApp
                    ? 'flex flex-col justify-center space-y-5'
                    : `md:pr-8 flex flex-col justify-center space-y-5 ${
                        mobileTab !== 'credentials' ? 'hidden md:flex' : 'flex'
                      }`
                }
              >
                {nativeApp && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-muted/50 border text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <Server className="w-3.5 h-3.5 text-primary shrink-0" />
                      <span className="truncate font-mono text-[11px] text-foreground">
                        {currentServerUrl || 'Servidor no configurado'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        window.dispatchEvent(new CustomEvent('nexdrive:open-server-switcher'))
                      }
                      className="shrink-0 font-semibold text-primary hover:underline"
                    >
                      Cambiar servidor
                    </button>
                  </div>
                )}

                <div className="space-y-1">
                  <h1 className="text-2xl font-bold tracking-tight">Iniciar sesión</h1>
                  <p className="text-xs text-muted-foreground">
                    Accede a tus archivos, espacios y documentos compartidos.
                  </p>
                </div>

                {sessionNotice && (
                  <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-700 dark:text-amber-300 font-medium">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{sessionNotice}</span>
                  </div>
                )}

                {isLocked && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 p-3 rounded-xl bg-destructive/10 border border-destructive/25 text-xs text-destructive font-medium"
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

                {/* Native mobile biometric quick login card */}
                {nativeApp && bioAvailable && storedBioCred && (
                  <div className="space-y-3">
                    <button
                      type="button"
                      disabled={bioSubmitting || submitting || isLocked}
                      onClick={() => void handleBiometricLogin()}
                      className="w-full p-4 rounded-2xl border-2 border-primary/30 bg-primary/5 hover:bg-primary/10 hover:border-primary/50 transition-colors text-left flex items-center gap-3.5 disabled:opacity-50"
                    >
                      <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-md shrink-0">
                        {bioSubmitting ? (
                          <Loader2 className="w-6 h-6 animate-spin" />
                        ) : (
                          <Fingerprint className="w-6 h-6" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-sm font-bold text-foreground">
                          Iniciar sesión con huella dactilar
                        </p>
                        <p className="text-xs font-medium text-foreground/85 truncate">
                          {storedBioCred.name
                            ? `${storedBioCred.name} · ${storedBioCred.email}`
                            : storedBioCred.email}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          {mfaTrustDays > 0
                            ? `Google Authenticator solo se pedirá cada ${mfaTrustDays} días`
                            : 'Acceso rápido verificado con biometría'}
                        </p>
                      </div>
                    </button>

                    <div className="relative flex items-center py-0.5">
                      <div className="flex-grow border-t border-border" />
                      <span className="shrink mx-3 text-[11px] font-medium text-muted-foreground">
                        o con contraseña
                      </span>
                      <div className="flex-grow border-t border-border" />
                    </div>
                  </div>
                )}

                {/* Active browser session slots */}
                {browserSlots.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Con sesión en este navegador
                    </p>
                    <div className="space-y-1.5">
                      {browserSlots.map((slot) => {
                        const isSwitching = switchingSlotId === slot.slot_id;
                        const isRemoving = removingSlotId === slot.slot_id;
                        return (
                          <div
                            key={slot.slot_id}
                            role="button"
                            tabIndex={0}
                            onClick={() => void handleSwitchSlot(slot)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                void handleSwitchSlot(slot);
                              }
                            }}
                            className="group flex items-center gap-3 p-2.5 rounded-2xl border bg-background/70 hover:bg-accent/60 hover:border-primary/40 transition-colors cursor-pointer"
                          >
                            <div className="w-9 h-9 rounded-full bg-gradient-to-br from-blue-600/90 to-sky-500/90 text-white flex items-center justify-center text-xs font-bold shrink-0">
                              {getInitials(slot.user.name, slot.user.email)}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-semibold truncate">{slot.user.name}</p>
                              <p className="text-[11px] text-muted-foreground truncate">
                                {slot.user.email}
                              </p>
                              <p className="text-[10px] text-emerald-600 dark:text-emerald-400 font-medium">
                                {formatSlotExpiry(slot.expires_in_seconds)}
                              </p>
                            </div>
                            {isSwitching ? (
                              <Loader2 className="w-4 h-4 animate-spin text-primary shrink-0" />
                            ) : (
                              <button
                                type="button"
                                onClick={(e) => void handleRemoveSlot(e, slot)}
                                disabled={isRemoving}
                                aria-label={`Quitar sesión de ${slot.user.email}`}
                                title="Quitar cuenta de este navegador"
                                className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 opacity-70 group-hover:opacity-100 shrink-0"
                              >
                                {isRemoving ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <X className="w-3.5 h-3.5" />
                                )}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <form onSubmit={handleLoginSubmit} className="space-y-3.5">
                  <div>
                    <label
                      htmlFor="login-email"
                      className="block text-xs font-medium text-muted-foreground mb-1.5"
                    >
                      Correo electrónico
                    </label>
                    <input
                      id="login-email"
                      type="email"
                      required
                      autoFocus
                      autoComplete="username"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="tu@correo.com"
                      className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                  </div>

                  {/* Live email match banner */}
                  {matchingBrowserSlot && (
                    <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-primary/10 border border-primary/25 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <UserCheck className="w-4 h-4 text-primary shrink-0" />
                        <span className="font-medium text-foreground truncate">
                          Ya tienes sesión en este navegador
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={switchingSlotId === matchingBrowserSlot.slot_id}
                        onClick={() => void handleSwitchSlot(matchingBrowserSlot)}
                        className="shrink-0 px-2.5 py-1 rounded-lg bg-primary text-primary-foreground text-[11px] font-semibold hover:opacity-95 disabled:opacity-50"
                      >
                        {switchingSlotId === matchingBrowserSlot.slot_id
                          ? 'Entrando...'
                          : 'Cambiar a esta cuenta'}
                      </button>
                    </div>
                  )}

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label
                        htmlFor="login-password"
                        className="block text-xs font-medium text-muted-foreground"
                      >
                        Contraseña
                      </label>
                      <button
                        type="button"
                        onClick={() => setForgotOpen(true)}
                        className="text-[11px] font-medium text-primary hover:underline"
                      >
                        ¿Has olvidado tu contraseña?
                      </button>
                    </div>
                    <div className="relative">
                      <input
                        id="login-password"
                        type={showPassword ? 'text' : 'password'}
                        required
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="••••••••"
                        className="w-full rounded-xl border bg-background pl-3.5 pr-10 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-lg text-muted-foreground hover:text-foreground"
                      >
                        {showPassword ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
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

                {passkeySupported && (
                  <button
                    type="button"
                    data-testid="passkey-login-button"
                    disabled={passkeySubmitting || submitting || isLocked}
                    onClick={() => void handlePasskeyLogin()}
                    className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl border bg-background hover:bg-accent text-foreground text-sm font-medium transition-colors disabled:opacity-50"
                  >
                    {passkeySubmitting ? (
                      <Loader2 className="w-4 h-4 animate-spin text-primary" />
                    ) : (
                      <KeyRound className="w-4 h-4 text-primary" />
                    )}
                    Entrar con Passkey (llave de acceso)
                  </button>
                )}

                {/* Dynamic OAuth buttons */}
                <OAuthButtons disabled={submitting || isLocked} />

                {systemStatus?.registration_open && (
                  <p className="text-center text-xs text-muted-foreground pt-1">
                    ¿No tienes cuenta?{' '}
                    <Link to="/register" className="text-primary font-medium hover:underline">
                      Crear una cuenta
                    </Link>
                  </p>
                )}
              </div>

              {/* RIGHT COLUMN: QR login panel separated by subtle vertical divider (web only) */}
              {!nativeApp && (
                <div
                  className={`md:pl-8 md:border-l border-border flex flex-col justify-center ${
                    mobileTab !== 'qr' ? 'hidden md:flex' : 'flex'
                  }`}
                >
                  <QrLoginPanel onAuthenticated={finishAuthenticated} />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <ForgotPasswordModal
        open={forgotOpen}
        onOpenChange={setForgotOpen}
        defaultEmail={email.trim()}
      />
    </div>
  );
};
