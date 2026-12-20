import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8095').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;
const COMPOSE_PROJECT = process.env.COMPOSE_PROJECT || 'nexdrive-phase6-qa';
const BACKEND_CONTAINER = process.env.BACKEND_CONTAINER || `${COMPOSE_PROJECT}-backend-1`;
const POSTGRES_CONTAINER = process.env.POSTGRES_CONTAINER || `${COMPOSE_PROJECT}-postgres-1`;
const PG_USER = process.env.POSTGRES_USER || 'nexdrive';
const PG_DB = process.env.POSTGRES_DB || 'nexdrive';

let passed = 0;
let failed = 0;
const results = [];

async function test(name, fn) {
  const start = Date.now();
  try {
    await fn();
    passed++;
    const ms = Date.now() - start;
    results.push({ name, status: 'PASS', ms });
    console.log(`  PASS  ${name} (${ms}ms)`);
  } catch (err) {
    failed++;
    const ms = Date.now() - start;
    results.push({ name, status: 'FAIL', ms, error: err?.message || String(err) });
    console.error(`  FAIL  ${name}: ${err?.stack || err}`);
  }
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  capture(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    for (const raw of setCookies) {
      if (!raw) continue;
      const parts = raw.split(';').map((s) => s.trim());
      const [kv] = parts;
      const eqIdx = kv.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = kv.slice(0, eqIdx);
      const value = kv.slice(eqIdx + 1);
      const maxAgePart = parts.find((p) => p.toLowerCase().startsWith('max-age='));
      if (value === '' || (maxAgePart && Number(maxAgePart.split('=')[1]) <= 0)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }
  header() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  get(name) {
    return this.cookies.get(name);
  }
  delete(name) {
    this.cookies.delete(name);
  }
  cloneWithout(name) {
    const j = new CookieJar();
    for (const [k, v] of this.cookies.entries()) {
      if (k !== name) j.cookies.set(k, v);
    }
    return j;
  }
}

async function apiFetch(path, opts = {}) {
  const {
    method = 'GET',
    token,
    jar,
    autoCsrf = true,
    headers: extraHeaders = {},
    body,
    rawBody = false,
  } = opts;

  const headers = new Headers(extraHeaders);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (jar) {
    const c = jar.header();
    if (c) headers.set('Cookie', c);
    const upper = method.toUpperCase();
    if (autoCsrf && !token && (upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE') && !headers.has('X-CSRF-Token')) {
      const csrf = jar.get('__Host-nexdrive_csrf') || jar.get('nexdrive_csrf');
      if (csrf) headers.set('X-CSRF-Token', csrf);
    }
  }

  let payload = body;
  if (body !== undefined && !rawBody && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    payload = JSON.stringify(body);
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  if (jar) jar.capture(res);
  return res;
}

async function ensureCsrf(jar) {
  const res = await apiFetch('/auth/csrf', { jar });
  assert.equal(res.status, 200, `CSRF fetch failed: ${res.status}`);
  return res.json();
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text };
  }
}

// RFC 6238 TOTP (Base32 decode + HMAC-SHA1)
function base32Decode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = str.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTOTP(secret, stepOffset = 0) {
  const key = base32Decode(secret);
  const counter = Math.floor(Date.now() / 1000 / 30) + stepOffset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

function psql(sql) {
  return execFileSync('docker', [
    'exec', POSTGRES_CONTAINER,
    'psql', '-U', PG_USER, '-d', PG_DB, '-t', '-A', '-c', sql,
  ], { encoding: 'utf8' }).trim();
}

function backendCLI(args, stdin) {
  return execFileSync('docker', [
    'exec', '-i', BACKEND_CONTAINER,
    '/usr/local/bin/nexdrive', ...args,
  ], { encoding: 'utf8', input: stdin }).trim();
}

function openSSE(path, jar) {
  const controller = new AbortController();
  const events = [];
  let waiters = [];

  const notify = (evt) => {
    events.push(evt);
    const keep = [];
    for (const w of waiters) {
      if (w.predicate(evt)) w.resolve(evt);
      else keep.push(w);
    }
    waiters = keep;
  };

  const done = (async () => {
    const headers = new Headers();
    const c = jar.header();
    if (c) headers.set('Cookie', c);
    const res = await fetch(`${API_BASE}${path}`, { headers, signal: controller.signal });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`SSE HTTP ${res.status}: ${text}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buf += dec.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let eventName = 'message';
          let dataLines = [];
          for (const line of chunk.split(/\r?\n/)) {
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n');
            let parsed = raw;
            try { parsed = JSON.parse(raw); } catch {}
            notify({ event: eventName, data: parsed });
          }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') throw err;
    }
  })();

  return {
    events,
    done,
    close: () => controller.abort(),
    waitForEvent(eventName, timeoutMs = 8000) {
      const existing = events.find((e) => e.event === eventName);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE event "${eventName}". Got: ${JSON.stringify(events)}`));
        }, timeoutMs);
        waiters.push({
          predicate: (e) => e.event === eventName,
          resolve: (e) => {
            clearTimeout(timer);
            resolve(e);
          },
        });
      });
    },
  };
}

