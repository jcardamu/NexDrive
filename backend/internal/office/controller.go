package office

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/config"
)

const (
	defaultControllerPort       = "8082"
	defaultDockerSocketPath     = "/var/run/docker.sock"
	defaultTargetService        = "collabora"
	defaultIdleShutdownMinutes  = 20
	devFallbackControllerSecret = config.DevFallbackOfficeJWTSecret
)

// ControllerStatus is the JSON contract returned by office-controller endpoints.
type ControllerStatus struct {
	Found               bool   `json:"found"`
	ContainerID         string `json:"container_id,omitempty"`
	ContainerName       string `json:"container_name,omitempty"`
	Running             bool   `json:"running"`
	Starting            bool   `json:"starting"`
	Healthy             bool   `json:"healthy"`
	Sleeping            bool   `json:"sleeping"`
	LastActivityAt      string `json:"last_activity_at,omitempty"`
	IdleShutdownMinutes int    `json:"idle_shutdown_minutes"`
	SecondsUntilSleep   *int   `json:"seconds_until_sleep,omitempty"`
	Message             string `json:"message,omitempty"`
}

type dockerContainerSummary struct {
	ID     string            `json:"Id"`
	Names  []string          `json:"Names"`
	State  string            `json:"State"`
	Labels map[string]string `json:"Labels"`
}

type dockerContainerInspect struct {
	ID     string `json:"Id"`
	Name   string `json:"Name"`
	Config struct {
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	State struct {
		Running bool   `json:"Running"`
		Status  string `json:"Status"`
		Health  *struct {
			Status string `json:"Status"`
		} `json:"Health"`
	} `json:"State"`
}

type dockerSockClient struct {
	socketPath string
	httpClient *http.Client
}

func newDockerSockClient(socketPath string) *dockerSockClient {
	if strings.TrimSpace(socketPath) == "" {
		socketPath = defaultDockerSocketPath
	}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socketPath)
		},
		DisableKeepAlives: true,
	}
	return &dockerSockClient{
		socketPath: socketPath,
		httpClient: &http.Client{
			Transport: tr,
			Timeout:   40 * time.Second,
		},
	}
}

func (c *dockerSockClient) doJSON(ctx context.Context, method, path string, out any) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://docker"+path, nil)
	if err != nil {
		return 0, nil, err
	}
	res, err := c.httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()

	body, err := io.ReadAll(io.LimitReader(res.Body, 2<<20))
	if err != nil {
		return res.StatusCode, nil, err
	}
	if out != nil && res.StatusCode >= 200 && res.StatusCode < 300 && len(body) > 0 {
		if err := json.Unmarshal(body, out); err != nil {
			return res.StatusCode, body, err
		}
	}
	return res.StatusCode, body, nil
}

func (c *dockerSockClient) detectComposeProject(ctx context.Context) string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return ""
	}
	var info dockerContainerInspect
	status, _, err := c.doJSON(ctx, http.MethodGet, "/containers/"+url.PathEscape(host)+"/json", &info)
	if err != nil || status != http.StatusOK {
		return ""
	}
	return strings.TrimSpace(info.Config.Labels["com.docker.compose.project"])
}

func (c *dockerSockClient) findTargetContainer(ctx context.Context, explicitName, composeProject, targetService string) (string, string, error) {
	if explicitName != "" {
		var info dockerContainerInspect
		status, _, err := c.doJSON(ctx, http.MethodGet, "/containers/"+url.PathEscape(explicitName)+"/json", &info)
		if err != nil {
			return "", "", err
		}
		if status == http.StatusOK && info.ID != "" {
			return info.ID, strings.TrimPrefix(info.Name, "/"), nil
		}
		return "", "", nil
	}

	svc := strings.TrimSpace(targetService)
	if svc == "" {
		svc = defaultTargetService
	}
	filters := map[string][]string{
		"label": {"com.docker.compose.service=" + svc},
	}
	if composeProject != "" {
		filters["label"] = append(filters["label"], "com.docker.compose.project="+composeProject)
	}
	rawFilter, _ := json.Marshal(filters)
	q := url.Values{}
	q.Set("all", "1")
	q.Set("filters", string(rawFilter))

	var list []dockerContainerSummary
	status, body, err := c.doJSON(ctx, http.MethodGet, "/containers/json?"+q.Encode(), &list)
	if err != nil {
		return "", "", err
	}
	if status != http.StatusOK {
		return "", "", fmt.Errorf("docker list containers failed (%d): %s", status, strings.TrimSpace(string(body)))
	}
	if len(list) == 0 {
		return "", "", nil
	}
	name := ""
	if len(list[0].Names) > 0 {
		name = strings.TrimPrefix(list[0].Names[0], "/")
	}
	return list[0].ID, name, nil
}

