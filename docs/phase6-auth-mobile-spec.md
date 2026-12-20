# NexDrive Phase 6 Specification: Ultra-Secure Auth & Mobile App

> **Status:** Frozen Phase 0 Contract (`auth-mobile-architect`)
> **Companion Deliverables:**
> - Migration: `backend/internal/database/migrations/000006_phase6_auth_mobile.{up,down}.sql`
> - OpenAPI Contract: `docs/openapi.yaml` (validated with `openapi-typescript 7.13.0`, exit `0`)
> - Platform Stub: `frontend/src/lib/platform.ts`

---

## 1. Codebase Audit Findings (Phase 1–5 Baseline)

### 1.1 Backend Auth, 2FA & Security
| Area | File | Audit Finding & Phase 6 Impact |
| --- | --- | --- |
| JWT | `backend/internal/auth/jwt.go` | Defines `AccessClaims` (HS256, 15m TTL, `sid`), `ChallengeClaims` (`typ="2fa_challenge"`, 5m TTL), `PublicClaims` (`typ="public_link"`, 4h TTL). **Gap:** `AccessClaims` lacks `typ`/`mfa_verified`, and there is no `2fa_setup_only` scoped token. Must add explicit `typ` validation in `ParseAccessToken` so scoped setup/challenge tokens can **never** satisfy `Authenticate`. |
| Cookies | `backend/internal/auth/cookies.go` | Uses `__Host-nexdrive_{access,refresh,pub,csrf}` with `Path=/` on HTTPS and standard names with scoped paths (`/api`, `/api/v1/auth`, `/api/v1/public`, `/`) on HTTP. All auth cookies are `HttpOnly`, `SameSite=Lax`. Phase 6 adds `nexdrive_browser_id` (`__Host-` on HTTPS) and `nexdrive_qr_init` (`__Host-` on HTTPS). |
| Middleware | `backend/internal/auth/middleware.go` | `Authenticate` extracts Bearer or cookie token, validates HS256 JWT + DB `user_sessions` (active, unrevoked, absolute TTL, 6h idle timeout, throttled `last_active_at` update). **Gap:** Does not load or enforce `mfa_verified` on `user_sessions`. |
| Password | `backend/internal/auth/password.go` | Argon2id PHC (`m=65536, t=3, p=2, salt=16, key=32`) with bounded concurrency semaphore (`ARGON2_MAX_CONCURRENCY`, default 2) and constant-time comparison. Reused directly for 6-digit Security PIN hashing/verification so PIN checks share the exact memory/CPU cap. |
| Lockout | `backend/internal/security/lockout.go` | Dual-key Redis lockout (`nexdrive:lockout:lock|fail|esc:<scope>:<subject>`, 5 attempts / 15m window, escalating 60m -> 4h -> 24h). **Reuse directly** for QR PIN verification (e.g. `pin_user:<user_id>` + `pin_ip:<ip>`) and OAuth/reset rate-limiting. |
| CSRF | `backend/internal/security/csrf.go` | Double-submit cookie (`nexdrive_csrf` / `__Host-nexdrive_csrf` == `X-CSRF-Token`) + `Origin`/`Referer` check against `PUBLIC_URL`. **Already bypasses CSRF for pure Bearer-only requests** (`hasBearerAuthorization(r) && !hasAnyAuthCookie(r)` at line 71). **Gap:** `isCSRFBootstrapPath` must add Phase 6 pre-session POST endpoints (`/api/v1/auth/oauth/exchange`, `/api/v1/auth/qr/init`, `/api/v1/auth/qr/exchange`, `/api/v1/auth/password/forgot`, `/api/v1/auth/password/reset`), and origin validation must allow explicit Capacitor origins **only** when `ENABLE_MOBILE_API=true` (never wildcard `*` with credentials). |
| Audit | `backend/internal/security/audit.go` | Immutable PostgreSQL `security_audit_logs` + async webhook notifier for `HIGH`/`CRITICAL`. Add Phase 6 event constants (`OAUTH_LOGIN_SUCCESS`, `OAUTH_LOGIN_DENIED`, `OAUTH_LINKED`, `OAUTH_UNLINKED`, `QR_INIT`, `QR_APPROVED`, `QR_REJECTED`, `QR_PIN_LOCKED`, `2FA_ROTATED`, `PASSWORD_RESET_REQUESTED`, `PASSWORD_RESET_COMPLETED`, `SESSION_SLOT_SWITCHED`, `MFA_RESET_CLI`, `PASSWORD_RESET_CLI`). |
| Advisory 2FA | `backend/internal/handlers/system_auth.go` | `PostSetup`, `PostAuthRegister`, and `PostAuthLogin` all immediately call `issueTokensTx` and return a full `AuthResponse` with `requires_2fa_setup: true` merely as an advisory flag. **Must change** to enforce `REQUIRE_2FA_ALL_USERS=true` strictly. |
| Disable/Rotate 2FA | `backend/internal/handlers/security_auth.go` | `PostAuth2FADisable` does not check mandatory 2FA policies. `PostAuth2FASetup` / `PostAuth2FAConfirm` return `409 2FA_ALREADY_ENABLED` with no rotation path. `PostAuth2FAVerify` does not persist `mfa_verified=TRUE`. |
| `password_hash NOT NULL` | `000001_init.up.sql:28` + 6 Go scan sites | `users.password_hash` is `TEXT NOT NULL`, and the following Go files scan it directly into `string` (must be updated to `*string` to support OAuth-only users without panicking/errors):<br>- `backend/internal/handlers/system_auth.go:263` (`PostAuthLogin`)<br>- `backend/internal/handlers/system_auth.go:563` (`PatchAuthMe`)<br>- `backend/internal/handlers/security_auth.go:427` (`PostAuth2FADisable`)<br>- `backend/internal/handlers/security_auth.go:696` (`PostAuthSudo`)<br>- `backend/internal/handlers/security_auth.go:775` (`PostAuthPassword`)<br>- `backend/internal/handlers/admin_spaces.go:188` (`UpdateAdminUser`) |
| Emergency CLI | `backend/cmd/nexdrive/main.go` | Clean `switch os.Args[1]` subcommand pattern (`healthcheck`, `unlock`, `office-controller`). Add `reset-2fa` and `reset-password` subcommands following the same structure. |
| Capabilities | `backend/internal/handlers/capabilities.go` | Public unauthenticated `GET /api/v1/capabilities`. Extend with `oauth_providers`, `require_2fa_all_users`, `qr_login_enabled`, `smtp_configured`, `mobile_api_enabled`. |

