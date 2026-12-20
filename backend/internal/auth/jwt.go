package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

const (
	AccessTokenTTL    = 15 * time.Minute
	RefreshTokenTTL   = 30 * 24 * time.Hour
	PublicTokenTTL    = 4 * time.Hour
	ChallengeTokenTTL = 5 * time.Minute
	SetupTokenTTL     = 10 * time.Minute
	jwtIssuer         = "nexdrive"

	TokenTypAccess    = "access"
	TokenTypChallenge = "2fa_challenge"
	TokenTypSetupOnly = "2fa_setup_only"
	TokenTypPublic    = "public_link"
)

// AccessClaims are the HS256 JWT claims for authenticated users.
type AccessClaims struct {
	Typ         string `json:"typ,omitempty"`
	Role        string `json:"role"`
	Email       string `json:"email"`
	SessionID   string `json:"sid,omitempty"`
	MFAVerified bool   `json:"mfa_verified,omitempty"`
	Scope       string `json:"scope,omitempty"`
	ClientType  string `json:"client_type,omitempty"`
	jwt.RegisteredClaims
}

// ChallengeClaims are the short-lived HS256 JWT claims for 2FA verification.
type ChallengeClaims struct {
	Typ        string `json:"typ"`
	AuthMethod string `json:"auth_method,omitempty"`
	ClientType string `json:"client_type,omitempty"`
	jwt.RegisteredClaims
}

// SetupClaims are the short-lived HS256 JWT claims scoped strictly to mandatory 2FA enrollment.
type SetupClaims struct {
	Typ        string `json:"typ"`
	Scope      string `json:"scope"`
	Email      string `json:"email,omitempty"`
	AuthMethod string `json:"auth_method,omitempty"`
	ClientType string `json:"client_type,omitempty"`
	jwt.RegisteredClaims
}

// PublicClaims are the HS256 JWT claims for unlocked password-protected public links.
type PublicClaims struct {
	Typ    string `json:"typ"`
	LinkID string `json:"link_id"`
	Token  string `json:"token"`
	jwt.RegisteredClaims
}

// JWTManager signs and verifies access, 2FA challenge, and public-link tokens.
type JWTManager struct {
	secret []byte
}

func NewJWTManager(secret string) *JWTManager {
	return &JWTManager{secret: []byte(secret)}
}

func (m *JWTManager) GenerateAccessToken(userID uuid.UUID, role, email string, sessionID ...uuid.UUID) (string, error) {
	return m.GenerateAccessTokenWithTTL(userID, role, email, AccessTokenTTL, sessionID...)
}

func (m *JWTManager) GenerateAccessTokenWithTTL(userID uuid.UUID, role, email string, ttl time.Duration, sessionID ...uuid.UUID) (string, error) {
	if ttl <= 0 {
		ttl = AccessTokenTTL
	}
	now := time.Now().UTC()
	var sid string
	if len(sessionID) > 0 && sessionID[0] != uuid.Nil {
		sid = sessionID[0].String()
	}
	claims := AccessClaims{
		Typ:       TokenTypAccess,
		Role:      role,
		Email:     email,
		SessionID: sid,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    jwtIssuer,
			Subject:   userID.String(),
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(ttl)),
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return tok.SignedString(m.secret)
}

// AccessTokenOptions specifies optional Phase 6 claims embedded into an access JWT.
type AccessTokenOptions struct {
	SessionID   uuid.UUID
	TTL         time.Duration
	MFAVerified bool
	Scope       string
	ClientType  string
}

func (m *JWTManager) GenerateAccessTokenWithOptions(userID uuid.UUID, role, email string, opts AccessTokenOptions) (string, error) {
	ttl := opts.TTL
	if ttl <= 0 {
		ttl = AccessTokenTTL
	}
	now := time.Now().UTC()
	var sid string
	if opts.SessionID != uuid.Nil {
		sid = opts.SessionID.String()
	}
	clientType := opts.ClientType
	if clientType == "" {
		clientType = "web"
	}
	claims := AccessClaims{
		Typ:         TokenTypAccess,
		Role:        role,
		Email:       email,
		SessionID:   sid,
		MFAVerified: opts.MFAVerified,
		Scope:       opts.Scope,
		ClientType:  clientType,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    jwtIssuer,
			Subject:   userID.String(),
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(ttl)),
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return tok.SignedString(m.secret)
}

