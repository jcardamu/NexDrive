package office

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// MaxDownloadBytes caps saved document downloads from ONLYOFFICE to 250 MiB.
	MaxDownloadBytes = 250 << 20
	maxRedirects     = 3
)

var (
	ErrSSRFBlocked    = errors.New("URL blocked by anti-SSRF policy")
	ErrInvalidURL     = errors.New("invalid URL")
	ErrTooManyRedirs  = errors.New("too many redirects")
	ErrDisallowedHost = errors.New("host is not in ONLYOFFICE_INTERNAL_HOST allowlist")
)

// ParseAllowedHosts splits a comma-separated host allowlist into normalized lowercase hostnames.
func ParseAllowedHosts(raw string) []string {
	var out []string
	seen := make(map[string]struct{})
	for _, part := range strings.Split(raw, ",") {
		h := strings.ToLower(strings.TrimSpace(part))
		if h == "" {
			continue
		}
		// Strip accidental port if someone provided host:port in env
		if idx := strings.IndexByte(h, ':'); idx > 0 && !strings.HasPrefix(h, "[") {
			h = h[:idx]
		}
		if _, exists := seen[h]; !exists {
			seen[h] = struct{}{}
			out = append(out, h)
		}
	}
	return out
}

// ValidateAllowedURL strictly allows only http/https URLs whose hostname matches allowedHosts.
func ValidateAllowedURL(rawURL string, allowedHosts []string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty URL", ErrInvalidURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("%w: %q", ErrInvalidURL, trimmed)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: scheme %q not allowed", ErrSSRFBlocked, scheme)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: userinfo in URL is not allowed", ErrSSRFBlocked)
	}
	hostname := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if hostname == "" {
		return nil, fmt.Errorf("%w: missing hostname", ErrSSRFBlocked)
	}
	for _, allowed := range allowedHosts {
		if hostname == strings.ToLower(strings.TrimSpace(allowed)) {
			return u, nil
		}
	}
	return nil, fmt.Errorf("%w: %w (%s)", ErrSSRFBlocked, ErrDisallowedHost, hostname)
}

// NewSafeHTTPClient builds an http.Client that enforces the host allowlist on every redirect
// and rejects redirects to disallowed hosts.
func NewSafeHTTPClient(allowedHosts []string, timeout time.Duration) *http.Client {
	hostsCopy := append([]string(nil), allowedHosts...)
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	return &http.Client{
		Timeout: timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRedirects {
				return fmt.Errorf("%w: %w", ErrSSRFBlocked, ErrTooManyRedirs)
			}
			if _, err := ValidateAllowedURL(req.URL.String(), hostsCopy); err != nil {
				return err
			}
			return nil
		},
	}
}
