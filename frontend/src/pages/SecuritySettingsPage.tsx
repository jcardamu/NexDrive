import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Archive,
  Check,
  Clock,
  Copy,
  Download,
  Fingerprint,
  Globe,
  Info,
  KeyRound,
  Laptop,
  Link2,
  Loader2,
  Lock,
  LogOut,
  Plus,
  QrCode,
  RefreshCw,
  Shield,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Trash2,
  Unlink,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { LocalQrCode } from '@/components/auth/LocalQrCode';
import { OtpCodeInput } from '@/components/auth/OtpCodeInput';
import {
  GitHubLogo,
  GoogleLogo,
  startOAuthRedirect,
} from '@/components/auth/OAuthButtons';
import { QrAuthorizeModal } from '@/components/auth/QrAuthorizeModal';
import { AppShell } from '@/components/layout/AppShell';
import { PasswordStrengthMeter } from '@/components/security/PasswordStrengthMeter';
import { SudoModal } from '@/components/security/SudoModal';
import { Dialog } from '@/components/ui/Dialog';
import { formatDateTime, formatRelativeDate } from '@/lib/format';
import { saveBlobToNativeDownloads } from '@/lib/authenticatedMedia';
import { getPlatform, isNativeApp } from '@/lib/platform';
import {
  clearStoredBiometricCredential,
  clearStoredMfaTrustToken,
  getDeviceDisplayName,
  getStoredBiometricCredential,
  saveStoredBiometricCredential,
  type StoredBiometricCredential,
} from '@/mobile/biometricLogin';
import { checkBiometricAvailability, verifyBiometric } from '@/mobile/nativeAdapter';
import {
  evaluatePasswordStrength,
  formatLockoutCountdown,
  parseUserAgentSummary,
} from '@/lib/passwordPolicy';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type {
  BiometricCredential,
  CreateAppPasswordResponse,
  OAuthProvider,
  TrustedMFADevice,
  UserSessionInfo,
} from '@/types/api';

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

type PendingSudoAction =
  | { type: 'disable-2fa' }
  | { type: 'regenerate-codes' }
  | { type: 'rotate-2fa' }
  | { type: 'set-pin' }
  | { type: 'unlink-oauth'; provider: OAuthProvider }
  | null;

const PROVIDER_META: Record<'google' | 'github', { label: string }> = {
  google: { label: 'Google' },
  github: { label: 'GitHub' },
};