function makeTinyPng() {
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) {
      c ^= b;
      for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc(4 * (1 + 4 * 3));
  for (let y = 0; y < 4; y++) {
    raw[y * 13] = 0;
    for (let x = 0; x < 4; x++) {
      raw[y * 13 + 1 + x * 3] = 40 + x * 50;
      raw[y * 13 + 1 + x * 3 + 1] = 120 + y * 30;
      raw[y * 13 + 1 + x * 3 + 2] = 220;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function enroll2FAWithSetupToken(setupToken, clientType) {
  const sRes = await apiFetch('/auth/2fa/setup', { method: 'POST', token: setupToken });
  assert.equal(sRes.status, 200, `2FA setup failed: ${sRes.status}`);
  const { secret, otpauth_url } = await sRes.json();
  assert.ok(secret && secret.length >= 16);
  assert.ok(otpauth_url.startsWith('otpauth://totp/'));
  const code = generateTOTP(secret, 0);
  const cRes = await apiFetch('/auth/2fa/confirm', {
    method: 'POST',
    token: setupToken,
    body: clientType ? { code, client_type: clientType } : { code },
  });
  assert.equal(cRes.status, 200, `2FA confirm failed: ${cRes.status}`);
  const cData = await cRes.json();
  assert.equal(cData.enabled, true);
  assert.equal(cData.recovery_codes.length, 10);
  assert.ok(cData.auth?.access_token);
  return { secret, recoveryCodes: cData.recovery_codes, auth: cData.auth };
}

async function loginWith2FA(email, password, secret, opts = {}) {
  const jar = opts.jar || null;
  if (jar && !jar.get('nexdrive_csrf') && !jar.get('__Host-nexdrive_csrf')) {
    await ensureCsrf(jar);
  }
  const lRes = await apiFetch('/auth/login', {
    method: 'POST',
    jar,
    body: { email, password, client_type: opts.clientType || 'web' },
  });
  const lData = await readJson(lRes);
  assert.equal(lRes.status, 200, `Login failed: ${lRes.status} ${JSON.stringify(lData)}`);
  assert.equal(lData.requires_2fa, true, `Expected requires_2fa=true, got ${JSON.stringify(lData)}`);
  const code = opts.recoveryCode ? undefined : generateTOTP(secret, opts.stepOffset || 0);
  const vRes = await apiFetch('/auth/2fa/verify', {
    method: 'POST',
    jar,
    body: opts.recoveryCode
      ? { challenge_token: lData.challenge_token, recovery_code: opts.recoveryCode, client_type: opts.clientType || 'web' }
      : { challenge_token: lData.challenge_token, code, client_type: opts.clientType || 'web' },
  });
  const vData = await readJson(vRes);
  assert.equal(vRes.status, 200, `2FA verify failed: ${vRes.status} ${JSON.stringify(vData)}`);
  return vData;
}

// ---------------------------------------------------------------------------
// Main Suite
// ---------------------------------------------------------------------------
const ADMIN_EMAIL = 'admin@phase6qa.local';
const ADMIN_PASS = 'V9#mK2!qL7xR4@pZ';
const USER_B_EMAIL = 'userb@phase6qa.local';
const USER_B_PASS = 'T4$nW8!cH3vJ6@kM';
const USER_C_EMAIL = 'lockout@phase6qa.local';
const USER_C_PASS = 'P6&bY1!dF9sG5@wQ';
const USER_C_PASS_NEW = 'R2*zX7!hN4mK8@jL';
const PIN_CODE = '482913';

const state = {
  adminSetupToken: null,
  adminSecret: null,
  adminRecoveryCodes: [],
  adminToken: null,
  adminUserId: null,
  userBSecret: null,
  userBId: null,
  userCSecret: null,
  userCId: null,
  mobileAccessToken: null,
  mobileRefreshToken: null,
  adminFolderId: null,
  adminFolderName: `qa-private-${Date.now()}`,
};

console.log(`\nRunning NexDrive Phase 6 Red-Team E2E against ${BASE_URL}\n`);

// 1. Capabilities & unconfigured integrations
await test('GET /capabilities exposes Phase 6 flags (2FA mandatory, QR, mobile, no OAuth/SMTP)', async () => {
  const res = await apiFetch('/capabilities');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.require_2fa_all_users, true);
  assert.equal(data.qr_login_enabled, true);
  assert.equal(data.mobile_api_enabled, true);
  assert.deepEqual(data.oauth_providers, []);
  assert.equal(data.smtp_configured, false);
  assert.equal(data.office_enabled, false);
});

await test('GET /auth/oauth/google/start & github/start fail cleanly when unconfigured (no 500)', async () => {
  const g = await apiFetch('/auth/oauth/google/start');
  assert.equal(g.status, 404);
  const gBody = await g.json();
  assert.equal(gBody.error?.code, 'OAUTH_PROVIDER_DISABLED');
  const gh = await apiFetch('/auth/oauth/github/start');
  assert.equal(gh.status, 404);
});

await test('POST /auth/password/forgot returns 503 SMTP_NOT_CONFIGURED when SMTP unset', async () => {
  const res = await apiFetch('/auth/password/forgot', {
    method: 'POST',
    body: { email: ADMIN_EMAIL },
  });
  assert.equal(res.status, 503);
  const data = await res.json();
  assert.equal(data.error?.code, 'SMTP_NOT_CONFIGURED');
});

// 2. Mandatory 2FA Zero-Bypass
await test('Bootstrap first admin returns mfa_setup_required + setup_token (NO full session)', async () => {
  const stRes = await apiFetch('/system/status');
  const st = await stRes.json();
  assert.equal(st.needs_setup, true, 'QA database should start empty (needs_setup=true)');

  const res = await apiFetch('/setup', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, name: 'QA Admin', password: ADMIN_PASS },
  });
  const data = await readJson(res);
  assert.equal(res.status, 201, `Setup failed: ${res.status} ${JSON.stringify(data)}`);
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const hasAccessCookie = setCookies.some((c) => c.startsWith('nexdrive_access=') || c.startsWith('__Host-nexdrive_access='));
  assert.equal(hasAccessCookie, false, 'Setup MUST NOT issue auth cookies when 2FA mandatory');

  assert.equal(data.mfa_setup_required, true);
  assert.ok(data.setup_token);
  assert.equal(data.access_token, undefined);
  assert.equal(data.refresh_token, undefined);
  state.adminSetupToken = data.setup_token;
  state.adminUserId = data.user?.id;
});

