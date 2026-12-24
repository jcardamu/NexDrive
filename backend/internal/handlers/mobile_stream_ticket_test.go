package handlers

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

type miniRedisEntry struct {
	val string
	ttl time.Duration
}

type miniRedisServer struct {
	ln    net.Listener
	mu    sync.Mutex
	store map[string]miniRedisEntry
}

func startMiniRedis(t *testing.T) (*miniRedisServer, *redis.Client) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen mini redis: %v", err)
	}
	srv := &miniRedisServer{
		ln:    ln,
		store: make(map[string]miniRedisEntry),
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go srv.handleConn(conn)
		}
	}()
	rdb := redis.NewClient(&redis.Options{
		Addr:     ln.Addr().String(),
		Protocol: 2,
	})
	t.Cleanup(func() {
		_ = rdb.Close()
		_ = ln.Close()
	})
	return srv, rdb
}

func (s *miniRedisServer) handleConn(conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		if !strings.HasPrefix(line, "*") {
			return
		}
		n, err := strconv.Atoi(line[1:])
		if err != nil {
			return
		}
		args := make([]string, 0, n)
		for i := 0; i < n; i++ {
			hdr, err := br.ReadString('\n')
			if err != nil {
				return
			}
			sz, err := strconv.Atoi(strings.TrimRight(hdr, "\r\n")[1:])
			if err != nil {
				return
			}
			buf := make([]byte, sz+2)
			if _, err := io.ReadFull(br, buf); err != nil {
				return
			}
			args = append(args, string(buf[:sz]))
		}
		if len(args) == 0 {
			continue
		}
		switch strings.ToUpper(args[0]) {
		case "PING":
			_, _ = conn.Write([]byte("+PONG\r\n"))
		case "SET":
			var ttl time.Duration
			for i := 3; i+1 < len(args); i++ {
				opt := strings.ToUpper(args[i])
				v, err := strconv.ParseInt(args[i+1], 10, 64)
				if err != nil {
					continue
				}
				if opt == "EX" {
					ttl = time.Duration(v) * time.Second
					i++
				} else if opt == "PX" {
					ttl = time.Duration(v) * time.Millisecond
					i++
				}
			}
			s.mu.Lock()
			s.store[args[1]] = miniRedisEntry{val: args[2], ttl: ttl}
			s.mu.Unlock()
			_, _ = conn.Write([]byte("+OK\r\n"))
		case "GET":
			s.mu.Lock()
			entry, ok := s.store[args[1]]
			s.mu.Unlock()
			if !ok {
				_, _ = conn.Write([]byte("$-1\r\n"))
				continue
			}
			fmt.Fprintf(conn, "$%d\r\n%s\r\n", len(entry.val), entry.val)
		default:
			_, _ = fmt.Fprintf(conn, "-ERR unknown command '%s'\r\n", args[0])
		}
	}
}

