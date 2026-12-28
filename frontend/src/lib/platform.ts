/**
 * NexDrive Platform Abstraction Layer (Phase 6 Contract + Multi-Server Helpers)
 *
 * All Phase 0 exported signatures are preserved verbatim so `web-auth-frontend`
 * and `mobile-app-engineer` remain 100% interoperable. Zero static `@capacitor/*`
 * imports are allowed in this file so web `vite build` works without native packages.
 */

export type ClientPlatform = 'web' | 'android' | 'ios';

export interface ServerCapabilitiesSummary {
  office_enabled?: boolean;
  office_ready?: boolean;
  office_starting?: boolean;
  office_sleeping?: boolean;
  office_autosleep?: boolean;
  markdown_editor_enabled?: boolean;
  pdf_studio_enabled?: boolean;
  image_studio_enabled?: boolean;
  converter_enabled?: boolean;
  antivirus_enabled?: boolean;
  office_extensions?: string[];
  oauth_providers?: string[];
  require_2fa_all_users?: boolean;
  qr_login_enabled?: boolean;
  smtp_configured?: boolean;
  mobile_api_enabled?: boolean;
  mfa_trust_days?: number;
}

export interface CapabilitiesProbeResult {
  ok: boolean;
  normalizedUrl: string;
  insecureHttp: boolean;
  isPrivateHost: boolean;
  capabilities?: ServerCapabilitiesSummary;
  error?: string;
}

export interface ServerConfig {
  /** Stable identifier (e.g. UUID or normalized origin slug). */
  id: string;
  /** Human-friendly label shown in the server switcher. */
  name: string;
  /** Origin URL without trailing slash (e.g. "https://drive.example.com"). */
  url: string;
  /** Whether this server is the active target for API requests. */
  active: boolean;
  /** Optional ISO timestamp of the last successful connection. */
  lastConnectedAt?: string;
}

export interface DeepLinkEvent {
  /** Full incoming URL (e.g. "nexdrive://auth/oauth-callback?exchange_code=..."). */
  url: string;
  /** Parsed path relative to scheme/host (e.g. "/auth/oauth-callback"). */
  path: string;
  /** Query string parameters extracted from the URL. */
  params: Record<string, string>;
}

export type DeepLinkHandler = (event: DeepLinkEvent) => void;

export interface PlatformAdapter {
  isNativeApp: () => boolean;
  getPlatform: () => ClientPlatform;
  getApiBaseUrl: () => string;
  getConfiguredServers: () => Promise<ServerConfig[]>;
  setActiveServer: (server: ServerConfig | string) => Promise<ServerConfig | null>;
  addOrUpdateServer?: (server: Omit<ServerConfig, 'active'> & { active?: boolean }) => Promise<ServerConfig[]>;
  removeServer?: (serverId: string) => Promise<ServerConfig[]>;
  getAccessToken: () => Promise<string | null>;
  setAccessToken: (token: string | null) => Promise<void>;
  getRefreshToken: () => Promise<string | null>;
  setRefreshToken: (token: string | null) => Promise<void>;
  clearTokens: () => Promise<void>;
  getSecureItem?: (key: string) => Promise<string | null>;
  setSecureItem?: (key: string, value: string | null) => Promise<void>;
  openSystemBrowser: (url: string) => Promise<void>;
  registerDeepLinkHandler: (handler: DeepLinkHandler) => () => void;
}

const API_VERSION_PREFIX = '/api/v1';
const SERVERS_STORAGE_KEY = 'nexdrive_servers_v1';

// In-memory web defaults (never persist raw tokens in localStorage on web).
let webMemoryAccessToken: string | null = null;
let webMemoryRefreshToken: string | null = null;
const webMemorySecureStore = new Map<string, string>();
let activeServerOriginCache: string | null = null;

type ServerChangeListener = (server: ServerConfig | null) => void;
const serverChangeListeners = new Set<ServerChangeListener>();

