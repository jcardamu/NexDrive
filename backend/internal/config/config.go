package config

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
)

const (
	devFallbackJWTSecret       = "nexdrive-dev-jwt-secret-please-set-in-production-2026"
	devFallbackEncryptionKey   = "nexdrive-dev-encryption-key-please-set-in-production-2026"
	// DevFallbackOfficeJWTSecret is the shared development-only fallback secret for Office/WOPI and office-autosleep.
	DevFallbackOfficeJWTSecret = "nexdrive-dev-office-jwt-secret-please-set-in-production-2026"
)

// Config holds all runtime configuration parsed from environment variables.
type Config struct {
	TZ                      string
	AppPort                 string
	PublicURL               string
	TrustedProxiesRaw       string
	TrustedProxies          []*net.IPNet
	CookieSecure            bool
	MaxUploadChunkMB        int
	JWTSecret               string
	AppEncryptionKey        string
	SessionMaxAgeHours      int
	SessionForceMidnight    bool
	SessionIdleTimeoutHours int
	JWTAccessTTLMinutes     int
	LoginMaxAttempts        int
	LockoutDurationMinutes  int
	PasswordMinLength       int
	Require2FAForAdmins     bool
	Require2FAAllUsers      bool
	MFATrustDays            int
	QRLoginEnabled          bool
	EnableMobileAPI         bool
	MobileAllowedOrigins    []string
	OAuthGoogleClientID     string
	OAuthGoogleClientSecret string
	OAuthGitHubClientID     string
	OAuthGitHubClientSecret string
	OAuthAutoRegister       bool
	OAuthLinkByVerifiedEmail bool
	OAuthAllowedEmails      []string
	OAuthAllowedDomains     []string
	OAuthRedirectBaseURL    string
	SMTPHost                string
	SMTPPort                int
	SMTPUser                string
	SMTPPass                string
	SMTPFrom                string
	SMTPTLSMode             string
	SecurityWebhookURL      string
	SecurityWebhookFormat   string
	SecurityWebhookToken    string
	SecurityWebhookChatID   string
	EnableAntivirus         bool
	ClamAVAddr              string
	PostgresHost            string
	PostgresPort            string
	PostgresUser            string
	PostgresPassword        string
	PostgresDB               string
	PostgresSSLMode          string
	PGMaxConns               int
	PGMinConns               int
	RedisHost                string
	RedisPort                string
	RedisPassword            string
	RedisDB                  int
	StorageDir               string
	ThumbnailsDir            string
	UploadsDir               string
	InitialAdminEmail        string
	InitialAdminPassword     string
	Mode                     string
	ConverterSidecarURL      string
	GotenbergURL             string
	WorkerConcurrency        int
	FFmpegThreads            int
	JobTimeoutSeconds        int
	AsynqPollIntervalSeconds int
	Argon2MaxConcurrency     int
	TempJobsDir              string
	EnableOCR               bool
	WorkerHealthPort        string
	EnableOfficeSuite         bool
	OfficeJWTSecret           string
	OfficeAutoSleep           bool
	OfficeAutoSleepURL        string
	OfficeIdleShutdownMinutes int
	CollaboraInternalHost     string
	CollaboraInternalURL      string
	OnlyOfficeInternalHost    string
	OnlyOfficeInternalURL     string
	InternalBackendURL        string
	EnableBgRemover           bool
	BgRemoverURL              string
	BgRemoverDefaultProfile   string
	BgRemoverIdleTimeoutMin   int
	BgRemoverBrowserFallback  bool
	Version                   string
	IsProduction              bool
}

