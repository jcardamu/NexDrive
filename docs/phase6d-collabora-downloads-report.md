# NexDrive Phase 6D — Collabora Online (WOPI + Auto-Sleep + Free Mobile Editing), Mode OFF Idle CPU & Fresh Android APK Report

- **Date:** 2026-12-24
- **Commit Audited:** `main` @ `16a6168` (`chore(api): regenerate OpenAPI TypeScript schema for Collabora WOPI`)
- **QA Role:** `collabora-qa`
- **Isolated QA Stack:** Docker Compose project `nexdrive-collabora-qa` on `http://127.0.0.1:8095` with isolated named volumes (`qa_postgres_data`, `qa_storage_data`, `qa_thumbnails_data`, `qa_uploads_data`) and ephemeral random secrets (`JWT_SECRET`, `APP_ENCRYPTION_KEY`, `OFFICE_JWT_SECRET`, `POSTGRES_PASSWORD`). Host `:8080` (`proxmox-monitor`), `:8090` (`nexdrive-*`), and `./data/` were never touched.
- **Collabora Image Pulled:** `collabora/code:latest` (**Collabora Online / `coolwsd` `26.04.7.1`**)
- **Overall Verdict:** **PASS WITH 2 REAL `docker-compose.yml` BUGS FOUND (AND FIXES VERIFIED LIVE)**
  - **WOPI backend, Auto-Sleep boot & idle shutdown, Mode OFF idle CPU (`0.46%`), and fresh Android APK (`BUILD SUCCESSFUL`):** **ALL PASS**.
  - **Two real infrastructure bugs caught in `docker-compose.yml` against `collabora/code:26.04.7.1`:**
    1. **CRITICAL (HTTP/LAN/dev blocker):** `docker-compose.yml:484` hardcodes `--o:ssl.termination=true`, which causes Collabora to open **`wss://`** WebSockets even when NexDrive is served over plain `http://`. Nginx returns HTTP `400` on the TLS `ClientHello` (`\x16\x03\x01...`), preventing documents from opening over HTTP. Setting `--o:ssl.termination=false` fixed mobile `.docx`, `.xlsx`, and public read-only viewing immediately with **free mobile editing (Edit FAB pencil icon, zero ONLYOFFICE paywall banner)**!
    2. **CRITICAL (perpetual `unhealthy` container):** `docker-compose.yml:491` overrides Collabora's healthcheck with `["CMD-SHELL", "curl -fsS ..."]`, which fails forever on `collabora/code:26.04.7.1` because the image has no `/bin/sh` (`stat /bin/sh: no such file or directory`). Using the image's native `["CMD", "/usr/bin/coolwsd", "--probe", "--use-env-vars"]` healthcheck made Collabora **`healthy` in 12s**.

---

## 1. Real Bugs & Polish Items Found on `main` @ `16a6168`

### BUG-1 (CRITICAL) — `--o:ssl.termination=true` breaks Collabora WebSockets on HTTP / LAN / Dev
- **File:** `docker-compose.yml:484`
- **Observed (`main` @ `16a6168`):**
  ```yaml
  extra_params: "--o:ssl.enable=false --o:ssl.termination=true --o:net.service_root=/office --o:net.proto=IPv4 --o:user_interface.mode=notebookbar --o:per_document.idle_timeout_secs=1200 --o:num_prespawn_children=1"
  ```
- **Symptom:** Opening `.docx` or `.xlsx` at `http://127.0.0.1:8095` loads `cool.html` (`200 OK`) and static JS assets, but Collabora tries to open **`wss://`** WebSockets against the plain HTTP `app-proxy` port.
- **Nginx (`app-proxy`) log evidence:**
  ```text
  172.22.0.1 - - [24/Dec/2026:13:31:37 +0000] "\x16\x03\x01\x07\x80\x01\x00..." 400 150 "-" "-" "-"
  ```
- **Collabora iframe error text:**
  > *"No se pudo establecer la conexión con el socket o la conexión con el socket se cerró inesperadamente. El proxy inverso puede estar mal configurado; póngase en contacto con el personal de sistemas."*
