import { toast } from 'sonner';
import {
  clearTokens as clearPlatformTokens,
  getAccessToken as getPlatformAccessToken,
  getApiBaseUrl,
  getRefreshToken as getPlatformRefreshToken,
  isNativeApp,
  setAccessToken as setPlatformAccessToken,
  setRefreshToken as setPlatformRefreshToken,
} from '@/lib/platform';
import { getStoredMfaTrustToken } from '@/mobile/biometricLogin';
import { SESSION_EXPIRED_MESSAGE, useAuthStore } from '@/stores/authStore';
import type {
  AddSpaceMemberRequest,
  AdminBgRemoverModuleResponse,
  AdminCreateUserRequest,
  AdminStats,
  AdminSystemMetrics,
  AdminUnlockRequest,
  AdminUpdateUserRequest,
  AdminWebhookSettings,
  AppPassword,
  ArchiveCompressRequest,
  ArchiveContentsResponse,
  ArchiveExtractRequest,
  AuthResponse,
  BackgroundJob,
  BatchNodesRequest,
  BatchNodesResponse,
  BgRemoverStatusResponse,
  BiometricCredentialsResponse,
  BiometricEnrollRequest,
  BiometricEnrollResponse,
  BiometricLoginRequest,
  BiometricLoginResult,
  BrowserSessionsResponse,
  CapabilitiesResponse,
  ChangePasswordRequest,
  ConvertFormatsResponse,
  ConvertRequest,
  ConvertResponse,
  CopyNodeRequest,
  CreateAppPasswordRequest,
  CreateAppPasswordResponse,
  CreateCommentRequest,
  CreateFolderRequest,
  CreateFolderRuleRequest,
  CreateJobRequest,
  CreateNodeShareRequest,
  CreateOfficeDocumentRequest,
  CreateOfficeTemplateFromNodeRequest,
  CreatePublicLinkRequest,
  CreatePublicUploadRequest,
  CreateSignatureRequest,
  CreateSpaceRequest,
  CreateTagRequest,
  CreateUploadRequest,
  CSRFTokenResponse,
  DeviceToken,
  DriveNode,
  DriveView,
  ErrorEnvelope,
  ExifMetadataResponse,
  FolderRule,
  ForgotPasswordRequest,
  HealthResponse,
  LockoutRecord,
  LoginRequest,
  LoginResult,
  NodeActivityItem,
  NodeComment,
  NodeListResponse,
  NodeShare,
  NodeVersion,
  NotificationItem,
  AdminOAuthSettings,
  AdminOAuthSettingsUpdateRequest,
  OAuthAccountsResponse,
  OAuthExchangeRequest,
  OAuthExchangeResult,
  OAuthLinkStartResponse,
  OAuthProvider,
  OfficeEditorConfigResponse,
  OfficeForceSaveResponse,
  OfficeStatusResponse,
  OfficeTemplate,
  OfficeTemplatesResponse,
  PaginationMeta,
  PdfCompressRequest,
  PdfExtractRequest,
  PdfMergeRequest,
  PdfOcrRequest,
  PdfPageNumbersRequest,
  PdfProtectRequest,
  PdfUnlockRequest,
  PdfWatermarkRequest,
  PinStatusResponse,
  ProcessorDescriptor,
  PublicLink,
  PublicLinkInfo,
  PublicVerifyResponse,
  QRApproveRequest,
  QRExchangeRequest,
  QRInitResponse,
  QRRejectRequest,
  QRScanRequest,
  QRScanResponse,
  QRStatusResponse,
  RecoveryCodesRegenerateResponse,
  RegisterDeviceRequest,
  RegisterRequest,
  RemoteFetchRequest,
  RemoveBgBatchRequest,
  RemoveBgMaskRequest,
  RemoveBgMaskResult,
  ResetPasswordRequest,
  SearchFileType,
  SecurityAuditLog,
  SecuritySummary,
  SetPinRequest,
  SetupRequest,
  SetupResult,
  SortField,
  SortOrder,
  Space,
  SpaceMember,
  StorageAnalyticsResponse,
  SudoRequest,
  SudoResponse,
  SystemSettings,
  SystemStatus,
  Tag,
  ToggleVaultRequest,
  TransferExecuteRequest,
  TransferExecuteResponse,
  TransferPreflightRequest,
  TransferPreflightResponse,
  TrustedMFADevicesResponse,
  TwoFactorConfirmRequest,
  TwoFactorConfirmResponse,
  TwoFactorDisableRequest,
  TwoFactorRotateConfirmRequest,
  TwoFactorRotateConfirmResponse,
  TwoFactorRotateStartResponse,
  TwoFactorSetupResponse,
  TwoFactorVerifyRequest,
  UpdateAdminBgRemoverModuleRequest,
  UpdateAdminWebhookRequest,
  UpdateMeRequest,
  UpdateNodeRequest,
  UpdateNodeShareRequest,
  UpdatePublicLinkRequest,
  UpdateSpaceMemberRequest,
  UpdateSpaceRequest,
  UpdateSystemSettingsRequest,
  UploadPreflightRequest,
  UploadPreflightResponse,
  UploadSession,
  User,
  UserSessionInfo,
  UserSignature,
  UserSummary,
  VaultSetupRequest,
  VaultStatusResponse,
  VaultUnlockRequest,
  VaultUnlockResponse,
  VerifyPinRequest,
  VerifyPinResponse,
  WebAuthnCredentialInfo,
} from '@/types/api';

export const API_BASE = '/api/v1';

function apiBase(): string {
  return getApiBaseUrl();
}

function requestCredentials(): RequestCredentials {
  return isNativeApp() ? 'omit' : 'include';
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SESSION_EXPIRY_CODES = new Set(['TOKEN_REUSE_DETECTED', 'SESSION_EXPIRED']);

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  retryAfterSeconds?: number;
  readonly data?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    retryAfterSeconds?: number,
    data?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
    this.data = data;
  }
}

export function isSudoRequiredError(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 403 && err.code === 'SUDO_REQUIRED';
}

export function getCookie(name: string, cookieStr?: string): string | null {
  const raw = cookieStr ?? (typeof document !== 'undefined' ? document.cookie : '');
  if (!raw) return null;
  const parts = raw.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      const v = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return null;
}

export function getCsrfTokenFromCookie(cookieStr?: string): string | null {
  return (
    getCookie('__Host-nexdrive_csrf', cookieStr) ??
    getCookie('nexdrive_csrf', cookieStr)
  );
}

let csrfPromise: Promise<string | null> | null = null;

export async function ensureCsrfToken(forceRefresh = false): Promise<string | null> {
  if (isNativeApp()) return null;
  if (!forceRefresh) {
    const existing = getCsrfTokenFromCookie();
    if (existing) return existing;
  }

  if (csrfPromise) return csrfPromise;
  csrfPromise = (async () => {
    try {
      const res = await fetch(`${apiBase()}/auth/csrf`, {
        method: 'GET',
        credentials: requestCredentials(),
      });
      const fromCookie = getCsrfTokenFromCookie();
      if (fromCookie) return fromCookie;
      if (res.ok) {
        const data = (await res.json()) as Partial<CSRFTokenResponse>;
        return data?.csrf_token ?? null;
      }
      return null;
    } catch {
      return null;
    } finally {
      csrfPromise = null;
    }
  })();
  return csrfPromise;
}

