# Phase 5 — Extreme CPU & RAM Performance Audit & Baseline (Fase 0)

- **Date:** 2026-12-20
- **Baseline commit:** `d7d7ae3` (`main`)
- **Host / Docker Desktop:** 6 CPUs, 8,299,069,440 bytes (~7.73 GiB) RAM
- **Active target stack:** `nexdrive-*` containers on `http://localhost:8090` (unrelated `proxmox-monitor` on `:8080` untouched)
- **Scope:** Read-only measurement & architecture audit (zero application code modified in Fase 0)

---

## 1. Numeric Baselines

### Scenario A — Idle Mode OFF (12 samples, 10s interval, 2m16s wall time)

All 6 core containers running healthy with zero user traffic, zero uploads, and zero background jobs.

| Container | CPU min % | CPU avg % | CPU peak % | RAM min (MiB) | RAM avg (MiB) | RAM peak (MiB) | PIDs | Mem Limit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `nexdrive-redis-1` | 0.37 | **1.56** | **6.39** | 7.43 | 7.55 | 7.72 | 6 | 512 MiB |
| `nexdrive-postgres-1` | 0.00 | **0.97** | 3.75 | 46.08 | **47.27** | 48.11 | 12 | 1 GiB |
| `nexdrive-gotenberg-1` | 0.02 | **0.83** | 3.51 | 19.46 | **19.76** | 19.99 | 9 | 1.5 GiB |
| `nexdrive-backend-1` | 0.00 | **0.77** | 3.35 | 6.40 | 6.50 | 6.75 | 11 | 1 GiB |
| `nexdrive-media-worker-1` | 0.06 | **0.51** | 3.94 | 6.79 | 8.07 | 9.65 | 11 | 2 GiB |
| `nexdrive-app-proxy-1` | 0.00 | **0.45** | 2.82 | 7.47 | 7.89 | 8.08 | 7 | 256 MiB |
| **Per-sample stack sum** | **0.51** | **5.09** | **12.66** | **94.00** | **97.03** | **99.92** | **56** | **6.25 GiB** |

> **Idle CPU insight:** Mode OFF idle RAM is already lean (**97.03 MiB avg**), but idle CPU averages **5.09%** with **12.66% spikes** caused by synchronized 5s/10s healthcheck fork/execs, Asynq polling Redis (~385 cmds/min at rest), and Gotenberg's 1s Prometheus metric collector.

### Scenario B — Idle Mode ON (`onlyoffice/documentserver:latest` cached locally)

`onlyoffice/documentserver:latest` (`3.14GB` disk) was cached locally, so `docker compose --profile office up -d onlyoffice` was started, verified `healthy`, sampled 3 times (5s apart), and immediately torn down via `docker compose --profile office rm -sf onlyoffice` back to clean Mode OFF. (Backend stayed in Mode OFF; this isolates the ONLYOFFICE container footprint directly.)

| Container | Sample 1 (CPU / RAM / PIDs) | Sample 2 (CPU / RAM / PIDs) | Sample 3 (CPU / RAM / PIDs) | Mem Limit |
|---|---|---|---|---:|
| `nexdrive-onlyoffice-1` | 198.79% / **1.135 GiB** / 32 | 154.48% / **1.152 GiB** / 28 | 116.51% / **1.127 GiB** / 28 | 2 GiB |
| `nexdrive-backend-1` | 3.03% / 6.42 MiB / 11 | 0.05% / 6.42 MiB / 11 | 0.00% / 6.42 MiB / 11 | 1 GiB |
| `nexdrive-app-proxy-1` | 0.00% / 8.06 MiB / 7 | 0.00% / 8.06 MiB / 7 | 0.00% / 8.06 MiB / 7 | 256 MiB |
| `nexdrive-media-worker-1` | 3.74% / 9.18 MiB / 11 | 0.11% / 9.15 MiB / 11 | 0.00% / 9.15 MiB / 11 | 2 GiB |
| `nexdrive-postgres-1` | 3.81% / 45.19 MiB / 10 | 0.00% / 45.19 MiB / 10 | 0.00% / 45.19 MiB / 10 | 1 GiB |
| `nexdrive-redis-1` | 0.46% / 7.46 MiB / 6 | 0.40% / 7.46 MiB / 6 | 0.40% / 7.46 MiB / 6 | 512 MiB |
| `nexdrive-gotenberg-1` | 0.02% / 19.52 MiB / 9 | 0.02% / 19.52 MiB / 9 | 0.02% / 19.52 MiB / 9 | 1.5 GiB |

