package security

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// WebhookConfig configures asynchronous alerting for HIGH/CRITICAL security events.
type WebhookConfig struct {
	URL    string
	Type   string // "generic" | "discord" | "ntfy" | "telegram"
	Token  string
	ChatID string
}

// WebhookNotifier dispatches HIGH and CRITICAL security audit events asynchronously.
type WebhookNotifier struct {
	cfg    WebhookConfig
	client *http.Client
	ch     chan AuditEvent
}

// NewWebhookNotifier creates an async WebhookNotifier with a bounded non-blocking queue.
func NewWebhookNotifier(cfg WebhookConfig) *WebhookNotifier {
	cfg.URL = strings.TrimSpace(cfg.URL)
	cfg.Type = strings.ToLower(strings.TrimSpace(cfg.Type))
	if cfg.Type == "" {
		cfg.Type = "generic"
	}
	cfg.Token = strings.TrimSpace(cfg.Token)
	cfg.ChatID = strings.TrimSpace(cfg.ChatID)

	return &WebhookNotifier{
		cfg:    cfg,
		client: &http.Client{Timeout: 10 * time.Second},
		ch:     make(chan AuditEvent, 256),
	}
}

// Notify enqueues evt non-blockingly for HIGH/CRITICAL events (drops with warning if buffer full).
func (w *WebhookNotifier) Notify(evt AuditEvent) {
	if w == nil || w.cfg.URL == "" {
		return
	}
	if evt.Severity != SeverityHigh && evt.Severity != SeverityCritical {
		return
	}
	select {
	case w.ch <- evt:
	default:
		slog.Warn("security webhook queue full, dropping event", "event_type", evt.EventType, "severity", evt.Severity)
	}
}

// Run drains the async notification queue until ctx is cancelled.
func (w *WebhookNotifier) Run(ctx context.Context) {
	if w == nil {
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case evt := <-w.ch:
			w.send(ctx, evt)
		}
	}
}

func (w *WebhookNotifier) send(ctx context.Context, evt AuditEvent) {
	if w.cfg.URL == "" {
		return
	}

	reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	targetURL := w.cfg.URL
	var body []byte
	contentType := "application/json"
	headers := map[string]string{}

	switch w.cfg.Type {
	case "discord":
		color := 16753920 // orange for HIGH
		if evt.Severity == SeverityCritical {
			color = 16711680 // red for CRITICAL
		}
		actor := "anonymous"
		if evt.ActorUserID != nil {
			actor = evt.ActorUserID.String()
		}
		payload := map[string]any{
			"embeds": []map[string]any{
				{
					"title":       fmt.Sprintf("[%s] %s", evt.Severity, evt.EventType),
					"description": fmt.Sprintf("Target: `%s`", evt.TargetResource),
					"color":       color,
					"fields": []map[string]any{
						{"name": "Actor", "value": actor, "inline": true},
						{"name": "IP Address", "value": evt.IPAddress, "inline": true},
					},
					"timestamp": evt.Timestamp.UTC().Format(time.RFC3339),
				},
			},
		}
		body, _ = json.Marshal(payload)

	case "ntfy":
		contentType = "text/plain; charset=utf-8"
		actor := "anonymous"
		if evt.ActorUserID != nil {
			actor = evt.ActorUserID.String()
		}
		body = []byte(fmt.Sprintf("Event: %s\nSeverity: %s\nActor: %s\nTarget: %s\nIP: %s\nTime: %s",
			evt.EventType, evt.Severity, actor, evt.TargetResource, evt.IPAddress, evt.Timestamp.UTC().Format(time.RFC3339)))
		headers["Title"] = fmt.Sprintf("NexDrive Security [%s]: %s", evt.Severity, evt.EventType)
		if evt.Severity == SeverityCritical {
			headers["Priority"] = "urgent"
			headers["Tags"] = "rotating_light"
		} else {
			headers["Priority"] = "high"
			headers["Tags"] = "warning"
		}
		if w.cfg.Token != "" {
			headers["Authorization"] = "Bearer " + w.cfg.Token
		}

	case "telegram":
		if w.cfg.Token != "" && !strings.Contains(targetURL, "/bot") && !strings.HasSuffix(targetURL, "/sendMessage") {
			targetURL = strings.TrimRight(targetURL, "/") + "/bot" + w.cfg.Token + "/sendMessage"
		}
		actor := "anonymous"
		if evt.ActorUserID != nil {
			actor = evt.ActorUserID.String()
		}
		text := fmt.Sprintf("[NexDrive %s] %s\nActor: %s\nTarget: %s\nIP: %s\nTime: %s",
			evt.Severity, evt.EventType, actor, evt.TargetResource, evt.IPAddress, evt.Timestamp.UTC().Format(time.RFC3339))
		payload := map[string]any{
			"chat_id": w.cfg.ChatID,
			"text":    text,
		}
		body, _ = json.Marshal(payload)

	default: // "generic"
		body, _ = json.Marshal(evt)
		if w.cfg.Token != "" {
			headers["Authorization"] = "Bearer " + w.cfg.Token
		}
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, targetURL, bytes.NewReader(body))
	if err != nil {
		slog.Warn("failed to build security webhook request", "type", w.cfg.Type, "err", err)
		return
	}
	req.Header.Set("Content-Type", contentType)
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	resp, err := w.client.Do(req)
	if err != nil {
		slog.Warn("security webhook delivery failed", "type", w.cfg.Type, "err", err)
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		slog.Warn("security webhook returned non-2xx status", "type", w.cfg.Type, "status", resp.StatusCode)
	}
}
