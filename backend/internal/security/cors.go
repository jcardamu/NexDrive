package security

import (
	"net/http"
	"strings"
)

// CORSConfig defines exact-match CORS behavior for NexDrive web and Capacitor mobile clients.
// Wildcard "*" is never emitted with credentials.
type CORSConfig struct {
	PublicURL            string
	EnableMobileAPI      bool
	MobileAllowedOrigins []string
}

// CORSMiddleware validates the Origin header using exact normalized matching against PublicURL
// and (when EnableMobileAPI is true) MobileAllowedOrigins.
func CORSMiddleware(cfg CORSConfig) func(http.Handler) http.Handler {
	allowed := make(map[string]struct{})
	if pub := normalizeOrigin(cfg.PublicURL); pub != "" {
		allowed[pub] = struct{}{}
	}
	if cfg.EnableMobileAPI {
		for _, raw := range cfg.MobileAllowedOrigins {
			if norm := normalizeOrigin(raw); norm != "" && norm != "*" {
				allowed[norm] = struct{}{}
			}
		}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin != "" {
				norm := normalizeOrigin(origin)
				if norm != "" && !strings.EqualFold(origin, "null") {
					if _, ok := allowed[norm]; ok {
						w.Header().Set("Access-Control-Allow-Origin", origin)
						w.Header().Add("Vary", "Origin")
						w.Header().Set("Access-Control-Allow-Credentials", "true")
						w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
						w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-CSRF-Token, X-MFA-Trust-Token, X-Public-Token, If-None-Match, Range")
						w.Header().Set("Access-Control-Expose-Headers", "ETag, Retry-After, Content-Disposition, Accept-Ranges, Content-Range, Content-Length")
						w.Header().Set("Access-Control-Max-Age", "600")

						if r.Method == http.MethodOptions {
							w.WriteHeader(http.StatusNoContent)
							return
						}
					} else if r.Method == http.MethodOptions {
						w.WriteHeader(http.StatusForbidden)
						return
					}
				} else if r.Method == http.MethodOptions {
					w.WriteHeader(http.StatusForbidden)
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}
