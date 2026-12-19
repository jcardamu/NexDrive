# NexDrive

NexDrive is a fast, lightweight, self-hosted cloud drive and file-collaboration platform designed for low-footprint self-hosting with strong security boundaries, O(1)-RAM resumable chunked uploads, HTTP Range zero-copy streaming, real-time SSE synchronization, and integrated Phase 2 PDF, media conversion, image editing, and archive processing pipelines, hardened with Phase 3 Zero-Trust controls.

---

## Architecture Overview

```text
Internet / LAN
      │
      ▼
[ External TLS Proxy (optional: Caddy / Traefik / NPM / Cloudflare) ]
      │
      ▼  :${APP_PORT:-8080} -> :8080 (non-root nginx)
┌──────────────────────────────────────────────────────────────────────┐
│  Docker Bridge Network: nexdrive_net (isolated)                      │
│                                                                      │
│  ┌────────────────┐     /api/*     ┌──────────────────────────────┐  │
│  │   app-proxy    │ ─────────────► │           backend            │  │
│  │ (Nginx 1.27 +  │   (buffering   │  (Go 1.23 + Chi, MODE=api)   │  │
│  │  React SPA,    │      off)      │   UID 1000, read-only rootfs │  │
│  │  read-only)    │   /office/*                   │                  │
│  └───────┬────────┘ ─────────┐     ┌──────────────┴──────┐           │
│          │ (dynamic DNS,     ▼     ▼                     ▼           │
│          │  optional)  ┌──────────────┐  ┌────────────────┐ ┌────────┴───────┐
│          └───────────► │  onlyoffice  │  │   postgres     │ │     redis      │
│                        │   (office    │  │ (PostgreSQL 16)│ │   (Redis 7)    │
│                        │   profile)   │  │  no host port  │ │  no host port  │
│                        └──────────────┘  └────────▲───────┘ └────────▲───────┘
│                                                   │                  │
│                                                   └────────┬─────────┘
│                                                            │
│                                                   ┌────────┴─────────┐
│                                                   │   media-worker   │
│                                                   │ (Bookworm + Go,  │
│                                                   │  MODE=worker,    │
│                                                   │  UID 1000, RO)   │
│                                                   └────┬────────┬────┘
│                                                        │        │
│                                        HTTP :3000      │        │ TCP :3310
│                                                        ▼        ▼ (optional profile)
│                                           ┌──────────────┐  ┌──────────────┐
│                                           │  gotenberg   │  │    clamav    │
│                                           │ (no host     │  │ (antivirus   │
│                                           │    port)     │  │   profile)   │
│                                           └──────────────┘  └──────────────┘
└──────────────────────────────────────────────────────────────────────┘
```

