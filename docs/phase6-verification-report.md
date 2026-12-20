# NexDrive Fase 6 — Red-Team Security QA, Mobile APK Build & Regression Report

- **Date:** 2026-12-20
- **Commit Tested:** `main` @ `6fa64b7` (includes P0 fix `746a706`; initial audit run was on `7364e8a`)
- **QA Role:** `mobile-sec-qa`
- **Isolated Stack:** Docker Compose project `nexdrive-phase6-qa` on `http://127.0.0.1:8095` (Mode OFF, `ENABLE_OFFICE_SUITE=false`, `REQUIRE_2FA_ALL_USERS=true`, `ENABLE_MOBILE_API=true`, `QR_LOGIN_ENABLED=true`, `COOKIE_SECURE=false`, `APP_ENV=development`, isolated named volumes — host `:8080` (`proxmox-monitor`) and existing `:8090` stack untouched).
- **Overall Verdict:** **PASS (`22/22` E2E green)** — P0 mobile refresh/logout CSRF bug found on `7364e8a` was fixed in `746a706` (merged at `6fa64b7`) and fully re-verified against live containers. All Fase 6 security flows, migration `000006`, QR+PIN+SSE, Anti-QRLJacking, mandatory 2FA zero-bypass, emergency CLI, multi-account browser session slots, Phase 1–5 regressions, steady-state idle CPU (`1.22%`), and real Android debug `.apk` build (`28.7 MiB`) **PASS**.

---

## 1. Resolved P0 Bug (Verified Fixed on `6fa64b7`)