func headerContainsToken(headerVal, token string) bool {
	for _, part := range strings.Split(headerVal, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

func TestCORSRangeAndMediaHeadersMobileOrigins(t *testing.T) {
	okNext := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mw := security.CORSMiddleware(security.CORSConfig{
		PublicURL:            "https://drive.example.com",
		EnableMobileAPI:      true,
		MobileAllowedOrigins: []string{"capacitor://localhost", "http://localhost", "https://localhost"},
	})(okNext)

	for _, origin := range []string{"http://localhost", "capacitor://localhost"} {
		for _, method := range []string{http.MethodOptions, http.MethodGet} {
			req := httptest.NewRequest(method, "/api/v1/nodes/"+uuid.NewString()+"/download", nil)
			req.Header.Set("Origin", origin)
			if method == http.MethodOptions {
				req.Header.Set("Access-Control-Request-Method", "GET")
				req.Header.Set("Access-Control-Request-Headers", "Range, Authorization")
			}
			rec := httptest.NewRecorder()
			mw.ServeHTTP(rec, req)

			wantCode := http.StatusOK
			if method == http.MethodOptions {
				wantCode = http.StatusNoContent
			}
			if rec.Code != wantCode {
				t.Fatalf("%s %s expected %d, got %d", method, origin, wantCode, rec.Code)
			}
			if got := rec.Header().Get("Access-Control-Allow-Origin"); got != origin {
				t.Fatalf("%s %s expected echoed origin %q, got %q", method, origin, origin, got)
			}
			allowHeaders := rec.Header().Get("Access-Control-Allow-Headers")
			if !headerContainsToken(allowHeaders, "Range") {
				t.Fatalf("%s %s expected Range in Access-Control-Allow-Headers, got %q", method, origin, allowHeaders)
			}
			exposeHeaders := rec.Header().Get("Access-Control-Expose-Headers")
			for _, needed := range []string{"Accept-Ranges", "Content-Range", "Content-Length"} {
				if !headerContainsToken(exposeHeaders, needed) {
					t.Fatalf("%s %s expected %s in Access-Control-Expose-Headers, got %q", method, origin, needed, exposeHeaders)
				}
			}
		}
	}
}

func TestStreamTicketCSRFMobileBearerAndWebCookie(t *testing.T) {
	okNext := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	chain := security.CORSMiddleware(security.CORSConfig{
		PublicURL:            "https://drive.example.com",
		EnableMobileAPI:      true,
		MobileAllowedOrigins: []string{"capacitor://localhost", "http://localhost", "https://localhost"},
	})(security.CSRFMiddleware(security.CSRFConfig{
		PublicURL:            "https://drive.example.com",
		CookieSecure:         true,
		EnableMobileAPI:      true,
		MobileAllowedOrigins: []string{"capacitor://localhost", "http://localhost", "https://localhost"},
	})(okNext))

	// Mobile Bearer-only POST /auth/stream-ticket from allowed origins succeeds without CSRF cookie.
	for _, origin := range []string{"http://localhost", "capacitor://localhost"} {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
		req.Header.Set("Origin", origin)
		req.Header.Set("Authorization", "Bearer mobile-access-jwt")
		rec := httptest.NewRecorder()
		chain.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("mobile Bearer stream-ticket from %s expected 200, got %d: %s", origin, rec.Code, rec.Body.String())
		}
	}

	// Web cookie POST /auth/stream-ticket WITH matching Origin + CSRF double-submit succeeds.
	csrfTok := "valid-csrf-token"
	webOK := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
	webOK.Header.Set("Origin", "https://drive.example.com")
	webOK.Header.Set("X-CSRF-Token", csrfTok)
	webOK.AddCookie(&http.Cookie{Name: "__Host-nexdrive_access", Value: "web-jwt"})
	webOK.AddCookie(&http.Cookie{Name: "__Host-nexdrive_csrf", Value: csrfTok})
	webOKRec := httptest.NewRecorder()
	chain.ServeHTTP(webOKRec, webOK)
	if webOKRec.Code != http.StatusOK {
		t.Fatalf("web cookie+CSRF stream-ticket expected 200, got %d: %s", webOKRec.Code, webOKRec.Body.String())
	}

	// Web cookie POST /auth/stream-ticket WITHOUT CSRF token rejected with 403.
	webBad := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
	webBad.Header.Set("Origin", "https://drive.example.com")
	webBad.AddCookie(&http.Cookie{Name: "__Host-nexdrive_access", Value: "web-jwt"})
	webBadRec := httptest.NewRecorder()
	chain.ServeHTTP(webBadRec, webBad)
	if webBadRec.Code != http.StatusForbidden || !strings.Contains(webBadRec.Body.String(), "CSRF_TOKEN_INVALID") {
		t.Fatalf("expected 403 CSRF_TOKEN_INVALID, got %d: %s", webBadRec.Code, webBadRec.Body.String())
	}

	// Evil origin even with Bearer token rejected with 403.
	evilReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
	evilReq.Header.Set("Origin", "https://evil.example")
	evilReq.Header.Set("Authorization", "Bearer mobile-access-jwt")
	evilRec := httptest.NewRecorder()
	chain.ServeHTTP(evilRec, evilReq)
	if evilRec.Code != http.StatusForbidden || !strings.Contains(evilRec.Body.String(), "CSRF_ORIGIN_MISMATCH") {
		t.Fatalf("expected 403 CSRF_ORIGIN_MISMATCH, got %d: %s", evilRec.Code, evilRec.Body.String())
	}
}

func TestPostAuthStreamTicketHandlerAndMFA(t *testing.T) {
	srv, rdb := startMiniRedis(t)
	h := &Handler{RDB: rdb}

	uid := uuid.New()
	sid := uuid.New()

	// Wrap with RequireMFAVerified to verify mandatory MFA gate.
	wrapped := auth.RequireMFAVerified(func(ctx context.Context, u auth.AuthUser) bool {
		return true
	})(http.HandlerFunc(h.PostAuthStreamTicket))

	// Unauthenticated -> 401.
	reqNoAuth := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
	recNoAuth := httptest.NewRecorder()
	wrapped.ServeHTTP(recNoAuth, reqNoAuth)
	if recNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", recNoAuth.Code)
	}

	// Authenticated but MFA not verified -> 403 MFA_REQUIRED.
	reqNoMFA := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
	reqNoMFA = reqNoMFA.WithContext(auth.WithUser(reqNoMFA.Context(), auth.AuthUser{
		ID:          uid,
		SessionID:   sid,
		Role:        "user",
		MFAVerified: false,
	}))
	recNoMFA := httptest.NewRecorder()
	wrapped.ServeHTTP(recNoMFA, reqNoMFA)
	if recNoMFA.Code != http.StatusForbidden || !strings.Contains(recNoMFA.Body.String(), "MFA_REQUIRED") {
		t.Fatalf("expected 403 MFA_REQUIRED, got %d: %s", recNoMFA.Code, recNoMFA.Body.String())
	}

	// Authenticated + MFA verified -> 200 with opaque 32-byte base64url ticket + 300s TTL.
	reqOK := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
	reqOK = reqOK.WithContext(auth.WithUser(reqOK.Context(), auth.AuthUser{
		ID:          uid,
		SessionID:   sid,
		Role:        "user",
		MFAVerified: true,
	}))
	recOK := httptest.NewRecorder()
	wrapped.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recOK.Code, recOK.Body.String())
	}
	if cc := recOK.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", cc)
	}
	var resp models.StreamTicketResponse
	if err := json.Unmarshal(recOK.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.ExpiresIn != 300 {
		t.Fatalf("expected expires_in=300, got %d", resp.ExpiresIn)
	}
	rawBytes, err := base64.RawURLEncoding.DecodeString(resp.Ticket)
	if err != nil || len(rawBytes) != 32 {
		t.Fatalf("expected 32-byte base64url opaque ticket, got len=%d err=%v", len(rawBytes), err)
	}

	key := auth.StreamTicketKeyPrefix + auth.HashToken(resp.Ticket)
	srv.mu.Lock()
	entry, ok := srv.store[key]
	srv.mu.Unlock()
	if !ok {
		t.Fatalf("expected ticket hash stored under %s", key)
	}
	if entry.ttl != 5*time.Minute {
		t.Fatalf("expected Redis TTL 5m, got %v", entry.ttl)
	}
	var payload auth.StreamTicketPayload
	if err := json.Unmarshal([]byte(entry.val), &payload); err != nil {
		t.Fatalf("decode stored payload: %v", err)
	}
	if payload.UserID != uid.String() || payload.SessionID != sid.String() {
		t.Fatalf("unexpected stored payload: %+v", payload)
	}

	// Nil Redis -> 503.
	hNoRedis := &Handler{}
	req503 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/stream-ticket", nil)
	req503 = req503.WithContext(auth.WithUser(req503.Context(), auth.AuthUser{
		ID:          uid,
		SessionID:   sid,
		MFAVerified: true,
	}))
	rec503 := httptest.NewRecorder()
	hNoRedis.PostAuthStreamTicket(rec503, req503)
	if rec503.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when Redis nil, got %d", rec503.Code)
	}
}