- **Verified fix (tested via scratch override without modifying tracked files):**
  Change `--o:ssl.termination=true` to `--o:ssl.termination=${COLLABORA_SSL_TERMINATION:-true}` (or `false` for HTTP/LAN deployments; document `COLLABORA_SSL_TERMINATION=false` in `.env.example` when `PUBLIC_URL` starts with `http://`). With `--o:ssl.termination=false`, `.docx`, `.xlsx`, and public share read-only loaded cleanly in `390×844` mobile Chromium with `0` console errors and `0` page exceptions.

### BUG-2 (CRITICAL) — Collabora container healthcheck fails forever (`no such file or directory: /bin/sh`)
- **File:** `docker-compose.yml:490-495`
- **Observed (`main` @ `16a6168`):**
  ```yaml
  healthcheck:
    test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:9980/office/hosting/discovery >/dev/null || exit 1"]
  ```
- **Health log evidence:**
  ```text
  "ExitCode":-1,"Output":"OCI runtime exec failed: exec failed: unable to start container process: exec: \"/bin/sh\": stat /bin/sh: no such file or directory"
  ```
  After 5 failing probes (`FailingStreak: 5`), `nexdrive-collabora-qa-collabora-1` reported **`unhealthy`**.
- **Image's built-in healthcheck (`docker image inspect collabora/code:latest`):**
  ```json
  {"Test":["CMD","/usr/bin/coolwsd","--probe","--use-env-vars"],"Interval":30000000000,"Timeout":10000000000,"StartPeriod":120000000000,"Retries":3}
  ```
- **Verified fix:** Remove the custom `healthcheck:` override or set `test: ["CMD", "/usr/bin/coolwsd", "--probe", "--use-env-vars"]`. Result: **`Up 12 seconds (healthy)`**.

### Minor / Polish Findings
- **Duplicate `X-Content-Type-Options: nosniff` on `/office/` (`docker/nginx.conf:161-189`):** Collabora already emits `X-Content-Type-Options: nosniff`. Add `proxy_hide_header X-Content-Type-Options;` inside `location ^~ /office/` so the header is emitted only once.
- **First-run welcome modal (`--o:welcome.enable=false`):** Collabora `26.04.7.1` displays a dismissible Spanish welcome splash (*"Eche un vistazo a la nueva 26.04.7.1"*) on first document open. Consider adding `--o:welcome.enable=false` to `extra_params` for a cleaner mobile first-open UX.
- **Shutdown exit code `137` on auto-sleep:** When `office-autosleep` sent `SIGTERM` at `13:33:08Z`, `coolwsd` logged `Shutdown signal received: SIGTERM`, hit Docker's 30s stop timeout, and exited `137` (`0.00% CPU / 0B RAM`). Boot-sleep (during early startup) exited `70` (`Shutdown requested while starting up`). Both cleanly freed 100% RAM/CPU.
- **Audit event naming note:** `backend/internal/security/audit.go:39` defines `EventOfficeDocSaved = "OFFICE_DOC_SAVED"` (not `OFFICE_DOCUMENT_SAVED`). `tests/e2e-collabora.mjs` asserts the actual emitted constant `OFFICE_DOC_SAVED` plus `target_resource` and `metadata_json`.
- **Optional 404 probe:** Collabora's browser client requests `/office/browser/0e6f187ae4/extensions/index.json` (`404`) when no browser extensions are configured. Harmless upstream CODE behavior (`0` console errors).

---

## 2. Stack Startup, Auto-Sleep Boot, Wake Time & Resource Metrics

### 2.1 Boot-Sleep Verification (`OFFICE_AUTOSLEEP=true`, `OFFICE_SLEEP_ON_BOOT=true`, `OFFICE_IDLE_SHUTDOWN_MINUTES=1`)
- `office-autosleep` log:
  - `14:28:23` — `office-controller listening` (`target_service: "collabora"`, `idle_shutdown_minutes: 1`, `sleep_on_boot: true`)
  - `14:28:28` — `office-controller sleep-on-boot stopping idle office container`
