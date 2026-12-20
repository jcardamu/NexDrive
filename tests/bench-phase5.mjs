import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

// ---------------------------------------------------------------------------
// Configuration (defaults target NexDrive on :8090, never proxmox-monitor :8080)
// ---------------------------------------------------------------------------

const BASE_URL = (process.env.BASE_URL || 'http://localhost:8090').replace(/\/+$/, '');
const API_BASE = `${BASE_URL}/api/v1`;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@nexdrive.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Vault#MasterKey2026!';
const SAMPLE_ITERS = Number(process.env.BENCH_SAMPLES || 20);
const PAYLOAD_MB = Number(process.env.BENCH_PAYLOAD_MB || 50);
const CHUNK_MB = Number(process.env.BENCH_CHUNK_MB || 5);
const MAX_CONCURRENT_P95_MS = Number(process.env.BENCH_MAX_P95_MS || 300);
const JSON_OUTPUT = process.argv.includes('--json') || process.env.BENCH_JSON === '1';

// ---------------------------------------------------------------------------
// HTTP & Stats Helpers
// ---------------------------------------------------------------------------

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Number((sorted[0] ?? 0).toFixed(2)),
    avg: Number((sorted.length ? sum / sorted.length : 0).toFixed(2)),
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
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
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    payload = JSON.stringify(body);
  }

  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  return fetch(url, { method, headers, body: payload });
}

async function apiJson(path, opts = {}) {
  const start = performance.now();
  const res = await apiFetch(path, opts);
  const text = await res.text();
  const ms = performance.now() - start;
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { res, status: res.status, json, text, ms };
}

async function measureEndpoint(label, path, token, iterations = SAMPLE_ITERS) {
  const samples = [];
  let errors = 0;
  for (let i = 0; i < iterations; i++) {
    const r = await apiJson(path, {
      token,
      headers: { 'Accept-Encoding': 'gzip' },
    });
    if (r.status !== 200) errors++;
    samples.push(r.ms);
  }
  const stats = summarize(samples);
  return { label, path, errors, ...stats };
}

