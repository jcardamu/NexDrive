/**
 * Capacitor 6 Runtime Adapter for NexDrive Mobile (Android / iOS)
 *
 * Uses `window.Capacitor.Plugins` runtime resolution instead of static `@capacitor/*`
 * imports so the shared `frontend/` Vite build compiles identically for web and mobile
 * without requiring Capacitor packages inside `frontend/node_modules`.
 */
import {
  getCapacitorRuntimePlatform,
  isCapacitorRuntime,
  makeServerIdFromUrl,
  normalizeServerUrl,
  parseDeepLink,
  registerPlatformAdapter,
  type DeepLinkEvent,
  type DeepLinkHandler,
  type ServerConfig,
} from '@/lib/platform';
import type { NetworkStatusSnapshot, SharedIntentFile } from './types';

const PREF_SERVERS_KEY = 'nexdrive.mobile.servers.v1';
const SECURE_ACCESS_TOKEN_KEY = 'nexdrive_access_token';
const SECURE_REFRESH_TOKEN_KEY = 'nexdrive_refresh_token';
const SECURE_PREFIX = 'nexdrive_sec_';

interface CapacitorPluginHandle {
  remove?: () => Promise<void> | void;
}

interface CapacitorPluginsMap {
  App?: {
    addListener: (
      eventName: 'appUrlOpen' | 'appStateChange',
      cb: (data: { url?: string; isActive?: boolean }) => void
    ) => CapacitorPluginHandle | Promise<CapacitorPluginHandle>;
    getLaunchUrl?: () => Promise<{ url?: string } | undefined>;
    getInfo?: () => Promise<{ name?: string; id?: string; version?: string; build?: string }>;
  };
  Browser?: {
    open: (opts: { url: string; presentationStyle?: 'fullscreen' | 'popover' }) => Promise<void>;
    close?: () => Promise<void>;
  };
  Preferences?: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
    remove: (opts: { key: string }) => Promise<void>;
  };
  SecureStoragePlugin?: {
    get: (opts: { key: string }) => Promise<{ value: string }>;
    set: (opts: { key: string; value: string }) => Promise<{ value: boolean }>;
    remove: (opts: { key: string }) => Promise<{ value: boolean }>;
    clear?: () => Promise<{ value: boolean }>;
  };
  NativeBiometric?: {
    isAvailable: () => Promise<{ isAvailable: boolean; biometryType?: number }>;
    verifyIdentity: (opts: {
      reason?: string;
      title?: string;
      subtitle?: string;
      description?: string;
      negativeButtonText?: string;
    }) => Promise<void>;
  };
  StatusBar?: {
    setStyle: (opts: { style: 'DARK' | 'LIGHT' | 'DEFAULT' }) => Promise<void>;
    setBackgroundColor?: (opts: { color: string }) => Promise<void>;
    setOverlaysWebView?: (opts: { overlay: boolean }) => Promise<void>;
  };
  Network?: {
    getStatus: () => Promise<{ connected: boolean; connectionType?: string }>;
    addListener: (
      eventName: 'networkStatusChange',
      cb: (status: { connected: boolean; connectionType?: string }) => void
    ) => CapacitorPluginHandle | Promise<CapacitorPluginHandle>;
  };
  LocalNotifications?: {
    checkPermissions: () => Promise<{ display: string }>;
    requestPermissions: () => Promise<{ display: string }>;
    schedule: (opts: {
      notifications: Array<{
        id: number;
        title: string;
        body: string;
        schedule?: { at: Date };
      }>;
    }) => Promise<void>;
  };
  Camera?: {
    getPhoto: (opts: {
      quality?: number;
      allowEditing?: boolean;
      resultType: 'dataUrl' | 'base64' | 'uri';
      source: 'CAMERA' | 'PHOTOS' | 'PROMPT';
      correctOrientation?: boolean;
      width?: number;
    }) => Promise<{ dataUrl?: string; base64String?: string; webPath?: string; format?: string }>;
  };
  Filesystem?: {
    writeFile: (opts: {
      path: string;
      data: string;
      directory: string;
      recursive?: boolean;
    }) => Promise<{ uri: string }>;
    readFile: (opts: {
      path: string;
      directory: string;
    }) => Promise<{ data: string | Blob }>;
    deleteFile: (opts: { path: string; directory: string }) => Promise<void>;
    mkdir?: (opts: { path: string; directory: string; recursive?: boolean }) => Promise<void>;
    stat?: (opts: { path: string; directory: string }) => Promise<{ size: number; mtime: number }>;
  };
  BarcodeScanner?: {
    isSupported?: () => Promise<{ supported: boolean }>;
    requestPermissions?: () => Promise<{ camera: string }>;
    scan?: (opts?: { formats?: string[] }) => Promise<{
      barcodes: Array<{ rawValue?: string; displayValue?: string }>;
    }>;
    toggleTorch?: () => Promise<void>;
    enableTorch?: () => Promise<void>;
    disableTorch?: () => Promise<void>;
  };
  NexDriveNative?: {
    downloadUrlToDownloads: (opts: NativeDownloadUrlOptions) => Promise<NativeSavedFileResult>;
    saveBase64ToDownloads: (opts: NativeSaveBase64Options) => Promise<NativeSavedFileResult>;
    openFileUri: (opts: NativeOpenFileUriOptions) => Promise<void>;
    shareFileUri?: (opts: NativeShareFileUriOptions) => Promise<void>;
  };
}

