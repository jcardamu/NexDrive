# NexDrive Phase 3 — Security Verification & Red-Team QA Report

**Date:** 2026-12-18  
**Environment:** Live 6-container Docker Compose stack on `http://localhost:8090` (`APP_PORT=8090`, `PUBLIC_URL=http://localhost:8090`; host `proxmox-monitor` on `127.0.0.1:8080` untouched)  
**Test Suites Executed:**
- Phase 1 Regression (`tests/e2e-api.mjs`): **14/14 PASSED**
- Phase 2 Regression (`tests/e2e-phase2.mjs`): **9/9 PASSED**
- Phase 3 Red-Team Security Suite (`tests/e2e-security.mjs`): **9/9 PASSED**

---

## 1. Clean Cold-Start Bring-Up & Container Hardening Proof

### Commands Executed
```powershell
$env:APP_PORT="8090"; $env:PUBLIC_URL="http://localhost:8090"
docker compose down -v --remove-orphans
Remove-Item -Recurse -Force data
New-Item -ItemType Directory -Force data/storage, data/thumbnails, data/uploads, data/postgres | Out-Null
docker compose up --build -d
docker compose ps
```

### Observed Container Status & Runtime UIDs
All 6 NexDrive containers reached `Up (healthy)` on `nexdrive_net`, with only `app-proxy` publishing host port `8090`:

| Service | Container | Runtime UID/GID | `ReadonlyRootfs` | `CapDrop` | `CapAdd` | `SecurityOpt` | Published Ports |
|---|---|---|---|---|---|---|---|
| `app-proxy` | `nexdrive-app-proxy-1` | `uid=101(nginx) gid=101(nginx)` | `true` | `[ALL]` | `[]` | `no-new-privileges:true` | `0.0.0.0:8090->8080/tcp` |
| `backend` | `nexdrive-backend-1` | `uid=1000(nexdrive) gid=1000(nexdrive)` | `true` | `[ALL]` | `[]` | `no-new-privileges:true` | *(none — internal `8080/tcp`)* |
| `media-worker` | `nexdrive-media-worker-1` | `uid=1000(nexdrive) gid=1000(nexdrive)` | `true` | `[ALL]` | `[]` | `no-new-privileges:true` | *(none — internal `8081/tcp`)* |
| `gotenberg` | `nexdrive-gotenberg-1` | `gotenberg` (`1001`) | `false` | `[ALL]` | `[]` | `no-new-privileges:true` | *(none — internal `3000/tcp`)* |
| `postgres` | `nexdrive-postgres-1` | `postgres` (`70`) | `false` | `[ALL]` | `[CHOWN DAC_OVERRIDE FOWNER SETGID SETUID]` | `no-new-privileges:true` | *(none — internal `5432/tcp`)* |
| `redis` | `nexdrive-redis-1` | `redis` (`999`) | `false` | `[ALL]` | `[CHOWN DAC_OVERRIDE FOWNER SETGID SETUID]` | `no-new-privileges:true` | *(none — internal `6379/tcp`)* |

- `docker compose config -q`: exit `0`
- `docker compose --profile antivirus config -q`: exit `0` (defines optional `clamav` service on `nexdrive_net` with no host ports exposed)
- Unrelated host container `proxmox-monitor`: remained `Up (healthy)` on `127.0.0.1:8080->8080/tcp`.

---

## 2. Phase 1 & Phase 2 Regression Verification

Test fixture alignment performed in `tests/e2e-api.mjs` and `tests/e2e-phase2.mjs`:
- Updated test passwords to satisfy the Phase 3 12-character `PasswordPolicy` without email/username substrings (`Vault#MasterKey2026!`, `Vault#MemberKey2026!`, `Vault#SecondKey2026!`).
- Updated `tests/e2e-api.mjs` `CookieJar` helper to attach `X-CSRF-Token` from `nexdrive_csrf` on cookie-authenticated mutations (and preserve the CSRF cookie jar on the anonymous File Drop test).

### Results
- `node tests/e2e-api.mjs` (`BASE_URL=http://localhost:8090`): **14 passed, 0 failed (total 14)**
- `node tests/e2e-phase2.mjs` (`BASE_URL=http://localhost:8090`): **9 passed, 0 failed (total 9)**

