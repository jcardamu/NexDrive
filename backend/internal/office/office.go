package office

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

// SupportedExtensions lists all Office extensions handled by Collabora Online when enabled.
var SupportedExtensions = []string{
	"docx", "xlsx", "pptx", "odt", "ods", "odp", "rtf", "doc", "xls", "ppt", "csv",
}

// Service coordinates Collabora Online WOPI integration, discovery caching, health caching,
// scoped JWTs, Anti-SSRF HTTP requests, and Redis editor presence.
type Service struct {
	Cfg          *config.Config
	Pool         *pgxpool.Pool
	RDB          *redis.Client
	Storage      *storage.LocalStorage
	Perm         *permissions.Evaluator
	Events       *events.Publisher
	Audit        *security.AuditLogger
	HealthCache  *HealthCache
	Discovery    *DiscoveryClient
	AutoSleep    *AutoSleepClient
	HTTPClient   *http.Client
	AllowedHosts []string
}

// NewService constructs an Office Service. When cfg.EnableOfficeSuite is false,
// no outbound network requests are ever made.
func NewService(
	cfg *config.Config,
	pool *pgxpool.Pool,
	rdb *redis.Client,
	store *storage.LocalStorage,
	perm *permissions.Evaluator,
	evtPub *events.Publisher,
	audit *security.AuditLogger,
) *Service {
	var allowed []string
	var baseURL string
	var enabled bool
	var autoSleep *AutoSleepClient
	if cfg != nil {
		enabled = cfg.EnableOfficeSuite
		baseURL = strings.TrimRight(strings.TrimSpace(cfg.CollaboraInternalURL), "/")
		if baseURL == "" {
			baseURL = "http://collabora:9980"
		}
		allowed = ParseAllowedHosts(cfg.CollaboraInternalHost)
		if hostFromURL := HostnameFromURL(baseURL); hostFromURL != "" {
			if !containsHost(allowed, hostFromURL) {
				allowed = append(allowed, hostFromURL)
			}
		}
		if len(allowed) == 0 {
			allowed = []string{"collabora"}
		}
		if enabled && cfg.OfficeAutoSleep {
			autoSleep = NewAutoSleepClient(true, cfg.OfficeAutoSleepURL, cfg.OfficeJWTSecret)
		}
	}
	hc := NewHealthCache(enabled, baseURL, allowed)
	if autoSleep != nil {
		hc.SetAutoSleep(autoSleep)
	}
	var discovery *DiscoveryClient
	if enabled {
		discovery = NewDiscoveryClient(baseURL, allowed)
		hc.SetOnNotReady(discovery.Invalidate)
	}
	return &Service{
		Cfg:          cfg,
		Pool:         pool,
		RDB:          rdb,
		Storage:      store,
		Perm:         perm,
		Events:       evtPub,
		Audit:        audit,
		HealthCache:  hc,
		Discovery:    discovery,
		AutoSleep:    autoSleep,
		HTTPClient:   NewSafeHTTPClient(allowed, 60*time.Second),
		AllowedHosts: allowed,
	}
}

// Enabled reports whether the Office suite runtime toggle is active.
func (s *Service) Enabled() bool {
	return s != nil && s.Cfg != nil && s.Cfg.EnableOfficeSuite
}

// AutoSleepEnabled reports whether on-demand ONLYOFFICE Auto-Sleep is active.
func (s *Service) AutoSleepEnabled() bool {
	return s.Enabled() && s.AutoSleep != nil && s.AutoSleep.Enabled()
}

// TouchAsync resets the Auto-Sleep idle countdown in the background (rate-limited).
func (s *Service) TouchAsync() {
	if s.AutoSleepEnabled() {
		s.AutoSleep.TouchAsync()
	}
}

// WakeAsync starts a sleeping Collabora Online container in the background.
func (s *Service) WakeAsync() {
	if s.AutoSleepEnabled() {
		s.AutoSleep.WakeAsync()
		s.HealthCache.Invalidate()
		s.Discovery.Invalidate()
	}
}

// DocumentKey computes the deterministic 40-char lowercase hex ONLYOFFICE document.key:
// lowercase_hex(SHA256(node_id + ":" + current_version_id + ":" + updated_at_unix_nano))[:40].
func DocumentKey(nodeID, versionID uuid.UUID, updatedAt time.Time) string {
	raw := fmt.Sprintf("%s:%s:%d",
		strings.ToLower(nodeID.String()),
		strings.ToLower(versionID.String()),
		updatedAt.UTC().UnixNano(),
	)
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])[:40]
}

// ExtFromFilename returns the normalized lowercase file extension without leading dot.
func ExtFromFilename(name string) string {
	return strings.ToLower(strings.TrimPrefix(filepath.Ext(strings.TrimSpace(name)), "."))
}

// IsOfficeExtension reports whether ext is supported by ONLYOFFICE.
func IsOfficeExtension(ext string) bool {
	e := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), "."))
	for _, s := range SupportedExtensions {
		if e == s {
			return true
		}
	}
	return false
}

// DocTypeForExt returns ONLYOFFICE documentType ("word", "cell", or "slide") for ext.
func DocTypeForExt(ext string) (string, bool) {
	switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), ".")) {
	case "docx", "doc", "odt", "rtf", "txt":
		return "word", true
	case "xlsx", "xls", "ods", "csv":
		return "cell", true
	case "pptx", "ppt", "odp":
		return "slide", true
	default:
		return "", false
	}
}

// MimeForExt returns the canonical MIME type for an Office or Markdown extension.
func MimeForExt(ext string) string {
	switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), ".")) {
	case "docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case "xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case "pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	case "doc":
		return "application/msword"
	case "xls":
		return "application/vnd.ms-excel"
	case "ppt":
		return "application/vnd.ms-powerpoint"
	case "odt":
		return "application/vnd.oasis.opendocument.text"
	case "ods":
		return "application/vnd.oasis.opendocument.spreadsheet"
	case "odp":
		return "application/vnd.oasis.opendocument.presentation"
	case "rtf":
		return "application/rtf"
	case "csv":
		return "text/csv; charset=utf-8"
	case "md":
		return "text/markdown; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

// CanEditDirectly reports whether ONLYOFFICE can edit this extension natively in-place.
func CanEditDirectly(ext string) bool {
	switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), ".")) {
	case "docx", "xlsx", "pptx", "odt", "ods", "odp", "rtf", "csv":
		return true
	default:
		return false
	}
}

// IsTemplateSourceExt reports whether a node extension can be saved as a reusable OOXML template.
func IsTemplateSourceExt(ext string) bool {
	switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), ".")) {
	case "docx", "xlsx", "pptx":
		return true
	default:
		return false
	}
}

// EditableTargetExt returns the target OOXML extension for legacy formats convertible to editable copies.
func EditableTargetExt(ext string) (string, bool) {
	switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), ".")) {
	case "doc", "odt", "rtf":
		return "docx", true
	case "xls", "ods", "csv":
		return "xlsx", true
	case "ppt", "odp":
		return "pptx", true
	default:
		return "", false
	}
}

// TemplateStorageKey returns the POSIX internal template path.
func TemplateStorageKey(userID, templateID uuid.UUID, ext string) string {
	return storage.TemplateStorageKey(userID, templateID, ext)
}