async function waitForJob(jobId, token, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await apiJson(`/jobs/${jobId}`, { token });
    if (r.status === 200) {
      const st = r.json?.status;
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        return r.json;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for job ${jobId} after ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// Synthetic Binary Generators (Pure JS, low benchmark-process RAM)
// ---------------------------------------------------------------------------

function makeCompressiblePdf(pageCount = 6, imgDim = 320) {
  const rgbBuf = Buffer.alloc(imgDim * imgDim * 3);
  for (let y = 0; y < imgDim; y++) {
    for (let x = 0; x < imgDim; x++) {
      const idx = (y * imgDim + x) * 3;
      rgbBuf[idx] = (x * 255) / imgDim;
      rgbBuf[idx + 1] = (y * 255) / imgDim;
      rgbBuf[idx + 2] = (x + y) & 0xff;
    }
  }

  // Object layout:
  // 1: Catalog, 2: Pages, 3: Helvetica font, 4: Shared RGB image XObject
  // For each page i: content stream + page dict
  const objects = [];
  const pageRefs = [];
  let nextObjId = 5;

  for (let p = 0; p < pageCount; p++) {
    const contentId = nextObjId++;
    const pageId = nextObjId++;
    pageRefs.push(`${pageId} 0 R`);

    const cs = Buffer.from(
      `BT /F1 18 Tf 72 740 Td (NexDrive Phase 5 Benchmark Page ${p + 1}) Tj ET\n` +
        `q 360 0 0 360 72 340 cm /Im1 Do Q\n`,
      'ascii'
    );
    objects.push({
      id: contentId,
      buf: Buffer.concat([
        Buffer.from(`${contentId} 0 obj\n<< /Length ${cs.length} >>\nstream\n`, 'ascii'),
        cs,
        Buffer.from('endstream\nendobj\n', 'ascii'),
      ]),
    });
    objects.push({
      id: pageId,
      buf: Buffer.from(
        `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
          `/Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> ` +
          `/Contents ${contentId} 0 R >>\nendobj\n`,
        'ascii'
      ),
    });
  }

  const fixedObjects = [
    { id: 1, buf: Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii') },
    {
      id: 2,
      buf: Buffer.from(
        `2 0 obj\n<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageCount} >>\nendobj\n`,
        'ascii'
      ),
    },
    { id: 3, buf: Buffer.from('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'ascii') },
    {
      id: 4,
      buf: Buffer.concat([
        Buffer.from(
          `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgDim} /Height ${imgDim} ` +
            `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgbBuf.length} >>\nstream\n`,
          'ascii'
        ),
        rgbBuf,
        Buffer.from('\nendstream\nendobj\n', 'ascii'),
      ]),
    },
  ];

  const allObjects = [...fixedObjects, ...objects].sort((a, b) => a.id - b.id);
  const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  let offset = parts[0].length;
  const offsets = [0];
  for (const obj of allObjects) {
    offsets.push(offset);
    parts.push(obj.buf);
    offset += obj.buf.length;
  }

  const xrefOffset = offset;
  const xref = [`xref\n0 ${allObjects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= allObjects.length; i++) {
    xref.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${allObjects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref.join('') + trailer, 'ascii'));
  return Buffer.concat(parts);
}

async function uploadBuffer({ token, spaceId, parentId, filename, mimeType, buffer, chunkSize }) {
  const init = await apiJson('/uploads', {
    method: 'POST',
    token,
    body: {
      space_id: spaceId,
      parent_id: parentId,
      relative_path: '',
      filename,
      mime_type: mimeType,
      total_size: buffer.length,
      chunk_size: chunkSize ?? Math.min(Math.max(buffer.length, 1), CHUNK_MB * 1024 * 1024),
      conflict_strategy: 'replace',
    },
  });
  assert.equal(init.status, 201, `Upload init failed (${init.status}): ${init.text}`);
  const sess = init.json;

  for (let i = 0; i < sess.total_chunks; i++) {
    const start = i * sess.chunk_size;
    const end = Math.min(buffer.length, start + sess.chunk_size);
    const put = await apiJson(`/uploads/${sess.id}/chunks/${i}`, {
      method: 'PUT',
      token,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buffer.subarray(start, end),
      rawBody: true,
    });
    assert.equal(put.status, 200, `Chunk ${i} failed (${put.status}): ${put.text}`);
  }

  const done = await apiJson(`/uploads/${sess.id}/complete`, { method: 'POST', token });
  assert.equal(done.status, 201, `Upload complete failed (${done.status}): ${done.text}`);
  return done.json;
}

async function uploadStreamingPayload({ token, spaceId, parentId, filename, totalBytes, chunkBytes }) {
  const init = await apiJson('/uploads', {
    method: 'POST',
    token,
    body: {
      space_id: spaceId,
      parent_id: parentId,
      relative_path: '',
      filename,
      mime_type: 'application/octet-stream',
      total_size: totalBytes,
      chunk_size: chunkBytes,
      conflict_strategy: 'replace',
    },
  });
  assert.equal(init.status, 201, `Stream upload init failed (${init.status}): ${init.text}`);
  const sess = init.json;

  // Reuse a single deterministic chunk buffer to keep benchmark RAM tiny.
  const reusableChunk = crypto.randomBytes(Math.min(sess.chunk_size, totalBytes));
  const start = performance.now();
  let remaining = totalBytes;
  for (let i = 0; i < sess.total_chunks; i++) {
    const size = Math.min(sess.chunk_size, remaining);
    const slice = size === reusableChunk.length ? reusableChunk : reusableChunk.subarray(0, size);
    const put = await apiJson(`/uploads/${sess.id}/chunks/${i}`, {
      method: 'PUT',
      token,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
      rawBody: true,
    });
    assert.equal(put.status, 200, `Stream chunk ${i} failed (${put.status}): ${put.text}`);
    remaining -= size;
  }

  const done = await apiJson(`/uploads/${sess.id}/complete`, { method: 'POST', token });
  assert.equal(done.status, 201, `Stream upload complete failed (${done.status}): ${done.text}`);
  const elapsedMs = performance.now() - start;
  const mbps = (totalBytes / (1024 * 1024)) / (elapsedMs / 1000);
  return { node: done.json, elapsedMs: Number(elapsedMs.toFixed(1)), mbps: Number(mbps.toFixed(2)), chunks: sess.total_chunks };
}

// ---------------------------------------------------------------------------
// Main Benchmark Runner
// ---------------------------------------------------------------------------

async function run() {
  const report = {
    baseUrl: BASE_URL,
    timestamp: new Date().toISOString(),
    config: { sampleIters: SAMPLE_ITERS, payloadMb: PAYLOAD_MB, chunkMb: CHUNK_MB, maxConcurrentP95Ms: MAX_CONCURRENT_P95_MS },
    endpoints: {},
    etagCheck: null,
    stress: null,
    assertions: [],
  };

  let token = '';
  let spaceId = '';
  let folderId = '';
  const createdNodeIds = [];
  const activeJobIds = [];

  try {
    // 1. Bootstrap or authenticate
    const statusRes = await apiJson('/system/status');
    assert.equal(statusRes.status, 200, `GET /system/status failed (${statusRes.status}): ${statusRes.text}`);

    if (statusRes.json.needs_setup) {
      const setup = await apiJson('/setup', {
        method: 'POST',
        body: { email: ADMIN_EMAIL, name: 'Admin User', password: ADMIN_PASSWORD },
      });
      assert.equal(setup.status, 201, `POST /setup failed (${setup.status}): ${setup.text}`);
      token = setup.json.access_token;
    } else {
      const login = await apiJson('/auth/login', {
        method: 'POST',
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      assert.equal(login.status, 200, `POST /auth/login failed (${login.status}): ${login.text}`);
      token = login.json.access_token;
    }
    assert.ok(token, 'Missing access token after authentication');

    const spaces = await apiJson('/spaces', { token });
    assert.equal(spaces.status, 200, `GET /spaces failed (${spaces.status})`);
    const personal = spaces.json.items.find((s) => s.type === 'personal') || spaces.json.items[0];
    assert.ok(personal, 'No accessible space found');
    spaceId = personal.id;

    // 2. Create isolated benchmark folder & seed a small file for search/ETag tests
    const folderName = `Phase5-Bench-${Date.now()}`;
    const mk = await apiJson('/nodes/folder', {
      method: 'POST',
      token,
      body: { space_id: spaceId, parent_id: null, name: folderName },
    });
    assert.equal(mk.status, 201, `Create bench folder failed (${mk.status}): ${mk.text}`);
    folderId = mk.json.id;

    const seedPdfBuf = makeCompressiblePdf(6, 320);
    const pdfNode = await uploadBuffer({
      token,
      spaceId,
      parentId: folderId,
      filename: 'phase5-bench-sample.pdf',
      mimeType: 'application/pdf',
      buffer: seedPdfBuf,
    });
    createdNodeIds.push(pdfNode.id);

    // 3. Baseline / Post-optimization API latency measurements
    const listPath = `/nodes?space_id=${spaceId}&parent_id=${folderId}&view=files`;
    report.endpoints.health = await measureEndpoint('GET /api/v1/health', '/health', token);
    report.endpoints.capabilities = await measureEndpoint('GET /api/v1/capabilities', '/capabilities', token);
    report.endpoints.folderList = await measureEndpoint('GET /api/v1/nodes (folder)', listPath, token);
    report.endpoints.search = await measureEndpoint('GET /api/v1/search (ILIKE)', '/search?q=phase5-bench', token);

    // 4. ETag / 304 Not Modified verification on GET /api/v1/nodes
    const firstList = await apiFetch(listPath, { token });
    assert.equal(firstList.status, 200, `ETag initial GET failed (${firstList.status})`);
    await firstList.text();
    const etag = firstList.headers.get('etag');
    let notModifiedStatus = null;
    if (etag) {
      const reval = await apiFetch(listPath, {
        token,
        headers: { 'If-None-Match': etag },
      });
      notModifiedStatus = reval.status;
      await reval.text();
    }
    report.etagCheck = {
      etagPresent: Boolean(etag),
      etag: etag || null,
      ifNoneMatchStatus: notModifiedStatus,
      passed: Boolean(etag) && notModifiedStatus === 304,
    };
    report.assertions.push({
      name: 'ETag / 304 Not Modified on GET /api/v1/nodes',
      passed: report.etagCheck.passed,
      detail: `etag=${etag || 'MISSING'}, status=${notModifiedStatus ?? 'N/A'}`,
    });

    // 5. Stress test: concurrent streaming chunk upload + PDF compression + folder-list polling
    const totalBytes = Math.max(1, Math.round(PAYLOAD_MB * 1024 * 1024));
    const chunkBytes = Math.min(totalBytes, Math.max(1024 * 1024, Math.round(CHUNK_MB * 1024 * 1024)));

    const compressReq = await apiJson('/pdf/compress', {
      method: 'POST',
      token,
      body: {
        node_id: pdfNode.id,
        level: 'high',
        save_mode: 'copy',
        output_name: 'phase5-bench-compressed.pdf',
      },
    });
    assert.equal(compressReq.status, 201, `POST /pdf/compress failed (${compressReq.status}): ${compressReq.text}`);
    const compressJobId = compressReq.json.id;
    activeJobIds.push(compressJobId);

    const pollSamples = [];
    let pollBadGateway = 0;
    let pollOtherErrors = 0;
    let stopPolling = false;

    const pollerPromise = (async () => {
      while (!stopPolling) {
        try {
          const r = await apiJson(listPath, { token, headers: { 'Accept-Encoding': 'gzip' } });
          pollSamples.push(r.ms);
          if (r.status === 502 || r.status === 504) pollBadGateway++;
          else if (r.status !== 200) pollOtherErrors++;
        } catch {
          pollOtherErrors++;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();

    let uploadResult;
    let jobResult;
    try {
      const [uRes, jRes] = await Promise.all([
        uploadStreamingPayload({
          token,
          spaceId,
          parentId: folderId,
          filename: `phase5-stress-${PAYLOAD_MB}mb.bin`,
          totalBytes,
          chunkBytes,
        }),
        waitForJob(compressJobId, token, 60000),
      ]);
      uploadResult = uRes;
      jobResult = jRes;
      createdNodeIds.push(uRes.node.id);
      if (jRes.output_node_id) createdNodeIds.push(jRes.output_node_id);
    } finally {
      stopPolling = true;
      await pollerPromise;
    }

    const pollStats = summarize(pollSamples);
    report.stress = {
      upload: {
        payloadMb: PAYLOAD_MB,
        chunks: uploadResult.chunks,
        elapsedMs: uploadResult.elapsedMs,
        throughputMBps: uploadResult.mbps,
      },
      pdfCompressJob: {
        id: jobResult.id,
        status: jobResult.status,
        originalSize: jobResult.result_json?.original_size ?? null,
        outputSize: jobResult.result_json?.output_size ?? null,
        savingsPercent: jobResult.result_json?.savings_percent ?? null,
      },
      folderListDuringLoad: {
        ...pollStats,
        badGatewayCount: pollBadGateway,
        otherErrorCount: pollOtherErrors,
      },
    };

    report.assertions.push({
      name: 'PDF compress job completed cleanly',
      passed: jobResult.status === 'completed',
      detail: `status=${jobResult.status}${jobResult.error ? ` err=${jobResult.error}` : ''}`,
    });
    report.assertions.push({
      name: 'Zero 502/504 errors during concurrent upload + job',
      passed: pollBadGateway === 0 && pollOtherErrors === 0,
      detail: `502/504=${pollBadGateway}, otherErrors=${pollOtherErrors}`,
    });
    report.assertions.push({
      name: `Folder-list p95 latency < ${MAX_CONCURRENT_P95_MS}ms during load`,
      passed: pollStats.count > 0 && pollStats.p95 < MAX_CONCURRENT_P95_MS,
      detail: `samples=${pollStats.count}, avg=${pollStats.avg}ms, p50=${pollStats.p50}ms, p95=${pollStats.p95}ms, max=${pollStats.max}ms`,
    });
  } finally {
    // Cleanup: cancel any unfinished jobs and permanently delete benchmark folder/files
    if (token) {
      for (const id of activeJobIds) {
        await apiJson(`/jobs/${id}`, { method: 'DELETE', token }).catch(() => {});
      }
      for (const nodeId of createdNodeIds) {
        await apiJson(`/nodes/${nodeId}?permanent=true`, { method: 'DELETE', token }).catch(() => {});
      }
      if (folderId) {
        await apiJson(`/nodes/${folderId}?permanent=true`, { method: 'DELETE', token }).catch(() => {});
      }
    }
  }

  // Output report
  if (JSON_OUTPUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nNexDrive Phase 5 Benchmark — ${report.baseUrl}`);
    console.log(`Config: samples=${SAMPLE_ITERS}, payload=${PAYLOAD_MB} MiB (${CHUNK_MB} MiB chunks), maxP95=${MAX_CONCURRENT_P95_MS}ms\n`);
    console.log('Endpoint Latencies (ms):');
    for (const ep of Object.values(report.endpoints)) {
      console.log(
        `  ${ep.label.padEnd(30)} avg=${String(ep.avg).padStart(6)}  p50=${String(ep.p50).padStart(6)}  p95=${String(ep.p95).padStart(6)}  max=${String(ep.max).padStart(6)}  err=${ep.errors}`
      );
    }
    if (report.stress) {
      const { upload, pdfCompressJob, folderListDuringLoad } = report.stress;
      console.log('\nStress Test:');
      console.log(`  Streaming upload: ${upload.payloadMb} MiB in ${upload.chunks} chunks -> ${upload.elapsedMs}ms (${upload.throughputMBps} MiB/s)`);
      console.log(`  PDF compress job: status=${pdfCompressJob.status}, savings=${pdfCompressJob.savingsPercent ?? 'N/A'}%`);
      console.log(
        `  Folder list under load: n=${folderListDuringLoad.count}, avg=${folderListDuringLoad.avg}ms, p50=${folderListDuringLoad.p50}ms, p95=${folderListDuringLoad.p95}ms, max=${folderListDuringLoad.max}ms, 502/504=${folderListDuringLoad.badGatewayCount}, err=${folderListDuringLoad.otherErrorCount}`
      );
    }
    console.log('\nAssertions:');
    for (const a of report.assertions) {
      console.log(`  ${a.passed ? 'PASS' : 'FAIL'}  ${a.name} (${a.detail})`);
    }
  }

  const failed = report.assertions.filter((a) => !a.passed);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('Benchmark fatal error:', err?.stack || err);
  process.exit(1);
});
