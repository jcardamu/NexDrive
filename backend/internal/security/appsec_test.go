package security_test

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/handlers"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

func TestIsDangerousInlineFileAndApplySafeFileHeaders(t *testing.T) {
	dangerous := []struct {
		name string
		mime string
	}{
		{"evil.svg", "image/svg+xml"},
		{"evil.svg", "application/octet-stream"},
		{"photo.png", "image/svg+xml"},
		{"xss.html", "text/html"},
		{"xss.htm", "text/plain"},
		{"page.xhtml", "application/xhtml+xml"},
		{"feed.xml", "application/xml"},
		{"script.js", "application/javascript"},
		{"worker.mjs", "text/javascript"},
		{"flash.swf", "application/x-shockwave-flash"},
		{"doc.bin", "application/rss+xml"},
	}

	for _, tc := range dangerous {
		if !security.IsDangerousInlineFile(tc.name, tc.mime) {
			t.Fatalf("expected IsDangerousInlineFile(%q, %q) == true", tc.name, tc.mime)
		}
		rec := httptest.NewRecorder()
		rec.Header().Set("Cache-Control", "no-cache")
		effInline := security.ApplySafeFileHeaders(rec, tc.name, tc.mime, true)
		if effInline {
			t.Fatalf("expected effectiveInline=false for (%q, %q)", tc.name, tc.mime)
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("expected nosniff, got %q", got)
		}
		if got := rec.Header().Get("Content-Security-Policy"); got != "default-src 'none'; sandbox;" {
			t.Fatalf("expected sandbox CSP, got %q", got)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("expected Cache-Control preserved, got %q", got)
		}
	}

	safe := []struct {
		name string
		mime string
	}{
		{"report.pdf", "application/pdf"},
		{"photo.png", "image/png"},
		{"clip.mp4", "video/mp4"},
		{"sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
		{"notes.txt", "text/plain; charset=utf-8"},
	}
	for _, tc := range safe {
		if security.IsDangerousInlineFile(tc.name, tc.mime) {
			t.Fatalf("expected IsDangerousInlineFile(%q, %q) == false", tc.name, tc.mime)
		}
		rec := httptest.NewRecorder()
		if !security.ApplySafeFileHeaders(rec, tc.name, tc.mime, true) {
			t.Fatalf("expected effectiveInline=true for safe file (%q, %q)", tc.name, tc.mime)
		}
	}
}

func TestStorageServeFileContentBlocksDangerousInline(t *testing.T) {
	dir := t.TempDir()
	svgPath := filepath.Join(dir, "xss.svg")
	if err := os.WriteFile(svgPath, []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), 0o600); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, "/download?inline=true", nil)
	rec := httptest.NewRecorder()
	rec.Header().Set("Cache-Control", "no-cache")
	if err := storage.ServeFileContent(rec, req, svgPath, "xss.svg", "image/svg+xml", time.Now(), true); err != nil {
		t.Fatalf("ServeFileContent: %v", err)
	}
	if disp := rec.Header().Get("Content-Disposition"); !strings.HasPrefix(disp, "attachment;") {
		t.Fatalf("expected forced attachment Content-Disposition for SVG, got %q", disp)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); csp != "default-src 'none'; sandbox;" {
		t.Fatalf("expected sandbox CSP, got %q", csp)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("expected Cache-Control preserved, got %q", cc)
	}
}

