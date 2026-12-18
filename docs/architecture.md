# NexDrive System Architecture

NexDrive is a fast, lightweight, self-hosted cloud drive and file-collaboration platform (inspired by OpenCloud and Google Drive). It is designed for single-binary/low-footprint self-hosting with strong security boundaries, O(1)-RAM chunked file transfers, zero-copy range streaming, and clean Phase 2 extensibility.

---

## 1. Monorepo Layout

```text
NexDrive/
├── docs/
│   ├── architecture.md       # System architecture, storage, auth, permissions, env reference
│   ├── db-schema.sql         # Canonical PostgreSQL 16 DDL
│   ├── openapi.yaml          # Single source of truth OpenAPI 3.1.0 API contract
│   └── plugins.md            # Phase 2 frontend FilePlugin & backend FileProcessor guide
├── backend/                  # Go 1.23 API + Asynq worker binary (github.com/nexdrive/backend)
│   ├── cmd/
│   │   └── nexdrive/
│   │       └── main.go       # Entrypoint supporting MODE=all|api|worker
│   ├── internal/
│   │   ├── config/           # Env parsing & derived settings (COOKIE_SECURE, DSNs)
│   │   ├── database/         # pgxpool setup & embedded golang-migrate runner
│   │   │   └── migrations/   # //go:embed *.sql (000001_init.up.sql / .down.sql)
│   │   ├── auth/             # Argon2id, HS256 JWT, refresh token rotation, cookies, middleware
│   │   ├── storage/          # Local filesystem store (UUID-keyed files, WriteAt chunks, thumbnails)
│   │   ├── permissions/      # Centralized RBAC & ACL evaluation (spaces, node_shares, public_links)
│   │   ├── handlers/         # Chi v5 HTTP handlers (system, auth, admin, spaces, nodes, uploads, shares, public, jobs, sse)
│   │   ├── jobs/             # FileProcessor registry, Asynq client/server, thumbnail & purge tasks
│   │   ├── events/           # Redis Pub/Sub publisher & SSE hub
│   │   └── models/           # Domain structs & OpenAPI DTOs
│   ├── go.mod
│   └── go.sum
├── frontend/                 # React 18 + TypeScript + Vite + Tailwind + TanStack Query
│   ├── src/
│   │   ├── api/              # OpenAPI-generated types (openapi-typescript) & fetch client
│   │   ├── components/       # UI primitives, file browser, previewers, upload manager, modals
│   │   ├── pages/            # Setup, Login/Register, Drive, Shared, Trash, PublicShare, Admin
│   │   ├── plugins/          # Phase 2 FilePlugin registry & built-in/example plugins
│   │   └── hooks/            # Auth, SSE live sync, chunked/folder upload queue
│   ├── package.json
│   └── vite.config.ts
├── docker/
│   ├── backend.Dockerfile    # Multi-stage Go 1.23 (CGO_ENABLED=0) -> Alpine + cwebp + poppler-utils
│   ├── frontend.Dockerfile   # Multi-stage Node build -> Nginx static + reverse proxy
│   └── nginx.conf            # Reverse proxy (/api/ -> backend, SSE buffering off, large chunk limits, SPA fallback)
├── tests/                    # Integration & E2E verification suite (API contract, auth, chunked upload, permissions)
├── docker-compose.yml        # Postgres 16, Redis 7, backend (MODE=all), frontend/nginx, optional converter sidecar
├── .env.example              # Documented environment template
├── Makefile                  # Dev, build, test, lint, openapi-ts, docker shortcuts
└── README.md                 # Quickstart & operations guide
```

---

## 2. Technology Stack

### 2.1 Backend (`github.com/nexdrive/backend`)
- **Language**: Go **1.23**, compiled with `CGO_ENABLED=0` for a static Linux binary.
- **HTTP Router**: **Chi v5** (`github.com/go-chi/chi/v5`) over standard `net/http`.
  - Direct access to `http.ResponseWriter` and `*http.Request` enables:
    - Zero-copy **HTTP Range** streaming (`206 Partial Content`, seeking in `<video>`/`<audio>`, resume downloads) via `http.ServeContent`.
    - Streaming multi-file **ZIP downloads** via `archive/zip` writing directly to `http.ResponseWriter` (no temp ZIP file on disk, O(1) RAM).
    - **Server-Sent Events (SSE)** via `http.Flusher` with proxy-safe `X-Accel-Buffering: no`.
    - **Low-RAM chunked writes** via `*os.File.WriteAt` with bounded request body reads (`http.MaxBytesReader`).