### 1.2 SSE, Nginx, CSP & Docker Compose
- **SSE (`backend/internal/events/events.go` & `docker/nginx.conf`):**
  - Nginx `location ^~ /api/` already sets `proxy_buffering off;`, `proxy_request_buffering off;`, `proxy_http_version 1.1;`, `Connection "";`, `proxy_read_timeout 3600s;`, and forwards `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`, `CF-Connecting-IP`.
  - QR login SSE (`/api/v1/auth/qr/{challenge_id}/events`) works cleanly through Nginx with zero proxy changes, and **must** set `X-Accel-Buffering: no` and close deterministically when `challenge_id` expires (max 120s), transitions to `approved`/`rejected`, or `r.Context().Done()` fires.
- **CSP (`docker/security-headers.inc`):**
  - `form-action 'self'` remains strict because OAuth uses **top-level `GET` redirects** (`/api/v1/auth/oauth/{provider}/start` -> `302` to provider -> `302` callback), not cross-origin form POSTs.
  - `connect-src 'self' ws: wss:` remains strict for web.
  - `img-src 'self' data: blob:` remains strict — **do not** render raw external Google/GitHub `avatar_url` directly in `<img>` tags on web (use initials or a same-origin proxy if avatars are ever rendered).
  - `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()` intentionally blocks browser camera on web; QR scanning runs natively inside the Capacitor mobile app via native camera permissions.
- **Docker Compose (`docker-compose.yml`):**
  - Pass through Phase 6 env vars to `backend` (see §11). No new containers or sidecars required (zero idle RAM/CPU overhead).
  - Note: Phase 5 resource limits (`mem_limit`, `cpus`, `cpu_shares`, `x-logging`, Redis `noeviction`) must stay intact.

### 1.3 Frontend Baseline
- `frontend/src/api/client.ts`: Hardcodes `export const API_BASE = '/api/v1';` and always sends `credentials: 'include'`. Must switch to `getApiBaseUrl()` from `@/lib/platform` and attach Bearer tokens cleanly without cookies on native mobile (`credentials: 'omit'` when `isNativeApp()` is true). Also add `/auth/oauth/`, `/auth/qr/`, `/auth/password/forgot`, `/auth/password/reset`, `/auth/2fa/setup`, `/auth/2fa/confirm` to `SKIP_REFRESH_PATHS`.
- `frontend/src/stores/authStore.ts`: Stores `accessToken` in memory only (good!). Add `setupToken` / `mfaSetupRequired` in-memory state (never persisted to `localStorage` on web) for the mandatory 2FA onboarding flow.
- `frontend/src/stores/capabilitiesStore.ts`: Extend with `oauthProviders`, `require2faAllUsers`, `qrLoginEnabled`, `smtpConfigured`, `mobileApiEnabled`.
- `frontend/src/App.tsx`: `queryClient` lives here. Multi-account switching MUST call `queryClient.clear()` so cached folder listings/thumbnails from account A never flash in account B.
- `frontend/src/pages/LoginPage.tsx`: Supports email/password + TOTP/recovery challenge. Will add OAuth buttons, QR login tab, forgot password link, and mandatory 2FA setup handoff.
- `frontend/src/pages/SecuritySettingsPage.tsx`: Supports 2FA enable/disable/recovery regeneration, active sessions, and password change. Will add 2FA rotation (blocking disable when mandatory), linked OAuth accounts, 6-digit Security PIN management, and optional "Add Password" for OAuth-only users.
- `frontend/src/pages/SetupPage.tsx`: Currently assumes `api.postSetup()` returns `AuthResponse` with `access_token` and navigates straight to `/drive`. Must handle `Mandatory2FASetupResponse` (see §10).
- `frontend/package.json`: Already includes `qrcode` (`^1.5.4`), `lucide-react`, `@tanstack/react-query`, `zustand`, `sonner`, and `openapi-typescript` (`^7.4.4`).

---

## 2. Database Schema Design (`000006_phase6_auth_mobile`)

Migration files:
- `backend/internal/database/migrations/000006_phase6_auth_mobile.up.sql`
- `backend/internal/database/migrations/000006_phase6_auth_mobile.down.sql`

Summary of changes (fully idempotent, preserves all existing rows and Phase 5 indexes):
1. **`users.password_hash`**: `ALTER COLUMN password_hash DROP NOT NULL` to support OAuth-only users cleanly.
2. **`oauth_accounts`**:
   - `id UUID PK`, `user_id UUID FK users ON DELETE CASCADE`, `provider TEXT CHECK IN ('google','github','oidc')`, `provider_user_id TEXT`, `provider_email TEXT`, `avatar_url TEXT`, `created_at`, `updated_at`.
   - `UNIQUE (provider, provider_user_id)` and `UNIQUE (user_id, provider)`.
   - Indexes: `idx_oauth_accounts_user_id`, partial `idx_oauth_accounts_provider_email_lower`.
