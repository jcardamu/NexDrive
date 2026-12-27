package handlers

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

func TestMigration000007SQLSanity(t *testing.T) {
	upPath := filepath.Join("..", "database", "migrations", "000007_mfa_trust_biometric.up.sql")
	downPath := filepath.Join("..", "database", "migrations", "000007_mfa_trust_biometric.down.sql")

	upBytes, err := os.ReadFile(upPath)
	if err != nil {
		t.Fatalf("failed to read up migration: %v", err)
	}
	downBytes, err := os.ReadFile(downPath)
	if err != nil {
		t.Fatalf("failed to read down migration: %v", err)
	}

	upSQL := string(upBytes)
	for _, want := range []string{
		"CREATE TABLE IF NOT EXISTS trusted_mfa_devices",
		"CREATE TABLE IF NOT EXISTS biometric_login_credentials",
		"token_hash TEXT NOT NULL UNIQUE",
		"client_type IN ('web', 'mobile')",
		"platform IN ('android', 'ios')",
		"idx_trusted_mfa_devices_user_id",
		"idx_trusted_mfa_devices_token_hash_active",
		"idx_trusted_mfa_devices_user_active",
		"idx_biometric_login_credentials_user_id",
		"idx_biometric_login_credentials_token_hash_active",
	} {
		if !strings.Contains(upSQL, want) {
			t.Errorf("up migration missing expected fragment %q", want)
		}
	}

	downSQL := string(downBytes)
	for _, want := range []string{
		"DROP TABLE IF EXISTS biometric_login_credentials",
		"DROP TABLE IF EXISTS trusted_mfa_devices",
	} {
		if !strings.Contains(downSQL, want) {
			t.Errorf("down migration missing expected fragment %q", want)
		}
	}
}

func TestConfigMFATrustDays(t *testing.T) {
	t.Setenv("MFA_TRUST_DAYS", "")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("default config.Load failed: %v", err)
	}
	if cfg.MFATrustDays != 7 {
		t.Fatalf("expected default MFA_TRUST_DAYS=7, got %d", cfg.MFATrustDays)
	}

	t.Setenv("MFA_TRUST_DAYS", "0")
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("MFA_TRUST_DAYS=0 failed: %v", err)
	}
	if cfg.MFATrustDays != 0 {
		t.Fatalf("expected MFA_TRUST_DAYS=0, got %d", cfg.MFATrustDays)
	}

	t.Setenv("MFA_TRUST_DAYS", "30")
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("MFA_TRUST_DAYS=30 failed: %v", err)
	}
	if cfg.MFATrustDays != 30 {
		t.Fatalf("expected MFA_TRUST_DAYS=30, got %d", cfg.MFATrustDays)
	}

	for _, bad := range []string{"-1", "31", "abc"} {
		t.Setenv("MFA_TRUST_DAYS", bad)
		if _, err := config.Load(); err == nil {
			t.Fatalf("expected error for invalid MFA_TRUST_DAYS=%q", bad)
		}
	}
}

func TestMFATrustCookieAndClearAuthCookiesPreservesIt(t *testing.T) {
	// HTTP cookie properties
	recHTTP := httptest.NewRecorder()
	auth.SetMFATrustCookie(recHTTP, "trust-http-tok", false, 7*86400)
	cookies := recHTTP.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("expected 1 trust cookie, got %d", len(cookies))
	}
	c := cookies[0]
	if c.Name != auth.MFATrustCookieName || c.Value != "trust-http-tok" || !c.HttpOnly || c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/api/v1/auth" || c.MaxAge != 7*86400 {
		t.Fatalf("unexpected HTTP trust cookie: %+v", c)
	}

	// HTTPS __Host- cookie properties
	recHTTPS := httptest.NewRecorder()
	auth.SetMFATrustCookie(recHTTPS, "trust-host-tok", true, 7*86400)
	hc := recHTTPS.Result().Cookies()[0]
	if hc.Name != auth.HostMFATrustCookieName || hc.Value != "trust-host-tok" || !hc.HttpOnly || !hc.Secure || hc.SameSite != http.SameSiteLaxMode || hc.Path != "/" || hc.Domain != "" || hc.MaxAge != 7*86400 {
		t.Fatalf("unexpected HTTPS __Host- trust cookie: %+v", hc)
	}

	// ClearAuthCookies MUST NOT clear nexdrive_mfa_trust or __Host-nexdrive_mfa_trust
	for _, secure := range []bool{false, true} {
		recClear := httptest.NewRecorder()
		auth.ClearAuthCookies(recClear, secure)
		for _, cc := range recClear.Result().Cookies() {
			if cc.Name == auth.MFATrustCookieName || cc.Name == auth.HostMFATrustCookieName {
				t.Fatalf("ClearAuthCookies(secure=%v) MUST NOT clear %s", secure, cc.Name)
			}
		}
	}

	// ClearMFATrustCookie MUST clear trust cookies
	recClearTrust := httptest.NewRecorder()
	auth.ClearMFATrustCookie(recClearTrust, true)
	seen := map[string]bool{}
	for _, cc := range recClearTrust.Result().Cookies() {
		if cc.MaxAge >= 0 {
			t.Fatalf("expected negative MaxAge for cleared cookie %s, got %d", cc.Name, cc.MaxAge)
		}
		seen[cc.Name] = true
	}
	if !seen[auth.MFATrustCookieName] || !seen[auth.HostMFATrustCookieName] {
		t.Fatalf("expected both standard and __Host- trust cookies cleared, got %v", seen)
	}
}

