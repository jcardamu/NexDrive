package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/bgremover"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
)

const (
	bgMaskCacheDirName   = "bg-masks"
	bgUnavailableMsgES   = "El motor de IA del servidor no está disponible en este momento."
	bgMaxBatchNodes      = 100
	bgDefaultFgThreshold = 240
	bgDefaultBgThreshold = 10
	bgDefaultErodeSize   = 10
)

var hexColorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

type effectiveBgSettings struct {
	DefaultProfile  string
	AutoSleepMin    int
	BrowserFallback bool
}

func (h *Handler) loadEffectiveBGRemoverSettings(ctx context.Context) effectiveBgSettings {
	eff := effectiveBgSettings{
		DefaultProfile:  "balanced",
		AutoSleepMin:    5,
		BrowserFallback: true,
	}
	if h.Cfg != nil {
		eff.DefaultProfile = bgremover.NormalizeProfile(h.Cfg.BgRemoverDefaultProfile, "balanced")
		if h.Cfg.BgRemoverIdleTimeoutMin >= 1 && h.Cfg.BgRemoverIdleTimeoutMin <= 120 {
			eff.AutoSleepMin = h.Cfg.BgRemoverIdleTimeoutMin
		}
		eff.BrowserFallback = h.Cfg.BgRemoverBrowserFallback
	}
	if h.Pool != nil {
		var dbProfile *string
		var dbIdle *int
		var dbFallback *bool
		err := h.Pool.QueryRow(ctx, `
			SELECT bg_remover_default_profile, bg_remover_idle_timeout_minutes, bg_remover_browser_fallback
			FROM system_settings
			WHERE id = 1
		`).Scan(&dbProfile, &dbIdle, &dbFallback)
		if err == nil {
			if dbProfile != nil && bgremover.IsValidProfile(*dbProfile) {
				eff.DefaultProfile = strings.ToLower(strings.TrimSpace(*dbProfile))
			}
			if dbIdle != nil && *dbIdle >= 1 && *dbIdle <= 120 {
				eff.AutoSleepMin = *dbIdle
			}
			if dbFallback != nil {
				eff.BrowserFallback = *dbFallback
			}
		}
	}
	return eff
}

func (h *Handler) buildBGRemoverStatus(ctx context.Context) models.BGRemoverStatusResponse {
	eff := h.loadEffectiveBGRemoverSettings(ctx)
	serviceEnabled := h.BGRemover != nil && h.BGRemover.Enabled()

	resp := models.BGRemoverStatusResponse{
		Enabled:           serviceEnabled || eff.BrowserFallback,
		ServiceEnabled:    serviceEnabled,
		Status:            "disabled",
		DefaultProfile:    eff.DefaultProfile,
		AutoSleepMinutes:  eff.AutoSleepMin,
		BrowserFallback:   eff.BrowserFallback,
		LoadedModels:      []string{},
		CachedModels:      []string{},
		SecondsUntilSleep: 0,
		RSSMB:             0,
		Profiles:          append([]string(nil), bgremover.AvailableProfiles...),
	}

	if !serviceEnabled {
		return resp
	}

	stCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	st, err := h.BGRemover.Status(stCtx)
	if err != nil {
		resp.Status = "unavailable"
		return resp
	}
	resp.Status = st.Status
	resp.LoadedModels = st.LoadedModels
	resp.CachedModels = st.CachedModels
	resp.SecondsUntilSleep = st.SecondsUntilSleep
	resp.RSSMB = st.RSSMB
	if len(st.AvailableProfiles) > 0 {
		resp.Profiles = st.AvailableProfiles
	}
	return resp
}

// GetBGRemoverStatus handles GET /api/v1/images/remove-bg/status (authenticated + MFA).
func (h *Handler) GetBGRemoverStatus(w http.ResponseWriter, r *http.Request) {
	models.WriteJSON(w, http.StatusOK, h.buildBGRemoverStatus(r.Context()))
}

