package bgremover

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nexdrive/backend/internal/config"
)

const (
	defaultStatusTimeout    = 5 * time.Second
	defaultInferenceTimeout = 120 * time.Second
	defaultStatusCacheTTL   = 5 * time.Second
	maxResponseBytes        = 64 * 1024 * 1024 // 64 MiB safety cap
)

// AvailableProfiles lists the supported AI segmentation profiles in canonical order.
var AvailableProfiles = []string{"balanced", "portrait", "product", "anime"}

// ErrUnavailable indicates the bg-remover microservice is disabled, unreachable, or returned a 5xx/transport error.
var ErrUnavailable = errors.New("bg-remover service unavailable")

// IsValidProfile reports whether p is a supported AI profile name.
func IsValidProfile(p string) bool {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "balanced", "portrait", "product", "anime":
		return true
	default:
		return false
	}
}

// NormalizeProfile returns a valid lowercase profile or fallback if empty/invalid.
func NormalizeProfile(p, fallback string) string {
	v := strings.ToLower(strings.TrimSpace(p))
	if IsValidProfile(v) {
		return v
	}
	fb := strings.ToLower(strings.TrimSpace(fallback))
	if IsValidProfile(fb) {
		return fb
	}
	return "balanced"
}

// StatusResponse mirrors the JSON returned by GET /status and POST /sleep on bg-remover.
type StatusResponse struct {
	Status             string   `json:"status"`
	LoadedModels       []string `json:"loaded_models"`
	CachedModels       []string `json:"cached_models"`
	IdleTimeoutSeconds int      `json:"idle_timeout_seconds"`
	SecondsUntilSleep  int      `json:"seconds_until_sleep"`
	RSSMB              float64  `json:"rss_mb"`
	AvailableProfiles  []string `json:"available_profiles"`
}

// MaskRequest holds parameters for POST /mask.
type MaskRequest struct {
	FilePath     string
	Filename     string
	Profile      string
	AlphaMatting bool
	FgThreshold  int
	BgThreshold  int
	ErodeSize    int
}

// MaskResult holds the grayscale PNG mask and response headers returned by POST /mask.
type MaskResult struct {
	Data        []byte
	Width       int
	Height      int
	ModelUsed   string
	InferenceMs int
}

// RemoveRequest holds parameters for POST /remove.
type RemoveRequest struct {
	FilePath     string
	Filename     string
	Profile      string
	AlphaMatting bool
	FgThreshold  int
	BgThreshold  int
	ErodeSize    int
	BgMode       string
	BgColor      string
	AutoCrop     bool
	PaddingPct   int
	OutputFormat string
	Quality      int
}

// RemoveResult holds the final composited image returned by POST /remove.
type RemoveResult struct {
	Data        []byte
	ContentType string
	ModelUsed   string
	InferenceMs int
}

// Client communicates with the internal Python bg-remover microservice.
type Client struct {
	enabled         bool
	baseURL         string
	statusClient    *http.Client
	inferenceClient *http.Client
	cacheTTL        time.Duration

	mu          sync.RWMutex
	cachedAt    time.Time
	cachedStat  *StatusResponse
	cachedValid bool
}

// NewClient constructs a Client from runtime configuration.
func NewClient(cfg *config.Config) *Client {
	if cfg == nil {
		return NewClientWithURL("", false)
	}
	return NewClientWithURL(cfg.BgRemoverURL, cfg.EnableBgRemover)
}

// NewClientWithURL constructs a Client pointing at baseURL.
func NewClientWithURL(baseURL string, enabled bool) *Client {
	cleanURL := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	return &Client{
		enabled: enabled && cleanURL != "",
		baseURL: cleanURL,
		statusClient: &http.Client{
			Timeout: defaultStatusTimeout,
		},
		inferenceClient: &http.Client{
			Timeout: defaultInferenceTimeout,
		},
		cacheTTL: defaultStatusCacheTTL,
	}
}

// Enabled reports whether server-side bg-remover is enabled and has a configured URL.
func (c *Client) Enabled() bool {
	return c != nil && c.enabled && c.baseURL != ""
}

// BaseURL returns the configured microservice base URL.
func (c *Client) BaseURL() string {
	if c == nil {
		return ""
	}
	return c.baseURL
}

// InvalidateStatusCache clears the short status cache so the next Status call hits the service.
func (c *Client) InvalidateStatusCache() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.cachedStat = nil
	c.cachedValid = false
	c.cachedAt = time.Time{}
	c.mu.Unlock()
}

