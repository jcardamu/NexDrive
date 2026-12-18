import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BASE_URL = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;

// ---------------------------------------------------------------------------
// Minimal test runner & helpers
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
    const upperMethod = method.toUpperCase();
    if (!token && (upperMethod === 'POST' || upperMethod === 'PUT' || upperMethod === 'PATCH' || upperMethod === 'DELETE') && !headers.has('X-CSRF-Token')) {
      const csrfTok = jar.get('__Host-nexdrive_csrf') || jar.get('nexdrive_csrf');
      if (csrfTok) headers.set('X-CSRF-Token', csrfTok);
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

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// PNG Generator (valid 64x64 RGBA PNG via zlib + CRC32)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(width = 64, height = 64) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = (x * 4) & 0xff;
      raw[px + 1] = (y * 4) & 0xff;
      raw[px + 2] = 180;
      raw[px + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Minimal ZIP parser for verifying streaming ZIP downloads
// ---------------------------------------------------------------------------

function parseZipEntries(zipBuf) {
  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD signature not found');
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);

  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, 'Invalid central directory header');
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    // Read from local file header
    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, 'Invalid local file header');
    const lfFlags = zipBuf.readUInt16LE(localOffset + 6);
    const lfNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;

    let data = Buffer.alloc(0);
    if (!name.endsWith('/')) {
      const compData = zipBuf.subarray(dataStart, dataStart + compSize);
      if (method === 0) {
        data = Buffer.from(compData);
      } else if (method === 8) {
        data = zlib.inflateRawSync(compData);
      } else {
        throw new Error(`Unsupported ZIP compression method ${method} (flags=${lfFlags})`);
      }
      assert.equal(data.length, uncompSize, `Decompressed size mismatch for ${name}`);
    }
    entries.push({ name, method, data });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Upload helper
// ---------------------------------------------------------------------------

async function uploadBuffer({
  token,
  publicLinkToken,
  publicAuthToken,
  jar,
  spaceId,
  parentId = null,
  relativePath = '',
  filename,
  mimeType,
  buffer,
  chunkSize,
  conflictStrategy = 'rename',
}) {
  const initPath = publicLinkToken ? `/public/${encodeURIComponent(publicLinkToken)}/uploads` : '/uploads';
  const body = publicLinkToken
    ? {
        relative_path: relativePath,
        filename,
        mime_type: mimeType,
        total_size: buffer.length,
        chunk_size: chunkSize,
        conflict_strategy: conflictStrategy === 'replace' ? 'rename' : conflictStrategy,
      }
    : {
        space_id: spaceId,
        parent_id: parentId,
        relative_path: relativePath,
        filename,
        mime_type: mimeType,
        total_size: buffer.length,
        chunk_size: chunkSize,
        conflict_strategy: conflictStrategy,
      };

  const init = await apiJson(initPath, {
    method: 'POST',
    token,
    publicToken: publicAuthToken,
    jar,
    body,
  });
  assert.equal(init.status, 201, `Upload init failed (${init.status}): ${init.text}`);
  const sess = init.json;

  for (let i = 0; i < sess.total_chunks; i++) {
    const start = i * sess.chunk_size;
    const end = Math.min(buffer.length, start + sess.chunk_size);
    const slice = buffer.subarray(start, end);
    const putRes = await apiJson(`/uploads/${sess.id}/chunks/${i}`, {
      method: 'PUT',
      token,
      publicToken: publicAuthToken,
      jar,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
      rawBody: true,
    });
    assert.equal(putRes.status, 200, `Chunk ${i} upload failed (${putRes.status}): ${putRes.text}`);
  }

  const done = await apiJson(`/uploads/${sess.id}/complete`, {
    method: 'POST',
    token,
    publicToken: publicAuthToken,
    jar,
  });
  assert.equal(done.status, 201, `Upload complete failed (${done.status}): ${done.text}`);
  return done.json;
}

// ---------------------------------------------------------------------------
// SSE Collector
// ---------------------------------------------------------------------------

