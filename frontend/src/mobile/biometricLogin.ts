/**
 * Per-server OS-secured storage helpers for native mobile biometric login
 * credentials and 7-day Google Authenticator (MFA) device trust tokens.
 *
 * Security invariants:
 * - Uses `getSecureStorageItem` / `setSecureStorageItem` from `@/lib/platform`
 *   (Android Keystore / iOS Keychain on native; in-memory only on web).
 * - NEVER writes tokens or biometric secrets to plaintext `localStorage`.
 * - NEVER cleared by normal logout (`clearAuth` / `clearTokens`).
 * - Strictly scoped per server origin (and per email for MFA trust tokens).
 */
import { getApiBaseUrl, getPlatform, getSecureStorageItem, setSecureStorageItem } from '@/lib/platform';

const BIOMETRIC_KEY_PREFIX = 'biometric_cred_v1_';
const MFA_TRUST_KEY_PREFIX = 'mfa_trust_v1_';
const MFA_TRUST_LAST_SLOT = '__last__';

export interface StoredBiometricCredential {
  id?: string;
  biometric_token: string;
  email: string;
  name?: string;
  device_name?: string;
  platform?: 'android' | 'ios' | string;
  server_url?: string;
  expires_at?: string;
  created_at?: string;
}

export interface StoredMfaTrustToken {
  token: string;
  expires_at: string;
  email?: string;
  server_url?: string;
}

/** Strips trailing slashes and trailing `/api/v1` from a server URL. */
export function normalizeServerOrigin(serverUrl?: string): string {
  const raw =
    serverUrl && serverUrl.trim().length > 0
      ? serverUrl.trim()
      : getApiBaseUrl();
  const stripped = raw.replace(/\/+$/, '').replace(/\/api\/v1$/i, '').replace(/\/+$/, '');
  if (stripped) return stripped.toLowerCase();
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin.replace(/\/+$/, '').toLowerCase();
  }
  return 'default';
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function makeScopedKey(prefix: string, parts: string[]): string {
  const normalized = parts.map((p) => p.trim().toLowerCase()).join('|');
  const slug = normalized.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  const hash = fnv1aHex(normalized);
  return `${prefix}${slug ? `${slug}_` : ''}${hash}`;
}

function biometricStorageKey(serverUrl?: string): string {
  return makeScopedKey(BIOMETRIC_KEY_PREFIX, [normalizeServerOrigin(serverUrl)]);
}

function mfaTrustStorageKey(serverUrl?: string, email?: string): string {
  const origin = normalizeServerOrigin(serverUrl);
  const accountPart = email && email.trim().length > 0 ? email.trim().toLowerCase() : MFA_TRUST_LAST_SLOT;
  return makeScopedKey(MFA_TRUST_KEY_PREFIX, [origin, accountPart]);
}

function mfaTrustLastStorageKey(serverUrl?: string): string {
  return makeScopedKey(MFA_TRUST_KEY_PREFIX, [normalizeServerOrigin(serverUrl), MFA_TRUST_LAST_SLOT]);
}

function isExpiredIso(iso?: string | null): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return true;
  return ts <= Date.now();
}

/**
 * Returns a human-friendly device name sent to `/auth/2fa/verify`,
 * `/auth/2fa/confirm`, and `/auth/biometric/enroll`.
 */
export function getDeviceDisplayName(): string {
  const platform = getPlatform();
  if (platform === 'android') return 'NexDrive Android';
  if (platform === 'ios') return 'NexDrive iOS';

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let browser = 'Navegador web';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  let os = '';
  if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return os ? `${browser} (${os})` : browser;
}

/**
 * Reads the enrolled biometric login credential for the given server (or active server).
 * Automatically removes and returns `null` if stored `expires_at` is in the past.
 */
export async function getStoredBiometricCredential(
  serverUrl?: string
): Promise<StoredBiometricCredential | null> {
  const key = biometricStorageKey(serverUrl);
  const raw = await getSecureStorageItem(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredBiometricCredential>;
    if (!parsed || typeof parsed.biometric_token !== 'string' || !parsed.biometric_token) {
      await setSecureStorageItem(key, null);
      return null;
    }
    if (parsed.expires_at && isExpiredIso(parsed.expires_at)) {
      await setSecureStorageItem(key, null);
      return null;
    }
    return {
      id: typeof parsed.id === 'string' ? parsed.id : undefined,
      biometric_token: parsed.biometric_token,
      email: typeof parsed.email === 'string' ? parsed.email : '',
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      device_name: typeof parsed.device_name === 'string' ? parsed.device_name : undefined,
      platform: typeof parsed.platform === 'string' ? parsed.platform : undefined,
      server_url: typeof parsed.server_url === 'string' ? parsed.server_url : normalizeServerOrigin(serverUrl),
      expires_at: typeof parsed.expires_at === 'string' ? parsed.expires_at : undefined,
      created_at: typeof parsed.created_at === 'string' ? parsed.created_at : undefined,
    };
  } catch {
    await setSecureStorageItem(key, null);
    return null;
  }
}

