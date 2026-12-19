# NexDrive Phase 4 — Modular & Toggleable Office Suite Specification

**Status:** Frozen Contract (Phase 0 Architecture)  
**Scope:** ONLYOFFICE Document Server (toggleable profile) + Embedded/Custom OOXML Templates + Native Markdown/Code Editor

---

## 1. Repository Audit Summary (Integration Points)

| Area | File(s) | Current Behavior | Phase 4 Integration Point |
|------|---------|-----------------|---------------------------|
| **CSP & Security Headers** | `docker/security-headers.inc` | Sets `X-Frame-Options "DENY" always;`, `connect-src 'self';`, no explicit `frame-src` (inherits `default-src 'self'`). | Add `frame-src 'self';` and `connect-src 'self' ws: wss:;` while keeping `X-Frame-Options: DENY` globally. |
| **Nginx Reverse Proxy** | `docker/nginx.conf` | Listens on `:8080`, `read_only: true`, proxies `/api/` and `/tus/` to `http://backend:8080`, serves SPA with `security-headers.inc`. No `/office/` block or Docker DNS resolver. | Add `location ^~ /office/` with `resolver 127.0.0.11 valid=30s ipv6=off;`, dynamic `$onlyoffice_upstream`, WebSocket headers, isolated `X-Frame-Options: SAMEORIGIN`, and `@office_unavailable` returning `503` JSON. |
| **Compose & Env** | `docker-compose.yml`, `.env.example`, `Makefile` | Services: `postgres`, `redis`, `gotenberg`, `backend`, `media-worker`, `app-proxy`, optional `clamav` (`--profile antivirus`). | Add optional `onlyoffice` service under `--profile office`, plus `ENABLE_OFFICE_SUITE`, `OFFICE_JWT_SECRET`, `ONLYOFFICE_INTERNAL_HOST`, `ONLYOFFICE_INTERNAL_URL`, `INTERNAL_BACKEND_URL`. |
| **Config Loader** | `backend/internal/config/config.go` | Fails fast in production (`APP_ENV=production`) if `JWT_SECRET` or `APP_ENCRYPTION_KEY` is missing/short/placeholder. Uses `parseBoolEnv` / `getEnv`. | Parse Office vars; enforce `OFFICE_JWT_SECRET` (>= 32 bytes, non-placeholder in prod) **only** when `ENABLE_OFFICE_SUITE=true`. |
| **Local Storage** | `backend/internal/storage/storage.go` | Manages `users/`, `spaces/`, `.versions/`, `.trash/`, and legacy UUID keys via `ResolveStorageKey`, `SaveStreamToKey`, `MoveBlob`, `CopyBlobToKey`, `DeleteBlob`. | Extend `splitValidateKeySegments` / `ResolveStorageKey` / `ResolveDirKey` / `IsManagedInternalKey` to allow the `.templates/` managed namespace (`.templates/{user_id}/{template_id}.{ext}`). |
| **Nodes & Quota Locking** | `backend/internal/handlers/nodes.go`, `backend/internal/handlers/uploads.go` | Enforces strict `FOR UPDATE` lock order `users -> spaces` to avoid AB/BA deadlocks; archives overwritten blobs to `.versions/{space_id}/{node_id}/v{num}_{version_id}_{filename}`; enforces `scan_status != 'infected'`. | Reuse the exact `users -> spaces` lock order, `.versions/` archiving, and thumbnail/antivirus enqueue flow for `PUT /api/v1/nodes/{id}/content`, `POST /api/v1/office/documents`, and ONLYOFFICE callback saves. |
| **Real-Time Events (SSE)** | `backend/internal/events/events.go` | Redis Pub/Sub prefix `nexdrive:events:{user\|space}:{id}` with `Envelope` struct fanned out by `Hub.ServeSSE`. | Extend `Envelope` with optional Office metadata fields (e.g. `ActiveEditors []OfficeEditorPresence`, `Reason string`) and publish `office.editing`, `office.saved`, `office.save_error` via `PublishToSpace`. |
| **Background Jobs** | `backend/internal/jobs/formats.go`, `backend/internal/jobs/converter.go` | Gotenberg 8 converts Office/Markdown/HTML -> PDF; Pandoc converts markup formats; `go-tabular` handles CSV/TSV <-> XLSX. | Reuse Gotenberg for Markdown "Export to PDF" and keep Phase 2 converter available when `ENABLE_OFFICE_SUITE=false`. Reuse LibreOffice/Gotenberg or Pandoc/Excelize for legacy `.doc`/`.xls`/`.ppt`/`.csv` conversion via `POST /api/v1/office/files/{nodeId}/convert-editable`. |
| **CSRF & Auth Middleware** | `backend/internal/security/csrf.go`, `backend/internal/auth/jwt.go` | CSRF middleware already exempts pure `Authorization: Bearer <token>` requests without auth cookies. Cookie-based mutations require double-submit `X-CSRF-Token`. | Keep `POST /api/v1/office/callback` and `GET /api/v1/office/files/{nodeId}/content` outside user-session `auth.Authenticate` (verified via scoped HS256 JWT signed with `OFFICE_JWT_SECRET`). Also exempt `/api/v1/office/callback` in `isCSRFBootstrapPath` so server-to-server callbacks sending body `token` without cookies always pass even behind stripping proxies. |
| **Audit Logging** | `backend/internal/security/audit.go` | Persists `AuditEvent` to `security_audit_logs`; triggers `WebhookNotifier.Notify` for `HIGH`/`CRITICAL`. | Add `EventOfficeCallbackRejected` (`HIGH`), `EventOfficeDocSaved` (`INFO`), `EventOfficeTemplateCreated` (`INFO`). |
| **ForceSave Hooks** | `backend/internal/handlers/system_auth.go` (`PostAuthLogout`), `sharing_public.go` (`UpdateNodeShare`, `DeleteNodeShare`, `DeletePublicLink`), `admin_spaces.go` (`UpdateSpaceMember`, `RemoveSpaceMember`) | Revokes sessions/shares/memberships immediately in PostgreSQL. | Trigger best-effort non-blocking ForceSave via `/coauthoring/CommandService.ashx` when a user logs out or loses edit permission on an actively edited Office document (when `ENABLE_OFFICE_SUITE=true`). |
| **Plugin Registry** | `frontend/src/plugins/registry.ts`, `index.ts`, `types.ts` | Priority-sorted plugin registry matching `mimeTypes` / `mimePatterns` / `extensions` with `Viewer`, `Editor`, `actions`. | Register Office Viewer/Editor plugin conditionally based on capabilities (higher priority than fallback) and upgrade Markdown/Code viewer/editor plugin (always enabled, even when Office Suite is OFF). |
| **AppShell** | `frontend/src/components/layout/AppShell.tsx` | Renders `+ Nuevo` Radix dropdown (`Nueva carpeta`, `Subir archivo`, `Subir carpeta`). | Add creation submenu: `Documento (.docx)`, `Hoja de cálculo (.xlsx)`, `Presentación (.pptx)` (when `office_enabled`), `Nota Markdown (.md)` (always), and `Desde plantilla…` (when `office_enabled`). |
| **PublicSharePage** | `frontend/src/pages/PublicSharePage.tsx` | Unauthenticated `/s/{token}` page with optional password unlock and `LightboxModal` (`readOnly={true}`). | Fetch public `GET /api/v1/capabilities` to decide whether to open shared Office files via `GET /api/v1/office/public/{token}/config` (read-only ONLYOFFICE view) or fall back to download/Phase 2 preview. |
| **AdminPage** | `frontend/src/pages/AdminPage.tsx` | Tabs: `overview` and `security`. | Display Office Suite runtime status card fed by `GET /api/v1/office/status` (enabled/starting/ready/disabled + health message). |
| **API Client & Types** | `frontend/src/api/client.ts`, `frontend/src/api/schema.d.ts`, `docs/openapi.yaml` | OpenAPI 3.1.0 contract validated with `openapi-typescript`. | Add Phase 4 schemas and 13 endpoints to `docs/openapi.yaml` and regenerate `frontend/src/api/schema.d.ts`. |