// Load parses environment variables and validates derived settings.
func Load() (*Config, error) {
	envMode := strings.ToLower(strings.TrimSpace(getEnv("NEXDRIVE_ENV", getEnv("APP_ENV", ""))))
	isProd := envMode == "production" || envMode == "prod"

	publicURL := strings.TrimRight(getEnv("PUBLIC_URL", "http://localhost:8080"), "/")
	if isProd || strings.HasPrefix(strings.ToLower(publicURL), "https://") {
		// Note: HTTPS public URL does not force prod mode if NEXDRIVE_ENV is unset,
		// only explicit envMode marks production; COOKIE_SECURE still auto-derives from HTTPS.
	}

	cookieSecure := strings.HasPrefix(strings.ToLower(publicURL), "https://")
	if raw, ok := os.LookupEnv("COOKIE_SECURE"); ok && strings.TrimSpace(raw) != "" {
		parsed, err := strconv.ParseBool(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("invalid COOKIE_SECURE value %q: %w", raw, err)
		}
		cookieSecure = parsed
	}

	trustedRaw := getEnv("TRUSTED_PROXIES", "127.0.0.1/32,::1/128,172.16.0.0/12")
	trustedCIDRs, err := parseCIDRs(trustedRaw)
	if err != nil {
		return nil, fmt.Errorf("invalid TRUSTED_PROXIES: %w", err)
	}

	maxChunkMB := 10
	if raw := strings.TrimSpace(os.Getenv("MAX_UPLOAD_CHUNK_MB")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 100 {
			return nil, fmt.Errorf("MAX_UPLOAD_CHUNK_MB must be an integer between 1 and 100, got %q", raw)
		}
		maxChunkMB = v
	}

	jwtSecret := os.Getenv("JWT_SECRET")
	if strings.TrimSpace(jwtSecret) == "" {
		if isProd {
			return nil, fmt.Errorf("JWT_SECRET is required in production")
		}
		slog.Warn("JWT_SECRET is not set; using development fallback secret (do NOT use in production)")
		jwtSecret = devFallbackJWTSecret
	} else {
		if isProd && isPlaceholderSecret(jwtSecret) {
			return nil, fmt.Errorf("JWT_SECRET must not use a placeholder or dev secret in production")
		}
		if len(jwtSecret) < 32 {
			if isProd {
				return nil, fmt.Errorf("JWT_SECRET must be at least 32 characters in production")
			}
			slog.Warn("JWT_SECRET is shorter than 32 characters; consider using a stronger secret")
		}
	}

	appEncKey := strings.TrimSpace(os.Getenv("APP_ENCRYPTION_KEY"))
	if appEncKey == "" {
		if isProd {
			return nil, fmt.Errorf("APP_ENCRYPTION_KEY is required in production")
		}
		slog.Warn("APP_ENCRYPTION_KEY is not set; using development fallback key (do NOT use in production)")
		appEncKey = devFallbackEncryptionKey
	} else {
		if isProd && isPlaceholderSecret(appEncKey) {
			return nil, fmt.Errorf("APP_ENCRYPTION_KEY must not use a placeholder or dev secret in production")
		}
		if !isValidEncryptionKey(appEncKey) {
			return nil, fmt.Errorf("APP_ENCRYPTION_KEY must be at least 32 bytes (64 hex chars, base64 >= 32 bytes, or raw >= 32 bytes)")
		}
	}

	sessionMaxAgeHours, err := parseIntEnv("SESSION_MAX_AGE_HOURS", 24, 1, 8760)
	if err != nil {
		return nil, err
	}
	sessionForceMidnight, err := parseBoolEnv("SESSION_FORCE_MIDNIGHT_RESET", false)
	if err != nil {
		return nil, err
	}
	sessionIdleTimeoutHours, err := parseIntEnv("SESSION_IDLE_TIMEOUT_HOURS", 6, 1, 720)
	if err != nil {
		return nil, err
	}
	jwtAccessTTLMinutes, err := parseIntEnv("JWT_ACCESS_TTL_MINUTES", 15, 1, 1440)
	if err != nil {
		return nil, err
	}
	loginMaxAttempts, err := parseIntEnv("LOGIN_MAX_ATTEMPTS", 5, 1, 100)
	if err != nil {
		return nil, err
	}
	lockoutDurationMinutes, err := parseIntEnv("LOCKOUT_DURATION_MINUTES", 60, 1, 10080)
	if err != nil {
		return nil, err
	}
	passwordMinLength, err := parseIntEnv("PASSWORD_MIN_LENGTH", 12, 8, 128)
	if err != nil {
		return nil, err
	}
	require2FAForAdmins, err := parseBoolEnv("REQUIRE_2FA_FOR_ADMINS", false)
	if err != nil {
		return nil, err
	}
	require2FAAllUsers, err := parseBoolEnv("REQUIRE_2FA_ALL_USERS", true)
	if err != nil {
		return nil, err
	}
	mfaTrustDays, err := parseIntEnv("MFA_TRUST_DAYS", 7, 0, 30)
	if err != nil {
		return nil, err
	}
	qrLoginEnabled, err := parseBoolEnv("QR_LOGIN_ENABLED", true)
	if err != nil {
		return nil, err
	}
	enableMobileAPI, err := parseBoolEnv("ENABLE_MOBILE_API", true)
	if err != nil {
		return nil, err
	}
	mobileAllowedOrigins := parseCSVList(getEnv("MOBILE_ALLOWED_ORIGINS", "capacitor://localhost,http://localhost,https://localhost"), false)
	oauthAutoRegister, err := parseBoolEnv("OAUTH_AUTO_REGISTER", false)
	if err != nil {
		return nil, err
	}
	oauthLinkByVerifiedEmail, err := parseBoolEnv("OAUTH_LINK_BY_VERIFIED_EMAIL", true)
	if err != nil {
		return nil, err
	}
	oauthAllowedEmails := parseCSVList(os.Getenv("OAUTH_ALLOWED_EMAILS"), true)
	oauthAllowedDomains := parseCSVList(os.Getenv("OAUTH_ALLOWED_DOMAINS"), true)
	oauthRedirectBaseURL := strings.TrimRight(strings.TrimSpace(os.Getenv("OAUTH_REDIRECT_BASE_URL")), "/")

	smtpPort, err := parseIntEnv("SMTP_PORT", 587, 1, 65535)
	if err != nil {
		return nil, err
	}
	smtpTLSMode := strings.ToLower(strings.TrimSpace(getEnv("SMTP_TLS_MODE", "starttls")))
	switch smtpTLSMode {
	case "starttls", "tls", "none":
	default:
		return nil, fmt.Errorf("SMTP_TLS_MODE must be one of starttls, tls, none; got %q", smtpTLSMode)
	}

	webhookFormat := strings.ToLower(strings.TrimSpace(getEnv("SECURITY_WEBHOOK_FORMAT", "generic")))
	switch webhookFormat {
	case "generic", "discord", "ntfy", "telegram":
	default:
		return nil, fmt.Errorf("SECURITY_WEBHOOK_FORMAT must be one of generic, discord, ntfy, telegram; got %q", webhookFormat)
	}

	enableAntivirus, err := parseBoolEnv("ENABLE_ANTIVIRUS", false)
	if err != nil {
		return nil, err
	}

	enableOfficeSuite, err := parseBoolEnv("ENABLE_OFFICE_SUITE", false)
	if err != nil {
		return nil, err
	}

	officeJWTSecret := strings.TrimSpace(os.Getenv("OFFICE_JWT_SECRET"))
	if enableOfficeSuite {
		if officeJWTSecret == "" {
			if isProd {
				return nil, fmt.Errorf("OFFICE_JWT_SECRET is required in production when ENABLE_OFFICE_SUITE=true")
			}
			slog.Warn("OFFICE_JWT_SECRET is not set; using development fallback secret (do NOT use in production)")
			officeJWTSecret = DevFallbackOfficeJWTSecret
		} else {
			if isProd && isPlaceholderSecret(officeJWTSecret) {
				return nil, fmt.Errorf("OFFICE_JWT_SECRET must not use a placeholder or dev secret in production")
			}
			if len(officeJWTSecret) < 32 {
				if isProd {
					return nil, fmt.Errorf("OFFICE_JWT_SECRET must be at least 32 characters in production")
				}
				slog.Warn("OFFICE_JWT_SECRET is shorter than 32 characters; consider using a stronger secret")
			}
			if officeJWTSecret == jwtSecret {
				if isProd {
					return nil, fmt.Errorf("OFFICE_JWT_SECRET must be distinct from JWT_SECRET in production")
				}
				slog.Warn("OFFICE_JWT_SECRET matches JWT_SECRET; use a distinct secret in production")
			}
		}
	}

	officeAutoSleep, err := parseBoolEnv("OFFICE_AUTOSLEEP", false)
	if err != nil {
		return nil, err
	}
	officeAutoSleepURL := strings.TrimRight(getEnv("OFFICE_AUTOSLEEP_URL", "http://office-autosleep:8082"), "/")
	officeIdleShutdownMinutes, err := parseIntEnv("OFFICE_IDLE_SHUTDOWN_MINUTES", 20, 1, 1440)
	if err != nil {
		return nil, err
	}

	collaboraInternalURL := strings.TrimRight(getEnv("COLLABORA_INTERNAL_URL", "http://collabora:9980"), "/")
	collaboraInternalHost := strings.ToLower(strings.TrimSpace(getEnv("COLLABORA_INTERNAL_HOST", "")))
	if collaboraInternalHost == "" {
		if u, err := url.Parse(collaboraInternalURL); err == nil && strings.TrimSpace(u.Hostname()) != "" {
			collaboraInternalHost = strings.ToLower(strings.TrimSpace(u.Hostname()))
		} else {
			collaboraInternalHost = "collabora"
		}
	}
	onlyOfficeInternalHost := strings.ToLower(strings.TrimSpace(getEnv("ONLYOFFICE_INTERNAL_HOST", "onlyoffice")))
	onlyOfficeInternalURL := strings.TrimRight(getEnv("ONLYOFFICE_INTERNAL_URL", "http://onlyoffice:80"), "/")
	internalBackendURL := strings.TrimRight(getEnv("INTERNAL_BACKEND_URL", "http://backend:8080"), "/")

	redisDB := 0
	if raw := strings.TrimSpace(os.Getenv("REDIS_DB")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 0 || v > 15 {
			return nil, fmt.Errorf("REDIS_DB must be between 0 and 15, got %q", raw)
		}
		redisDB = v
	}

	mode := strings.ToLower(strings.TrimSpace(getEnv("MODE", "all")))
	switch mode {
	case "all", "api", "worker":
	default:
		return nil, fmt.Errorf("MODE must be one of all, api, worker; got %q", mode)
	}

	workerConcurrency := 2
	if raw := strings.TrimSpace(os.Getenv("WORKER_CONCURRENCY")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 64 {
			return nil, fmt.Errorf("WORKER_CONCURRENCY must be an integer between 1 and 64, got %q", raw)
		}
		workerConcurrency = v
	}

	ffmpegThreads := 2
	if raw := strings.TrimSpace(os.Getenv("FFMPEG_THREADS")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 64 {
			return nil, fmt.Errorf("FFMPEG_THREADS must be an integer between 1 and 64, got %q", raw)
		}
		ffmpegThreads = v
	}

	jobTimeoutSeconds := 300
	if raw := strings.TrimSpace(os.Getenv("JOB_TIMEOUT_SECONDS")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 10 || v > 86400 {
			return nil, fmt.Errorf("JOB_TIMEOUT_SECONDS must be an integer between 10 and 86400, got %q", raw)
		}
		jobTimeoutSeconds = v
	}

	defaultPGMaxConns := 12
	defaultPGMinConns := 1
	if mode == "worker" {
		defaultPGMaxConns = 4
		defaultPGMinConns = 0
	}
	pgMaxConns, err := parseIntEnv("PG_MAX_CONNS", defaultPGMaxConns, 1, 100)
	if err != nil {
		return nil, err
	}
	pgMinConns, err := parseIntEnv("PG_MIN_CONNS", defaultPGMinConns, 0, pgMaxConns)
	if err != nil {
		return nil, err
	}

	asynqPollIntervalSeconds, err := parseIntEnv("ASYNQ_POLL_INTERVAL_SECONDS", 5, 1, 60)
	if err != nil {
		return nil, err
	}

	argon2MaxConcurrency, err := parseIntEnv("ARGON2_MAX_CONCURRENCY", 2, 1, 32)
	if err != nil {
		return nil, err
	}

	enableOCR := false
	if raw, ok := os.LookupEnv("ENABLE_OCR"); ok && strings.TrimSpace(raw) != "" {
		parsed, err := strconv.ParseBool(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("invalid ENABLE_OCR value %q: %w", raw, err)
		}
		enableOCR = parsed
	}

	enableBgRemover, err := parseBoolEnv("ENABLE_BG_REMOVER", false)
	if err != nil {
		return nil, err
	}
	bgRemoverURL := strings.TrimRight(getEnv("BG_REMOVER_URL", "http://bg-remover:8083"), "/")
	bgRemoverDefaultProfile := strings.ToLower(strings.TrimSpace(getEnv("BG_REMOVER_DEFAULT_PROFILE", "balanced")))
	switch bgRemoverDefaultProfile {
	case "balanced", "portrait", "product", "anime":
	default:
		return nil, fmt.Errorf("BG_REMOVER_DEFAULT_PROFILE must be one of balanced, portrait, product, anime; got %q", bgRemoverDefaultProfile)
	}
	bgRemoverIdleTimeoutMin, err := parseIntEnv("BG_REMOVER_IDLE_TIMEOUT_MINUTES", 5, 1, 120)
	if err != nil {
		return nil, err
	}
	bgRemoverBrowserFallback, err := parseBoolEnv("BG_REMOVER_ALLOW_BROWSER_FALLBACK", true)
	if err != nil {
		return nil, err
	}

	cfg := &Config{
		TZ:                      getEnv("TZ", "UTC"),
		AppPort:                 getEnv("APP_PORT", "8080"),
		PublicURL:               publicURL,
		TrustedProxiesRaw:       trustedRaw,
		TrustedProxies:          trustedCIDRs,
		CookieSecure:            cookieSecure,
		MaxUploadChunkMB:        maxChunkMB,
		JWTSecret:               jwtSecret,
		AppEncryptionKey:        appEncKey,
		SessionMaxAgeHours:      sessionMaxAgeHours,
		SessionForceMidnight:    sessionForceMidnight,
		SessionIdleTimeoutHours: sessionIdleTimeoutHours,
		JWTAccessTTLMinutes:     jwtAccessTTLMinutes,
		LoginMaxAttempts:        loginMaxAttempts,
		LockoutDurationMinutes:  lockoutDurationMinutes,
		PasswordMinLength:       passwordMinLength,
		Require2FAForAdmins:     require2FAForAdmins,
		Require2FAAllUsers:      require2FAAllUsers,
		MFATrustDays:            mfaTrustDays,
		QRLoginEnabled:          qrLoginEnabled,
		EnableMobileAPI:         enableMobileAPI,
		MobileAllowedOrigins:    mobileAllowedOrigins,
		OAuthGoogleClientID:     strings.TrimSpace(os.Getenv("OAUTH_GOOGLE_CLIENT_ID")),
		OAuthGoogleClientSecret: strings.TrimSpace(os.Getenv("OAUTH_GOOGLE_CLIENT_SECRET")),
		OAuthGitHubClientID:     strings.TrimSpace(os.Getenv("OAUTH_GITHUB_CLIENT_ID")),
		OAuthGitHubClientSecret: strings.TrimSpace(os.Getenv("OAUTH_GITHUB_CLIENT_SECRET")),
		OAuthAutoRegister:       oauthAutoRegister,
		OAuthLinkByVerifiedEmail: oauthLinkByVerifiedEmail,
		OAuthAllowedEmails:      oauthAllowedEmails,
		OAuthAllowedDomains:     oauthAllowedDomains,
		OAuthRedirectBaseURL:    oauthRedirectBaseURL,
		SMTPHost:                strings.TrimSpace(os.Getenv("SMTP_HOST")),
		SMTPPort:                smtpPort,
		SMTPUser:                strings.TrimSpace(os.Getenv("SMTP_USER")),
		SMTPPass:                os.Getenv("SMTP_PASS"),
		SMTPFrom:                strings.TrimSpace(os.Getenv("SMTP_FROM")),
		SMTPTLSMode:             smtpTLSMode,
		SecurityWebhookURL:      strings.TrimSpace(os.Getenv("SECURITY_WEBHOOK_URL")),
		SecurityWebhookFormat:   webhookFormat,
		SecurityWebhookToken:    strings.TrimSpace(os.Getenv("SECURITY_WEBHOOK_TOKEN")),
		SecurityWebhookChatID:   strings.TrimSpace(os.Getenv("SECURITY_WEBHOOK_CHAT_ID")),
		EnableAntivirus:         enableAntivirus,
		ClamAVAddr:              getEnv("CLAMAV_ADDR", "clamav:3310"),
		PostgresHost:            getEnv("POSTGRES_HOST", "postgres"),
		PostgresPort:            getEnv("POSTGRES_PORT", "5432"),
		PostgresUser:            getEnv("POSTGRES_USER", "nexdrive"),
		PostgresPassword:        os.Getenv("POSTGRES_PASSWORD"),
		PostgresDB:               getEnv("POSTGRES_DB", "nexdrive"),
		PostgresSSLMode:          getEnv("POSTGRES_SSLMODE", "disable"),
		PGMaxConns:               pgMaxConns,
		PGMinConns:               pgMinConns,
		RedisHost:                getEnv("REDIS_HOST", "redis"),
		RedisPort:                getEnv("REDIS_PORT", "6379"),
		RedisPassword:            os.Getenv("REDIS_PASSWORD"),
		RedisDB:                  redisDB,
		StorageDir:               getEnv("STORAGE_DIR", "/data/storage"),
		ThumbnailsDir:            getEnv("THUMBNAILS_DIR", "/data/thumbnails"),
		UploadsDir:               getEnv("UPLOADS_DIR", "/data/uploads"),
		InitialAdminEmail:        strings.TrimSpace(os.Getenv("INITIAL_ADMIN_EMAIL")),
		InitialAdminPassword:     os.Getenv("INITIAL_ADMIN_PASSWORD"),
		Mode:                     mode,
		ConverterSidecarURL:      strings.TrimSpace(os.Getenv("CONVERTER_SIDECAR_URL")),
		GotenbergURL:             strings.TrimRight(getEnv("GOTENBERG_URL", "http://gotenberg:3000"), "/"),
		WorkerConcurrency:        workerConcurrency,
		FFmpegThreads:            ffmpegThreads,
		JobTimeoutSeconds:        jobTimeoutSeconds,
		AsynqPollIntervalSeconds: asynqPollIntervalSeconds,
		Argon2MaxConcurrency:     argon2MaxConcurrency,
		TempJobsDir:              getEnv("TEMP_JOBS_DIR", "/tmp/nexdrive-jobs"),
		EnableOCR:               enableOCR,
		WorkerHealthPort:        getEnv("WORKER_HEALTH_PORT", "8081"),
		EnableOfficeSuite:         enableOfficeSuite,
		OfficeJWTSecret:           officeJWTSecret,
		OfficeAutoSleep:           officeAutoSleep,
		OfficeAutoSleepURL:        officeAutoSleepURL,
		OfficeIdleShutdownMinutes: officeIdleShutdownMinutes,
		CollaboraInternalHost:     collaboraInternalHost,
		CollaboraInternalURL:      collaboraInternalURL,
		OnlyOfficeInternalHost:    onlyOfficeInternalHost,
		OnlyOfficeInternalURL:     onlyOfficeInternalURL,
		InternalBackendURL:        internalBackendURL,
		EnableBgRemover:           enableBgRemover,
		BgRemoverURL:              bgRemoverURL,
		BgRemoverDefaultProfile:   bgRemoverDefaultProfile,
		BgRemoverIdleTimeoutMin:   bgRemoverIdleTimeoutMin,
		BgRemoverBrowserFallback:  bgRemoverBrowserFallback,
		Version:                   getEnv("NEXDRIVE_VERSION", "1.0.0"),
		IsProduction:              isProd,
	}

	return cfg, nil
}