3. **`user_security_pins`**:
   - `user_id UUID PK FK users ON DELETE CASCADE`, `pin_hash TEXT NOT NULL` (Argon2id PHC), `failed_attempts INT DEFAULT 0`, `locked_until TIMESTAMPTZ NULL`, `updated_at`.
4. **`password_reset_tokens`**:
   - `id UUID PK`, `user_id UUID FK users ON DELETE CASCADE`, `token_hash TEXT UNIQUE NOT NULL` (SHA-256 hex), `expires_at TIMESTAMPTZ NOT NULL`, `used_at TIMESTAMPTZ NULL`, `created_at`.
   - Indexes: `idx_password_reset_tokens_user_id`, partial `idx_password_reset_tokens_active` (`WHERE used_at IS NULL`).
5. **`browser_session_slots`**:
   - `id UUID PK`, `browser_id_hash TEXT NOT NULL` (SHA-256 hex of `nexdrive_browser_id` cookie), `session_id UUID FK user_sessions ON DELETE CASCADE`, `user_id UUID FK users ON DELETE CASCADE`, `created_at`, `last_used_at`.
   - `UNIQUE (browser_id_hash, session_id)`.
   - Indexes: `idx_browser_session_slots_browser_last_used`, `idx_browser_session_slots_user_id`, `idx_browser_session_slots_session_id`.
6. **`device_tokens`**:
   - `id UUID PK`, `user_id UUID FK users ON DELETE CASCADE`, `session_id UUID NULL FK user_sessions ON DELETE CASCADE`, `platform TEXT CHECK IN ('android','ios')`, `device_name TEXT`, `app_version TEXT`, `push_token TEXT NULL`, `last_seen_at`, `created_at`.
   - Indexes: `idx_device_tokens_user_id`, partial `idx_device_tokens_session_id`, partial `idx_device_tokens_push_token`.
7. **`qr_login_challenges`**:
   - Audit/metadata table only; primary ephemeral state lives in Redis (120s TTL).
   - `id UUID PK`, `challenge_id_hash TEXT UNIQUE NOT NULL`, `status TEXT CHECK IN ('pending','scanned','approved','rejected','exchanged','expired')`, `requester_ip`, `requester_ua`, `approver_user_id NULL FK`, `approver_session_id NULL FK`, `approver_ip`, `expires_at`, `resolved_at`, `created_at`.
   - Indexes: `idx_qr_login_challenges_status_expires`, partial `idx_qr_login_challenges_approver_user`.
8. **`user_sessions` extensions**:
   - `mfa_verified BOOLEAN NOT NULL DEFAULT FALSE`
   - `client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'mobile'))`
   - `auth_method TEXT NOT NULL DEFAULT 'password'` (canonical values: `password`, `oauth:google`, `oauth:github`, `oauth:oidc`, `qr`, `setup`, `register`)
   - `browser_slot_id UUID NULL REFERENCES browser_session_slots(id) ON DELETE SET NULL`
   - Indexes: partial `idx_user_sessions_browser_slot_id`, partial `idx_user_sessions_user_client_active`.

> **Note:** Existing rows in `user_sessions` retain `mfa_verified = FALSE`. They are NOT blindly backfilled as MFA-verified.

---

## 3. Mandatory 2FA Flow (`REQUIRE_2FA_ALL_USERS=true`)

### 3.1 Policy Resolution
Mandatory 2FA applies to a user when **any** of the following is true:
- `REQUIRE_2FA_ALL_USERS=true` (environment default: **`true`**)
- `system_settings.require_2fa_for_all = TRUE`
- User role is `admin` AND (`REQUIRE_2FA_FOR_ADMINS=true` OR `system_settings.require_2fa_for_admins = TRUE`)

### 3.2 Scoped `2fa_setup_only` Token
- Issued whenever a user passes their first factor (password, OAuth, `/setup`, or `/auth/register`) with `totp_enabled = FALSE` and mandatory 2FA applies.
- Response payload (`Mandatory2FASetupResponse`):
  ```json
  {
    "mfa_setup_required": true,
    "setup_token": "<HS256 JWT>",
    "expires_in": 600,
    "user": { "id": "...", "email": "...", "name": "..." }
  }
  ```
- **NO** `user_sessions` row, **NO** `nexdrive_access` cookie, **NO** `nexdrive_refresh` cookie, and **NO** `refresh_token` are created until TOTP setup is confirmed.
- JWT Claims: `typ: "2fa_setup_only"`, `sub: <user_id>`, `iss: "nexdrive"`, `iat`, `exp` (10m TTL). Optionally `auth_method` and `client_type` claims so the promoted session records how the user authenticated!
- `ParseAccessToken` **must reject** any token where `claims.Typ != "" && claims.Typ != "access"`.
- Accepted **ONLY** via `Authorization: Bearer <setup_token>` on:
  - `POST /api/v1/auth/2fa/setup`
  - `POST /api/v1/auth/2fa/confirm` (when called with a `2fa_setup_only` token, confirming the 6-digit TOTP code enables 2FA, stores 10 recovery codes, creates the `user_sessions` row with `mfa_verified = TRUE`, sets cookies on web or returns `refresh_token` on mobile, and returns `{ enabled: true, recovery_codes: [...], auth: { ...AuthResponse } }`).

### 3.3 `RequireMFAVerified` Middleware
- Applied to all protected `/api/v1/*` routes when mandatory 2FA is active for the authenticated user (except `/auth/me`, `/auth/logout`, `/auth/2fa/setup`, `/auth/2fa/confirm`, `/auth/refresh`).
- Checks `user_sessions.mfa_verified = TRUE` (fetched in the same `SELECT` inside `Authenticate`, zero extra DB queries!).
- If false, returns:
  ```http
  HTTP/1.1 403 Forbidden
  {"error":{"code":"MFA_REQUIRED","message":"Two-factor authentication verification is required"}}
  ```

