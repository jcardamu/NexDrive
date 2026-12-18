# NexDrive Phase 3 — Security Audit Plan & Frozen Technical Contracts

**Status:** Frozen Phase 0 Architecture & Contract Specification  
**Scope:** Controls 1–6 (Session Lifecycle, Brute-Force/Rate Limiting, 2FA/Password Policy, AppSec/XSS/IDOR/CSRF, Security Audit Logs & Webhooks, Nginx CSP & Docker Hardening)

---

## 1. Executive Inventory of Current Security Gaps (Controls 1–6)

Inspection of the current repository (`backend/internal/{auth,config,database,handlers,jobs,models,permissions,storage}`, `frontend/src/*`, `docker/*`, `docker-compose.yml`, `.env.example`, `docs/{db-schema.sql,openapi.yaml}`) identified the following concrete security gaps:

### Control 1 — Session Lifecycle, Token Rotation, Cookie Security & Sudo Mode
1. **No session family tracking (`user_sessions` missing):** `backend/internal/database/migrations/000001_init.up.sql` only defines `refresh_tokens` (`id, user_id, token_hash, expires_at, revoked_at, user_agent, ip_address, created_at`) without `family_id`, `last_active_at`, `absolute_expires_at`, or `sudo_verified_at`.
2. **Unbounded refresh sliding & missing idle timeout:** `issueTokensTx` (`backend/internal/handlers/system_auth.go`) grants a fresh `30 * 24h` (`RefreshTokenTTL`) on every `POST /api/v1/auth/refresh` rotation, allowing infinite session lifetime without an absolute expiration ceiling (`SESSION_ABSOLUTE_HOURS`) or idle timeout (`SESSION_IDLE_MINUTES`).
3. **Missing session revocation check on access tokens:** `AccessClaims` (`backend/internal/auth/jwt.go`) only embeds `Role`, `Email`, and `Subject`. `Authenticate` (`backend/internal/auth/middleware.go`) only queries `users.is_active`, so revoking a session, changing a password, or detecting token reuse does not invalidate active 15-minute access JWTs until natural expiry. `authorizeUploadSession` (`backend/internal/handlers/uploads.go`) does not check `users.is_active` or session validity either.
4. **No session management or Sudo Mode endpoints:** Users cannot inspect active sessions (`GET /api/v1/auth/sessions`), revoke individual/other sessions (`DELETE /api/v1/auth/sessions/{id}`, `DELETE /api/v1/auth/sessions`), or establish a 10-minute elevated verification window (`POST /api/v1/auth/sudo`) before sensitive actions (password change, 2FA disable/recovery code regeneration).
5. **Password change does not invalidate sibling sessions:** `PatchAuthMe` (`backend/internal/handlers/system_auth.go`) updates `password_hash` in place without revoking other active sessions.
6. **Missing `__Host-` cookie prefix in HTTPS mode:** `backend/internal/auth/cookies.go` hardcodes `nexdrive_access`, `nexdrive_refresh`, and `nexdrive_pub` with sub-paths (`/api`, `/api/v1/auth`, `/api/v1/public`) even when `CookieSecure == true`. Over HTTPS, `__Host-nexdrive_*` cookies (`Path=/`, `Secure=true`, no `Domain`) are required to prevent cookie tossing from subdomains or path-shadowing.

### Control 2 — Brute-Force Protection & Per-Endpoint Rate Limiting
1. **Zero rate limiting across all routes:** `Handler.Router()` (`backend/internal/handlers/handlers.go`) applies no request rate limiting on authentication (`/auth/login`, `/auth/register`, `/auth/refresh`, `/auth/2fa/verify`, `/setup`), public share password checks (`/public/{token}/verify`), or CPU/IO-intensive Phase 2 routes (`/convert`, `/pdf/*`, `/archives/*`).
2. **Unlimited brute-force attempts on login and public shares:** `PostAuthLogin` (`backend/internal/handlers/system_auth.go`) and `VerifyPublicLinkPassword` (`backend/internal/handlers/sharing_public.go`) have no attempt counters or lockout enforcement.
3. **Account status oracle & timing discrepancy on login:** `PostAuthLogin` checks `if !user.IsActive` and returns `ACCOUNT_DISABLED` *before* calling `auth.VerifyPassword`, and skips Argon2id hashing entirely when an email does not exist, leaking account existence/status via response codes and response timing.
4. **Overly permissive default `TRUSTED_PROXIES`:** `docker-compose.yml` and `backend/internal/config/config.go` default `TRUSTED_PROXIES` to all RFC1918 ranges (`10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`) plus loopback; if a non-proxy container or host inside a private subnet reaches backend directly, `X-Forwarded-For` could spoof client IPs for rate limiting/lockout.

