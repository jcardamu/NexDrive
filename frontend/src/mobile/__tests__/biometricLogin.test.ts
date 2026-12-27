// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/api/client';
import { TwoFactorChallenge } from '@/components/auth/TwoFactorChallenge';
import { registerPlatformAdapter, resetPlatformAdapter } from '@/lib/platform';
import {
  clearStoredBiometricCredential,
  clearStoredMfaTrustToken,
  getStoredBiometricCredential,
  getStoredMfaTrustToken,
  saveStoredBiometricCredential,
  saveStoredMfaTrustToken,
} from '@/mobile/biometricLogin';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { AuthResponse } from '@/types/api';

function makeAuth(overrides?: Partial<AuthResponse>): AuthResponse {
  return {
    access_token: 'access-1',
    token_type: 'Bearer',
    expires_in: 900,
    user: {
      id: 'u-1',
      email: 'alice@example.com',
      name: 'Alice',
      role: 'user',
      is_active: true,
      storage_quota_bytes: null,
      storage_used_bytes: 0,
      totp_enabled: true,
      created_at: '2026-12-20T00:00:00Z',
      updated_at: '2026-12-20T00:00:00Z',
    },
    ...overrides,
  };
}

function setupNativeAdapter(opts?: { serverUrl?: string }) {
  const secureMap = new Map<string, string>();
  let access: string | null = null;
  let refresh: string | null = null;
  let currentServer = opts?.serverUrl ?? 'https://drive-a.example.com';

  registerPlatformAdapter({
    isNativeApp: () => true,
    getPlatform: () => 'android',
    getApiBaseUrl: () => `${currentServer}/api/v1`,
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
    getSecureItem: async (k) => secureMap.get(k) ?? null,
    setSecureItem: async (k, v) => {
      if (v === null) secureMap.delete(k);
      else secureMap.set(k, v);
    },
  });

  return {
    secureMap,
    setServer: (url: string) => {
      currentServer = url;
    },
    getAccess: () => access,
    getRefresh: () => refresh,
  };
}

