package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/bgremover"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/mailer"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/office"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

// Handler wires all HTTP API endpoints under /api/v1.
type Handler struct {
	Cfg         *config.Config
	Pool        *pgxpool.Pool
	RDB         *redis.Client
	JWT         *auth.JWTManager
	Storage     *storage.LocalStorage
	Perm        *permissions.Evaluator
	Events      *events.Publisher
	Hub         *events.Hub
	Jobs        *jobs.Client
	Thumbs      *jobs.ThumbnailGenerator
	Registry    *jobs.ProcessorRegistry
	Crypto      *security.Crypto
	Lockout     *security.LockoutService
	RateLimiter *security.RateLimiter
	Audit       *security.AuditLogger
	TOTP        *security.TOTPService
	Passwords   *security.PasswordPolicy
	Office      *office.Service
	WOPI        wopiBackend
	OAuth       *OAuthService
	Mailer      *mailer.Mailer
	BGRemover   *bgremover.Client
}

// Router builds the Chi v5 HTTP router implementing docs/openapi.yaml.
func (h *Handler) Router() http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(h.realIPMiddleware)
	r.Use(middleware.Recoverer)
	r.Use(skipHealthLogger(middleware.Logger))

	var publicURL string
	var cookieSecure bool
	var enableMobileAPI = true
	var mobileOrigins []string
	var idleTimeout time.Duration = 6 * time.Hour
	if h.Cfg != nil {
		publicURL = h.Cfg.PublicURL
		cookieSecure = h.Cfg.CookieSecure
		enableMobileAPI = h.Cfg.EnableMobileAPI
		mobileOrigins = h.Cfg.MobileAllowedOrigins
		if h.Cfg.SessionIdleTimeoutHours > 0 {
			idleTimeout = time.Duration(h.Cfg.SessionIdleTimeoutHours) * time.Hour
		}
	}

	// RFC 4918 WebDAV endpoint (OUTSIDE /api/v1 — uses HTTP Basic Auth with App Passwords, no CSRF)
	r.HandleFunc("/webdav", h.HandleWebDAV)
	r.HandleFunc("/webdav/*", h.HandleWebDAV)

	r.Route("/api/v1", func(r chi.Router) {
		r.Use(security.SecurityHeadersMiddleware)
		r.Use(security.CORSMiddleware(security.CORSConfig{
			PublicURL:            publicURL,
			EnableMobileAPI:      enableMobileAPI,
			MobileAllowedOrigins: mobileOrigins,
		}))
		r.Use(security.CSRFMiddleware(security.CSRFConfig{
			PublicURL:            publicURL,
			CookieSecure:         cookieSecure,
			EnableMobileAPI:      enableMobileAPI,
			MobileAllowedOrigins: mobileOrigins,
		}))

		// Public / bootstrap endpoints
		r.Get("/health", h.GetHealth)
		r.Get("/system/status", h.GetSystemStatus)
		r.Get("/capabilities", h.GetCapabilities)
		r.With(h.rateLimit("system_setup", 10, 15*time.Minute, ipRateLimitKey)).Post("/setup", h.PostSetup)

		// Auth endpoints
		r.With(h.rateLimit("auth_register", 10, 15*time.Minute, ipRateLimitKey)).Post("/auth/register", h.PostAuthRegister)
		r.With(h.rateLimit("auth_login", 15, 1*time.Minute, ipRateLimitKey)).Post("/auth/login", h.PostAuthLogin)
		r.With(h.rateLimit("auth_biometric_login", 15, 1*time.Minute, ipRateLimitKey)).Post("/auth/biometric/login", h.PostBiometricLogin)
		r.With(h.rateLimit("auth_passkey_begin", 20, 1*time.Minute, ipRateLimitKey)).Post("/auth/passkeys/login/begin", h.BeginPasskeyLogin)
		r.With(h.rateLimit("auth_passkey_finish", 20, 1*time.Minute, ipRateLimitKey)).Post("/auth/passkeys/login/finish", h.FinishPasskeyLogin)
		r.With(h.rateLimit("auth_2fa", 10, 1*time.Minute, ipRateLimitKey)).Post("/auth/2fa/verify", h.PostAuth2FAVerify)
		r.With(h.rateLimit("auth_refresh", 30, 1*time.Minute, ipRateLimitKey)).Post("/auth/refresh", h.PostAuthRefresh)
		r.Get("/auth/csrf", h.GetAuthCSRF)

		// Phase 6: OAuth2 + PKCE public flow
		r.Get("/auth/oauth/{provider}/start", h.StartOAuthFlow)
		r.Get("/auth/oauth/{provider}/callback", h.HandleOAuthCallback)
		r.With(h.rateLimit("auth_oauth_exchange", 20, 1*time.Minute, ipRateLimitKey)).Post("/auth/oauth/exchange", h.PostOAuthExchange)

		// Phase 6: Multi-account browser session slots
		r.Get("/auth/browser-sessions", h.ListBrowserSessions)
		r.Post("/auth/browser-sessions/switch", h.SwitchBrowserSession)
		r.Delete("/auth/browser-sessions/{slot_id}", h.DeleteBrowserSession)

		// Phase 6: QR login public init & SSE
		r.With(h.rateLimit("auth_qr_init", 10, 1*time.Minute, ipRateLimitKey)).Post("/auth/qr/init", h.PostQRInit)
		r.Get("/auth/qr/{challenge_id}/events", h.StreamQREvents)
		r.With(h.rateLimit("auth_qr_exchange", 20, 1*time.Minute, ipRateLimitKey)).Post("/auth/qr/exchange", h.PostQRExchange)

		// Phase 6: Password reset (optional SMTP + anti-enumeration)
		r.With(h.rateLimit("auth_password_forgot", 5, 15*time.Minute, ipRateLimitKey)).Post("/auth/password/forgot", h.PostForgotPassword)
		r.With(h.rateLimit("auth_password_reset", 10, 15*time.Minute, ipRateLimitKey)).Post("/auth/password/reset", h.PostResetPassword)

		// Scoped 2fa_setup_only-compatible auth endpoints
		r.Post("/auth/logout", h.PostAuthLogout)
		r.Group(func(r chi.Router) {
			r.Use(auth.AuthenticateOrSetup(h.JWT, h.Pool, idleTimeout))
			r.Get("/auth/me", h.GetAuthMe)
			r.Post("/auth/2fa/setup", h.PostAuth2FASetup)
			r.Post("/auth/2fa/confirm", h.PostAuth2FAConfirm)
		})

		// Public share endpoints
		r.Get("/public/{token}", h.GetPublicLinkInfo)
		r.With(h.rateLimit("public_verify", 10, 1*time.Minute, publicVerifyRateLimitKey)).Post("/public/{token}/verify", h.VerifyPublicLinkPassword)
		r.Get("/public/{token}/download", h.DownloadPublicLink)
		r.Get("/public/{token}/thumbnail", h.GetPublicLinkThumbnail)
		r.Post("/public/{token}/uploads", h.CreatePublicUploadSession)

		// Dual-auth upload session endpoints (user auth OR public file-drop session)
		r.Get("/uploads/{id}", h.GetUploadSession)
		r.Delete("/uploads/{id}", h.AbortUploadSession)
		r.Put("/uploads/{id}/chunks/{chunk_index}", h.UploadChunk)
		r.Post("/uploads/{id}/complete", h.CompleteUploadSession)

		// Scoped-JWT / server-to-server / public Office endpoints (503 when disabled)
		r.With(h.requireOfficeEnabled).Get("/office/files/{nodeId}/content", h.GetOfficeFileContent)
		r.With(h.requireOfficeEnabled).Post("/office/callback", h.PostOfficeCallback)
		r.With(h.requireOfficeEnabled).Get("/office/public/{token}/config", h.GetPublicOfficeConfig)

		// WOPI server-to-server endpoints for Collabora Online (CSRF exempt, HS256 WOPI token verified)
		r.With(h.requireOfficeEnabled).Get("/wopi/files/{nodeId}", h.WOPICheckFileInfo)
		r.With(h.requireOfficeEnabled).Get("/wopi/files/{nodeId}/contents", h.WOPIGetFile)
		r.With(h.requireOfficeEnabled).Post("/wopi/files/{nodeId}/contents", h.WOPIPutFile)

		// Authenticated & MFA-enforced endpoints
		r.Group(func(r chi.Router) {
			r.Use(auth.Authenticate(h.JWT, h.Pool, idleTimeout))
			r.Use(auth.RequireMFAVerified(func(ctx context.Context, u auth.AuthUser) bool {
				return h.is2FAMandatoryForRole(ctx, h.Pool, u.Role)
			}))

			r.Patch("/auth/me", h.PatchAuthMe)
			r.Post("/auth/2fa/disable", h.PostAuth2FADisable)
			r.Post("/auth/2fa/rotate/start", h.PostAuth2FARotateStart)
			r.Post("/auth/2fa/rotate/confirm", h.PostAuth2FARotateConfirm)
			r.Post("/auth/2fa/recovery-codes/regenerate", h.PostAuth2FARecoveryRegenerate)
			r.Get("/auth/sessions", h.ListAuthSessions)
			r.Delete("/auth/sessions", h.RevokeOtherAuthSessions)
			r.Delete("/auth/sessions/{id}", h.RevokeAuthSession)
			r.Post("/auth/sudo", h.PostAuthSudo)
			r.Post("/auth/password", h.PostAuthPassword)
			r.Post("/auth/stream-ticket", h.PostAuthStreamTicket)

			// Phase 6: OAuth account linking management
			r.Get("/auth/oauth/accounts", h.ListOAuthAccounts)
			r.Post("/auth/oauth/{provider}/link-start", h.PostOAuthLinkStart)
			r.Delete("/auth/oauth/accounts/{provider}", h.UnlinkOAuthAccount)

			// Phase 6: QR login approver actions & 6-digit Security PIN
			r.Post("/auth/qr/scan", h.PostQRScan)
			r.Post("/auth/qr/approve", h.PostQRApprove)
			r.Post("/auth/qr/reject", h.PostQRReject)
			r.Get("/auth/pin/status", h.GetPinStatus)
			r.Post("/auth/pin", h.SetSecurityPIN)
			r.Post("/auth/pin/verify", h.VerifySecurityPIN)

			// Phase 6: Mobile device registration
			r.Post("/mobile/devices", h.RegisterMobileDevice)
			r.Delete("/mobile/devices/{id}", h.DeleteMobileDevice)

			// Phase 7: Trusted MFA devices & mobile biometric login credentials
			r.Get("/auth/mfa-trusted-devices", h.ListMFATrustedDevices)
			r.Delete("/auth/mfa-trusted-devices/{id}", h.RevokeMFATrustedDevice)
			r.Delete("/auth/mfa-trusted-devices", h.RevokeAllMFATrustedDevices)
			r.Get("/auth/biometric", h.ListBiometricCredentials)
			r.Post("/auth/biometric/enroll", h.EnrollBiometricCredential)
			r.Delete("/auth/biometric/{id}", h.RevokeBiometricCredential)
			r.Delete("/auth/biometric", h.RevokeAllBiometricCredentials)

			// Phase 8: Takeout ZIP, App Passwords (WebDAV), WebAuthn Passkeys, Vault
			r.Get("/auth/takeout", h.DownloadUserTakeout)
			r.Get("/auth/app-passwords", h.ListAppPasswords)
			r.Post("/auth/app-passwords", h.CreateAppPassword)
			r.Delete("/auth/app-passwords/{id}", h.DeleteAppPassword)
			r.Get("/auth/passkeys", h.ListPasskeys)
			r.Delete("/auth/passkeys/{id}", h.DeletePasskey)
			r.Post("/auth/passkeys/register/begin", h.BeginPasskeyRegister)
			r.Post("/auth/passkeys/register/finish", h.FinishPasskeyRegister)

			r.Get("/vault/status", h.GetVaultStatus)
			r.Post("/vault/setup", h.SetupVaultPIN)
			r.Post("/vault/unlock", h.UnlockVault)
			r.Post("/vault/lock", h.LockVault)
			r.Get("/vault/nodes", h.ListVaultNodes)
			r.Post("/nodes/{id}/vault", h.ToggleNodeVault)

			// Admin
			r.Route("/admin", func(r chi.Router) {
				r.Use(auth.RequireAdmin)
				r.Get("/users", h.ListAdminUsers)
				r.Post("/users", h.CreateAdminUser)
				r.Patch("/users/{id}", h.UpdateAdminUser)
				r.Delete("/users/{id}", h.DeleteAdminUser)
				r.Get("/settings", h.GetAdminSettings)
				r.Patch("/settings", h.UpdateAdminSettings)
				r.Get("/oauth", h.GetAdminOAuthSettings)
				r.Put("/oauth", h.UpdateAdminOAuthSettings)
				r.Get("/stats", h.GetAdminStats)

				r.Get("/jobs", h.ListAdminJobs)
				r.Delete("/jobs/completed", h.ClearCompletedAdminJobs)
				r.Post("/jobs/{id}/retry", h.RetryAdminJob)
				r.Delete("/jobs/{id}", h.DeleteAdminJob)
				r.Get("/system-metrics", h.GetAdminSystemMetrics)
				r.Post("/backup", h.PostAdminBackup)
				r.Get("/modules/bg-remover", h.GetAdminBGRemoverModule)
				r.Put("/modules/bg-remover", h.UpdateAdminBGRemoverModule)
				r.Post("/modules/bg-remover/sleep", h.SleepAdminBGRemoverModule)

				r.Get("/security/summary", h.GetAdminSecuritySummary)
				r.Get("/security/audit-logs", h.ListAdminAuditLogs)
				r.Get("/security/audit-logs/export", h.ExportAdminAuditLogs)
				r.Get("/security/lockouts", h.ListAdminLockouts)
				r.Post("/security/unlock", h.PostAdminUnlock)
				r.Get("/security/webhook", h.GetAdminWebhookSettings)
				r.Put("/security/webhook", h.UpdateAdminWebhookSettings)
				r.Post("/security/webhook/test", h.TestAdminWebhook)
			})

			// Spaces
			r.Get("/spaces", h.ListSpaces)
			r.Post("/spaces", h.CreateSpace)
			r.Get("/spaces/{id}", h.GetSpace)
			r.Patch("/spaces/{id}", h.UpdateSpace)
			r.Delete("/spaces/{id}", h.DeleteSpace)
			r.Get("/spaces/{id}/members", h.ListSpaceMembers)
			r.Post("/spaces/{id}/members", h.AddSpaceMember)
			r.Patch("/spaces/{id}/members/{user_id}", h.UpdateSpaceMember)
			r.Delete("/spaces/{id}/members/{user_id}", h.RemoveSpaceMember)

			// Nodes & Trash & Search
			r.Get("/nodes", h.ListNodes)
			r.Post("/nodes/folder", h.CreateFolder)
			r.Post("/nodes/batch", h.BatchNodes)
			r.Post("/nodes/transfer/preflight", h.TransferPreflight)
			r.Post("/nodes/transfer/execute", h.TransferExecute)
			r.Post("/nodes/download-zip", h.DownloadNodesZip)
			r.Get("/nodes/{id}", h.GetNode)
			r.Patch("/nodes/{id}", h.UpdateNode)
			r.Delete("/nodes/{id}", h.DeleteNode)
			r.Post("/nodes/{id}/copy", h.CopyNode)
			r.Post("/nodes/{id}/star", h.StarNode)
			r.Delete("/nodes/{id}/star", h.UnstarNode)
			r.Get("/nodes/{id}/versions", h.ListNodeVersions)
			r.Post("/nodes/{id}/versions/{version_id}/restore", h.RestoreNodeVersion)
			r.Put("/nodes/{id}/content", h.PutNodeContent)

			// Phase 8: Productivity, Storage, Tags, Archive Preview, Remote Fetch, Comments, EXIF, Rules, Notifications
			r.Get("/storage/analytics", h.GetStorageAnalytics)

			r.Get("/tags", h.ListTags)
			r.Post("/tags", h.CreateTag)
			r.Delete("/tags/{id}", h.DeleteTag)
			r.Post("/nodes/{id}/tags/{tag_id}", h.AttachNodeTag)
			r.Delete("/nodes/{id}/tags/{tag_id}", h.DetachNodeTag)

			r.Get("/nodes/{id}/archive-contents", h.GetArchiveContents)
			r.Post("/nodes/remote-fetch", h.PostRemoteFetch)

			r.Get("/nodes/{id}/comments", h.ListNodeComments)
			r.Post("/nodes/{id}/comments", h.CreateNodeComment)
			r.Delete("/nodes/{id}/comments/{comment_id}", h.DeleteNodeComment)
			r.Get("/nodes/{id}/activity", h.ListNodeActivity)

			r.Get("/nodes/{id}/exif", h.GetNodeExif)
			r.Post("/nodes/{id}/exif/strip", h.PostStripExif)

			r.Get("/nodes/{id}/rules", h.ListFolderRules)
			r.Post("/nodes/{id}/rules", h.CreateFolderRule)
			r.Delete("/nodes/{id}/rules/{rule_id}", h.DeleteFolderRule)

			r.Get("/notifications", h.ListNotifications)
			r.Post("/notifications/{id}/read", h.MarkNotificationRead)
			r.Post("/notifications/read-all", h.MarkAllNotificationsRead)

			r.Post("/trash/{id}/restore", h.RestoreTrashedNode)
			r.Delete("/trash", h.EmptyTrash)

			r.Get("/search", h.SearchNodes)

			// Authenticated upload initiation & conflict preflight
			r.Post("/uploads/preflight", h.UploadPreflight)
			r.Post("/uploads", h.CreateUploadSession)

			// Sharing
			r.With(h.rateLimit("users_search", 30, 1*time.Minute, userRateLimitKey)).Get("/users/search", h.SearchUsers)
			r.Get("/nodes/{id}/shares", h.ListNodeShares)
			r.Post("/nodes/{id}/shares", h.CreateNodeShare)
			r.Patch("/shares/{share_id}", h.UpdateNodeShare)
			r.Delete("/shares/{share_id}", h.DeleteNodeShare)
			r.Get("/nodes/{id}/public-links", h.ListNodePublicLinks)
			r.Post("/nodes/{id}/public-links", h.CreateNodePublicLink)
			r.Patch("/public-links/{link_id}", h.UpdatePublicLink)
			r.Delete("/public-links/{link_id}", h.DeletePublicLink)

			// Background jobs & processors
			r.Get("/jobs/processors", h.ListJobProcessors)
			r.Get("/jobs", h.ListJobs)
			r.Delete("/jobs/completed", h.ClearCompletedUserJobs)
			r.Post("/jobs", h.CreateJob)
			r.Get("/jobs/{id}", h.GetJob)
			r.Delete("/jobs/{id}", h.CancelJob)

			// Phase 2: Saved Signatures
			r.Get("/signatures", h.ListSignatures)
			r.Post("/signatures", h.CreateSignature)
			r.Delete("/signatures/{id}", h.DeleteSignature)

			// Phase 2: Universal Converter
			r.Get("/convert/formats", h.GetConvertFormats)
			r.With(h.rateLimit("heavy_convert", 20, 1*time.Minute, userRateLimitKey)).Post("/convert", h.ConvertFiles)

			// AI Background Removal Suite
			r.Get("/images/remove-bg/status", h.GetBGRemoverStatus)
			r.With(h.rateLimit("heavy_ai_mask", 20, 1*time.Minute, userRateLimitKey)).Post("/images/{id}/remove-bg/mask", h.PostImageRemoveBgMask)
			r.With(h.rateLimit("heavy_ai_batch", 10, 1*time.Minute, userRateLimitKey)).Post("/images/remove-bg/batch", h.PostImagesRemoveBgBatch)

			// Phase 2: PDF Tools
			r.Route("/pdf", func(r chi.Router) {
				r.Use(h.rateLimit("heavy_pdf", 20, 1*time.Minute, userRateLimitKey))
				r.Post("/compress", h.PdfCompress)
				r.Post("/protect", h.PdfProtect)
				r.Post("/unlock", h.PdfUnlock)
				r.Post("/watermark", h.PdfWatermark)
				r.Post("/page-numbers", h.PdfPageNumbers)
				r.Post("/extract", h.PdfExtract)
				r.Post("/merge", h.PdfMerge)
				r.Post("/ocr", h.PdfOcr)
			})

			// Phase 2: Archives
			r.Route("/archives", func(r chi.Router) {
				r.Use(h.rateLimit("heavy_archives", 15, 1*time.Minute, userRateLimitKey))
				r.Post("/compress", h.ArchiveCompress)
				r.Post("/extract", h.ArchiveExtract)
			})

			// Phase 4: Modular Office Suite
			r.Get("/office/status", h.GetOfficeStatus)
			r.Group(func(r chi.Router) {
				r.Use(h.requireOfficeEnabled)
				r.Post("/office/wake", h.PostOfficeWake)
				r.Post("/office/sleep", h.PostOfficeSleep)
				r.Get("/office/templates", h.ListOfficeTemplates)
				r.Post("/office/templates/from-node/{nodeId}", h.CreateOfficeTemplateFromNode)
				r.Delete("/office/templates/{id}", h.DeleteOfficeTemplate)
				r.Post("/office/documents", h.CreateOfficeDocument)
				r.Post("/office/files/{nodeId}/convert-editable", h.ConvertOfficeEditable)
				r.Get("/office/files/{nodeId}/config", h.GetOfficeConfig)
				r.Post("/office/files/{nodeId}/forcesave", h.ForceSaveOfficeFile)
			})
		})

		// Authenticated & MFA-enforced read-only stream endpoints (also accept short-lived ?ticket= on GET)
		r.Group(func(r chi.Router) {
			r.Use(auth.AuthenticateWithStreamTicket(h.JWT, h.Pool, h.RDB, idleTimeout))
			r.Use(auth.RequireMFAVerified(func(ctx context.Context, u auth.AuthUser) bool {
				return h.is2FAMandatoryForRole(ctx, h.Pool, u.Role)
			}))

			r.Get("/nodes/{id}/versions/{version_id}/download", h.DownloadNodeVersion)
			r.Get("/nodes/{id}/download", h.DownloadNode)
			r.Get("/nodes/{id}/thumbnail", h.GetNodeThumbnail)
			r.Get("/events", h.Hub.ServeSSE)
		})
	})

	r.NotFound(func(w http.ResponseWriter, r *http.Request) {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Endpoint not found")
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		models.WriteError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
	})

	return r
}

