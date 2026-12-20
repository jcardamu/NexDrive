/**
 * NexDrive Platform Abstraction Layer (Phase 6 Frozen Contract)
 *
 * Web defaults are implemented here so `web-auth-frontend` and `mobile-app-engineer`
 * can develop in parallel without interface drift. On native Capacitor builds (Android/iOS),
 * `mobile-app-engineer` swaps/registers the native bridge adapter backed by SecureStorage/Keystore,
 * Capacitor Browser, and Capacitor App deep-link listeners (`nexdrive://auth/oauth-callback`).
 */

export type ClientPlatform = 'web' | 'android' | 'ios';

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
  /** Full incoming URL (e.g. "nexdrive://auth/oauth-callback?code=..."). */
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
  getAccessToken: () => Promise<string | null>;
  setAccessToken: (token: string | null) => Promise<void>;
  getRefreshToken: () => Promise<string | null>;
  setRefreshToken: (token: string | null) => Promise<void>;
  clearTokens: () => Promise<void>;
  openSystemBrowser: (url: string) => Promise<void>;
  registerDeepLinkHandler: (handler: DeepLinkHandler) => () => void;
}

const API_VERSION_PREFIX = '/api/v1';

// In-memory web defaults (never persist raw tokens in localStorage on web).
let webMemoryAccessToken: string | null = null;
let webMemoryRefreshToken: string | null = null;

function normalizeServerOrigin(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

function defaultWebOrigin(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return '';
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
  isNativeApp: () => false,
  getPlatform: () => 'web',
  getApiBaseUrl: () => API_VERSION_PREFIX,
  getConfiguredServers: async () => {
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
    const origin = typeof server === 'string' ? normalizeServerOrigin(server) : normalizeServerOrigin(server.url);
    if (!origin) return null;
    if (typeof server === 'string') {
      return {
        id: 'web-origin',
        name: 'NexDrive Web',
        url: origin,
        active: true,
      };
    }
    return { ...server, url: origin, active: true };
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

/**
 * Registers a native platform implementation (e.g. Capacitor adapter on Android/iOS).
 * Called once at mobile app startup before rendering React routes.
 */
export function registerPlatformAdapter(adapter: Partial<PlatformAdapter>): void {
  activeAdapter = {
    ...webAdapter,
    ...adapter,
  };
}

/** Resets the platform adapter back to the default web implementation (useful for tests). */
export function resetPlatformAdapter(): void {
  activeAdapter = webAdapter;
  webMemoryAccessToken = null;
  webMemoryRefreshToken = null;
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
  return activeAdapter.getApiBaseUrl();
}

/** Returns all configured NexDrive server endpoints (web always has current origin). */
export function getConfiguredServers(): Promise<ServerConfig[]> {
  return activeAdapter.getConfiguredServers();
}

/** Persists and activates a server endpoint (no-op single-origin on web). */
export function setActiveServer(server: ServerConfig | string): Promise<ServerConfig | null> {
  return activeAdapter.setActiveServer(server);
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

/** Opens an external URL in the system browser (or navigates directly on web). */
export function openSystemBrowser(url: string): Promise<void> {
  return activeAdapter.openSystemBrowser(url);
}

/**
 * Registers a listener for native deep links (e.g. `nexdrive://auth/oauth-callback`).
 * Returns an unsubscribe function.
 */
export function registerDeepLinkHandler(handler: DeepLinkHandler): () => void {
  return activeAdapter.registerDeepLinkHandler(handler);
}

export { parseDeepLink };