func (c *dockerSockClient) inspectContainer(ctx context.Context, id string) (*dockerContainerInspect, error) {
	var info dockerContainerInspect
	status, body, err := c.doJSON(ctx, http.MethodGet, "/containers/"+url.PathEscape(id)+"/json", &info)
	if err != nil {
		return nil, err
	}
	if status == http.StatusNotFound {
		return nil, nil
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("docker inspect failed (%d): %s", status, strings.TrimSpace(string(body)))
	}
	return &info, nil
}

func (c *dockerSockClient) startContainer(ctx context.Context, id string) error {
	status, body, err := c.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(id)+"/start", nil)
	if err != nil {
		return err
	}
	// 204 = started, 304 = already started
	if status == http.StatusNoContent || status == http.StatusNotModified {
		return nil
	}
	return fmt.Errorf("docker start failed (%d): %s", status, strings.TrimSpace(string(body)))
}

func (c *dockerSockClient) stopContainer(ctx context.Context, id string) error {
	status, body, err := c.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(id)+"/stop?t=10", nil)
	if err != nil {
		return err
	}
	// 204 = stopped, 304 = already stopped
	if status == http.StatusNoContent || status == http.StatusNotModified {
		return nil
	}
	return fmt.Errorf("docker stop failed (%d): %s", status, strings.TrimSpace(string(body)))
}

type controller struct {
	docker        *dockerSockClient
	rdb           *redis.Client
	secret        string
	explicitName  string
	targetService string
	composeProj   string
	idleTimeout   time.Duration
	sleepOnBoot   bool

	opMu         sync.Mutex
	stateMu      sync.RWMutex
	lastActivity time.Time
	touched      bool
	cachedID     string
	cachedName   string
}

func newController(secret string, idleTimeout time.Duration, sleepOnBoot bool, explicitName string, sock *dockerSockClient, rdb *redis.Client) *controller {
	return newControllerWithTarget(secret, idleTimeout, sleepOnBoot, explicitName, defaultTargetService, sock, rdb)
}

func newControllerWithTarget(secret string, idleTimeout time.Duration, sleepOnBoot bool, explicitName, targetService string, sock *dockerSockClient, rdb *redis.Client) *controller {
	svc := strings.TrimSpace(targetService)
	if svc == "" {
		svc = defaultTargetService
	}
	return &controller{
		docker:        sock,
		rdb:           rdb,
		secret:        secret,
		explicitName:  strings.TrimSpace(explicitName),
		targetService: svc,
		idleTimeout:   idleTimeout,
		sleepOnBoot:   sleepOnBoot,
		lastActivity:  time.Now().UTC(),
	}
}

func (ct *controller) authorize(r *http.Request) bool {
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authz) <= 7 || !strings.EqualFold(authz[:7], "Bearer ") {
		return false
	}
	provided := strings.TrimSpace(authz[7:])
	if provided == "" || ct.secret == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(ct.secret)) == 1
}

func (ct *controller) touch() time.Time {
	now := time.Now().UTC()
	ct.stateMu.Lock()
	ct.lastActivity = now
	ct.touched = true
	ct.stateMu.Unlock()
	return now
}

func (ct *controller) activityInfo() (time.Time, bool) {
	ct.stateMu.RLock()
	defer ct.stateMu.RUnlock()
	return ct.lastActivity, ct.touched
}

func (ct *controller) resolveTarget(ctx context.Context) (string, string, error) {
	ct.stateMu.RLock()
	id, name, proj := ct.cachedID, ct.cachedName, ct.composeProj
	ct.stateMu.RUnlock()

	if id != "" {
		return id, name, nil
	}
	if proj == "" && ct.explicitName == "" {
		proj = ct.docker.detectComposeProject(ctx)
		if proj != "" {
			ct.stateMu.Lock()
			ct.composeProj = proj
			ct.stateMu.Unlock()
		}
	}
	id, name, err := ct.docker.findTargetContainer(ctx, ct.explicitName, proj, ct.targetService)
	if err != nil || id == "" {
		return "", "", err
	}
	ct.stateMu.Lock()
	ct.cachedID = id
	ct.cachedName = name
	ct.stateMu.Unlock()
	return id, name, nil
}

func (ct *controller) clearCachedTarget() {
	ct.stateMu.Lock()
	ct.cachedID = ""
	ct.cachedName = ""
	ct.stateMu.Unlock()
}

