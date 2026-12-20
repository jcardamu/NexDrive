package security

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	lockoutPrefix        = "nexdrive:lockout:"
	lockoutLockPrefix    = lockoutPrefix + "lock:"
	lockoutFailPrefix    = lockoutPrefix + "fail:"
	lockoutEscPrefix     = lockoutPrefix + "esc:"
	defaultLockoutWindow = 15 * time.Minute
	escalationWindow     = 24 * time.Hour
)

type LockoutStatus struct {
	Locked            bool       `json:"locked"`
	RetryAfterSeconds int        `json:"retry_after_seconds"`
	EscalationCount   int        `json:"escalation_count"`
	FailedAttempts    int        `json:"failed_attempts"`
	LockedUntil       *time.Time `json:"locked_until,omitempty"`
	Reason            string     `json:"reason,omitempty"` // "account" | "ip" | "share"
}

type LockoutRecord struct {
	Scope             string    `json:"scope"`   // "login_user" | "login_ip" | "share_token" | "share_ip"
	Subject           string    `json:"subject"` // normalized email, IP, or share token
	EscalationCount   int       `json:"escalation_count"`
	RetryAfterSeconds int       `json:"retry_after_seconds"`
	LockedUntil       time.Time `json:"locked_until"`
}

type LockoutService struct {
	rdb          *redis.Client
	baseDuration time.Duration
	maxAttempts  int
	window       time.Duration
}

// NewLockoutService creates a dual-key Redis lockout service.
// Defaults: baseDuration = 60m (from LOCKOUT_DURATION_MINUTES), maxAttempts = 5 (from LOGIN_MAX_ATTEMPTS), window = 15m.
func NewLockoutService(rdb *redis.Client, baseDuration time.Duration, maxAttempts int) *LockoutService {
	if baseDuration <= 0 {
		baseDuration = 60 * time.Minute
	}
	if maxAttempts <= 0 {
		maxAttempts = 5
	}
	return &LockoutService{
		rdb:          rdb,
		baseDuration: baseDuration,
		maxAttempts:  maxAttempts,
		window:       defaultLockoutWindow,
	}
}

func (s *LockoutService) CheckLogin(ctx context.Context, email, ip string) (LockoutStatus, error) {
	return s.checkDual(ctx, "login_user", normalizeEmail(email), "account", "login_ip", normalizeIP(ip))
}

func (s *LockoutService) RecordLoginFailure(ctx context.Context, email, ip string) (LockoutStatus, error) {
	return s.recordDualFailure(ctx, "login_user", normalizeEmail(email), "account", "login_ip", normalizeIP(ip))
}

func (s *LockoutService) ResetLogin(ctx context.Context, email, ip string) error {
	return s.resetDual(ctx, "login_user", normalizeEmail(email), "login_ip", normalizeIP(ip))
}

func (s *LockoutService) CheckShare(ctx context.Context, token, ip string) (LockoutStatus, error) {
	return s.checkDual(ctx, "share_token", strings.TrimSpace(token), "share", "share_ip", normalizeIP(ip))
}

func (s *LockoutService) RecordShareFailure(ctx context.Context, token, ip string) (LockoutStatus, error) {
	return s.recordDualFailure(ctx, "share_token", strings.TrimSpace(token), "share", "share_ip", normalizeIP(ip))
}

func (s *LockoutService) ResetShare(ctx context.Context, token, ip string) error {
	return s.resetDual(ctx, "share_token", strings.TrimSpace(token), "share_ip", normalizeIP(ip))
}

func (s *LockoutService) CheckPIN(ctx context.Context, userID, ip string) (LockoutStatus, error) {
	return s.checkDual(ctx, "pin_user", strings.TrimSpace(userID), "pin", "pin_ip", normalizeIP(ip))
}

func (s *LockoutService) RecordPINFailure(ctx context.Context, userID, ip string) (LockoutStatus, error) {
	return s.recordDualFailure(ctx, "pin_user", strings.TrimSpace(userID), "pin", "pin_ip", normalizeIP(ip))
}

func (s *LockoutService) ResetPIN(ctx context.Context, userID, ip string) error {
	return s.resetDual(ctx, "pin_user", strings.TrimSpace(userID), "pin_ip", normalizeIP(ip))
}

func (s *LockoutService) UnlockPINUser(ctx context.Context, userID string) (int64, error) {
	if s.rdb == nil {
		return 0, nil
	}
	sub := strings.TrimSpace(userID)
	if sub == "" {
		return 0, nil
	}
	cleared, err := s.rdb.Del(ctx, lockKey("pin_user", sub)).Result()
	if err != nil {
		return 0, err
	}
	_, _ = s.rdb.Del(ctx, failKey("pin_user", sub), escKey("pin_user", sub)).Result()
	return cleared, nil
}