await test('setup_token CANNOT bypass MFA guard (GET /nodes, GET /spaces, POST /nodes/folder -> 401/403 blocked)', async () => {
  for (const [method, path, body] of [
    ['GET', '/nodes'],
    ['GET', '/spaces'],
    ['POST', '/nodes/folder', { name: 'bypass-attempt' }],
  ]) {
    const res = await apiFetch(path, { method, token: state.adminSetupToken, body });
    const data = await readJson(res);
    assert.ok(
      (res.status === 401 && data.error?.code === 'INVALID_TOKEN') || (res.status === 403 && data.error?.code === 'MFA_REQUIRED'),
      `${method} ${path} expected 401 INVALID_TOKEN or 403 MFA_REQUIRED, got ${res.status} ${JSON.stringify(data)}`
    );
  }
});

await test('Enroll real RFC 6238 TOTP with setup_token -> promotes to mfa_verified session + 10 recovery codes', async () => {
  const enrolled = await enroll2FAWithSetupToken(state.adminSetupToken, 'web');
  state.adminSecret = enrolled.secret;
  state.adminRecoveryCodes = enrolled.recoveryCodes;
  state.adminToken = enrolled.auth.access_token;

  const nodesRes = await apiFetch('/nodes', { token: state.adminToken });
  assert.equal(nodesRes.status, 200);
});

await test('POST /auth/2fa/disable is blocked with 403 MFA_MANDATORY', async () => {
  const res = await apiFetch('/auth/2fa/disable', {
    method: 'POST',
    token: state.adminToken,
    body: { password: ADMIN_PASS },
  });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.equal(data.error?.code, 'MFA_MANDATORY');
});

await test('TOTP replay within the same 30s window is REJECTED', async () => {
  const lRes = await apiFetch('/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASS },
  });
  assert.equal(lRes.status, 200);
  const { challenge_token, requires_2fa } = await lRes.json();
  assert.equal(requires_2fa, true);

  // Use same current 30s step that was just consumed during /auth/2fa/confirm
  const replayedCode = generateTOTP(state.adminSecret, 0);
  const vRes = await apiFetch('/auth/2fa/verify', {
    method: 'POST',
    body: { challenge_token, code: replayedCode },
  });
  assert.equal(vRes.status, 401);
  const data = await vRes.json();
  assert.equal(data.error?.code, 'INVALID_2FA_CODE');
  // Clear login lockout counter triggered by replay rejection test so later tests stay clean
  backendCLI(['unlock', '--all']);
});

await test('Recovery code works ONCE on login challenge and FAILS on second reuse', async () => {
  const rc = state.adminRecoveryCodes[0];
  const okAuth = await loginWith2FA(ADMIN_EMAIL, ADMIN_PASS, state.adminSecret, { recoveryCode: rc });
  assert.ok(okAuth.access_token);

  const lRes = await apiFetch('/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASS },
  });
  const { challenge_token } = await lRes.json();
  const reuseRes = await apiFetch('/auth/2fa/verify', {
    method: 'POST',
    body: { challenge_token, recovery_code: rc },
  });
  assert.equal(reuseRes.status, 401);
  backendCLI(['unlock', '--all']);
});