- **Database**: **PostgreSQL 16** via **`pgx/v5`** (`github.com/jackc/pgx/v5/pgxpool`).
- **Migrations**: **`golang-migrate/migrate/v4`** using `source/iofs` + `//go:embed migrations/*.sql` and `database/pgx/v5`. Migrations run automatically on startup (before serving traffic).
- **Queue & Pub/Sub**: **Redis 7** + **Asynq** (`github.com/hibiken/asynq`) for durable background jobs (thumbnail generation, trash auto-purge, expired upload cleanup, extensible `FileProcessor` tasks) + `github.com/redis/go-redis/v9` Pub/Sub for real-time SSE event fan-out.
- **Execution Modes (`MODE`)**:
  - `all` (default): runs HTTP API server, Asynq worker server, and periodic Asynq scheduler in one process.
  - `api`: runs only the HTTP API server (enqueues jobs to Redis/Asynq, subscribes to Redis Pub/Sub for SSE).
  - `worker`: runs only the Asynq worker and periodic scheduler (publishes events to Redis Pub/Sub).

### 2.2 Frontend & Edge Proxy
- **Frontend**: React 18+, TypeScript, Vite, Tailwind CSS, TanStack Query, `openapi-typescript` generated types from `docs/openapi.yaml`.
- **Nginx (`docker/nginx.conf`)**:
  - Serves compiled frontend static assets (`try_files $uri $uri/ /index.html`).
  - Proxies `/api/` to `backend:${APP_PORT}` with:
    - `client_max_body_size` sized generously above `MAX_UPLOAD_CHUNK_MB` (e.g., `64m`) so chunked `PUT` requests are never rejected by Nginx.
    - `proxy_buffering off` and `proxy_request_buffering off` for streaming uploads, downloads, ZIPs, and SSE (`/api/v1/events`).
    - `proxy_read_timeout 3600s` for long-lived SSE connections and large ZIP streams.
    - Standard forwarding headers (`X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`, `Host`).

---

## 3. Authentication & Security Model

### 3.1 Password Hashing
- **Argon2id** (`golang.org/x/crypto/argon2`) encoded in standard PHC string format:
  - `$argon2id$v=19$m=65536,t=3,p=2$<base64-salt>$<base64-hash>`
  - Parameters: Memory `64 MiB` (`65536` KiB), Iterations `t=3`, Parallelism `p=2`, Salt `16` bytes (`crypto/rand`), Key length `32` bytes.
  - Constant-time comparison (`crypto/subtle.ConstantTimeCompare`) on verification.
- Applied identically to user passwords and optional `public_links.password_hash`.