### [FIXED — P0] `POST /api/v1/auth/refresh` & `/auth/logout` (Mobile Cookie-less Refresh/Logout)
- **Owner:** `auth-oauth-qr-backend` (fix commit `746a706`, merged at `6fa64b7`)
- **Root Cause (found on `7364e8a`):**
  - The native Capacitor mobile client ([`frontend/src/api/client.ts`](../frontend/src/api/client.ts#L270-L291)) refreshes expired access tokens via `POST /api/v1/auth/refresh` with `credentials: 'omit'`, NO `Authorization: Bearer` header, NO `X-CSRF-Token` cookie, and JSON body `{"refresh_token":"...","client_type":"mobile"}`.
  - Previously, `CSRFMiddleware` rejected cookie-less requests to `/api/v1/auth/refresh` and `/api/v1/auth/logout` with `403 CSRF_ORIGIN_MISMATCH` (`Origin: capacitor://localhost`) or `403 CSRF_TOKEN_INVALID` (no `Origin`).
- **Fix Verified on `6fa64b7`:**
  - `backend/internal/security/csrf.go` skips the double-submit CSRF cookie check on `/api/v1/auth/refresh` and `/api/v1/auth/logout` **only when `cfg.EnableMobileAPI && !hasAnyAuthCookie(r)`**, while still enforcing `validateRequestOriginWithMobile` against `PUBLIC_URL` + `MOBILE_ALLOWED_ORIGINS`.
  - `backend/internal/handlers/system_auth.go` (`PostAuthLogout`) revokes the refresh token and its session when a JSON `{ refresh_token }` is provided without cookies.
- **Re-test Results (live stack at `http://127.0.0.1:8095`):**
  - Mobile cookie-less `POST /api/v1/auth/refresh` with `Origin: capacitor://localhost` + JSON `{ refresh_token, client_type: "mobile" }` → **`200`**, rotates `refresh_token`, returns new `access_token`, reflects exact `Access-Control-Allow-Origin: capacitor://localhost`.
  - Mobile cookie-less `POST /api/v1/auth/refresh` with `Origin: https://evil.example` → **`403 CSRF_ORIGIN_MISMATCH`**.
  - Web cookie-based `POST /api/v1/auth/refresh` WITHOUT `X-CSRF-Token` → **`403 CSRF_TOKEN_INVALID`**.
  - Reuse of OLD rotated `refresh_token` → **`401 TOKEN_REUSE_DETECTED`** and revokes the entire session family.
  - Mobile cookie-less `POST /api/v1/auth/logout` with `Origin: capacitor://localhost` + JSON `{ refresh_token }` → **`200`/`204`**, revokes session (subsequent refresh fails `401`).

---

## 2. Verification Matrix

| Area | Check | Result | Notes |
|---|---|---|---|
| **Migration `000006`** | Clean boot `000001` → `000006` | **PASS** | `schema_migrations`: `version=6, dirty=f`; all 25 tables present (`oauth_accounts`, `user_security_pins`, `password_reset_tokens`, `browser_session_slots`, `device_tokens`, `qr_login_challenges`). |
| **Migration `000006`** | `user_sessions` new columns & constraints | **PASS** | `mfa_verified`, `client_type` (`chk_user_sessions_client_type`), `auth_method`, `browser_slot_id` FK & indexes verified. |
| **Migration `000006`** | `down.sql` → `up.sql` roundtrip | **PASS** | Executed cleanly inside `BEGIN; ... down ... up ... ROLLBACK;` with `ON_ERROR_STOP=1`. |
| **Capabilities** | `GET /api/v1/capabilities` | **PASS** | `require_2fa_all_users: true`, `qr_login_enabled: true`, `mobile_api_enabled: true`, `oauth_providers: []`, `smtp_configured: false`, `office_enabled: false`. |
| **OAuth2** | Unconfigured `/oauth/google/start` & `/oauth/github/start` | **PASS** | Returns `404 OAUTH_PROVIDER_DISABLED` cleanly (no 500 panic). |
| **OAuth2 Go Unit Tests** | `go test -v ./internal/handlers` (`phase6_auth_test.go`) | **PASS** | `TestRequireMFAVerifiedMiddleware`, `TestPKCEChallengeRFC7636Vector`, `TestOAuthAllowlistAdmissionRules`, `TestOAuthProviderExchangeGoogleAndGitHub` all PASS (`0.015s`). |
| **Mandatory 2FA** | `/setup` returns `mfa_setup_required: true` + `setup_token` (no cookies/session) | **PASS** | `201 Created`, no `nexdrive_access`/`nexdrive_refresh` cookies, no `access_token`. |
| **Mandatory 2FA** | `setup_token` on `GET /nodes`, `GET /spaces`, `POST /nodes/folder` | **PASS** | Rejected strictly at JWT parse with **`401 INVALID_TOKEN`** (stricter fail-closed rejection than `403 MFA_REQUIRED`; zero bypass). |
| **Mandatory 2FA** | Real RFC 6238 TOTP enroll (`/2fa/setup` + `/2fa/confirm`) | **PASS** | Promotes to `mfa_verified=true` session + 10 recovery codes; `GET /nodes` returns `200`. |
| **Mandatory 2FA** | `POST /auth/2fa/disable` blocked | **PASS** | Returns `403 MFA_MANDATORY`. |
| **Mandatory 2FA** | TOTP same-window replay rejected | **PASS** | `401 INVALID_2FA_CODE`. |
| **Mandatory 2FA** | Single-use recovery code | **PASS** | First use `200`, second use `401`. |
| **Mandatory 2FA** | 5 wrong TOTP codes lockout | **PASS** | Attempt 5 returns `429` + positive `Retry-After` + `ACCOUNT_LOCKED` audit log (`HIGH`). |
| **Emergency CLI** | `nexdrive reset-password --user ... --password-stdin` | **PASS** | Revokes sessions, rejects old password, accepts new password, **preserves 2FA** (`requires_2fa: true`), logs `PASSWORD_RESET_CLI` (`CRITICAL`). |
| **Emergency CLI** | `nexdrive reset-2fa --user ...` | **PASS** | Clears 2FA, revokes sessions, forces `mfa_setup_required: true` on next login, logs `MFA_RESET_CLI` (`CRITICAL`). |
| **QR Login + PIN + SSE** | `POST /auth/pin` requires Sudo Mode & stores Argon2id | **PASS** | `403 SUDO_REQUIRED` without sudo, `200` after `/auth/sudo`, DB hash starts with `$argon2id$`. |
| **QR Login + PIN + SSE** | `init` → live SSE `qr.scanned` → wrong PIN `401` → approve → live SSE `qr.approved` | **PASS** | SSE rejects missing cookie (`403`), delivers `qr.scanned` and `qr.approved` with `exchange_code`. |
| **Anti-QRLJacking** | `POST /auth/qr/exchange` without `nexdrive_qr_init` cookie | **PASS** | Rejected with `403 QR_BINDING_INVALID`. |
| **QR Exchange & Replay** | Exchange with cookie + replay attempt | **PASS** | First exchange `200` + full session + `LOGIN_SUCCESS` (`auth_method: "qr"`); replay `401`. |
| **QR Reject** | `POST /auth/qr/reject` + live SSE `qr.rejected` | **PASS** | Cancels challenge & delivers `qr.rejected` SSE event; logs `QR_REJECTED` (`MEDIUM`). |
| **PIN Lockout** | 5 wrong Security PINs | **PASS** | Attempt 5 returns `429` + `Retry-After` + `QR_PIN_LOCKED` audit log (`HIGH`). |
| **Multi-Account Slots** | Account A & B in shared cookie jar | **PASS** | Lists 2 slots, B blocked from A's private folder (`403`/`404`), switch back to A restores visibility, delete B revokes slot, logs `SESSION_SLOT_SWITCHED`. |
| **Password Reset (no SMTP)** | `POST /auth/password/forgot` | **PASS** | Returns `503 SMTP_NOT_CONFIGURED`. |
| **CORS** | `capacitor://localhost` vs `https://evil.example` | **PASS** | Exact reflection (`capacitor://localhost`, NOT `*`) + `Access-Control-Allow-Credentials: true`; evil origin gets `403` preflight and no ACAO header. |
| **Mobile Refresh & Logout** | Cookie-less JSON refresh/logout + evil Origin + web cookie CSRF + reuse detection | **PASS** | Re-verified on `6fa64b7`: Capacitor refresh `200` + rotation, evil Origin `403 CSRF_ORIGIN_MISMATCH`, web cookie refresh without CSRF `403 CSRF_TOKEN_INVALID`, reuse `401 TOKEN_REUSE_DETECTED` (family revoked), Capacitor logout `200`/`204` revokes session. |
| **Mobile Devices** | `POST /mobile/devices` + `DELETE /mobile/devices/{id}` | **PASS** | Returns `201` then `204`. |
| **Phase 1–5 Regressions** | Health, chunked PNG upload, download, thumbnail, `/convert/formats`, `/pdf/merge`, Nginx single security headers | **PASS** | Byte-identical download, thumbnail generated via `media-worker`, single `X-Content-Type-Options: nosniff` & `X-Frame-Options: DENY`. |
| **Android APK Build** | `docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder` | **PASS** | `BUILD SUCCESSFUL in 3m 43s` (374 tasks executed), exit code `0`. |

---

## 3. Android Debug APK Artifact & Manifest Audit

- **Artifact Path:** [`mobile/out/nexdrive-debug.apk`](../mobile/out/nexdrive-debug.apk)
- **File Size:** `30,091,550 bytes` (**28.7 MiB**)
- **Build Command:** `docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder` (Temurin JDK 17, Node 20, Android SDK 34/35, Gradle 8.2.1, AGP 8.2.1 — zero version mismatches!).
- **`AndroidManifest.xml` Verified:**
  - Deep links: `nexdrive://auth/oauth-callback`, `nexdrive-qr://login`
  - Share Intents: `android.intent.action.SEND` (`*/*`), `android.intent.action.SEND_MULTIPLE` (`*/*`)
  - Permissions: `INTERNET`, `ACCESS_NETWORK_STATE`, `CAMERA`, `USE_BIOMETRIC`, `POST_NOTIFICATIONS`, `READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`, `READ_EXTERNAL_STORAGE` (`maxSdkVersion="32"`)
  - Hardening: `allowBackup="false"`, `fullBackupContent="false"`, `networkSecurityConfig="@xml/network_security_config"`

---

## 4. Steady-State Idle Resource Usage (Mode OFF)

Captured after ~4 min idle on `nexdrive-phase6-qa` (`ENABLE_OFFICE_SUITE=false`, 6 containers, zero extra permanent containers):

| Container | CPU % | Mem Usage / Limit | Mem % |
|---|---:|---|---:|
| `nexdrive-phase6-qa-app-proxy-1` | 0.00% | 3.887 MiB / 96 MiB | 4.05% |
| `nexdrive-phase6-qa-backend-1` | 0.00% | 71.07 MiB / 384 MiB | 18.51% |
| `nexdrive-phase6-qa-media-worker-1` | 0.05% | 5.922 MiB / 768 MiB | 0.77% |
| `nexdrive-phase6-qa-postgres-1` | 0.00% | 49.96 MiB / 384 MiB | 13.01% |
| `nexdrive-phase6-qa-redis-1` | 1.17% | 8.684 MiB / 96 MiB | 9.05% |
| `nexdrive-phase6-qa-gotenberg-1` | 0.00% | 9.008 MiB / 768 MiB | 1.17% |
| **Total** | **1.22% (< 2% target)** | **148.5 MiB** | — |

---

## 5. Browser Screenshots & Visual Notes

Captured via headless Chrome against `http://127.0.0.1:8095/login` (stored in conversation scratch dir, not committed to repo):
- Desktop (1440×900): clean 2-column card, NexDrive branding, password login on left, QR login panel on right with `CÓDIGO DE VERIFICACIÓN`.
- Mobile (390×844): note Windows desktop Chrome enforces a 500px minimum inner window width, so `--window-size=390,844` clipped the right 110px of a 500px layout (the responsive Tailwind classes in `LoginPage.tsx` — `w-full max-w-[920px]`, `grid-cols-1 md:grid-cols-2`, `grid-cols-2` — look correct). Recommend a quick visual confirmation via the `browser` subagent at true 390px device emulation and dark theme + mandatory 2FA setup screen.

---

## 6. Minor Contract Differences & Follow-Ups

1. **Contract naming notes (documentation only, not bugs):**
   - `POST /api/v1/auth/qr/init` returns `{ challenge_id, qr_payload, expires_in, expires_at }` (no `pairing_code` field in API JSON; the frontend computes/renders the verification code locally).
   - Successful QR login exchange logs `event_type = 'LOGIN_SUCCESS'` with `metadata_json->>'auth_method' = 'qr'` (rather than a separate `QR_LOGIN_SUCCESS` event type).
   - SSE event names are `qr.scanned`, `qr.approved`, `qr.rejected`, `qr.expired`.
   - `setup_token` on regular authenticated routes returns `401 INVALID_TOKEN` (fail-closed at JWT parsing in `auth.Authenticate`) instead of `403 MFA_REQUIRED`.
2. **Test runner note:** [`tests/e2e-phase6.mjs`](../tests/e2e-phase6.mjs) passed **`22/22`** on `6fa64b7` in 12s using `QA_RESET_RATE_LIMIT=1` (solely to reset the QA Redis `nexdrive:rl:auth_2fa:*` 10 req/min window between rapid automated test sections).
3. **Stack status:** `nexdrive-phase6-qa` is intentionally left running on `http://127.0.0.1:8095` for the coordinator's `browser` subagent visual check on `/login` before teardown.