export interface NativeSavedFileResult {
  uri: string;
  displayPath: string;
  fileName?: string;
  size: number;
  mimeType?: string;
}

export interface NativeDownloadUrlOptions {
  url: string;
  filename: string;
  mimeType?: string;
  authHeader?: string;
}

export interface NativeSaveBase64Options {
  filename: string;
  mimeType?: string;
  base64Data: string;
}

export interface NativeOpenFileUriOptions {
  uri: string;
  mimeType?: string;
}

export interface NativeShareFileUriOptions {
  uri: string;
  mimeType?: string;
  title?: string;
  fileName?: string;
}

function getCapacitorPlugins(): CapacitorPluginsMap {
  if (typeof window === 'undefined') return {};
  try {
    const cap = (window as unknown as { Capacitor?: { Plugins?: CapacitorPluginsMap } }).Capacitor;
    return cap?.Plugins ?? {};
  } catch {
    return {};
  }
}

const NATIVE_PLUGIN_TIMEOUT_MS = 2500;

function withTimeout<T>(promise: Promise<T>, ms = NATIVE_PLUGIN_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Native plugin timeout after ${ms}ms`)), ms);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Strict in-memory fallback for native secrets if Keystore/Keychain plugin fails (NEVER plaintext localStorage).
let memoryAccessToken: string | null = null;
let memoryRefreshToken: string | null = null;
const memorySecureMap = new Map<string, string>();

let cachedServers: ServerConfig[] = [];
let serversLoaded = false;
let initialized = false;
let warnedMissingSecureStorage = false;

const deepLinkListeners = new Set<DeepLinkHandler>();
const pendingDeepLinks: DeepLinkEvent[] = [];
let nativeUrlListenerBound = false;

function getSecurePlugin() {
  const plugin = getCapacitorPlugins().SecureStoragePlugin;
  if (!plugin && !warnedMissingSecureStorage) {
    warnedMissingSecureStorage = true;
    console.warn(
      '[NexDrive Mobile] SecureStoragePlugin unavailable; holding tokens strictly in memory.'
    );
  }
  return plugin;
}

async function secureGet(key: string): Promise<string | null> {
  const plugin = getSecurePlugin();
  if (!plugin) {
    if (key === SECURE_ACCESS_TOKEN_KEY) return memoryAccessToken;
    if (key === SECURE_REFRESH_TOKEN_KEY) return memoryRefreshToken;
    return memorySecureMap.get(key) ?? null;
  }
  try {
    const res = await withTimeout(plugin.get({ key }));
    return res?.value ?? null;
  } catch {
    if (key === SECURE_ACCESS_TOKEN_KEY) return memoryAccessToken;
    if (key === SECURE_REFRESH_TOKEN_KEY) return memoryRefreshToken;
    return memorySecureMap.get(key) ?? null;
  }
}

async function secureSet(key: string, value: string | null): Promise<void> {
  const plugin = getSecurePlugin();
  if (key === SECURE_ACCESS_TOKEN_KEY) memoryAccessToken = value;
  if (key === SECURE_REFRESH_TOKEN_KEY) memoryRefreshToken = value;
  if (value === null) {
    memorySecureMap.delete(key);
  } else {
    memorySecureMap.set(key, value);
  }
  if (!plugin) return;
  try {
    if (value === null || value === '') {
      await plugin.remove({ key });
    } else {
      await plugin.set({ key, value });
    }
  } catch (err) {
    console.warn(`[NexDrive Mobile] Failed writing secure key "${key}":`, err);
  }
}

async function readNativeServers(): Promise<ServerConfig[]> {
  if (serversLoaded) return cachedServers;
  const prefs = getCapacitorPlugins().Preferences;
  try {
    let raw: string | null = null;
    if (prefs) {
      const res = await withTimeout(prefs.get({ key: PREF_SERVERS_KEY }));
      raw = res?.value ?? null;
    } else if (typeof window !== 'undefined' && window.localStorage) {
      raw = window.localStorage.getItem(PREF_SERVERS_KEY);
    }
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        cachedServers = parsed.filter(
          (item): item is ServerConfig =>
            Boolean(item) &&
            typeof item.id === 'string' &&
            typeof item.name === 'string' &&
            typeof item.url === 'string' &&
            typeof item.active === 'boolean'
        );
      }
    }
  } catch {
    cachedServers = [];
  }
  serversLoaded = true;
  return cachedServers;
}

async function writeNativeServers(servers: ServerConfig[]): Promise<void> {
  cachedServers = servers;
  serversLoaded = true;
  const serialized = JSON.stringify(servers);
  const prefs = getCapacitorPlugins().Preferences;
  try {
    if (prefs) {
      await prefs.set({ key: PREF_SERVERS_KEY, value: serialized });
    } else if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PREF_SERVERS_KEY, serialized);
    }
  } catch (err) {
    console.warn('[NexDrive Mobile] Failed persisting server list:', err);
  }
}

function getActiveOriginSync(): string {
  const active = cachedServers.find((s) => s.active) ?? cachedServers[0];
  return active ? normalizeServerUrl(active.url) : '';
}

function dispatchDeepLink(rawUrl: string): void {
  if (!rawUrl) return;
  const event: DeepLinkEvent = parseDeepLink(rawUrl);

  // Normalize OAuth callback query parameter compatibility (oauth_code / exchange_code)
  if (event.params.oauth_code && !event.params.exchange_code) {
    event.params.exchange_code = event.params.oauth_code;
  }

  if (deepLinkListeners.size === 0) {
    pendingDeepLinks.push(event);
    if (pendingDeepLinks.length > 5) {
      pendingDeepLinks.shift();
    }
  } else {
    for (const listener of deepLinkListeners) {
      try {
        listener(event);
      } catch (err) {
        console.error('[NexDrive Mobile] Deep link listener error:', err);
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<DeepLinkEvent>('nexdrive:deep-link', { detail: event }));
  }
}

function bindNativeDeepLinksOnce(): void {
  if (nativeUrlListenerBound) return;
  const appPlugin = getCapacitorPlugins().App;
  if (!appPlugin) return;
  nativeUrlListenerBound = true;

  if (typeof appPlugin.addListener === 'function') {
    try {
      void appPlugin.addListener('appUrlOpen', (data) => {
        if (data?.url) {
          dispatchDeepLink(data.url);
        }
      });
    } catch {
      // ignore unsupported listener errors
    }
  }

  if (typeof appPlugin.getLaunchUrl === 'function') {
    try {
      void Promise.resolve(appPlugin.getLaunchUrl())
        .then((launch) => {
          if (launch?.url) {
            dispatchDeepLink(launch.url);
          }
        })
        .catch(() => {});
    } catch {
      // ignore
    }
  }
}

/**
 * Registers the native Capacitor adapter with `frontend/src/lib/platform.ts`.
 * Safe to call multiple times (idempotent).
 */
export async function initNativePlatform(): Promise<boolean> {
  if (!isCapacitorRuntime()) return false;
  if (initialized) return true;

  await readNativeServers();

  registerPlatformAdapter({
    isNativeApp: () => true,
    getPlatform: () => getCapacitorRuntimePlatform(),
    getApiBaseUrl: () => {
      const origin = getActiveOriginSync();
      return origin ? `${origin}/api/v1` : '/api/v1';
    },
    getConfiguredServers: async () => {
      return [...(await readNativeServers())];
    },
    setActiveServer: async (server) => {
      const list = [...(await readNativeServers())];
      const url = normalizeServerUrl(typeof server === 'string' ? server : server.url);
      if (!url) return null;

      let target: ServerConfig | null = null;
      const updated = list.map((item) => {
        const matches =
          typeof server === 'string'
            ? item.id === server || normalizeServerUrl(item.url) === url
            : item.id === server.id || normalizeServerUrl(item.url) === url;
        if (matches) {
          target = {
            ...item,
            ...(typeof server === 'string' ? {} : server),
            url,
            active: true,
            lastConnectedAt: new Date().toISOString(),
          };
          return target;
        }
        return { ...item, active: false };
      });

      if (!target) {
        target =
          typeof server === 'string'
            ? {
                id: makeServerIdFromUrl(url),
                name: url.replace(/^https?:\/\//, ''),
                url,
                active: true,
                lastConnectedAt: new Date().toISOString(),
              }
            : {
                ...server,
                id: server.id || makeServerIdFromUrl(url),
                url,
                active: true,
                lastConnectedAt: new Date().toISOString(),
              };
        updated.push(target);
      }

      await writeNativeServers(updated);
      return target;
    },
    addOrUpdateServer: async (server) => {
      const list = [...(await readNativeServers())];
      const url = normalizeServerUrl(server.url);
      const shouldActivate = server.active ?? list.length === 0;
      const id = server.id || makeServerIdFromUrl(url);
      const idx = list.findIndex((s) => s.id === id || normalizeServerUrl(s.url) === url);

      const entry: ServerConfig = {
        id,
        name: server.name.trim() || url.replace(/^https?:\/\//, ''),
        url,
        active: shouldActivate,
        lastConnectedAt: server.lastConnectedAt ?? new Date().toISOString(),
      };

      const nextList = list.map((item) => (shouldActivate ? { ...item, active: false } : item));
      if (idx >= 0) {
        nextList[idx] = entry;
      } else {
        nextList.push(entry);
      }
      await writeNativeServers(nextList);
      return [...nextList];
    },
    removeServer: async (serverId) => {
      const list = await readNativeServers();
      const nextList = list.filter((s) => s.id !== serverId);
      if (nextList.length > 0 && !nextList.some((s) => s.active)) {
        nextList[0] = { ...nextList[0], active: true };
      }
      await writeNativeServers(nextList);
      return [...nextList];
    },
    getAccessToken: () => secureGet(SECURE_ACCESS_TOKEN_KEY),
    setAccessToken: (token) => secureSet(SECURE_ACCESS_TOKEN_KEY, token),
    getRefreshToken: () => secureGet(SECURE_REFRESH_TOKEN_KEY),
    setRefreshToken: (token) => secureSet(SECURE_REFRESH_TOKEN_KEY, token),
    clearTokens: async () => {
      await Promise.all([
        secureSet(SECURE_ACCESS_TOKEN_KEY, null),
        secureSet(SECURE_REFRESH_TOKEN_KEY, null),
      ]);
    },
    getSecureItem: (key) => secureGet(`${SECURE_PREFIX}${key}`),
    setSecureItem: (key, value) => secureSet(`${SECURE_PREFIX}${key}`, value),
    openSystemBrowser: async (url) => {
      const browser = getCapacitorPlugins().Browser;
      if (browser) {
        await browser.open({ url, presentationStyle: 'fullscreen' });
      } else if (typeof window !== 'undefined') {
        window.open(url, '_system');
      }
    },
    registerDeepLinkHandler: (handler) => {
      deepLinkListeners.add(handler);
      bindNativeDeepLinksOnce();
      if (pendingDeepLinks.length > 0) {
        const queued = pendingDeepLinks.splice(0, pendingDeepLinks.length);
        for (const event of queued) {
          try {
            handler(event);
          } catch (err) {
            console.error('[NexDrive Mobile] Buffered deep link listener error:', err);
          }
        }
      }
      return () => {
        deepLinkListeners.delete(handler);
      };
    },
  });

  bindNativeDeepLinksOnce();
  initialized = true;
  return true;
}

export async function closeSystemBrowser(): Promise<void> {
  const browser = getCapacitorPlugins().Browser;
  if (browser?.close) {
    try {
      await browser.close();
    } catch {
      // ignore if already dismissed
    }
  }
}

export async function syncStatusBarTheme(isDark: boolean): Promise<void> {
  const statusBar = getCapacitorPlugins().StatusBar;
  if (!statusBar) return;
  try {
    // Capacitor Style.Dark = light text on dark background; Style.Light = dark text on light background
    await statusBar.setStyle({ style: isDark ? 'DARK' : 'LIGHT' });
    if (typeof statusBar.setBackgroundColor === 'function') {
      await statusBar.setBackgroundColor({ color: isDark ? '#0f131a' : '#f8fafc' });
    }
  } catch {
    // ignore on platforms that don't support background color
  }
}

export async function checkBiometricAvailability(): Promise<boolean> {
  const bio = getCapacitorPlugins().NativeBiometric;
  if (!bio) return false;
  try {
    const res = await bio.isAvailable();
    return Boolean(res?.isAvailable);
  } catch {
    return false;
  }
}

export async function verifyBiometric(reason = 'Confirma tu identidad en NexDrive'): Promise<boolean> {
  const bio = getCapacitorPlugins().NativeBiometric;
  if (!bio) return false;
  try {
    await bio.verifyIdentity({
      reason,
      title: 'NexDrive',
      subtitle: 'Verificación biométrica',
      description: reason,
      negativeButtonText: 'Usar PIN',
    });
    return true;
  } catch {
    return false;
  }
}

export async function getNetworkStatus(): Promise<NetworkStatusSnapshot> {
  const net = getCapacitorPlugins().Network;
  if (net) {
    try {
      const status = await net.getStatus();
      const rawType = (status.connectionType ?? 'unknown').toLowerCase();
      const connectionType =
        rawType === 'wifi' || rawType === 'cellular' || rawType === 'none'
          ? rawType
          : status.connected
            ? 'unknown'
            : 'none';
      return { connected: Boolean(status.connected), connectionType };
    } catch {
      // fall back to navigator
    }
  }
  const online = typeof navigator !== 'undefined' ? navigator.onLine : true;
  return { connected: online, connectionType: online ? 'unknown' : 'none' };
}

export function subscribeNetworkStatus(
  handler: (status: NetworkStatusSnapshot) => void
): () => void {
  let disposed = false;
  let nativeHandle: CapacitorPluginHandle | null = null;

  const net = getCapacitorPlugins().Network;
  if (net && typeof net.addListener === 'function') {
    try {
      void Promise.resolve(
        net.addListener('networkStatusChange', (s) => {
          if (disposed) return;
          const rawType = (s.connectionType ?? 'unknown').toLowerCase();
          handler({
            connected: Boolean(s.connected),
            connectionType:
              rawType === 'wifi' || rawType === 'cellular' || rawType === 'none'
                ? rawType
                : s.connected
                  ? 'unknown'
                  : 'none',
          });
        })
      )
        .then((h) => {
          nativeHandle = h;
        })
        .catch(() => {});
    } catch {
      // ignore unsupported listener errors
    }
  }

  const onOnline = () => handler({ connected: true, connectionType: 'unknown' });
  const onOffline = () => handler({ connected: false, connectionType: 'none' });
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
  }

  return () => {
    disposed = true;
    try {
      void nativeHandle?.remove?.();
    } catch {
      // ignore
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    }
  };
}

export function subscribeAppStateChange(handler: (isActive: boolean) => void): () => void {
  let disposed = false;
  let nativeHandle: CapacitorPluginHandle | null = null;

  const appPlugin = getCapacitorPlugins().App;
  if (appPlugin && typeof appPlugin.addListener === 'function') {
    try {
      void Promise.resolve(
        appPlugin.addListener('appStateChange', (state) => {
          if (disposed) return;
          handler(Boolean(state?.isActive));
        })
      )
        .then((h) => {
          nativeHandle = h;
        })
        .catch(() => {});
    } catch {
      // ignore unsupported listener errors
    }
  }

  const onVisibility = () => {
    if (typeof document !== 'undefined') {
      handler(document.visibilityState === 'visible');
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  return () => {
    disposed = true;
    try {
      void nativeHandle?.remove?.();
    } catch {
      // ignore
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
  };
}

export async function showLocalNotification(title: string, body: string): Promise<void> {
  const notif = getCapacitorPlugins().LocalNotifications;
  if (!notif) return;
  try {
    const perms = await notif.checkPermissions();
    if (perms.display !== 'granted') {
      const req = await notif.requestPermissions();
      if (req.display !== 'granted') return;
    }
    await notif.schedule({
      notifications: [
        {
          id: Math.floor(Math.random() * 1_000_000) + 1,
          title,
          body,
        },
      ],
    });
  } catch {
    // non-fatal notification error
  }
}

export async function captureNativePhoto(
  source: 'CAMERA' | 'PHOTOS' = 'CAMERA'
): Promise<{ dataUrl: string; format: string } | null> {
  const cam = getCapacitorPlugins().Camera;
  if (!cam) return null;
  const photo = await cam.getPhoto({
    quality: 88,
    allowEditing: false,
    resultType: 'dataUrl',
    source,
    correctOrientation: true,
    width: 2200,
  });
  if (!photo?.dataUrl) return null;
  return { dataUrl: photo.dataUrl, format: photo.format || 'jpeg' };
}

export async function scanBarcodeNative(): Promise<string | null> {
  const scanner = getCapacitorPlugins().BarcodeScanner;
  if (!scanner?.scan) return null;
  if (scanner.isSupported) {
    const support = await scanner.isSupported();
    if (!support?.supported) return null;
  }
  if (scanner.requestPermissions) {
    const perm = await scanner.requestPermissions();
    if (perm?.camera !== 'granted' && perm?.camera !== 'limited') {
      throw new Error('Permiso de cámara denegado');
    }
  }
  const result = await scanner.scan({ formats: ['QR_CODE'] });
  const first = result?.barcodes?.[0];
  return first?.rawValue || first?.displayValue || null;
}

export async function toggleNativeTorch(enable: boolean): Promise<boolean> {
  const scanner = getCapacitorPlugins().BarcodeScanner;
  if (!scanner) return false;
  try {
    if (enable && scanner.enableTorch) {
      await scanner.enableTorch();
      return true;
    }
    if (!enable && scanner.disableTorch) {
      await scanner.disableTorch();
      return true;
    }
    if (scanner.toggleTorch) {
      await scanner.toggleTorch();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function hasNativeBarcodeScanner(): boolean {
  return Boolean(getCapacitorPlugins().BarcodeScanner?.scan);
}

function sanitizeDownloadFilename(raw: string): string {
  const base = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  let cleaned = base.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_');
  while (cleaned.includes('..')) {
    cleaned = cleaned.replace('..', '.');
  }
  cleaned = cleaned.trim().replace(/^\.+|\.+$/g, '').trim();
  if (!cleaned) return 'archivo';
  const maxLen = 150;
  if (cleaned.length > maxLen) {
    const dot = cleaned.lastIndexOf('.');
    if (dot > 0 && cleaned.length - dot <= 16) {
      const ext = cleaned.slice(dot);
      return `${cleaned.slice(0, maxLen - ext.length)}${ext}`;
    }
    return cleaned.slice(0, maxLen);
  }
  return cleaned;
}

function stripBase64DataUrlPrefix(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  if (commaIdx > 0) {
    const prefix = trimmed.slice(0, commaIdx);
    if (prefix.startsWith('data:') && prefix.includes(';base64')) {
      return trimmed.slice(commaIdx + 1);
    }
  }
  return trimmed;
}

function estimateBase64ByteLength(base64Payload: string): number {
  const compact = base64Payload.replace(/\s+/g, '');
  if (!compact) return 0;
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

export function hasNexDriveNativeDownloader(): boolean {
  const plugin = getCapacitorPlugins().NexDriveNative;
  return Boolean(
    plugin &&
      typeof plugin.downloadUrlToDownloads === 'function' &&
      typeof plugin.saveBase64ToDownloads === 'function'
  );
}

export async function nativeDownloadUrlToDownloads(
  opts: NativeDownloadUrlOptions
): Promise<NativeSavedFileResult> {
  const plugin = getCapacitorPlugins().NexDriveNative;
  if (!plugin || typeof plugin.downloadUrlToDownloads !== 'function') {
    throw new Error('NexDriveNative downloader plugin is not available');
  }
  return plugin.downloadUrlToDownloads(opts);
}

export async function nativeSaveBase64ToDownloads(
  opts: NativeSaveBase64Options
): Promise<NativeSavedFileResult> {
  const plugin = getCapacitorPlugins().NexDriveNative;
  if (plugin && typeof plugin.saveBase64ToDownloads === 'function') {
    return plugin.saveBase64ToDownloads(opts);
  }

  // iOS fallback via @capacitor/filesystem into Directory.Documents/NexDrive
  const fs = getCapacitorPlugins().Filesystem;
  if (fs && typeof fs.writeFile === 'function') {
    const safeName = sanitizeDownloadFilename(opts.filename);
    const payload = stripBase64DataUrlPrefix(opts.base64Data);
    const relativePath = `NexDrive/${safeName}`;
    const res = await fs.writeFile({
      path: relativePath,
      data: payload,
      directory: 'DOCUMENTS',
      recursive: true,
    });
    return {
      uri: res.uri,
      displayPath: `Documentos/NexDrive/${safeName}`,
      size: estimateBase64ByteLength(payload),
    };
  }

  throw new Error('NexDriveNative downloader plugin is not available');
}

export async function nativeOpenFileUri(opts: NativeOpenFileUriOptions): Promise<void> {
  const plugin = getCapacitorPlugins().NexDriveNative;
  if (!plugin || typeof plugin.openFileUri !== 'function') {
    throw new Error('NexDriveNative openFileUri plugin is not available');
  }
  await plugin.openFileUri(opts);
}

export async function nativeShareFileUri(opts: NativeShareFileUriOptions): Promise<void> {
  if (!isCapacitorRuntime()) return;
  const plugin = getCapacitorPlugins().NexDriveNative;
  if (!plugin || typeof plugin.shareFileUri !== 'function') {
    return;
  }
  await plugin.shareFileUri(opts);
}

export function getNativeFilesystem() {
  return getCapacitorPlugins().Filesystem ?? null;
}

export function getNativePreferences() {
  return getCapacitorPlugins().Preferences ?? null;
}

export async function getNativeAppInfo(): Promise<{ name: string; version: string }> {
  const appPlugin = getCapacitorPlugins().App;
  if (appPlugin?.getInfo) {
    try {
      const info = await appPlugin.getInfo();
      return {
        name: info.name || 'NexDrive Mobile',
        version: info.version || '1.0.0',
      };
    } catch {
      // ignore
    }
  }
  return { name: 'NexDrive Mobile', version: '1.0.0' };
}

export function subscribeShareIntent(
  handler: (files: SharedIntentFile[]) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (ev: Event) => {
    const custom = ev as CustomEvent<{ files?: SharedIntentFile[] }>;
    if (Array.isArray(custom.detail?.files) && custom.detail.files.length > 0) {
      handler(custom.detail.files);
    }
  };
  window.addEventListener('nexdrive:share-intent', listener);
  return () => {
    window.removeEventListener('nexdrive:share-intent', listener);
  };
}
