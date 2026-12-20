package mailer

import (
	"crypto/tls"
	"fmt"
	"net"
	"net/smtp"
	"strings"
	"time"
)

// Config configures optional SMTP password reset email delivery.
type Config struct {
	Host    string
	Port    int
	User    string
	Pass    string
	From    string
	TLSMode string // "starttls" | "tls" | "none"
}

// Mailer sends plain-text transactional emails over SMTP when configured.
type Mailer struct {
	cfg Config
}

// New creates a Mailer from cfg.
func New(cfg Config) *Mailer {
	if cfg.Port <= 0 {
		cfg.Port = 587
	}
	if cfg.TLSMode == "" {
		cfg.TLSMode = "starttls"
	}
	return &Mailer{cfg: cfg}
}

// Configured reports whether minimum SMTP settings are present.
func (m *Mailer) Configured() bool {
	return m != nil && strings.TrimSpace(m.cfg.Host) != "" && strings.TrimSpace(m.cfg.From) != ""
}

// Send transmits a single plain-text email with CRLF header sanitization.
func (m *Mailer) Send(to, subject, body string) error {
	if !m.Configured() {
		return fmt.Errorf("smtp is not configured")
	}
	cleanTo := sanitizeHeader(to)
	cleanFrom := sanitizeHeader(m.cfg.From)
	cleanSubject := sanitizeHeader(subject)
	addr := net.JoinHostPort(m.cfg.Host, fmt.Sprintf("%d", m.cfg.Port))

	msg := strings.Builder{}
	msg.WriteString("From: " + cleanFrom + "\r\n")
	msg.WriteString("To: " + cleanTo + "\r\n")
	msg.WriteString("Subject: " + cleanSubject + "\r\n")
	msg.WriteString("MIME-Version: 1.0\r\n")
	msg.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
	msg.WriteString("\r\n")
	msg.WriteString(body)

	var client *smtp.Client
	var err error
	dialer := &net.Dialer{Timeout: 10 * time.Second}

	switch strings.ToLower(m.cfg.TLSMode) {
	case "tls":
		conn, dErr := tls.DialWithDialer(dialer, "tcp", addr, &tls.Config{
			ServerName: m.cfg.Host,
			MinVersion: tls.VersionTLS12,
		})
		if dErr != nil {
			return fmt.Errorf("smtp tls dial: %w", dErr)
		}
		client, err = smtp.NewClient(conn, m.cfg.Host)
		if err != nil {
			_ = conn.Close()
			return fmt.Errorf("smtp client: %w", err)
		}
	default:
		conn, dErr := dialer.Dial("tcp", addr)
		if dErr != nil {
			return fmt.Errorf("smtp dial: %w", dErr)
		}
		client, err = smtp.NewClient(conn, m.cfg.Host)
		if err != nil {
			_ = conn.Close()
			return fmt.Errorf("smtp client: %w", err)
		}
		if strings.ToLower(m.cfg.TLSMode) == "starttls" {
			if ok, _ := client.Extension("STARTTLS"); ok {
				if err := client.StartTLS(&tls.Config{
					ServerName: m.cfg.Host,
					MinVersion: tls.VersionTLS12,
				}); err != nil {
					_ = client.Close()
					return fmt.Errorf("smtp starttls: %w", err)
				}
			}
		}
	}
	defer client.Close()

	if strings.TrimSpace(m.cfg.User) != "" {
		auth := smtp.PlainAuth("", m.cfg.User, m.cfg.Pass, m.cfg.Host)
		if err := client.Auth(auth); err != nil {
			return fmt.Errorf("smtp auth: %w", err)
		}
	}
	if err := client.Mail(cleanFrom); err != nil {
		return fmt.Errorf("smtp mail from: %w", err)
	}
	if err := client.Rcpt(cleanTo); err != nil {
		return fmt.Errorf("smtp rcpt to: %w", err)
	}
	w, err := client.Data()
	if err != nil {
		return fmt.Errorf("smtp data: %w", err)
	}
	if _, err := w.Write([]byte(msg.String())); err != nil {
		_ = w.Close()
		return fmt.Errorf("smtp write: %w", err)
	}
	if err := w.Close(); err != nil {
		return fmt.Errorf("smtp data close: %w", err)
	}
	_ = client.Quit()
	return nil
}

func sanitizeHeader(s string) string {
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ReplaceAll(s, "\n", "")
	return strings.TrimSpace(s)
}