### Control 3 — 2FA (TOTP + Recovery Codes), Secret Encryption & Password Policy
1. **No 2FA / TOTP support:** `users` lacks `totp_enabled`, `totp_secret_enc`, `totp_last_used_step`, and `totp_pending_secret_enc`; `user_recovery_codes` does not exist. There is no TOTP replay prevention (`totp_last_used_step`) or login 2FA challenge step.
2. **No encryption key for secrets at rest:** Neither `config.Config` nor `.env.example` defines `APP_ENCRYPTION_KEY` for AES-256-GCM encryption of TOTP secrets (and future sensitive config).
3. **No admin 2FA enforcement or public-link policy controls:** `system_settings` lacks `require_2fa_for_admins`, `require_2fa_for_all`, `public_link_max_ttl_days`, and `public_link_require_password`. `CreateNodePublicLink` / `UpdatePublicLink` allow indefinite expiry and weak 4-char passwords without policy checks.
4. **Weak password policy:** `validateRegistrationFields` (`system_auth.go`), `PatchAuthMe` (`system_auth.go`), `UpdateAdminUser` (`admin_spaces.go`), and `EnsureBootstrap` (`database.go`) only enforce `len >= 8` (and `<= 256`), with no common-password blocklist, email/username similarity check, or character diversity requirements.

### Control 4 — AppSec, Stored XSS, CSRF, IDOR & Upload Hardening
1. **Stored XSS via inline raw file serving:** `storage.ServeFileContent` (`backend/internal/storage/storage.go`) honors `?inline=true` (`nodes.go`, `sharing_public.go`) using the client-supplied `nodes.mime_type` (`uploads.go` trusts `CreateUploadRequest.MimeType`). Uploading `.svg`, `.html`, `.htm`, `.xhtml`, `.xml`, `.js`, `.mjs`, or `.swf` and opening `/api/v1/nodes/{id}/download?inline=true` or `/api/v1/public/{token}/download?inline=true` executes active content in the NexDrive origin because there is no `Content-Security-Policy: default-src 'none'; sandbox;` header and no forced `Content-Disposition: attachment` for dangerous file types/MIMEs.
2. **No CSRF protection on cookie-authenticated endpoints:** `auth.Authenticate`, `PostAuthRefresh`, `PostAuthLogout`, and public-link endpoints accept `nexdrive_access`, `nexdrive_refresh`, and `nexdrive_pub` cookies (`SameSite=Lax`), but perform zero `Origin`/`Referer` validation and zero double-submit CSRF token (`X-CSRF-Token`) verification on `POST`/`PUT`/`PATCH`/`DELETE` mutations.
3. **Missing SVG data-URL sanitization on saved signatures:** `CreateSignature` (`backend/internal/handlers/phase2.go`) accepts `data:image/svg+xml;base64,` and `data:image/svg+xml,` payloads up to 512 KiB without rejecting embedded `<script>` or `on*=` event handler attributes.
4. **Broad internal user enumeration:** `SearchUsers` (`backend/internal/handlers/admin_spaces.go`) lets any authenticated user query `ILIKE '%' || $1 || '%'` with no minimum query-length guard or rate limit.
5. **No malware quarantine metadata:** `nodes` lacks `scan_status` and `quarantined_at` columns to block downloads of quarantined/infected files when optional ClamAV scanning is enabled.

### Control 5 — Security Audit Logs & Webhook Alerting
1. **No structured security audit trail:** Only `activity_logs` exists (`space_id, node_id, actor_id, action, details_json`). Authentication events, lockouts, token reuse detections, 2FA toggles, password changes, permission mutations, admin actions, and mass deletes (`EmptyTrash`, `BatchNodes` delete/trash) are not recorded in an immutable security audit table.
2. **No admin security console endpoints:** No APIs exist for security summary metrics, audit log search/export (`CSV`/`JSON`), active lockout listing, or manual admin unlock.
3. **No real-time alerting:** No asynchronous webhook dispatcher exists for `HIGH`/`CRITICAL` security events (`generic`, `discord`, `ntfy`, `telegram`).