> **Note:** CPU readings for ONLYOFFICE reflect post-boot warmup settling 5–20s after `healthy` (decreasing 199% -> 154% -> 117%). RAM stays at **~1.13–1.15 GiB (~12× the entire Mode OFF stack)**. Profile-based OFF mode (`0 MiB` / `0% CPU`) remains our single biggest RAM saver.

### Scenario C — Endpoint Latency, Frontend Bundle & Live Internals

#### API & Proxy Latency (20 sequential requests each, `Accept-Encoding: gzip`, `http://localhost:8090`)

| Endpoint | avg (ms) | p50 (ms) | p95 (ms) | max (ms) |
|---|---:|---:|---:|---:|
| `/healthz` | 21.22 | 19.89 | 32.11 | 34.35 |
| `/api/v1/health` | 22.37 | 21.72 | 24.89 | 29.35 |
| `/api/v1/capabilities` | 23.07 | 21.82 | 29.36 | 34.37 |
| `/api/v1/system/status` | 25.33 | 21.47 | 42.65 | 61.13 |
| `/` (SPA `index.html`) | 24.46 | 21.30 | 32.04 | 42.47 |

*(Measured via `curl.exe` on Windows host through Docker Desktop NAT loopback; baseline includes ~18–20ms loopback overhead.)*

#### Frontend Production Bundle (`/usr/share/nginx/html/assets/`)

| Asset | Raw Bytes | Raw Size | Gzip-5 Bytes | Gzip-5 Size | Notes |
|---|---:|---:|---:|---:|---|
| `index-BKu1Fz3U.js` | **4,595,707** | **4.38 MiB** | **1,627,536** | **1.55 MiB** | **Single monolithic chunk — zero `React.lazy` splitting!** |
| `pdf.worker.min-yatZIOMy.mjs` | 1,375,838 | 1.31 MiB | 407,387 | 397.8 KiB | Loaded on demand by `pdfjs-dist` |
| `index-D3_OB2BI.css` | 45,312 | 44.25 KiB | — | — | Acceptable |

Root cause of 4.38 MiB JS bundle: `frontend/src/App.tsx` eagerly imports all pages, plugins, and studios — pulling `pdfjs-dist`, `pdf-lib`, `fabric`, 14 `@codemirror/*` packages, full `highlight.js`, `zxcvbn` (~800 KB dictionary), `react-markdown`, `remark-gfm`, `dompurify`, `qrcode`, and `react-easy-crop` into the initial `/login` bundle.

#### Redis (`redis:7-alpine`) Live Memory, Config & Idle Command Churn

- **Memory:** `used_memory: 1.47M`, `used_memory_rss: 8.75M`, `mem_fragmentation_ratio: 6.10`, `db0: keys=15, expires=4`
- **Config:** `appendonly=yes`, `save="3600 1 300 100 60 10000"`, `maxmemory=0`, `maxmemory-policy=noeviction`
- **Measured 100% Idle Command Delta (~2.5 minutes between snapshots):**

| Command | T0 calls | T0+2.5m calls | Delta | Approx Rate |
|---|---:|---:|---:|---:|
| `evalsha` | 291 | 537 | **+246** | ~98/min (Asynq polling scripts) |
| `ping` | 169 | 331 | **+162** | ~65/min (healthchecks + client keepalive) |
| `rpoplpush` | 160 | 292 | **+132** | ~53/min (Asynq queue check) |
| `exists` | 160 | 292 | **+132** | ~53/min (Asynq cancel/lock checks) |
| `zrangebyscore` | 85 | 159 | **+74** | ~30/min (Asynq scheduled/retry check) |
| `zadd` | 77 | 144 | **+67** | ~27/min (Asynq server heartbeat) |
| `del` | 46 | 86 | **+40** | ~16/min |
| `expire` | 46 | 86 | **+40** | ~16/min |
| `lpush` | 45 | 84 | **+39** | ~16/min |
| `setex` | 31 | 58 | **+27** | ~11/min |

