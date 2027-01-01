package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/bgremover"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/database"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/handlers"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/mailer"
	"github.com/nexdrive/backend/internal/office"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "healthcheck":
			os.Exit(runHealthcheckCLI(os.Args[2:]))
		case "unlock":
			os.Exit(runUnlockCLI(os.Args[2:]))
		case "reset-2fa":
			os.Exit(runReset2FACLI(os.Args[2:]))
		case "reset-password":
			os.Exit(runResetPasswordCLI(os.Args[2:]))
		case "office-controller":
			ctrlCtx, ctrlStop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
			defer ctrlStop()
			if err := office.RunController(ctrlCtx); err != nil {
				slog.Error("office-controller exited with error", "err", err)
				os.Exit(1)
			}
			return
		}
	}

	cfg, err := config.Load()
	if err != nil {
		slog.Error("configuration error", "err", err)
		os.Exit(1)
	}
	auth.ConfigureArgon2Concurrency(cfg.Argon2MaxConcurrency)

	cryptoSvc, err := security.NewCrypto(cfg.AppEncryptionKey)
	if err != nil {
		slog.Error("encryption key initialization failed", "err", err)
		os.Exit(1)
	}

	if cfg.TZ != "" {
		if loc, err := time.LoadLocation(cfg.TZ); err == nil {
			time.Local = loc
		} else {
			slog.Warn("failed to load timezone, falling back to UTC", "tz", cfg.TZ, "err", err)
		}
	}

	rootCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := retryStartup(rootCtx, "database migrations", 15, time.Second, func() error {
		return database.RunMigrations(cfg.MigrateDSN())
	}); err != nil {
		slog.Error("database migration failed", "err", err)
		os.Exit(1)
	}

	var pool *pgxpool.Pool
	poolOpts := database.PoolOptions{
		MaxConns:        int32(cfg.PGMaxConns),
		MinConns:        int32(cfg.PGMinConns),
		MaxConnLifetime: 30 * time.Minute,
		MaxConnIdleTime: 2 * time.Minute,
	}
	if err := retryStartup(rootCtx, "postgres connection", 15, time.Second, func() error {
		var cErr error
		pool, cErr = database.ConnectWithOptions(rootCtx, cfg.PostgresDSN(), poolOpts)
		return cErr
	}); err != nil {
		slog.Error("postgres connection failed", "err", err)
		os.Exit(1)
	}
	defer pool.Close()
	slog.Info("postgres pool initialized", "mode", cfg.Mode, "max_conns", poolOpts.MaxConns, "min_conns", poolOpts.MinConns)

	if err := database.EnsureBootstrap(rootCtx, pool, cfg, auth.HashPassword); err != nil {
		slog.Error("bootstrap failed", "err", err)
		os.Exit(1)
	}

	store, err := storage.NewLocalStorage(cfg.StorageDir, cfg.ThumbnailsDir, cfg.UploadsDir)
	if err != nil {
		slog.Error("storage initialization failed", "err", err)
		os.Exit(1)
	}

	if err := storage.MigrateLegacyBlobs(rootCtx, pool, store); err != nil {
		slog.Warn("legacy storage migration encountered an error", "err", err)
	}

	rdb := redis.NewClient(&redis.Options{
		Addr:     cfg.RedisAddr(),
		Password: cfg.RedisPassword,
		DB:       cfg.RedisDB,
	})
	defer rdb.Close()

	pingCtx, pingCancel := context.WithTimeout(rootCtx, 5*time.Second)
	if err := rdb.Ping(pingCtx).Err(); err != nil {
		slog.Warn("initial redis ping failed (will keep retrying)", "err", err)
	}
	pingCancel()

	lockoutSvc := security.NewLockoutService(
		rdb,
		time.Duration(cfg.LockoutDurationMinutes)*time.Minute,
		cfg.LoginMaxAttempts,
	)
	rateLimiter := security.NewRateLimiter(rdb)
	webhookNotifier := security.NewWebhookNotifier(security.WebhookConfig{
		URL:    cfg.SecurityWebhookURL,
		Type:   cfg.SecurityWebhookFormat,
		Token:  cfg.SecurityWebhookToken,
		ChatID: cfg.SecurityWebhookChatID,
	})
	go webhookNotifier.Run(rootCtx)
	auditLogger := security.NewAuditLogger(pool, webhookNotifier)
	totpSvc := security.NewTOTPService("NexDrive")
	passwordPolicy := security.NewPasswordPolicy(cfg.PasswordMinLength)

	permEval := permissions.NewEvaluator(pool)
	evtPub := events.NewPublisher(rdb)
	jobClient := jobs.NewClient(cfg, rdb)
	defer jobClient.Close()

	procDeps := jobs.ProcessorDeps{
		Pool:        pool,
		Storage:     store,
		Perm:        permEval,
		Events:      evtPub,
		Jobs:        jobClient,
		TempJobsDir: cfg.TempJobsDir,
	}
	thumbGen := jobs.NewThumbnailGenerator(procDeps)
	bgRemoverClient := bgremover.NewClient(cfg)

	convCfg := jobs.ConverterConfig{
		GotenbergURL:  cfg.GotenbergURL,
		FFmpegThreads: cfg.FFmpegThreads,
		HTTPClient:    &http.Client{Timeout: time.Duration(cfg.JobTimeoutSeconds) * time.Second},
	}

	registry := jobs.NewProcessorRegistry()
	registry.Register(&jobs.ThumbnailProcessor{Gen: thumbGen})
	registry.Register(&jobs.SidecarConverterProcessor{
		SidecarURL: cfg.ConverterSidecarURL,
		HTTPClient: &http.Client{Timeout: 5 * time.Minute},
		Deps:       procDeps,
	})
	registry.Register(&jobs.PdfCompressProcessor{Deps: procDeps})
	registry.Register(&jobs.PdfProtectProcessor{Deps: procDeps})
	registry.Register(&jobs.PdfUnlockProcessor{Deps: procDeps})
	registry.Register(&jobs.PdfWatermarkProcessor{Deps: procDeps})
	registry.Register(&jobs.PdfPageNumbersProcessor{Deps: procDeps})
	registry.Register(&jobs.PdfExtractProcessor{Deps: procDeps})
	registry.Register(&jobs.PdfMergeProcessor{Deps: procDeps})
	registry.Register(&jobs.PdfOcrProcessor{Deps: procDeps, Enabled: cfg.EnableOCR})
	registry.Register(&jobs.FileConvertProcessor{Deps: procDeps, Cfg: convCfg})
	registry.Register(&jobs.FileConvertBatchProcessor{Deps: procDeps, Cfg: convCfg})
	registry.Register(&jobs.ImagesToPdfProcessor{Deps: procDeps, Cfg: convCfg})
	registry.Register(&jobs.ArchiveCompressProcessor{Deps: procDeps})
	registry.Register(&jobs.ArchiveExtractProcessor{Deps: procDeps})
	registry.Register(&jobs.ImageRemoveBgBatchProcessor{
		Deps:      procDeps,
		BGRemover: bgRemoverClient,
		Thumbs:    thumbGen,
		Audit:     auditLogger,
	})

	var worker *jobs.Worker
	if cfg.Mode == "all" || cfg.Mode == "worker" {
		worker, err = jobs.NewWorker(cfg, pool, rdb, store, evtPub, registry, thumbGen)
		if err != nil {
			slog.Error("worker initialization failed", "err", err)
			os.Exit(1)
		}
		if err := worker.Start(); err != nil {
			slog.Error("worker start failed", "err", err)
			os.Exit(1)
		}
	}

	var httpServer *http.Server
	httpErrCh := make(chan error, 1)

	if cfg.Mode == "all" || cfg.Mode == "api" {
		hub := events.NewHub(rdb, permEval)
		go hub.Run(rootCtx)

		jwtMgr := auth.NewJWTManager(cfg.JWTSecret)
		officeSvc := office.NewService(cfg, pool, rdb, store, permEval, evtPub, auditLogger)
		smtpMailer := mailer.New(mailer.Config{
			Host:    cfg.SMTPHost,
			Port:    cfg.SMTPPort,
			User:    cfg.SMTPUser,
			Pass:    cfg.SMTPPass,
			From:    cfg.SMTPFrom,
			TLSMode: cfg.SMTPTLSMode,
		})
		h := &handlers.Handler{
			Cfg:         cfg,
			Pool:        pool,
			RDB:         rdb,
			JWT:         jwtMgr,
			Storage:     store,
			Perm:        permEval,
			Events:      evtPub,
			Hub:         hub,
			Jobs:        jobClient,
			Thumbs:      thumbGen,
			Registry:    registry,
			Crypto:      cryptoSvc,
			Lockout:     lockoutSvc,
			RateLimiter: rateLimiter,
			Audit:       auditLogger,
			TOTP:        totpSvc,
			Passwords:   passwordPolicy,
			Office:      officeSvc,
			Mailer:      smtpMailer,
			BGRemover:   bgRemoverClient,
		}

		httpServer = &http.Server{
			Addr:              ":" + cfg.AppPort,
			Handler:           h.Router(),
			ReadHeaderTimeout: 15 * time.Second,
			WriteTimeout:      0, // Required for SSE, large file downloads, and streaming ZIP archives
			IdleTimeout:       120 * time.Second,
		}

		go func() {
			slog.Info("nexdrive API server listening", "addr", httpServer.Addr, "mode", cfg.Mode)
			if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				httpErrCh <- err
			}
		}()
	} else {
		slog.Info("nexdrive running in worker-only mode", "health_port", cfg.WorkerHealthPort)
		mux := http.NewServeMux()
		mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
			hCtx, hCancel := context.WithTimeout(r.Context(), 3*time.Second)
			defer hCancel()

			dbStat := "ok"
			if err := pool.Ping(hCtx); err != nil {
				dbStat = "error"
			}
			redisStat := "ok"
			if err := rdb.Ping(hCtx).Err(); err != nil {
				redisStat = "error"
			}
			statusCode := http.StatusOK
			overall := "ok"
			if dbStat != "ok" || redisStat != "ok" {
				statusCode = http.StatusServiceUnavailable
				overall = "degraded"
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(statusCode)
			_, _ = w.Write([]byte(`{"status":"` + overall + `","database":"` + dbStat + `","redis":"` + redisStat + `"}`))
		})
		httpServer = &http.Server{
			Addr:              ":" + cfg.WorkerHealthPort,
			Handler:           mux,
			ReadHeaderTimeout: 5 * time.Second,
			WriteTimeout:      5 * time.Second,
			IdleTimeout:       30 * time.Second,
		}
		go func() {
			slog.Info("nexdrive worker health server listening", "addr", httpServer.Addr)
			if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				httpErrCh <- err
			}
		}()
	}

	select {
	case <-rootCtx.Done():
		slog.Info("shutdown signal received")
	case err := <-httpErrCh:
		slog.Error("http server error", "err", err)
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	if httpServer != nil {
		if err := httpServer.Shutdown(shutdownCtx); err != nil {
			slog.Warn("http server graceful shutdown error", "err", err)
		}
	}
	if worker != nil {
		worker.Shutdown()
	}
	slog.Info("nexdrive exited cleanly")
}