### Core Stack & Capabilities
- **Edge & Frontend (`app-proxy`)**: React 18, TypeScript, Vite, Tailwind CSS, TanStack Query served by unprivileged Nginx 1.27 (`USER nginx`, port `8080`, `read_only: true`) with strict Content-Security-Policy, `X-Frame-Options: DENY`, conditional HSTS, immutable caching for `/assets/`, no-cache for `index.html`, and unbuffered reverse proxying for `/api/` & `/tus/` (preserving backend `Content-Security-Policy: default-src 'none'; sandbox;` on downloads).
- **API Backend (`backend`, `MODE=api`)**: Static Go 1.23 binary (`CGO_ENABLED=0`) on Alpine 3.20 running directly as `USER 1000:1000` (`read_only: true`, `cap_drop: ["ALL"]`), using Chi v5, `pgx/v5`, embedded `golang-migrate` migrations, Argon2id password hashing, TOTP 2FA + AES-256-GCM encrypted secrets, rotation-enforced daily sessions with token-reuse detection, Redis dual-key brute-force lockouts & rate limiting, CSRF double-submit + Origin validation, and immutable `security_audit_logs` + async webhook alerts.
- **Media Worker (`media-worker`, `MODE=worker`)**: Dedicated `debian:bookworm-slim` worker running directly as non-root `USER 1000:1000` (`read_only: true`, `cap_drop: ["ALL"]`), executing durable Asynq background jobs with isolated per-job UUID workspaces (`TEMP_JOBS_DIR`), hardened ImageMagick `policy.xml`, zero shell interpolation (`exec.CommandContext`), optional ClamAV virus scanning, and internal `/healthz` probe on `WORKER_HEALTH_PORT` (`8081`).
- **Gotenberg (`gotenberg`)**: Isolated `gotenberg/gotenberg:8` internal service (no host ports, `cap_drop: ["ALL"]`) handling Office/ODF/RTF/HTML/Markdown-to-PDF conversions.
- **Optional ClamAV (`clamav`, `--profile antivirus`)**: Isolated `clamav/clamav:stable` daemon on `nexdrive_net` (no host ports) for automatic upload malware scanning and quarantine when `ENABLE_ANTIVIRUS=true`.
- **Optional ONLYOFFICE (`onlyoffice`, `--profile office`)**: Isolated `onlyoffice/documentserver` container on `nexdrive_net` (no host ports) proxied dynamically by Nginx under `/office/` with `X-Frame-Options: SAMEORIGIN` so NexDrive boots cleanly and uses 0 MB RAM when disabled.
- **Phase 2 Studios & Processing Pipelines**:
  - **PDF Studio**: Client-side visual editor (`pdfjs-dist` + `fabric` + `pdf-lib`) for annotations, redaction/whiteout, stamps, saved user signatures, AcroForm filling/flattening, and page management, paired with heavy backend tools (`pdf.compress`, `pdf.protect`, `pdf.unlock`, `pdf.extract`, `pdf.merge`, `pdf.watermark`, `pdf.page_numbers`, optional `pdf.ocr`).
  - **Universal Converter & Archives**: Images, Office/Markup/Tabular, PDF exports, Video & Audio transcoding with live progress/cancellation, and `.zip`/`.tar.gz`/`.tar`/`.7z` archive compression & extraction with Zip Slip and Zip Bomb guards.
  - **Quick Image Studio**: Client-side HTML5 Canvas editor saving as a new version or copy.
  - **Real-Time Job Center**: Live Topbar activity badge, progress bars, job cancellation, and completion action toasts over SSE (`job.updated`).
- **Documentation**:
  - [System Architecture](docs/architecture.md)
  - [Phase 2 Architecture & Specification](docs/phase2-spec.md)
  - [Phase 3 Security Audit Plan & Contracts](docs/security-audit-plan.md)
  - [Phase 4 Modular Office Suite Specification](docs/phase4-office-spec.md)
  - [Database Schema](docs/db-schema.sql)
  - [OpenAPI 3.1 Contract](docs/openapi.yaml)
  - [Phase 2 Plugin & Processor Guide](docs/plugins.md)

---

## Local Quickstart

### Prerequisites
- Docker Engine & Docker Compose v2 (`docker compose`)
- Optional: `make` for convenience targets

### 1. Start immediately (Development / Evaluation)
`docker-compose.yml` provides safe development defaults (`APP_ENV=development`) so you can boot NexDrive without manually creating a `.env` file first:

```bash
docker compose up --build -d
```

Or using `Makefile`:

```bash
make up
make logs
```

Once all services report `healthy`, open `http://localhost:8080` and complete the initial admin setup wizard (`/setup`).

### 2. Production Setup (`.env`)
For any persistent or network-exposed instance, copy `.env.example` to `.env` and replace all placeholder secrets:

```bash
cp .env.example .env
# Generate a strong JWT signing secret:
openssl rand -base64 48
# Generate a 32-byte (64 hex char) AES-256-GCM encryption key:
openssl rand -hex 32
```

Edit `.env` and set at minimum:
- `APP_ENV=production` (enforces strict startup checks rejecting missing/weak/placeholder secrets)
- `JWT_SECRET` (random string `>= 32` characters)
- `APP_ENCRYPTION_KEY` (64 hex chars via `openssl rand -hex 32` or >= 32 random bytes)
- `POSTGRES_PASSWORD` (strong database password)
- `PUBLIC_URL` (canonical external URL, e.g. `https://drive.example.com`)
- Optionally `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD` (must satisfy `PASSWORD_MIN_LENGTH=12` and complexity rules)