/** Persists a biometric login credential scoped to the credential's server origin. */
export async function saveStoredBiometricCredential(
  cred: StoredBiometricCredential
): Promise<void> {
  const origin = normalizeServerOrigin(cred.server_url);
  const key = biometricStorageKey(origin);
  const payload: StoredBiometricCredential = {
    ...cred,
    server_url: origin,
  };
  await setSecureStorageItem(key, JSON.stringify(payload));
}

/** Clears the stored biometric login credential for the given server (or active server). */
export async function clearStoredBiometricCredential(serverUrl?: string): Promise<void> {
  await setSecureStorageItem(biometricStorageKey(serverUrl), null);
}

/** Reads the full stored MFA trust record (token + expiry) for server/email. */
export async function getStoredMfaTrustRecord(
  serverUrl?: string,
  email?: string
): Promise<StoredMfaTrustToken | null> {
  const key = mfaTrustStorageKey(serverUrl, email);
  const raw = await getSecureStorageItem(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredMfaTrustToken>;
    if (!parsed || typeof parsed.token !== 'string' || !parsed.token) {
      await setSecureStorageItem(key, null);
      return null;
    }
    if (!parsed.expires_at || isExpiredIso(parsed.expires_at)) {
      await setSecureStorageItem(key, null);
      return null;
    }
    return {
      token: parsed.token,
      expires_at: parsed.expires_at,
      email: typeof parsed.email === 'string' ? parsed.email : undefined,
      server_url: typeof parsed.server_url === 'string' ? parsed.server_url : normalizeServerOrigin(serverUrl),
    };
  } catch {
    await setSecureStorageItem(key, null);
    return null;
  }
}

/**
 * Reads the stored 7-day MFA trust token for the given server (and optional email).
 * Automatically clears and returns `null` if stored `expires_at` is in the past.
 */
export async function getStoredMfaTrustToken(
  serverUrl?: string,
  email?: string
): Promise<string | null> {
  const record = await getStoredMfaTrustRecord(serverUrl, email);
  return record?.token ?? null;
}

/**
 * Persists a 7-day MFA trust token scoped to the server origin and email.
 * Refuses to persist tokens whose `expiresAt` is missing, invalid, or in the past.
 */
export async function saveStoredMfaTrustToken(
  token: string,
  expiresAt: string,
  serverUrl?: string,
  email?: string
): Promise<void> {
  const cleanToken = (token || '').trim();
  const origin = normalizeServerOrigin(serverUrl);
  const cleanEmail = email?.trim().toLowerCase() || undefined;
  const emailKey = mfaTrustStorageKey(origin, cleanEmail);
  const lastKey = mfaTrustLastStorageKey(origin);

  if (!cleanToken || !expiresAt || isExpiredIso(expiresAt)) {
    await setSecureStorageItem(emailKey, null);
    return;
  }

  const payload: StoredMfaTrustToken = {
    token: cleanToken,
    expires_at: expiresAt,
    email: cleanEmail,
    server_url: origin,
  };
  const serialized = JSON.stringify(payload);
  await setSecureStorageItem(emailKey, serialized);
  if (cleanEmail && emailKey !== lastKey) {
    await setSecureStorageItem(lastKey, serialized);
  }
}

/** Clears the stored 7-day MFA trust token for the given server (and optional email). */
export async function clearStoredMfaTrustToken(
  serverUrl?: string,
  email?: string
): Promise<void> {
  const origin = normalizeServerOrigin(serverUrl);
  const cleanEmail = email?.trim().toLowerCase() || undefined;
  const lastKey = mfaTrustLastStorageKey(origin);

  if (cleanEmail) {
    await setSecureStorageItem(mfaTrustStorageKey(origin, cleanEmail), null);
    const last = await getStoredMfaTrustRecord(origin);
    if (!last || !last.email || last.email.toLowerCase() === cleanEmail) {
      await setSecureStorageItem(lastKey, null);
    }
    return;
  }

  const last = await getStoredMfaTrustRecord(origin);
  if (last?.email) {
    await setSecureStorageItem(mfaTrustStorageKey(origin, last.email), null);
  }
  await setSecureStorageItem(lastKey, null);
}