Total idle churn: **~959 commands in ~2.5 minutes (~385 cmds/min, ~554,000 cmds/day)** with zero user activity!

#### Nginx (`nginx:1.27-alpine`)

- `worker_processes auto;` -> spawns **6 worker processes** on this 6-core host (`PIDs = 7` total) just to serve static assets and reverse-proxy API.
- `worker_connections 1024;`, `gzip on; gzip_comp_level 5; gzip_min_length 1024;` (on-the-fly compression of 4.38 MiB JS; no `gzip_static on;`).
- No `open_file_cache` configured; `/assets/` logs every request to `access_log`.
- Verified live `GET /api/v1/health`: **no duplicate security headers** (`proxy_hide_header` + `add_header` in `docker/nginx.conf` emits each header exactly once).
- Note on hot-toggle safety: `/api/` and `/office/` use `resolver 127.0.0.11 valid=10s ipv6=off;` + variable `proxy_pass $backend_upstream` (Phase 4 fix for zero-restart `OFF <-> ON` toggling). Do **not** replace with a static `upstream {}` block unless dynamic resolution is preserved.

#### Running Process Check

- `nexdrive-gotenberg-1`: PID 1 `/usr/bin/tini -- gotenberg`, PID 7 `gotenberg` (**26.7 MiB RSS** pre-conversion — Chromium & LibreOffice do NOT auto-start by default, but once invoked they stay resident **forever** because idle shutdown timeouts default to `0`!).
- `nexdrive-media-worker-1`: **both `/usr/bin/nice` and `/usr/bin/ionice` are already installed**, along with `cwebp`, `pdftoppm`, `ffmpeg` (5.1.9), `gs`, `convert`, `7z`, `pandoc`, `qpdf`.
- `nexdrive-postgres-1`: 6 idle backend connections (`3` from `backend`, `3` from `media-worker`) immediately after boot (`MinConns = 2` hardcoded for both).

---

## 2. Verified Gotenberg 8 CLI Flags (verbatim from `docker exec nexdrive-gotenberg-1 gotenberg --help`)

NexDrive calls **both** LibreOffice and Chromium routes in `backend/internal/jobs/converter.go`:
- Line 766: `/forms/libreoffice/convert`
- Line 769: `/forms/chromium/convert/html`
- Line 771: `/forms/chromium/convert/markdown`

Therefore **do NOT** pass `--chromium-disable-routes` or `--libreoffice-disable-routes`. Use idle auto-shutdown + concurrency/restart caps + telemetry disable instead.

Exact verified flags & defaults from `gotenberg --help`:

| Flag | Exact `--help` description & default |
|---|---|
| `--chromium-auto-start` | `Automatically launch Chromium upon initialization if set to true; otherwise, Chromium will start at the time of the first conversion` *(default: false)* |
| `--chromium-idle-shutdown-timeout duration` | `Shutdown Chromium after being idle for the given duration. Set to 0 to disable this feature` *(default: 0)* |
| `--chromium-max-concurrency int` | `Maximum number of concurrent conversions. Chromium supports up to 6 (default 6)` |
| `--chromium-max-queue-size int` | `Maximum request queue size for Chromium. Set to 0 to disable this feature` |
| `--chromium-restart-after int` | `Number of conversions after which Chromium will automatically restart. Set to 0 to disable this feature (default 100)` |
| `--libreoffice-auto-start` | `Automatically launch LibreOffice upon initialization if set to true; otherwise, LibreOffice will start at the time of the first conversion` *(default: false)* |
| `--libreoffice-idle-shutdown-timeout duration` | `Shutdown LibreOffice after being idle for the given duration. Set to 0 to disable this feature` |
| `--libreoffice-max-queue-size int` | `Maximum request queue size for LibreOffice. Set to 0 to disable this feature` |
| `--libreoffice-restart-after int` | `Number of conversions after which LibreOffice will automatically restart. Set to 0 to disable this feature (default 10)` |
| `--pdfengines-max-concurrency int` | `Set the maximum number of PDF files a feature processes concurrently, across all requests - bounds how many qpdf, pdfcpu, pdftk and exiftool processes run at once, so raising it trades memory for speed. Does not apply to LibreOffice: scale Gotenberg containers instead (default 1)` |
| `--prometheus-collect-interval duration` | `Set the interval for collecting modules' metrics (default 1s)` |
| `--prometheus-disable-collect` | `Disable the collect of metrics` |
| `--webhook-disable` | `Disable the webhook feature` |
| `--api-disable-download-from` | `Disable the download from feature` |
| `--gotenberg-hide-banner` | `Hide the banner` |
| `--log-level string` | `Set the log level (default "info")` |

