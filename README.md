# NexDrive

NexDrive is a fast, lightweight, self-hosted cloud drive and file-collaboration platform designed for low-footprint self-hosting with strong security boundaries, O(1)-RAM resumable chunked uploads, HTTP Range zero-copy streaming, real-time SSE synchronization, and integrated Phase 2 PDF, media conversion, image editing, and archive processing pipelines.

---

## Architecture Overview

```text
Internet / LAN
      │
      ▼
[ External TLS Proxy (optional: Caddy / Traefik / NPM) ]
      │
      ▼  :${APP_PORT:-8080} -> :80
┌──────────────────────────────────────────────────────────────────────┐
│  Docker Bridge Network: nexdrive_net (isolated)                      │
│                                                                      │
│  ┌────────────────┐     /api/*     ┌──────────────────────────────┐  │
│  │   app-proxy    │ ─────────────► │           backend            │  │
│  │ (Nginx 1.27 +  │   (buffering   │  (Go 1.23 + Chi, MODE=api)   │  │
│  │  React SPA)    │      off)      └──────────────┬───────────────┘  │
│  └────────────────┘                               │                  │
│                             ┌─────────────────────┴──────┐           │
│                             ▼                            ▼           │
│                    ┌────────────────┐           ┌────────────────┐   │
│                    │   postgres     │           │     redis      │   │
│                    │ (PostgreSQL 16)│           │   (Redis 7)    │   │
│                    │  no host port  │           │  no host port  │   │
│                    └────────▲───────┘           └────────▲───────┘   │
│                             │                            │           │
│                             └──────────────┬─────────────┘           │
│                                            │                         │
│                                   ┌────────┴─────────┐               │
│                                   │   media-worker   │               │
│                                   │ (Bookworm + Go,  │               │
│                                   │   MODE=worker)   │               │
│                                   └────────┬─────────┘               │
│                                            │ HTTP :3000              │
│                                            ▼                         │
│                                   ┌──────────────────┐               │
│                                   │    gotenberg     │               │
│                                   │  (gotenberg:8,   │               │
│                                   │  no host port)   │               │
│                                   └──────────────────┘               │
└──────────────────────────────────────────────────────────────────────┘
```

### Core Stack & Phase 2 Capabilities
- **Edge & Frontend (`app-proxy`)**: React 18, TypeScript, Vite, Tailwind CSS, TanStack Query served by Nginx 1.27 (`docker/nginx.conf`), with immutable caching for `/assets/`, no-cache for `index.html`, and unbuffered reverse proxying for `/api/` (SSE, chunked uploads, Range streams, and streaming ZIPs).
- **API Backend (`backend`, `MODE=api`)**: Static Go 1.23 binary (`CGO_ENABLED=0`) on Alpine 3.20 using Chi v5, `pgx/v5`, embedded `golang-migrate` migrations, Argon2id password hashing, dual Cookie + Bearer JWT auth, O(1)-RAM `WriteAt` chunk assembly, and Redis Pub/Sub SSE streaming.
- **Media Worker (`media-worker`, `MODE=worker`)**: Dedicated `debian:bookworm-slim` worker running as non-root `nexdrive` (`1000:1000`) via `docker/worker-entrypoint.sh` (`gosu`), executing durable Asynq background jobs with isolated per-job UUID workspaces (`TEMP_JOBS_DIR`), hardened ImageMagick `policy.xml`, zero shell interpolation (`exec.CommandContext`), and internal `/healthz` probe on `WORKER_HEALTH_PORT` (`8081`).
- **Gotenberg (`gotenberg`)**: Isolated `gotenberg/gotenberg:8` internal service (no host ports) handling Office/ODF/RTF/HTML/Markdown-to-PDF conversions.
- **Phase 2 Studios & Processing Pipelines**:
  - **PDF Studio**: Client-side visual editor (`pdfjs-dist` + `fabric` + `pdf-lib`) for annotations, redaction/whiteout, stamps, saved user signatures, AcroForm filling/flattening, and page management, paired with heavy backend tools (`pdf.compress` via Ghostscript, `pdf.protect`/`pdf.unlock`/`pdf.extract`/`pdf.merge` via `qpdf`, `pdf.watermark`/`pdf.page_numbers` via `pdfcpu`, and optional `pdf.ocr` via `ocrmypdf` + `tesseract-ocr`).
  - **Universal Converter & Archives**: Images (`png`, `jpg`, `webp`, `heic`/`heif`, `avif`, `tiff`, `bmp`, `gif`, `svg`, `ico` via `libheif-examples`, `webp`, and hardened ImageMagick, plus `images.to_pdf`), Office/Markup/Tabular (`gotenberg`, `pandoc`, `csv`/`xlsx`), PDF exports (`pdftoppm`/`pdftotext`), Video & Audio transcoding (`ffmpeg`/`ffprobe` with live percentage progress and cancellation), and `.zip`/`.tar.gz`/`.tar`/`.7z` archive compression & extraction with Zip Slip and Zip Bomb guards.
  - **Quick Image Studio**: Client-side HTML5 Canvas crop, rotate/straighten, flip, resize, color adjustments, and format/quality optimizer saving as a new version or copy.
  - **Real-Time Job Center**: Live Topbar activity badge, progress bars, job cancellation, and completion action toasts over SSE (`job.updated`).