func TestCSRFMiddleware(t *testing.T) {
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mw := security.CSRFMiddleware(security.CSRFConfig{
		PublicURL:    "http://localhost:8090/",
		CookieSecure: false,
	})(okHandler)

	// 1. Safe GET issues CSRF cookie when missing.
	reqGet := httptest.NewRequest(http.MethodGet, "/api/v1/auth/csrf", nil)
	recGet := httptest.NewRecorder()
	mw.ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("expected 200 on GET, got %d", recGet.Code)
	}
	var csrfCookie *http.Cookie
	for _, c := range recGet.Result().Cookies() {
		if c.Name == "nexdrive_csrf" {
			csrfCookie = c
		}
	}
	if csrfCookie == nil || csrfCookie.Value == "" {
		t.Fatal("expected nexdrive_csrf cookie to be set on GET")
	}

	// 2. Pure Authorization: Bearer without auth cookie bypasses CSRF.
	reqBearer := httptest.NewRequest(http.MethodPost, "/api/v1/nodes/folder", nil)
	reqBearer.Header.Set("Authorization", "Bearer fake-jwt-token")
	recBearer := httptest.NewRecorder()
	mw.ServeHTTP(recBearer, reqBearer)
	if recBearer.Code != http.StatusOK {
		t.Fatalf("expected pure Bearer request without auth cookies to succeed, got %d", recBearer.Code)
	}

	// 3. Bearer + auth cookie MUST enforce CSRF.
	reqMixed := httptest.NewRequest(http.MethodPost, "/api/v1/nodes/folder", nil)
	reqMixed.Header.Set("Authorization", "Bearer fake-jwt-token")
	reqMixed.AddCookie(&http.Cookie{Name: "nexdrive_access", Value: "cookie-jwt"})
	recMixed := httptest.NewRecorder()
	mw.ServeHTTP(recMixed, reqMixed)
	if recMixed.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when auth cookie present without CSRF token, got %d", recMixed.Code)
	}

	// 4. Valid double-submit cookie + matching Origin (even with trailing slash in PublicURL) succeeds.
	reqValid := httptest.NewRequest(http.MethodPost, "/api/v1/nodes/folder", nil)
	reqValid.Header.Set("Origin", "http://localhost:8090")
	reqValid.Header.Set("X-CSRF-Token", csrfCookie.Value)
	reqValid.AddCookie(&http.Cookie{Name: "nexdrive_access", Value: "cookie-jwt"})
	reqValid.AddCookie(csrfCookie)
	recValid := httptest.NewRecorder()
	mw.ServeHTTP(recValid, reqValid)
	if recValid.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid double-submit CSRF, got %d", recValid.Code)
	}

	// 5. Cross-origin Origin rejected even on bootstrap paths.
	reqEvilOrigin := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	reqEvilOrigin.Header.Set("Origin", "https://evil.example")
	recEvilOrigin := httptest.NewRecorder()
	mw.ServeHTTP(recEvilOrigin, reqEvilOrigin)
	if recEvilOrigin.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for evil Origin on bootstrap path, got %d", recEvilOrigin.Code)
	}

	// 6. Null origin rejected.
	reqNullOrigin := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	reqNullOrigin.Header.Set("Origin", "null")
	recNullOrigin := httptest.NewRecorder()
	mw.ServeHTTP(recNullOrigin, reqNullOrigin)
	if recNullOrigin.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for null Origin, got %d", recNullOrigin.Code)
	}

	// 7. Bootstrap paths succeed without pre-existing CSRF cookie when Origin matches.
	for _, path := range []string{
		"/api/v1/setup",
		"/api/v1/auth/login",
		"/api/v1/auth/register",
		"/api/v1/auth/2fa/verify",
		"/api/v1/public/my-token-123/verify",
	} {
		reqBoot := httptest.NewRequest(http.MethodPost, path, nil)
		reqBoot.Header.Set("Origin", "http://localhost:8090")
		recBoot := httptest.NewRecorder()
		mw.ServeHTTP(recBoot, reqBoot)
		if recBoot.Code != http.StatusOK {
			t.Fatalf("expected bootstrap path %s to succeed, got %d", path, recBoot.Code)
		}
	}

	// 8. Same-host LAN/Tailscale/alternate Host origin succeeds even when PublicURL differs,
	//    while cross-site Origin against that Host is still rejected.
	reqAltHost := httptest.NewRequest(http.MethodPost, "/api/v1/office/wake", nil)
	reqAltHost.Host = "100.64.0.10:8090"
	reqAltHost.Header.Set("Origin", "http://100.64.0.10:8090")
	reqAltHost.Header.Set("X-CSRF-Token", csrfCookie.Value)
	reqAltHost.AddCookie(&http.Cookie{Name: "nexdrive_access", Value: "cookie-jwt"})
	reqAltHost.AddCookie(csrfCookie)
	recAltHost := httptest.NewRecorder()
	mw.ServeHTTP(recAltHost, reqAltHost)
	if recAltHost.Code != http.StatusOK {
		t.Fatalf("expected 200 for same-host alternate origin, got %d", recAltHost.Code)
	}

	reqAltCrossSite := httptest.NewRequest(http.MethodPost, "/api/v1/office/wake", nil)
	reqAltCrossSite.Host = "100.64.0.10:8090"
	reqAltCrossSite.Header.Set("Origin", "https://evil.example")
	reqAltCrossSite.Header.Set("X-CSRF-Token", csrfCookie.Value)
	reqAltCrossSite.AddCookie(&http.Cookie{Name: "nexdrive_access", Value: "cookie-jwt"})
	reqAltCrossSite.AddCookie(csrfCookie)
	recAltCrossSite := httptest.NewRecorder()
	mw.ServeHTTP(recAltCrossSite, reqAltCrossSite)
	if recAltCrossSite.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site origin against alternate host, got %d", recAltCrossSite.Code)
	}
}

func TestValidateSafeSVG(t *testing.T) {
	if err := handlers.ValidateSafeSVG(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><path d="M0 10 L100 10" stroke="black"/></svg>`); err != nil {
		t.Fatalf("expected benign SVG to pass, got %v", err)
	}

	malicious := []string{
		`<svg><script>alert(1)</script></svg>`,
		`<svg onload="alert(1)"></svg>`,
		`<svg><image href="javascript:alert(1)"/></svg>`,
		`<svg><foreignObject><body onload="alert(1)"></body></foreignObject></svg>`,
		`<svg>&#x3c;script&#x3e;alert(1)&#x3c;/script&#x3e;</svg>`,
		`<html><body>not svg</body></html>`,
	}
	for _, payload := range malicious {
		if err := handlers.ValidateSafeSVG(payload); err == nil {
			t.Fatalf("expected malicious SVG payload to be rejected: %s", payload)
		}
	}
}