// Create Account B & Account C via Admin API
await test('Admin creates Account B & Account C; both require mandatory 2FA on first login', async () => {
  for (const [email, name, pass, key] of [
    [USER_B_EMAIL, 'QA User B', USER_B_PASS, 'B'],
    [USER_C_EMAIL, 'QA Lockout C', USER_C_PASS, 'C'],
  ]) {
    const createRes = await apiFetch('/admin/users', {
      method: 'POST',
      token: state.adminToken,
      body: { email, name, password: pass, role: 'user' },
    });
    assert.equal(createRes.status, 201, `Create ${email} failed: ${createRes.status}`);
    const created = await createRes.json();

    const lRes = await apiFetch('/auth/login', {
      method: 'POST',
      body: { email, password: pass },
    });
    assert.equal(lRes.status, 200);
    const lData = await lRes.json();
    assert.equal(lData.mfa_setup_required, true);
    assert.ok(lData.setup_token);

    const enrolled = await enroll2FAWithSetupToken(lData.setup_token, 'web');
    if (key === 'B') {
      state.userBId = created.id;
      state.userBSecret = enrolled.secret;
      state.userBRecoveryCodes = enrolled.recoveryCodes;
    } else {
      state.userCId = created.id;
      state.userCSecret = enrolled.secret;
    }
  }
});

await test('5 wrong TOTP codes trigger 429 + Retry-After lockout and ACCOUNT_LOCKED audit log', async () => {
  const lRes = await apiFetch('/auth/login', {
    method: 'POST',
    body: { email: USER_C_EMAIL, password: USER_C_PASS },
  });
  assert.equal(lRes.status, 200);
  const { challenge_token } = await lRes.json();

  let lockedRes = null;
  for (let i = 1; i <= 5; i++) {
    const r = await apiFetch('/auth/2fa/verify', {
      method: 'POST',
      body: { challenge_token, code: '000000' },
    });
    if (i < 5) {
      assert.equal(r.status, 401, `Attempt ${i} expected 401, got ${r.status}`);
    } else {
      lockedRes = r;
    }
  }
  assert.equal(lockedRes.status, 429);
  const retryAfter = Number(lockedRes.headers.get('Retry-After'));
  assert.ok(retryAfter > 0, `Expected positive Retry-After header, got ${lockedRes.headers.get('Retry-After')}`);

  const auditCount = psql(`SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'ACCOUNT_LOCKED' AND target_resource = 'user:${USER_C_EMAIL}';`);
  assert.ok(Number(auditCount) >= 1, `Expected ACCOUNT_LOCKED audit log for ${USER_C_EMAIL}`);

  backendCLI(['unlock', '--all']);
});

await test('Emergency CLI reset-password preserves 2FA & revokes sessions', async () => {
  const out = backendCLI(['reset-password', '--user', USER_C_EMAIL, '--password-stdin'], `${USER_C_PASS_NEW}\n`);
  assert.match(out, /2FA status unchanged/i);

  const oldRes = await apiFetch('/auth/login', {
    method: 'POST',
    body: { email: USER_C_EMAIL, password: USER_C_PASS },
  });
  assert.equal(oldRes.status, 401);

  const newRes = await apiFetch('/auth/login', {
    method: 'POST',
    body: { email: USER_C_EMAIL, password: USER_C_PASS_NEW },
  });
  assert.equal(newRes.status, 200);
  const newData = await newRes.json();
  assert.equal(newData.requires_2fa, true, 'reset-password MUST preserve 2FA');

  const auditCount = psql(`SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'PASSWORD_RESET_CLI' AND actor_user_id = '${state.userCId}';`);
  assert.ok(Number(auditCount) >= 1);
});

await test('Emergency CLI reset-2fa clears 2FA, revokes sessions, next login forces mfa_setup_required', async () => {
  const out = backendCLI(['reset-2fa', '--user', USER_C_EMAIL]);
  assert.match(out, /2FA reset/i);

  const lRes = await apiFetch('/auth/login', {
    method: 'POST',
    body: { email: USER_C_EMAIL, password: USER_C_PASS_NEW },
  });
  assert.equal(lRes.status, 200);
  const lData = await lRes.json();
  assert.equal(lData.mfa_setup_required, true);
  assert.ok(lData.setup_token);

  const auditCount = psql(`SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'MFA_RESET_CLI' AND actor_user_id = '${state.userCId}';`);
  assert.ok(Number(auditCount) >= 1);

  // Re-enroll Account C so we can test PIN lockout cleanly without touching Admin
  const enrolled = await enroll2FAWithSetupToken(lData.setup_token, 'mobile');
  state.userCSecret = enrolled.secret;
  state.userCToken = enrolled.auth.access_token;
});

// 3. Mobile Bearer, CORS & Refresh Reuse Detection
await test('CORS reflects exact Capacitor origin (never *) and blocks evil origins', async () => {
  const okPre = await apiFetch('/capabilities', {
    method: 'OPTIONS',
    headers: {
      Origin: 'capacitor://localhost',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Authorization, Content-Type',
    },
  });
  assert.equal(okPre.status, 204);
  assert.equal(okPre.headers.get('access-control-allow-origin'), 'capacitor://localhost');
  assert.equal(okPre.headers.get('access-control-allow-credentials'), 'true');
  assert.notEqual(okPre.headers.get('access-control-allow-origin'), '*');

  const badPre = await apiFetch('/capabilities', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://evil.example',
      'Access-Control-Request-Method': 'POST',
    },
  });
  assert.equal(badPre.status, 403);
  assert.equal(badPre.headers.get('access-control-allow-origin'), null);

  const badGet = await apiFetch('/capabilities', {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(badGet.headers.get('access-control-allow-origin'), null);
});