### Control 6 — Nginx CSP & Docker Hardening
1. **Missing Content-Security-Policy in `docker/nginx.conf`:** `nginx.conf` sets `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `Permissions-Policy`, but omits `Content-Security-Policy`. Additionally, `location ^~ /assets/` and `location = /index.html` declare local `add_header` blocks, which in Nginx silently suppresses all server-level `add_header` directives unless explicitly inherited/redeclared.
2. **Unprivileged container & filesystem gaps:**
   - `app-proxy` (`docker/frontend.Dockerfile`, `docker-compose.yml`) runs Nginx as `root` bound to privileged port `80` with a writable rootfs and no `cap_drop: ["ALL"]` or `no-new-privileges:true`.
   - `backend` (`docker/backend.Dockerfile`, `docker-compose.yml`) lacks `cap_drop: ["ALL"]`, `no-new-privileges:true`, `read_only: true` + `tmpfs`, and resource limits.
   - `media-worker` (`docker-compose.yml`) has `no-new-privileges:true` but lacks `cap_drop: ["ALL"]` and `read_only: true` + `tmpfs`.
   - `gotenberg`, `postgres`, and `redis` lack `cap_drop: ["ALL"]` / `no-new-privileges:true` hardening.
   - Optional `clamav` antivirus service (`profiles: ["antivirus"]`) is not yet defined.

---

## 2. Frozen `backend/internal/security` Package Contract

All Phase 3 security primitives live in `package security` (`github.com/nexdrive/backend/internal/security`).  
To guarantee **zero merge conflicts** between parallel Phase 1 workers:
- **`auth-backend` owns:** `crypto.go`, `lockout.go`, `totp.go`, `password_policy.go`
- **`appsec-backend` owns:** `ratelimit.go`, `audit.go`, `webhook.go`, `csrf.go`, `headers.go`

> Note: Keep all exported signatures, error types, and constants below exact. Do not rename exported symbols or alter parameter/return types. Note: `auth-backend` implements `Crypto` (`crypto.go`) while `appsec-backend` implements `RateLimiter`, `AuditLogger`, `WebhookNotifier`, `CSRFMiddleware`, and `ApplySafeFileHeaders` (`ratelimit.go`, `audit.go`, `webhook.go`, `csrf.go`, `headers.go`).

### 2.1 Configuration Extensions (`backend/internal/config/config.go` & `.env.example`)

Add the following fields to `config.Config`:

```go
AppEncryptionKey        string
SessionMaxAgeHours      int           // default: 24 (mandatory daily re-login); env: SESSION_MAX_AGE_HOURS
SessionForceMidnight    bool          // default: false; env: SESSION_FORCE_MIDNIGHT_RESET
SessionIdleTimeoutHours int           // default: 6; env: SESSION_IDLE_TIMEOUT_HOURS
JWTAccessTTLMinutes     int           // default: 15; env: JWT_ACCESS_TTL_MINUTES
LoginMaxAttempts        int           // default: 5; env: LOGIN_MAX_ATTEMPTS
LockoutDurationMinutes  int           // default: 60 (1st tier); env: LOCKOUT_DURATION_MINUTES
PasswordMinLength       int           // default: 12; env: PASSWORD_MIN_LENGTH
Require2FAForAdmins     bool          // default: false (can also be enabled via env or DB system_settings); env: REQUIRE_2FA_FOR_ADMINS
SecurityWebhookURL      string        // env: SECURITY_WEBHOOK_URL
SecurityWebhookFormat   string        // generic|discord|ntfy|telegram; default: generic; env: SECURITY_WEBHOOK_FORMAT
SecurityWebhookToken    string        // optional bearer/bot token; env: SECURITY_WEBHOOK_TOKEN
SecurityWebhookChatID   string        // optional Telegram chat_id; env: SECURITY_WEBHOOK_CHAT_ID
EnableAntivirus         bool          // default: false; env: ENABLE_ANTIVIRUS
ClamAVAddr              string        // default: clamav:3310; env: CLAMAV_ADDR
```

**Daily Session Cap (`absolute_expires_at`) Rules:**
- On login / 2FA verify / setup / register: compute `absExp := now.Add(time.Duration(cfg.SessionMaxAgeHours) * time.Hour)` (default **24h**).
- If `cfg.SessionForceMidnight` is `true`, compute the next local midnight in `cfg.TZ` (`loc`) and cap `absExp` to the earlier of `now + SessionMaxAgeHours` or next midnight.
- Refresh token rotation **NEVER** extends `absolute_expires_at` or changes `family_id`.
- Sliding idle timeout uses `cfg.SessionIdleTimeoutHours` (default **6h**).

**Production startup guard (`config.Load()`):**
- If `IsProduction` (`NEXDRIVE_ENV=production|prod` or `APP_ENV=production|prod`) is `true`:
  - `JWT_SECRET` must be set and `>= 32` characters (already enforced).
  - `APP_ENCRYPTION_KEY` **must** be set and **must** decode/measure to at least 32 bytes (64 hex chars, 32+ raw bytes, or base64 decoding to `>= 32` bytes), and MUST NOT equal a placeholder (`CHANGE_ME*`); otherwise `config.Load()` returns an error and fails startup immediately.
- In non-production mode, if `APP_ENCRYPTION_KEY` is empty, log a `slog.Warn` and derive a deterministic dev fallback key (never for production).

---

### 2.2 `Crypto` (`backend/internal/security/crypto.go`)

```go
package security

import "errors"

var (
	ErrMissingEncryptionKey = errors.New("APP_ENCRYPTION_KEY is required")
	ErrWeakEncryptionKey    = errors.New("APP_ENCRYPTION_KEY must be at least 32 bytes")
	ErrInvalidCiphertext    = errors.New("invalid encrypted payload")
)

type Crypto struct {
	key [32]byte
}

// NewCrypto derives a 32-byte AES-256 key from secret:
//   1. If len(secret) == 64 and valid hex -> decode 32 raw bytes.
//   2. Else if standard or URL base64 decodes to >= 32 bytes -> SHA-256 (or exact 32 bytes if len == 32).
//   3. Else if len(secret) >= 32 -> SHA-256(secret).
//   4. Else -> returns ErrMissingEncryptionKey / ErrWeakEncryptionKey.
func NewCrypto(secret string) (*Crypto, error)

// EncryptAESGCM encrypts plaintext using AES-256-GCM with a 12-byte CSPRNG nonce.
// Output format: "v1:" + base64.RawStdEncoding(nonce || ciphertext || tag).
func (c *Crypto) EncryptAESGCM(plaintext []byte) (string, error)