### 3.4 Blocking Disable & Adding TOTP Rotation
- **`POST /api/v1/auth/2fa/disable`**: If mandatory 2FA applies to the user, immediately return `403 Forbidden` with `code: "MFA_MANDATORY"` (even if Sudo Mode is active).
- **`POST /api/v1/auth/2fa/rotate/start`** (requires authenticated session + Sudo Mode + `totp_enabled = TRUE`): Generates new secret, stores encrypted in `users.totp_pending_secret_enc`, returns `{ secret, otpauth_url }`.
- **`POST /api/v1/auth/2fa/rotate/confirm`** (requires authenticated session + Sudo Mode + `totp_enabled = TRUE`): Body `{ current_code, new_code }`. Verifies `current_code` against active `totp_secret_enc` (with replay check `totp_last_used_step`) AND verifies `new_code` against `totp_pending_secret_enc`. Atomically swaps secrets, updates `totp_last_used_step`, clears `totp_pending_secret_enc`, regenerates 10 recovery codes, logs `2FA_ROTATED`, and returns `{ rotated: true, recovery_codes: [...] }`.

### 3.5 Emergency Recovery CLI (`backend/cmd/nexdrive/main.go`)
- `nexdrive reset-2fa --user <email>`: Clears `totp_enabled=FALSE`, `totp_secret_enc=NULL`, `totp_pending_secret_enc=NULL`, `totp_last_used_step=NULL`, deletes `user_recovery_codes`, revokes all `user_sessions` and `refresh_tokens`, logs `MFA_RESET_CLI` (`CRITICAL`). On next login, user is forced into mandatory 2FA enrollment.
- `nexdrive reset-password --user <email>`: Prompts/reads password from stdin (or `--password-stdin`, never echoes or logs secret; never recommend inline `--password` on CLI history), enforces `PasswordPolicy`, hashes with Argon2id, updates `users.password_hash`, revokes all sessions/refresh tokens, **never disables 2FA**, logs `PASSWORD_RESET_CLI` (`CRITICAL`).

---

## 4. OAuth2 + PKCE (`S256`) + `state` + `nonce` Contract

### 4.1 Supported Providers & Configuration
- Providers: `google`, `github` (DB schema also permits `oidc` for future expansion).
- Enabled dynamically only when both `CLIENT_ID` and `CLIENT_SECRET` are non-empty:
  - Google: `OAUTH_GOOGLE_CLIENT_ID`, `OAUTH_GOOGLE_CLIENT_SECRET`
  - GitHub: `OAUTH_GITHUB_CLIENT_ID`, `OAUTH_GITHUB_CLIENT_SECRET`
- Callback URL on provider side: `${PUBLIC_URL}/api/v1/auth/oauth/{provider}/callback` (or `OAUTH_REDIRECT_BASE_URL` override if set).

### 4.2 Flow (Web & Mobile)
1. **`GET /api/v1/auth/oauth/{provider}/start?client_type=web|mobile&mode=login|link&redirect_uri=...`**
   - Validates `provider` is enabled; if not -> `404 OAUTH_PROVIDER_DISABLED`.
   - For `mode=link`, requires an authenticated user (and binds `link_user_id` into Redis state; if unauthenticated -> `401`).
   - Validates `redirect_uri`:
     - Web: fixed to `${PUBLIC_URL}/login/oauth-callback`.
     - Mobile: strictly allowlisted to `nexdrive://auth/oauth-callback` (no open redirects!).
   - Generates CSPRNG `state` (32 bytes base64url), `nonce` (32 bytes base64url), and PKCE `code_verifier` (32 bytes base64url) + `code_challenge = BASE64URL(SHA256(code_verifier))` (`code_challenge_method=S256`).
   - Stores `{ provider, client_type, mode, link_user_id, redirect_uri, code_verifier, nonce, browser_id_hash }` in Redis key `nexdrive:oauth:state:<sha256(state)>` with **TTL 300s**.
   - Redirects (`302`) to provider authorization endpoint (Google: `openid email profile`, GitHub: `read:user user:email`).

2. **`GET /api/v1/auth/oauth/{provider}/callback?code=...&state=...`**
   - Atomically loads & **deletes** (`GETDEL`) `nexdrive:oauth:state:<sha256(state)>` from Redis (single-use anti-CSRF/replay!). Missing/expired state -> `302` back with `?error=invalid_state`.
   - Checks provider `error` param -> `302` back with `?error=oauth_denied`.
   - Exchanges authorization `code` + `code_verifier` server-to-server (strict 10s HTTP client timeout, no redirects followed to untrusted hosts).
   - **Email verification:**
     - Google: validates ID token `iss`, `aud`, `exp`, `nonce` (constant-time), `email_verified == true`.
     - GitHub: queries `GET https://api.github.com/user` and `GET https://api.github.com/user/emails`; requires an email where `primary == true && verified == true` (or verified primary fallback). Unverified emails are rejected (`error=email_not_verified`).
   - **Mode = `link`:** Links `(provider, provider_user_id)` to `link_user_id` (409 conflict if already linked to a different user). Redirects with `?linked=<provider>`.
   - **Mode = `login` (Admission Allowlist Rules):**
     1. Existing link in `oauth_accounts(provider, provider_user_id)` -> load user, verify `is_active`.
     2. Else if `OAUTH_LINK_BY_VERIFIED_EMAIL=true` (default) and `LOWER(users.email) == LOWER(provider_email)` -> verify `is_active`, insert `oauth_accounts` link, audit `OAUTH_LINKED`.
     3. Else if `OAUTH_ALLOWED_EMAILS` or `OAUTH_ALLOWED_DOMAINS` are configured -> check allowlist match (case-insensitive).
     4. Else if `OAUTH_AUTO_REGISTER=true` (default: **`false`**) -> create user with `password_hash = NULL`, `role = 'user'`, personal space, and `oauth_accounts` row.
     5. Otherwise -> **deny** (`error=account_not_authorized`), audit `OAUTH_LOGIN_DENIED`.
   - Generates CSPRNG single-use `exchange_code` (32 bytes base64url), stores `{ user_id, provider, client_type }` in Redis `nexdrive:oauth:exchange:<sha256(exchange_code)>` with **TTL 30s**.
   - Redirects (`302`) to `${redirect_uri}?exchange_code=<exchange_code>` (web: `/login/oauth-callback`, mobile: `nexdrive://auth/oauth-callback`). Never puts access/refresh tokens in URLs!

