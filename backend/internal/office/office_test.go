package office

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/nexdrive/backend/assets"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/storage"
)

func TestEmbeddedOOXMLTemplatesValidZIP(t *testing.T) {
	templates := BuiltinTemplates()
	if len(templates) != 9 {
		t.Fatalf("expected 9 builtin templates (3 blank + 6 Spanish), got %d", len(templates))
	}

	requiredMainPart := map[string]string{
		"docx": "word/document.xml",
		"xlsx": "xl/workbook.xml",
		"pptx": "ppt/presentation.xml",
	}

	for _, meta := range templates {
		data, err := assets.TemplatesFS.ReadFile(meta.Filename)
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", meta.Filename, err)
		}
		if len(data) == 0 {
			t.Fatalf("template %s is 0 bytes", meta.Filename)
		}
		zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		if err != nil {
			t.Fatalf("template %s is not a valid ZIP: %v", meta.Filename, err)
		}
		parts := make(map[string]*zip.File, len(zr.File))
		for _, f := range zr.File {
			parts[f.Name] = f
		}
		for _, req := range []string{"[Content_Types].xml", "_rels/.rels", requiredMainPart[meta.Extension]} {
			if _, ok := parts[req]; !ok {
				t.Fatalf("template %s missing required OOXML part %s", meta.Filename, req)
			}
		}

		// Verify Excel formulas in Spanish finance templates
		if meta.ID == "factura-presupuesto" || meta.ID == "gastos-mensuales" {
			sf, ok := parts["xl/worksheets/sheet1.xml"]
			if !ok {
				t.Fatalf("template %s missing xl/worksheets/sheet1.xml", meta.Filename)
			}
			rc, err := sf.Open()
			if err != nil {
				t.Fatalf("open sheet1.xml: %v", err)
			}
			sheetBytes, err := io.ReadAll(rc)
			_ = rc.Close()
			if err != nil {
				t.Fatalf("read sheet1.xml: %v", err)
			}
			sheetXML := string(sheetBytes)
			if !strings.Contains(sheetXML, "<f>SUM(") {
				t.Fatalf("template %s missing SUM formula", meta.Filename)
			}
			if meta.ID == "factura-presupuesto" && !strings.Contains(sheetXML, "*0.21") {
				t.Fatalf("template %s missing 21%% IVA formula", meta.Filename)
			}
		}
	}

	// Verify aliases resolve cleanly
	if m, ok := LookupBuiltinTemplate("curriculum-vitae"); !ok || m.ID != "cv-moderno" {
		t.Fatalf("expected alias curriculum-vitae -> cv-moderno, got ok=%v id=%s", ok, m.ID)
	}
	if m, ok := LookupBuiltinTemplate("presupuesto-mensual"); !ok || m.ID != "gastos-mensuales" {
		t.Fatalf("expected alias presupuesto-mensual -> gastos-mensuales, got ok=%v id=%s", ok, m.ID)
	}
}

