// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  getCsrfTokenFromCookie,
  isSudoRequiredError,
  registerSudoPromptHandler,
} from '@/api/client';
import {
  evaluatePasswordStrength,
  formatLockoutCountdown,
  parseUserAgentSummary,
} from '@/lib/passwordPolicy';
import { SESSION_EXPIRED_MESSAGE, useAuthStore } from '@/stores/authStore';

describe('CSRF cookie parsing', () => {
  it('prefers __Host-nexdrive_csrf over nexdrive_csrf', () => {
    expect(
      getCsrfTokenFromCookie('nexdrive_csrf=plain-tok; __Host-nexdrive_csrf=host-tok')
    ).toBe('host-tok');
  });

  it('falls back to nexdrive_csrf and decodes URI components', () => {
    expect(getCsrfTokenFromCookie('foo=bar; nexdrive_csrf=abc%2B123')).toBe('abc+123');
    expect(getCsrfTokenFromCookie('foo=bar')).toBeNull();
  });
});

describe('Password policy and security formatters', () => {
  it('enforces min 12 chars, >=3 character classes, and non-matching email/name', () => {
    expect(
      evaluatePasswordStrength('Short1!', { email: 'alice@example.com', name: 'Alice' }).checks
        .isValid
    ).toBe(false);

    expect(
      evaluatePasswordStrength('alllowercase12345', { email: 'alice@example.com', name: 'Alice' })
        .checks.hasThreeClasses
    ).toBe(false);

    expect(
      evaluatePasswordStrength('MySecretAlice2026!', {
        email: 'alice@example.com',
        name: 'Alice Smith',
      }).checks.notMatchesUser
    ).toBe(false);

    expect(
      evaluatePasswordStrength('Correct!Horse9Battery', {
        email: 'alice@example.com',
        name: 'Alice Smith',
      }).checks.isValid
    ).toBe(true);
  });

  it('formats lockout countdowns and parses user agents', () => {
    expect(formatLockoutCountdown(125)).toBe('02 min 05 s');
    expect(formatLockoutCountdown(3661)).toBe('1 h 01 min 01 s');
    expect(
      parseUserAgentSummary(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
      )
    ).toEqual({ browser: 'Chrome', os: 'Windows' });
  });
});

describe('API client security handling', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    document.cookie = 'nexdrive_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    document.cookie = '__Host-nexdrive_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    useAuthStore.setState({
      user: {
        id: 'u1',
        email: 'test@example.com',
        name: 'Test',
        role: 'user',
        is_active: true,
        storage_quota_bytes: null,
        storage_used_bytes: 0,
        created_at: '2026-12-18T00:00:00Z',
        updated_at: '2026-12-18T00:00:00Z',
      },
      accessToken: 'tok-1',
      sessionNotice: null,
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    registerSudoPromptHandler(null);
    vi.restoreAllMocks();
  });

  it('fetches /auth/csrf transparently when cookie is absent and attaches X-CSRF-Token', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/auth/csrf')) {
        return new Response(JSON.stringify({ csrf_token: 'csrf-from-endpoint' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const headers = new Headers(init?.headers);
      expect(headers.get('X-CSRF-Token')).toBe('csrf-from-endpoint');
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const data = await apiRequest<{ ok: boolean }>('/nodes/folder', {
      method: 'POST',
      body: JSON.stringify({ name: 'Docs' }),
    });
    expect(data.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('parses Retry-After on 429 Too Many Requests', async () => {
    document.cookie = 'nexdrive_csrf=tok-csrf; path=/';
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '180' },
        }
      );
    }) as typeof fetch;

    let caught: unknown;
    try {
      await apiRequest('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: 'a@b.com', password: 'x' }),
        skipAuthRefresh: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(429);
    expect((caught as ApiError).retryAfterSeconds).toBe(180);
  });

  it('clears auth and records sessionNotice on 401 TOKEN_REUSE_DETECTED', async () => {
    document.cookie = 'nexdrive_csrf=tok-csrf; path=/';
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: { code: 'TOKEN_REUSE_DETECTED', message: 'Reused token' } }),
        {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }) as typeof fetch;

    await expect(apiRequest('/spaces')).rejects.toBeInstanceOf(ApiError);
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().sessionNotice).toBe(SESSION_EXPIRED_MESSAGE);
  });

  it('intercepts 403 SUDO_REQUIRED, prompts sudo handler, and retries', async () => {
    document.cookie = 'nexdrive_csrf=tok-csrf; path=/';
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { code: 'SUDO_REQUIRED', message: 'Sudo required' } }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const sudoHandler = vi.fn(async () => true);
    registerSudoPromptHandler(sudoHandler);

    await apiRequest<void>('/auth/2fa/disable', { method: 'POST', body: '{}' });
    expect(sudoHandler).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);

    // If handler rejects/returns false, throws structured SUDO_REQUIRED ApiError
    calls = 0;
    registerSudoPromptHandler(async () => false);
    let err: unknown;
    try {
      await apiRequest<void>('/auth/2fa/disable', { method: 'POST', body: '{}' });
    } catch (e) {
      err = e;
    }
    expect(isSudoRequiredError(err)).toBe(true);
  });
});
