import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8095').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@collabora-qa.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Vault#Phase6D!2026Test';
const ADMIN_TOTP_SECRET = process.env.ADMIN_TOTP_SECRET || '';
const SAVE_CREDS_PATH = process.env.SAVE_CREDS_PATH || '';

const EXPECTED_CSP_FRAME_ANCESTORS =
  "frame-ancestors 'self' http://localhost https://localhost capacitor://localhost;";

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

async function apiFetch(reqPath, opts = {}) {
  const {
    method = 'GET',
    token,
    publicToken,
    headers: extraHeaders = {},
    body,
    rawBody = false,
  } = opts;

  const headers = new Headers(extraHeaders);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (publicToken) headers.set('X-Public-Token', publicToken);

  let payload = body;
  if (
    body !== undefined &&
    !rawBody &&
    !(body instanceof Uint8Array) &&
    !(body instanceof ArrayBuffer) &&
    typeof body !== 'string'
  ) {
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    payload = JSON.stringify(body);
  }

  const url = reqPath.startsWith('http') ? reqPath : `${API_BASE}${reqPath}`;
  return fetch(url, { method, headers, body: payload });
}

async function apiJson(reqPath, opts = {}) {
  const res = await apiFetch(reqPath, opts);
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

function base32Decode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(str).toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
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

function assertZipHeader(buf, label) {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 100, `${label}: expected non-empty ZIP buffer, got ${buf?.length}`);
  assert.equal(buf[0], 0x50, `${label}: missing ZIP P (0x50)`);
  assert.equal(buf[1], 0x4b, `${label}: missing ZIP K (0x4b)`);
  assert.equal(buf[2], 0x03, `${label}: missing ZIP 0x03`);
  assert.equal(buf[3], 0x04, `${label}: missing ZIP 0x04`);
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

console.log(`Running NexDrive Phase 6D Collabora WOPI E2E Suite against ${BASE_URL}\n`);

const suffix = Date.now().toString(36);
const state = {
  adminToken: '',
  adminTotpSecret: ADMIN_TOTP_SECRET,
  spaceId: '',
  folderId: '',
  docs: {
    docx: { node: null, config: null, originalBytes: null, originalSha: '' },
    xlsx: { node: null, config: null, originalBytes: null, originalSha: '' },
    pptx: { node: null, config: null, originalBytes: null, originalSha: '' },
  },
  publicShareToken: '',
  publicConfig: null,
};

// ---------------------------------------------------------------------------
// 0. Bootstrap / Auth + Mandatory 2FA TOTP Enrollment
// ---------------------------------------------------------------------------

await test('0. Admin setup/login with mandatory TOTP 2FA enrollment', async () => {
  const sys = await apiJson('/system/status');
  assert.equal(sys.status, 200, sys.text);

  let authPayload;
  if (sys.json.needs_setup) {
    const setup = await apiJson('/setup', {
      method: 'POST',
      body: {
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        name: 'Collabora QA Admin',
      },
    });
    assert.ok(setup.status === 200 || setup.status === 201, `Setup failed (${setup.status}): ${setup.text}`);
    authPayload = setup.json;
  } else {
    const login = await apiJson('/auth/login', {
      method: 'POST',
      body: {
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        client_type: 'mobile',
      },
    });
    assert.equal(login.status, 200, `Login failed (${login.status}): ${login.text}`);
    authPayload = login.json;
  }

  if ((authPayload.mfa_setup_required || authPayload.requires_2fa_setup) && authPayload.setup_token) {
    const sRes = await apiJson('/auth/2fa/setup', {
      method: 'POST',
      token: authPayload.setup_token,
    });
    assert.equal(sRes.status, 200, `2FA setup failed: ${sRes.text}`);
    const secret = sRes.json.secret;
    assert.ok(secret && secret.length >= 16, 'Invalid TOTP secret');
    state.adminTotpSecret = secret;

    const code = generateTOTP(secret, 0);
    const cRes = await apiJson('/auth/2fa/confirm', {
      method: 'POST',
      token: authPayload.setup_token,
      body: { code, client_type: 'mobile' },
    });
    assert.equal(cRes.status, 200, `2FA confirm failed: ${cRes.text}`);
    state.adminToken = cRes.json.auth?.access_token || cRes.json.access_token || '';
  } else if ((authPayload.mfa_required || authPayload.requires_2fa) && authPayload.challenge_token) {
    assert.ok(state.adminTotpSecret, 'Account requires 2FA; set ADMIN_TOTP_SECRET env var');
    const code = generateTOTP(state.adminTotpSecret, 0);
    const vRes = await apiJson('/auth/2fa/verify', {
      method: 'POST',
      body: {
        challenge_token: authPayload.challenge_token,
        code,
        client_type: 'mobile',
      },
    });
    assert.equal(vRes.status, 200, `2FA verify failed: ${vRes.text}`);
    state.adminToken = vRes.json.auth?.access_token || vRes.json.access_token || '';
  } else if (authPayload.access_token) {
    state.adminToken = authPayload.access_token;
  } else {
    throw new Error(`Unexpected auth payload: ${JSON.stringify(authPayload)}`);
  }

  assert.ok(state.adminToken, 'Expected admin access_token');

  if (SAVE_CREDS_PATH) {
    fs.mkdirSync(path.dirname(path.resolve(SAVE_CREDS_PATH)), { recursive: true });
    fs.writeFileSync(
      SAVE_CREDS_PATH,
      JSON.stringify(
        {
          email: ADMIN_EMAIL,
          password: ADMIN_PASSWORD,
          totp_secret: state.adminTotpSecret,
          access_token: state.adminToken,
        },
        null,
        2
      )
    );
  }

  const spaces = await apiJson('/spaces', { token: state.adminToken });
  assert.equal(spaces.status, 200, spaces.text);
  const items = spaces.json.items || spaces.json.spaces || spaces.json;
  const personal = items.find((s) => s.type === 'personal') || items[0];
  assert.ok(personal?.id, 'Expected personal space');
  state.spaceId = personal.id;

  const folder = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.spaceId,
      name: `Collabora-QA-${suffix}`,
    },
  });
  assert.equal(folder.status, 201, folder.text);
  state.folderId = folder.json.id;
});