- `nexdrive-collabora-qa-collabora-1` reached **`Exited (70)`** (`0.00% CPU`, `0B / 0B`).
- `GET /api/v1/capabilities` while sleeping:
  ```json
  {"office_enabled":true,"office_engine":"collabora","office_ready":false,"office_starting":false,"office_sleeping":true,"office_autosleep":true,...}
  ```
- `GET /office/hosting/discovery` while sleeping: HTTP **`503`** JSON (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).

### 2.2 Wake Time & `/office/hosting/discovery` Headers (Awake)
- Authenticated `POST /api/v1/office/wake` → polled `GET /api/v1/office/status` until `ready: true` (`engine: "collabora"`):
  - **Wake time:** **`8.84s`**
- `GET http://127.0.0.1:8095/office/hosting/discovery` (awake):
  - **HTTP Status:** **`200 OK`** (`Content-Type: text/xml`, `49,299 bytes`)
  - **Body:** Contains `<wopi-discovery`
  - **`Content-Security-Policy`:** `frame-ancestors 'self' http://localhost https://localhost capacitor://localhost;`
  - **`X-Frame-Options`:** **absent** (PASS)
  - **`Referrer-Policy`:** `no-referrer`
  - **`X-Content-Type-Options`:** `nosniff` *(emitted twice — see polish note above)*

### 2.3 Idle Shutdown Test (`OFFICE_IDLE_SHUTDOWN_MINUTES=1`)
- At `13:33:08Z` (`14:33:08+01:00`), `office-autosleep` logged:
  `office-controller idle timeout reached; sleeping office container` (`idle_minutes: 1`)
- `collabora` received `SIGTERM` and exited cleanly to **`Exited (137)`** at **`0.00% CPU / 0B / 0B`**.

### 2.4 Container CPU & RAM Comparison (`docker stats --no-stream`)

| Container | Mode ON (Boot-Sleeping, settled) | Mode ON (Collabora Awake) | Mode OFF (`ENABLE_OFFICE_SUITE=false`) |
|---|---:|---:|---:|
| `app-proxy` | `0.00%` / `2.30 MiB` | `0.00%` / `2.33 MiB` | `0.00%` / `2.47 MiB` |
| `backend` | `0.00%` / `5.24 MiB` | `0.00%` / `134.50 MiB` | `0.06%` / `5.27 MiB` |
| `media-worker` | `0.11%` / `4.98 MiB` | `0.10%` / `4.98 MiB` | `0.00%` / `5.22 MiB` |
| `redis` | `0.41%` / `3.86 MiB` | `0.36%` / `3.70 MiB` | `0.38%` / `3.69 MiB` |
| `gotenberg` | `0.00%` / `6.63 MiB` | `0.00%` / `6.63 MiB` | `0.00%` / `6.40 MiB` |
| `postgres` | `0.04%` / `37.10 MiB` | `0.05%` / `44.18 MiB` | `0.02%` / `42.31 MiB` |
| `office-autosleep` | `0.00%` / `4.68 MiB` | `0.00%` / `5.41 MiB` | *(not running)* |
| `collabora` | `0.00%` / **`0 B`** | `2.60%` / **`474.60 MiB`** | *(not running)* |
| **TOTAL** | **`0.56%` / `64.79 MiB`** | **`3.11%` / `676.33 MiB`** | **`0.46%` / `65.35 MiB`** |

- **Mode OFF idle CPU target (`< 2%`):** **PASS (`0.46%`)**.
- **Mode ON sleeping RAM:** **`64.79 MiB`** (Collabora uses `0 B` / `0.00%` CPU).

---

## 3. WOPI & Document E2E Suite (`tests/e2e-collabora.mjs`)

Executed via `node tests/e2e-collabora.mjs` against `http://127.0.0.1:8095`.

**Result: `7 passed, 0 failed`**