**Recommended `docker-compose.yml` `command` for `gotenberg`:**
```yaml
command:
  - gotenberg
  - --libreoffice-idle-shutdown-timeout=60s
  - --chromium-idle-shutdown-timeout=60s
  - --chromium-max-concurrency=2
  - --libreoffice-restart-after=10
  - --chromium-restart-after=50
  - --prometheus-disable-collect
  - --webhook-disable
  - --api-disable-download-from
  - --gotenberg-hide-banner
  - --log-level=warn
```

---

## 3. PostgreSQL Audit, `EXPLAIN ANALYZE` & Recommended Indexes

### Current Settings vs Container Limit (`mem_limit: 1024m`)

| Parameter | Current Value | Issue | Recommended (for 1 GiB container / SSD) |
|---|---|---|---|
| `max_connections` | `100` | Excessive memory reservation for 2 Go services | `40` |
| `shared_buffers` | `128MB` | Slightly conservative | `192MB` |
| `effective_cache_size` | **`4GB`** | **4× container `mem_limit`! Misleads planner.** | `512MB` |
| `work_mem` | `4MB` | OK for 40 conns (`40*4MB = 160MB` worst-case) | `4MB` |
| `maintenance_work_mem` | `64MB` | OK | `64MB` |
| `random_page_cost` | **`4`** | **Spinning HDD default — penalizes index scans** | `1.1` (SSD) |
| `wal_buffers` | `4MB` | Default | `6MB` |
| `synchronous_commit` | `on` | Keep `on` for durability | `on` |

Extensions installed: `plpgsql 1.0`, `pgcrypto 1.3`, **`pg_trgm 1.6`** (already installed!).

### Current Table Row Counts & Existing Indexes

Table counts at baseline: `nodes=22`, `users=6`, `spaces=6`, `user_sessions=9`, `security_audit_logs=51`, `activity_logs=44`, `node_versions=32`, `node_shares=4` (63 total indexes already exist, including `idx_nodes_name_trgm` GIN on `nodes(name gin_trgm_ops)` and `idx_nodes_space_parent_active` on `(space_id, parent_id) WHERE trashed_at IS NULL`).
*(Because tables currently hold only 6–51 rows, Postgres intentionally chooses `Seq Scan` regardless of indexes; findings below reflect structural plan issues that degrade sharply at 10k–100k+ rows.)*

### `EXPLAIN ANALYZE` & Query-Pattern Findings

1. **`SearchNodes` (`backend/internal/handlers/nodes.go:2451–2594`) — HIGH IMPACT**
   - Uses `OR similarity(n.name, $2) > 0.15` — **PostgreSQL `pg_trgm` GIN index accelerates the `%` operator (`n.name % $2`), NOT `similarity(...) > 0.15`!** Forces a full table scan even with `idx_nodes_name_trgm` present.
   - Executes **two correlated `WITH RECURSIVE anc` CTEs per candidate row** (one in `WHERE EXISTS` and one in `SELECT CASE`), plus runs a separate `COUNT(*)` query duplicating the entire scan!
   - *Fix:* Pre-compute accessible spaces + shared subtree roots once in a leading CTE (or use `n.name % $2` / `set_limit(0.15)`), avoid per-row recursive CTEs, and use `COUNT(*) OVER()` or conditional count.