// ---------------------------------------------------------------------------
// 1. Ensure Collabora Ready & Check /office/hosting/discovery Headers
// ---------------------------------------------------------------------------

await test('1. Collabora status ready (engine=collabora) and /office/hosting/discovery headers', async () => {
  let st = await apiJson('/office/status', { token: state.adminToken });
  assert.equal(st.status, 200, st.text);
  assert.equal(st.json.enabled, true, JSON.stringify(st.json));
  assert.equal(st.json.engine, 'collabora', JSON.stringify(st.json));

  if (!st.json.ready) {
    const wakeStart = Date.now();
    const wakeRes = await apiJson('/office/wake', { method: 'POST', token: state.adminToken });
    assert.ok(wakeRes.status === 200 || wakeRes.status === 202, `Wake failed (${wakeRes.status}): ${wakeRes.text}`);

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      st = await apiJson('/office/status', { token: state.adminToken });
      if (st.status === 200 && st.json.ready) {
        console.log(`        (Collabora woke in ${((Date.now() - wakeStart) / 1000).toFixed(2)}s)`);
        break;
      }
      await sleep(1500);
    }
  }

  assert.equal(st.json.ready, true, `Collabora did not become ready: ${JSON.stringify(st.json)}`);
  assert.equal(st.json.engine, 'collabora');

  const cap = await apiJson('/capabilities');
  assert.equal(cap.status, 200, cap.text);
  assert.equal(cap.json.office_enabled, true);
  assert.equal(cap.json.office_engine, 'collabora');
  assert.equal(cap.json.office_ready, true);

  const discRes = await fetch(`${BASE_URL}/office/hosting/discovery`);
  assert.equal(discRes.status, 200, `Discovery returned HTTP ${discRes.status}`);
  const discXml = await discRes.text();
  assert.ok(discXml.includes('<wopi-discovery'), 'Discovery XML missing <wopi-discovery');

  const csp = discRes.headers.get('content-security-policy') || '';
  assert.ok(
    csp.includes(EXPECTED_CSP_FRAME_ANCESTORS),
    `Expected CSP to contain "${EXPECTED_CSP_FRAME_ANCESTORS}", got "${csp}"`
  );
  const xfo = discRes.headers.get('x-frame-options');
  assert.equal(xfo, null, `Expected NO X-Frame-Options header on /office/hosting/discovery, got "${xfo}"`);
});

// ---------------------------------------------------------------------------
// 2. Create .docx, .xlsx, .pptx via /api/v1/office/documents
// ---------------------------------------------------------------------------

