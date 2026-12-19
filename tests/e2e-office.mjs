import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;
const OFFICE_JWT_SECRET = process.env.OFFICE_JWT_SECRET || 'phase4_qa_office_jwt_secret_key_min_32_bytes_2026';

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

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function signHS256(payload, secret = OFFICE_JWT_SECRET) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const claims = { iat: now, exp: now + 600, ...payload };
  const body = b64url(JSON.stringify(claims));
  const sig = b64url(crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

function verifyHS256(token, secret = OFFICE_JWT_SECRET) {
  const parts = String(token || '').split('.');
  assert.equal(parts.length, 3, `Expected 3 JWT segments, got ${parts.length}`);
  const [h, b, s] = parts;
  const header = JSON.parse(b64urlDecode(h).toString('utf8'));
  assert.equal(header.alg, 'HS256', `Expected HS256 alg, got ${header.alg}`);
  const expectedSig = b64url(crypto.createHmac('sha256', secret).update(`${h}.${b}`).digest());
  const a = Buffer.from(s);
  const c = Buffer.from(expectedSig);
  assert.equal(a.length, c.length, 'JWT signature length mismatch');
  assert.ok(crypto.timingSafeEqual(a, c), 'JWT signature verification failed');
  return JSON.parse(b64urlDecode(b).toString('utf8'));
}

function assertValidOOXMLZip(buf, label) {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 200, `${label}: expected non-empty OOXML ZIP (>200 bytes), got ${buf?.length}`);
  // Local file header PK\x03\x04
  assert.equal(buf[0], 0x50, `${label}: missing ZIP P magic`);
  assert.equal(buf[1], 0x4b, `${label}: missing ZIP K magic`);
  assert.equal(buf[2], 0x03, `${label}: missing ZIP 0x03 magic`);
  assert.equal(buf[3], 0x04, `${label}: missing ZIP 0x04 magic`);
  // Every OOXML archive contains [Content_Types].xml
  assert.ok(buf.includes(Buffer.from('[Content_Types].xml')), `${label}: missing [Content_Types].xml in archive`);
}

function findStorageFileByName(name) {
  const storageRoot = path.resolve(process.cwd(), 'data', 'storage');
  const results = [];
  function walk(dir) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === '.versions') continue;
        walk(full);
      } else if (ent.name === name) {
        results.push(full);
      }
    }
  }
  walk(storageRoot);
  return results;
}

