import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8097').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;
const COMPOSE_PROJECT = process.env.COMPOSE_PROJECT || 'nexdrive-mfa-qa';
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
    this.lastSetCookieHeaders = [];
  }
  capture(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    this.lastSetCookieHeaders = setCookies;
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
  set(name, value) {
    this.cookies.set(name, value);
  }
  delete(name) {
    this.cookies.delete(name);
  }
  getRawSetCookie(namePrefix) {
    return this.lastSetCookieHeaders.find((h) => h.startsWith(namePrefix));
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
  if (body !== undefined && typeof body !== 'string') {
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

function currentStep() {
  return Math.floor(Date.now() / 1000 / 30);
}

async function waitForNextTOTPStep(prevStep) {
  while (currentStep() <= prevStep) {
    await new Promise((r) => setTimeout(r, 500));
  }
}

function parseMaxAge(setCookieHeader) {
  if (!setCookieHeader) return null;
  const m = setCookieHeader.match(/max-age=(-?\d+)/i);
  return m ? Number(m[1]) : null;
}

function assertApprox7DaysSeconds(maxAge, label) {
  const sevenDays = 7 * 86400;
  assert.ok(maxAge !== null, `${label}: Max-Age missing`);
  assert.ok(maxAge >= sevenDays - 120 && maxAge <= sevenDays + 120, `${label}: expected ~${sevenDays}s Max-Age, got ${maxAge}`);
}

function assertApprox7DaysFuture(isoStr, label) {
  assert.ok(typeof isoStr === 'string' && isoStr.length > 0, `${label}: missing expiry timestamp`);
  const diffSec = (new Date(isoStr).getTime() - Date.now()) / 1000;
  const sevenDays = 7 * 86400;
  assert.ok(diffSec >= sevenDays - 300 && diffSec <= sevenDays + 300, `${label}: expected ~7d future expiry, got ${Math.round(diffSec)}s`);
}

function psql(sql) {
  return execFileSync('docker', [
    'exec', POSTGRES_CONTAINER,
    'psql', '-U', PG_USER, '-d', PG_DB, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql,
  ], { encoding: 'utf8' }).trim();
}

async function enrollMandatory2FA(email, password, { clientType = 'web', trustDevice = true, deviceName = 'QA Browser', jar = null } = {}) {
  const useJar = clientType === 'web' ? (jar || new CookieJar()) : null;
  if (useJar) await ensureCsrf(useJar);

  const loginRes = await apiFetch('/auth/login', {
    method: 'POST',
    jar: useJar,
    body: { email, password, client_type: clientType },
  });
  const loginData = await readJson(loginRes);
  assert.equal(loginRes.status, 200, `Login for ${email} failed: ${loginRes.status} ${JSON.stringify(loginData)}`);
  assert.equal(loginData.mfa_setup_required, true, `Expected mfa_setup_required for ${email}`);
  assert.ok(loginData.setup_token, 'Expected setup_token');

  const setupRes = await apiFetch('/auth/2fa/setup', {
    method: 'POST',
    token: loginData.setup_token,
  });
  const setupData = await readJson(setupRes);
  assert.equal(setupRes.status, 200, `2fa/setup failed: ${setupRes.status} ${JSON.stringify(setupData)}`);
  assert.ok(setupData.secret, 'Expected TOTP secret');

  const code = generateTOTP(setupData.secret);
  const confirmStep = currentStep();
  const confirmRes = await apiFetch('/auth/2fa/confirm', {
    method: 'POST',
    token: loginData.setup_token,
    jar: useJar,
    body: {
      code,
      client_type: clientType,
      trust_device: trustDevice,
      device_name: deviceName,
    },
  });
  const confirmData = await readJson(confirmRes);
  assert.equal(confirmRes.status, 200, `2fa/confirm failed: ${confirmRes.status} ${JSON.stringify(confirmData)}`);
  assert.equal(confirmData.enabled, true, 'Expected enabled: true');
  assert.ok(Array.isArray(confirmData.recovery_codes) && confirmData.recovery_codes.length >= 8, 'Expected recovery_codes');
  assert.ok(confirmData.auth?.access_token, 'Expected promoted access_token');

  return {
    secret: setupData.secret,
    recoveryCodes: confirmData.recovery_codes,
    auth: confirmData.auth,
    jar: useJar,
    lastStep: confirmStep,
    user: confirmData.auth.user,
    rawTrustCookie: useJar ? useJar.getRawSetCookie('nexdrive_mfa_trust=') : null,
  };
}

async function createUserViaAdmin(adminToken, email, name, password) {
  const res = await apiFetch('/admin/users', {
    method: 'POST',
    token: adminToken,
    body: { email, name, password, role: 'user' },
  });
  const data = await readJson(res);
  assert.equal(res.status, 201, `Create user ${email} failed: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

const PASS = 'NexDriveQA!2026#Secure';
const NEW_PASS = 'NexDriveQA!2026#Rotated';

const state = {
  adminA: null,
  userB: null,
  userC: null,
};

async function main() {
  console.log(`\nNexDrive Phase 7 E2E MFA Trust & Biometric QA`);
  console.log(`Target: ${BASE_URL} | Postgres: ${POSTGRES_CONTAINER}\n`);

  // Pre-check capabilities
  await test('Pre-check: /api/v1/capabilities returns mfa_trust_days = 7', async () => {
    const res = await fetch(`${API_BASE}/capabilities`);
    assert.equal(res.status, 200);
    const caps = await readJson(res);
    assert.equal(caps.mfa_trust_days, 7, `Expected mfa_trust_days=7, got ${JSON.stringify(caps)}`);
    assert.equal(caps.require_2fa_all_users, true);
    assert.equal(caps.mobile_api_enabled, true);
  });

  // Scenario 1: 2FA setup emits 7-day trust (web cookie + mobile token)
  await test('Scenario 1: Setup admin + mandatory TOTP emits 7-day web trust cookie & mobile mfa_trust_token', async () => {
    const webJar = new CookieJar();
    await ensureCsrf(webJar);

    const setupRes = await apiFetch('/setup', {
      method: 'POST',
      jar: webJar,
      body: {
        email: 'admin-a@nexdrive.test',
        name: 'Admin A',
        password: PASS,
      },
    });
    const setupBody = await readJson(setupRes);
    assert.equal(setupRes.status, 201, `POST /setup failed: ${setupRes.status} ${JSON.stringify(setupBody)}`);
    assert.equal(setupBody.mfa_setup_required, true, 'Expected mandatory 2FA on /setup');

    const tfaStartRes = await apiFetch('/auth/2fa/setup', {
      method: 'POST',
      token: setupBody.setup_token,
    });
    const tfaStart = await readJson(tfaStartRes);
    assert.equal(tfaStartRes.status, 200);
    assert.ok(tfaStart.secret);

    const confirmRes = await apiFetch('/auth/2fa/confirm', {
      method: 'POST',
      token: setupBody.setup_token,
      jar: webJar,
      body: {
        code: generateTOTP(tfaStart.secret),
        trust_device: true,
        device_name: 'QA Desktop Web',
      },
    });
    const confirmBody = await readJson(confirmRes);
    assert.equal(confirmRes.status, 200, `2fa/confirm failed: ${confirmRes.status} ${JSON.stringify(confirmBody)}`);
    assert.equal(confirmBody.enabled, true);
    assert.ok(confirmBody.auth?.access_token);
    assert.equal(confirmBody.auth?.mfa_verified, true);
    assert.equal(confirmBody.auth?.mfa_trust_token, undefined, 'Web confirm must NOT leak mfa_trust_token in JSON');

    const trustHeader = webJar.getRawSetCookie('nexdrive_mfa_trust=');
    assert.ok(trustHeader, `Missing nexdrive_mfa_trust Set-Cookie header. Got: ${JSON.stringify(webJar.lastSetCookieHeaders)}`);
    assert.match(trustHeader, /HttpOnly/i, 'Trust cookie must be HttpOnly');
    assertApprox7DaysSeconds(parseMaxAge(trustHeader), 'web trust cookie');

    // List trusted devices and assert is_current: true
    const listRes = await apiFetch('/auth/mfa-trusted-devices', { jar: webJar });
    const listBody = await readJson(listRes);
    assert.equal(listRes.status, 200, `List trusted devices failed: ${listRes.status} ${JSON.stringify(listBody)}`);
    assert.equal(listBody.items.length, 1);
    assert.equal(listBody.items[0].is_current, true);
    assert.equal(listBody.items[0].client_type, 'web');
    assert.equal(listBody.items[0].device_name, 'QA Desktop Web');

    // Mobile 2FA verify with trust_device: true emits mfa_trust_token + ~7d mfa_trust_expires_at
    const mobLoginRes = await apiFetch('/auth/login', {
      method: 'POST',
      body: { email: 'admin-a@nexdrive.test', password: PASS, client_type: 'mobile' },
    });
    const mobChal = await readJson(mobLoginRes);
    assert.equal(mobLoginRes.status, 200);
    assert.equal(mobChal.requires_2fa, true);

    const mobVerifyRes = await apiFetch('/auth/2fa/verify', {
      method: 'POST',
      body: {
        challenge_token: mobChal.challenge_token,
        recovery_code: confirmBody.recovery_codes[0],
        client_type: 'mobile',
        trust_device: true,
        device_name: 'Pixel QA',
      },
    });
    const mobAuth = await readJson(mobVerifyRes);
    assert.equal(mobVerifyRes.status, 200, `Mobile 2fa/verify failed: ${mobVerifyRes.status} ${JSON.stringify(mobAuth)}`);
    assert.ok(mobAuth.mfa_trust_token && mobAuth.mfa_trust_token.length >= 32, 'Expected mobile mfa_trust_token');
    assertApprox7DaysFuture(mobAuth.mfa_trust_expires_at, 'mobile mfa_trust_expires_at');

    state.adminA = {
      id: confirmBody.auth.user.id,
      email: 'admin-a@nexdrive.test',
      password: PASS,
      secret: tfaStart.secret,
      recoveryCodes: confirmBody.recovery_codes.slice(1),
      webJar,
      webDeviceId: listBody.items[0].id,
      webTrustCookieVal: webJar.get('nexdrive_mfa_trust'),
      mobileAccessToken: mobAuth.access_token,
      mobileRefreshToken: mobAuth.refresh_token,
      mobileTrustToken: mobAuth.mfa_trust_token,
    };

    // Provision User B and User C using Admin A while we have an active token
    const bRec = await createUserViaAdmin(mobAuth.access_token, 'user-b@nexdrive.test', 'User B', PASS);
    const cRec = await createUserViaAdmin(mobAuth.access_token, 'user-c@nexdrive.test', 'User C', PASS);
    state.userB = { id: bRec.id, email: 'user-b@nexdrive.test', password: PASS };
    state.userC = { id: cRec.id, email: 'user-c@nexdrive.test', password: PASS };
  });

  // Scenario 2: Web logout + re-login skips TOTP
  await test('Scenario 2: Web logout preserves nexdrive_mfa_trust and re-login skips TOTP directly', async () => {
    const { webJar, email, password, webTrustCookieVal } = state.adminA;
    await ensureCsrf(webJar);

    const logoutRes = await apiFetch('/auth/logout', { method: 'POST', jar: webJar });
    assert.ok(logoutRes.status === 204 || logoutRes.status === 200, `Unexpected logout status: ${logoutRes.status}`);

    // Verify nexdrive_mfa_trust was NOT cleared in Set-Cookie headers
    const trustClearHeader = webJar.lastSetCookieHeaders.find((h) => h.startsWith('nexdrive_mfa_trust='));
    assert.equal(trustClearHeader, undefined, `Logout must NOT send clearing Set-Cookie for nexdrive_mfa_trust, got: ${trustClearHeader}`);
    assert.equal(webJar.get('nexdrive_mfa_trust'), webTrustCookieVal, 'Trust cookie must remain in jar after logout');

    // Re-login with password + retained trust cookie
    const reloginRes = await apiFetch('/auth/login', {
      method: 'POST',
      jar: webJar,
      body: { email, password, client_type: 'web' },
    });
    const reloginBody = await readJson(reloginRes);
    assert.equal(reloginRes.status, 200, `Re-login failed: ${reloginRes.status} ${JSON.stringify(reloginBody)}`);
    assert.equal(reloginBody.requires_2fa, undefined, 'Trusted device re-login must NOT require 2FA');
    assert.ok(reloginBody.access_token, 'Expected full session access_token');
    assert.equal(reloginBody.mfa_verified, true, 'Expected mfa_verified: true');
    assertApprox7DaysFuture(reloginBody.mfa_trust_expires_at, 're-login mfa_trust_expires_at');
  });

  // Scenario 3: trust_device: false does NOT bypass TOTP
  await test('Scenario 3: 2FA verify with trust_device: false issues NO cookie and next login requires TOTP', async () => {
    const jar = new CookieJar();
    await ensureCsrf(jar);

    const login1 = await apiFetch('/auth/login', {
      method: 'POST',
      jar,
      body: { email: state.adminA.email, password: state.adminA.password, client_type: 'web' },
    });
    const chal1 = await readJson(login1);
    assert.equal(login1.status, 200);
    assert.equal(chal1.requires_2fa, true, 'Fresh jar without trust cookie must require 2FA');

    const verifyRes = await apiFetch('/auth/2fa/verify', {
      method: 'POST',
      jar,
      body: {
        challenge_token: chal1.challenge_token,
        recovery_code: state.adminA.recoveryCodes.shift(),
        trust_device: false,
      },
    });
    const verifyBody = await readJson(verifyRes);
    assert.equal(verifyRes.status, 200, `2fa/verify trust_device=false failed: ${verifyRes.status} ${JSON.stringify(verifyBody)}`);
    assert.ok(verifyBody.access_token);
    assert.equal(jar.getRawSetCookie('nexdrive_mfa_trust='), undefined, 'Must NOT emit nexdrive_mfa_trust when trust_device=false');
    assert.equal(jar.get('nexdrive_mfa_trust'), undefined);

    await apiFetch('/auth/logout', { method: 'POST', jar });

    const login2 = await apiFetch('/auth/login', {
      method: 'POST',
      jar,
      body: { email: state.adminA.email, password: state.adminA.password, client_type: 'web' },
    });
    const chal2 = await readJson(login2);
    assert.equal(login2.status, 200);
    assert.equal(chal2.requires_2fa, true, 'Next login after trust_device=false must require 2FA again');
  });

  // Scenario 4: Revoking trusted device forces TOTP again
  await test('Scenario 4: Revoking current trusted device forces TOTP on next password login', async () => {
    const { webJar, webDeviceId, email, password, webTrustCookieVal } = state.adminA;

    const delRes = await apiFetch(`/auth/mfa-trusted-devices/${webDeviceId}`, {
      method: 'DELETE',
      jar: webJar,
    });
    assert.equal(delRes.status, 204, `Revoke trusted device failed: ${delRes.status}`);

    // Test with a jar that stubbornly still sends the OLD cookie (simulating attacker/replay)
    const replayJar = new CookieJar();
    await ensureCsrf(replayJar);
    replayJar.set('nexdrive_mfa_trust', webTrustCookieVal);

    const loginRes = await apiFetch('/auth/login', {
      method: 'POST',
      jar: replayJar,
      body: { email, password, client_type: 'web' },
    });
    const body = await readJson(loginRes);
    assert.equal(loginRes.status, 200);
    assert.equal(body.requires_2fa, true, 'Revoked trust cookie MUST force 2FA challenge');
  });

  // Scenario 6 (before Scenario 5 so User B exercises full mobile biometric enroll + 7d trust login!)
  await test('Scenario 6: Mobile biometric enroll + logout + pure-mobile biometric login (7-day trust)', async () => {
    // Enroll User B on web (emits 7-day web trust cookie)
    const bWeb = await enrollMandatory2FA(state.userB.email, state.userB.password, {
      clientType: 'web',
      trustDevice: true,
      deviceName: 'User B Web',
    });

    // Also obtain mobile 7-day trust token for User B using recovery code
    const mLoginRes = await apiFetch('/auth/login', {
      method: 'POST',
      body: { email: state.userB.email, password: state.userB.password, client_type: 'mobile' },
    });
    const mChal = await readJson(mLoginRes);
    assert.equal(mChal.requires_2fa, true);

    const mVerifyRes = await apiFetch('/auth/2fa/verify', {
      method: 'POST',
      body: {
        challenge_token: mChal.challenge_token,
        recovery_code: bWeb.recoveryCodes.shift(),
        client_type: 'mobile',
        trust_device: true,
        device_name: 'Pixel QA',
      },
    });
    const mAuth = await readJson(mVerifyRes);
    assert.equal(mVerifyRes.status, 200);
    assert.ok(mAuth.mfa_trust_token);

    // Enroll biometric credential on mobile
    const bioEnrollRes = await apiFetch('/auth/biometric/enroll', {
      method: 'POST',
      token: mAuth.access_token,
      body: { device_name: 'Pixel QA', platform: 'android' },
    });
    const bioEnroll = await readJson(bioEnrollRes);
    assert.equal(bioEnrollRes.status, 201, `Biometric enroll failed: ${bioEnrollRes.status} ${JSON.stringify(bioEnroll)}`);
    assert.ok(bioEnroll.biometric_token && bioEnroll.biometric_token.length >= 32);
    assert.equal(bioEnroll.device_name, 'Pixel QA');
    assert.equal(bioEnroll.platform, 'android');

    // List biometric credentials
    const bioListRes = await apiFetch('/auth/biometric', { token: mAuth.access_token });
    const bioList = await readJson(bioListRes);
    assert.equal(bioListRes.status, 200);
    assert.equal(bioList.items.length, 1);
    assert.equal(bioList.items[0].id, bioEnroll.id);

    // Logout mobile session (pure mobile, no CSRF/cookies)
    const logoutRes = await apiFetch('/auth/logout', {
      method: 'POST',
      body: { refresh_token: mAuth.refresh_token },
    });
    assert.ok(logoutRes.status === 204 || logoutRes.status === 200);

    // Pure mobile biometric login with X-MFA-Trust-Token (no cookies, no CSRF header)
    const bioLoginRes = await apiFetch('/auth/biometric/login', {
      method: 'POST',
      headers: { 'X-MFA-Trust-Token': mAuth.mfa_trust_token },
      body: { biometric_token: bioEnroll.biometric_token, client_type: 'mobile' },
    });
    const bioAuth = await readJson(bioLoginRes);
    assert.equal(bioLoginRes.status, 200, `Biometric login failed: ${bioLoginRes.status} ${JSON.stringify(bioAuth)}`);
    assert.equal(bioAuth.requires_2fa, undefined, 'Biometric + valid 7d trust token must skip 2FA');
    assert.ok(bioAuth.access_token, 'Expected access_token');
    assert.equal(bioAuth.auth_method, 'biometric');
    assert.equal(bioAuth.mfa_verified, true);
    assertApprox7DaysFuture(bioAuth.mfa_trust_expires_at, 'biometric login mfa_trust_expires_at');

    Object.assign(state.userB, {
      secret: bWeb.secret,
      recoveryCodes: bWeb.recoveryCodes,
      webJar: bWeb.jar,
      webTrustCookieVal: bWeb.jar.get('nexdrive_mfa_trust'),
      mobileAccessToken: bioAuth.access_token,
      mobileRefreshToken: bioAuth.refresh_token,
      mobileTrustToken: mAuth.mfa_trust_token,
      biometricId: bioEnroll.id,
      biometricToken: bioEnroll.biometric_token,
    });
  });

  // Scenario 5: Simulated 7-day expiry forces TOTP on BOTH password & biometric login
  await test('Scenario 5: Simulated 7-day expiry forces TOTP on BOTH password & biometric login, then re-issues new trust', async () => {
    const b = state.userB;
    const updated = psql(`UPDATE trusted_mfa_devices SET expires_at = NOW() - INTERVAL '1 minute' WHERE user_id = '${b.id}' AND revoked_at IS NULL;`);
    assert.match(updated, /UPDATE \d+/, `Expected SQL update, got: ${updated}`);

    // Password login with old web cookie -> requires_2fa: true
    const pwRes = await apiFetch('/auth/login', {
      method: 'POST',
      jar: b.webJar,
      body: { email: b.email, password: b.password, client_type: 'web' },
    });
    const pwBody = await readJson(pwRes);
    assert.equal(pwRes.status, 200);
    assert.equal(pwBody.requires_2fa, true, 'Expired web trust cookie MUST require 2FA');

    // Biometric login with old mobile X-MFA-Trust-Token -> requires_2fa: true
    const bioRes = await apiFetch('/auth/biometric/login', {
      method: 'POST',
      headers: { 'X-MFA-Trust-Token': b.mobileTrustToken },
      body: { biometric_token: b.biometricToken, client_type: 'mobile' },
    });
    const bioBody = await readJson(bioRes);
    assert.equal(bioRes.status, 200);
    assert.equal(bioBody.requires_2fa, true, 'Expired mobile trust token MUST require 2FA on biometric login');

    // Complete 2FA verify with trust_device: true -> new ~7d mfa_trust_token issued
    const verifyRes = await apiFetch('/auth/2fa/verify', {
      method: 'POST',
      body: {
        challenge_token: bioBody.challenge_token,
        recovery_code: b.recoveryCodes.shift(),
        client_type: 'mobile',
        trust_device: true,
        device_name: 'Pixel QA Renewed',
      },
    });
    const newAuth = await readJson(verifyRes);
    assert.equal(verifyRes.status, 200, `Renewal 2fa/verify failed: ${verifyRes.status} ${JSON.stringify(newAuth)}`);
    assert.ok(newAuth.mfa_trust_token && newAuth.mfa_trust_token !== b.mobileTrustToken, 'Expected NEW mfa_trust_token');
    assertApprox7DaysFuture(newAuth.mfa_trust_expires_at, 'renewed mobile mfa_trust_expires_at');

    // Subsequent biometric login with NEW trust token skips TOTP again
    const retryBioRes = await apiFetch('/auth/biometric/login', {
      method: 'POST',
      headers: { 'X-MFA-Trust-Token': newAuth.mfa_trust_token },
      body: { biometric_token: b.biometricToken, client_type: 'mobile' },
    });
    const retryBioBody = await readJson(retryBioRes);
    assert.equal(retryBioRes.status, 200);
    assert.equal(retryBioBody.requires_2fa, undefined, 'Renewed trust token must skip TOTP');
    assert.equal(retryBioBody.auth_method, 'biometric');
    assert.equal(retryBioBody.mfa_verified, true);
    b.mobileTrustToken = newAuth.mfa_trust_token;
  });

  // Scenario 7: Negative security checks
  await test('Scenario 7a: Invalid biometric_token returns 401 INVALID_BIOMETRIC_TOKEN', async () => {
    const res = await apiFetch('/auth/biometric/login', {
      method: 'POST',
      body: { biometric_token: 'invalid_token_' + crypto.randomBytes(24).toString('base64url'), client_type: 'mobile' },
    });
    const body = await readJson(res);
    assert.equal(res.status, 401, `Expected 401, got ${res.status} ${JSON.stringify(body)}`);
    assert.equal(body.error?.code || body.code, 'INVALID_BIOMETRIC_TOKEN');
  });

  await test('Scenario 7b: Cross-user X-MFA-Trust-Token is ignored and forces TOTP', async () => {
    // Send User B's VALID trust token with Admin A's password login
    const pwRes = await apiFetch('/auth/login', {
      method: 'POST',
      headers: { 'X-MFA-Trust-Token': state.userB.mobileTrustToken },
      body: { email: state.adminA.email, password: state.adminA.password, client_type: 'mobile' },
    });
    const pwBody = await readJson(pwRes);
    assert.equal(pwRes.status, 200);
    assert.equal(pwBody.requires_2fa, true, 'Cross-user trust token MUST be ignored on password login');

    // Send Admin A's valid mobile trust token with User B's biometric login
    const bioRes = await apiFetch('/auth/biometric/login', {
      method: 'POST',
      headers: { 'X-MFA-Trust-Token': state.adminA.mobileTrustToken },
      body: { biometric_token: state.userB.biometricToken, client_type: 'mobile' },
    });
    const bioBody = await readJson(bioRes);
    assert.equal(bioRes.status, 200);
    assert.equal(bioBody.requires_2fa, true, 'Cross-user trust token MUST be ignored on biometric login');
  });

  await test('Scenario 7c: Revoked biometric_token returns 401 INVALID_BIOMETRIC_TOKEN', async () => {
    const tempBioRes = await apiFetch('/auth/biometric/enroll', {
      method: 'POST',
      token: state.userB.mobileAccessToken,
      body: { device_name: 'Temp Revoke Phone', platform: 'ios' },
    });
    const tempBio = await readJson(tempBioRes);
    assert.equal(tempBioRes.status, 201);

    const delRes = await apiFetch(`/auth/biometric/${tempBio.id}`, {
      method: 'DELETE',
      token: state.userB.mobileAccessToken,
    });
    assert.equal(delRes.status, 204);

    const loginRes = await apiFetch('/auth/biometric/login', {
      method: 'POST',
      headers: { 'X-MFA-Trust-Token': state.userB.mobileTrustToken },
      body: { biometric_token: tempBio.biometric_token, client_type: 'mobile' },
    });
    const body = await readJson(loginRes);
    assert.equal(loginRes.status, 401);
    assert.equal(body.error?.code || body.code, 'INVALID_BIOMETRIC_TOKEN');
  });

  await test('Scenario 7d: 2FA rotate revokes all trusted_mfa_devices and forces TOTP on next login', async () => {
    const cWeb = await enrollMandatory2FA(state.userC.email, state.userC.password, {
      clientType: 'web',
      trustDevice: true,
      deviceName: 'User C Web',
    });
    state.userC.secret = cWeb.secret;
    state.userC.webJar = cWeb.jar;
    state.userC.webTrustCookieVal = cWeb.jar.get('nexdrive_mfa_trust');

    // Enroll biometric for User C too (so we can verify password reset revokes both in 7e)
    const bioRes = await apiFetch('/auth/biometric/enroll', {
      method: 'POST',
      token: cWeb.auth.access_token,
      body: { device_name: 'User C Phone', platform: 'android' },
    });
    const bio = await readJson(bioRes);
    assert.equal(bioRes.status, 201);
    state.userC.biometricToken = bio.biometric_token;

    // Activate sudo via password (doesn't consume TOTP step)
    const sudoRes = await apiFetch('/auth/sudo', {
      method: 'POST',
      jar: cWeb.jar,
      body: { password: state.userC.password },
    });
    assert.equal(sudoRes.status, 200, `Sudo failed: ${sudoRes.status}`);

    // Start 2FA rotation
    const startRes = await apiFetch('/auth/2fa/rotate/start', {
      method: 'POST',
      jar: cWeb.jar,
    });
    const startData = await readJson(startRes);
    assert.equal(startRes.status, 200, `Rotate start failed: ${startRes.status} ${JSON.stringify(startData)}`);
    assert.ok(startData.secret);

    // Wait for next TOTP step so anti-replay accepts current_code from old secret
    await waitForNextTOTPStep(cWeb.lastStep);

    const rotConfirmRes = await apiFetch('/auth/2fa/rotate/confirm', {
      method: 'POST',
      jar: cWeb.jar,
      body: {
        current_code: generateTOTP(cWeb.secret),
        new_code: generateTOTP(startData.secret),
      },
    });
    const rotData = await readJson(rotConfirmRes);
    assert.equal(rotConfirmRes.status, 200, `Rotate confirm failed: ${rotConfirmRes.status} ${JSON.stringify(rotData)}`);
    assert.equal(rotData.rotated, true);

    const activeCount = psql(`SELECT COUNT(*) FROM trusted_mfa_devices WHERE user_id = '${state.userC.id}' AND revoked_at IS NULL;`);
    assert.equal(activeCount, '0', `Expected 0 active trusted_mfa_devices after 2FA rotation, got ${activeCount}`);

    // Next login with old trust cookie MUST require TOTP
    const replayJar = new CookieJar();
    await ensureCsrf(replayJar);
    replayJar.set('nexdrive_mfa_trust', state.userC.webTrustCookieVal);

    const reloginRes = await apiFetch('/auth/login', {
      method: 'POST',
      jar: replayJar,
      body: { email: state.userC.email, password: state.userC.password, client_type: 'web' },
    });
    const reloginBody = await readJson(reloginRes);
    assert.equal(reloginRes.status, 200);
    assert.equal(reloginBody.requires_2fa, true, '2FA rotate MUST revoke trust and force TOTP');

    state.userC.secret = startData.secret;
    state.userC.recoveryCodes = rotData.recovery_codes;
  });

  await test('Scenario 7e: Password reset revokes BOTH trusted_mfa_devices AND biometric_login_credentials', async () => {
    const c = state.userC;
    // Re-establish a trusted device for User C via recovery code
    const loginRes = await apiFetch('/auth/login', {
      method: 'POST',
      jar: c.webJar,
      body: { email: c.email, password: c.password, client_type: 'web' },
    });
    const chal = await readJson(loginRes);
    assert.equal(chal.requires_2fa, true);

    const verifyRes = await apiFetch('/auth/2fa/verify', {
      method: 'POST',
      jar: c.webJar,
      body: {
        challenge_token: chal.challenge_token,
        recovery_code: c.recoveryCodes.shift(),
        trust_device: true,
        device_name: 'User C Pre-Reset Web',
      },
    });
    assert.equal(verifyRes.status, 200);

    const preTrust = psql(`SELECT COUNT(*) FROM trusted_mfa_devices WHERE user_id = '${c.id}' AND revoked_at IS NULL;`);
    const preBio = psql(`SELECT COUNT(*) FROM biometric_login_credentials WHERE user_id = '${c.id}' AND revoked_at IS NULL;`);
    assert.equal(preTrust, '1', 'Expected 1 active trust device before password reset');
    assert.equal(preBio, '1', 'Expected 1 active biometric credential before password reset');

    // Insert password_reset_tokens record (SMTP is unconfigured in QA stack)
    const rawResetToken = crypto.randomBytes(32).toString('base64url');
    const resetHash = crypto.createHash('sha256').update(rawResetToken).digest('hex');
    psql(`INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ('${c.id}', '${resetHash}', NOW() + INTERVAL '30 minutes');`);

    const resetRes = await apiFetch('/auth/password/reset', {
      method: 'POST',
      body: { token: rawResetToken, new_password: NEW_PASS },
    });
    assert.equal(resetRes.status, 204, `Password reset failed: ${resetRes.status}`);

    const postTrust = psql(`SELECT COUNT(*) FROM trusted_mfa_devices WHERE user_id = '${c.id}' AND revoked_at IS NULL;`);
    const postBio = psql(`SELECT COUNT(*) FROM biometric_login_credentials WHERE user_id = '${c.id}' AND revoked_at IS NULL;`);
    assert.equal(postTrust, '0', `Expected 0 active trusted_mfa_devices after password reset, got ${postTrust}`);
    assert.equal(postBio, '0', `Expected 0 active biometric_login_credentials after password reset, got ${postBio}`);

    // Verify biometric login now fails with 401 INVALID_BIOMETRIC_TOKEN
    const bioRes = await apiFetch('/auth/biometric/login', {
      method: 'POST',
      body: { biometric_token: c.biometricToken, client_type: 'mobile' },
    });
    const bioBody = await readJson(bioRes);
    assert.equal(bioRes.status, 401);
    assert.equal(bioBody.error?.code || bioBody.code, 'INVALID_BIOMETRIC_TOKEN');

    // Verify password login with new password requires TOTP (old trust cookie revoked)
    const pwRes = await apiFetch('/auth/login', {
      method: 'POST',
      jar: c.webJar,
      body: { email: c.email, password: NEW_PASS, client_type: 'web' },
    });
    const pwBody = await readJson(pwRes);
    assert.equal(pwRes.status, 200);
    assert.equal(pwBody.requires_2fa, true, 'Password reset must revoke trusted devices and require TOTP');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})\n`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