Then start the stack:

```bash
docker compose up --build -d
```

### 3. Enabling Optional ClamAV Antivirus (`--profile antivirus`)
1. Set `ENABLE_ANTIVIRUS=true` (and `CLAMAV_ADDR=clamav:3310`) in `.env`.
2. Start the stack with the `antivirus` profile:
   ```bash
   docker compose --profile antivirus up -d
   ```
   *(Note: `clamav` downloads virus definitions on initial startup and stays strictly internal on `nexdrive_net` with `mem_limit: 2048m`.)*

### 4. Enabling Optional PDF OCR (`ocrmypdf` + `tesseract-ocr`)
OCR packages are excluded by default to keep `media-worker` lean. To enable `pdf.ocr`:

1. Set `INSTALL_OCR=true` and `ENABLE_OCR=true` in `.env`.
2. Rebuild and restart `media-worker` and `backend`:
   ```bash
   make build-ocr
   docker compose up -d
   ```

### 5. Activar / Desactivar la Suite Ofimática ONLYOFFICE en Proxmox (sin `--build`)
ONLYOFFICE es un módulo **totalmente opcional** que viene **desactivado por defecto** (`0 MB RAM / 0% CPU`). Nginx resuelve `onlyoffice` de forma dinámica (`127.0.0.11`), así que puedes encenderlo o apagarlo cuando quieras **sin recompilar imágenes (`--build`)** ni romper el arranque de NexDrive. El editor nativo de Markdown/Código y el conversor de PDF siguen funcionando siempre, incluso con ONLYOFFICE apagado.

#### Opción A (Recomendada — usando `.env`)
1. Edita `.env` y añade/actualiza:
   ```env
   ENABLE_OFFICE_SUITE=true
   COMPOSE_PROFILES=office
   # Obligatorio en producción (APP_ENV=production), distinto de JWT_SECRET (>= 32 chars):
   # Genera uno con: openssl rand -base64 48
   OFFICE_JWT_SECRET=<tu_secreto_aleatorio_de_32+_caracteres>
   ```
   *(Si también usas ClamAV, pon `COMPOSE_PROFILES=office,antivirus`.)*
2. Aplica los cambios **sin `--build`**:
   ```bash
   docker compose up -d --remove-orphans
   ```
   *(O en Linux/macOS con Make: `make up-office`.)*
3. Espera entre 30 y 90 segundos mientras ONLYOFFICE inicia (puedes comprobarlo en el panel de administración o en `docker compose ps`).

#### Opción B (Directamente en `docker-compose.yml`)
1. En el servicio `backend`, cambia `ENABLE_OFFICE_SUITE: "true"`.
2. En el servicio `onlyoffice`, comenta la línea `# profiles: ["office"]`.
3. Si `APP_ENV=production`, asegúrate de definir `OFFICE_JWT_SECRET` (mín. 32 caracteres, distinto a `JWT_SECRET`).
4. Aplica los cambios **sin `--build`**:
   ```bash
   docker compose up -d --remove-orphans
   ```

#### Cómo volver a desactivar ONLYOFFICE (liberar RAM en Proxmox)
1. En `.env`, cambia `ENABLE_OFFICE_SUITE=false` y deja `COMPOSE_PROFILES=` vacío (o quita `office`), o revierte la edición en `docker-compose.yml`.
2. Recrea `backend` en modo OFF y detén/elimina `onlyoffice` explícitamente **sin `--build`** *(Docker Compose no trata un servicio con `profiles:` como huérfano, por lo que `--remove-orphans` por sí solo no detiene `onlyoffice`)*:
   ```bash
   docker compose up -d
   docker compose rm -sf onlyoffice
   ```
   *(También puedes usar `make down-office` para ejecutar `docker compose --profile office rm -sf onlyoffice`.)*
El contenedor `onlyoffice` se detendrá y eliminará automáticamente, liberando los ~2 GB de RAM reservados sin afectar tus archivos ni la base de datos. Nginx resuelve el DNS cada 10s (`valid=10s`), así que `/office/` pasará a devolver `503 OFFICE_UNAVAILABLE` sin necesidad de reiniciar `app-proxy`.

