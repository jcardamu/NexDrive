# NexDrive Fase 6B — Exhaustive Mobile QA, Live Docker E2E, Gesture Verification & Fresh Android APK Report

- **Date:** 2026-12-24
- **Commit Tested:** `main` @ `cfd622c` (merges `6029b8d` backend stream-ticket/CORS `76c2258` + `bc652a1` frontend mobile 401/gestures/FAB `8cf9d44` + OpenAPI TS schema regen)
- **QA Role:** `mobile-exhaustive-qa`
- **Isolated Stack:** Docker Compose project `nexdrive-phase6b-qa` on `http://127.0.0.1:8095` (`ENABLE_OFFICE_SUITE=false`, `REQUIRE_2FA_ALL_USERS=true`, `ENABLE_MOBILE_API=true`, `QR_LOGIN_ENABLED=true`, `COOKIE_SECURE=false`, `APP_ENV=development`, isolated named volumes — host `:8080` (`proxmox-monitor`) and existing `:8090` (`nexdrive-*`) stack untouched).
- **Overall Verdict:** **PASS (`13/13` cookie-less mobile E2E green, `8/8` `390×844` interactive touch/media checks green with `0` HTTP `401`s, fresh Android debug APK built cleanly in `1m 5s`).** Non-blocking mobile UX polish items captured during real `390×844` visual/touch testing are documented in Section 5.

---

## 1. Isolated Docker Stack Health (`nexdrive-phase6b-qa`)

Built and booted cleanly with isolated named volumes (`nexdrive_qa_postgres`, `nexdrive_qa_storage`, `nexdrive_qa_thumbnails`, `nexdrive_qa_uploads`, `nexdrive_worker_tmp`) via a scratch Compose override file (zero changes to `./data/` or tracked secrets):

| Container | Port | Status |
|---|---|---|
| `nexdrive-phase6b-qa-app-proxy-1` | `0.0.0.0:8095->8080/tcp` | **healthy** |
| `nexdrive-phase6b-qa-backend-1` | `8080/tcp` | **healthy** |
| `nexdrive-phase6b-qa-media-worker-1` | `8081/tcp` | **healthy** |
| `nexdrive-phase6b-qa-postgres-1` | `5432/tcp` | **healthy** |
| `nexdrive-phase6b-qa-redis-1` | `6379/tcp` | **healthy** |
| `nexdrive-phase6b-qa-gotenberg-1` | `3000/tcp` | **healthy** |

---

## 2. Automated Exhaustive Mobile E2E Suite (`tests/e2e-mobile-flows.mjs`)

Run command (strictly cookie-less, `Origin: http://localhost`, `Authorization: Bearer` only — zero `Cookie` headers stored or sent):

```powershell
$env:BASE_URL = 'http://127.0.0.1:8095'
node tests/e2e-mobile-flows.mjs
```

**Result:** **`13 passed, 0 failed`**