### 3.2 Tokens & Dual Cookie/Bearer Transport
NexDrive issues two credentials on `POST /api/v1/setup`, `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, and `POST /api/v1/auth/refresh`:
1. **Access Token (JWT HS256)**:
   - Signed with `JWT_SECRET` (minimum 32 bytes recommended; fails startup if empty or weak in production).
   - TTL: **15 minutes** (`900` seconds).
   - Claims: `sub` (user UUID), `role` (`admin` | `user`), `email`, `iat`, `exp`, `iss: "nexdrive"`.
   - Delivered in **both**:
     - JSON response body (`access_token`, `token_type: "Bearer"`, `expires_in: 900`) for API clients, mobile/CLI tools, automated tests, and `Authorization: Bearer <token>` headers.
     - Cookie `nexdrive_access`: `HttpOnly=true`, `SameSite=Lax`, `Path=/api`, `MaxAge=900`, `Secure=<COOKIE_SECURE>`.
2. **Refresh Token (Opaque Rotating Token)**:
   - 32 cryptographically random bytes encoded as `base64url` (no padding).
   - Stored in `refresh_tokens` as `SHA-256(token)` hex digest alongside `expires_at` (30 days), `user_agent`, `ip_address`.
   - Delivered via cookie `nexdrive_refresh`: `HttpOnly=true`, `SameSite=Lax`, `Path=/api/v1/auth`, `MaxAge=2592000`, `Secure=<COOKIE_SECURE>`.
   - **Rotation & Reuse Detection**: Every `POST /api/v1/auth/refresh` atomically revokes the presented refresh token (`revoked_at = NOW()`) and issues a new pair. If a previously revoked token is presented again, all active refresh tokens for that user are immediately revoked and `401 TOKEN_REUSE_DETECTED` is returned.

### 3.3 Why Dual Delivery (`Cookie` + `Bearer`)?
Browser native tags (`<img src="/api/v1/nodes/.../thumbnail">`, `<video src="/api/v1/nodes/.../download?inline=true">`, `<a href="...">`, and `new EventSource('/api/v1/events')`) cannot attach `Authorization: Bearer` headers. Scoping `nexdrive_access` to `Path=/api` with `HttpOnly` + `SameSite=Lax` allows native browser streaming, seeking, thumbnails, and SSE behind Nginx while protecting the token from XSS (`HttpOnly`) and CSRF on cross-site mutations (`SameSite=Lax`). Meanwhile, `Authorization: Bearer <token>` is checked first (if present) or falls back to `nexdrive_access`, ensuring full compatibility with REST/CLI clients.

### 3.4 Public Link Password Session
When a `public_links` record has a `password_hash`, `POST /api/v1/public/{token}/verify` verifies the password via Argon2id and issues a short-lived signed HS256 JWT (`typ: "public_link"`, `link_id`, `token`, TTL 4 hours):
- Returned in JSON (`public_token`, `expires_in`) **and** set as cookie `nexdrive_pub` (`HttpOnly=true`, `SameSite=Lax`, `Path=/api/v1/public`, `Secure=<COOKIE_SECURE>`).
- Accepted via `nexdrive_pub` cookie (for `<video>`, `<img>`, download links) or `X-Public-Token` / `Authorization: Bearer` header.

### 3.5 `COOKIE_SECURE` Derivation & Trusted Proxies
- `COOKIE_SECURE`:
  - If explicitly set (`true` or `false`), use that boolean value.
  - Otherwise, auto-derived: `true` if `PUBLIC_URL` starts with `https://` (case-insensitive), else `false` (allowing local `http://localhost` / LAN HTTP setups to work out of the box without silent cookie drops).
- `TRUSTED_PROXIES`: Comma-separated CIDR list (default `127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`) used by middleware to safely extract client IP from `X-Forwarded-For` / `X-Real-IP`.

### 3.6 Initial Setup & Registration
- On first boot, `system_settings` singleton row is initialized (`registration_open = false` by default).
- If `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD` are set and `users` table is empty, startup seeds the initial `admin` user + their personal space automatically.
- Otherwise, `GET /api/v1/system/status` reports `needs_setup: true` (when `COUNT(*) FROM users == 0`) so the frontend presents the `/setup` wizard, which calls `POST /api/v1/setup` (only succeeds when zero users exist; returns `409 SETUP_ALREADY_COMPLETED` afterward).

---

## 4. Physical Storage Layout

Active files and folders are stored on disk using a **human-readable POSIX hierarchy** (like Nextcloud / OpenCloud) so users can browse, verify, and back up their files directly on the host filesystem (e.g., via WinSCP or Proxmox bind mounts) without depending on the database to locate filenames. Historical versions and soft-deleted files are kept cleanly separated under `.versions/` and `.trash/`.

```text
/data/
├── storage/
│   ├── users/
│   │   └── {sanitized_email}/             # Personal Space root
│   │       └── {Folder}/{Subfolder}/{file}
│   ├── spaces/
│   │   └── {space_slug}/                  # Shared Space root
│   │       └── {Folder}/{file}
│   ├── .versions/
│   │   └── {space_id}/{node_id}/v{num}_{version_id}_{filename}
│   └── .trash/
│       └── {space_id}/{node_id}/{version_id}_{filename}
├── uploads/
│   └── {upload_id}                        # Temporary chunk assembly file (written via WriteAt)
└── thumbnails/
    └── {node_uuid}_{version_uuid}.webp    # Max 300px WebP preview
```