func TestDocumentKeyDeterminismAndRotation(t *testing.T) {
	nodeID := uuid.MustParse("11111111-2222-3333-4444-555555555555")
	ver1 := uuid.MustParse("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
	ver2 := uuid.MustParse("ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee")
	t1 := time.Date(2026, 12, 19, 10, 0, 0, 123456789, time.UTC)
	t2 := t1.Add(time.Nanosecond)

	k1a := DocumentKey(nodeID, ver1, t1)
	k1b := DocumentKey(nodeID, ver1, t1)
	if k1a != k1b {
		t.Fatalf("DocumentKey not deterministic: %s != %s", k1a, k1b)
	}
	if !regexp.MustCompile(`^[0-9a-f]{40}$`).MatchString(k1a) {
		t.Fatalf("DocumentKey format invalid: %q", k1a)
	}
	if k2 := DocumentKey(nodeID, ver2, t1); k2 == k1a {
		t.Fatalf("DocumentKey did not rotate on version change")
	}
	if k3 := DocumentKey(nodeID, ver1, t2); k3 == k1a {
		t.Fatalf("DocumentKey did not rotate on updated_at change")
	}
}

func TestScopedJWTAndAlgorithmEnforcement(t *testing.T) {
	secret := "super-secret-office-jwt-key-at-least-32-bytes-long!"
	wrongSecret := "another-wrong-office-jwt-key-at-least-32-bytes-long!"
	nid := uuid.New().String()
	uid := uuid.New().String()

	tok, err := SignScopedToken(secret, ScopedClaims{
		NodeID:  nid,
		UserID:  uid,
		Action:  "callback",
		CanEdit: true,
	}, 5*time.Minute)
	if err != nil {
		t.Fatalf("SignScopedToken: %v", err)
	}

	claims, err := VerifyScopedToken(secret, tok)
	if err != nil {
		t.Fatalf("VerifyScopedToken: %v", err)
	}
	if claims.NodeID != nid || claims.UserID != uid || claims.Action != "callback" || !claims.CanEdit {
		t.Fatalf("unexpected claims: %+v", claims)
	}
	if _, err := VerifyScopedToken(wrongSecret, tok); err == nil {
		t.Fatal("expected error with wrong secret")
	}

	// Expired token must fail
	expClaims := ScopedClaims{
		NodeID: nid,
		Action: "content",
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    ScopedTokenIssuer,
			IssuedAt:  jwt.NewNumericDate(time.Now().UTC().Add(-2 * time.Minute)),
			ExpiresAt: jwt.NewNumericDate(time.Now().UTC().Add(-1 * time.Minute)),
		},
	}
	expTok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, expClaims).SignedString([]byte(secret))
	if err != nil {
		t.Fatalf("sign expired token: %v", err)
	}
	if _, err := VerifyScopedToken(secret, expTok); err == nil {
		t.Fatal("expected error for expired token")
	}

	// alg: none must be rejected
	noneTok := jwt.NewWithClaims(jwt.SigningMethodNone, ScopedClaims{
		NodeID: nid,
		Action: "callback",
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    ScopedTokenIssuer,
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute)),
		},
	})
	signedNone, err := noneTok.SignedString(jwt.UnsafeAllowNoneSignatureType)
	if err != nil {
		t.Fatalf("sign none token: %v", err)
	}
	if _, err := VerifyScopedToken(secret, signedNone); err == nil {
		t.Fatal("expected alg:none token to be rejected")
	}

	// Config payload signing & map verification
	cfgTok, err := SignConfigPayload(secret, map[string]any{
		"c":   "forcesave",
		"key": "abc123",
	})
	if err != nil {
		t.Fatalf("SignConfigPayload: %v", err)
	}
	mc, err := VerifyMapToken(secret, cfgTok)
	if err != nil || mc["c"] != "forcesave" {
		t.Fatalf("VerifyMapToken failed: mc=%v err=%v", mc, err)
	}
}

func TestAntiSSRFValidationAndRedirectBlocking(t *testing.T) {
	allowed := ParseAllowedHosts("onlyoffice")

	for _, okURL := range []string{
		"http://onlyoffice/cache/files/doc.docx",
		"http://onlyoffice:80/coauthoring/CommandService.ashx",
		"https://ONLYOFFICE/cache/files/doc.xlsx",
	} {
		if _, err := ValidateAllowedURL(okURL, allowed); err != nil {
			t.Fatalf("expected %q to be allowed, got error: %v", okURL, err)
		}
	}

	for _, badURL := range []string{
		"",
		"file:///etc/passwd",
		"gopher://onlyoffice/1",
		"http://localhost/secret",
		"http://127.0.0.1:8080/api/v1/health",
		"http://169.254.169.254/latest/meta-data/",
		"http://evil.example.com/payload.docx",
		"http://onlyoffice.evil.com/payload.docx",
		"http://user:pass@onlyoffice/cache/doc.docx",
	} {
		if _, err := ValidateAllowedURL(badURL, allowed); err == nil {
			t.Fatalf("expected SSRF block for %q", badURL)
		}
	}

	// Verify CheckRedirect blocks redirect to non-allowed host
	evilTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("secret"))
	}))
	defer evilTarget.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilTarget.URL, http.StatusFound)
	}))
	defer redirector.Close()

	safeClient := NewSafeHTTPClient([]string{"onlyoffice"}, 5*time.Second)
	_, err := safeClient.Get(redirector.URL)
	if err == nil || !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked on disallowed redirect, got %v", err)
	}
}