await test('2. Create .docx, .xlsx, and .pptx documents via /api/v1/office/documents', async () => {
  const specs = [
    { key: 'docx', name: `qa-doc-${suffix}.docx`, template_id: 'blank-docx', doc_type: 'word' },
    { key: 'xlsx', name: `qa-sheet-${suffix}.xlsx`, template_id: 'blank-xlsx', doc_type: 'cell' },
    { key: 'pptx', name: `qa-slides-${suffix}.pptx`, template_id: 'blank-pptx', doc_type: 'slide' },
  ];

  for (const s of specs) {
    const created = await apiJson('/office/documents', {
      method: 'POST',
      token: state.adminToken,
      body: {
        space_id: state.spaceId,
        parent_id: state.folderId,
        name: s.name,
        template_id: s.template_id,
        doc_type: s.doc_type,
      },
    });
    assert.equal(created.status, 201, `Create ${s.name}: ${created.text}`);
    assert.ok(created.json.name.endsWith(`.${s.key}`), `Expected .${s.key}, got ${created.json.name}`);
    assert.ok(created.json.size_bytes > 0, `Expected size_bytes > 0 for ${s.name}`);
    state.docs[s.key].node = created.json;
  }
});

// ---------------------------------------------------------------------------
// 3. Editor Config Assertions for .docx, .xlsx, .pptx
// ---------------------------------------------------------------------------

await test('3. GET /api/v1/office/files/{nodeId}/config returns valid Collabora WOPI config', async () => {
  const nowMs = Date.now();
  for (const ext of ['docx', 'xlsx', 'pptx']) {
    const entry = state.docs[ext];
    const cfgRes = await apiJson(`/office/files/${entry.node.id}/config?type=mobile`, {
      token: state.adminToken,
    });
    assert.equal(cfgRes.status, 200, `Config ${ext}: ${cfgRes.text}`);
    const cfg = cfgRes.json;
    assert.equal(cfg.engine, 'collabora', `${ext}: expected engine=collabora, got ${cfg.engine}`);
    assert.ok(typeof cfg.action_url === 'string' && cfg.action_url.startsWith('/office/'), `${ext}: action_url should start with /office/, got ${cfg.action_url}`);
    assert.ok(cfg.action_url.includes('WOPISrc='), `${ext}: action_url missing WOPISrc=`);
    assert.ok(typeof cfg.wopi_access_token === 'string' && cfg.wopi_access_token.length > 20, `${ext}: missing wopi_access_token`);
    assert.ok(typeof cfg.wopi_access_token_ttl === 'number' && cfg.wopi_access_token_ttl > nowMs, `${ext}: wopi_access_token_ttl must be future Unix ms, got ${cfg.wopi_access_token_ttl}`);
    assert.equal(cfg.can_edit, true, `${ext}: expected can_edit=true`);
    entry.config = cfg;
  }
});

// ---------------------------------------------------------------------------
// 4. WOPI CheckFileInfo & GetFile for .docx, .xlsx, .pptx
// ---------------------------------------------------------------------------

await test('4. WOPI CheckFileInfo and GetFile succeed for .docx, .xlsx, .pptx', async () => {
  for (const ext of ['docx', 'xlsx', 'pptx']) {
    const entry = state.docs[ext];
    const tok = encodeURIComponent(entry.config.wopi_access_token);

    const infoRes = await apiJson(`/wopi/files/${entry.node.id}?access_token=${tok}`);
    assert.equal(infoRes.status, 200, `CheckFileInfo ${ext}: ${infoRes.text}`);
    const info = infoRes.json;
    assert.equal(info.BaseFileName, entry.node.name);
    assert.equal(info.UserCanWrite, true);
    assert.equal(info.ReadOnly, false);
    assert.equal(info.SupportsUpdate, true);
    assert.ok(info.Size > 0, `${ext}: expected Size > 0`);
    assert.ok(info.Version, `${ext}: expected Version`);
    assert.equal(infoRes.res.headers.get('x-wopi-itemversion'), String(info.Version));

    const getRes = await apiFetch(`/wopi/files/${entry.node.id}/contents?access_token=${tok}`);
    assert.equal(getRes.status, 200, `GetFile ${ext}: HTTP ${getRes.status}`);
    const itemVer = getRes.headers.get('x-wopi-itemversion');
    assert.ok(itemVer, `${ext}: GetFile missing X-WOPI-ItemVersion header`);
    const buf = Buffer.from(await getRes.arrayBuffer());
    assertZipHeader(buf, `GetFile ${ext}`);
    assert.equal(buf.length, info.Size, `${ext}: downloaded size mismatch`);

    entry.originalBytes = buf;
    entry.originalSha = sha256Hex(buf);
  }
});

// ---------------------------------------------------------------------------
// 5. WOPI PutFile (no CSRF token / no cookies) -> v2 + SHA-256 + Audit Log
// ---------------------------------------------------------------------------