await test('Mobile Bearer login returns refresh_token, rotates with Capacitor Origin, detects reuse, blocks evil Origin & enforces web CSRF', async () => {
  const mobileAuth = await loginWith2FA(ADMIN_EMAIL, ADMIN_PASS, state.adminSecret, {
    clientType: 'mobile',
    stepOffset: 1, // next 30s window to avoid collision with confirm
  });
  assert.ok(mobileAuth.access_token);
  assert.ok(mobileAuth.refresh_token, 'Mobile login must return refresh_token in JSON');

  // 1. Mobile cookie-less refresh WITH Origin: capacitor://localhost -> 200 & rotates token
  const r1 = await apiFetch('/auth/refresh', {
    method: 'POST',
    headers: { Origin: 'capacitor://localhost' },
    body: { refresh_token: mobileAuth.refresh_token, client_type: 'mobile' },
  });
  const r1Data = await readJson(r1);
  assert.equal(r1.status, 200, `Expected 200 on Capacitor refresh, got ${r1.status}: ${JSON.stringify(r1Data)}`);
  assert.ok(r1Data.access_token);
  assert.ok(r1Data.refresh_token);
  assert.notEqual(r1Data.refresh_token, mobileAuth.refresh_token);
  assert.equal(r1.headers.get('access-control-allow-origin'), 'capacitor://localhost');

  // 2. Mobile cookie-less refresh WITH evil Origin -> 403 CSRF_ORIGIN_MISMATCH
  const evilRef = await apiFetch('/auth/refresh', {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
    body: { refresh_token: r1Data.refresh_token, client_type: 'mobile' },
  });
  assert.equal(evilRef.status, 403);
  assert.equal((await evilRef.json()).error?.code, 'CSRF_ORIGIN_MISMATCH');

  // 3. Web cookie-based refresh WITHOUT X-CSRF-Token -> 403 CSRF_TOKEN_INVALID
  const webJar = new CookieJar();
  webJar.cookies.set('nexdrive_refresh', r1Data.refresh_token);
  const webNoCsrf = await apiFetch('/auth/refresh', {
    method: 'POST',
    jar: webJar,
    autoCsrf: false,
  });
  assert.equal(webNoCsrf.status, 403);
  assert.equal((await webNoCsrf.json()).error?.code, 'CSRF_TOKEN_INVALID');

  // 4. Reuse OLD rotated refresh token -> 401 TOKEN_REUSE_DETECTED & revokes family
  const reuse = await apiFetch('/auth/refresh', {
    method: 'POST',
    headers: { Origin: 'capacitor://localhost' },
    body: { refresh_token: mobileAuth.refresh_token, client_type: 'mobile' },
  });
  assert.equal(reuse.status, 401);
  const reuseData = await reuse.json();
  assert.equal(reuseData.error?.code, 'TOKEN_REUSE_DETECTED');

  // Verify the newly rotated token from the same family is NOW revoked too!
  const revokedRes = await apiFetch('/auth/refresh', {
    method: 'POST',
    body: { refresh_token: r1Data.refresh_token, client_type: 'mobile' },
  });
  assert.equal(revokedRes.status, 401);

  const auditCount = psql(`SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'TOKEN_REUSE_DETECTED' AND actor_user_id = '${state.adminUserId}';`);
  assert.ok(Number(auditCount) >= 1);

  // 5. Mobile cookie-less POST /auth/logout WITH Origin: capacitor://localhost + JSON { refresh_token } -> 200/204 & revokes session
  if (process.env.QA_RESET_RATE_LIMIT === '1') {
    execFileSync('docker', ['exec', `${COMPOSE_PROJECT}-redis-1`, 'sh', '-c', 'for k in $(redis-cli KEYS "nexdrive:rl:auth_2fa:*"); do redis-cli DEL "$k"; done']);
  }
  const mobileAuth2 = await loginWith2FA(ADMIN_EMAIL, ADMIN_PASS, state.adminSecret, {
    clientType: 'mobile',
    recoveryCode: state.adminRecoveryCodes[2],
  });
  const loRes = await apiFetch('/auth/logout', {
    method: 'POST',
    headers: { Origin: 'capacitor://localhost' },
    body: { refresh_token: mobileAuth2.refresh_token },
  });
  assert.ok(loRes.status === 200 || loRes.status === 204, `Expected 200/204 on mobile logout, got ${loRes.status}`);
  assert.equal(loRes.headers.get('access-control-allow-origin'), 'capacitor://localhost');

  const postLoRefresh = await apiFetch('/auth/refresh', {
    method: 'POST',
    headers: { Origin: 'capacitor://localhost' },
    body: { refresh_token: mobileAuth2.refresh_token, client_type: 'mobile' },
  });
  assert.equal(postLoRefresh.status, 401, 'Refresh token MUST fail after mobile logout');
});

