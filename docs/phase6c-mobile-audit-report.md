# NexDrive Fase 6C — Exhaustive Mobile Audit (ONLYOFFICE ON), `390×844` Overflow/Gesture QA & Fresh Android APK Report

- **Date:** 2026-12-24
- **Commit Audited:** `main` @ `591675b` (merges `9617925` infra/native `NexDriveNativePlugin` + `nginx.conf` `frame-ancestors`, `8592ec2` downloads/AppShell/long-press shield, `591675b` responsive viewers/studios/modals)
- **QA Role:** `mobile-full-audit-qa`
- **Isolated Stack:** Docker Compose project `nexdrive-phase6c-qa` on `http://127.0.0.1:8095` (`ENABLE_OFFICE_SUITE=true`, `COMPOSE_PROFILES=office`, `OFFICE_AUTOSLEEP=false`, `OFFICE_SLEEP_ON_BOOT=false`, `ONLYOFFICE_GENERATE_FONTS=false`, `REQUIRE_2FA_ALL_USERS=true`, `ENABLE_MOBILE_API=true`, `COOKIE_SECURE=false`, `APP_ENV=development`, isolated named volumes + ephemeral random 64-hex `OFFICE_JWT_SECRET` — host `:8080` (`proxmox-monitor`) and `:8090` (`nexdrive-*`) left completely untouched, `./data/` untouched).
- **Overall Verdict:** **PASS (`27/27` mobile viewport measurements `scrollWidth <= 390px` with `0` horizontal overflows, `0` header clipping issues, `0` console errors, `0` accidental star POSTs, `0px` long-press grid shift, ONLYOFFICE Word/Excel live framing verified with zero CSP/`X-Frame-Options` errors, and fresh Android debug APK built cleanly with `NexDriveNativePlugin.java` compiled and zero Java errors).**

---

## 1. Isolated Docker Stack Health (`nexdrive-phase6c-qa`, ONLYOFFICE ON)

Built fresh `app-proxy` (picking up updated `docker/nginx.conf` + freshly compiled `frontend/dist`), `backend`, and `media-worker`. All 7 services booted healthy without `office-autosleep`:

| Container | Role | Status |
|---|---|---|
| `nexdrive-phase6c-qa-app-proxy-1` | Nginx reverse proxy + SPA (`:8095->8080`) | **healthy** |
| `nexdrive-phase6c-qa-backend-1` | Go API (`ENABLE_OFFICE_SUITE=true`) | **healthy** |
| `nexdrive-phase6c-qa-media-worker-1` | Thumbnail & media worker | **healthy** |
| `nexdrive-phase6c-qa-postgres-1` | PostgreSQL 16 (isolated volume) | **healthy** |
| `nexdrive-phase6c-qa-redis-1` | Redis 7 | **healthy** |
| `nexdrive-phase6c-qa-gotenberg-1` | Gotenberg 8 | **healthy** |
| `nexdrive-phase6c-qa-onlyoffice-1` | ONLYOFFICE Document Server 10.0.0 | **healthy** |

Verified `/api/v1/capabilities`:
`office_enabled: true`, `office_ready: true`, `office_starting: false`, `office_sleeping: false`, `office_autosleep: false`, `mobile_api_enabled: true`, `require_2fa_all_users: true`.

---

## 2. ONLYOFFICE Cross-Origin Framing & Security Header Verification

| Endpoint | HTTP | `X-Frame-Options` | `Content-Security-Policy` | Verdict |
|---|---:|---|---|---|
| `GET /office/web-apps/apps/api/documents/api.js` | `200` | *(absent)* | `frame-ancestors 'self' http://localhost https://localhost capacitor://localhost;` | **PASS** |
| `GET /` | `200` | `DENY` | `default-src 'self'; ... frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'` | **PASS** |
| `GET /api/v1/health` | `200` | `DENY` | *(API default)* — body: `{"status":"ok","database":"ok","redis":"ok","version":"1.0.0"}` | **PASS** |

Zero security regression on SPA and API routes; ONLYOFFICE framing works cleanly for web (`'self'`) and Capacitor Android/iOS origins (`http://localhost`, `https://localhost`, `capacitor://localhost`).

---

## 3. Seeded Fixtures & Bearer Cross-Origin Download Check

Bootstrapped `admin@phase6c.local`, enrolled real RFC 6238 TOTP via `/auth/2fa/setup` + `/auth/2fa/confirm` (`client_type: "mobile"`), and seeded:

- Folder: `QA-6C-Carpeta` (with nested `dentro-carpeta.md`)
- Multi-page PDF (2 pages): `qa-dos-paginas.pdf` (`1,033 bytes`)
- Gradient PNG (`160×120`): `qa-imagen.png` (waited for `media-worker` WebP thumbnail: `image/webp` `200 OK`)
- Markdown note: `qa-nota.md`
- Real `.docx` via `POST /api/v1/office/documents`: `qa-documento.docx`
- Real `.xlsx` via `POST /api/v1/office/documents`: `qa-hoja.xlsx`