func (m *JWTManager) ParseAccessToken(tokenStr string) (*AccessClaims, error) {
	claims := &AccessClaims{}
	tok, err := jwt.ParseWithClaims(tokenStr, claims, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
		}
		return m.secret, nil
	}, jwt.WithIssuer(jwtIssuer))
	if err != nil || !tok.Valid {
		return nil, errors.New("invalid or expired access token")
	}
	if claims.Typ != "" && claims.Typ != TokenTypAccess {
		return nil, errors.New("invalid token type")
	}
	if claims.Scope == TokenTypSetupOnly {
		return nil, errors.New("setup-only token cannot be used as access token")
	}
	if _, err := uuid.Parse(claims.Subject); err != nil {
		return nil, errors.New("invalid token subject")
	}
	if claims.SessionID != "" {
		if _, err := uuid.Parse(claims.SessionID); err != nil {
			return nil, errors.New("invalid session id claim")
		}
	}
	return claims, nil
}

func (m *JWTManager) GenerateChallengeToken(userID uuid.UUID, meta ...string) (string, error) {
	now := time.Now().UTC()
	var authMethod, clientType string
	if len(meta) > 0 {
		authMethod = meta[0]
	}
	if len(meta) > 1 {
		clientType = meta[1]
	}
	claims := ChallengeClaims{
		Typ:        TokenTypChallenge,
		AuthMethod: authMethod,
		ClientType: clientType,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    jwtIssuer,
			Subject:   userID.String(),
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(ChallengeTokenTTL)),
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return tok.SignedString(m.secret)
}

func (m *JWTManager) ParseChallengeTokenClaims(tokenStr string) (*ChallengeClaims, uuid.UUID, error) {
	claims := &ChallengeClaims{}
	tok, err := jwt.ParseWithClaims(tokenStr, claims, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
		}
		return m.secret, nil
	}, jwt.WithIssuer(jwtIssuer))
	if err != nil || !tok.Valid || claims.Typ != TokenTypChallenge {
		return nil, uuid.Nil, errors.New("invalid or expired 2fa challenge token")
	}
	uid, err := uuid.Parse(claims.Subject)
	if err != nil {
		return nil, uuid.Nil, errors.New("invalid challenge token subject")
	}
	return claims, uid, nil
}

func (m *JWTManager) ParseChallengeToken(tokenStr string) (uuid.UUID, error) {
	_, uid, err := m.ParseChallengeTokenClaims(tokenStr)
	return uid, err
}

func (m *JWTManager) GenerateSetupToken(userID uuid.UUID, email, authMethod, clientType string) (string, error) {
	now := time.Now().UTC()
	if clientType == "" {
		clientType = "web"
	}
	if authMethod == "" {
		authMethod = "password"
	}
	claims := SetupClaims{
		Typ:        TokenTypSetupOnly,
		Scope:      TokenTypSetupOnly,
		Email:      email,
		AuthMethod: authMethod,
		ClientType: clientType,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    jwtIssuer,
			Subject:   userID.String(),
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(SetupTokenTTL)),
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return tok.SignedString(m.secret)
}

func (m *JWTManager) ParseSetupToken(tokenStr string) (*SetupClaims, uuid.UUID, error) {
	claims := &SetupClaims{}
	tok, err := jwt.ParseWithClaims(tokenStr, claims, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
		}
		return m.secret, nil
	}, jwt.WithIssuer(jwtIssuer))
	if err != nil || !tok.Valid || claims.Typ != TokenTypSetupOnly {
		return nil, uuid.Nil, errors.New("invalid or expired 2fa setup token")
	}
	uid, err := uuid.Parse(claims.Subject)
	if err != nil {
		return nil, uuid.Nil, errors.New("invalid setup token subject")
	}
	return claims, uid, nil
}

func (m *JWTManager) GeneratePublicToken(linkID uuid.UUID, linkToken string) (string, error) {
	now := time.Now().UTC()
	claims := PublicClaims{
		Typ:    "public_link",
		LinkID: linkID.String(),
		Token:  linkToken,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    jwtIssuer,
			Subject:   linkID.String(),
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(PublicTokenTTL)),
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return tok.SignedString(m.secret)
}

func (m *JWTManager) ParsePublicToken(tokenStr string) (*PublicClaims, error) {
	claims := &PublicClaims{}
	tok, err := jwt.ParseWithClaims(tokenStr, claims, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
		}
		return m.secret, nil
	}, jwt.WithIssuer(jwtIssuer))
	if err != nil || !tok.Valid || claims.Typ != "public_link" {
		return nil, errors.New("invalid or expired public token")
	}
	if _, err := uuid.Parse(claims.LinkID); err != nil {
		return nil, errors.New("invalid public link claim")
	}
	return claims, nil
}

// GenerateRefreshToken generates a 32-byte random base64url token and its SHA-256 hex digest.
func GenerateRefreshToken() (raw string, sha256Hex string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate refresh token: %w", err)
	}
	raw = base64.RawURLEncoding.EncodeToString(buf)
	return raw, HashToken(raw), nil
}

// HashToken returns the lowercase SHA-256 hex digest of a raw opaque token.
func HashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}
