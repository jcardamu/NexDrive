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
	healthCacheTTL         = 10 * time.Second
	autoSleepCacheTTL      = 5 * time.Second
	autoSleepStartingTTL   = 2 * time.Second
	healthTimeout          = 2 * time.Second
)

// StatusResponse matches OpenAPI OfficeStatusResponse.
type StatusResponse struct {
	Engine              string   `json:"engine,omitempty"`
	Enabled             bool     `json:"enabled"`
	Ready               bool     `json:"ready"`
	Starting            bool     `json:"starting"`
	Sleeping            bool     `json:"sleeping"`
	AutoSleepEnabled    bool     `json:"autosleep_enabled"`
	IdleShutdownMinutes int      `json:"idle_shutdown_minutes,omitempty"`
	SecondsUntilSleep   *int     `json:"seconds_until_sleep,omitempty"`
	Status              string   `json:"status"` // "disabled" | "sleeping" | "starting" | "ready" | "unavailable"
	Message             string   `json:"message"`
	CheckedAt           *string  `json:"checked_at"`
	SupportedExtensions []string `json:"supported_extensions"`
}

// HealthCache caches Collabora Online /office/hosting/discovery results (and optional Auto-Sleep controller state).
// When enabled is false, it NEVER sends outbound HTTP requests.
type HealthCache struct {
	enabled     bool
	internalURL string
	client      *http.Client
	autoSleep   *AutoSleepClient
	onNotReady  func()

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

// SetAutoSleep attaches an AutoSleepClient so sleeping containers are reported cleanly without dialing Collabora.
func (hc *HealthCache) SetAutoSleep(client *AutoSleepClient) {
	if hc == nil {
		return
	}
	hc.mu.Lock()
	hc.autoSleep = client
	hc.lastCheck = time.Time{}
	hc.mu.Unlock()
}

// SetOnNotReady registers an optional hook invoked whenever a probe observes a non-ready state
// (e.g. to invalidate cached WOPI discovery URLs while Collabora is sleeping or restarting).
func (hc *HealthCache) SetOnNotReady(fn func()) {
	if hc == nil {
		return
	}
	hc.mu.Lock()
	hc.onNotReady = fn
	hc.mu.Unlock()
}

// Invalidate clears the cached status so the next call re-probes immediately.
func (hc *HealthCache) Invalidate() {
	if hc == nil {
		return
	}
	hc.mu.Lock()
	hc.lastCheck = time.Time{}
	hc.mu.Unlock()
}

// Status returns the cached Office Suite health status.
// When disabled, returns immediately with status="disabled" and zero network I/O.
func (hc *HealthCache) Status(ctx context.Context) StatusResponse {
	if hc == nil || !hc.enabled {
		return StatusResponse{
			Engine:              "collabora",
			Enabled:             false,
			Ready:               false,
			Starting:            false,
			Sleeping:            false,
			AutoSleepEnabled:    false,
			Status:              "disabled",
			Message:             "La suite ofimática está desactivada (ENABLE_OFFICE_SUITE=false)",
			CheckedAt:           nil,
			SupportedExtensions: []string{},
		}
	}

	now := time.Now().UTC()
	hc.mu.RLock()
	ttl := healthCacheTTL
	if hc.autoSleep != nil && hc.autoSleep.Enabled() {
		if hc.cached.Starting {
			ttl = autoSleepStartingTTL
		} else {
			ttl = autoSleepCacheTTL
		}
	}
	if !hc.lastCheck.IsZero() && now.Sub(hc.lastCheck) < ttl {
		resp := hc.cached
		hc.mu.RUnlock()
		return resp
	}
	autoSleep := hc.autoSleep
	onNotReady := hc.onNotReady
	hc.mu.RUnlock()

	resp := hc.probe(ctx, now, autoSleep)
	if !resp.Ready && onNotReady != nil {
		onNotReady()
	}

	hc.mu.Lock()
	hc.lastCheck = now
	hc.cached = resp
	hc.mu.Unlock()
	return resp
}

func (hc *HealthCache) probe(ctx context.Context, now time.Time, autoSleep *AutoSleepClient) StatusResponse {
	checkedStr := now.Format(time.RFC3339)
	exts := append([]string(nil), SupportedExtensions...)

	var autoSleepEnabled bool
	var idleMins int
	var secsUntilSleep *int

	if autoSleep != nil && autoSleep.Enabled() {
		autoSleepEnabled = true
		if cst, err := autoSleep.Status(ctx); err == nil && cst != nil && cst.Found {
			idleMins = cst.IdleShutdownMinutes
			secsUntilSleep = cst.SecondsUntilSleep
			if cst.Sleeping {
				return StatusResponse{
					Engine:              "collabora",
					Enabled:             true,
					Ready:               false,
					Starting:            false,
					Sleeping:            true,
					AutoSleepEnabled:    true,
					IdleShutdownMinutes: idleMins,
					SecondsUntilSleep:   nil,
					Status:              "sleeping",
					Message:             "Collabora Online suspendida (0 MB RAM). Se iniciará automáticamente al abrir un documento",
					CheckedAt:           &checkedStr,
					SupportedExtensions: exts,
				}
			}
		}
	}

	healthURL := hc.internalURL + DiscoveryPath
	if hc.internalURL == "" || hc.client == nil {
		return StatusResponse{
			Engine:              "collabora",
			Enabled:             true,
			Ready:               false,
			Starting:            true,
			Sleeping:            false,
			AutoSleepEnabled:    autoSleepEnabled,
			IdleShutdownMinutes: idleMins,
			SecondsUntilSleep:   secsUntilSleep,
			Status:              "starting",
			Message:             "La URL interna de Collabora Online no está configurada",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}

	pCtx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(pCtx, http.MethodGet, healthURL, nil)
	if err != nil {
		return StatusResponse{
			Engine:              "collabora",
			Enabled:             true,
			Ready:               false,
			Starting:            false,
			Sleeping:            false,
			AutoSleepEnabled:    autoSleepEnabled,
			IdleShutdownMinutes: idleMins,
			SecondsUntilSleep:   secsUntilSleep,
			Status:              "unavailable",
			Message:             "No se pudo crear la comprobación de estado",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}

	res, err := hc.client.Do(req)
	if err != nil {
		return StatusResponse{
			Engine:              "collabora",
			Enabled:             true,
			Ready:               false,
			Starting:            true,
			Sleeping:            false,
			AutoSleepEnabled:    autoSleepEnabled,
			IdleShutdownMinutes: idleMins,
			SecondsUntilSleep:   secsUntilSleep,
			Status:              "starting",
			Message:             "Collabora Online se está iniciando o no está disponible",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}
	defer res.Body.Close()

	bodyBytes, _ := io.ReadAll(io.LimitReader(res.Body, 16<<10))
	bodyText := strings.ToLower(strings.TrimSpace(string(bodyBytes)))

	if res.StatusCode == http.StatusOK && strings.Contains(bodyText, "<wopi-discovery") {
		return StatusResponse{
			Engine:              "collabora",
			Enabled:             true,
			Ready:               true,
			Starting:            false,
			Sleeping:            false,
			AutoSleepEnabled:    autoSleepEnabled,
			IdleShutdownMinutes: idleMins,
			SecondsUntilSleep:   secsUntilSleep,
			Status:              "ready",
			Message:             "Collabora Online lista",
			CheckedAt:           &checkedStr,
			SupportedExtensions: exts,
		}
	}

	return StatusResponse{
		Engine:              "collabora",
		Enabled:             true,
		Ready:               false,
		Starting:            true,
		Sleeping:            false,
		AutoSleepEnabled:    autoSleepEnabled,
		IdleShutdownMinutes: idleMins,
		SecondsUntilSleep:   secsUntilSleep,
		Status:              "starting",
		Message:             "Collabora Online se está inicializando",
		CheckedAt:           &checkedStr,
		SupportedExtensions: exts,
	}
}