// PostgresDSN returns a standard postgres:// connection string for pgxpool.
func (c *Config) PostgresDSN() string {
	return c.buildPostgresURL("postgres")
}

// MigrateDSN returns a pgx5:// connection string for golang-migrate.
func (c *Config) MigrateDSN() string {
	return c.buildPostgresURL("pgx5")
}

func (c *Config) buildPostgresURL(scheme string) string {
	u := &url.URL{
		Scheme: scheme,
		User:   url.UserPassword(c.PostgresUser, c.PostgresPassword),
		Host:   net.JoinHostPort(c.PostgresHost, c.PostgresPort),
		Path:   "/" + strings.TrimPrefix(c.PostgresDB, "/"),
	}
	q := u.Query()
	q.Set("sslmode", c.PostgresSSLMode)
	u.RawQuery = q.Encode()
	return u.String()
}

// RedisAddr returns host:port for Redis connections.
func (c *Config) RedisAddr() string {
	return net.JoinHostPort(c.RedisHost, c.RedisPort)
}

// SMTPConfigured reports whether optional SMTP password-reset delivery is configured.
func (c *Config) SMTPConfigured() bool {
	return c != nil && strings.TrimSpace(c.SMTPHost) != "" && strings.TrimSpace(c.SMTPFrom) != ""
}