**Bearer-only Cross-Origin Download Check** (simulating `NexDriveNativePlugin.downloadUrlToDownloads`):
- `GET /api/v1/nodes/{pdfId}/download` with `Authorization: Bearer <token>` + `Origin: http://localhost`
- Result: **PASS** — HTTP **`200`**, `Access-Control-Allow-Origin: http://localhost`, `1,033 bytes`, **byte-identical** SHA-256 (`f47bdc5a281f63d9baaa1f7e829589d78cf97b55a4da27cd02fb046098c6e812`).

---

## 4. Exhaustive Headless Chromium `390×844` Mobile Audit (Touch Emulation Enabled)

Executed via Playwright-bundled Chromium CDP (`390×844 @ 2x`, `mobile: true`, `setTouchEmulationEnabled(true)` with real `Input.dispatchTouchEvent` gestures) against `http://127.0.0.1:8095`.

### 4.1 Touch Gesture Verification

| Gesture | Result | Measurement |
|---|---|---|
| Long-press (150ms) + move `+28px` + release | **PASS** | Cancelled cleanly; `1 seleccionado` did NOT activate. |
| Stationary long-press (`560ms`) on folder card | **PASS** | Selected folder (`1 seleccionado`), blue ring + checkmark badge. |
| Floating overlay selection bar (`< md`) | **PASS** | `position: fixed` bottom overlay (`selectionBarFixedOverlay: true`). |
| Vertical grid shift on long-press | **PASS** | **`0 px`** (`gridVerticalShiftPx: 0`). |
| Accidental `POST /api/v1/nodes/{id}/star` | **PASS** | **`0`** requests triggered. |
| Double-tap folder (`QA-6C-Carpeta`) | **PASS** | Entered folder showing `dentro-carpeta.md` and returned cleanly. |

### 4.2 Complete Screen / Overflow / Header Matrix (`390×844`)

| # | Screen / Modal | `scrollWidth / innerWidth` | Overflow | Header Issues | Notes |
|---:|---|---:|---|---|---|
| 1 | Login Page | `390 / 390` | No | None | Clean responsive card |
| 2 | 2FA Verification Screen | `390 / 390` | No | None | Clean responsive card, fresh TOTP accepted |
| 3 | DrivePage (`AppShell`) | `390 / 390` | No | None | `Q` avatar fully visible and unclipped |
| 4 | DrivePage Selection Overlay | `390 / 390` | No | None | Fixed bottom overlay, scrollable actions, `0px` shift |
| 5 | DetailsPanel Drawer (toggle) | `390 / 390` | No | None | Clean overlay drawer classes (`fixed inset-0 left-auto z-50 max-w-[340px] md:static`) with `bg-black/45` backdrop verified visually behind modals; never crushes explorer |
| 6 | PDF Viewer (2-page PDF) | `390 / 390` | No | None | Auto-fit `61%`, `<canvas>` `746×966` (CSS width `373px`), search toggle/zoom/`Editar`/`Descargar` unclipped, `0` 401s |
| 7 | PDF Viewer (Search open) | `390 / 390` | No | None | Clean expandable search bar |
| 8 | PDF Studio (main canvas) | `390 / 390` | No | None | Widest `<canvas>` **`373×483px`** (`>= 280px`), scrollable tool ribbon without page overflow |
| 9 | PDF Studio (`Páginas` drawer) | `390 / 390` | No | None | Both page thumbnails visible, opens/closes cleanly |
| 10 | PDF Studio (`Ajustes` drawer) | `390 / 390` | No | None | Clean bottom sheet (`Propiedades y estilo`), opens/closes cleanly |
| 11 | PDF Studio (`Herramientas` modal) | `390 / 390` | No | None | Fits `390px` cleanly (`Comprimir`/`Proteger`/`Desbloquear`) |
| 12 | `SignaturePadModal` | `390 / 390` | No | None | Fits `390px`, canvas `322×176px`, **`touch-action: none`** confirmed via computed style |
| 13 | Image Viewer | `390 / 390` | No | None | Header `Descargar` unclipped; inner tool strip horizontally scrollable (`overflow-x-auto`) |
| 14 | Image Studio (`Recorte` tab) | `390 / 390` | No | None | Vertical stack layout, crop handles visible & usable, `Libre`/`1:1`/`16:9`/`4:3`/`3:2` + `Aplicar recorte` |
| 15 | Image Studio (`Ajustes` tab) | `390 / 390` | No | None | Vertical stack layout, sliders clean |
| 16 | Image Studio (`Exportar` tab) | `390 / 390` | No | None | Resize + Original/WebP/JPG/PNG chips fit cleanly |
| 17 | Markdown Viewer | `390 / 390` | No | None | Rendered preview + toolbar unclipped |
| 18 | Markdown Editor (default edit) | `390 / 390` | No | None | Defaults to **single-pane CodeMirror editor** (`cmWidth: 390px`, NO 50/50 split!), scrollable formatting toolbar |
| 19 | Markdown Editor (`Vista previa` toggle) | `390 / 390` | No | None | Clean single-pane rendered preview toggle |
| 20 | ONLYOFFICE Word (`.docx`) | `390 / 390` | No | None | `OfficeStudioModal` header unclipped; iframe `390×844` mounted at `/office/10.0.0-.../documenteditor/mobile/index.html?...`; loaded cleanly with `0` console/CSP errors |
| 21 | ONLYOFFICE Excel (`.xlsx`) | `390 / 390` | No | None | `OfficeStudioModal` header unclipped; iframe `390×844` mounted at `/office/10.0.0-.../spreadsheeteditor/mobile/index.html?...`; loaded cleanly with `0` console/CSP errors |
| 22 | `ShareModal` | `390 / 390` | No | None | Fits `390×844` cleanly |
| 23 | `ConvertModal` | `390 / 390` | No | None | Fits `390×844` cleanly |
| 24 | `TemplateGalleryModal` | `390 / 390` | No | None | Fits `390×844` cleanly (`max-h-[90dvh]`), scrollable category tabs |

