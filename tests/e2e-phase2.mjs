import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BASE_URL = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;

// ---------------------------------------------------------------------------
// Minimal test runner & HTTP helpers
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

async function apiFetch(path, opts = {}) {
  const {
    method = 'GET',
    token,
    headers: extraHeaders = {},
    body,
    rawBody = false,
  } = opts;

  const headers = new Headers(extraHeaders);
  if (token) headers.set('Authorization', `Bearer ${token}`);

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

  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  return fetch(url, { method, headers, body: payload });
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

async function downloadBuffer(nodeId, token) {
  const res = await apiFetch(`/nodes/${nodeId}/download`, { token });
  assert.equal(res.status, 200, `Download node ${nodeId} failed with ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function waitFor(predicate, timeoutMs = 45000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

async function waitForJob(jobId, token, timeoutMs = 60000) {
  const job = await waitFor(async () => {
    const res = await apiJson(`/jobs/${jobId}`, { token });
    if (res.status !== 200) return null;
    const st = res.json?.status;
    if (st === 'completed' || st === 'failed' || st === 'cancelled') {
      return res.json;
    }
    return null;
  }, timeoutMs, 250);
  assert.ok(job, `Timed out waiting for job ${jobId} after ${timeoutMs}ms`);
  return job;
}

async function uploadBuffer({
  token,
  spaceId,
  parentId = null,
  relativePath = '',
  filename,
  mimeType,
  buffer,
  chunkSize,
  conflictStrategy = 'rename',
}) {
  const init = await apiJson('/uploads', {
    method: 'POST',
    token,
    body: {
      space_id: spaceId,
      parent_id: parentId,
      relative_path: relativePath,
      filename,
      mime_type: mimeType,
      total_size: buffer.length,
      chunk_size: chunkSize ?? (buffer.length > 0 ? Math.min(buffer.length, 5 * 1024 * 1024) : 1),
      conflict_strategy: conflictStrategy,
    },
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
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
      rawBody: true,
    });
    assert.equal(putRes.status, 200, `Chunk ${i} failed (${putRes.status}): ${putRes.text}`);
  }

  const done = await apiJson(`/uploads/${sess.id}/complete`, {
    method: 'POST',
    token,
  });
  assert.equal(done.status, 201, `Upload complete failed (${done.status}): ${done.text}`);
  return done.json;
}

// ---------------------------------------------------------------------------
// Real Binary Fixture Generators (Pure JS + Docker FFmpeg helper)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(width = 128, height = 128, seed = 0) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = (x * 2 + seed) & 0xff;
      raw[px + 1] = (y * 2 + seed * 3) & 0xff;
      raw[px + 2] = 190;
      raw[px + 3] = 255;
    }
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pdfEscape(str) {
  return str.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Generates a valid 2-page PDF 1.4 containing real Helvetica text and an uncompressed
 * RGB image XObject so Ghostscript compression achieves significant byte reduction.
 */
function makeValidTwoPagePdf(page1Text = 'NexDrive Phase 2 Test Document', page2Text = 'NexDrive Page 2 Verification') {
  const imgW = 160;
  const imgH = 160;
  const rgbBuf = Buffer.alloc(imgW * imgH * 3);
  for (let y = 0; y < imgH; y++) {
    for (let x = 0; x < imgW; x++) {
      const idx = (y * imgW + x) * 3;
      rgbBuf[idx] = (x * 255) / imgW;
      rgbBuf[idx + 1] = (y * 255) / imgH;
      rgbBuf[idx + 2] = 140;
    }
  }

  const cs1 = Buffer.from(
    `BT /F1 18 Tf 72 720 Td (${pdfEscape(page1Text)}) Tj ET\nq 180 0 0 180 72 480 cm /Im1 Do Q\n`,
    'ascii'
  );
  const cs2 = Buffer.from(
    `BT /F1 16 Tf 72 720 Td (${pdfEscape(page2Text)}) Tj ET\n`,
    'ascii'
  );

  const objects = [
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'ascii'),
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 7 0 R >> >> /Contents 6 0 R >>\nendobj\n',
      'ascii'
    ),
    Buffer.from(
      '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 8 0 R >>\nendobj\n',
      'ascii'
    ),
    Buffer.from('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'ascii'),
    Buffer.concat([
      Buffer.from(`6 0 obj\n<< /Length ${cs1.length} >>\nstream\n`, 'ascii'),
      cs1,
      Buffer.from('endstream\nendobj\n', 'ascii'),
    ]),
    Buffer.concat([
      Buffer.from(
        `7 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgbBuf.length} >>\nstream\n`,
        'ascii'
      ),
      rgbBuf,
      Buffer.from('\nendstream\nendobj\n', 'ascii'),
    ]),
    Buffer.concat([
      Buffer.from(`8 0 obj\n<< /Length ${cs2.length} >>\nstream\n`, 'ascii'),
      cs2,
      Buffer.from('endstream\nendobj\n', 'ascii'),
    ]),
  ];

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  let offset = chunks[0].length;
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(offset);
    chunks.push(obj);
    offset += obj.length;
  }

  const xrefOffset = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'ascii'));
  return Buffer.concat(chunks);
}

/**
 * Constructs a valid ZIP buffer with raw entry paths (including traversal paths for Zip Slip tests).
 */
function makeRawZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const crc = crc32(rawData);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6); // flags
    lfh.writeUInt16LE(0, 8); // method: store
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(rawData.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0, 8); // flags
    cdh.writeUInt16LE(0, 10); // method: store
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(rawData.length, 20);
    cdh.writeUInt32LE(rawData.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, rawData);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + rawData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function parseZipEntries(zipBuf) {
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

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, 'Invalid local file header');
    const lfNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    let data = Buffer.alloc(0);
    if (!name.endsWith('/')) {
      const compData = zipBuf.subarray(dataStart, dataStart + compSize);
      data = method === 0 ? Buffer.from(compData) : zlib.inflateRawSync(compData);
      assert.equal(data.length, uncompSize, `Size mismatch for ${name}`);
    }
    entries.push({ name, data });
  }
  return entries;
}

function generateSyntheticMp4(durationSec = 4, size = '320x240') {
  return execFileSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'media-worker',
      'ffmpeg',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc=duration=${durationSec}:size=${size}:rate=15`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSec}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      'frag_keyframe+empty_moov',
      '-f',
      'mp4',
      'pipe:1',
    ],
    { maxBuffer: 64 * 1024 * 1024 }
  );
}

