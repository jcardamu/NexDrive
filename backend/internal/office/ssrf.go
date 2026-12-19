package office

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"path"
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

// HostnameFromURL parses raw and returns its lowercase hostname without port (or "" on error).
func HostnameFromURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(u.Hostname()))
}

// HostnameFromHostPort strips any port from a Host header (IPv4, hostname, or bracketed IPv6)
// and returns the normalized lowercase hostname.
func HostnameFromHostPort(hostPort string) string {
	trimmed := strings.TrimSpace(hostPort)
	if trimmed == "" {
		return ""
	}
	if h, _, err := net.SplitHostPort(trimmed); err == nil {
		return strings.ToLower(strings.Trim(strings.TrimSpace(h), "[]"))
	}
	return strings.ToLower(strings.Trim(trimmed, "[]"))
}

func containsHost(hosts []string, target string) bool {
	if target == "" {
		return false
	}
	for _, h := range hosts {
		norm := strings.ToLower(strings.TrimSpace(h))
		if norm != "" && norm == target {
			return true
		}
	}
	return false
}

func hasPathTraversal(rawPath, escapedPath string) bool {
	for _, candidate := range []string{rawPath, escapedPath} {
		lower := strings.ToLower(candidate)
		if strings.Contains(lower, "%2e") {
			return true
		}
		for _, seg := range strings.Split(candidate, "/") {
			if seg == ".." {
				return true
			}
		}
	}
	cleaned := path.Clean(rawPath)
	if !strings.HasPrefix(cleaned, "/office/") {
		return true
	}
	return false
}

// ResolveOnlyOfficeDownloadURL validates a download URL returned by ONLYOFFICE and rewrites
// URLs pointing at a trusted public host's /office/* proxy path to internalBaseURL so the
// backend HTTP client ONLY ever dials an allowed internal host.
func ResolveOnlyOfficeDownloadURL(rawURL, internalBaseURL string, allowedInternalHosts, trustedPublicHosts []string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", fmt.Errorf("%w: empty URL", ErrInvalidURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("%w: %q", ErrInvalidURL, trimmed)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("%w: scheme %q not allowed", ErrSSRFBlocked, scheme)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: userinfo in URL is not allowed", ErrSSRFBlocked)
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return "", fmt.Errorf("%w: missing hostname", ErrSSRFBlocked)
	}

	if containsHost(allowedInternalHosts, host) {
		if _, err := ValidateAllowedURL(trimmed, allowedInternalHosts); err != nil {
			return "", err
		}
		return trimmed, nil
	}

	if containsHost(trustedPublicHosts, host) && strings.HasPrefix(u.Path, "/office/") {
		if hasPathTraversal(u.Path, u.EscapedPath()) {
			return "", fmt.Errorf("%w: path traversal detected in office URL", ErrSSRFBlocked)
		}
		strippedPath := strings.TrimPrefix(u.Path, "/office")
		rewritten := strings.TrimRight(internalBaseURL, "/") + strippedPath
		if u.RawQuery != "" {
			rewritten += "?" + u.RawQuery
		}
		if _, err := ValidateAllowedURL(rewritten, allowedInternalHosts); err != nil {
			return "", err
		}
		return rewritten, nil
	}

	return "", fmt.Errorf("%w: %w (%s)", ErrSSRFBlocked, ErrDisallowedHost, host)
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