---

## 2. Runtime Feature Flags Contract

### `GET /api/v1/capabilities` (Public / Unauthenticated)
Must work without authentication so both the authenticated app and `/s/{token}` (`PublicSharePage`) know which features are active. Never returns `503` when Office is disabled; always returns `200 OK` with live flags.

```json
{
  "office_enabled": true,
  "office_ready": false,
  "office_starting": true,
  "markdown_editor_enabled": true,
  "pdf_studio_enabled": true,
  "image_studio_enabled": true,
  "converter_enabled": true,
  "antivirus_enabled": false,
  "office_extensions": ["docx", "xlsx", "pptx", "odt", "ods", "odp", "rtf", "doc", "xls", "ppt", "csv"]
}
```

Field derivation rules:
- `office_enabled`: `cfg.EnableOfficeSuite` (`ENABLE_OFFICE_SUITE`).
- `office_ready`: `office_enabled` AND cached healthcheck to `ONLYOFFICE_INTERNAL_URL + "/healthcheck"` returned HTTP 200 with body `"true"` within the last 10 seconds.
- `office_starting`: `office_enabled && !office_ready` (ONLYOFFICE container boots in ~20–45s; UI shows a non-blocking "Iniciando suite ofimática..." state while polling).
- `markdown_editor_enabled`: always `true` (independent of ONLYOFFICE).
- `pdf_studio_enabled`: always `true`.
- `image_studio_enabled`: always `true`.
- `converter_enabled`: `cfg.GotenbergURL != ""` (or Pandoc/ImageMagick availability — true by default in NexDrive Compose).
- `antivirus_enabled`: `cfg.EnableAntivirus`.
- `office_extensions`: canonical list of Office extensions handled by ONLYOFFICE when enabled: `["docx", "xlsx", "pptx", "odt", "ods", "odp", "rtf", "doc", "xls", "ppt", "csv"]` (editable natively: `docx`, `xlsx`, `pptx`, `odt`, `ods`, `odp`, `rtf`, `csv`; legacy read/convert: `doc`, `xls`, `ppt`). When `office_enabled=false`, the server still returns the static supported list (or empty if desired — **contract decision:** return `[]` when `office_enabled=false` so clients cannot accidentally route files to ONLYOFFICE).

