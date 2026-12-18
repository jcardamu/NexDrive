# NexDrive Phase 2 — Architecture & Engineering Specification

**Status:** Frozen (Phase 0 Baseline)  
**Target Workspace:** `c:\Users\carda\Desktop\NexDrive`  
**Contract Sources:** `docs/openapi.yaml`, `docs/db-schema.sql`, `backend/internal/database/migrations/000002_phase2.up.sql`

---

## 1. Codebase Audit Summary

### 1.1 What Phase 1 Already Provides
Inspection of the existing repository confirms a clean foundation ready for Phase 2 extension:
- **POSIX Human-Readable Storage (`backend/internal/storage/storage.go`, `db_sync.go`)**:
  - Active blobs live under `users/<safe_email>/...` and `spaces/<safe_slug>/...`, archived versions under `.versions/<space_id>/<node_id>/v<num>_<version_id>_<filename>`, and trashed blobs under `.trash/<space_id>/<node_id>/<version_id>_<filename>`.
  - Strict path containment (`EnsureContained`, `ResolveStorageKey`, `ResolveDirKey`) prevents traversal.
  - Streaming I/O (`SaveStreamToKey`, `CopyBlobToKey`, `MoveBlob`, `StreamZIP`) uses fixed 32 KiB buffers (`copyBufSize`) for O(1) RAM overhead.
  - Resumable chunked uploads (`backend/internal/handlers/uploads.go`) natively support `conflict_strategy: "replace"`, which archives the active version into `.versions/`, increments `node_versions.version_number`, updates `nodes.current_version_id`, and updates user/space storage usage transactionally.
- **Durable Job Pipeline (`backend/internal/jobs/asynq.go`, `processor.go`, `sidecar.go`, `thumbnail.go`, `purge.go`, `backend/internal/handlers/jobs_handlers.go`)**:
  - Asynq + Redis queue (`nexdrive:job`, `thumbnail:generate`, `@hourly` `trash:purge` & `uploads:cleanup`).
  - Thread-safe `ProcessorRegistry` (`Register`, `Get`, `List`) with `FileProcessor` interface (`Type()`, `Descriptor()`, `Process(ctx, ProcessRequest)`) and `ProcessorDeps` (`GetReadableNodePath`, `SaveProcessedOutputNode`).
  - Cancellation mechanism via `Client.SignalCancel` (`nexdrive:job:cancel:<job_id>` in Redis + `background_jobs.status = 'cancelled'`) polled every 1s by `Worker.handleProcessorJob`, cancelling `jobCtx`.
  - REST endpoints: `GET /api/v1/jobs/processors`, `GET /api/v1/jobs`, `POST /api/v1/jobs`, `GET /api/v1/jobs/{id}`, `DELETE /api/v1/jobs/{id}`.
- **Real-Time Event Stream (`backend/internal/events/events.go`)**:
  - Redis Pub/Sub (`nexdrive:events:user:<id>`, `nexdrive:events:space:<id>`) fanned out by `Hub.ServeSSE` at `GET /api/v1/events` with `node.created`, `node.updated`, `node.deleted`, `thumbnail.ready`, `job.updated`, and `heartbeat` events.
- **Frontend Extensibility (`frontend/src/plugins/`, `stores/jobStore.ts`, `hooks/useEventStream.ts`, `LightboxModal.tsx`, `AppShell.tsx`)**:
  - `PluginRegistry` supports MIME patterns, extensions, priority ordering, `Viewer`, `Editor`, `actions`, and `PluginContext` (`saveNodeContent` with `conflictStrategy: 'replace' | 'rename'`, `enqueueJob`, `toast`, `closeModal`, `downloadFile`).
  - `useEventStream` already handles `job.updated` and `node.*` events, updating `useJobStore` and invalidating TanStack Query caches.

### 1.2 Phase 1 Gaps & Required Adjustments
1. **Rich Job Results (`result_json`)**:
   - `background_jobs` lacks a `result_json` column to return structured metadata (e.g., `output_node_id`, `output_node_ids`, `space_id`, `parent_id`, `folder_id`, `output_name`, `original_size`, `output_size`, `savings_percent`, `extracted_count`).
   - Add `result_json JSONB NOT NULL DEFAULT '{}'::jsonb` to `background_jobs` (`000002_phase2.up.sql`), `models.BackgroundJob.ResultJSON`, `jobs.ProcessResult.ResultJSON`, `events.Envelope.ResultJSON`, `scanJobRow`/`CreateJob` in `jobs_handlers.go`, `handleProcessorJob` in `asynq.go`, and `SseJobEvent` / `useJobStore` on the frontend.