| # | Check | Result | Duration | Notes |
|---|---|---|---:|---|
| 1 | Bootstrap admin + real RFC 6238 TOTP enroll → mobile Bearer tokens | **PASS** | 321ms | `mfa_setup_required: true` → `/2fa/setup` → `/2fa/confirm` (`client_type: "mobile"`), returns `access_token` + `refresh_token`. |
| 2 | CORS `OPTIONS` & `GET` for `Origin: http://localhost` | **PASS** | 34ms | Exact ACAO `http://localhost` (not `*`), `Allow-Headers` includes `Range` & `Authorization`, `Expose-Headers` includes `Accept-Ranges`, `Content-Range`, `Content-Length`. |
| 3 | CORS `OPTIONS` & `GET` for `Origin: capacitor://localhost` | **PASS** | 32ms | Exact ACAO `capacitor://localhost` (not `*`), same Range & media headers exposed. |
| 4 | CORS rejects unauthorized `Origin: https://evil.example` | **PASS** | 16ms | Preflight `403`, no `Access-Control-Allow-Origin`. |
| 5 | Folder creation + chunked upload (PDF, PNG, MP3, Markdown) via Bearer only | **PASS** | 247ms | `/nodes/folder` + `/uploads` → PUT chunk 0 → `/complete` for valid PDF, 32×32 PNG, MPEG1 Layer III MP3, `.md`, plus `/nodes/{pdfId}/versions`. |
| 6 | PDF fetch with `Bearer` + `Range: bytes=0-63` | **PASS** | 23ms | **`206 Partial Content`**, `Content-Range: bytes 0-63/<len>`, exact ACAO `http://localhost`, exact 64 bytes match. |
| 7 | PNG thumbnail fetch with `Bearer` (after `media-worker`) | **PASS** | 5315ms | **`200 OK`**, non-empty thumbnail, exact ACAO `http://localhost`. |
| 8 | PNG inline image & Markdown text fetch with `Bearer` | **PASS** | 16ms | **`200 OK`**, byte-identical PNG & exact UTF-8 Markdown content. |
| 9 | Unauthenticated media & SSE requests (no Bearer, no ticket) | **PASS** | 66ms | **`401`** on `/download`, `/thumbnail`, `/versions/{id}/download`, and `/events`. |
| 10 | `POST /api/v1/auth/stream-ticket` (unauth rejected + mobile Bearer issued) | **PASS** | 50ms | Unauth returns fail-closed **`403 CSRF_ORIGIN_MISMATCH`** (`CSRFMiddleware` runs ahead of `auth.Authenticate` for mutating `POST` without Bearer/CSRF cookie). Authenticated Bearer from both `http://localhost` and `capacitor://localhost` returns **`200`**, `Cache-Control: no-store`, opaque non-JWT ticket (≥32 chars, no `.`), `expires_in: 300`. |
| 11 | Stream ticket works (NO Bearer) on all 4 read-only endpoints | **PASS** | 69ms | MP3 `Range: bytes=0-15` → **`206`** (exact 16 bytes + `Content-Range`); PNG thumbnail → **`200`**; PDF version download → **`200`** (byte-identical); `GET /api/v1/events?ticket=...` → **`200`** (`text/event-stream`). |
| 12 | Stream ticket scoping & security | **PASS** | 48ms | `GET /api/v1/nodes?ticket=...` → **`401`**; `DELETE /api/v1/nodes/{id}?ticket=...` & `POST /api/v1/nodes/folder?ticket=...` → fail-closed **`403 CSRF_ORIGIN_MISMATCH`** (node confirmed still present via Bearer `GET`); invalid ticket on `/download` → **`401`**. |
| 13 | `POST /api/v1/auth/logout` (cookie-less JSON `{ refresh_token }`) immediately invalidates ticket | **PASS** | 67ms | Logout returns **`200`/`204`** with exact ACAO `http://localhost`; immediate retry of `?ticket=...` on `/download`, `/thumbnail`, and `/events` returns **`401`**. |

> **Security note:** On mutating routes (`POST /auth/stream-ticket`, `DELETE /nodes/{id}`, `POST /nodes/folder`) with no `Authorization: Bearer` header and no CSRF cookie, `CSRFMiddleware` rejects the request fail-closed (`403 CSRF_ORIGIN_MISMATCH`) before `auth.Authenticate` executes. `auth.AuthenticateWithStreamTicket` additionally rejects non-GET methods with `401` in Go unit tests (`backend/internal/auth/stream_ticket_test.go`).

---

## 3. Interactive Headless Chromium Verification (`390×844` Mobile Viewport + Real Touch Emulation)

Tested against the live built UI at `http://127.0.0.1:8095` using Playwright-bundled Chromium via CDP (`Emulation.setDeviceMetricsOverride` `390×844` @ `2x`, `Emulation.setTouchEmulationEnabled: true`, real `Input.dispatchTouchEvent` `touchStart`/`touchMove`/`touchEnd` gestures) with a dedicated 2FA-enabled user (`browserqa@phase6b.local`):

| Check | Result | Evidence |
|---|---|---|
| Login + 2FA screens render cleanly at true `390×844` | **PASS** | Clean single-column responsive card, zero clipping (`mobile-390-login.png`, `mobile-390-2fa.png`). |
| Touch long-press (550ms) + move >10px (`+28px`) does NOT select | **PASS** | Cancelled cleanly; selection checkbox and bar did not activate (`mobile-390-after-move.png`). |
| Stationary touch long-press (550ms) selects folder | **PASS** | Folder selected with blue ring, checkmark badge, and selection toolbar (`mobile-390-longpress-selected.png`). |
| Double-tap opens folder directly (without selecting first) | **PASS** | Entered `QA-Gestures-Folder` showing `browser-qa.md`, `browser-qa.pdf`, `browser-qa.png` (`mobile-390-folder.png`). |
| Thumbnail renders without `401` | **PASS** | PNG gradient thumbnail loaded (`200 OK`, `202B`, `naturalWidth: 232px`); PDF thumbnail returned `200 OK` (`756B`). |
| Double-tap opens PDF and renders `<canvas>` without `401` | **PASS** | Rendered crisp `"Browser QA PDF Rendered OK"` text (`mobile-390-pdf.png`, `download?inline=true` `200`). |
| Double-tap opens PNG image viewer without `401` | **PASS** | Full gradient image displayed (`mobile-390-png.png`, `download?inline=true` `200`). |
| Double-tap opens Markdown preview without `401` | **PASS** | Rendered `"Browser QA Markdown / Rendered cleanly without 401!"` (`mobile-390-md.png`, `download?inline=true` `200`). |
| Zero HTTP `401` responses during all explorer & viewer flows | **PASS** | `0` unauthorized responses across folder, thumbnails, PDF, PNG, Markdown, and `/events` SSE. |

