/**
 * Mobile API helpers built strictly on `getApiBaseUrl()` and Bearer tokens from `platform.ts`.
 * Avoids hard coupling to `frontend/src/api/client.ts` while that file is updated in parallel.
 */
import { getAccessToken, getApiBaseUrl, isNativeApp } from '@/lib/platform';
import { useAuthStore } from '@/stores/authStore';
import type { DriveNode, Space, UploadSession } from '@/types/api';
import type {
  DeviceInfoPayload,
  PinStatusResult,
  QRScanResult,
  QRStatusResult,
} from './types';

export class MobileApiError extends Error {
  status: number;
  code: string;
  retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'MobileApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function resolveBearerToken(): Promise<string | null> {
  const fromMemory = useAuthStore.getState().accessToken;
  if (fromMemory) return fromMemory;
  return getAccessToken();
}

function getCookieCsrf(): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === '__Host-nexdrive_csrf' || k === 'nexdrive_csrf') {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

async function mobileFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const base = getApiBaseUrl();
  const native = isNativeApp();
  const token = await resolveBearerToken();

  const headers = new Headers(init.headers);
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (!native && init.method && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(init.method.toUpperCase())) {
    const csrf = getCookieCsrf();
    if (csrf && !headers.has('X-CSRF-Token')) {
      headers.set('X-CSRF-Token', csrf);
    }
  }
  if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${base}${path}`, {
    ...init,
    headers,
    credentials: native ? 'omit' : 'include',
  });

  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let message = res.statusText || 'Error de comunicación con NexDrive';
    let retryAfter: number | undefined;

    const retryHeader = res.headers.get('Retry-After');
    if (retryHeader && /^\d+$/.test(retryHeader.trim())) {
      retryAfter = Number.parseInt(retryHeader.trim(), 10);
    }

    try {
      const payload = (await res.json()) as {
        error?: { code?: string; message?: string; details?: { retry_after_seconds?: number } };
      };
      if (payload?.error?.code) code = payload.error.code;
      if (payload?.error?.message) message = payload.error.message;
      if (!retryAfter && payload?.error?.details?.retry_after_seconds) {
        retryAfter = payload.error.details.retry_after_seconds;
      }
    } catch {
      // non-JSON response
    }
    throw new MobileApiError(res.status, code, message, retryAfter);
  }

  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

export async function mobileFetchBlob(path: string): Promise<{ blob: Blob; contentType: string }> {
  const base = getApiBaseUrl();
  const native = isNativeApp();
  const token = await resolveBearerToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const res = await fetch(`${base}${path}`, {
    method: 'GET',
    headers,
    credentials: native ? 'omit' : 'include',
  });
  if (!res.ok) {
    throw new MobileApiError(res.status, `HTTP_${res.status}`, 'No se pudo descargar el archivo.');
  }
  const blob = await res.blob();
  return { blob, contentType: res.headers.get('Content-Type') || 'application/octet-stream' };
}

export const mobileApi = {
  scanQRChallenge: (challengeId: string) =>
    mobileFetch<QRScanResult>('/auth/qr/scan', {
      method: 'POST',
      body: JSON.stringify({ challenge_id: challengeId }),
    }),

  approveQRChallenge: (challengeId: string, pin: string) =>
    mobileFetch<QRStatusResult>('/auth/qr/approve', {
      method: 'POST',
      body: JSON.stringify({ challenge_id: challengeId, pin }),
    }),

  rejectQRChallenge: (challengeId: string) =>
    mobileFetch<QRStatusResult>('/auth/qr/reject', {
      method: 'POST',
      body: JSON.stringify({ challenge_id: challengeId }),
    }),

  getPinStatus: () => mobileFetch<PinStatusResult>('/auth/pin/status'),

  setSecurityPin: (pin: string) =>
    mobileFetch<PinStatusResult>('/auth/pin', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    }),

  verifySecurityPin: (pin: string) =>
    mobileFetch<{ valid: boolean }>('/auth/pin/verify', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    }),

  registerMobileDevice: (payload: DeviceInfoPayload) =>
    mobileFetch<{ id: string }>('/mobile/devices', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteMobileDevice: (deviceId: string) =>
    mobileFetch<void>(`/mobile/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    }),

  listSpaces: () => mobileFetch<{ items: Space[] }>('/spaces'),

  listNodes: (spaceId: string, parentId?: string | null) => {
    const sp = new URLSearchParams({ space_id: spaceId, limit: '200' });
    if (parentId) sp.set('parent_id', parentId);
    return mobileFetch<{ items: DriveNode[] }>(`/nodes?${sp.toString()}`);
  },

  getNode: (nodeId: string) => mobileFetch<DriveNode>(`/nodes/${encodeURIComponent(nodeId)}`),

  downloadNodeBlob: (nodeId: string) => mobileFetchBlob(`/nodes/${encodeURIComponent(nodeId)}/download`),
};

export interface ChunkedUploadOptions {
  spaceId: string;
  parentId?: string | null;
  filename: string;
  mimeType: string;
  blob: Blob;
  chunkSize?: number;
  conflictStrategy?: 'rename' | 'replace' | 'fail';
  onProgress?: (percent: number, uploadedBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}

const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB

/**
 * Performs a resumable chunked upload compatible with NexDrive `/api/v1/uploads`.
 */
export async function uploadBlobChunked(opts: ChunkedUploadOptions): Promise<DriveNode> {
  const totalSize = opts.blob.size;
  const chunkSize = Math.max(1024 * 1024, opts.chunkSize ?? DEFAULT_CHUNK_SIZE);

  const session = await mobileFetch<UploadSession>('/uploads', {
    method: 'POST',
    body: JSON.stringify({
      space_id: opts.spaceId,
      parent_id: opts.parentId ?? null,
      filename: opts.filename,
      mime_type: opts.mimeType || 'application/octet-stream',
      total_size: totalSize,
      chunk_size: chunkSize,
      conflict_strategy: opts.conflictStrategy ?? 'rename',
    }),
    signal: opts.signal,
  });

  const serverChunkSize = session.chunk_size || chunkSize;
  const totalChunks = totalSize === 0 ? 1 : Math.ceil(totalSize / serverChunkSize);
  let uploadedBytes = 0;

  for (let i = 0; i < totalChunks; i += 1) {
    if (opts.signal?.aborted) {
      await mobileFetch<void>(`/uploads/${encodeURIComponent(session.id)}`, {
        method: 'DELETE',
      }).catch(() => {});
      throw new DOMException('Subida cancelada', 'AbortError');
    }

    const start = i * serverChunkSize;
    const end = Math.min(totalSize, start + serverChunkSize);
    const slice = totalSize === 0 ? new Blob([]) : opts.blob.slice(start, end);

    await mobileFetch<UploadSession>(
      `/uploads/${encodeURIComponent(session.id)}/chunks/${i}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: slice,
        signal: opts.signal,
      }
    );

    uploadedBytes = end;
    const pct = totalSize === 0 ? 100 : Math.min(99, Math.round((uploadedBytes / totalSize) * 100));
    opts.onProgress?.(pct, uploadedBytes, totalSize);
  }

  const completedNode = await mobileFetch<DriveNode>(
    `/uploads/${encodeURIComponent(session.id)}/complete`,
    {
      method: 'POST',
      signal: opts.signal,
    }
  );
  opts.onProgress?.(100, totalSize, totalSize);
  return completedNode;
}
