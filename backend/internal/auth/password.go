package auth

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"golang.org/x/crypto/argon2"
)

const (
	argonMemory                 uint32 = 65536
	argonIterations             uint32 = 3
	argonParallelism            uint8  = 2
	argonSaltLen                       = 16
	argonKeyLen                 uint32 = 32
	defaultArgon2MaxConcurrency        = 2
)

var (
	argon2SemMu   sync.RWMutex
	argon2Sem     = make(chan struct{}, defaultArgon2MaxConcurrency)
	argon2Active  atomic.Int64
	argon2TestFn  func(active int64) // optional hook used only by unit tests
)

// ConfigureArgon2Concurrency sets the maximum number of concurrent Argon2id hash/verify calls.
// Values < 1 are clamped to 1. Safe to call at startup or before issuing requests.
func ConfigureArgon2Concurrency(max int) {
	if max < 1 {
		max = 1
	}
	argon2SemMu.Lock()
	argon2Sem = make(chan struct{}, max)
	argon2SemMu.Unlock()
}

// Argon2MaxConcurrency returns the currently configured semaphore capacity.
func Argon2MaxConcurrency() int {
	argon2SemMu.RLock()
	capVal := cap(argon2Sem)
	argon2SemMu.RUnlock()
	return capVal
}

func acquireArgon2Slot() func() {
	argon2SemMu.RLock()
	sem := argon2Sem
	hook := argon2TestFn
	argon2SemMu.RUnlock()

	sem <- struct{}{}
	active := argon2Active.Add(1)
	if hook != nil {
		hook(active)
	}
	return func() {
		argon2Active.Add(-1)
		<-sem
	}
}

var ErrInvalidHash = errors.New("invalid password hash format")

// HashPassword hashes a plaintext password with Argon2id in standard PHC format.
func HashPassword(password string) (string, error) {
	if password == "" {
		return "", errors.New("password cannot be empty")
	}
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("generate salt: %w", err)
	}

	release := acquireArgon2Slot()
	hash := argon2.IDKey([]byte(password), salt, argonIterations, argonMemory, argonParallelism, argonKeyLen)
	release()
	b64Salt := base64.RawStdEncoding.EncodeToString(salt)
	b64Hash := base64.RawStdEncoding.EncodeToString(hash)

	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, argonMemory, argonIterations, argonParallelism, b64Salt, b64Hash), nil
}

// VerifyPassword verifies a plaintext password against a PHC Argon2id hash using constant-time comparison.
func VerifyPassword(password, encoded string) (bool, error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return false, ErrInvalidHash
	}

	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false, ErrInvalidHash
	}

	var mem uint32
	var iter uint32
	var par uint8
	for _, kv := range strings.Split(parts[3], ",") {
		pair := strings.SplitN(kv, "=", 2)
		if len(pair) != 2 {
			return false, ErrInvalidHash
		}
		val, err := strconv.ParseUint(pair[1], 10, 32)
		if err != nil {
			return false, ErrInvalidHash
		}
		switch pair[0] {
		case "m":
			mem = uint32(val)
		case "t":
			iter = uint32(val)
		case "p":
			par = uint8(val)
		default:
			return false, ErrInvalidHash
		}
	}
	if mem == 0 || iter == 0 || par == 0 {
		return false, ErrInvalidHash
	}

	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false, ErrInvalidHash
	}
	expectedHash, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil {
		return false, ErrInvalidHash
	}

	release := acquireArgon2Slot()
	computed := argon2.IDKey([]byte(password), salt, iter, mem, par, uint32(len(expectedHash)))
	release()
	return subtle.ConstantTimeCompare(computed, expectedHash) == 1, nil
}