func (ct *controller) hasActiveEditors(ctx context.Context) bool {
	if ct.rdb == nil {
		return false
	}
	scanCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	var cursor uint64
	for {
		keys, next, err := ct.rdb.Scan(scanCtx, cursor, presenceKeyPrefix+"*", 10).Result()
		if err != nil {
			slog.Warn("office-controller redis scan failed; skipping auto-sleep check", "err", err)
			return false
		}
		for _, k := range keys {
			if n, err := ct.rdb.HLen(scanCtx, k).Result(); err == nil && n > 0 {
				return true
			}
		}
		cursor = next
		if cursor == 0 {
			break
		}
	}
	return false
}

func computeSecondsUntilSleep(lastActivity time.Time, idleTimeout time.Duration, running bool, now time.Time) *int {
	if !running || idleTimeout <= 0 {
		return nil
	}
	remaining := idleTimeout - now.Sub(lastActivity)
	secs := int(remaining.Seconds())
	if secs < 0 {
		secs = 0
	}
	return &secs
}

func (ct *controller) getStatus(ctx context.Context) ControllerStatus {
	idleMins := int(ct.idleTimeout / time.Minute)
	if idleMins < 1 {
		idleMins = 1
	}
	lastAct, _ := ct.activityInfo()
	now := time.Now().UTC()

	id, name, err := ct.resolveTarget(ctx)
	if err != nil {
		return ControllerStatus{
			Found:               false,
			Sleeping:            false,
			LastActivityAt:      lastAct.Format(time.RFC3339),
			IdleShutdownMinutes: idleMins,
			Message:             "Error querying Docker socket: " + err.Error(),
		}
	}
	if id == "" {
		return ControllerStatus{
			Found:               false,
			Sleeping:            false,
			LastActivityAt:      lastAct.Format(time.RFC3339),
			IdleShutdownMinutes: idleMins,
			Message:             "Office container (" + ct.targetService + ") not found",
		}
	}

	info, err := ct.docker.inspectContainer(ctx, id)
	if err != nil {
		return ControllerStatus{
			Found:               true,
			ContainerID:         id,
			ContainerName:       name,
			LastActivityAt:      lastAct.Format(time.RFC3339),
			IdleShutdownMinutes: idleMins,
			Message:             "Error inspecting Collabora Online container: " + err.Error(),
		}
	}
	if info == nil {
		ct.clearCachedTarget()
		return ControllerStatus{
			Found:               false,
			LastActivityAt:      lastAct.Format(time.RFC3339),
			IdleShutdownMinutes: idleMins,
			Message:             "Collabora Online container was recreated or removed",
		}
	}

	running := info.State.Running
	healthy := false
	if running {
		if info.State.Health != nil {
			healthy = strings.EqualFold(info.State.Health.Status, "healthy")
		} else {
			healthy = true
		}
	}
	starting := running && !healthy
	sleeping := !running

	msg := "Collabora Online is sleeping (0 MB RAM)"
	if healthy {
		msg = "Collabora Online is running and healthy"
	} else if starting {
		msg = "Collabora Online is starting"
	}

	return ControllerStatus{
		Found:               true,
		ContainerID:         info.ID,
		ContainerName:       strings.TrimPrefix(info.Name, "/"),
		Running:             running,
		Starting:            starting,
		Healthy:             healthy,
		Sleeping:            sleeping,
		LastActivityAt:      lastAct.Format(time.RFC3339),
		IdleShutdownMinutes: idleMins,
		SecondsUntilSleep:   computeSecondsUntilSleep(lastAct, ct.idleTimeout, running, now),
		Message:             msg,
	}
}

func (ct *controller) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !ct.authorize(r) {
		writeCtrlJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	writeCtrlJSON(w, http.StatusOK, ct.getStatus(r.Context()))
}

func (ct *controller) handleTouch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !ct.authorize(r) {
		writeCtrlJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	last := ct.touch()
	writeCtrlJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"last_activity_at": last.Format(time.RFC3339),
	})
}

