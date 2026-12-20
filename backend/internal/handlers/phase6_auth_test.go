package handlers

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/mailer"
	"github.com/nexdrive/backend/internal/security"
)

func TestRequireMFAVerifiedMiddleware(t *testing.T) {
	okNext := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mw := auth.RequireMFAVerified(func(ctx context.Context, u auth.AuthUser) bool {
		return true
	})(okNext)

	// 1. Setup-only token must be blocked with 403 MFA_REQUIRED.
	reqSetup := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	reqSetup = reqSetup.WithContext(auth.WithUser(reqSetup.Context(), auth.AuthUser{
		ID:          uuid.New(),
		Scope:       auth.TokenTypSetupOnly,
		MFAVerified: false,
	}))
	recSetup := httptest.NewRecorder()
	mw.ServeHTTP(recSetup, reqSetup)
	if recSetup.Code != http.StatusForbidden || !strings.Contains(recSetup.Body.String(), "MFA_REQUIRED") {
		t.Fatalf("expected 403 MFA_REQUIRED for setup-only scope, got %d: %s", recSetup.Code, recSetup.Body.String())
	}

	// 2. Unverified full session must be blocked with 403 MFA_REQUIRED when mandatory.
	reqUnverified := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	reqUnverified = reqUnverified.WithContext(auth.WithUser(reqUnverified.Context(), auth.AuthUser{
		ID:          uuid.New(),
		SessionID:   uuid.New(),
		MFAVerified: false,
	}))
	recUnverified := httptest.NewRecorder()
	mw.ServeHTTP(recUnverified, reqUnverified)
	if recUnverified.Code != http.StatusForbidden || !strings.Contains(recUnverified.Body.String(), "MFA_REQUIRED") {
		t.Fatalf("expected 403 MFA_REQUIRED for unverified session, got %d: %s", recUnverified.Code, recUnverified.Body.String())
	}

	// 3. MFA-verified session must pass.
	reqOK := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	reqOK = reqOK.WithContext(auth.WithUser(reqOK.Context(), auth.AuthUser{
		ID:          uuid.New(),
		SessionID:   uuid.New(),
		MFAVerified: true,
	}))
	recOK := httptest.NewRecorder()
	mw.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200 for MFA-verified session, got %d", recOK.Code)
	}
}

func TestPKCEChallengeRFC7636Vector(t *testing.T) {
	// RFC 7636 Appendix B test vector.
	verifier := "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
	want := "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	if got := computePKCEChallengeS256(verifier); got != want {
		t.Fatalf("PKCE S256 mismatch: got %q want %q", got, want)
	}
}

func TestOAuthAllowlistAdmissionRules(t *testing.T) {
	cfgDefault := &config.Config{OAuthAutoRegister: false}
	if isOAuthEmailPermittedForAutoRegister(cfgDefault, "stranger@example.com") {
		t.Fatal("expected stranger denied when OAUTH_AUTO_REGISTER=false and no allowlist")
	}

	cfgOpen := &config.Config{OAuthAutoRegister: true}
	if !isOAuthEmailPermittedForAutoRegister(cfgOpen, "anyone@example.com") {
		t.Fatal("expected auto-register allowed when OAUTH_AUTO_REGISTER=true and no allowlist")
	}

	cfgAllow := &config.Config{
		OAuthAutoRegister:   true,
		OAuthAllowedEmails:  []string{"vip@other.org"},
		OAuthAllowedDomains: []string{"corp.example"},
	}
	if !isOAuthEmailPermittedForAutoRegister(cfgAllow, "VIP@OTHER.ORG") {
		t.Fatal("expected allowlisted email permitted")
	}
	if !isOAuthEmailPermittedForAutoRegister(cfgAllow, "alice@corp.example") {
		t.Fatal("expected allowlisted domain permitted")
	}
	if isOAuthEmailPermittedForAutoRegister(cfgAllow, "evil@notcorp.example") {
		t.Fatal("expected non-allowlisted domain denied even when OAUTH_AUTO_REGISTER=true")
	}
}

func makeMockIDToken(claims map[string]any) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	b, _ := json.Marshal(claims)
	pl := base64.RawURLEncoding.EncodeToString(b)
	return hdr + "." + pl + ".sig"
}