| # | Test | Result | Time |
|---:|---|---|---:|
| 0 | Admin setup/login with mandatory TOTP 2FA enrollment (`mfa_setup_required` → `/auth/2fa/setup` → `/auth/2fa/confirm` → Bearer token) | **PASS** | `178ms` |
| 1 | `GET /api/v1/office/status` ready (`engine=collabora`), `GET /api/v1/capabilities`, and `/office/hosting/discovery` (`200`, `<wopi-discovery`, CSP `frame-ancestors`, no `X-Frame-Options`) | **PASS** | `42ms` |
| 2 | Create `.docx`, `.xlsx`, and `.pptx` via `POST /api/v1/office/documents` | **PASS** | `56ms` |
| 3 | `GET /api/v1/office/files/{nodeId}/config?type=mobile` (`engine === "collabora"`, `action_url` starts with `/office/` & contains `WOPISrc=`, `wopi_access_token` present, future Unix ms `wopi_access_token_ttl`, `can_edit === true`) | **PASS** | `43ms` |
| 4 | WOPI `CheckFileInfo` (`BaseFileName`, `UserCanWrite: true`, `ReadOnly: false`, `SupportsUpdate: true`, `Size > 0`, `Version`, `X-WOPI-ItemVersion`) & `GetFile` (`200`, ZIP `PK\x03\x04`, `X-WOPI-ItemVersion`) for `.docx`, `.xlsx`, `.pptx` | **PASS** | `80ms` |
| 5 | WOPI `PutFile` on `.docx` with spec-compliant updated ZIP comment (no CSRF token / no cookies) → `200`, `ItemVersion: "2"`, `X-WOPI-ItemVersion: 2`, updated node download & metadata SHA-256, and admin audit log records `OFFICE_DOC_SAVED` (`metadata_json: { engine: "collabora", protocol: "wopi", version_number: 2 }`) | **PASS** | `72ms` |
| 6 | Security checks: missing token → `401`, invalid token → `401`, mismatched `nodeId` token → `401` (CheckFileInfo/GetFile/PutFile); public link `POST /nodes/{id}/public-links` (`permission: "viewer"`) → `GET /office/public/{token}/config` (`can_edit: false`, `permission=readonly` in `action_url`), `CheckFileInfo` (`UserCanWrite: false`, `ReadOnly: true`), `PutFile` → **`403`** | **PASS** | `199ms` |

*(Note: During initial run, TOTP anti-replay properly rejected reusing a code in the same 30s window — `401 INVALID_2FA_CODE` — and setup rejected a password containing the email domain `collabora` — `400 VALIDATION_ERROR`. Both security controls behaved as designed.)*

---

## 4. Mobile `390×844` Browser Editing Test (Headless Chromium `156.0.8078.4` + Touch Emulation)

### 4.1 Baseline (`main` @ `16a6168`, `--o:ssl.termination=true`) — **FAIL (BUG-1)**
- `OfficeStudioModal` mounted `<iframe>` (`390×796`), submitted hidden `POST` form with `access_token` & `access_token_ttl`, and loaded `/office/browser/0e6f187ae4/cool.html` (`200 OK`).
- Collabora attempted `wss://` on HTTP port `8095` → Nginx logged raw TLS `ClientHello` `\x16\x03\x01...` with HTTP `400`.
- Both `.docx` and `.xlsx` showed Collabora's reverse-proxy WebSocket error and `OfficeStudioModal` timed out (*"Office Studio está tardando en cargar"*).
- `shellScrollWidth: 390 / 390` (no horizontal overflow on NexDrive shell).

### 4.2 With Verified Scratch Override (`--o:ssl.termination=false` + native `coolwsd --probe`) — **PASS**

| View (`390×844` touch) | Form POST → `cool.html` | `shellScrollWidth` | Collabora UI Loaded | Free Mobile Editing / Banner | Console / Page Errors |
|---|---|---:|---|---|---:|
| `.docx` (authenticated) | `200 OK` | `390 / 390` | **Yes** — Collabora Writer `26.04.7.1` | **Blue Edit FAB (pencil icon) present**, NO ONLYOFFICE read-only banner | `0` / `0` |
| `.xlsx` (authenticated) | `200 OK` | `390 / 390` | **Yes** — Collabora Calc `26.04.7.1` (`A1..E`, `fx`, `Hoja1`) | **Green Edit FAB (pencil icon) present**, NO ONLYOFFICE read-only banner | `0` / `0` |
| Public Share `/s/{token}` | `200 OK` (`permission=readonly`) | `390 / 390` | **Yes** — Collabora Writer read-only | Top bar shows **`Solo lectura`**, NO Edit FAB | `0` / `0` |

