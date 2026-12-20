# Phase 5 — Performance Optimization Verification Report (Fase 2)

- **Date:** 2026-12-20
- **Baseline commit:** `d7d7ae3` (`main`, measured in [`docs/phase5-perf-audit.md`](./phase5-perf-audit.md))
- **Verified commit:** `fe09fa6` (`main`, all 4 Fase 1 branches merged + `safeWebViewer.tsx` lazy-load polish)
- **Target stack:** `nexdrive-*` containers on `http://localhost:8090` (Mode OFF, `COMPOSE_PROJECT_NAME=nexdrive`)
- **Host / Docker Desktop:** 6 CPUs, ~7.73 GiB RAM (unrelated `proxmox-monitor` on `127.0.0.1:8080` completely untouched)

---

## Executive Summary (Before vs. After Headline Metrics)

| Metric | Baseline (`d7d7ae3`) | Phase 5 (`fe09fa6`) | Delta |
|---|---:|---:|---:|
| **Mode OFF idle CPU (avg)** | `5.09%` | **`1.02%`** | **-80.0%** |
| **Mode OFF idle CPU (peak)** | `12.66%` | **`7.63%`** | **-39.7%** |
| **Mode OFF idle RAM (avg)** | `97.03 MiB` | **`46.79 MiB`** | **-51.8%** |
| **Mode OFF total PIDs** | `56` | **`39.42`** | **-29.6%** |
| **Idle Redis command churn** | `~385 cmds/min` | **`222.9 cmds/min`** | **-42.1%** |
| **Initial JS entry chunk (raw / gzip)** | `4.38 MiB / 1.55 MiB` | **`137.73 kB / 37.98 kB`** | **-97.0% / -97.6%** |
| **Total initial load JS+CSS (gzip)** | `~1.63 MB` | **`146.68 kB` (`143.2 KiB`)** | **-91.0%** |
| **PostgreSQL idle connections** | `6` (`MinConns=2` × 2) | **`4`** (`PG_MIN_CONNS=1/0`) | **-33.3%** |
| **Nginx worker processes** | `6` (`auto`, 7 PIDs) | **`1`** (2 PIDs) | **-83.3% workers** |
| **Folder-list p95 under 50 MiB upload + PDF job** | *not measured* | **`21.07 ms`** (0 errors) | **< 300 ms target (14× headroom)** |

---

## 1. Scenario A — Idle Mode OFF (12 Samples, 10s Interval, 134.08s Wall Time)

Zero user traffic, zero uploads, zero background jobs across the 6 core `nexdrive-*` containers.

| Container | CPU avg (Before → After) | CPU peak (Before → After) | RAM avg (Before → After) | PIDs (Before → After) | Mem Limit (After) |
|---|---:|---:|---:|---:|---:|
| `nexdrive-redis-1` | `1.56%` → **`0.64%`** (-59%) | `6.39%` → `3.63%` | `7.55` → **`3.83 MiB`** | `6` → `6` | `96 MiB` |
| `nexdrive-postgres-1` | `0.97%` → **`0.01%`** (-99%) | `3.75%` → `0.02%` | `47.27` → **`23.75 MiB`** | `12` → **`9`** | `384 MiB` |
| `nexdrive-gotenberg-1` | `0.83%` → **`0.31%`** (-63%) | `3.51%` → `3.73%` | `19.76` → **`6.59 MiB`** | `9` → **`8`** | `768 MiB` |
| `nexdrive-backend-1` | `0.77%` → **`0.02%`** (-97%) | `3.35%` → `0.07%` | `6.50` → **`5.09 MiB`** | `11` → **`7.42`** | `384 MiB` |
| `nexdrive-media-worker-1` | `0.51%` → **`0.04%`** (-92%) | `3.94%` → `0.19%` | `8.07` → **`5.09 MiB`** | `11` → **`7`** | `768 MiB` |
| `nexdrive-app-proxy-1` | `0.45%` → **`0.00%`** (-100%) | `2.82%` → `0.00%` | `7.89` → **`2.44 MiB`** | `7` → **`2`** | `96 MiB` |
| **Stack Sum** | **`5.09%` → `1.02%`** (**-80.0%**) | **`12.66%` → `7.63%`** | **`97.03` → `46.79 MiB`** (**-51.8%**) | **`56` → `39.42`** (**-29.6%**) | **`2.50 GiB`** (vs `6.25 GiB`) |