func runHealthcheckCLI(args []string) int {
	fs := flag.NewFlagSet("healthcheck", flag.ContinueOnError)
	var targetURL string
	fs.StringVar(&targetURL, "url", "http://127.0.0.1:8080/api/v1/health", "Healthcheck endpoint URL")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	targetURL = strings.TrimSpace(targetURL)
	if !strings.HasPrefix(targetURL, "http://") && !strings.HasPrefix(targetURL, "https://") {
		fmt.Fprintf(os.Stderr, "Invalid healthcheck URL scheme: %q\n", targetURL)
		return 1
	}

	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(targetURL)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Healthcheck request failed: %v\n", err)
		return 1
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode != http.StatusOK {
		fmt.Fprintf(os.Stderr, "Healthcheck returned HTTP %d\n", resp.StatusCode)
		return 1
	}
	return 0
}

func runUnlockCLI(args []string) int {
	fs := flag.NewFlagSet("unlock", flag.ContinueOnError)
	var userFlag string
	var ipFlag string
	var allFlag bool
	fs.StringVar(&userFlag, "user", "", "Unlock account by email address")
	fs.StringVar(&ipFlag, "ip", "", "Unlock client IP address")
	fs.BoolVar(&allFlag, "all", false, "Unlock all active lockouts")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	userFlag = strings.TrimSpace(userFlag)
	ipFlag = strings.TrimSpace(ipFlag)

	countSet := 0
	if userFlag != "" {
		countSet++
	}
	if ipFlag != "" {
		countSet++
	}
	if allFlag {
		countSet++
	}
	if countSet != 1 {
		fmt.Fprintln(os.Stderr, "Usage: nexdrive unlock --user <email> | --ip <ip> | --all")
		return 2
	}
	if ipFlag != "" && net.ParseIP(ipFlag) == nil {
		fmt.Fprintf(os.Stderr, "Invalid IP address: %q\n", ipFlag)
		return 2
	}

	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Configuration error: %v\n", err)
		return 1
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	rdb := redis.NewClient(&redis.Options{
		Addr:     cfg.RedisAddr(),
		Password: cfg.RedisPassword,
		DB:       cfg.RedisDB,
	})
	defer rdb.Close()

	if err := rdb.Ping(ctx).Err(); err != nil {
		fmt.Fprintf(os.Stderr, "Redis connection failed: %v\n", err)
		return 1
	}

	lockoutSvc := security.NewLockoutService(
		rdb,
		time.Duration(cfg.LockoutDurationMinutes)*time.Minute,
		cfg.LoginMaxAttempts,
	)

	var scope, target string
	var cleared int64
	switch {
	case userFlag != "":
		scope = "user"
		target = userFlag
		cleared, err = lockoutSvc.UnlockUser(ctx, userFlag)
	case ipFlag != "":
		scope = "ip"
		target = ipFlag
		cleared, err = lockoutSvc.UnlockIP(ctx, ipFlag)
	case allFlag:
		scope = "all"
		target = "*"
		cleared, err = lockoutSvc.UnlockAll(ctx)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "Unlock failed: %v\n", err)
		return 1
	}

	if pool, dbErr := database.ConnectWithOptions(ctx, cfg.PostgresDSN(), database.PoolOptions{
		MaxConns:        2,
		MinConns:        0,
		MaxConnIdleTime: 30 * time.Second,
	}); dbErr == nil {
		defer pool.Close()
		audit := security.NewAuditLogger(pool, nil)
		_ = audit.Log(ctx, security.AuditEvent{
			Timestamp:      time.Now().UTC(),
			Severity:       security.SeverityLow,
			EventType:      security.EventAccountUnlocked,
			TargetResource: fmt.Sprintf("lockout:%s:%s", scope, target),
			IPAddress:      "127.0.0.1",
			UserAgent:      "nexdrive-cli",
			Metadata: map[string]any{
				"via":     "cli",
				"scope":   scope,
				"target":  target,
				"cleared": cleared,
			},
		})
	}

	fmt.Printf("Unlocked %d lockout(s) (scope=%s target=%s)\n", cleared, scope, target)
	return 0
}