func TestOAuthProviderExchangeGoogleAndGitHub(t *testing.T) {
	var gotVerifier string
	var gotNonce string
	var emailVerified = true
	var ghVerified = true

	mockSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/google/token":
			_ = r.ParseForm()
			gotVerifier = r.Form.Get("code_verifier")
			idTok := makeMockIDToken(map[string]any{
				"iss":            "https://accounts.google.com",
				"aud":            "google-cid",
				"sub":            "goog-123",
				"email":          "alice@example.com",
				"email_verified": emailVerified,
				"name":           "Alice",
				"nonce":          gotNonce,
				"exp":            float64(time.Now().Add(5 * time.Minute).Unix()),
			})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "ga", "id_token": idTok})
		case "/github/token":
			_ = r.ParseForm()
			gotVerifier = r.Form.Get("code_verifier")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "gha"})
		case "/github/user":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"id": 42, "login": "alice", "name": "Alice GH"})
		case "/github/emails":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"email": "alice@example.com", "primary": true, "verified": ghVerified},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockSrv.Close()

	h := &Handler{
		Cfg: &config.Config{
			PublicURL:               "http://localhost:8090",
			OAuthGoogleClientID:     "google-cid",
			OAuthGoogleClientSecret: "google-sec",
			OAuthGitHubClientID:     "gh-cid",
			OAuthGitHubClientSecret: "gh-sec",
		},
		OAuth: &OAuthService{
			HTTPClient: mockSrv.Client(),
			Endpoints: map[string]OAuthProviderEndpoints{
				"google": {
					AuthURL:  mockSrv.URL + "/google/auth",
					TokenURL: mockSrv.URL + "/google/token",
				},
				"github": {
					AuthURL:       mockSrv.URL + "/github/auth",
					TokenURL:      mockSrv.URL + "/github/token",
					UserInfoURL:   mockSrv.URL + "/github/user",
					UserEmailsURL: mockSrv.URL + "/github/emails",
				},
			},
		},
	}

	// Google success with matching nonce & PKCE verifier.
	gotNonce = "expected-nonce-1"
	gIdent, err := h.exchangeOAuthCodeForIdentity(context.Background(), "google", h.OAuth.Endpoints["google"], "google-cid", "google-sec", "code-1", "verifier-abc", "expected-nonce-1")
	if err != nil {
		t.Fatalf("google exchange failed: %v", err)
	}
	if gIdent.Email != "alice@example.com" || gIdent.ProviderUserID != "goog-123" || gotVerifier != "verifier-abc" {
		t.Fatalf("unexpected google identity=%+v verifier=%q", gIdent, gotVerifier)
	}

	// Google nonce mismatch must fail.
	gotNonce = "wrong-nonce"
	if _, err := h.exchangeOAuthCodeForIdentity(context.Background(), "google", h.OAuth.Endpoints["google"], "google-cid", "google-sec", "code-1", "verifier-abc", "expected-nonce-1"); err == nil {
		t.Fatal("expected google nonce mismatch to fail")
	}

	// Google unverified email must fail.
	gotNonce = "expected-nonce-2"
	emailVerified = false
	if _, err := h.exchangeOAuthCodeForIdentity(context.Background(), "google", h.OAuth.Endpoints["google"], "google-cid", "google-sec", "code-1", "verifier-abc", "expected-nonce-2"); err == nil {
		t.Fatal("expected google unverified email to fail")
	}
	emailVerified = true

	// GitHub success with verified primary email & PKCE verifier.
	ghIdent, err := h.exchangeOAuthCodeForIdentity(context.Background(), "github", h.OAuth.Endpoints["github"], "gh-cid", "gh-sec", "code-2", "verifier-xyz", "")
	if err != nil {
		t.Fatalf("github exchange failed: %v", err)
	}
	if ghIdent.Email != "alice@example.com" || ghIdent.ProviderUserID != "42" || gotVerifier != "verifier-xyz" {
		t.Fatalf("unexpected github identity=%+v verifier=%q", ghIdent, gotVerifier)
	}

	// GitHub unverified email must fail.
	ghVerified = false
	if _, err := h.exchangeOAuthCodeForIdentity(context.Background(), "github", h.OAuth.Endpoints["github"], "gh-cid", "gh-sec", "code-2", "verifier-xyz", ""); err == nil {
		t.Fatal("expected github unverified email to fail")
	}
}

