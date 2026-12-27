package security

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"net/http"
	"net/url"
	"strings"

	"github.com/nexdrive/backend/internal/models"
)

const (
	csrfCookieHTTP  = "nexdrive_csrf"
	csrfCookieHTTPS = "__Host-nexdrive_csrf"
)

var authCookieNames = []string{
	"nexdrive_access",
	"__Host-nexdrive_access",
	"nexdrive_refresh",
	"__Host-nexdrive_refresh",
	"nexdrive_pub",
	"__Host-nexdrive_pub",
}

// CSRFConfig configures Origin/Referer checking and CSRF double-submit cookies.
type CSRFConfig struct {
	PublicURL            string
	CookieSecure         bool
	EnableMobileAPI      bool
	MobileAllowedOrigins []string
}

// GenerateCSRFToken returns a 32-byte base64url CSPRNG token.
func GenerateCSRFToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// CSRFMiddleware enforces Origin/Referer verification against PublicURL (when present)
// and Double-Submit Cookie (nexdrive_csrf / __Host-nexdrive_csrf == X-CSRF-Token)
// on unsafe methods (POST, PUT, PATCH, DELETE):
//   - Allows pure "Authorization: Bearer <token>" requests when NO auth cookies are attached.
//   - Exempts bootstrap/pre-session paths from pre-existing CSRF cookie check:
//     /api/v1/setup, /api/v1/auth/login, /api/v1/auth/register,
//     /api/v1/auth/2fa/verify, /api/v1/public/{token}/verify
//     (Origin/Referer check still applies if Origin/Referer header is present on those routes).
//   - Issues/refreshes a CSRF cookie if missing on safe GET requests or via GET /api/v1/auth/csrf.
func CSRFMiddleware(cfg CSRFConfig) func(http.Handler) http.Handler {
	expectedOrigin := normalizeOrigin(cfg.PublicURL)
	cookieName := csrfCookieName(cfg.CookieSecure)
	mobileOrigins := make(map[string]struct{})
	if cfg.EnableMobileAPI {
		for _, raw := range cfg.MobileAllowedOrigins {
			if norm := normalizeOrigin(raw); norm != "" && norm != "*" {
				mobileOrigins[norm] = struct{}{}
			}
		}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isSafeMethod(r.Method) {
				if readCSRFCookie(r, cfg.CookieSecure) == "" {
					if tok, err := GenerateCSRFToken(); err == nil {
						setCSRFCookie(w, cookieName, tok, cfg.CookieSecure)
						// Attach to request so downstream handlers (e.g. GET /auth/csrf) see the same token.
						r.AddCookie(&http.Cookie{Name: cookieName, Value: tok})
					}
				}
				next.ServeHTTP(w, r)
				return
			}

			// Server-to-server WOPI endpoints are authenticated strictly by HS256 WOPI access_token.
			if isWOPIPath(r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}

			// Allow pure Authorization: Bearer requests when NO auth cookies are attached,
			// strictly when Origin is empty or matches PublicURL / allowed mobile origins.
			if hasBearerAuthorization(r) && !hasAnyAuthCookie(r) {
				if !validateRequestOriginWithMobile(r, expectedOrigin, mobileOrigins) {
					models.WriteError(w, http.StatusForbidden, "CSRF_ORIGIN_MISMATCH", "Origin or Referer header does not match allowed origin")
					return
				}
				next.ServeHTTP(w, r)
				return
			}

			// Allow cookie-less mobile JSON refresh/logout when mobile API is enabled,
			// strictly validating Origin/Referer against PublicURL + MobileAllowedOrigins.
			// Requests carrying any auth cookie keep full strict double-submit CSRF checks.
			if cfg.EnableMobileAPI && isMobileCookieLessAuthPath(r.URL.Path) && !hasAnyAuthCookie(r) {
				if !validateRequestOriginWithMobile(r, expectedOrigin, mobileOrigins) {
					models.WriteError(w, http.StatusForbidden, "CSRF_ORIGIN_MISMATCH", "Origin or Referer header does not match allowed origin")
					return
				}
				next.ServeHTTP(w, r)
				return
			}

			// Verify Origin or Referer against PublicURL (or explicit mobile origins on bootstrap paths when enabled).
			if isCSRFBootstrapPath(r.URL.Path) {
				if !validateRequestOriginWithMobile(r, expectedOrigin, mobileOrigins) {
					models.WriteError(w, http.StatusForbidden, "CSRF_ORIGIN_MISMATCH", "Origin or Referer header does not match allowed origin")
					return
				}
				next.ServeHTTP(w, r)
				return
			}

			if !validateRequestOrigin(r, expectedOrigin) {
				models.WriteError(w, http.StatusForbidden, "CSRF_ORIGIN_MISMATCH", "Origin or Referer header does not match allowed origin")
				return
			}

			cookieTok := readCSRFCookie(r, cfg.CookieSecure)
			headerTok := strings.TrimSpace(r.Header.Get("X-CSRF-Token"))
			if cookieTok == "" || headerTok == "" || subtle.ConstantTimeCompare([]byte(cookieTok), []byte(headerTok)) != 1 {
				models.WriteError(w, http.StatusForbidden, "CSRF_TOKEN_INVALID", "Missing or invalid CSRF token")
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}

func csrfCookieName(secure bool) string {
	if secure {
		return csrfCookieHTTPS
	}
	return csrfCookieHTTP
}

func readCSRFCookie(r *http.Request, secure bool) string {
	primary := csrfCookieName(secure)
	if c, err := r.Cookie(primary); err == nil && strings.TrimSpace(c.Value) != "" {
		return strings.TrimSpace(c.Value)
	}
	fallback := csrfCookieHTTP
	if !secure {
		fallback = csrfCookieHTTPS
	}
	if c, err := r.Cookie(fallback); err == nil && strings.TrimSpace(c.Value) != "" {
		return strings.TrimSpace(c.Value)
	}
	return ""
}

func setCSRFCookie(w http.ResponseWriter, name, value string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		MaxAge:   86400 * 7,
		HttpOnly: false,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

func isSafeMethod(method string) bool {
	switch strings.ToUpper(strings.TrimSpace(method)) {
	case http.MethodGet, http.MethodHead, http.MethodOptions, http.MethodTrace:
		return true
	default:
		return false
	}
}

func hasBearerAuthorization(r *http.Request) bool {
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	return len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ")
}

func hasAnyAuthCookie(r *http.Request) bool {
	for _, name := range authCookieNames {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return true
		}
	}
	return false
}

func isWOPIPath(reqPath string) bool {
	p := strings.TrimSpace(reqPath)
	return strings.HasPrefix(p, "/api/v1/wopi/")
}

func isMobileCookieLessAuthPath(reqPath string) bool {
	p := strings.TrimSuffix(strings.TrimSpace(reqPath), "/")
	return p == "/api/v1/auth/refresh" || p == "/api/v1/auth/logout"
}

func isCSRFBootstrapPath(reqPath string) bool {
	p := strings.TrimSuffix(strings.TrimSpace(reqPath), "/")
	switch p {
	case "/api/v1/setup",
		"/api/v1/auth/login",
		"/api/v1/auth/register",
		"/api/v1/auth/2fa/verify",
		"/api/v1/auth/biometric/login",
		"/api/v1/auth/oauth/exchange",
		"/api/v1/auth/qr/init",
		"/api/v1/auth/qr/exchange",
		"/api/v1/auth/password/forgot",
		"/api/v1/auth/password/reset",
		"/api/v1/office/callback":
		return true
	}
	// Match /api/v1/public/{token}/verify
	const prefix = "/api/v1/public/"
	const suffix = "/verify"
	if strings.HasPrefix(p, prefix) && strings.HasSuffix(p, suffix) {
		rest := strings.TrimSuffix(strings.TrimPrefix(p, prefix), suffix)
		return rest != "" && !strings.Contains(rest, "/")
	}
	return false
}

func validateRequestOriginWithMobile(r *http.Request, expectedPublicOrigin string, mobileOrigins map[string]struct{}) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" {
		if strings.EqualFold(origin, "null") {
			return false
		}
		got := normalizeOrigin(origin)
		if got == "" {
			return false
		}
		if originMatchesAllowed(r, got, expectedPublicOrigin) {
			return true
		}
		_, ok := mobileOrigins[got]
		return ok
	}

	referer := strings.TrimSpace(r.Header.Get("Referer"))
	if referer != "" {
		got := normalizeOrigin(referer)
		if got == "" {
			return false
		}
		if originMatchesAllowed(r, got, expectedPublicOrigin) {
			return true
		}
		_, ok := mobileOrigins[got]
		return ok
	}
	return true
}

