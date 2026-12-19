# Phase 4 Verification Report — Modular & Toggleable Office Suite

- **Date:** 2026-12-19
- **Workspace:** `c:\Users\carda\Desktop\NexDrive`
- **Target URL:** `http://localhost:8090` (`APP_PORT=8090`, `PUBLIC_URL=http://localhost:8090`, `BASE_URL=http://localhost:8090`)
- **Host Isolation:** Unrelated `proxmox-monitor` on `127.0.0.1:8080->8080/tcp` remained untouched (`Up 11 minutes (healthy)`).
- **Docker Compose Version:** `v5.1.4` (Windows PowerShell 5.1)
- **Deliverables:**
  - `tests/e2e-office.mjs` (11/11 passing)
  - `docs/phase4-verification-report.md` (this report)

---

## Executive Summary

| Phase / Suite | Result | Notes |
| --- | --- | --- |
| Part 1 — Mode OFF Clean Build & Boot | **PASS** | 6 core containers `healthy`, `onlyoffice` absent, 0 DNS/JWT errors at boot |
| Part 1 — `tests/e2e-api.mjs` (Mode OFF) | **14/14 PASS** | Full Phase 1 regression |
| Part 1 — `tests/e2e-phase2.mjs` (Mode OFF) | **9/9 PASS** | Full Phase 2 regression |
| Part 1 — `tests/e2e-security.mjs` (Mode OFF) | **9/9 PASS** | Full Phase 3 red-team regression |
| Part 1 — Mode OFF `.md` Fast Save (`PUT /nodes/{id}/content`) | **PASS** | Version 1→2, SHA-256 & quota delta exact match (`+293` bytes) |
| Part 2 — Hot-Toggle `OFF -> ON` (Initial, pre-fix) | **BUG FOUND** | `app-proxy` cached dead `backend` IP (`502 Bad Gateway`); fixed in `docker/nginx.conf` |
| Part 2 — `tests/e2e-office.mjs` (Mode ON, pre- & post-fix) | **11/11 PASS** | Docs, templates, OOXML ZIP on disk, JWT, internal fetch, co-editing, Redis presence, ForceSave v2, Anti-SSRF, public share, Markdown >10 MiB |
| Part 3 — Hot-Toggle `ON -> OFF` (`--remove-orphans`) | **BUG FOUND** | `docker compose up -d --remove-orphans` left profiled `onlyoffice` running; fixed docs + added `make down-office` |
| Re-verify — True Zero-Restart `OFF -> ON -> OFF` (post-fix) | **PASS** | `app-proxy` kept same container ID & `StartedAt` across all transitions with no `502`s |

---

## Findings Caught & Resolved During QA

### 1. [HIGH] Static `backend` upstream DNS in `docker/nginx.conf` caused persistent `502` on hot-toggle
- **Reproduction:**
  1. Start Mode OFF stack (`nexdrive-backend-1` at `172.20.0.6`).
  2. Run `ENABLE_OFFICE_SUITE="true"; OFFICE_JWT_SECRET="..."; COMPOSE_PROFILES="office"; docker compose up -d` (no `--build`).
  3. `backend` was recreated at `172.20.0.8`; `onlyoffice` became `healthy`; direct `backend` returned `{"office_enabled":true,"office_ready":true,...}`.
  4. `app-proxy` remained running without restart and returned `502 Bad Gateway` on every `/api/` request:
     ```
     connect() failed (111: Connection refused) while connecting to upstream,
     request: "GET /api/v1/capabilities HTTP/1.1",
     upstream: "http://172.20.0.6:8080/api/v1/capabilities"
     ```