// DecryptAESGCM decrypts a "v1:..." payload produced by EncryptAESGCM.
func (c *Crypto) DecryptAESGCM(ciphertext string) ([]byte, error)
```

---

### 2.3 `LockoutService` (`backend/internal/security/lockout.go`)

Dual-key Redis lockout protecting **login** (`email` + `ip`) and **public shares** (`token` + `ip`).  
Rules:
- Failure window: `15 * time.Minute` (`5` failed attempts within 15m triggers lockout).
- Tiered escalation within 24h (`lockout_count` stored with 24h TTL):
  - 1st lockout: `baseDuration` (`LOCKOUT_DURATION_MINUTES`, default `60m`)
  - 2nd lockout within 24h: `4 * time.Hour`
  - 3rd+ lockout within 24h: `24 * time.Hour`
- Dual-key semantics:
  - Both per-account (`email`) / per-share (`token`) AND per-IP counters are checked and incremented.
  - Lockout is triggered if either the target identifier (`email` / `token`) OR the client IP exceeds the threshold (IP threshold for login/share may be higher or matched cleanly per spec: 5 attempts / 15m on `(email, ip)` and `(email)` + `(ip)`).
  - Redis key prefix: `nexdrive:lockout:...` so `ListLockouts`, `UnlockUser`, `UnlockIP`, and `UnlockAll` can enumerate and clear active locks cleanly via `SCAN`.

```go
package security

import (
	"context"
	"time"

	"github.com/redis/go-redis/v9"
)

type LockoutStatus struct {
	Locked            bool       `json:"locked"`
	RetryAfterSeconds int        `json:"retry_after_seconds"`
	EscalationCount   int        `json:"escalation_count"`
	FailedAttempts    int        `json:"failed_attempts"`
	LockedUntil       *time.Time `json:"locked_until,omitempty"`
	Reason            string     `json:"reason,omitempty"` // "account" | "ip" | "share"
}

type LockoutRecord struct {
	Scope             string    `json:"scope"`              // "login_user" | "login_ip" | "share_token" | "share_ip"
	Subject           string    `json:"subject"`            // normalized email, IP, or share token
	EscalationCount   int       `json:"escalation_count"`
	RetryAfterSeconds int       `json:"retry_after_seconds"`
	LockedUntil       time.Time `json:"locked_until"`
}

type LockoutService struct {
	rdb          *redis.Client
	baseDuration time.Duration
	maxAttempts  int
	window       time.Duration
}

// NewLockoutService creates a dual-key Redis lockout service.
// Defaults: baseDuration = 60m (from LOCKOUT_DURATION_MINUTES), maxAttempts = 5 (from LOGIN_MAX_ATTEMPTS), window = 15m.
func NewLockoutService(rdb *redis.Client, baseDuration time.Duration, maxAttempts int) *LockoutService

func (s *LockoutService) CheckLogin(ctx context.Context, email, ip string) (LockoutStatus, error)
func (s *LockoutService) RecordLoginFailure(ctx context.Context, email, ip string) (LockoutStatus, error)
func (s *LockoutService) ResetLogin(ctx context.Context, email, ip string) error

func (s *LockoutService) CheckShare(ctx context.Context, token, ip string) (LockoutStatus, error)
func (s *LockoutService) RecordShareFailure(ctx context.Context, token, ip string) (LockoutStatus, error)
func (s *LockoutService) ResetShare(ctx context.Context, token, ip string) error

func (s *LockoutService) ListLockouts(ctx context.Context) ([]LockoutRecord, error)
func (s *LockoutService) UnlockUser(ctx context.Context, email string) (int64, error)
func (s *LockoutService) UnlockIP(ctx context.Context, ip string) (int64, error)
func (s *LockoutService) UnlockAll(ctx context.Context) (int64, error)
```

---

### 2.4 `RateLimiter` (`backend/internal/security/ratelimit.go`)

Redis-backed per-endpoint sliding/fixed-window limiter + Chi middleware helper.
- Fail-open with `slog.Warn` only if Redis is transiently unreachable, or deterministic fixed/sliding counter with atomic Lua/pipeline `INCR` + `EXPIRE`.
- Returns standard `429 Too Many Requests` JSON `ErrorEnvelope` (`code: "RATE_LIMITED"`) with `Retry-After` and `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` headers.

```go
package security

import (
	"context"
	"net/http"
	"time"

	"github.com/redis/go-redis/v9"
)

type RateLimiter struct {
	rdb *redis.Client
}

func NewRateLimiter(rdb *redis.Client) *RateLimiter

// Allow checks and increments the counter for (bucket, key) within window.
// Returns (allowed, retryAfterSec, err).
func (rl *RateLimiter) Allow(ctx context.Context, bucket, key string, limit int, window time.Duration) (allowed bool, retryAfterSec int, err error)