func validateRequestOrigin(r *http.Request, expectedPublicOrigin string) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" {
		if strings.EqualFold(origin, "null") {
			return false
		}
		got := normalizeOrigin(origin)
		if got == "" {
			return false
		}
		return originMatchesAllowed(r, got, expectedPublicOrigin)
	}

	referer := strings.TrimSpace(r.Header.Get("Referer"))
	if referer != "" {
		got := normalizeOrigin(referer)
		if got == "" {
			return false
		}
		return originMatchesAllowed(r, got, expectedPublicOrigin)
	}

	return true
}

func originMatchesAllowed(r *http.Request, gotOrigin, expectedPublicOrigin string) bool {
	if expectedPublicOrigin != "" && gotOrigin == expectedPublicOrigin {
		return true
	}
	if r.Host != "" {
		scheme := "http"
		fwdProto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
		if idx := strings.IndexByte(fwdProto, ','); idx >= 0 {
			fwdProto = strings.TrimSpace(fwdProto[:idx])
		}
		if r.TLS != nil || strings.EqualFold(fwdProto, "https") {
			scheme = "https"
		}
		reqOrigin := normalizeOrigin(scheme + "://" + strings.TrimSpace(r.Host))
		if reqOrigin != "" && gotOrigin == reqOrigin {
			return true
		}
	}
	return false
}

func normalizeOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Host)
	if scheme == "http" {
		host = strings.TrimSuffix(host, ":80")
	} else if scheme == "https" {
		host = strings.TrimSuffix(host, ":443")
	}
	return scheme + "://" + host
}