#### Variables de entorno Fase 4 (ONLYOFFICE)

| Variable | Default | Propósito |
|---|---|---|
| `ENABLE_OFFICE_SUITE` | `false` | Activa o desactiva la integración ONLYOFFICE en runtime |
| `COMPOSE_PROFILES` | *(vacío)* | Perfiles activos de Docker Compose (`office`, `antivirus` o `office,antivirus`) |
| `OFFICE_JWT_SECRET` | *(vacío)* | Secreto HS256 (>= 32 chars, distinto de `JWT_SECRET`). Requerido en producción **solo** si `ENABLE_OFFICE_SUITE=true` |
| `ONLYOFFICE_IMAGE` | `onlyoffice/documentserver:latest` | Imagen del contenedor ONLYOFFICE |
| `ONLYOFFICE_MEM_LIMIT` | `2g` | Límite máximo de RAM del contenedor `onlyoffice` |
| `ONLYOFFICE_CPUS` | `2` | Límite de CPUs del contenedor `onlyoffice` |
| `ONLYOFFICE_INTERNAL_URL` | `http://onlyoffice:80` | URL interna usada por el backend para `/healthcheck` y ForceSave |
| `ONLYOFFICE_INTERNAL_HOST` | `onlyoffice` | Host permitido por el filtro Anti-SSRF del backend |
| `INTERNAL_BACKEND_URL` | `http://backend:8080` | URL interna que ONLYOFFICE usa para descargar/guardar documentos en `nexdrive_net` |

### Useful `Makefile` Commands

| Command | Action |
|---|---|
| `make up` | Start core containers in detached mode (without Office, fast/light) |
| `make up-office` | Start containers with ONLYOFFICE suite enabled (no `--build`) |
| `make down-office` | Stop and remove only the `onlyoffice` container (`--profile office rm -sf onlyoffice`) |
| `make build` | Build/rebuild `backend`, `media-worker`, and `app-proxy` Docker images |
| `make build-ocr` | Rebuild `media-worker` with `INSTALL_OCR=true` (`ocrmypdf` + `tesseract-ocr`) |
| `make down` | Stop and remove containers (including `office` and `antivirus` profiles) |
| `make restart` | Restart all running containers |
| `make logs` | Stream recent logs from all services |
| `make logs-worker` | Stream recent logs from `media-worker` and `gotenberg` |
| `make ps` | Display container status and healthchecks |
| `make test` | Validate `docker compose config` (default, `office`, `antivirus`) and run checks |
| `make clean` | Tear down containers/volumes (keeps `./data/` intact) |

---

## Phase 3 Security Hardening & Environment Reference

### Security Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `APP_ENV` | `development` (`production` in `.env.example`) | Production mode fails startup on missing/placeholder `JWT_SECRET` or `APP_ENCRYPTION_KEY` |
| `APP_ENCRYPTION_KEY` | Dev fallback only | 32-byte AES-256-GCM key (`openssl rand -hex 32`) used to encrypt TOTP secrets at rest |
| `SESSION_MAX_AGE_HOURS` | `24` | Mandatory absolute session lifetime ceiling (not extended by refresh rotation) |
| `SESSION_FORCE_MIDNIGHT_RESET` | `false` | Also caps session lifetime at the next local midnight in `TZ` |
| `SESSION_IDLE_TIMEOUT_HOURS` | `6` | Sliding inactivity session timeout |
| `JWT_ACCESS_TTL_MINUTES` | `15` | Short-lived access JWT expiration |
| `LOGIN_MAX_ATTEMPTS` | `5` | Failed attempts within 15m before triggering dual-key Redis lockout |
| `LOCKOUT_DURATION_MINUTES` | `60` | Base lockout duration (escalates 60m -> 4h -> 24h on repeat lockouts in 24h) |
| `PASSWORD_MIN_LENGTH` | `12` | Minimum password length (enforced alongside common-password blocklist & complexity) |
| `REQUIRE_2FA_FOR_ADMINS` | `false` | Requires TOTP 2FA enrollment for all admin users |
| `SECURITY_WEBHOOK_URL` | *(empty)* | Optional webhook target for `HIGH` / `CRITICAL` security audit events |
| `SECURITY_WEBHOOK_FORMAT` | `generic` | Webhook format: `generic`, `discord`, `ntfy`, or `telegram` |
| `SECURITY_WEBHOOK_TOKEN` | *(empty)* | Optional Bearer token (`generic`/`ntfy`) or Telegram bot token |
| `SECURITY_WEBHOOK_CHAT_ID` | *(empty)* | Telegram destination chat/channel ID |
| `ENABLE_ANTIVIRUS` | `false` | Enables asynchronous ClamAV scanning & quarantine on newly uploaded files |
| `CLAMAV_ADDR` | `clamav:3310` | Internal ClamAV `clamd` TCP address |

