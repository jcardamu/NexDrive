package auth

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/models"
)

const (
	// StreamTicketTTL is the lifetime of a short-lived opaque stream ticket.
	StreamTicketTTL = 5 * time.Minute
	// StreamTicketKeyPrefix is the Redis key namespace holding SHA-256 hashes of active stream tickets.
	StreamTicketKeyPrefix = "nexdrive:stream_ticket:"
	// StreamTicketScope marks request contexts authenticated via a scoped ?ticket= query parameter.
	StreamTicketScope  = "stream_ticket"
	maxStreamTicketLen = 256
)

var (
	// ErrInvalidStreamTicket is returned when a stream ticket is missing, malformed, expired, or not found.
	ErrInvalidStreamTicket = errors.New("invalid or expired stream ticket")
)

// StreamTicketPayload is the JSON value stored in Redis under nexdrive:stream_ticket:<sha256>.
type StreamTicketPayload struct {
	UserID    string `json:"user_id"`
	SessionID string `json:"session_id"`
}

// GenerateStreamTicket generates a 32-byte CSPRNG base64url opaque ticket and its SHA-256 hex digest.
func GenerateStreamTicket() (raw string, sha256Hex string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate stream ticket: %w", err)
	}
	raw = base64.RawURLEncoding.EncodeToString(buf)
	return raw, HashToken(raw), nil
}

// IssueStreamTicket generates a new opaque stream ticket and stores only its SHA-256 hash in Redis
// with TTL StreamTicketTTL (5 minutes).
func IssueStreamTicket(ctx context.Context, rdb *redis.Client, userID, sessionID uuid.UUID) (rawTicket string, expiresIn int, err error) {
	if rdb == nil {
		return "", 0, errors.New("redis client unavailable")
	}
	if userID == uuid.Nil || sessionID == uuid.Nil {
		return "", 0, errors.New("user_id and session_id are required")
	}
	raw, hash, err := GenerateStreamTicket()
	if err != nil {
		return "", 0, err
	}
	payload, err := json.Marshal(StreamTicketPayload{
		UserID:    userID.String(),
		SessionID: sessionID.String(),
	})
	if err != nil {
		return "", 0, fmt.Errorf("marshal stream ticket: %w", err)
	}
	if err := rdb.Set(ctx, StreamTicketKeyPrefix+hash, payload, StreamTicketTTL).Err(); err != nil {
		return "", 0, fmt.Errorf("store stream ticket: %w", err)
	}
	return raw, int(StreamTicketTTL / time.Second), nil
}

// LookupStreamTicket resolves an opaque stream ticket from Redis by its SHA-256 digest.
// Tickets remain reusable until TTL expiry (5m) or backing session revocation so range requests
// and SSE reconnects work seamlessly without putting JWTs in URLs.
func LookupStreamTicket(ctx context.Context, rdb *redis.Client, rawTicket string) (userID uuid.UUID, sessionID uuid.UUID, err error) {
	ticket := strings.TrimSpace(rawTicket)
	if ticket == "" || len(ticket) > maxStreamTicketLen || strings.ContainsAny(ticket, " \t\r\n") {
		return uuid.Nil, uuid.Nil, ErrInvalidStreamTicket
	}
	if rdb == nil {
		return uuid.Nil, uuid.Nil, ErrInvalidStreamTicket
	}
	raw, err := rdb.Get(ctx, StreamTicketKeyPrefix+HashToken(ticket)).Result()
	if err != nil {
		return uuid.Nil, uuid.Nil, ErrInvalidStreamTicket
	}
	var payload StreamTicketPayload
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		return uuid.Nil, uuid.Nil, ErrInvalidStreamTicket
	}
	uid, err := uuid.Parse(payload.UserID)
	if err != nil || uid == uuid.Nil {
		return uuid.Nil, uuid.Nil, ErrInvalidStreamTicket
	}
	sid, err := uuid.Parse(payload.SessionID)
	if err != nil || sid == uuid.Nil {
		return uuid.Nil, uuid.Nil, ErrInvalidStreamTicket
	}
	return uid, sid, nil
}

type ticketLookupFunc func(ctx context.Context, rawTicket string) (uuid.UUID, uuid.UUID, error)
type sessionValidatorFunc func(ctx context.Context, w http.ResponseWriter, uid, sid uuid.UUID, scope string, idle time.Duration) (AuthUser, bool)

// AuthenticateWithStreamTicket validates either a standard Bearer/cookie access token (via Authenticate's
// exact session check) OR, strictly on HTTP GET requests with no Bearer header or auth cookie present,
// a short-lived opaque ?ticket= stored by SHA-256 hash in Redis. Both paths run the exact same
// PostgreSQL user_sessions validation so logout or session revocation immediately invalidates tickets.
func AuthenticateWithStreamTicket(jwtMgr *JWTManager, pool *pgxpool.Pool, rdb *redis.Client, idleTimeout ...time.Duration) func(http.Handler) http.Handler {
	idle := resolveIdleTimeout(idleTimeout)
	return authenticateWithStreamTicketUsing(
		jwtMgr,
		func(ctx context.Context, rawTicket string) (uuid.UUID, uuid.UUID, error) {
			return LookupStreamTicket(ctx, rdb, rawTicket)
		},
		func(ctx context.Context, w http.ResponseWriter, uid, sid uuid.UUID, scope string, idle time.Duration) (AuthUser, bool) {
			return validateSession(ctx, w, pool, uid, sid, scope, idle)
		},
		idle,
	)
}

func authenticateWithStreamTicketUsing(
	jwtMgr *JWTManager,
	lookupTicket ticketLookupFunc,
	validateSess sessionValidatorFunc,
	idle time.Duration,
) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw := ExtractAccessToken(r)
			if raw != "" {
				uid, sid, scope, ok := parseAccessTokenIdentity(w, jwtMgr, raw)
				if !ok {
					return
				}
				u, ok := validateSess(r.Context(), w, uid, sid, scope, idle)
				if !ok {
					return
				}
				next.ServeHTTP(w, r.WithContext(WithUser(r.Context(), u)))
				return
			}

			// Stream tickets are strictly limited to GET requests with no Bearer/cookie auth present.
			if r.Method != http.MethodGet {
				models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required")
				return
			}
			ticket := strings.TrimSpace(r.URL.Query().Get("ticket"))
			if ticket == "" {
				models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required")
				return
			}
			uid, sid, err := lookupTicket(r.Context(), ticket)
			if err != nil {
				models.WriteError(w, http.StatusUnauthorized, "INVALID_TICKET", "Invalid or expired stream ticket")
				return
			}
			u, ok := validateSess(r.Context(), w, uid, sid, StreamTicketScope, idle)
			if !ok {
				return
			}
			next.ServeHTTP(w, r.WithContext(WithUser(r.Context(), u)))
		})
	}
}