function startSseCollector(token) {
  const controller = new AbortController();
  const events = [];
  let connectedInfo = null;
  let readyResolve;
  const readyPromise = new Promise((r) => {
    readyResolve = r;
  });

  const loop = (async () => {
    try {
      const res = await fetch(`${API_BASE}/events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      connectedInfo = {
        status: res.status,
        contentType: res.headers.get('content-type') || '',
      };
      readyResolve(connectedInfo);
      if (!res.ok || !res.body) return;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evtName = 'message';
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) evtName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const rawData = dataLines.join('\n');
            let parsed = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              // ignore non-JSON
            }
            events.push({ event: evtName, data: parsed });
          }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.error('SSE collector error:', err);
      }
      readyResolve(connectedInfo);
    }
  })();

  return {
    ready: readyPromise,
    events,
    stop: async () => {
      controller.abort();
      await loop.catch(() => {});
    },
  };
}

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main E2E Test Suite
// ---------------------------------------------------------------------------

console.log(`Running NexDrive E2E API & Security Suite against ${BASE_URL}\n`);

const state = {
  adminEmail: 'admin@nexdrive.local',
  adminPassword: 'Vault#MasterKey2026!',
  adminToken: '',
  adminUser: null,
  adminJar: new CookieJar(),
  personalSpaceId: '',
  sse: null,
  user2Email: 'user2@nexdrive.local',
  user2Password: 'Vault#MemberKey2026!',
  user2Token: '',
  user2User: null,
};

await test('1. Health & System Status (needs_setup: true)', async () => {
  const health = await apiJson('/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.status, 'ok');
  assert.equal(health.json.database, 'ok');
  assert.equal(health.json.redis, 'ok');

  const status = await apiJson('/system/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.needs_setup, true);
  assert.equal(typeof status.json.max_upload_chunk_mb, 'number');
});

await test('2. Initial Setup, Conflict on Second Setup, Login, Refresh Rotation & Reuse Rejection, Me', async () => {
  const setup = await apiJson('/setup', {
    method: 'POST',
    jar: state.adminJar,
    body: { email: state.adminEmail, name: 'Admin User', password: state.adminPassword },
  });
  assert.equal(setup.status, 201, setup.text);
  assert.ok(setup.json.access_token);
  assert.equal(setup.json.token_type, 'Bearer');
  assert.equal(setup.json.user.role, 'admin');
  assert.ok(state.adminJar.get('nexdrive_refresh'), 'Expected nexdrive_refresh cookie on setup');
  assert.ok(state.adminJar.get('nexdrive_access'), 'Expected nexdrive_access cookie on setup');

  const secondSetup = await apiJson('/setup', {
    method: 'POST',
    body: { email: 'other@nexdrive.local', name: 'Other', password: 'Vault#SecondKey2026!' },
  });
  assert.equal(secondSetup.status, 409);
  assert.equal(secondSetup.json.error.code, 'SETUP_ALREADY_COMPLETED');

  const statusAfter = await apiJson('/system/status');
  assert.equal(statusAfter.status, 200);
  assert.equal(statusAfter.json.needs_setup, false);

  // Login fresh jar
  const loginJar = new CookieJar();
  const login = await apiJson('/auth/login', {
    method: 'POST',
    jar: loginJar,
    body: { email: state.adminEmail, password: state.adminPassword },
  });
  assert.equal(login.status, 200, login.text);
  const oldRefreshCookie = loginJar.get('nexdrive_refresh');
  assert.ok(oldRefreshCookie, 'Missing refresh cookie on login');

  // Refresh rotates token
  const refresh = await apiJson('/auth/refresh', {
    method: 'POST',
    jar: loginJar,
  });
  assert.equal(refresh.status, 200, refresh.text);
  const rotatedRefreshCookie = loginJar.get('nexdrive_refresh');
  assert.ok(rotatedRefreshCookie && rotatedRefreshCookie !== oldRefreshCookie, 'Refresh token did not rotate');

  // Reuse old refresh cookie -> 401 TOKEN_REUSE_DETECTED and revokes rotated session too
  const staleJar = new CookieJar();
  staleJar.set('nexdrive_refresh', oldRefreshCookie);
  const csrfCookie = loginJar.get('__Host-nexdrive_csrf') || loginJar.get('nexdrive_csrf');
  if (csrfCookie) staleJar.set('nexdrive_csrf', csrfCookie);
  const reuse = await apiJson('/auth/refresh', { method: 'POST', jar: staleJar });
  assert.equal(reuse.status, 401);
  assert.equal(reuse.json.error.code, 'TOKEN_REUSE_DETECTED');

  // Verify the previously rotated refresh token was also revoked due to reuse detection
  const afterReuse = await apiJson('/auth/refresh', { method: 'POST', jar: loginJar });
  assert.equal(afterReuse.status, 401);

  // Re-login cleanly for subsequent tests
  state.adminJar = new CookieJar();
  const finalLogin = await apiJson('/auth/login', {
    method: 'POST',
    jar: state.adminJar,
    body: { email: state.adminEmail, password: state.adminPassword },
  });
  assert.equal(finalLogin.status, 200);
  state.adminToken = finalLogin.json.access_token;
  state.adminUser = finalLogin.json.user;

  // Verify /auth/me with Bearer token and with cookie-only
  const meBearer = await apiJson('/auth/me', { token: state.adminToken });
  assert.equal(meBearer.status, 200);
  assert.equal(meBearer.json.email, state.adminEmail);

  const meCookie = await apiJson('/auth/me', { jar: state.adminJar });
  assert.equal(meCookie.status, 200);
  assert.equal(meCookie.json.id, state.adminUser.id);

  // Fetch personal space
  const spaces = await apiJson('/spaces', { token: state.adminToken });
  assert.equal(spaces.status, 200);
  const personal = spaces.json.items.find((s) => s.type === 'personal');
  assert.ok(personal, 'Personal space not found');
  state.personalSpaceId = personal.id;
});

await test('3. SSE Stream Connection & Heartbeat', async () => {
  state.sse = startSseCollector(state.adminToken);
  const info = await Promise.race([
    state.sse.ready,
    new Promise((r) => setTimeout(() => r(null), 5000)),
  ]);
  assert.ok(info, 'Timed out waiting for SSE connection');
  assert.equal(info.status, 200);
  assert.ok(info.contentType.includes('text/event-stream'), `Unexpected SSE content-type: ${info.contentType}`);
  const hb = await waitFor(() => state.sse.events.find((e) => e.event === 'heartbeat'), 5000);
  assert.ok(hb, 'Did not receive initial SSE heartbeat event');
});

await test('4. Folders: Create, Nested, Rename, Move & Copy', async () => {
  const f1 = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.adminToken,
    body: { space_id: state.personalSpaceId, parent_id: null, name: 'FolderA' },
  });
  assert.equal(f1.status, 201, f1.text);

  const f2 = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.adminToken,
    body: { space_id: state.personalSpaceId, parent_id: f1.json.id, name: 'NestedB' },
  });
  assert.equal(f2.status, 201, f2.text);

  const targetRoot = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.adminToken,
    body: { space_id: state.personalSpaceId, parent_id: null, name: 'DestRoot' },
  });
  assert.equal(targetRoot.status, 201);

  // Rename NestedB -> RenamedB
  const renamed = await apiJson(`/nodes/${f2.json.id}`, {
    method: 'PATCH',
    token: state.adminToken,
    body: { name: 'RenamedB' },
  });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.name, 'RenamedB');

  // Move RenamedB into DestRoot
  const moved = await apiJson(`/nodes/${f2.json.id}`, {
    method: 'PATCH',
    token: state.adminToken,
    body: { parent_id: targetRoot.json.id },
  });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.parent_id, targetRoot.json.id);

  // Copy DestRoot (subtree)
  const copied = await apiJson(`/nodes/${targetRoot.json.id}/copy`, {
    method: 'POST',
    token: state.adminToken,
    body: { target_space_id: state.personalSpaceId, target_parent_id: null, name: 'DestRootCopy' },
  });
  assert.equal(copied.status, 201, copied.text);
  assert.equal(copied.json.name, 'DestRootCopy');

  const copiedChildren = await apiJson(`/nodes?space_id=${state.personalSpaceId}&parent_id=${copied.json.id}`, {
    token: state.adminToken,
  });
  assert.equal(copiedChildren.status, 200);
  assert.equal(copiedChildren.json.items.length, 1);
  assert.equal(copiedChildren.json.items[0].name, 'RenamedB');
});

await test('5. Small Text Upload & 12 MiB Multi-Chunk Resumable Upload + Range Request', async () => {
  // Small text upload
  const smallBuf = Buffer.from('Hello NexDrive E2E small text file!\n', 'utf8');
  const smallNode = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    filename: 'hello-small.txt',
    mimeType: 'text/plain',
    buffer: smallBuf,
    chunkSize: smallBuf.length,
  });
  assert.equal(smallNode.name, 'hello-small.txt');
  assert.equal(smallNode.size_bytes, smallBuf.length);
  assert.equal(smallNode.sha256, sha256Hex(smallBuf));

  // 12 MiB resumable upload across 3 chunks (5 MiB + 5 MiB + 2 MiB)
  const totalBytes = 12 * 1024 * 1024;
  const chunkSize = 5 * 1024 * 1024;
  const bigBuf = crypto.randomBytes(totalBytes);
  const expectedSha = sha256Hex(bigBuf);

  const init = await apiJson('/uploads', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.personalSpaceId,
      parent_id: null,
      filename: 'large-12mb.bin',
      mime_type: 'application/octet-stream',
      total_size: totalBytes,
      chunk_size: chunkSize,
      conflict_strategy: 'rename',
    },
  });
  assert.equal(init.status, 201, init.text);
  assert.equal(init.json.total_chunks, 3);
  const uploadId = init.json.id;

  // Upload chunk 0 only
  const c0 = await apiJson(`/uploads/${uploadId}/chunks/0`, {
    method: 'PUT',
    token: state.adminToken,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bigBuf.subarray(0, chunkSize),
    rawBody: true,
  });
  assert.equal(c0.status, 200, c0.text);

  // Query GET /uploads/{id} to verify uploaded_chunks resume state
  const statusCheck = await apiJson(`/uploads/${uploadId}`, { token: state.adminToken });
  assert.equal(statusCheck.status, 200);
  assert.deepEqual(statusCheck.json.uploaded_chunks, [0]);

  // Upload remaining chunks 1 and 2
  const c1 = await apiJson(`/uploads/${uploadId}/chunks/1`, {
    method: 'PUT',
    token: state.adminToken,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bigBuf.subarray(chunkSize, chunkSize * 2),
    rawBody: true,
  });
  assert.equal(c1.status, 200, c1.text);

  const c2 = await apiJson(`/uploads/${uploadId}/chunks/2`, {
    method: 'PUT',
    token: state.adminToken,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bigBuf.subarray(chunkSize * 2, totalBytes),
    rawBody: true,
  });
  assert.equal(c2.status, 200, c2.text);

  // Complete upload
  const completed = await apiJson(`/uploads/${uploadId}/complete`, {
    method: 'POST',
    token: state.adminToken,
  });
  assert.equal(completed.status, 201, completed.text);
  assert.equal(completed.json.size_bytes, totalBytes);
  assert.equal(completed.json.sha256, expectedSha);

  // HTTP Range Request: bytes=0-1023
  const rangeRes = await apiFetch(`/nodes/${completed.json.id}/download`, {
    token: state.adminToken,
    headers: { Range: 'bytes=0-1023' },
  });
  assert.equal(rangeRes.status, 206);
  const contentRange = rangeRes.headers.get('content-range');
  assert.equal(contentRange, `bytes 0-1023/${totalBytes}`);
  const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(rangeBytes.length, 1024);
  assert.ok(rangeBytes.equals(bigBuf.subarray(0, 1024)), 'Range bytes do not match expected prefix');
});

await test('6. Folder Upload (relative_path) & Streaming ZIP Download', async () => {
  const b1 = Buffer.from('hello inside bundle/sub\n', 'utf8');
  const n1 = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    relativePath: 'Bundle/sub/hello.txt',
    filename: 'hello.txt',
    mimeType: 'text/plain',
    buffer: b1,
    chunkSize: b1.length,
  });

  const b2 = Buffer.from('world inside bundle/sub\n', 'utf8');
  const n2 = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    relativePath: 'Bundle/sub/world.txt',
    filename: 'world.txt',
    mimeType: 'text/plain',
    buffer: b2,
    chunkSize: b2.length,
  });

  assert.equal(n1.parent_id, n2.parent_id, 'Intermediate folders should be reused idempotently');

  // Verify Bundle folder exists at root
  const rootList = await apiJson(`/nodes?space_id=${state.personalSpaceId}`, { token: state.adminToken });
  assert.equal(rootList.status, 200);
  const bundleFolder = rootList.json.items.find((n) => n.name === 'Bundle' && n.is_folder);
  assert.ok(bundleFolder, 'Bundle folder not created');

  // Streaming ZIP Download on Bundle folder
  const zipRes = await apiFetch('/nodes/download-zip', {
    method: 'POST',
    token: state.adminToken,
    body: { node_ids: [bundleFolder.id], archive_name: 'bundle.zip' },
  });
  assert.equal(zipRes.status, 200);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  assert.ok(zipBuf.length > 30, 'ZIP too small');
  assert.deepEqual(zipBuf.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'Missing PK\\x03\\x04 ZIP header');

  const entries = parseZipEntries(zipBuf);
  const helloEntry = entries.find((e) => e.name === 'Bundle/sub/hello.txt');
  const worldEntry = entries.find((e) => e.name === 'Bundle/sub/world.txt');
  assert.ok(helloEntry, 'Bundle/sub/hello.txt missing from ZIP');
  assert.ok(worldEntry, 'Bundle/sub/world.txt missing from ZIP');
  assert.ok(helloEntry.data.equals(b1), 'hello.txt bytes mismatch in ZIP');
  assert.ok(worldEntry.data.equals(b2), 'world.txt bytes mismatch in ZIP');
});

await test('7. Versioning (replace, list versions, restore v1, verify downloaded bytes)', async () => {
  const v1Buf = Buffer.from('Version 1 content - original', 'utf8');
  const v2Buf = Buffer.from('Version 2 content - replaced and longer', 'utf8');

  const created = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    filename: 'versioned.txt',
    mimeType: 'text/plain',
    buffer: v1Buf,
    chunkSize: v1Buf.length,
    conflictStrategy: 'fail',
  });

  const replaced = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    filename: 'versioned.txt',
    mimeType: 'text/plain',
    buffer: v2Buf,
    chunkSize: v2Buf.length,
    conflictStrategy: 'replace',
  });
  assert.equal(replaced.id, created.id, 'Replace should keep same node ID');
  assert.equal(replaced.size_bytes, v2Buf.length);

  const versions = await apiJson(`/nodes/${created.id}/versions`, { token: state.adminToken });
  assert.equal(versions.status, 200);
  assert.equal(versions.json.items.length, 2);
  const v1 = versions.json.items.find((v) => v.version_number === 1);
  const v2 = versions.json.items.find((v) => v.version_number === 2);
  assert.ok(v1 && v2, 'Expected version 1 and version 2');

  const restored = await apiJson(`/nodes/${created.id}/versions/${v1.id}/restore`, {
    method: 'POST',
    token: state.adminToken,
  });
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.json.size_bytes, v1Buf.length);

  const dl = await apiFetch(`/nodes/${created.id}/download`, { token: state.adminToken });
  assert.equal(dl.status, 200);
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  assert.ok(dlBuf.equals(v1Buf), 'Restored download bytes do not match v1');
});

await test('8. PNG Thumbnail Generation, WebP Delivery, Jobs & SSE Events', async () => {
  const pngBuf = makeValidPng(64, 64);
  const pngNode = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    filename: 'sample-preview.png',
    mimeType: 'image/png',
    buffer: pngBuf,
    chunkSize: pngBuf.length,
  });
  state.pngNodeId = pngNode.id;

  const readyNode = await waitFor(async () => {
    const res = await apiJson(`/nodes/${pngNode.id}`, { token: state.adminToken });
    if (res.status === 200 && res.json.thumbnail_status === 'ready') return res.json;
    return null;
  }, 15000, 250);
  assert.ok(readyNode, 'Thumbnail did not become ready within 15s');

  const thumbRes = await apiFetch(`/nodes/${pngNode.id}/thumbnail`, { token: state.adminToken });
  assert.equal(thumbRes.status, 200);
  assert.ok((thumbRes.headers.get('content-type') || '').includes('image/webp'));
  const webpBuf = Buffer.from(await thumbRes.arrayBuffer());
  assert.ok(webpBuf.length > 12);
  assert.equal(webpBuf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(webpBuf.subarray(8, 12).toString('ascii'), 'WEBP');

  // Processors & manual job enqueue
  const procs = await apiJson('/jobs/processors', { token: state.adminToken });
  assert.equal(procs.status, 200);
  assert.ok(procs.json.items.some((p) => p.type === 'thumbnail.generate'), 'thumbnail.generate processor missing');

  const jobCreate = await apiJson('/jobs', {
    method: 'POST',
    token: state.adminToken,
    body: { type: 'thumbnail.generate', input_node_id: pngNode.id, payload_json: {} },
  });
  assert.equal(jobCreate.status, 201, jobCreate.text);

  const jobsList = await apiJson('/jobs', { token: state.adminToken });
  assert.equal(jobsList.status, 200);
  assert.ok(jobsList.json.items.some((j) => j.id === jobCreate.json.id), 'Created job missing from GET /jobs');

  const completedJob = await waitFor(async () => {
    const jr = await apiJson(`/jobs/${jobCreate.json.id}`, { token: state.adminToken });
    if (jr.status === 200 && jr.json.status === 'completed') return jr.json;
    return null;
  }, 15000, 250);
  assert.ok(completedJob, 'Background job did not complete within 15s');

  // Verify SSE received node.created, thumbnail.ready, and job.updated
  const sseReady = await waitFor(() => {
    const hasNode = state.sse.events.some((e) => e.event === 'node.created' && e.data?.node_id === pngNode.id);
    const hasThumb = state.sse.events.some((e) => e.event === 'thumbnail.ready' && e.data?.node_id === pngNode.id);
    const hasJob = state.sse.events.some((e) => e.event === 'job.updated' && e.data?.job_id === jobCreate.json.id);
    return hasNode && hasThumb && hasJob;
  }, 5000, 150);
  assert.ok(sseReady, 'SSE stream did not deliver expected node.created / thumbnail.ready / job.updated events');
});

await test('9. Starred, Recent & Search (query + type filters)', async () => {
  const starRes = await apiJson(`/nodes/${state.pngNodeId}/star`, {
    method: 'POST',
    token: state.adminToken,
  });
  assert.equal(starRes.status, 204);

  const starredList = await apiJson('/nodes?view=starred', { token: state.adminToken });
  assert.equal(starredList.status, 200);
  assert.ok(starredList.json.items.some((n) => n.id === state.pngNodeId), 'PNG missing from view=starred');

  const unstarRes = await apiJson(`/nodes/${state.pngNodeId}/star`, {
    method: 'DELETE',
    token: state.adminToken,
  });
  assert.equal(unstarRes.status, 204);

  const afterUnstar = await apiJson('/nodes?view=starred', { token: state.adminToken });
  assert.equal(afterUnstar.status, 200);
  assert.ok(!afterUnstar.json.items.some((n) => n.id === state.pngNodeId), 'PNG still in view=starred after unstar');

  const recentList = await apiJson('/nodes?view=recent', { token: state.adminToken });
  assert.equal(recentList.status, 200);
  assert.ok(recentList.json.items.some((n) => n.id === state.pngNodeId), 'PNG missing from view=recent');

  const searchImg = await apiJson('/search?q=sample-preview&type=image', { token: state.adminToken });
  assert.equal(searchImg.status, 200);
  assert.ok(searchImg.json.items.some((n) => n.id === state.pngNodeId), 'Search type=image missed PNG');

  const searchFolder = await apiJson('/search?q=sample-preview&type=folder', { token: state.adminToken });
  assert.equal(searchFolder.status, 200);
  assert.ok(!searchFolder.json.items.some((n) => n.id === state.pngNodeId), 'Search type=folder wrongly returned PNG');
});

await test('10. Trash, Restore, Permanent Delete & Quota Accounting', async () => {
  const beforeMe = await apiJson('/auth/me', { token: state.adminToken });
  assert.equal(beforeMe.status, 200);
  const usedBefore = beforeMe.json.storage_used_bytes;

  const trashBuf = crypto.randomBytes(4096);
  const node = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    filename: 'trash-accounting.bin',
    mimeType: 'application/octet-stream',
    buffer: trashBuf,
    chunkSize: trashBuf.length,
  });

  const duringMe = await apiJson('/auth/me', { token: state.adminToken });
  assert.equal(duringMe.json.storage_used_bytes, usedBefore + 4096);

  // Soft delete -> in trash
  const delSoft = await apiJson(`/nodes/${node.id}`, { method: 'DELETE', token: state.adminToken });
  assert.equal(delSoft.status, 204);

  const trashView = await apiJson(`/nodes?space_id=${state.personalSpaceId}&view=trash`, { token: state.adminToken });
  assert.equal(trashView.status, 200);
  assert.ok(trashView.json.items.some((n) => n.id === node.id), 'Soft-deleted file missing from trash');

  // Restore -> back to active files
  const restore = await apiJson(`/trash/${node.id}/restore`, { method: 'POST', token: state.adminToken });
  assert.equal(restore.status, 200);
  assert.equal(restore.json.trashed_at, null);

  // Soft delete again + permanent delete
  const delSoft2 = await apiJson(`/nodes/${node.id}`, { method: 'DELETE', token: state.adminToken });
  assert.equal(delSoft2.status, 204);

  const delPerm = await apiJson(`/nodes/${node.id}?permanent=true`, { method: 'DELETE', token: state.adminToken });
  assert.equal(delPerm.status, 204);

  const afterMe = await apiJson('/auth/me', { token: state.adminToken });
  assert.equal(afterMe.json.storage_used_bytes, usedBefore, 'storage_used_bytes did not return to baseline after purge');

  // Also test Empty Trash endpoint
  const buf2 = crypto.randomBytes(2048);
  const node2 = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    filename: 'empty-trash-test.bin',
    mimeType: 'application/octet-stream',
    buffer: buf2,
    chunkSize: buf2.length,
  });
  await apiJson(`/nodes/${node2.id}`, { method: 'DELETE', token: state.adminToken });
  const emptyRes = await apiJson(`/trash?space_id=${state.personalSpaceId}`, { method: 'DELETE', token: state.adminToken });
  assert.equal(emptyRes.status, 204);

  const finalMe = await apiJson('/auth/me', { token: state.adminToken });
  assert.equal(finalMe.json.storage_used_bytes, usedBefore, 'storage_used_bytes mismatch after empty trash');
});

await test('11. Admin User Quota, Shared Spaces RBAC (viewer -> editor) & Internal Sharing', async () => {
  // Admin creates user2 with 2048 byte quota
  const createU2 = await apiJson('/admin/users', {
    method: 'POST',
    token: state.adminToken,
    body: {
      email: state.user2Email,
      name: 'User Two',
      password: state.user2Password,
      role: 'user',
      storage_quota_bytes: 2048,
    },
  });
  assert.equal(createU2.status, 201, createU2.text);
  state.user2User = createU2.json;

  // Login as user2
  const loginU2 = await apiJson('/auth/login', {
    method: 'POST',
    body: { email: state.user2Email, password: state.user2Password },
  });
  assert.equal(loginU2.status, 200, loginU2.text);
  state.user2Token = loginU2.json.access_token;

  const u2Spaces = await apiJson('/spaces', { token: state.user2Token });
  const u2Personal = u2Spaces.json.items.find((s) => s.type === 'personal');
  assert.ok(u2Personal);

  // Quota enforcement: 4096 bytes exceeds 2048 byte quota -> 413
  const quotaFail = await apiJson('/uploads', {
    method: 'POST',
    token: state.user2Token,
    body: {
      space_id: u2Personal.id,
      filename: 'too-big.bin',
      mime_type: 'application/octet-stream',
      total_size: 4096,
      chunk_size: 4096,
    },
  });
  assert.equal(quotaFail.status, 413, quotaFail.text);
  assert.equal(quotaFail.json.error.code, 'QUOTA_EXCEEDED');

  // Within quota (512 bytes) succeeds
  const smallU2 = await uploadBuffer({
    token: state.user2Token,
    spaceId: u2Personal.id,
    filename: 'u2-small.txt',
    mimeType: 'text/plain',
    buffer: Buffer.alloc(512, 0x41),
    chunkSize: 512,
  });
  assert.equal(smallU2.size_bytes, 512);

  // Admin creates Shared Space
  const sharedSpace = await apiJson('/spaces', {
    method: 'POST',
    token: state.adminToken,
    body: { name: 'Team Engineering' },
  });
  assert.equal(sharedSpace.status, 201, sharedSpace.text);
  const teamSpaceId = sharedSpace.json.id;

  // Admin uploads a file into Shared Space
  const teamDoc = await uploadBuffer({
    token: state.adminToken,
    spaceId: teamSpaceId,
    filename: 'team-readme.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Shared team readme', 'utf8'),
    chunkSize: 18,
  });

  // Add user2 as viewer
  const addViewer = await apiJson(`/spaces/${teamSpaceId}/members`, {
    method: 'POST',
    token: state.adminToken,
    body: { user_id: state.user2User.id, role: 'viewer' },
  });
  assert.equal(addViewer.status, 201, addViewer.text);

  // Verify user2 CAN read
  const viewerList = await apiJson(`/nodes?space_id=${teamSpaceId}`, { token: state.user2Token });
  assert.equal(viewerList.status, 200);
  assert.ok(viewerList.json.items.some((n) => n.id === teamDoc.id));

  // Verify user2 CANNOT write (create folder -> 403)
  const viewerWriteFail = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.user2Token,
    body: { space_id: teamSpaceId, name: 'ShouldFail' },
  });
  assert.equal(viewerWriteFail.status, 403);

  // Promote user2 to editor
  const promote = await apiJson(`/spaces/${teamSpaceId}/members/${state.user2User.id}`, {
    method: 'PATCH',
    token: state.adminToken,
    body: { role: 'editor' },
  });
  assert.equal(promote.status, 200, promote.text);
  assert.equal(promote.json.role, 'editor');

  // Verify user2 CAN write now
  const editorWriteOk = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.user2Token,
    body: { space_id: teamSpaceId, name: 'EditorAllowed' },
  });
  assert.equal(editorWriteOk.status, 201, editorWriteOk.text);

  // Internal node_shares ("Compartido conmigo")
  const privBuf = Buffer.from('Internally shared secret doc', 'utf8');
  const privDoc = await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    filename: 'shared-internal.txt',
    mimeType: 'text/plain',
    buffer: privBuf,
    chunkSize: privBuf.length,
  });

  const shareCreate = await apiJson(`/nodes/${privDoc.id}/shares`, {
    method: 'POST',
    token: state.adminToken,
    body: { shared_with_user_id: state.user2User.id, permission: 'viewer' },
  });
  assert.equal(shareCreate.status, 201, shareCreate.text);

  const sharedWithMe = await apiJson('/nodes?view=shared_with_me', { token: state.user2Token });
  assert.equal(sharedWithMe.status, 200);
  assert.ok(sharedWithMe.json.items.some((n) => n.id === privDoc.id), 'Shared file missing from shared_with_me');

  const dlShared = await apiFetch(`/nodes/${privDoc.id}/download`, { token: state.user2Token });
  assert.equal(dlShared.status, 200);
  assert.ok(Buffer.from(await dlShared.arrayBuffer()).equals(privBuf));
});

await test('12. Public Links (Password-Protected Viewer + Unauthenticated File Drop)', async () => {
  // Password-protected viewer link on the PNG node
  const pubLink = await apiJson(`/nodes/${state.pngNodeId}/public-links`, {
    method: 'POST',
    token: state.adminToken,
    body: { permission: 'viewer', password: 'SecretLinkPass!' },
  });
  assert.equal(pubLink.status, 201, pubLink.text);
  const viewerTok = pubLink.json.token;

  // Metadata says requires_password: true, is_unlocked: false
  const infoLocked = await apiJson(`/public/${viewerTok}`);
  assert.equal(infoLocked.status, 200);
  assert.equal(infoLocked.json.requires_password, true);
  assert.equal(infoLocked.json.is_unlocked, false);

  // Download & thumbnail without verification return 401
  const dlLocked = await apiFetch(`/public/${viewerTok}/download`);
  assert.equal(dlLocked.status, 401);
  const thumbLocked = await apiFetch(`/public/${viewerTok}/thumbnail`);
  assert.equal(thumbLocked.status, 401);

  // Wrong password -> 401
  const badVerify = await apiJson(`/public/${viewerTok}/verify`, {
    method: 'POST',
    body: { password: 'wrong' },
  });
  assert.equal(badVerify.status, 401);

  // Correct password -> 200
  const pubJar = new CookieJar();
  const okVerify = await apiJson(`/public/${viewerTok}/verify`, {
    method: 'POST',
    jar: pubJar,
    body: { password: 'SecretLinkPass!' },
  });
  assert.equal(okVerify.status, 200, okVerify.text);
  const pubJwt = okVerify.json.public_token;
  assert.ok(pubJwt);

  const infoUnlocked = await apiJson(`/public/${viewerTok}`, { publicToken: pubJwt });
  assert.equal(infoUnlocked.status, 200);
  assert.equal(infoUnlocked.json.is_unlocked, true);

  const dlUnlocked = await apiFetch(`/public/${viewerTok}/download`, { publicToken: pubJwt });
  assert.equal(dlUnlocked.status, 200);
  assert.ok((await dlUnlocked.arrayBuffer()).byteLength > 0);

  const thumbUnlocked = await apiFetch(`/public/${viewerTok}/thumbnail`, { publicToken: pubJwt });
  assert.equal(thumbUnlocked.status, 200);
  const thumbBytes = Buffer.from(await thumbUnlocked.arrayBuffer());
  assert.equal(thumbBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(thumbBytes.subarray(8, 12).toString('ascii'), 'WEBP');

  // File Drop (upload) link on a folder containing an existing secret file
  const dropFolder = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.adminToken,
    body: { space_id: state.personalSpaceId, name: 'PublicDropBox' },
  });
  assert.equal(dropFolder.status, 201);

  await uploadBuffer({
    token: state.adminToken,
    spaceId: state.personalSpaceId,
    parentId: dropFolder.json.id,
    filename: 'existing-confidential.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('must not be listed by drop link', 'utf8'),
    chunkSize: 31,
  });

  const dropLink = await apiJson(`/nodes/${dropFolder.json.id}/public-links`, {
    method: 'POST',
    token: state.adminToken,
    body: { permission: 'upload' },
  });
  assert.equal(dropLink.status, 201, dropLink.text);
  const dropTok = dropLink.json.token;

  // Unauthenticated caller inspects drop link -> cannot see existing children
  const dropJar = new CookieJar();
  const dropInfo = await apiJson(`/public/${dropTok}`, { jar: dropJar });
  assert.equal(dropInfo.status, 200);
  assert.equal(dropInfo.json.permission, 'upload');
  assert.deepEqual(dropInfo.json.children || [], []);

  // Unauthenticated caller cannot download via drop link
  const dropDl = await apiFetch(`/public/${dropTok}/download`, { jar: dropJar });
  assert.equal(dropDl.status, 403);

  // Unauthenticated caller initiates & completes upload via /public/{token}/uploads
  const droppedContent = Buffer.from('Dropped anonymously via File Drop!', 'utf8');
  const droppedNode = await uploadBuffer({
    publicLinkToken: dropTok,
    jar: dropJar,
    filename: 'anon-drop.txt',
    mimeType: 'text/plain',
    buffer: droppedContent,
    chunkSize: droppedContent.length,
  });
  assert.equal(droppedNode.name, 'anon-drop.txt');
  assert.equal(droppedNode.parent_id, dropFolder.json.id);
});

await test('13. Security: Path Traversal Neutralization & Cross-User Isolation', async () => {
  // Folder name with path traversal -> 400
  const travFolder = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.adminToken,
    body: { space_id: state.personalSpaceId, name: '../../etc/passwd' },
  });
  assert.equal(travFolder.status, 400);

  // Upload filename with path traversal -> 400
  const travUpload = await apiJson('/uploads', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.personalSpaceId,
      filename: '../../etc/passwd',
      mime_type: 'text/plain',
      total_size: 10,
      chunk_size: 10,
    },
  });
  assert.equal(travUpload.status, 400);

  // Relative path with .. -> 400
  const travRel = await apiJson('/uploads', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.personalSpaceId,
      relative_path: '../escape/evil.txt',
      filename: 'evil.txt',
      mime_type: 'text/plain',
      total_size: 10,
      chunk_size: 10,
    },
  });
  assert.equal(travRel.status, 400);

  // Cross-user unauthorized access (user2 accessing admin's unshared PNG node)
  const crossGet = await apiJson(`/nodes/${state.pngNodeId}`, { token: state.user2Token });
  assert.ok(crossGet.status === 403 || crossGet.status === 404, `Expected 403/404, got ${crossGet.status}`);

  const crossDl = await apiFetch(`/nodes/${state.pngNodeId}/download`, { token: state.user2Token });
  assert.ok(crossDl.status === 403 || crossDl.status === 404, `Expected 403/404, got ${crossDl.status}`);

  const crossDel = await apiJson(`/nodes/${state.pngNodeId}`, { method: 'DELETE', token: state.user2Token });
  assert.ok(crossDel.status === 403 || crossDel.status === 404, `Expected 403/404, got ${crossDel.status}`);

  // Unauthenticated access to protected endpoints -> 401
  const unauthNodes = await apiJson('/nodes');
  assert.equal(unauthNodes.status, 401);
});

await test('14. Frontend Serving & Built Assets Check', async () => {
  const indexRes = await fetch(`${BASE_URL}/`);
  assert.equal(indexRes.status, 200);
  const ct = indexRes.headers.get('content-type') || '';
  assert.ok(ct.includes('text/html'), `Expected text/html, got ${ct}`);
  const html = await indexRes.text();

  const assetMatches = [...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map((m) => m[1]);
  assert.ok(assetMatches.length >= 2, `Expected built JS/CSS assets in index.html, found: ${assetMatches.join(', ')}`);

  let jsBundleText = '';
  for (const assetPath of assetMatches) {
    const assetRes = await fetch(`${BASE_URL}${assetPath}`);
    assert.equal(assetRes.status, 200, `Asset ${assetPath} returned ${assetRes.status}`);
    if (assetPath.endsWith('.js')) {
      jsBundleText += await assetRes.text();
    }
  }

  // Verify pdf.worker.min-*.mjs referenced in the built JS bundle also serves 200 with JS MIME type
  const workerMatch = jsBundleText.match(/\/assets\/pdf\.worker\.min[^"'`\s)]+\.mjs/);
  assert.ok(workerMatch, 'Could not find pdf.worker.min-*.mjs asset reference in built JS bundle');
  const workerRes = await fetch(`${BASE_URL}${workerMatch[0]}`);
  assert.equal(workerRes.status, 200, `PDF worker ${workerMatch[0]} returned ${workerRes.status}`);
  const workerCt = workerRes.headers.get('content-type') || '';
  assert.ok(workerCt.includes('javascript'), `Expected JS MIME type for ${workerMatch[0]}, got ${workerCt}`);
});

if (state.sse) {
  await state.sse.stop();
}

console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) {
  process.exit(1);
}
