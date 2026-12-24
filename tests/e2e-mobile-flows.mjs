import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8095').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;
const ORIGIN_HTTP_LOCALHOST = 'http://localhost';
const ORIGIN_CAPACITOR = 'capacitor://localhost';
const ORIGIN_EVIL = 'https://evil.example';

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

// Strict cookie-less mobile fetch: NEVER stores or sends Cookie headers.
async function mobileFetch(path, opts = {}) {
  const {
    method = 'GET',
    origin = ORIGIN_HTTP_LOCALHOST,
    token,
    headers: extraHeaders = {},
    body,
    rawBody = false,
    signal,
  } = opts;

  const headers = new Headers(extraHeaders);
  if (origin !== null) headers.set('Origin', origin);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  assert.equal(headers.has('Cookie'), false, 'Mobile E2E must NEVER send Cookie headers');

  let payload = body;
  if (
    body !== undefined &&
    !rawBody &&
    !(body instanceof Uint8Array) &&
    !(body instanceof ArrayBuffer) &&
    typeof body !== 'string'
  ) {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    payload = JSON.stringify(body);
  }

  return fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
    signal,
  });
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
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

function makeValidPdf(text = 'NexDrive Phase 6B Mobile PDF QA Document - Hello World!') {
  const escape = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT\n/F1 18 Tf\n72 720 Td\n(${escape(text)}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}endstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'binary'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'binary');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

function makePng(width = 32, height = 32) {
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) {
      c ^= b;
      for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      raw[y * stride + 1 + x * 3] = (x * 8) & 0xff;
      raw[y * stride + 1 + x * 3 + 1] = (y * 8) & 0xff;
      raw[y * stride + 1 + x * 3 + 2] = 200;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeTinyMp3() {
  // Minimal valid MPEG1 Layer III frame (128kbps, 44.1kHz, mono = 417 bytes) repeated twice
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0xc4]);
  const frame = Buffer.alloc(417, 0x00);
  frameHeader.copy(frame, 0);
  return Buffer.concat([frame, frame]);
}

function makeMarkdown() {
  return Buffer.from(
    [
      '# NexDrive Mobile QA',
      '',
      'Verifying cookie-less Bearer fetch and inline preview on Capacitor.',
      '',
      '- PDF Range 206',
      '- PNG Thumbnail',
      '- Stream Ticket SSE',
      '',
    ].join('\n'),
    'utf8'
  );
}

async function chunkedUploadBearer({ spaceId, parentId, filename, mimeType, bytes, token, origin = ORIGIN_HTTP_LOCALHOST }) {
  const initRes = await mobileFetch('/uploads', {
    method: 'POST',
    origin,
    token,
    body: {
      space_id: spaceId,
      parent_id: parentId,
      filename,
      total_size: bytes.length,
      mime_type: mimeType,
    },
  });
  const initData = await readJson(initRes);
  assert.equal(initRes.status, 201, `Upload init failed for ${filename}: ${initRes.status} ${JSON.stringify(initData)}`);
  assert.ok(initData.id, `Missing upload id for ${filename}`);

  const putRes = await mobileFetch(`/uploads/${initData.id}/chunks/0`, {
    method: 'PUT',
    origin,
    token,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
    rawBody: true,
  });
  const putData = await readJson(putRes);
  assert.equal(putRes.status, 200, `Chunk PUT failed for ${filename}: ${putRes.status} ${JSON.stringify(putData)}`);

  const doneRes = await mobileFetch(`/uploads/${initData.id}/complete`, {
    method: 'POST',
    origin,
    token,
  });
  const doneData = await readJson(doneRes);
  assert.equal(doneRes.status, 201, `Upload complete failed for ${filename}: ${doneRes.status} ${JSON.stringify(doneData)}`);
  assert.ok(doneData.id, `Missing node id for ${filename}`);
  return doneData;
}