await test('Mobile device registration & deletion (POST/DELETE /mobile/devices)', async () => {
  const reg = await apiFetch('/mobile/devices', {
    method: 'POST',
    token: state.adminToken,
    body: {
      platform: 'android',
      device_name: 'Pixel 9 QA',
      app_version: '1.0.0-qa',
      push_token: 'fcm-qa-token-12345',
    },
  });
  assert.equal(reg.status, 201);
  const dev = await reg.json();
  assert.equal(dev.platform, 'android');
  assert.ok(dev.id);

  const del = await apiFetch(`/mobile/devices/${dev.id}`, {
    method: 'DELETE',
    token: state.adminToken,
  });
  assert.equal(del.status, 204);
});

// 4. QR Login + 6-digit PIN + Anti-QRLJacking + Live SSE
await test('Security PIN requires Sudo Mode, then saves Argon2id hash', async () => {
  const noSudo = await apiFetch('/auth/pin', {
    method: 'POST',
    token: state.adminToken,
    body: { pin: PIN_CODE },
  });
  assert.equal(noSudo.status, 403);
  assert.equal((await noSudo.json()).error?.code, 'SUDO_REQUIRED');

  const sudo = await apiFetch('/auth/sudo', {
    method: 'POST',
    token: state.adminToken,
    body: { password: ADMIN_PASS },
  });
  assert.equal(sudo.status, 200);

  const setRes = await apiFetch('/auth/pin', {
    method: 'POST',
    token: state.adminToken,
    body: { pin: PIN_CODE },
  });
  assert.equal(setRes.status, 200);
  const st = await setRes.json();
  assert.equal(st.configured, true);
  assert.equal(st.locked, false);

  const storedHash = psql(`SELECT pin_hash FROM user_security_pins WHERE user_id = '${state.adminUserId}';`);
  assert.ok(storedHash.startsWith('$argon2id$'), `PIN must be Argon2id hashed, got: ${storedHash.slice(0, 20)}`);
});

await test('QR Login end-to-end: init -> SSE -> scan -> approve(PIN) -> anti-QRLJacking -> exchange -> replay fail', async () => {
  const initJar = new CookieJar();
  const initRes = await apiFetch('/auth/qr/init', { method: 'POST', jar: initJar });
  assert.equal(initRes.status, 200);
  const { challenge_id, qr_payload, expires_in } = await initRes.json();
  assert.ok(challenge_id);
  assert.ok(qr_payload.startsWith('nexdrive-qr://login?c='));
  assert.equal(expires_in, 120);
  assert.ok(initJar.get('nexdrive_qr_init') || initJar.get('__Host-nexdrive_qr_init'), 'Initiator cookie must be set');

  // SSE without initiator cookie MUST fail 403
  const noCookieSSE = await apiFetch(`/auth/qr/${challenge_id}/events`);
  assert.equal(noCookieSSE.status, 403);

  // Open live SSE stream with initiator cookie
  const sse = openSSE(`/auth/qr/${challenge_id}/events`, initJar);
  await new Promise((r) => setTimeout(r, 250));

  try {
    // Mobile scans QR
    const scanRes = await apiFetch('/auth/qr/scan', {
      method: 'POST',
      token: state.adminToken,
      body: { challenge_id },
    });
    assert.equal(scanRes.status, 200);
    const scanData = await scanRes.json();
    assert.equal(scanData.status, 'scanned');
    assert.equal(scanData.has_security_pin, true);

    const scannedEvt = await sse.waitForEvent('qr.scanned', 5000);
    assert.equal(scannedEvt.data.status, 'scanned');

    // Wrong PIN -> 401
    const badPin = await apiFetch('/auth/qr/approve', {
      method: 'POST',
      token: state.adminToken,
      body: { challenge_id, pin: '999999' },
    });
    assert.equal(badPin.status, 401);

    // Correct PIN -> approved + SSE emits exchange_code
    const okPin = await apiFetch('/auth/qr/approve', {
      method: 'POST',
      token: state.adminToken,
      body: { challenge_id, pin: PIN_CODE },
    });
    assert.equal(okPin.status, 200);

    const approvedEvt = await sse.waitForEvent('qr.approved', 5000);
    const exchangeCode = approvedEvt.data.exchange_code;
    assert.ok(exchangeCode, 'SSE qr.approved must include exchange_code');

    // Anti-QRLJacking: exchange WITHOUT initiator cookie MUST fail
    const hijackedRes = await apiFetch('/auth/qr/exchange', {
      method: 'POST',
      body: { challenge_id, exchange_code: exchangeCode, client_type: 'web' },
    });
    assert.ok(hijackedRes.status === 403 || hijackedRes.status === 401, `Expected 403/401 without cookie, got ${hijackedRes.status}`);

    // Exchange WITH initiator cookie -> succeeds & sets full browser session
    const exchRes = await apiFetch('/auth/qr/exchange', {
      method: 'POST',
      jar: initJar,
      body: { challenge_id, exchange_code: exchangeCode, client_type: 'web' },
    });
    assert.equal(exchRes.status, 200);
    const exchData = await exchRes.json();
    assert.ok(exchData.access_token);
    assert.equal(exchData.user.email, ADMIN_EMAIL);

    // Verify full session works
    const nodesRes = await apiFetch('/nodes', { jar: initJar });
    assert.equal(nodesRes.status, 200);

    // Replay same exchange_code -> MUST fail
    const replayRes = await apiFetch('/auth/qr/exchange', {
      method: 'POST',
      jar: initJar,
      body: { challenge_id, exchange_code: exchangeCode, client_type: 'web' },
    });
    assert.equal(replayRes.status, 401);

    const qrAudit = psql(`SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'LOGIN_SUCCESS' AND metadata_json->>'auth_method' = 'qr' AND actor_user_id = '${state.adminUserId}';`);
    assert.ok(Number(qrAudit) >= 1, 'Expected QR login success audit log');
  } finally {
    sse.close();
  }
});