func TestConfigPhase6DefaultsAndMailer(t *testing.T) {
	t.Setenv("REQUIRE_2FA_ALL_USERS", "")
	t.Setenv("ENABLE_MOBILE_API", "")
	t.Setenv("OAUTH_AUTO_REGISTER", "")
	t.Setenv("OAUTH_GOOGLE_CLIENT_ID", "")
	t.Setenv("OAUTH_GITHUB_CLIENT_ID", "")
	t.Setenv("SMTP_HOST", "")
	t.Setenv("SMTP_FROM", "")

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load() failed: %v", err)
	}
	if !cfg.Require2FAAllUsers {
		t.Fatal("expected REQUIRE_2FA_ALL_USERS default true")
	}
	if !cfg.EnableMobileAPI {
		t.Fatal("expected ENABLE_MOBILE_API default true")
	}
	if cfg.OAuthAutoRegister {
		t.Fatal("expected OAUTH_AUTO_REGISTER default false")
	}
	if !cfg.OAuthLinkByVerifiedEmail {
		t.Fatal("expected OAUTH_LINK_BY_VERIFIED_EMAIL default true")
	}
	if got := cfg.EnabledOAuthProviders(); len(got) != 0 {
		t.Fatalf("expected no oauth providers when secrets unset, got %v", got)
	}
	if cfg.SMTPConfigured() {
		t.Fatal("expected SMTPConfigured=false when host/from unset")
	}

	m := mailer.New(mailer.Config{})
	if m.Configured() {
		t.Fatal("expected empty mailer not configured")
	}
	if err := m.Send("a@example.com", "sub", "body"); err == nil {
		t.Fatal("expected Send on unconfigured mailer to error cleanly")
	}
}

