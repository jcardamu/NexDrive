package security

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/models"
)

var rateLimitLua = redis.NewScript(`
local count = redis.call('INCR', KEYS[1])
if count == 1 then
	redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
	redis.call('PEXPIRE', KEYS[1], ARGV[1])
	pttl = tonumber(ARGV[1])
end
return {count, pttl}
`)

// RateLimiter provides Redis-backed per-endpoint fixed-window rate limiting.
type RateLimiter struct {
	rdb *redis.Client
}

// NewRateLimiter creates a Redis-backed RateLimiter.
func NewRateLimiter(rdb *redis.Client) *RateLimiter {
	return &RateLimiter{rdb: rdb}
}

type rateLimitResult struct {
	allowed       bool
	remaining     int
	resetEpoch    int64
	retryAfterSec int
}

func (rl *RateLimiter) allowDetailed(ctx context.Context, bucket, key string, limit int, window time.Duration) (rateLimitResult, error) {
	if rl == nil || rl.rdb == nil || limit <= 0 || window <= 0 {
		return rateLimitResult{allowed: true, remaining: limit}, nil
	}

	cleanBucket := strings.TrimSpace(bucket)
	if cleanBucket == "" {
		cleanBucket = "default"
	}
	cleanKey := strings.TrimSpace(key)
	if cleanKey == "" {
		cleanKey = "unknown"
	}

	redisKey := fmt.Sprintf("nexdrive:rl:%s:%s", cleanBucket, cleanKey)
	windowMs := window.Milliseconds()
	if windowMs < 1 {
		windowMs = 1000
	}

	res, err := rateLimitLua.Run(ctx, rl.rdb, []string{redisKey}, windowMs).Int64Slice()
	if err != nil {
		return rateLimitResult{allowed: true, remaining: limit}, err
	}
	if len(res) < 2 {
		return rateLimitResult{allowed: true, remaining: limit}, nil
	}

	count := int(res[0])
	pttlMs := res[1]
	if pttlMs < 1 {
		pttlMs = windowMs
	}
	retrySec := int((pttlMs + 999) / 1000)
	if retrySec < 1 {
		retrySec = 1
	}
	resetEpoch := time.Now().UTC().Add(time.Duration(pttlMs) * time.Millisecond).Unix()

	remaining := limit - count
	if remaining < 0 {
		remaining = 0
	}

	return rateLimitResult{
		allowed:       count <= limit,
		remaining:     remaining,
		resetEpoch:    resetEpoch,
		retryAfterSec: retrySec,
	}, nil
}

// Allow checks and increments the counter for (bucket, key) within window.
// Returns (allowed, retryAfterSec, err). Fails open if Redis is unavailable.
func (rl *RateLimiter) Allow(ctx context.Context, bucket, key string, limit int, window time.Duration) (bool, int, error) {
	res, err := rl.allowDetailed(ctx, bucket, key, limit, window)
	if err != nil {
		slog.Warn("rate limiter redis error, failing open", "bucket", bucket, "err", err)
		return true, 0, err
	}
	return res.allowed, res.retryAfterSec, nil
}

// Middleware returns a Chi-compatible HTTP middleware enforcing limit requests per window
// keyed by keyFn(r) (if keyFn is nil, defaults to client IP).
func (rl *RateLimiter) Middleware(bucket string, limit int, window time.Duration, keyFn func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if rl == nil || rl.rdb == nil {
				next.ServeHTTP(w, r)
				return
			}

			key := ""
			if keyFn != nil {
				key = keyFn(r)
			}
			if strings.TrimSpace(key) == "" {
				key = extractRemoteIP(r.RemoteAddr)
			}

			res, err := rl.allowDetailed(r.Context(), bucket, key, limit, window)
			if err != nil {
				slog.Warn("rate limiter middleware redis error, failing open", "bucket", bucket, "err", err)
				next.ServeHTTP(w, r)
				return
			}

			w.Header().Set("X-RateLimit-Limit", strconv.Itoa(limit))
			w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(res.remaining))
			w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(res.resetEpoch, 10))

			if !res.allowed {
				w.Header().Set("Retry-After", strconv.Itoa(res.retryAfterSec))
				models.WriteError(w, http.StatusTooManyRequests, "RATE_LIMITED", "Too many requests, please try again later")
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}

func extractRemoteIP(remoteAddr string) string {
	trimmed := strings.TrimSpace(remoteAddr)
	if host, _, err := net.SplitHostPort(trimmed); err == nil && host != "" {
		return host
	}
	if trimmed == "" {
		return "unknown"
	}
	return trimmed
}