- **Root Cause:** `location ^~ /api/` (line 68) and `location ^~ /tus/` (line 100) used static `proxy_pass http://backend:8080;`.
- **Fix (applied by `office-devops`, board #59):**
  - Switched both `/api/` and `/tus/` to dynamic Docker DNS with no URI suffix (preserving full `$request_uri` path and query string):
    ```nginx
    resolver 127.0.0.11 valid=10s ipv6=off;
    set $backend_upstream http://backend:8080;
    proxy_pass $backend_upstream;
    ```
  - Lowered `resolver 127.0.0.11` TTL inside `location ^~ /office/` from `30s` to `10s`.
- **Re-verification:** Rebuilt only `app-proxy` once, then ran full `ON -> OFF -> ON -> OFF` transitions with zero rebuilds and zero `app-proxy` restarts. Container ID `b7b7681b2c66670ee3358da34c8b0fceedf4c1d50dc7b501170fac8119921c1b` and `StartedAt=2026-12-19T10:45:09.764885443Z` remained identical throughout.

### 2. [MEDIUM] `docker compose up -d --remove-orphans` does not stop profiled `onlyoffice` on `ON -> OFF`
- **Reproduction (Docker Compose v5.1.4):**
  1. Stack running in Mode ON with `nexdrive-onlyoffice-1` healthy.
  2. Set `ENABLE_OFFICE_SUITE="false"; COMPOSE_PROFILES=""` and ran `docker compose up -d --remove-orphans`.
  3. `backend` switched to Mode OFF (`office_enabled: false`), **but `nexdrive-onlyoffice-1` remained `Up (healthy)`** and `GET /office/healthcheck` still returned `200 true`.
- **Root Cause:** Docker Compose v5 does not treat a service still defined in `docker-compose.yml` under an inactive `profiles: ["office"]` as an orphan.
- **Fix (applied by `office-devops`, board #63):**
  - Updated `docker-compose.yml` comments and `README.md` deactivation docs to run `docker compose up -d` followed by `docker compose --profile office rm -sf onlyoffice` (or `make down-office`).
  - Added `down-office` target to `Makefile`.
- **Re-verification:** Running `docker compose --profile office rm -sf onlyoffice` stopped and removed `nexdrive-onlyoffice-1`, and `GET /office/healthcheck` converged automatically to `503 OFFICE_UNAVAILABLE` within ~12s without restarting `app-proxy`.

### 3. [LOW / Informational] Duplicate security headers on `/api/` responses
- On `GET /api/v1/capabilities`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Permissions-Policy` are emitted twice (once by backend Chi middleware, once by Nginx `add_header`) because Nginx only hides `X-Powered-By` and `X-Content-Type-Options`. Harmless functionally (identical values), noted as a minor polish item.

---

## Part 1 — Mode OFF Clean Build & Baseline Verification

### Command
```powershell
$env:APP_PORT="8090"; $env:PUBLIC_URL="http://localhost:8090"; $env:ENABLE_OFFICE_SUITE="false"; $env:COMPOSE_PROFILES=""
docker compose --profile office down --remove-orphans
foreach ($d in @("postgres","storage","thumbnails","uploads","onlyoffice")) {
  $p = Join-Path "data" $d
  if (Test-Path $p) { Remove-Item -Recurse -Force $p }
  New-Item -ItemType Directory -Force -Path $p | Out-Null
}
docker compose build
docker compose up -d
```

### Containers & Logs
All 6 core services booted `Up (healthy)` and zero `onlyoffice` containers existed:
- `nexdrive-app-proxy-1`: `Up (healthy)` (`0.0.0.0:8090->8080/tcp`)
- `nexdrive-backend-1`: `Up (healthy)` (`8080/tcp`)
- `nexdrive-gotenberg-1`: `Up (healthy)` (`3000/tcp`)
- `nexdrive-media-worker-1`: `Up (healthy)` (`8081/tcp`)
- `nexdrive-postgres-1`: `Up (healthy)` (`5432/tcp`)
- `nexdrive-redis-1`: `Up (healthy)` (`6379/tcp`)
- `backend` error/warn log filter (`OFFICE_JWT|onlyoffice|ERROR|WARN|panic`): **0 matches**
- `app-proxy` boot logs: clean Nginx startup, 0 upstream/DNS errors before intentionally probing `/office/healthcheck`.

### Mode OFF Endpoint Checks
```text
GET /api/v1/capabilities: 200
{"office_enabled":false,"office_ready":false,"office_starting":false,"markdown_editor_enabled":true,"pdf_studio_enabled":true,"image_studio_enabled":true,"converter_enabled":true,"antivirus_enabled":false,"office_extensions":[]}

GET /api/v1/office/status: 200
{"enabled":false,"ready":false,"starting":false,"status":"disabled","message":"Office suite is disabled (ENABLE_OFFICE_SUITE=false)","checked_at":null,"supported_extensions":[]}

GET /api/v1/office/templates: 503
{"error":{"code":"OFFICE_SUITE_DISABLED","message":"Office suite is disabled"}}

GET /office/healthcheck: 503
{"error":{"code":"OFFICE_UNAVAILABLE","message":"Office suite is disabled or starting"}}
```

### Mode OFF Regression Suites
- `node tests/e2e-api.mjs` → **14 passed, 0 failed** (EXIT 0)
- `node tests/e2e-phase2.mjs` → **9 passed, 0 failed** (EXIT 0)
- `node tests/e2e-security.mjs` → **9 passed, 0 failed** (EXIT 0)

### Mode OFF Markdown Fast Save (`PUT /api/v1/nodes/{id}/content`)
```text
MODE_OFF_MD_PUT: OK (node=0dd51f36-2e6e-4e6f-a0af-db4e0ca8b623, versions=2, size=25->318, sha256=2752cc0fce915ad0507835875076164f802c953485770f2d0d5c1ec6042335b0, quotaDelta=293)
```

---

## Part 2 — Hot-Toggle `OFF -> ON` & Mode ON Verification

### Image ID Proof (No Rebuild on Initial Toggle)
```text
BEFORE:
  nexdrive-media-worker:latest a631a8561028
  nexdrive-app-proxy:latest    5076111e5a90
  nexdrive-backend:latest      95d276e782fb
AFTER (`docker compose up -d`, NO `--build`):
  nexdrive-media-worker:latest a631a8561028
  nexdrive-app-proxy:latest    5076111e5a90
  nexdrive-backend:latest      95d276e782fb
```
Only `backend` was recreated (env change) and `onlyoffice/documentserver:latest` was pulled and started. `postgres`, `redis`, `gotenberg`, `media-worker`, and `app-proxy` remained running.

### Isolated HTTP Security Headers (Mode ON)

**`GET /` (SPA stays under strict CSP & `X-Frame-Options: DENY`):**
```http
HTTP/1.1 200 OK
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'
```

**`GET /office/web-apps/apps/api/documents/api.js` (`SAMEORIGIN` isolated to `/office/`):**
```http
HTTP/1.1 200 OK
Content-Type: application/javascript
Content-Length: 67458
X-Frame-Options: SAMEORIGIN
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```
*(No SPA strict `Content-Security-Policy` header emitted under `/office/`.)*

**`GET /api/v1/capabilities`:**
```http
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()

{"office_enabled":true,"office_ready":true,"office_starting":false,"markdown_editor_enabled":true,"pdf_studio_enabled":true,"image_studio_enabled":true,"converter_enabled":true,"antivirus_enabled":false,"office_extensions":["docx","xlsx","pptx","odt","ods","odp","rtf","doc","xls","ppt","csv"]}
```

### `tests/e2e-office.mjs` Results (Final Run Through Patched `app-proxy`)
```text
Running NexDrive Phase 4 Office E2E Suite against http://localhost:8090

  PASS  0. Bootstrap admin, editor, viewer accounts & Office folder (1333ms)
  PASS  1. Capabilities & Office Status report Mode ON and ready (31ms)
  PASS  2. Create blank docx/xlsx/pptx, factura-presupuesto.xlsx & custom template (valid ZIPs + quota) (351ms)
  PASS  3. Editor config has 40-hex key, internal backend URL, es lang, valid JWT & ONLYOFFICE can fetch content (365ms)
  PASS  4. /office/ serves api.js (200, XFO SAMEORIGIN) while / keeps XFO DENY and strict CSP (24ms)
  PASS  5. Co-editing: owner & editor share identical document.key; viewer gets mode=view (65ms)
  PASS  6. Callback status 1 (Redis presence) & status 4 (no extra version) (613ms)
  PASS  7. Callback status 6 (ForceSave) with ONLYOFFICE-converted OOXML URL creates new version & audit log (1439ms)
  PASS  8. Callback rejects invalid JWT, Anti-SSRF URLs & viewer write attempts with OFFICE_CALLBACK_REJECTED (152ms)
  PASS  9. Public share Office preview returns read-only signed config & blocks writes (416ms)
  PASS  10. Markdown fast save updates version, SHA-256, quota & rejects >10 MiB payload (444ms)

Office E2E Summary: 11/11 passed, 0 failed.
```

### Security Coverage Verified in Mode ON
- **Internal download isolation:** `onlyoffice` container successfully fetched `http://backend:8080/api/v1/office/files/{id}/content?token=...` over `nexdrive_net` with matching SHA-256 and valid OOXML ZIP signature (`PK\x03\x04` + `[Content_Types].xml`).
- **HS256 JWT enforcement:**
  - Config token verified with `OFFICE_JWT_SECRET`.
  - Invalid `Authorization: Bearer` JWT → `403` + `OFFICE_CALLBACK_REJECTED` (`invalid_bearer_jwt`).
  - Invalid body `token` JWT → `403` + `OFFICE_CALLBACK_REJECTED` (`invalid_body_jwt`).
  - Wrong-action query token → `401` + `OFFICE_CALLBACK_REJECTED` (`invalid_scoped_token`).
- **Anti-SSRF enforcement on callback:**
  - `http://169.254.169.254/latest/meta-data` → `403` + `OFFICE_CALLBACK_REJECTED` (`ssrf_blocked`).
  - `http://evil.example/evil.docx` → `403` + `OFFICE_CALLBACK_REJECTED` (`ssrf_blocked`).
  - `http://127.0.0.1:8080/api/v1/health` → `403` + `OFFICE_CALLBACK_REJECTED` (`ssrf_blocked`).
  - `file:///etc/passwd` → `403` + `OFFICE_CALLBACK_REJECTED` (`ssrf_blocked`).
  - Non-existent URL on allowed host `http://onlyoffice:80/cache/files/does-not-exist-qa.docx` → `502` (passed SSRF allowlist, failed cleanly on upstream download).
- **Read-only write blocking:**
  - Viewer callback (`can_edit: false`) with status `2` and `6` → `403` + `OFFICE_CALLBACK_REJECTED` (`readonly_token_write_attempt`).
  - Public preview returns `mode: "view"`, `can_edit: false`, no `callbackUrl`, and its `content` token is rejected on `/office/callback`.
- **Real ForceSave round-trip:** ONLYOFFICE `ConvertService.ashx` generated a genuine internal OOXML URL; `POST /api/v1/office/callback` with `status: 6` saved version 2, passed ZIP validation, and emitted `OFFICE_DOC_SAVED` in `security_audit_logs`.
- **Markdown body limit:** `PUT /api/v1/nodes/{id}/content` rejected `10 MiB + 1024 B` cleanly with `413` (`CONTENT_TOO_LARGE`) and rejected stale `expected_version_id` with `409` (`VERSION_CONFLICT`).

---

## Part 3 — True Zero-Restart `OFF -> ON -> OFF` Proof (Post-Fix)

After rebuilding only `app-proxy` with `office-devops`'s dynamic DNS patch (`valid=10s`), `app-proxy` stayed running with **zero restarts and zero rebuilds** across the entire cycle:

| Transition | `app-proxy` Container ID | `StartedAt` | Observed Status |
| --- | --- | --- | --- |
| Baseline (Mode ON, after single `app-proxy` rebuild) | `b7b7681b2c66...1c1b` | `2026-12-19T10:45:09.764885443Z` | `capabilities` `200` (`office_enabled: true, office_ready: true`) |
| `ON -> OFF` (`docker compose up -d` + `rm -sf onlyoffice`) | `b7b7681b2c66...1c1b` | `2026-12-19T10:45:09.764885443Z` | `capabilities` `200` (`false/false`), `templates` `503 OFFICE_SUITE_DISABLED`, `/office/healthcheck` `503 OFFICE_UNAVAILABLE` |
| `OFF -> ON` (`docker compose up -d`, NO `--build`) | `b7b7681b2c66...1c1b` | `2026-12-19T10:45:09.764885443Z` | Immediately `200` (`office_starting: true`, no `502`!), then `200` (`office_ready: true`) & `/office/healthcheck` `200 true` (~10s) |
| Final `ON -> OFF` (`docker compose up -d` + `--profile office rm -sf onlyoffice`) | `b7b7681b2c66...1c1b` | `2026-12-19T10:45:09.764885443Z` | `onlyoffice` removed, 6 core containers `healthy`, `capabilities` `200` (`false/false`), `templates` `503`, `/office/healthcheck` `503` |

### Final Stack State (Clean Default Mode OFF)
```text
NAME                      SERVICE        STATUS                        PORTS
nexdrive-app-proxy-1      app-proxy      Up About a minute (healthy)   0.0.0.0:8090->8080/tcp, [::]:8090->8080/tcp
nexdrive-backend-1        backend        Up 19 seconds (healthy)       8080/tcp
nexdrive-gotenberg-1      gotenberg      Up 7 minutes (healthy)        3000/tcp
nexdrive-media-worker-1   media-worker   Up 6 minutes (healthy)        8081/tcp
nexdrive-postgres-1       postgres       Up 7 minutes (healthy)        5432/tcp
nexdrive-redis-1          redis          Up 7 minutes (healthy)        6379/tcp
```
`onlyoffice` containers present: **none**.
`proxmox-monitor` (`127.0.0.1:8080->8080/tcp`): **untouched, `Up (healthy)`**.