// Status calls GET /status with a short 5s in-memory cache.
func (c *Client) Status(ctx context.Context) (*StatusResponse, error) {
	if !c.Enabled() {
		return nil, ErrUnavailable
	}

	c.mu.RLock()
	if c.cachedValid && c.cachedStat != nil && time.Since(c.cachedAt) < c.cacheTTL {
		cp := cloneStatus(c.cachedStat)
		c.mu.RUnlock()
		return cp, nil
	}
	c.mu.RUnlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/status", nil)
	if err != nil {
		return nil, fmt.Errorf("%w: build status request", ErrUnavailable)
	}
	resp, err := c.statusClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: status request failed", ErrUnavailable)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("%w: status HTTP %d", ErrUnavailable, resp.StatusCode)
	}

	var st StatusResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&st); err != nil {
		return nil, fmt.Errorf("%w: decode status", ErrUnavailable)
	}
	normalizeStatus(&st)

	c.mu.Lock()
	c.cachedStat = cloneStatus(&st)
	c.cachedAt = time.Now()
	c.cachedValid = true
	c.mu.Unlock()

	return &st, nil
}

// UpdateConfig calls POST /config on the microservice to update idle_timeout_seconds live.
func (c *Client) UpdateConfig(ctx context.Context, idleTimeoutSeconds int) error {
	if !c.Enabled() {
		return ErrUnavailable
	}
	body, err := json.Marshal(map[string]int{
		"idle_timeout_seconds": idleTimeoutSeconds,
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/config", bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("%w: build config request", ErrUnavailable)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.statusClient.Do(req)
	if err != nil {
		return fmt.Errorf("%w: config request failed", ErrUnavailable)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%w: config HTTP %d", ErrUnavailable, resp.StatusCode)
	}
	c.InvalidateStatusCache()
	return nil
}

// Sleep calls POST /sleep on the microservice to unload ONNX models and free RAM immediately.
func (c *Client) Sleep(ctx context.Context) (*StatusResponse, error) {
	if !c.Enabled() {
		return nil, ErrUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/sleep", nil)
	if err != nil {
		return nil, fmt.Errorf("%w: build sleep request", ErrUnavailable)
	}
	resp, err := c.statusClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: sleep request failed", ErrUnavailable)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("%w: sleep HTTP %d", ErrUnavailable, resp.StatusCode)
	}

	var st StatusResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&st); err != nil {
		c.InvalidateStatusCache()
		return nil, fmt.Errorf("%w: decode sleep status", ErrUnavailable)
	}
	normalizeStatus(&st)

	c.mu.Lock()
	c.cachedStat = cloneStatus(&st)
	c.cachedAt = time.Now()
	c.cachedValid = true
	c.mu.Unlock()

	return &st, nil
}

// Mask calls POST /mask and returns the 8-bit grayscale PNG mask plus metadata headers.
func (c *Client) Mask(ctx context.Context, mreq MaskRequest) (*MaskResult, error) {
	if !c.Enabled() {
		return nil, ErrUnavailable
	}

	fields := map[string]string{
		"profile":       NormalizeProfile(mreq.Profile, "balanced"),
		"alpha_matting": strconv.FormatBool(mreq.AlphaMatting),
	}
	if mreq.FgThreshold > 0 {
		fields["fg_threshold"] = strconv.Itoa(mreq.FgThreshold)
	}
	if mreq.BgThreshold >= 0 {
		fields["bg_threshold"] = strconv.Itoa(mreq.BgThreshold)
	}
	if mreq.ErodeSize >= 0 {
		fields["erode_size"] = strconv.Itoa(mreq.ErodeSize)
	}

	resp, err := c.doMultipartFile(ctx, "/mask", mreq.FilePath, mreq.Filename, fields)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 500 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("%w: mask HTTP %d", ErrUnavailable, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		msg := extractUpstreamError(resp.Body, resp.StatusCode)
		return nil, fmt.Errorf("mask rejected: %s", msg)
	}

	data, err := readAllLimited(resp.Body, maxResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("read mask response: %w", err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%w: empty mask response", ErrUnavailable)
	}

	c.InvalidateStatusCache()

	width, _ := strconv.Atoi(strings.TrimSpace(resp.Header.Get("X-Mask-Width")))
	height, _ := strconv.Atoi(strings.TrimSpace(resp.Header.Get("X-Mask-Height")))
	infMs, _ := strconv.Atoi(strings.TrimSpace(resp.Header.Get("X-Inference-Ms")))

	return &MaskResult{
		Data:        data,
		Width:       width,
		Height:      height,
		ModelUsed:   strings.TrimSpace(resp.Header.Get("X-Model-Used")),
		InferenceMs: infMs,
	}, nil
}

// Remove calls POST /remove and returns the composited final image bytes.
func (c *Client) Remove(ctx context.Context, rreq RemoveRequest) (*RemoveResult, error) {
	if !c.Enabled() {
		return nil, ErrUnavailable
	}

	bgMode := strings.ToLower(strings.TrimSpace(rreq.BgMode))
	if bgMode != "solid" {
		bgMode = "transparent"
	}
	outFmt := strings.ToLower(strings.TrimSpace(rreq.OutputFormat))
	switch outFmt {
	case "png", "webp", "jpg", "jpeg":
		if outFmt == "jpeg" {
			outFmt = "jpg"
		}
	default:
		outFmt = "png"
	}
	quality := rreq.Quality
	if quality < 1 || quality > 100 {
		quality = 90
	}
	padding := rreq.PaddingPct
	if padding < 0 {
		padding = 0
	}
	if padding > 25 {
		padding = 25
	}

	fields := map[string]string{
		"profile":       NormalizeProfile(rreq.Profile, "balanced"),
		"alpha_matting": strconv.FormatBool(rreq.AlphaMatting),
		"bg_mode":       bgMode,
		"auto_crop":     strconv.FormatBool(rreq.AutoCrop),
		"padding_pct":   strconv.Itoa(padding),
		"output_format": outFmt,
		"quality":       strconv.Itoa(quality),
	}
	if bgMode == "solid" && strings.TrimSpace(rreq.BgColor) != "" {
		fields["bg_color"] = strings.TrimSpace(rreq.BgColor)
	}
	if rreq.FgThreshold > 0 {
		fields["fg_threshold"] = strconv.Itoa(rreq.FgThreshold)
	}
	if rreq.BgThreshold >= 0 {
		fields["bg_threshold"] = strconv.Itoa(rreq.BgThreshold)
	}
	if rreq.ErodeSize >= 0 {
		fields["erode_size"] = strconv.Itoa(rreq.ErodeSize)
	}

	resp, err := c.doMultipartFile(ctx, "/remove", rreq.FilePath, rreq.Filename, fields)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 500 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("%w: remove HTTP %d", ErrUnavailable, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		msg := extractUpstreamError(resp.Body, resp.StatusCode)
		return nil, fmt.Errorf("remove rejected: %s", msg)
	}

	data, err := readAllLimited(resp.Body, maxResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("read remove response: %w", err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%w: empty remove response", ErrUnavailable)
	}

	c.InvalidateStatusCache()

	ct := strings.TrimSpace(resp.Header.Get("Content-Type"))
	if ct == "" {
		switch outFmt {
		case "webp":
			ct = "image/webp"
		case "jpg":
			ct = "image/jpeg"
		default:
			ct = "image/png"
		}
	}
	infMs, _ := strconv.Atoi(strings.TrimSpace(resp.Header.Get("X-Inference-Ms")))

	return &RemoveResult{
		Data:        data,
		ContentType: ct,
		ModelUsed:   strings.TrimSpace(resp.Header.Get("X-Model-Used")),
		InferenceMs: infMs,
	}, nil
}

func (c *Client) doMultipartFile(ctx context.Context, path, filePath, filename string, fields map[string]string) (*http.Response, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, fmt.Errorf("open source image: %w", err)
	}

	if strings.TrimSpace(filename) == "" {
		filename = filepath.Base(filePath)
	}

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	contentType := mw.FormDataContentType()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, pr)
	if err != nil {
		_ = f.Close()
		_ = pr.Close()
		return nil, fmt.Errorf("%w: build multipart request", ErrUnavailable)
	}
	req.Header.Set("Content-Type", contentType)

	go func() {
		defer f.Close()
		defer pw.Close()
		defer mw.Close()

		for k, v := range fields {
			if err := mw.WriteField(k, v); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
		}
		part, err := mw.CreateFormFile("file", filename)
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		if _, err := io.Copy(part, f); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
	}()

	resp, err := c.inferenceClient.Do(req)
	if err != nil {
		_ = pr.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("%w: inference request failed", ErrUnavailable)
	}
	return resp, nil
}

func readAllLimited(r io.Reader, limit int64) ([]byte, error) {
	lr := io.LimitReader(r, limit+1)
	data, err := io.ReadAll(lr)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("response exceeds %d bytes", limit)
	}
	return data, nil
}