> **Transparency note on RAM:** Scenario A was captured ~30s after clean container startup, so cold OS page cache accounts for part of the `postgres`/`gotenberg` RAM drop alongside structural reductions (`max_connections=40`, `shared_buffers=128MB`, `GOMEMLIMIT`, `worker_processes 1`, `--prometheus-disable-collect`). Total configured memory limits across the 6 Mode OFF containers dropped from `6.25 GiB` to **`2.50 GiB`**.

### Redis Idle Command Rate (`INFO stats` / `INFO commandstats`, 134.08s Window)

`total_commands_processed`: `174` → `672` (`+498` commands in `134.08s` = **`222.9 cmds/min`**, down from **`~385 cmds/min`**, **-42.1%**).

| Command | Baseline Rate | Phase 5 Delta (`134.08s`) | Phase 5 Rate | Change |
|---|---:|---:|---:|---:|
| `evalsha` | `~98/min` | `+93` | **`41.6/min`** | **-57.6%** |
| `ping` | `~65/min` | `+99` | **`44.3/min`** | **-31.8%** |
| `rpoplpush` | `~53/min` | `+26` | **`11.6/min`** | **-78.1%** |
| `exists` | `~53/min` | `+26` | **`11.6/min`** | **-78.1%** |
| `zrangebyscore` | `~30/min` | `+28` | **`12.5/min`** | **-58.3%** |
| `zadd` | `~27/min` | `+65` | `29.1/min` | ~flat (Asynq heartbeat) |
| `del` / `expire` / `lpush` | `~16/min` each | `+39` each | `17.5/min` each | ~flat |
| `setex` | `~11/min` | `+26` | `11.6/min` | ~flat |

---

## 2. Frontend Production Bundle & Static Pre-Compression

Inspected directly inside `nexdrive-app-proxy-1:/usr/share/nginx/html/` (including `index.html` preloads and `gzip -9` `.gz` files served via `gzip_static on;`).

| Asset | Raw Bytes | Gzip-9 Bytes | Loaded on `/login`? |
|---|---:|---:|---|
| **`index-DORrgqUO.js`** | `137,728` (134.5 KiB) | **`37,978`** (37.1 KiB) | Yes (entry) |
| `react-vendor-DJ6wFEzE.js` | `166,607` (162.7 KiB) | `54,243` (53.0 KiB) | Yes (`modulepreload`) |
| `radix-CbFfOZRc.js` | `106,012` (103.5 KiB) | `35,795` (35.0 KiB) | Yes (`modulepreload`) |
| `tanstack-BG7QjpsD.js` | `34,692` (33.9 KiB) | `10,296` (10.1 KiB) | Yes (`modulepreload`) |
| `index-Ceyf_O1O.css` | `43,997` (43.0 KiB) | `8,365` (8.2 KiB) | Yes (stylesheet) |
| **Total Initial Load (JS+CSS)** | **`489,036`** (477.6 KiB) | **`146,677`** (**143.2 KiB**) | **Before: ~4.43 MiB raw / ~1.63 MB gzip** |

- `hljs`, `zxcvbn`, `pdf`, `fabric`, `codemirror`, `markdown`, and all 8 page/studio chunks are **completely excluded** from `index.html` (verified `fe09fa6` removed the `safeWebViewer.tsx` `hljs` modulepreload).
- Verified live `GET /assets/index-DORrgqUO.js` with `Accept-Encoding: gzip` returns `Content-Encoding: gzip` with exact static `.gz` size `Content-Length: 37978`.
- Verified `pdf.worker.min-yatZIOMy.mjs` is referenced exclusively by the lazy `pdf-BTqGFYqO.js` chunk and serves `HTTP 200 OK` (`Content-Type: application/javascript`, `1,375,838` B).

---

## 3. Scenario C — API Latency, ETag/304 & Stress Test

