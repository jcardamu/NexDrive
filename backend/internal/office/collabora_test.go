package office

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

const sampleDiscoveryXML = `<?xml version="1.0" encoding="utf-8"?>
<wopi-discovery>
  <net-zone name="external-http">
    <app name="writer">
      <action ext="docx" name="edit" urlsrc="http://collabora:9980/office/browser/abc123/cool.html?&lt;rs=es-ES&amp;&gt;"/>
      <action ext="docx" name="view" urlsrc="http://collabora:9980/office/browser/abc123/cool.html?mode=view&amp;"/>
      <action ext="odt" name="edit" urlsrc="https://drive.example.com/browser/abc123/cool.html?"/>
    </app>
    <app name="calc">
      <action ext="xlsx" name="edit" urlsrc="http://collabora:9980/office/browser/abc123/cool.html?"/>
    </app>
  </net-zone>
</wopi-discovery>`

func TestDiscoveryXMLParsingAndRelativeRewrite(t *testing.T) {
	parsed, err := ParseDiscoveryXML([]byte(sampleDiscoveryXML))
	if err != nil {
		t.Fatalf("ParseDiscoveryXML: %v", err)
	}

	if got := parsed["docx"]["edit"]; got != "/office/browser/abc123/cool.html" {
		t.Fatalf("docx edit = %q, want /office/browser/abc123/cool.html", got)
	}
	if got := parsed["docx"]["view"]; got != "/office/browser/abc123/cool.html?mode=view" {
		t.Fatalf("docx view = %q, want /office/browser/abc123/cool.html?mode=view", got)
	}
	if got := parsed["odt"]["edit"]; got != "/office/browser/abc123/cool.html" {
		t.Fatalf("odt edit = %q, want /office/browser/abc123/cool.html", got)
	}

	// BuildActionURL edit mode (no permission=readonly)
	wopiSrc := "http://backend:8080/api/v1/wopi/files/11111111-2222-3333-4444-555555555555"
	editURL, err := BuildActionURL(parsed["docx"]["edit"], wopiSrc, "es", true)
	if err != nil {
		t.Fatalf("BuildActionURL edit: %v", err)
	}
	uEdit, err := url.Parse(editURL)
	if err != nil {
		t.Fatalf("parse editURL: %v", err)
	}
	if uEdit.Scheme != "" || uEdit.Host != "" || uEdit.Path != "/office/browser/abc123/cool.html" {
		t.Fatalf("unexpected editURL base: %q", editURL)
	}
	qEdit := uEdit.Query()
	if qEdit.Get("WOPISrc") != wopiSrc || qEdit.Get("lang") != "es" || qEdit.Get("ui_defaults") != "UIMode=notebookbar" {
		t.Fatalf("unexpected edit query params: %v", qEdit)
	}
	if qEdit.Get("permission") != "" {
		t.Fatalf("edit URL must not contain permission param, got %q", qEdit.Get("permission"))
	}

	// BuildActionURL readonly mode
	roURL, err := BuildActionURL(parsed["docx"]["view"], wopiSrc, "es", false)
	if err != nil {
		t.Fatalf("BuildActionURL readonly: %v", err)
	}
	uRO, _ := url.Parse(roURL)
	if uRO.Query().Get("permission") != "readonly" {
		t.Fatalf("readonly URL missing permission=readonly: %q", roURL)
	}
}

func TestDiscoveryClientCachingAndStaleFallback(t *testing.T) {
	var hits atomic.Int32
	var fail atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != DiscoveryPath {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		hits.Add(1)
		if fail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(sampleDiscoveryXML))
	}))
	defer srv.Close()

	dc := NewDiscoveryClient(srv.URL, []string{"127.0.0.1"})

	// First fetch populates cache
	u1, err := dc.ResolveActionURL(context.Background(), ".DOCX", true)
	if err != nil || u1 != "/office/browser/abc123/cool.html" {
		t.Fatalf("ResolveActionURL docx edit failed: got=%q err=%v", u1, err)
	}
	// Second call hits cache
	u2, err := dc.ResolveActionURL(context.Background(), "docx", false)
	if err != nil || u2 != "/office/browser/abc123/cool.html?mode=view" {
		t.Fatalf("ResolveActionURL docx view failed: got=%q err=%v", u2, err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("expected 1 HTTP fetch due to caching, got %d", got)
	}

	// Expire TTL while upstream fails -> stale cache fallback succeeds
	dc.mu.Lock()
	dc.fetchedAt = time.Now().UTC().Add(-10 * time.Minute)
	dc.mu.Unlock()
	fail.Store(true)
	u3, err := dc.ResolveActionURL(context.Background(), "xlsx", true)
	if err != nil || u3 != "/office/browser/abc123/cool.html" {
		t.Fatalf("expected stale cache fallback, got=%q err=%v", u3, err)
	}

	// Invalidate cold cache while failing -> error
	dc.Invalidate()
	if _, err := dc.ResolveActionURL(context.Background(), "xlsx", true); err == nil {
		t.Fatal("expected error when discovery unavailable and cache empty")
	}
}

