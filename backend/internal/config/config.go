package config

import (
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
)

const devFallbackJWTSecret = "nexdrive-dev-jwt-secret-please-set-in-production-2026"

// Config holds all runtime configuration parsed from environment variables.
type Config struct {
	TZ                    string
	AppPort               string
	PublicURL             string
	TrustedProxiesRaw     string
	TrustedProxies        []*net.IPNet
	CookieSecure          bool
	MaxUploadChunkMB      int
	JWTSecret             string
	PostgresHost          string
	PostgresPort          string
	PostgresUser          string
	PostgresPassword      string
	PostgresDB            string
	PostgresSSLMode       string
	RedisHost             string
	RedisPort             string
	RedisPassword         string
	RedisDB               int
	StorageDir            string
	ThumbnailsDir         string
	UploadsDir            string
	InitialAdminEmail     string
	InitialAdminPassword  string
	Mode                  string
	ConverterSidecarURL   string
	GotenbergURL          string
	WorkerConcurrency     int
	FFmpegThreads         int
	JobTimeoutSeconds     int
	TempJobsDir           string
	EnableOCR             bool
	WorkerHealthPort      string
	Version               string
	IsProduction          bool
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

	trustedRaw := getEnv("TRUSTED_PROXIES", "127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16")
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
	} else if len(jwtSecret) < 32 {
		if isProd {
			return nil, fmt.Errorf("JWT_SECRET must be at least 32 characters in production")
		}
		slog.Warn("JWT_SECRET is shorter than 32 characters; consider using a stronger secret")
	}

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

	enableOCR := false
	if raw, ok := os.LookupEnv("ENABLE_OCR"); ok && strings.TrimSpace(raw) != "" {
		parsed, err := strconv.ParseBool(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("invalid ENABLE_OCR value %q: %w", raw, err)
		}
		enableOCR = parsed
	}

	cfg := &Config{
		TZ:                   getEnv("TZ", "UTC"),
		AppPort:              getEnv("APP_PORT", "8080"),
		PublicURL:            publicURL,
		TrustedProxiesRaw:    trustedRaw,
		TrustedProxies:       trustedCIDRs,
		CookieSecure:         cookieSecure,
		MaxUploadChunkMB:     maxChunkMB,
		JWTSecret:            jwtSecret,
		PostgresHost:         getEnv("POSTGRES_HOST", "postgres"),
		PostgresPort:         getEnv("POSTGRES_PORT", "5432"),
		PostgresUser:         getEnv("POSTGRES_USER", "nexdrive"),
		PostgresPassword:     os.Getenv("POSTGRES_PASSWORD"),
		PostgresDB:           getEnv("POSTGRES_DB", "nexdrive"),
		PostgresSSLMode:      getEnv("POSTGRES_SSLMODE", "disable"),
		RedisHost:            getEnv("REDIS_HOST", "redis"),
		RedisPort:            getEnv("REDIS_PORT", "6379"),
		RedisPassword:        os.Getenv("REDIS_PASSWORD"),
		RedisDB:              redisDB,
		StorageDir:           getEnv("STORAGE_DIR", "/data/storage"),
		ThumbnailsDir:        getEnv("THUMBNAILS_DIR", "/data/thumbnails"),
		UploadsDir:           getEnv("UPLOADS_DIR", "/data/uploads"),
		InitialAdminEmail:    strings.TrimSpace(os.Getenv("INITIAL_ADMIN_EMAIL")),
		InitialAdminPassword: os.Getenv("INITIAL_ADMIN_PASSWORD"),
		Mode:                 mode,
		ConverterSidecarURL:  strings.TrimSpace(os.Getenv("CONVERTER_SIDECAR_URL")),
		GotenbergURL:         strings.TrimRight(getEnv("GOTENBERG_URL", "http://gotenberg:3000"), "/"),
		WorkerConcurrency:    workerConcurrency,
		FFmpegThreads:        ffmpegThreads,
		JobTimeoutSeconds:    jobTimeoutSeconds,
		TempJobsDir:          getEnv("TEMP_JOBS_DIR", "/tmp/nexdrive-jobs"),
		EnableOCR:            enableOCR,
		WorkerHealthPort:     getEnv("WORKER_HEALTH_PORT", "8081"),
		Version:              getEnv("NEXDRIVE_VERSION", "1.0.0"),
		IsProduction:         isProd,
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
