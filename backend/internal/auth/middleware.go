package auth

import (
	"context"
	"net"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/models"
)

type contextKey int

const userContextKey contextKey = 1

// AuthUser represents the authenticated user stored in request context.
type AuthUser struct {
	ID    uuid.UUID
	Email string
	Name  string
	Role  string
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
	if c, err := r.Cookie(AccessCookieName); err == nil && strings.TrimSpace(c.Value) != "" {
		return strings.TrimSpace(c.Value)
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
	if c, err := r.Cookie(PublicCookieName); err == nil && strings.TrimSpace(c.Value) != "" {
		return strings.TrimSpace(c.Value)
	}
	return ""
}

// Authenticate validates the access token and confirms the user is active in PostgreSQL.
func Authenticate(jwtMgr *JWTManager, pool *pgxpool.Pool) func(http.Handler) http.Handler {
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

			var u AuthUser
			var isActive bool
			err = pool.QueryRow(r.Context(), `
				SELECT id, email, name, role, is_active
				FROM users
				WHERE id = $1
			`, uid).Scan(&u.ID, &u.Email, &u.Name, &u.Role, &isActive)
			if err != nil || !isActive {
				models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "User account is inactive or does not exist")
				return
			}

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

// ClientIP extracts the real client IP while honoring X-Forwarded-For / X-Real-IP only from trusted proxies.
func ClientIP(r *http.Request, trustedProxies []*net.IPNet) string {
	remoteIP := parseRemoteIP(r.RemoteAddr)
	if remoteIP == nil {
		return r.RemoteAddr
	}
	if !isTrusted(remoteIP, trustedProxies) {
		return remoteIP.String()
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
