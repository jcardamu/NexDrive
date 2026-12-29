package office

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	// DiscoveryPath is Collabora Online's WOPI discovery endpoint when net.service_root=/office.
	DiscoveryPath = "/office/hosting/discovery"
	// DiscoveryCacheTTL caches parsed WOPI discovery entries for 5 minutes.
	DiscoveryCacheTTL = 5 * time.Minute
	// maxDiscoveryBytes bounds the XML payload read from Collabora discovery.
	maxDiscoveryBytes = 4 << 20 // 4 MiB
)

var (
	ErrDiscoveryUnavailable = errors.New("collabora WOPI discovery unavailable")
	ErrDiscoveryActionMissing = errors.New("no WOPI action found for extension")
)

type wopiDiscoveryXML struct {
	NetZones []wopiNetZoneXML `xml:"net-zone"`
}

type wopiNetZoneXML struct {
	Apps []wopiAppXML `xml:"app"`
}

type wopiAppXML struct {
	Name    string          `xml:"name,attr"`
	Actions []wopiActionXML `xml:"action"`
}

type wopiActionXML struct {
	Ext    string `xml:"ext,attr"`
	Name   string `xml:"name,attr"`
	URLSrc string `xml:"urlsrc,attr"`
}

// DiscoveryAction represents a single WOPI discovery action mapping for a file extension.
type DiscoveryAction struct {
	Ext    string
	Name   string
	URLSrc string
}

// DiscoveryClient fetches, parses, and caches Collabora Online's WOPI discovery XML.
type DiscoveryClient struct {
	baseURL string
	client  *http.Client
	ttl     time.Duration

	mu        sync.RWMutex
	fetchedAt time.Time
	actions   map[string]map[string]string // ext -> actionName -> relative urlsrc
}

// NewDiscoveryClient constructs an SSRF-safe WOPI discovery client.
func NewDiscoveryClient(baseURL string, allowedHosts []string) *DiscoveryClient {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	return &DiscoveryClient{
		baseURL: trimmed,
		client:  NewSafeHTTPClient(allowedHosts, 10*time.Second),
		ttl:     DiscoveryCacheTTL,
	}
}

// ParseDiscoveryXML parses Collabora/WOPI discovery XML into ext -> actionName -> relative urlsrc.
func ParseDiscoveryXML(data []byte) (map[string]map[string]string, error) {
	var doc wopiDiscoveryXML
	if err := xml.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("failed to parse WOPI discovery XML: %w", err)
	}
	actions := make(map[string]map[string]string)
	for _, nz := range doc.NetZones {
		for _, app := range nz.Apps {
			for _, act := range app.Actions {
				ext := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(act.Ext), "."))
				name := strings.ToLower(strings.TrimSpace(act.Name))
				rawURL := strings.TrimSpace(act.URLSrc)
				if ext == "" || name == "" || rawURL == "" {
					continue
				}
				rel, err := RewriteDiscoveryURLToRelative(rawURL)
				if err != nil {
					continue
				}
				if actions[ext] == nil {
					actions[ext] = make(map[string]string)
				}
				if _, exists := actions[ext][name]; !exists {
					actions[ext][name] = rel
				}
			}
		}
	}
	if len(actions) == 0 {
		return nil, fmt.Errorf("WOPI discovery XML contained no usable actions")
	}
	return actions, nil
}

// RewriteDiscoveryURLToRelative strips the scheme/host origin from a Collabora urlsrc
// (e.g. "http://collabora:9980/office/browser/abc/cool.html?<rs=es-ES&>") and returns
// a clean relative "/office/..." path with template placeholders removed.
func RewriteDiscoveryURLToRelative(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", errors.New("empty discovery urlsrc")
	}

	var pathPart, queryPart string
	if strings.HasPrefix(trimmed, "/") {
		pathPart, queryPart, _ = strings.Cut(trimmed, "?")
	} else {
		u, err := url.Parse(trimmed)
		if err != nil || u.Path == "" {
			return "", fmt.Errorf("invalid discovery urlsrc %q", rawURL)
		}
		pathPart = u.Path
		queryPart = u.RawQuery
	}

	if !strings.HasPrefix(pathPart, "/") {
		pathPart = "/" + pathPart
	}
	if pathPart != "/office" && !strings.HasPrefix(pathPart, "/office/") {
		pathPart = "/office" + pathPart
	}

	// Keep only concrete key=value params; strip Collabora's placeholder tokens like <rs=es-ES&>.
	cleanParams := make([]string, 0)
	if queryPart != "" {
		for _, seg := range strings.Split(queryPart, "&") {
			s := strings.TrimSpace(seg)
			if s == "" {
				continue
			}
			if strings.Contains(s, "<") || strings.Contains(s, ">") {
				continue
			}
			cleanParams = append(cleanParams, s)
		}
	}
	if len(cleanParams) > 0 {
		return pathPart + "?" + strings.Join(cleanParams, "&"), nil
	}
	return pathPart, nil
}