2. **Version vs. Copy & Folder Helpers in `ProcessorDeps`**:
   - `ProcessorDeps.SaveProcessedOutputNode` only creates a new node using `ResolveUniqueNameTx` (`rename`). Phase 2 PDF & Image tools require `save_mode: "new_version" | "copy"`, and batch conversions/archives require `CreateProcessedFolder` (idempotent folder creation + `node.created` event) and `SaveProcessedNewVersion` (locking `nodes`/`users`/`spaces`, checking quota delta, archiving previous version to `.versions/`, inserting `node_versions`, updating `nodes`, publishing `node.updated`).
   - `SaveProcessedOutputNode` and `SaveProcessedNewVersion` must set `thumbnail_status = 'pending'` and enqueue `TaskThumbnailGenerate` whenever the output MIME is previewable (`jobs.IsPreviewableMime(mimeType)`).
3. **API / Worker Split & Media Worker Runtime**:
   - `docker-compose.yml` currently runs a single `backend` container with `MODE=all` on `alpine:3.20` (`poppler-utils`, `libwebp-tools`).
   - Split into `backend` (`MODE=api`, lightweight Alpine) and `media-worker` (`MODE=worker`, `debian:bookworm-slim` with full media toolchain), sharing `./data/storage`, `./data/thumbnails`, and `./data/uploads`, plus a dedicated `gotenberg` (`gotenberg/gotenberg:8`) internal service.
   - Add a lightweight `/healthz` HTTP server in `main.go` when `MODE=worker` listening on `WORKER_HEALTH_PORT` (default `8081`) checking Postgres & Redis connectivity.
   - Replace hardcoded `Concurrency: 8` and `15*time.Minute` in `asynq.go` with `cfg.WorkerConcurrency` (`WORKER_CONCURRENCY`) and `cfg.JobTimeoutSeconds` (`JOB_TIMEOUT_SECONDS`).
   - Ensure `ProcessorRegistry` registers Phase 2 processor descriptors in both `MODE=api` (for `GET /api/v1/jobs/processors` and `GET /api/v1/convert/formats` capability discovery) and `MODE=worker` (for execution).
4. **Magic-Byte MIME & Media Config**:
   - Extend `config.Config` with `GOTENBERG_URL`, `WORKER_CONCURRENCY`, `FFMPEG_THREADS`, `JOB_TIMEOUT_SECONDS`, `TEMP_JOBS_DIR`, `ENABLE_OCR`, `WORKER_HEALTH_PORT`.
   - Update `PluginContext` and `LightboxModal.tsx` to allow plugins/editors to open directly from file cards/context menus as well as `LightboxModal` (supporting `Editor` mode alongside `Viewer`).

---

## 2. Module A — PDF Studio

### 2.1 Frontend Visual PDF Editor
Registered via `PluginRegistry` (higher priority than or integrated into `pdfViewerPlugin` with `Editor` + actions for `.pdf` / `application/pdf`):
- **Core Stack**: `pdfjs-dist` (high-DPI page rendering & text/annotation layer) + `fabric` (Fabric.js interactive per-page vector/object canvas overlay) + `pdf-lib` (non-destructive PDF byte manipulation & export).
- **Annotation & Editing Tools**:
  - **Text**: Add/edit text boxes with font family (Helvetica/Times/Courier/embedded), size, color, bold/italic, alignment.
  - **Freehand Pen & Highlighter**: Smooth path drawing with configurable stroke width, color, and semi-transparent highlighter mode.
  - **Shapes & Whiteout/Redact**: Rectangle, circle, line, arrow, plus opaque **Whiteout / Redact** boxes exported as solid rectangles covering underlying content (optionally rasterizing affected regions when hard redaction is chosen).
  - **Images & Stamps**: Insert PNG/JPEG/SVG stamps or images from local disk or directly from another NexDrive node; preset stamps (`APPROVED`, `CONFIDENTIAL`, `DRAFT`, custom).
  - **Signature Pad & Saved User Signatures**:
    - Draw signature (mouse/touch canvas), type signature (cursive styling rendered to PNG data URL), or upload transparent PNG/SVG.
    - Save/reuse/delete personal signatures via `GET /api/v1/signatures`, `POST /api/v1/signatures`, `DELETE /api/v1/signatures/{id}` stored in `user_signatures`.
  - **AcroForms & Flatten**: Detect interactive AcroForm fields (`PDFTextField`, `PDFCheckBox`, `PDFDropdown`, `PDFRadioGroup`) via `pdf-lib`, render editable controls aligned to widget coordinates, and support optional **Flatten Form & Annotations** on export.
  - **Undo / Redo**: Per-page and document-level command history stack (`Ctrl+Z` / `Ctrl+Y`).