function dockerComposeExec(args) {
  return execFileSync('docker', ['compose', 'exec', '-T', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function dockerComposeExecBuf(args) {
  return execFileSync('docker', ['compose', 'exec', '-T', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 25 * 1024 * 1024,
  });
}

async function ensureUser(adminToken, email, password, name) {
  const list = await apiJson('/admin/users?limit=100', { token: adminToken });
  assert.equal(list.status, 200, list.text);
  const existing = (list.json.items || list.json.users || list.json || []).find(
    (u) => u.email?.toLowerCase() === email.toLowerCase()
  );
  if (existing) {
    const login = await apiJson('/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    if (login.status === 200) {
      return { user: login.json.user, token: login.json.access_token };
    }
    // Reset password or fail cleanly
    throw new Error(`Existing user ${email} could not login (${login.status}): ${login.text}`);
  }
  const create = await apiJson('/admin/users', {
    method: 'POST',
    token: adminToken,
    body: { email, password, name, role: 'user' },
  });
  assert.equal(create.status, 201, `Create user ${email}: ${create.text}`);
  const login = await apiJson('/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  assert.equal(login.status, 200, `Login user ${email}: ${login.text}`);
  return { user: login.json.user, token: login.json.access_token };
}

async function getAuditLogs(adminToken, eventType) {
  const res = await apiJson(`/admin/security/audit-logs?event_type=${encodeURIComponent(eventType)}&limit=100`, {
    token: adminToken,
  });
  assert.equal(res.status, 200, res.text);
  return res.json.items || [];
}

async function getMe(token) {
  const res = await apiJson('/auth/me', { token });
  assert.equal(res.status, 200, res.text);
  return res.json.user || res.json;
}

async function downloadNodeBytes(token, nodeId) {
  const res = await apiFetch(`/nodes/${nodeId}/download`, { token });
  assert.equal(res.status, 200, `Download node ${nodeId} failed: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

console.log(`Running NexDrive Phase 4 Office E2E Suite against ${BASE_URL}\n`);

const runSuffix = Date.now().toString(36);
const state = {
  adminEmail: 'admin@nexdrive.local',
  adminPassword: 'Vault#MasterKey2026!',
  adminToken: '',
  adminUser: null,
  editorToken: '',
  editorUser: null,
  viewerToken: '',
  viewerUser: null,
  personalSpaceId: '',
  testFolderId: '',
  docxNode: null,
  xlsxNode: null,
  pptxNode: null,
  invoiceNode: null,
  customTemplateId: '',
  customTemplateDocNode: null,
  mdNode: null,
  ownerConfig: null,
  viewerConfig: null,
  publicToken: '',
};

// ---------------------------------------------------------------------------
// Bootstrap Auth
// ---------------------------------------------------------------------------

await test('0. Bootstrap admin, editor, viewer accounts & Office folder', async () => {
  const st = await apiJson('/system/status');
  assert.equal(st.status, 200, st.text);
  if (st.json.needs_setup) {
    const setup = await apiJson('/setup', {
      method: 'POST',
      body: { email: state.adminEmail, password: state.adminPassword, name: 'QA Admin' },
    });
    assert.equal(setup.status, 201, setup.text);
    state.adminToken = setup.json.access_token;
    state.adminUser = setup.json.user;
  } else {
    const login = await apiJson('/auth/login', {
      method: 'POST',
      body: { email: state.adminEmail, password: state.adminPassword },
    });
    assert.equal(login.status, 200, login.text);
    state.adminToken = login.json.access_token;
    state.adminUser = login.json.user;
  }

  const spaces = await apiJson('/spaces', { token: state.adminToken });
  assert.equal(spaces.status, 200, spaces.text);
  const arr = spaces.json.items || spaces.json.spaces || spaces.json;
  const personal = arr.find((s) => s.type === 'personal') || arr[0];
  assert.ok(personal?.id, 'Expected a personal space');
  state.personalSpaceId = personal.id;

  const editor = await ensureUser(
    state.adminToken,
    `office-editor-${runSuffix}@nexdrive.local`,
    'Vault#CollabKey2026!',
    'Office Editor QA'
  );
  state.editorUser = editor.user;
  state.editorToken = editor.token;

  const viewer = await ensureUser(
    state.adminToken,
    `office-viewer-${runSuffix}@nexdrive.local`,
    'Vault#ReadOnlyKey2026!',
    'Office Viewer QA'
  );
  state.viewerUser = viewer.user;
  state.viewerToken = viewer.token;

  const folder = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.personalSpaceId,
      name: `Phase4-Office-QA-${runSuffix}`,
    },
  });
  assert.equal(folder.status, 201, folder.text);
  state.testFolderId = folder.json.id;
});

// ---------------------------------------------------------------------------
// 1. Capabilities & Office Status (Mode ON)
// ---------------------------------------------------------------------------

await test('1. Capabilities & Office Status report Mode ON and ready', async () => {
  const cap = await apiJson('/capabilities');
  assert.equal(cap.status, 200, cap.text);
  assert.equal(cap.json.office_enabled, true, JSON.stringify(cap.json));
  assert.equal(cap.json.office_ready, true, JSON.stringify(cap.json));
  assert.equal(cap.json.office_starting, false, JSON.stringify(cap.json));
  assert.equal(cap.json.markdown_editor_enabled, true, JSON.stringify(cap.json));
  assert.ok(Array.isArray(cap.json.office_extensions) && cap.json.office_extensions.includes('docx'));
  assert.ok(cap.json.office_extensions.includes('xlsx'));
  assert.ok(cap.json.office_extensions.includes('pptx'));

  const st = await apiJson('/office/status', { token: state.adminToken });
  assert.equal(st.status, 200, st.text);
  assert.equal(st.json.enabled, true, JSON.stringify(st.json));
  assert.equal(st.json.ready, true, JSON.stringify(st.json));
  assert.equal(st.json.status, 'ready', JSON.stringify(st.json));
});

// ---------------------------------------------------------------------------
// 2. Templates & Document Creation + On-Disk OOXML ZIP + Quota Verification
// ---------------------------------------------------------------------------

await test('2. Create blank docx/xlsx/pptx, factura-presupuesto.xlsx & custom template (valid ZIPs + quota)', async () => {
  const meBefore = await getMe(state.adminToken);
  const usedBefore = Number(meBefore.storage_used_bytes || 0);

  const tplList = await apiJson('/office/templates', { token: state.adminToken });
  assert.equal(tplList.status, 200, tplList.text);
  const builtinIds = (tplList.json.builtin || []).map((t) => t.id);
  assert.ok(builtinIds.includes('blank-docx'));
  assert.ok(builtinIds.includes('blank-xlsx'));
  assert.ok(builtinIds.includes('blank-pptx'));
  assert.ok(builtinIds.includes('factura-presupuesto'));

  const mkDoc = async (body, expectedExt) => {
    const res = await apiJson('/office/documents', {
      method: 'POST',
      token: state.adminToken,
      body: {
        space_id: state.personalSpaceId,
        parent_id: state.testFolderId,
        ...body,
      },
    });
    assert.equal(res.status, 201, `Create ${body.name}: ${res.text}`);
    assert.ok(res.json.name.endsWith(`.${expectedExt}`), `Expected .${expectedExt}, got ${res.json.name}`);
    assert.ok(res.json.size_bytes > 200, `Expected non-empty file size, got ${res.json.size_bytes}`);
    const dl = await downloadNodeBytes(state.adminToken, res.json.id);
    assert.equal(dl.length, res.json.size_bytes, `Download size mismatch for ${res.json.name}`);
    assert.equal(sha256Hex(dl), res.json.sha256, `SHA-256 mismatch for ${res.json.name}`);
    assertValidOOXMLZip(dl, res.json.name);

    // Confirm on-disk file exists under ./data/storage and is identical valid OOXML ZIP
    const diskHits = findStorageFileByName(res.json.name);
    assert.ok(diskHits.length >= 1, `Expected ${res.json.name} on disk under data/storage`);
    const matchDisk = diskHits.find((p) => {
      const b = fs.readFileSync(p);
      return b.length === dl.length && sha256Hex(b) === res.json.sha256;
    });
    assert.ok(matchDisk, `On-disk copy of ${res.json.name} did not match API download SHA-256`);
    return res.json;
  };

  state.docxNode = await mkDoc({ name: `Informe-QA-${runSuffix}`, doc_type: 'word' }, 'docx');
  state.xlsxNode = await mkDoc({ name: `Hoja-QA-${runSuffix}`, doc_type: 'cell' }, 'xlsx');
  state.pptxNode = await mkDoc({ name: `Deck-QA-${runSuffix}`, doc_type: 'slide' }, 'pptx');
  state.invoiceNode = await mkDoc({ name: `Factura-QA-${runSuffix}`, template_id: 'factura-presupuesto' }, 'xlsx');

  const expectedAddedBytes =
    state.docxNode.size_bytes +
    state.xlsxNode.size_bytes +
    state.pptxNode.size_bytes +
    state.invoiceNode.size_bytes;

  const meAfter = await getMe(state.adminToken);
  const usedAfter = Number(meAfter.storage_used_bytes || 0);
  assert.equal(
    usedAfter - usedBefore,
    expectedAddedBytes,
    `Expected quota delta ${expectedAddedBytes}, got ${usedAfter - usedBefore}`
  );

  // Save custom template from invoice node
  const customTpl = await apiJson(`/office/templates/from-node/${state.invoiceNode.id}`, {
    method: 'POST',
    token: state.adminToken,
    body: {
      name: `Factura Corporativa ${runSuffix}`,
      description: 'Plantilla QA personalizada',
      category: 'finance',
    },
  });
  assert.equal(customTpl.status, 201, customTpl.text);
  assert.equal(customTpl.json.source, 'custom');
  assert.equal(customTpl.json.extension, 'xlsx');
  state.customTemplateId = customTpl.json.id;

  const tplListAfter = await apiJson('/office/templates', { token: state.adminToken });
  assert.equal(tplListAfter.status, 200, tplListAfter.text);
  assert.ok(
    (tplListAfter.json.custom || []).some((t) => t.id === state.customTemplateId),
    'Custom template missing from list'
  );

  // Instantiate document from custom template
  state.customTemplateDocNode = await mkDoc(
    { name: `Desde-Custom-${runSuffix}`, template_id: state.customTemplateId },
    'xlsx'
  );
  assert.equal(state.customTemplateDocNode.sha256, state.invoiceNode.sha256);

  // Verify another user cannot use admin's private custom template
  const forbiddenTpl = await apiJson('/office/documents', {
    method: 'POST',
    token: state.editorToken,
    body: {
      space_id: state.personalSpaceId,
      name: `Hack-${runSuffix}`,
      template_id: state.customTemplateId,
    },
  });
  assert.ok(forbiddenTpl.status === 403 || forbiddenTpl.status === 404, `Expected 403/404, got ${forbiddenTpl.status}`);

  // Clean up custom template
  const delTpl = await apiFetch(`/office/templates/${state.customTemplateId}`, {
    method: 'DELETE',
    token: state.adminToken,
  });
  assert.equal(delTpl.status, 204);
});

// ---------------------------------------------------------------------------
// 3. Editor Config, JWT, Spanish locale & Internal Download from ONLYOFFICE
// ---------------------------------------------------------------------------

await test('3. Editor config has 40-hex key, internal backend URL, es lang, valid JWT & ONLYOFFICE can fetch content', async () => {
  const cfgRes = await apiJson(`/office/files/${state.docxNode.id}/config`, {
    token: state.adminToken,
  });
  assert.equal(cfgRes.status, 200, cfgRes.text);
  state.ownerConfig = cfgRes.json;

  assert.equal(cfgRes.json.api_js_url, '/office/web-apps/apps/api/documents/api.js');
  assert.equal(cfgRes.json.can_edit, true);
  assert.match(cfgRes.json.document_key, /^[0-9a-f]{40}$/, `Expected 40 lowercase hex chars, got ${cfgRes.json.document_key}`);
  assert.equal(cfgRes.json.config.document.key, cfgRes.json.document_key);
  assert.equal(cfgRes.json.config.document.fileType, 'docx');
  assert.ok(
    cfgRes.json.config.document.url.startsWith(`http://backend:8080/api/v1/office/files/${state.docxNode.id}/content?token=`),
    `Unexpected document.url: ${cfgRes.json.config.document.url}`
  );
  assert.ok(
    cfgRes.json.config.editorConfig.callbackUrl.startsWith(`http://backend:8080/api/v1/office/callback?nodeId=${state.docxNode.id}&token=`),
    `Unexpected callbackUrl: ${cfgRes.json.config.editorConfig.callbackUrl}`
  );
  assert.equal(cfgRes.json.config.editorConfig.lang, 'es');
  assert.equal(cfgRes.json.config.editorConfig.region, 'es-ES');
  assert.equal(cfgRes.json.config.editorConfig.mode, 'edit');
  assert.equal(cfgRes.json.config.document.permissions.edit, true);

  // Verify config HS256 JWT
  assert.ok(cfgRes.json.token);
  assert.equal(cfgRes.json.token, cfgRes.json.config.token);
  const decodedCfg = verifyHS256(cfgRes.json.token);
  assert.equal(decodedCfg.document.key, cfgRes.json.document_key);
  assert.equal(decodedCfg.editorConfig.lang, 'es');

  // Verify ONLYOFFICE container can download document.url inside nexdrive_net!
  const docURL = cfgRes.json.config.document.url;
  const dlBuf = dockerComposeExecBuf(['onlyoffice', 'curl', '-fsS', docURL]);
  assertValidOOXMLZip(dlBuf, 'onlyoffice internal download');
  assert.equal(sha256Hex(dlBuf), state.docxNode.sha256, 'ONLYOFFICE downloaded bytes SHA-256 mismatch');
});

// ---------------------------------------------------------------------------
// 4. Reverse Proxy & Isolated Security Headers
// ---------------------------------------------------------------------------

await test('4. /office/ serves api.js (200, XFO SAMEORIGIN) while / keeps XFO DENY and strict CSP', async () => {
  const apiJs = await fetch(`${BASE_URL}/office/web-apps/apps/api/documents/api.js`);
  assert.equal(apiJs.status, 200, `Expected 200 for ONLYOFFICE api.js, got ${apiJs.status}`);
  const apiJsBody = await apiJs.text();
  assert.ok(apiJsBody.includes('DocsAPI'), 'Expected DocsAPI in api.js');
  assert.equal(apiJs.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(apiJs.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(apiJs.headers.get('content-security-policy'), null, '/office/ must not carry SPA strict CSP');

  const root = await fetch(`${BASE_URL}/`);
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('x-frame-options'), 'DENY');
  const csp = root.headers.get('content-security-policy') || '';
  assert.ok(csp.includes("frame-ancestors 'none'"), `Expected strict CSP with frame-ancestors 'none', got: ${csp}`);
  assert.ok(csp.includes("script-src 'self'"), `Expected script-src 'self', got: ${csp}`);
});

// ---------------------------------------------------------------------------
// 5. Co-Editing & Permissions Check (owner + editor share key; viewer read-only)
// ---------------------------------------------------------------------------

await test('5. Co-editing: owner & editor share identical document.key; viewer gets mode=view', async () => {
  const sEditor = await apiJson(`/nodes/${state.docxNode.id}/shares`, {
    method: 'POST',
    token: state.adminToken,
    body: { shared_with_user_id: state.editorUser.id, permission: 'editor' },
  });
  assert.equal(sEditor.status, 201, sEditor.text);

  const sViewer = await apiJson(`/nodes/${state.docxNode.id}/shares`, {
    method: 'POST',
    token: state.adminToken,
    body: { shared_with_user_id: state.viewerUser.id, permission: 'viewer' },
  });
  assert.equal(sViewer.status, 201, sViewer.text);

  const editorCfg = await apiJson(`/office/files/${state.docxNode.id}/config`, {
    token: state.editorToken,
  });
  assert.equal(editorCfg.status, 200, editorCfg.text);
  assert.equal(editorCfg.json.document_key, state.ownerConfig.document_key, 'Editor must share exact same document.key as owner');
  assert.equal(editorCfg.json.can_edit, true);
  assert.equal(editorCfg.json.config.editorConfig.mode, 'edit');
  assert.equal(editorCfg.json.config.document.permissions.edit, true);

  const viewerCfg = await apiJson(`/office/files/${state.docxNode.id}/config`, {
    token: state.viewerToken,
  });
  assert.equal(viewerCfg.status, 200, viewerCfg.text);
  state.viewerConfig = viewerCfg.json;
  assert.equal(viewerCfg.json.document_key, state.ownerConfig.document_key, 'Viewer must see same document.key');
  assert.equal(viewerCfg.json.can_edit, false);
  assert.equal(viewerCfg.json.config.editorConfig.mode, 'view');
  assert.equal(viewerCfg.json.config.document.permissions.edit, false);
});

// ---------------------------------------------------------------------------
// 6. Callback Lifecycle: Status 1 (Redis presence), 4 (no extra version), 6/2
// ---------------------------------------------------------------------------

function localCallbackPath(internalCallbackUrl) {
  const u = new URL(internalCallbackUrl);
  return `${BASE_URL}${u.pathname}${u.search}`;
}

await test('6. Callback status 1 (Redis presence) & status 4 (no extra version)', async () => {
  const cbUrl = localCallbackPath(state.ownerConfig.config.editorConfig.callbackUrl);

  const versionsBefore = await apiJson(`/nodes/${state.docxNode.id}/versions`, { token: state.adminToken });
  assert.equal(versionsBefore.status, 200, versionsBefore.text);
  const countBefore = (versionsBefore.json.items || versionsBefore.json.versions || versionsBefore.json).length;

  // Status 1: editing
  const payload1 = {
    key: state.ownerConfig.document_key,
    status: 1,
    users: [state.adminUser.id],
    actions: [{ type: 1, userid: state.adminUser.id }],
  };
  const bearer1 = signHS256({ payload: payload1 });
  const r1 = await fetch(cbUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer1}`,
    },
    body: JSON.stringify(payload1),
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { error: 0 });

  // Verify Redis presence key directly
  const redisVal = dockerComposeExec([
    'redis',
    'redis-cli',
    'HGET',
    `office:editing:${state.docxNode.id}`,
    state.adminUser.id,
  ]);
  assert.ok(redisVal.includes(state.adminUser.id), `Expected admin user in Redis presence hash, got: ${redisVal}`);

  // Confirm config endpoint exposes active_editors
  const cfgActive = await apiJson(`/office/files/${state.docxNode.id}/config`, { token: state.adminToken });
  assert.equal(cfgActive.status, 200);
  assert.ok(
    (cfgActive.json.active_editors || []).some((e) => e.user_id === state.adminUser.id),
    'Expected active_editors to include admin user'
  );

  // Status 4: closed without changes -> {"error": 0}, NO extra version
  const payload4 = {
    key: state.ownerConfig.document_key,
    status: 4,
    users: [state.adminUser.id],
  };
  const bearer4 = signHS256({ payload: payload4 });
  const r4 = await fetch(cbUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer4}`,
    },
    body: JSON.stringify(payload4),
  });
  assert.equal(r4.status, 200);
  assert.deepEqual(await r4.json(), { error: 0 });

  const redisAfter4 = dockerComposeExec([
    'redis',
    'redis-cli',
    'HGET',
    `office:editing:${state.docxNode.id}`,
    state.adminUser.id,
  ]);
  assert.equal(redisAfter4, '', `Expected presence removed on status 4, got: ${redisAfter4}`);

  const versionsAfter = await apiJson(`/nodes/${state.docxNode.id}/versions`, { token: state.adminToken });
  const countAfter = (versionsAfter.json.items || versionsAfter.json.versions || versionsAfter.json).length;
  assert.equal(countAfter, countBefore, `Status 4 must not create a new version (${countBefore} -> ${countAfter})`);
});

await test('7. Callback status 6 (ForceSave) with ONLYOFFICE-converted OOXML URL creates new version & audit log', async () => {
  // Create a dedicated doc so we don't mutate state.docxNode's key before remaining tests
  const tempDoc = await apiJson('/office/documents', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.personalSpaceId,
      parent_id: state.testFolderId,
      name: `SaveTest-${runSuffix}`,
      doc_type: 'word',
    },
  });
  assert.equal(tempDoc.status, 201, tempDoc.text);
  const cfg = await apiJson(`/office/files/${tempDoc.json.id}/config`, { token: state.adminToken });
  assert.equal(cfg.status, 200, cfg.text);
  const cbUrl = localCallbackPath(cfg.json.config.editorConfig.callbackUrl);

  // Ask ONLYOFFICE ConvertService.ashx to produce a genuine internal http://onlyoffice:80/cache/... URL
  const convertPayload = {
    async: false,
    filetype: 'docx',
    key: `conv-${runSuffix}-${crypto.randomBytes(4).toString('hex')}`,
    outputtype: 'docx',
    title: 'converted.docx',
    url: cfg.json.config.document.url,
  };
  const convToken = signHS256(convertPayload);
  const convResp = dockerComposeExec([
    'backend',
    'wget',
    '-qO-',
    '--header=Content-Type: application/json',
    '--header=Accept: application/json',
    `--header=Authorization: Bearer ${convToken}`,
    `--post-data=${JSON.stringify({ ...convertPayload, token: convToken })}`,
    'http://onlyoffice:80/ConvertService.ashx',
  ]);
  const convJson = JSON.parse(convResp);
  assert.equal(convJson.endConvert, true, `ConvertService did not finish: ${convResp}`);
  assert.ok(convJson.fileUrl && convJson.fileUrl.startsWith('http://onlyoffice'), `Unexpected ConvertService fileUrl: ${convResp}`);

  // Also test missing internal file under allowed host returns 502 (not 403 SSRF)
  const missingPayload = {
    key: cfg.json.document_key,
    status: 6,
    url: 'http://onlyoffice:80/cache/files/does-not-exist-qa.docx',
    users: [state.adminUser.id],
  };
  const missingBearer = signHS256({ payload: missingPayload });
  const rMissing = await fetch(cbUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${missingBearer}`,
    },
    body: JSON.stringify(missingPayload),
  });
  assert.equal(rMissing.status, 502, `Expected 502 for missing file on allowed host, got ${rMissing.status}`);

  // Now perform real ForceSave (status 6) using ConvertService's valid internal OOXML URL
  const savePayload = {
    key: cfg.json.document_key,
    status: 6,
    url: convJson.fileUrl,
    users: [state.adminUser.id],
  };
  const saveBearer = signHS256({ payload: savePayload });
  const rSave = await fetch(cbUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${saveBearer}`,
    },
    body: JSON.stringify(savePayload),
  });
  assert.equal(rSave.status, 200, `Expected 200 on status 6 save, got ${rSave.status}`);
  assert.deepEqual(await rSave.json(), { error: 0 });

  const versions = await apiJson(`/nodes/${tempDoc.json.id}/versions`, { token: state.adminToken });
  assert.equal(versions.status, 200);
  const vList = versions.json.items || versions.json.versions || versions.json;
  assert.equal(vList.length, 2, `Expected 2 versions after status 6 save, got ${vList.length}`);

  const savedDl = await downloadNodeBytes(state.adminToken, tempDoc.json.id);
  assertValidOOXMLZip(savedDl, 'status 6 saved docx');

  const savedLogs = await getAuditLogs(state.adminToken, 'OFFICE_DOC_SAVED');
  assert.ok(
    savedLogs.some((l) => l.target_resource === `node:${tempDoc.json.id}`),
    'Expected OFFICE_DOC_SAVED audit log entry'
  );
});