### Phase 2 Media Worker Variables

| Variable | Default | Purpose |
|---|---|---|
| `MODE` | `api` | `backend` process role (`api` when paired with `media-worker`, `all`, or `worker`) |
| `GOTENBERG_URL` | `http://gotenberg:3000` | Internal Gotenberg 8 HTTP endpoint |
| `WORKER_CONCURRENCY` | `2` | Concurrent Asynq job goroutines in `media-worker` |
| `FFMPEG_THREADS` | `2` | `-threads` cap passed to `ffmpeg` subprocesses |
| `JOB_TIMEOUT_SECONDS` | `300` | Per-job execution timeout in seconds |
| `TEMP_JOBS_DIR` | `/tmp/nexdrive-jobs` | Scratch workspace root inside `media-worker` (`nexdrive_worker_tmp` volume) |
| `ENABLE_OCR` | `false` | Enables `pdf.ocr` capability in API & worker |
| `INSTALL_OCR` | `false` | Build-arg for `docker/worker.Dockerfile` to install `ocrmypdf` & `tesseract-ocr` |
| `WORKER_HEALTH_PORT` | `8081` | Internal HTTP `/healthz` probe port on `media-worker` |

### Container Security & Resource Matrix
Every container in `docker-compose.yml` runs with `security_opt: ["no-new-privileges:true"]` and `cap_drop: ["ALL"]`:
- **`app-proxy`**: Non-root `USER nginx` (UID `101`), listens on internal port `8080`, `read_only: true` with `tmpfs` mounts (`/tmp`, `/var/cache/nginx`, `/var/run`), `mem_limit: 256m`, `cpus: 0.5`.
- **`backend`**: Non-root `USER 1000:1000` (`nexdrive`), `read_only: true` with `tmpfs: ["/tmp:uid=1000,gid=1000,mode=1777"]`, `mem_limit: 1024m`, `cpus: 1.5`.
- **`media-worker`**: Non-root `USER 1000:1000` (`nexdrive`), `read_only: true` with `tmpfs: ["/tmp:uid=1000,gid=1000,mode=1777"]`, `mem_limit: 2048m`, `cpus: 2.0`, hardened ImageMagick `policy.xml` (`docker/imagemagick-policy.xml`).
- **`gotenberg`**: Upstream non-root `gotenberg` (`1001`), `cap_drop: ["ALL"]`, `mem_limit: 1536m`, `cpus: 1.5`.
- **`postgres` & `redis`**: `cap_drop: ["ALL"]` with only the minimal entrypoint privilege-drop capabilities (`CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE`, `FOWNER`).

### Emergency CLI Lockout Recovery
If an administrator is locked out (or an entire subnet is blocked by brute-force protection), unlock via the backend CLI without restarting services:

```bash
# Unlock a specific user email
docker compose exec backend /usr/local/bin/nexdrive unlock --user admin@example.com

# Unlock a specific client IP
docker compose exec backend /usr/local/bin/nexdrive unlock --ip 203.0.113.42

# Clear all active lockouts
docker compose exec backend /usr/local/bin/nexdrive unlock --all
```

---

## Proxmox VE Deployment & Upgrade Guide (VM or LXC)

