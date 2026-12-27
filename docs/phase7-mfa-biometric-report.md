# NexDrive Phase 7 — MFA 7-Day Device Trust & Biometric Login QA Report

**Commit tested:** `c076909` (`main` HEAD)
**Date (UTC):** `2026-12-27`
**QA Project:** `nexdrive-mfa-qa` (isolated Compose stack on `http://127.0.0.1:8097` with named Docker volumes only)
**Overall Verdict:** **PASS** (12/12 E2E API/DB tests, Desktop & Mobile Chromium UI checks, Android APK rebuild `BUILD SUCCESSFUL`, clean teardown)

---

## 1. Isolated Stack & Migration Verification

- Compose project `-p nexdrive-mfa-qa` started with `APP_PORT=8097`, `PUBLIC_URL=http://127.0.0.1:8097`, `COOKIE_SECURE=false`, `ENABLE_OFFICE_SUITE=false`, `COMPOSE_PROFILES=`, `REQUIRE_2FA_ALL_USERS=true`, `MFA_TRUST_DAYS=7`, `ENABLE_MOBILE_API=true`, and randomly generated `JWT_SECRET`, `APP_ENCRYPTION_KEY`, and `POSTGRES_PASSWORD`.
- `LOGIN_MAX_ATTEMPTS=20` was set only in the temporary `.env.qa` so repeated negative security probes from the same test IP did not trip lockout before completing the suite.
- `docker compose config` confirmed **zero bind mounts** and **zero `./data/` mounts**; all storage used ephemeral named volumes (`nexdrive-mfa-qa_nexdrive_qa_{postgres,storage,thumbnails,uploads}`).
- Services started & healthy: `postgres`, `redis`, `backend`, `app-proxy`.

### Migration `000007_mfa_trust_biometric` Proof

```text
 version | dirty
---------+-------
       7 | f
(1 row)

Schema | Name                        | Type  | Owner
-------+-----------------------------+-------+---------
public | trusted_mfa_devices         | table | nexdrive
public | biometric_login_credentials | table | nexdrive
```

### Capabilities Endpoint (`GET http://127.0.0.1:8097/api/v1/capabilities`)

```json
{
  "office_enabled": false,
  "office_ready": false,
  "office_starting": false,
  "office_sleeping": false,
  "office_autosleep": false,
  "markdown_editor_enabled": true,
  "pdf_studio_enabled": true,
  "image_studio_enabled": true,
  "converter_enabled": true,
  "antivirus_enabled": false,
  "office_extensions": [],
  "oauth_providers": [],
  "require_2fa_all_users": true,
  "mfa_trust_days": 7,
  "qr_login_enabled": true,
  "smtp_configured": false,
  "mobile_api_enabled": true
}
```

---

## 2. E2E API & DB Test Suite (`tests/e2e-mfa-biometric.mjs`)

Command: `BASE_URL=http://127.0.0.1:8097 COMPOSE_PROJECT=nexdrive-mfa-qa node tests/e2e-mfa-biometric.mjs`

**Result: 12 passed, 0 failed**

| # | Scenario | Status | Time |
|---|---|---|---:|
| 0 | Pre-check: `/api/v1/capabilities` returns `mfa_trust_days = 7` | PASS | 109 ms |
| 1 | Setup admin + mandatory TOTP emits 7-day web trust cookie (`HttpOnly`, ~7d `Max-Age`, `is_current: true`) & mobile `mfa_trust_token` (~7d `mfa_trust_expires_at`, absent on web) | PASS | 732 ms |
| 2 | Web logout preserves `nexdrive_mfa_trust` (not cleared in `Set-Cookie`) and re-login skips TOTP directly (`mfa_verified: true`, full session `access_token`) | PASS | 131 ms |
| 3 | 2FA verify with `trust_device: false` issues NO cookie and next login requires TOTP | PASS | 240 ms |
| 4 | Revoking current trusted device (`DELETE /api/v1/auth/mfa-trusted-devices/{id}` → `204`) forces TOTP on next password login even if old cookie is replayed | PASS | 136 ms |
| 5 | Simulated 7-day expiry (`expires_at = NOW() - INTERVAL '1 minute'`) forces TOTP on BOTH password & biometric login, then re-issues new `mfa_trust_token` which skips TOTP again | PASS | 322 ms |
| 6 | Mobile biometric enroll (`201`) + list + mobile logout + pure-mobile `POST /api/v1/auth/biometric/login` with `X-MFA-Trust-Token` (no CSRF/cookies) returns `200` full session (`auth_method: "biometric"`, `mfa_verified: true`) | PASS | 328 ms |
| 7a | Invalid `biometric_token` returns `401 INVALID_BIOMETRIC_TOKEN` | PASS | 8 ms |
| 7b | Cross-user `X-MFA-Trust-Token` is ignored on both password & biometric login (`requires_2fa: true`) | PASS | 129 ms |
| 7c | Revoked `biometric_token` returns `401 INVALID_BIOMETRIC_TOKEN` | PASS | 26 ms |
| 7d | 2FA rotate (`sudo` → `rotate/start` → `rotate/confirm`) revokes all `trusted_mfa_devices` (`0` active rows) and forces TOTP on next login | PASS | 26203 ms |
| 7e | Password reset (`POST /api/v1/auth/password/reset` → `204`) revokes BOTH `trusted_mfa_devices` (`0` active) AND `biometric_login_credentials` (`0` active); old biometric token returns `401 INVALID_BIOMETRIC_TOKEN` and password login requires TOTP | PASS | 1544 ms |

