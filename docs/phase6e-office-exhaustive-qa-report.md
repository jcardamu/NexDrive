# NexDrive Phase 6E — Exhaustive Live QA: Collabora Online, Auto-Sleep, Proxmox LXC Flags, Public Share & Fresh Android APK

- **Date:** 2026-12-24
- **Commit audited:** `main` @ `89459e1` (`fix(security): allow same-host Origin in CSRF check when PUBLIC_URL differs`), on top of `2afb729` (frontend wake-fix merge)
- **QA role:** `office-exhaustive-qa`
- **Isolated stack:** Compose project `nexdrive-office-qa`, `APP_PORT=8096`, isolated named volumes (`qa_postgres_data`, `qa_storage_data`, `qa_thumbnails_data`, `qa_uploads_data`) through a temporary override file (deleted at cleanup). Host `:8080` (`proxmox-monitor`), `:8090` (`nexdrive-*`) and `./data/` were never touched (verified `docker compose config` had zero `./data` mounts before the first `up`).
- **Replicated Proxmox `.env`:** `PUBLIC_URL=http://192.168.1.220:8096` (deliberately ≠ `http://127.0.0.1:8096`), `COOKIE_SECURE=false`, `ENABLE_OFFICE_SUITE=true`, `COMPOSE_PROFILES=office`, `OFFICE_AUTOSLEEP=true`, `OFFICE_SLEEP_ON_BOOT=true`, `OFFICE_IDLE_SHUTDOWN_MINUTES=1`, **`OFFICE_JWT_SECRET=` (empty)**, `COLLABORA_SSL_TERMINATION=false`, `REQUIRE_2FA_ALL_USERS=true`, `ENABLE_MOBILE_API=true`, random `JWT_SECRET` / `APP_ENCRYPTION_KEY` (64 hex) / `POSTGRES_PASSWORD`.
- **Image:** `collabora/code:latest` = Collabora Online / `coolwsd` `26.04.7.1`
- **Browser:** Playwright-driven real Chromium `156` (headless), Desktop `1280×800` and Mobile Touch `390×844` (`hasTouch`, `isMobile`, Android UA).

## Verdict

**PASS on every checklist item against `89459e1`, with 2 real defects found during this run:**

| # | Severity | Defect | Status |
|---|---|---|---|
| BUG-8 | **CRITICAL** | `originMatchesAllowed` (`backend/internal/security/csrf.go`) rejected every browser `POST` whose `Origin` ≠ `PUBLIC_URL` (e.g. `http://127.0.0.1:8096` vs `PUBLIC_URL=http://192.168.1.220:8096`) with `403 CSRF_ORIGIN_MISMATCH` — login, `/auth/refresh`, `/auth/qr/init`, `/office/wake` all failed over LAN/Tailscale/alt-host. | **Fixed in `89459e1`, verified live** (UI login, cold wake `POST /office/wake → 202`, all flows below). |
| BUG-9 | **MEDIUM (UX)** | `docker-compose.yml` `--o:welcome.enable=false` is a **no-op** on Collabora `26.04.7.1`. The "Eche un vistazo a la nueva 26.04.7.1" splash still appears on first open (desktop; captured in screenshot) and **swallows the first click**, so typed edits don't land until it is dismissed. | **OPEN — fix verified via QA override only** (tracked compose untouched). See §3. |

## 1. Boot-Sleep & empty `OFFICE_JWT_SECRET` parity — PASS

- `up -d --build`: `backend`, `app-proxy`, `office-autosleep`, `postgres`, `redis`, `gotenberg`, `media-worker` all `(healthy)` within ~20 s.
- `office-autosleep` log: `listening` at `16:35:04`, `sleep-on-boot stopping idle office container` at `16:35:09` (**+5 s**); `collabora` `Exited (70)` (“Shutdown requested while starting up”, expected for a stop during startup), `0.00% CPU / 0B / 0B` within ~13 s of `up`.
- Both services log the same single WARN (`OFFICE_JWT_SECRET not set; using development fallback`) ⇒ **fallback parity confirmed**; `office-autosleep` log: **0× `401`, 0× `unauthorized`**; backend `/office/sleep` + `/office/wake` calls through the controller all succeeded (`200`/`202`), so the shared fallback secret authenticates.
- `GET /api/v1/capabilities` (sleeping): `office_enabled:true, office_engine:"collabora", office_ready:false, office_starting:false, office_sleeping:true, office_autosleep:true`.