2. **`ListNodes` (`backend/internal/handlers/nodes.go:25–414`) — HIGH IMPACT**
   - Runs **2 separate queries** (`SELECT COUNT(*)` + `SELECT ... LIMIT OFFSET`) on every folder open.
   - `case "files"` filters `(($2::uuid IS NULL AND parent_id IS NULL) OR parent_id = $2::uuid)` and sorts `ORDER BY is_folder DESC, LOWER(name) ASC` — `idx_nodes_space_parent_active` lacks `is_folder, LOWER(name)` (always forces an in-memory Sort on large folders).
   - `case "starred"` has the same **double correlated recursive CTE per row** as `SearchNodes`.
   - *Fix:* Split root vs non-root predicate cleanly (or match partial index), combine count with `COUNT(*) OVER()` (falling back to 0 when offset is past end), and hoist shared roots in `starred`.

3. **`ListAdminAuditLogs` (`backend/internal/handlers/admin_security.go:69–151`) — MEDIUM-HIGH**
   - `EXPLAIN ANALYZE` shows `Hash Left Join` + `Seq Scan on security_audit_logs` evaluating 5 `ILIKE` predicates including `l.metadata_json::text ILIKE '%' || $6 || '%'` (actual `0.88ms` on 51 rows -> O(N) scan at 100k+ logs!).
   - *Fix:* When `$6 = ''`, use a fast path without the `ILIKE` expression; add `pg_trgm` GIN index on `target_resource`, `event_type`, `ip_address` (do not index `metadata_json::text` blindly unless needed).

4. **`GetAdminSecuritySummary` (`backend/internal/handlers/admin_security.go:24–33`) — MEDIUM**
   - `last_active_at + ($1 * INTERVAL '1 second') > NOW()` is **non-sargable** — cannot use an index range scan on `last_active_at`. `EXPLAIN ANALYZE` hit `Bitmap Index Scan` on `idx_user_sessions_active` then discarded rows via filter.
   - *Fix:* Rewrite as `last_active_at > NOW() - ($1 * INTERVAL '1 second')`.

5. **Trash view (`nodes.go:350–388`) — MEDIUM**
   - `EXPLAIN ANALYZE` shows `SubPlan 2 -> Seq Scan on nodes p WHERE trashed_at IS NOT NULL` because `idx_nodes_space_trashed` leads with `space_id`, not `trashed_at`/`id`.

### Recommended Indexes (`000005_phase5_perf_indexes.up.sql`)

```sql
-- Fast default folder listing (root & subfolder) matching ORDER BY is_folder DESC, LOWER(name) ASC
CREATE INDEX IF NOT EXISTS idx_nodes_folder_sort_name
    ON nodes (space_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), is_folder DESC, LOWER(name) ASC)
    WHERE trashed_at IS NULL;

-- Fast folder listing sorted by updated_at DESC
CREATE INDEX IF NOT EXISTS idx_nodes_folder_sort_updated
    ON nodes (space_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), is_folder DESC, updated_at DESC)
    WHERE trashed_at IS NULL;

-- Fast active trash lookup for SubPlan / parent trashed check
CREATE INDEX IF NOT EXISTS idx_nodes_trashed_at_desc
    ON nodes (trashed_at DESC, id)
    WHERE trashed_at IS NOT NULL;

-- Sargable active session counting & expiry sweeps
CREATE INDEX IF NOT EXISTS idx_user_sessions_active_expiry
    ON user_sessions (last_active_at DESC, absolute_expires_at)
    WHERE revoked_at IS NULL;

-- Composite admin audit log filter & search (pg_trgm already installed)
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_sev_type_ts
    ON security_audit_logs (severity, event_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_target_trgm
    ON security_audit_logs USING GIN (target_resource gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_event_trgm
    ON security_audit_logs USING GIN (event_type gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_security_audit_logs_ip_trgm
    ON security_audit_logs USING GIN (ip_address gin_trgm_ops);
```

---

## 4. Ranked Top CPU & RAM Offenders

### A. Idle 24/7 Offenders (Mode OFF)