> **Note:** In Scenario 7e, the actual repository endpoints are `POST /api/v1/auth/password/forgot` and `POST /api/v1/auth/password/reset` (SMTP was unconfigured in the QA stack, so the reset token row was inserted directly into `password_reset_tokens` using lowercase hex SHA-256 matching `auth.HashToken`).

---

## 3. Real Chromium UI Verification (Playwright)

Executed headless Chromium (`HeadlessChrome/156.0.8078.4`) against `http://127.0.0.1:8097`:

| Check | Viewport | Result |
|---|---|---|
| `/login` password submit → `TwoFactorChallenge` renders `#trust-device-checkbox` checked by default with label `"Confiar en este dispositivo durante 7 días"` | `1280×800` | PASS |
| Submitting valid TOTP redirects to `/drive` and stores `HttpOnly` `nexdrive_mfa_trust` cookie | `1280×800` | PASS |
| Logout preserves `nexdrive_mfa_trust` cookie; re-login with password skips `TwoFactorChallenge` straight to `/drive` | `1280×800` | PASS |
| `/settings/security` renders **Inicio de sesión con huella dactilar / biometría** and **Dispositivos de confianza (Google Authenticator — 7 días)** cards with `Este dispositivo` badge, remaining days (`7 días restantes`), `Revocar`, and `Revocar todos` buttons | `1280×800` | PASS |
| `/settings/security` renders both cards cleanly with zero horizontal overflow (`scrollWidth = 390 <= 390`) | `390×844` | PASS |
| Page errors | Both | **0** |
| App console errors | Both | **0** (only expected cold-load unauthenticated bootstrap probe `POST /api/v1/auth/refresh` → `401` observed in nginx logs; the other three 401 log entries were from Node E2E negative tests 7a/7c/7e) |

Visual screenshots were inspected directly and deleted during scratch cleanup.

---

## 4. Fresh Android APK Rebuild

1. `cd mobile && npx cap sync android` — synced 11 Capacitor plugins including:
   - `@capgo/capacitor-native-biometric@6.0.4`
   - `capacitor-secure-storage-plugin@0.10.0`
2. `docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder` — **`BUILD SUCCESSFUL in 1m 20s`** (`374 actionable tasks: 282 executed, 92 up-to-date`).
   - Confirmed `:capgo-capacitor-native-biometric:assembleDebug` and `:capacitor-secure-storage-plugin:assembleDebug` compiled cleanly.

### Output Artifact Metadata

- **Path:** `mobile/out/nexdrive-debug.apk`
- **Size:** `30,144,095` bytes (`28.75 MiB`)
- **Timestamp (UTC):** `2026-12-27T10:49:14Z`
- **SHA-256:** `cc1f701e8a786b9cc40a5896988d95629b9d585ca10f11818b91d0feb132c4f1`

---

## 5. Cleanup & Host Safety Confirmation

- Executed `docker compose -p nexdrive-mfa-qa ... down -v --remove-orphans` — all QA containers, network, and named volumes (`nexdrive-mfa-qa_*`) removed (`docker volume ls --filter name=nexdrive-mfa-qa -q` returned empty).
- Deleted all temporary QA files (`.env.qa`, `docker-compose.qa.override.yml`, `ui_verify_mfa.py`, screenshots) from scratch directory (`Test-Path` = `False`).
- Host services on `:8080` (`proxmox-monitor`) and `:8090` (`nexdrive-app-proxy-1` + live `nexdrive-*` stack) remained healthy and untouched throughout.
- `./data/` bind mounts were never mounted by the QA stack (`onlyoffice`, `storage`, `thumbnails`, `uploads` timestamps unchanged from Dec 19–20, 2026; `postgres` belongs solely to the live `:8090` stack).
- `git status -s` contains only the expected QA deliverables: `tests/e2e-mfa-biometric.mjs` and `docs/phase7-mfa-biometric-report.md` (not committed or pushed, per instructions).