3. **`POST /api/v1/auth/oauth/exchange`**
   - Body: `{ exchange_code, client_type }`.
   - Atomically `GETDEL` from Redis `nexdrive:oauth:exchange:<sha256(exchange_code)>`. Invalid/expired -> `401 INVALID_EXCHANGE_CODE`.
   - Checks lockout (`Lockout.CheckLogin`).
   - **Mandatory 2FA is ALWAYS enforced after OAuth!**
     - If `user.totp_enabled == TRUE` -> returns `TwoFactorChallengeResponse` (`requires_2fa: true, challenge_token, expires_in: 300`). Does NOT issue a session yet!
     - Else if mandatory 2FA applies -> returns `Mandatory2FASetupResponse` (`mfa_setup_required: true, setup_token, expires_in: 600`).
     - Else (only when `REQUIRE_2FA_ALL_USERS=false` and not enforced for this user) -> issues full session with `auth_method = "oauth:<provider>"`, `mfa_verified = FALSE`.

4. **Account Linking Management:**
   - `GET /api/v1/auth/oauth/accounts` -> returns `{ items: OAuthAccount[], has_password: bool }`.
   - `DELETE /api/v1/auth/oauth/accounts/{provider}` -> requires Sudo Mode. Checks inside transaction: if `users.password_hash IS NULL` AND remaining `oauth_accounts` count `<= 1`, returns `409 LAST_AUTH_METHOD`.

---

## 5. QR Login + 6-Digit Security PIN Protocol

### 5.1 Security PIN Endpoints
- `GET /api/v1/auth/pin/status` -> `{ configured, locked, locked_until, updated_at }`.
- `POST /api/v1/auth/pin` (requires Sudo Mode) -> validates `^[0-9]{6}$`, hashes with `auth.HashPassword` (Argon2id), upserts `user_security_pins`, resets `failed_attempts=0, locked_until=NULL`.
- `POST /api/v1/auth/pin/verify` -> verifies 6-digit PIN with Argon2id constant-time comparison, sharing the 5-attempt lockout service (`pin_user:<user_id>` + `pin_ip:<ip>`).

### 5.2 Anti-QRLJacking QR Login Flow
1. **`POST /api/v1/auth/qr/init`** (public, rate-limited 10/min per IP)
   - Generates CSPRNG `challenge_id` (32 bytes base64url) and `init_secret` (32 bytes base64url).
   - Stores Redis hash/JSON at `nexdrive:qr:<sha256(challenge_id)>` with **TTL 120s**:
     `{ status: "pending", init_secret_hash, requester_ip, requester_ua, browser_id_hash, expires_at }`.
   - Inserts lightweight audit row in `qr_login_challenges` (`status='pending'`).
   - Sets `HttpOnly`, `SameSite=Lax`, `MaxAge=120` cookie `nexdrive_qr_init` (`__Host-nexdrive_qr_init` on HTTPS, `Path=/api/v1/auth/qr` on HTTP / `Path=/` on HTTPS) containing `init_secret`.
   - Returns `{ challenge_id, qr_payload: "nexdrive-qr://login?c=<challenge_id>&s=<PUBLIC_URL>", expires_in: 120, expires_at }`.
   - If `QR_LOGIN_ENABLED=false` -> `503 QR_LOGIN_DISABLED`.