func (h *Handler) realIPMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var trusted []*net.IPNet
		if h.Cfg != nil {
			trusted = h.Cfg.TrustedProxies
		}
		r.RemoteAddr = auth.ClientIP(r, trusted)
		next.ServeHTTP(w, r)
	})
}

func skipHealthLogger(loggerMW func(http.Handler) http.Handler) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		logged := loggerMW(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/v1/health" {
				next.ServeHTTP(w, r)
				return
			}
			logged.ServeHTTP(w, r)
		})
	}
}

func computeWeakETag(payload []byte) string {
	sum := sha256.Sum256(payload)
	return `W/"` + hex.EncodeToString(sum[:8]) + `"`
}

func etagMatches(ifNoneMatch, etag string) bool {
	if strings.TrimSpace(ifNoneMatch) == "" || etag == "" {
		return false
	}
	norm := func(tag string) string {
		t := strings.TrimSpace(tag)
		t = strings.TrimPrefix(t, "W/")
		t = strings.TrimPrefix(t, "w/")
		return t
	}
	target := norm(etag)
	for _, part := range strings.Split(ifNoneMatch, ",") {
		p := strings.TrimSpace(part)
		if p == "*" || norm(p) == target {
			return true
		}
	}
	return false
}

func writeJSONWithETag(w http.ResponseWriter, r *http.Request, v any) {
	payload, err := json.Marshal(v)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "ENCODE_ERROR", "Failed to encode response")
		return
	}
	etag := computeWeakETag(payload)
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "private, no-cache")
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(payload)
}