## 2. Real-browser flows (Playwright Chromium) — all PASS, `0` app console errors, `0` page errors

Suite log: *ALL LIVE BROWSER + API CHECKS PASSED*.

| Flow | Result |
|---|---|
| **Desktop `1280×800` cold Wake-on-Open** (`collabora` confirmed `Exited` right before the click; no API pre-wake) | `"Despertando Office Studio…"` shown immediately (`3 ms`); `POST /api/v1/office/wake → 202` (not 502); Collabora Writer (`cool.html`, 1 canvas, notebookbar) in **14.2 s**; loading overlay cleared (0 stuck); `CheckFileInfo.PostMessageOrigin == http://127.0.0.1:8096` using the exact WOPI token submitted by the browser form (with `PUBLIC_URL=http://192.168.1.220:8096`). |
| **Real browser edit + Save (`v1 → v2`)** | Typed text in Writer, clicked header **Guardar**; postMessage sequence observed: `Doc_ModifiedStatus → Action_Save_Resp → Doc_ModifiedStatus`; backend `Version 1 → 2`, SHA-256 `b3217cec…0342 → 9bf561db…cdcda`. Text persisted (visible in later mobile + public-share screenshots). |
| **Desktop `.xlsx`** | Collabora Calc: `Hoja1` + `fx` formula bar present, 5.0 s. |
| **Desktop `.pptx`** | Collabora Impress: slide sorter / slide pane present, 5.3 s. |
| **Mobile Touch `390×844` `.docx`** | Collabora Writer mobile; **blue Edit FAB (pencil) present**; `scrollWidth = 390`; no welcome splash; 4.8 s. |
| **Mobile Touch `390×844` `.xlsx`** | Collabora Calc mobile; **Edit FAB present**; `scrollWidth = 390`; no welcome splash; 4.6 s. |
| **Idle sleep → stale-tab re-open** | Authenticated `/drive` tab kept open (Zustand `officeReady:true`). `collabora` auto-stopped by `office-autosleep` (`idle timeout reached`, `idle_minutes:1`) → `Exited (0)` (graceful within the 10 s grace), `0.00% CPU / 0B`. Clicked `.docx` **without reload**: first `GET /office/files/{id}/config → 503 OFFICE_STARTING`, UI switched to `"Despertando Office Studio…"` (101 ms), `POST /office/wake → 202`, Collabora Writer opened in **14.4 s**, 0 stuck overlay. |
| **Public share while sleeping** | `collabora` `Exited` (forced sleep). Fresh incognito context, `/s/{token}`: **`"Vista previa"` visible while sleeping**; click → `"Despertando Office Studio…"` (7 ms) → public config `503` (wake) → read-only Writer in **13.1 s**; badge **`Solo lectura`**, **no Edit FAB**, no splash; shows the saved `v2` text. |

**Console-error accounting (strict):** application console errors = **0** in every context. The only `console.error` lines are expected/benign and were classified by URL:
- `503` on `GET /api/v1/office/{files|public}/…/config` — the designed `OFFICE_STARTING` signal that triggers the wake UI (desktop cold, stale-tab, public share).
- `401` on `POST /api/v1/auth/refresh` on first load of an anonymous page (no session yet).
- `404` on Collabora's optional `/office/browser/<hash>/extensions/index.json` (upstream CODE, harmless; same as Phase 6D).

## 3. BUG-9 — `--o:welcome.enable=false` has no effect (details & verified fix)

Rendered `cool.html` attributes probed on a throwaway container (bound `127.0.0.1:9981`, removed afterwards):