await test('QR reject cancels challenge and emits live qr.rejected SSE event', async () => {
  const initJar = new CookieJar();
  const initRes = await apiFetch('/auth/qr/init', { method: 'POST', jar: initJar });
  const { challenge_id } = await initRes.json();
  const sse = openSSE(`/auth/qr/${challenge_id}/events`, initJar);
  await new Promise((r) => setTimeout(r, 250));
  try {
    const rejRes = await apiFetch('/auth/qr/reject', {
      method: 'POST',
      token: state.adminToken,
      body: { challenge_id },
    });
    assert.equal(rejRes.status, 200);
    const rejEvt = await sse.waitForEvent('qr.rejected', 5000);
    assert.equal(rejEvt.data.status, 'rejected');
  } finally {
    sse.close();
  }
});

await test('5 wrong Security PINs trigger 429 lockout and QR_PIN_LOCKED audit log', async () => {
  // Set PIN on Account C (via sudo)
  const sudo = await apiFetch('/auth/sudo', {
    method: 'POST',
    token: state.userCToken,
    body: { password: USER_C_PASS_NEW },
  });
  assert.equal(sudo.status, 200);
  const setPin = await apiFetch('/auth/pin', {
    method: 'POST',
    token: state.userCToken,
    body: { pin: '135790' },
  });
  assert.equal(setPin.status, 200);

  let lastRes;
  for (let i = 1; i <= 5; i++) {
    lastRes = await apiFetch('/auth/pin/verify', {
      method: 'POST',
      token: state.userCToken,
      body: { pin: '000000' },
    });
    if (i < 5) assert.equal(lastRes.status, 401, `PIN attempt ${i} expected 401, got ${lastRes.status}`);
  }
  assert.equal(lastRes.status, 429);
  assert.ok(Number(lastRes.headers.get('Retry-After')) > 0);

  const lockedAudit = psql(`SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'QR_PIN_LOCKED' AND actor_user_id = '${state.userCId}';`);
  assert.ok(Number(lockedAudit) >= 1, 'Expected QR_PIN_LOCKED audit log');
});

// 5. Multi-Account Browser Session Slots
await test('Multi-account browser session slots isolate Account A and Account B cleanly', async () => {
  if (process.env.QA_RESET_RATE_LIMIT === '1') {
    execFileSync('docker', ['exec', `${COMPOSE_PROJECT}-redis-1`, 'sh', '-c', 'for k in $(redis-cli KEYS "nexdrive:rl:auth_2fa:*"); do redis-cli DEL "$k"; done']);
  }
  const sharedJar = new CookieJar();
  await ensureCsrf(sharedJar);

  // Login Account A (Admin) using second single-use recovery code to avoid TOTP 30s window collision
  await loginWith2FA(ADMIN_EMAIL, ADMIN_PASS, state.adminSecret, { jar: sharedJar, recoveryCode: state.adminRecoveryCodes[1] });
  assert.ok(sharedJar.get('nexdrive_browser_id') || sharedJar.get('__Host-nexdrive_browser_id'));

  // Resolve Account A personal space_id
  const spacesRes = await apiFetch('/spaces', { jar: sharedJar });
  assert.equal(spacesRes.status, 200);
  const spacesData = await spacesRes.json();
  const adminSpaceId = spacesData.items?.[0]?.id;
  assert.ok(adminSpaceId, 'Admin must have a personal space');
  state.adminSpaceId = adminSpaceId;

  // Create private folder under Account A
  const mkRes = await apiFetch('/nodes/folder', {
    method: 'POST',
    jar: sharedJar,
    body: { space_id: adminSpaceId, name: state.adminFolderName },
  });
  assert.equal(mkRes.status, 201, `Create folder failed: ${mkRes.status}`);
  state.adminFolderId = (await mkRes.json()).id;

  // Login Account B in the SAME browser cookie jar using a single-use recovery code
  await loginWith2FA(USER_B_EMAIL, USER_B_PASS, state.userBSecret, { jar: sharedJar, recoveryCode: state.userBRecoveryCodes[0] });

  // List slots -> both A and B present
  const listRes = await apiFetch('/auth/browser-sessions', { jar: sharedJar });
  assert.equal(listRes.status, 200);
  const { items } = await listRes.json();
  assert.equal(items.length, 2, `Expected 2 browser slots, got ${items.length}`);
  const slotA = items.find((s) => s.user.email === ADMIN_EMAIL);
  const slotB = items.find((s) => s.user.email === USER_B_EMAIL);
  assert.ok(slotA && slotB);
  assert.equal(slotB.is_active, true);
  assert.equal(slotA.is_active, false);

  // Account B MUST NOT see Account A's folder
  const bNodesRes = await apiFetch('/nodes', { jar: sharedJar });
  assert.equal(bNodesRes.status, 200);
  const bNodes = await bNodesRes.json();
  assert.ok(!(bNodes.items || []).some((n) => n.id === state.adminFolderId), 'Account B saw Account A private folder!');
  const bGet = await apiFetch(`/nodes/${state.adminFolderId}`, { jar: sharedJar });
  assert.ok(bGet.status === 403 || bGet.status === 404, `Account B should not access Account A node, got ${bGet.status}`);

  // Switch back to Account A -> folder IS visible
  const swA = await apiFetch('/auth/browser-sessions/switch', {
    method: 'POST',
    jar: sharedJar,
    body: { slot_id: slotA.slot_id },
  });
  assert.equal(swA.status, 200);
  const aNodesRes = await apiFetch('/nodes', { jar: sharedJar });
  const aNodes = await aNodesRes.json();
  assert.ok((aNodes.items || []).some((n) => n.id === state.adminFolderId), 'Account A should see its own folder after switch');

  // Delete slot B -> revoked and removed
  const delB = await apiFetch(`/auth/browser-sessions/${slotB.slot_id}`, {
    method: 'DELETE',
    jar: sharedJar,
  });
  assert.equal(delB.status, 204);

  const listAfter = await apiFetch('/auth/browser-sessions', { jar: sharedJar });
  const afterItems = (await listAfter.json()).items;
  assert.equal(afterItems.length, 1);
  assert.equal(afterItems[0].user.email, ADMIN_EMAIL);
});