### Recommended Host: Proxmox VM vs LXC
- **Debian/Ubuntu VM (Recommended)**: Best compatibility with Docker `overlay2`, clean kernel isolation, and straightforward ZFS/PBS snapshots. Allocate **2–4+ vCPUs** and **4–6 GB RAM** when running the full Phase 2/3 stack (`gotenberg` + `media-worker`, or **6–8 GB RAM** if enabling `clamav`).
- **Proxmox LXC (Supported)**:
  - Use a Debian 12 or Ubuntu 24.04 CT template.
  - Enable **Nesting** (`features: nesting=1`, plus `keyctl=1` for unprivileged CTs) in CT Options -> Features so Docker runs reliably.
  - Avoid running Docker inside an LXC backed directly by ZFS without `fuse-overlayfs` or a dedicated ext4/xfs mount for `/var/lib/docker`.

### Upgrading Existing Proxmox / Production Deployments (Phase 3)
When upgrading an existing NexDrive deployment to Phase 3:
1. **Generate and add `APP_ENCRYPTION_KEY`** to `.env` before starting (`APP_ENV=production` refuses to boot without it):
   ```bash
   echo "APP_ENCRYPTION_KEY=$(openssl rand -hex 32)" >> .env
   echo "APP_ENV=production" >> .env
   ```
2. **Note the internal `app-proxy` port change (`80` -> `8080`)**:
   - External host binding remains `${APP_PORT:-8080}:8080` (your external Caddy/Traefik/NPM proxy pointing at host port `8080` needs no change).
   - If you run any custom healthchecks or `docker compose exec` probes inside `app-proxy`, target `http://127.0.0.1:8080/healthz`.
3. **Verify host bind-mount ownership (`1000:1000`)**:
   - Because `backend` and `media-worker` now start directly as non-root `USER 1000:1000` with `cap_drop: ["ALL"]` and `no-new-privileges:true`, they no longer `chown` volumes at runtime. Ensure `./data/storage`, `./data/thumbnails`, and `./data/uploads` are owned by `1000:1000`:
   ```bash
   chown -R 1000:1000 data/storage data/thumbnails data/uploads
   ```
4. **Pull/rebuild and restart**:
   ```bash
   docker compose up --build -d
   ```

### Host Storage Layout
All persistent state is stored in four local bind mounts relative to `docker-compose.yml` (plus ephemeral/optional named volumes):

| Host Path / Volume | Container Path | Consumers | Contents |
|---|---|---|---|
| `./data/storage` | `/data/storage` | `backend`, `media-worker` | Immutable UUID-keyed & POSIX-mapped file blobs, `.versions/`, `.trash/` |
| `./data/thumbnails` | `/data/thumbnails` | `backend`, `media-worker` | Generated 300px WebP thumbnails |
| `./data/uploads` | `/data/uploads` | `backend`, `media-worker` | In-flight resumable chunk assembly files |
| `./data/postgres` | `/var/lib/postgresql/data` | `postgres` | PostgreSQL 16 database files |
| `nexdrive_worker_tmp` | `/tmp/nexdrive-jobs` | `media-worker` | Ephemeral per-job conversion/archive scratch directories |
| `nexdrive_clamav_db` | `/var/lib/clamav` | `clamav` | ClamAV signature database (only when `--profile antivirus` is active) |
| `./data/onlyoffice/data` | `/var/www/onlyoffice/Data` | `onlyoffice` | ONLYOFFICE cached data (only when `--profile office` is active) |
| `./data/onlyoffice/logs` | `/var/log/onlyoffice` | `onlyoffice` | ONLYOFFICE runtime logs (only when `--profile office` is active) |
| `./data/onlyoffice/fonts` | `/usr/share/fonts/truetype/custom` | `onlyoffice` | Custom fonts mounted into ONLYOFFICE (only when `--profile office` is active) |

---

## Bind-Mount Permissions & Backups

### Container UID/GID Mapping
- Both **`backend`** and **`media-worker`** run directly as non-root user `nexdrive` with **UID `1000` / GID `1000`** (`cap_drop: ["ALL"]`, `read_only: true`).
  - Pre-create and set ownership on the host before starting containers:
    ```bash
    mkdir -p data/storage data/thumbnails data/uploads data/postgres
    chown -R 1000:1000 data/storage data/thumbnails data/uploads
    ```