- **Page Management Sidebar**:
  - Thumbnail strip with drag-and-drop page reordering.
  - Rotate individual/selected pages (90° CW, 90° CCW, 180°).
  - Delete pages (guarded against deleting the last remaining page), duplicate page, insert blank page (matching current or A4/Letter dimensions).
  - Extract selected pages to a new PDF or merge another PDF from NexDrive.
- **Persistence**:
  - **Save New Version**: Exports assembled PDF bytes via `pdf-lib` and uploads with `conflict_strategy: "replace"` (creating `node_versions` N+1 and archiving N into `.versions/`).
  - **Save Copy**: Exports assembled PDF bytes and uploads with `conflict_strategy: "rename"` (or user-specified filename/folder).

### 2.2 Backend Heavy PDF Tools (`media-worker`)
All endpoints validate read permission on input node(s), write permission on target space/parent, insert a `background_jobs` row, enqueue `TaskProcessorJob`, and return `201 BackgroundJob`. Every job runs in `TEMP_JOBS_DIR/<job_uuid>` via `exec.CommandContext(jobCtx, ...)`:

| Job Type | Endpoint | CLI Tool | Key Parameters | Result JSON Fields |
|---|---|---|---|---|
| `pdf.compress` | `POST /api/v1/pdf/compress` | `gs` (Ghostscript) | `level`: `low` (`/printer`), `medium` (`/ebook`), `high` (`/screen`); `save_mode`: `new_version\|copy` | `output_node_id`, `space_id`, `parent_id`, `output_name`, `original_size`, `output_size`, `savings_percent` |
| `pdf.protect` | `POST /api/v1/pdf/protect` | `qpdf` | `user_password`, `owner_password?`, `save_mode` (`--encrypt <user> <owner> 256 --`) | `output_node_id`, `space_id`, `parent_id`, `output_name` |
| `pdf.unlock` | `POST /api/v1/pdf/unlock` | `qpdf` | `password`, `save_mode` (`--password=<pw> --decrypt`) | `output_node_id`, `space_id`, `parent_id`, `output_name` |
| `pdf.watermark` | `POST /api/v1/pdf/watermark` | `pdfcpu` | `text`, `angle?`, `opacity?`, `font_size?`, `color?`, `page_range?`, `save_mode` | `output_node_id`, `space_id`, `parent_id`, `output_name` |
| `pdf.page_numbers` | `POST /api/v1/pdf/page-numbers` | `pdfcpu` | `position` (`top_left\|top_center\|top_right\|bottom_left\|bottom_center\|bottom_right`), `format?`, `start_number?`, `font_size?`, `save_mode` | `output_node_id`, `space_id`, `parent_id`, `output_name` |
| `pdf.extract` | `POST /api/v1/pdf/extract` | `qpdf` | `page_range`, `target_space_id?`, `target_parent_id?`, `output_name?` | `output_node_id`, `space_id`, `parent_id`, `output_name` |
| `pdf.merge` | `POST /api/v1/pdf/merge` | `qpdf` | `node_ids` (min 2), `target_space_id?`, `target_parent_id?`, `output_name` | `output_node_id`, `space_id`, `parent_id`, `output_name`, `merged_count` |
| `pdf.ocr` | `POST /api/v1/pdf/ocr` | `ocrmypdf` | `languages?` (e.g. `eng+spa`), `save_mode` (only enabled when `ENABLE_OCR=true`) | `output_node_id`, `space_id`, `parent_id`, `output_name` |

---

## 3. Module B — Universal Converter & Archives

### 3.1 Supported Format Matrix (`GET /api/v1/convert/formats` & `POST /api/v1/convert`)

