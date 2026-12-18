package security

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/url"
	"strings"
	"time"
)

const (
	totpPeriodSeconds = 30
	totpDigits        = 6
	totpSecretBytes   = 20
	recoveryAlphabet  = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
)

// TOTPService implements RFC 6238 TOTP and single-use recovery codes.
type TOTPService struct {
	issuer string
}

func NewTOTPService(issuer string) *TOTPService {
	iss := strings.TrimSpace(issuer)
	if iss == "" {
		iss = "NexDrive"
	}
	return &TOTPService{issuer: iss}
}

// GenerateSecret returns a base32-encoded 20-byte CSPRNG secret.
func (t *TOTPService) GenerateSecret() (string, error) {
	buf := make([]byte, totpSecretBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate totp secret: %w", err)
	}
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(buf), nil
}

// ProvisionURI builds a standard otpauth://totp/<issuer>:<email>?secret=...&issuer=...&algorithm=SHA1&digits=6&period=30 URI.
func (t *TOTPService) ProvisionURI(email, secret string) string {
	label := url.PathEscape(t.issuer + ":" + strings.TrimSpace(email))
	q := url.Values{}
	q.Set("secret", strings.TrimSpace(secret))
	q.Set("issuer", t.issuer)
	q.Set("algorithm", "SHA1")
	q.Set("digits", "6")
	q.Set("period", "30")
	return "otpauth://totp/" + label + "?" + q.Encode()
}

// VerifyCode validates a 6-digit TOTP code against secret within +/-1 step (30s period).
// If valid and step > lastUsedStep (when lastUsedStep > 0), returns (true, matchedStep, nil).
// If valid code matches an already-consumed step (<= lastUsedStep), returns (false, 0, nil).
func (t *TOTPService) VerifyCode(secret, code string, lastUsedStep int64) (valid bool, matchedStep int64, err error) {
	return t.verifyCodeAt(secret, code, lastUsedStep, time.Now().UTC())
}

func (t *TOTPService) verifyCodeAt(secret, code string, lastUsedStep int64, now time.Time) (bool, int64, error) {
	cleanCode := strings.TrimSpace(code)
	if len(cleanCode) != totpDigits {
		return false, 0, nil
	}
	for i := 0; i < len(cleanCode); i++ {
		if cleanCode[i] < '0' || cleanCode[i] > '9' {
			return false, 0, nil
		}
	}

	normSecret := strings.ToUpper(strings.TrimRight(strings.ReplaceAll(strings.TrimSpace(secret), " ", ""), "="))
	key, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(normSecret)
	if err != nil || len(key) == 0 {
		return false, 0, fmt.Errorf("invalid totp secret")
	}

	currentStep := now.Unix() / totpPeriodSeconds
	for _, offset := range []int64{-1, 0, 1} {
		step := currentStep + offset
		if step < 0 {
			continue
		}
		expected := computeHOTP(key, uint64(step))
		if subtle.ConstantTimeCompare([]byte(cleanCode), []byte(expected)) == 1 {
			if lastUsedStep > 0 && step <= lastUsedStep {
				return false, 0, nil
			}
			return true, step, nil
		}
	}
	return false, 0, nil
}

// GenerateRecoveryCodes generates count (default 10) single-use recovery codes (e.g. "ABCD-EFGH-JKLM").
// Returns plaintextCodes (shown once to user) and sha256Hashes (stored in user_recovery_codes).
func (t *TOTPService) GenerateRecoveryCodes(count int) (plaintextCodes []string, hashes []string, err error) {
	if count <= 0 {
		count = 10
	}
	plaintextCodes = make([]string, 0, count)
	hashes = make([]string, 0, count)

	buf := make([]byte, 12)
	for i := 0; i < count; i++ {
		if _, err := rand.Read(buf); err != nil {
			return nil, nil, fmt.Errorf("generate recovery code: %w", err)
		}
		var raw [12]byte
		for j := 0; j < 12; j++ {
			raw[j] = recoveryAlphabet[int(buf[j])%len(recoveryAlphabet)]
		}
		formatted := fmt.Sprintf("%s-%s-%s", string(raw[0:4]), string(raw[4:8]), string(raw[8:12]))
		plaintextCodes = append(plaintextCodes, formatted)
		hashes = append(hashes, t.HashRecoveryCode(formatted))
	}
	return plaintextCodes, hashes, nil
}

// HashRecoveryCode normalizes user input (uppercase, strips dashes/spaces) and returns its SHA-256 hex digest.
func (t *TOTPService) HashRecoveryCode(code string) string {
	norm := strings.ToUpper(strings.TrimSpace(code))
	norm = strings.ReplaceAll(norm, "-", "")
	norm = strings.ReplaceAll(norm, " ", "")
	sum := sha256.Sum256([]byte(norm))
	return hex.EncodeToString(sum[:])
}

func computeHOTP(key []byte, counter uint64) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], counter)

	mac := hmac.New(sha1.New, key)
	mac.Write(msg[:])
	sum := mac.Sum(nil)

	offset := sum[len(sum)-1] & 0x0f
	codeInt := (int(sum[offset]&0x7f) << 24) |
		(int(sum[offset+1]) << 16) |
		(int(sum[offset+2]) << 8) |
		int(sum[offset+3])

	otp := codeInt % 1000000
	return fmt.Sprintf("%06d", otp)
}
