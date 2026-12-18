import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BASE_URL = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;

// ---------------------------------------------------------------------------
// Test Runner & Helpers
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  const start = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name} (${Date.now() - start}ms)`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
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
    if (this.cookies.size === 0) return '';
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  get(name) {
    return this.cookies.get(name);
  }
  set(name, val) {
    this.cookies.set(name, val);
  }
}

async function apiFetch(path, opts = {}) {
  const {
    method = 'GET',
    token,
    publicToken,
    jar,
    autoCsrf = true,
    headers: extraHeaders = {},
    body,
    rawBody = false,
  } = opts;

  const headers = new Headers(extraHeaders);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (publicToken) headers.set('X-Public-Token', publicToken);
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
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    payload = JSON.stringify(body);
  }

  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  const res = await fetch(url, { method, headers, body: payload });
  if (jar) jar.capture(res);
  return res;
}

async function apiJson(path, opts = {}) {
  const res = await apiFetch(path, opts);
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { res, status: res.status, json, text };
}

function psqlQuery(sql) {
  return execFileSync(
    'docker',
    ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'nexdrive', '-d', 'nexdrive', '-Atc', sql],
    { encoding: 'utf8' }
  ).trim();
}

function dockerComposeExec(service, args) {
  return execFileSync(
    'docker',
    ['compose', 'exec', '-T', service, ...args],
    { encoding: 'utf8' }
  ).trim();
}

function clearRateLimitBucket() {
  const keys = dockerComposeExec('redis', ['redis-cli', '--raw', 'KEYS', 'nexdrive:rl:*'])
    .split(/\r?\n/)
    .map((k) => k.trim())
    .filter(Boolean);
  if (keys.length > 0) {
    dockerComposeExec('redis', ['redis-cli', 'DEL', ...keys]);
  }
}

// ---------------------------------------------------------------------------
// RFC 6238 TOTP Generator (Base32 + HMAC-SHA1)
// ---------------------------------------------------------------------------

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = input.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid base32 char: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTOTPAtStep(secret, step) {
  const key = base32Decode(secret);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step), 0);
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeInt % 1000000).padStart(6, '0');
}

function currentTOTPStep() {
  return Math.floor(Date.now() / 1000 / 30);
}

// ---------------------------------------------------------------------------
// Valid Binary & Upload Helpers
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(width = 64, height = 64) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const px = y * stride + 1 + x * 4;
      raw[px] = (x * 4) & 0xff;
      raw[px + 1] = (y * 4) & 0xff;
      raw[px + 2] = 160;
      raw[px + 3] = 255;
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeMinimalPdf() {
  const body =
    '%PDF-1.4\n' +
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >> endobj\n';
  const xrefOffset = body.length;
  const xref =
    'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
    `trailer << /Size 4 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref, 'ascii');
}

async function uploadBuffer({ token, spaceId, filename, mimeType, buffer }) {
  const init = await apiJson('/uploads', {
    method: 'POST',
    token,
    body: {
      space_id: spaceId,
      parent_id: null,
      relative_path: '',
      filename,
      mime_type: mimeType,
      total_size: buffer.length,
      chunk_size: Math.max(1, buffer.length),
      conflict_strategy: 'rename',
    },
  });
  assert.equal(init.status, 201, `Upload init failed: ${init.status} ${init.text}`);
  const sess = init.json;
  const put = await apiJson(`/uploads/${sess.id}/chunks/0`, {
    method: 'PUT',
    token,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buffer,
    rawBody: true,
  });
  assert.equal(put.status, 200, `Chunk put failed: ${put.status} ${put.text}`);
  const comp = await apiJson(`/uploads/${sess.id}/complete`, { method: 'POST', token });
  assert.equal(comp.status, 201, `Upload complete failed: ${comp.status} ${comp.text}`);
  return comp.json;
}

// ---------------------------------------------------------------------------
// Bootstrap Admin Session
// ---------------------------------------------------------------------------