| Category | Source Formats | Target Formats | Engine / Pipeline | Supported `options` |
|---|---|---|---|---|
| **Images** | `png`, `jpg`, `jpeg`, `webp`, `heic`, `heif`, `avif`, `tiff`, `bmp`, `gif`, `svg`, `ico` | `png`, `jpg`, `webp`, `avif`, `tiff`, `bmp`, `gif`, `ico`, `pdf` | `heif-convert` (HEIC/HEIF decode), `cwebp` (WebP encode), ImageMagick `convert` (hardened `policy.xml`), `pdf` via ImageMagick/`pdfcpu` (`images.to_pdf` when `merge_images_to_pdf: true`) | `quality` (1–100), `width`, `height`, `strip_exif`, `dpi` |
| **Office & Docs** | `docx`, `doc`, `odt`, `rtf`, `xlsx`, `xls`, `ods`, `pptx`, `ppt`, `odp`, `html`, `txt`, `md` | `pdf` | Gotenberg 8 (`/forms/libreoffice/convert` for Office/ODF/RTF/TXT, `/forms/chromium/convert/html` & `/markdown` for HTML/MD) | `dpi` |
| **Markup & Text** | `md`, `html`, `docx`, `odt`, `rtf`, `txt`, `epub`, `rst`, `tex` | `docx`, `html`, `md`, `txt`, `odt`, `rtf`, `epub` | `pandoc` (zero shell interpolation; explicit `-f`/`-t` format mapping) | — |
| **Tabular** | `csv`, `tsv`, `xlsx`, `ods` | `csv`, `xlsx`, `pdf` | Go (`encoding/csv` / `excelize`) for CSV<->XLSX; Gotenberg 8 LibreOffice for `-> pdf` | — |
| **PDF Export** | `pdf` | `png`, `jpg`, `webp`, `txt`, `docx` | `pdftoppm` + `cwebp`/ImageMagick (`png\|jpg\|webp`); `pdftotext` (`txt`); LibreOffice/Gotenberg or `pdftotext`+`pandoc` (`docx`) | `dpi` (default 150, max 600), `page_range`, `quality` |
| **Video** | `mp4`, `mkv`, `webm`, `mov`, `avi`, `m4v`, `flv`, `wmv` | `mp4`, `webm`, `mkv`, `mov`, `gif`, `mp3`, `aac`, `wav`, `flac`, `ogg`, `m4a` | `ffmpeg` + `ffprobe` (`-threads <FFMPEG_THREADS>`, `-progress pipe:1 -nostats`) | `resolution` (`original\|1080p\|720p\|480p\|360p`), `crf`, `remove_audio`, `start_time`, `end_time`, `bitrate` |
| **Audio** | `mp3`, `wav`, `flac`, `ogg`, `m4a`, `aac`, `opus`, `wma` | `mp3`, `wav`, `flac`, `ogg`, `m4a`, `aac`, `opus` | `ffmpeg` + `ffprobe` (`-progress pipe:1 -nostats`) | `bitrate` (e.g. `192k`, `320k`), `start_time`, `end_time` |

### 3.2 Batch & Media Progress Semantics
- `POST /api/v1/convert` accepts either single `node_id` OR batch `node_ids`:
  - When `merge_images_to_pdf: true` and all inputs are images with `target_format: "pdf"`, a single `images.to_pdf` job is queued producing one multi-page PDF.
  - Otherwise, batch jobs honor `batch_output_mode`:
    - `same_folder`: Outputs saved beside each source file (or in `target_space_id`/`target_parent_id` if provided).
    - `new_folder`: Creates a new destination folder (`output_name` or auto-named) and places all converted outputs inside it.
    - `zip`: Converts items into a temporary directory and saves a single `.zip` archive in the target folder.
  - Response returns `201` with `{ job?: BackgroundJob, jobs: BackgroundJob[] }` (`job` is populated when a single job is created; `jobs` always contains all created jobs in order).
- **FFmpeg Real-Time Progress & Cancellation**:
  - Probe input duration via `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 <input>` (accounting for `start_time`/`end_time` trim window).
  - Run `ffmpeg -progress pipe:1 -nostats ...` under `exec.CommandContext(jobCtx, ...)`. Parse `out_time_us=<n>` lines and throttle `req.Report` updates (e.g., every >= 2% delta or >= 1s) up to 99%.
  - On `DELETE /api/v1/jobs/{id}`, `jobCtx` cancels immediately, killing the `ffmpeg` child process and cleaning up `TEMP_JOBS_DIR/<job_uuid>`.