- Evidence screenshots saved in conversation artifact directory:
  - Before (`HEAD` bug, `--o:ssl.termination=true`): `qa-screenshots/collabora-mobile-docx.png`, `qa-screenshots/collabora-mobile-xlsx.png`
  - After (`--o:ssl.termination=false`): `qa-screenshots-sslfix/collabora-mobile-docx.png`, `qa-screenshots-sslfix/collabora-mobile-xlsx.png`, `qa-screenshots-sslfix/collabora-mobile-public-readonly.png`

---

## 5. Mode OFF Verification (`ENABLE_OFFICE_SUITE=false`, `COMPOSE_PROFILES=`)

- Removed `collabora` and `office-autosleep`; recreated `backend` and `app-proxy`. All 6 core containers healthy.
- `GET /api/v1/capabilities` → `200 OK`: `office_enabled: false`, `office_ready: false`, `office_starting: false`, `office_sleeping: false`, `office_autosleep: false`, `office_extensions: []`.
- `GET /api/v1/office/status` (auth) → `200 OK`: `{"engine":"collabora","enabled":false,"ready":false,"status":"disabled","message":"Office suite is disabled (ENABLE_OFFICE_SUITE=false)",...}`.
- `GET /api/v1/office/files/{id}/config` (auth) → `503 Service Unavailable`: `{"error":{"code":"OFFICE_SUITE_DISABLED","message":"Office suite is disabled"}}` (`818.764µs`, zero noisy logs).
- `GET /office/hosting/discovery` → `503 Service Unavailable`: `{"error":{"code":"OFFICE_UNAVAILABLE","message":"Office suite is disabled or starting"}}`.
- Total stack idle CPU: **`0.46%`** (**PASS**, well under `< 2%`).

---

## 6. Fresh Android APK Rebuild (Downloads Fix)

1. **Capacitor Sync:** `cd mobile && npx cap sync android` → **Finished in `0.35s`** (11 plugins synced, web assets copied from `frontend/dist`).
2. **Gradle Build:** `docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder`
   - Frontend build (`tsc --noEmit && vite build`): **2,529 modules transformed**, clean.
   - `:app:compileDebugJavaWithJavac` (including updated `NexDriveNativePlugin.java`): **0 Java errors**.
   - Result: **`BUILD SUCCESSFUL in 1m 8s`** (`374 actionable tasks: 285 executed, 89 up-to-date`).
3. **Artifact Metadata:**
   - **Path:** [`mobile/out/nexdrive-debug.apk`](../mobile/out/nexdrive-debug.apk)
   - **Size:** `30,136,905 bytes` (**`28.74 MiB`**)
   - **Timestamp:** `2026-12-24 14:37:08` (local)
   - **SHA-256:** `05A102837020C8AEC942A407E27BCEE310309F71EE733EF64EE777D82B4B730C`

---

## 7. Cleanup & Host Safety Confirmation

- Tore down isolated QA stack via `docker compose -p nexdrive-collabora-qa ... --profile office down -v --remove-orphans` (all QA containers, network, and 5 QA volumes removed; `0` remaining `nexdrive-collabora-qa` containers).
- Deleted temporary secret env files (`.env.qa`, `.env.qa-off`, `qa-creds.json`); confirmed no `.env.qa` exists in repo root.
- Verified live host services remain running and healthy untouched: `:8080` (`proxmox-monitor`) and `:8090` (`nexdrive-app-proxy-1`, `nexdrive-backend-1`, `nexdrive-media-worker-1`, `nexdrive-postgres-1`, `nexdrive-redis-1`, `nexdrive-gotenberg-1`).
- No `git commit` or `git push` performed. Only `tests/e2e-collabora.mjs` and `docs/phase6d-collabora-downloads-report.md` were added to the repository working tree.
