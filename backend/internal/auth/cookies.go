package auth

import (
	"net/http"
	"strings"
	"time"
)

const (
	AccessCookieName    = "nexdrive_access"
	RefreshCookieName   = "nexdrive_refresh"
	PublicCookieName    = "nexdrive_pub"
	CSRFCookieName      = "nexdrive_csrf"
	BrowserIDCookieName = "nexdrive_browser_id"
	QRInitCookieName    = "nexdrive_qr_init"
	MFATrustCookieName  = "nexdrive_mfa_trust"

	HostAccessCookieName    = "__Host-nexdrive_access"
	HostRefreshCookieName   = "__Host-nexdrive_refresh"
	HostPublicCookieName    = "__Host-nexdrive_pub"
	HostCSRFCookieName      = "__Host-nexdrive_csrf"
	HostBrowserIDCookieName = "__Host-nexdrive_browser_id"
	HostQRInitCookieName    = "__Host-nexdrive_qr_init"
	HostMFATrustCookieName  = "__Host-nexdrive_mfa_trust"

	MFATrustHeaderName = "X-MFA-Trust-Token"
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

func BrowserIDCookieNameFor(secure bool) string {
	if secure {
		return HostBrowserIDCookieName
	}
	return BrowserIDCookieName
}

func QRInitCookieNameFor(secure bool) string {
	if secure {
		return HostQRInitCookieName
	}
	return QRInitCookieName
}

func MFATrustCookieNameFor(secure bool) string {
	if secure {
		return HostMFATrustCookieName
	}
	return MFATrustCookieName
}

// ExtractMFATrustToken extracts the trusted MFA device token from the X-MFA-Trust-Token header,
// optional JSON body token, or the HttpOnly nexdrive_mfa_trust / __Host-nexdrive_mfa_trust cookie.
func ExtractMFATrustToken(r *http.Request, bodyToken ...string) string {
	if r != nil {
		if hdr := strings.TrimSpace(r.Header.Get(MFATrustHeaderName)); hdr != "" {
			return hdr
		}
	}
	for _, bt := range bodyToken {
		if trimmed := strings.TrimSpace(bt); trimmed != "" {
			return trimmed
		}
	}
	if r != nil {
		for _, name := range []string{HostMFATrustCookieName, MFATrustCookieName} {
			if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
				return strings.TrimSpace(c.Value)
			}
		}
	}
	return ""
}

// SetMFATrustCookie writes the HttpOnly SameSite=Lax trusted MFA device cookie.
// It is intentionally NOT cleared by ClearAuthCookies on normal logout.
func SetMFATrustCookie(w http.ResponseWriter, token string, secure bool, maxAgeSeconds int) {
	if maxAgeSeconds <= 0 {
		return
	}
	path := "/api/v1/auth"
	if secure {
		path = "/"
	}
	http.SetCookie(w, &http.Cookie{
		Name:     MFATrustCookieNameFor(secure),
		Value:    token,
		Path:     path,
		MaxAge:   maxAgeSeconds,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// ClearMFATrustCookie expires both standard and __Host- trusted MFA device cookies.
// Only call this when revoking/rotating/disabling 2FA, resetting password, or revoking the trusted device.
func ClearMFATrustCookie(w http.ResponseWriter, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     MFATrustCookieName,
		Value:    "",
		Path:     "/api/v1/auth",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
	if secure {
		http.SetCookie(w, &http.Cookie{
			Name:     HostMFATrustCookieName,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
	}
}

// ExtractBrowserID reads the opaque browser slot identity cookie from either variant.
func ExtractBrowserID(r *http.Request) string {
	for _, name := range []string{HostBrowserIDCookieName, BrowserIDCookieName} {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return strings.TrimSpace(c.Value)
		}
	}
	return ""
}

// SetBrowserIDCookie writes the 30-day HttpOnly SameSite=Lax browser slot identifier cookie.
func SetBrowserIDCookie(w http.ResponseWriter, browserID string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     BrowserIDCookieNameFor(secure),
		Value:    browserID,
		Path:     "/",
		MaxAge:   int((30 * 24 * time.Hour).Seconds()),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// ExtractQRInitSecret reads the anti-QRLJacking initiator secret cookie from either variant.
func ExtractQRInitSecret(r *http.Request) string {
	for _, name := range []string{HostQRInitCookieName, QRInitCookieName} {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return strings.TrimSpace(c.Value)
		}
	}
	return ""
}

// SetQRInitCookie writes the 120s HttpOnly SameSite=Lax QR initiator binding cookie.
func SetQRInitCookie(w http.ResponseWriter, secret string, secure bool, maxAgeSeconds int) {
	path := "/api/v1/auth/qr"
	if secure {
		path = "/"
	}
	if maxAgeSeconds <= 0 {
		maxAgeSeconds = 120
	}
	http.SetCookie(w, &http.Cookie{
		Name:     QRInitCookieNameFor(secure),
		Value:    secret,
		Path:     path,
		MaxAge:   maxAgeSeconds,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// ClearQRInitCookie expires both standard and __Host- QR initiator binding cookies.
func ClearQRInitCookie(w http.ResponseWriter, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     QRInitCookieName,
		Value:    "",
		Path:     "/api/v1/auth/qr",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
	if secure {
		http.SetCookie(w, &http.Cookie{
			Name:     HostQRInitCookieName,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
	}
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