func TestModeOFFNeverRequiresSecretOrPings(t *testing.T) {
	// Zero network calls when disabled
	hc := NewHealthCache(false, "http://127.0.0.1:1", []string{"127.0.0.1"})
	st := hc.Status(context.Background())
	if st.Enabled || st.Ready || st.Starting || st.Status != "disabled" || len(st.SupportedExtensions) != 0 {
		t.Fatalf("unexpected disabled status: %+v", st)
	}

	// Config in production with ENABLE_OFFICE_SUITE=false must succeed without OFFICE_JWT_SECRET
	t.Setenv("APP_ENV", "production")
	t.Setenv("NEXDRIVE_ENV", "")
	t.Setenv("JWT_SECRET", "prod-jwt-secret-value-at-least-32-chars-long-12345")
	t.Setenv("APP_ENCRYPTION_KEY", "prod-enc-key-value-at-least-32-chars-long-67890")
	t.Setenv("ENABLE_OFFICE_SUITE", "false")
	t.Setenv("OFFICE_JWT_SECRET", "")

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("expected config.Load() to succeed in prod with ENABLE_OFFICE_SUITE=false, got: %v", err)
	}
	if cfg.EnableOfficeSuite {
		t.Fatal("expected EnableOfficeSuite=false")
	}

	// Config in production with ENABLE_OFFICE_SUITE=true must reject missing/short/placeholder OFFICE_JWT_SECRET
	t.Setenv("ENABLE_OFFICE_SUITE", "true")
	t.Setenv("OFFICE_JWT_SECRET", "")
	if _, err := config.Load(); err == nil {
		t.Fatal("expected config.Load() to fail when ENABLE_OFFICE_SUITE=true and OFFICE_JWT_SECRET is empty in prod")
	}
	t.Setenv("OFFICE_JWT_SECRET", "short-secret")
	if _, err := config.Load(); err == nil {
		t.Fatal("expected config.Load() to fail when OFFICE_JWT_SECRET < 32 chars in prod")
	}
	t.Setenv("OFFICE_JWT_SECRET", "change_me_to_a_really_long_secret_value_in_production")
	if _, err := config.Load(); err == nil {
		t.Fatal("expected config.Load() to fail when OFFICE_JWT_SECRET contains placeholder in prod")
	}
	t.Setenv("OFFICE_JWT_SECRET", "prod-office-jwt-secret-distinct-at-least-32-bytes!!")
	cfgOn, err := config.Load()
	if err != nil {
		t.Fatalf("expected config.Load() to succeed with valid OFFICE_JWT_SECRET: %v", err)
	}
	if !cfgOn.EnableOfficeSuite {
		t.Fatal("expected EnableOfficeSuite=true")
	}
}