console.log(`Running NexDrive Phase 3 Red-Team Security Suite against ${BASE_URL}\n`);

const state = {
  adminEmail: 'admin@nexdrive.local',
  adminPassword: 'Vault#MasterKey2026!',
  adminToken: '',
  adminSpaceId: '',
  runSuffix: `${Date.now()}`,
};

await test('0. Bootstrap / Login Admin Session', async () => {
  // Ensure clean lockout state before starting
  dockerComposeExec('backend', ['/usr/local/bin/nexdrive', 'unlock', '--all']);

  const st = await apiJson('/system/status');
  assert.equal(st.status, 200);
  if (st.json.needs_setup) {
    const setup = await apiJson('/setup', {
      method: 'POST',
      body: { email: state.adminEmail, name: 'Admin User', password: state.adminPassword },
    });
    assert.equal(setup.status, 201, setup.text);
    state.adminToken = setup.json.access_token;
  } else {
    const login = await apiJson('/auth/login', {
      method: 'POST',
      body: { email: state.adminEmail, password: state.adminPassword },
    });
    assert.equal(login.status, 200, login.text);
    state.adminToken = login.json.access_token;
  }
  assert.ok(state.adminToken, 'Missing admin access token');
  const spaces = await apiJson('/spaces', { token: state.adminToken });
  assert.equal(spaces.status, 200);
  const personal = spaces.json.items.find((s) => s.type === 'personal');
  assert.ok(personal, 'Personal space missing');
  state.adminSpaceId = personal.id;
});

// ---------------------------------------------------------------------------
// Red-Team Test 1: 24h Absolute Session Expiry
// ---------------------------------------------------------------------------

await test('1. Red-Team: 24h Absolute Session Expiry', async () => {
  const jar = new CookieJar();
  const login = await apiJson('/auth/login', {
    method: 'POST',
    jar,
    body: { email: state.adminEmail, password: state.adminPassword },
  });
  assert.equal(login.status, 200, login.text);
  const accessToken = login.json.access_token;
  const refreshCookie = jar.get('nexdrive_refresh');
  assert.ok(refreshCookie, 'Expected nexdrive_refresh cookie');

  // Identify exact session via GET /auth/sessions (is_current: true)
  const sessList = await apiJson('/auth/sessions', { token: accessToken });
  assert.equal(sessList.status, 200, sessList.text);
  const currentSess = (sessList.json.items || sessList.json).find((s) => s.is_current);
  assert.ok(currentSess?.id, 'Expected current session in /auth/sessions');

  // Backdate absolute_expires_at in Postgres
  psqlQuery(`UPDATE user_sessions SET absolute_expires_at = NOW() - INTERVAL '1 minute' WHERE id = '${currentSess.id}';`);

  // Attempt refresh -> must fail 401 and revoke session
  const refreshRes = await apiJson('/auth/refresh', { method: 'POST', jar });
  assert.equal(refreshRes.status, 401, `Expected 401 on expired absolute session, got ${refreshRes.status}: ${refreshRes.text}`);

  // Access token from same session must also be rejected
  const meAfter = await apiJson('/auth/me', { token: accessToken });
  assert.equal(meAfter.status, 401, `Expected 401 on access token after absolute expiry, got ${meAfter.status}`);

  const revokedAt = psqlQuery(`SELECT revoked_at IS NOT NULL FROM user_sessions WHERE id = '${currentSess.id}';`);
  assert.equal(revokedAt, 't', 'Expected user_sessions.revoked_at to be set');
});

// ---------------------------------------------------------------------------
// Red-Team Test 2: Refresh Token Reuse Detection & Family Revocation
// ---------------------------------------------------------------------------