*(Screenshots were stored only in the conversation scratch directory and are not committed to the repo.)*

---

## 4. Capacitor Android Sync & Fresh Debug APK Build

1. **Bundle Chunk Audit (`MobileShellProvider`):**
   - Chunk: `mobile/android/app/src/main/assets/public/assets/MobileShellProvider-DoSI_cXw.js` (`36,061 bytes`)
   - **Static imports of `pdf*`:** **`0`** (`pdf-lib-CWcrfngQ.js` appears solely inside Vite's lazy `__vite__mapDeps` list for `DocumentScannerModal`).
2. **Android APK Build:**
   - Command: `docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder`
   - Result: **`BUILD SUCCESSFUL in 1m 5s`** (`374 actionable tasks: 282 executed, 92 up-to-date`)
   - **Artifact:** [`mobile/out/nexdrive-debug.apk`](../mobile/out/nexdrive-debug.apk)
   - **Size:** `30,119,138 bytes` (**`28.72 MiB`**)
   - **Timestamp:** `2026-12-24 13:17:52` (local)
   - **SHA-256:** `292C35C9ABA986BD0696F949EA1F9D533B6BCCC157CB12E021AEAE67E3D7A39D`

---

## 5. Non-Blocking Mobile UX Polish Findings (`390×844` Real Touch QA)

1. **Selection bar layout shift on long-press (`FileExplorer.tsx`, minor/moderate UX):**
   - On `390×844`, when a 450ms stationary long-press activates selection, the multi-row selection toolbar (`1 seleccionado`, `Descargar ZIP`, `Comprimir`, `Compartir`, `Mover`, `Copiar`, `Destacar/Quitar`, `Renombrar`, `Papelera`) inserts inline above the grid and shifts cards down by ~155px.
   - When the user lifts their finger at `t=550ms`, the browser's synthetic `click` can land on a toolbar button that just appeared under the finger — observed live when `touchEnd` triggered `POST /api/v1/nodes/{id}/star` (`Añadido a destacados`) immediately after long-pressing the folder card.
   - **Recommended follow-up:** Suppress pointer-release clicks on the newly mounted selection bar (e.g., short ~250–300ms click-guard after entering selection mode via long-press, or render the mobile selection bar as a fixed bottom/overlay bar so the grid never shifts mid-touch).
2. **Minor `390px` horizontal clipping in toolbars/header:**
   - Top app bar right avatar circle (`B`) is slightly clipped on the right edge at `390px` width.
   - `pdfViewer` toolbar clips the second right-side download button; `imageViewer` toolbar clips `100%` on the left; `codeTextViewer` wraps `53 B · 4 líneas` onto 2 lines beside `Vista previa / Código`.
   - Making those viewer toolbars horizontally scrollable (`overflow-x-auto`) or hiding secondary labels on `< sm` viewports will tighten `390px` ergonomics.

---

## 6. Deployment Reminder (Proxmox Server)

> **Important:** After installing the new `mobile/out/nexdrive-debug.apk`, **update and rebuild the NexDrive backend/proxy stack on Proxmox** (`git pull` + `docker compose up -d --build backend app-proxy`) so the live server exposes:
> - `POST /api/v1/auth/stream-ticket` (required for authenticated native `<video>`/`<audio>` HTTP Range streaming, version downloads, and mobile SSE `/api/v1/events`)
> - Updated CORS headers (`Range` in `Access-Control-Allow-Headers`; `Accept-Ranges, Content-Range, Content-Length` in `Access-Control-Expose-Headers`)
>
> *(Older servers without `/auth/stream-ticket` remain safe for thumbnails, images, Markdown, PDFs, and ≤25 MiB media fallback, while larger video/audio streaming and mobile SSE require the updated backend.)*

---

## 7. Cleanup

- Tore down ONLY `nexdrive-phase6b-qa` via `docker compose -p nexdrive-phase6b-qa down -v --remove-orphans` (removing all isolated QA containers, network, and named volumes).
- Host `:8080` (`proxmox-monitor`) and existing `:8090` (`nexdrive-*`) containers were left untouched.
- No `git push` was executed.