func TestWebhookNotifierFormats(t *testing.T) {
	for _, typ := range []string{"generic", "discord", "ntfy", "telegram"} {
		t.Run(typ, func(t *testing.T) {
			var mu sync.Mutex
			var gotBody string
			var gotAuth string
			var gotTitle string
			done := make(chan struct{}, 1)

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				gotBody = string(b)
				gotAuth = r.Header.Get("Authorization")
				gotTitle = r.Header.Get("Title")
				mu.Unlock()
				w.WriteHeader(http.StatusOK)
				select {
				case done <- struct{}{}:
				default:
				}
			}))
			defer srv.Close()

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()

			notifier := security.NewWebhookNotifier(security.WebhookConfig{
				URL:    srv.URL,
				Type:   typ,
				Token:  "secret-tok",
				ChatID: "123456",
			})
			go notifier.Run(ctx)

			// INFO event should be ignored by Notify.
			notifier.Notify(security.AuditEvent{
				ID:        uuid.New(),
				Timestamp: time.Now().UTC(),
				Severity:  security.SeverityInfo,
				EventType: security.EventLoginSuccess,
			})

			// HIGH event should be delivered.
			notifier.Notify(security.AuditEvent{
				ID:             uuid.New(),
				Timestamp:      time.Now().UTC(),
				Severity:       security.SeverityHigh,
				EventType:      security.EventAccountLocked,
				TargetResource: "user@example.com",
				IPAddress:      "203.0.113.9",
			})

			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for %s webhook", typ)
			}

			mu.Lock()
			defer mu.Unlock()
			if !strings.Contains(gotBody, "ACCOUNT_LOCKED") {
				t.Fatalf("expected ACCOUNT_LOCKED in %s webhook body, got %s", typ, gotBody)
			}
			switch typ {
			case "generic":
				var evt security.AuditEvent
				if err := json.Unmarshal([]byte(gotBody), &evt); err != nil {
					t.Fatalf("invalid generic JSON: %v", err)
				}
				if gotAuth != "Bearer secret-tok" {
					t.Fatalf("expected Bearer auth header, got %q", gotAuth)
				}
			case "discord":
				if !strings.Contains(gotBody, "embeds") {
					t.Fatalf("expected discord embeds in %s", gotBody)
				}
			case "ntfy":
				if gotTitle == "" || gotAuth != "Bearer secret-tok" {
					t.Fatalf("expected ntfy Title and Bearer auth, got title=%q auth=%q", gotTitle, gotAuth)
				}
			case "telegram":
				if !strings.Contains(gotBody, `"chat_id":"123456"`) {
					t.Fatalf("expected telegram chat_id in %s", gotBody)
				}
			}
		})
	}
}

func TestClamAVInstreamProtocol(t *testing.T) {
	// Spin up an in-process mock clamd TCP server.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				hdr := make([]byte, 10)
				if _, err := io.ReadFull(c, hdr); err != nil || string(hdr) != "zINSTREAM\x00" {
					return
				}
				var payload []byte
				var lenBuf [4]byte
				for {
					if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
						return
					}
					sz := binary.BigEndian.Uint32(lenBuf[:])
					if sz == 0 {
						break
					}
					chunk := make([]byte, sz)
					if _, err := io.ReadFull(c, chunk); err != nil {
						return
					}
					payload = append(payload, chunk...)
				}
				if strings.Contains(string(payload), "EICAR-TEST") {
					_, _ = c.Write([]byte("stream: Win.Test.EICAR_HDB-1 FOUND\x00"))
				} else {
					_, _ = c.Write([]byte("stream: OK\x00"))
				}
			}(conn)
		}
	}()

	tmp := t.TempDir()
	cleanFile := filepath.Join(tmp, "clean.txt")
	infectedFile := filepath.Join(tmp, "eicar.txt")
	_ = os.WriteFile(cleanFile, []byte("hello world"), 0o600)
	_ = os.WriteFile(infectedFile, []byte("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-TEST-FILE!$H+H*"), 0o600)

	infected, sig, err := jobs.ScanFileWithClamAV(context.Background(), ln.Addr().String(), cleanFile)
	if err != nil || infected || sig != "" {
		t.Fatalf("expected clean scan, got infected=%v sig=%q err=%v", infected, sig, err)
	}

	infected, sig, err = jobs.ScanFileWithClamAV(context.Background(), ln.Addr().String(), infectedFile)
	if err != nil || !infected || !strings.Contains(sig, "EICAR") {
		t.Fatalf("expected infected EICAR detection, got infected=%v sig=%q err=%v", infected, sig, err)
	}
}

func TestNilRateLimiterAndAuditLoggerDoNotPanic(t *testing.T) {
	var rl *security.RateLimiter
	allowed, _, err := rl.Allow(context.Background(), "b", "k", 5, time.Minute)
	if err != nil || !allowed {
		t.Fatalf("expected nil RateLimiter to fail open, got allowed=%v err=%v", allowed, err)
	}

	var al *security.AuditLogger
	if err := al.Log(context.Background(), security.AuditEvent{EventType: security.EventLoginSuccess}); err != nil {
		t.Fatalf("expected nil AuditLogger.Log to return nil, got %v", err)
	}
}