await test('2. Red-Team: Refresh Token Reuse Detection & Family Revocation', async () => {
  const jar1 = new CookieJar();
  const login = await apiJson('/auth/login', {
    method: 'POST',
    jar: jar1,
    body: { email: state.adminEmail, password: state.adminPassword },
  });
  assert.equal(login.status, 200, login.text);
  const refresh1 = jar1.get('nexdrive_refresh');
  const csrf1 = jar1.get('nexdrive_csrf');
  assert.ok(refresh1 && csrf1, 'Missing refresh/csrf cookies');

  // Rotate refresh1 -> refresh2 + access2
  const rotRes = await apiJson('/auth/refresh', { method: 'POST', jar: jar1 });
  assert.equal(rotRes.status, 200, rotRes.text);
  const refresh2 = jar1.get('nexdrive_refresh');
  const access2 = rotRes.json.access_token;
  assert.ok(refresh2 && refresh2 !== refresh1, 'Refresh token did not rotate');

  // Replay refresh1 -> 401 TOKEN_REUSE_DETECTED
  const replayJar = new CookieJar();
  replayJar.set('nexdrive_refresh', refresh1);
  replayJar.set('nexdrive_csrf', csrf1);
  const reuseRes = await apiJson('/auth/refresh', { method: 'POST', jar: replayJar });
  assert.equal(reuseRes.status, 401, `Expected 401 on token reuse, got ${reuseRes.status}`);
  assert.equal(reuseRes.json?.error?.code, 'TOKEN_REUSE_DETECTED');

  // Both refresh2 and access2 MUST now be invalid (entire family revoked)
  const rotAfter = await apiJson('/auth/refresh', { method: 'POST', jar: jar1 });
  assert.equal(rotAfter.status, 401, `Expected rotated refresh2 to be revoked, got ${rotAfter.status}`);

  const meAfter = await apiJson('/auth/me', { token: access2 });
  assert.equal(meAfter.status, 401, `Expected access2 to be revoked after reuse detection, got ${meAfter.status}`);

  // Verify CRITICAL TOKEN_REUSE_DETECTED recorded in security_audit_logs
  const auditCount = psqlQuery(
    `SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'TOKEN_REUSE_DETECTED' AND severity = 'CRITICAL' AND timestamp > NOW() - INTERVAL '5 minutes';`
  );
  assert.ok(Number(auditCount) >= 1, `Expected CRITICAL TOKEN_REUSE_DETECTED audit log, count=${auditCount}`);
});

// ---------------------------------------------------------------------------
// Red-Team Test 3: 5-Failure Login Lockout + CLI & Admin Unlock
// ---------------------------------------------------------------------------