func TestRouterStreamTicketRouteScoping(t *testing.T) {
	_, rdb := startMiniRedis(t)
	h := &Handler{
		Cfg: &config.Config{
			PublicURL:            "https://drive.example.com",
			CookieSecure:         true,
			EnableMobileAPI:      true,
			MobileAllowedOrigins: []string{"capacitor://localhost", "http://localhost", "https://localhost"},
		},
		JWT: auth.NewJWTManager("test-secret-key-at-least-32-bytes-long"),
		RDB: rdb,
		Hub: events.NewHub(rdb, nil),
	}
	router := h.Router()

	nodeID := uuid.NewString()
	verID := uuid.NewString()

	// The 4 read-only GET endpoints MUST route through AuthenticateWithStreamTicket (yielding INVALID_TICKET on unknown ticket).
	streamRoutes := []string{
		"/api/v1/nodes/" + nodeID + "/download?ticket=unknown-ticket",
		"/api/v1/nodes/" + nodeID + "/thumbnail?ticket=unknown-ticket",
		"/api/v1/nodes/" + nodeID + "/versions/" + verID + "/download?ticket=unknown-ticket",
		"/api/v1/events?ticket=unknown-ticket",
	}
	for _, path := range streamRoutes {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), "INVALID_TICKET") {
			t.Fatalf("GET %s expected 401 INVALID_TICKET (stream ticket middleware), got %d: %s", path, rec.Code, rec.Body.String())
		}
	}

	// Non-stream routes MUST reject ?ticket= strictly via auth.Authenticate (UNAUTHORIZED, NOT INVALID_TICKET).
	ticket, _, err := auth.IssueStreamTicket(context.Background(), rdb, uuid.New(), uuid.New())
	if err != nil {
		t.Fatalf("IssueStreamTicket: %v", err)
	}
	nonStreamCases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/nodes?ticket=" + ticket},
		{http.MethodGet, "/api/v1/nodes/" + nodeID + "?ticket=" + ticket},
		{http.MethodDelete, "/api/v1/nodes/" + nodeID + "?ticket=" + ticket},
		{http.MethodPost, "/api/v1/auth/stream-ticket?ticket=" + ticket},
	}
	for _, tc := range nonStreamCases {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if tc.method != http.MethodGet {
			req.Header.Set("Origin", "https://drive.example.com")
			req.Header.Set("X-CSRF-Token", "router-test-csrf")
			req.AddCookie(&http.Cookie{Name: "__Host-nexdrive_csrf", Value: "router-test-csrf"})
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), "UNAUTHORIZED") {
			t.Fatalf("%s %s expected 401 UNAUTHORIZED (auth.Authenticate only), got %d: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}
