package office

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
)

// AutoSleepClient talks to the internal office-controller sidecar using Bearer auth.
type AutoSleepClient struct {
	enabled    bool
	baseURL    string
	secret     string
	httpClient *http.Client
	lastTouch  atomic.Int64 // unix seconds, rate-limits TouchAsync to at most once per 20s
}

// NewAutoSleepClient builds an AutoSleepClient. When enabled is false, no HTTP requests are ever sent.
func NewAutoSleepClient(enabled bool, baseURL, secret string) *AutoSleepClient {
	return &AutoSleepClient{
		enabled: enabled,
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		secret:  strings.TrimSpace(secret),
		httpClient: &http.Client{
			Timeout: 35 * time.Second,
		},
	}
}

// Enabled reports whether Auto-Sleep is active.
func (c *AutoSleepClient) Enabled() bool {
	return c != nil && c.enabled && c.baseURL != ""
}

func (c *AutoSleepClient) do(ctx context.Context, method, path string, timeout time.Duration, out any) (int, []byte, error) {
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, method, c.baseURL+path, nil)
	if err != nil {
		return 0, nil, err
	}
	if c.secret != "" {
		req.Header.Set("Authorization", "Bearer "+c.secret)
	}
	res, err := c.httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()

	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return res.StatusCode, nil, err
	}
	if out != nil && len(body) > 0 && res.StatusCode >= 200 && res.StatusCode < 300 {
		if err := json.Unmarshal(body, out); err != nil {
			return res.StatusCode, body, err
		}
	}
	return res.StatusCode, body, nil
}

// Status fetches the current ONLYOFFICE container status from office-controller.
func (c *AutoSleepClient) Status(ctx context.Context) (*ControllerStatus, error) {
	if !c.Enabled() {
		return nil, fmt.Errorf("office auto-sleep is disabled")
	}
	var st ControllerStatus
	code, body, err := c.do(ctx, http.MethodGet, "/status", 3*time.Second, &st)
	if err != nil {
		return nil, err
	}
	if code != http.StatusOK {
		return nil, fmt.Errorf("office-controller status returned %d: %s", code, strings.TrimSpace(string(body)))
	}
	return &st, nil
}

// Wake starts Collabora Online if sleeping and resets its idle countdown.
func (c *AutoSleepClient) Wake(ctx context.Context) (*ControllerStatus, error) {
	if !c.Enabled() {
		return nil, fmt.Errorf("office auto-sleep is disabled")
	}
	var st ControllerStatus
	code, body, err := c.do(ctx, http.MethodPost, "/wake", 25*time.Second, &st)
	if err != nil {
		return nil, err
	}
	if code != http.StatusOK && code != http.StatusAccepted {
		return nil, fmt.Errorf("office-controller wake returned %d: %s", code, strings.TrimSpace(string(body)))
	}
	return &st, nil
}

// WakeAsync triggers a non-blocking wake in the background.
func (c *AutoSleepClient) WakeAsync() {
	if !c.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if _, err := c.Wake(ctx); err != nil {
			slog.Warn("office auto-sleep async wake failed", "err", err)
		}
	}()
}

// TouchAsync resets the idle shutdown countdown, rate-limited to at most 1 call per 20 seconds.
func (c *AutoSleepClient) TouchAsync() {
	if !c.Enabled() {
		return
	}
	now := time.Now().Unix()
	prev := c.lastTouch.Load()
	if now-prev < 20 {
		return
	}
	if !c.lastTouch.CompareAndSwap(prev, now) {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if _, _, err := c.do(ctx, http.MethodPost, "/touch", 3*time.Second, nil); err != nil {
			slog.Debug("office auto-sleep touch failed", "err", err)
		}
	}()
}

// ErrActiveEditors indicates sleep was refused because users are actively editing.
var ErrActiveEditors = fmt.Errorf("active editors present")

// Sleep stops ONLYOFFICE immediately (or returns ErrActiveEditors if !force and sessions are active).
func (c *AutoSleepClient) Sleep(ctx context.Context, force bool) (*ControllerStatus, error) {
	if !c.Enabled() {
		return nil, fmt.Errorf("office auto-sleep is disabled")
	}
	path := "/sleep"
	if force {
		path = "/sleep?force=true"
	}
	var st ControllerStatus
	code, body, err := c.do(ctx, http.MethodPost, path, 35*time.Second, &st)
	if err != nil {
		return nil, err
	}
	if code == http.StatusConflict {
		return nil, ErrActiveEditors
	}
	if code != http.StatusOK {
		return nil, fmt.Errorf("office-controller sleep returned %d: %s", code, strings.TrimSpace(string(body)))
	}
	return &st, nil
}