await test('3. Red-Team: 5-Failure Login Lockout + CLI & Admin Unlock', async () => {
  const lockEmail = `lockout-${state.runSuffix}@nexdrive.local`;
  const lockPass = 'Vault#LockTest2026!';
  const created = await apiJson('/admin/users', {
    method: 'POST',
    token: state.adminToken,
    body: { email: lockEmail, name: 'Lockout Victim', password: lockPass, role: 'user' },
  });
  assert.equal(created.status, 201, created.text);

  // Send 5 wrong passwords -> 5th triggers 429 + Retry-After
  let lockRes = null;
  for (let i = 1; i <= 5; i++) {
    const res = await apiJson('/auth/login', {
      method: 'POST',
      body: { email: lockEmail, password: `WrongPass#${i}999!` },
    });
    if (i < 5) {
      assert.equal(res.status, 401, `Attempt ${i} expected 401, got ${res.status}`);
    } else {
      lockRes = res;
    }
  }
  assert.equal(lockRes.status, 429, `5th attempt expected 429, got ${lockRes.status}: ${lockRes.text}`);
  const retryAfter = Number(lockRes.res.headers.get('retry-after'));
  assert.ok(retryAfter >= 3500 && retryAfter <= 3605, `Expected Retry-After ~3600s, got ${retryAfter}`);

  // Even the CORRECT password must return 429 while locked
  const correctWhileLocked = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: lockEmail, password: lockPass },
  });
  assert.equal(correctWhileLocked.status, 429, `Correct password while locked expected 429, got ${correctWhileLocked.status}`);

  // Verify ACCOUNT_LOCKED in security_audit_logs
  const lockedAudit = psqlQuery(
    `SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'ACCOUNT_LOCKED' AND target_resource = 'user:${lockEmail}';`
  );
  assert.ok(Number(lockedAudit) >= 1, 'Expected ACCOUNT_LOCKED audit log entry');

  // Test CLI unlock (--user): verify it clears the user lock (and note dual-key IP lock behavior if same IP)
  const cliOut = dockerComposeExec('backend', ['/usr/local/bin/nexdrive', 'unlock', '--user', lockEmail]);
  assert.ok(cliOut.length >= 0);

  // Check remaining lockouts via Admin API
  const lockoutsAfterUserCli = await apiJson('/admin/security/lockouts', { token: state.adminToken });
  assert.equal(lockoutsAfterUserCli.status, 200);
  const stillHasUserLock = lockoutsAfterUserCli.json.items.some(
    (l) => l.scope === 'login_user' && l.subject === lockEmail
  );
  assert.equal(stillHasUserLock, false, 'Expected login_user lockout cleared by CLI unlock --user');

  // If dual-key login_ip also locked our local test client IP, clear it via CLI --ip and verify login succeeds
  const ipLock = lockoutsAfterUserCli.json.items.find((l) => l.scope === 'login_ip');
  if (ipLock) {
    dockerComposeExec('backend', ['/usr/local/bin/nexdrive', 'unlock', '--ip', ipLock.subject]);
  }

  const loginAfterCli = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: lockEmail, password: lockPass },
  });
  assert.equal(loginAfterCli.status, 200, `Login after CLI unlock failed: ${loginAfterCli.status} ${loginAfterCli.text}`);

  // Reset per-IP login rate-limit window before running the second 5-attempt lockout + Admin API unlock cycle
  clearRateLimitBucket();

  // Lock again and test Admin API POST /api/v1/admin/security/unlock
  for (let i = 1; i <= 5; i++) {
    await apiJson('/auth/login', {
      method: 'POST',
      body: { email: lockEmail, password: `WrongAgain#${i}999!` },
    });
  }
  const lockouts2 = await apiJson('/admin/security/lockouts', { token: state.adminToken });
  assert.equal(lockouts2.status, 200);
  assert.ok(lockouts2.json.items.some((l) => l.scope === 'login_user' && l.subject === lockEmail), 'Expected user re-locked');

  const adminUnlockUser = await apiJson('/admin/security/unlock', {
    method: 'POST',
    token: state.adminToken,
    body: { scope: 'user', target: lockEmail },
  });
  assert.equal(adminUnlockUser.status, 200, adminUnlockUser.text);
  for (const item of lockouts2.json.items.filter((l) => l.scope === 'login_ip')) {
    await apiJson('/admin/security/unlock', {
      method: 'POST',
      token: state.adminToken,
      body: { scope: 'ip', target: item.subject },
    });
  }

  const loginAfterAdminUnlock = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: lockEmail, password: lockPass },
  });
  assert.equal(loginAfterAdminUnlock.status, 200, `Login after Admin API unlock failed: ${loginAfterAdminUnlock.text}`);
});

// ---------------------------------------------------------------------------
// Red-Team Test 4: Public Share Brute Force
// ---------------------------------------------------------------------------

