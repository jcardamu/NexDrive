package auth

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

	"github.com/nexdrive/backend/internal/models"
)

type fakeRedisEntry struct {
	val       string
	expiresAt time.Time
}

type fakeRedisServer struct {
	ln     net.Listener
	mu     sync.Mutex
	store  map[string]fakeRedisEntry
	lastPX map[string]time.Duration
}

func startFakeRedis(t *testing.T) (*fakeRedisServer, *redis.Client) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen fake redis: %v", err)
	}
	srv := &fakeRedisServer{
		ln:     ln,
		store:  make(map[string]fakeRedisEntry),
		lastPX: make(map[string]time.Duration),
	}
	go srv.serve()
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

func (s *fakeRedisServer) serve() {
	for {
		conn, err := s.ln.Accept()
		if err != nil {
			return
		}
		go s.handleConn(conn)
	}
}

func (s *fakeRedisServer) handleConn(conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	for {
		args, err := readRESPArray(br)
		if err != nil {
			return
		}
		if len(args) == 0 {
			continue
		}
		cmd := strings.ToUpper(args[0])
		switch cmd {
		case "PING":
			_, _ = conn.Write([]byte("+PONG\r\n"))
		case "SET":
			if len(args) < 3 {
				_, _ = conn.Write([]byte("-ERR wrong number of arguments\r\n"))
				continue
			}
			key, val := args[1], args[2]
			var ttl time.Duration
			for i := 3; i+1 < len(args); i++ {
				opt := strings.ToUpper(args[i])
				n, err := strconv.ParseInt(args[i+1], 10, 64)
				if err != nil {
					continue
				}
				if opt == "EX" {
					ttl = time.Duration(n) * time.Second
					i++
				} else if opt == "PX" {
					ttl = time.Duration(n) * time.Millisecond
					i++
				}
			}
			s.mu.Lock()
			entry := fakeRedisEntry{val: val}
			if ttl > 0 {
				entry.expiresAt = time.Now().Add(ttl)
				s.lastPX[key] = ttl
			}
			s.store[key] = entry
			s.mu.Unlock()
			_, _ = conn.Write([]byte("+OK\r\n"))
		case "GET":
			if len(args) < 2 {
				_, _ = conn.Write([]byte("-ERR wrong number of arguments\r\n"))
				continue
			}
			s.mu.Lock()
			entry, ok := s.store[args[1]]
			if ok && !entry.expiresAt.IsZero() && time.Now().After(entry.expiresAt) {
				delete(s.store, args[1])
				ok = false
			}
			s.mu.Unlock()
			if !ok {
				_, _ = conn.Write([]byte("$-1\r\n"))
				continue
			}
			fmt.Fprintf(conn, "$%d\r\n%s\r\n", len(entry.val), entry.val)
		case "DEL":
			deleted := 0
			s.mu.Lock()
			for _, k := range args[1:] {
				if _, ok := s.store[k]; ok {
					delete(s.store, k)
					deleted++
				}
			}
			s.mu.Unlock()
			fmt.Fprintf(conn, ":%d\r\n", deleted)
		case "QUIT":
			_, _ = conn.Write([]byte("+OK\r\n"))
			return
		default:
			_, _ = fmt.Fprintf(conn, "-ERR unknown command '%s'\r\n", cmd)
		}
	}
}

func readRESPArray(br *bufio.Reader) ([]string, error) {
	line, err := br.ReadString('\n')
	if err != nil {
		return nil, err
	}
	line = strings.TrimRight(line, "\r\n")
	if !strings.HasPrefix(line, "*") {
		return nil, fmt.Errorf("expected array, got %q", line)
	}
	n, err := strconv.Atoi(line[1:])
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, n)
	for i := 0; i < n; i++ {
		hdr, err := br.ReadString('\n')
		if err != nil {
			return nil, err
		}
		hdr = strings.TrimRight(hdr, "\r\n")
		if !strings.HasPrefix(hdr, "$") {
			return nil, fmt.Errorf("expected bulk string, got %q", hdr)
		}
		sz, err := strconv.Atoi(hdr[1:])
		if err != nil {
			return nil, err
		}
		buf := make([]byte, sz+2)
		if _, err := io.ReadFull(br, buf); err != nil {
			return nil, err
		}
		out = append(out, string(buf[:sz]))
	}
	return out, nil
}