- **Data Isolation**: `postgres`, `redis`, `backend`, `media-worker`, and `gotenberg` attach only to `nexdrive_net` and never expose ports to the host.
- **Documentation**:
  - [System Architecture](docs/architecture.md)
  - [Phase 2 Architecture & Specification](docs/phase2-spec.md)
  - [Database Schema](docs/db-schema.sql)
  - [OpenAPI 3.1 Contract](docs/openapi.yaml)
  - [Phase 2 Plugin & Processor Guide](docs/plugins.md)

---

## Local Quickstart

### Prerequisites
- Docker Engine & Docker Compose v2 (`docker compose`)
- Optional: `make` for convenience targets

### 1. Start immediately (Development / Evaluation)
`docker-compose.yml` provides safe development defaults so you can boot NexDrive without manually creating a `.env` file first:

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
# Generate a strong 48-byte JWT secret:
openssl rand -base64 48
```

Edit `.env` and set at minimum:
- `JWT_SECRET` (random string >= 32 characters)
- `POSTGRES_PASSWORD` (strong database password)
- `PUBLIC_URL` (canonical external URL, e.g. `https://drive.example.com`)
- Optionally `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD` to auto-seed the first admin user without `/setup`

Then start the stack:

```bash
docker compose up --build -d
```

### 3. Enabling Optional PDF OCR (`ocrmypdf` + `tesseract-ocr`)
OCR packages are excluded by default to keep `media-worker` lean. To enable `pdf.ocr`:

1. Set `INSTALL_OCR=true` and `ENABLE_OCR=true` in `.env`.
2. Rebuild and restart `media-worker` and `backend`:
   ```bash
   make build-ocr
   docker compose up -d
   ```

### Useful `Makefile` Commands

| Command | Action |
|---|---|
| `make up` | Build (if needed) and start all containers in detached mode |
| `make build` | Build/rebuild `backend`, `media-worker`, and `app-proxy` Docker images |
| `make build-ocr` | Rebuild `media-worker` with `INSTALL_OCR=true` (`ocrmypdf` + `tesseract-ocr`) |
| `make down` | Stop and remove containers and the bridge network |
| `make restart` | Restart all running containers |
| `make logs` | Stream recent logs from all services |
| `make logs-worker` | Stream recent logs from `media-worker` and `gotenberg` |
| `make ps` | Display container status and healthchecks |
| `make test` | Validate `docker compose config` and run backend/frontend checks |
| `make clean` | Tear down containers/volumes (keeps `./data/` intact) |

---

## Phase 2 Environment Variables & Resource Limits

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

### Container Resource Limits & Hardening
`docker-compose.yml` applies Proxmox-friendly caps and `no-new-privileges:true` to heavy Phase 2 services:
- **`gotenberg`**: `mem_limit: 1536m`, `cpus: 1.5`, `security_opt: ["no-new-privileges:true"]`
- **`media-worker`**: `mem_limit: 2048m`, `cpus: 2.0`, `security_opt: ["no-new-privileges:true"]`, plus hardened `/etc/ImageMagick-6/policy.xml` (`docker/imagemagick-policy.xml`) disabling dangerous coders (`HTTP`, `HTTPS`, `FTP`, `MVG`, `MSL`, `EPHEMERAL`, `URL`, `SHOW`, `WIN`, `PLT`, `PS*`, `EPS`, `PDF`, `XPS`, `LABEL`, `CAPTION`, `TEXT`) and capping ImageMagick `memory: 512MiB`, `map: 1GiB`, `disk: 2GiB`, `width/height: 16KP`, `time: 120s`.

---

## Proxmox VE Deployment Guide (VM or LXC)