export function normalizeServerUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function normalizeServerOrigin(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

export function isInsecureHttpUrl(rawUrl: string): boolean {
  const normalized = normalizeServerUrl(rawUrl);
  return /^http:\/\//i.test(normalized);
}

export function isPrivateLanHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

export function makeServerIdFromUrl(url: string): string {
  const cleaned = normalizeServerUrl(url)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || `srv-${Date.now()}`;
}

/**
 * Validates and probes a self-hosted NexDrive server via `GET {url}/api/v1/capabilities`.
 */
export async function probeServerCapabilities(
  rawUrl: string,
  timeoutMs = 8000
): Promise<CapabilitiesProbeResult> {
  const normalizedUrl = normalizeServerUrl(rawUrl);
  if (!normalizedUrl) {
    return {
      ok: false,
      normalizedUrl: '',
      insecureHttp: false,
      isPrivateHost: false,
      error: 'Introduce una URL de servidor válida.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Protocolo no soportado');
    }
  } catch {
    return {
      ok: false,
      normalizedUrl,
      insecureHttp: false,
      isPrivateHost: false,
      error: 'La URL no tiene un formato válido (ej. https://drive.tudominio.es).',
    };
  }

  const origin = parsed.origin.replace(/\/+$/, '');
  const insecureHttp = parsed.protocol === 'http:';
  const isPrivateHost = isPrivateLanHost(parsed.hostname);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${origin}${API_VERSION_PREFIX}/capabilities`, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
      credentials: 'omit',
    });

    if (!res.ok) {
      return {
        ok: false,
        normalizedUrl: origin,
        insecureHttp,
        isPrivateHost,
        error: `El servidor respondió HTTP ${res.status}. Verifica que sea una instancia NexDrive.`,
      };
    }

    const data = (await res.json()) as ServerCapabilitiesSummary;
    if (typeof data !== 'object' || data === null || !('markdown_editor_enabled' in data)) {
      return {
        ok: false,
        normalizedUrl: origin,
        insecureHttp,
        isPrivateHost,
        error: 'La respuesta de /api/v1/capabilities no coincide con un servidor NexDrive.',
      };
    }

    return {
      ok: true,
      normalizedUrl: origin,
      insecureHttp,
      isPrivateHost,
      capabilities: data,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      normalizedUrl: origin,
      insecureHttp,
      isPrivateHost,
      error: isAbort
        ? 'Tiempo de espera agotado al conectar con el servidor.'
        : 'No se pudo conectar con el servidor. Revisa la URL, red o certificado TLS.',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Runtime detection of Capacitor native bridge without static package imports. */
export function isCapacitorRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  try {
    return Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  } catch {
    return false;
  }
}

export function getCapacitorRuntimePlatform(): ClientPlatform {
  if (typeof window === 'undefined') return 'web';
  const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string; isNativePlatform?: () => boolean } }).Capacitor;
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) {
    return 'web';
  }
  const plat = typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'web';
  if (plat === 'android') return 'android';
  if (plat === 'ios') return 'ios';
  return 'web';
}

function defaultWebOrigin(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return '';
}

function readWebStoredServers(): ServerConfig[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(SERVERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ServerConfig =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        typeof item.name === 'string' &&
        typeof item.url === 'string' &&
        typeof item.active === 'boolean'
    );
  } catch {
    return [];
  }
}

function writeWebStoredServers(servers: ServerConfig[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(SERVERS_STORAGE_KEY, JSON.stringify(servers));
  } catch {
    // ignore storage quota errors
  }
}

function emitServerChange(server: ServerConfig | null): void {
  activeServerOriginCache = server ? normalizeServerOrigin(server.url) : null;
  for (const listener of serverChangeListeners) {
    try {
      listener(server);
    } catch {
      // keep notifier resilient
    }
  }
}

export function onServerChange(listener: ServerChangeListener): () => void {
  serverChangeListeners.add(listener);
  return () => {
    serverChangeListeners.delete(listener);
  };
}

function parseDeepLink(rawUrl: string): DeepLinkEvent {
  const params: Record<string, string> = {};
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.forEach((value, key) => {
      params[key] = value;
    });
    const hostPart = parsed.host ? `/${parsed.host}` : '';
    const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    const path = `${hostPart}${pathname}` || '/';
    return { url: rawUrl, path, params };
  } catch {
    return { url: rawUrl, path: rawUrl, params };
  }
}

const webAdapter: PlatformAdapter = {
  isNativeApp: () => isCapacitorRuntime(),
  getPlatform: () => getCapacitorRuntimePlatform(),
  getApiBaseUrl: () => API_VERSION_PREFIX,
  getConfiguredServers: async () => {
    const stored = readWebStoredServers();
    if (stored.length > 0) return stored;
    const origin = defaultWebOrigin();
    if (!origin) return [];
    return [
      {
        id: 'web-origin',
        name: 'NexDrive Web',
        url: origin,
        active: true,
      },
    ];
  },
  setActiveServer: async (server) => {
    const origin =
      typeof server === 'string'
        ? normalizeServerOrigin(server)
        : normalizeServerOrigin(server.url);
    if (!origin) return null;
    const resolved: ServerConfig =
      typeof server === 'string'
        ? {
            id: 'web-origin',
            name: 'NexDrive Web',
            url: origin,
            active: true,
          }
        : { ...server, url: origin, active: true };
    emitServerChange(resolved);
    return resolved;
  },
  addOrUpdateServer: async (server) => {
    const url = normalizeServerUrl(server.url);
    const existing = readWebStoredServers();
    const shouldActivate = server.active ?? existing.length === 0;
    const idx = existing.findIndex((s) => s.id === server.id || s.url === url);
    const nextItem: ServerConfig = {
      id: server.id || makeServerIdFromUrl(url),
      name: server.name.trim() || url,
      url,
      active: shouldActivate,
      lastConnectedAt: server.lastConnectedAt ?? new Date().toISOString(),
    };
    const nextList = existing.map((s) => (shouldActivate ? { ...s, active: false } : s));
    if (idx >= 0) {
      nextList[idx] = nextItem;
    } else {
      nextList.push(nextItem);
    }
    writeWebStoredServers(nextList);
    if (shouldActivate) {
      emitServerChange(nextItem);
    }
    return nextList;
  },
  removeServer: async (serverId) => {
    const existing = readWebStoredServers();
    const nextList = existing.filter((s) => s.id !== serverId);
    if (nextList.length > 0 && !nextList.some((s) => s.active)) {
      nextList[0] = { ...nextList[0], active: true };
      emitServerChange(nextList[0]);
    } else if (nextList.length === 0) {
      emitServerChange(null);
    }
    writeWebStoredServers(nextList);
    return nextList;
  },
  getAccessToken: async () => webMemoryAccessToken,
  setAccessToken: async (token) => {
    webMemoryAccessToken = token ?? null;
  },
  getRefreshToken: async () => webMemoryRefreshToken,
  setRefreshToken: async (token) => {
    webMemoryRefreshToken = token ?? null;
  },
  clearTokens: async () => {
    webMemoryAccessToken = null;
    webMemoryRefreshToken = null;
  },
  getSecureItem: async (key) => webMemorySecureStore.get(key) ?? null,
  setSecureItem: async (key, value) => {
    if (value === null) {
      webMemorySecureStore.delete(key);
    } else {
      webMemorySecureStore.set(key, value);
    }
  },
  openSystemBrowser: async (url) => {
    if (typeof window !== 'undefined' && url) {
      window.location.assign(url);
    }
  },
  registerDeepLinkHandler: (_handler) => {
    // Web uses normal SPA routing (/login/oauth-callback). No native listener required.
    return () => {};
  },
};

let activeAdapter: PlatformAdapter = webAdapter;
const registeredDeepLinkHandlers = new Set<DeepLinkHandler>();
const activeDeepLinkUnsubs = new Map<DeepLinkHandler, () => void>();

function bindDeepLinkHandlerToActiveAdapter(handler: DeepLinkHandler): void {
  const prevUnsub = activeDeepLinkUnsubs.get(handler);
  if (prevUnsub) {
    try {
      prevUnsub();
    } catch {
      // ignore cleanup errors on adapter swap
    }
    activeDeepLinkUnsubs.delete(handler);
  }
  const nextUnsub = activeAdapter.registerDeepLinkHandler(handler);
  activeDeepLinkUnsubs.set(handler, nextUnsub);
}

/**
 * Registers a native platform implementation (e.g. Capacitor adapter on Android/iOS).
 * Called once at mobile app startup before rendering React routes.
 * Automatically re-binds any deep-link handlers registered before adapter initialization completed.
 */
export function registerPlatformAdapter(adapter: Partial<PlatformAdapter>): void {
  activeAdapter = {
    ...webAdapter,
    ...adapter,
  };
  for (const handler of registeredDeepLinkHandlers) {
    bindDeepLinkHandlerToActiveAdapter(handler);
  }
}

/** Resets the platform adapter back to the default web implementation (useful for tests). */
export function resetPlatformAdapter(): void {
  for (const unsub of activeDeepLinkUnsubs.values()) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  activeDeepLinkUnsubs.clear();
  registeredDeepLinkHandlers.clear();
  activeAdapter = webAdapter;
  webMemoryAccessToken = null;
  webMemoryRefreshToken = null;
  activeServerOriginCache = null;
  webMemorySecureStore.clear();
}

/** Returns true when running inside a native Capacitor shell (Android/iOS). */
export function isNativeApp(): boolean {
  return activeAdapter.isNativeApp();
}

/** Returns the current client platform identifier. */
export function getPlatform(): ClientPlatform {
  return activeAdapter.getPlatform();
}

/**
 * Returns the API v1 base URL.
 * - Web: "/api/v1" (same-origin reverse proxy)
 * - Mobile: "<active-server-origin>/api/v1"
 */
export function getApiBaseUrl(): string {
  const fromAdapter = activeAdapter.getApiBaseUrl();
  if (fromAdapter) return fromAdapter;
  if (activeServerOriginCache) return `${activeServerOriginCache}${API_VERSION_PREFIX}`;
  return API_VERSION_PREFIX;
}

/** Returns all configured NexDrive server endpoints (web always has current origin). */
export function getConfiguredServers(): Promise<ServerConfig[]> {
  return activeAdapter.getConfiguredServers();
}

/** Returns the currently active server config, or null if none is configured. */
export async function getActiveServer(): Promise<ServerConfig | null> {
  const list = await getConfiguredServers();
  return list.find((s) => s.active) ?? list[0] ?? null;
}

/** Persists and activates a server endpoint (no-op single-origin on web). */
export async function setActiveServer(server: ServerConfig | string): Promise<ServerConfig | null> {
  const result = await activeAdapter.setActiveServer(server);
  if (result) {
    activeServerOriginCache = normalizeServerOrigin(result.url);
    emitServerChange(result);
  }
  return result;
}

/** Adds or updates a saved server configuration. */
export async function addOrUpdateServer(
  server: Omit<ServerConfig, 'active'> & { active?: boolean }
): Promise<ServerConfig[]> {
  if (activeAdapter.addOrUpdateServer) {
    const list = await activeAdapter.addOrUpdateServer(server);
    const active = list.find((s) => s.active) ?? null;
    if (active) {
      activeServerOriginCache = normalizeServerOrigin(active.url);
      emitServerChange(active);
    }
    return list;
  }
  return webAdapter.addOrUpdateServer!(server);
}

/** Removes a saved server configuration by ID. */
export async function removeServer(serverId: string): Promise<ServerConfig[]> {
  if (activeAdapter.removeServer) {
    const list = await activeAdapter.removeServer(serverId);
    const active = list.find((s) => s.active) ?? null;
    emitServerChange(active);
    return list;
  }
  return webAdapter.removeServer!(serverId);
}

/** Reads the current access JWT (in-memory on web, secure storage on mobile). */
export function getAccessToken(): Promise<string | null> {
  return activeAdapter.getAccessToken();
}

/** Writes the current access JWT (in-memory on web, secure storage on mobile). */
export function setAccessToken(token: string | null): Promise<void> {
  return activeAdapter.setAccessToken(token);
}

/** Reads the current opaque refresh token (unused/null on cookie-based web, Keystore on mobile). */
export function getRefreshToken(): Promise<string | null> {
  return activeAdapter.getRefreshToken();
}

/** Writes the current opaque refresh token (secure storage on mobile). */
export function setRefreshToken(token: string | null): Promise<void> {
  return activeAdapter.setRefreshToken(token);
}

/** Clears stored access and refresh tokens for the active client context. */
export function clearTokens(): Promise<void> {
  return activeAdapter.clearTokens();
}

/** Reads a non-token secret item from OS secure storage on native (in-memory on web). */
export function getSecureStorageItem(key: string): Promise<string | null> {
  return (activeAdapter.getSecureItem ?? webAdapter.getSecureItem!)(key);
}

/** Writes or deletes a non-token secret item in OS secure storage on native (in-memory on web). */
export function setSecureStorageItem(key: string, value: string | null): Promise<void> {
  return (activeAdapter.setSecureItem ?? webAdapter.setSecureItem!)(key, value);
}

/** Opens an external URL in the system browser (or navigates directly on web). */
export function openSystemBrowser(url: string): Promise<void> {
  return activeAdapter.openSystemBrowser(url);
}

/**
 * Registers a listener for native deep links (e.g. `nexdrive://auth/oauth-callback`).
 * Returns an unsubscribe function.
 */
export function registerDeepLinkHandler(handler: DeepLinkHandler): () => void {
  registeredDeepLinkHandlers.add(handler);
  bindDeepLinkHandlerToActiveAdapter(handler);
  return () => {
    registeredDeepLinkHandlers.delete(handler);
    const unsub = activeDeepLinkUnsubs.get(handler);
    activeDeepLinkUnsubs.delete(handler);
    if (unsub) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
  };
}

export { parseDeepLink };