func (h *Handler) rateLimit(bucket string, limit int, window time.Duration, keyFn func(*http.Request) string) func(http.Handler) http.Handler {
	if h.RateLimiter == nil {
		return func(next http.Handler) http.Handler { return next }
	}
	return h.RateLimiter.Middleware(bucket, limit, window, keyFn)
}

func ipRateLimitKey(r *http.Request) string {
	return requestIP(r)
}

func publicVerifyRateLimitKey(r *http.Request) string {
	return requestIP(r) + ":" + chi.URLParam(r, "token")
}

func userRateLimitKey(r *http.Request) string {
	if u, ok := auth.UserFromContext(r.Context()); ok {
		return u.ID.String()
	}
	return requestIP(r)
}

func requestIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr)); err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func (h *Handler) emitAudit(ctx context.Context, r *http.Request, severity security.Severity, eventType string, actorID *uuid.UUID, targetResource string, metadata map[string]any) {
	if h.Audit == nil {
		return
	}
	var ip, ua string
	if r != nil {
		ip = requestIP(r)
		ua = r.UserAgent()
	}
	_ = h.Audit.Log(ctx, security.AuditEvent{
		Severity:       severity,
		EventType:      eventType,
		ActorUserID:    actorID,
		TargetResource: targetResource,
		IPAddress:      ip,
		UserAgent:      ua,
		Metadata:       metadata,
	})
}

