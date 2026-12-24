import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { apiFetchRaw, refreshAccessToken } from '@/api/client';
import { getAccessToken, getApiBaseUrl, isNativeApp, onServerChange } from '@/lib/platform';
import { useAuthStore } from '@/stores/authStore';

export const STREAM_TICKET_TTL_MS = 3.5 * 60 * 1000; // 3.5 minutes
export const STREAM_TICKET_NEGATIVE_TTL_MS = 60 * 1000; // 60 seconds negative cache for 404/405
export const STREAM_BLOB_FALLBACK_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB fallback on older backends

interface NormalizedApiTarget {
  kind: 'api' | 'public';
  /** Relative path starting with `/` (without `/api/v1` prefix) for `apiFetchRaw`. */
  apiPath: string;
  /** Original/resolved URL safe to fetch directly when `kind === 'public'`. */
  url: string;
}

function getBaseOrigin(): string {
  const base = getApiBaseUrl();
  if (/^https?:\/\//i.test(base)) {
    try {
      return new URL(base).origin;
    } catch {
      // fall through
    }
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return '';
}

function stripApiPrefix(pathname: string): string {
  const base = getApiBaseUrl();
  let prefix = '/api/v1';
  if (/^https?:\/\//i.test(base)) {
    try {
      prefix = new URL(base).pathname.replace(/\/+$/, '') || '/api/v1';
    } catch {
      prefix = '/api/v1';
    }
  } else {
    prefix = base.replace(/\/+$/, '') || '/api/v1';
  }

  if (pathname === prefix) return '/';
  if (pathname.startsWith(`${prefix}/`)) {
    return pathname.slice(prefix.length);
  }
  if (pathname.startsWith('/api/v1/')) {
    return pathname.slice('/api/v1'.length);
  }
  return pathname.startsWith('/') ? pathname : `/${pathname}`;
}

/**
 * Resolves a full NexDrive URL or API-relative path into a path suitable for `apiFetchRaw`.
 * Rejects cross-origin third-party URLs so Bearer tokens are never leaked.
 */
export function resolveApiTarget(rawUrl: string): NormalizedApiTarget {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL de recurso vacía');
  }

  let apiPath: string;
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    const expectedOrigin = getBaseOrigin();
    if (!expectedOrigin || parsed.origin !== expectedOrigin) {
      throw new Error('Origen no autorizado para solicitud autenticada');
    }
    apiPath = `${stripApiPrefix(parsed.pathname)}${parsed.search}`;
  } else {
    const qIdx = trimmed.indexOf('?');
    const pathPart = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
    const searchPart = qIdx >= 0 ? trimmed.slice(qIdx) : '';
    apiPath = `${stripApiPrefix(pathPart)}${searchPart}`;
  }

  if (apiPath.startsWith('/public/')) {
    return {
      kind: 'public',
      apiPath,
      url: /^https?:\/\//i.test(trimmed) ? trimmed : `${getApiBaseUrl()}${apiPath}`,
    };
  }

  return { kind: 'api', apiPath, url: trimmed };
}

function getContentType(res: Response, blob: Blob): string {
  return res.headers.get('Content-Type') || blob.type || 'application/octet-stream';
}

/**
 * Fetches binary content through `apiFetchRaw` (Bearer token on native mobile,
 * `credentials: isNativeApp() ? 'omit' : 'include'`, and automatic 401 refresh+retry).
 * Public share paths (`/public/...`) are fetched without user credentials.
 */
export async function fetchAuthenticatedBlob(
  url: string,
  signal?: AbortSignal
): Promise<{ blob: Blob; contentType: string }> {
  const target = resolveApiTarget(url);
  const res =
    target.kind === 'public'
      ? await fetch(target.url, { method: 'GET', credentials: 'omit', cache: 'no-store', signal })
      : await apiFetchRaw(target.apiPath, { method: 'GET', cache: 'no-store', signal });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const blob = await res.blob();
  return { blob, contentType: getContentType(res, blob) };
}

/**
 * Fetches text content through `apiFetchRaw` (Bearer token on native mobile,
 * `credentials: isNativeApp() ? 'omit' : 'include'`, and automatic 401 refresh+retry).
 */