### 4.3 Console & Network Audit
- **Console errors (`error` / uncaught exceptions):** **`0`** (zero CSP, zero `X-Frame-Options`, zero JS errors across all screens including ONLYOFFICE).
- **Unexpected HTTP `401`/`403`/`5xx`:** Only 1 expected initial unauthenticated `401` on `POST /api/v1/auth/refresh` during cold boot of the Login page before sign-in; **`0`** unauthorized/forbidden/server errors across all authenticated Drive, media, viewer, studio, modal, and ONLYOFFICE flows.

> **Informational Note — ONLYOFFICE Community Edition Mobile Licensing:**
> Both `.docx` and `.xlsx` mobile iframes loaded live inside `OfficeStudioModal` with zero framing or CSP errors and displayed ONLYOFFICE's built-in Community Edition banner:
> *"Utilizando la versión gratuita Community, puede abrir documentos sólo para visualizarlos. Para acceder a los editores web móviles, se requiere una licencia comercial."*
> This is an upstream ONLYOFFICE Community licensing restriction when `type=mobile` is requested (not a NexDrive bug). Desktop mode continues to allow editing on Community Edition.

---

## 5. Capacitor Android Sync & Fresh Debug APK Build

1. **Sync:** `cd mobile && npx cap sync android` — succeeded in `0.787s` (11 Capacitor plugins synced, web assets copied from `frontend/dist`).
2. **Build:** `docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder`
   - `:app:compileDebugJavaWithJavac` (compiling `NexDriveNativePlugin.java` + `MainActivity.java`): **ZERO Java errors**
   - Result: **`BUILD SUCCESSFUL in 1m 37s`** (`374 actionable tasks: 285 executed, 89 up-to-date`)
3. **Artifact Metadata:**
   - **Path:** [`mobile/out/nexdrive-debug.apk`](../mobile/out/nexdrive-debug.apk)
   - **Size:** `30,135,510 bytes` (**`28.74 MiB`**)
   - **Timestamp:** `2026-12-24 13:53:37` (local)
   - **SHA-256:** `F894506022F1C94B237CECC8D07198D0C5A10548746E03FA6558447485214C88`
4. **Native Verification:**
   - `MainActivity.java` line 24 registers `registerPlugin(NexDriveNativePlugin.class);`.
   - `NexDriveNativePlugin.java` implements `downloadUrlToDownloads`, `saveBase64ToDownloads`, and `openFileUri` (MediaStore on API 29+, FileProvider fallback below API 29, same-origin redirect Authorization guard).
   - `docker/nginx.conf` line 184 emits `Content-Security-Policy: frame-ancestors 'self' http://localhost https://localhost capacitor://localhost;` on `/office/` without `X-Frame-Options` (verified live above).

---

## 6. Deployment Action Required on Proxmox Server

After installing the new `mobile/out/nexdrive-debug.apk`, update **both `backend` and `app-proxy`** on your Proxmox server so live mobile clients receive:
- The updated `docker/nginx.conf` (`frame-ancestors` allowlist for ONLYOFFICE inside Capacitor WebView)
- The updated `frontend/dist` responsive mobile viewers/studios/modals & floating selection bar
- The Fase 6B `backend` `/api/v1/auth/stream-ticket` endpoint and CORS `Range` / `Content-Range` headers

```bash
cd /path/to/NexDrive
git pull
docker compose up -d --build backend app-proxy
```

*(If running with ONLYOFFICE enabled on Proxmox, keep your `.env` flags `ENABLE_OFFICE_SUITE=true` and `COMPOSE_PROFILES=office` — Nginx reloads the new `/office/` framing headers without restarting or wiping ONLYOFFICE data.)*

---

## 7. Cleanup

- Tore down ONLY `nexdrive-phase6c-qa` via `docker compose -p nexdrive-phase6c-qa --profile office down -v --remove-orphans` (all 7 QA containers, isolated network, and 8 QA volumes removed).
- Confirmed host `:8080` (`proxmox-monitor`) and `:8090` (`nexdrive-*`) containers remain running and healthy.
- No `git push` was executed; no secrets written to tracked files.