// Middleware returns a Chi-compatible HTTP middleware enforcing limit requests per window
// keyed by keyFn(r) (if keyFn is nil, defaults to client IP).
func (rl *RateLimiter) Middleware(bucket string, limit int, window time.Duration, keyFn func(*http.Request) string) func(http.Handler) http.Handler
```

**Required Endpoint Rate Limit Matrix:**

| Route / Group | Bucket Name | Key | Limit / Window |
|---|---|---|---|
| `POST /api/v1/auth/login` | `auth_login` | Client IP | 15 req / 1m |
| `POST /api/v1/auth/2fa/verify` | `auth_2fa` | Client IP | 10 req / 1m |
| `POST /api/v1/auth/refresh` | `auth_refresh` | Client IP | 30 req / 1m |
| `POST /api/v1/auth/register` | `auth_register` | Client IP | 10 req / 15m |
| `POST /api/v1/setup` | `system_setup` | Client IP | 10 req / 15m |
| `POST /api/v1/public/{token}/verify` | `public_verify` | Client IP + token | 10 req / 1m |
| `POST /api/v1/convert` | `heavy_convert` | User ID (fallback IP) | 20 req / 1m |
| `POST /api/v1/pdf/*` | `heavy_pdf` | User ID (fallback IP) | 20 req / 1m |
| `POST /api/v1/archives/*` | `heavy_archives` | User ID (fallback IP) | 15 req / 1m |

---

### 2.5 `AuditLogger` & `WebhookNotifier` (`backend/internal/security/audit.go`, `webhook.go`)

```go
package security

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Severity string

const (
	SeverityInfo     Severity = "INFO"
	SeverityLow      Severity = "LOW"
	SeverityMedium   Severity = "MEDIUM"
	SeverityHigh     Severity = "HIGH"
	SeverityCritical Severity = "CRITICAL"
)

const (
	EventLoginSuccess       = "LOGIN_SUCCESS"
	EventLoginFailed        = "LOGIN_FAILED"
	EventAccountLocked      = "ACCOUNT_LOCKED"
	EventAccountUnlocked    = "ACCOUNT_UNLOCKED"
	EventSessionRevoked     = "SESSION_REVOKED"
	EventTokenReuseDetected = "TOKEN_REUSE_DETECTED"
	Event2FAEnabled         = "2FA_ENABLED"
	Event2FADisabled        = "2FA_DISABLED"
	EventPasswordChanged    = "PASSWORD_CHANGED"
	EventPublicShareCreated = "PUBLIC_SHARE_CREATED"
	EventPublicShareLocked  = "PUBLIC_SHARE_LOCKED"
	EventPermissionChanged  = "PERMISSION_CHANGED"
	EventAdminAction        = "ADMIN_ACTION"
	EventMassDelete         = "MASS_DELETE"
)

type AuditEvent struct {
	ID             uuid.UUID      `json:"id"`
	Timestamp      time.Time      `json:"timestamp"`
	Severity       Severity       `json:"severity"`
	EventType      string         `json:"event_type"`
	ActorUserID    *uuid.UUID     `json:"actor_user_id"`
	TargetResource string         `json:"target_resource"`
	IPAddress      string         `json:"ip_address"`
	UserAgent      string         `json:"user_agent"`
	Metadata       map[string]any `json:"metadata"`
}

type WebhookConfig struct {
	URL    string
	Type   string // "generic" | "discord" | "ntfy" | "telegram"
	Token  string
	ChatID string
}

type WebhookNotifier struct {
	cfg    WebhookConfig
	client *http.Client
	ch     chan AuditEvent
}

func NewWebhookNotifier(cfg WebhookConfig) *WebhookNotifier

// Notify enqueues evt non-blockingly for HIGH/CRITICAL events (drops with warning if buffer full).
func (w *WebhookNotifier) Notify(evt AuditEvent)

// Run drains the async notification queue until ctx is cancelled.
func (w *WebhookNotifier) Run(ctx context.Context)

type AuditLogger struct {
	pool     *pgxpool.Pool
	notifier *WebhookNotifier
}

func NewAuditLogger(pool *pgxpool.Pool, notifier *WebhookNotifier) *AuditLogger

// Log persists evt into security_audit_logs and triggers WebhookNotifier when Severity is HIGH or CRITICAL.
func (a *AuditLogger) Log(ctx context.Context, evt AuditEvent) error
```

**Event Severity Mapping & Trigger Rules:**
- `INFO`: `LOGIN_SUCCESS`, `PUBLIC_SHARE_CREATED`
- `LOW`: `SESSION_REVOKED`, `ACCOUNT_UNLOCKED`
- `MEDIUM`: `LOGIN_FAILED`, `2FA_ENABLED`, `PASSWORD_CHANGED`, `PERMISSION_CHANGED`, `ADMIN_ACTION`
- `HIGH`: `ACCOUNT_LOCKED`, `PUBLIC_SHARE_LOCKED`, `2FA_DISABLED`, `MASS_DELETE`
- `CRITICAL`: `TOKEN_REUSE_DETECTED`

---

### 2.6 `TOTPService` (`backend/internal/security/totp.go`)

RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30-second step, `±1` step clock skew tolerance) + 10 recovery codes (`XXXX-XXXX` alphanumeric, SHA-256 or Argon2id hashed per row in `user_recovery_codes`).
- Returns exact matched time-step (`int64`) so caller can atomically persist `users.totp_last_used_step` (`WHERE totp_last_used_step IS NULL OR totp_last_used_step < $step`) to **prevent replay attacks** within the same 30s window.

```go
package security

type TOTPService struct {
	issuer string
}

func NewTOTPService(issuer string) *TOTPService

// GenerateSecret returns a base32-encoded 20-byte CSPRNG secret.
func (t *TOTPService) GenerateSecret() (string, error)

// ProvisionURI builds a standard otpauth://totp/<issuer>:<email>?secret=...&issuer=...&algorithm=SHA1&digits=6&period=30 URI.
func (t *TOTPService) ProvisionURI(email, secret string) string

// VerifyCode validates a 6-digit TOTP code against secret within +/-1 step (30s period).
// If valid and step > lastUsedStep (when lastUsedStep > 0), returns (true, matchedStep, nil).
// If valid code matches an already-consumed step (<= lastUsedStep), returns (false, 0, nil).
func (t *TOTPService) VerifyCode(secret, code string, lastUsedStep int64) (valid bool, matchedStep int64, err error)

// GenerateRecoveryCodes generates count (default 10) single-use recovery codes (e.g. "ABCD-EFGH-JKLM").
// Returns plaintextCodes (shown once to user) and sha256Hashes (stored in user_recovery_codes).
func (t *TOTPService) GenerateRecoveryCodes(count int) (plaintextCodes []string, hashes []string, err error)

// NormalizeRecoveryCode normalizes user input (uppercase, strips dashes/spaces) and returns its SHA-256 hex digest.
func (t *TOTPService) HashRecoveryCode(code string) string
```

---

### 2.7 `PasswordPolicy` (`backend/internal/security/password_policy.go`)

```go
package security

import "errors"

var (
	ErrPasswordTooShort     = errors.New("password does not meet minimum length requirement")
	ErrPasswordTooLong      = errors.New("password exceeds maximum length of 256 characters")
	ErrPasswordTooCommon    = errors.New("password is in the common passwords blocklist")
	ErrPasswordMatchesUser  = errors.New("password must not contain your email or username")
	ErrPasswordLowDiversity = errors.New("password must include at least 3 character classes (uppercase, lowercase, digit, symbol)")
)

type PasswordPolicy struct {
	defaultMinLength int
}

func NewPasswordPolicy(defaultMinLength int) *PasswordPolicy

// Validate checks password against:
//   - minLength (if <= 0, uses defaultMinLength, which defaults to 12) and max 256
//   - Embedded top-1000 common passwords blocklist (case-insensitive)
//   - Substring match against email local-part, full email, or name tokens (>= 3 chars)
//   - Character diversity: >= 3 of {lowercase, uppercase, digit, symbol}
func (p *PasswordPolicy) Validate(password, email, name string, minLength int) error
```

---

### 2.8 `CSRFMiddleware` & Cookie Naming Rules (`backend/internal/security/csrf.go` & `backend/internal/auth/cookies.go`)

**Cookie Naming Rules (`auth/cookies.go`):**

| Purpose | HTTP (`CookieSecure == false`) | HTTPS (`CookieSecure == true`) | Attributes |
|---|---|---|---|
| Access Token | `nexdrive_access` (`Path=/api`) | `__Host-nexdrive_access` (`Path=/`) | `HttpOnly: true`, `SameSite: Lax`, `Secure: CookieSecure`, no `Domain` |
| Refresh Token | `nexdrive_refresh` (`Path=/api/v1/auth`) | `__Host-nexdrive_refresh` (`Path=/`) | `HttpOnly: true`, `SameSite: Lax`, `Secure: CookieSecure`, no `Domain` |
| Public Link Token | `nexdrive_pub` (`Path=/api/v1/public`) | `__Host-nexdrive_pub` (`Path=/`) | `HttpOnly: true`, `SameSite: Lax`, `Secure: CookieSecure`, no `Domain` |
| CSRF Token | `nexdrive_csrf` (`Path=/`) | `__Host-nexdrive_csrf` (`Path=/`) | `HttpOnly: false`, `SameSite: Lax`, `Secure: CookieSecure`, no `Domain` |

Helpers to expose in `backend/internal/auth/cookies.go`:
- `AccessCookieNameFor(secure bool) string`
- `RefreshCookieNameFor(secure bool) string`
- `PublicCookieNameFor(secure bool) string`
- `CSRFCookieNameFor(secure bool) string`
- `ExtractRefreshToken(r *http.Request) string` (checks `__Host-nexdrive_refresh` and `nexdrive_refresh`)
- `SetCSRFCookie(w http.ResponseWriter, token string, secure bool)`
- `ClearAuthCookies(w http.ResponseWriter, secure bool)` (expires both standard and `__Host-` variants cleanly)

**CSRF Middleware Signature (`backend/internal/security/csrf.go`):**

```go
package security

import "net/http"

type CSRFConfig struct {
	PublicURL    string
	CookieSecure bool
}

// CSRFMiddleware enforces Origin/Referer verification against PublicURL (when present)
// and Double-Submit Cookie (nexdrive_csrf / __Host-nexdrive_csrf == X-CSRF-Token)
// on unsafe methods (POST, PUT, PATCH, DELETE):
//   - Allows pure "Authorization: Bearer <token>" requests when NO auth cookies are attached.
//   - Exempts bootstrap/pre-session paths from pre-existing CSRF cookie check:
//       /api/v1/setup, /api/v1/auth/login, /api/v1/auth/register,
//       /api/v1/auth/2fa/verify, /api/v1/public/{token}/verify
//     (Origin/Referer check still applies if Origin/Referer header is present on those routes).
//   - Issues/refreshes a CSRF cookie if missing on safe GET requests or via GET /api/v1/auth/csrf.
func CSRFMiddleware(cfg CSRFConfig) func(http.Handler) http.Handler

// GenerateCSRFToken returns a 32-byte base64url CSPRNG token.
func GenerateCSRFToken() (string, error)
```

---

### 2.9 `SafeFileHeaders` (`backend/internal/security/headers.go`)

Stored XSS defense for raw file downloads/inline previews (`DownloadNode`, `DownloadNodeVersion`, `DownloadPublicLink`, `GetNodeThumbnail`, `GetPublicLinkThumbnail`):

```go
package security

import "net/http"

// IsDangerousInlineFile reports whether filename extension or mimeType can execute scripts
// or active content in a browser (svg, html, htm, xhtml, xml, js, mjs, swf, or matching MIME).
func IsDangerousInlineFile(filename, mimeType string) bool

// ApplySafeFileHeaders sets:
//   - X-Content-Type-Options: nosniff
//   - Content-Security-Policy: default-src 'none'; sandbox;
// and returns effectiveInline = false whenever IsDangerousInlineFile(filename, mimeType) is true,
// forcing Content-Disposition: attachment even if ?inline=true was requested.
// Preserves caller's Cache-Control (e.g. "no-cache" and ?v= version cache busting).
func ApplySafeFileHeaders(w http.ResponseWriter, filename, mimeType string, requestedInline bool) (effectiveInline bool)
```

Additionally, `storage.ServeFileContent` (`backend/internal/storage/storage.go`) must call `security.ApplySafeFileHeaders(w, filename, mimeType, inline)` before writing `Content-Disposition` and `http.ServeContent`.

---

### 2.10 Session Lifecycle & Sudo Mode Contracts (`auth` & `handlers`)

1. **JWT `AccessClaims` (`backend/internal/auth/jwt.go`):**
   - Add `SessionID string` (`json:"sid"`) to `AccessClaims`.
   - `GenerateAccessToken(userID, sessionID uuid.UUID, role, email string) (string, error)` (or add `GenerateAccessTokenWithSession` while keeping compatibility if tests exist).
   - Add `ChallengeToken` (short-lived 5-minute HS256 JWT with `typ: "2fa_challenge"`, `sub: userID`, `rem_step` metadata) for `POST /api/v1/auth/login` -> `POST /api/v1/auth/2fa/verify`.
2. **`auth.Authenticate` (`backend/internal/auth/middleware.go`):**
   - Validate JWT signature and `sid`.
   - Query `users` AND `user_sessions` (for `sid`): verify `users.is_active = TRUE`, `user_sessions.revoked_at IS NULL`, `user_sessions.absolute_expires_at > NOW()`, and `user_sessions.last_active_at + (SessionIdleTimeoutHours * time.Hour) > NOW()`.
   - Update `last_active_at` (throttled e.g. every 60s to avoid hot-row writes on every thumbnail GET) and attach `SessionID` to `AuthUser`.
3. **Refresh Rotation & Reuse Detection (`POST /api/v1/auth/refresh`):**
   - `issueTokensTx` creates BOTH the `user_sessions` row (`id = sessionID`, `family_id = familyID`, `refresh_token_hash`, `absolute_expires_at`) AND an entry in `refresh_tokens` (`token_hash`, `session_id`, `family_id`, `expires_at = absolute_expires_at`, `revoked_at = NULL`).
   - On `/auth/refresh`: lookup `refresh_tokens` by `token_hash` (`FOR UPDATE`).
   - If `refresh_tokens.revoked_at IS NOT NULL`: **Token Reuse Detected!** Immediately revoke the entire `family_id` (both `user_sessions` and `refresh_tokens`), log `CRITICAL` `TOKEN_REUSE_DETECTED`, trigger webhook, clear cookies, and return `401 TOKEN_REUSE_DETECTED`.
   - Load the associated `user_sessions` row (`FOR UPDATE`): verify `revoked_at IS NULL`, `NOW() < absolute_expires_at`, and `NOW() < last_active_at + (SessionIdleTimeoutHours * time.Hour)`. If expired/revoked, mark both revoked and return `401 SESSION_EXPIRED`.
   - On valid rotation: mark the old `refresh_tokens` row `revoked_at = NOW()`, insert a new `refresh_tokens` row preserving `session_id`, `family_id`, and `expires_at = session.absolute_expires_at`, and update `user_sessions` (`refresh_token_hash = newHash, last_active_at = NOW(), ip_address, user_agent`). Never extend `absolute_expires_at`.
4. **Sudo Mode (`POST /api/v1/auth/sudo`):**
   - Requires authenticated session (`sid`).
   - Accepts `{ password?: string, totp_code?: string }`: verifies password (or TOTP if user has 2FA enabled and provides `totp_code`).
   - Sets `user_sessions.sudo_verified_at = NOW()` and returns `{ sudo_expires_at, expires_in: 600 }`.
   - Sensitive endpoints (`POST /api/v1/auth/password`, `POST /api/v1/auth/2fa/disable`, `POST /api/v1/auth/2fa/recovery-codes/regenerate`) require `sudo_verified_at >= NOW() - INTERVAL '10 minutes'`, returning `403 SUDO_REQUIRED` otherwise.

---

## 3. Exact Nginx Content-Security-Policy (`docker/nginx.conf`)

Frozen CSP header value for SPA HTML/assets (compatible with PDF.js `pdf.worker.min.mjs`, Fabric.js, Quick Image Studio canvas/blobs, Tailwind, `<img src="data:...">` / `blob:`, and `<video>`/`<audio>` `blob:` or `/api/` streams):

```nginx
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'
```

**Critical Nginx Directives & Inheritance Rules:**
1. **`add_header` inheritance trap:** In Nginx, any `location` block that contains its own `add_header` (such as `location ^~ /assets/` for `Cache-Control` and `location = /index.html` for `no-store`) **discards** all `add_header` directives from the parent `server` block. Therefore, use a shared snippet `/etc/nginx/conf.d/security-headers.inc` (or repeat all security headers including `Content-Security-Policy` inside `server`, `location ^~ /assets/`, and `location = /index.html`).
2. **Do NOT apply SPA CSP to `/api/` or `/tus/`:** In `location ^~ /api/` and `location ^~ /tus/`, do **not** add `Content-Security-Policy` in Nginx so that Go backend responses (specifically `default-src 'none'; sandbox;` on `/api/v1/nodes/{id}/download` and `/api/v1/public/{token}/download`) are preserved verbatim without duplicate/conflicting `Content-Security-Policy` headers.
3. **Update `X-Frame-Options`:** Change `X-Frame-Options "SAMEORIGIN"` to `X-Frame-Options "DENY"` (aligning with `frame-ancestors 'none'`).
4. **Unprivileged port `8080`:** `app-proxy` Nginx listens on `8080` (`listen 8080;`) instead of `80` so it runs entirely as non-root.

---

## 4. Docker Hardening Matrix

| Service | User / UID | Internal Port | `no-new-privileges` | `cap_drop` | `read_only` | `tmpfs` / Writable Mounts | Resource Limits & Profile |
|---|---|---|---|---|---|---|---|
| `app-proxy` | `nginx` (`101:101` or `1000:1000`) | `8080` (`${APP_PORT:-8080}:8080`) | `true` | `["ALL"]` | `true` | `/var/cache/nginx:uid=101,gid=101,mode=0755`, `/var/run:uid=101,gid=101,mode=0755`, `/tmp:uid=101,gid=101,mode=1777` | `mem_limit: 256m`, `cpus: 0.5` |
| `backend` | `nexdrive` (`1000:1000`) | `8080` (internal only) | `true` | `["ALL"]` | `true` | `/tmp:uid=1000,gid=1000,mode=1777`; volumes `/data/storage`, `/data/thumbnails`, `/data/uploads` | `mem_limit: 1024m`, `cpus: 1.5` |
| `media-worker` | `nexdrive` (`1000:1000`) | `8081` (health only) | `true` | `["ALL"]` | `true` | `/tmp:uid=1000,gid=1000,mode=1777`; volume `nexdrive_worker_tmp:/tmp/nexdrive-jobs` + `/data/*` | `mem_limit: 2048m`, `cpus: 2.0` |
| `gotenberg` | upstream non-root | `3000` (internal only) | `true` | `["ALL"]` | — | `/tmp` | `mem_limit: 1536m`, `cpus: 1.5` |
| `postgres` | `postgres` | `5432` (internal only) | `true` | `["ALL"]` (or minimal `CHOWN/DAC_OVERRIDE/SETUID/SETGID` if entrypoint needs it; prefer explicit `user:` or `cap_drop: ["ALL"]` + `cap_add: ["CHOWN","SETUID","SETGID","DAC_OVERRIDE"]`) | — | `./data/postgres:/var/lib/postgresql/data` | `mem_limit: 1024m`, `cpus: 1.0` |
| `redis` | `redis` | `6379` (internal only) | `true` | `["ALL"]` (with `cap_add: ["SETUID","SETGID"]` if entrypoint drops privs, else `user: redis`) | — | `nexdrive_redis_data` or `/data` | `mem_limit: 512m`, `cpus: 0.5` |
| `clamav` | `clamav` | `3310` (internal only) | `true` | `["ALL"]` | — | `nexdrive_clamav_db:/var/lib/clamav` | `profiles: ["antivirus"]`, `mem_limit: 2048m`, `cpus: 1.0` |

**Dockerfile Requirements:**
- `docker/frontend.Dockerfile`: `EXPOSE 8080`, healthcheck against `http://127.0.0.1:8080/healthz`, `chown` nginx cache/run/pid directories and `USER nginx` (no root process).
- `docker/backend.Dockerfile`: Ensure `USER nexdrive` can run directly when `read_only: true` is active (`entrypoint.sh` must not fail on `chown` if already running as UID `1000` and directories are writable).
- `docker/worker.Dockerfile`: Ensure `worker-entrypoint.sh` works cleanly when running as non-root `nexdrive` with `read_only: true` and `tmpfs: /tmp`.

---

## 5. Phase 3 Schema & OpenAPI Additions Summary

- **SQL Migration:** `backend/internal/database/migrations/000003_phase3_security.{up,down}.sql` + canonical `docs/db-schema.sql`:
  - New tables: `user_sessions`, `user_recovery_codes`, `security_audit_logs`.
  - Altered tables: `users` (TOTP columns), `system_settings` (2FA & public-link policies), `nodes` (`scan_status`, `quarantined_at`).
  - Existing `000001_*` and `000002_*` migrations remain untouched.
- **OpenAPI (`docs/openapi.yaml`):**
  - Extended `AuthResponse`, `User`, `SystemSettings`, `UpdateSystemSettingsRequest`.
  - New endpoints for 2FA (`/auth/2fa/{verify,setup,confirm,disable,recovery-codes/regenerate}`), session & sudo management (`/auth/sessions`, `/auth/sessions/{id}`, `/auth/sudo`, `/auth/password`, `/auth/csrf`), and admin security console (`/admin/security/summary`, `/admin/security/audit-logs`, `/admin/security/audit-logs/export`, `/admin/security/lockouts`, `/admin/security/unlock`).
