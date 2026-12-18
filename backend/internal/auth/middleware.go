package auth

import (
	"context"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/models"
)

type contextKey int

const userContextKey contextKey = 1

const defaultSessionIdleTimeout = 6 * time.Hour

// AuthUser represents the authenticated user stored in request context.
type AuthUser struct {
	ID        uuid.UUID
	SessionID uuid.UUID
	Email     string
	Name      string
	Role      string
}

// WithUser attaches AuthUser to context.
func WithUser(ctx context.Context, u AuthUser) context.Context {
	return context.WithValue(ctx, userContextKey, u)
}

// UserFromContext extracts AuthUser from context.
func UserFromContext(ctx context.Context) (AuthUser, bool) {
	u, ok := ctx.Value(userContextKey).(AuthUser)
	return u, ok
}

// ExtractAccessToken returns the Bearer token from Authorization header or nexdrive_access cookie.
func ExtractAccessToken(r *http.Request) string {
	if authz := strings.TrimSpace(r.Header.Get("Authorization")); authz != "" {
		if len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ") {
			return strings.TrimSpace(authz[7:])
		}
	}
	for _, name := range []string{HostAccessCookieName, AccessCookieName} {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return strings.TrimSpace(c.Value)
		}
	}
	return ""
}

// ExtractPublicToken returns the public token from X-Public-Token, Bearer header, or nexdrive_pub cookie.
func ExtractPublicToken(r *http.Request) string {
	if tok := strings.TrimSpace(r.Header.Get("X-Public-Token")); tok != "" {
		return tok
	}
	if authz := strings.TrimSpace(r.Header.Get("Authorization")); authz != "" {
		if len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ") {
			return strings.TrimSpace(authz[7:])
		}
	}
	for _, name := range []string{HostPublicCookieName, PublicCookieName} {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return strings.TrimSpace(c.Value)
		}
	}
	return ""
}

// Authenticate validates the access token and confirms the user and session are active and unexpired in PostgreSQL.
func Authenticate(jwtMgr *JWTManager, pool *pgxpool.Pool, idleTimeout ...time.Duration) func(http.Handler) http.Handler {
	idle := defaultSessionIdleTimeout
	if len(idleTimeout) > 0 && idleTimeout[0] > 0 {
		idle = idleTimeout[0]
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw := ExtractAccessToken(r)
			if raw == "" {
				models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required")
				return
			}
			claims, err := jwtMgr.ParseAccessToken(raw)
			if err != nil {
				models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid or expired access token")
				return
			}
			uid, err := uuid.Parse(claims.Subject)
			if err != nil {
				models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid token subject")
				return
			}
			sid, err := uuid.Parse(claims.SessionID)
			if err != nil || sid == uuid.Nil {
				models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Missing or invalid session identifier")
				return
			}

			var u AuthUser
			var isActive bool
			var revokedAt *time.Time
			var absExpiresAt, lastActiveAt time.Time
			err = pool.QueryRow(r.Context(), `
				SELECT u.id, u.email, u.name, u.role, u.is_active,
				       s.revoked_at, s.absolute_expires_at, s.last_active_at
				FROM users u
				JOIN user_sessions s ON s.user_id = u.id
				WHERE u.id = $1 AND s.id = $2
			`, uid, sid).Scan(
				&u.ID, &u.Email, &u.Name, &u.Role, &isActive,
				&revokedAt, &absExpiresAt, &lastActiveAt,
			)
			if err != nil || !isActive {
				models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "User account is inactive or session does not exist")
				return
			}
			if revokedAt != nil {
				models.WriteError(w, http.StatusUnauthorized, "SESSION_REVOKED", "Session has been revoked")
				return
			}

			now := time.Now().UTC()
			if !absExpiresAt.After(now) || !lastActiveAt.Add(idle).After(now) {
				_, _ = pool.Exec(r.Context(), `
					UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL
				`, sid)
				_, _ = pool.Exec(r.Context(), `
					UPDATE refresh_tokens SET revoked_at = NOW() WHERE session_id = $1 AND revoked_at IS NULL
				`, sid)
				models.WriteError(w, http.StatusUnauthorized, "SESSION_EXPIRED", "Session has expired; please log in again")
				return
			}

			// Throttle last_active_at updates to at most once per 60 seconds per session.
			if now.Sub(lastActiveAt) >= 60*time.Second {
				_, _ = pool.Exec(r.Context(), `
					UPDATE user_sessions SET last_active_at = NOW() WHERE id = $1 AND revoked_at IS NULL
				`, sid)
			}

			u.SessionID = sid
			next.ServeHTTP(w, r.WithContext(WithUser(r.Context(), u)))
		})
	}
}

// RequireAdmin ensures the authenticated user has role == "admin".
func RequireAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, ok := UserFromContext(r.Context())
		if !ok {
			models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required")
			return
		}
		if u.Role != "admin" {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Administrator privileges required")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// ClientIP extracts the real client IP while honoring CF-Connecting-IP, X-Forwarded-For, and X-Real-IP only from trusted proxies.
func ClientIP(r *http.Request, trustedProxies []*net.IPNet) string {
	remoteIP := parseRemoteIP(r.RemoteAddr)
	if remoteIP == nil {
		return r.RemoteAddr
	}
	if !isTrusted(remoteIP, trustedProxies) {
		return remoteIP.String()
	}

	if cfIP := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cfIP != "" {
		if ip := net.ParseIP(cfIP); ip != nil {
			return ip.String()
		}
	}

	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		for i := len(parts) - 1; i >= 0; i-- {
			candidate := net.ParseIP(strings.TrimSpace(parts[i]))
			if candidate == nil {
				continue
			}
			if !isTrusted(candidate, trustedProxies) {
				return candidate.String()
			}
		}
		if first := net.ParseIP(strings.TrimSpace(parts[0])); first != nil {
			return first.String()
		}
	}

	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		if ip := net.ParseIP(xri); ip != nil {
			return ip.String()
		}
	}

	return remoteIP.String()
}

func parseRemoteIP(remoteAddr string) net.IP {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err == nil {
		return net.ParseIP(host)
	}
	return net.ParseIP(strings.TrimSpace(remoteAddr))
}

func isTrusted(ip net.IP, nets []*net.IPNet) bool {
	for _, n := range nets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}