### Hardening Compatibility Fix Found & Verified During Phase 2 Regression
- **Finding:** During the initial `read_only: true` Phase 2 run, `pdf.watermark` and `file.convert` (`images.to_pdf`) caused `media-worker` to exit with `pdfcpu: config problem: mkdir /home/nexdrive/.config: read-only file system`.
- **Resolution:** Added `/home/nexdrive:uid=1000,gid=1000,mode=0755` `tmpfs` mount in `docker-compose.yml` (for `backend` and `media-worker`) and set `ENV XDG_CONFIG_HOME=/tmp/.config` in `docker/backend.Dockerfile` and `docker/worker.Dockerfile`. Rebuilt and re-ran full Phase 1 (`14/14`) and Phase 2 (`9/9`) suites with zero errors.

---

## 3. Phase 3 Red-Team Security Suite (`tests/e2e-security.mjs`)

Command executed:
```powershell
$env:BASE_URL="http://localhost:8090"
node tests/e2e-security.mjs
```

Result: **9 passed, 0 failed (total 9)**

| # | Red-Team Test Case | Verification & Observed Result | Status |
|---|---|---|---|
| 0 | Bootstrap / Admin Session | Verified `/system/status` and admin JWT authentication (`admin@nexdrive.local`). | PASS |
| 1 | 24h Absolute Session Expiry | Backdated `user_sessions.absolute_expires_at = NOW() - INTERVAL '1 minute'` in PostgreSQL; `POST /api/v1/auth/refresh` returned `401`, access JWT (`GET /api/v1/auth/me`) returned `401`, and `user_sessions.revoked_at` was set. | PASS |
| 2 | Refresh Token Reuse Detection | Rotated `refresh1` -> `refresh2` + `access2`, replayed `refresh1` -> `401 TOKEN_REUSE_DETECTED`; verified both `refresh2` and `access2` became invalid (`401`) and `CRITICAL` `TOKEN_REUSE_DETECTED` was recorded in `security_audit_logs`. | PASS |
| 3 | 5-Failure Login Lockout + CLI & Admin Unlock | 5 wrong passwords triggered `429` with `Retry-After` (~3600s) and `ACCOUNT_LOCKED` audit row; correct password while locked also returned `429`. Verified `docker compose exec -T backend /usr/local/bin/nexdrive unlock --user <email>` cleared `login_user` (plus `--ip` for dual-key IP lock) and `POST /api/v1/admin/security/unlock` unlocked login via Admin API. | PASS |
| 4 | Public Share Brute Force | 5 wrong passwords on `POST /api/v1/public/{token}/verify` triggered `429` with `Retry-After >= 3500` and `HIGH` `PUBLIC_SHARE_LOCKED` entry in `security_audit_logs`. | PASS |
| 5 | 2FA (TOTP + Replay + Recovery + Sudo) | Confirmed `403 SUDO_REQUIRED` before `/auth/sudo`; enrolled TOTP via `/auth/2fa/setup` & `/auth/2fa/confirm` (10 recovery codes returned); verified RFC 6238 TOTP login succeeded (`200`); replaying the identical 6-digit TOTP code on a new challenge returned `401`; single-use recovery code succeeded once (`200`) and failed on reuse (`401`); `/auth/sudo` unlocked `/auth/2fa/recovery-codes/regenerate` (`200`). | PASS |
| 6 | Anti-IDOR Cross-User (Phase 1 & 2) | Created User A and User B; User B received `403`/`404` on all 7 cross-user attempts against User A's nodes and Phase 2 conversion job (`GET /nodes/{id}`, `/download`, `/versions`, `POST /convert`, `POST /pdf/compress`, `GET /jobs/{id}`, `DELETE /jobs/{id}`). | PASS |
| 7 | Anti-XSS SVG/HTML & Signatures | Uploaded `<script>alert(1)</script>` `.svg` and `.html`; `GET /api/v1/nodes/{id}/download?inline=true` forced `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox;`. Malicious SVG `data:image/svg+xml;base64,...` signature rejected `400` on `POST /api/v1/signatures`. | PASS |
| 8 | Nginx Headers, CSP, CSRF & Secret Guard | Verified `Server: nginx` (no version), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, strict SPA CSP, conditional HSTS (`X-Forwarded-Proto: https`), `403 CSRF_TOKEN_INVALID` without `X-CSRF-Token`, `403 CSRF_ORIGIN_MISMATCH` on attacker `Origin`, and non-zero exit (`1`) in `APP_ENV=production` with placeholder/weak `JWT_SECRET` or `APP_ENCRYPTION_KEY`. | PASS |