func (s *LockoutService) ListLockouts(ctx context.Context) ([]LockoutRecord, error) {
	if s.rdb == nil {
		return []LockoutRecord{}, nil
	}

	keys, err := s.scanKeys(ctx, lockoutLockPrefix+"*")
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	records := make([]LockoutRecord, 0, len(keys))
	for _, k := range keys {
		rest := strings.TrimPrefix(k, lockoutLockPrefix)
		idx := strings.IndexByte(rest, ':')
		if idx <= 0 || idx+1 >= len(rest) {
			continue
		}
		scope := rest[:idx]
		subject := rest[idx+1:]

		pipe := s.rdb.Pipeline()
		valCmd := pipe.Get(ctx, k)
		ttlCmd := pipe.PTTL(ctx, k)
		_, _ = pipe.Exec(ctx)

		ttl := ttlCmd.Val()
		if ttl <= 0 {
			continue
		}
		esc := 1
		if parsed, err := strconv.Atoi(strings.TrimSpace(valCmd.Val())); err == nil && parsed > 0 {
			esc = parsed
		}
		retrySec := int(math.Ceil(ttl.Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		records = append(records, LockoutRecord{
			Scope:             scope,
			Subject:           subject,
			EscalationCount:   esc,
			RetryAfterSeconds: retrySec,
			LockedUntil:       now.Add(ttl),
		})
	}

	sort.Slice(records, func(i, j int) bool {
		return records[i].LockedUntil.After(records[j].LockedUntil)
	})
	return records, nil
}

func (s *LockoutService) UnlockUser(ctx context.Context, email string) (int64, error) {
	if s.rdb == nil {
		return 0, nil
	}
	norm := normalizeEmail(email)
	if norm == "" {
		return 0, nil
	}
	cleared, err := s.rdb.Del(ctx, lockKey("login_user", norm)).Result()
	if err != nil {
		return 0, err
	}
	_, _ = s.rdb.Del(ctx, failKey("login_user", norm), escKey("login_user", norm)).Result()
	return cleared, nil
}

func (s *LockoutService) UnlockIP(ctx context.Context, ip string) (int64, error) {
	if s.rdb == nil {
		return 0, nil
	}
	norm := normalizeIP(ip)
	if norm == "" {
		return 0, nil
	}
	cleared, err := s.rdb.Del(ctx,
		lockKey("login_ip", norm),
		lockKey("share_ip", norm),
	).Result()
	if err != nil {
		return 0, err
	}
	_, _ = s.rdb.Del(ctx,
		failKey("login_ip", norm),
		failKey("share_ip", norm),
		escKey("login_ip", norm),
		escKey("share_ip", norm),
	).Result()
	return cleared, nil
}

func (s *LockoutService) UnlockAll(ctx context.Context) (int64, error) {
	if s.rdb == nil {
		return 0, nil
	}
	keys, err := s.scanKeys(ctx, lockoutPrefix+"*")
	if err != nil {
		return 0, err
	}
	if len(keys) == 0 {
		return 0, nil
	}

	var lockCount int64
	for _, k := range keys {
		if strings.HasPrefix(k, lockoutLockPrefix) {
			lockCount++
		}
	}

	for i := 0; i < len(keys); i += 500 {
		end := i + 500
		if end > len(keys) {
			end = len(keys)
		}
		if err := s.rdb.Del(ctx, keys[i:end]...).Err(); err != nil {
			return 0, err
		}
	}
	return lockCount, nil
}

func (s *LockoutService) checkDual(ctx context.Context, idScope, idSub, idReason, ipScope, ipSub string) (LockoutStatus, error) {
	if s.rdb == nil {
		return LockoutStatus{}, nil
	}

	var best LockoutStatus
	if idSub != "" {
		st, err := s.checkSingle(ctx, idScope, idSub, idReason)
		if err != nil {
			return LockoutStatus{}, err
		}
		best = st
	}
	if ipSub != "" {
		st, err := s.checkSingle(ctx, ipScope, ipSub, "ip")
		if err != nil {
			return LockoutStatus{}, err
		}
		best = mergeStatus(best, st)
	}
	return best, nil
}

func (s *LockoutService) checkSingle(ctx context.Context, scope, subject, reason string) (LockoutStatus, error) {
	pipe := s.rdb.Pipeline()
	lockValCmd := pipe.Get(ctx, lockKey(scope, subject))
	lockTTLCmd := pipe.PTTL(ctx, lockKey(scope, subject))
	failValCmd := pipe.Get(ctx, failKey(scope, subject))
	_, _ = pipe.Exec(ctx)

	var status LockoutStatus
	if fails, err := strconv.Atoi(strings.TrimSpace(failValCmd.Val())); err == nil && fails > 0 {
		status.FailedAttempts = fails
	}

	ttl := lockTTLCmd.Val()
	if ttl > 0 {
		esc := 1
		if parsed, err := strconv.Atoi(strings.TrimSpace(lockValCmd.Val())); err == nil && parsed > 0 {
			esc = parsed
		}
		retrySec := int(math.Ceil(ttl.Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		until := time.Now().UTC().Add(ttl)
		status.Locked = true
		status.RetryAfterSeconds = retrySec
		status.EscalationCount = esc
		status.LockedUntil = &until
		status.Reason = reason
		if status.FailedAttempts < s.maxAttempts {
			status.FailedAttempts = s.maxAttempts
		}
	}
	return status, nil
}

func (s *LockoutService) recordDualFailure(ctx context.Context, idScope, idSub, idReason, ipScope, ipSub string) (LockoutStatus, error) {
	if s.rdb == nil {
		return LockoutStatus{}, nil
	}

	// If already locked, return active lockout status without extending or double-counting.
	cur, err := s.checkDual(ctx, idScope, idSub, idReason, ipScope, ipSub)
	if err != nil {
		return LockoutStatus{}, err
	}
	if cur.Locked {
		return cur, nil
	}

	var best LockoutStatus
	if idSub != "" {
		st, err := s.recordSingleFailure(ctx, idScope, idSub, idReason)
		if err != nil {
			return LockoutStatus{}, err
		}
		best = st
	}
	if ipSub != "" {
		st, err := s.recordSingleFailure(ctx, ipScope, ipSub, "ip")
		if err != nil {
			return LockoutStatus{}, err
		}
		best = mergeStatus(best, st)
	}
	return best, nil
}

func (s *LockoutService) recordSingleFailure(ctx context.Context, scope, subject, reason string) (LockoutStatus, error) {
	fk := failKey(scope, subject)
	fails64, err := s.rdb.Incr(ctx, fk).Result()
	if err != nil {
		return LockoutStatus{}, err
	}
	if fails64 == 1 {
		_ = s.rdb.Expire(ctx, fk, s.window).Err()
	}

	fails := int(fails64)
	if fails < s.maxAttempts {
		return LockoutStatus{
			Locked:         false,
			FailedAttempts: fails,
		}, nil
	}

	ek := escKey(scope, subject)
	esc64, err := s.rdb.Incr(ctx, ek).Result()
	if err != nil {
		return LockoutStatus{}, err
	}
	if esc64 == 1 {
		_ = s.rdb.Expire(ctx, ek, escalationWindow).Err()
	}
	esc := int(esc64)
	dur := s.durationForEscalation(esc)

	lk := lockKey(scope, subject)
	if err := s.rdb.Set(ctx, lk, strconv.Itoa(esc), dur).Err(); err != nil {
		return LockoutStatus{}, err
	}
	_ = s.rdb.Del(ctx, fk).Err()

	until := time.Now().UTC().Add(dur)
	return LockoutStatus{
		Locked:            true,
		RetryAfterSeconds: int(math.Ceil(dur.Seconds())),
		EscalationCount:   esc,
		FailedAttempts:    fails,
		LockedUntil:       &until,
		Reason:            reason,
	}, nil
}

func (s *LockoutService) resetDual(ctx context.Context, idScope, idSub, ipScope, ipSub string) error {
	if s.rdb == nil {
		return nil
	}
	var keys []string
	if idSub != "" {
		keys = append(keys, failKey(idScope, idSub))
	}
	if ipSub != "" {
		keys = append(keys, failKey(ipScope, ipSub))
	}
	if len(keys) == 0 {
		return nil
	}
	return s.rdb.Del(ctx, keys...).Err()
}

func (s *LockoutService) durationForEscalation(esc int) time.Duration {
	switch {
	case esc <= 1:
		return s.baseDuration
	case esc == 2:
		return 4 * time.Hour
	default:
		return 24 * time.Hour
	}
}

func (s *LockoutService) scanKeys(ctx context.Context, pattern string) ([]string, error) {
	var keys []string
	var cursor uint64
	for {
		batch, next, err := s.rdb.Scan(ctx, cursor, pattern, 200).Result()
		if err != nil {
			return nil, fmt.Errorf("scan lockout keys: %w", err)
		}
		keys = append(keys, batch...)
		cursor = next
		if cursor == 0 {
			break
		}
	}
	return keys, nil
}

func mergeStatus(a, b LockoutStatus) LockoutStatus {
	if a.Locked && b.Locked {
		if b.RetryAfterSeconds > a.RetryAfterSeconds {
			return b
		}
		return a
	}
	if b.Locked {
		return b
	}
	if a.Locked {
		return a
	}
	if b.FailedAttempts > a.FailedAttempts {
		return b
	}
	return a
}

func lockKey(scope, subject string) string {
	return lockoutLockPrefix + scope + ":" + subject
}

func failKey(scope, subject string) string {
	return lockoutFailPrefix + scope + ":" + subject
}

func escKey(scope, subject string) string {
	return lockoutEscPrefix + scope + ":" + subject
}

func normalizeEmail(email string) string {
	return strings.ToLower(strings.TrimSpace(email))
}

func normalizeIP(ip string) string {
	return strings.TrimSpace(ip)
}