func extractUpstreamError(r io.Reader, statusCode int) string {
	raw, _ := io.ReadAll(io.LimitReader(r, 4096))
	var parsed struct {
		Detail  string `json:"detail"`
		Message string `json:"message"`
		Error   struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &parsed) == nil {
		if s := strings.TrimSpace(parsed.Error.Message); s != "" {
			return s
		}
		if s := strings.TrimSpace(parsed.Detail); s != "" {
			return s
		}
		if s := strings.TrimSpace(parsed.Message); s != "" {
			return s
		}
	}
	return fmt.Sprintf("HTTP %d", statusCode)
}

func normalizeStatus(st *StatusResponse) {
	if st == nil {
		return
	}
	switch strings.ToLower(strings.TrimSpace(st.Status)) {
	case "ready", "sleeping", "loading":
		st.Status = strings.ToLower(strings.TrimSpace(st.Status))
	default:
		st.Status = "ready"
	}
	if st.LoadedModels == nil {
		st.LoadedModels = []string{}
	}
	if st.CachedModels == nil {
		st.CachedModels = []string{}
	}
	if len(st.AvailableProfiles) == 0 {
		st.AvailableProfiles = append([]string(nil), AvailableProfiles...)
	}
}

func cloneStatus(st *StatusResponse) *StatusResponse {
	if st == nil {
		return nil
	}
	cp := *st
	cp.LoadedModels = append([]string(nil), st.LoadedModels...)
	cp.CachedModels = append([]string(nil), st.CachedModels...)
	cp.AvailableProfiles = append([]string(nil), st.AvailableProfiles...)
	return &cp
}