func TestCORSAndCSRFPhase6Mobile(t *testing.T) {
	okNext := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	chain := security.CORSMiddleware(security.CORSConfig{
		PublicURL:            "https://drive.example.com",
		EnableMobileAPI:      true,
		MobileAllowedOrigins: []string{"capacitor://localhost", "https://localhost"},
	})(security.CSRFMiddleware(security.CSRFConfig{
		PublicURL:            "https://drive.example.com",
		CookieSecure:         true,
		EnableMobileAPI:      true,
		MobileAllowedOrigins: []string{"capacitor://localhost", "https://localhost"},
	})(okNext))

	// Exact-match mobile preflight succeeds without wildcard.
	pre := httptest.NewRequest(http.MethodOptions, "/api/v1/nodes", nil)
	pre.Header.Set("Origin", "capacitor://localhost")
	preRec := httptest.NewRecorder()
	chain.ServeHTTP(preRec, pre)
	if preRec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 preflight, got %d", preRec.Code)
	}
	if got := preRec.Header().Get("Access-Control-Allow-Origin"); got != "capacitor://localhost" {
		t.Fatalf("expected exact echoed origin, got %q", got)
	}
	if got := preRec.Header().Get("Access-Control-Allow-Credentials"); got != "true" {
		t.Fatalf("expected Allow-Credentials=true for exact origin, got %q", got)
	}

	// Untrusted origin preflight rejected.
	badPre := httptest.NewRequest(http.MethodOptions, "/api/v1/nodes", nil)
	badPre.Header.Set("Origin", "https://evil.example")
	badPreRec := httptest.NewRecorder()
	chain.ServeHTTP(badPreRec, badPre)
	if badPreRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for untrusted origin preflight, got %d", badPreRec.Code)
	}

	// Mobile Bearer POST from capacitor://localhost bypasses cookie CSRF.
	mobPost := httptest.NewRequest(http.MethodPost, "/api/v1/mobile/devices", nil)
	mobPost.Header.Set("Origin", "capacitor://localhost")
	mobPost.Header.Set("Authorization", "Bearer mobile-jwt")
	mobRec := httptest.NewRecorder()
	chain.ServeHTTP(mobRec, mobPost)
	if mobRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for allowed mobile Bearer POST, got %d", mobRec.Code)
	}

	// Bearer POST from EVIL origin must be blocked!
	evilPost := httptest.NewRequest(http.MethodPost, "/api/v1/mobile/devices", nil)
	evilPost.Header.Set("Origin", "https://evil.example")
	evilPost.Header.Set("Authorization", "Bearer mobile-jwt")
	evilRec := httptest.NewRecorder()
	chain.ServeHTTP(evilRec, evilPost)
	if evilRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for evil-origin Bearer POST, got %d", evilRec.Code)
	}

	// Phase 6 bootstrap paths succeed without CSRF cookie when Origin matches.
	for _, p := range []string{
		"/api/v1/auth/oauth/exchange",
		"/api/v1/auth/qr/init",
		"/api/v1/auth/qr/exchange",
		"/api/v1/auth/password/forgot",
		"/api/v1/auth/password/reset",
	} {
		req := httptest.NewRequest(http.MethodPost, p, nil)
		req.Header.Set("Origin", "https://drive.example.com")
		rec := httptest.NewRecorder()
		chain.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected Phase 6 bootstrap path %s to return 200, got %d", p, rec.Code)
		}
	}

	// Mobile cookie-less POST /auth/refresh with Origin: capacitor://localhost passes CSRF.
	mobRefresh := httptest.NewRequest(http.MethodPost, "/api/v1/auth/refresh", strings.NewReader(`{"refresh_token":"tok","client_type":"mobile"}`))
	mobRefresh.Header.Set("Content-Type", "application/json")
	mobRefresh.Header.Set("Origin", "capacitor://localhost")
	mobRefreshRec := httptest.NewRecorder()
	chain.ServeHTTP(mobRefreshRec, mobRefresh)
	if mobRefreshRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for mobile cookie-less refresh, got %d: %s", mobRefreshRec.Code, mobRefreshRec.Body.String())
	}

	// Mobile cookie-less POST /auth/refresh with empty Origin (native client) passes CSRF.
	mobRefreshNoOrig := httptest.NewRequest(http.MethodPost, "/api/v1/auth/refresh", strings.NewReader(`{"refresh_token":"tok","client_type":"mobile"}`))
	mobRefreshNoOrig.Header.Set("Content-Type", "application/json")
	mobRefreshNoOrigRec := httptest.NewRecorder()
	chain.ServeHTTP(mobRefreshNoOrigRec, mobRefreshNoOrig)
	if mobRefreshNoOrigRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for mobile cookie-less refresh without Origin, got %d: %s", mobRefreshNoOrigRec.Code, mobRefreshNoOrigRec.Body.String())
	}

	// Mobile cookie-less POST /auth/refresh with evil Origin -> 403 CSRF_ORIGIN_MISMATCH.
	evilRefresh := httptest.NewRequest(http.MethodPost, "/api/v1/auth/refresh", strings.NewReader(`{"refresh_token":"tok","client_type":"mobile"}`))
	evilRefresh.Header.Set("Content-Type", "application/json")
	evilRefresh.Header.Set("Origin", "https://evil.example")
	evilRefreshRec := httptest.NewRecorder()
	chain.ServeHTTP(evilRefreshRec, evilRefresh)
	if evilRefreshRec.Code != http.StatusForbidden || !strings.Contains(evilRefreshRec.Body.String(), "CSRF_ORIGIN_MISMATCH") {
		t.Fatalf("expected 403 CSRF_ORIGIN_MISMATCH for evil-origin refresh, got %d: %s", evilRefreshRec.Code, evilRefreshRec.Body.String())
	}

	// Web cookie-based POST /auth/refresh WITHOUT X-CSRF-Token -> still 403 CSRF_TOKEN_INVALID.
	webRefresh := httptest.NewRequest(http.MethodPost, "/api/v1/auth/refresh", nil)
	webRefresh.Header.Set("Origin", "https://drive.example.com")
	webRefresh.AddCookie(&http.Cookie{Name: "__Host-nexdrive_refresh", Value: "cookie-ref"})
	webRefreshRec := httptest.NewRecorder()
	chain.ServeHTTP(webRefreshRec, webRefresh)
	if webRefreshRec.Code != http.StatusForbidden || !strings.Contains(webRefreshRec.Body.String(), "CSRF_TOKEN_INVALID") {
		t.Fatalf("expected 403 CSRF_TOKEN_INVALID for web cookie refresh without CSRF, got %d: %s", webRefreshRec.Code, webRefreshRec.Body.String())
	}

	// Mobile cookie-less POST /auth/logout with Origin: capacitor://localhost passes CSRF.
	mobLogout := httptest.NewRequest(http.MethodPost, "/api/v1/auth/logout", strings.NewReader(`{"refresh_token":"tok"}`))
	mobLogout.Header.Set("Content-Type", "application/json")
	mobLogout.Header.Set("Origin", "capacitor://localhost")
	mobLogoutRec := httptest.NewRecorder()
	chain.ServeHTTP(mobLogoutRec, mobLogout)
	if mobLogoutRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for mobile cookie-less logout, got %d: %s", mobLogoutRec.Code, mobLogoutRec.Body.String())
	}

	// Web cookie-based POST /auth/logout WITHOUT X-CSRF-Token -> still 403 CSRF_TOKEN_INVALID.
	webLogout := httptest.NewRequest(http.MethodPost, "/api/v1/auth/logout", nil)
	webLogout.Header.Set("Origin", "https://drive.example.com")
	webLogout.AddCookie(&http.Cookie{Name: "__Host-nexdrive_refresh", Value: "cookie-ref"})
	webLogoutRec := httptest.NewRecorder()
	chain.ServeHTTP(webLogoutRec, webLogout)
	if webLogoutRec.Code != http.StatusForbidden || !strings.Contains(webLogoutRec.Body.String(), "CSRF_TOKEN_INVALID") {
		t.Fatalf("expected 403 CSRF_TOKEN_INVALID for web cookie logout without CSRF, got %d: %s", webLogoutRec.Code, webLogoutRec.Body.String())
	}
}