### `GET /api/v1/office/status` (Authenticated)
Returns detailed Office Suite runtime status for the UI and Admin dashboard.

- When `ENABLE_OFFICE_SUITE=false`: returns `200 OK` with `{ "enabled": false, "ready": false, "starting": false, "status": "disabled", "message": "Office suite is disabled (ENABLE_OFFICE_SUITE=false)", "checked_at": null, "supported_extensions": [] }`.
  *(Note: all operational `/api/v1/office/*` routes return `503 OFFICE_SUITE_DISABLED`; `GET /api/v1/office/status` intentionally returns `200 OK` so `AdminPage` and UI badges can inspect state cleanly without console 503 errors. `GET /api/v1/capabilities` is also `200 OK`.)*
- When `ENABLE_OFFICE_SUITE=true`: returns `200 OK` with cached healthcheck result (`status: "ready" | "starting" | "unavailable"`), `checked_at` (RFC 3339), `supported_extensions`.

---

## 3. Mode OFF vs Mode ON Matrix

| Dimension | Mode OFF (`ENABLE_OFFICE_SUITE=false`, default) | Mode ON (`ENABLE_OFFICE_SUITE=true`) |
|-----------|------------------------------------------------|--------------------------------------|
| **Docker Profile** | Default `docker compose up` (no `onlyoffice` container) | `docker compose --profile office up` |
| **ONLYOFFICE RAM / CPU** | **0 MB RAM / 0% CPU** | Container allocated (e.g. `mem_limit: 2048m`, `cpus: 2.0`) |
| **`OFFICE_JWT_SECRET`** | **Not required**, even when `APP_ENV=production` | **Required >= 32 bytes** (and non-placeholder) when `APP_ENV=production`; dev fallback warning otherwise |
| **Backend Health Pings** | **Zero** outbound HTTP requests to `onlyoffice` | Cached **10-second** TTL GET to `${ONLYOFFICE_INTERNAL_URL}/healthcheck` (default `http://onlyoffice:80/healthcheck`); **non-blocking startup** (backend becomes healthy even while ONLYOFFICE is booting) |
| **`GET /api/v1/capabilities`** | `200 OK`, `office_enabled: false`, `office_ready: false`, `office_starting: false`, `office_extensions: []` | `200 OK`, live `office_ready` / `office_starting` flags |
| **`/api/v1/office/*` (except `/status`)** | `503 Service Unavailable` with `{"error":{"code":"OFFICE_SUITE_DISABLED","message":"Office suite is disabled"}}` | Active |
| **Nginx `/office/` Proxy** | Dynamic DNS resolution via `resolver 127.0.0.11 valid=30s ipv6=off;` + `$onlyoffice_upstream` variable -> **Nginx boots cleanly without `onlyoffice` running**; requests hit `@office_unavailable` returning `503` JSON | Proxies seamlessly to `onlyoffice:80` (HTTP + WebSocket upgrades) with `X-Frame-Options: SAMEORIGIN` |
| **Frontend UX** | Graceful degradation: hides ONLYOFFICE "Edit in Office" buttons and Office creation items; keeps **Native Markdown/Code Editor** and **Phase 2 Converter** (`PDF`, `DOCX`, `XLSX`, etc.) fully available; Office files show clean fallback with Download + Convert to PDF | Full ONLYOFFICE inline viewer/editor, real-time co-editing presence, Templates Gallery, ForceSave |

---

## 4. Environment Configuration Contract

| Variable | Default | Required | Purpose |
|----------|---------|----------|---------|
| `ENABLE_OFFICE_SUITE` | `false` | No | Master runtime toggle for ONLYOFFICE integration. |
| `OFFICE_JWT_SECRET` | `""` | Prod **only** when `ENABLE_OFFICE_SUITE=true` | HS256 secret (>= 32 bytes) used exclusively for scoped Office JWTs and ONLYOFFICE Document Server JWT (`JWT_SECRET` inside the `onlyoffice` container). **Must be distinct from main `JWT_SECRET`.** |
| `ONLYOFFICE_INTERNAL_HOST` | `onlyoffice` | No | Hostname allowlist entry for Anti-SSRF validation when downloading saved documents or calling CommandService. |
| `ONLYOFFICE_INTERNAL_URL` | `http://onlyoffice:80` | No | Internal base URL for `/healthcheck` and `/coauthoring/CommandService.ashx`. |
| `INTERNAL_BACKEND_URL` | `http://backend:8080` | No | Internal base URL injected into ONLYOFFICE config (`document.url` and `editorConfig.callbackUrl`) so Document Server fetches/callbacks over the Docker bridge network. |

---

## 5. `document.key` Formula

ONLYOFFICE uses `document.key` to identify a cached document editing session and invalidate stale caches whenever a file changes externally or restores a version.

```text
raw = node_id + ":" + current_version_id + ":" + updated_at_unix_nano
document.key = lowercase_hex(SHA256(raw))[:40]
```