// 6. Phase 1-5 Zero-Regression Smoke Checks
await test('Phase 1-5 regression: chunked PNG upload, download, thumbnail, /convert/formats, /pdf/merge, health, Nginx headers', async () => {
  const healthRes = await apiFetch('/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.database, 'ok');
  assert.equal(health.redis, 'ok');

  // Check single security headers through Nginx (no duplicate headers)
  const rawXcto = healthRes.headers.get('x-content-type-options');
  assert.equal(rawXcto, 'nosniff', `Expected single 'nosniff' header, got: ${rawXcto}`);
  const rawXfo = healthRes.headers.get('x-frame-options');
  assert.equal(rawXfo, 'DENY', `Expected single 'DENY' header, got: ${rawXfo}`);

  // Chunked upload of tiny PNG
  const png = makeTinyPng();
  const initUp = await apiFetch('/uploads', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.adminSpaceId,
      parent_id: state.adminFolderId,
      filename: 'qa-phase6-pixel.png',
      total_size: png.length,
      mime_type: 'image/png',
    },
  });
  assert.equal(initUp.status, 201, `Upload init failed: ${initUp.status}`);
  const up = await initUp.json();
  assert.ok(up.id);

  const putChunk = await apiFetch(`/uploads/${up.id}/chunks/0`, {
    method: 'PUT',
    token: state.adminToken,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: png,
    rawBody: true,
  });
  assert.equal(putChunk.status, 200);

  const doneUp = await apiFetch(`/uploads/${up.id}/complete`, {
    method: 'POST',
    token: state.adminToken,
  });
  assert.equal(doneUp.status, 201, `Upload complete failed: ${doneUp.status}`);
  const node = await doneUp.json();
  assert.ok(node.id);

  // Download matches exact bytes
  const dl = await apiFetch(`/nodes/${node.id}/download`, { token: state.adminToken });
  assert.equal(dl.status, 200);
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  assert.ok(dlBuf.equals(png), 'Downloaded bytes mismatch uploaded PNG');

  // Thumbnail endpoint responds cleanly (200 image once worker completes, or wait briefly)
  let thumbOk = false;
  for (let i = 0; i < 12; i++) {
    const th = await apiFetch(`/nodes/${node.id}/thumbnail`, { token: state.adminToken });
    if (th.status === 200) {
      thumbOk = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(thumbOk, true, 'Thumbnail did not generate within 6s');

  // Converter formats endpoint
  const fmtRes = await apiFetch('/convert/formats', { token: state.adminToken });
  assert.equal(fmtRes.status, 200);
  const fmt = await fmtRes.json();
  assert.ok(fmt && typeof fmt === 'object');

  // PDF Studio endpoint validation (rejects empty merge cleanly with 400)
  const pdfRes = await apiFetch('/pdf/merge', {
    method: 'POST',
    token: state.adminToken,
    body: { node_ids: [] },
  });
  assert.ok(pdfRes.status >= 400 && pdfRes.status < 500, `Expected 4xx from /pdf/merge, got ${pdfRes.status}`);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  process.exit(1);
}