func TestWOPITokenSignVerifyAndExtract(t *testing.T) {
	secret := "wopi-test-secret-at-least-32-bytes-long-123456"
	wrongSecret := "different-wopi-secret-at-least-32-bytes-long-999"
	nodeID := uuid.New().String()
	userID := uuid.New().String()

	tok, expMs, err := SignWOPIToken(secret, WOPIClaims{
		NodeID:        nodeID,
		UserID:        userID,
		UserName:      "Alice Test",
		CanEdit:       true,
		VersionNumber: 3,
		PublicOrigin:  "https://drive.example.com",
	}, 6*time.Hour)
	if err != nil {
		t.Fatalf("SignWOPIToken: %v", err)
	}
	if expMs <= time.Now().UnixMilli() {
		t.Fatalf("expected future expMs, got %d", expMs)
	}

	claims, err := VerifyWOPIToken(secret, tok)
	if err != nil {
		t.Fatalf("VerifyWOPIToken: %v", err)
	}
	if claims.NodeID != nodeID || claims.UserID != userID || claims.UserName != "Alice Test" || !claims.CanEdit || claims.VersionNumber != 3 {
		t.Fatalf("unexpected WOPI claims: %+v", claims)
	}
	if claims.ExpiresAt == nil || claims.ExpiresAt.Time.UnixMilli() != expMs {
		// JWT NumericDate has second precision; tolerate <= 999ms difference
		diff := expMs - claims.ExpiresAt.Time.UnixMilli()
		if diff < 0 || diff >= 1000 {
			t.Fatalf("expMs=%d does not match JWT exp=%d", expMs, claims.ExpiresAt.Time.UnixMilli())
		}
	}

	// Reject wrong secret
	if _, err := VerifyWOPIToken(wrongSecret, tok); err == nil {
		t.Fatal("expected error for wrong secret")
	}

	// Reject alg:none
	noneTok, err := jwt.NewWithClaims(jwt.SigningMethodNone, WOPIClaims{
		NodeID: nodeID,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    WOPITokenIssuer,
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour)),
		},
	}).SignedString(jwt.UnsafeAllowNoneSignatureType)
	if err != nil {
		t.Fatalf("sign none: %v", err)
	}
	if _, err := VerifyWOPIToken(secret, noneTok); err == nil {
		t.Fatal("expected alg:none WOPI token to be rejected")
	}

	// Reject wrong issuer (scoped office token must not pass as WOPI token)
	officeTok, err := SignScopedToken(secret, ScopedClaims{NodeID: nodeID, Action: "content"}, time.Hour)
	if err != nil {
		t.Fatalf("SignScopedToken: %v", err)
	}
	if _, err := VerifyWOPIToken(secret, officeTok); err == nil {
		t.Fatal("expected scoped office token to be rejected by VerifyWOPIToken")
	}

	// ExtractWOPIToken supports query param and Bearer header
	rQuery := httptest.NewRequest(http.MethodGet, "/api/v1/wopi/files/"+nodeID+"?access_token="+url.QueryEscape(tok), nil)
	if got := ExtractWOPIToken(rQuery); got != tok {
		t.Fatalf("ExtractWOPIToken query mismatch")
	}
	rBearer := httptest.NewRequest(http.MethodGet, "/api/v1/wopi/files/"+nodeID, nil)
	rBearer.Header.Set("Authorization", "Bearer "+tok)
	if got := ExtractWOPIToken(rBearer); got != tok {
		t.Fatalf("ExtractWOPIToken bearer mismatch")
	}

	// ComputeWOPITokenTTL bounds
	if got := ComputeWOPITokenTTL(1); got != 4*time.Hour {
		t.Fatalf("expected min clamp 4h, got %v", got)
	}
	if got := ComputeWOPITokenTTL(12); got != 12*time.Hour {
		t.Fatalf("expected 12h, got %v", got)
	}
	if got := ComputeWOPITokenTTL(72); got != 24*time.Hour {
		t.Fatalf("expected max clamp 24h, got %v", got)
	}
}

func TestHealthCacheCollaboraDiscoveryProbe(t *testing.T) {
	var ready atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != DiscoveryPath {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if ready.Load() {
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(sampleDiscoveryXML))
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte("warming up"))
	}))
	defer srv.Close()

	hc := NewHealthCache(true, srv.URL, []string{"127.0.0.1"})

	// While starting
	st := hc.Status(context.Background())
	if st.Engine != "collabora" || st.Ready || !st.Starting || st.Status != "starting" {
		t.Fatalf("expected starting collabora status, got %+v", st)
	}

	// Once discovery XML is served
	ready.Store(true)
	hc.Invalidate()
	st = hc.Status(context.Background())
	if st.Engine != "collabora" || !st.Ready || st.Starting || st.Status != "ready" {
		t.Fatalf("expected ready collabora status, got %+v", st)
	}
}

func TestControllerDefaultTargetCollabora(t *testing.T) {
	ct := newController("secret-1234567890123456789012345678", 20*time.Minute, false, "", newDockerSockClient("/nonexistent.sock"), nil)
	if ct.targetService != "collabora" {
		t.Fatalf("expected default targetService=collabora, got %q", ct.targetService)
	}

	var capturedFilter string
	mockTransport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		capturedFilter = r.URL.Query().Get("filters")
		rec := httptest.NewRecorder()
		rec.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(rec).Encode([]dockerContainerSummary{
			{ID: "abc123", Names: []string{"/nexdrive-collabora-1"}, State: "running"},
		})
		return rec.Result(), nil
	})
	sock := &dockerSockClient{httpClient: &http.Client{Transport: mockTransport}}
	id, name, err := sock.findTargetContainer(context.Background(), "", "nexdrive", "collabora")
	if err != nil {
		t.Fatalf("findTargetContainer: %v", err)
	}
	if id != "abc123" || name != "nexdrive-collabora-1" {
		t.Fatalf("unexpected container: id=%q name=%q", id, name)
	}
	if !strings.Contains(capturedFilter, "com.docker.compose.service=collabora") {
		t.Fatalf("expected collabora service label filter, got %q", capturedFilter)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return fn(r)
}