1. **#1 — `nexdrive-redis-1` (1.56% avg / 6.39% peak CPU, 30.6% of total idle CPU):** Asynq default 1s/5s polling + Redis `5s` healthcheck + API/Worker Redis pings generate **~385 cmds/min (~554k/day)** with `appendonly yes` and redundant default RDB `save` rules.
2. **#2 — `docker-compose.yml` Healthchecks across all 6 containers:** `postgres` & `redis` every **5s**; `backend`, `media-worker`, `gotenberg`, `app-proxy` every **10s** (`sh -c` + `curl`/`wget`/`pg_isready`/`redis-cli | grep`). Causes synchronized CPU spikes up to **12.66%**.
3. **#3 — `nexdrive-gotenberg-1` (0.83% avg / 3.51% peak CPU, 19.76 MiB idle RAM):** Default `--prometheus-collect-interval=1s` wakes up every second 24/7.
4. **#4 — `nexdrive-postgres-1` (0.97% avg / 3.75% peak CPU, 47.27 MiB RAM = 48.7% of stack RAM):** `MinConns=2` hardcoded on both API and Worker (6 idle PG backends), `max_connections=100`, `effective_cache_size=4GB`, `random_page_cost=4`.
5. **#5 — `nexdrive-app-proxy-1` (0.45% avg CPU, 7.89 MiB RAM, 7 PIDs):** `worker_processes auto;` spawns **6 Nginx workers** on a 6-core host for low-concurrency NAS workloads.

### B. Peak Load / Active Usage Offenders

1. **#1 — ONLYOFFICE (`nexdrive-onlyoffice-1`):** **1.13–1.15 GiB RAM** when enabled (**12× the Mode OFF stack**). Keep strictly profile-gated (already done in Phase 4).
2. **#2 — Frontend 4.38 MiB monolithic JS bundle (`1.55 MiB gzip-5`):** Zero `React.lazy` splitting; forces every `/login` load to parse PDF.js, pdf-lib, Fabric.js, 14 CodeMirror pkgs, full highlight.js, and zxcvbn.
3. **#3 — Gotenberg post-conversion RAM leak:** `--libreoffice-idle-shutdown-timeout` and `--chromium-idle-shutdown-timeout` default to `0` (never shut down!). Once a single doc/HTML is converted, hundreds of MiB remain resident forever.
4. **#4 — Unbounded Argon2id (`backend/internal/auth/password.go:16-18`):** `m=65536 (64 MiB), t=3, p=2` with **zero concurrency semaphore**. 10–15 simultaneous logins/bad-password floods = 640–960+ MiB transient spike -> OOM on a 1 GiB container!
5. **#5 — Media Worker thumbnails & external CLIs (`thumbnail.go`, `converter.go`, `security.go`, `pdf_tools.go`):**
   - `thumbnail.go`: `pdftoppm -r 150` renders huge bitmaps for 300px thumbs -> `os.ReadFile` -> Go `image.Decode` -> CPU-heavy `draw.CatmullRom.Scale` -> `png.Encode` -> `cwebp` (double PNG encode/decode!).
   - `security.go` (`RunCommand`) & `converter.go` (`runFFmpegWithProgress`): no `nice`/`ionice` priority lowering (starves API/UI under batch transcodes).
   - `docker/imagemagick-policy.xml`: `memory=512MiB`, `map=1GiB`, `area=256MP`, no `thread` cap.
   - `asynq.go:338`: `1 * time.Second` ticker per running job calling Redis `EXISTS` + **PostgreSQL `SELECT status FROM background_jobs` every second**!
6. **#6 — Frontend `useEventStream.ts` SSE invalidation storm:** Calls `invalidateQueries` on **4 query keys (`nodes`, `spaces`, `search`, `node-versions`)** on every single `node.created`/`node.updated`/`thumbnail.ready` event with zero debouncing (50-file upload = **400+ API refetches**), plus flat 3s reconnect with no exponential backoff.
7. **#7 — SQL query scaling (`SearchNodes`, `starred`, `ListNodes`, `ListAdminAuditLogs`):** Double correlated recursive CTEs per row, `similarity()` bypassing GIN index, separate `COUNT(*)` queries, 5-column `ILIKE` on audit logs.
8. **#8 — Minor code note (`backend/internal/handlers/office.go:426`):** `os.ReadFile(diskPath)` reads custom template file directly without an explicit size limit guard (whereas `office.go:1690` is already safely bounded by `http.MaxBytesReader` at 10 MiB).

---

## 5. Fase 1 Specification & Strict Disjoint File Ownership Matrix