Properties:
- Input format: `<node_id UUID lowercase>:<current_version_id UUID lowercase>:<updated_at.UTC().UnixNano() decimal>` (if `current_version_id` is nil, reject with `400 INVALID_NODE`).
- Output: **40 lowercase hexadecimal characters** (`[0-9a-f]{40}`), well within ONLYOFFICE's 128-character limit and containing only safe characters.
- Determinism: All co-editors opening the same version receive the **exact same `document.key`**, enabling real-time collaborative editing. Any new saved version, version restore, or fast-save edit automatically rotates `current_version_id` and `updated_at`, generating a fresh key.

---

## 6. URL Separation (External Browser vs Internal Docker Network)

Never expose internal container hostnames to the browser, and never route Document Server callbacks through the external TLS/Cloudflare edge.

| Consumer | Purpose | URL Pattern |
|----------|---------|-------------|
| **Browser** | Load ONLYOFFICE JS API | `/office/web-apps/apps/api/documents/api.js` (same-origin via Nginx) |
| **Browser** | ONLYOFFICE iframe & WebSockets | `/office/...` (same-origin via Nginx) |
| **ONLYOFFICE -> Backend** | Download document content | `${INTERNAL_BACKEND_URL}/api/v1/office/files/{nodeId}/content?token={scopedJwt}` |
| **ONLYOFFICE -> Backend** | Save / presence callback | `${INTERNAL_BACKEND_URL}/api/v1/office/callback?nodeId={nodeId}&token={scopedJwt}` |
| **Backend -> ONLYOFFICE** | Healthcheck | `${ONLYOFFICE_INTERNAL_URL}/healthcheck` |
| **Backend -> ONLYOFFICE** | ForceSave command | `${ONLYOFFICE_INTERNAL_URL}/coauthoring/CommandService.ashx` |

Default values on `nexdrive_net`: `INTERNAL_BACKEND_URL=http://backend:8080`, `ONLYOFFICE_INTERNAL_URL=http://onlyoffice:80`.

---

## 7. Security: Scoped JWT, Callback Verification, Anti-SSRF & Audit

### 7.1 Scoped Office JWT (HS256, `OFFICE_JWT_SECRET`, 10m TTL)
Distinct from NexDrive session JWTs (`auth.JWTManager`). Signed with `OFFICE_JWT_SECRET` using HS256 (`jwt.SigningMethodHS256`, reject `none` and all other algs).

```go
type ScopedClaims struct {
    NodeID       string `json:"node_id"`
    UserID       string `json:"user_id,omitempty"`       // empty for public share view
    Action       string `json:"action"`                  // "content" | "callback" | "config"
    CanEdit      bool   `json:"can_edit"`
    PublicLinkID string `json:"public_link_id,omitempty"` // non-empty for /s/{token} view
    jwt.RegisteredClaims                                 // iss: "nexdrive-office", exp: now + 10m, iat: now
}
```

Validation rules:
- `GET /api/v1/office/files/{nodeId}/content?token={scopedJwt}`: verifies HS256 signature, `exp`, `iss == "nexdrive-office"`, `claims.Action == "content"`, and `claims.NodeID == nodeId`. If `PublicLinkID` is set, re-checks link existence/expiration; otherwise checks `node.TrashedAt == nil` and `node.ScanStatus != "infected"`. Streams file using `storage.ServeFileContent` (or raw stream with `Content-Type`, `X-Content-Type-Options: nosniff`).
- **Config Token (`token` field inside Editor Config JSON):** ONLYOFFICE Document Server itself requires a signed config payload JWT (`JWT_ENABLED=true` in container). Sign the entire returned `config` object with `OFFICE_JWT_SECRET` (HS256) and include it as top-level `token` in the config response.

### 7.2 Callback Verification (`POST /api/v1/office/callback`)
1. Extract JWT from **both/either**:
   - `Authorization: Bearer <jwt>` header (preferred; sent by ONLYOFFICE when `JWT_ENABLED=true`).
   - Query param `?token={scopedJwt}` (our scoped callback token).
   - JSON body `token` field (ONLYOFFICE signed callback envelope).
2. **Strict Verification:**
   - The scoped query `?token=` MUST be valid, unexpired, `Action == "callback"`, and match `nodeId` query param (`claims.NodeID == nodeId`).
   - If `Authorization: Bearer` header or body `token` is present, it MUST also verify cleanly with `OFFICE_JWT_SECRET` HS256; its `payload` (if wrapping callback data) overrides/matches the body fields. If **both** header and body `token` are absent when `APP_ENV=production` or header/body fails validation, **reject immediately**.
   - On ANY verification failure (invalid sig, expired, alg mismatch, `node_id` mismatch, missing `can_edit` on save, SSRF violation):
     - Emit audit event `OFFICE_CALLBACK_REJECTED` (severity `HIGH` -> triggers security webhook!).
     - Return HTTP `403` (or `401`) with `{"error": 1}`.
     *(Note: ONLYOFFICE expects `{"error": 0}` for success and non-zero `{"error": 1}` on failure.)*
