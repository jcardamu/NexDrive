package security

import (
	"context"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestCryptoRoundTripAndValidation(t *testing.T) {
	if _, err := NewCrypto(""); !errors.Is(err, ErrMissingEncryptionKey) {
		t.Fatalf("expected ErrMissingEncryptionKey, got %v", err)
	}
	if _, err := NewCrypto("too-short"); !errors.Is(err, ErrWeakEncryptionKey) {
		t.Fatalf("expected ErrWeakEncryptionKey, got %v", err)
	}

	hexKey := hex.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
	cHex, err := NewCrypto(hexKey)
	if err != nil {
		t.Fatalf("NewCrypto hex failed: %v", err)
	}

	b64Key := base64.StdEncoding.EncodeToString([]byte("abcdef0123456789abcdef0123456789"))
	cB64, err := NewCrypto(b64Key)
	if err != nil {
		t.Fatalf("NewCrypto base64 failed: %v", err)
	}

	cPass, err := NewCrypto("a-very-strong-passphrase-at-least-32-bytes")
	if err != nil {
		t.Fatalf("NewCrypto passphrase failed: %v", err)
	}

	plain := []byte("JBSWY3DPEHPK3PXP")
	enc1, err := cHex.EncryptAESGCM(plain)
	if err != nil {
		t.Fatalf("EncryptAESGCM: %v", err)
	}
	enc2, err := cHex.EncryptAESGCM(plain)
	if err != nil {
		t.Fatalf("EncryptAESGCM 2: %v", err)
	}
	if !strings.HasPrefix(enc1, "v1:") || enc1 == enc2 {
		t.Fatalf("expected v1: prefix and distinct nonces, got %q vs %q", enc1, enc2)
	}

	got, err := cHex.DecryptAESGCM(enc1)
	if err != nil || string(got) != string(plain) {
		t.Fatalf("DecryptAESGCM failed: got=%q err=%v", got, err)
	}

	// Wrong key fails authentication tag.
	if _, err := cB64.DecryptAESGCM(enc1); !errors.Is(err, ErrInvalidCiphertext) {
		t.Fatalf("expected ErrInvalidCiphertext with wrong key, got %v", err)
	}
	if _, err := cPass.DecryptAESGCM("not-v1"); !errors.Is(err, ErrInvalidCiphertext) {
		t.Fatalf("expected ErrInvalidCiphertext for bad prefix, got %v", err)
	}
}

func TestTOTPServiceAndReplayProtection(t *testing.T) {
	svc := NewTOTPService("NexDrive")
	secret, err := svc.GenerateSecret()
	if err != nil {
		t.Fatalf("GenerateSecret: %v", err)
	}
	rawKey, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(secret)
	if err != nil || len(rawKey) != 20 {
		t.Fatalf("expected 20-byte base32 secret, got len=%d err=%v", len(rawKey), err)
	}

	uri := svc.ProvisionURI("alice@example.com", secret)
	if !strings.HasPrefix(uri, "otpauth://totp/NexDrive:alice@example.com?") ||
		!strings.Contains(uri, "secret="+secret) ||
		!strings.Contains(uri, "issuer=NexDrive") ||
		!strings.Contains(uri, "digits=6") ||
		!strings.Contains(uri, "period=30") {
		t.Fatalf("unexpected otpauth URI: %s", uri)
	}

	baseTime := time.Unix(1700000010, 0).UTC()
	step := baseTime.Unix() / 30
	codeCur := computeHOTP(rawKey, uint64(step))
	codePrev := computeHOTP(rawKey, uint64(step-1))
	codeNext := computeHOTP(rawKey, uint64(step+1))
	codeFar := computeHOTP(rawKey, uint64(step+2))

	// Valid current code.
	ok, matchedStep, err := svc.verifyCodeAt(secret, codeCur, 0, baseTime)
	if err != nil || !ok || matchedStep != step {
		t.Fatalf("expected current code to verify at step %d, got ok=%v matched=%d err=%v", step, ok, matchedStep, err)
	}

	// Replay at same step (lastUsedStep == step) must fail.
	ok, _, err = svc.verifyCodeAt(secret, codeCur, matchedStep, baseTime)
	if err != nil || ok {
		t.Fatalf("expected replay of step %d to be rejected, got ok=%v err=%v", matchedStep, ok, err)
	}

	// Clock skew -1 when step-1 not consumed yet.
	ok, matchedPrev, err := svc.verifyCodeAt(secret, codePrev, 0, baseTime)
	if err != nil || !ok || matchedPrev != step-1 {
		t.Fatalf("expected -1 skew code to verify, got ok=%v matched=%d err=%v", ok, matchedPrev, err)
	}

	// Clock skew +1 succeeds even if current step was consumed.
	ok, matchedNext, err := svc.verifyCodeAt(secret, codeNext, step, baseTime)
	if err != nil || !ok || matchedNext != step+1 {
		t.Fatalf("expected +1 skew code to verify after step %d, got ok=%v matched=%d err=%v", step, ok, matchedNext, err)
	}

	// +2 step is outside +/-1 skew window.
	if ok, _, _ := svc.verifyCodeAt(secret, codeFar, 0, baseTime); ok {
		t.Fatal("expected +2 step code to be rejected")
	}

	// Recovery codes generation and normalization.
	codes, hashes, err := svc.GenerateRecoveryCodes(10)
	if err != nil || len(codes) != 10 || len(hashes) != 10 {
		t.Fatalf("GenerateRecoveryCodes failed: len=%d/%d err=%v", len(codes), len(hashes), err)
	}
	lowerNoDashes := strings.ToLower(strings.ReplaceAll(codes[0], "-", ""))
	if svc.HashRecoveryCode("  "+lowerNoDashes+"  ") != hashes[0] {
		t.Fatal("expected normalized recovery code hash to match")
	}
}

func TestPasswordPolicy(t *testing.T) {
	policy := NewPasswordPolicy(12)

	if err := policy.Validate("Short1!", "user@example.com", "User", 12); !errors.Is(err, ErrPasswordTooShort) {
		t.Fatalf("expected ErrPasswordTooShort, got %v", err)
	}
	if err := policy.Validate(strings.Repeat("Aa1!", 65), "user@example.com", "User", 12); !errors.Is(err, ErrPasswordTooLong) {
		t.Fatalf("expected ErrPasswordTooLong, got %v", err)
	}
	if err := policy.Validate("Password1234!", "bob@example.com", "Bob", 12); !errors.Is(err, ErrPasswordTooCommon) {
		t.Fatalf("expected ErrPasswordTooCommon, got %v", err)
	}
	if err := policy.Validate("AliceWonder99!", "alice@example.com", "Alice Smith", 12); !errors.Is(err, ErrPasswordMatchesUser) {
		t.Fatalf("expected ErrPasswordMatchesUser, got %v", err)
	}
	if err := policy.Validate("xqzjmkplwvrt", "bob@example.com", "Bob", 12); !errors.Is(err, ErrPasswordLowDiversity) {
		t.Fatalf("expected ErrPasswordLowDiversity for 1 class, got %v", err)
	}
	if err := policy.Validate("xqzjmk947281", "bob@example.com", "Bob", 12); !errors.Is(err, ErrPasswordLowDiversity) {
		t.Fatalf("expected ErrPasswordLowDiversity for 2 classes, got %v", err)
	}
	if err := policy.Validate("Correct!Horse99", "bob@example.com", "Bob", 12); err != nil {
		t.Fatalf("expected strong password to pass, got %v", err)
	}
}

func TestLockoutEscalationAndDefaults(t *testing.T) {
	svc := NewLockoutService(nil, 0, 0)
	if svc.baseDuration != 60*time.Minute || svc.maxAttempts != 5 || svc.window != 15*time.Minute {
		t.Fatalf("unexpected defaults: %+v", svc)
	}
	if svc.durationForEscalation(1) != 60*time.Minute {
		t.Fatalf("unexpected 1st tier duration: %v", svc.durationForEscalation(1))
	}
	if svc.durationForEscalation(2) != 4*time.Hour {
		t.Fatalf("unexpected 2nd tier duration: %v", svc.durationForEscalation(2))
	}
	if svc.durationForEscalation(3) != 24*time.Hour {
		t.Fatalf("unexpected 3rd tier duration: %v", svc.durationForEscalation(3))
	}

	// Nil Redis client fails open cleanly without panicking.
	st, err := svc.CheckLogin(context.Background(), "a@b.com", "127.0.0.1")
	if err != nil || st.Locked {
		t.Fatalf("expected unlocked status on nil redis, got %+v err=%v", st, err)
	}
}