### A. `curl.exe` Sequential Latency (20× each, `Accept-Encoding: gzip`, `http://localhost:8090`)

| Endpoint | Baseline avg (p95 / max) | Phase 5 avg (p50 / p95 / max) | Avg Delta |
|---|---:|---:|---:|
| `/healthz` | `21.22 ms` (`32.11` / `34.35`) | **`2.59 ms`** (`2.48` / `3.02` / `3.04`) | **-87.8%** |
| `/api/v1/health` | `22.37 ms` (`24.89` / `29.35`) | **`5.30 ms`** (`3.65` / `10.36` / `20.49`) | **-76.3%** |
| `/api/v1/capabilities` | `23.07 ms` (`29.36` / `34.37`) | **`4.34 ms`** (`3.68` / `6.69` / `11.53`) | **-81.2%** |
| `/api/v1/system/status` | `25.33 ms` (`42.65` / `61.13`) | **`3.88 ms`** (`3.43` / `4.97` / `8.93`) | **-84.7%** |
| `/` (SPA `index.html`) | `24.46 ms` (`32.04` / `42.47`) | **`2.68 ms`** (`2.56` / `3.38` / `3.48`) | **-89.0%** |

*(Windows Docker Desktop NAT loopback overhead can vary between runs; baseline included ~18–20ms loopback latency.)*

### B. Automated Benchmark (`node tests/bench-phase5.mjs`, Exit `0`)

- **Config:** `20` samples per endpoint, `50 MiB` streaming payload (`5 MiB` reusable chunk buffer), concurrent Ghostscript `pdf.compress` (`level: "high"`), `maxP95 = 300 ms`.
- **Authenticated Endpoint Latencies (Node `fetch`):**
  - `GET /api/v1/health`: avg `13.24 ms`, p50 `15.19 ms`, p95 `15.94 ms`, max `16.00 ms`, err `0`
  - `GET /api/v1/capabilities`: avg `12.31 ms`, p50 `15.06 ms`, p95 `15.93 ms`, max `16.30 ms`, err `0`
  - `GET /api/v1/nodes (folder)`: avg `14.80 ms`, p50 `15.34 ms`, p95 `16.06 ms`, max `26.34 ms`, err `0`
  - `GET /api/v1/search (ILIKE)`: avg `16.26 ms`, p50 `15.18 ms`, p95 `17.01 ms`, max `38.48 ms`, err `0`
- **Concurrent Stress Test:**
  - Streaming upload: **`50 MiB` in 10 chunks → `2070.6 ms` (`24.15 MiB/s`)**
  - PDF compress job: **`completed`, `savings = 96.89%`**
  - Folder list under concurrent load: **`n=57`, avg `15.84 ms`, p50 `19.15 ms`, p95 `21.07 ms`, max `26.80 ms`, `502/504 = 0`, `err = 0`**
- **Container Memory Behavior During Stress:**
  - `nexdrive-backend-1`: `5.21 MiB` (cold idle) → `73.09 MiB` immediately after Argon2id login (`m=64 MiB`) → **`73.01–74.79 MiB`** throughout the entire 50 MiB chunked upload (**< 1.8 MiB delta**, confirming flat streaming without full-file buffering!) → `74.78 MiB / 384 MiB` post-stress.
  - `nexdrive-media-worker-1`: `5.17 MiB` → **`22.71 MiB` peak** (26.08% CPU burst during Ghostscript `pdf.compress`) → `20.77 MiB / 768 MiB` post-stress.
- **ETag / `304 Not Modified` Assertions:**
  - `GET /api/v1/nodes` (all 4 views: `files`, `starred`, `recent`, `trash`): **PASS** (`200 OK` with weak `ETag`, e.g. `W/"4d4289454df1ba9f"`, and **`304 Not Modified`** on `If-None-Match`).

---

## 4. Live Infrastructure & Security Verification

- **Containers (`docker compose -p nexdrive ps`):** All 6 core `nexdrive-*` containers `(healthy)`. Native exec-form Go binary healthchecks active on `backend` and `media-worker` (`interval=45s`), no `sh -c`/`curl`/`wget` forks on Go services.
- **Mode OFF check:**
  - `GET /api/v1/capabilities`: `{"office_enabled":false,"office_ready":false,"office_starting":false,...,"antivirus_enabled":false,"office_extensions":[]}`
  - `GET /office/healthcheck`: **`HTTP 503`**
