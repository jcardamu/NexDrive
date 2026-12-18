package auth

import (
	"net/http"
	"strings"
)

const (
	AccessCookieName  = "nexdrive_access"
	RefreshCookieName = "nexdrive_refresh"
	PublicCookieName  = "nexdrive_pub"
	CSRFCookieName    = "nexdrive_csrf"

	HostAccessCookieName  = "__Host-nexdrive_access"
	HostRefreshCookieName = "__Host-nexdrive_refresh"
	HostPublicCookieName  = "__Host-nexdrive_pub"
	HostCSRFCookieName    = "__Host-nexdrive_csrf"
)

func AccessCookieNameFor(secure bool) string {
	if secure {
		return HostAccessCookieName
	}
	return AccessCookieName
}

func RefreshCookieNameFor(secure bool) string {
	if secure {
		return HostRefreshCookieName
	}
	return RefreshCookieName
}

func PublicCookieNameFor(secure bool) string {
	if secure {
		return HostPublicCookieName
	}
	return PublicCookieName
}

func CSRFCookieNameFor(secure bool) string {
	if secure {
		return HostCSRFCookieName
	}
	return CSRFCookieName
}

// ExtractRefreshToken reads the refresh token cookie from either __Host- or standard variant.
func ExtractRefreshToken(r *http.Request) string {
	for _, name := range []string{HostRefreshCookieName, RefreshCookieName} {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return strings.TrimSpace(c.Value)
		}
	}
	return ""
}

// SetAuthCookies writes HttpOnly SameSite=Lax access and refresh cookies.
// In secure (HTTPS) mode, uses __Host- prefix with Path=/ and no Domain.
func SetAuthCookies(w http.ResponseWriter, accessToken, refreshToken string, secure bool, refreshMaxAgeSeconds ...int) {
	accessPath := "/api"
	refreshPath := "/api/v1/auth"
	if secure {
		accessPath = "/"
		refreshPath = "/"
	}
	refreshMaxAge := int(RefreshTokenTTL.Seconds())
	if len(refreshMaxAgeSeconds) > 0 && refreshMaxAgeSeconds[0] > 0 {
		refreshMaxAge = refreshMaxAgeSeconds[0]
	}

	http.SetCookie(w, &http.Cookie{
		Name:     AccessCookieNameFor(secure),
		Value:    accessToken,
		Path:     accessPath,
		MaxAge:   int(AccessTokenTTL.Seconds()),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     RefreshCookieNameFor(secure),
		Value:    refreshToken,
		Path:     refreshPath,
		MaxAge:   refreshMaxAge,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// SetCSRFCookie writes the non-HttpOnly double-submit CSRF cookie readable by the frontend SPA.
func SetCSRFCookie(w http.ResponseWriter, token string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     CSRFCookieNameFor(secure),
		Value:    token,
		Path:     "/",
		MaxAge:   86400,
		HttpOnly: false,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// ClearAuthCookies expires both standard and __Host- access and refresh cookies.
func ClearAuthCookies(w http.ResponseWriter, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     AccessCookieName,
		Value:    "",
		Path:     "/api",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     RefreshCookieName,
		Value:    "",
		Path:     "/api/v1/auth",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
	if secure {
		http.SetCookie(w, &http.Cookie{
			Name:     HostAccessCookieName,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
		http.SetCookie(w, &http.Cookie{
			Name:     HostRefreshCookieName,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
	}
}

// SetPublicCookie writes the HttpOnly SameSite=Lax cookie for unlocked public links.
func SetPublicCookie(w http.ResponseWriter, publicToken string, secure bool) {
	path := "/api/v1/public"
	if secure {
		path = "/"
	}
	http.SetCookie(w, &http.Cookie{
		Name:     PublicCookieNameFor(secure),
		Value:    publicToken,
		Path:     path,
		MaxAge:   int(PublicTokenTTL.Seconds()),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}