await test('4. Red-Team: Public Share Brute Force Lockout', async () => {
  const txtNode = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.adminSpaceId,
    filename: `share-bf-${state.runSuffix}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from('Secret share content\n', 'utf8'),
  });

  const linkRes = await apiJson(`/nodes/${txtNode.id}/public-links`, {
    method: 'POST',
    token: state.adminToken,
    body: { permission: 'viewer', password: 'Share#Pass2026!' },
  });
  assert.equal(linkRes.status, 201, linkRes.text);
  const shareTok = linkRes.json.token;

  let lockRes = null;
  for (let i = 1; i <= 5; i++) {
    const r = await apiJson(`/public/${shareTok}/verify`, {
      method: 'POST',
      body: { password: `WrongShare#${i}` },
    });
    if (i < 5) {
      assert.equal(r.status, 401, `Share attempt ${i} expected 401, got ${r.status}`);
    } else {
      lockRes = r;
    }
  }
  assert.equal(lockRes.status, 429, `5th share attempt expected 429, got ${lockRes.status}: ${lockRes.text}`);
  const retryHeader = Number(lockRes.res.headers.get('retry-after'));
  assert.ok(retryHeader >= 3500, `Expected Retry-After >= 3500, got ${retryHeader}`);

  const shareAudit = psqlQuery(
    `SELECT COUNT(*) FROM security_audit_logs WHERE event_type = 'PUBLIC_SHARE_LOCKED' AND severity = 'HIGH';`
  );
  assert.ok(Number(shareAudit) >= 1, 'Expected HIGH PUBLIC_SHARE_LOCKED audit log entry');

  // Clear share lockouts cleanly so subsequent tests are unaffected
  await apiJson('/admin/security/unlock', {
    method: 'POST',
    token: state.adminToken,
    body: { scope: 'all' },
  });
  // Reset per-IP login rate-limit window consumed by brute-force test 3
  clearRateLimitBucket();
});

// ---------------------------------------------------------------------------
// Red-Team Test 5: 2FA (TOTP + Replay Prevention + Recovery Code + Sudo Mode)
// ---------------------------------------------------------------------------

