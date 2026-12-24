// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendStreamTicket,
  clearStreamTicketCache,
  fetchAuthenticatedBlob,
  getStreamTicket,
  resolveApiTarget,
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
});
