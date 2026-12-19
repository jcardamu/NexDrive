package office

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	// ScopedTokenIssuer identifies HS256 scoped JWTs minted by NexDrive Office integration.
	ScopedTokenIssuer = "nexdrive-office"
	// DefaultScopedTokenTTL is the lifetime for content and config tokens.
	DefaultScopedTokenTTL = 10 * time.Minute
	// DefaultCallbackTokenTTL is the lifetime for ONLYOFFICE callback tokens during long edit sessions.
	DefaultCallbackTokenTTL = 24 * time.Hour
)

var (
	ErrMissingSecret  = errors.New("office JWT secret is not configured")
	ErrInvalidToken   = errors.New("invalid office JWT token")
	ErrInvalidIssuer  = errors.New("invalid office JWT issuer")
	ErrInvalidAlg     = errors.New("unexpected JWT signing algorithm")
	ErrActionMismatch = errors.New("office JWT action mismatch")
)

// ScopedClaims defines the claims embedded in NexDrive's scoped Office HS256 JWTs.
type ScopedClaims struct {
	NodeID       string `json:"node_id"`
	UserID       string `json:"user_id,omitempty"`
	Action       string `json:"action"` // "content" | "callback" | "config"
	CanEdit      bool   `json:"can_edit"`
	PublicLinkID string `json:"public_link_id,omitempty"`
	PublicHost   string `json:"pub_host,omitempty"`
	jwt.RegisteredClaims
}

// SignScopedToken signs a scoped HS256 JWT using OFFICE_JWT_SECRET.
func SignScopedToken(secret string, claims ScopedClaims, ttl time.Duration) (string, error) {
	if strings.TrimSpace(secret) == "" {
		return "", ErrMissingSecret
	}
	if ttl <= 0 {
		ttl = DefaultScopedTokenTTL
	}
	now := time.Now().UTC()
	claims.RegisteredClaims = jwt.RegisteredClaims{
		Issuer:    ScopedTokenIssuer,
		IssuedAt:  jwt.NewNumericDate(now),
		ExpiresAt: jwt.NewNumericDate(now.Add(ttl)),
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return tok.SignedString([]byte(secret))
}

// VerifyScopedToken strictly verifies an HS256 scoped Office JWT and its issuer.
func VerifyScopedToken(secret, tokenStr string) (*ScopedClaims, error) {
	if strings.TrimSpace(secret) == "" {
		return nil, ErrMissingSecret
	}
	raw := strings.TrimSpace(tokenStr)
	if raw == "" {
		return nil, ErrInvalidToken
	}

	var claims ScopedClaims
	tok, err := jwt.ParseWithClaims(raw, &claims, func(t *jwt.Token) (any, error) {
		if t.Method == nil || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("%w: %v", ErrInvalidAlg, t.Header["alg"])
		}
		return []byte(secret), nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}))
	if err != nil || !tok.Valid {
		return nil, ErrInvalidToken
	}
	if claims.Issuer != ScopedTokenIssuer {
		return nil, ErrInvalidIssuer
	}
	return &claims, nil
}

// SignConfigPayload signs an arbitrary ONLYOFFICE config or command JSON object using HS256.
func SignConfigPayload(secret string, payload map[string]any) (string, error) {
	if strings.TrimSpace(secret) == "" {
		return "", ErrMissingSecret
	}
	mc := make(jwt.MapClaims, len(payload)+2)
	for k, v := range payload {
		if k == "token" {
			continue
		}
		mc[k] = v
	}
	now := time.Now().UTC()
	if _, exists := mc["iat"]; !exists {
		mc["iat"] = now.Unix()
	}
	if _, exists := mc["exp"]; !exists {
		mc["exp"] = now.Add(DefaultScopedTokenTTL).Unix()
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, mc)
	return tok.SignedString([]byte(secret))
}

// VerifyMapToken strictly verifies an HS256 JWT (such as ONLYOFFICE's Authorization Bearer
// or body callback token) and returns its MapClaims.
func VerifyMapToken(secret, tokenStr string) (jwt.MapClaims, error) {
	if strings.TrimSpace(secret) == "" {
		return nil, ErrMissingSecret
	}
	raw := strings.TrimSpace(tokenStr)
	if raw == "" {
		return nil, ErrInvalidToken
	}

	tok, err := jwt.Parse(raw, func(t *jwt.Token) (any, error) {
		if t.Method == nil || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("%w: %v", ErrInvalidAlg, t.Header["alg"])
		}
		return []byte(secret), nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}))
	if err != nil || !tok.Valid {
		return nil, ErrInvalidToken
	}
	mc, ok := tok.Claims.(jwt.MapClaims)
	if !ok {
		return nil, ErrInvalidToken
	}
	return mc, nil
}