2. **`GET /api/v1/auth/qr/{challenge_id}/events`** (SSE stream)
   - **Anti-QRLJacking binding:** Validates `nexdrive_qr_init` cookie matches `init_secret_hash` in Redis (constant-time). Missing/mismatch -> `403 FORBIDDEN`.
   - Subscribes to Redis Pub/Sub channel `nexdrive:qr:events:<sha256(challenge_id)>`.
   - Sets `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.
   - **Guaranteed termination:** `ctx` derived with `context.WithDeadline(r.Context(), expiresAt)`. Emits `qr.expired` and closes immediately at expiry, emits terminal event (`qr.approved` with single-use 30s `exchange_code`, or `qr.rejected`) and closes, or closes immediately on client disconnect (`r.Context().Done()`). Zero leaked goroutines!

3. **`POST /api/v1/auth/qr/scan`** (authenticated mobile session; requires `mfa_verified = TRUE` when mandatory 2FA is active)
   - Body: `{ challenge_id }`.
   - Atomically checks Redis state is `pending` (transitions to `scanned`, attaches `approver_user_id`, publishes `qr.scanned` event).
   - Updates `qr_login_challenges.status = 'scanned'`.
   - Returns `{ challenge_id, status: "scanned", requester_ip, requester_user_agent, expires_in, has_security_pin }`.

4. **`POST /api/v1/auth/qr/approve`** (authenticated session, `pin` required)
   - Body: `{ challenge_id, pin }`.
   - Checks Redis lockout (`Lockout.CheckSingle("pin_user", user.ID)` & `pin_ip`) + `user_security_pins.locked_until`. If locked -> `429 ACCOUNT_LOCKED` with `Retry-After`.
   - Verifies `pin` against `user_security_pins.pin_hash` via Argon2id.
     - On failure: increments `user_security_pins.failed_attempts`, records failure in `LockoutService` (5 attempts -> lockout), audits `QR_PIN_LOCKED` on threshold, returns `401 INVALID_PIN` (or `429`).
     - On success: resets failed attempts in DB + Redis.
   - Verifies challenge is `scanned` (and same `approver_user_id`).
   - Generates single-use 30s `exchange_code`, stores hash in Redis `nexdrive:qr:exchange:<sha256(challenge_id)>` with **TTL 30s**, transitions challenge status to `approved`, updates DB audit row, publishes `{ event: "qr.approved", challenge_id, status: "approved", exchange_code }` to SSE channel.

5. **`POST /api/v1/auth/qr/reject`** (authenticated session)
   - Body: `{ challenge_id }`. Transitions challenge to `rejected`, updates DB audit row, publishes `qr.rejected`, returns `{ challenge_id, status: "rejected" }`.

6. **`POST /api/v1/auth/qr/exchange`** (requester browser)
   - Body: `{ challenge_id, exchange_code, client_type }`.
   - **Anti-QRLJacking binding:** On web, validates `nexdrive_qr_init` cookie matches `init_secret_hash` in Redis (constant-time). Missing/mismatch -> `403 QR_BINDING_INVALID`.
   - Atomically `GETDEL` exchange code from Redis and validates SHA-256 hash (constant-time).
   - Issues full session with `auth_method = "qr"` and **`mfa_verified = approver_session.mfa_verified`** (since QR approval originates from an already MFA-verified authenticated device + 6-digit Argon2id PIN!).
   - Clears `nexdrive_qr_init` cookie, marks DB audit row `exchanged`, deletes Redis challenge key, attaches session to `browser_session_slots` (on web).

---

## 6. Multi-Account Browser Session Slots

- **Browser Identity Cookie:** `nexdrive_browser_id` (`__Host-nexdrive_browser_id` on HTTPS), `HttpOnly`, `SameSite=Lax`, `Path=/`, `MaxAge=30d` (contains a CSPRNG 32-byte ID; only its **SHA-256 hash** `browser_id_hash` is stored in PostgreSQL).
- **Slot Creation:** Whenever a web login completes (password+2FA, OAuth+2FA, QR), backend ensures a `nexdrive_browser_id` cookie exists, inserts a `browser_session_slots` row linking `(browser_id_hash, session_id, user_id)`, and sets `user_sessions.browser_slot_id = slot.id`.
- **Listing (`GET /api/v1/auth/browser-sessions`):** Reads `nexdrive_browser_id` cookie; if missing, returns `{ items: [] }`. Otherwise queries all non-revoked, unexpired (`absolute_expires_at > NOW()` and within idle timeout) slots for `browser_id_hash`, marking `is_active` for the current `nexdrive_access`/`nexdrive_refresh` session ID. Never leaks other browsers' slots or tokens.
- **Switching (`POST /api/v1/auth/browser-sessions/switch`):**
  - Body: `{ slot_id }`.
  - Verifies slot belongs to caller's `browser_id_hash`, is not revoked, and has not exceeded its original **24h absolute TTL** or idle timeout.
  - Rotates the refresh token for that slot's **existing** `(session_id, family_id, absolute_expires_at)` — **never extends** the 24h absolute TTL!
  - Updates `browser_session_slots.last_used_at = NOW()`.
  - Sets `nexdrive_access`, `nexdrive_refresh`, and a fresh `nexdrive_csrf` cookie for the target slot.
  - Audits `SESSION_SLOT_SWITCHED`.
  - **Frontend requirement:** Upon switch success, frontend MUST call `queryClient.clear()`, reset space/selection/preview stores, update `authStore.setAuth(res)`, and reconnect the SSE `/api/v1/events` stream so zero data leaks between accounts.
- **Removing a Slot (`DELETE /api/v1/auth/browser-sessions/{slot_id}`):**
  - Verifies slot belongs to caller's `browser_id_hash`.
  - Revokes that slot's `user_sessions` and `refresh_tokens` and deletes the slot row. If it was the active session, clears auth cookies (while preserving `nexdrive_browser_id` so remaining slots stay accessible).

---

## 7. Password Reset (Optional SMTP + Anti-Enumeration)

- **Configuration:** `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_TLS_MODE` (`starttls` | `tls` | `none`). `smtp_configured = (SMTP_HOST != "" && SMTP_FROM != "")` surfaced in `/api/v1/capabilities`.
- **`POST /api/v1/auth/password/forgot`** (rate-limited 5/15m per IP):
  - If `!smtp_configured`: returns `503 SMTP_NOT_CONFIGURED`.
  - Always returns `200 { ok: true, message: "If an account exists for that email, a reset link has been sent." }` regardless of whether the email exists, is inactive, or is OAuth-only (anti-enumeration!).
  - When account exists and is active: invalidates prior unused tokens, inserts CSPRNG 32-byte token (SHA-256 hash stored in `password_reset_tokens`, TTL **30 minutes**), sends email asynchronously with `${PUBLIC_URL}/login/reset-password?token=<raw>`.
- **`POST /api/v1/auth/password/reset`** (rate-limited 10/15m per IP):
  - Body: `{ token, new_password }`.
  - Validates `PasswordPolicy` (`PASSWORD_MIN_LENGTH`, default 12).
  - Looks up `password_reset_tokens` where `token_hash = SHA256(token) AND used_at IS NULL AND expires_at > NOW()` (`FOR UPDATE`).
  - Atomically marks `used_at = NOW()`, updates `users.password_hash` (Argon2id), **revokes ALL `user_sessions` and `refresh_tokens`**, clears `LockoutService` for the user's email, and **NEVER disables or modifies `totp_enabled` / `totp_secret_enc`**.
  - Audits `PASSWORD_RESET_COMPLETED` (`HIGH`).
  - On next login, user still must pass their existing 2FA (or enroll if not yet set up).

---

## 8. Mobile Bearer Auth & CORS Policy

- **Config:**
  - `ENABLE_MOBILE_API=true` (default `true`)
  - `MOBILE_ALLOWED_ORIGINS` (default: `capacitor://localhost,http://localhost,https://localhost`)