// EnabledOAuthProviders returns the list of OAuth2 providers that have both client ID and secret configured.
func (c *Config) EnabledOAuthProviders() []string {
	if c == nil {
		return []string{}
	}
	providers := make([]string, 0, 2)
	if strings.TrimSpace(c.OAuthGoogleClientID) != "" && strings.TrimSpace(c.OAuthGoogleClientSecret) != "" {
		providers = append(providers, "google")
	}
	if strings.TrimSpace(c.OAuthGitHubClientID) != "" && strings.TrimSpace(c.OAuthGitHubClientSecret) != "" {
		providers = append(providers, "github")
	}
	return providers
}

// OAuthCallbackBaseURL returns the base URL used to build OAuth2 callback URLs.
func (c *Config) OAuthCallbackBaseURL() string {
	if c == nil {
		return ""
	}
	if strings.TrimSpace(c.OAuthRedirectBaseURL) != "" {
		return strings.TrimRight(strings.TrimSpace(c.OAuthRedirectBaseURL), "/")
	}
	return strings.TrimRight(strings.TrimSpace(c.PublicURL), "/")
}

func parseCSVList(raw string, lower bool) []string {
	var out []string
	seen := make(map[string]struct{})
	for _, part := range strings.Split(raw, ",") {
		item := strings.TrimSpace(part)
		if item == "" {
			continue
		}
		if lower {
			item = strings.ToLower(item)
		}
		if _, dup := seen[item]; dup {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
	}
	return out
}

func getEnv(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return fallback
}

func parseCIDRs(raw string) ([]*net.IPNet, error) {
	var nets []*net.IPNet
	for _, part := range strings.Split(raw, ",") {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		if !strings.Contains(p, "/") {
			ip := net.ParseIP(p)
			if ip == nil {
				return nil, fmt.Errorf("invalid IP or CIDR %q", p)
			}
			if ip.To4() != nil {
				p += "/32"
			} else {
				p += "/128"
			}
		}
		_, cidr, err := net.ParseCIDR(p)
		if err != nil {
			return nil, fmt.Errorf("invalid CIDR %q: %w", p, err)
		}
		nets = append(nets, cidr)
	}
	return nets, nil
}

func isPlaceholderSecret(val string) bool {
	lower := strings.ToLower(strings.TrimSpace(val))
	return strings.Contains(lower, "change_me") ||
		strings.Contains(lower, "dev_only") ||
		val == devFallbackJWTSecret ||
		val == devFallbackEncryptionKey ||
		val == DevFallbackOfficeJWTSecret
}

func isValidEncryptionKey(secret string) bool {
	s := strings.TrimSpace(secret)
	if len(s) == 64 {
		if _, err := hex.DecodeString(s); err == nil {
			return true
		}
	}
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		if decoded, err := enc.DecodeString(s); err == nil && len(decoded) >= 32 {
			return true
		}
	}
	return len([]byte(s)) >= 32
}

func parseIntEnv(key string, fallback, minVal, maxVal int) (int, error) {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback, nil
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < minVal || v > maxVal {
		return 0, fmt.Errorf("%s must be an integer between %d and %d, got %q", key, minVal, maxVal, raw)
	}
	return v, nil
}

func parseBoolEnv(key string, fallback bool) (bool, error) {
	raw, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(raw) == "" {
		return fallback, nil
	}
	parsed, err := strconv.ParseBool(strings.TrimSpace(raw))
	if err != nil {
		return false, fmt.Errorf("invalid %s value %q: %w", key, raw, err)
	}
	return parsed, nil
}