await test('5. Red-Team: 2FA TOTP Setup, Replay Prevention, Recovery Codes & Sudo Mode', async () => {
  const email2fa = `totp-${state.runSuffix}@nexdrive.local`;
  const pass2fa = 'Vault#2FATest2026!';
  const uRes = await apiJson('/admin/users', {
    method: 'POST',
    token: state.adminToken,
    body: { email: email2fa, name: 'TwoFactor User', password: pass2fa, role: 'user' },
  });
  assert.equal(uRes.status, 201, uRes.text);

  const login1 = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: email2fa, password: pass2fa },
  });
  assert.equal(login1.status, 200, login1.text);
  const tok1 = login1.json.access_token;

  // Sudo guard check BEFORE calling /auth/sudo -> 403 SUDO_REQUIRED
  const regenNoSudo = await apiJson('/auth/2fa/recovery-codes/regenerate', {
    method: 'POST',
    token: tok1,
  });
  assert.equal(regenNoSudo.status, 403, `Expected 403 SUDO_REQUIRED, got ${regenNoSudo.status}`);
  assert.equal(regenNoSudo.json?.error?.code, 'SUDO_REQUIRED');

  // Setup 2FA
  const setup2fa = await apiJson('/auth/2fa/setup', { method: 'POST', token: tok1 });
  assert.equal(setup2fa.status, 200, setup2fa.text);
  const secret = setup2fa.json.secret;
  assert.ok(secret && setup2fa.json.otpauth_url.startsWith('otpauth://totp/'), 'Invalid 2FA setup response');

  // Confirm 2FA using step T-1 so we still have step T and T+1 available within +/-1 tolerance!
  const baseStep = currentTOTPStep();
  const codeConfirm = generateTOTPAtStep(secret, baseStep - 1);
  const confirm2fa = await apiJson('/auth/2fa/confirm', {
    method: 'POST',
    token: tok1,
    body: { code: codeConfirm },
  });
  assert.equal(confirm2fa.status, 200, `2FA confirm failed: ${confirm2fa.status} ${confirm2fa.text}`);
  const recoveryCodes = confirm2fa.json.recovery_codes;
  assert.equal(recoveryCodes.length, 10, 'Expected 10 single-use recovery codes');

  // Login step 1 -> returns requires_2fa: true + challenge_token (no access_token yet)
  const challenge1 = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: email2fa, password: pass2fa },
  });
  assert.equal(challenge1.status, 200, challenge1.text);
  assert.equal(challenge1.json.requires_2fa, true);
  assert.ok(challenge1.json.challenge_token && !challenge1.json.access_token);

  // Verify with TOTP code at step baseStep -> succeeds!
  const codeLogin = generateTOTPAtStep(secret, baseStep);
  const verifyOk = await apiJson('/auth/2fa/verify', {
    method: 'POST',
    body: { challenge_token: challenge1.json.challenge_token, code: codeLogin },
  });
  assert.equal(verifyOk.status, 200, `2FA verify failed: ${verifyOk.status} ${verifyOk.text}`);
  assert.ok(verifyOk.json.access_token, 'Expected access_token after 2FA verify');

  // Replay the EXACT SAME 6-digit TOTP code on a second challenge -> MUST fail 401!
  const challenge2 = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: email2fa, password: pass2fa },
  });
  assert.equal(challenge2.status, 200);
  const replayTotp = await apiJson('/auth/2fa/verify', {
    method: 'POST',
    body: { challenge_token: challenge2.json.challenge_token, code: codeLogin },
  });
  assert.equal(replayTotp.status, 401, `TOTP replay MUST be rejected 401, got ${replayTotp.status}`);

  // Login using a single-use recovery code -> succeeds once!
  const rc = recoveryCodes[0];
  const verifyRC = await apiJson('/auth/2fa/verify', {
    method: 'POST',
    body: { challenge_token: challenge2.json.challenge_token, recovery_code: rc },
  });
  assert.equal(verifyRC.status, 200, `Recovery code verify failed: ${verifyRC.status} ${verifyRC.text}`);
  const authedTok = verifyRC.json.access_token;
  assert.ok(authedTok);

  // Reusing the SAME recovery code MUST fail 401!
  const challenge3 = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: email2fa, password: pass2fa },
  });
  const replayRC = await apiJson('/auth/2fa/verify', {
    method: 'POST',
    body: { challenge_token: challenge3.json.challenge_token, recovery_code: rc },
  });
  assert.equal(replayRC.status, 401, `Reused recovery code MUST fail 401, got ${replayRC.status}`);

  // Sudo Mode -> /auth/sudo succeeds, then regenerating recovery codes succeeds!
  const sudoRes = await apiJson('/auth/sudo', {
    method: 'POST',
    token: authedTok,
    body: { password: pass2fa },
  });
  assert.equal(sudoRes.status, 200, sudoRes.text);
  const regenOk = await apiJson('/auth/2fa/recovery-codes/regenerate', {
    method: 'POST',
    token: authedTok,
  });
  assert.equal(regenOk.status, 200, regenOk.text);
  assert.equal(regenOk.json.recovery_codes.length, 10);
});

// ---------------------------------------------------------------------------
// Red-Team Test 6: Anti-IDOR Cross-User (Phase 1 & Phase 2)
// ---------------------------------------------------------------------------