- **Token Transport:**
  - Mobile requests send `client_type: "mobile"` on `/auth/login`, `/auth/2fa/verify`, `/auth/2fa/confirm`, `/auth/oauth/exchange`, `/auth/qr/exchange`, and `/auth/refresh`.
  - When `client_type == "mobile"` and `ENABLE_MOBILE_API=true`, backend returns `refresh_token` in the JSON `AuthResponse` body (and does **not** rely on browser cookies).
  - `POST /api/v1/auth/refresh` accepts optional JSON body `{ refresh_token, client_type }`, falling back to `nexdrive_refresh` cookie when absent.
  - Refresh token rotation and reuse detection apply identically to mobile sessions!
  - Mobile clients store `access_token` & `refresh_token` strictly in OS secure storage (Android Keystore / iOS Keychain via Capacitor plugin) through `frontend/src/lib/platform.ts`.
- **CORS Policy:**
  - **NEVER** emit `Access-Control-Allow-Origin: *` with credentials.
  - When `ENABLE_MOBILE_API=true` and `Origin` header **exact-matches** an entry in `MOBILE_ALLOWED_ORIGINS`:
    - `Access-Control-Allow-Origin: <echoed exact origin>`
    - `Vary: Origin`
    - `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS`
    - `Access-Control-Allow-Headers: Authorization, Content-Type, X-CSRF-Token, X-Public-Token, If-None-Match`
    - `Access-Control-Expose-Headers: ETag, Retry-After, Content-Disposition`
    - `Access-Control-Max-Age: 600`
    - **No** `Access-Control-Allow-Credentials: true` needed for Bearer-only mobile API!
  - CSRF middleware:
    - Requests carrying `Authorization: Bearer <token>` with **NO** auth cookies (`nexdrive_access`, `__Host-nexdrive_access`, `nexdrive_refresh`, `__Host-nexdrive_refresh`, `nexdrive_pub`, `__Host-nexdrive_pub`) bypass CSRF double-submit **and** Origin rejection strictly when `Origin` is empty OR in `MOBILE_ALLOWED_ORIGINS` (when `ENABLE_MOBILE_API=true`).
    - Browser cookie requests keep full strict `Origin`/`Referer == PUBLIC_URL` + double-submit CSRF checks.
- **Mobile Device Registration:**
  - `POST /api/v1/mobile/devices` (Bearer auth; returns `503` if `!ENABLE_MOBILE_API`): Registers/updates device for current `(user_id, session_id)`.
  - `DELETE /api/v1/mobile/devices/{id}` (Bearer auth): Deletes device owned by current user.

---

## 9. Phase 1 File Ownership Map (Conflict Prevention)

No two agents edit the same file in Phase 1.

| Agent | Exclusively Owned Files | Must NOT Touch |
| --- | --- | --- |
| **`auth-oauth-qr-backend`** | `backend/internal/config/config.go`<br>`backend/internal/auth/{jwt.go,cookies.go,middleware.go}`<br>`backend/internal/security/{csrf.go,audit.go,cors.go}`<br>`backend/internal/models/*`<br>`backend/internal/handlers/{handlers.go,system_auth.go,security_auth.go,capabilities.go,admin_spaces.go,oauth.go,qr_auth.go,browser_sessions.go,password_reset.go,mobile_devices.go}`<br>`backend/internal/mailer/*` (new optional SMTP helper)<br>`backend/cmd/nexdrive/main.go`<br>`backend/internal/**/*_test.go` (auth/security tests)<br>`docker-compose.yml` (add Phase 6 env passthrough ONLY)<br>`.env.example` (add Phase 6 env vars) | `frontend/**`, `mobile/**`, `docs/openapi.yaml`, `000006_*` migrations |
| **`web-auth-frontend`** | `frontend/src/api/client.ts`<br>`frontend/src/types/api.ts`<br>`frontend/src/stores/{authStore.ts,capabilitiesStore.ts}`<br>`frontend/src/pages/{LoginPage.tsx,SetupPage.tsx,SecuritySettingsPage.tsx,OAuthCallbackPage.tsx,ForgotPasswordPage.tsx,ResetPasswordPage.tsx}`<br>`frontend/src/components/auth/*` (QR login panel, OAuth buttons, Account switcher, Mandatory 2FA wizard)<br>`frontend/src/components/layout/AppShell.tsx` (integrate account switcher menu)<br>`frontend/src/App.tsx` (add `/login/oauth-callback`, `/login/forgot-password`, `/login/reset-password`, `/setup-2fa` routes & pass `queryClient` reset helper)<br>`frontend/src/lib/platform.ts` (consume only; do NOT change exported signatures!) | `backend/**`, `mobile/**`, `docker-compose.yml`, `.env.example`, `frontend/src/lib/platform.ts` |
| **`mobile-app-engineer`** | `mobile/**` (Capacitor 6+ Android/iOS project, `capacitor.config.ts`, native manifests, deep links `nexdrive://auth/oauth-callback`, QR scanner UI, biometric lock, multi-server picker, offline cache)<br>`frontend/src/lib/platform-native.ts` (new file registering native adapter via `registerPlatformAdapter()` from `./platform`)<br>`frontend/src/main.tsx` (import & conditionally init native adapter on Capacitor before mounting `<App />`) | `backend/**`, `docker-compose.yml`, `.env.example`, `frontend/src/App.tsx`, `frontend/src/api/client.ts`, `frontend/src/pages/*`, `frontend/src/lib/platform.ts` |

