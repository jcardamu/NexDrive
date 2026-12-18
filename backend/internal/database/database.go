package database

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/golang-migrate/migrate/v4"
	_ "github.com/golang-migrate/migrate/v4/database/pgx/v5"
	"github.com/golang-migrate/migrate/v4/source/iofs"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/security"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Connect initializes a pgxpool connection pool and verifies connectivity.
func Connect(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	poolCfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse postgres dsn: %w", err)
	}
	poolCfg.MaxConns = 25
	poolCfg.MinConns = 2
	poolCfg.MaxConnLifetime = 30 * time.Minute
	poolCfg.MaxConnIdleTime = 5 * time.Minute

	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("create pgx pool: %w", err)
	}

	pingCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}
	return pool, nil
}

// RunMigrations executes embedded SQL migrations up to the latest version.
func RunMigrations(migrateDSN string) error {
	src, err := iofs.New(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("open embedded migrations: %w", err)
	}

	m, err := migrate.NewWithSourceInstance("iofs", src, migrateDSN)
	if err != nil {
		return fmt.Errorf("init migrate instance: %w", err)
	}
	defer func() {
		srcErr, dbErr := m.Close()
		if srcErr != nil {
			slog.Warn("migration source close error", "err", srcErr)
		}
		if dbErr != nil {
			slog.Warn("migration db close error", "err", dbErr)
		}
	}()

	if err := m.Up(); err != nil && !errors.Is(err, migrate.ErrNoChange) {
		return fmt.Errorf("apply migrations: %w", err)
	}
	slog.Info("database migrations up to date")
	return nil
}

// EnsureBootstrap initializes system_settings singleton and optionally seeds the initial admin user.
func EnsureBootstrap(ctx context.Context, pool *pgxpool.Pool, cfg *config.Config, hashPassword func(string) (string, error)) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin bootstrap tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Serialize bootstrap across replicas/containers using an advisory lock.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(784512001)`); err != nil {
		return fmt.Errorf("bootstrap lock: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO system_settings (id, max_upload_chunk_mb)
		VALUES (1, $1)
		ON CONFLICT (id) DO NOTHING
	`, cfg.MaxUploadChunkMB); err != nil {
		return fmt.Errorf("ensure system_settings: %w", err)
	}

	var userCount int64
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM users`).Scan(&userCount); err != nil {
		return fmt.Errorf("count users: %w", err)
	}

	if userCount == 0 && cfg.InitialAdminEmail != "" && cfg.InitialAdminPassword != "" {
		email := strings.ToLower(strings.TrimSpace(cfg.InitialAdminEmail))
		name := strings.SplitN(email, "@", 2)[0]
		if name == "" {
			name = "Admin"
		}
		minLen := cfg.PasswordMinLength
		if minLen <= 0 {
			minLen = 12
		}
		policy := security.NewPasswordPolicy(minLen)
		if err := policy.Validate(cfg.InitialAdminPassword, email, name, minLen); err != nil {
			return fmt.Errorf("INITIAL_ADMIN_PASSWORD policy check failed: %w", err)
		}
		hash, err := hashPassword(cfg.InitialAdminPassword)
		if err != nil {
			return fmt.Errorf("hash initial admin password: %w", err)
		}

		adminID := uuid.New()

		if _, err := tx.Exec(ctx, `
			INSERT INTO users (id, email, name, password_hash, role, is_active, storage_quota_bytes)
			VALUES ($1, $2, $3, $4, 'admin', TRUE, NULL)
		`, adminID, email, name, hash); err != nil {
			return fmt.Errorf("seed initial admin user: %w", err)
		}

		spaceID := uuid.New()
		slug := "personal-" + adminID.String()
		if _, err := tx.Exec(ctx, `
			INSERT INTO spaces (id, name, slug, type, owner_id, storage_quota_bytes)
			VALUES ($1, 'My Drive', $2, 'personal', $3, NULL)
		`, spaceID, slug, adminID); err != nil {
			return fmt.Errorf("seed initial admin personal space: %w", err)
		}

		slog.Info("seeded initial admin user", "email", email, "user_id", adminID.String())
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit bootstrap tx: %w", err)
	}
	return nil
}
