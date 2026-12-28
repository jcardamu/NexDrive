package handlers

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/nexdrive/backend/internal/config"
)

func TestBuildPublicLinkURL_PrefersNonLocalhostPublicURL(t *testing.T) {
	h := &Handler{
		Cfg: &config.Config{
			PublicURL: "https://cardamu02nexdrive.duckdns.org/",
		},
	}

	req := httptest.NewRequest(http.MethodGet, "http://192.168.1.220:8090/api/v1/nodes/x/public-links", nil)
	got := h.buildPublicLinkURL(req, "abc123TOKEN", "archivo.txt")
	want := "https://cardamu02nexdrive.duckdns.org/s/abc123TOKEN/archivo.txt"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}

	// Spaces and special characters are URL-encoded cleanly as a single path segment.
	gotSpaces := h.buildPublicLinkURL(req, "tok", "mi factura 2026.pdf")
	wantSpaces := "https://cardamu02nexdrive.duckdns.org/s/tok/mi%20factura%202026.pdf"
	if gotSpaces != wantSpaces {
		t.Fatalf("got %q, want %q", gotSpaces, wantSpaces)
	}

	// Empty name preserves legacy /s/{token} format.
	gotNoName := h.buildPublicLinkURL(req, "tok", "   ")
	wantNoName := "https://cardamu02nexdrive.duckdns.org/s/tok"
	if gotNoName != wantNoName {
		t.Fatalf("got %q, want %q", gotNoName, wantNoName)
	}
}

func TestBuildPublicLinkURL_FallsBackToForwardedHeadersWhenLocalhost(t *testing.T) {
	h := &Handler{
		Cfg: &config.Config{
			PublicURL: "http://localhost:8080",
		},
	}

	req := httptest.NewRequest(http.MethodGet, "http://localhost:8080/api/v1/nodes/x/public-links", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("X-Forwarded-Host", "cardamu02nexdrive.duckdns.org")

	got := h.buildPublicLinkURL(req, "tok99", "archivo.txt")
	want := "https://cardamu02nexdrive.duckdns.org/s/tok99/archivo.txt"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestResolveOAuthRedirectURI_WebLinkVsLoginVsMobile(t *testing.T) {
	h := &Handler{
		Cfg: &config.Config{
			PublicURL:       "https://cardamu02nexdrive.duckdns.org/",
			EnableMobileAPI: true,
		},
	}

	loginURI, ok := h.resolveOAuthRedirectURI("web", "login", "")
	if !ok || loginURI != "https://cardamu02nexdrive.duckdns.org/login/oauth-callback" {
		t.Fatalf("web login redirect mismatch: %q (ok=%v)", loginURI, ok)
	}

	linkURI, ok := h.resolveOAuthRedirectURI("web", "link", "")
	if !ok || linkURI != "https://cardamu02nexdrive.duckdns.org/settings/security" {
		t.Fatalf("web link redirect mismatch: %q (ok=%v)", linkURI, ok)
	}

	mobileURI, ok := h.resolveOAuthRedirectURI("mobile", "link", "")
	if !ok || mobileURI != "nexdrive://auth/oauth-callback" {
		t.Fatalf("mobile link redirect mismatch: %q (ok=%v)", mobileURI, ok)
	}

	if _, ok := h.resolveOAuthRedirectURI("mobile", "link", "https://evil.example/cb"); ok {
		t.Fatal("expected unallowlisted mobile redirect_uri to be rejected")
	}
}

func TestIsOAuthEmailPermitted_AllowlistAndAutoRegister(t *testing.T) {
	if isOAuthEmailPermitted(false, nil, nil, "alice@example.com") {
		t.Fatal("expected private default (auto_register=false, empty allowlist) to deny")
	}
	if !isOAuthEmailPermitted(true, nil, nil, "alice@example.com") {
		t.Fatal("expected auto_register=true with empty allowlist to allow")
	}
	if !isOAuthEmailPermitted(false, []string{"alice@example.com"}, nil, "ALICE@example.com") {
		t.Fatal("expected email allowlist match (case-insensitive)")
	}
	if !isOAuthEmailPermitted(false, nil, []string{"@family.org"}, "dad@family.org") {
		t.Fatal("expected domain allowlist match stripping leading @")
	}
	if isOAuthEmailPermitted(true, []string{"alice@example.com"}, nil, "stranger@evil.com") {
		t.Fatal("expected non-allowlisted email to be denied even when auto_register=true")
	}
}