### Shared Touchpoint Rules
1. **`frontend/src/lib/platform.ts`** is **frozen** after Phase 0. `web-auth-frontend` consumes its exported functions; `mobile-app-engineer` calls `registerPlatformAdapter(...)` from a separate file `frontend/src/lib/platform-native.ts`.
2. **`frontend/src/App.tsx`** is owned exclusively by `web-auth-frontend`. `mobile-app-engineer` hooks deep links and native initialization from `frontend/src/main.tsx` / `mobile/**` without editing `App.tsx`.
3. **`docker-compose.yml`** is owned exclusively by `auth-oauth-qr-backend` for adding Phase 6 env passthrough to the `backend` service.

---

## 10. `SetupPage` Bootstrap & Phase 1–5 E2E Compatibility

### 10.1 First-Admin `SetupPage` with `REQUIRE_2FA_ALL_USERS=true`
- When `REQUIRE_2FA_ALL_USERS=true` (default), `POST /api/v1/setup` creates the initial admin user and personal space, then returns **`201 Created`** with `Mandatory2FASetupResponse` (`{ mfa_setup_required: true, setup_token, expires_in: 600, user }`) instead of a full `AuthResponse`.
- `SetupPage.tsx` MUST detect `'mfa_setup_required' in res && res.mfa_setup_required`, store `setup_token` in memory, transition immediately to the Mandatory 2FA Setup wizard (calls `POST /auth/2fa/setup` and `POST /auth/2fa/confirm` with `Authorization: Bearer <setup_token>`), display the 10 one-time recovery codes with acknowledgment checkbox, and then call `setAuth(confirmRes.auth)` and navigate to `/drive`.
- Similarly, first boot with `INITIAL_ADMIN_EMAIL` / `INITIAL_ADMIN_PASSWORD` seeds the admin with `totp_enabled = FALSE`; their first login returns `mfa_setup_required: true` and enters the same Mandatory 2FA wizard.

### 10.2 Existing Phase 1–5 E2E Test Compatibility
The existing test scripts (`tests/e2e-api.mjs`, `tests/e2e-phase2.mjs`, `tests/e2e-security.mjs`, `tests/e2e-office.mjs`, `tests/bench-phase5.mjs`) call `/setup`, `/auth/register`, and `/auth/login` expecting an immediate `access_token` without enrolling TOTP.
- **Production default stays secure:** `REQUIRE_2FA_ALL_USERS=true` by default in `config.go` and `.env.example`.
- **Running legacy Phase 1–5 E2E suites:** Either set `REQUIRE_2FA_ALL_USERS=false` in the test override environment, OR update the test bootstrap helper to detect `mfa_setup_required` and complete TOTP enrollment using the RFC 6238 helper already present in `tests/e2e-security.mjs`.
- **Phase 6 E2E suite:** Must run with **`REQUIRE_2FA_ALL_USERS=true`** to verify hard blocking (`403 MFA_REQUIRED`), `403 MFA_MANDATORY` on disable, OAuth -> mandatory 2FA, QR + Argon2id PIN + SSE closure, multi-account slot isolation, password reset preserving 2FA, and mobile Bearer + CORS behavior.

---

## 11. Environment Variables Reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `REQUIRE_2FA_ALL_USERS` | `true` | Enforces mandatory TOTP 2FA for every user (cannot be disabled via API). |
| `OAUTH_GOOGLE_CLIENT_ID` | `""` | Enables Google OAuth2 provider when paired with secret. |
| `OAUTH_GOOGLE_CLIENT_SECRET` | `""` | Google OAuth2 client secret. |
| `OAUTH_GITHUB_CLIENT_ID` | `""` | Enables GitHub OAuth2 provider when paired with secret. |
| `OAUTH_GITHUB_CLIENT_SECRET` | `""` | GitHub OAuth2 client secret. |
| `OAUTH_AUTO_REGISTER` | `false` | Allows creating new users from unknown OAuth logins (keep `false` on private servers). |
| `OAUTH_LINK_BY_VERIFIED_EMAIL` | `true` | Auto-links OAuth logins to existing local accounts with matching verified email. |
| `OAUTH_ALLOWED_EMAILS` | `""` | Comma-separated allowlist of permitted OAuth email addresses. |
| `OAUTH_ALLOWED_DOMAINS` | `""` | Comma-separated allowlist of permitted OAuth email domains. |
| `QR_LOGIN_ENABLED` | `true` | Enables QR login + 6-digit Security PIN endpoints. |
| `ENABLE_MOBILE_API` | `true` | Enables mobile `refresh_token` body transport, `/mobile/devices`, and Capacitor CORS. |
| `MOBILE_ALLOWED_ORIGINS` | `capacitor://localhost,http://localhost,https://localhost` | Exact-match origin allowlist for mobile CORS (no wildcards). |
| `SMTP_HOST` | `""` | Optional SMTP server host for password reset emails. |
| `SMTP_PORT` | `587` | SMTP server port. |
| `SMTP_USER` | `""` | Optional SMTP username. |
| `SMTP_PASS` | `""` | Optional SMTP password. |
| `SMTP_FROM` | `""` | Sender address (required with `SMTP_HOST` to set `smtp_configured=true`). |
| `SMTP_TLS_MODE` | `starttls` | `starttls` \| `tls` \| `none`. |