### Recommended Host: Proxmox VM vs LXC
- **Debian/Ubuntu VM (Recommended)**: Best compatibility with Docker `overlay2`, clean kernel isolation, and straightforward ZFS/PBS snapshots. Allocate **2–4+ vCPUs** and **4–6 GB RAM** when running the full Phase 2 stack (`gotenberg` + `media-worker`), and attach your storage disk/dataset mounted at `/opt/nexdrive/data`.
- **Proxmox LXC (Supported)**:
  - Use a Debian 12 or Ubuntu 24.04 CT template.
  - Enable **Nesting** (`features: nesting=1`, plus `keyctl=1` for unprivileged CTs) in CT Options -> Features so Docker runs reliably.
  - Avoid running Docker inside an LXC backed directly by ZFS without `fuse-overlayfs` or a dedicated ext4/xfs mount for `/var/lib/docker`.

### Host Storage Layout
All persistent state is stored in four local bind mounts relative to `docker-compose.yml` (plus the ephemeral `nexdrive_worker_tmp` named volume for `/tmp/nexdrive-jobs`):

| Host Path / Volume | Container Path | Consumers | Contents |
|---|---|---|---|
| `./data/storage` | `/data/storage` | `backend`, `media-worker` | Immutable UUID-keyed & POSIX-mapped file blobs, `.versions/`, `.trash/` |
| `./data/thumbnails` | `/data/thumbnails` | `backend`, `media-worker` | Generated 300px WebP thumbnails |
| `./data/uploads` | `/data/uploads` | `backend`, `media-worker` | In-flight resumable chunk assembly files |
| `./data/postgres` | `/var/lib/postgresql/data` | `postgres` | PostgreSQL 16 database files |
| `nexdrive_worker_tmp` | `/tmp/nexdrive-jobs` | `media-worker` | Ephemeral per-job conversion/archive scratch directories |

On Proxmox, you can mount a larger ZFS dataset or host pass-through directory onto `/opt/nexdrive/data` before launching Docker Compose.

---

## Bind-Mount Permissions & Backups

### Container UID/GID Mapping
- Both **`backend`** and **`media-worker`** run as non-root user `nexdrive` with **UID `1000` / GID `1000`**.
  - On startup, `docker/entrypoint.sh` (`backend`) and `docker/worker-entrypoint.sh` (`media-worker`) ensure `STORAGE_DIR`, `THUMBNAILS_DIR`, `UPLOADS_DIR`, and `TEMP_JOBS_DIR` exist and are writable by `nexdrive`, attempting a graceful `chown` if needed before dropping privileges (`su-exec` / `gosu`).
  - If you pre-create directories on the Proxmox host (or use an unprivileged LXC bind mount), ensure UID/GID `1000:1000` owns them (or mapped subuid/subgid in unprivileged LXC):
    ```bash
    mkdir -p data/storage data/thumbnails data/uploads data/postgres
    chown -R 1000:1000 data/storage data/thumbnails data/uploads
    ```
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
*(Thumbnails in `./data/thumbnails` and temporary chunks in `./data/uploads` do not require long-term backup, though backing up `thumbnails` avoids regeneration.)*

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

`app-proxy` listens on plain HTTP (`${APP_PORT:-8080}:80`) and is designed to sit behind your TLS-terminating reverse proxy (Caddy, Traefik, Nginx Proxy Manager, or Cloudflare Tunnel).

1. **Set `PUBLIC_URL`**:
   ```env
   PUBLIC_URL=https://drive.example.com
   ```
   When `PUBLIC_URL` starts with `https://`, the backend automatically sets `COOKIE_SECURE=true` so `nexdrive_access`, `nexdrive_refresh`, and `nexdrive_pub` cookies require HTTPS.
2. **Explicit `COOKIE_SECURE` Override**:
   - Leave `COOKIE_SECURE=` blank for automatic derivation from `PUBLIC_URL`.
   - Set `COOKIE_SECURE=false` only if testing plain HTTP on LAN (`http://192.168.1.50:8080`).
3. **Set `TRUSTED_PROXIES`**:
   - Default: `127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`
   - Ensure your external reverse proxy's IP/CIDR is included so `X-Forwarded-For` and `X-Real-IP` are honored for audit logs and refresh-token IP tracking.
4. **External Proxy Requirements**:
   - Forward `Host`, `X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto: https`. (The internal `docker/nginx.conf` preserves an incoming `X-Forwarded-Proto` header automatically.)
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