type SudoPromptHandler = () => Promise<boolean>;
let sudoPromptHandler: SudoPromptHandler | null = null;
let activeSudoPromise: Promise<boolean> | null = null;

export function registerSudoPromptHandler(handler: SudoPromptHandler | null): void {
  sudoPromptHandler = handler;
}

async function promptSudoIfRegistered(): Promise<boolean> {
  if (!sudoPromptHandler) return false;
  if (!activeSudoPromise) {
    activeSudoPromise = sudoPromptHandler().finally(() => {
      activeSudoPromise = null;
    });
  }
  return activeSudoPromise;
}

let lastSessionExpiredToastAt = 0;

function notifyAndClearSession(forceNotice = true): void {
  void clearPlatformTokens();
  const store = useAuthStore.getState();
  store.clearAuth(forceNotice ? SESSION_EXPIRED_MESSAGE : undefined);
  if (forceNotice) {
    const now = Date.now();
    if (now - lastSessionExpiredToastAt > 3000) {
      lastSessionExpiredToastAt = now;
      toast.error(SESSION_EXPIRED_MESSAGE);
    }
  }
}

let refreshPromise: Promise<string | null> | null = null;

export async function refreshAccessToken(opts?: { silentOnNoSession?: boolean }): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  const hadUserSession = Boolean(useAuthStore.getState().user);
  refreshPromise = (async () => {
    try {
      const native = isNativeApp();
      const headers = new Headers();
      let body: string | undefined;

      if (native) {
        const storedRefresh = await getPlatformRefreshToken();
        if (!storedRefresh) {
          notifyAndClearSession(hadUserSession && !opts?.silentOnNoSession);
          return null;
        }
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify({
          refresh_token: storedRefresh,
          client_type: 'mobile',
        });
      } else {
        const csrfToken = await ensureCsrfToken();
        if (csrfToken) {
          headers.set('X-CSRF-Token', csrfToken);
        }
      }

      const res = await fetch(`${apiBase()}/auth/refresh`, {
        method: 'POST',
        credentials: requestCredentials(),
        headers,
        body,
      });

      if (!res.ok) {
        let code: string | undefined;
        try {
          const errData = (await res.clone().json()) as Partial<ErrorEnvelope>;
          code = errData?.error?.code;
        } catch {
          // ignore non-JSON body
        }
        const isSecurityNotice =
          (code && SESSION_EXPIRY_CODES.has(code)) ||
          (hadUserSession && !opts?.silentOnNoSession);
        notifyAndClearSession(Boolean(isSecurityNotice));
        return null;
      }

      const data = (await res.json()) as AuthResponse;
      await setPlatformAccessToken(data.access_token);
      if (data.refresh_token) {
        await setPlatformRefreshToken(data.refresh_token);
      }
      useAuthStore.getState().setAuth(data);
      return data.access_token;
    } catch {
      notifyAndClearSession(hadUserSession && !opts?.silentOnNoSession);
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

const SKIP_REFRESH_PATHS = [
  '/auth/login',
  '/auth/register',
  '/auth/2fa/verify',
  '/auth/2fa/setup',
  '/auth/2fa/confirm',
  '/auth/biometric/login',
  '/auth/passkeys/login/',
  '/auth/oauth/exchange',
  '/auth/qr/',
  '/auth/password/forgot',
  '/auth/password/reset',
  '/auth/refresh',
  '/auth/logout',
  '/auth/csrf',
  '/setup',
  '/system/status',
  '/health',
  '/capabilities',
  '/office/public/',
];

function shouldAttemptRefresh(path: string, skipAuthRefresh?: boolean): boolean {
  if (skipAuthRefresh) return false;
  if (path.startsWith('/public/')) return false;
  return !SKIP_REFRESH_PATHS.some((p) => path.startsWith(p));
}

function parseRetryAfterSeconds(res: Response, body?: unknown): number | undefined {
  const headerVal = res.headers.get('Retry-After');
  if (headerVal) {
    const trimmed = headerVal.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number.parseInt(trimmed, 10);
      if (Number.isFinite(n) && n > 0) return n;
    } else {
      const targetMs = Date.parse(trimmed);
      if (!Number.isNaN(targetMs)) {
        const diff = Math.ceil((targetMs - Date.now()) / 1000);
        if (diff > 0) return diff;
      }
    }
  }
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    const top = rec.retry_after_seconds;
    if (typeof top === 'number' && Number.isFinite(top) && top > 0) {
      return Math.ceil(top);
    }
    const errObj = rec.error as Record<string, unknown> | undefined;
    const details = errObj?.details as Record<string, unknown> | undefined;
    const nested = details?.retry_after_seconds;
    if (typeof nested === 'number' && Number.isFinite(nested) && nested > 0) {
      return Math.ceil(nested);
    }
  }
  return undefined;
}

async function peekErrorCode(res: Response): Promise<string | undefined> {
  try {
    const data = (await res.clone().json()) as Partial<ErrorEnvelope>;
    return data?.error?.code;
  } catch {
    return undefined;
  }
}

export interface RequestOptions extends RequestInit {
  skipAuthRefresh?: boolean;
  skipSudoPrompt?: boolean;
  publicToken?: string;
  bearerOverride?: string;
}

export async function apiFetchRaw(path: string, options: RequestOptions = {}): Promise<Response> {
  const {
    skipAuthRefresh,
    skipSudoPrompt,
    publicToken,
    bearerOverride,
    headers: rawHeaders,
    ...init
  } = options;
  const method = (init.method ?? 'GET').toUpperCase();
  const isMutation = MUTATING_METHODS.has(method);
  const native = isNativeApp();
  const base = apiBase();
  const creds = requestCredentials();

  const csrfToken = native
    ? null
    : isMutation
      ? await ensureCsrfToken()
      : getCsrfTokenFromCookie();

  const makeHeaders = (bearer?: string | null, csrf?: string | null) => {
    const h = new Headers(rawHeaders);
    if (bearer) {
      h.set('Authorization', `Bearer ${bearer}`);
    }
    if (publicToken) {
      h.set('X-Public-Token', publicToken);
    }
    if (!native && isMutation && csrf && !h.has('X-CSRF-Token')) {
      h.set('X-CSRF-Token', csrf);
    }
    if (init.body && typeof init.body === 'string' && !h.has('Content-Type')) {
      h.set('Content-Type', 'application/json');
    }
    return h;
  };

  const token =
    bearerOverride ??
    useAuthStore.getState().accessToken ??
    (native ? await getPlatformAccessToken() : null);
  let res = await fetch(`${base}${path}`, {
    ...init,
    credentials: creds,
    headers: makeHeaders(token, csrfToken),
  });

  if (res.status === 401) {
    const errCode = await peekErrorCode(res);
    if (errCode && SESSION_EXPIRY_CODES.has(errCode)) {
      notifyAndClearSession(true);
      return res;
    }

    if (shouldAttemptRefresh(path, skipAuthRefresh)) {
      const newToken = await refreshAccessToken();
      if (newToken) {
        const freshCsrf = !native && isMutation ? await ensureCsrfToken() : csrfToken;
        res = await fetch(`${base}${path}`, {
          ...init,
          credentials: creds,
          headers: makeHeaders(newToken, freshCsrf),
        });
        if (res.status === 401) {
          const retryCode = await peekErrorCode(res);
          if (retryCode && SESSION_EXPIRY_CODES.has(retryCode)) {
            notifyAndClearSession(true);
          }
        }
      }
    }
  }

  if (res.status === 403 && !native) {
    const errCode = await peekErrorCode(res);
    if (errCode === 'CSRF_TOKEN_INVALID' && isMutation && !(init.body instanceof ReadableStream)) {
      const freshCsrf = await ensureCsrfToken(true);
      if (freshCsrf) {
        const retryToken = bearerOverride ?? useAuthStore.getState().accessToken;
        res = await fetch(`${base}${path}`, {
          ...init,
          credentials: creds,
          headers: makeHeaders(retryToken, freshCsrf),
        });
      }
    }
  }

  if (res.status === 403 && !skipSudoPrompt) {
    const errCode = await peekErrorCode(res);
    if (errCode === 'SUDO_REQUIRED' && !(init.body instanceof ReadableStream)) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('nexdrive:sudo-required', { detail: { path } }));
      }
      const verified = await promptSudoIfRegistered();
      if (verified) {
        const freshToken =
          bearerOverride ??
          useAuthStore.getState().accessToken ??
          (native ? await getPlatformAccessToken() : null);
        const freshCsrf = !native && isMutation ? await ensureCsrfToken() : csrfToken;
        const retryHeaders = makeHeaders(freshToken, freshCsrf);
        if (!native && isMutation && freshCsrf) {
          retryHeaders.set('X-CSRF-Token', freshCsrf);
        }
        res = await fetch(`${base}${path}`, {
          ...init,
          method: init.method,
          body: init.body,
          credentials: creds,
          headers: retryHeaders,
        });
        if (res.status === 403 && !native && isMutation) {
          const retryErrCode = await peekErrorCode(res);
          if (retryErrCode === 'CSRF_TOKEN_INVALID') {
            const refreshedCsrf = await ensureCsrfToken(true);
            if (refreshedCsrf) {
              const csrfRetryHeaders = makeHeaders(freshToken, refreshedCsrf);
              csrfRetryHeaders.set('X-CSRF-Token', refreshedCsrf);
              res = await fetch(`${base}${path}`, {
                ...init,
                method: init.method,
                body: init.body,
                credentials: creds,
                headers: csrfRetryHeaders,
              });
            }
          }
        }
      }
    }
  }

  return res;
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  let code = `HTTP_${res.status}`;
  let message = res.statusText || 'Error en la solicitud';
  let details: unknown;
  let parsedBody: unknown;
  try {
    parsedBody = await res.json();
    const data = parsedBody as Partial<ErrorEnvelope>;
    if (data?.error) {
      code = data.error.code || code;
      message = data.error.message || message;
      details = data.error.details;
    }
  } catch {
    // Non-JSON error body
  }
  const retryAfterSeconds = parseRetryAfterSeconds(res, parsedBody);
  return new ApiError(res.status, code, message, details, retryAfterSeconds, parsedBody);
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const res = await apiFetchRaw(path, options);
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export const api = {
  // System & Setup
  getHealth: () => apiRequest<HealthResponse>('/health', { skipAuthRefresh: true }),
  getSystemStatus: () => apiRequest<SystemStatus>('/system/status', { skipAuthRefresh: true }),
  postSetup: (body: SetupRequest) =>
    apiRequest<SetupResult>('/setup', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),

  // Auth & Security
  getCsrfToken: () => apiRequest<CSRFTokenResponse>('/auth/csrf', { skipAuthRefresh: true }),
  postRegister: (body: RegisterRequest) =>
    apiRequest<SetupResult>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),
  postLogin: async (
    body: Omit<LoginRequest, 'client_type'> & { client_type?: 'web' | 'mobile' }
  ) => {
    const native = isNativeApp();
    const trustToken =
      body.mfa_trust_token ?? (native ? await getStoredMfaTrustToken(undefined, body.email) : null);
    const headers: Record<string, string> = {};
    if (trustToken) {
      headers['X-MFA-Trust-Token'] = trustToken;
    }
    return apiRequest<LoginResult>('/auth/login', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...body,
        ...(trustToken ? { mfa_trust_token: trustToken } : {}),
        client_type: body.client_type ?? (native ? 'mobile' : 'web'),
      }),
      skipAuthRefresh: true,
    });
  },
  // Phase 7: Native Biometric Login & 7-day Trusted MFA Devices
  postBiometricLogin: async (body: BiometricLoginRequest) => {
    const native = isNativeApp();
    const trustToken =
      body.mfa_trust_token ?? (native ? await getStoredMfaTrustToken() : null);
    const headers: Record<string, string> = {};
    if (trustToken) {
      headers['X-MFA-Trust-Token'] = trustToken;
    }
    return apiRequest<BiometricLoginResult>('/auth/biometric/login', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...body,
        ...(trustToken ? { mfa_trust_token: trustToken } : {}),
        client_type: body.client_type ?? 'mobile',
      }),
      skipAuthRefresh: true,
    });
  },
  postBiometricEnroll: (body?: BiometricEnrollRequest) =>
    apiRequest<BiometricEnrollResponse>('/auth/biometric/enroll', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  listBiometricCredentials: () =>
    apiRequest<BiometricCredentialsResponse>('/auth/biometric'),
  deleteBiometricCredential: (id: string) =>
    apiRequest<void>(`/auth/biometric/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  deleteAllBiometricCredentials: () =>
    apiRequest<void>('/auth/biometric', {
      method: 'DELETE',
    }),
  listTrustedMFADevices: () =>
    apiRequest<TrustedMFADevicesResponse>('/auth/mfa-trusted-devices'),
  deleteTrustedMFADevice: (id: string) =>
    apiRequest<void>(`/auth/mfa-trusted-devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  deleteAllTrustedMFADevices: () =>
    apiRequest<void>('/auth/mfa-trusted-devices', {
      method: 'DELETE',
    }),
  post2FAVerify: (
    body: Omit<TwoFactorVerifyRequest, 'client_type'> & { client_type?: 'web' | 'mobile' }
  ) =>
    apiRequest<AuthResponse>('/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({
        ...body,
        client_type: body.client_type ?? (isNativeApp() ? 'mobile' : 'web'),
      }),
      skipAuthRefresh: true,
    }),
  post2FASetup: (setupToken?: string) =>
    apiRequest<TwoFactorSetupResponse>('/auth/2fa/setup', {
      method: 'POST',
      ...(setupToken ? { bearerOverride: setupToken, skipAuthRefresh: true, skipSudoPrompt: true } : {}),
    }),
  post2FAConfirm: (
    body: Omit<TwoFactorConfirmRequest, 'client_type'> & { client_type?: 'web' | 'mobile' },
    setupToken?: string
  ) =>
    apiRequest<TwoFactorConfirmResponse>('/auth/2fa/confirm', {
      method: 'POST',
      body: JSON.stringify({
        ...body,
        client_type: body.client_type ?? (isNativeApp() ? 'mobile' : 'web'),
      }),
      ...(setupToken ? { bearerOverride: setupToken, skipAuthRefresh: true, skipSudoPrompt: true } : {}),
    }),
  post2FADisable: (body?: TwoFactorDisableRequest) =>
    apiRequest<void>('/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  post2FARecoveryRegenerate: () =>
    apiRequest<RecoveryCodesRegenerateResponse>('/auth/2fa/recovery-codes/regenerate', {
      method: 'POST',
    }),
  post2FARotateStart: () =>
    apiRequest<TwoFactorRotateStartResponse>('/auth/2fa/rotate/start', {
      method: 'POST',
    }),
  post2FARotateConfirm: (body: TwoFactorRotateConfirmRequest) =>
    apiRequest<TwoFactorRotateConfirmResponse>('/auth/2fa/rotate/confirm', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Phase 6: Browser Multi-Account Session Slots
  listBrowserSessions: () =>
    apiRequest<BrowserSessionsResponse>('/auth/browser-sessions', {
      skipAuthRefresh: true,
    }),
  switchBrowserSession: (slotId: string) =>
    apiRequest<AuthResponse>('/auth/browser-sessions/switch', {
      method: 'POST',
      body: JSON.stringify({ slot_id: slotId }),
      skipAuthRefresh: true,
    }),
  deleteBrowserSession: (slotId: string) =>
    apiRequest<void>(`/auth/browser-sessions/${encodeURIComponent(slotId)}`, {
      method: 'DELETE',
      skipAuthRefresh: true,
    }),

  // Phase 6: OAuth2 + PKCE
  getOAuthStartUrl: (
    provider: OAuthProvider,
    opts?: { clientType?: 'web' | 'mobile'; mode?: 'login' | 'link'; redirectUri?: string }
  ) =>
    `${apiBase()}/auth/oauth/${encodeURIComponent(provider)}/start${buildQuery({
      client_type: opts?.clientType ?? (isNativeApp() ? 'mobile' : 'web'),
      mode: opts?.mode ?? 'login',
      redirect_uri: opts?.redirectUri,
    })}`,
  postOAuthExchange: async (
    body: Omit<OAuthExchangeRequest, 'client_type'> & { client_type?: 'web' | 'mobile' }
  ) => {
    const native = isNativeApp();
    const trustToken =
      body.mfa_trust_token ?? (native ? await getStoredMfaTrustToken() : null);
    const headers: Record<string, string> = {};
    if (trustToken) {
      headers['X-MFA-Trust-Token'] = trustToken;
    }
    return apiRequest<OAuthExchangeResult>('/auth/oauth/exchange', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...body,
        ...(trustToken ? { mfa_trust_token: trustToken } : {}),
        client_type: body.client_type ?? (native ? 'mobile' : 'web'),
      }),
      skipAuthRefresh: true,
    });
  },
  listOAuthAccounts: () => apiRequest<OAuthAccountsResponse>('/auth/oauth/accounts'),
  postOAuthLinkStart: (
    provider: OAuthProvider,
    body?: { client_type?: 'web' | 'mobile'; redirect_uri?: string }
  ) =>
    apiRequest<OAuthLinkStartResponse>(
      `/auth/oauth/${encodeURIComponent(provider)}/link-start`,
      {
        method: 'POST',
        body: JSON.stringify({
          client_type: body?.client_type ?? (isNativeApp() ? 'mobile' : 'web'),
          ...(body?.redirect_uri ? { redirect_uri: body.redirect_uri } : {}),
        }),
      }
    ),
  unlinkOAuthAccount: (provider: OAuthProvider) =>
    apiRequest<void>(`/auth/oauth/accounts/${encodeURIComponent(provider)}`, {
      method: 'DELETE',
    }),

  // Phase 6: QR Login + 6-digit Security PIN
  postQRInit: () =>
    apiRequest<QRInitResponse>('/auth/qr/init', {
      method: 'POST',
      skipAuthRefresh: true,
    }),
  getQREventsUrl: (challengeId: string) =>
    `${apiBase()}/auth/qr/${encodeURIComponent(challengeId)}/events`,
  postQRScan: (body: QRScanRequest) =>
    apiRequest<QRScanResponse>('/auth/qr/scan', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  postQRApprove: (body: QRApproveRequest) =>
    apiRequest<QRStatusResponse>('/auth/qr/approve', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  postQRReject: (body: QRRejectRequest) =>
    apiRequest<QRStatusResponse>('/auth/qr/reject', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  postQRExchange: (
    body: Omit<QRExchangeRequest, 'client_type'> & { client_type?: 'web' | 'mobile' }
  ) =>
    apiRequest<AuthResponse>('/auth/qr/exchange', {
      method: 'POST',
      body: JSON.stringify({
        ...body,
        client_type: body.client_type ?? (isNativeApp() ? 'mobile' : 'web'),
      }),
      skipAuthRefresh: true,
    }),
  getPinStatus: () => apiRequest<PinStatusResponse>('/auth/pin/status'),
  setSecurityPin: (body: SetPinRequest) =>
    apiRequest<PinStatusResponse>('/auth/pin', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  verifySecurityPin: (body: VerifyPinRequest) =>
    apiRequest<VerifyPinResponse>('/auth/pin/verify', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Phase 6: Password Reset
  postForgotPassword: (body: ForgotPasswordRequest) =>
    apiRequest<{ ok: true; message: string }>('/auth/password/forgot', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),
  postResetPassword: (body: ResetPasswordRequest) =>
    apiRequest<void>('/auth/password/reset', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),

  // Phase 6: Mobile Devices
  registerMobileDevice: (body: RegisterDeviceRequest) =>
    apiRequest<DeviceToken>('/mobile/devices', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteMobileDevice: (id: string) =>
    apiRequest<void>(`/mobile/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listAuthSessions: () => apiRequest<{ items: UserSessionInfo[] }>('/auth/sessions'),
  revokeOtherAuthSessions: () =>
    apiRequest<void>('/auth/sessions', {
      method: 'DELETE',
    }),
  revokeAuthSession: (id: string) =>
    apiRequest<void>(`/auth/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  postAuthSudo: (body: SudoRequest) =>
    apiRequest<SudoResponse>('/auth/sudo', {
      method: 'POST',
      body: JSON.stringify(body),
      skipSudoPrompt: true,
    }),
  postAuthPassword: (body: ChangePasswordRequest) =>
    apiRequest<void>('/auth/password', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  postRefresh: (body?: { refresh_token?: string; client_type?: 'web' | 'mobile' }) =>
    apiRequest<AuthResponse>('/auth/refresh', {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
      skipAuthRefresh: true,
    }),
  postLogout: () =>
    apiRequest<void>('/auth/logout', {
      method: 'POST',
      keepalive: true,
      skipAuthRefresh: true,
    }),
  getMe: () => apiRequest<User>('/auth/me'),
  patchMe: (body: UpdateMeRequest) =>
    apiRequest<User>('/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // Admin
  listAdminUsers: (params?: { q?: string; limit?: number; offset?: number }) =>
    apiRequest<{ items: User[]; pagination: PaginationMeta }>(
      `/admin/users${buildQuery(params ?? {})}`
    ),
  createAdminUser: (body: AdminCreateUserRequest) =>
    apiRequest<User>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateAdminUser: (id: string, body: AdminUpdateUserRequest) =>
    apiRequest<User>(`/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteAdminUser: (id: string) =>
    apiRequest<void>(`/admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getAdminSettings: () => apiRequest<SystemSettings>('/admin/settings'),
  updateAdminSettings: (body: UpdateSystemSettingsRequest) =>
    apiRequest<SystemSettings>('/admin/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  getAdminOAuthSettings: () => apiRequest<AdminOAuthSettings>('/admin/oauth'),
  updateAdminOAuthSettings: (body: AdminOAuthSettingsUpdateRequest) =>
    apiRequest<AdminOAuthSettings>('/admin/oauth', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getAdminStats: () => apiRequest<AdminStats>('/admin/stats'),

  // Admin Security & Audit
  getAdminSecuritySummary: () =>
    apiRequest<SecuritySummary>('/admin/security/summary'),
  listAdminSecurityAuditLogs: (params?: {
    event_type?: string;
    severity?: SecurityAuditLog['severity'];
    actor_user_id?: string;
    q?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) =>
    apiRequest<{ items: SecurityAuditLog[]; pagination: PaginationMeta }>(
      `/admin/security/audit-logs${buildQuery(params ?? {})}`
    ),
  exportAdminSecurityAuditLogs: async (params?: {
    format?: 'csv' | 'json';
    event_type?: string;
    severity?: SecurityAuditLog['severity'];
    actor_user_id?: string;
    from?: string;
    to?: string;
  }) => {
    const format = params?.format ?? 'csv';
    const res = await apiFetchRaw(
      `/admin/security/audit-logs/export${buildQuery({ ...params, format })}`
    );
    if (!res.ok) throw await parseErrorResponse(res);
    const blob = await res.blob();
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `nexdrive-audit-logs-${stamp}.${format}`;
    if (isNativeApp()) {
      const { saveBlobToNativeDownloads } = await import('@/lib/authenticatedMedia');
      const mimeType = format === 'json' ? 'application/json' : 'text/csv;charset=utf-8';
      await saveBlobToNativeDownloads(blob, filename, mimeType);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },
  listAdminSecurityLockouts: () =>
    apiRequest<{ items: LockoutRecord[] }>('/admin/security/lockouts'),
  unlockAdminSecurityLockout: (body: AdminUnlockRequest) =>
    apiRequest<{ cleared: number }>('/admin/security/unlock', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Spaces
  listSpaces: () => apiRequest<{ items: Space[] }>('/spaces'),
  createSpace: (body: CreateSpaceRequest) =>
    apiRequest<Space>('/spaces', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSpace: (id: string) => apiRequest<Space>(`/spaces/${encodeURIComponent(id)}`),
  updateSpace: (id: string, body: UpdateSpaceRequest) =>
    apiRequest<Space>(`/spaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteSpace: (id: string) =>
    apiRequest<void>(`/spaces/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listSpaceMembers: (id: string) =>
    apiRequest<{ items: SpaceMember[] }>(`/spaces/${encodeURIComponent(id)}/members`),
  addSpaceMember: (id: string, body: AddSpaceMemberRequest) =>
    apiRequest<SpaceMember>(`/spaces/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateSpaceMember: (id: string, userId: string, body: UpdateSpaceMemberRequest) =>
    apiRequest<SpaceMember>(
      `/spaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      }
    ),
  removeSpaceMember: (id: string, userId: string) =>
    apiRequest<void>(
      `/spaces/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'DELETE',
      }
    ),

  // Nodes & Trash
  listNodes: (params?: {
    space_id?: string;
    parent_id?: string;
    view?: DriveView;
    sort?: SortField;
    order?: SortOrder;
    limit?: number;
    offset?: number;
  }) => apiRequest<NodeListResponse>(`/nodes${buildQuery(params ?? {})}`),
  createFolder: (body: CreateFolderRequest) =>
    apiRequest<DriveNode>('/nodes/folder', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getNode: (id: string) => apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}`),
  updateNode: (id: string, body: UpdateNodeRequest) =>
    apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteNode: (id: string, permanent = false) =>
    apiRequest<void>(
      `/nodes/${encodeURIComponent(id)}${buildQuery({ permanent: permanent ? true : undefined })}`,
      { method: 'DELETE' }
    ),
  copyNode: (id: string, body?: CopyNodeRequest) =>
    apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}/copy`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  starNode: (id: string) =>
    apiRequest<void>(`/nodes/${encodeURIComponent(id)}/star`, { method: 'POST' }),
  unstarNode: (id: string) =>
    apiRequest<void>(`/nodes/${encodeURIComponent(id)}/star`, { method: 'DELETE' }),
  batchNodes: (body: BatchNodesRequest) =>
    apiRequest<BatchNodesResponse>('/nodes/batch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  transferPreflight: (payload: TransferPreflightRequest, vaultToken?: string) =>
    apiRequest<TransferPreflightResponse>('/nodes/transfer/preflight', {
      method: 'POST',
      headers: vaultToken ? { 'X-Vault-Token': vaultToken } : undefined,
      body: JSON.stringify(payload),
    }),
  transferExecute: (payload: TransferExecuteRequest, vaultToken?: string) =>
    apiRequest<TransferExecuteResponse>('/nodes/transfer/execute', {
      method: 'POST',
      headers: vaultToken ? { 'X-Vault-Token': vaultToken } : undefined,
      body: JSON.stringify(payload),
    }),
  restoreTrashedNode: (id: string) =>
    apiRequest<DriveNode>(`/trash/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  emptyTrash: (spaceId?: string) =>
    apiRequest<void>(`/trash${buildQuery({ space_id: spaceId })}`, { method: 'DELETE' }),

  // Versions & Streams
  listNodeVersions: (id: string) =>
    apiRequest<{ items: NodeVersion[] }>(`/nodes/${encodeURIComponent(id)}/versions`),
  restoreNodeVersion: (id: string, versionId: string) =>
    apiRequest<DriveNode>(
      `/nodes/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
      { method: 'POST' }
    ),
  getNodeDownloadUrl: (id: string, inline = false, versionTag?: string | null) => {
    const q = new URLSearchParams();
    if (inline) q.set('inline', 'true');
    if (versionTag) q.set('v', versionTag);
    const qs = q.toString();
    return `${apiBase()}/nodes/${encodeURIComponent(id)}/download${qs ? `?${qs}` : ''}`;
  },
  getNodeVersionDownloadUrl: (id: string, versionId: string, inline = false) =>
    `${apiBase()}/nodes/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/download${inline ? '?inline=true' : ''}`,
  getNodeThumbnailUrl: (id: string, versionTag?: string | null) =>
    `${apiBase()}/nodes/${encodeURIComponent(id)}/thumbnail${versionTag ? `?v=${encodeURIComponent(versionTag)}` : ''}`,
  downloadNodesZip: async (nodeIds: string[], archiveName = 'nexdrive-archive.zip') => {
    const res = await apiFetchRaw('/nodes/download-zip', {
      method: 'POST',
      body: JSON.stringify({ node_ids: nodeIds, archive_name: archiveName }),
    });
    if (!res.ok) throw await parseErrorResponse(res);
    const blob = await res.blob();
    if (isNativeApp()) {
      const { saveBlobToNativeDownloads } = await import('@/lib/authenticatedMedia');
      await saveBlobToNativeDownloads(blob, archiveName, 'application/zip');
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = archiveName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },

  // Search
  searchNodes: (params: {
    q?: string;
    type?: SearchFileType;
    space_id?: string;
    owner_id?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) => apiRequest<NodeListResponse>(`/search${buildQuery(params)}`),

  // Uploads
  uploadPreflight: (body: UploadPreflightRequest) =>
    apiRequest<UploadPreflightResponse>('/uploads/preflight', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createUploadSession: (body: CreateUploadRequest) =>
    apiRequest<UploadSession>('/uploads', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getUploadSession: (id: string, publicToken?: string) =>
    apiRequest<UploadSession>(`/uploads/${encodeURIComponent(id)}`, {
      publicToken,
    }),
  abortUploadSession: (id: string, publicToken?: string) =>
    apiRequest<void>(`/uploads/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      publicToken,
    }),
  uploadChunk: (
    id: string,
    chunkIndex: number,
    chunk: Blob,
    signal?: AbortSignal,
    publicToken?: string
  ) =>
    apiRequest<UploadSession>(
      `/uploads/${encodeURIComponent(id)}/chunks/${chunkIndex}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: chunk,
        signal,
        publicToken,
      }
    ),
  completeUploadSession: (id: string, publicToken?: string) =>
    apiRequest<DriveNode>(`/uploads/${encodeURIComponent(id)}/complete`, {
      method: 'POST',
      publicToken,
    }),

  // Sharing
  searchUsers: (q: string, limit = 10) =>
    apiRequest<{ items: UserSummary[] }>(`/users/search${buildQuery({ q, limit })}`),
  listNodeShares: (id: string) =>
    apiRequest<{ items: NodeShare[] }>(`/nodes/${encodeURIComponent(id)}/shares`),
  createNodeShare: (id: string, body: CreateNodeShareRequest) =>
    apiRequest<NodeShare>(`/nodes/${encodeURIComponent(id)}/shares`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateNodeShare: (shareId: string, body: UpdateNodeShareRequest) =>
    apiRequest<NodeShare>(`/shares/${encodeURIComponent(shareId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteNodeShare: (shareId: string) =>
    apiRequest<void>(`/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' }),
  listNodePublicLinks: (id: string) =>
    apiRequest<{ items: PublicLink[] }>(`/nodes/${encodeURIComponent(id)}/public-links`),
  createNodePublicLink: (id: string, body: CreatePublicLinkRequest) =>
    apiRequest<PublicLink>(`/nodes/${encodeURIComponent(id)}/public-links`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePublicLink: (linkId: string, body: UpdatePublicLinkRequest) =>
    apiRequest<PublicLink>(`/public-links/${encodeURIComponent(linkId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePublicLink: (linkId: string) =>
    apiRequest<void>(`/public-links/${encodeURIComponent(linkId)}`, { method: 'DELETE' }),

  // Public Share Endpoints
  getPublicLinkInfo: (
    token: string,
    params?: { node_id?: string; limit?: number; offset?: number },
    publicToken?: string
  ) =>
    apiRequest<PublicLinkInfo>(
      `/public/${encodeURIComponent(token)}${buildQuery(params ?? {})}`,
      { publicToken }
    ),
  verifyPublicLinkPassword: (token: string, password: string) =>
    apiRequest<PublicVerifyResponse>(`/public/${encodeURIComponent(token)}/verify`, {
      method: 'POST',
      body: JSON.stringify({ password }),
      skipAuthRefresh: true,
    }),
  getPublicDownloadUrl: (token: string, nodeId?: string, inline = false) =>
    `${apiBase()}/public/${encodeURIComponent(token)}/download${buildQuery({
      node_id: nodeId,
      inline: inline ? true : undefined,
    })}`,
  getPublicThumbnailUrl: (token: string, nodeId?: string, versionTag?: string | null) =>
    `${apiBase()}/public/${encodeURIComponent(token)}/thumbnail${buildQuery({
      node_id: nodeId,
      v: versionTag ?? undefined,
    })}`,
  createPublicUploadSession: (
    token: string,
    body: CreatePublicUploadRequest,
    publicToken?: string
  ) =>
    apiRequest<UploadSession>(`/public/${encodeURIComponent(token)}/uploads`, {
      method: 'POST',
      body: JSON.stringify(body),
      publicToken,
    }),

  // Jobs
  listJobs: (params?: { limit?: number; offset?: number }) =>
    apiRequest<{ items: BackgroundJob[]; pagination: PaginationMeta }>(
      `/jobs${buildQuery(params ?? {})}`
    ),
  createJob: (body: CreateJobRequest) =>
    apiRequest<BackgroundJob>('/jobs', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listJobProcessors: () => apiRequest<{ items: ProcessorDescriptor[] }>('/jobs/processors'),
  getJob: (id: string) => apiRequest<BackgroundJob>(`/jobs/${encodeURIComponent(id)}`),
  cancelJob: (id: string) =>
    apiRequest<void>(`/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearCompletedJobs: (includeFailed = false) =>
    apiRequest<{ deleted: number }>(
      `/jobs/completed${includeFailed ? '?include_failed=true' : ''}`,
      { method: 'DELETE' }
    ),

  // Signatures (Phase 2)
  listSignatures: () => apiRequest<{ items: UserSignature[] }>('/signatures'),
  createSignature: (body: CreateSignatureRequest) =>
    apiRequest<UserSignature>('/signatures', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteSignature: (id: string) =>
    apiRequest<void>(`/signatures/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Universal Converter (Phase 2)
  getConvertFormats: () => apiRequest<ConvertFormatsResponse>('/convert/formats'),
  convertFiles: (body: ConvertRequest) =>
    apiRequest<ConvertResponse>('/convert', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Heavy PDF Tools (Phase 2)
  pdfCompress: (body: PdfCompressRequest) =>
    apiRequest<BackgroundJob>('/pdf/compress', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfProtect: (body: PdfProtectRequest) =>
    apiRequest<BackgroundJob>('/pdf/protect', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfUnlock: (body: PdfUnlockRequest) =>
    apiRequest<BackgroundJob>('/pdf/unlock', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfWatermark: (body: PdfWatermarkRequest) =>
    apiRequest<BackgroundJob>('/pdf/watermark', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfPageNumbers: (body: PdfPageNumbersRequest) =>
    apiRequest<BackgroundJob>('/pdf/page-numbers', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfExtract: (body: PdfExtractRequest) =>
    apiRequest<BackgroundJob>('/pdf/extract', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfMerge: (body: PdfMergeRequest) =>
    apiRequest<BackgroundJob>('/pdf/merge', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  pdfOcr: (body: PdfOcrRequest) =>
    apiRequest<BackgroundJob>('/pdf/ocr', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Archives (Phase 2)
  compressArchive: (body: ArchiveCompressRequest) =>
    apiRequest<BackgroundJob>('/archives/compress', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  extractArchive: (body: ArchiveExtractRequest) =>
    apiRequest<BackgroundJob>('/archives/extract', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Phase 4: Capabilities, Office Suite & Fast Content Save
  getCapabilities: () =>
    apiRequest<CapabilitiesResponse>('/capabilities', { skipAuthRefresh: true }),
  getOfficeStatus: () => apiRequest<OfficeStatusResponse>('/office/status'),
  wakeOfficeSuite: () =>
    apiRequest<OfficeStatusResponse>('/office/wake', { method: 'POST' }),
  sleepOfficeSuite: (force = false) =>
    apiRequest<OfficeStatusResponse>(
      `/office/sleep${buildQuery({ force: force ? 'true' : undefined })}`,
      { method: 'POST' }
    ),
  listOfficeTemplates: () => apiRequest<OfficeTemplatesResponse>('/office/templates'),
  createTemplateFromNode: (nodeId: string, body: CreateOfficeTemplateFromNodeRequest) =>
    apiRequest<OfficeTemplate>(
      `/office/templates/from-node/${encodeURIComponent(nodeId)}`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  deleteOfficeTemplate: (id: string) =>
    apiRequest<void>(`/office/templates/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  createOfficeDocument: (body: CreateOfficeDocumentRequest) =>
    apiRequest<DriveNode>('/office/documents', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  convertOfficeEditable: (nodeId: string) =>
    apiRequest<DriveNode>(
      `/office/files/${encodeURIComponent(nodeId)}/convert-editable`,
      { method: 'POST' }
    ),
  getOfficeConfig: (
    nodeId: string,
    mode: 'view' | 'edit' = 'edit',
    opts?: { theme?: 'light' | 'dark'; type?: 'desktop' | 'mobile' }
  ) =>
    apiRequest<OfficeEditorConfigResponse>(
      `/office/files/${encodeURIComponent(nodeId)}/config${buildQuery({
        mode,
        theme: opts?.theme,
        type: opts?.type,
      })}`
    ),
  getPublicOfficeConfig: (
    token: string,
    nodeId?: string,
    publicToken?: string,
    opts?: { theme?: 'light' | 'dark'; type?: 'desktop' | 'mobile' }
  ) =>
    apiRequest<OfficeEditorConfigResponse>(
      `/office/public/${encodeURIComponent(token)}/config${buildQuery({
        node_id: nodeId,
        theme: opts?.theme,
        type: opts?.type,
      })}`,
      { publicToken, skipAuthRefresh: true }
    ),
  forceSaveOfficeDocument: (nodeId: string) =>
    apiRequest<OfficeForceSaveResponse>(
      `/office/files/${encodeURIComponent(nodeId)}/forcesave`,
      { method: 'POST' }
    ),
  saveNodeContent: (id: string, content: string, expectedVersionId?: string | null) =>
    apiRequest<DriveNode>(
      `/nodes/${encodeURIComponent(id)}/content${buildQuery({
        expected_version_id: expectedVersionId ?? undefined,
      })}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: content,
      }
    ),

  // Phase 8: Storage Analytics & Duplicates
  getStorageAnalytics: (spaceId?: string) =>
    apiRequest<StorageAnalyticsResponse>(
      `/storage/analytics${buildQuery({ space_id: spaceId })}`
    ),

  // Phase 8: Tags
  listTags: () => apiRequest<{ items: Tag[] }>('/tags'),
  createTag: (body: CreateTagRequest) =>
    apiRequest<Tag>('/tags', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteTag: (id: string) =>
    apiRequest<void>(`/tags/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  addNodeTag: (nodeId: string, tagId: string) =>
    apiRequest<void>(
      `/nodes/${encodeURIComponent(nodeId)}/tags/${encodeURIComponent(tagId)}`,
      { method: 'POST' }
    ),
  removeNodeTag: (nodeId: string, tagId: string) =>
    apiRequest<void>(
      `/nodes/${encodeURIComponent(nodeId)}/tags/${encodeURIComponent(tagId)}`,
      { method: 'DELETE' }
    ),

  // Phase 8: Archive Preview & Remote Fetch
  getArchiveContents: (id: string) =>
    apiRequest<ArchiveContentsResponse>(
      `/nodes/${encodeURIComponent(id)}/archive-contents`
    ),
  remoteFetchNode: (body: RemoteFetchRequest) =>
    apiRequest<BackgroundJob>('/nodes/remote-fetch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Phase 8: Comments & Activity Timeline
  listNodeComments: (id: string) =>
    apiRequest<{ items: NodeComment[] }>(`/nodes/${encodeURIComponent(id)}/comments`),
  createNodeComment: (id: string, body: CreateCommentRequest) =>
    apiRequest<NodeComment>(`/nodes/${encodeURIComponent(id)}/comments`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteNodeComment: (nodeId: string, commentId: string) =>
    apiRequest<void>(
      `/nodes/${encodeURIComponent(nodeId)}/comments/${encodeURIComponent(commentId)}`,
      { method: 'DELETE' }
    ),
  listNodeActivity: (id: string, limit?: number) =>
    apiRequest<{ items: NodeActivityItem[] }>(
      `/nodes/${encodeURIComponent(id)}/activity${buildQuery({ limit })}`
    ),

  // Phase 8: EXIF Inspection & Strip
  getNodeExif: (id: string) =>
    apiRequest<ExifMetadataResponse>(`/nodes/${encodeURIComponent(id)}/exif`),
  stripNodeExif: (id: string) =>
    apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}/exif/strip`, {
      method: 'POST',
    }),

  // Phase 8: Folder Automation Rules
  listFolderRules: (folderId: string) =>
    apiRequest<{ items: FolderRule[] }>(
      `/nodes/${encodeURIComponent(folderId)}/rules`
    ),
  createFolderRule: (folderId: string, body: CreateFolderRuleRequest) =>
    apiRequest<FolderRule>(`/nodes/${encodeURIComponent(folderId)}/rules`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteFolderRule: (folderId: string, ruleId: string) =>
    apiRequest<void>(
      `/nodes/${encodeURIComponent(folderId)}/rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' }
    ),

  // Phase 8: Notifications
  listNotifications: (params?: {
    unread_only?: boolean;
    limit?: number;
    offset?: number;
  }) =>
    apiRequest<{ items: NotificationItem[]; unread_count: number }>(
      `/notifications${buildQuery(params ?? {})}`
    ),
  markNotificationRead: (id: string) =>
    apiRequest<void>(`/notifications/${encodeURIComponent(id)}/read`, {
      method: 'POST',
    }),
  markAllNotificationsRead: () =>
    apiRequest<void>('/notifications/read-all', { method: 'POST' }),

  // Phase 8: Takeout ZIP
  downloadUserTakeout: async (filename = 'nexdrive-takeout.zip') => {
    const res = await apiFetchRaw('/auth/takeout');
    if (!res.ok) throw await parseErrorResponse(res);
    const blob = await res.blob();
    if (isNativeApp()) {
      const { saveBlobToNativeDownloads } = await import('@/lib/authenticatedMedia');
      await saveBlobToNativeDownloads(blob, filename, 'application/zip');
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },

  // Phase 8: WebDAV App Passwords
  listAppPasswords: () => apiRequest<{ items: AppPassword[] }>('/auth/app-passwords'),
  createAppPassword: (body: CreateAppPasswordRequest) =>
    apiRequest<CreateAppPasswordResponse>('/auth/app-passwords', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteAppPassword: (id: string) =>
    apiRequest<void>(`/auth/app-passwords/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Phase 8: WebAuthn Passkeys
  listPasskeys: () =>
    apiRequest<{ items: WebAuthnCredentialInfo[] }>('/auth/passkeys'),
  deletePasskey: (id: string) =>
    apiRequest<void>(`/auth/passkeys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  beginPasskeyRegistration: () =>
    apiRequest<Record<string, unknown>>('/auth/passkeys/register/begin', {
      method: 'POST',
    }),
  finishPasskeyRegistration: (body: Record<string, unknown>) =>
    apiRequest<WebAuthnCredentialInfo>('/auth/passkeys/register/finish', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  beginPasskeyLogin: (email?: string) =>
    apiRequest<Record<string, unknown>>('/auth/passkeys/login/begin', {
      method: 'POST',
      body: JSON.stringify(email ? { email } : {}),
      skipAuthRefresh: true,
    }),
  finishPasskeyLogin: (body: Record<string, unknown>) =>
    apiRequest<AuthResponse>('/auth/passkeys/login/finish', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    }),

  // Phase 8: Personal Vault
  getVaultStatus: (vaultToken?: string) =>
    apiRequest<VaultStatusResponse>('/vault/status', {
      headers: vaultToken ? { 'X-Vault-Token': vaultToken } : undefined,
    }),
  setupVault: (body: VaultSetupRequest) =>
    apiRequest<VaultStatusResponse>('/vault/setup', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  unlockVault: (body: VaultUnlockRequest) =>
    apiRequest<VaultUnlockResponse>('/vault/unlock', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  lockVault: (vaultToken?: string) =>
    apiRequest<void>('/vault/lock', {
      method: 'POST',
      headers: vaultToken ? { 'X-Vault-Token': vaultToken } : undefined,
    }),
  listVaultNodes: (
    vaultToken: string,
    params?: { limit?: number; offset?: number }
  ) =>
    apiRequest<NodeListResponse>(`/vault/nodes${buildQuery(params ?? {})}`, {
      headers: { 'X-Vault-Token': vaultToken },
    }),
  toggleNodeVault: (id: string, body: ToggleVaultRequest, vaultToken?: string) =>
    apiRequest<DriveNode>(`/nodes/${encodeURIComponent(id)}/vault`, {
      method: 'POST',
      headers: vaultToken ? { 'X-Vault-Token': vaultToken } : undefined,
      body: JSON.stringify(body),
    }),

  // Phase 8: Admin Operations, Metrics, Backup & Security Webhook
  listAdminJobs: (params?: {
    status?: string;
    type?: string;
    limit?: number;
    offset?: number;
  }) =>
    apiRequest<{ items: BackgroundJob[]; pagination: PaginationMeta }>(
      `/admin/jobs${buildQuery(params ?? {})}`
    ),
  retryAdminJob: (id: string) =>
    apiRequest<BackgroundJob>(`/admin/jobs/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    }),
  deleteAdminJob: (id: string) =>
    apiRequest<void>(`/admin/jobs/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  clearAdminCompletedJobs: () =>
    apiRequest<{ deleted: number }>('/admin/jobs/completed', {
      method: 'DELETE',
    }),
  getAdminSystemMetrics: () =>
    apiRequest<AdminSystemMetrics>('/admin/system-metrics'),
  downloadAdminBackup: async (filename?: string) => {
    const res = await apiFetchRaw('/admin/backup', { method: 'POST' });
    if (!res.ok) throw await parseErrorResponse(res);
    const blob = await res.blob();
    const stamp = new Date().toISOString().slice(0, 10);
    const outName = filename ?? `nexdrive-backup-${stamp}.sql`;
    if (isNativeApp()) {
      const { saveBlobToNativeDownloads } = await import('@/lib/authenticatedMedia');
      await saveBlobToNativeDownloads(blob, outName, 'application/octet-stream');
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = outName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },
  getAdminSecurityWebhook: () =>
    apiRequest<AdminWebhookSettings>('/admin/security/webhook'),
  updateAdminSecurityWebhook: (body: UpdateAdminWebhookRequest) =>
    apiRequest<AdminWebhookSettings>('/admin/security/webhook', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  testAdminSecurityWebhook: () =>
    apiRequest<{ ok: boolean; message?: string }>('/admin/security/webhook/test', {
      method: 'POST',
    }),

  // AI Background Removal Suite
  getBgRemoverStatus: () =>
    apiRequest<BgRemoverStatusResponse>('/images/remove-bg/status'),
  fetchRemoveBgMask: async (
    nodeId: string,
    body?: RemoveBgMaskRequest,
    signal?: AbortSignal
  ): Promise<RemoveBgMaskResult> => {
    const res = await apiFetchRaw(`/images/${encodeURIComponent(nodeId)}/remove-bg/mask`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
      signal,
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const blob = await res.blob();
    const width = Number.parseInt(res.headers.get('X-Mask-Width') || '0', 10) || 0;
    const height = Number.parseInt(res.headers.get('X-Mask-Height') || '0', 10) || 0;
    const modelUsed = res.headers.get('X-Model-Used') || 'auto';
    const inferenceMs = Number.parseFloat(res.headers.get('X-Inference-Ms') || '0') || 0;
    const cached = (res.headers.get('X-Mask-Cached') || '').toLowerCase() === 'true';
    return { blob, width, height, modelUsed, inferenceMs, cached };
  },
  startRemoveBgBatch: (body: RemoveBgBatchRequest) =>
    apiRequest<BackgroundJob>('/images/remove-bg/batch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getAdminBgRemoverModule: () =>
    apiRequest<AdminBgRemoverModuleResponse>('/admin/modules/bg-remover'),
  updateAdminBgRemoverModule: (body: UpdateAdminBgRemoverModuleRequest) =>
    apiRequest<AdminBgRemoverModuleResponse>('/admin/modules/bg-remover', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  sleepAdminBgRemover: () =>
    apiRequest<AdminBgRemoverModuleResponse>('/admin/modules/bg-remover/sleep', {
      method: 'POST',
    }),
};