3. **Database Re-check on Save (`status 2` or `6`):**
   - Verify `claims.CanEdit == true` AND `claims.UserID != ""` AND the user still has write permission (`h.Perm.CheckNode(ctx, userID, nodeID)` -> `CanWrite == true`) and node is not trashed/infected.
   - If the user lost permission between opening and saving, reject with `OFFICE_CALLBACK_REJECTED` and `{"error": 1}`.

### 7.3 Anti-SSRF Guard (Downloading Saved Files & CommandService)
When callback status `2` or `6` supplies `payload.url`, the backend downloads the updated document bytes from that URL. To eliminate SSRF:
- Parse URL strictly; allow only `http` or `https`.
- Match `u.Hostname()` (case-insensitive) against the strict allowlist derived from `ONLYOFFICE_INTERNAL_HOST` (default `onlyoffice`, optionally comma-separated if ever expanded). Never allow arbitrary IPs, `localhost`, `127.0.0.1`, `169.254.169.254`, or external domains unless explicitly configured.
- Configure a custom `http.Client` whose `CheckRedirect` re-validates **every redirect target** against the same host allowlist and returns an error immediately if redirected to a non-allowed host (max 3 redirects).
- Cap downloaded response size with `io.LimitReader` (default 250 MiB) to guard against decompression/response bombs.
- Return `OFFICE_CALLBACK_REJECTED` audit event if SSRF check fails.

### 7.4 Callback Status Matrix

| Status | Meaning | Backend Action |
|--------|---------|----------------|
| `1` | Document is being edited | Update Redis presence set `office:editing:{nodeId}` (TTL 30m) with active `users` / `actions`; publish SSE `office.editing` to space. Return `{"error": 0}`. |
| `2` | Document ready for saving (last editor closed) | Require `can_edit` + live perm check; SSRF-safe download; save as new `node_versions` row with `users -> spaces` lock & `.versions/` archive; update `nodes`; clear Redis presence key; publish SSE `office.saved`; emit audit `OFFICE_DOC_SAVED`; enqueue thumbnail/antivirus scan if enabled. Return `{"error": 0}`. |
| `3` | Document saving error | Publish SSE `office.save_error` to space with error details; log warning. Return `{"error": 0}`. |
| `4` | Document closed with no changes | Remove disconnected user(s) / clear Redis presence key `office:editing:{nodeId}`; publish SSE `office.editing` with updated editor list. Return `{"error": 0}`. |
| `6` | ForceSave (manual or triggered by NexDrive) | Same atomic versioned save pipeline as status `2`, **except** do NOT clear `office:editing:{nodeId}` (editors may still have the document open). Publish SSE `office.saved`; emit audit `OFFICE_DOC_SAVED`. Return `{"error": 0}`. |
| `7` | Error while ForceSaving | Publish SSE `office.save_error` to space; log warning. Return `{"error": 0}`. |

### 7.5 Redis Presence Key & SSE Events
- **Redis Key:** `office:editing:{nodeId}` (string JSON or hash keyed by `user_id`), TTL `30 minutes`, refreshed on status `1` / `6`. Value stores `[{ user_id, name, email, since }]`.
- **SSE Events** (published via `events.Publisher.PublishToSpace(ctx, node.SpaceID, env)`):
  - `office.editing`: `{ event: "office.editing", space_id, node_id, active_editors: [...], timestamp }`
  - `office.saved`: `{ event: "office.saved", space_id, node_id, version_id, name, timestamp }`
  - `office.save_error`: `{ event: "office.save_error", space_id, node_id, error, timestamp }`

### 7.6 ForceSave via CommandService
`POST ${ONLYOFFICE_INTERNAL_URL}/coauthoring/CommandService.ashx`  
Request body (signed with HS256 JWT `OFFICE_JWT_SECRET` in both `Authorization: Bearer <jwt>` and body `token`):
```json
{
  "c": "forcesave",
  "key": "<document.key>",
  "userdata": "nexdrive-forcesave",
  "token": "<hs256_jwt>"
}
```
Triggers:
1. Manual endpoint: `POST /api/v1/office/files/{nodeId}/forcesave` (requires `CanWrite`).
2. **Logout hook** (`PostAuthLogout` in `system_auth.go`): best-effort non-blocking goroutine with short timeout (3s) iterates active Redis editing keys for the logging-out user and calls ForceSave.
3. **Permission revocation hook** (`UpdateNodeShare`, `DeleteNodeShare`, `UpdateSpaceMember`, `RemoveSpaceMember`, `DeletePublicLink`): best-effort ForceSave if target node is currently present in `office:editing:{nodeId}`.

### 7.7 Audit Log Events (`backend/internal/security/audit.go`)

| Constant | Value | Default Severity | Webhook? | Trigger |
|----------|-------|-----------------|----------|---------|
| `EventOfficeCallbackRejected` | `"OFFICE_CALLBACK_REJECTED"` | `HIGH` | Yes | Invalid JWT, missing `can_edit`, revoked permission on save, SSRF block |
| `EventOfficeDocSaved` | `"OFFICE_DOC_SAVED"` | `INFO` | No | Successful version save via callback status `2` or `6` |
| `EventOfficeTemplateCreated` | `"OFFICE_TEMPLATE_CREATED"` | `INFO` | No | Custom template created via `POST /api/v1/office/templates/from-node/{nodeId}` |