- **`app-proxy`** runs directly as non-root user `nginx` (**UID `101` / GID `101`**).
- **`postgres`** (`postgres:16-alpine`) runs PostgreSQL as **UID `70` / GID `70`** (`postgres` user in Alpine):
  ```bash
  chown -R 70:70 data/postgres
  ```

### Backup & Restore Strategy
Always back up PostgreSQL and `./data/storage` consistently (node metadata lives in PostgreSQL; binary blobs live in `./data/storage`).

**1. Logical Database Dump (hot backup, zero downtime):**
```bash
mkdir -p backups
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > backups/nexdrive-$(date +%F).dump
```

**2. File Blobs Backup (sync `./data/storage`):**
```bash
rsync -aHAX --delete ./data/storage/ /mnt/backups/nexdrive/storage/
```

**3. Restore:**
```bash
docker compose up -d postgres
cat backups/nexdrive-YYYY-MM-DD.dump | docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists'
rsync -aHAX /mnt/backups/nexdrive/storage/ ./data/storage/
chown -R 1000:1000 ./data/storage
docker compose up -d
```

---

## HTTPS Reverse Proxy Notes

`app-proxy` listens on plain HTTP (`${APP_PORT:-8080}:8080`) as an unprivileged `nginx` process and is designed to sit behind your TLS-terminating reverse proxy (Caddy, Traefik, Nginx Proxy Manager, or Cloudflare Tunnel).

1. **Set `PUBLIC_URL`**:
   ```env
   PUBLIC_URL=https://drive.example.com
   ```
   When `PUBLIC_URL` starts with `https://`, the backend automatically sets `COOKIE_SECURE=true` so auth and CSRF cookies use the hardened `__Host-nexdrive_*` prefix (`Path=/`, `Secure`, `SameSite=Lax`) and Nginx automatically emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` when `X-Forwarded-Proto: https` is present.
2. **Explicit `COOKIE_SECURE` Override**:
   - Leave `COOKIE_SECURE=` blank for automatic derivation from `PUBLIC_URL`.
   - Set `COOKIE_SECURE=false` only if testing plain HTTP on LAN (`http://192.168.1.50:8080`).
3. **Narrow `TRUSTED_PROXIES` in Production**:
   - Default: `127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16` (includes Docker's `nexdrive_net` bridge subnet so `app-proxy` forwarded headers are accepted).
   - In production, narrow `TRUSTED_PROXIES` to the specific Docker bridge subnet (e.g. `172.18.0.0/16`) plus your reverse proxy / Cloudflare IP ranges so internal peers cannot spoof `X-Forwarded-For` or `CF-Connecting-IP`.
4. **External Proxy Requirements**:
   - Forward `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto: https` (and `CF-Connecting-IP` if behind Cloudflare; `docker/nginx.conf` preserves all of these).
   - Allow request bodies at least as large as `MAX_UPLOAD_CHUNK_MB` (recommended `64m` or higher).
   - Disable response buffering for `/api/v1/events` (SSE) and set read timeouts >= `3600s` for long-lived SSE connections and multi-gigabyte ZIP streams.

### Example Caddyfile
```caddyfile
drive.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

---

## Phase 2 Extensibility

NexDrive ships clean extension seams so new viewers, editors, and heavy media/document processors can be added without modifying core storage or permission logic (see [docs/plugins.md](docs/plugins.md)):

- **Frontend `FilePlugin` Registry (`frontend/src/plugins/`)**: Register custom React `Viewer`, `Editor`, and context-menu `actions` matched by MIME type or file extension, saving modified blobs back as new `NodeVersion`s or triggering background jobs.
- **Backend `FileProcessor` Registry (`backend/internal/jobs/`)**: Register durable Asynq processors reporting live progress (`0–100%`) over PostgreSQL + Redis Pub/Sub -> SSE (`job.updated`), discoverable dynamically via `GET /api/v1/jobs/processors`.
- **Optional Sidecar Containers**: Additional heavy tools can be attached as isolated containers on `nexdrive_net` and wired to the backend via `CONVERTER_SIDECAR_URL=http://converter:3000`.
