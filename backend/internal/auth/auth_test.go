package auth

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

func TestHashAndVerifyPassword(t *testing.T) {
	hash, err := HashPassword("correct-horse-battery-staple")
	if err != nil {
		t.Fatalf("HashPassword failed: %v", err)
	}
	if !strings.HasPrefix(hash, "$argon2id$v=19$m=65536,t=3,p=2$") {
		t.Fatalf("unexpected PHC hash prefix: %s", hash)
	}

	ok, err := VerifyPassword("correct-horse-battery-staple", hash)
	if err != nil || !ok {
		t.Fatalf("expected valid password to verify, got ok=%v err=%v", ok, err)
	}

	ok, err = VerifyPassword("wrong-password", hash)
	if err != nil || ok {
		t.Fatalf("expected wrong password to fail, got ok=%v err=%v", ok, err)
	}

	if _, err := VerifyPassword("anything", "not-a-phc-hash"); err == nil {
		t.Fatal("expected error for malformed hash")
	}
}

func TestArgon2ConcurrencySemaphore(t *testing.T) {
	prev := Argon2MaxConcurrency()
	ConfigureArgon2Concurrency(0)
	if got := Argon2MaxConcurrency(); got != 1 {
		t.Fatalf("expected concurrency clamped to 1, got %d", got)
	}
	defer func() {
		argon2SemMu.Lock()
		argon2TestFn = nil
		argon2SemMu.Unlock()
		ConfigureArgon2Concurrency(prev)
	}()

	var peak atomic.Int64
	argon2SemMu.Lock()
	argon2TestFn = func(active int64) {
		for {
			cur := peak.Load()
			if active <= cur || peak.CompareAndSwap(cur, active) {
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	argon2SemMu.Unlock()

	seedHash, err := HashPassword("seed-password-123")
	if err != nil {
		t.Fatalf("seed HashPassword failed: %v", err)
	}
	peak.Store(0)

	const workers = 4
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if idx%2 == 0 {
				h, hErr := HashPassword("correct-horse-battery-staple")
				if hErr != nil {
					errCh <- hErr
					return
				}
				if !strings.HasPrefix(h, "$argon2id$v=19$m=65536,t=3,p=2$") {
					errCh <- ErrInvalidHash
				}
			} else {
				ok, vErr := VerifyPassword("seed-password-123", seedHash)
				if vErr != nil || !ok {
					errCh <- ErrInvalidHash
				}
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		t.Fatalf("concurrent argon2 worker failed: %v", e)
	}
	if got := peak.Load(); got != 1 {
		t.Fatalf("expected max concurrency 1, observed peak %d", got)
	}
}

func TestJWTAccessAndPublicTokens(t *testing.T) {
	mgr := NewJWTManager("super-secret-key-at-least-32-bytes-long")
	otherMgr := NewJWTManager("different-secret-key-at-least-32-bytes")

	uid := uuid.New()
	sid := uuid.New()
	tok, err := mgr.GenerateAccessToken(uid, "admin", "admin@example.com", sid)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	claims, err := mgr.ParseAccessToken(tok)
	if err != nil {
		t.Fatalf("ParseAccessToken: %v", err)
	}
	if claims.Subject != uid.String() || claims.Role != "admin" || claims.Email != "admin@example.com" || claims.SessionID != sid.String() {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	if _, err := otherMgr.ParseAccessToken(tok); err == nil {
		t.Fatal("expected verification with wrong secret to fail")
	}

	// Challenge token roundtrip and isolation.
	chalTok, err := mgr.GenerateChallengeToken(uid)
	if err != nil {
		t.Fatalf("GenerateChallengeToken: %v", err)
	}
	parsedUID, err := mgr.ParseChallengeToken(chalTok)
	if err != nil || parsedUID != uid {
		t.Fatalf("ParseChallengeToken failed: uid=%v err=%v", parsedUID, err)
	}
	if _, err := mgr.ParseChallengeToken(tok); err == nil {
		t.Fatal("expected access token to be rejected by ParseChallengeToken")
	}

	linkID := uuid.New()
	pubTok, err := mgr.GeneratePublicToken(linkID, "abc123")
	if err != nil {
		t.Fatalf("GeneratePublicToken: %v", err)
	}
	pubClaims, err := mgr.ParsePublicToken(pubTok)
	if err != nil {
		t.Fatalf("ParsePublicToken: %v", err)
	}
	if pubClaims.LinkID != linkID.String() || pubClaims.Token != "abc123" || pubClaims.Typ != "public_link" {
		t.Fatalf("unexpected public claims: %+v", pubClaims)
	}

	// Ensure access token cannot pass as public token.
	if _, err := mgr.ParsePublicToken(tok); err == nil {
		t.Fatal("expected access token to be rejected by ParsePublicToken")
	}

	// Phase 6: Setup token roundtrip & strict isolation from ParseAccessToken.
	setupTok, err := mgr.GenerateSetupToken(uid, "u@example.com", "oauth:google", "mobile")
	if err != nil {
		t.Fatalf("GenerateSetupToken: %v", err)
	}
	setupClaims, setupUID, err := mgr.ParseSetupToken(setupTok)
	if err != nil || setupUID != uid {
		t.Fatalf("ParseSetupToken failed: uid=%v err=%v", setupUID, err)
	}
	if setupClaims.Typ != TokenTypSetupOnly || setupClaims.Scope != TokenTypSetupOnly || setupClaims.AuthMethod != "oauth:google" || setupClaims.ClientType != "mobile" {
		t.Fatalf("unexpected setup claims: %+v", setupClaims)
	}
	if _, err := mgr.ParseAccessToken(setupTok); err == nil {
		t.Fatal("expected setup token to be REJECTED by ParseAccessToken")
	}
	if _, err := mgr.ParseAccessToken(chalTok); err == nil {
		t.Fatal("expected challenge token to be REJECTED by ParseAccessToken")
	}
	if _, err := mgr.ParseAccessToken(pubTok); err == nil {
		t.Fatal("expected public token to be REJECTED by ParseAccessToken")
	}

	// Phase 6: AccessTokenOptions embeds mfa_verified and client_type.
	optTok, err := mgr.GenerateAccessTokenWithOptions(uid, "user", "u@example.com", AccessTokenOptions{
		SessionID:   sid,
		TTL:         5 * time.Minute,
		MFAVerified: true,
		ClientType:  "mobile",
	})
	if err != nil {
		t.Fatalf("GenerateAccessTokenWithOptions: %v", err)
	}
	optClaims, err := mgr.ParseAccessToken(optTok)
	if err != nil {
		t.Fatalf("ParseAccessToken(optTok): %v", err)
	}
	if optClaims.Typ != TokenTypAccess || !optClaims.MFAVerified || optClaims.ClientType != "mobile" {
		t.Fatalf("unexpected optClaims: %+v", optClaims)
	}

	// Expired token must fail.
	expired := AccessClaims{
		Role:      "user",
		Email:     "u@example.com",
		SessionID: sid.String(),
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    jwtIssuer,
			Subject:   uid.String(),
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(-1 * time.Minute)),
		},
	}
	expStr, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, expired).SignedString([]byte("super-secret-key-at-least-32-bytes-long"))
	if _, err := mgr.ParseAccessToken(expStr); err == nil {
		t.Fatal("expected expired token to fail")
	}
}

func TestRefreshTokenGeneration(t *testing.T) {
	raw1, hash1, err := GenerateRefreshToken()
	if err != nil {
		t.Fatalf("GenerateRefreshToken: %v", err)
	}
	raw2, hash2, err := GenerateRefreshToken()
	if err != nil {
		t.Fatalf("GenerateRefreshToken 2: %v", err)
	}
	if raw1 == raw2 || hash1 == hash2 {
		t.Fatal("expected distinct refresh tokens")
	}
	if len(hash1) != 64 || HashToken(raw1) != hash1 {
		t.Fatalf("unexpected SHA-256 hash format: %s", hash1)
	}
}

func TestCookiesAndClientIP(t *testing.T) {
	// Secure mode uses __Host- prefix and Path=/.
	rec := httptest.NewRecorder()
	SetAuthCookies(rec, "acc", "ref", true)
	SetCSRFCookie(rec, "csrf-tok", true)
	cookies := rec.Result().Cookies()
	if len(cookies) != 3 {
		t.Fatalf("expected 3 cookies, got %d", len(cookies))
	}
	for _, c := range cookies {
		if !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" {
			t.Fatalf("secure cookie %s missing __Host- flags: %+v", c.Name, c)
		}
		if c.Name == HostCSRFCookieName {
			if c.HttpOnly {
				t.Fatalf("CSRF cookie must not be HttpOnly")
			}
		} else if !c.HttpOnly {
			t.Fatalf("auth cookie %s must be HttpOnly", c.Name)
		}
	}

	// Non-secure (HTTP) mode uses standard names and scoped paths.
	recHTTP := httptest.NewRecorder()
	SetAuthCookies(recHTTP, "acc", "ref", false)
	for _, c := range recHTTP.Result().Cookies() {
		if c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode {
			t.Fatalf("http cookie %s unexpected flags: %+v", c.Name, c)
		}
		if c.Name == AccessCookieName && c.Path != "/api" {
			t.Fatalf("unexpected access cookie path %s", c.Path)
		}
		if c.Name == RefreshCookieName && c.Path != "/api/v1/auth" {
			t.Fatalf("unexpected refresh cookie path %s", c.Path)
		}
	}

	// ExtractRefreshToken reads both __Host- and standard cookie names.
	reqRef := httptest.NewRequest(http.MethodPost, "/api/v1/auth/refresh", nil)
	reqRef.AddCookie(&http.Cookie{Name: HostRefreshCookieName, Value: "host-ref"})
	if got := ExtractRefreshToken(reqRef); got != "host-ref" {
		t.Fatalf("expected host-ref, got %s", got)
	}

	// ClearAuthCookies clears both variants when secure=true.
	recClear := httptest.NewRecorder()
	ClearAuthCookies(recClear, true)
	if got := len(recClear.Result().Cookies()); got != 4 {
		t.Fatalf("expected 4 clear cookies in secure mode, got %d", got)
	}

	// Phase 6: BrowserID and QRInit cookies use __Host- on HTTPS and scoped paths on HTTP.
	recP6 := httptest.NewRecorder()
	SetBrowserIDCookie(recP6, "bid-123", true)
	SetQRInitCookie(recP6, "qr-sec-456", true, 120)
	for _, c := range recP6.Result().Cookies() {
		if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/" {
			t.Fatalf("secure phase6 cookie %s missing flags: %+v", c.Name, c)
		}
	}
	recP6HTTP := httptest.NewRecorder()
	SetQRInitCookie(recP6HTTP, "qr-sec-789", false, 120)
	for _, c := range recP6HTTP.Result().Cookies() {
		if c.Name != QRInitCookieName || c.Path != "/api/v1/auth/qr" || !c.HttpOnly || c.Secure {
			t.Fatalf("http qr cookie unexpected: %+v", c)
		}
	}

	_, trustedNet, _ := net.ParseCIDR("10.0.0.0/8")
	trusted := []*net.IPNet{trustedNet}

	// Untrusted peer cannot spoof X-Forwarded-For or CF-Connecting-IP.
	req1 := httptest.NewRequest(http.MethodGet, "/", nil)
	req1.RemoteAddr = "203.0.113.5:1234"
	req1.Header.Set("X-Forwarded-For", "198.51.100.99")
	req1.Header.Set("CF-Connecting-IP", "198.51.100.88")
	if got := ClientIP(req1, trusted); got != "203.0.113.5" {
		t.Fatalf("expected untrusted remote IP 203.0.113.5, got %s", got)
	}

	// Trusted proxy peer extracts real client IP from X-Forwarded-For.
	req2 := httptest.NewRequest(http.MethodGet, "/", nil)
	req2.RemoteAddr = "10.0.0.5:4321"
	req2.Header.Set("X-Forwarded-For", "198.51.100.42, 10.0.0.2")
	if got := ClientIP(req2, trusted); got != "198.51.100.42" {
		t.Fatalf("expected client IP 198.51.100.42, got %s", got)
	}

	// Trusted proxy peer honors CF-Connecting-IP.
	req3 := httptest.NewRequest(http.MethodGet, "/", nil)
	req3.RemoteAddr = "10.0.0.5:4321"
	req3.Header.Set("CF-Connecting-IP", "198.51.100.77")
	req3.Header.Set("X-Forwarded-For", "198.51.100.42")
	if got := ClientIP(req3, trusted); got != "198.51.100.77" {
		t.Fatalf("expected CF-Connecting-IP 198.51.100.77, got %s", got)
	}
}