### 3.3 Archives (`POST /api/v1/archives/compress`, `POST /api/v1/archives/extract`)
- **Compress (`archive.compress`)**:
  - Accepts `node_ids` (files and/or folders; recursively traverses non-trashed children preserving relative paths), `format` (`zip` | `tar.gz`), `output_name`, optional `target_space_id`/`target_parent_id`.
  - Streams directly into a temp archive in `TEMP_JOBS_DIR/<job_uuid>`, enforces user/space quota, saves output node, and records `output_node_id`, `space_id`, `parent_id`, `output_name`, `entry_count` in `result_json`.
- **Extract (`archive.extract`)**:
  - Supports `.zip`, `.tar.gz`/`.tgz`, `.tar`, `.7z`.
  - Modes: `here` (current parent), `new_folder` (`folder_name` or archive stem via `ResolveUniqueNameTx`), `target_folder` (`target_space_id` + `target_parent_id`).
  - **Zip Slip Guard**: Reject any archive member whose normalized path is absolute, contains `..`, contains NUL bytes, or is a symlink/hardlink pointing outside the extraction directory; validate every destination path with `storage.EnsureContained`.
  - **Zip Bomb Guard**: Enforce hard bounds before/during extraction:
    - Max entries: `10,000` files/directories.
    - Max total uncompressed size: `2 GiB` (or remaining user/space quota, whichever is lower).
    - Max compression ratio check: if uncompressed > `10 MiB` and `uncompressed / compressed > 100`, abort with `ARCHIVE_RATIO_EXCEEDED`.
    - Wrap entry readers in `io.LimitReader` so forged headers cannot bypass byte limits.

---

## 4. Module C — Quick Image Studio

- **Frontend Plugin**: High-priority `Editor` + `Viewer` enhancement (`imageEditor` / integrated into `imageViewerPlugin` with an **"Editar imagen"** button when `canEdit` is true, plus file context-menu action).
- **Capabilities (100% Client-Side HTML5 Canvas / OffscreenCanvas)**:
  - **Crop**: Freeform + preset aspect ratios (`1:1`, `4:3`, `16:9`, `3:2`, `Original`).
  - **Transform**: Rotate 90° CW/CCW, fine-angle straighten (-45° to +45°), Flip Horizontal / Flip Vertical.
  - **Resize**: Width/Height pixel inputs with aspect-ratio lock toggle.
  - **Adjustments**: Live sliders for Brightness, Contrast, Saturation, Blur, Sharpen, Grayscale/Sepia presets, with instant Reset and Before/After comparison toggle.
  - **Format & Quality Optimizer**: Export as `image/png`, `image/jpeg`, or `image/webp` with quality slider (10–100%) and live estimated output file size readout before saving.
- **Persistence**:
  - **Save New Version**: Calls `ctx.saveNodeContent(node, blob, { conflictStrategy: 'replace', mimeType })` (keeping original filename when format matches or updating extension if format changed via copy).
  - **Save Copy**: Calls `ctx.saveNodeContent(node, blob, { conflictStrategy: 'rename', filename, mimeType })`.

---

## 5. Module D — Real-Time Job Center

- **SSE `job.updated` Enrichment**:
  - `events.Envelope` includes `result_json` (`map[string]any`) whenever a job updates/completes.
  - `useJobStore` merges `result_json` onto `BackgroundJob` records and tracks active/unread state.
- **Topbar Live Badge & Job Center Drawer/Popover**:
  - Topbar bell/activity button displays a live numeric/pulsing badge while any job is `queued` or `running`, plus unread completion dot.
  - Clicking opens an enhanced Job Center drawer/popover separating **Active Jobs** (live progress bar `%`, elapsed/type label, **Cancel** button calling `DELETE /api/v1/jobs/{id}`) and **Recent History** (completed, failed, cancelled).
- **Actionable Toasts & Auto-Refresh**:
  - On transition to `completed`, show a Sonner success toast with:
    - **"Abrir archivo"** (when `result_json.output_node_id` or `job.output_node_id` is present: fetches node metadata and opens `LightboxModal` / preview).
    - **"Ir a la carpeta"** (when `result_json.space_id` is present: navigates to `/drive/spaces/<space_id>` or `?folder=<folder_id || parent_id>`).
  - On transition to `failed`, show a Sonner error toast with the truncated failure message.
  - `useEventStream` invalidates `['jobs']`, `['nodes']`, `['spaces']`, `['search']`, `['auth', 'me']`, and `['node', output_node_id]` / `['node-versions', input_node_id]` so drive listings, version lists, and quota bars update automatically without reload.