await test('6. Red-Team: Anti-IDOR Cross-User Isolation (Phase 1 & Phase 2)', async () => {
  const emailA = `usera-${state.runSuffix}@nexdrive.local`;
  const emailB = `userb-${state.runSuffix}@nexdrive.local`;
  const passAB = 'Vault#Isolation2026!';

  for (const [em, nm] of [[emailA, 'Alice One'], [emailB, 'Bob Two']]) {
    const r = await apiJson('/admin/users', {
      method: 'POST',
      token: state.adminToken,
      body: { email: em, name: nm, password: passAB, role: 'user' },
    });
    assert.equal(r.status, 201, r.text);
  }

  const loginA = await apiJson('/auth/login', { method: 'POST', body: { email: emailA, password: passAB } });
  const loginB = await apiJson('/auth/login', { method: 'POST', body: { email: emailB, password: passAB } });
  const tokA = loginA.json.access_token;
  const tokB = loginB.json.access_token;

  const spacesA = await apiJson('/spaces', { token: tokA });
  const spaceA = spacesA.json.items.find((s) => s.type === 'personal').id;

  const pngNodeA = await uploadBuffer({
    token: tokA,
    spaceId: spaceA,
    filename: 'alice-secret.png',
    mimeType: 'image/png',
    buffer: makeValidPng(64, 64),
  });
  const pdfNodeA = await uploadBuffer({
    token: tokA,
    spaceId: spaceA,
    filename: 'alice-secret.pdf',
    mimeType: 'application/pdf',
    buffer: makeMinimalPdf(),
  });

  // Start a Phase 2 job as User A
  const jobA = await apiJson('/convert', {
    method: 'POST',
    token: tokA,
    body: { node_id: pngNodeA.id, target_format: 'webp', output_mode: 'copy' },
  });
  assert.ok(jobA.status === 201 || jobA.status === 202, `Expected 201/202 from /convert, got ${jobA.status}: ${jobA.text}`);
  const jobIdA = jobA.json.job?.id || jobA.json.id;
  assert.ok(jobIdA, `Missing job id in /convert response: ${jobA.text}`);

  // User B attempts cross-user Phase 1 & Phase 2 actions -> all must return 403 or 404
  const checks = [
    await apiJson(`/nodes/${pngNodeA.id}`, { token: tokB }),
    await apiJson(`/nodes/${pngNodeA.id}/download`, { token: tokB }),
    await apiJson(`/nodes/${pngNodeA.id}/versions`, { token: tokB }),
    await apiJson('/convert', {
      method: 'POST',
      token: tokB,
      body: { node_id: pngNodeA.id, target_format: 'webp', output_mode: 'copy' },
    }),
    await apiJson('/pdf/compress', {
      method: 'POST',
      token: tokB,
      body: { node_id: pdfNodeA.id, preset: 'ebook', output_mode: 'copy' },
    }),
    await apiJson(`/jobs/${jobIdA}`, { token: tokB }),
    await apiJson(`/jobs/${jobIdA}`, { method: 'DELETE', token: tokB }),
  ];

  for (const [idx, c] of checks.entries()) {
    assert.ok(c.status === 403 || c.status === 404, `IDOR check #${idx} returned ${c.status}: ${c.text}`);
  }
});

// ---------------------------------------------------------------------------
// Red-Team Test 7: Anti-XSS on Uploaded SVG & HTML + Signature SVG Rejection
// ---------------------------------------------------------------------------

await test('7. Red-Team: Anti-XSS Download Sandbox CSP & SVG Signature Rejection', async () => {
  const evilSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  const evilHtml = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>', 'utf8');

  const svgNode = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.adminSpaceId,
    filename: `xss-${state.runSuffix}.svg`,
    mimeType: 'image/svg+xml',
    buffer: evilSvg,
  });
  const htmlNode = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.adminSpaceId,
    filename: `xss-${state.runSuffix}.html`,
    mimeType: 'text/html',
    buffer: evilHtml,
  });

  for (const [label, nodeId] of [['SVG', svgNode.id], ['HTML', htmlNode.id]]) {
    const dl = await apiFetch(`/nodes/${nodeId}/download?inline=true`, { token: state.adminToken });
    assert.equal(dl.status, 200, `${label} download failed with ${dl.status}`);
    const nosniff = dl.headers.get('x-content-type-options');
    const csp = dl.headers.get('content-security-policy');
    const disp = dl.headers.get('content-disposition') || '';
    assert.equal(nosniff, 'nosniff', `${label} missing nosniff`);
    assert.equal(csp, "default-src 'none'; sandbox;", `${label} CSP mismatch: ${csp}`);
    assert.ok(disp.toLowerCase().startsWith('attachment'), `${label} expected forced attachment, got: ${disp}`);
  }

  // Malicious SVG data URL on /api/v1/signatures -> 400 rejected
  const sigB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>').toString('base64');
  const sigRes = await apiJson('/signatures', {
    method: 'POST',
    token: state.adminToken,
    body: { name: 'evil-sig', data_url: `data:image/svg+xml;base64,${sigB64}` },
  });
  assert.equal(sigRes.status, 400, `Expected 400 for malicious SVG signature, got ${sigRes.status}: ${sigRes.text}`);
});