// GetAdminBGRemoverModule handles GET /api/v1/admin/modules/bg-remover (admin).
func (h *Handler) GetAdminBGRemoverModule(w http.ResponseWriter, r *http.Request) {
	base := h.buildBGRemoverStatus(r.Context())
	out := models.AdminBGRemoverStatusResponse{
		BGRemoverStatusResponse: base,
		ServiceConfigured:       h.Cfg != nil && h.Cfg.EnableBgRemover,
		ServiceURLConfigured:    h.Cfg != nil && strings.TrimSpace(h.Cfg.BgRemoverURL) != "",
	}
	models.WriteJSON(w, http.StatusOK, out)
}

// UpdateAdminBGRemoverModule handles PUT /api/v1/admin/modules/bg-remover (admin + Sudo Mode).
func (h *Handler) UpdateAdminBGRemoverModule(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	sudoOK, err := h.requireSudoMode(r.Context(), actor.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to verify sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var req models.UpdateAdminBGRemoverRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	eff := h.loadEffectiveBGRemoverSettings(r.Context())
	newProfile := eff.DefaultProfile
	newIdleMin := eff.AutoSleepMin
	newFallback := eff.BrowserFallback

	if req.DefaultProfile != nil {
		p := strings.ToLower(strings.TrimSpace(*req.DefaultProfile))
		if !bgremover.IsValidProfile(p) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "default_profile must be balanced, portrait, product, or anime")
			return
		}
		newProfile = p
	}
	if req.AutoSleepMinutes != nil {
		if *req.AutoSleepMinutes < 1 || *req.AutoSleepMinutes > 120 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "autosleep_minutes must be between 1 and 120")
			return
		}
		newIdleMin = *req.AutoSleepMinutes
	}
	if req.BrowserFallback != nil {
		newFallback = *req.BrowserFallback
	}

	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE system_settings
		SET bg_remover_default_profile = $1,
		    bg_remover_idle_timeout_minutes = $2,
		    bg_remover_browser_fallback = $3,
		    updated_at = NOW()
		WHERE id = 1
	`, newProfile, newIdleMin, newFallback); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save AI background removal settings")
		return
	}

	// Best-effort live sync to the microservice if online; never fail the PUT if sleeping/offline.
	if h.BGRemover != nil && h.BGRemover.Enabled() {
		syncCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		_ = h.BGRemover.UpdateConfig(syncCtx, newIdleMin*60)
		cancel()
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "system_settings:bg_remover", map[string]any{
		"action":            "admin_update_bg_remover",
		"default_profile":   newProfile,
		"autosleep_minutes": newIdleMin,
		"browser_fallback":  newFallback,
	})

	base := h.buildBGRemoverStatus(r.Context())
	models.WriteJSON(w, http.StatusOK, models.AdminBGRemoverStatusResponse{
		BGRemoverStatusResponse: base,
		ServiceConfigured:       h.Cfg != nil && h.Cfg.EnableBgRemover,
		ServiceURLConfigured:    h.Cfg != nil && strings.TrimSpace(h.Cfg.BgRemoverURL) != "",
	})
}

// SleepAdminBGRemoverModule handles POST /api/v1/admin/modules/bg-remover/sleep (admin).
func (h *Handler) SleepAdminBGRemoverModule(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())

	if h.BGRemover != nil && h.BGRemover.Enabled() {
		sleepCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		_, _ = h.BGRemover.Sleep(sleepCtx)
		cancel()
		h.BGRemover.InvalidateStatusCache()
	}

	base := h.buildBGRemoverStatus(r.Context())
	h.auditLog(r.Context(), r, security.SeverityLow, security.EventAdminAction, &actor.ID, "system_settings:bg_remover", map[string]any{
		"action": "admin_sleep_bg_remover",
		"status": base.Status,
	})

	models.WriteJSON(w, http.StatusOK, models.AdminBGRemoverStatusResponse{
		BGRemoverStatusResponse: base,
		ServiceConfigured:       h.Cfg != nil && h.Cfg.EnableBgRemover,
		ServiceURLConfigured:    h.Cfg != nil && strings.TrimSpace(h.Cfg.BgRemoverURL) != "",
	})
}

type validatedBgImage struct {
	Node      permissions.NodeRecord
	VersionID uuid.UUID
	Sha256    string
	DiskPath  string
	MimeType  string
}

func (h *Handler) validateImageNodeForBgRemoval(ctx context.Context, w http.ResponseWriter, r *http.Request, userID, nodeID uuid.UUID, requireWrite bool) (validatedBgImage, bool) {
	var out validatedBgImage

	capab, node, err := h.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		writePermError(w, err)
		return out, false
	}
	if !capab.CanRead {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Insufficient permissions to read this image")
		return out, false
	}
	if requireWrite && !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required to overwrite this image")
		return out, false
	}
	if node.TrashedAt != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File is in trash")
		return out, false
	}
	if node.IsFolder || node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "Node must be an active image file")
		return out, false
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return out, false
	}

	// Vault isolation: reuse nodeOrAncestorIsVault (transfer.go) and validateVaultRequest (phase8_security.go).
	if h.Pool != nil {
		isVault, vErr := nodeOrAncestorIsVault(ctx, h.Pool, node.ID)
		if vErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to verify vault isolation")
			return out, false
		}
		if isVault {
			if _, _, unlocked := h.validateVaultRequest(ctx, r, userID); !unlocked {
				models.WriteError(w, http.StatusForbidden, "VAULT_LOCKED", "Valid X-Vault-Token header is required to access vault files")
				return out, false
			}
		}
	}

	var storageKey, verSha string
	if err := h.Pool.QueryRow(ctx, `SELECT storage_key, COALESCE(sha256, '') FROM node_versions WHERE id = $1`, *node.CurrentVersionID).Scan(&storageKey, &verSha); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Image version not found")
		return out, false
	}
	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to locate image file")
		return out, false
	}

	realMime, ok := sniffSupportedImageMime(diskPath)
	if !ok {
		models.WriteError(w, http.StatusBadRequest, "INVALID_IMAGE", "El archivo no es una imagen válida compatible.")
		return out, false
	}

	out = validatedBgImage{
		Node:      node,
		VersionID: *node.CurrentVersionID,
		Sha256:    verSha,
		DiskPath:  diskPath,
		MimeType:  realMime,
	}
	return out, true
}

// sniffSupportedImageMime inspects magic bytes and http.DetectContentType to verify real image content.
func sniffSupportedImageMime(filePath string) (string, bool) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", false
	}
	defer f.Close()

	var hdr [512]byte
	n, err := io.ReadFull(f, hdr[:])
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return "", false
	}
	if n == 0 {
		return "", false
	}
	return detectSupportedImageMime(hdr[:n])
}

func detectSupportedImageMime(head []byte) (string, bool) {
	if len(head) == 0 {
		return "", false
	}
	// Explicit magic checks for TIFF (http.DetectContentType doesn't detect TIFF).
	if len(head) >= 4 {
		if (head[0] == 'I' && head[1] == 'I' && head[2] == 0x2A && head[3] == 0x00) ||
			(head[0] == 'M' && head[1] == 'M' && head[2] == 0x00 && head[3] == 0x2A) {
			return "image/tiff", true
		}
	}
	// Explicit magic check for WebP (RIFF....WEBP).
	if len(head) >= 12 && string(head[0:4]) == "RIFF" && string(head[8:12]) == "WEBP" {
		return "image/webp", true
	}

	detected := strings.ToLower(strings.TrimSpace(strings.SplitN(http.DetectContentType(head), ";", 2)[0]))
	switch detected {
	case "image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp":
		return detected, true
	default:
		return "", false
	}
}

func writeBGRemoverUnavailable(w http.ResponseWriter, browserFallback bool) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusServiceUnavailable)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]any{
			"code":    "BG_REMOVER_UNAVAILABLE",
			"message": bgUnavailableMsgES,
		},
		"browser_fallback": browserFallback,
	})
}

type bgMaskCacheMeta struct {
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	ModelUsed   string `json:"model_used"`
	InferenceMs int    `json:"inference_ms"`
}

func (h *Handler) bgMaskCacheDir() string {
	base := ""
	if h.Cfg != nil && strings.TrimSpace(h.Cfg.TempJobsDir) != "" {
		base = h.Cfg.TempJobsDir
	} else {
		base = os.TempDir()
	}
	return filepath.Join(base, bgMaskCacheDirName)
}

func computeBgMaskCacheKey(versionID uuid.UUID, sha256Hex, profile string, alphaMatting bool, fgThreshold, bgThreshold, erodeSize int) string {
	raw := fmt.Sprintf("v1|%s|%s|%s|%t|%d|%d|%d", versionID.String(), sha256Hex, profile, alphaMatting, fgThreshold, bgThreshold, erodeSize)
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func readBgMaskCache(cacheDir, key string) ([]byte, bgMaskCacheMeta, bool) {
	pngPath := filepath.Join(cacheDir, key+".png")
	metaPath := filepath.Join(cacheDir, key+".json")
	data, err := os.ReadFile(pngPath)
	if err != nil || len(data) == 0 {
		return nil, bgMaskCacheMeta{}, false
	}
	metaRaw, err := os.ReadFile(metaPath)
	if err != nil {
		return nil, bgMaskCacheMeta{}, false
	}
	var meta bgMaskCacheMeta
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		return nil, bgMaskCacheMeta{}, false
	}
	return data, meta, true
}

func writeBgMaskCache(cacheDir, key string, data []byte, meta bgMaskCacheMeta) {
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return
	}
	pngPath := filepath.Join(cacheDir, key+".png")
	metaPath := filepath.Join(cacheDir, key+".json")
	if err := writeFileAtomic(pngPath, data); err != nil {
		return
	}
	if raw, err := json.Marshal(meta); err == nil {
		_ = writeFileAtomic(metaPath, raw)
	}
}

func writeFileAtomic(dst string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".bgmask-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

// PostImageRemoveBgMask handles POST /api/v1/images/{id}/remove-bg/mask.
func (h *Handler) PostImageRemoveBgMask(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var req models.RemoveBgMaskRequest
	if r.Body != nil {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", "Cuerpo JSON no válido")
			return
		}
	}

	eff := h.loadEffectiveBGRemoverSettings(r.Context())
	profile := eff.DefaultProfile
	if strings.TrimSpace(req.Profile) != "" {
		p := strings.ToLower(strings.TrimSpace(req.Profile))
		if !bgremover.IsValidProfile(p) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "profile debe ser balanced, portrait, product o anime")
			return
		}
		profile = p
	}

	alphaMatting := false
	if req.AlphaMatting != nil {
		alphaMatting = *req.AlphaMatting
	}
	fgThreshold := clampIntOrDefault(req.FgThreshold, bgDefaultFgThreshold, 0, 255)
	bgThreshold := clampIntOrDefault(req.BgThreshold, bgDefaultBgThreshold, 0, 255)
	erodeSize := clampIntOrDefault(req.ErodeSize, bgDefaultErodeSize, 0, 64)

	img, ok := h.validateImageNodeForBgRemoval(r.Context(), w, r, u.ID, nodeID, false)
	if !ok {
		return
	}

	cacheDir := h.bgMaskCacheDir()
	cacheKey := computeBgMaskCacheKey(img.VersionID, img.Sha256, profile, alphaMatting, fgThreshold, bgThreshold, erodeSize)
	if !req.ForceRefresh {
		if cachedBytes, meta, hit := readBgMaskCache(cacheDir, cacheKey); hit {
			writeMaskPNGResponse(w, cachedBytes, meta, true)
			return
		}
	}

	if h.BGRemover == nil || !h.BGRemover.Enabled() {
		writeBGRemoverUnavailable(w, eff.BrowserFallback)
		return
	}

	maskRes, err := h.BGRemover.Mask(r.Context(), bgremover.MaskRequest{
		FilePath:     img.DiskPath,
		Filename:     img.Node.Name,
		Profile:      profile,
		AlphaMatting: alphaMatting,
		FgThreshold:  fgThreshold,
		BgThreshold:  bgThreshold,
		ErodeSize:    erodeSize,
	})
	if err != nil {
		if errors.Is(err, bgremover.ErrUnavailable) {
			writeBGRemoverUnavailable(w, eff.BrowserFallback)
			return
		}
		lower := strings.ToLower(err.Error())
		if strings.Contains(lower, "dial tcp") || strings.Contains(lower, "connection refused") {
			writeBGRemoverUnavailable(w, eff.BrowserFallback)
			return
		}
		models.WriteError(w, http.StatusBadRequest, "MASK_ERROR", "No se pudo generar la máscara para esta imagen.")
		return
	}

	meta := bgMaskCacheMeta{
		Width:       maskRes.Width,
		Height:      maskRes.Height,
		ModelUsed:   maskRes.ModelUsed,
		InferenceMs: maskRes.InferenceMs,
	}
	writeBgMaskCache(cacheDir, cacheKey, maskRes.Data, meta)
	writeMaskPNGResponse(w, maskRes.Data, meta, false)
}

func writeMaskPNGResponse(w http.ResponseWriter, data []byte, meta bgMaskCacheMeta, cached bool) {
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Mask-Width", strconv.Itoa(meta.Width))
	w.Header().Set("X-Mask-Height", strconv.Itoa(meta.Height))
	w.Header().Set("X-Model-Used", meta.ModelUsed)
	w.Header().Set("X-Inference-Ms", strconv.Itoa(meta.InferenceMs))
	if cached {
		w.Header().Set("X-Mask-Cached", "true")
	} else {
		w.Header().Set("X-Mask-Cached", "false")
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// PostImagesRemoveBgBatch handles POST /api/v1/images/remove-bg/batch.
func (h *Handler) PostImagesRemoveBgBatch(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.RemoveBgBatchRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	// Deduplicate node IDs preserving order.
	seen := make(map[uuid.UUID]struct{}, len(req.NodeIDs))
	nodeIDs := make([]uuid.UUID, 0, len(req.NodeIDs))
	for _, id := range req.NodeIDs {
		if id == uuid.Nil {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		nodeIDs = append(nodeIDs, id)
	}
	if len(nodeIDs) == 0 || len(nodeIDs) > bgMaxBatchNodes {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", fmt.Sprintf("Provide between 1 and %d image node IDs", bgMaxBatchNodes))
		return
	}

	eff := h.loadEffectiveBGRemoverSettings(r.Context())
	if h.BGRemover == nil || !h.BGRemover.Enabled() {
		writeBGRemoverUnavailable(w, eff.BrowserFallback)
		return
	}

	profile := eff.DefaultProfile
	if strings.TrimSpace(req.Profile) != "" {
		p := strings.ToLower(strings.TrimSpace(req.Profile))
		if !bgremover.IsValidProfile(p) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "profile must be balanced, portrait, product, or anime")
			return
		}
		profile = p
	}

	bgMode := strings.ToLower(strings.TrimSpace(req.BgMode))
	if bgMode == "" {
		bgMode = "transparent"
	}
	if bgMode != "transparent" && bgMode != "solid" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "bg_mode must be transparent or solid")
		return
	}
	bgColor := strings.TrimSpace(req.BgColor)
	if bgColor == "" {
		bgColor = "#FFFFFF"
	}
	if bgMode == "solid" && !hexColorRe.MatchString(bgColor) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "bg_color must be a valid #RRGGBB hex color")
		return
	}

	outFmt := strings.ToLower(strings.TrimSpace(req.OutputFormat))
	if outFmt == "" {
		outFmt = "png"
	}
	if outFmt != "png" && outFmt != "webp" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "output_format must be png or webp")
		return
	}

	saveMode := strings.ToLower(strings.TrimSpace(req.SaveMode))
	if saveMode == "" {
		saveMode = "copy"
	}
	if saveMode != "copy" && saveMode != "new_version" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "save_mode must be copy or new_version")
		return
	}

	alphaMatting := false
	if req.AlphaMatting != nil {
		alphaMatting = *req.AlphaMatting
	}
	fgThreshold := clampIntOrDefault(req.FgThreshold, bgDefaultFgThreshold, 0, 255)
	bgThreshold := clampIntOrDefault(req.BgThreshold, bgDefaultBgThreshold, 0, 255)
	erodeSize := clampIntOrDefault(req.ErodeSize, bgDefaultErodeSize, 0, 64)
	paddingPct := clampIntOrDefault(req.PaddingPct, 5, 0, 25)
	quality := clampIntOrDefault(req.Quality, 90, 1, 100)

	var totalSize int64
	for _, nid := range nodeIDs {
		img, ok := h.validateImageNodeForBgRemoval(r.Context(), w, r, u.ID, nid, saveMode == "new_version")
		if !ok {
			return
		}
		if saveMode == "copy" {
			if !h.requireTargetWrite(w, r, u.ID, img.Node.SpaceID, img.Node.ParentID) {
				return
			}
		}
		totalSize += img.Node.SizeBytes
	}

	// Preventive quota check for copies.
	if saveMode == "copy" && h.Pool != nil {
		var userQuota *int64
		var userUsed int64
		if err := h.Pool.QueryRow(r.Context(), `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1`, u.ID).Scan(&userQuota, &userUsed); err == nil {
			if userQuota != nil && *userQuota > 0 && (userUsed >= *userQuota || userUsed+totalSize > *userQuota) {
				models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "No hay suficiente cuota de almacenamiento disponible para guardar las copias.")
				return
			}
		}
	}

	payload := jobs.RemoveBgBatchPayload{
		NodeIDs:      nodeIDs,
		Profile:      profile,
		AlphaMatting: alphaMatting,
		FgThreshold:  fgThreshold,
		BgThreshold:  bgThreshold,
		ErodeSize:    erodeSize,
		BgMode:       bgMode,
		BgColor:      bgColor,
		AutoCrop:     req.AutoCrop,
		PaddingPct:   paddingPct,
		OutputFormat: outFmt,
		Quality:      quality,
		SaveMode:     saveMode,
	}
	payloadRaw, err := json.Marshal(payload)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Invalid batch payload")
		return
	}

	jobID := uuid.New()
	firstID := nodeIDs[0]
	var j models.BackgroundJob
	var outPayloadRaw, outResultRaw []byte
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO background_jobs (id, user_id, type, status, progress, input_node_id, payload_json)
		VALUES ($1, $2, $3, 'queued', 0, $4, $5)
		RETURNING id, user_id, type, status, progress, input_node_id, output_node_id, payload_json, result_json, error, created_at, updated_at
	`, jobID, u.ID, jobs.JobTypeImageRemoveBgBatch, firstID, payloadRaw).Scan(
		&j.ID, &j.UserID, &j.Type, &j.Status, &j.Progress,
		&j.InputNodeID, &j.OutputNodeID, &outPayloadRaw, &outResultRaw, &j.Error, &j.CreatedAt, &j.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create background job")
		return
	}
	j.PayloadJSON = decodePayloadMap(outPayloadRaw)
	j.ResultJSON = decodePayloadMap(outResultRaw)

	if h.Jobs == nil {
		_, _ = h.Pool.Exec(r.Context(), `UPDATE background_jobs SET status = 'failed', error = $2 WHERE id = $1`, jobID, bgUnavailableMsgES)
		models.WriteError(w, http.StatusInternalServerError, "QUEUE_ERROR", "Job queue is not available")
		return
	}
	if err := h.Jobs.EnqueueProcessorJob(r.Context(), jobID); err != nil {
		_, _ = h.Pool.Exec(r.Context(), `UPDATE background_jobs SET status = 'failed', error = $2 WHERE id = $1`, jobID, err.Error())
		models.WriteError(w, http.StatusInternalServerError, "QUEUE_ERROR", "Failed to enqueue background job")
		return
	}

	if h.Events != nil {
		p := 0
		inStr := firstID.String()
		h.Events.PublishToUser(context.Background(), u.ID, events.Envelope{
			Event:     "job.updated",
			JobID:     j.ID.String(),
			JobType:   j.Type,
			Status:    j.Status,
			Progress:  &p,
			InputID:   &inStr,
			Timestamp: time.Now().UTC(),
		})
	}

	models.WriteJSON(w, http.StatusCreated, j)
}

func clampIntOrDefault(val *int, def, minVal, maxVal int) int {
	if val == nil {
		return def
	}
	v := *val
	if v < minVal {
		return minVal
	}
	if v > maxVal {
		return maxVal
	}
	return v
}
