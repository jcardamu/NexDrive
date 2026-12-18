# NexDrive

NexDrive is a fast, lightweight, self-hosted cloud drive and file-collaboration platform designed for low-footprint self-hosting with strong security boundaries, O(1)-RAM resumable chunked uploads, HTTP Range zero-copy streaming, real-time SSE synchronization, and clean Phase 2 extensibility.

---

## Architecture Overview

```text
Internet / LAN
      │
      ▼
[ External TLS Proxy (optional: Caddy / Traefik / NPM) ]
      │
      ▼  :${APP_PORT:-8080} -> :80
┌──────────────────────────────────────────────────────────┐
│  Docker Bridge Network: nexdrive_net (isolated)          │
│                                                          │
│  ┌────────────────┐     /api/*     ┌──────────────────┐  │
│  │   app-proxy    │ ─────────────► │     backend      │  │
│  │ (Nginx 1.27 +  │   (buffering   │ (Go 1.23 + Chi + │  │
│  │  React SPA)    │      off)      │  Asynq worker)   │  │
│  └────────────────┘                └────────┬─────────┘  │
│                                             │            │
│                         ┌───────────────────┴─────┐      │
│                         ▼                         ▼      │
│                ┌────────────────┐        ┌────────────┐  │
│                │   postgres     │        │   redis    │  │
│                │ (PostgreSQL 16)│        │ (Redis 7)  │  │
│                │  no host port  │        │no host port│  │
│                └────────────────┘        └────────────┘  │
└──────────────────────────────────────────────────────────┘
```

### Core Stack & Design
- **Edge & Frontend (`app-proxy`)**: React 18, TypeScript, Vite, Tailwind CSS, TanStack Query served by Nginx 1.27 (`docker/nginx.conf`), with immutable caching for `/assets/`, no-cache for `index.html`, and unbuffered reverse proxying for `/api/` (SSE, chunked uploads, Range streams, and streaming ZIPs).
- **Backend (`backend`)**: Static Go 1.23 binary (`CGO_ENABLED=0`) using Chi v5, `pgx/v5`, embedded `golang-migrate` migrations, Argon2id password hashing, dual Cookie + Bearer JWT auth, O(1)-RAM `WriteAt` chunk assembly, and Asynq background workers (`MODE=all|api|worker`).
- **Thumbnails**: Pure Go image decoding + `cwebp` (`libwebp-tools`) and `pdftoppm` (`poppler-utils`) generating `300px` WebP previews asynchronously.
- **Data Isolation**: PostgreSQL 16 and Redis 7 are attached only to `nexdrive_net` and never expose ports to the host.
- **Documentation**:
  - [System Architecture](docs/architecture.md)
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

### Useful `Makefile` Commands

| Command | Action |
|---|---|
| `make up` | Build (if needed) and start all containers in detached mode |
| `make build` | Build/rebuild backend and frontend Docker images |
| `make down` | Stop and remove containers and the bridge network |
| `make restart` | Restart all running containers |
| `make logs` | Stream recent logs from all services |
| `make ps` | Display container status and healthchecks |
| `make test` | Validate `docker compose config` and run backend/frontend checks |
| `make clean` | Tear down containers/volumes (keeps `./data/` intact) |

---

## Proxmox VE Deployment Guide (VM or LXC)

### Recommended Host: Proxmox VM vs LXC
- **Debian/Ubuntu VM (Recommended)**: Best compatibility with Docker `overlay2`, clean kernel isolation, and straightforward ZFS/PBS snapshots. Allocate 2+ vCPUs, 2–4 GB RAM, and attach your storage disk/dataset mounted at `/opt/nexdrive/data`.
- **Proxmox LXC (Supported)**:
  - Use a Debian 12 or Ubuntu 24.04 CT template.
  - Enable **Nesting** (`features: nesting=1`, plus `keyctl=1` for unprivileged CTs) in CT Options -> Features so Docker runs reliably.
  - Avoid running Docker inside an LXC backed directly by ZFS without `fuse-overlayfs` or a dedicated ext4/xfs mount for `/var/lib/docker`.

### Host Storage Layout
All persistent state is stored in four local bind mounts relative to `docker-compose.yml`:

| Host Path | Container Path | Contents |
|---|---|---|
| `./data/storage` | `/data/storage` | Immutable UUID-keyed file blobs (`{space_id}/{node_uuid}/{version_uuid}`) |
| `./data/thumbnails` | `/data/thumbnails` | Generated 300px WebP thumbnails |
| `./data/uploads` | `/data/uploads` | In-flight resumable chunk assembly files |
| `./data/postgres` | `/var/lib/postgresql/data` | PostgreSQL 16 database files |

On Proxmox, you can mount a larger ZFS dataset or host pass-through directory onto `/opt/nexdrive/data` before launching Docker Compose.

---

## Bind-Mount Permissions & Backups

### Container UID/GID Mapping
- **`backend`** runs as non-root user `nexdrive` with **UID `1000` / GID `1000`**.
  - On startup, `/usr/local/bin/entrypoint.sh` creates `STORAGE_DIR`, `THUMBNAILS_DIR`, and `UPLOADS_DIR`, checks write access as `nexdrive`, and attempts a graceful `chown` if needed before dropping privileges via `su-exec`.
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
- **Optional Sidecar Containers**: Heavy tools (such as LibreOffice/Gotenberg or FFmpeg) can be attached as an isolated container on `nexdrive_net` and wired to the backend via `CONVERTER_SIDECAR_URL=http://converter:3000`.
