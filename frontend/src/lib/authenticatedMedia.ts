import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { apiFetchRaw } from '@/api/client';
import { getApiBaseUrl, isNativeApp, onServerChange } from '@/lib/platform';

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

/**
 * Triggers a file download:
 * - On web: normal `<a href={url} download={filename}>` click.
 * - On native mobile: authenticated fetch with Bearer + 401 refresh, temporary `blob:` URL,
 *   anchor download, and delayed revocation.
 */
export async function downloadAuthenticatedFile(url: string, filename: string): Promise<void> {
  if (!isNativeApp()) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }

  try {
    const { blob } = await fetchAuthenticatedBlob(url);
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
  } catch (err) {
    toast.error(err instanceof Error ? `Error al descargar: ${err.message}` : 'No se pudo descargar el archivo');
  }
}
