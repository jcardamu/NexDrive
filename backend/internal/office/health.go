package office

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	healthCacheTTL = 10 * time.Second
	healthTimeout  = 2 * time.Second
)

// StatusResponse matches OpenAPI OfficeStatusResponse.
type StatusResponse struct {
	Enabled             bool     `json:"enabled"`
	Ready               bool     `json:"ready"`
	Starting            bool     `json:"starting"`
	Status              string   `json:"status"` // "disabled" | "starting" | "ready" | "unavailable"
	Message             string   `json:"message"`
	CheckedAt           *string  `json:"checked_at"`
	SupportedExtensions []string `json:"supported_extensions"`
}

// HealthCache caches ONLYOFFICE /healthcheck results for 10 seconds.
// When enabled is false, it NEVER sends outbound HTTP requests.
type HealthCache struct {
	enabled     bool
	internalURL string
	client      *http.Client

	mu        sync.RWMutex
	lastCheck time.Time
	cached    StatusResponse
}

// NewHealthCache initializes a cached health checker.
func NewHealthCache(enabled bool, internalURL string, allowedHosts []string) *HealthCache {
	var cli *http.Client
	if enabled {
		cli = NewSafeHTTPClient(allowedHosts, healthTimeout)
	}
	return &HealthCache{
		enabled:     enabled,
		internalURL: strings.TrimRight(strings.TrimSpace(internalURL), "/"),
		client:      cli,
	}
}

// Status returns the cached Office Suite health status.
// When disabled, returns immediately with status="disabled" and zero network I/O.
func (hc *HealthCache) Status(ctx context.Context) StatusResponse {
	if hc == nil || !hc.enabled {
		return StatusResponse{
			Enabled:             false,
			Ready:               false,
			Starting:            false,
			Status:              "disabled",
			Message:             "Office suite is disabled (ENABLE_OFFICE_SUITE=false)",
			CheckedAt:           nil,
			SupportedExtensions: []string{},
		}
	}

	now := time.Now().UTC()
	hc.mu.RLock()
	if !hc.lastCheck.IsZero() && now.Sub(hc.lastCheck) < healthCacheTTL {
		resp := hc.cached
		hc.mu.RUnlock()
		return resp
	}
	hc.mu.RUnlock()

	resp := hc.probe(ctx, now)

	hc.mu.Lock()
	hc.lastCheck = now
	hc.cached = resp
	hc.mu.Unlock()
	return resp
}

func (hc *HealthCache) probe(ctx context.Context, now time.Time) StatusResponse {
	checkedStr := now.Format(time.RFC3339)
	exts := append([]string(nil), SupportedExtensions...)

	healthURL := hc.internalURL + "/healthcheck"
	if hc.internalURL == "" || hc.client == nil {
		return StatusResponse{
			Enabled:             true,
			Ready:               false,
			Starting:            true,
			Status:              "starting",
			Message:             "ONLYOFFICE internal URL is not configured",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}

	pCtx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(pCtx, http.MethodGet, healthURL, nil)
	if err != nil {
		return StatusResponse{
			Enabled:             true,
			Ready:               false,
			Starting:            false,
			Status:              "unavailable",
			Message:             "Failed to construct healthcheck request",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}

	res, err := hc.client.Do(req)
	if err != nil {
		return StatusResponse{
			Enabled:             true,
			Ready:               false,
			Starting:            true,
			Status:              "starting",
			Message:             "ONLYOFFICE Document Server is starting or unreachable",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}
	defer res.Body.Close()

	bodyBytes, _ := io.ReadAll(io.LimitReader(res.Body, 256))
	bodyText := strings.ToLower(strings.TrimSpace(string(bodyBytes)))

	if res.StatusCode == http.StatusOK && bodyText == "true" {
		return StatusResponse{
			Enabled:             true,
			Ready:               true,
			Starting:            false,
			Status:              "ready",
			Message:             "ONLYOFFICE Document Server is ready",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}

	return StatusResponse{
		Enabled:             true,
		Ready:               false,
		Starting:            true,
		Status:              "starting",
		Message:             "ONLYOFFICE Document Server is still initializing",
		CheckedAt:           &checkedStr,
		SupportedExtensions: exts,
	}
}