### 4.1 Path Validation Helper
Every storage key is strictly validated (must start with `users/`, `spaces/`, `.versions/`, `.trash/`, or legacy 3-UUID format; rejects `.` / `..`, `\`, NUL, and control characters) and verified via `EnsureContained` (`filepath.Abs` + `filepath.Rel`) to stay strictly within `STORAGE_DIR`.

### 4.2 Chunked Assembly (`WriteAt`, O(1) RAM)
- `POST /api/v1/uploads` creates an `upload_sessions` row and an empty file `${UPLOADS_DIR}/{upload_id}`.
- `PUT /api/v1/uploads/{id}/chunks/{chunk_index}` streams the request body directly into `${UPLOADS_DIR}/{upload_id}` at byte offset `int64(chunk_index) * int64(chunk_size)` using `io.CopyBuffer` wrapped over an `os.File` offset writer (`io.NewOffsetWriter` in Go 1.20+) with a fixed 32 KiB buffer. RAM usage per concurrent upload stays O(1) regardless of chunk size or file size.
- The server verifies the received byte count matches either `chunk_size` (for `chunk_index < total_chunks - 1`) or `total_size - (chunk_index * chunk_size)` (for the final chunk), and records `chunk_index` atomically in `upload_sessions.uploaded_chunks`.
- On `POST /api/v1/uploads/{id}/complete`:
  1. Verifies all `0 .. total_chunks-1` are uploaded and actual file size == `total_size`.
  2. Streams `${UPLOADS_DIR}/{upload_id}` through `sha256.New()` to compute the final `sha256` digest (in O(1) RAM).
  3. If replacing an existing file, moves its previous current version to `.versions/{space_id}/{node_id}/v{num}_{version_id}_{filename}`, then moves the newly assembled blob to its human-readable active path under `${STORAGE_DIR}/users/...` or `${STORAGE_DIR}/spaces/...`.
  4. Commits the PostgreSQL transaction (`nodes`, `node_versions`, `upload_sessions.status='completed'`, `spaces.storage_used_bytes`, `users.storage_used_bytes`, `activity_logs`).
  5. Enqueues thumbnail generation (`thumbnail:generate`) if MIME type is previewable (`image/*` or `application/pdf`) and emits `node.created` / `node.updated` SSE events.

### 4.3 Thumbnails (300px WebP, `CGO_ENABLED=0`)
- Generated asynchronously by the Asynq worker (`thumbnail:generate` task).
- **Images** (`image/jpeg`, `image/png`, `image/gif`, `image/webp`, `image/bmp`, `image/tiff`):
  - Decoded in pure Go (`image`, `golang.org/x/image/*`), auto-oriented if EXIF orientation is available, resized to fit within `300x300` preserving aspect ratio, encoded to PNG in memory/pipe and converted to WebP (`-q 80`) via `cwebp` CLI (installed in Alpine via `libwebp-tools`).
- **PDFs** (`application/pdf`):
  - Page 1 rendered to PNG at 150 DPI via `pdftoppm -png -f 1 -l 1 -singlefile` (from `poppler-utils` in Alpine), resized in Go to max `300px`, and encoded to WebP via `cwebp`.
- On success: writes `${THUMBNAILS_DIR}/{node_uuid}_{version_uuid}.webp`, sets `nodes.thumbnail_status = 'ready'`, and publishes `thumbnail.ready` SSE event.
- On unsupported format: keeps `thumbnail_status = 'none'`. On processing error: sets `thumbnail_status = 'failed'`.

### 4.4 Quota Enforcement
- Checked both on `POST /api/v1/uploads` (pre-flight reservation check against `total_size`) and inside the `complete` transaction (`FOR UPDATE` row lock on `users` and `spaces`):
  - **User quota**: If `users.storage_quota_bytes IS NOT NULL AND users.storage_quota_bytes > 0`, require `users.storage_used_bytes + delta_bytes <= users.storage_quota_bytes`.
  - **Space quota**: If `spaces.storage_quota_bytes IS NOT NULL AND spaces.storage_quota_bytes > 0`, require `spaces.storage_used_bytes + delta_bytes <= spaces.storage_quota_bytes`.
  - **Permanent deletion** (`DELETE /api/v1/nodes/{id}?permanent=true` or `DELETE /api/v1/trash`) deletes all physical version blobs + thumbnails for the subtree and decrements `storage_used_bytes`. Moving to trash does **not** free quota until purged.

---

## 5. Permission Model

All authorization checks run through a single centralized package (`internal/permissions`) returning typed capability flags (`CanRead`, `CanWrite`, `CanDelete`, `CanShare`, `CanManage`).

### 5.1 Access Resolution Order
Given an authenticated `user` and a target `space` or `node`:
1. **Personal Space (`spaces.type = 'personal'`)**:
   - If `space.owner_id == user.id` -> **Full Owner** (`manager` capabilities).
   - Otherwise, check `node_shares` for `shared_with_user_id == user.id` on the target `node` or any non-trashed **ancestor folder** up to root (via recursive CTE).
     - `editor` share -> `CanRead`, `CanWrite` (upload, create subfolder, rename/edit children; cannot delete or re-share the root shared node itself, cannot manage space).
     - `viewer` share -> `CanRead` (list, download, preview, copy to own space, star).
2. **Shared Space (`spaces.type = 'shared'`)**:
   - Look up `space_members` for `(space_id, user_id)`:
     - `manager`: Full space + node control (including space rename/quota/members/delete, permanent purge, internal/public sharing).
     - `editor`: `CanRead`, `CanWrite`, `CanDelete` (trash/restore nodes, upload, create/rename/move/copy, create shares/links; cannot manage space settings or members).
     - `viewer`: `CanRead` (list, download, preview, copy-out, star).
   - If not a member of the shared space, fall back to ancestor/node `node_shares` (same rules as above).
3. **Public Links (`public_links`)** (unauthenticated or authenticated):
   - Token lookup requires target `node.trashed_at IS NULL` and `(expires_at IS NULL OR expires_at > NOW())`.
   - If `password_hash IS NOT NULL`, request must carry valid `nexdrive_pub` session token matching `public_links.id`.
   - `permission = 'viewer'`:
     - If `node.is_folder == false`: read metadata, download/inline stream, thumbnail.
     - If `node.is_folder == true`: list non-trashed descendants within the shared subtree (`?node_id=...` validated to be a descendant of `link.node_id`), download/stream/thumbnail any descendant, or download folder ZIP.
   - `permission = 'upload'` (File Drop):
     - Target `node` MUST be a folder (`is_folder = true`).
     - Caller can `GET /api/v1/public/{token}` (returns folder display name and drop permission only—**never** existing children) and `POST /api/v1/public/{token}/uploads` to upload files/folders into that target folder (`upload_sessions.user_id = NULL`, `upload_sessions.public_link_id = link.id`).
     - Uploaders cannot list, read, download, overwrite existing files (forced `conflict_strategy = 'rename'` if requested `replace`), or delete existing files.
4. **System Admins (`users.role = 'admin'`)**:
   - Can manage users, global `system_settings`, and view `GET /api/v1/admin/stats`, and create/manage shared spaces they belong to.
   - Admins do **not** bypass personal space privacy on regular drive endpoints unless explicitly shared via `node_shares`.

### 5.2 Permission Matrix Summary

| Action | Personal Owner | Shared `manager` | Shared `editor` | Shared `viewer` | `node_shares` `editor` | `node_shares` `viewer` | Public `viewer` | Public `upload` |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| List / Download / Preview | Yes | Yes | Yes | Yes | Yes | Yes | Yes (subtree) | No |
| Upload / Create Folder / New Version | Yes | Yes | Yes | No | Yes | No | No | Upload only |
| Rename / Move / Edit | Yes | Yes | Yes | No | Descendants (not root share) | No | No | No |
| Trash / Restore | Yes | Yes | Yes | No | Descendants only | No | No | No |
| Permanent Purge | Yes | Yes | No | No | No | No | No | No |
| Manage `node_shares` / `public_links` | Yes | Yes | Yes | No | No | No | No | No |
| Manage Space Settings / Members | N/A | Yes | No | No | No | No | No | No |

---

## 6. Resumable Chunked Uploads & Folder Uploads

### 6.1 Upload Session Lifecycle
1. **Initiate**: `POST /api/v1/uploads` (or `POST /api/v1/public/{token}/uploads` for file drops).
   - Inputs: `space_id` (authenticated), `parent_id` (optional), `relative_path` (optional, e.g. `"2026/Vacation/IMG_01.jpg"`), `filename`, `mime_type`, `total_size` (`>= 0`), `chunk_size` (optional; defaults to `system_settings.max_upload_chunk_mb * 1024 * 1024`, validated `1 MiB <= chunk_size <= max_upload_chunk_mb * 1024 * 1024`, or equal to `total_size` when `total_size < 1 MiB`), `conflict_strategy` (`rename` | `replace` | `fail`, default `rename`).
   - Server computes `total_chunks = max(1, ceil(total_size / chunk_size))` (0-byte files have `total_chunks = 1` or can complete directly with a 0-byte chunk 0).
   - Returns `201 Created` with `upload_session` (`id`, `chunk_size`, `total_chunks`, `uploaded_chunks: []`, `expires_at`).
2. **Resume Check**: `GET /api/v1/uploads/{id}` returns `uploaded_chunks` so interrupted browser uploads only re-send missing chunk indices.
3. **Upload Chunk**: `PUT /api/v1/uploads/{id}/chunks/{chunk_index}` with `Content-Type: application/octet-stream` and raw binary body.
   - Idempotent: re-uploading an existing `chunk_index` overwrites that exact byte range cleanly.
   - Also supports public upload sessions (authorized if session has `public_link_id` and valid public token/session).
4. **Complete**: `POST /api/v1/uploads/{id}/complete`.
   - Validates all chunks `0..total_chunks-1` are present.
   - Resolves `relative_path` (if provided) into nested folder nodes under `parent_id`.
   - Applies `conflict_strategy`:
     - `fail`: returns `409 NODE_ALREADY_EXISTS` if an active node with the same case-insensitive name exists in the resolved target folder.
     - `rename`: generates unique name `"stem (1).ext"`, `"stem (2).ext"`, etc.
     - `replace`: if target is an existing non-folder file, creates a new `node_versions` record (`version_number = max + 1`), updates `nodes.current_version_id`, `size_bytes`, `sha256`, `mime_type`, `thumbnail_status`, and increments storage usage by `(new_size)` (keeping old versions for history). If target is a folder, returns `409 NAME_CONFLICT_FOLDER`.
5. **Abort**: `DELETE /api/v1/uploads/{id}` marks session `aborted` and removes `${UPLOADS_DIR}/{upload_id}`.

### 6.2 Folder Uploads (`relative_path`)
When uploading a directory via drag-and-drop or `<input webkitdirectory>`:
- The client sends relative POSIX paths such as `"ProjectA/src/main.go"`.
- The server sanitizes segments (rejects empty segments, `.`, `..`, NUL bytes, leading/trailing slashes; normalizes `\` to `/`).
- Intermediate directory segments (`ProjectA`, `src`) are resolved/created idempotently inside a PostgreSQL transaction using `INSERT INTO nodes (...) VALUES (...) ON CONFLICT DO NOTHING` followed by `SELECT id` so parallel file completions in the same folder never fail with race-condition unique violations.

---

## 7. Real-Time SSE Event Schema

Endpoint: `GET /api/v1/events` (`Content-Type: text/event-stream; charset=utf-8`).

### 7.1 Redis Pub/Sub Routing
- Workers and API handlers publish JSON envelopes to Redis channel `nexdrive:events:user:{user_id}` and/or `nexdrive:events:space:{space_id}`.
- The API server maintains an in-memory SSE hub subscribed to Redis Pub/Sub (`PSUBSCRIBE nexdrive:events:*`) and forwards matching events to connected `user_id` clients (filtered by user's accessible space memberships).
- Each SSE frame uses standard `id:`, `event:`, and `data:` fields:

```text
id: 1734512680123-0
event: node.created
data: {"event":"node.created","space_id":"...","node_id":"...","parent_id":"...","timestamp":"2026-12-18T09:04:40Z"}

event: heartbeat
data: {"timestamp":"2026-12-18T09:05:05Z"}
```

### 7.2 Event Catalog
| Event Name | Trigger | `data` JSON Fields |
|---|---|---|
| `node.created` | Folder created, upload completed, node copied | `{ "event", "space_id", "node_id", "parent_id", "is_folder", "name", "timestamp" }` |
| `node.updated` | Rename, move, restore, new version, share change | `{ "event", "space_id", "node_id", "parent_id", "trashed_at", "timestamp" }` |
| `node.deleted` | Permanent delete or trash purge | `{ "event", "space_id", "node_id", "parent_id", "timestamp" }` |
| `thumbnail.ready` | Thumbnail WebP finished (or failed) | `{ "event", "space_id", "node_id", "version_id", "thumbnail_status", "timestamp" }` |
| `job.updated` | Background job state/progress change | `{ "event", "job_id", "type", "status", "progress", "input_node_id", "output_node_id", "error", "timestamp" }` |
| `heartbeat` | Every 25 seconds while stream is idle | `{ "timestamp" }` |

---

## 8. Environment Variables Reference

| Variable | Required | Default | Description |
|---|---|---|---|
| `TZ` | No | `UTC` | Container and log timezone (e.g., `America/New_York`, `Europe/Berlin`). |
| `APP_PORT` | No | `8080` | Internal HTTP port listened on by the Go backend. |
| `PUBLIC_URL` | Yes (prod) | `http://localhost:8080` | External canonical URL (used for cookie `Secure` derivation and public links). |
| `TRUSTED_PROXIES` | No | `127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16` | Comma-separated CIDRs trusted for `X-Forwarded-For` / `X-Real-IP`. |
| `COOKIE_SECURE` | No | *auto* | Explicit `true`/`false` override. Defaults to `true` when `PUBLIC_URL` starts with `https://`. |
| `MAX_UPLOAD_CHUNK_MB` | No | `10` | Default/maximum chunk size in MiB (recommended `5`–`10` MiB; synced to `system_settings` on boot if unset). |
| `JWT_SECRET` | Yes | *(dev fallback rejected in prod)* | Secret key (>= 32 chars) for HS256 access tokens and public-link session tokens. |
| `POSTGRES_HOST` | Yes | `postgres` | PostgreSQL 16 hostname. |
| `POSTGRES_PORT` | No | `5432` | PostgreSQL port. |
| `POSTGRES_USER` | Yes | `nexdrive` | PostgreSQL username. |
| `POSTGRES_PASSWORD` | Yes | — | PostgreSQL password. |
| `POSTGRES_DB` | Yes | `nexdrive` | PostgreSQL database name. |
| `POSTGRES_SSLMODE` | No | `disable` | `pgxpool` SSL mode (`disable`, `require`, `verify-full`). |
| `REDIS_HOST` | Yes | `redis` | Redis 7 hostname. |
| `REDIS_PORT` | No | `6379` | Redis port. |
| `REDIS_PASSWORD` | No | `""` | Redis ACL/AUTH password (optional). |
| `REDIS_DB` | No | `0` | Redis logical database index (`0`–`15`). |
| `STORAGE_DIR` | No | `/data/storage` | Root directory for immutable `{space_id}/{node_uuid}/{version_uuid}` blobs. |
| `THUMBNAILS_DIR` | No | `/data/thumbnails` | Root directory for `{node_uuid}_{version_uuid}.webp` previews. |
| `UPLOADS_DIR` | No | `/data/uploads` | Root directory for active resumable `{upload_id}` chunk files. |
| `INITIAL_ADMIN_EMAIL` | No | `""` | Optional bootstrap admin email (applied only if `users` table is empty on boot). |
| `INITIAL_ADMIN_PASSWORD` | No | `""` | Optional bootstrap admin password (applied only alongside `INITIAL_ADMIN_EMAIL`). |
| `MODE` | No | `all` | Process role: `all` (API + Worker), `api` (HTTP only), or `worker` (Asynq only). |