// BuildActionURL constructs the final relative Collabora iframe URL with WOPI query parameters.
func BuildActionURL(baseActionURL, wopiSrc, lang string, canEdit bool) (string, error) {
	return BuildActionURLWithTheme(baseActionURL, wopiSrc, lang, canEdit, false)
}

// BuildActionURLWithTheme constructs the final relative Collabora iframe URL with WOPI query parameters
// and optional dark theme UI defaults.
func BuildActionURLWithTheme(baseActionURL, wopiSrc, lang string, canEdit bool, darkTheme bool) (string, error) {
	trimmedBase := strings.TrimSpace(baseActionURL)
	if trimmedBase == "" {
		return "", errors.New("empty base action URL")
	}
	if lang == "" {
		lang = "es"
	}

	pathPart, queryPart, _ := strings.Cut(trimmedBase, "?")
	q := url.Values{}
	if queryPart != "" {
		if parsed, err := url.ParseQuery(queryPart); err == nil {
			q = parsed
		}
	}
	q.Set("WOPISrc", wopiSrc)
	q.Set("lang", lang)
	if darkTheme {
		q.Set("ui_defaults", "UIMode=notebookbar;DarkTheme=true")
	} else {
		q.Set("ui_defaults", "UIMode=notebookbar")
	}
	if !canEdit {
		q.Set("permission", "readonly")
	} else {
		q.Del("permission")
	}

	return pathPart + "?" + q.Encode(), nil
}

// Invalidate clears the cached discovery map.
func (d *DiscoveryClient) Invalidate() {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.fetchedAt = time.Time{}
	d.actions = nil
	d.mu.Unlock()
}

// ResolveActionURL returns the cached/fetched relative /office/... urlsrc for ext.
// When canEdit is true, it prefers "edit" then "view". When false, it prefers "view" then "edit".
func (d *DiscoveryClient) ResolveActionURL(ctx context.Context, ext string, canEdit bool) (string, error) {
	if d == nil {
		return "", ErrDiscoveryUnavailable
	}
	normExt := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), "."))
	if normExt == "" {
		return "", fmt.Errorf("%w: empty extension", ErrDiscoveryActionMissing)
	}

	actions, err := d.getActions(ctx)
	if err != nil {
		return "", err
	}

	byAction, ok := actions[normExt]
	if !ok || len(byAction) == 0 {
		return "", fmt.Errorf("%w: %s", ErrDiscoveryActionMissing, normExt)
	}

	if canEdit {
		if u, ok := byAction["edit"]; ok {
			return u, nil
		}
		if u, ok := byAction["view"]; ok {
			return u, nil
		}
	} else {
		if u, ok := byAction["view"]; ok {
			return u, nil
		}
		if u, ok := byAction["edit"]; ok {
			return u, nil
		}
	}

	for _, u := range byAction {
		return u, nil
	}
	return "", fmt.Errorf("%w: %s", ErrDiscoveryActionMissing, normExt)
}

func (d *DiscoveryClient) getActions(ctx context.Context) (map[string]map[string]string, error) {
	now := time.Now().UTC()

	d.mu.RLock()
	if d.actions != nil && !d.fetchedAt.IsZero() && now.Sub(d.fetchedAt) < d.ttl {
		cached := d.actions
		d.mu.RUnlock()
		return cached, nil
	}
	stale := d.actions
	d.mu.RUnlock()

	fresh, err := d.fetch(ctx)
	if err != nil {
		if stale != nil {
			return stale, nil
		}
		return nil, fmt.Errorf("%w: %v", ErrDiscoveryUnavailable, err)
	}

	d.mu.Lock()
	d.actions = fresh
	d.fetchedAt = now
	d.mu.Unlock()
	return fresh, nil
}

func (d *DiscoveryClient) fetch(ctx context.Context) (map[string]map[string]string, error) {
	if d.baseURL == "" || d.client == nil {
		return nil, errors.New("collabora internal URL is not configured")
	}
	discURL := d.baseURL + DiscoveryPath
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, discURL, nil)
	if err != nil {
		return nil, err
	}
	res, err := d.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("discovery endpoint returned HTTP %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxDiscoveryBytes))
	if err != nil {
		return nil, err
	}
	return ParseDiscoveryXML(body)
}