func TestExtractMFATrustTokenPriorityAndSources(t *testing.T) {
	// Cookie (standard)
	r1 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	r1.AddCookie(&http.Cookie{Name: auth.MFATrustCookieName, Value: "cookie-tok"})
	if got := auth.ExtractMFATrustToken(r1); got != "cookie-tok" {
		t.Fatalf("expected cookie-tok, got %q", got)
	}

	// Cookie (__Host- preferred over standard)
	r2 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	r2.AddCookie(&http.Cookie{Name: auth.MFATrustCookieName, Value: "cookie-tok"})
	r2.AddCookie(&http.Cookie{Name: auth.HostMFATrustCookieName, Value: "host-tok"})
	if got := auth.ExtractMFATrustToken(r2); got != "host-tok" {
		t.Fatalf("expected host-tok, got %q", got)
	}

	// Body JSON field
	r3 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	if got := auth.ExtractMFATrustToken(r3, "body-tok"); got != "body-tok" {
		t.Fatalf("expected body-tok, got %q", got)
	}

	// X-MFA-Trust-Token header overrides body and cookie
	r4 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	r4.AddCookie(&http.Cookie{Name: auth.HostMFATrustCookieName, Value: "host-tok"})
	r4.Header.Set("X-MFA-Trust-Token", "hdr-tok")
	if got := auth.ExtractMFATrustToken(r4, "body-tok"); got != "hdr-tok" {
		t.Fatalf("expected hdr-tok, got %q", got)
	}
}

func TestShouldTrustDeviceDefaults(t *testing.T) {
	tru := true
	fals := false

	if !shouldTrustDevice(nil, 7) {
		t.Fatal("expected omitted trust_device to default true when MFA_TRUST_DAYS > 0")
	}
	if !shouldTrustDevice(&tru, 7) {
		t.Fatal("expected explicit true to trust device")
	}
	if shouldTrustDevice(&fals, 7) {
		t.Fatal("expected explicit false to skip device trust")
	}
	if shouldTrustDevice(nil, 0) || shouldTrustDevice(&tru, 0) {
		t.Fatal("expected MFA_TRUST_DAYS=0 to disable trusting devices")
	}
}

func TestOpaqueTokenHashingAndEntropy(t *testing.T) {
	raw1, hash1, err := generateOpaqueSecurityToken()
	if err != nil {
		t.Fatalf("generateOpaqueSecurityToken failed: %v", err)
	}
	raw2, hash2, err := generateOpaqueSecurityToken()
	if err != nil {
		t.Fatalf("second generateOpaqueSecurityToken failed: %v", err)
	}
	if raw1 == raw2 || hash1 == hash2 {
		t.Fatal("expected unique opaque tokens and hashes")
	}
	decoded, err := base64.RawURLEncoding.DecodeString(raw1)
	if err != nil || len(decoded) != 32 {
		t.Fatalf("expected 32-byte raw base64url token, got len=%d err=%v", len(decoded), err)
	}
	if len(hash1) != 64 || auth.HashToken(raw1) != hash1 {
		t.Fatalf("expected SHA-256 hex digest matching auth.HashToken, got %q", hash1)
	}
}