function parseHeaderList(val) {
  return (val || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// State & Fixtures
// ---------------------------------------------------------------------------
const ADMIN_EMAIL = process.env.QA_ADMIN_EMAIL || 'admin@phase6bqa.local';
const ADMIN_PASS = process.env.QA_ADMIN_PASS || 'V9#mK2!qL7xR4@pZ';

const pdfBytes = makeValidPdf();
const pngBytes = makePng(32, 32);
const mp3Bytes = makeTinyMp3();
const mdBytes = makeMarkdown();

const state = {
  accessToken: null,
  refreshToken: null,
  adminSecret: null,
  spaceId: null,
  folderId: null,
  pdfId: null,
  pdfVersionId: null,
  pngId: null,
  mp3Id: null,
  mdId: null,
  streamTicket: null,
};

console.log(`\nRunning NexDrive Phase 6B Exhaustive Mobile E2E (cookie-less Bearer-only) against ${BASE_URL}\n`);

// 1. Bootstrap & Mobile TOTP Auth
await test('Bootstrap admin (if needed) + real RFC 6238 TOTP enroll -> mobile Bearer tokens', async () => {
  const stRes = await mobileFetch('/system/status');
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.needs_setup, true, `Expected fresh DB (needs_setup=true), got ${JSON.stringify(st)}`);

  const setupRes = await mobileFetch('/setup', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, name: 'Phase 6B QA Admin', password: ADMIN_PASS },
  });
  const setupData = await readJson(setupRes);
  assert.equal(setupRes.status, 201, `Setup failed: ${setupRes.status} ${JSON.stringify(setupData)}`);
  assert.equal(setupData.mfa_setup_required, true);
  assert.ok(setupData.setup_token);

  const sRes = await mobileFetch('/auth/2fa/setup', {
    method: 'POST',
    token: setupData.setup_token,
  });
  const sData = await readJson(sRes);
  assert.equal(sRes.status, 200, `2FA setup failed: ${sRes.status} ${JSON.stringify(sData)}`);
  assert.ok(sData.secret && sData.secret.length >= 16);
  state.adminSecret = sData.secret;

  const code = generateTOTP(sData.secret, 0);
  const cRes = await mobileFetch('/auth/2fa/confirm', {
    method: 'POST',
    token: setupData.setup_token,
    body: { code, client_type: 'mobile' },
  });
  const cData = await readJson(cRes);
  assert.equal(cRes.status, 200, `2FA confirm failed: ${cRes.status} ${JSON.stringify(cData)}`);
  assert.ok(cData.auth?.access_token, 'Expected access_token');
  assert.ok(cData.auth?.refresh_token, 'Expected refresh_token');
  state.accessToken = cData.auth.access_token;
  state.refreshToken = cData.auth.refresh_token;
});

// 2. CORS preflight & GET checks for BOTH mobile origins + evil origin rejection
for (const origin of [ORIGIN_HTTP_LOCALHOST, ORIGIN_CAPACITOR]) {
  await test(`CORS OPTIONS & GET headers for Origin: ${origin} expose Range/Accept-Ranges/Content-Range/Content-Length`, async () => {
    const preflight = await mobileFetch('/nodes/00000000-0000-0000-0000-000000000000/download', {
      method: 'OPTIONS',
      origin,
      headers: {
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization, Range',
      },
    });
    assert.ok(preflight.status === 200 || preflight.status === 204, `Preflight status ${preflight.status}`);
    const acao = preflight.headers.get('access-control-allow-origin');
    assert.equal(acao, origin, `Expected exact ACAO '${origin}', got '${acao}'`);
    assert.notEqual(acao, '*');

    const allowHeaders = parseHeaderList(preflight.headers.get('access-control-allow-headers'));
    assert.ok(allowHeaders.includes('range'), `Allow-Headers missing 'range': ${allowHeaders.join(', ')}`);
    assert.ok(allowHeaders.includes('authorization'), `Allow-Headers missing 'authorization': ${allowHeaders.join(', ')}`);

    const exposeHeaders = parseHeaderList(preflight.headers.get('access-control-expose-headers'));
    for (const h of ['accept-ranges', 'content-range', 'content-length']) {
      assert.ok(exposeHeaders.includes(h), `Expose-Headers missing '${h}': ${exposeHeaders.join(', ')}`);
    }

    const getRes = await mobileFetch('/health', { origin });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('access-control-allow-origin'), origin);
    const getExpose = parseHeaderList(getRes.headers.get('access-control-expose-headers'));
    for (const h of ['accept-ranges', 'content-range', 'content-length']) {
      assert.ok(getExpose.includes(h), `GET Expose-Headers missing '${h}': ${getExpose.join(', ')}`);
    }
  });
}