---

## 8. Embedded & Custom OOXML Templates Specification

### 8.1 Embedded Templates (`backend/assets/templates/`)
Embedded via Go `//go:embed` so the backend binary ships ready-to-use templates with zero external runtime downloads. All templates must be valid OOXML archives readable by ONLYOFFICE, LibreOffice/Gotenberg, and Microsoft Office.

| ID | Filename | `doc_type` | `extension` | Category | Language | Contents / Formulas |
|----|----------|------------|-------------|----------|----------|---------------------|
| `blank-docx` | `blank.docx` | `word` | `docx` | `blank` | — | Clean blank Word document |
| `blank-xlsx` | `blank.xlsx` | `cell` | `xlsx` | `blank` | — | Clean blank Excel workbook |
| `blank-pptx` | `blank.pptx` | `slide` | `pptx` | `blank` | — | Clean blank PowerPoint presentation (16:9) |
| `carta-formal` | `carta-formal.docx` | `word` | `docx` | `business` | ES | **Carta formal** (membrete, fecha, destinatario, saludo, cuerpo, firma) |
| `cv-moderno` | `cv-moderno.docx` | `word` | `docx` | `personal` | ES | **CV moderno** (perfil, experiencia, formación, habilidades, idiomas, contacto) |
| `acta-reunion` | `acta-reunion.docx` | `word` | `docx` | `business` | ES | **Acta de reunión** (fecha, asistentes, orden del día, acuerdos, tabla de tareas y responsables) |
| `factura-presupuesto` | `factura-presupuesto.xlsx` | `cell` | `xlsx` | `finance` | ES | **Factura / Presupuesto** con columnas concepto/cantidad/precio/subtotal, fórmulas `SUM` y cálculo de **21% IVA** (`=subtotal*0.21`) + Total |
| `gastos-mensuales` | `gastos-mensuales.xlsx` | `cell` | `xlsx` | `finance` | ES | **Control de gastos mensuales** con categorías, presupuesto vs real, y fórmulas `SUM` |
| `presentacion-ejecutiva` | `presentacion-ejecutiva.pptx` | `slide` | `pptx` | `business` | ES | **Presentación ejecutiva** (portada, agenda, métricas clave, hoja de ruta, cierre) |

### 8.2 Custom User Templates (`office_templates` table)
Migration `000004_phase4_office.up.sql`:
```sql
CREATE TABLE IF NOT EXISTS office_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'custom',
    doc_type TEXT NOT NULL CHECK (doc_type IN ('word', 'cell', 'slide')),
    extension TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    storage_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_office_templates_user_created
    ON office_templates (user_id, created_at DESC);
```
- Storage key convention: `.templates/{user_id}/{template_id}.{extension}` (requires extending `LocalStorage` allowed roots with `".templates"`).
- Creation (`POST /api/v1/office/templates/from-node/{nodeId}`): requires `CanRead` on an active non-infected file whose extension is `docx`, `xlsx`, or `pptx`; copies blob via `CopyBlobToKey`; inserts row; emits `OFFICE_TEMPLATE_CREATED` audit event.
- Deletion (`DELETE /api/v1/office/templates/{id}`): owner-only (or admin), deletes DB row and physical `.templates/` blob.
- Listing (`GET /api/v1/office/templates`): returns both `builtin` templates (from embedded registry) and `custom` templates owned by the authenticated user.

---

## 9. Native Markdown & Code Editor Specification

Works identically in **both Mode OFF and Mode ON** — zero dependency on ONLYOFFICE.

### 9.1 Fast Save API: `PUT /api/v1/nodes/{id}/content`
- **Auth:** Authenticated user with `CanWrite` on node (`h.Perm.CheckNode`). Reject folders (`400`), trashed nodes (`404`/`400`), and infected nodes (`423 FILE_QUARANTINED`).
- **Payload limit:** Strictly **<= 10 MiB** (`10 * 1024 * 1024` bytes); enforce via `http.MaxBytesReader` and return `413 PAYLOAD_TOO_LARGE` (`CONTENT_TOO_LARGE`) if exceeded.
- **Content-Type:** Accepts `text/plain`, `text/markdown`, or `application/json` (e.g. `{ "content": "..." }`). Standard contract in `openapi.yaml` uses raw UTF-8 body (`text/plain` / `text/markdown`) OR JSON `{ "content": string }` — **primary recommendation:** accept `text/plain` (and `application/octet-stream` / `text/markdown`) raw UTF-8 body directly, plus optional `Content-Type: application/json` `{ "content": "..." }` for flexibility. Validate optional `If-Match` / `expected_version_id` header/query for optimistic concurrency if provided (`409 VERSION_CONFLICT`).
- **Automatic Versioning & Quota Locking:**
  1. Compute byte length & SHA-256 while streaming/buffering (<= 10 MiB).
  2. Begin PostgreSQL transaction; lock **`users` -> `spaces` `FOR UPDATE`** (strict deadlock-free order matching `uploads.go`).
  3. Compute `delta = newSize - prevSize`. If `delta > 0`, verify both user and space quotas (return `413 QUOTA_EXCEEDED` if exceeded).
  4. Archive previous current version blob to `.versions/{space_id}/{node_id}/v{prevNum}_{prevVerID}_{name}` and update its `node_versions.storage_key`.
  5. Write new blob to active POSIX key (`storage.ResolveNodeActiveKey`).
  6. Insert new `node_versions` row (`version_number = max + 1`), update `nodes` (`size_bytes`, `sha256`, `current_version_id`, `updated_at = NOW()`), adjust `users.storage_used_bytes` and `spaces.storage_used_bytes` by `delta`.
  7. Commit, publish SSE `node.updated`, return `200 OK` with updated `Node`.