await test('5. WOPI PutFile updates .docx to v2 without CSRF token, updates SHA-256, and logs audit event', async () => {
  const entry = state.docs.docx;
  const tok = encodeURIComponent(entry.config.wopi_access_token);

  // Build a spec-compliant updated OOXML ZIP by updating the EOCD comment field
  // (keeps the archive 100% valid for LibreOffice/Collabora while changing size & SHA-256).
  const marker = Buffer.from(`collabora-qa-v2-${suffix}`);
  const eocdOffset = entry.originalBytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdOffset >= 0, 'Expected ZIP End-of-Central-Directory record');
  const existingCommentLen = entry.originalBytes.readUInt16LE(eocdOffset + 20);
  const baseNoComment = entry.originalBytes.subarray(0, eocdOffset + 22);
  const newEocd = Buffer.from(baseNoComment);
  newEocd.writeUInt16LE(marker.length, eocdOffset + 20);
  assert.ok(existingCommentLen >= 0);
  const updatedBytes = Buffer.concat([newEocd, marker]);
  const expectedSha = sha256Hex(updatedBytes);
  assert.notEqual(expectedSha, entry.originalSha);

  const putRes = await apiJson(`/wopi/files/${entry.node.id}/contents?access_token=${tok}`, {
    method: 'POST',
    rawBody: true,
    body: updatedBytes,
    headers: {
      'Content-Type': 'application/octet-stream',
    },
  });
  assert.equal(putRes.status, 200, `PutFile failed (${putRes.status}): ${putRes.text}`);
  assert.equal(String(putRes.json.ItemVersion), '2', `Expected ItemVersion 2, got ${putRes.text}`);
  assert.equal(putRes.res.headers.get('x-wopi-itemversion'), '2');

  // Verify CheckFileInfo reflects v2 & new size
  const infoRes = await apiJson(`/wopi/files/${entry.node.id}?access_token=${tok}`);
  assert.equal(infoRes.status, 200, infoRes.text);
  assert.equal(String(infoRes.json.Version), '2');
  assert.equal(infoRes.json.Size, updatedBytes.length);

  // Verify node download SHA-256 updated
  const dlRes = await apiFetch(`/nodes/${entry.node.id}/download`, { token: state.adminToken });
  assert.equal(dlRes.status, 200, `Download v2 failed: ${dlRes.status}`);
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  assert.equal(sha256Hex(dlBuf), expectedSha, 'Downloaded v2 SHA-256 mismatch');

  // Verify node metadata SHA-256
  const nodeRes = await apiJson(`/nodes/${entry.node.id}`, { token: state.adminToken });
  assert.equal(nodeRes.status, 200, nodeRes.text);
  assert.equal(nodeRes.json.sha256, expectedSha, 'Node metadata sha256 not updated');

  // Verify audit log records OFFICE_DOC_SAVED (security.EventOfficeDocSaved)
  const auditRes = await apiJson('/admin/security/audit-logs?event_type=OFFICE_DOC_SAVED&limit=50', {
    token: state.adminToken,
  });
  assert.equal(auditRes.status, 200, `Audit log fetch failed: ${auditRes.text}`);
  const items = auditRes.json.items || [];
  const matching = items.find(
    (it) =>
      String(it.target_resource || it.resource || it.target || '').includes(entry.node.id) &&
      (it.event_type === 'OFFICE_DOC_SAVED' || it.action === 'OFFICE_DOC_SAVED')
  );
  assert.ok(matching, `Expected OFFICE_DOC_SAVED audit entry for node ${entry.node.id}. Got ${items.length} items`);
  const meta = matching.metadata_json || matching.metadata || matching.details || {};
  assert.equal(meta.engine, 'collabora', `Expected audit metadata engine=collabora, got ${JSON.stringify(meta)}`);
  assert.equal(meta.protocol, 'wopi', `Expected audit metadata protocol=wopi, got ${JSON.stringify(meta)}`);
  assert.equal(meta.version_number, 2, `Expected audit metadata version_number=2, got ${JSON.stringify(meta)}`);
});

// ---------------------------------------------------------------------------
// 6. WOPI Security Checks
// ---------------------------------------------------------------------------