func TestStreamTicketIssueAndLookupRedis(t *testing.T) {
	srv, rdb := startFakeRedis(t)
	uid := uuid.New()
	sid := uuid.New()

	ticket, expiresIn, err := IssueStreamTicket(context.Background(), rdb, uid, sid)
	if err != nil {
		t.Fatalf("IssueStreamTicket failed: %v", err)
	}
	if expiresIn != 300 {
		t.Fatalf("expected expiresIn=300, got %d", expiresIn)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(ticket)
	if err != nil || len(decoded) != 32 {
		t.Fatalf("expected 32-byte base64url opaque ticket, got len=%d err=%v", len(decoded), err)
	}

	expectedKey := StreamTicketKeyPrefix + HashToken(ticket)
	srv.mu.Lock()
	entry, ok := srv.store[expectedKey]
	ttl := srv.lastPX[expectedKey]
	_, rawStored := srv.store[StreamTicketKeyPrefix+ticket]
	srv.mu.Unlock()
	if !ok {
		t.Fatalf("expected Redis key %s to exist", expectedKey)
	}
	if rawStored {
		t.Fatal("raw ticket must NEVER be used as Redis key")
	}
	if strings.Contains(entry.val, ticket) {
		t.Fatal("raw ticket must NEVER be stored inside Redis value")
	}
	if ttl != 5*time.Minute {
		t.Fatalf("expected TTL 5m, got %v", ttl)
	}
	var payload StreamTicketPayload
	if err := json.Unmarshal([]byte(entry.val), &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if payload.UserID != uid.String() || payload.SessionID != sid.String() {
		t.Fatalf("unexpected payload: %+v", payload)
	}

	// Lookup succeeds and is reusable for range requests / SSE reconnects.
	for i := 0; i < 2; i++ {
		gotUID, gotSID, err := LookupStreamTicket(context.Background(), rdb, ticket)
		if err != nil || gotUID != uid || gotSID != sid {
			t.Fatalf("lookup #%d failed: uid=%v sid=%v err=%v", i+1, gotUID, gotSID, err)
		}
	}

	// Missing / expired ticket fails cleanly.
	if _, _, err := LookupStreamTicket(context.Background(), rdb, "does-not-exist"); err == nil {
		t.Fatal("expected error for unknown ticket")
	}
	if _, _, err := LookupStreamTicket(context.Background(), rdb, strings.Repeat("a", 300)); err == nil {
		t.Fatal("expected error for oversized ticket")
	}

	// Simulate TTL expiry in Redis.
	srv.mu.Lock()
	expiredEntry := srv.store[expectedKey]
	expiredEntry.expiresAt = time.Now().Add(-time.Second)
	srv.store[expectedKey] = expiredEntry
	srv.mu.Unlock()
	if _, _, err := LookupStreamTicket(context.Background(), rdb, ticket); err == nil {
		t.Fatal("expected error for expired ticket")
	}
}

func TestAuthenticateWithStreamTicketMiddleware(t *testing.T) {
	_, rdb := startFakeRedis(t)
	jwtMgr := NewJWTManager("test-secret-key-at-least-32-bytes-long")
	uid := uuid.New()
	sid := uuid.New()

	ticket, _, err := IssueStreamTicket(context.Background(), rdb, uid, sid)
	if err != nil {
		t.Fatalf("IssueStreamTicket: %v", err)
	}

	sessionRevoked := false
	sessionMFAVerified := true
	validate := func(ctx context.Context, w http.ResponseWriter, gotUID, gotSID uuid.UUID, scope string, idle time.Duration) (AuthUser, bool) {
		if sessionRevoked {
			models.WriteError(w, http.StatusUnauthorized, "SESSION_REVOKED", "Session has been revoked")
			return AuthUser{}, false
		}
		return AuthUser{
			ID:          gotUID,
			SessionID:   gotSID,
			Role:        "user",
			MFAVerified: sessionMFAVerified,
			Scope:       scope,
		}, true
	}

	mw := authenticateWithStreamTicketUsing(
		jwtMgr,
		func(ctx context.Context, raw string) (uuid.UUID, uuid.UUID, error) {
			return LookupStreamTicket(ctx, rdb, raw)
		},
		validate,
		6*time.Hour,
	)
	mfaMW := RequireMFAVerified(func(ctx context.Context, u AuthUser) bool { return true })
	handler := mw(mfaMW(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, ok := UserFromContext(r.Context())
		if !ok {
			t.Fatal("expected AuthUser in context")
		}
		if u.ID != uid || u.SessionID != sid || u.Scope != StreamTicketScope {
			t.Fatalf("unexpected context user: %+v", u)
		}
		w.WriteHeader(http.StatusOK)
	})))

	// 1. Valid GET ?ticket= passes.
	reqOK := httptest.NewRequest(http.MethodGet, "/api/v1/nodes/"+uuid.NewString()+"/download?ticket="+ticket, nil)
	recOK := httptest.NewRecorder()
	handler.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid GET ticket, got %d: %s", recOK.Code, recOK.Body.String())
	}

	// 2. Non-GET methods strictly rejected with 401 even with valid ticket.
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead} {
		req := httptest.NewRequest(method, "/api/v1/nodes/"+uuid.NewString()+"/download?ticket="+ticket, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 for %s with ticket, got %d: %s", method, rec.Code, rec.Body.String())
		}
	}

	// 3. Invalid Bearer header MUST NOT fall back to a valid ?ticket=.
	reqBadBearer := httptest.NewRequest(http.MethodGet, "/api/v1/events?ticket="+ticket, nil)
	reqBadBearer.Header.Set("Authorization", "Bearer invalid-jwt")
	recBadBearer := httptest.NewRecorder()
	handler.ServeHTTP(recBadBearer, reqBadBearer)
	if recBadBearer.Code != http.StatusUnauthorized || !strings.Contains(recBadBearer.Body.String(), "INVALID_TOKEN") {
		t.Fatalf("expected 401 INVALID_TOKEN when Bearer header present, got %d: %s", recBadBearer.Code, recBadBearer.Body.String())
	}

	// 4. Invalid auth cookie MUST NOT fall back to a valid ?ticket=.
	reqBadCookie := httptest.NewRequest(http.MethodGet, "/api/v1/events?ticket="+ticket, nil)
	reqBadCookie.AddCookie(&http.Cookie{Name: AccessCookieName, Value: "expired-jwt"})
	recBadCookie := httptest.NewRecorder()
	handler.ServeHTTP(recBadCookie, reqBadCookie)
	if recBadCookie.Code != http.StatusUnauthorized || !strings.Contains(recBadCookie.Body.String(), "INVALID_TOKEN") {
		t.Fatalf("expected 401 INVALID_TOKEN when auth cookie present, got %d: %s", recBadCookie.Code, recBadCookie.Body.String())
	}

	// 5. Unknown ticket -> 401 INVALID_TICKET.
	reqMiss := httptest.NewRequest(http.MethodGet, "/api/v1/events?ticket=unknown-ticket", nil)
	recMiss := httptest.NewRecorder()
	handler.ServeHTTP(recMiss, reqMiss)
	if recMiss.Code != http.StatusUnauthorized || !strings.Contains(recMiss.Body.String(), "INVALID_TICKET") {
		t.Fatalf("expected 401 INVALID_TICKET for unknown ticket, got %d: %s", recMiss.Code, recMiss.Body.String())
	}

	// 6. Mandatory MFA blocks unverified session even with valid ticket.
	sessionMFAVerified = false
	reqNoMFA := httptest.NewRequest(http.MethodGet, "/api/v1/events?ticket="+ticket, nil)
	recNoMFA := httptest.NewRecorder()
	handler.ServeHTTP(recNoMFA, reqNoMFA)
	if recNoMFA.Code != http.StatusForbidden || !strings.Contains(recNoMFA.Body.String(), "MFA_REQUIRED") {
		t.Fatalf("expected 403 MFA_REQUIRED for unverified ticket session, got %d: %s", recNoMFA.Code, recNoMFA.Body.String())
	}
	sessionMFAVerified = true

	// 7. Revoking session in DB immediately invalidates active stream ticket.
	sessionRevoked = true
	reqRevoked := httptest.NewRequest(http.MethodGet, "/api/v1/events?ticket="+ticket, nil)
	recRevoked := httptest.NewRecorder()
	handler.ServeHTTP(recRevoked, reqRevoked)
	if recRevoked.Code != http.StatusUnauthorized || !strings.Contains(recRevoked.Body.String(), "SESSION_REVOKED") {
		t.Fatalf("expected 401 SESSION_REVOKED for revoked session ticket, got %d: %s", recRevoked.Code, recRevoked.Body.String())
	}
}
