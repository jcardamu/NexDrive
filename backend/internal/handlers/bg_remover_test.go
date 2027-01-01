package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/bgremover"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

func makeTinyPNGBytes(t *testing.T, w, h int, alpha uint8) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 120, G: 180, B: 240, A: alpha})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestDetectSupportedImageMime(t *testing.T) {
	pngBytes := makeTinyPNGBytes(t, 4, 4, 255)
	if m, ok := detectSupportedImageMime(pngBytes); !ok || m != "image/png" {
		t.Fatalf("expected image/png, got %q (%v)", m, ok)
	}
	if m, ok := detectSupportedImageMime([]byte("RIFF\x10\x00\x00\x00WEBP")); !ok || m != "image/webp" {
		t.Fatalf("expected image/webp, got %q (%v)", m, ok)
	}
	if m, ok := detectSupportedImageMime([]byte{'I', 'I', 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00}); !ok || m != "image/tiff" {
		t.Fatalf("expected image/tiff, got %q (%v)", m, ok)
	}
	if _, ok := detectSupportedImageMime([]byte("hello plain text not an image")); ok {
		t.Fatal("expected plain text to be rejected as image")
	}
}

func TestNormalizeUploadedImageMime(t *testing.T) {
	tmp := t.TempDir()
	pngPath := filepath.Join(tmp, "fake.jpg")
	if err := os.WriteFile(pngPath, makeTinyPNGBytes(t, 2, 2, 128), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := normalizeUploadedImageMime(pngPath, "image/jpeg"); got != "image/png" {
		t.Fatalf("expected image/png sniffed from PNG bytes, got %q", got)
	}
	if got := normalizeUploadedImageMime(pngPath, "application/octet-stream"); got != "image/png" {
		t.Fatalf("expected image/png for octet-stream, got %q", got)
	}
	// Non-image declared MIME types must never be overwritten.
	if got := normalizeUploadedImageMime(pngPath, "text/markdown"); got != "text/markdown" {
		t.Fatalf("expected text/markdown preserved, got %q", got)
	}
}

func TestBgMaskCacheRoundTrip(t *testing.T) {
	cacheDir := filepath.Join(t.TempDir(), bgMaskCacheDirName)
	verID := uuid.New()
	key1 := computeBgMaskCacheKey(verID, "abc123", "balanced", false, 240, 10, 10)
	key2 := computeBgMaskCacheKey(verID, "abc123", "portrait", false, 240, 10, 10)
	if key1 == key2 {
		t.Fatal("expected different cache keys for different profiles")
	}
	if _, _, hit := readBgMaskCache(cacheDir, key1); hit {
		t.Fatal("expected cache miss before write")
	}

	raw := makeTinyPNGBytes(t, 3, 3, 255)
	wantMeta := bgMaskCacheMeta{Width: 3, Height: 3, ModelUsed: "u2netp", InferenceMs: 25}
	writeBgMaskCache(cacheDir, key1, raw, wantMeta)

	gotBytes, gotMeta, hit := readBgMaskCache(cacheDir, key1)
	if !hit {
		t.Fatal("expected cache hit after write")
	}
	if !bytes.Equal(gotBytes, raw) {
		t.Fatal("cached bytes mismatch")
	}
	if gotMeta != wantMeta {
		t.Fatalf("cached meta mismatch: got %+v want %+v", gotMeta, wantMeta)
	}
}

func TestSanitizeUserJobErrorAI(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{
			raw:  "Post \"http://bg-remover:8083/remove\": dial tcp 172.18.0.5:8083: connect: connection refused",
			want: "El motor de IA del servidor no está disponible en este momento.",
		},
		{
			raw:  "non-retryable job error: bg-remover service unavailable",
			want: "El motor de IA del servidor no está disponible en este momento.",
		},
		{
			raw:  "onnx runtime failed during alpha matting pass",
			want: "No se pudo procesar la imagen con el motor de IA.",
		},
	}
	for _, tc := range cases {
		in := tc.raw
		got := sanitizeUserJobError(&in)
		if got == nil || *got != tc.want {
			t.Fatalf("sanitizeUserJobError(%q) = %v, want %q", tc.raw, got, tc.want)
		}
		lower := strings.ToLower(*got)
		if strings.Contains(lower, "dial tcp") || strings.Contains(lower, "connection refused") {
			t.Fatalf("sanitized error leaked internal text: %q", *got)
		}
	}
}