await test(`CORS rejects unauthorized Origin: ${ORIGIN_EVIL}`, async () => {
  const preflight = await mobileFetch('/auth/stream-ticket', {
    method: 'OPTIONS',
    origin: ORIGIN_EVIL,
    headers: {
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Authorization, Content-Type',
    },
  });
  assert.equal(preflight.status, 403, `Expected 403 for evil preflight, got ${preflight.status}`);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
});

// 3. Folder + Chunked Uploads (PDF, PNG, MP3, MD) — Bearer only, Origin: http://localhost
await test('Create folder and chunk-upload PDF, PNG, MP3, and Markdown via Bearer only', async () => {
  const spacesRes = await mobileFetch('/spaces', { token: state.accessToken });
  assert.equal(spacesRes.status, 200);
  const spaces = await spacesRes.json();
  assert.ok(spaces.items?.length > 0, 'Expected at least one personal space');
  state.spaceId = spaces.items[0].id;

  const folderRes = await mobileFetch('/nodes/folder', {
    method: 'POST',
    token: state.accessToken,
    body: { space_id: state.spaceId, name: 'Mobile-QA-Folder' },
  });
  const folderData = await readJson(folderRes);
  assert.equal(folderRes.status, 201, `Folder create failed: ${folderRes.status} ${JSON.stringify(folderData)}`);
  state.folderId = folderData.id;

  const pdfNode = await chunkedUploadBearer({
    spaceId: state.spaceId,
    parentId: state.folderId,
    filename: 'sample-mobile.pdf',
    mimeType: 'application/pdf',
    bytes: pdfBytes,
    token: state.accessToken,
  });
  state.pdfId = pdfNode.id;

  const pngNode = await chunkedUploadBearer({
    spaceId: state.spaceId,
    parentId: state.folderId,
    filename: 'sample-mobile.png',
    mimeType: 'image/png',
    bytes: pngBytes,
    token: state.accessToken,
  });
  state.pngId = pngNode.id;

  const mp3Node = await chunkedUploadBearer({
    spaceId: state.spaceId,
    parentId: state.folderId,
    filename: 'sample-mobile.mp3',
    mimeType: 'audio/mpeg',
    bytes: mp3Bytes,
    token: state.accessToken,
  });
  state.mp3Id = mp3Node.id;

  const mdNode = await chunkedUploadBearer({
    spaceId: state.spaceId,
    parentId: state.folderId,
    filename: 'sample-mobile.md',
    mimeType: 'text/markdown',
    bytes: mdBytes,
    token: state.accessToken,
  });
  state.mdId = mdNode.id;

  // Also grab current PDF version id for version download ticket test
  const verRes = await mobileFetch(`/nodes/${state.pdfId}/versions`, { token: state.accessToken });
  const verData = await readJson(verRes);
  assert.equal(verRes.status, 200, `Versions list failed: ${verRes.status} ${JSON.stringify(verData)}`);
  assert.ok(verData.items?.length >= 1, `Expected >=1 version for uploaded PDF, got ${JSON.stringify(verData)}`);
  state.pdfVersionId = verData.items[0].id;
});

// 4. Bearer Media Fetches (PDF Range, PNG thumbnail, PNG inline, MD text)
await test('PDF fetch with Bearer + Range: bytes=0-63 returns 206, Content-Range, exact ACAO, exact bytes', async () => {
  const res = await mobileFetch(`/nodes/${state.pdfId}/download?inline=1`, {
    token: state.accessToken,
    headers: { Range: 'bytes=0-63' },
  });
  assert.ok(res.status === 206 || res.status === 200, `Expected 206/200, got ${res.status}`);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN_HTTP_LOCALHOST);
  const expose = parseHeaderList(res.headers.get('access-control-expose-headers'));
  for (const h of ['accept-ranges', 'content-range', 'content-length']) {
    assert.ok(expose.includes(h), `Missing exposed header '${h}'`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (res.status === 206) {
    const cr = res.headers.get('content-range');
    assert.ok(cr && cr.startsWith(`bytes 0-63/${pdfBytes.length}`), `Unexpected Content-Range: ${cr}`);
    assert.equal(buf.length, 64);
    assert.ok(buf.equals(pdfBytes.subarray(0, 64)), 'PDF Range bytes mismatch');
  } else {
    assert.ok(buf.equals(pdfBytes), 'PDF full bytes mismatch');
  }
});

await test('PNG thumbnail fetch with Bearer succeeds (200 after media-worker)', async () => {
  let lastStatus = 0;
  for (let i = 0; i < 30; i++) {
    const res = await mobileFetch(`/nodes/${state.pngId}/thumbnail`, { token: state.accessToken });
    lastStatus = res.status;
    if (res.status === 200) {
      assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN_HTTP_LOCALHOST);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 0, 'Thumbnail body empty');
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.fail(`Thumbnail did not return 200 within 15s (last status: ${lastStatus})`);
});

await test('PNG inline image & Markdown text fetch with Bearer return 200 and exact bytes', async () => {
  const imgRes = await mobileFetch(`/nodes/${state.pngId}/download?inline=1`, { token: state.accessToken });
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('access-control-allow-origin'), ORIGIN_HTTP_LOCALHOST);
  const imgBuf = Buffer.from(await imgRes.arrayBuffer());
  assert.ok(imgBuf.equals(pngBytes), 'PNG bytes mismatch');

  const mdRes = await mobileFetch(`/nodes/${state.mdId}/download?inline=1`, { token: state.accessToken });
  assert.equal(mdRes.status, 200);
  assert.equal(mdRes.headers.get('access-control-allow-origin'), ORIGIN_HTTP_LOCALHOST);
  const mdText = await mdRes.text();
  assert.equal(mdText, mdBytes.toString('utf8'), 'Markdown text mismatch');
});