func (ct *controller) handleWake(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !ct.authorize(r) {
		writeCtrlJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	ct.touch()

	ct.opMu.Lock()
	defer ct.opMu.Unlock()

	id, _, err := ct.resolveTarget(r.Context())
	if err != nil {
		writeCtrlJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	if id == "" {
		writeCtrlJSON(w, http.StatusNotFound, map[string]string{"error": ct.targetService + " container not found"})
		return
	}

	info, err := ct.docker.inspectContainer(r.Context(), id)
	if err != nil {
		writeCtrlJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	if info == nil {
		ct.clearCachedTarget()
		id, _, err = ct.resolveTarget(r.Context())
		if err != nil || id == "" {
			writeCtrlJSON(w, http.StatusNotFound, map[string]string{"error": ct.targetService + " container not found"})
			return
		}
	}

	if info == nil || !info.State.Running {
		slog.Info("office-controller waking office container", "service", ct.targetService, "container_id", id[:minLen(len(id), 12)])
		if err := ct.docker.startContainer(r.Context(), id); err != nil {
			slog.Error("office-controller failed to start office container", "service", ct.targetService, "err", err)
			writeCtrlJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			return
		}
		ct.touch()
	}

	st := ct.getStatus(r.Context())
	code := http.StatusAccepted
	if st.Healthy {
		code = http.StatusOK
	}
	writeCtrlJSON(w, code, st)
}

func (ct *controller) handleSleep(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !ct.authorize(r) {
		writeCtrlJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}

	force := strings.EqualFold(r.URL.Query().Get("force"), "true") || r.URL.Query().Get("force") == "1"
	if !force && ct.hasActiveEditors(r.Context()) {
		writeCtrlJSON(w, http.StatusConflict, map[string]any{
			"error":   "ACTIVE_EDITORS",
			"message": "There are active editing sessions in Collabora Online",
		})
		return
	}

	ct.opMu.Lock()
	defer ct.opMu.Unlock()

	id, _, err := ct.resolveTarget(r.Context())
	if err != nil {
		writeCtrlJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	if id == "" {
		writeCtrlJSON(w, http.StatusNotFound, map[string]string{"error": ct.targetService + " container not found"})
		return
	}

	info, err := ct.docker.inspectContainer(r.Context(), id)
	if err == nil && info != nil && info.State.Running {
		slog.Info("office-controller putting office container to sleep", "service", ct.targetService, "container_id", id[:minLen(len(id), 12)], "force", force)
		if err := ct.docker.stopContainer(r.Context(), id); err != nil {
			slog.Error("office-controller failed to stop office container", "service", ct.targetService, "err", err)
			writeCtrlJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			return
		}
	}

	writeCtrlJSON(w, http.StatusOK, ct.getStatus(r.Context()))
}

func (ct *controller) runBackgroundLoops(ctx context.Context) {
	if ct.sleepOnBoot {
		go func() {
			timer := time.NewTimer(5 * time.Second)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
			_, touched := ct.activityInfo()
			if touched || ct.hasActiveEditors(ctx) {
				return
			}
			ct.opMu.Lock()
			defer ct.opMu.Unlock()
			id, name, err := ct.resolveTarget(ctx)
			if err != nil || id == "" {
				return
			}
			info, err := ct.docker.inspectContainer(ctx, id)
			if err != nil || info == nil || !info.State.Running {
				return
			}
			slog.Info("office-controller sleep-on-boot stopping idle office container", "service", ct.targetService, "container", name)
			if err := ct.docker.stopContainer(ctx, id); err != nil {
				slog.Warn("office-controller sleep-on-boot stop failed", "err", err)
			}
		}()
	}

	tickInterval := 30 * time.Second
	if ct.idleTimeout <= 2*time.Minute {
		tickInterval = 15 * time.Second
	} else if ct.idleTimeout >= 10*time.Minute {
		tickInterval = 60 * time.Second
	}
	go func() {
		ticker := time.NewTicker(tickInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				ct.checkIdleShutdown(ctx)
			}
		}
	}()
}

func (ct *controller) checkIdleShutdown(ctx context.Context) {
	lastAct, _ := ct.activityInfo()
	if time.Since(lastAct) < ct.idleTimeout {
		return
	}
	if !ct.opMu.TryLock() {
		return
	}
	defer ct.opMu.Unlock()

	id, name, err := ct.resolveTarget(ctx)
	if err != nil || id == "" {
		return
	}
	info, err := ct.docker.inspectContainer(ctx, id)
	if err != nil || info == nil || !info.State.Running {
		return
	}
	if ct.hasActiveEditors(ctx) {
		ct.touch()
		return
	}
	// Re-check after lock & Redis check to avoid racing with a concurrent /wake or /touch
	lastAct, _ = ct.activityInfo()
	if time.Since(lastAct) < ct.idleTimeout {
		return
	}
	slog.Info("office-controller idle timeout reached; sleeping office container", "service", ct.targetService, "container", name, "idle_minutes", int(ct.idleTimeout/time.Minute))
	if err := ct.docker.stopContainer(ctx, id); err != nil {
		slog.Warn("office-controller idle stop failed", "err", err)
	}
}

func (ct *controller) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("/status", ct.handleStatus)
	mux.HandleFunc("/wake", ct.handleWake)
	mux.HandleFunc("/touch", ct.handleTouch)
	mux.HandleFunc("/sleep", ct.handleSleep)
	return mux
}

// RunController starts the minimal Zero-Trust ONLYOFFICE Auto-Sleep HTTP controller.
func RunController(ctx context.Context) error {
	envMode := strings.ToLower(strings.TrimSpace(os.Getenv("NEXDRIVE_ENV")))
	if envMode == "" {
		envMode = strings.ToLower(strings.TrimSpace(os.Getenv("APP_ENV")))
	}
	isProd := envMode == "production" || envMode == "prod"

	secret := strings.TrimSpace(os.Getenv("OFFICE_JWT_SECRET"))
	if secret == "" {
		if isProd {
			return fmt.Errorf("OFFICE_JWT_SECRET is required in production for office-controller")
		}
		slog.Warn("office-controller: OFFICE_JWT_SECRET not set; using development fallback")
		secret = devFallbackControllerSecret
	}

	port := strings.TrimSpace(os.Getenv("OFFICE_CONTROLLER_PORT"))
	if port == "" {
		port = defaultControllerPort
	}

	idleMins := defaultIdleShutdownMinutes
	if raw := strings.TrimSpace(os.Getenv("OFFICE_IDLE_SHUTDOWN_MINUTES")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 1440 {
			return fmt.Errorf("OFFICE_IDLE_SHUTDOWN_MINUTES must be between 1 and 1440, got %q", raw)
		}
		idleMins = v
	}

	sleepOnBoot := true
	if raw := strings.TrimSpace(os.Getenv("OFFICE_SLEEP_ON_BOOT")); raw != "" {
		b, err := strconv.ParseBool(raw)
		if err != nil {
			return fmt.Errorf("invalid OFFICE_SLEEP_ON_BOOT value %q: %w", raw, err)
		}
		sleepOnBoot = b
	}

	sockPath := strings.TrimSpace(os.Getenv("DOCKER_SOCKET_PATH"))
	if sockPath == "" {
		sockPath = defaultDockerSocketPath
	}
	explicitName := strings.TrimSpace(os.Getenv("OFFICE_CONTAINER_NAME"))
	if explicitName == "" {
		explicitName = strings.TrimSpace(os.Getenv("COLLABORA_CONTAINER_NAME"))
	}
	if explicitName == "" {
		explicitName = strings.TrimSpace(os.Getenv("ONLYOFFICE_CONTAINER_NAME"))
	}
	targetService := strings.TrimSpace(os.Getenv("OFFICE_TARGET_SERVICE"))
	if targetService == "" {
		targetService = defaultTargetService
	}

	var rdb *redis.Client
	if rh := strings.TrimSpace(os.Getenv("REDIS_HOST")); rh != "" {
		rp := strings.TrimSpace(os.Getenv("REDIS_PORT"))
		if rp == "" {
			rp = "6379"
		}
		dbIdx := 0
		if rawDB := strings.TrimSpace(os.Getenv("REDIS_DB")); rawDB != "" {
			if v, err := strconv.Atoi(rawDB); err == nil && v >= 0 && v <= 15 {
				dbIdx = v
			}
		}
		rdb = redis.NewClient(&redis.Options{
			Addr:     net.JoinHostPort(rh, rp),
			Password: os.Getenv("REDIS_PASSWORD"),
			DB:       dbIdx,
		})
		defer rdb.Close()
	}

	ct := newControllerWithTarget(
		secret,
		time.Duration(idleMins)*time.Minute,
		sleepOnBoot,
		explicitName,
		targetService,
		newDockerSockClient(sockPath),
		rdb,
	)
	ct.runBackgroundLoops(ctx)

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           ct.handler(),
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      45 * time.Second,
		IdleTimeout:       30 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		slog.Info("office-controller listening",
			"addr", srv.Addr,
			"target_service", targetService,
			"idle_shutdown_minutes", idleMins,
			"sleep_on_boot", sleepOnBoot,
			"docker_socket", sockPath,
		)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		shCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shCtx)
	}
}

func writeCtrlJSON(w http.ResponseWriter, status int, payload any) {
	var buf bytes.Buffer
	_ = json.NewEncoder(&buf).Encode(payload)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}

func minLen(a, b int) int {
	if a < b {
		return a
	}
	return b
}