func runReset2FACLI(args []string) int {
	fs := flag.NewFlagSet("reset-2fa", flag.ContinueOnError)
	var userFlag string
	fs.StringVar(&userFlag, "user", "", "Email or UUID of the user whose 2FA should be reset")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	target := strings.TrimSpace(userFlag)
	if target == "" {
		fmt.Fprintln(os.Stderr, "Usage: nexdrive reset-2fa --user <email_or_id>")
		return 2
	}

	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Configuration error: %v\n", err)
		return 1
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pool, err := database.ConnectWithOptions(ctx, cfg.PostgresDSN(), database.PoolOptions{
		MaxConns:        2,
		MinConns:        0,
		MaxConnIdleTime: 30 * time.Second,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "Database connection failed: %v\n", err)
		return 1
	}
	defer pool.Close()

	tx, err := pool.Begin(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to start transaction: %v\n", err)
		return 1
	}
	defer tx.Rollback(ctx)

	userID, email, err := resolveUserCLI(ctx, tx, target)
	if err != nil {
		fmt.Fprintf(os.Stderr, "User not found (%s): %v\n", target, err)
		return 1
	}

	if _, err := tx.Exec(ctx, `
		UPDATE users
		SET totp_enabled = FALSE,
		    totp_secret_enc = NULL,
		    totp_pending_secret_enc = NULL,
		    totp_last_used_step = NULL,
		    updated_at = NOW()
		WHERE id = $1
	`, userID); err != nil {
		fmt.Fprintf(os.Stderr, "Failed to reset 2FA: %v\n", err)
		return 1
	}
	_, _ = tx.Exec(ctx, `DELETE FROM user_recovery_codes WHERE user_id = $1`, userID)
	_, _ = tx.Exec(ctx, `UPDATE trusted_mfa_devices SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, userID)
	_, _ = tx.Exec(ctx, `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, userID)
	_, _ = tx.Exec(ctx, `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, userID)

	if err := tx.Commit(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "Failed to commit 2FA reset: %v\n", err)
		return 1
	}

	audit := security.NewAuditLogger(pool, nil)
	_ = audit.Log(ctx, security.AuditEvent{
		Timestamp:      time.Now().UTC(),
		Severity:       security.SeverityCritical,
		EventType:      security.EventMFAResetCLI,
		ActorUserID:    &userID,
		TargetResource: "user:" + userID.String(),
		IPAddress:      "127.0.0.1",
		UserAgent:      "nexdrive-cli",
		Metadata: map[string]any{
			"via":   "cli",
			"email": email,
		},
	})

	fmt.Printf("2FA reset and all sessions revoked for %s (%s). User must re-enroll on next login.\n", email, userID)
	return 0
}

func runResetPasswordCLI(args []string) int {
	fs := flag.NewFlagSet("reset-password", flag.ContinueOnError)
	var userFlag string
	var passFlag string
	var passStdin bool
	fs.StringVar(&userFlag, "user", "", "Email or UUID of the user whose password should be reset")
	fs.StringVar(&passFlag, "password", "", "New password (prefer --password-stdin to avoid shell history exposure)")
	fs.BoolVar(&passStdin, "password-stdin", false, "Read new password from stdin")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	target := strings.TrimSpace(userFlag)
	if target == "" {
		fmt.Fprintln(os.Stderr, "Usage: nexdrive reset-password --user <email_or_id> [--password-stdin]")
		return 2
	}

	newPass := passFlag
	if passStdin || newPass == "" {
		reader := bufio.NewReader(os.Stdin)
		line, err := reader.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			fmt.Fprintf(os.Stderr, "Failed to read password from stdin: %v\n", err)
			return 1
		}
		newPass = strings.TrimRight(line, "\r\n")
	}
	if newPass == "" {
		fmt.Fprintln(os.Stderr, "Password cannot be empty")
		return 2
	}

	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Configuration error: %v\n", err)
		return 1
	}
	auth.ConfigureArgon2Concurrency(cfg.Argon2MaxConcurrency)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := database.ConnectWithOptions(ctx, cfg.PostgresDSN(), database.PoolOptions{
		MaxConns:        2,
		MinConns:        0,
		MaxConnIdleTime: 30 * time.Second,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "Database connection failed: %v\n", err)
		return 1
	}
	defer pool.Close()

	tx, err := pool.Begin(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to start transaction: %v\n", err)
		return 1
	}
	defer tx.Rollback(ctx)

	userID, email, name, err := resolveUserWithNameCLI(ctx, tx, target)
	if err != nil {
		fmt.Fprintf(os.Stderr, "User not found (%s): %v\n", target, err)
		return 1
	}

	policy := security.NewPasswordPolicy(cfg.PasswordMinLength)
	if err := policy.Validate(newPass, email, name, cfg.PasswordMinLength); err != nil {
		fmt.Fprintf(os.Stderr, "Password policy error: %v\n", err)
		return 2
	}
	hash, err := auth.HashPassword(newPass)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Password hashing failed: %v\n", err)
		return 1
	}

	// NEVER modify totp_enabled or TOTP secrets!
	if _, err := tx.Exec(ctx, `UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1`, userID, hash); err != nil {
		fmt.Fprintf(os.Stderr, "Failed to update password: %v\n", err)
		return 1
	}
	_, _ = tx.Exec(ctx, `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, userID)
	_, _ = tx.Exec(ctx, `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, userID)

	if err := tx.Commit(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "Failed to commit password reset: %v\n", err)
		return 1
	}

	audit := security.NewAuditLogger(pool, nil)
	_ = audit.Log(ctx, security.AuditEvent{
		Timestamp:      time.Now().UTC(),
		Severity:       security.SeverityCritical,
		EventType:      security.EventPasswordResetCLI,
		ActorUserID:    &userID,
		TargetResource: "user:" + userID.String(),
		IPAddress:      "127.0.0.1",
		UserAgent:      "nexdrive-cli",
		Metadata: map[string]any{
			"via":   "cli",
			"email": email,
		},
	})

	fmt.Printf("Password reset and all sessions revoked for %s (%s). 2FA status unchanged.\n", email, userID)
	return 0
}

func resolveUserCLI(ctx context.Context, tx pgx.Tx, target string) (uuid.UUID, string, error) {
	uid, email, _, err := resolveUserWithNameCLI(ctx, tx, target)
	return uid, email, err
}

func resolveUserWithNameCLI(ctx context.Context, tx pgx.Tx, target string) (uuid.UUID, string, string, error) {
	var userID uuid.UUID
	var email, name string
	if parsed, err := uuid.Parse(target); err == nil {
		err = tx.QueryRow(ctx, `SELECT id, email, name FROM users WHERE id = $1`, parsed).Scan(&userID, &email, &name)
		return userID, email, name, err
	}
	err := tx.QueryRow(ctx, `SELECT id, email, name FROM users WHERE LOWER(email) = LOWER($1)`, strings.ToLower(target)).Scan(&userID, &email, &name)
	return userID, email, name, err
}

func retryStartup(ctx context.Context, name string, maxAttempts int, delay time.Duration, fn func() error) error {
	var err error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if err = fn(); err == nil {
			return nil
		}
		if attempt == maxAttempts || ctx.Err() != nil {
			return err
		}
		slog.Warn("startup step failed, retrying", "step", name, "attempt", attempt, "max_attempts", maxAttempts, "err", err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
	return err
}