// 5. Unauthenticated media fetch -> 401
await test('Unauthenticated media & SSE requests (no Bearer, no ticket) return 401', async () => {
  for (const p of [
    `/nodes/${state.pdfId}/download`,
    `/nodes/${state.pngId}/thumbnail`,
    `/nodes/${state.pdfId}/versions/${state.pdfVersionId}/download`,
    '/events',
  ]) {
    const res = await mobileFetch(p);
    assert.equal(res.status, 401, `Expected 401 for unauthenticated ${p}, got ${res.status}`);
  }
});

// 6. Stream Ticket lifecycle & security
await test('POST /auth/stream-ticket rejects unauthenticated (401) and issues opaque ticket for Bearer mobile', async () => {
  const unauth = await mobileFetch('/auth/stream-ticket', { method: 'POST' });
  assert.ok(
    unauth.status === 401 || unauth.status === 403,
    `Expected 401/403 for unauthenticated POST /auth/stream-ticket, got ${unauth.status}`
  );

  const res = await mobileFetch('/auth/stream-ticket', {
    method: 'POST',
    origin: ORIGIN_HTTP_LOCALHOST,
    token: state.accessToken,
  });
  const data = await readJson(res);
  assert.equal(res.status, 200, `stream-ticket failed: ${res.status} ${JSON.stringify(data)}`);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN_HTTP_LOCALHOST);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(typeof data.ticket === 'string' && data.ticket.length >= 32, 'Expected opaque >=32 char ticket');
  assert.equal(data.expires_in, 300);
  // Ensure ticket is NOT a JWT
  assert.equal(data.ticket.includes('.'), false, 'Stream ticket must be opaque, not a JWT');
  state.streamTicket = data.ticket;

  // Also verify capacitor://localhost origin works
  const capRes = await mobileFetch('/auth/stream-ticket', {
    method: 'POST',
    origin: ORIGIN_CAPACITOR,
    token: state.accessToken,
  });
  assert.equal(capRes.status, 200);
  assert.equal(capRes.headers.get('access-control-allow-origin'), ORIGIN_CAPACITOR);
});