func TestAuthResponseMFATrustTokenOnlyForMobile(t *testing.T) {
	exp := time.Now().UTC().Add(7 * 24 * time.Hour).Truncate(time.Second)

	// Web: MFATrustToken is omitted when empty (cookie issued instead), expiry still present.
	webResp := models.AuthResponse{
		AccessToken:       "acc",
		TokenType:         "Bearer",
		ExpiresIn:         900,
		ClientType:        "web",
		MFATrustToken:     "",
		MFATrustExpiresAt: &exp,
	}
	webJSON, err := json.Marshal(webResp)
	if err != nil {
		t.Fatalf("marshal webResp: %v", err)
	}
	if strings.Contains(string(webJSON), `"mfa_trust_token"`) {
		t.Fatalf("expected mfa_trust_token omitted for web response, got %s", webJSON)
	}
	if !strings.Contains(string(webJSON), `"mfa_trust_expires_at"`) {
		t.Fatalf("expected mfa_trust_expires_at present for web response, got %s", webJSON)
	}

	// Mobile: MFATrustToken is emitted when populated.
	mobResp := models.AuthResponse{
		AccessToken:       "acc",
		TokenType:         "Bearer",
		ExpiresIn:         900,
		ClientType:        "mobile",
		MFATrustToken:     "mob-trust-token",
		MFATrustExpiresAt: &exp,
	}
	mobJSON, err := json.Marshal(mobResp)
	if err != nil {
		t.Fatalf("marshal mobResp: %v", err)
	}
	if !strings.Contains(string(mobJSON), `"mfa_trust_token":"mob-trust-token"`) {
		t.Fatalf("expected mfa_trust_token present for mobile response, got %s", mobJSON)
	}
}

func TestCORSAllowsMFATrustHeaderAndCSRFExemptsBiometricLogin(t *testing.T) {
	okNext := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	chain := security.CORSMiddleware(security.CORSConfig{
		PublicURL:            "https://drive.example.com",
		EnableMobileAPI:      true,
		MobileAllowedOrigins: []string{"capacitor://localhost"},
	})(security.CSRFMiddleware(security.CSRFConfig{
		PublicURL:            "https://drive.example.com",
		CookieSecure:         true,
		EnableMobileAPI:      true,
		MobileAllowedOrigins: []string{"capacitor://localhost"},
	})(okNext))

	// CORS preflight advertises X-MFA-Trust-Token
	pre := httptest.NewRequest(http.MethodOptions, "/api/v1/auth/biometric/login", nil)
	pre.Header.Set("Origin", "capacitor://localhost")
	preRec := httptest.NewRecorder()
	chain.ServeHTTP(preRec, pre)
	if preRec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 preflight, got %d", preRec.Code)
	}
	if !strings.Contains(preRec.Header().Get("Access-Control-Allow-Headers"), "X-MFA-Trust-Token") {
		t.Fatalf("expected Access-Control-Allow-Headers to include X-MFA-Trust-Token, got %q", preRec.Header().Get("Access-Control-Allow-Headers"))
	}

	// CSRF bootstrap exemption for /api/v1/auth/biometric/login with allowed mobile origin
	bioReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/biometric/login", strings.NewReader(`{"biometric_token":"tok"}`))
	bioReq.Header.Set("Content-Type", "application/json")
	bioReq.Header.Set("Origin", "capacitor://localhost")
	bioRec := httptest.NewRecorder()
	chain.ServeHTTP(bioRec, bioReq)
	if bioRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for biometric login bootstrap route, got %d: %s", bioRec.Code, bioRec.Body.String())
	}

	// CSRF still rejects evil Origin on biometric login
	evilReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/biometric/login", strings.NewReader(`{"biometric_token":"tok"}`))
	evilReq.Header.Set("Content-Type", "application/json")
	evilReq.Header.Set("Origin", "https://evil.example")
	evilRec := httptest.NewRecorder()
	chain.ServeHTTP(evilRec, evilReq)
	if evilRec.Code != http.StatusForbidden || !strings.Contains(evilRec.Body.String(), "CSRF_ORIGIN_MISMATCH") {
		t.Fatalf("expected 403 CSRF_ORIGIN_MISMATCH for evil origin biometric login, got %d: %s", evilRec.Code, evilRec.Body.String())
	}
}

func TestCapabilitiesExposesMFATrustDays(t *testing.T) {
	h := &Handler{
		Cfg: &config.Config{
			MFATrustDays:    14,
			EnableMobileAPI: true,
			QRLoginEnabled:  true,
		},
	}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/capabilities", nil)
	rec := httptest.NewRecorder()
	h.GetCapabilities(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var resp CapabilitiesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal capabilities: %v", err)
	}
	if resp.MFATrustDays != 14 {
		t.Fatalf("expected mfa_trust_days=14, got %d", resp.MFATrustDays)
	}
}

func TestBiometricLoginDisabledWhenMobileAPIDisabled(t *testing.T) {
	h := &Handler{
		Cfg: &config.Config{EnableMobileAPI: false},
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/biometric/login", strings.NewReader(`{"biometric_token":"some-token-1234567890"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.PostBiometricLogin(rec, req)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "MOBILE_API_DISABLED") {
		t.Fatalf("expected 503 MOBILE_API_DISABLED, got %d: %s", rec.Code, rec.Body.String())
	}
}