export async function fetchAuthenticatedText(
  url: string,
  signal?: AbortSignal
): Promise<string> {
  const target = resolveApiTarget(url);
  const res =
    target.kind === 'public'
      ? await fetch(target.url, { method: 'GET', credentials: 'omit', signal })
      : await apiFetchRaw(target.apiPath, { method: 'GET', signal });

  if (!res.ok) {
    throw new Error(`Error ${res.status} al cargar el archivo`);
  }
  return res.text();
}

/**
 * Resolves an image/thumbnail URL:
 * - On web: returns `url` directly with zero overhead (uses HttpOnly cookies).
 * - On native mobile: fetches authenticated bytes and exposes a managed `blob:` URL
 *   that is cleanly revoked on URL change or unmount.
 */
export function useAuthenticatedBlobUrl(url: string | null | undefined): {
  src: string | null;
  loading: boolean;
  error: string | null;
} {
  const native = isNativeApp();
  const [state, setState] = useState<{
    src: string | null;
    loading: boolean;
    error: string | null;
  }>(() => ({
    src: !native ? (url ?? null) : null,
    loading: Boolean(native && url),
    error: null,
  }));

  useEffect(() => {
    if (!native) {
      setState({ src: url ?? null, loading: false, error: null });
      return;
    }

    if (!url) {
      setState({ src: null, loading: false, error: null });
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    setState({ src: null, loading: true, error: null });

    fetchAuthenticatedBlob(url, controller.signal)
      .then(({ blob }) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ src: objectUrl, loading: false, error: null });
      })
      .catch((err) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        setState({
          src: null,
          loading: false,
          error: err instanceof Error ? err.message : 'No se pudo cargar el recurso',
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [native, url]);

  if (!native) {
    return { src: url ?? null, loading: false, error: null };
  }

  return state;
}

// --- Stream Ticket Cache (Native Mobile only) ---

let cachedTicket: string | null = null;
let cachedTicketExpiresAt = 0;
let negativeCacheExpiresAt = 0;
let inflightTicketPromise: Promise<string | null> | null = null;

export function clearStreamTicketCache(): void {
  cachedTicket = null;
  cachedTicketExpiresAt = 0;
  negativeCacheExpiresAt = 0;
  inflightTicketPromise = null;
}

// Automatically clear cached stream ticket when switching active server.
onServerChange(() => {
  clearStreamTicketCache();
});

/**
 * Retrieves a short-lived stream ticket (`POST /auth/stream-ticket`) for native mobile
 * `<video>`, `<audio>`, and `EventSource` URLs where browsers cannot attach `Authorization` headers.
 * - Returns `null` on web (cookies handle auth).
 * - Deduplicates concurrent requests and caches valid tickets for 3.5 minutes.
 * - Caches a 60s negative flag when talking to older servers returning 404/405.
 */
export async function getStreamTicket(forceRefresh = false): Promise<string | null> {
  if (!isNativeApp()) return null;

  const now = Date.now();
  if (!forceRefresh) {
    if (cachedTicket && now < cachedTicketExpiresAt) {
      return cachedTicket;
    }
    if (now < negativeCacheExpiresAt) {
      return null;
    }
  }

  if (inflightTicketPromise && !forceRefresh) {
    return inflightTicketPromise;
  }

  let request: Promise<string | null> | null = null;
  request = (async () => {
    try {
      const res = await apiFetchRaw('/auth/stream-ticket', { method: 'POST' });
      if (res.status === 404 || res.status === 405) {
        cachedTicket = null;
        cachedTicketExpiresAt = 0;
        negativeCacheExpiresAt = Date.now() + STREAM_TICKET_NEGATIVE_TTL_MS;
        return null;
      }
      if (!res.ok) {
        return null;
      }
      const data = (await res.json()) as { ticket?: string; expires_in?: number };
      const ticket = typeof data?.ticket === 'string' && data.ticket.trim() ? data.ticket.trim() : null;
      if (!ticket) {
        return null;
      }
      const serverTtlMs =
        typeof data.expires_in === 'number' && data.expires_in > 30
          ? (data.expires_in - 30) * 1000
          : STREAM_TICKET_TTL_MS;
      const ttl = Math.max(10_000, Math.min(STREAM_TICKET_TTL_MS, serverTtlMs));
      cachedTicket = ticket;
      cachedTicketExpiresAt = Date.now() + ttl;
      negativeCacheExpiresAt = 0;
      return ticket;
    } catch {
      return null;
    } finally {
      if (inflightTicketPromise === request) {
        inflightTicketPromise = null;
      }
    }
  })();

  inflightTicketPromise = request;
  return request;
}

/**
 * Safely appends `?ticket=...` or `&ticket=...` to a URL, preserving hash fragments.
 */
export function appendStreamTicket(url: string, ticket: string | null): string {
  if (!url || !ticket) return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}ticket=${encodeURIComponent(ticket)}${hash}`;
}

/**
 * Resolves a streamable `<video>` / `<audio>` URL:
 * - On web: returns `url` unchanged (HttpOnly cookies + native HTTP Range).
 * - On native mobile: appends a cached stream ticket for full HTTP Range streaming.
 *   If the server lacks `/auth/stream-ticket` and the file is ≤ 25 MiB, falls back to
 *   `fetchAuthenticatedBlob` + managed `blob:` URL.
 */
export function useStreamTicketUrl(
  url: string | null | undefined,
  fileSizeBytes?: number
): { src: string | null; loading: boolean; error: string | null } {
  const native = isNativeApp();
  const [state, setState] = useState<{
    src: string | null;
    loading: boolean;
    error: string | null;
  }>(() => ({
    src: !native ? (url ?? null) : null,
    loading: Boolean(native && url),
    error: null,
  }));

  useEffect(() => {
    if (!native) {
      setState({ src: url ?? null, loading: false, error: null });
      return;
    }

    if (!url) {
      setState({ src: null, loading: false, error: null });
      return;
    }

    let isPublic = false;
    try {
      isPublic = resolveApiTarget(url).kind === 'public';
    } catch {
      isPublic = false;
    }
    if (isPublic) {
      setState({ src: url, loading: false, error: null });
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    setState({ src: null, loading: true, error: null });

    void (async () => {
      const ticket = await getStreamTicket();
      if (cancelled) return;

      if (ticket) {
        setState({ src: appendStreamTicket(url, ticket), loading: false, error: null });
        return;
      }

      if ((fileSizeBytes ?? 0) <= STREAM_BLOB_FALLBACK_MAX_BYTES) {
        try {
          const { blob } = await fetchAuthenticatedBlob(url, controller.signal);
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          setState({ src: objectUrl, loading: false, error: null });
        } catch (err) {
          if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
          setState({
            src: null,
            loading: false,
            error: err instanceof Error ? err.message : 'No se pudo reproducir el archivo',
          });
        }
        return;
      }

      setState({
        src: null,
        loading: false,
        error:
          'Este archivo supera los 25 MB y requiere actualizar el servidor NexDrive para habilitar reproducción en streaming.',
      });
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [native, url, fileSizeBytes]);

  if (!native) {
    return { src: url ?? null, loading: false, error: null };
  }

  return state;
}

interface NativeDownloadResult {
  uri: string;
  displayPath: string;
  fileName?: string;
  size: number;
  mimeType?: string;
}

interface NexDriveNativePlugin {
  downloadUrlToDownloads?: (opts: {
    url: string;
    filename: string;
    mimeType?: string;
    authHeader?: string;
  }) => Promise<NativeDownloadResult>;
  saveBase64ToDownloads?: (opts: {
    filename: string;
    mimeType?: string;
    base64Data: string;
  }) => Promise<NativeDownloadResult>;
  openFileUri?: (opts: { uri: string; mimeType?: string }) => Promise<void>;
  shareFileUri?: (opts: {
    uri: string;
    mimeType?: string;
    title?: string;
    fileName?: string;
  }) => Promise<void>;
}

interface CapacitorFilesystemPlugin {
  writeFile?: (opts: {
    path: string;
    data: string;
    directory: string;
    recursive?: boolean;
  }) => Promise<{ uri?: string }>;
}

interface CapacitorWindow {
  Capacitor?: {
    Plugins?: {
      NexDriveNative?: NexDriveNativePlugin;
      Filesystem?: CapacitorFilesystemPlugin;
    };
  };
}

function getNexDriveNativePlugin(): NexDriveNativePlugin | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as CapacitorWindow).Capacitor?.Plugins?.NexDriveNative;
}

function getCapacitorFilesystemPlugin(): CapacitorFilesystemPlugin | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as CapacitorWindow).Capacitor?.Plugins?.Filesystem;
}

export function sanitizeDownloadFilename(filename: string): string {
  const base = filename
    .trim()
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '');
  if (!base) return 'download';
  if (base.length <= 180) return base;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0 && base.length - dotIdx <= 16) {
    const ext = base.slice(dotIdx);
    return `${base.slice(0, 180 - ext.length)}${ext}`;
  }
  return base.slice(0, 180);
}

function resolveAbsoluteDownloadUrl(rawUrl: string): {
  target: NormalizedApiTarget;
  absoluteUrl: string;
} {
  const target = resolveApiTarget(rawUrl);
  if (target.kind === 'public') {
    return { target, absoluteUrl: target.url };
  }
  if (/^https?:\/\//i.test(rawUrl.trim())) {
    return { target, absoluteUrl: rawUrl.trim() };
  }
  return { target, absoluteUrl: `${getApiBaseUrl()}${target.apiPath}` };
}

function isHttp401Error(err: unknown): boolean {
  if (err && typeof err === 'object' && 'status' in err && (err as { status?: unknown }).status === 401) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b401\b/.test(msg) || /unauthorized/i.test(msg);
}

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunkSize = 0x4000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('No se pudo leer el archivo'));
    reader.readAsDataURL(blob);
  });
}

function showNativeSavedToast(
  displayPath: string,
  uri?: string,
  mimeType?: string,
  options?: { toastId?: string | number; fileName?: string }
): void {
  const nativePlugin = getNexDriveNativePlugin();
  const canOpen = Boolean(uri && typeof nativePlugin?.openFileUri === 'function');
  const canShare = Boolean(uri && typeof nativePlugin?.shareFileUri === 'function');
  const toastId = options?.toastId;
  const resolvedName = options?.fileName || displayPath.split('/').pop() || 'archivo';

  const handleOpen = () => {
    if (canOpen && nativePlugin?.openFileUri) {
      void nativePlugin
        .openFileUri({ uri: uri!, mimeType })
        .catch((err) => {
          toast.error(
            err instanceof Error
              ? `No se pudo abrir: ${err.message}`
              : 'No se pudo abrir el archivo'
          );
        });
      return;
    }
    if (canShare && nativePlugin?.shareFileUri) {
      void nativePlugin
        .shareFileUri({
          uri: uri!,
          mimeType,
          fileName: resolvedName,
          title: resolvedName,
        })
        .catch((err) => {
          toast.error(
            err instanceof Error
              ? `No se pudo abrir: ${err.message}`
              : 'No se pudo abrir el archivo'
          );
        });
    }
  };

  toast.success(`Descargado en tu móvil (${displayPath})`, {
    ...(toastId !== undefined ? { id: toastId } : {}),
    duration: 8000,
    ...(canOpen || canShare
      ? {
          action: {
            label: 'Abrir',
            onClick: handleOpen,
          },
        }
      : {}),
  });
}

async function writeBlobToNativeStorage(
  blob: Blob,
  filename: string,
  mimeType?: string
): Promise<{ uri?: string; displayPath: string; fileName: string; size: number; mimeType: string }> {
  const safeName = sanitizeDownloadFilename(filename);
  const effectiveMime = mimeType || blob.type || 'application/octet-stream';
  const base64Data = await blobToBase64(blob);

  const nativePlugin = getNexDriveNativePlugin();
  if (typeof nativePlugin?.saveBase64ToDownloads === 'function') {
    const result = await nativePlugin.saveBase64ToDownloads({
      filename: safeName,
      mimeType: effectiveMime,
      base64Data,
    });
    return {
      uri: result.uri,
      displayPath: result.displayPath,
      fileName: result.fileName || safeName,
      size: result.size,
      mimeType: result.mimeType || effectiveMime,
    };
  }

  const filesystemPlugin = getCapacitorFilesystemPlugin();
  if (typeof filesystemPlugin?.writeFile === 'function') {
    const path = `NexDrive/${safeName}`;
    const result = await filesystemPlugin.writeFile({
      path,
      data: base64Data,
      directory: 'DOCUMENTS',
      recursive: true,
    });
    const displayPath = `Documentos/${path}`;
    return {
      uri: result?.uri,
      displayPath,
      fileName: safeName,
      size: blob.size,
      mimeType: effectiveMime,
    };
  }

  throw new Error('El almacenamiento nativo de descargas no está disponible');
}

/**
 * Saves a Blob into native device storage via `NexDriveNative.saveBase64ToDownloads`
 * (preferred, saved directly to `Descargas/<archivo>` on Android) or
 * `@capacitor/filesystem` (`DOCUMENTS/NexDrive/<filename>` on iOS).
 * Never falls back to broken `<a href="blob:...">` links inside Android WebView.
 */
export async function saveBlobToNativeDownloads(
  blob: Blob,
  filename: string,
  mimeType?: string
): Promise<{ uri?: string; displayPath: string; fileName?: string; size: number; mimeType?: string }> {
  const safeName = sanitizeDownloadFilename(filename);
  const toastId = toast.loading(`Descargando ${safeName} a tu móvil…`);
  try {
    const saved = await writeBlobToNativeStorage(blob, safeName, mimeType);
    showNativeSavedToast(saved.displayPath, saved.uri, saved.mimeType, {
      toastId,
      fileName: saved.fileName,
    });
    return saved;
  } catch (err) {
    toast.error(
      err instanceof Error ? `Error al descargar: ${err.message}` : 'No se pudo descargar el archivo',
      { id: toastId }
    );
    throw err;
  }
}

/**
 * Triggers a file download:
 * - On web: normal `<a href={url} download={filename}>` click.
 * - On native mobile:
 *   1. Uses `NexDriveNative.downloadUrlToDownloads` when available (with Bearer auth
 *      on non-public URLs and a single 401 token refresh + retry).
 *   2. Falls back to `fetchAuthenticatedBlob` + native storage
 *      (`NexDriveNative.saveBase64ToDownloads` or `@capacitor/filesystem`).
 *   Never falls back to broken `<a href="blob:...">` links inside Android WebView.
 */
export async function downloadAuthenticatedFile(
  url: string,
  filename: string,
  mimeType?: string
): Promise<void> {
  if (!isNativeApp()) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }

  const safeName = sanitizeDownloadFilename(filename);
  const toastId = toast.loading(`Descargando ${safeName} a tu móvil…`);

  try {
    const { target, absoluteUrl } = resolveAbsoluteDownloadUrl(url);
    const isPublic = target.kind === 'public' || target.apiPath.includes('/public/');
    const nativePlugin = getNexDriveNativePlugin();

    if (typeof nativePlugin?.downloadUrlToDownloads === 'function') {
      const token = isPublic
        ? null
        : useAuthStore.getState().accessToken || (await getAccessToken());
      const buildOpts = (bearer?: string | null) => ({
        url: absoluteUrl,
        filename: safeName,
        ...(mimeType ? { mimeType } : {}),
        ...(!isPublic && bearer ? { authHeader: `Bearer ${bearer}` } : {}),
      });

      let result: NativeDownloadResult;
      try {
        result = await nativePlugin.downloadUrlToDownloads(buildOpts(token));
      } catch (err) {
        if (!isPublic && isHttp401Error(err)) {
          const freshToken = await refreshAccessToken();
          if (!freshToken) {
            throw err;
          }
          result = await nativePlugin.downloadUrlToDownloads(buildOpts(freshToken));
        } else {
          throw err;
        }
      }

      showNativeSavedToast(result.displayPath, result.uri, result.mimeType || mimeType, {
        toastId,
        fileName: result.fileName || safeName,
      });
      return;
    }

    const { blob, contentType } = await fetchAuthenticatedBlob(url);
    const saved = await writeBlobToNativeStorage(blob, safeName, mimeType || contentType);
    showNativeSavedToast(saved.displayPath, saved.uri, saved.mimeType, {
      toastId,
      fileName: saved.fileName,
    });
  } catch (err) {
    toast.error(
      err instanceof Error ? `Error al descargar: ${err.message}` : 'No se pudo descargar el archivo',
      { id: toastId }
    );
  }
}