func (h *Handler) requireSudo(ctx context.Context, sessionID uuid.UUID) bool {
	if sessionID == uuid.Nil {
		return false
	}
	var ok bool
	err := h.Pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM user_sessions
			WHERE id = $1
			  AND revoked_at IS NULL
			  AND sudo_verified_at IS NOT NULL
			  AND sudo_verified_at >= NOW() - INTERVAL '10 minutes'
		)
	`, sessionID).Scan(&ok)
	return err == nil && ok
}

func escapeLikePattern(q string) string {
	q = strings.ReplaceAll(q, `\`, `\\`)
	q = strings.ReplaceAll(q, `%`, `\%`)
	q = strings.ReplaceAll(q, `_`, `\_`)
	return q
}

func parseUUIDParam(w http.ResponseWriter, r *http.Request, name string) (uuid.UUID, bool) {
	raw := chi.URLParam(r, name)
	id, err := uuid.Parse(raw)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "Invalid UUID parameter: "+name)
		return uuid.Nil, false
	}
	return id, true
}

func parsePagination(r *http.Request, defaultLimit, maxLimit int) (int, int) {
	limit := defaultLimit
	offset := 0
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 1 {
			limit = v
		}
	}
	if limit > maxLimit {
		limit = maxLimit
	}
	if raw := strings.TrimSpace(r.URL.Query().Get("offset")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 0 {
			offset = v
		}
	}
	return limit, offset
}

func writePermError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, permissions.ErrNotFound):
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Resource not found")
	case errors.Is(err, permissions.ErrForbidden):
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Insufficient permissions")
	case errors.Is(err, permissions.ErrGone):
		models.WriteError(w, http.StatusGone, "LINK_EXPIRED", "Public link has expired")
	default:
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Internal server error")
	}
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func validateNodeName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || len(trimmed) > 255 {
		return "", errors.New("name must be between 1 and 255 characters")
	}
	if trimmed == "." || trimmed == ".." {
		return "", errors.New("name cannot be '.' or '..'")
	}
	if strings.ContainsAny(trimmed, "/\\\x00") {
		return "", errors.New("name cannot contain '/', '\\', or NUL bytes")
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) {
			return "", errors.New("name cannot contain control characters")
		}
	}
	return trimmed, nil
}

func sanitizeRelativePath(raw string) ([]string, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	if strings.ContainsRune(raw, '\x00') {
		return nil, errors.New("relative_path cannot contain NUL bytes")
	}
	for _, r := range raw {
		if unicode.IsControl(r) {
			return nil, errors.New("relative_path cannot contain control characters")
		}
	}
	norm := strings.ReplaceAll(raw, "\\", "/")
	if strings.HasPrefix(norm, "/") || strings.HasSuffix(norm, "/") {
		return nil, errors.New("relative_path cannot start or end with a slash")
	}
	parts := strings.Split(norm, "/")
	out := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return nil, errors.New("relative_path contains invalid segment")
		}
		if len(seg) > 255 {
			return nil, errors.New("relative_path segment exceeds 255 characters")
		}
		out = append(out, seg)
	}
	return out, nil
}

func (h *Handler) getSystemSettings(ctx context.Context) (models.SystemSettings, error) {
	var s models.SystemSettings
	err := h.Pool.QueryRow(ctx, `
		SELECT registration_open, default_quota_bytes, max_upload_chunk_mb, trash_retention_days,
		       require_2fa_for_admins, require_2fa_for_all, public_link_max_ttl_days, public_link_require_password,
		       updated_at
		FROM system_settings
		WHERE id = 1
	`).Scan(
		&s.RegistrationOpen, &s.DefaultQuotaBytes, &s.MaxUploadChunkMB, &s.TrashRetentionDays,
		&s.Require2FAForAdmins, &s.Require2FAForAll, &s.PublicLinkMaxTTLDays, &s.PublicLinkRequirePassword,
		&s.UpdatedAt,
	)
	return s, err
}

func (h *Handler) logActivity(ctx context.Context, q interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}, spaceID *uuid.UUID, nodeID *uuid.UUID, actorID *uuid.UUID, action string, details map[string]any) {
	raw, err := json.Marshal(details)
	if err != nil || details == nil {
		raw = []byte("{}")
	}
	_, _ = q.Exec(ctx, `
		INSERT INTO activity_logs (space_id, node_id, actor_id, action, details_json)
		VALUES ($1, $2, $3, $4, $5)
	`, spaceID, nodeID, actorID, action, raw)
}

func nodeRecordToModel(n permissions.NodeRecord, isStarred bool, effectivePerm string, breadcrumbs []models.BreadcrumbItem) models.Node {
	scanStatus := n.ScanStatus
	if scanStatus == "" {
		scanStatus = "clean"
	}
	return models.Node{
		ID:                  n.ID,
		SpaceID:             n.SpaceID,
		ParentID:            n.ParentID,
		Name:                n.Name,
		IsFolder:            n.IsFolder,
		MimeType:            n.MimeType,
		SizeBytes:           n.SizeBytes,
		Sha256:              n.Sha256,
		CurrentVersionID:    n.CurrentVersionID,
		ThumbnailStatus:     n.ThumbnailStatus,
		ScanStatus:          scanStatus,
		QuarantinedAt:       n.QuarantinedAt,
		CreatedBy:           n.CreatedBy,
		IsStarred:           isStarred,
		EffectivePermission: effectivePerm,
		TrashedAt:           n.TrashedAt,
		TrashedBy:           n.TrashedBy,
		OriginalParentID:    n.OriginalParentID,
		OriginalPath:        n.OriginalPath,
		Breadcrumbs:         breadcrumbs,
		CreatedAt:           n.CreatedAt,
		UpdatedAt:           n.UpdatedAt,
	}
}

func (h *Handler) loadNodeBreadcrumbs(ctx context.Context, nodeID uuid.UUID, stopAtID *uuid.UUID) ([]models.BreadcrumbItem, error) {
	rows, err := h.Pool.Query(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id, name, 0 AS depth
			FROM nodes
			WHERE id = $1
			UNION ALL
			SELECT p.id, p.parent_id, p.name, a.depth + 1
			FROM nodes p
			JOIN anc a ON p.id = a.parent_id
			WHERE ($2::uuid IS NULL OR a.id != $2::uuid)
		)
		SELECT id, name
		FROM anc
		ORDER BY depth DESC
	`, nodeID, stopAtID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []models.BreadcrumbItem
	for rows.Next() {
		var b models.BreadcrumbItem
		if err := rows.Scan(&b.ID, &b.Name); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (h *Handler) isNodeStarred(ctx context.Context, userID, nodeID uuid.UUID) bool {
	var starred bool
	_ = h.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM user_stars WHERE user_id = $1 AND node_id = $2)`, userID, nodeID).Scan(&starred)
	return starred
}

func (h *Handler) publishNodeEvent(ctx context.Context, eventName string, spaceID uuid.UUID, nodeID uuid.UUID, parentID *uuid.UUID, isFolder *bool, name string, trashedAt *time.Time) {
	if h.Events == nil {
		return
	}
	var pStr *string
	if parentID != nil {
		s := parentID.String()
		pStr = &s
	}
	var tStr *string
	if trashedAt != nil {
		s := trashedAt.UTC().Format(time.RFC3339)
		tStr = &s
	}
	h.Events.PublishToSpace(ctx, spaceID, events.Envelope{
		Event:     eventName,
		SpaceID:   spaceID.String(),
		NodeID:    nodeID.String(),
		ParentID:  pStr,
		IsFolder:  isFolder,
		Name:      name,
		TrashedAt: tStr,
	})
}

func buildNodePathString(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, nodeID uuid.UUID) string {
	rows, err := q.Query(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id, name, 0 AS depth
			FROM nodes WHERE id = $1
			UNION ALL
			SELECT p.id, p.parent_id, p.name, a.depth + 1
			FROM nodes p JOIN anc a ON p.id = a.parent_id
		)
		SELECT name FROM anc ORDER BY depth DESC
	`, nodeID)
	if err != nil {
		return ""
	}
	defer rows.Close()
	var parts []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err == nil {
			parts = append(parts, name)
		}
	}
	return "/" + filepath.ToSlash(filepath.Join(parts...))
}