export const SecuritySettingsPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const clearAuth = useAuthStore((s) => s.clearAuth);
  const requires2FASetup = useAuthStore((s) => s.requires2FASetup);
  const sudoExpiresAt = useAuthStore((s) => s.sudoExpiresAt);
  const setSudoExpiresAt = useAuthStore((s) => s.setSudoExpiresAt);

  const require2faAllUsers = useCapabilitiesStore((s) => s.require2faAllUsers);
  const oauthProviders = useCapabilitiesStore((s) => s.oauthProviders);
  const qrLoginEnabled = useCapabilitiesStore((s) => s.qrLoginEnabled);
  const mfaTrustDays = useCapabilitiesStore((s) => s.mfaTrustDays);
  const nativeApp = isNativeApp();

  // Live clock for session countdowns
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Show feedback after returning from OAuth link flow (`?linked=google`)
  useEffect(() => {
    const linked = searchParams.get('linked');
    const err = searchParams.get('error');
    if (linked) {
      toast.success(`Cuenta de ${linked} vinculada correctamente`);
      const next = new URLSearchParams(searchParams);
      next.delete('linked');
      setSearchParams(next, { replace: true });
      void queryClient.invalidateQueries({ queryKey: ['auth', 'oauth-accounts'] });
    } else if (err) {
      toast.error(`No se pudo vincular la cuenta externa (${err})`);
      const next = new URLSearchParams(searchParams);
      next.delete('error');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams, queryClient]);

  // Refresh linked accounts after native mobile deep-link callback
  useEffect(() => {
    const onOAuthLinked = () => {
      void queryClient.invalidateQueries({ queryKey: ['auth', 'oauth-accounts'] });
    };
    window.addEventListener('nexdrive:oauth-linked', onOAuthLinked);
    return () => window.removeEventListener('nexdrive:oauth-linked', onOAuthLinked);
  }, [queryClient]);

  // 2FA Setup wizard state
  const [setupSecret, setSetupSecret] = useState<string | null>(null);
  const [setupOtpauthUrl, setSetupOtpauthUrl] = useState<string | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [setupLoading, setSetupLoading] = useState(false);
  const [confirming2FA, setConfirming2FA] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);

  // 2FA Rotation modal state
  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotateLoading, setRotateLoading] = useState(false);
  const [rotateSecret, setRotateSecret] = useState<string | null>(null);
  const [rotateOtpauthUrl, setRotateOtpauthUrl] = useState<string | null>(null);
  const [rotateCurrentCode, setRotateCurrentCode] = useState('');
  const [rotateNewCode, setRotateNewCode] = useState('');
  const [rotateSubmitting, setRotateSubmitting] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotateSecretCopied, setRotateSecretCopied] = useState(false);

  // One-time recovery codes modal
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [recoverySavedAck, setRecoverySavedAck] = useState(false);
  const [recoveryCopied, setRecoveryCopied] = useState(false);

  // Sudo gating
  const [sudoOpen, setSudoOpen] = useState(false);
  const [pendingSudoAction, setPendingSudoAction] = useState<PendingSudoAction>(null);
  const [disableDialogOpen, setDisableDialogOpen] = useState(false);
  const [disabling2FA, setDisabling2FA] = useState(false);
  const [regeneratingCodes, setRegeneratingCodes] = useState(false);

  // OAuth linking / unlinking state
  const [linkingProvider, setLinkingProvider] = useState<OAuthProvider | null>(null);
  const [unlinkingProvider, setUnlinkingProvider] = useState<OAuthProvider | null>(null);

  // Mobile Security PIN modal state
  const [pinModalOpen, setPinModalOpen] = useState(false);
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [savingPin, setSavingPin] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);

  // QR Authorize PC modal
  const [qrAuthorizeOpen, setQrAuthorizeOpen] = useState(false);

  // Sessions state
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);

  // Native biometric enrollment state
  const [bioAvailable, setBioAvailable] = useState(false);
  const [localBioCred, setLocalBioCred] = useState<StoredBiometricCredential | null>(null);
  const [enrollingBio, setEnrollingBio] = useState(false);
  const [revokingBioId, setRevokingBioId] = useState<string | null>(null);
  const [revokingAllBio, setRevokingAllBio] = useState(false);

  // Trusted MFA devices state
  const [revokingTrustedId, setRevokingTrustedId] = useState<string | null>(null);
  const [revokingAllTrusted, setRevokingAllTrusted] = useState(false);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  // Passkeys (WebAuthn) state
  const passkeySupported =
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials?.create);
  const [registeringPasskey, setRegisteringPasskey] = useState(false);
  const [deletingPasskeyId, setDeletingPasskeyId] = useState<string | null>(null);
  const [newPasskeyName, setNewPasskeyName] = useState('');

  // App Passwords & WebDAV state
  const [newAppPwName, setNewAppPwName] = useState('');
  const [creatingAppPw, setCreatingAppPw] = useState(false);
  const [createdAppPw, setCreatedAppPw] = useState<CreateAppPasswordResponse | null>(null);
  const [copiedAppPw, setCopiedAppPw] = useState(false);
  const [copiedWebDavUrl, setCopiedWebDavUrl] = useState(false);
  const [deletingAppPwId, setDeletingAppPwId] = useState<string | null>(null);

  // Takeout ZIP export state
  const [exportingTakeout, setExportingTakeout] = useState(false);

  const sessionsQuery = useQuery({
    queryKey: ['auth', 'sessions'],
    queryFn: () => api.listAuthSessions(),
    enabled: Boolean(user),
    refetchInterval: 30_000,
  });

  const oauthAccountsQuery = useQuery({
    queryKey: ['auth', 'oauth-accounts'],
    queryFn: () => api.listOAuthAccounts(),
    enabled: Boolean(user),
  });

  const pinStatusQuery = useQuery({
    queryKey: ['auth', 'pin-status'],
    queryFn: () => api.getPinStatus(),
    enabled: Boolean(user),
  });

  const biometricCredentialsQuery = useQuery({
    queryKey: ['auth', 'biometric'],
    queryFn: () => api.listBiometricCredentials(),
    enabled: Boolean(user),
  });

  const trustedDevicesQuery = useQuery({
    queryKey: ['auth', 'mfa-trusted-devices'],
    queryFn: () => api.listTrustedMFADevices(),
    enabled: Boolean(user),
  });

  const passkeysQuery = useQuery({
    queryKey: ['auth', 'passkeys'],
    queryFn: () => api.listPasskeys(),
    enabled: Boolean(user),
  });

  const appPasswordsQuery = useQuery({
    queryKey: ['auth', 'app-passwords'],
    queryFn: () => api.listAppPasswords(),
    enabled: Boolean(user),
  });

  useEffect(() => {
    if (!nativeApp) return;
    let active = true;
    void (async () => {
      const [available, cred] = await Promise.all([
        checkBiometricAvailability(),
        getStoredBiometricCredential(),
      ]);
      if (!active) return;
      setBioAvailable(available);
      setLocalBioCred(cred);
    })();
    return () => {
      active = false;
    };
  }, [nativeApp, user?.email]);

  const isSudoActive = Boolean(sudoExpiresAt && Date.parse(sudoExpiresAt) > nowMs);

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
      setSetupSecret(res.secret);
      setSetupOtpauthUrl(res.otpauth_url);
      setSetupCode('');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo iniciar la configuración 2FA');
    } finally {
      setSetupLoading(false);
    }
  };

  const submitConfirm2FACode = async (rawCode: string) => {
    const trimmed = rawCode.trim();
    if (trimmed.length !== 6 || confirming2FA) return;
    setConfirming2FA(true);
    try {
      const res = await api.post2FAConfirm({ code: trimmed });
      setSetupSecret(null);
      setSetupOtpauthUrl(null);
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

  const handleConfirm2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitConfirm2FACode(setupCode);
  };

  const runStart2FARotate = async () => {
    setRotateOpen(true);
    setRotateLoading(true);
    setRotateError(null);
    setRotateCurrentCode('');
    setRotateNewCode('');
    try {
      const res = await api.post2FARotateStart();
      setRotateSecret(res.secret);
      setRotateOtpauthUrl(res.otpauth_url);
    } catch (err) {
      setRotateOpen(false);
      toast.error(
        err instanceof Error ? err.message : 'No se pudo iniciar la rotación del autenticador'
      );
    } finally {
      setRotateLoading(false);
    }
  };

  const handleConfirm2FARotate = async (e: React.FormEvent) => {
    e.preventDefault();
    setRotateError(null);
    setRotateSubmitting(true);
    try {
      const res = await api.post2FARotateConfirm({
        current_code: rotateCurrentCode.trim(),
        new_code: rotateNewCode.trim(),
      });
      setRotateOpen(false);
      setRotateSecret(null);
      setRotateOtpauthUrl(null);
      setRecoveryCodes(res.recovery_codes);
      setRecoverySavedAck(false);
      toast.success('Dispositivo autenticador actualizado. Guarda tus nuevos códigos.');
    } catch (err) {
      setRotateError(
        err instanceof Error ? err.message : 'Uno de los códigos de 6 dígitos es incorrecto.'
      );
    } finally {
      setRotateSubmitting(false);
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
      if (err instanceof ApiError && err.code === 'MFA_MANDATORY') {
        toast.error('El 2FA es obligatorio en este servidor y no puede desactivarse.');
      } else {
        toast.error(err instanceof Error ? err.message : 'No se pudo desactivar el 2FA');
      }
    } finally {
      setDisabling2FA(false);
    }
  };

  const runUnlinkOAuth = async (provider: OAuthProvider) => {
    setUnlinkingProvider(provider);
    try {
      await api.unlinkOAuthAccount(provider);
      toast.success(`Cuenta de ${provider} desvinculada`);
      await queryClient.invalidateQueries({ queryKey: ['auth', 'oauth-accounts'] });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'LAST_AUTH_METHOD')) {
        toast.error(
          'No puedes desvincular tu único método de inicio de sesión. Configura antes una contraseña o vincula otro proveedor.'
        );
      } else {
        toast.error(err instanceof Error ? err.message : 'No se pudo desvincular la cuenta');
      }
    } finally {
      setUnlinkingProvider(null);
    }
  };

  const openSetPinModal = () => {
    setNewPin('');
    setConfirmPin('');
    setPinError(null);
    setPinModalOpen(true);
  };

  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError(null);
    if (!/^[0-9]{6}$/.test(newPin)) {
      setPinError('El PIN debe tener exactamente 6 dígitos numéricos.');
      return;
    }
    if (newPin !== confirmPin) {
      setPinError('Los dos PIN no coinciden.');
      return;
    }
    setSavingPin(true);
    try {
      await api.setSecurityPin({ pin: newPin });
      setPinModalOpen(false);
      setNewPin('');
      setConfirmPin('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['auth', 'pin-status'] }),
        refreshMe(),
      ]);
      toast.success('PIN de seguridad guardado correctamente');
    } catch (err) {
      setPinError(err instanceof Error ? err.message : 'No se pudo guardar el PIN.');
    } finally {
      setSavingPin(false);
    }
  };

  const executeSudoAction = (action: Exclude<PendingSudoAction, null>) => {
    if (action.type === 'disable-2fa') setDisableDialogOpen(true);
    else if (action.type === 'regenerate-codes') void runRegenerateCodes();
    else if (action.type === 'rotate-2fa') void runStart2FARotate();
    else if (action.type === 'set-pin') openSetPinModal();
    else if (action.type === 'unlink-oauth') void runUnlinkOAuth(action.provider);
  };

  const requestSudoThen = (action: Exclude<PendingSudoAction, null>) => {
    if (isSudoActive) {
      executeSudoAction(action);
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

  const handleDownloadRecoveryCodes = async () => {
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

  const handleEnrollBiometric = async () => {
    if (!nativeApp || !user) return;
    setEnrollingBio(true);
    try {
      const available = await checkBiometricAvailability();
      if (!available) {
        toast.error('Este dispositivo no tiene biometría configurada o disponible.');
        setBioAvailable(false);
        return;
      }
      const verified = await verifyBiometric('Confirma tu huella para activar el acceso rápido en NexDrive');
      if (!verified) {
        return;
      }
      const rawPlatform = getPlatform();
      const platform: 'android' | 'ios' = rawPlatform === 'ios' ? 'ios' : 'android';
      const deviceName = getDeviceDisplayName();
      const enrolled = await api.postBiometricEnroll({
        device_name: deviceName,
        platform,
      });
      const stored: StoredBiometricCredential = {
        id: enrolled.id,
        biometric_token: enrolled.biometric_token,
        email: user.email,
        name: user.name,
        device_name: enrolled.device_name || deviceName,
        platform: enrolled.platform || platform,
        created_at: enrolled.created_at,
        expires_at: enrolled.expires_at,
      };
      await saveStoredBiometricCredential(stored);
      setLocalBioCred(stored);
      await queryClient.invalidateQueries({ queryKey: ['auth', 'biometric'] });
      toast.success('Inicio de sesión con huella dactilar activado en este dispositivo.');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo activar la huella dactilar.'
      );
    } finally {
      setEnrollingBio(false);
    }
  };

  const handleDisableLocalBiometric = async () => {
    if (!localBioCred) return;
    setRevokingBioId(localBioCred.id ?? '__local__');
    try {
      if (localBioCred.id) {
        try {
          await api.deleteBiometricCredential(localBioCred.id);
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) {
            throw err;
          }
        }
      }
      await clearStoredBiometricCredential();
      setLocalBioCred(null);
      await queryClient.invalidateQueries({ queryKey: ['auth', 'biometric'] });
      toast.success('Huella dactilar desactivada en este dispositivo.');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo desactivar la huella dactilar.'
      );
    } finally {
      setRevokingBioId(null);
    }
  };

  const handleRevokeBiometricCredential = async (cred: BiometricCredential) => {
    setRevokingBioId(cred.id);
    try {
      await api.deleteBiometricCredential(cred.id);
      if (localBioCred?.id && localBioCred.id === cred.id) {
        await clearStoredBiometricCredential();
        setLocalBioCred(null);
      }
      await queryClient.invalidateQueries({ queryKey: ['auth', 'biometric'] });
      toast.success('Dispositivo biométrico revocado.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo revocar el dispositivo.');
    } finally {
      setRevokingBioId(null);
    }
  };

  const handleRevokeAllBiometrics = async () => {
    setRevokingAllBio(true);
    try {
      await api.deleteAllBiometricCredentials();
      await clearStoredBiometricCredential();
      setLocalBioCred(null);
      await queryClient.invalidateQueries({ queryKey: ['auth', 'biometric'] });
      toast.success('Todas las credenciales biométricas han sido revocadas.');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudieron revocar las credenciales.'
      );
    } finally {
      setRevokingAllBio(false);
    }
  };

  const handleRevokeTrustedDevice = async (device: TrustedMFADevice) => {
    setRevokingTrustedId(device.id);
    try {
      await api.deleteTrustedMFADevice(device.id);
      if (device.is_current && nativeApp) {
        await clearStoredMfaTrustToken(undefined, user?.email);
      }
      await queryClient.invalidateQueries({ queryKey: ['auth', 'mfa-trusted-devices'] });
      toast.success(
        device.is_current
          ? 'Confianza revocada para este dispositivo. Se te volverá a pedir Google Authenticator en el próximo acceso.'
          : 'Dispositivo de confianza revocado.'
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo revocar el dispositivo de confianza.'
      );
    } finally {
      setRevokingTrustedId(null);
    }
  };

  const handleRevokeAllTrustedDevices = async () => {
    setRevokingAllTrusted(true);
    try {
      await api.deleteAllTrustedMFADevices();
      if (nativeApp) {
        await clearStoredMfaTrustToken(undefined, user?.email);
      }
      await queryClient.invalidateQueries({ queryKey: ['auth', 'mfa-trusted-devices'] });
      toast.success('Todos los dispositivos de confianza han sido revocados.');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudieron revocar los dispositivos de confianza.'
      );
    } finally {
      setRevokingAllTrusted(false);
    }
  };

  const hasPassword = oauthAccountsQuery.data?.has_password ?? user?.has_password ?? true;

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
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['auth', 'sessions'] }),
        queryClient.invalidateQueries({ queryKey: ['auth', 'oauth-accounts'] }),
        refreshMe(),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo actualizar la contraseña');
    } finally {
      setChangingPassword(false);
    }
  };

  const handleRegisterPasskey = async () => {
    if (!passkeySupported || registeringPasskey) return;
    setRegisteringPasskey(true);
    try {
      const beginResp = await api.beginPasskeyRegistration();
      const rawOptions = (
        beginResp && typeof beginResp === 'object' && 'publicKey' in beginResp
          ? (beginResp as { publicKey: Record<string, unknown> }).publicKey
          : beginResp
      ) as Record<string, unknown>;
      const challengeRaw = rawOptions.challenge;
      const userObj = rawOptions.user as Record<string, unknown> | undefined;
      if (typeof challengeRaw !== 'string' || !userObj || typeof userObj.id !== 'string') {
        throw new Error('Opciones de registro Passkey inválidas.');
      }
      const excludeRaw = Array.isArray(rawOptions.excludeCredentials)
        ? rawOptions.excludeCredentials
        : undefined;
      const publicKey: PublicKeyCredentialCreationOptions = {
        ...(rawOptions as unknown as PublicKeyCredentialCreationOptions),
        challenge: base64UrlToArrayBuffer(challengeRaw),
        user: {
          ...(userObj as unknown as PublicKeyCredentialUserEntity),
          id: base64UrlToArrayBuffer(userObj.id),
        },
        ...(excludeRaw
          ? {
              excludeCredentials: excludeRaw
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
      const credential = (await navigator.credentials.create({
        publicKey,
      })) as PublicKeyCredential | null;
      if (!credential) return;
      const attestation = credential.response as AuthenticatorAttestationResponse;
      const transports =
        typeof attestation.getTransports === 'function' ? attestation.getTransports() : [];
      const payload: Record<string, unknown> = {
        id: credential.id,
        rawId: arrayBufferToBase64Url(credential.rawId),
        type: credential.type,
        name: newPasskeyName.trim() || getDeviceDisplayName(),
        response: {
          attestationObject: arrayBufferToBase64Url(attestation.attestationObject),
          clientDataJSON: arrayBufferToBase64Url(attestation.clientDataJSON),
          transports,
        },
        clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
      };
      await api.finishPasskeyRegistration(payload);
      setNewPasskeyName('');
      await queryClient.invalidateQueries({ queryKey: ['auth', 'passkeys'] });
      toast.success('Llave de acceso (Passkey) registrada correctamente');
    } catch (err) {
      if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
        return;
      }
      toast.error(
        err instanceof Error ? err.message : 'No se pudo registrar la llave de acceso'
      );
    } finally {
      setRegisteringPasskey(false);
    }
  };

  const handleDeletePasskey = async (id: string) => {
    setDeletingPasskeyId(id);
    try {
      await api.deletePasskey(id);
      await queryClient.invalidateQueries({ queryKey: ['auth', 'passkeys'] });
      toast.success('Llave de acceso eliminada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo eliminar la llave de acceso');
    } finally {
      setDeletingPasskeyId(null);
    }
  };

  const handleCreateAppPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newAppPwName.trim();
    if (!trimmed) return;
    setCreatingAppPw(true);
    try {
      const created = await api.createAppPassword({ name: trimmed, scopes: 'webdav' });
      setCreatedAppPw(created);
      setCopiedAppPw(false);
      setNewAppPwName('');
      await queryClient.invalidateQueries({ queryKey: ['auth', 'app-passwords'] });
      toast.success('Contraseña de aplicación creada');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo crear la contraseña de aplicación'
      );
    } finally {
      setCreatingAppPw(false);
    }
  };

  const handleDeleteAppPassword = async (id: string) => {
    setDeletingAppPwId(id);
    try {
      await api.deleteAppPassword(id);
      await queryClient.invalidateQueries({ queryKey: ['auth', 'app-passwords'] });
      toast.success('Contraseña de aplicación revocada');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo revocar la contraseña de aplicación'
      );
    } finally {
      setDeletingAppPwId(null);
    }
  };

  const handleDownloadTakeout = async () => {
    setExportingTakeout(true);
    try {
      await api.downloadUserTakeout();
      toast.success('Archivo de exportación descargado');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo exportar tus datos');
    } finally {
      setExportingTakeout(false);
    }
  };

  const sessions = sessionsQuery.data?.items ?? [];
  const otherSessionsCount = sessions.filter((s) => !s.is_current).length;
  const passkeys = passkeysQuery.data?.items ?? [];
  const appPasswords = appPasswordsQuery.data?.items ?? [];
  const webDavUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/webdav/` : '/webdav/';

  const linkedAccounts = oauthAccountsQuery.data?.items ?? [];
  const linkedByProvider = new Map(linkedAccounts.map((acc) => [acc.provider, acc]));
  const visibleOAuthProviders: Array<'google' | 'github'> = ['google', 'github'].filter(
    (p): p is 'google' | 'github' =>
      oauthProviders.includes(p as OAuthProvider) || linkedByProvider.has(p as OAuthProvider)
  );

  const pinStatus = pinStatusQuery.data;
  const isPinConfigured = Boolean(pinStatus?.configured ?? user?.has_security_pin);

  const biometricCredentials = biometricCredentialsQuery.data?.items ?? [];
  const hasLocalBioForUser = Boolean(
    localBioCred && (!user?.email || localBioCred.email.toLowerCase() === user.email.toLowerCase())
  );

  const trustedDevices = trustedDevicesQuery.data?.items ?? [];

  const formatRemainingDays = (expiresAt: string): string => {
    const targetMs = Date.parse(expiresAt);
    if (Number.isNaN(targetMs)) return 'Fecha desconocida';
    const diffMs = targetMs - nowMs;
    if (diffMs <= 0) return 'Expirado';
    const totalHours = Math.ceil(diffMs / (60 * 60 * 1000));
    if (totalHours < 24) {
      return totalHours <= 1 ? 'Menos de 1 hora' : `${totalHours} h restantes`;
    }
    const days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
    return days === 1 ? '1 día restante' : `${days} días restantes`;
  };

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
                  Gestiona tu 2FA, cuentas vinculadas, PIN móvil, autorizaciones QR y sesiones.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {isSudoActive && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-xs font-medium">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    Modo Sudo activo
                  </span>
                )}
                {qrLoginEnabled && (
                  <button
                    type="button"
                    onClick={() => setQrAuthorizeOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold shadow-sm hover:opacity-95"
                  >
                    <QrCode className="w-4 h-4" />
                    Escanear un código
                  </button>
                )}
              </div>
            </div>

            {requires2FASetup && !user?.totp_enabled && (
              <div className="flex items-start gap-3 p-4 rounded-2xl border border-amber-500/30 bg-amber-500/10 text-sm">
                <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-amber-800 dark:text-amber-300">
                    Configuración de 2FA obligatoria
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    La política de seguridad requiere que actives la autenticación en dos pasos
                    (TOTP) en esta cuenta.
                  </p>
                </div>
              </div>
            )}

            {/* 2FA Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Smartphone className="w-5 h-5 text-primary" />
                    <h2 className="text-base font-semibold">
                      Autenticación en dos pasos (2FA / TOTP)
                    </h2>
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
                    Protege tu cuenta solicitando un código temporal de 6 dígitos (Google
                    Authenticator, Aegis, Bitwarden, etc.) al iniciar sesión.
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
                      onClick={() => requestSudoThen({ type: 'rotate-2fa' })}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
                    >
                      <Smartphone className="w-3.5 h-3.5 text-primary" />
                      Rotar/Cambiar dispositivo autenticador
                    </button>
                    <button
                      type="button"
                      onClick={() => requestSudoThen({ type: 'regenerate-codes' })}
                      disabled={regeneratingCodes}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50"
                    >
                      {regeneratingCodes ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" />
                      )}
                      Regenerar códigos
                    </button>
                    {!require2faAllUsers && (
                      <button
                        type="button"
                        onClick={() => requestSudoThen({ type: 'disable-2fa' })}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-destructive/30 text-destructive text-xs font-medium hover:bg-destructive/10"
                      >
                        <ShieldOff className="w-3.5 h-3.5" />
                        Desactivar 2FA
                      </button>
                    )}
                  </div>
                )}
              </div>

              {require2faAllUsers && (
                <div className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-primary/10 border border-primary/20 text-xs text-foreground">
                  <ShieldCheck className="w-4 h-4 text-primary shrink-0" />
                  <span className="font-medium">
                    2FA obligatorio activo en este servidor. Puedes rotar tu dispositivo
                    autenticador, pero no desactivar la protección 2FA.
                  </span>
                </div>
              )}

              {/* 2FA Enrollment Wizard */}
              {!user?.totp_enabled && setupSecret && setupOtpauthUrl && (
                <div className="border-t pt-5 grid grid-cols-1 md:grid-cols-2 gap-6 items-center">
                  <div className="flex flex-col items-center p-4 rounded-2xl border bg-muted/20 space-y-3">
                    <div className="rounded-xl bg-white p-2.5 border border-slate-200 shadow-sm">
                      <LocalQrCode
                        value={setupOtpauthUrl}
                        size={176}
                        title="Código QR para configurar 2FA"
                      />
                    </div>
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
                        Escanea el código QR con tu app de autenticación e introduce el código de 6
                        dígitos generado.
                      </p>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-muted-foreground mb-2 text-center">
                        Código de 6 dígitos
                      </label>
                      <OtpCodeInput
                        value={setupCode}
                        onChange={setSetupCode}
                        onComplete={(completed) => void submitConfirm2FACode(completed)}
                        disabled={confirming2FA}
                        autoFocus
                        data-testid="setup-2fa-otp"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setSetupSecret(null);
                          setSetupOtpauthUrl(null);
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

            {/* Mobile Security PIN Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Lock className="w-5 h-5 text-primary" />
                    <h2 className="text-base font-semibold">PIN de seguridad móvil (6 dígitos)</h2>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                        pinStatus?.locked
                          ? 'bg-destructive/15 text-destructive'
                          : isPinConfigured
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                            : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {pinStatus?.locked
                        ? 'Bloqueado temporalmente'
                        : isPinConfigured
                          ? 'Configurado'
                          : 'Sin configurar'}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground flex flex-wrap items-center gap-1">
                    <span>
                      Un código personal de 6 dígitos para aprobar accesos desde tu móvil con total
                      seguridad.
                    </span>
                    <span
                      title="El PIN se almacena únicamente como un resumen cifrado (Argon2id), nunca en texto plano."
                      className="inline-flex items-center text-muted-foreground/80 cursor-help"
                    >
                      <Info className="w-3.5 h-3.5" />
                    </span>
                    {pinStatus?.updated_at && (
                      <span>Actualizado {formatRelativeDate(pinStatus.updated_at)}.</span>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {qrLoginEnabled && (
                    <button
                      type="button"
                      data-testid="authorize-pc-button"
                      disabled={!isPinConfigured}
                      title={
                        isPinConfigured
                          ? 'Escanea un código QR para autorizar un PC'
                          : 'Configura primero tu PIN de 6 dígitos para autorizar accesos PC'
                      }
                      onClick={() => setQrAuthorizeOpen(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <QrCode className="w-3.5 h-3.5 text-primary" />
                      Autorizar acceso PC
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => requestSudoThen({ type: 'set-pin' })}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    {isPinConfigured ? 'Cambiar PIN' : 'Configurar PIN'}
                  </button>
                </div>
              </div>

              {qrLoginEnabled && !isPinConfigured && (
                <div className="flex items-start gap-2 p-3 rounded-xl bg-muted/40 border border-dashed text-[11px] text-muted-foreground">
                  <Info className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
                  <span>
                    Para usar <strong>Autorizar acceso PC</strong>, primero debes configurar tu PIN
                    de seguridad de 6 dígitos.
                  </span>
                </div>
              )}
            </section>

            {/* Linked OAuth Accounts Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold flex items-center gap-2">
                  <Link2 className="w-5 h-5 text-primary" />
                  Cuentas externas vinculadas (OAuth)
                </h2>
                <p className="text-xs text-muted-foreground">
                  Vincula Google o GitHub para acceder más rápido. Siempre se exigirá tu segundo
                  factor (2FA).
                </p>
              </div>

              {visibleOAuthProviders.length === 0 ? (
                <div className="p-4 rounded-xl border border-dashed bg-muted/20 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5 text-xs">
                    <p className="font-medium text-foreground">
                      Google y GitHub todavía no están configurados en este servidor
                    </p>
                    <p className="text-muted-foreground">
                      {user?.role === 'admin'
                        ? 'Actívalos en unos segundos desde el Panel de Administración introduciendo tu Client ID y Client Secret.'
                        : 'Pide al administrador que configure las credenciales OAuth2 en el Panel de Administración.'}
                    </p>
                  </div>
                  {user?.role === 'admin' && (
                    <button
                      type="button"
                      onClick={() => navigate('/admin')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 shrink-0"
                    >
                      <Link2 className="w-3.5 h-3.5" />
                      Configurar Google / GitHub
                    </button>
                  )}
                </div>
              ) : (
                <div className="divide-y rounded-xl border overflow-hidden">
                  {visibleOAuthProviders.map((provider) => {
                    const account = linkedByProvider.get(provider);
                    const isEnabled = oauthProviders.includes(provider);
                    const meta = PROVIDER_META[provider];

                    return (
                      <div
                        key={provider}
                        className="p-4 flex flex-wrap items-center justify-between gap-4 bg-card"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-9 h-9 rounded-xl border bg-background flex items-center justify-center shrink-0">
                            {provider === 'google' ? (
                              <GoogleLogo className="w-4 h-4" />
                            ) : (
                              <GitHubLogo className="w-4 h-4" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-semibold">{meta.label}</span>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                  account
                                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                    : 'bg-muted text-muted-foreground'
                                }`}
                              >
                                {account ? 'Vinculada' : 'No vinculada'}
                              </span>
                            </div>
                            <p className="text-[11px] text-muted-foreground truncate">
                              {account
                                ? `${account.provider_email} · vinculada ${formatRelativeDate(account.created_at)}`
                                : 'Permite iniciar sesión con esta cuenta.'}
                            </p>
                          </div>
                        </div>

                        {account ? (
                          <button
                            type="button"
                            disabled={unlinkingProvider === provider}
                            onClick={() => requestSudoThen({ type: 'unlink-oauth', provider })}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-destructive/30 text-destructive text-xs font-medium hover:bg-destructive/10 disabled:opacity-50"
                          >
                            {unlinkingProvider === provider ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Unlink className="w-3.5 h-3.5" />
                            )}
                            Desvincular
                          </button>
                        ) : (
                          isEnabled && (
                            <button
                              type="button"
                              disabled={linkingProvider === provider}
                              onClick={() => {
                                setLinkingProvider(provider);
                                void startOAuthRedirect(provider, 'link').finally(() => {
                                  setLinkingProvider(null);
                                });
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50"
                            >
                              {linkingProvider === provider ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Link2 className="w-3.5 h-3.5" />
                              )}
                              Vincular
                            </button>
                          )
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Biometric / Fingerprint Login Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Fingerprint className="w-5 h-5 text-primary" />
                    <h2 className="text-base font-semibold">
                      Inicio de sesión con huella dactilar / biometría
                    </h2>
                    {nativeApp && (
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                          hasLocalBioForUser
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        {hasLocalBioForUser ? 'Activada aquí' : 'No activada aquí'}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground flex flex-wrap items-center gap-1">
                    <span>
                      Entra desde la app móvil con tu huella o Face ID sin escribir la contraseña.
                      Tu credencial se guarda protegida en el almacén seguro de tu teléfono.
                    </span>
                    <span
                      title="El token se cifra y protege dentro del Keystore (Android) o Keychain (iOS) nativo del sistema operativo."
                      className="inline-flex items-center text-muted-foreground/80 cursor-help"
                    >
                      <Info className="w-3.5 h-3.5" />
                    </span>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {nativeApp && !hasLocalBioForUser && (
                    <button
                      type="button"
                      onClick={() => void handleEnrollBiometric()}
                      disabled={enrollingBio || !bioAvailable}
                      title={
                        bioAvailable
                          ? 'Activar acceso con huella dactilar en este dispositivo'
                          : 'Biometría no disponible en este dispositivo'
                      }
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
                    >
                      {enrollingBio ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Fingerprint className="w-3.5 h-3.5" />
                      )}
                      Activar huella dactilar
                    </button>
                  )}

                  {nativeApp && hasLocalBioForUser && (
                    <button
                      type="button"
                      onClick={() => void handleDisableLocalBiometric()}
                      disabled={revokingBioId !== null}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-destructive/30 text-destructive text-xs font-medium hover:bg-destructive/10 disabled:opacity-50"
                    >
                      {revokingBioId !== null ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                      Desactivar en este dispositivo
                    </button>
                  )}

                  {biometricCredentials.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleRevokeAllBiometrics()}
                      disabled={revokingAllBio}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-destructive/30 text-destructive text-xs font-medium hover:bg-destructive/10 disabled:opacity-50"
                    >
                      {revokingAllBio ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                      Revocar todos
                    </button>
                  )}
                </div>
              </div>

              {nativeApp && !bioAvailable && !hasLocalBioForUser && (
                <div className="p-3 rounded-xl border border-amber-500/25 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300">
                  No se detectó biometría disponible o configurada en los ajustes de tu teléfono.
                </div>
              )}

              <div className="divide-y rounded-xl border overflow-hidden">
                {biometricCredentialsQuery.isLoading ? (
                  <div className="p-6 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" /> Cargando dispositivos biométricos...
                  </div>
                ) : biometricCredentials.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    No hay dispositivos móviles con huella dactilar vinculada a esta cuenta.
                  </div>
                ) : (
                  biometricCredentials.map((cred) => {
                    const isCurrentDevice = Boolean(localBioCred?.id && localBioCred.id === cred.id);
                    const platformLabel =
                      cred.platform === 'ios'
                        ? 'iOS'
                        : cred.platform === 'android'
                          ? 'Android'
                          : cred.platform;

                    return (
                      <div
                        key={cred.id}
                        className="p-4 flex flex-wrap items-center justify-between gap-4 bg-card hover:bg-accent/20"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold">
                              {cred.device_name || `Dispositivo ${platformLabel}`}
                            </span>
                            <span className="px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-semibold">
                              {platformLabel}
                            </span>
                            {isCurrentDevice && (
                              <span className="px-2 py-0.5 rounded-full bg-primary/15 text-primary text-[11px] font-semibold">
                                Este dispositivo
                              </span>
                            )}
                            {cred.ip_address && (
                              <span className="font-mono text-xs text-muted-foreground">
                                {cred.ip_address}
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                            <span>Creado: {formatDateTime(cred.created_at)}</span>
                            <span>
                              Último uso:{' '}
                              {cred.last_used_at
                                ? formatRelativeDate(cred.last_used_at)
                                : 'Nunca'}
                            </span>
                            <span className="inline-flex items-center gap-1 text-foreground font-medium">
                              <Clock className="w-3 h-3 text-primary" />
                              Caduca: {formatDateTime(cred.expires_at)}
                            </span>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => void handleRevokeBiometricCredential(cred)}
                          disabled={revokingBioId === cred.id}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30 disabled:opacity-50"
                        >
                          {revokingBioId === cred.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                          Revocar
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Trusted MFA Devices Section */}
            {(mfaTrustDays > 0 || trustedDevices.length > 0) && (
              <section className="rounded-2xl border bg-card p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <h2 className="text-base font-semibold flex items-center gap-2">
                      <ShieldCheck className="w-5 h-5 text-primary" />
                      {mfaTrustDays > 0
                        ? `Dispositivos de confianza (Google Authenticator — ${mfaTrustDays} ${mfaTrustDays === 1 ? 'día' : 'días'})`
                        : 'Dispositivos de confianza (Google Authenticator)'}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      Estos dispositivos no necesitarán introducir un código de Google Authenticator
                      hasta que expire su confianza o los revoques.
                    </p>
                  </div>

                  {trustedDevices.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleRevokeAllTrustedDevices()}
                      disabled={revokingAllTrusted}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-destructive/30 text-destructive text-xs font-medium hover:bg-destructive/10 disabled:opacity-50"
                    >
                      {revokingAllTrusted ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                      Revocar todos
                    </button>
                  )}
                </div>

                <div className="divide-y rounded-xl border overflow-hidden">
                  {trustedDevicesQuery.isLoading ? (
                    <div className="p-6 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" /> Cargando dispositivos de confianza...
                    </div>
                  ) : trustedDevices.length === 0 ? (
                    <div className="p-6 text-center text-xs text-muted-foreground">
                      No hay dispositivos de confianza activos en este momento.
                    </div>
                  ) : (
                    trustedDevices.map((device) => {
                      const { browser, os } = parseUserAgentSummary(device.user_agent);
                      const label = device.device_name || `${browser} en ${os}`;
                      const clientLabel = device.client_type === 'mobile' ? 'Móvil' : 'Web';

                      return (
                        <div
                          key={device.id}
                          className="p-4 flex flex-wrap items-center justify-between gap-4 bg-card hover:bg-accent/20"
                        >
                          <div className="space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-semibold">{label}</span>
                              <span className="px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-semibold">
                                {clientLabel}
                              </span>
                              {device.is_current && (
                                <span className="px-2 py-0.5 rounded-full bg-primary/15 text-primary text-[11px] font-semibold">
                                  Este dispositivo
                                </span>
                              )}
                              {device.ip_address && (
                                <span className="font-mono text-xs text-muted-foreground">
                                  {device.ip_address}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                              <span>
                                {browser} · {os}
                              </span>
                              <span>
                                Último uso:{' '}
                                {device.last_used_at
                                  ? formatRelativeDate(device.last_used_at)
                                  : formatRelativeDate(device.created_at)}
                              </span>
                              <span className="inline-flex items-center gap-1 text-foreground font-medium">
                                <Clock className="w-3 h-3 text-primary" />
                                {formatRemainingDays(device.expires_at)} ({formatDateTime(device.expires_at)})
                              </span>
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => void handleRevokeTrustedDevice(device)}
                            disabled={revokingTrustedId === device.id}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30 disabled:opacity-50"
                          >
                            {revokingTrustedId === device.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="w-3.5 h-3.5" />
                            )}
                            Revocar
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            )}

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

            {/* Change / Add Password Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold flex items-center gap-2">
                  <KeyRound className="w-5 h-5 text-primary" />
                  {hasPassword ? 'Cambiar contraseña' : 'Añadir contraseña local'}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {hasPassword
                    ? 'Al actualizar tu contraseña, todas las demás sesiones activas en otros dispositivos se cerrarán automáticamente.'
                    : 'Tu cuenta se creó mediante OAuth. Puedes añadir una contraseña local para tener un método de acceso adicional.'}
                </p>
              </div>

              <form onSubmit={handleChangePassword} className="space-y-4 max-w-md text-xs">
                {hasPassword && (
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
                )}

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
                  {hasPassword ? 'Actualizar contraseña' : 'Guardar contraseña'}
                </button>
              </form>
            </section>

            {/* Passkeys (WebAuthn) Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold flex items-center gap-2">
                    <KeyRound className="w-5 h-5 text-primary" />
                    Llaves de acceso (Passkeys / WebAuthn)
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Inicia sesión con Windows Hello, Touch ID, Face ID o una llave física (YubiKey)
                    sin contraseña.
                  </p>
                </div>
              </div>

              {passkeySupported ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={newPasskeyName}
                    onChange={(e) => setNewPasskeyName(e.target.value)}
                    placeholder="Nombre opcional (ej. Portátil trabajo)"
                    className="flex-1 min-w-[200px] rounded-xl border bg-background px-3 py-2 text-xs"
                  />
                  <button
                    type="button"
                    data-testid="register-passkey-button"
                    disabled={registeringPasskey}
                    onClick={() => void handleRegisterPasskey()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
                  >
                    {registeringPasskey ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Plus className="w-3.5 h-3.5" />
                    )}
                    Registrar llave de acceso
                  </button>
                </div>
              ) : (
                <div className="p-3 rounded-xl border border-dashed bg-muted/20 text-xs text-muted-foreground">
                  Este navegador no admite llaves de acceso (Passkeys / WebAuthn) o no estás en un
                  contexto seguro (HTTPS).
                </div>
              )}

              <div className="divide-y rounded-xl border overflow-hidden">
                {passkeysQuery.isLoading ? (
                  <div className="p-6 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" /> Cargando llaves de acceso...
                  </div>
                ) : passkeys.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    Todavía no tienes ninguna llave de acceso registrada.
                  </div>
                ) : (
                  passkeys.map((pk) => (
                    <div
                      key={pk.id}
                      className="p-4 flex flex-wrap items-center justify-between gap-4 bg-card hover:bg-accent/20"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <p className="text-sm font-semibold truncate">{pk.name || 'Passkey'}</p>
                        <p className="text-[11px] text-muted-foreground">
                          Creada {formatDateTime(pk.created_at)} · Último uso:{' '}
                          {pk.last_used_at ? formatRelativeDate(pk.last_used_at) : 'Nunca'}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={deletingPasskeyId === pk.id}
                        onClick={() => void handleDeletePasskey(pk.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30 disabled:opacity-50"
                      >
                        {deletingPasskeyId === pk.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                        Eliminar
                      </button>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* App Passwords & WebDAV Section */}
            <section className="rounded-2xl border bg-card p-6 space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold flex items-center gap-2">
                  <Globe className="w-5 h-5 text-primary" />
                  Contraseñas de aplicación y WebDAV
                </h2>
                <p className="text-xs text-muted-foreground">
                  Monta tu unidad NexDrive como carpeta de red en Windows, macOS o Linux usando una
                  contraseña dedicada que puedes revocar en cualquier momento.
                </p>
              </div>

              {/* Copyable WebDAV URL + mount hint */}
              <div className="p-3.5 rounded-xl border bg-muted/25 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">URL del servidor WebDAV</span>
                  <div className="flex items-center gap-1.5 min-w-0 max-w-full">
                    <code className="px-2.5 py-1 rounded-lg bg-background border font-mono text-[11px] truncate select-all">
                      {webDavUrl}
                    </code>
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(webDavUrl);
                        setCopiedWebDavUrl(true);
                        toast.success('URL WebDAV copiada');
                        setTimeout(() => setCopiedWebDavUrl(false), 1800);
                      }}
                      className="p-1.5 rounded-lg border bg-background hover:bg-accent shrink-0"
                      aria-label="Copiar URL WebDAV"
                    >
                      {copiedWebDavUrl ? (
                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground font-mono break-all">
                  Windows: <span className="text-foreground/80">net use Z: {webDavUrl}</span> ·
                  macOS/Linux: <span className="text-foreground/80">Conectar al servidor → {webDavUrl}</span>
                </p>
              </div>

              {/* One-time generated App Password banner */}
              {createdAppPw && (
                <div className="p-4 rounded-xl border border-amber-500/35 bg-amber-500/10 space-y-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <p className="font-semibold text-amber-800 dark:text-amber-300">
                      Contraseña generada para «{createdAppPw.name}» — solo se mostrará una vez
                    </p>
                    <button
                      type="button"
                      onClick={() => setCreatedAppPw(null)}
                      className="text-[11px] underline text-muted-foreground hover:text-foreground shrink-0"
                    >
                      Ocultar
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <code
                      data-testid="generated-app-password"
                      className="flex-1 px-3 py-2 rounded-lg bg-background border font-mono text-sm select-all break-all"
                    >
                      {createdAppPw.password}
                    </code>
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(createdAppPw.password);
                        setCopiedAppPw(true);
                        toast.success('Contraseña copiada');
                        setTimeout(() => setCopiedAppPw(false), 1800);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border bg-background hover:bg-accent font-medium shrink-0"
                    >
                      {copiedAppPw ? (
                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      Copiar
                    </button>
                  </div>
                </div>
              )}

              <form onSubmit={handleCreateAppPassword} className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  required
                  value={newAppPwName}
                  onChange={(e) => setNewAppPwName(e.target.value)}
                  placeholder="Nombre del dispositivo o app (ej. PC Windows casa)"
                  className="flex-1 min-w-[200px] rounded-xl border bg-background px-3 py-2 text-xs"
                />
                <button
                  type="submit"
                  data-testid="create-app-password-button"
                  disabled={creatingAppPw || !newAppPwName.trim()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
                >
                  {creatingAppPw ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  Generar contraseña
                </button>
              </form>

              <div className="divide-y rounded-xl border overflow-hidden">
                {appPasswordsQuery.isLoading ? (
                  <div className="p-6 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" /> Cargando contraseñas de
                    aplicación...
                  </div>
                ) : appPasswords.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    No hay contraseñas de aplicación creadas.
                  </div>
                ) : (
                  appPasswords.map((ap) => (
                    <div
                      key={ap.id}
                      className="p-4 flex flex-wrap items-center justify-between gap-4 bg-card hover:bg-accent/20"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold">{ap.name}</span>
                          <span className="px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-mono uppercase">
                            {ap.scopes || 'webdav'}
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          Creada {formatDateTime(ap.created_at)} · Último uso:{' '}
                          {ap.last_used_at ? formatRelativeDate(ap.last_used_at) : 'Nunca'}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={deletingAppPwId === ap.id}
                        onClick={() => void handleDeleteAppPassword(ap.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30 disabled:opacity-50"
                      >
                        {deletingAppPwId === ap.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                        Revocar
                      </button>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Export My Data (Takeout ZIP) Section */}
            <section className="rounded-2xl border bg-card p-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold flex items-center gap-2">
                    <Archive className="w-5 h-5 text-primary" />
                    Exportar mis datos (Takeout ZIP)
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Descarga un archivo ZIP con tus archivos personales y metadatos de tu cuenta en
                    cualquier momento.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="download-takeout-button"
                  disabled={exportingTakeout}
                  onClick={() => void handleDownloadTakeout()}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
                >
                  {exportingTakeout ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Download className="w-4 h-4" />
                  )}
                  Descargar mis datos (.zip)
                </button>
              </div>
            </section>
          </div>

          {/* Rotate / Change Authenticator Device Modal */}
          <Dialog
            open={rotateOpen}
            onOpenChange={(o) => {
              if (!o) {
                setRotateOpen(false);
                setRotateSecret(null);
                setRotateOtpauthUrl(null);
                setRotateError(null);
              }
            }}
            title="Rotar / Cambiar dispositivo autenticador"
            description="Vincula tu nuevo móvil sin desactivar nunca el 2FA en tu cuenta."
            maxWidthClass="max-w-lg"
          >
            {rotateLoading ? (
              <div className="py-10 flex flex-col items-center justify-center gap-2 text-muted-foreground text-xs">
                <Loader2 className="w-6 h-6 animate-spin text-primary" />
                <span>Generando nuevo secreto TOTP...</span>
              </div>
            ) : (
              <form onSubmit={handleConfirm2FARotate} className="space-y-4">
                {rotateOtpauthUrl && (
                  <div className="flex flex-col items-center gap-2.5 p-4 rounded-2xl border bg-muted/20">
                    <div className="rounded-xl bg-white p-2.5 border border-slate-200">
                      <LocalQrCode
                        value={rotateOtpauthUrl}
                        size={168}
                        title="Nuevo código QR TOTP"
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <code className="px-2 py-1 rounded-lg bg-background border font-mono text-[11px] select-all break-all">
                        {rotateSecret}
                      </code>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!rotateSecret) return;
                          await navigator.clipboard.writeText(rotateSecret);
                          setRotateSecretCopied(true);
                          setTimeout(() => setRotateSecretCopied(false), 1800);
                        }}
                        className="p-1.5 rounded-lg border bg-background hover:bg-accent"
                        aria-label="Copiar nueva clave"
                      >
                        {rotateSecretCopied ? (
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                )}

                {rotateError && (
                  <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium">
                    {rotateError}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-4">
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-muted-foreground text-center">
                      Código actual (dispositivo antiguo)
                    </label>
                    <OtpCodeInput
                      value={rotateCurrentCode}
                      onChange={setRotateCurrentCode}
                      disabled={rotateSubmitting}
                      ariaLabelPrefix="Código actual dígito"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-muted-foreground text-center">
                      Código nuevo (dispositivo nuevo)
                    </label>
                    <OtpCodeInput
                      value={rotateNewCode}
                      onChange={setRotateNewCode}
                      disabled={rotateSubmitting}
                      ariaLabelPrefix="Código nuevo dígito"
                    />
                  </div>
                </div>

                <p className="text-[11px] text-muted-foreground">
                  Al confirmar, tus códigos de recuperación antiguos quedarán invalidados y se
                  generarán 10 códigos nuevos.
                </p>

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setRotateOpen(false)}
                    className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={
                      rotateSubmitting ||
                      rotateCurrentCode.length !== 6 ||
                      rotateNewCode.length !== 6
                    }
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
                  >
                    {rotateSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    Confirmar rotación
                  </button>
                </div>
              </form>
            )}
          </Dialog>

          {/* Set / Change 6-digit Security PIN Modal */}
          <Dialog
            open={pinModalOpen}
            onOpenChange={setPinModalOpen}
            title={isPinConfigured ? 'Cambiar PIN de seguridad' : 'Configurar PIN de seguridad'}
            description="Se utiliza en tu móvil para aprobar inicios de sesión mediante código QR."
            maxWidthClass="max-w-sm"
          >
            <form onSubmit={handleSavePin} className="space-y-4">
              {pinError && (
                <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium">
                  {pinError}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                  Nuevo PIN (6 dígitos)
                </label>
                <input
                  data-autofocus="true"
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  value={newPin}
                  onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="••••••"
                  className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-center font-mono text-lg tracking-[0.4em] focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1.5">
                  Repetir PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  value={confirmPin}
                  onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="••••••"
                  className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-center font-mono text-lg tracking-[0.4em] focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPinModalOpen(false)}
                  className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingPin || newPin.length !== 6 || confirmPin.length !== 6}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
                >
                  {savingPin && <Loader2 className="w-4 h-4 animate-spin" />}
                  Guardar PIN
                </button>
              </div>
            </form>
          </Dialog>

          {/* QR Authorize PC Modal */}
          <QrAuthorizeModal
            open={qrAuthorizeOpen}
            onOpenChange={setQrAuthorizeOpen}
            onNeedPinSetup={() => requestSudoThen({ type: 'set-pin' })}
          />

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
                  Guarda estos 10 códigos de recuperación en un gestor de contraseñas o lugar
                  seguro. <strong>Solo se mostrarán una única vez.</strong>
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
                  onClick={() => void handleDownloadRecoveryCodes()}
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
                  He guardado o descargado estos 10 códigos de recuperación y entiendo que no
                  volverán a mostrarse.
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

          {/* Disable 2FA Confirmation Dialog (only reachable when !require2faAllUsers) */}
          {!require2faAllUsers && (
            <Dialog
              open={disableDialogOpen}
              onOpenChange={setDisableDialogOpen}
              title="Desactivar autenticación en dos pasos"
              maxWidthClass="max-w-md"
            >
              <div className="space-y-4">
                <p className="text-xs text-muted-foreground leading-relaxed">
                  ¿Estás seguro de que quieres desactivar la autenticación en dos pasos (2FA)? Tu
                  cuenta quedará protegida únicamente por contraseña y tus códigos de recuperación
                  dejarán de ser válidos.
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
          )}

          {/* Sudo Modal for sensitive actions */}
          <SudoModal
            open={sudoOpen}
            onOpenChange={(o) => {
              setSudoOpen(o);
              if (!o) setPendingSudoAction(null);
            }}
            onVerified={() => {
              const action = pendingSudoAction;
              setPendingSudoAction(null);
              if (action) executeSudoAction(action);
            }}
          />
        </div>
      )}
    </AppShell>
  );
};