describe('Phase 7 biometric & 7-day MFA trust', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetPlatformAdapter();
    localStorage.clear();
    useCapabilitiesStore.getState().resetCapabilities();
    useAuthStore.getState().clearAuth();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetPlatformAdapter();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('scopes biometric credentials per server origin in Keystore and never touches localStorage', async () => {
    const adapter = setupNativeAdapter({ serverUrl: 'https://server-a.local' });

    await saveStoredBiometricCredential({
      id: 'bio-a',
      biometric_token: 'tok-a',
      email: 'alice@a.local',
      name: 'Alice A',
      server_url: 'https://server-a.local/api/v1',
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await saveStoredBiometricCredential({
      id: 'bio-b',
      biometric_token: 'tok-b',
      email: 'bob@b.local',
      name: 'Bob B',
      server_url: 'https://server-b.local/',
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });

    expect((await getStoredBiometricCredential())?.biometric_token).toBe('tok-a');
    adapter.setServer('https://server-b.local');
    expect((await getStoredBiometricCredential())?.biometric_token).toBe('tok-b');
    expect((await getStoredBiometricCredential('https://server-a.local'))?.biometric_token).toBe(
      'tok-a'
    );

    // Must never be stored in plaintext localStorage
    expect(localStorage.length).toBe(0);
    expect(adapter.secureMap.size).toBe(2);

    await clearStoredBiometricCredential('https://server-a.local');
    expect(await getStoredBiometricCredential('https://server-a.local')).toBeNull();
    expect((await getStoredBiometricCredential('https://server-b.local'))?.biometric_token).toBe(
      'tok-b'
    );
  });

  it('scopes MFA trust tokens per server + email and rejects/clears expired entries', async () => {
    setupNativeAdapter({ serverUrl: 'https://drive-a.example.com' });
    const futureIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const pastIso = new Date(Date.now() - 60_000).toISOString();

    await saveStoredMfaTrustToken('trust-alice', futureIso, 'https://drive-a.example.com', 'Alice@Example.com');
    await saveStoredMfaTrustToken('trust-bob', futureIso, 'https://drive-b.example.com', 'bob@example.com');

    expect(await getStoredMfaTrustToken('https://drive-a.example.com', 'alice@example.com')).toBe(
      'trust-alice'
    );
    expect(await getStoredMfaTrustToken('https://drive-a.example.com', 'bob@example.com')).toBeNull();
    expect(await getStoredMfaTrustToken('https://drive-b.example.com', 'bob@example.com')).toBe(
      'trust-bob'
    );

    // Expired biometric credential returns null and is removed
    await saveStoredBiometricCredential({
      id: 'bio-expired',
      biometric_token: 'tok-old',
      email: 'alice@example.com',
      server_url: 'https://drive-a.example.com',
      expires_at: pastIso,
    });
    expect(await getStoredBiometricCredential('https://drive-a.example.com')).toBeNull();

    // Expired MFA trust token is refused and existing valid one is cleared
    await saveStoredMfaTrustToken('trust-expired', pastIso, 'https://drive-a.example.com', 'alice@example.com');
    expect(await getStoredMfaTrustToken('https://drive-a.example.com', 'alice@example.com')).toBeNull();
    expect(await getStoredMfaTrustToken('https://drive-b.example.com', 'bob@example.com')).toBe(
      'trust-bob'
    );

    await clearStoredMfaTrustToken('https://drive-b.example.com', 'bob@example.com');
    expect(await getStoredMfaTrustToken('https://drive-b.example.com', 'bob@example.com')).toBeNull();
  });

  it('persists mfa_trust_token on native setAuth and preserves trust/biometric keys across clearAuth', async () => {
    const adapter = setupNativeAdapter({ serverUrl: 'https://drive.example.com' });
    const futureIso = new Date(Date.now() + 7 * 86_400_000).toISOString();

    await saveStoredBiometricCredential({
      id: 'bio-1',
      biometric_token: 'bio-secret-1',
      email: 'alice@example.com',
      server_url: 'https://drive.example.com',
      expires_at: futureIso,
    });

    useAuthStore.getState().setAuth(
      makeAuth({
        refresh_token: 'refresh-1',
        mfa_trust_token: 'mfa-trust-secret-1',
        mfa_trust_expires_at: futureIso,
      })
    );
    await Promise.resolve();

    expect(await getStoredMfaTrustToken('https://drive.example.com', 'alice@example.com')).toBe(
      'mfa-trust-secret-1'
    );

    // Normal logout clears access/refresh tokens but keeps biometric & trust tokens
    useAuthStore.getState().clearAuth();
    await Promise.resolve();

    expect(adapter.getAccess()).toBeNull();
    expect(adapter.getRefresh()).toBeNull();
    expect((await getStoredBiometricCredential('https://drive.example.com'))?.biometric_token).toBe(
      'bio-secret-1'
    );
    expect(await getStoredMfaTrustToken('https://drive.example.com', 'alice@example.com')).toBe(
      'mfa-trust-secret-1'
    );
  });

  it('attaches X-MFA-Trust-Token and mfa_trust_token on native login, oauth exchange, and biometric login', async () => {
    setupNativeAdapter({ serverUrl: 'https://drive.example.com' });
    const futureIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await saveStoredMfaTrustToken('trust-xyz', futureIso, 'https://drive.example.com', 'alice@example.com');

    const calls: Array<{ url: string; header: string | null; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        header: headers.get('X-MFA-Trust-Token'),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify(makeAuth()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await api.postLogin({ email: 'alice@example.com', password: 'secret-password' });
    await api.postOAuthExchange({ exchange_code: 'code-123' });
    await api.postBiometricLogin({ biometric_token: 'bio-tok-1' });

    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.header).toBe('trust-xyz');
      expect(c.body.mfa_trust_token).toBe('trust-xyz');
      expect(c.body.client_type).toBe('mobile');
    }
  });

  it('handles mfa_trust_days in capabilitiesStore including explicit 0', () => {
    const base = {
      office_enabled: false,
      office_ready: false,
      office_starting: false,
      markdown_editor_enabled: true,
      pdf_studio_enabled: true,
      image_studio_enabled: true,
      converter_enabled: true,
      antivirus_enabled: false,
      office_extensions: [],
    };

    useCapabilitiesStore.getState().setCapabilities(base);
    expect(useCapabilitiesStore.getState().mfaTrustDays).toBe(7);

    useCapabilitiesStore.getState().setCapabilities({ ...base, mfa_trust_days: 0 });
    expect(useCapabilitiesStore.getState().mfaTrustDays).toBe(0);

    useCapabilitiesStore.getState().setCapabilities({ ...base, mfa_trust_days: 14 });
    expect(useCapabilitiesStore.getState().mfaTrustDays).toBe(14);
  });

  it('renders checked-by-default trust checkbox in TwoFactorChallenge and sends trust_device', async () => {
    const g = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    g.IS_REACT_ACT_ENVIRONMENT = true;

    const verifySpy = vi.spyOn(api, 'post2FAVerify').mockResolvedValue(makeAuth());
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
      mfa_trust_days: 7,
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(TwoFactorChallenge, {
            challengeToken: 'chal-1',
            accountHint: 'alice@example.com',
            onSuccess: () => {},
            onBack: () => {},
          })
        );
      });

      const checkbox = container.querySelector('#trust-device-checkbox') as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.checked).toBe(true);
      expect(container.textContent).toContain('Confiar en este dispositivo durante 7 días');

      const codeInput = container.querySelector('#totp-challenge-input') as HTMLInputElement;
      const form = container.querySelector('form') as HTMLFormElement;

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(codeInput, '123456');
        codeInput.dispatchEvent(new Event('input', { bubbles: true }));
      });

      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy.mock.calls[0][0]).toMatchObject({
        challenge_token: 'chal-1',
        code: '123456',
        trust_device: true,
      });
      expect(typeof verifySpy.mock.calls[0][0].device_name).toBe('string');

      // Uncheck and submit again -> trust_device: false
      await act(async () => {
        checkbox?.click();
      });
      expect(checkbox?.checked).toBe(false);

      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(verifySpy.mock.calls[1][0]).toMatchObject({
        challenge_token: 'chal-1',
        code: '123456',
        trust_device: false,
      });

      // When mfaTrustDays === 0, hide checkbox
      await act(async () => {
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
          mfa_trust_days: 0,
        });
      });
      expect(container.querySelector('#trust-device-checkbox')).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