---

## 4. Direct HTTP Header, Secret Guard & Audit Log Proofs

### SPA Entrypoint Headers (`GET http://localhost:8090/`)
```http
HTTP/1.1 200 OK
Server: nginx
Content-Type: text/html
Cache-Control: no-store, no-cache, must-revalidate
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'
```
With `X-Forwarded-Proto: https`:
```http
Strict-Transport-Security: max-age=31536000; includeSubDomains
```

### API Proxy Headers (`GET http://localhost:8090/api/v1/health`)
```http
HTTP/1.1 200 OK
Server: nginx
Content-Type: application/json; charset=utf-8
Set-Cookie: nexdrive_csrf=...; Path=/; Max-Age=604800; SameSite=Lax
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
```
Confirmed: Nginx does **not** emit SPA `Content-Security-Policy` on `/api/*`, allowing backend download responses to pass `Content-Security-Policy: default-src 'none'; sandbox;` verbatim.

### Production Secret Startup Guard Output
```powershell
docker compose run --rm --no-deps -e APP_ENV=production -e JWT_SECRET=nexdrive_dev_only_jwt_secret_change_me_32chars -e APP_ENCRYPTION_KEY=weak backend
# Output:
# {"time":"2026-12-18T14:39:27.334311123Z","level":"ERROR","msg":"configuration error","err":"JWT_SECRET must not use a placeholder or dev secret in production"}
# exit=1

docker compose run --rm --no-deps -e APP_ENV=production -e JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef -e APP_ENCRYPTION_KEY=nexdrive_dev_only_enc_key_change_me_32bytes backend
# Output:
# {"time":"2026-12-18T14:39:34.678642764Z","level":"ERROR","msg":"configuration error","err":"APP_ENCRYPTION_KEY must not use a placeholder or dev secret in production"}
# exit=1
```

### `security_audit_logs` Summary Observed After Test Runs
```text
      event_type      | severity | count
----------------------+----------+-------
 2FA_ENABLED          | MEDIUM   |     5
 ACCOUNT_LOCKED       | HIGH     |     6
 ACCOUNT_UNLOCKED     | LOW      |    20
 ADMIN_ACTION         | MEDIUM   |    13
 LOGIN_FAILED         | MEDIUM   |    34
 LOGIN_SUCCESS        | INFO     |    32
 MASS_DELETE          | HIGH     |     1
 PERMISSION_CHANGED   | MEDIUM   |     3
 PUBLIC_SHARE_CREATED | INFO     |     5
 PUBLIC_SHARE_LOCKED  | HIGH     |     3
 TOKEN_REUSE_DETECTED | CRITICAL |     8
```

---

## 5. Operational Notes & Follow-Up Observations

1. **Dual-Key Lockout (`login_user` + `login_ip`):** `LockoutService` enforces the `LOGIN_MAX_ATTEMPTS=5` threshold on both `login_user:<email>` and `login_ip:<ip>`. Consequently, unlocking a user who triggered a lockout from a shared/single IP via `nexdrive unlock --user <email>` leaves `login_ip:<ip>` locked until `--ip <ip>` or `--all` is also cleared (by design of dual-key IP protection, though worth noting in ops runbooks or future threshold tuning where IP threshold > per-account threshold).
2. **Duplicate Non-CSP Headers on `/api/*`:** Because both Go's `SecurityHeadersMiddleware` and Nginx `location ^~ /api/` emit `X-Frame-Options`, `Referrer-Policy`, and `Permissions-Policy`, those three headers appear twice in `/api/` responses (consistent values, non-breaking). `Content-Security-Policy` is emitted strictly once (only by Go on file downloads).
3. **Anonymous Stateless File-Drop CSRF:** `CSRFMiddleware` enforces the double-submit `nexdrive_csrf` + `X-CSRF-Token` check on unauthenticated `POST /api/v1/public/{token}/uploads` requests that do not carry a CSRF cookie (works seamlessly in browsers after `GET /api/v1/public/{token}`; CLI/API callers must either retain the `nexdrive_csrf` cookie or fetch `/api/v1/auth/csrf`).
