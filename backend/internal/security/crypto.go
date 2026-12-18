package security

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
)

var (
	ErrMissingEncryptionKey = errors.New("APP_ENCRYPTION_KEY is required")
	ErrWeakEncryptionKey    = errors.New("APP_ENCRYPTION_KEY must be at least 32 bytes")
	ErrInvalidCiphertext    = errors.New("invalid encrypted payload")
)

const ciphertextPrefixV1 = "v1:"

// Crypto provides AES-256-GCM authenticated encryption for secrets at rest.
type Crypto struct {
	key [32]byte
}

// NewCrypto derives a 32-byte AES-256 key from secret:
//  1. If len(secret) == 64 and valid hex -> decode 32 raw bytes.
//  2. Else if standard or URL base64 decodes to >= 32 bytes -> exact 32 bytes if len == 32, else SHA-256(decoded).
//  3. Else if len(secret) >= 32 -> SHA-256(secret).
//  4. Else -> returns ErrMissingEncryptionKey / ErrWeakEncryptionKey.
func NewCrypto(secret string) (*Crypto, error) {
	trimmed := strings.TrimSpace(secret)
	if trimmed == "" {
		return nil, ErrMissingEncryptionKey
	}

	var key [32]byte
	if len(trimmed) == 64 {
		if raw, err := hex.DecodeString(trimmed); err == nil && len(raw) == 32 {
			copy(key[:], raw)
			return &Crypto{key: key}, nil
		}
	}

	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		if decoded, err := enc.DecodeString(trimmed); err == nil && len(decoded) >= 32 {
			if len(decoded) == 32 {
				copy(key[:], decoded)
			} else {
				key = sha256.Sum256(decoded)
			}
			return &Crypto{key: key}, nil
		}
	}

	if len([]byte(trimmed)) >= 32 {
		key = sha256.Sum256([]byte(trimmed))
		return &Crypto{key: key}, nil
	}

	return nil, ErrWeakEncryptionKey
}

// EncryptAESGCM encrypts plaintext using AES-256-GCM with a 12-byte CSPRNG nonce.
// Output format: "v1:" + base64.RawStdEncoding(nonce || ciphertext || tag).
func (c *Crypto) EncryptAESGCM(plaintext []byte) (string, error) {
	block, err := aes.NewCipher(c.key[:])
	if err != nil {
		return "", fmt.Errorf("create cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("create gcm: %w", err)
	}

	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("generate nonce: %w", err)
	}

	sealed := gcm.Seal(nonce, nonce, plaintext, nil)
	return ciphertextPrefixV1 + base64.RawStdEncoding.EncodeToString(sealed), nil
}

// DecryptAESGCM decrypts a "v1:..." payload produced by EncryptAESGCM.
func (c *Crypto) DecryptAESGCM(ciphertext string) ([]byte, error) {
	if !strings.HasPrefix(ciphertext, ciphertextPrefixV1) {
		return nil, ErrInvalidCiphertext
	}
	raw, err := base64.RawStdEncoding.DecodeString(strings.TrimPrefix(ciphertext, ciphertextPrefixV1))
	if err != nil {
		return nil, ErrInvalidCiphertext
	}

	block, err := aes.NewCipher(c.key[:])
	if err != nil {
		return nil, fmt.Errorf("create cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("create gcm: %w", err)
	}

	nonceSize := gcm.NonceSize()
	if len(raw) < nonceSize+gcm.Overhead() {
		return nil, ErrInvalidCiphertext
	}

	nonce := raw[:nonceSize]
	sealed := raw[nonceSize:]
	plaintext, err := gcm.Open(nil, nonce, sealed, nil)
	if err != nil {
		return nil, ErrInvalidCiphertext
	}
	return plaintext, nil
}