- **PostgreSQL 16 live settings (`psql`):**
  - `max_connections = 40`, `shared_buffers = 128MB`, `effective_cache_size = 256MB`, `work_mem = 4MB`, `maintenance_work_mem = 32MB`, `random_page_cost = 1.1`, `effective_io_concurrency = 200`, `wal_buffers = 4MB`, `synchronous_commit = on`, `log_min_duration_statement = 500ms`.
  - All 8 migration `000005` indexes verified present via `pg_indexes`: `idx_nodes_folder_sort_name`, `idx_nodes_folder_sort_updated`, `idx_nodes_trashed_at_desc`, `idx_security_audit_logs_event_trgm`, `idx_security_audit_logs_ip_trgm`, `idx_security_audit_logs_sev_type_ts`, `idx_security_audit_logs_target_trgm`, `idx_user_sessions_active_expiry`.
  - Client backend connections at rest: **`4`** (down from `6`).
- **Redis 7 live settings (`redis-cli`):**
  - `maxmemory = 67108864` (`64mb`), `maxmemory-policy = noeviction` (Phase 3 lockout/session safety intact), `appendonly = no`, `save = "300 10"`.
  - `used_memory_human: 1.45M`, `used_memory_rss_human: 8.88M`.
- **Gotenberg 8 live CLI flags (`docker inspect`):**
  - Exact verified args: `--libreoffice-idle-shutdown-timeout=60s --chromium-idle-shutdown-timeout=60s --chromium-max-concurrency=2 --libreoffice-restart-after=10 --chromium-restart-after=50 --prometheus-disable-collect --webhook-disable --api-disable-download-from --gotenberg-hide-banner --log-level=warn`.
  - **Post-conversion idle check:** Logs confirmed `[SYSTEM] prometheus: collect disabled` and `[SYSTEM] libreoffice-api: LibreOffice ready to start`. After `e2e-phase2.mjs` Test 5 completed (at `01:58` elapsed Chromium uptime, `10:52:02 UTC`), LibreOffice was **not** running, while `chromium` + `chrome_crashpad` remained resident at **`356.9 MiB / 105 PIDs`** despite `--chromium-idle-shutdown-timeout=60s` (bounded safely below the `768 MiB` container limit). Worth monitoring in Gotenberg 8 or restarting/tuning Gotenberg if sustained Chromium RSS matters on tight LXC hosts.
- **Nginx (`nexdrive-app-proxy-1`):**
  - `ps aux`: `1` master (`PID 1`) + **`1` worker (`PID 7`)**.
  - Security headers on `GET /api/v1/health` and `/assets/index-*.js`: single non-duplicated `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` (and `Content-Security-Policy` on static assets).
  - Minor non-blocking note: on `/assets/index-*.js`, Nginx emits both `Cache-Control: max-age=31536000` (from `expires 1y;`) and `Cache-Control: public, max-age=31536000, immutable` (from `add_header`). Removing `expires 1y;` in a future tweak would yield a single `Cache-Control` line.
- **SQL Endpoint Smoke Check:** `GET /nodes` (`files`, `starred`, `recent`, `trash`), `/search?q=nexdrive`, `/search?q=`, `/admin/security/summary`, `/admin/security/audit-logs`, `/admin/security/audit-logs?q=LOGIN` all returned **`200 OK`**.

---

## 5. Zero-Regression Test Results (Mode OFF, `http://localhost:8090`)

