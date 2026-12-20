// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { api, refreshAccessToken } from '@/api/client';
import {
  completeAccountSwitch,
  extractChallengeId,
  formatQrVerificationCode,
  getInitials,
} from '@/components/auth/accountSwitch';
import {
  getAccessToken,
  getPlatform,
  getRefreshToken,
  isNativeApp,
  registerPlatformAdapter,
  resetPlatformAdapter,
} from '@/lib/platform';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { useJobStore } from '@/stores/jobStore';
import { useOfficeStore } from '@/stores/officeStore';
import { useUploadStore } from '@/stores/uploadStore';
import type { AuthResponse } from '@/types/api';

function makeAuth(email: string, name: string, token: string): AuthResponse {
  return {
    access_token: token,
    token_type: 'Bearer',
    expires_in: 900,
    user: {
      id: `user-${email}`,
      email,
      name,
      role: 'user',
      is_active: true,
      storage_quota_bytes: null,
      storage_used_bytes: 0,
      totp_enabled: true,
      created_at: '2026-12-20T00:00:00Z',
      updated_at: '2026-12-20T00:00:00Z',
    },
  };
}

describe('Phase 6 web auth & platform integration', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetPlatformAdapter();
    useCapabilitiesStore.getState().resetCapabilities();
    useAuthStore.getState().clearAuth();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetPlatformAdapter();
    vi.restoreAllMocks();
  });

  it('stores Phase 6 flags in capabilitiesStore', () => {
    useCapabilitiesStore.getState().setCapabilities({
      office_enabled: false,
      office_ready: false,
      office_starting: false,
      markdown_editor_enabled: true,
      pdf_studio_enabled: true,
      image_studio_enabled: true,
      converter_enabled: true,
      antivirus_enabled: false,
      office_extensions: [],
      oauth_providers: ['google', 'github'],
      require_2fa_all_users: true,
      qr_login_enabled: true,
      smtp_configured: false,
      mobile_api_enabled: true,
    });

    const caps = useCapabilitiesStore.getState();
    expect(caps.oauthProviders).toEqual(['google', 'github']);
    expect(caps.require2faAllUsers).toBe(true);
    expect(caps.qrLoginEnabled).toBe(true);
    expect(caps.smtpConfigured).toBe(false);
    expect(caps.mobileApiEnabled).toBe(true);
  });

  it('manages scoped mfaSetupToken in memory and clears on full setAuth', () => {
    useAuthStore.getState().setMfaSetup({
      mfa_setup_required: true,
      setup_token: 'scoped-setup-jwt',
      expires_in: 600,
      user: { id: 'u-1', email: 'new@example.com', name: 'New User' },
    });

    expect(useAuthStore.getState().mfaSetupToken).toBe('scoped-setup-jwt');
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().accessToken).toBeNull();

    useAuthStore.getState().setAuth(makeAuth('new@example.com', 'New User', 'full-access-jwt'));
    expect(useAuthStore.getState().mfaSetupToken).toBeNull();
    expect(useAuthStore.getState().user?.email).toBe('new@example.com');
    expect(useAuthStore.getState().accessToken).toBe('full-access-jwt');
  });

  it('clears React Query cache and transient Zustand stores when switching browser accounts', () => {
    const qc = new QueryClient();
    qc.setQueryData(['nodes', 'personal'], [{ id: 'secret-a' }]);
    useJobStore.setState({ unreadCount: 5 });
    useOfficeStore.setState({
      activeEditorsByNode: { 'n-1': [{ user_id: 'a', name: 'Alice', email: 'a@example.com' }] },
    });
    useUploadStore.setState({
      items: [
        {
          localId: 'up-1',
          file: new File(['hello'], 'secret.txt'),
          filename: 'secret.txt',
          mimeType: 'text/plain',
          totalSize: 5,
          relativePath: '',
          chunkSize: 1024 * 1024,
          totalChunks: 1,
          uploadedChunks: [],
          bytesUploaded: 0,
          progress: 0,
          speedBps: 0,
          etaSeconds: 0,
          conflictStrategy: 'rename',
          status: 'queued',
          createdAt: Date.now(),
        },
      ],
    });

    completeAccountSwitch(qc, makeAuth('bob@example.com', 'Bob', 'bob-jwt'));

    expect(qc.getQueryData(['nodes', 'personal'])).toBeUndefined();
    expect(useJobStore.getState().unreadCount).toBe(0);
    expect(useOfficeStore.getState().activeEditorsByNode).toEqual({});
    expect(useUploadStore.getState().items).toEqual([]);
    expect(useAuthStore.getState().user?.email).toBe('bob@example.com');
  });

  it('formats initials, QR verification codes, and extracts challenge IDs', () => {
    expect(getInitials('Ana García', 'ana@example.com')).toBe('AG');
    expect(getInitials('', 'carlos@example.com')).toBe('CA');
    expect(formatQrVerificationCode('ab12-cd34_ef56')).toBe('AB12-CD34');
    expect(
      extractChallengeId('nexdrive-qr://login?c=CHALLENGE_123&s=https://drive.example.com')
    ).toBe('CHALLENGE_123');
    expect(extractChallengeId('RAW_ID_456')).toBe('RAW_ID_456');
  });

  it('uses native Bearer + JSON refresh_token with credentials omit when isNativeApp() is true', async () => {
    let memAccess: string | null = 'native-access-1';
    let memRefresh: string | null = 'native-refresh-1';

    registerPlatformAdapter({
      isNativeApp: () => true,
      getPlatform: () => 'android',
      getApiBaseUrl: () => 'https://drive.example.com/api/v1',
      getAccessToken: async () => memAccess,
      setAccessToken: async (t) => {
        memAccess = t;
      },
      getRefreshToken: async () => memRefresh,
      setRefreshToken: async (t) => {
        memRefresh = t;
      },
      clearTokens: async () => {
        memAccess = null;
        memRefresh = null;
      },
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://drive.example.com/api/v1/auth/refresh');
      expect(init?.credentials).toBe('omit');
      const headers = new Headers(init?.headers);
      expect(headers.get('X-CSRF-Token')).toBeNull();
      const parsed = JSON.parse(String(init?.body)) as { refresh_token: string; client_type: string };
      expect(parsed).toEqual({
        refresh_token: 'native-refresh-1',
        client_type: 'mobile',
      });
      return new Response(
        JSON.stringify({
          ...makeAuth('mob@example.com', 'Mobile User', 'native-access-2'),
          refresh_token: 'native-refresh-2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const refreshed = await refreshAccessToken();
    expect(refreshed).toBe('native-access-2');
    expect(await getAccessToken()).toBe('native-access-2');
    expect(await getRefreshToken()).toBe('native-refresh-2');
  });

  it('sends scoped setup_token as Bearer override on 2FA setup/confirm', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer temp-setup-token');
      if (String(input).endsWith('/auth/csrf')) {
        return new Response(JSON.stringify({ csrf_token: 'csrf-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (String(input).endsWith('/auth/2fa/setup')) {
        return new Response(
          JSON.stringify({ secret: 'JBSWY3DPEHPK3PXP', otpauth_url: 'otpauth://totp/NexDrive' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ enabled: true, recovery_codes: ['AAAA-BBBB'] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;

    document.cookie = 'nexdrive_csrf=csrf-1; path=/';
    const setupRes = await api.post2FASetup('temp-setup-token');
    expect(setupRes.secret).toBe('JBSWY3DPEHPK3PXP');

    const confirmRes = await api.post2FAConfirm({ code: '123456' }, 'temp-setup-token');
    expect(confirmRes.enabled).toBe(true);
  });

  it('detects native Capacitor runtime before registerPlatformAdapter is called', () => {
    const win = window as unknown as {
      Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
    };
    const prev = win.Capacitor;
    try {
      resetPlatformAdapter();
      win.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
      };
      expect(isNativeApp()).toBe(true);
      expect(getPlatform()).toBe('android');
    } finally {
      if (prev === undefined) {
        delete win.Capacitor;
      } else {
        win.Capacitor = prev;
      }
    }
  });

  it('renders ServerOnboarding on native Android runtime with zero uncaught errors', async () => {
    const win = window as unknown as {
      Capacitor?: {
        isNativePlatform?: () => boolean;
        getPlatform?: () => string;
        Plugins?: Record<string, unknown>;
      };
    };
    const prev = win.Capacitor;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const { createRoot } = await import('react-dom/client');
    const React = await import('react');
    const { App } = await import('@/App');
    const { act } = await import('react');

    // jsdom lacks matchMedia; stub it cleanly for App theme effect
    if (!window.matchMedia) {
      window.matchMedia = ((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
    }

    const g = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    g.IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(container);
    try {
      resetPlatformAdapter();
      localStorage.clear();
      win.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          // Simulate raw Capacitor 6 Android native-bridge.js returning sync handles (NOT Promises)
          App: {
            addListener: () => ({ remove: () => {} }),
            getLaunchUrl: async () => undefined,
          },
          Network: {
            addListener: () => ({ remove: () => {} }),
            getStatus: async () => ({ connected: true, connectionType: 'wifi' }),
          },
        },
      };
      await act(async () => {
        root.render(React.createElement(App));
      });
      // Poll briefly for React.lazy(MobileShellProvider) + hydrate() to settle
      for (let i = 0; i < 30; i += 1) {
        if (container.textContent?.includes('Conectar a NexDrive')) break;
        await act(async () => {
          await new Promise((r) => setTimeout(r, 100));
        });
      }
      expect(container.textContent).toContain('Conectar a NexDrive');
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      if (prev === undefined) {
        delete win.Capacitor;
      } else {
        win.Capacitor = prev;
      }
    }
  });
});