// ---------------------------------------------------------------------------
// SSE collector for Phase 2 job.updated / result_json checks
// ---------------------------------------------------------------------------

function startSseCollector(token) {
  const controller = new AbortController();
  const events = [];
  let readyResolve;
  const ready = new Promise((r) => {
    readyResolve = r;
  });

  const loop = (async () => {
    try {
      const res = await fetch(`${API_BASE}/events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      readyResolve({ status: res.status });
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
            let parsed = dataLines.join('\n');
            try {
              parsed = JSON.parse(parsed);
            } catch {
              // ignore
            }
            events.push({ event: evtName, data: parsed });
          }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.error('SSE error:', err);
      }
      readyResolve(null);
    }
  })();

  return {
    ready,
    events,
    stop: async () => {
      controller.abort();
      await loop.catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Phase 2 E2E Test Suite
// ---------------------------------------------------------------------------

console.log(`Running NexDrive Phase 2 E2E Suite against ${BASE_URL}\n`);

const state = {
  adminEmail: 'admin@nexdrive.local',
  adminPassword: 'Vault#MasterKey2026!',
  token: '',
  spaceId: '',
  workFolderId: '',
  pdfNode: null,
  pdf2Node: null,
  pngNode: null,
  png2Node: null,
  jpgNode: null,
  sse: null,
};

await test('0. Bootstrap / Login & Workspace Preparation', async () => {
  const statusRes = await apiJson('/system/status');
  assert.equal(statusRes.status, 200, statusRes.text);

  if (statusRes.json.needs_setup) {
    const setup = await apiJson('/setup', {
      method: 'POST',
      body: { email: state.adminEmail, name: 'Admin User', password: state.adminPassword },
    });
    assert.equal(setup.status, 201, setup.text);
    state.token = setup.json.access_token;
  } else {
    const login = await apiJson('/auth/login', {
      method: 'POST',
      body: { email: state.adminEmail, password: state.adminPassword },
    });
    assert.equal(login.status, 200, login.text);
    state.token = login.json.access_token;
  }
  assert.ok(state.token, 'Missing admin access token');

  const spaces = await apiJson('/spaces', { token: state.token });
  assert.equal(spaces.status, 200);
  const personal = spaces.json.items.find((s) => s.type === 'personal');
  assert.ok(personal, 'Personal space missing');
  state.spaceId = personal.id;

  // Connect SSE stream
  state.sse = startSseCollector(state.token);
  const sseInfo = await Promise.race([
    state.sse.ready,
    new Promise((r) => setTimeout(() => r(null), 5000)),
  ]);
  assert.equal(sseInfo?.status, 200, 'Failed to open SSE stream');

  // Create isolated Phase 2 workspace folder for scratch conversions
  const folderName = `Phase2-QA-${Date.now()}`;
  const mk = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.token,
    body: { space_id: state.spaceId, parent_id: null, name: folderName },
  });
  assert.equal(mk.status, 201, mk.text);
  state.workFolderId = mk.json.id;

  // Upload clean root fixtures in Mi Unidad (preserved for browser verification!)
  const pdfBuf = makeValidTwoPagePdf('NexDrive Phase 2 Test Document', 'NexDrive Page 2 Verification');
  state.pdfNode = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: null,
    filename: 'nexdrive-phase2-doc.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBuf,
    conflictStrategy: 'replace',
  });
  assert.equal(state.pdfNode.name, 'nexdrive-phase2-doc.pdf');

  const pngBuf = makeValidPng(128, 128, 10);
  state.pngNode = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: null,
    filename: 'nexdrive-phase2-image.png',
    mimeType: 'image/png',
    buffer: pngBuf,
    conflictStrategy: 'replace',
  });
  assert.equal(state.pngNode.name, 'nexdrive-phase2-image.png');
});

await test('1. GET /convert/formats & /jobs/processors Matrix & Feature Flags', async () => {
  const fmtRes = await apiJson('/convert/formats', { token: state.token });
  assert.equal(fmtRes.status, 200, fmtRes.text);
  assert.equal(typeof fmtRes.json.ocr_enabled, 'boolean');
  assert.equal(fmtRes.json.gotenberg_enabled, true, 'Expected gotenberg_enabled=true');
  assert.ok(fmtRes.json.image_formats.includes('png'));
  assert.ok(fmtRes.json.image_formats.includes('jpg'));
  assert.ok(fmtRes.json.document_formats.includes('md'));
  assert.ok(fmtRes.json.pdf_export_formats.includes('png'));
  assert.ok(fmtRes.json.pdf_export_formats.includes('txt'));
  assert.ok(fmtRes.json.video_formats.includes('mp4'));
  assert.ok(fmtRes.json.audio_formats.includes('mp3'));
  assert.ok(Array.isArray(fmtRes.json.rules) && fmtRes.json.rules.length >= 15);

  const procsRes = await apiJson('/jobs/processors', { token: state.token });
  assert.equal(procsRes.status, 200, procsRes.text);
  const procTypes = new Set(procsRes.json.items.map((p) => p.type));
  for (const required of [
    'pdf.compress',
    'pdf.protect',
    'pdf.unlock',
    'pdf.watermark',
    'pdf.page_numbers',
    'pdf.extract',
    'pdf.merge',
    'file.convert',
    'file.convert_batch',
    'images.to_pdf',
    'archive.compress',
    'archive.extract',
  ]) {
    assert.ok(procTypes.has(required), `Processor ${required} missing from /jobs/processors`);
  }
});

await test('2. Saved Signatures CRUD (/signatures)', async () => {
  const pngSig = makeValidPng(64, 32, 77);
  const dataUrl = `data:image/png;base64,${pngSig.toString('base64')}`;

  const created = await apiJson('/signatures', {
    method: 'POST',
    token: state.token,
    body: { name: 'QA Test Signature', data_url: dataUrl },
  });
  assert.equal(created.status, 201, created.text);
  assert.ok(created.json.id);
  assert.equal(created.json.name, 'QA Test Signature');
  assert.equal(created.json.data_url, dataUrl);

  const list = await apiJson('/signatures', { token: state.token });
  assert.equal(list.status, 200, list.text);
  assert.ok(list.json.items.some((s) => s.id === created.json.id), 'Created signature missing from GET /signatures');

  const del = await apiJson(`/signatures/${created.json.id}`, {
    method: 'DELETE',
    token: state.token,
  });
  assert.equal(del.status, 204, del.text);

  const listAfter = await apiJson('/signatures', { token: state.token });
  assert.equal(listAfter.status, 200);
  assert.ok(!listAfter.json.items.some((s) => s.id === created.json.id), 'Deleted signature still present');
});

await test('3. PDF Tools: Compress (copy & new_version), Protect, Unlock, Watermark, Page Numbers, Extract & Merge', async () => {
  // Upload dedicated working PDFs inside workFolderId so root fixture stays pristine
  const pdfBuf1 = makeValidTwoPagePdf('NexDrive Phase 2 Test Document', 'NexDrive Page 2 Verification');
  const workPdf = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'work-doc.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBuf1,
  });

  const pdfBuf2 = makeValidTwoPagePdf('Second Merge Document', 'Merge Page Two');
  state.pdf2Node = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'merge-second.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBuf2,
  });

  // 3a. Compress (save_mode: "copy")
  const compCopyRes = await apiJson('/pdf/compress', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: workPdf.id,
      level: 'high',
      save_mode: 'copy',
      output_name: 'work-doc-compressed.pdf',
    },
  });
  assert.equal(compCopyRes.status, 201, compCopyRes.text);
  const compCopyJob = await waitForJob(compCopyRes.json.id, state.token);
  assert.equal(compCopyJob.status, 'completed', `Compress copy failed: ${compCopyJob.error}`);
  assert.ok(compCopyJob.result_json.original_size > 0, 'Missing result_json.original_size');
  assert.ok(compCopyJob.result_json.output_size > 0, 'Missing result_json.output_size');
  assert.equal(typeof compCopyJob.result_json.savings_percent, 'number', 'Missing result_json.savings_percent');
  assert.ok(compCopyJob.output_node_id, 'Missing output_node_id');

  const compBytes = await downloadBuffer(compCopyJob.output_node_id, state.token);
  assert.equal(compBytes.subarray(0, 5).toString('ascii'), '%PDF-', 'Compressed copy is not a valid PDF');

  // Verify SSE event delivered result_json
  const sseComp = await waitFor(
    () => state.sse.events.find((e) => e.event === 'job.updated' && e.data?.job_id === compCopyJob.id && e.data?.status === 'completed'),
    5000,
    100
  );
  assert.ok(sseComp, 'Missing completed job.updated SSE event');
  assert.equal(typeof sseComp.data?.result_json?.savings_percent, 'number', 'SSE job.updated missing result_json.savings_percent');

  // 3b. Compress (save_mode: "new_version")
  const compVerRes = await apiJson('/pdf/compress', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: workPdf.id,
      level: 'high',
      save_mode: 'new_version',
    },
  });
  assert.equal(compVerRes.status, 201, compVerRes.text);
  const compVerJob = await waitForJob(compVerRes.json.id, state.token);
  assert.equal(compVerJob.status, 'completed', `Compress new_version failed: ${compVerJob.error}`);
  assert.equal(compVerJob.output_node_id, workPdf.id);
  assert.ok(compVerJob.result_json.original_size > 0);
  assert.ok(compVerJob.result_json.output_size > 0);

  const versionsRes = await apiJson(`/nodes/${workPdf.id}/versions`, { token: state.token });
  assert.equal(versionsRes.status, 200);
  assert.equal(versionsRes.json.items.length, 2, 'Expected 2 versions after new_version compress');
  const v1 = versionsRes.json.items.find((v) => v.version_number === 1);
  assert.ok(v1);
  // Restore v1 so subsequent text extraction tests still have original uncompressed text cleanly
  const restoreRes = await apiJson(`/nodes/${workPdf.id}/versions/${v1.id}/restore`, {
    method: 'POST',
    token: state.token,
  });
  assert.equal(restoreRes.status, 200);

  // 3c. Protect (AES-256)
  const protRes = await apiJson('/pdf/protect', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: workPdf.id,
      user_password: 'PdfSecret123',
      save_mode: 'copy',
      output_name: 'work-doc-protected.pdf',
    },
  });
  assert.equal(protRes.status, 201, protRes.text);
  const protJob = await waitForJob(protRes.json.id, state.token);
  assert.equal(protJob.status, 'completed', `Protect failed: ${protJob.error}`);
  const protBytes = await downloadBuffer(protJob.output_node_id, state.token);
  assert.equal(protBytes.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(protBytes.includes(Buffer.from('/Encrypt', 'ascii')), 'Protected PDF missing /Encrypt dictionary');

  // 3d. Unlock with WRONG password -> fails cleanly
  const badUnlockRes = await apiJson('/pdf/unlock', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: protJob.output_node_id,
      password: 'WrongPassword!',
      save_mode: 'copy',
    },
  });
  assert.equal(badUnlockRes.status, 201, badUnlockRes.text);
  const badUnlockJob = await waitForJob(badUnlockRes.json.id, state.token);
  assert.equal(badUnlockJob.status, 'failed', 'Unlock with wrong password should fail');
  assert.ok(badUnlockJob.error && badUnlockJob.error.length > 0, 'Expected non-empty error on wrong password');

  // 3e. Unlock with CORRECT password -> succeeds
  const okUnlockRes = await apiJson('/pdf/unlock', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: protJob.output_node_id,
      password: 'PdfSecret123',
      save_mode: 'copy',
      output_name: 'work-doc-unlocked.pdf',
    },
  });
  assert.equal(okUnlockRes.status, 201, okUnlockRes.text);
  const okUnlockJob = await waitForJob(okUnlockRes.json.id, state.token);
  assert.equal(okUnlockJob.status, 'completed', `Unlock failed: ${okUnlockJob.error}`);
  const unlockedBytes = await downloadBuffer(okUnlockJob.output_node_id, state.token);
  assert.equal(unlockedBytes.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(!unlockedBytes.includes(Buffer.from('/Encrypt', 'ascii')), 'Unlocked PDF should not contain /Encrypt');

  // 3f. Watermark
  const wmRes = await apiJson('/pdf/watermark', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: workPdf.id,
      text: 'CONFIDENCIAL',
      angle: -45,
      opacity: 0.35,
      save_mode: 'copy',
      output_name: 'work-doc-watermarked.pdf',
    },
  });
  assert.equal(wmRes.status, 201, wmRes.text);
  const wmJob = await waitForJob(wmRes.json.id, state.token);
  assert.equal(wmJob.status, 'completed', `Watermark failed: ${wmJob.error}`);
  const wmBytes = await downloadBuffer(wmJob.output_node_id, state.token);
  assert.equal(wmBytes.subarray(0, 5).toString('ascii'), '%PDF-');

  // 3g. Page Numbers
  const pnRes = await apiJson('/pdf/page-numbers', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: workPdf.id,
      position: 'bottom_center',
      format: '{n} / {total}',
      start_number: 1,
      save_mode: 'copy',
      output_name: 'work-doc-numbered.pdf',
    },
  });
  assert.equal(pnRes.status, 201, pnRes.text);
  const pnJob = await waitForJob(pnRes.json.id, state.token);
  assert.equal(pnJob.status, 'completed', `Page numbers failed: ${pnJob.error}`);
  const pnBytes = await downloadBuffer(pnJob.output_node_id, state.token);
  assert.equal(pnBytes.subarray(0, 5).toString('ascii'), '%PDF-');

  // 3h. Extract page 1
  const extRes = await apiJson('/pdf/extract', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: workPdf.id,
      page_range: '1',
      output_name: 'work-doc-page1.pdf',
    },
  });
  assert.equal(extRes.status, 201, extRes.text);
  const extJob = await waitForJob(extRes.json.id, state.token);
  assert.equal(extJob.status, 'completed', `Extract failed: ${extJob.error}`);
  const extBytes = await downloadBuffer(extJob.output_node_id, state.token);
  assert.equal(extBytes.subarray(0, 5).toString('ascii'), '%PDF-');

  // 3i. Merge 2 PDFs
  const mergeRes = await apiJson('/pdf/merge', {
    method: 'POST',
    token: state.token,
    body: {
      node_ids: [workPdf.id, state.pdf2Node.id],
      output_name: 'merged-qa.pdf',
    },
  });
  assert.equal(mergeRes.status, 201, mergeRes.text);
  const mergeJob = await waitForJob(mergeRes.json.id, state.token);
  assert.equal(mergeJob.status, 'completed', `Merge failed: ${mergeJob.error}`);
  assert.equal(mergeJob.result_json.merged_count, 2);
  const mergeBytes = await downloadBuffer(mergeJob.output_node_id, state.token);
  assert.equal(mergeBytes.subarray(0, 5).toString('ascii'), '%PDF-');
});

await test('4. Image Conversions: PNG->WebP, PNG->JPG, JPG->PDF, Batch (new_folder & zip), Merge Images to PDF', async () => {
  const pngA = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'img-a.png',
    mimeType: 'image/png',
    buffer: makeValidPng(96, 96, 15),
  });
  const pngB = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'img-b.png',
    mimeType: 'image/png',
    buffer: makeValidPng(96, 96, 90),
  });
  state.png2Node = pngB;

  // 4a. PNG -> WebP
  const webpConv = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: pngA.id,
      target_format: 'webp',
      options: { quality: 85 },
    },
  });
  assert.equal(webpConv.status, 201, webpConv.text);
  const webpJob = await waitForJob(webpConv.json.job.id, state.token);
  assert.equal(webpJob.status, 'completed', `PNG->WebP failed: ${webpJob.error}`);
  const webpBytes = await downloadBuffer(webpJob.output_node_id, state.token);
  assert.equal(webpBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(webpBytes.subarray(8, 12).toString('ascii'), 'WEBP');

  // 4b. PNG -> JPG, then JPG -> PDF
  const jpgConv = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: pngA.id,
      target_format: 'jpg',
      options: { quality: 90 },
    },
  });
  assert.equal(jpgConv.status, 201, jpgConv.text);
  const jpgJob = await waitForJob(jpgConv.json.job.id, state.token);
  assert.equal(jpgJob.status, 'completed', `PNG->JPG failed: ${jpgJob.error}`);
  const jpgBytes = await downloadBuffer(jpgJob.output_node_id, state.token);
  assert.equal(jpgBytes[0], 0xff);
  assert.equal(jpgBytes[1], 0xd8);
  assert.equal(jpgBytes[2], 0xff);
  state.jpgNode = { id: jpgJob.output_node_id };

  const jpgPdfConv = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: state.jpgNode.id,
      target_format: 'pdf',
    },
  });
  assert.equal(jpgPdfConv.status, 201, jpgPdfConv.text);
  const jpgPdfJob = await waitForJob(jpgPdfConv.json.job.id, state.token);
  assert.equal(jpgPdfJob.status, 'completed', `JPG->PDF failed: ${jpgPdfJob.error}`);
  const jpgPdfBytes = await downloadBuffer(jpgPdfJob.output_node_id, state.token);
  assert.equal(jpgPdfBytes.subarray(0, 5).toString('ascii'), '%PDF-');

  // 4c. Batch Convert -> new_folder
  const batchFolderConv = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_ids: [pngA.id, pngB.id],
      target_format: 'webp',
      batch_output_mode: 'new_folder',
      output_name: 'BatchWebPFolder',
    },
  });
  assert.equal(batchFolderConv.status, 201, batchFolderConv.text);
  const batchFolderJob = await waitForJob(batchFolderConv.json.job.id, state.token);
  assert.equal(batchFolderJob.status, 'completed', `Batch new_folder failed: ${batchFolderJob.error}`);
  assert.ok(batchFolderJob.result_json.folder_id, 'Expected folder_id in batch new_folder result');
  const folderChildren = await apiJson(`/nodes?space_id=${state.spaceId}&parent_id=${batchFolderJob.result_json.folder_id}`, {
    token: state.token,
  });
  assert.equal(folderChildren.status, 200);
  assert.equal(folderChildren.json.items.length, 2);
  assert.ok(folderChildren.json.items.every((n) => n.name.endsWith('.webp')));

  // 4d. Batch Convert -> zip
  const batchZipConv = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_ids: [pngA.id, pngB.id],
      target_format: 'webp',
      batch_output_mode: 'zip',
      output_name: 'batch-webp.zip',
    },
  });
  assert.equal(batchZipConv.status, 201, batchZipConv.text);
  const batchZipJob = await waitForJob(batchZipConv.json.job.id, state.token);
  assert.equal(batchZipJob.status, 'completed', `Batch zip failed: ${batchZipJob.error}`);
  const batchZipBytes = await downloadBuffer(batchZipJob.output_node_id, state.token);
  const batchEntries = parseZipEntries(batchZipBytes);
  assert.equal(batchEntries.length, 2);
  assert.ok(batchEntries.every((e) => e.name.endsWith('.webp') && e.data.subarray(0, 4).toString('ascii') === 'RIFF'));

  // 4e. Merge multiple images into single multi-page PDF
  const mergeImgRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_ids: [pngA.id, state.jpgNode.id],
      target_format: 'pdf',
      merge_images_to_pdf: true,
      output_name: 'merged-album.pdf',
    },
  });
  assert.equal(mergeImgRes.status, 201, mergeImgRes.text);
  const mergeImgJob = await waitForJob(mergeImgRes.json.job.id, state.token);
  assert.equal(mergeImgJob.status, 'completed', `merge_images_to_pdf failed: ${mergeImgJob.error}`);
  assert.equal(mergeImgJob.result_json.page_count, 2);
  const albumBytes = await downloadBuffer(mergeImgJob.output_node_id, state.token);
  assert.equal(albumBytes.subarray(0, 5).toString('ascii'), '%PDF-');
});

await test('5. Documents via Gotenberg & Pandoc + PDF Exports (PDF->PNG, PDF->TXT)', async () => {
  const mdBuf = Buffer.from('# NexDrive Phase 2 Markdown\n\nConverted cleanly via **Gotenberg** and **Pandoc**.\n', 'utf8');
  const htmlBuf = Buffer.from('<!doctype html><html><body><h1>NexDrive HTML Document</h1><p>Rendered via Chromium Gotenberg.</p></body></html>', 'utf8');

  const mdNode = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'sample-doc.md',
    mimeType: 'text/markdown',
    buffer: mdBuf,
  });
  const htmlNode = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'sample-page.html',
    mimeType: 'text/html',
    buffer: htmlBuf,
  });

  // 5a. MD -> PDF (Gotenberg)
  const mdPdfRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: { node_id: mdNode.id, target_format: 'pdf' },
  });
  assert.equal(mdPdfRes.status, 201, mdPdfRes.text);
  const mdPdfJob = await waitForJob(mdPdfRes.json.job.id, state.token, 60000);
  assert.equal(mdPdfJob.status, 'completed', `MD->PDF failed: ${mdPdfJob.error}`);
  const mdPdfBytes = await downloadBuffer(mdPdfJob.output_node_id, state.token);
  assert.equal(mdPdfBytes.subarray(0, 5).toString('ascii'), '%PDF-');

  // 5b. HTML -> PDF (Gotenberg)
  const htmlPdfRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: { node_id: htmlNode.id, target_format: 'pdf' },
  });
  assert.equal(htmlPdfRes.status, 201, htmlPdfRes.text);
  const htmlPdfJob = await waitForJob(htmlPdfRes.json.job.id, state.token, 60000);
  assert.equal(htmlPdfJob.status, 'completed', `HTML->PDF failed: ${htmlPdfJob.error}`);
  const htmlPdfBytes = await downloadBuffer(htmlPdfJob.output_node_id, state.token);
  assert.equal(htmlPdfBytes.subarray(0, 5).toString('ascii'), '%PDF-');

  // 5c. MD -> DOCX (Pandoc)
  const mdDocxRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: { node_id: mdNode.id, target_format: 'docx' },
  });
  assert.equal(mdDocxRes.status, 201, mdDocxRes.text);
  const mdDocxJob = await waitForJob(mdDocxRes.json.job.id, state.token, 45000);
  assert.equal(mdDocxJob.status, 'completed', `MD->DOCX failed: ${mdDocxJob.error}`);
  const docxBytes = await downloadBuffer(mdDocxJob.output_node_id, state.token);
  assert.deepEqual(docxBytes.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'DOCX should have ZIP PK header');

  // 5d. PDF -> PNG (multi-page -> folder with 2 PNGs)
  const pdfPngMultiRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: state.pdfNode.id,
      target_format: 'png',
      target_space_id: state.spaceId,
      target_parent_id: state.workFolderId,
      options: { dpi: 100 },
    },
  });
  assert.equal(pdfPngMultiRes.status, 201, pdfPngMultiRes.text);
  const pdfPngMultiJob = await waitForJob(pdfPngMultiRes.json.job.id, state.token, 45000);
  assert.equal(pdfPngMultiJob.status, 'completed', `PDF->PNG multipage failed: ${pdfPngMultiJob.error}`);
  assert.equal(pdfPngMultiJob.result_json.page_count, 2);
  const pageList = await apiJson(`/nodes?space_id=${state.spaceId}&parent_id=${pdfPngMultiJob.result_json.folder_id}`, {
    token: state.token,
  });
  assert.equal(pageList.status, 200);
  assert.equal(pageList.json.items.length, 2);
  const p1Png = await downloadBuffer(pageList.json.items[0].id, state.token);
  assert.deepEqual(p1Png.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  // 5e. PDF -> PNG single page (page_range: "1") -> single PNG file
  const pdfPngSingleRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: state.pdfNode.id,
      target_format: 'png',
      target_space_id: state.spaceId,
      target_parent_id: state.workFolderId,
      output_name: 'single-page1.png',
      options: { dpi: 100, page_range: '1' },
    },
  });
  assert.equal(pdfPngSingleRes.status, 201, pdfPngSingleRes.text);
  const pdfPngSingleJob = await waitForJob(pdfPngSingleRes.json.job.id, state.token, 45000);
  assert.equal(pdfPngSingleJob.status, 'completed', `PDF->PNG single failed: ${pdfPngSingleJob.error}`);
  const singlePngBytes = await downloadBuffer(pdfPngSingleJob.output_node_id, state.token);
  assert.deepEqual(singlePngBytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  // 5f. PDF -> TXT
  const pdfTxtRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: state.pdfNode.id,
      target_format: 'txt',
      target_space_id: state.spaceId,
      target_parent_id: state.workFolderId,
      output_name: 'extracted-text.txt',
    },
  });
  assert.equal(pdfTxtRes.status, 201, pdfTxtRes.text);
  const pdfTxtJob = await waitForJob(pdfTxtRes.json.job.id, state.token, 45000);
  assert.equal(pdfTxtJob.status, 'completed', `PDF->TXT failed: ${pdfTxtJob.error}`);
  const txtBytes = await downloadBuffer(pdfTxtJob.output_node_id, state.token);
  const txtStr = txtBytes.toString('utf8');
  assert.ok(txtStr.includes('NexDrive'), `Expected extracted text to contain "NexDrive", got: ${txtStr}`);
});

await test('6. Video & Audio via FFmpeg (MP4->MP3, MP4->GIF) + Active Job Cancellation', async () => {
  const mp4Buf = generateSyntheticMp4(4, '320x240');
  assert.ok(mp4Buf.length > 5000, 'Generated MP4 fixture unexpectedly small');

  const mp4Node = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'sample-clip.mp4',
    mimeType: 'video/mp4',
    buffer: mp4Buf,
    chunkSize: 5 * 1024 * 1024,
  });

  // 6a. MP4 -> MP3
  const mp3Res = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: mp4Node.id,
      target_format: 'mp3',
      options: { bitrate: '128k' },
    },
  });
  assert.equal(mp3Res.status, 201, mp3Res.text);
  const mp3Job = await waitForJob(mp3Res.json.job.id, state.token, 60000);
  assert.equal(mp3Job.status, 'completed', `MP4->MP3 failed: ${mp3Job.error}`);
  const mp3Bytes = await downloadBuffer(mp3Job.output_node_id, state.token);
  assert.ok(mp3Bytes.length > 1000, 'MP3 output too small');
  const isMp3Magic =
    mp3Bytes.subarray(0, 3).toString('ascii') === 'ID3' ||
    (mp3Bytes[0] === 0xff && (mp3Bytes[1] & 0xe0) === 0xe0);
  assert.ok(isMp3Magic, 'MP3 output missing ID3 or MPEG sync magic bytes');

  // 6b. MP4 -> GIF (2-pass palettegen/paletteuse)
  const gifRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: mp4Node.id,
      target_format: 'gif',
      options: { resolution: '360p', start_time: '0', end_time: '2' },
    },
  });
  assert.equal(gifRes.status, 201, gifRes.text);
  const gifJob = await waitForJob(gifRes.json.job.id, state.token, 60000);
  assert.equal(gifJob.status, 'completed', `MP4->GIF failed: ${gifJob.error}`);
  const gifBytes = await downloadBuffer(gifJob.output_node_id, state.token);
  assert.equal(gifBytes.subarray(0, 6).toString('ascii'), 'GIF89a', 'GIF output missing GIF89a magic bytes');

  // 6c. Heavy WebM transcode + DELETE /jobs/{id} cancellation
  const heavyMp4Buf = generateSyntheticMp4(18, '640x480');
  const heavyNode = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'heavy-cancel.mp4',
    mimeType: 'video/mp4',
    buffer: heavyMp4Buf,
    chunkSize: 5 * 1024 * 1024,
  });

  const webmRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: heavyNode.id,
      target_format: 'webm',
      options: { resolution: '720p', crf: 28 },
    },
  });
  assert.equal(webmRes.status, 201, webmRes.text);
  const cancelJobId = webmRes.json.job.id;

  // Wait briefly for job to enter running (or stay queued/running), then cancel
  await waitFor(async () => {
    const r = await apiJson(`/jobs/${cancelJobId}`, { token: state.token });
    return r.status === 200 && r.json.status === 'running' ? r.json : null;
  }, 5000, 150);

  const cancelRes = await apiJson(`/jobs/${cancelJobId}`, {
    method: 'DELETE',
    token: state.token,
  });
  assert.equal(cancelRes.status, 204, `Cancel job returned ${cancelRes.status}: ${cancelRes.text}`);

  const cancelledJob = await waitFor(async () => {
    const r = await apiJson(`/jobs/${cancelJobId}`, { token: state.token });
    if (r.status === 200 && r.json.status === 'cancelled') return r.json;
    return null;
  }, 15000, 200);
  assert.ok(cancelledJob, 'Job did not transition to cancelled');

  // Confirm media-worker remains healthy after cancellation
  const healthCheck = execFileSync(
    'docker',
    ['compose', 'exec', '-T', 'media-worker', 'curl', '-fsS', 'http://127.0.0.1:8081/healthz'],
    { encoding: 'utf8' }
  );
  assert.ok(healthCheck.includes('ok'), `media-worker healthz unexpected: ${healthCheck}`);
});

await test('7. Archives (ZIP & TAR.GZ Compress, Extract new_folder & here) + Zip Slip Attack Guard', async () => {
  const arcFolder = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.token,
    body: { space_id: state.spaceId, parent_id: state.workFolderId, name: 'ArchiveSource' },
  });
  assert.equal(arcFolder.status, 201, arcFolder.text);

  const f1Buf = Buffer.from('Alpha file inside archive\n', 'utf8');
  const f2Buf = Buffer.from('Beta nested file inside archive\n', 'utf8');
  await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: arcFolder.json.id,
    filename: 'alpha.txt',
    mimeType: 'text/plain',
    buffer: f1Buf,
  });
  await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: arcFolder.json.id,
    relativePath: 'sub/beta.txt',
    filename: 'beta.txt',
    mimeType: 'text/plain',
    buffer: f2Buf,
  });

  // 7a. Compress -> ZIP
  const zipCompRes = await apiJson('/archives/compress', {
    method: 'POST',
    token: state.token,
    body: {
      node_ids: [arcFolder.json.id],
      format: 'zip',
      output_name: 'qa-archive.zip',
      target_space_id: state.spaceId,
      target_parent_id: state.workFolderId,
    },
  });
  assert.equal(zipCompRes.status, 201, zipCompRes.text);
  const zipCompJob = await waitForJob(zipCompRes.json.id, state.token);
  assert.equal(zipCompJob.status, 'completed', `ZIP compress failed: ${zipCompJob.error}`);
  const zipBytes = await downloadBuffer(zipCompJob.output_node_id, state.token);
  assert.deepEqual(zipBytes.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const zipEntries = parseZipEntries(zipBytes);
  assert.ok(zipEntries.some((e) => e.name === 'ArchiveSource/alpha.txt' && e.data.equals(f1Buf)));
  assert.ok(zipEntries.some((e) => e.name === 'ArchiveSource/sub/beta.txt' && e.data.equals(f2Buf)));

  // 7b. Compress -> TAR.GZ
  const tgzCompRes = await apiJson('/archives/compress', {
    method: 'POST',
    token: state.token,
    body: {
      node_ids: [arcFolder.json.id],
      format: 'tar.gz',
      output_name: 'qa-archive.tar.gz',
      target_space_id: state.spaceId,
      target_parent_id: state.workFolderId,
    },
  });
  assert.equal(tgzCompRes.status, 201, tgzCompRes.text);
  const tgzCompJob = await waitForJob(tgzCompRes.json.id, state.token);
  assert.equal(tgzCompJob.status, 'completed', `TAR.GZ compress failed: ${tgzCompJob.error}`);
  const tgzBytes = await downloadBuffer(tgzCompJob.output_node_id, state.token);
  assert.equal(tgzBytes[0], 0x1f);
  assert.equal(tgzBytes[1], 0x8b);

  // 7c. Extract TAR.GZ -> mode: "new_folder"
  const extNewRes = await apiJson('/archives/extract', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: tgzCompJob.output_node_id,
      mode: 'new_folder',
      folder_name: 'ExtractedTarGz',
    },
  });
  assert.equal(extNewRes.status, 201, extNewRes.text);
  const extNewJob = await waitForJob(extNewRes.json.id, state.token);
  assert.equal(extNewJob.status, 'completed', `TAR.GZ extract new_folder failed: ${extNewJob.error}`);
  assert.equal(extNewJob.result_json.extracted_count, 2);
  const extRootChildren = await apiJson(`/nodes?space_id=${state.spaceId}&parent_id=${extNewJob.result_json.folder_id}`, {
    token: state.token,
  });
  assert.equal(extRootChildren.status, 200);
  const extractedSrcFolder = extRootChildren.json.items.find((n) => n.name === 'ArchiveSource' && n.is_folder);
  assert.ok(extractedSrcFolder, 'Extracted ArchiveSource folder missing');

  // 7d. Extract ZIP -> mode: "here" inside a dedicated clean folder
  const hereFolder = await apiJson('/nodes/folder', {
    method: 'POST',
    token: state.token,
    body: { space_id: state.spaceId, parent_id: state.workFolderId, name: 'ExtractHereTarget' },
  });
  assert.equal(hereFolder.status, 201);
  const zipInHere = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: hereFolder.json.id,
    filename: 'here-test.zip',
    mimeType: 'application/zip',
    buffer: zipBytes,
  });
  const extHereRes = await apiJson('/archives/extract', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: zipInHere.id,
      mode: 'here',
    },
  });
  assert.equal(extHereRes.status, 201, extHereRes.text);
  const extHereJob = await waitForJob(extHereRes.json.id, state.token);
  assert.equal(extHereJob.status, 'completed', `ZIP extract here failed: ${extHereJob.error}`);
  const hereChildren = await apiJson(`/nodes?space_id=${state.spaceId}&parent_id=${hereFolder.json.id}`, {
    token: state.token,
  });
  assert.ok(hereChildren.json.items.some((n) => n.name === 'ArchiveSource' && n.is_folder));

  // 7e. Zip Slip Attack Test: ../../etc/evil.txt MUST be rejected!
  const evilZip = makeRawZip([
    { name: '../../etc/evil.txt', data: 'pwned' },
  ]);
  const evilNode = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'evil-zipslip.zip',
    mimeType: 'application/zip',
    buffer: evilZip,
  });
  const slipRes = await apiJson('/archives/extract', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: evilNode.id,
      mode: 'new_folder',
      folder_name: 'ShouldNeverSucceed',
    },
  });
  assert.equal(slipRes.status, 201, slipRes.text);
  const slipJob = await waitForJob(slipRes.json.id, state.token);
  assert.equal(slipJob.status, 'failed', 'Zip Slip archive MUST fail extraction');
  assert.ok(
    /traversal|ARCHIVE_PATH_TRAVERSAL|unsafe/i.test(slipJob.error || ''),
    `Expected Zip Slip error message, got: ${slipJob.error}`
  );
  // Clean up evil zip node
  await apiJson(`/nodes/${evilNode.id}?permanent=true`, { method: 'DELETE', token: state.token });
});

await test('8. Corrupt File Graceful Failure & Storage Quota Accounting', async () => {
  // 8a. Corrupt PDF -> pdf.compress fails gracefully without crashing worker
  const corruptNode = await uploadBuffer({
    token: state.token,
    spaceId: state.spaceId,
    parentId: state.workFolderId,
    filename: 'corrupt.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('not a real pdf payload at all', 'utf8'),
  });

  const corruptRes = await apiJson('/pdf/compress', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: corruptNode.id,
      level: 'high',
      save_mode: 'copy',
    },
  });
  assert.equal(corruptRes.status, 201, corruptRes.text);
  const corruptJob = await waitForJob(corruptRes.json.id, state.token);
  assert.equal(corruptJob.status, 'failed', 'Corrupt PDF job must fail');
  assert.ok(corruptJob.error && corruptJob.error.length > 0, 'Expected non-empty error for corrupt PDF');

  // Remove corrupt file so workspace stays clean
  await apiJson(`/nodes/${corruptNode.id}?permanent=true`, { method: 'DELETE', token: state.token });

  // 8b. Storage quota accounting: verify storage_used_bytes on user & space increases accurately after conversion
  const meBefore = await apiJson('/auth/me', { token: state.token });
  const spaceBefore = await apiJson(`/spaces/${state.spaceId}`, { token: state.token });
  assert.equal(meBefore.status, 200);
  assert.equal(spaceBefore.status, 200);
  const userUsedBefore = meBefore.json.storage_used_bytes;
  const spaceUsedBefore = spaceBefore.json.storage_used_bytes;

  const convQuotaRes = await apiJson('/convert', {
    method: 'POST',
    token: state.token,
    body: {
      node_id: state.png2Node.id,
      target_format: 'webp',
      output_name: 'quota-check.webp',
    },
  });
  assert.equal(convQuotaRes.status, 201, convQuotaRes.text);
  const convQuotaJob = await waitForJob(convQuotaRes.json.job.id, state.token);
  assert.equal(convQuotaJob.status, 'completed', convQuotaJob.error);
  const addedBytes = convQuotaJob.result_json.output_size;
  assert.ok(addedBytes > 0, 'Expected positive output_size');

  const meAfter = await apiJson('/auth/me', { token: state.token });
  const spaceAfter = await apiJson(`/spaces/${state.spaceId}`, { token: state.token });
  assert.equal(
    meAfter.json.storage_used_bytes,
    userUsedBefore + addedBytes,
    `User storage_used_bytes expected ${userUsedBefore + addedBytes}, got ${meAfter.json.storage_used_bytes}`
  );
  assert.equal(
    spaceAfter.json.storage_used_bytes,
    spaceUsedBefore + addedBytes,
    `Space storage_used_bytes expected ${spaceUsedBefore + addedBytes}, got ${spaceAfter.json.storage_used_bytes}`
  );
});

if (state.sse) {
  await state.sse.stop();
}

console.log(`\nPhase 2 Summary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) {
  process.exit(1);
}