| Suite | Result | Duration / Notes |
|---|---|---|
| `node tests/bench-phase5.mjs` | **4/4 PASS** (exit `0`) | ETag/304, 50 MiB upload, PDF compress (96.89% saved), p95 `21.07 ms` |
| `COMPOSE_PROJECT_NAME=nexdrive node tests/e2e-phase2.mjs` | **9/9 PASS** (exit `0`) | PDF tools, ImageMagick/cwebp, Gotenberg/Pandoc, FFmpeg MP4→MP3/GIF + cancel, ZIP/TAR.GZ + Zip Slip guard, corrupt file + quota |
| `COMPOSE_PROJECT_NAME=nexdrive node tests/e2e-security.mjs` | **9/9 PASS** (exit `0`) | 24h expiry, refresh reuse detection, 5-fail lockout + CLI/admin unlock, share brute-force, 2FA/TOTP/sudo, anti-IDOR, anti-XSS/SVG guard, Nginx headers/CSRF |
| `node tests/e2e-api.mjs` | *Not runnable on pre-seeded DB* | Tests 1–13 require a blank DB (`needs_setup: true` → `409 SETUP_ALREADY_COMPLETED`). Test 14 scanned only `index.html`-linked JS for `pdf.worker.min-*.mjs`, which now correctly lives in the lazy `pdf-BTqGFYqO.js` chunk (`HTTP 200`, `application/javascript`). *(Update `e2e-api.mjs:1251` in a follow-up to scan lazy chunks if desired.)* |

---

## 6. Proxmox LXC 220 Deployment Recommendations

1. **Pull & rebuild once:**
   ```bash
   git pull origin main
   docker compose up -d --build
   ```
   Migration `000005_phase5_perf_indexes.up.sql` runs automatically on API boot.
2. **Recommended `.env` knobs for compact LXC (e.g. 2–4 vCPU, 2–4 GiB RAM, Mode OFF):**
   ```env
   # Keep ONLYOFFICE off unless actively needed (saves ~1.15 GiB RAM)
   ENABLE_OFFICE_SUITE=false
   COMPOSE_PROFILES=

   # Core container limits
   PROXY_CPUS=0.5
   PROXY_MEM_LIMIT=96m
   BACKEND_CPUS=1.5
   BACKEND_MEM_LIMIT=384m
   POSTGRES_CPUS=1.0
   POSTGRES_MEM_LIMIT=384m
   REDIS_CPUS=0.5
   REDIS_MEM_LIMIT=96m
   WORKER_CPUS=1.5
   WORKER_MEM_LIMIT=768m
   GOTENBERG_CPUS=1.0
   GOTENBERG_MEM_LIMIT=768m

   # Redis: default RDB every 300s/10 keys minimizes idle fsyncs on SSD/ZFS.
   # Set REDIS_APPENDONLY=yes if strict everysec durability for queued jobs is required.
   REDIS_MAXMEMORY=64mb
   REDIS_APPENDONLY=no

   # Go & queue tuning
   BACKEND_GOMEMLIMIT=256MiB
   BACKEND_GOGC=50
   BACKEND_GOMAXPROCS=2
   PG_MAX_CONNS=12
   PG_MIN_CONNS=1
   ARGON2_MAX_CONCURRENCY=2

   WORKER_GOMEMLIMIT=384MiB
   WORKER_GOGC=50
   WORKER_GOMAXPROCS=2
   WORKER_PG_MAX_CONNS=4
   WORKER_PG_MIN_CONNS=0
   WORKER_CONCURRENCY=1
   FFMPEG_THREADS=2
   ASYNQ_POLL_INTERVAL_SECONDS=5
   ```
3. **If enabling ONLYOFFICE (`--profile office`) on LXC 220:**
   Allocate at least **3–4 GiB RAM** to the LXC (`ONLYOFFICE_MEM_LIMIT=2g`, `ONLYOFFICE_CPUS=1.5`, `ONLYOFFICE_SHM_SIZE=512m`) and set a distinct `OFFICE_JWT_SECRET` (≥ 32 chars). Disable immediately with `docker compose rm -sf onlyoffice` when not needed to reclaim `~1.15 GiB` RAM.
4. **Post-deploy sanity check on LXC 220:**
   ```bash
   docker compose ps
   docker exec nexdrive-postgres-1 psql -U nexdrive -d nexdrive -c "SHOW max_connections; SHOW effective_cache_size;"
   docker exec nexdrive-redis-1 redis-cli CONFIG GET maxmemory maxmemory-policy appendonly save
   BASE_URL=http://127.0.0.1:8080 node tests/bench-phase5.mjs
   ```