| `extra_params` | `data-auto-show-welcome` |
|---|---|
| baseline (no welcome option) | `true` |
| `--o:welcome.enable=false` (**current compose**) | `true` |
| `--o:welcome.enable=false --o:welcome.onboarding.enable=false` | `true` |
| `--o:home_mode.enable=true` | **`false`** |

`coolwsd.xml` (26.04.7.1) only declares `welcome.onboarding.enable` (first-run **tour**); the “What's new” splash is gated by `AUTO_SHOW_WELCOME`, which only `home_mode.enable=true` turns off (it also disables feedback popups and caps concurrency at 20 connections / 10 documents — fine for a homelab/LXC). **Recommendation:** replace `--o:welcome.enable=false` with `--o:home_mode.enable=true` (optionally add `--o:welcome.onboarding.enable=false`). With exactly this change (QA override, `extra_params = … --o:home_mode.enable=true --o:welcome.onboarding.enable=false …`) the full suite passed with `welcomeModal=false`, `welcomeFrames=0` on desktop, mobile and public share. Without it, the suite's welcome-splash assertion fails on the very first desktop open.

> The final QA run used the override above for Collabora `extra_params`; every other service/flag is the tracked `docker-compose.yml` unchanged (`--o:mount_jail_tree=false`, `cap_add: [MKNOD]`, `stop_grace_period: 10s`, `coolwsd --probe --use-env-vars`).

## 4. WOPI E2E (`node tests/e2e-collabora.mjs`, `BASE_URL=http://127.0.0.1:8096`) — 7/7 PASS (twice)

Run once on the first stack and once on the final stack (`89459e1`): **`7 passed, 0 failed`** — mandatory-TOTP admin bootstrap, status/discovery headers, create `.docx/.xlsx/.pptx`, WOPI config, `CheckFileInfo`/`GetFile` (`PK\x03\x04`), `PutFile` `v1→v2` + SHA-256 + `OFFICE_DOC_SAVED` audit, WOPI security (`401` missing/invalid/mismatched token, public `403`). Cold wake via API: `8.68 s` / `8.10 s`.

## 5. Legacy `convert-editable` via Collabora `/office/cool/convert-to/` — PASS

| Source | `POST /api/v1/office/files/{id}/convert-editable` | Result |
|---|---|---|
| `legacy-note.rtf` (`{\rtf1\ansi… Hola NexDrive Collabora Phase 6E!\par}`) | **`201 Created`** | `legacy-note.docx`, `5072 B`, magic `504b0304` (`PK\x03\x04`) |
| `legacy-data.csv` (`Nombre,Valor\nPrueba,42\nCollabora,100\n`) | **`201 Created`** | `legacy-data.xlsx`, `5659 B`, magic `504b0304` |

## 6. Container health, Proxmox LXC flags & headers — PASS

- `collabora` reached **`running (healthy)`** (native `coolwsd --probe --use-env-vars`, 45 s `start_period`). Effective config dump confirms `mount_jail_tree: false`, `net.service_root: /office`, `user_interface.mode: notebookbar`; coolwsd logged `Disabling Bind-Mounting of jail contents per mount_jail_tree config`, `Mounting is disabled, will link/copy /opt/cool/systemplate -> …` and spawned kits normally. `cap_add: [MKNOD]` present.
- **Collabora log audit — no fatal jail/mount error.** Distinct `ERR/FTL/WRN` lines (all non-fatal, expected in unprivileged LXC/docker):
  - `Failed to exec coolmount … needs CAP_SYS_ADMIN … set mount_jail_tree … false` (immediately followed by the INF fallback above) ×5
  - `enterMountingNS, CLONE_NEWUSER unshare failed (EPERM)` / `A seccomp filter is in force…` / `creating usernamespace for mount user failed. Jails will be built by coolforkit-caps…` ×5 (informational fallback)
  - `Failed to open oom_score_adj of the kit (EACCES)` ×12; `Could not open proof RSA key` ×5; `Low memory condition: only 819 MB RAM available` ×5 (host); `Socket write returned -1 (EPIPE)` on browser disconnects; `FTL Shutdown requested while starting up` ×2 (the boot-sleep stop); `WRN extensions/index.json not found` ×6.