await test('6. WOPI security checks (invalid/missing/mismatched tokens -> 401, public readonly -> 403)', async () => {
  const docxId = state.docs.docx.node.id;
  const xlsxId = state.docs.xlsx.node.id;
  const docxToken = state.docs.docx.config.wopi_access_token;

  // Missing token -> 401
  assert.equal((await apiFetch(`/wopi/files/${docxId}`)).status, 401);
  assert.equal((await apiFetch(`/wopi/files/${docxId}/contents`)).status, 401);
  assert.equal(
    (await apiFetch(`/wopi/files/${docxId}/contents`, { method: 'POST', rawBody: true, body: Buffer.from('x') })).status,
    401
  );

  // Invalid token -> 401
  assert.equal((await apiFetch(`/wopi/files/${docxId}?access_token=not-a-valid-jwt`)).status, 401);
  assert.equal((await apiFetch(`/wopi/files/${docxId}/contents?access_token=not-a-valid-jwt`)).status, 401);
  assert.equal(
    (
      await apiFetch(`/wopi/files/${docxId}/contents?access_token=not-a-valid-jwt`, {
        method: 'POST',
        rawBody: true,
        body: Buffer.from('x'),
      })
    ).status,
    401
  );

  // Mismatched nodeId token (docx token used on xlsx) -> 401
  const encDocxTok = encodeURIComponent(docxToken);
  assert.equal((await apiFetch(`/wopi/files/${xlsxId}?access_token=${encDocxTok}`)).status, 401);
  assert.equal((await apiFetch(`/wopi/files/${xlsxId}/contents?access_token=${encDocxTok}`)).status, 401);
  assert.equal(
    (
      await apiFetch(`/wopi/files/${xlsxId}/contents?access_token=${encDocxTok}`, {
        method: 'POST',
        rawBody: true,
        body: Buffer.from('x'),
      })
    ).status,
    401
  );

  // Public share config -> can_edit: false, permission=readonly, PutFile -> 403
  const pubLinkRes = await apiJson(`/nodes/${docxId}/public-links`, {
    method: 'POST',
    token: state.adminToken,
    body: { permission: 'viewer' },
  });
  assert.ok(pubLinkRes.status === 200 || pubLinkRes.status === 201, `Create public link failed: ${pubLinkRes.text}`);
  const shareTok = pubLinkRes.json.token || pubLinkRes.json.share_token;
  assert.ok(shareTok, `Missing public share token in ${pubLinkRes.text}`);
  state.publicShareToken = shareTok;

  const pubCfgRes = await apiJson(`/office/public/${encodeURIComponent(shareTok)}/config?type=mobile`);
  assert.equal(pubCfgRes.status, 200, `Public office config failed: ${pubCfgRes.text}`);
  assert.equal(pubCfgRes.json.engine, 'collabora');
  assert.equal(pubCfgRes.json.can_edit, false);
  assert.ok(
    pubCfgRes.json.action_url.includes('permission=readonly'),
    `Expected permission=readonly in public action_url, got ${pubCfgRes.json.action_url}`
  );
  state.publicConfig = pubCfgRes.json;

  const pubWopiTok = encodeURIComponent(pubCfgRes.json.wopi_access_token);
  const pubInfo = await apiJson(`/wopi/files/${docxId}?access_token=${pubWopiTok}`);
  assert.equal(pubInfo.status, 200, pubInfo.text);
  assert.equal(pubInfo.json.UserCanWrite, false);
  assert.equal(pubInfo.json.ReadOnly, true);

  const pubPut = await apiFetch(`/wopi/files/${docxId}/contents?access_token=${pubWopiTok}`, {
    method: 'POST',
    rawBody: true,
    body: Buffer.from('unauthorized overwrite'),
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(pubPut.status, 403, `Expected 403 on public readonly WOPI PutFile, got ${pubPut.status}`);
});

// ---------------------------------------------------------------------------
// Optional state output for follow-up browser QA
// ---------------------------------------------------------------------------

if (SAVE_CREDS_PATH && fs.existsSync(SAVE_CREDS_PATH)) {
  const existing = JSON.parse(fs.readFileSync(SAVE_CREDS_PATH, 'utf8'));
  fs.writeFileSync(
    SAVE_CREDS_PATH,
    JSON.stringify(
      {
        ...existing,
        space_id: state.spaceId,
        folder_id: state.folderId,
        folder_name: `Collabora-QA-${suffix}`,
        docx_id: state.docs.docx.node?.id,
        docx_name: state.docs.docx.node?.name,
        xlsx_id: state.docs.xlsx.node?.id,
        xlsx_name: state.docs.xlsx.node?.name,
        pptx_id: state.docs.pptx.node?.id,
        pptx_name: state.docs.pptx.node?.name,
        public_share_token: state.publicShareToken,
      },
      null,
      2
    )
  );
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