await test('Stream ticket works (NO Bearer) on media download Range 206, thumbnail 200, version download 200, SSE 200', async () => {
  const t = encodeURIComponent(state.streamTicket);

  // MP3 Range 0-15 -> 206
  const mediaRes = await mobileFetch(`/nodes/${state.mp3Id}/download?ticket=${t}`, {
    headers: { Range: 'bytes=0-15' },
  });
  assert.equal(mediaRes.status, 206, `Expected 206 for MP3 Range with ticket, got ${mediaRes.status}`);
  assert.equal(mediaRes.headers.get('access-control-allow-origin'), ORIGIN_HTTP_LOCALHOST);
  const cr = mediaRes.headers.get('content-range');
  assert.ok(cr && cr.startsWith(`bytes 0-15/${mp3Bytes.length}`), `Unexpected Content-Range: ${cr}`);
  const mediaBuf = Buffer.from(await mediaRes.arrayBuffer());
  assert.ok(mediaBuf.equals(mp3Bytes.subarray(0, 16)), 'MP3 range bytes mismatch');

  // PNG thumbnail -> 200
  const thumbRes = await mobileFetch(`/nodes/${state.pngId}/thumbnail?ticket=${t}`);
  assert.equal(thumbRes.status, 200, `Expected 200 for thumbnail with ticket, got ${thumbRes.status}`);
  const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
  assert.ok(thumbBuf.length > 0);

  // PDF version download -> 200
  const verRes = await mobileFetch(`/nodes/${state.pdfId}/versions/${state.pdfVersionId}/download?ticket=${t}`);
  assert.equal(verRes.status, 200, `Expected 200 for version download with ticket, got ${verRes.status}`);
  const verBuf = Buffer.from(await verRes.arrayBuffer());
  assert.ok(verBuf.equals(pdfBytes), 'PDF version download bytes mismatch');

  // SSE /events -> 200 text/event-stream
  const sseAbort = new AbortController();
  try {
    const sseRes = await mobileFetch(`/events?ticket=${t}`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200, `Expected 200 for /events?ticket=..., got ${sseRes.status}`);
    const ct = (sseRes.headers.get('content-type') || '').toLowerCase();
    assert.ok(ct.includes('text/event-stream'), `Expected text/event-stream, got '${ct}'`);
  } finally {
    sseAbort.abort();
  }
});

await test('Stream ticket security: REJECTED (401) on GET /nodes, DELETE /nodes/{id}, POST /nodes/folder, and invalid ticket', async () => {
  const t = encodeURIComponent(state.streamTicket);

  const listNodes = await mobileFetch(`/nodes?ticket=${t}`);
  assert.equal(listNodes.status, 401, `Expected 401 on GET /nodes?ticket=..., got ${listNodes.status}`);

  const delNode = await mobileFetch(`/nodes/${state.mdId}?ticket=${t}`, { method: 'DELETE' });
  assert.ok(
    delNode.status === 401 || delNode.status === 403,
    `Expected 401/403 on DELETE /nodes/{id}?ticket=..., got ${delNode.status}`
  );

  const mkFolder = await mobileFetch(`/nodes/folder?ticket=${t}`, {
    method: 'POST',
    body: { space_id: state.spaceId, name: 'Should-Fail' },
  });
  assert.ok(
    mkFolder.status === 401 || mkFolder.status === 403,
    `Expected 401/403 on POST /nodes/folder?ticket=..., got ${mkFolder.status}`
  );

  // Confirm md node still exists (DELETE was genuinely rejected)
  const stillThere = await mobileFetch(`/nodes/${state.mdId}`, { token: state.accessToken });
  assert.equal(stillThere.status, 200, 'MD node must still exist after rejected ticket DELETE');

  const bogus = await mobileFetch(`/nodes/${state.mp3Id}/download?ticket=bogus_invalid_ticket_value`);
  assert.equal(bogus.status, 401, `Expected 401 for invalid ticket, got ${bogus.status}`);
});

await test('POST /auth/logout (cookie-less JSON refresh_token) IMMEDIATELY invalidates stream ticket (401)', async () => {
  const logoutRes = await mobileFetch('/auth/logout', {
    method: 'POST',
    origin: ORIGIN_HTTP_LOCALHOST,
    body: { refresh_token: state.refreshToken },
  });
  assert.ok(
    logoutRes.status === 200 || logoutRes.status === 204,
    `Expected 200/204 from mobile logout, got ${logoutRes.status}`
  );
  assert.equal(logoutRes.headers.get('access-control-allow-origin'), ORIGIN_HTTP_LOCALHOST);

  const t = encodeURIComponent(state.streamTicket);
  const mediaAfter = await mobileFetch(`/nodes/${state.mp3Id}/download?ticket=${t}`);
  assert.equal(mediaAfter.status, 401, `Expected 401 on media download after logout, got ${mediaAfter.status}`);

  const thumbAfter = await mobileFetch(`/nodes/${state.pngId}/thumbnail?ticket=${t}`);
  assert.equal(thumbAfter.status, 401, `Expected 401 on thumbnail after logout, got ${thumbAfter.status}`);

  const eventsAfter = await mobileFetch(`/events?ticket=${t}`);
  assert.equal(eventsAfter.status, 401, `Expected 401 on /events after logout, got ${eventsAfter.status}`);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  process.exit(1);
}