### 9.2 Frontend Editor UX
- **Editor engine:** CodeMirror 6 (`@codemirror/state`, `@codemirror/view`, `@codemirror/lang-markdown`, `@codemirror/lang-*` for common languages, line numbers, search/replace, dark/light theme synced with `useThemeStore`).
- **Markdown split preview:** Live GFM rendering with `react-markdown` + `remark-gfm` + **DOMPurify** sanitization (strictly disallow raw `<script>`, event handlers, `javascript:` URLs). Toggle modes: Edit / Split / Preview.
- **Autosave & Shortcut:** **3-second debounced autosave** after edits (when `canEdit=true`), plus immediate save on **`Ctrl+S` / `Cmd+S`** and dirty-state indicator (`Guardando…`, `Guardado`, `Cambios sin guardar`).
- **Export to PDF:** Uses existing Phase 2 converter (`POST /api/v1/convert` with `target_format: "pdf"`, backed by Gotenberg) when `converter_enabled` is true.

---

## 10. Surgical Nginx & CSP Adjustments

### 10.1 `docker/security-headers.inc`
Keep `X-Frame-Options "DENY" always;` for the entire SPA and update CSP strictly as follows:
```nginx
add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'" always;
```
Changes:
- Added `ws: wss:` to `connect-src` for ONLYOFFICE real-time co-editing WebSockets.
- Added explicit `frame-src 'self';` so NexDrive can embed `/office/` iframes on the same origin.
- `frame-ancestors 'none';` remains intact so NexDrive itself cannot be clickjacked.

### 10.2 `docker/nginx.conf`
Inside `server { ... }`, add the isolated `/office/` reverse proxy block:
```nginx
    # Isolated ONLYOFFICE Document Server proxy (dynamic DNS so Nginx boots in Mode OFF)
    location ^~ /office/ {
        resolver 127.0.0.11 valid=30s ipv6=off;
        set $onlyoffice_upstream "http://onlyoffice:80";

        rewrite ^/office/(.*)$ /$1 break;
        proxy_pass $onlyoffice_upstream;

        client_max_body_size 256m;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $office_connection_upgrade;

        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $forwarded_proto;
        proxy_set_header X-Forwarded-Host $http_host/office;

        proxy_connect_timeout 5s;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;

        proxy_hide_header X-Frame-Options;
        proxy_hide_header Content-Security-Policy;
        add_header X-Frame-Options "SAMEORIGIN" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Referrer-Policy "no-referrer" always;

        proxy_intercept_errors on;
        error_page 502 503 504 = @office_unavailable;
    }

    location @office_unavailable {
        default_type application/json;
        add_header X-Content-Type-Options "nosniff" always;
        return 503 '{"error":{"code":"OFFICE_SUITE_UNAVAILABLE","message":"ONLYOFFICE Document Server is disabled or still starting"}}';
    }
```
With top-level `map` (outside `server {}`):
```nginx
map $http_upgrade $office_connection_upgrade {
    default upgrade;
    ""      close;
}
```
*(Because `proxy_pass` uses a variable `$onlyoffice_upstream` with `resolver 127.0.0.11`, Nginx will NOT fail DNS lookup on startup when `--profile office` is inactive! Note: when using `proxy_pass $var` with `rewrite ... break;`, Nginx passes the rewritten URI cleanly to the upstream.)*

---

## 11. Go Package & Handler Contracts (for `office-backend`)

### 11.1 `backend/internal/config/config.go`
Add fields to `Config`:
```go
EnableOfficeSuite      bool
OfficeJWTSecret        string
OnlyOfficeInternalHost string // default "onlyoffice"
OnlyOfficeInternalURL  string // default "http://onlyoffice:80"
InternalBackendURL     string // default "http://backend:8080"
```
Validation:
- When `EnableOfficeSuite == false`: do NOT require or warn strongly on `OfficeJWTSecret` (even in production).
- When `EnableOfficeSuite == true` and `isProd`: require `len(OfficeJWTSecret) >= 32` and `!isPlaceholderSecret(OfficeJWTSecret)` (and warn/reject if equal to `JWTSecret`).