// ---------------------------------------------------------------------------
// Red-Team Test 8: Nginx Headers, Strict CSP, CSRF & Production Secret Guard
// ---------------------------------------------------------------------------

await test('8. Red-Team: Nginx Security Headers, CSP, CSRF & Production Secret Guard', async () => {
  const idxRes = await fetch(`${BASE_URL}/`);
  assert.equal(idxRes.status, 200);
  assert.equal(idxRes.headers.get('server'), 'nginx', `Expected version-less Server: nginx, got ${idxRes.headers.get('server')}`);
  assert.equal(idxRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(idxRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(idxRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(
    idxRes.headers.get('permissions-policy'),
    'camera=(), microphone=(), geolocation=(), payment=()'
  );
  const csp = idxRes.headers.get('content-security-policy') || '';
  for (const directive of [
    "default-src 'self'",
    "script-src 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "worker-src 'self' blob:",
  ]) {
    assert.ok(csp.includes(directive), `Missing CSP directive ${directive} in: ${csp}`);
  }

  // HSTS appears when X-Forwarded-Proto: https is forwarded
  const httpsRes = await fetch(`${BASE_URL}/`, { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(httpsRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

  // Cookie-authenticated mutation WITHOUT X-CSRF-Token -> 403
  const jar = new CookieJar();
  const login = await apiJson('/auth/login', {
    method: 'POST',
    jar,
    body: { email: state.adminEmail, password: state.adminPassword },
  });
  assert.equal(login.status, 200);

  const noCsrf = await apiJson('/nodes/folder', {
    method: 'POST',
    jar,
    autoCsrf: false,
    body: { space_id: state.adminSpaceId, name: 'csrf-blocked-folder' },
  });
  assert.equal(noCsrf.status, 403, `Expected 403 without X-CSRF-Token, got ${noCsrf.status}: ${noCsrf.text}`);
  assert.equal(noCsrf.json?.error?.code, 'CSRF_TOKEN_INVALID');

  // Wrong Origin header -> 403 CSRF_ORIGIN_MISMATCH
  const badOrigin = await apiJson('/nodes/folder', {
    method: 'POST',
    jar,
    headers: { Origin: 'https://attacker.example.com' },
    body: { space_id: state.adminSpaceId, name: 'csrf-origin-blocked' },
  });
  assert.equal(badOrigin.status, 403, `Expected 403 on bad Origin, got ${badOrigin.status}`);
  assert.equal(badOrigin.json?.error?.code, 'CSRF_ORIGIN_MISMATCH');

  // Production secret guard: must fail startup immediately on placeholder/weak secrets
  let prodFailed = false;
  try {
    execFileSync(
      'docker',
      [
        'compose', 'run', '--rm', '--no-deps',
        '-e', 'APP_ENV=production',
        '-e', 'JWT_SECRET=nexdrive_dev_only_jwt_secret_change_me_32chars',
        '-e', 'APP_ENCRYPTION_KEY=weak',
        'backend',
      ],
      { encoding: 'utf8', stdio: 'pipe' }
    );
  } catch (err) {
    prodFailed = err.status !== 0;
  }
  assert.equal(prodFailed, true, 'Expected backend in APP_ENV=production with weak/placeholder secrets to exit non-zero');
});

console.log(`\nSecurity Summary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) {
  process.exit(1);
}