// ---------------------------------------------------------------------------
// 8. Security: Invalid JWT, Anti-SSRF, Viewer Write Attempt -> 403 + Audit Logs
// ---------------------------------------------------------------------------

await test('8. Callback rejects invalid JWT, Anti-SSRF URLs & viewer write attempts with OFFICE_CALLBACK_REJECTED', async () => {
  const cbUrl = localCallbackPath(state.ownerConfig.config.editorConfig.callbackUrl);
  const viewerCbUrl = localCallbackPath(state.viewerConfig.config.editorConfig.callbackUrl);

  const beforeLogs = await getAuditLogs(state.adminToken, 'OFFICE_CALLBACK_REJECTED');
  const beforeCount = beforeLogs.length;

  // (a) Invalid Authorization Bearer JWT
  const badBearer = signHS256({ status: 4, key: state.ownerConfig.document_key }, 'wrong_secret_key_for_qa_negative_test');
  const rBadJwt = await fetch(cbUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${badBearer}`,
    },
    body: JSON.stringify({ key: state.ownerConfig.document_key, status: 4 }),
  });
  assert.equal(rBadJwt.status, 403, `Expected 403 for invalid Bearer JWT, got ${rBadJwt.status}`);

  // (b) Invalid body token JWT
  const badBodyTok = signHS256({ status: 4, key: state.ownerConfig.document_key }, 'another_wrong_secret_key_qa_123456');
  const rBadBody = await fetch(cbUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: state.ownerConfig.document_key, status: 4, token: badBodyTok }),
  });
  assert.equal(rBadBody.status, 403, `Expected 403 for invalid body JWT, got ${rBadBody.status}`);

  // (c) Anti-SSRF: AWS metadata IP & evil external host
  for (const ssrfUrl of [
    'http://169.254.169.254/latest/meta-data',
    'http://evil.example/evil.docx',
    'http://127.0.0.1:8080/api/v1/health',
    'file:///etc/passwd',
  ]) {
    const p = { key: state.ownerConfig.document_key, status: 2, url: ssrfUrl };
    const tok = signHS256({ payload: p });
    const r = await fetch(cbUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tok}`,
      },
      body: JSON.stringify(p),
    });
    assert.equal(r.status, 403, `Expected 403 SSRF block for ${ssrfUrl}, got ${r.status}`);
  }

  // (d) Viewer (can_edit: false) write attempt via callback status 2 & 6
  for (const st of [2, 6]) {
    const p = {
      key: state.viewerConfig.document_key,
      status: st,
      url: 'http://onlyoffice:80/cache/files/fake.docx',
    };
    const tok = signHS256({ payload: p });
    const r = await fetch(viewerCbUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tok}`,
      },
      body: JSON.stringify(p),
    });
    assert.equal(r.status, 403, `Expected 403 for viewer status ${st} write attempt, got ${r.status}`);
  }

  // (e) Query token action mismatch / invalid query token
  const u = new URL(cbUrl);
  u.searchParams.set('token', signHS256({ node_id: state.docxNode.id, action: 'content', can_edit: false }));
  const rMismatch = await fetch(u.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 4 }),
  });
  assert.equal(rMismatch.status, 401, `Expected 401 for wrong-action query token, got ${rMismatch.status}`);

  // Confirm security_audit_logs recorded OFFICE_CALLBACK_REJECTED entries
  const afterLogs = await getAuditLogs(state.adminToken, 'OFFICE_CALLBACK_REJECTED');
  const added = afterLogs.length - beforeCount;
  assert.ok(added >= 9, `Expected at least 9 new OFFICE_CALLBACK_REJECTED logs, got ${added}`);
  const reasons = new Set(afterLogs.map((l) => l.metadata_json?.reason));
  assert.ok(reasons.has('invalid_bearer_jwt'), 'Missing invalid_bearer_jwt audit reason');
  assert.ok(reasons.has('invalid_body_jwt'), 'Missing invalid_body_jwt audit reason');
  assert.ok(reasons.has('ssrf_blocked'), 'Missing ssrf_blocked audit reason');
  assert.ok(reasons.has('readonly_token_write_attempt'), 'Missing readonly_token_write_attempt audit reason');
  assert.ok(reasons.has('invalid_scoped_token'), 'Missing invalid_scoped_token audit reason');
});

// ---------------------------------------------------------------------------
// 9. Public Share Office Preview (Read-Only Signed Config)
// ---------------------------------------------------------------------------

await test('9. Public share Office preview returns read-only signed config & blocks writes', async () => {
  const pub = await apiJson(`/nodes/${state.docxNode.id}/public-links`, {
    method: 'POST',
    token: state.adminToken,
    body: { permission: 'viewer' },
  });
  assert.equal(pub.status, 201, pub.text);
  state.publicToken = pub.json.token;
  assert.ok(state.publicToken);

  const pubCfg = await apiJson(`/office/public/${state.publicToken}/config`);
  assert.equal(pubCfg.status, 200, pubCfg.text);
  assert.equal(pubCfg.json.can_edit, false);
  assert.equal(pubCfg.json.config.editorConfig.mode, 'view');
  assert.equal(pubCfg.json.config.document.permissions.edit, false);
  assert.equal(pubCfg.json.config.editorConfig.callbackUrl, undefined);
  assert.equal(pubCfg.json.config.editorConfig.lang, 'es');
  verifyHS256(pubCfg.json.token);

  // ONLYOFFICE can fetch public preview document.url
  const pubDocBytes = dockerComposeExecBuf(['onlyoffice', 'curl', '-fsS', pubCfg.json.config.document.url]);
  assertValidOOXMLZip(pubDocBytes, 'public preview internal fetch');
  assert.equal(sha256Hex(pubDocBytes), state.docxNode.sha256);

  // Public content token cannot be abused on /office/callback
  const contentTok = new URL(pubCfg.json.config.document.url).searchParams.get('token');
  const abuse = await fetch(`${BASE_URL}/api/v1/office/callback?nodeId=${state.docxNode.id}&token=${encodeURIComponent(contentTok)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 2, url: 'http://onlyoffice:80/cache/files/fake.docx' }),
  });
  assert.ok(abuse.status === 401 || abuse.status === 403, `Expected 401/403 abusing public content token, got ${abuse.status}`);
});