---

## 6. Infrastructure & Security

### 6.1 Container Topology
```
app-proxy (Nginx :80 -> APP_PORT)
  ├── /api/* -> backend (MODE=api, Alpine, :8080)
  └── /*     -> static React SPA
                    │
        ┌───────────┴───────────┐
        ▼                       ▼
   postgres:16             redis:7 (Asynq + SSE Pub/Sub)
        ▲                       ▲
        └───────────┬───────────┘
                    │
             media-worker (MODE=worker, debian:bookworm-slim, :8081 /healthz)
                    │
                    ▼
               gotenberg (gotenberg/gotenberg:8, internal :3000, no host ports)
```

- **Shared Volumes** between `backend` and `media-worker`:
  - `./data/storage:/data/storage`
  - `./data/thumbnails:/data/thumbnails`
  - `./data/uploads:/data/uploads`
- **Ephemeral Job Workspace**: `TEMP_JOBS_DIR` (default `/tmp/nexdrive-jobs`) inside `media-worker`, cleaned per job (`defer os.RemoveAll(jobDir)`) and swept on startup.

### 6.2 Environment Variables
| Variable | Default | Purpose |
|---|---|---|
| `GOTENBERG_URL` | `http://gotenberg:3000` | Internal Gotenberg 8 HTTP endpoint |
| `WORKER_CONCURRENCY` | `4` | Asynq concurrent worker goroutines in `media-worker` |
| `FFMPEG_THREADS` | `2` | `-threads` cap passed to `ffmpeg` invocations |
| `JOB_TIMEOUT_SECONDS` | `900` | Default Asynq task timeout & subprocess deadline |
| `TEMP_JOBS_DIR` | `/tmp/nexdrive-jobs` | Scratch workspace root for per-job UUID directories |
| `ENABLE_OCR` | `false` | Enables `pdf.ocr` (`ocrmypdf` + `tesseract-ocr`) when `true` |
| `WORKER_HEALTH_PORT` | `8081` | HTTP port for `media-worker` `GET /healthz` probe |

### 6.3 Recommended Resource Limits
- `gotenberg`: `mem_limit: 1536m`, `cpus: "1.5"`, `security_opt: ["no-new-privileges:true"]`.
- `media-worker`: `mem_limit: 2048m`, `cpus: "2.0"`, `security_opt: ["no-new-privileges:true"]`.

### 6.4 Security Controls
1. **Zero Shell Execution**: All subprocesses (`gs`, `qpdf`, `pdfcpu`, `pdftoppm`, `pdftotext`, `convert`, `heif-convert`, `cwebp`, `ffmpeg`, `ffprobe`, `pandoc`, `7z`, `ocrmypdf`) MUST be invoked exclusively via `exec.CommandContext(ctx, binary, args...)` with explicit argument slices—never `sh -c` or string concatenation.
2. **UUID-Scoped Temp Paths**: Every job allocates `filepath.Join(cfg.TempJobsDir, jobID.String())` and validates relative filenames against traversal before opening or writing.
3. **Magic-Byte MIME Verification**: Before dispatching files to image/PDF/archive decoders, inspect file magic bytes (`http.DetectContentType` / header signatures for PDF `%PDF-`, PNG, JPEG, WebP, HEIC `ftyp`, ZIP `PK`, GZIP `\x1f\x8b`, 7z `7z\xbc\xaf\x27\x1c`) and reject mismatched/malicious disguises.
4. **Hardened ImageMagick `policy.xml`**: Ship a custom `/etc/ImageMagick-6/policy.xml` (or IM7 equivalent) in `docker/media-worker.Dockerfile` disabling dangerous coders (`PS`, `PS2`, `PS3`, `EPS`, `PDF`, `XPS`, `HTTPS`, `HTTP`, `FTP`, `MVG`, `MSL`, `TEXT`, `LABEL`, `URL`, `CAPTION`) and capping `memory` (`512MiB`), `map` (`1GiB`), `disk` (`2GiB`), `width`/`height` (`16KP`), and `time` (`120`).
5. **Quota & Permission Enforcement**:
   - API handlers verify `CanRead` on all input `node_id`s and `CanWrite` on the target space/parent before queuing a job.
   - `media-worker` re-verifies read/write access and locks `users` + `spaces` rows (`FOR UPDATE`) to enforce `storage_quota_bytes` before committing any output node or new version, rolling back and deleting temp/disk blobs on quota failure.