func TestFormatBgRemoveAuditTarget(t *testing.T) {
	label := formatBgRemoveAuditTarget("bg_remove:copy", map[string]any{
		"save_mode":  "copy",
		"file_names": []any{"retrato_sin_fondo.png"},
	})
	if !strings.Contains(label, "retrato_sin_fondo.png") || !strings.Contains(label, "copia") {
		t.Fatalf("unexpected single audit label: %q", label)
	}
	multi := formatBgRemoveAuditTarget("bg_remove:new_version", map[string]any{
		"save_mode":  "new_version",
		"file_names": []any{"a.png", "b.png"},
	})
	if !strings.Contains(multi, "nueva versión") || !strings.Contains(multi, "2 imágenes") {
		t.Fatalf("unexpected multi audit label: %q", multi)
	}
}

func TestBGRemoverUnavailableResponseShape(t *testing.T) {
	rec := httptest.NewRecorder()
	writeBGRemoverUnavailable(rec, true)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", rec.Code)
	}
	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		BrowserFallback bool `json:"browser_fallback"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal 503 body: %v", err)
	}
	if body.Error.Code != "BG_REMOVER_UNAVAILABLE" || !body.BrowserFallback {
		t.Fatalf("unexpected 503 payload: %+v", body)
	}
	lower := strings.ToLower(rec.Body.String())
	if strings.Contains(lower, "dial tcp") || strings.Contains(lower, "connection refused") {
		t.Fatalf("503 response leaked internal error: %s", rec.Body.String())
	}
}

func TestBGRemoverRoutesRegistered(t *testing.T) {
	h := &Handler{
		Cfg:       &config.Config{PublicURL: "http://localhost:8080", EnableBgRemover: false, BgRemoverBrowserFallback: true},
		JWT:       auth.NewJWTManager("test-secret-key-at-least-32-characters-long"),
		BGRemover: bgremover.NewClientWithURL("http://bg-remover:8083", false),
	}
	router := h.Router()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/capabilities", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /capabilities returned %d: %s", rec.Code, rec.Body.String())
	}
	var caps CapabilitiesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &caps); err != nil {
		t.Fatalf("unmarshal capabilities: %v", err)
	}
	if !caps.BgRemoverEnabled || caps.BgRemoverServiceEnabled || caps.BgRemoverStatus != "disabled" || !caps.BgRemoverBrowserFallback {
		t.Fatalf("unexpected bg_remover capabilities: %+v", caps)
	}

	// Verify protected routes require auth (401) rather than returning 404.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/images/remove-bg/status"},
		{http.MethodPost, "/api/v1/images/" + uuid.NewString() + "/remove-bg/mask"},
		{http.MethodPost, "/api/v1/images/remove-bg/batch"},
		{http.MethodGet, "/api/v1/admin/modules/bg-remover"},
		{http.MethodPut, "/api/v1/admin/modules/bg-remover"},
		{http.MethodPost, "/api/v1/admin/modules/bg-remover/sleep"},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Header.Set("Authorization", "Bearer invalid-token")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code == http.StatusNotFound || w.Code == http.StatusMethodNotAllowed {
			t.Fatalf("%s %s not registered (HTTP %d)", tc.method, tc.path, w.Code)
		}
	}
}

func TestBGRemoverMaskIntegration(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("NEXDRIVE_TEST_DATABASE_URL"))
	if dsn == "" {
		t.Skip("NEXDRIVE_TEST_DATABASE_URL not set; skipping DB-backed bg-remover handler test")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect db: %v", err)
	}
	defer pool.Close()

	baseDir := t.TempDir()
	store, err := storage.NewLocalStorage(
		filepath.Join(baseDir, "storage"),
		filepath.Join(baseDir, "thumbs"),
		filepath.Join(baseDir, "uploads"),
	)
	if err != nil {
		t.Fatal(err)
	}

	// Create test user + personal space + image node (and a vault image node).
	userID := uuid.New()
	spaceID := uuid.New()
	imgNodeID := uuid.New()
	imgVerID := uuid.New()
	vaultNodeID := uuid.New()
	vaultVerID := uuid.New()

	email := "bgtest-" + userID.String() + "@example.test"
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name, password_hash, role, is_active) VALUES ($1, $2, 'BG Test', 'hash', 'user', TRUE)`, userID, email); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	defer pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID)

	if _, err := pool.Exec(ctx, `INSERT INTO spaces (id, name, slug, type, owner_id) VALUES ($1, 'Personal', $2, 'personal', $3)`, spaceID, "p-"+spaceID.String(), userID); err != nil {
		t.Fatalf("insert space: %v", err)
	}

	pngRaw := makeTinyPNGBytes(t, 8, 8, 255)
	key1, err := storage.ActiveNodeStorageKey("p-"+spaceID.String(), []string{"foto.png"})
	if err != nil {
		t.Fatal(err)
	}
	_, sha1, err := store.SaveStreamToKey(key1, bytes.NewReader(pngRaw))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO nodes (id, space_id, name, is_folder, mime_type, size_bytes, sha256, is_vault, created_by) VALUES ($1, $2, 'foto.png', FALSE, 'image/png', $3, $4, FALSE, $5)`, imgNodeID, spaceID, len(pngRaw), sha1, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by) VALUES ($1, $2, 1, $3, $4, $5, $6)`, imgVerID, imgNodeID, len(pngRaw), sha1, key1, userID); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, imgNodeID, imgVerID)

	key2, err := storage.ActiveNodeStorageKey("p-"+spaceID.String(), []string{"secreto.png"})
	if err != nil {
		t.Fatal(err)
	}
	_, sha2, err := store.SaveStreamToKey(key2, bytes.NewReader(pngRaw))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO nodes (id, space_id, name, is_folder, mime_type, size_bytes, sha256, is_vault, created_by) VALUES ($1, $2, 'secreto.png', FALSE, 'image/png', $3, $4, TRUE, $5)`, vaultNodeID, spaceID, len(pngRaw), sha2, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by) VALUES ($1, $2, 1, $3, $4, $5, $6)`, vaultVerID, vaultNodeID, len(pngRaw), sha2, key2, userID); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, vaultNodeID, vaultVerID)

	maskOut := makeTinyPNGBytes(t, 8, 8, 255)
	aiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("X-Mask-Width", "8")
		w.Header().Set("X-Mask-Height", "8")
		w.Header().Set("X-Model-Used", "u2netp")
		w.Header().Set("X-Inference-Ms", "19")
		_, _ = w.Write(maskOut)
	}))
	defer aiSrv.Close()

	h := &Handler{
		Cfg: &config.Config{
			JWTSecret:                "integration-secret-at-least-32-chars",
			TempJobsDir:              filepath.Join(baseDir, "tmp"),
			EnableBgRemover:          true,
			BgRemoverURL:             aiSrv.URL,
			BgRemoverDefaultProfile:  "balanced",
			BgRemoverIdleTimeoutMin:  5,
			BgRemoverBrowserFallback: true,
		},
		Pool:      pool,
		Storage:   store,
		Perm:      permissions.NewEvaluator(pool),
		Audit:     security.NewAuditLogger(pool, nil),
		BGRemover: bgremover.NewClientWithURL(aiSrv.URL, true),
	}

	callMask := func(nodeID uuid.UUID, vaultTok string, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/images/"+nodeID.String()+"/remove-bg/mask", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if vaultTok != "" {
			r.Header.Set(vaultHeaderName, vaultTok)
		}
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("id", nodeID.String())
		r = r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
		r = r.WithContext(auth.WithUser(r.Context(), auth.AuthUser{ID: userID, Role: "user"}))
		w := httptest.NewRecorder()
		h.PostImageRemoveBgMask(w, r)
		return w
	}

	// 1. Vault locked -> 403 VAULT_LOCKED.
	lockedRec := callMask(vaultNodeID, "", `{}`)
	if lockedRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for locked vault image, got %d: %s", lockedRec.Code, lockedRec.Body.String())
	}

	// 2. First call -> 200 image/png with X-Mask-Cached=false.
	rec1 := callMask(imgNodeID, "", `{"profile":"balanced"}`)
	if rec1.Code != http.StatusOK || rec1.Header().Get("X-Mask-Cached") != "false" {
		t.Fatalf("expected 200 miss, got %d cached=%q body=%s", rec1.Code, rec1.Header().Get("X-Mask-Cached"), rec1.Body.String())
	}

	// 3. Second call -> 200 image/png with X-Mask-Cached=true.
	rec2 := callMask(imgNodeID, "", `{"profile":"balanced"}`)
	if rec2.Code != http.StatusOK || rec2.Header().Get("X-Mask-Cached") != "true" {
		t.Fatalf("expected 200 hit, got %d cached=%q", rec2.Code, rec2.Header().Get("X-Mask-Cached"))
	}

	// 4. Server down + force_refresh -> 503 BG_REMOVER_UNAVAILABLE without dial tcp.
	aiSrv.Close()
	rec503 := callMask(imgNodeID, "", `{"profile":"balanced","force_refresh":true}`)
	if rec503.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when bg-remover down, got %d: %s", rec503.Code, rec503.Body.String())
	}
	if strings.Contains(strings.ToLower(rec503.Body.String()), "dial tcp") {
		t.Fatalf("503 leaked dial tcp: %s", rec503.Body.String())
	}
}
