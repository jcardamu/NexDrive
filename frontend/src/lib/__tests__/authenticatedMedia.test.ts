// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { api } from '@/api/client';
import {
  appendStreamTicket,
  clearStreamTicketCache,
  downloadAuthenticatedFile,
  fetchAuthenticatedBlob,
  getStreamTicket,
  resolveApiTarget,
  sanitizeDownloadFilename,
  saveBlobToNativeDownloads,
  STREAM_TICKET_NEGATIVE_TTL_MS,
  useAuthenticatedBlobUrl,
} from '@/lib/authenticatedMedia';
import { registerPlatformAdapter, resetPlatformAdapter } from '@/lib/platform';
import { useAuthStore } from '@/stores/authStore';

const MOBILE_ORIGIN = 'http://192.168.1.220:8090';
const MOBILE_API_BASE = `${MOBILE_ORIGIN}/api/v1`;

function setupNativeAdapter(initialAccess = 'access-1', initialRefresh = 'refresh-1') {
  let access: string | null = initialAccess;
  let refresh: string | null = initialRefresh;

  registerPlatformAdapter({
    isNativeApp: () => true,
    getPlatform: () => 'android',
    getApiBaseUrl: () => MOBILE_API_BASE,
    getAccessToken: async () => access,
    setAccessToken: async (t) => {
      access = t;
    },
    getRefreshToken: async () => refresh,
    setRefreshToken: async (t) => {
      refresh = t;
    },
    clearTokens: async () => {
      access = null;
      refresh = null;
    },
  });

  useAuthStore.setState({
    accessToken: initialAccess,
    user: {
      id: 'u1',
      email: 'alice@example.com',
      name: 'Alice',
      role: 'user',
      is_active: true,
      storage_quota_bytes: null,
      storage_used_bytes: 0,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  });
}

describe('authenticatedMedia', () => {
  beforeEach(() => {
    resetPlatformAdapter();
    clearStreamTicketCache();
    useAuthStore.setState({ accessToken: null, user: null });
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
    resetPlatformAdapter();
    clearStreamTicketCache();
    useAuthStore.setState({ accessToken: null, user: null });
  });

  it('resolveApiTarget strips API prefix for matching origin and rejects third-party origins', () => {
    setupNativeAdapter();
    expect(resolveApiTarget(`${MOBILE_API_BASE}/nodes/n1/download?inline=true`)).toEqual({
      kind: 'api',
      apiPath: '/nodes/n1/download?inline=true',
      url: `${MOBILE_API_BASE}/nodes/n1/download?inline=true`,
    });
    expect(resolveApiTarget('/api/v1/nodes/n2/thumbnail?v=abc')).toEqual({
      kind: 'api',
      apiPath: '/nodes/n2/thumbnail?v=abc',
      url: '/api/v1/nodes/n2/thumbnail?v=abc',
    });
    expect(resolveApiTarget('/nodes/n3/download')).toEqual({
      kind: 'api',
      apiPath: '/nodes/n3/download',
      url: '/nodes/n3/download',
    });
    expect(resolveApiTarget('/api/v1/public/tok123/download')).toEqual({
      kind: 'public',
      apiPath: '/public/tok123/download',
      url: `${MOBILE_API_BASE}/public/tok123/download`,
    });
    expect(() => resolveApiTarget('https://evil.example.com/api/v1/nodes/n1/download')).toThrow();
  });

  it('fetchAuthenticatedBlob attaches Bearer header and omits cookies on native mobile', async () => {
    setupNativeAdapter('tok-abc');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })
    );

    const { blob, contentType } = await fetchAuthenticatedBlob(
      `${MOBILE_API_BASE}/nodes/n1/thumbnail?v=1`
    );

    expect(contentType).toBe('image/png');
    expect(blob.size).toBe(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    expect(calledUrl).toBe(`${MOBILE_API_BASE}/nodes/n1/thumbnail?v=1`);
    expect(calledInit?.credentials).toBe('omit');
    expect(new Headers(calledInit?.headers).get('Authorization')).toBe('Bearer tok-abc');
  });

  it('fetchAuthenticatedBlob refreshes token once on 401 and retries with new Bearer token', async () => {
    setupNativeAdapter('expired-tok', 'valid-refresh');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Expired' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'fresh-tok',
            refresh_token: 'fresh-refresh',
            user: {
              id: 'u1',
              email: 'alice@example.com',
              name: 'Alice',
              role: 'user',
              storage_used_bytes: 0,
              created_at: '2026-01-01T00:00:00Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response('hello-pdf', {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        })
      );

    const { blob, contentType } = await fetchAuthenticatedBlob('/api/v1/nodes/n1/download?inline=true');
    expect(contentType).toBe('application/pdf');
    expect(blob.size).toBe(9);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls[1][0]).toBe(`${MOBILE_API_BASE}/auth/refresh`);
    expect(new Headers(fetchSpy.mock.calls[2][1]?.headers).get('Authorization')).toBe(
      'Bearer fresh-tok'
    );
  });

  it('getStreamTicket caches valid ticket and deduplicates concurrent requests', async () => {
    setupNativeAdapter('tok-1');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ticket: 'st-xyz', expires_in: 300 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const [t1, t2] = await Promise.all([getStreamTicket(), getStreamTicket()]);
    const t3 = await getStreamTicket();

    expect(t1).toBe('st-xyz');
    expect(t2).toBe('st-xyz');
    expect(t3).toBe('st-xyz');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe(`${MOBILE_API_BASE}/auth/stream-ticket`);

    // Clearing cache forces a fresh request
    clearStreamTicketCache();
    await getStreamTicket();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('getStreamTicket caches negative flag for 60s when server returns 404/405', async () => {
    vi.useFakeTimers();
    setupNativeAdapter('tok-1');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ticket: 'st-new', expires_in: 300 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    expect(await getStreamTicket()).toBeNull();
    expect(await getStreamTicket()).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(STREAM_TICKET_NEGATIVE_TTL_MS + 100);
    expect(await getStreamTicket()).toBe('st-new');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('appendStreamTicket safely handles query strings and hash fragments', () => {
    expect(appendStreamTicket('/api/v1/events', 'abc 123')).toBe('/api/v1/events?ticket=abc%20123');
    expect(appendStreamTicket('/api/v1/nodes/1/download?inline=true', 'tok')).toBe(
      '/api/v1/nodes/1/download?inline=true&ticket=tok'
    );
    expect(appendStreamTicket('http://host/video.mp4#t=10', 'tok')).toBe(
      'http://host/video.mp4?ticket=tok#t=10'
    );
    expect(appendStreamTicket('/api/v1/events', null)).toBe('/api/v1/events');
  });

  it('useAuthenticatedBlobUrl passes URL through untouched on web', async () => {
    let captured: { src: string | null; loading: boolean; error: string | null } | null = null;
    const TestComp: React.FC<{ url: string }> = ({ url }) => {
      captured = useAuthenticatedBlobUrl(url);
      return null;
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(TestComp, { url: '/api/v1/nodes/n1/thumbnail' }));
    });

    expect(captured).toEqual({
      src: '/api/v1/nodes/n1/thumbnail',
      loading: false,
      error: null,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('authStore.clearAuth clears cached stream ticket', async () => {
    setupNativeAdapter('tok-1');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ticket: 'st-before', expires_in: 300 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(await getStreamTicket()).toBe('st-before');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    useAuthStore.getState().clearAuth();
    await getStreamTicket();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('sanitizeDownloadFilename strips path separators and unsafe characters', () => {
    expect(sanitizeDownloadFilename(' ../dir/mi:archivo?.pdf ')).toBe('_dir_mi_archivo_.pdf');
    expect(sanitizeDownloadFilename('')).toBe('download');
  });

  it('downloadAuthenticatedFile on native uses NexDriveNative.downloadUrlToDownloads with Bearer auth, loading toast, and Abrir toast action', async () => {
    setupNativeAdapter('tok-dl-1');
    const downloadUrlToDownloads = vi.fn().mockResolvedValue({
      uri: 'content://downloads/public_downloads/42',
      displayPath: 'Descargas/reporte.pdf',
      fileName: 'reporte.pdf',
      mimeType: 'application/pdf',
      size: 1234,
    });
    const openFileUri = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: {
        NexDriveNative: { downloadUrlToDownloads, openFileUri },
      },
    };
    const toastLoadingSpy = vi.spyOn(toast, 'loading').mockReturnValue('toast-dl-1');
    const toastSuccessSpy = vi.spyOn(toast, 'success');

    await downloadAuthenticatedFile(
      '/api/v1/nodes/n1/download',
      'sub/reporte.pdf',
      'application/pdf'
    );

    expect(toastLoadingSpy).toHaveBeenCalledWith('Descargando sub_reporte.pdf a tu móvil…');
    expect(downloadUrlToDownloads).toHaveBeenCalledTimes(1);
    expect(downloadUrlToDownloads).toHaveBeenCalledWith({
      url: `${MOBILE_API_BASE}/nodes/n1/download`,
      filename: 'sub_reporte.pdf',
      mimeType: 'application/pdf',
      authHeader: 'Bearer tok-dl-1',
    });

    expect(toastSuccessSpy).toHaveBeenCalledTimes(1);
    const [message, options] = toastSuccessSpy.mock.calls[0];
    expect(message).toBe('Descargado en tu móvil (Descargas/reporte.pdf)');
    expect((options as { id?: string | number })?.id).toBe('toast-dl-1');
    const action = (options as { action?: { label: string; onClick: () => void } } | undefined)?.action;
    expect(action?.label).toBe('Abrir');
    action?.onClick();
    expect(openFileUri).toHaveBeenCalledWith({
      uri: 'content://downloads/public_downloads/42',
      mimeType: 'application/pdf',
    });
  });

  it('downloadAuthenticatedFile falls back to shareFileUri in Abrir action when openFileUri is absent', async () => {
    setupNativeAdapter('tok-share-1');
    const downloadUrlToDownloads = vi.fn().mockResolvedValue({
      uri: 'content://downloads/public_downloads/50',
      displayPath: 'Descargas/nota.txt',
      fileName: 'nota.txt',
      mimeType: 'text/plain',
      size: 12,
    });
    const shareFileUri = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: {
        NexDriveNative: { downloadUrlToDownloads, shareFileUri },
      },
    };
    vi.spyOn(toast, 'loading').mockReturnValue('toast-share-1');
    const toastSuccessSpy = vi.spyOn(toast, 'success');

    await downloadAuthenticatedFile('/api/v1/nodes/n5/download', 'nota.txt', 'text/plain');

    const [message, options] = toastSuccessSpy.mock.calls[0];
    expect(message).toBe('Descargado en tu móvil (Descargas/nota.txt)');
    const action = (options as { action?: { label: string; onClick: () => void } } | undefined)?.action;
    expect(action?.label).toBe('Abrir');
    action?.onClick();
    expect(shareFileUri).toHaveBeenCalledWith({
      uri: 'content://downloads/public_downloads/50',
      mimeType: 'text/plain',
      fileName: 'nota.txt',
      title: 'nota.txt',
    });
  });

  it('downloadAuthenticatedFile on native omits authHeader for public share URLs', async () => {
    setupNativeAdapter('tok-secret');
    const downloadUrlToDownloads = vi.fn().mockResolvedValue({
      uri: 'content://downloads/public_downloads/99',
      displayPath: 'Descargas/publico.txt',
      size: 10,
    });
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { NexDriveNative: { downloadUrlToDownloads } },
    };

    await downloadAuthenticatedFile('/api/v1/public/share123/download', 'publico.txt', 'text/plain');

    expect(downloadUrlToDownloads).toHaveBeenCalledWith({
      url: `${MOBILE_API_BASE}/public/share123/download`,
      filename: 'publico.txt',
      mimeType: 'text/plain',
    });
    expect(downloadUrlToDownloads.mock.calls[0][0]).not.toHaveProperty('authHeader');
  });

  it('downloadAuthenticatedFile on native refreshes token once on HTTP 401 and retries', async () => {
    setupNativeAdapter('expired-dl-tok', 'valid-dl-refresh');
    const downloadUrlToDownloads = vi
      .fn()
      .mockRejectedValueOnce(new Error('Download failed: HTTP 401 Unauthorized'))
      .mockResolvedValueOnce({
        uri: 'content://downloads/public_downloads/55',
        displayPath: 'Descargas/foto.png',
        size: 512,
      });
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { NexDriveNative: { downloadUrlToDownloads } },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: 'refreshed-dl-tok',
          refresh_token: 'refreshed-dl-refresh',
          user: {
            id: 'u1',
            email: 'alice@example.com',
            name: 'Alice',
            role: 'user',
            storage_used_bytes: 0,
            created_at: '2026-01-01T00:00:00Z',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const toastLoadingSpy = vi.spyOn(toast, 'loading').mockReturnValue('toast-401');
    const toastSuccessSpy = vi.spyOn(toast, 'success');

    await downloadAuthenticatedFile(`${MOBILE_API_BASE}/nodes/n9/download`, 'foto.png', 'image/png');

    expect(toastLoadingSpy).toHaveBeenCalledWith('Descargando foto.png a tu móvil…');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe(`${MOBILE_API_BASE}/auth/refresh`);
    expect(downloadUrlToDownloads).toHaveBeenCalledTimes(2);
    expect(downloadUrlToDownloads.mock.calls[0][0].authHeader).toBe('Bearer expired-dl-tok');
    expect(downloadUrlToDownloads.mock.calls[1][0].authHeader).toBe('Bearer refreshed-dl-tok');
    expect(toastSuccessSpy).toHaveBeenCalledWith('Descargado en tu móvil (Descargas/foto.png)', {
      id: 'toast-401',
      duration: 8000,
    });
  });

  it('downloadAuthenticatedFile updates loading toast with Spanish error message on failure', async () => {
    setupNativeAdapter('tok-err');
    const downloadUrlToDownloads = vi.fn().mockRejectedValue(new Error('HTTP 500'));
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { NexDriveNative: { downloadUrlToDownloads } },
    };
    const toastLoadingSpy = vi.spyOn(toast, 'loading').mockReturnValue('toast-err-1');
    const toastErrorSpy = vi.spyOn(toast, 'error');

    await downloadAuthenticatedFile('/api/v1/nodes/n500/download', 'roto.pdf', 'application/pdf');

    expect(toastLoadingSpy).toHaveBeenCalledWith('Descargando roto.pdf a tu móvil…');
    expect(toastErrorSpy).toHaveBeenCalledWith('Error al descargar: HTTP 500', {
      id: 'toast-err-1',
    });
  });

  it('saveBlobToNativeDownloads prefers saveBase64ToDownloads and falls back to Capacitor Filesystem', async () => {
    setupNativeAdapter('tok-1');
    const saveBase64ToDownloads = vi.fn().mockResolvedValue({
      uri: 'content://downloads/public_downloads/77',
      displayPath: 'Descargas/archivo.zip',
      size: 5,
    });
    const openFileUri = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { NexDriveNative: { saveBase64ToDownloads, openFileUri } },
    };
    const toastLoadingSpy = vi.spyOn(toast, 'loading').mockReturnValue('toast-blob-1');
    const toastSuccessSpy = vi.spyOn(toast, 'success');

    const blob = new Blob(['hello'], { type: 'application/zip' });
    const res1 = await saveBlobToNativeDownloads(blob, 'archivo.zip', 'application/zip');
    expect(toastLoadingSpy).toHaveBeenCalledWith('Descargando archivo.zip a tu móvil…');
    expect(res1.displayPath).toBe('Descargas/archivo.zip');
    expect(saveBase64ToDownloads).toHaveBeenCalledWith({
      filename: 'archivo.zip',
      mimeType: 'application/zip',
      base64Data: btoa('hello'),
    });
    expect(toastSuccessSpy).toHaveBeenCalledTimes(1);
    expect(toastSuccessSpy.mock.calls[0][0]).toBe('Descargado en tu móvil (Descargas/archivo.zip)');
    expect((toastSuccessSpy.mock.calls[0][1] as { action?: { label: string } })?.action?.label).toBe('Abrir');

    // Fallback to @capacitor/filesystem when NexDriveNative.saveBase64ToDownloads is absent
    const writeFile = vi.fn().mockResolvedValue({ uri: 'file:///storage/Documents/NexDrive/nota.txt' });
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { Filesystem: { writeFile } },
    };
    const res2 = await saveBlobToNativeDownloads(new Blob(['ok']), 'nota.txt', 'text/plain');
    expect(writeFile).toHaveBeenCalledWith({
      path: 'NexDrive/nota.txt',
      data: btoa('ok'),
      directory: 'DOCUMENTS',
      recursive: true,
    });
    expect(res2.displayPath).toBe('Documentos/NexDrive/nota.txt');

    // Neither plugin available throws instead of silently creating a blob anchor
    (window as unknown as { Capacitor?: unknown }).Capacitor = { Plugins: {} };
    await expect(saveBlobToNativeDownloads(new Blob(['x']), 'x.bin')).rejects.toThrow();
  });

  it('downloadAuthenticatedFile falls back to fetchAuthenticatedBlob + saveBase64ToDownloads', async () => {
    setupNativeAdapter('tok-fb');
    const saveBase64ToDownloads = vi.fn().mockResolvedValue({
      uri: 'content://downloads/public_downloads/88',
      displayPath: 'Descargas/doc.txt',
      size: 4,
    });
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { NexDriveNative: { saveBase64ToDownloads } },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('hola', { status: 200, headers: { 'Content-Type': 'text/plain' } })
    );

    await downloadAuthenticatedFile('/api/v1/nodes/n2/download', 'doc.txt');

    expect(saveBase64ToDownloads).toHaveBeenCalledWith({
      filename: 'doc.txt',
      mimeType: 'text/plain',
      base64Data: btoa('hola'),
    });
  });

  it('api.downloadNodesZip saves ZIP blob via native plugin instead of blob anchor', async () => {
    setupNativeAdapter('tok-zip');
    const saveBase64ToDownloads = vi.fn().mockResolvedValue({
      uri: 'content://downloads/public_downloads/101',
      displayPath: 'Descargas/seleccion.zip',
      size: 3,
    });
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { NexDriveNative: { saveBase64ToDownloads } },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(new Uint8Array([80, 75, 3]), {
        status: 200,
        headers: { 'Content-Type': 'application/zip' },
      })
    );
    const createElementSpy = vi.spyOn(document, 'createElement');

    await api.downloadNodesZip(['n1', 'n2'], 'seleccion.zip');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(saveBase64ToDownloads).toHaveBeenCalledWith({
      filename: 'seleccion.zip',
      mimeType: 'application/zip',
      base64Data: btoa(String.fromCharCode(80, 75, 3)),
    });
    expect(createElementSpy).not.toHaveBeenCalledWith('a');
  });

  it('api.exportAdminSecurityAuditLogs saves audit export via native plugin instead of blob anchor', async () => {
    setupNativeAdapter('tok-audit');
    const saveBase64ToDownloads = vi.fn().mockResolvedValue({
      uri: 'content://downloads/public_downloads/102',
      displayPath: 'Descargas/nexdrive-audit-logs.csv',
      size: 7,
    });
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      Plugins: { NexDriveNative: { saveBase64ToDownloads } },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('a,b,c\n1', {
        status: 200,
        headers: { 'Content-Type': 'text/csv;charset=utf-8' },
      })
    );
    const createElementSpy = vi.spyOn(document, 'createElement');

    await api.exportAdminSecurityAuditLogs({ format: 'csv' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(saveBase64ToDownloads).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: expect.stringMatching(/^nexdrive-audit-logs-\d{4}-\d{2}-\d{2}\.csv$/),
        mimeType: 'text/csv;charset=utf-8',
        base64Data: btoa('a,b,c\n1'),
      })
    );
    expect(createElementSpy).not.toHaveBeenCalledWith('a');
  });
});