// ---------------------------------------------------------------------------
// 10. Markdown Fast Save (PUT /api/v1/nodes/{id}/content) & >10 MiB Rejection
// ---------------------------------------------------------------------------

await test('10. Markdown fast save updates version, SHA-256, quota & rejects >10 MiB payload', async () => {
  const md = await apiJson('/office/documents', {
    method: 'POST',
    token: state.adminToken,
    body: {
      space_id: state.personalSpaceId,
      parent_id: state.testFolderId,
      name: `Notas-QA-${runSuffix}`,
      doc_type: 'markdown',
    },
  });
  assert.equal(md.status, 201, md.text);
  assert.ok(md.json.name.endsWith('.md'));
  state.mdNode = md.json;
  const v1Id = md.json.current_version_id;

  const meBefore = await getMe(state.adminToken);
  const usedBefore = Number(meBefore.storage_used_bytes || 0);

  // JSON save
  const newText = `# Notas Phase 4\n\nContenido actualizado via PUT JSON.\n${'x'.repeat(500)}\n`;
  const expectedSha = sha256Hex(Buffer.from(newText, 'utf8'));
  const put1 = await apiJson(`/nodes/${md.json.id}/content`, {
    method: 'PUT',
    token: state.adminToken,
    body: { content: newText },
  });
  assert.equal(put1.status, 200, put1.text);
  assert.notEqual(put1.json.current_version_id, v1Id);
  assert.equal(put1.json.sha256, expectedSha);
  assert.equal(put1.json.size_bytes, Buffer.byteLength(newText, 'utf8'));

  const meAfter = await getMe(state.adminToken);
  const usedAfter = Number(meAfter.storage_used_bytes || 0);
  const delta = Buffer.byteLength(newText, 'utf8') - md.json.size_bytes;
  assert.equal(usedAfter - usedBefore, delta, `Expected quota delta ${delta}, got ${usedAfter - usedBefore}`);

  // Raw text/markdown save
  const rawText = '# Raw Markdown Save\nOK\n';
  const put2 = await apiJson(`/nodes/${md.json.id}/content`, {
    method: 'PUT',
    token: state.adminToken,
    headers: { 'Content-Type': 'text/markdown' },
    body: rawText,
    rawBody: true,
  });
  assert.equal(put2.status, 200, put2.text);
  assert.equal(put2.json.sha256, sha256Hex(Buffer.from(rawText, 'utf8')));

  const vers = await apiJson(`/nodes/${md.json.id}/versions`, { token: state.adminToken });
  assert.equal((vers.json.items || vers.json.versions || vers.json).length, 3);

  // Optimistic lock conflict with stale v1 version id
  const conflict = await apiJson(`/nodes/${md.json.id}/content?expected_version_id=${v1Id}`, {
    method: 'PUT',
    token: state.adminToken,
    body: { content: 'stale write' },
  });
  assert.equal(conflict.status, 409, `Expected 409 VERSION_CONFLICT, got ${conflict.status}`);

  // Reject payload > 10 MiB (10 * 1024 * 1024 + 1024 bytes)
  const oversized = Buffer.alloc(10 * 1024 * 1024 + 1024, 0x41);
  const tooBig = await apiJson(`/nodes/${md.json.id}/content`, {
    method: 'PUT',
    token: state.adminToken,
    headers: { 'Content-Type': 'text/markdown' },
    body: oversized,
    rawBody: true,
  });
  assert.ok(
    tooBig.status === 413 || tooBig.status === 400,
    `Expected 413/400 for >10 MiB content, got ${tooBig.status}: ${tooBig.text}`
  );
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\nOffice E2E Summary: ${passed}/${passed + failed} passed, ${failed} failed.`);
if (failed > 0) {
  for (const f of failures) {
    console.error(`- ${f.name}: ${f.err?.message || f.err}`);
  }
  process.exit(1);
}