ZERO files overlap between agents. Each agent edits ONLY its owned files and runs its unit tests before handing back.

| Agent | Strictly Owned Files | Exact Fase 1 Deliverables |
|---|---|---|
| **`backend-perf`** | `backend/internal/database/database.go`<br>`backend/internal/database/migrations/000005_phase5_perf_indexes.up.sql` *(new)*<br>`backend/internal/database/migrations/000005_phase5_perf_indexes.down.sql` *(new)*<br>`backend/internal/auth/password.go`<br>`backend/internal/auth/auth_test.go`<br>`backend/internal/config/config.go`<br>`backend/cmd/nexdrive/main.go`<br>`backend/internal/handlers/nodes.go`<br>`backend/internal/handlers/admin_security.go`<br>`backend/internal/handlers/system_auth.go`<br>`backend/internal/handlers/office.go`<br>`backend/internal/handlers/handlers.go`<br>`backend/internal/handlers/perf_test.go` *(new)*<br>`backend/internal/events/events.go`<br>`backend/internal/jobs/asynq.go` | 1. Configurable `pgxpool` sizing (`PG_MAX_CONNS`, `PG_MIN_CONNS`): API default `12/1`, worker default `4/0`, `MaxConnIdleTime=2m`.<br>2. Add `000005_phase5_perf_indexes.{up,down}.sql` with the 8 indexes from §3.<br>3. Add bounded Argon2id concurrency semaphore (`ARGON2_MAX_CONCURRENCY`, default `2`) in `auth/password.go` preserving PHC params `m=65536,t=3,p=2`.<br>4. Tune `asynq.go`: configurable `ASYNQ_POLL_INTERVAL_SECONDS` (default `5s`), `DelayedTaskCheckInterval: 30s`, `HealthCheckInterval: 30s`; replace 1s DB `isCancelled` poll with Redis-first check + DB fallback every 5s.<br>5. Optimize `nodes.go`: `SearchNodes` GIN-compatible `n.name % $2` / `set_limit`, hoist recursive CTEs out of per-row `EXISTS`/`CASE` in `SearchNodes` & `starred`, reduce duplicate `COUNT(*)` round-trips in `ListNodes`.<br>6. Optimize `admin_security.go`: sargable `last_active_at > NOW() - ($1 * INTERVAL '1 second')`, short-circuit empty `q` on audit logs.<br>7. Bound `office.go:426` custom template read with explicit size cap; skip Chi access logging spam for `/api/v1/health`; relax SSE heartbeat interval from `25s` -> `45s`. |
| **`media-perf`** | `backend/internal/jobs/security.go`<br>`backend/internal/jobs/thumbnail.go`<br>`backend/internal/jobs/converter.go`<br>`backend/internal/jobs/pdf_tools.go`<br>`backend/internal/jobs/jobs_test.go`<br>`backend/internal/jobs/phase2_test.go`<br>`docker/imagemagick-policy.xml`<br>`docker/worker.Dockerfile`<br>`docker/worker-entrypoint.sh` | 1. Wrap heavy external commands in `RunCommand` (`security.go`) and `runFFmpegWithProgress` (`converter.go`) with `nice -n 15` (and `ionice -c 2 -n 7` when present) with clean cross-platform fallback for tests.<br>2. Optimize `thumbnail.go`: change `pdftoppm` from `-r 150` to `-r 72 -scale-to 600` (5–6× lower RAM/CPU); switch `draw.CatmullRom` to `draw.BiLinear`; pass direct `cwebp` resize/path where feasible to eliminate redundant PNG re-encoding.<br>3. Tune `converter.go`: honor `FFMPEG_THREADS` + add `-preset veryfast` (configurable) for `libx264` and `-cpu-used 4 -row-mt 1` for `libvpx-vp9`.<br>4. Add safe Ghostscript memory/thread flags (`-dNumRenderingThreads=1`) to `pdf_tools.go` `pdf.compress`.<br>5. Tighten `docker/imagemagick-policy.xml`: `memory=256MiB`, `map=512MiB`, `disk=1GiB`, `area=100MP`, `thread=2`.<br>6. Update `docker/worker.Dockerfile` `HEALTHCHECK` interval to `30s`; export `OMP_THREAD_LIMIT=2` & `MAGICK_THREAD_LIMIT=2` defaults in `worker-entrypoint.sh`. |
| **`frontend-nginx-perf`** | `frontend/vite.config.ts`<br>`frontend/src/App.tsx`<br>`frontend/src/hooks/useEventStream.ts`<br>`frontend/src/components/security/PasswordStrengthMeter.tsx`<br>`frontend/src/components/explorer/FileExplorer.tsx`<br>`frontend/src/plugins/builtins/pdfStudio.tsx`<br>`frontend/src/plugins/builtins/imageStudio.tsx`<br>`frontend/src/plugins/builtins/officeStudio.tsx`<br>`frontend/src/plugins/builtins/nativeTextEditor.tsx`<br>`frontend/src/plugins/builtins/codeTextViewer.tsx`<br>`frontend/src/plugins/builtins/pdfViewer.tsx`<br>`docker/frontend.Dockerfile`<br>`docker/nginx.conf` | 1. Add Vite `manualChunks` splitting (`react-vendor`, `tanstack`, `pdf`, `fabric`, `codemirror`, `hljs`, `zxcvbn`, `radix`, `markdown`).<br>2. Convert pages & heavy studio/viewer plugins to `React.lazy` + `Suspense`; lazy-import `zxcvbn` in `PasswordStrengthMeter.tsx`. Target initial entry chunk **< 400 KiB raw (< 130 KiB gzip)**.<br>3. Tune TanStack Query in `App.tsx`: `staleTime: 30_000`, `gcTime: 5 * 60_000`.<br>4. Fix `useEventStream.ts`: coalesce/debounce `invalidateDrive` by `300ms`; add exponential backoff with jitter (2s -> 30s) on `onerror`; pause/reconnect cleanly on `visibilitychange`.<br>5. Add `Load more` pagination support in `FileExplorer.tsx` when `total > items.length` (currently silently truncated at 200) and lazy-load heavy modals.<br>6. Optimize `docker/frontend.Dockerfile` + `docker/nginx.conf`: pre-compress static assets (`gzip -9 -k`) + enable `gzip_static on;`, cap `worker_processes 1;` (or `2`), add `open_file_cache`, disable `access_log` for `/assets/` and `/healthz`, relax `HEALTHCHECK` to `30s`. **MUST preserve dynamic Docker DNS (`resolver 127.0.0.11 valid=10s`) and `/office/` `SAMEORIGIN` headers!** |
| **`infra-bench-qa`** | `docker-compose.yml`<br>`docker/backend.Dockerfile`<br>`tests/bench-phase5.mjs` *(new)*<br>`docs/phase5-verification-report.md` *(new)* | 1. Apply verified Gotenberg 8 flags from §2 to `docker-compose.yml`.<br>2. Apply PostgreSQL tuning flags from §3 (`max_connections=40`, `shared_buffers=192MB`, `effective_cache_size=512MB`, `random_page_cost=1.1`, `wal_buffers=6MB`, `effective_io_concurrency=200`, `log_min_duration_statement=500`).<br>3. Tune Redis command: `--appendonly yes --appendfsync everysec --save "" --maxmemory ${REDIS_MAXMEMORY:-256mb} --maxmemory-policy noeviction` (eliminates RDB fork spikes while preserving Asynq durability).<br>4. Relax all 6 core healthcheck intervals from `5s`/`10s` to `30s` (also in `docker/backend.Dockerfile`).<br>5. Add `GOMEMLIMIT` (`backend: 512MiB`, `media-worker: 1024MiB`), `PG_MAX_CONNS`/`PG_MIN_CONNS`, `ASYNQ_POLL_INTERVAL_SECONDS=5`, `ARGON2_MAX_CONCURRENCY=2` env defaults in `docker-compose.yml`.<br>6. After Fase 1 merges, rebuild stack once, run `tests/bench-phase5.mjs` + Scenario A re-measurement + full regression suite (`e2e-api.mjs`, `e2e-phase2.mjs`, `e2e-security.mjs`), and write `docs/phase5-verification-report.md` with exact Before vs After delta tables. Leave stack in clean Mode OFF (`proxmox-monitor` untouched). |