func TestTemplatesStorageNamespace(t *testing.T) {
	base := t.TempDir()
	st, err := storage.NewLocalStorage(
		filepath.Join(base, "storage"),
		filepath.Join(base, "thumbnails"),
		filepath.Join(base, "uploads"),
	)
	if err != nil {
		t.Fatalf("NewLocalStorage: %v", err)
	}

	uid, tid := uuid.New(), uuid.New()
	key := storage.TemplateStorageKey(uid, tid, ".DOCX")
	wantPrefix := ".templates/" + uid.String() + "/" + tid.String() + ".docx"
	if key != wantPrefix {
		t.Fatalf("unexpected template key: %s (want %s)", key, wantPrefix)
	}
	if !storage.IsManagedInternalKey(key) {
		t.Fatalf("expected %s to be recognized as managed internal key", key)
	}
	resolved, err := st.ResolveStorageKey(key)
	if err != nil {
		t.Fatalf("ResolveStorageKey(%s): %v", key, err)
	}
	if err := os.MkdirAll(filepath.Dir(resolved), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(resolved, []byte("tpl"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := st.DeleteBlob(key); err != nil {
		t.Fatalf("DeleteBlob: %v", err)
	}
	if _, err := st.ResolveStorageKey(".templates/" + uid.String() + "/../../escape.docx"); err == nil {
		t.Fatal("expected traversal rejection in .templates/")
	}
}

func TestResolveOnlyOfficeDownloadURLAndHostHelpers(t *testing.T) {
	if got := HostnameFromURL("http://192.168.1.220:8090/drive"); got != "192.168.1.220" {
		t.Fatalf("HostnameFromURL IPv4 = %q", got)
	}
	if got := HostnameFromURL("https://Drive.Example.com:443"); got != "drive.example.com" {
		t.Fatalf("HostnameFromURL domain = %q", got)
	}
	if got := HostnameFromURL("://bad"); got != "" {
		t.Fatalf("HostnameFromURL invalid = %q", got)
	}
	if got := HostnameFromHostPort("192.168.1.220:8090"); got != "192.168.1.220" {
		t.Fatalf("HostnameFromHostPort IPv4:port = %q", got)
	}
	if got := HostnameFromHostPort("[::1]:8090"); got != "::1" {
		t.Fatalf("HostnameFromHostPort IPv6:port = %q", got)
	}
	if got := HostnameFromHostPort("Drive.Local"); got != "drive.local" {
		t.Fatalf("HostnameFromHostPort domain = %q", got)
	}

	internalAllowed := []string{"onlyoffice"}
	trustedPublic := []string{"192.168.1.220", "drive.example.com"}
	internalBase := "http://onlyoffice:80"

	// Direct internal host passthrough
	got, err := ResolveOnlyOfficeDownloadURL(
		"http://onlyoffice/cache/files/data/abc/output.xlsx?md5=xyz",
		internalBase, internalAllowed, trustedPublic,
	)
	if err != nil || got != "http://onlyoffice/cache/files/data/abc/output.xlsx?md5=xyz" {
		t.Fatalf("internal passthrough failed: got=%q err=%v", got, err)
	}

	// Trusted public host + /office/ prefix rewrite to internalBaseURL
	got, err = ResolveOnlyOfficeDownloadURL(
		"http://192.168.1.220:8090/office/cache/files/data/abc/output.xlsx?md5=xyz",
		internalBase, internalAllowed, trustedPublic,
	)
	want := "http://onlyoffice:80/cache/files/data/abc/output.xlsx?md5=xyz"
	if err != nil || got != want {
		t.Fatalf("trusted public rewrite failed: got=%q want=%q err=%v", got, want, err)
	}

	// Case-insensitive host match
	got, err = ResolveOnlyOfficeDownloadURL(
		"https://DRIVE.EXAMPLE.COM/office/cache/files/doc.docx",
		internalBase, internalAllowed, trustedPublic,
	)
	if err != nil || got != "http://onlyoffice:80/cache/files/doc.docx" {
		t.Fatalf("case-insensitive rewrite failed: got=%q err=%v", got, err)
	}

	// Blocked cases
	for _, bad := range []string{
		"http://169.254.169.254/office/latest/meta-data/",
		"http://evil.com/office/cache/files/doc.docx",
		"http://192.168.1.220:8090/api/v1/health",
		"http://192.168.1.220:8090/office/../api/v1/health",
		"http://192.168.1.220:8090/office/%2e%2e/api/v1/health",
		"file:///office/etc/passwd",
		"http://user:pass@192.168.1.220:8090/office/cache/files/doc.docx",
	} {
		if res, err := ResolveOnlyOfficeDownloadURL(bad, internalBase, internalAllowed, trustedPublic); err == nil {
			t.Fatalf("expected SSRF rejection for %q, got %q", bad, res)
		}
	}
}

func TestAutoSleepControllerAuthAndHealthCacheSleeping(t *testing.T) {
	secret := "test-controller-secret-at-least-32-chars-long"
	ct := newController(secret, 20*time.Minute, false, "", newDockerSockClient("/nonexistent.sock"), nil)
	h := ct.handler()

	// /healthz is unauthenticated
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /healthz, got %d", rec.Code)
	}

	// /status, /wake, /touch, /sleep require Bearer secret
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/status"},
		{http.MethodPost, "/wake"},
		{http.MethodPost, "/touch"},
		{http.MethodPost, "/sleep"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 without Bearer on %s %s, got %d", tc.method, tc.path, rec.Code)
		}
	}

	// /touch with valid secret succeeds
	touchReq := httptest.NewRequest(http.MethodPost, "/touch", nil)
	touchReq.Header.Set("Authorization", "Bearer "+secret)
	touchRec := httptest.NewRecorder()
	h.ServeHTTP(touchRec, touchReq)
	if touchRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on authorized /touch, got %d", touchRec.Code)
	}

	// Countdown calculation
	now := time.Now().UTC()
	if got := computeSecondsUntilSleep(now.Add(-5*time.Minute), 20*time.Minute, true, now); got == nil || *got < 899 || *got > 901 {
		t.Fatalf("unexpected countdown: %v", got)
	}
	if got := computeSecondsUntilSleep(now.Add(-25*time.Minute), 20*time.Minute, true, now); got == nil || *got != 0 {
		t.Fatalf("expected clamped 0 countdown, got %v", got)
	}
	if got := computeSecondsUntilSleep(now, 20*time.Minute, false, now); got != nil {
		t.Fatalf("expected nil countdown when stopped, got %v", *got)
	}

	// HealthCache MUST NOT dial ONLYOFFICE when AutoSleep controller reports sleeping
	ooCalled := false
	ooSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ooCalled = true
		_, _ = w.Write([]byte("true"))
	}))
	defer ooSrv.Close()

	ctrlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+secret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"found":true,"running":false,"sleeping":true,"idle_shutdown_minutes":20}`))
	}))
	defer ctrlSrv.Close()

	hc := NewHealthCache(true, ooSrv.URL, []string{"127.0.0.1"})
	hc.SetAutoSleep(NewAutoSleepClient(true, ctrlSrv.URL, secret))
	st := hc.Status(context.Background())
	if !st.Enabled || !st.Sleeping || st.Ready || st.Starting || st.Status != "sleeping" || !st.AutoSleepEnabled {
		t.Fatalf("unexpected sleeping status: %+v", st)
	}
	if ooCalled {
		t.Fatal("HealthCache dialed ONLYOFFICE while Auto-Sleep reported sleeping")
	}
}