### 11.2 New Package: `backend/internal/office/`
Recommended clean modular files:
- `office.go`: `Service` struct (holds `Cfg`, `Pool`, `RDB`, `Storage`, `Perm`, `Events`, `Audit`, `HealthCache`, `HTTPClient`), `NewService(...)`, `DocumentKey(nodeID, versionID uuid.UUID, updatedAt time.Time) string`, extension/docType/MIME helpers (`IsOfficeExtension`, `DocTypeForExt`, `MimeForExt`, `CanEditDirectly`).
- `jwt.go`: `ScopedClaims`, `SignScopedToken(secret string, claims ScopedClaims, ttl time.Duration) (string, error)`, `VerifyScopedToken(secret, tokenStr string) (*ScopedClaims, error)`, `SignConfigPayload(secret string, payload map[string]any) (string, error)`.
- `health.go`: cached 10-second healthchecker (`Status(ctx) StatusResponse`) hitting `${ONLYOFFICE_INTERNAL_URL}/healthcheck` (no pings when `!cfg.EnableOfficeSuite`).
- `ssrf.go`: `NewSafeHTTPClient(allowedHosts []string, timeout time.Duration)` validating scheme (`http`/`https`), hostname allowlist, and redirect targets.
- `presence.go`: Redis `office:editing:{nodeId}` helpers (`MarkEditing`, `RemoveEditor`, `ClearEditors`, `ListEditors`, `ListNodeIDsForUser`).
- `forcesave.go`: `ForceSave(ctx, docKey string) error`, `ForceSaveNode(ctx, nodeID uuid.UUID)`, `ForceSaveForUser(ctx, userID uuid.UUID)`.
- `templates.go`: `//go:embed` loader referencing `backend/assets/templates/` (exposed via an embed helper package or `assets/embed.go`), builtin template catalog metadata, and `TemplateStorageKey(userID, templateID uuid.UUID, ext string) string`.

### 11.3 Route Registration in `backend/internal/handlers/handlers.go`
| Method | Path | Auth | Handler | Notes |
|--------|------|------|---------|-------|
| `GET` | `/api/v1/capabilities` | Public | `GetCapabilities` | Always `200 OK` |
| `GET` | `/api/v1/office/files/{nodeId}/content` | Scoped JWT (`?token=`) | `GetOfficeFileContent` | `503` if Office OFF |
| `POST` | `/api/v1/office/callback` | Scoped JWT + ONLYOFFICE JWT | `PostOfficeCallback` | CSRF exempt; `503` if Office OFF |
| `GET` | `/api/v1/office/public/{token}/config` | Public link (+ `X-Public-Token` / cookie if pw-protected) | `GetPublicOfficeConfig` | Read-only config; `503` if Office OFF |
| `GET` | `/api/v1/office/status` | Authenticated | `GetOfficeStatus` | Returns `200 OK` (`disabled`/`starting`/`ready`/`unavailable`) |
| `GET` | `/api/v1/office/templates` | Authenticated | `ListOfficeTemplates` | Builtin + user custom templates |
| `POST` | `/api/v1/office/templates/from-node/{nodeId}` | Authenticated | `CreateOfficeTemplateFromNode` | Copies `.docx`/`.xlsx`/`.pptx` into `.templates/` |
| `DELETE` | `/api/v1/office/templates/{id}` | Authenticated | `DeleteOfficeTemplate` | Owner or admin |
| `POST` | `/api/v1/office/documents` | Authenticated | `CreateOfficeDocument` | Creates from blank/builtin/custom template (or blank `.md`) |
| `POST` | `/api/v1/office/files/{nodeId}/convert-editable` | Authenticated | `ConvertOfficeEditable` | Converts legacy `.doc`/`.xls`/`.ppt`/`.csv` -> `.docx`/`.xlsx`/`.pptx` |
| `GET` | `/api/v1/office/files/{nodeId}/config` | Authenticated | `GetOfficeConfig` | Returns signed ONLYOFFICE Editor Config |
| `POST` | `/api/v1/office/files/{nodeId}/forcesave` | Authenticated | `ForceSaveOfficeFile` | Triggers CommandService ForceSave |
| `PUT` | `/api/v1/nodes/{id}/content` | Authenticated | `PutNodeContent` | Fast save <= 10 MB; works in Mode OFF & Mode ON |

### 11.4 `Handler` Struct Addition
Add `Office *office.Service` to `handlers.Handler` and wire it in `backend/cmd/nexdrive/main.go`.

### 11.5 `storage.LocalStorage` Extension
In `backend/internal/storage/storage.go`:
- Allow `".templates"` in `ResolveStorageKey`, `ResolveDirKey`, and `IsManagedInternalKey`.
- Add helper `TemplateStorageKey(userID, templateID uuid.UUID, ext string) string` returning `".templates/<userID>/<templateID>.<ext>"`.

---

## 12. OpenAPI Contract
All 13 endpoints above and their request/response schemas are canonically defined in `docs/openapi.yaml` under tag `Office` (plus `System` for `/capabilities` and `Nodes` for `PUT /nodes/{id}/content`). Run `npm run generate:api` inside `frontend/` (or `npx -y openapi-typescript docs/openapi.yaml -o frontend/src/api/schema.d.ts`) to validate and regenerate TypeScript types.