- **Log counters across all 7 containers:** `office-autosleep` **0× 401 / 0× unauthorized**; `collabora` 0×; **0× HTTP 502** anywhere (`backend`, `app-proxy`; nginx `[error]/[warn]` = none). Backend `401` = 3 anonymous `POST /auth/refresh` (no session); backend `5xx` = the 2 designed `503 OFFICE_STARTING` config responses; the 4 WOPI `401`s are the intentional negative tests in `e2e-collabora.mjs`; one public-readonly `PutFile 403` is also intentional.
- **`GET /office/hosting/discovery`** (raw headers, awake): `200`, `49,007 B`, `<wopi-discovery`; `Referrer-Policy: no-referrer` ×**1**; `X-Content-Type-Options: nosniff` ×**1**; `Content-Security-Policy: frame-ancestors 'self' http://localhost https://localhost capacitor://localhost;` ×1; **no `X-Frame-Options`**.

### `docker stats --no-stream`

| Container | Sleeping (boot / final) | Awake (WOPI session) |
|---|---:|---:|
| `app-proxy` | `0.00%` / `2.45 MiB` | `0.00%` / `2.55 MiB` |
| `backend` | `0.00%` / `74.9 MiB` (final), `5.4 MiB` (fresh boot) | `0.00%` / `137.2 MiB` |
| `media-worker` | `0.01%` / `5.22 MiB` | `0.13%` / `5.41 MiB` |
| `redis` | `0.38%` / `3.93 MiB` | `0.44%` / `3.70 MiB` |
| `postgres` | `0.00%` / `50.5 MiB` | `0.01%` / `50.2 MiB` |
| `gotenberg` | `0.00%` / `6.83 MiB` | `0.00%` / `6.61 MiB` |
| `office-autosleep` | `0.00%` / `5.33 MiB` | `0.00%` / `5.13 MiB` |
| **`collabora`** | **`0.00%` / `0 B / 0 B`** (`Exited`) | `0.12%` / **`563.7 MiB`** (`474.8 MiB` right after wake) |

Final `GET /api/v1/capabilities` after the last idle stop: `office_ready:false, office_sleeping:true, office_autosleep:true`.

## 7. Fresh Android APK — BUILD SUCCESSFUL

`cd mobile && npx cap sync android` (11 Capacitor plugins) then `docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder`:

```text
BUILD SUCCESSFUL in 1m 18s
374 actionable tasks: 282 executed, 92 up-to-date
APK ready: mobile/out/nexdrive-debug.apk
```

| Field | Value |
|---|---|
| Path | `mobile/out/nexdrive-debug.apk` |
| Size | **30,137,679 bytes (28.74 MiB)** |
| Modified | **2026-12-24 16:27:02** (+01:00) |
| SHA-256 | `3954000CEEFD63D99F0D0976B8E8688118C87BCBD8AAEE36D3E7B75066720936` |

## 8. Timings summary

| Event | Time |
|---|---:|
| Boot-sleep after `up` | ~5 s (+ ≤ 8 s to `Exited`) |
| API cold wake (`e2e-collabora`) | 8.1 – 8.7 s |
| Desktop cold Wake-on-Open → Writer | 14.2 s |
| Stale-tab 503 → wake → Writer | 14.4 s |
| Public share cold wake → read-only Writer | 13.1 s |
| Warm open `.xlsx` / `.pptx` (desktop) | 5.0 s / 5.3 s |
| Warm open `.docx` / `.xlsx` (mobile 390×844) | 4.8 s / 4.6 s |
| Idle shutdown (`OFFICE_IDLE_SHUTDOWN_MINUTES=1`) | ~59 s after last activity |

## 9. Cleanup

`docker compose -p nexdrive-office-qa … --profile office down -v --remove-orphans` executed; temporary `.env.qa`, `docker-compose.qa-override.yml`, Playwright scratch scripts/credentials/results and the throwaway probe container (`qa-collabora-probe`, `127.0.0.1:9981`) removed. Host `proxmox-monitor` `:8080` and `nexdrive-*` `:8090` containers and `./data/` verified untouched. No commit/push performed.
