package office

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	// WOPITokenIssuer identifies HS256 WOPI access tokens issued by NexDrive for Collabora Online.
	WOPITokenIssuer = "nexdrive-wopi"
	// DefaultWOPITokenTTL is the fallback lifetime for WOPI access tokens (12 hours).
	DefaultWOPITokenTTL = 12 * time.Hour
	minWOPITokenTTL     = 4 * time.Hour
	maxWOPITokenTTL     = 24 * time.Hour
)

// WOPIClaims defines the claims embedded in HS256 WOPI access tokens.
type WOPIClaims struct {
	NodeID        string `json:"node_id"`
	UserID        string `json:"user_id"`
	UserName      string `json:"user_name"`
	CanEdit       bool   `json:"can_edit"`
	ShareToken    string `json:"share_token,omitempty"`
	PublicLinkID  string `json:"public_link_id,omitempty"`
	VersionNumber int    `json:"version_number,omitempty"`
	PublicOrigin  string `json:"public_origin,omitempty"`
	jwt.RegisteredClaims
}

// ComputeWOPITokenTTL derives a WOPI access token lifetime matching session settings (clamped 4h–24h).
func ComputeWOPITokenTTL(sessionMaxAgeHours int) time.Duration {
	if sessionMaxAgeHours <= 0 {
		return DefaultWOPITokenTTL
	}
	ttl := time.Duration(sessionMaxAgeHours) * time.Hour
	if ttl < minWOPITokenTTL {
		return minWOPITokenTTL
	}
	if ttl > maxWOPITokenTTL {
		return maxWOPITokenTTL
	}
	return ttl
}

// SignWOPIToken signs an HS256 WOPI access token and returns (token, expiresAtUnixMillis, err).
func SignWOPIToken(secret string, claims WOPIClaims, ttl time.Duration) (string, int64, error) {
	if strings.TrimSpace(secret) == "" {
		return "", 0, ErrMissingSecret
	}
	if ttl <= 0 {
		ttl = DefaultWOPITokenTTL
	}
	now := time.Now().UTC()
	exp := now.Add(ttl)
	claims.RegisteredClaims = jwt.RegisteredClaims{
		Issuer:    WOPITokenIssuer,
		IssuedAt:  jwt.NewNumericDate(now),
		ExpiresAt: jwt.NewNumericDate(exp),
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := tok.SignedString([]byte(secret))
	if err != nil {
		return "", 0, err
	}
	return signed, exp.UnixMilli(), nil
}

// VerifyWOPIToken strictly verifies an HS256 WOPI access token and its issuer.
func VerifyWOPIToken(secret, tokenStr string) (*WOPIClaims, error) {
	if strings.TrimSpace(secret) == "" {
		return nil, ErrMissingSecret
	}
	raw := strings.TrimSpace(tokenStr)
	if raw == "" {
		return nil, ErrInvalidToken
	}

	var claims WOPIClaims
	tok, err := jwt.ParseWithClaims(raw, &claims, func(t *jwt.Token) (any, error) {
		if t.Method == nil || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("%w: %v", ErrInvalidAlg, t.Header["alg"])
		}
		return []byte(secret), nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}))
	if err != nil || !tok.Valid {
		return nil, ErrInvalidToken
	}
	if claims.Issuer != WOPITokenIssuer {
		return nil, ErrInvalidIssuer
	}
	if strings.TrimSpace(claims.NodeID) == "" {
		return nil, ErrInvalidToken
	}
	return &claims, nil
}

// ExtractWOPIToken reads the WOPI access token from the access_token query param
// or the Authorization: Bearer header.
func ExtractWOPIToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	if q := strings.TrimSpace(r.URL.Query().Get("access_token")); q != "" {
		return q
	}
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ") {
		return strings.TrimSpace(authz[7:])
	}
	return ""
}
