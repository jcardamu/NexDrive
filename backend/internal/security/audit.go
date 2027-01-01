package security

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Severity string

const (
	SeverityInfo     Severity = "INFO"
	SeverityLow      Severity = "LOW"
	SeverityMedium   Severity = "MEDIUM"
	SeverityHigh     Severity = "HIGH"
	SeverityCritical Severity = "CRITICAL"
)

const (
	EventLoginSuccess       = "LOGIN_SUCCESS"
	EventLoginFailed        = "LOGIN_FAILED"
	EventAccountLocked      = "ACCOUNT_LOCKED"
	EventAccountUnlocked    = "ACCOUNT_UNLOCKED"
	EventSessionRevoked     = "SESSION_REVOKED"
	EventTokenReuseDetected = "TOKEN_REUSE_DETECTED"
	Event2FAEnabled         = "2FA_ENABLED"
	Event2FADisabled        = "2FA_DISABLED"
	EventPasswordChanged    = "PASSWORD_CHANGED"
	EventPublicShareCreated = "PUBLIC_SHARE_CREATED"
	EventPublicShareLocked  = "PUBLIC_SHARE_LOCKED"
	EventPermissionChanged  = "PERMISSION_CHANGED"
	EventAdminAction            = "ADMIN_ACTION"
	EventMassDelete             = "MASS_DELETE"
	EventOfficeCallbackRejected = "OFFICE_CALLBACK_REJECTED"
	EventOfficeDocSaved         = "OFFICE_DOC_SAVED"
	EventOfficeTemplateCreated  = "OFFICE_TEMPLATE_CREATED"

	// Phase 6 Ultra-Secure Auth events
	EventOAuthLoginSuccess      = "OAUTH_LOGIN_SUCCESS"
	EventOAuthLoginDenied       = "OAUTH_LOGIN_DENIED"
	EventOAuthLinked            = "OAUTH_LINKED"
	EventOAuthUnlinked          = "OAUTH_UNLINKED"
	EventQRInit                 = "QR_INIT"
	EventQRApproved             = "QR_APPROVED"
	EventQRRejected             = "QR_REJECTED"
	EventQRPINLocked            = "QR_PIN_LOCKED"
	Event2FARotated             = "2FA_ROTATED"
	EventPasswordResetRequested = "PASSWORD_RESET_REQUESTED"
	EventPasswordResetCompleted = "PASSWORD_RESET_COMPLETED"
	EventSessionSlotSwitched    = "SESSION_SLOT_SWITCHED"
	EventMFAResetCLI            = "MFA_RESET_CLI"
	EventPasswordResetCLI       = "PASSWORD_RESET_CLI"

	// Phase 7 MFA Device Trust & Mobile Biometric Login events
	EventMFATrustedDeviceCreated = "MFA_TRUSTED_DEVICE_CREATED"
	EventMFATrustedDeviceRevoked = "MFA_TRUSTED_DEVICE_REVOKED"
	EventMFATrustedDeviceUsed    = "MFA_TRUSTED_DEVICE_USED"
	EventBiometricEnrolled       = "BIOMETRIC_ENROLLED"
	EventBiometricRevoked        = "BIOMETRIC_REVOKED"
	EventBiometricLoginSuccess   = "BIOMETRIC_LOGIN_SUCCESS"
	EventBiometricLoginFailed    = "BIOMETRIC_LOGIN_FAILED"

	// Transfer Preflight & Execution events
	EventNodesTransferred = "NODES_TRANSFERRED"

	// AI Background Removal events
	EventImageBgRemoved = "IMAGE_BG_REMOVED"
)

// AuditEvent represents a single immutable security audit log entry.
type AuditEvent struct {
	ID             uuid.UUID      `json:"id"`
	Timestamp      time.Time      `json:"timestamp"`
	Severity       Severity       `json:"severity"`
	EventType      string         `json:"event_type"`
	ActorUserID    *uuid.UUID     `json:"actor_user_id"`
	TargetResource string         `json:"target_resource"`
	IPAddress      string         `json:"ip_address"`
	UserAgent      string         `json:"user_agent"`
	Metadata       map[string]any `json:"metadata"`
}

// AuditLogger persists structured security events to PostgreSQL and triggers async webhooks.
type AuditLogger struct {
	pool     *pgxpool.Pool
	notifier *WebhookNotifier
}

// NewAuditLogger creates an AuditLogger backed by pool and optional notifier.
func NewAuditLogger(pool *pgxpool.Pool, notifier *WebhookNotifier) *AuditLogger {
	return &AuditLogger{
		pool:     pool,
		notifier: notifier,
	}
}

// Log persists evt into security_audit_logs and triggers WebhookNotifier when Severity is HIGH or CRITICAL.
func (a *AuditLogger) Log(ctx context.Context, evt AuditEvent) error {
	if a == nil {
		return nil
	}
	if evt.ID == uuid.Nil {
		evt.ID = uuid.New()
	}
	if evt.Timestamp.IsZero() {
		evt.Timestamp = time.Now().UTC()
	}
	if evt.Severity == "" {
		evt.Severity = defaultSeverityForEvent(evt.EventType)
	}
	if evt.Metadata == nil {
		evt.Metadata = map[string]any{}
	}

	metaRaw, err := json.Marshal(evt.Metadata)
	if err != nil {
		metaRaw = []byte("{}")
	}

	if ctx == nil {
		ctx = context.Background()
	}

	if a.pool != nil {
		_, err := a.pool.Exec(ctx, `
			INSERT INTO security_audit_logs (
				id, timestamp, severity, event_type, actor_user_id, target_resource, ip_address, user_agent, metadata_json
			)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		`, evt.ID, evt.Timestamp, string(evt.Severity), evt.EventType, evt.ActorUserID, evt.TargetResource, evt.IPAddress, evt.UserAgent, metaRaw)
		if err != nil {
			slog.Warn("failed to persist security audit log", "event_type", evt.EventType, "err", err)
			return err
		}
	}

	if a.notifier != nil && (evt.Severity == SeverityHigh || evt.Severity == SeverityCritical) {
		a.notifier.Notify(evt)
	}
	return nil
}

func defaultSeverityForEvent(eventType string) Severity {
	switch eventType {
	case EventTokenReuseDetected, EventMFAResetCLI, EventPasswordResetCLI:
		return SeverityCritical
	case EventAccountLocked, EventPublicShareLocked, Event2FADisabled, EventMassDelete, EventOfficeCallbackRejected, EventQRPINLocked, EventOAuthLoginDenied, EventPasswordResetCompleted:
		return SeverityHigh
	case EventLoginFailed, Event2FAEnabled, Event2FARotated, EventPasswordChanged, EventPermissionChanged, EventAdminAction, EventOAuthUnlinked, EventQRRejected, EventBiometricLoginFailed:
		return SeverityMedium
	case EventSessionRevoked, EventAccountUnlocked, EventOAuthLinked, EventPasswordResetRequested, EventSessionSlotSwitched, EventMFATrustedDeviceCreated, EventMFATrustedDeviceRevoked, EventBiometricEnrolled, EventBiometricRevoked:
		return SeverityLow
	case EventNodesTransferred, EventImageBgRemoved:
		return SeverityInfo
	default:
		return SeverityInfo
	}
}
