// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { api } from '@/api/client';
import { LoginPage } from '@/pages/LoginPage';
import {
  registerDeepLinkHandler,
  registerPlatformAdapter,
  resetPlatformAdapter,
  type DeepLinkEvent,
} from '@/lib/platform';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

async function flushAsync() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

describe('LoginPage mobile OAuth callback handling', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    registerPlatformAdapter({
      isNativeApp: () => true,
      getPlatform: () => 'android',
      getApiBaseUrl: () => 'https://cardamu02nexdrive.duckdns.org/api/v1',
    });
    useCapabilitiesStore.setState({
      oauthProviders: ['google'],
      qrLoginEnabled: false,
      loaded: true,
    });
    delete (window as unknown as { __nexdrivePendingOAuthCallback?: unknown })
      .__nexdrivePendingOAuthCallback;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    resetPlatformAdapter();
    vi.restoreAllMocks();
    delete (window as unknown as { __nexdrivePendingOAuthCallback?: unknown })
      .__nexdrivePendingOAuthCallback;
  });

  const mountLogin = async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            MemoryRouter,
            { initialEntries: ['/login'] },
            React.createElement(LoginPage)
          )
        )
      );
    });
  };

  it('exchanges code dispatched via nexdrive:oauth-callback and enters 2FA step', async () => {
    const spy = vi.spyOn(api, 'postOAuthExchange').mockResolvedValue({
      requires_2fa: true,
      challenge_token: 'chal-mobile-1',
      expires_in: 300,
    });

    await mountLogin();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('nexdrive:oauth-callback', {
          detail: { exchange_code: 'mobile-code-123' },
        })
      );
    });
    await flushAsync();

    expect(spy).toHaveBeenCalledWith({
      exchange_code: 'mobile-code-123',
      client_type: 'mobile',
    });
    expect(container.textContent).toMatch(/Verificación en dos pasos|Google Authenticator/i);
  });

  it('consumes buffered __nexdrivePendingOAuthCallback set before mount', async () => {
    const spy = vi.spyOn(api, 'postOAuthExchange').mockResolvedValue({
      requires_2fa: true,
      challenge_token: 'chal-mobile-2',
      expires_in: 300,
    });

    (
      window as unknown as { __nexdrivePendingOAuthCallback?: { exchange_code: string } }
    ).__nexdrivePendingOAuthCallback = { exchange_code: 'buffered-code-456' };

    await mountLogin();
    await flushAsync();

    expect(spy).toHaveBeenCalledWith({
      exchange_code: 'buffered-code-456',
      client_type: 'mobile',
    });
    expect(
      (window as unknown as { __nexdrivePendingOAuthCallback?: unknown })
        .__nexdrivePendingOAuthCallback
    ).toBeUndefined();
  });

  it('shows Spanish error banner when nexdrive:oauth-callback carries an error', async () => {
    await mountLogin();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('nexdrive:oauth-callback', {
          detail: { error: 'account_not_authorized' },
        })
      );
    });
    await flushAsync();

    expect(container.textContent).toMatch(/no está autorizada para acceder a este servidor privado/i);
  });

  it('re-binds deep-link handler registered before native adapter finishes initializing', () => {
    resetPlatformAdapter();
    const received: DeepLinkEvent[] = [];

    // 1. Component registers handler while webAdapter (no-op) is still active
    const unsub = registerDeepLinkHandler((evt) => {
      received.push(evt);
    });
    expect(received).toHaveLength(0);

    // 2. Async initNativePlatform() finishes and swaps in native adapter with buffered deep link
    const buffered: DeepLinkEvent = {
      url: 'nexdrive://auth/oauth-callback?exchange_code=race-code-789',
      path: '/auth/oauth-callback',
      params: { exchange_code: 'race-code-789' },
    };
    const nativeListeners = new Set<(e: DeepLinkEvent) => void>();
    registerPlatformAdapter({
      isNativeApp: () => true,
      getPlatform: () => 'android',
      registerDeepLinkHandler: (handler) => {
        nativeListeners.add(handler);
        handler(buffered);
        return () => {
          nativeListeners.delete(handler);
        };
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0].params.exchange_code).toBe('race-code-789');

    unsub();
    expect(nativeListeners.size).toBe(0);
  });
});
