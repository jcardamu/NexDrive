package handlers

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

const (
	oauthStateTTL    = 5 * time.Minute
	oauthExchangeTTL = 30 * time.Second
	oauthStatePrefix = "nexdrive:oauth:state:"
	oauthExchPrefix  = "nexdrive:oauth:exchange:"

	mobileOAuthDeepLink = "nexdrive://auth/oauth-callback"
)

// OAuthProviderEndpoints allows injecting local httptest.Server endpoints in tests.
type OAuthProviderEndpoints struct {
	AuthURL       string
	TokenURL      string
	UserInfoURL   string
	UserEmailsURL string
	TokenInfoURL  string
}

// OAuthService holds injectable HTTP client and provider endpoints for OAuth2 + PKCE flows.
type OAuthService struct {
	HTTPClient *http.Client
	Endpoints  map[string]OAuthProviderEndpoints
	// VerifyGoogleIDToken can be optionally overridden in unit tests; by default decodes claims & checks iss/aud/exp/nonce/email_verified.
	SkipProviderRedirectCheck bool
}

type oauthStatePayload struct {
	Provider      string `json:"provider"`
	ClientType    string `json:"client_type"`
	Mode          string `json:"mode"`
	LinkUserID    string `json:"link_user_id,omitempty"`
	RedirectURI   string `json:"redirect_uri"`
	CodeVerifier  string `json:"code_verifier"`
	Nonce         string `json:"nonce"`
	BrowserIDHash string `json:"browser_id_hash,omitempty"`
}

type oauthExchangePayload struct {
	UserID     string `json:"user_id"`
	Provider   string `json:"provider"`
	ClientType string `json:"client_type"`
}

type oauthIdentity struct {
	ProviderUserID string
	Email          string
	EmailVerified  bool
	Name           string
	AvatarURL      string
}

func (h *Handler) oauthService() *OAuthService {
	if h.OAuth != nil {
		return h.OAuth
	}
	return &OAuthService{
		HTTPClient: defaultOAuthHTTPClient(),
		Endpoints:  defaultOAuthEndpoints(),
	}
}

func defaultOAuthHTTPClient() *http.Client {
	return &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func defaultOAuthEndpoints() map[string]OAuthProviderEndpoints {
	return map[string]OAuthProviderEndpoints{
		"google": {
			AuthURL:     "https://accounts.google.com/o/oauth2/v2/auth",
			TokenURL:    "https://oauth2.googleapis.com/token",
			UserInfoURL: "https://openidconnect.googleapis.com/v1/userinfo",
		},
		"github": {
			AuthURL:       "https://github.com/login/oauth/authorize",
			TokenURL:      "https://github.com/login/oauth/access_token",
			UserInfoURL:   "https://api.github.com/user",
			UserEmailsURL: "https://api.github.com/user/emails",
		},
	}
}

func isUndefinedTableOrColumn(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && (pgErr.Code == "42P01" || pgErr.Code == "42703")
}

func (h *Handler) envOAuthCredentials(provider string) (clientID, clientSecret string) {
	if h.Cfg == nil {
		return "", ""
	}
	switch provider {
	case "google":
		return strings.TrimSpace(h.Cfg.OAuthGoogleClientID), strings.TrimSpace(h.Cfg.OAuthGoogleClientSecret)
	case "github":
		return strings.TrimSpace(h.Cfg.OAuthGitHubClientID), strings.TrimSpace(h.Cfg.OAuthGitHubClientSecret)
	default:
		return "", ""
	}
}

func (h *Handler) oauthProviderConfig(ctx context.Context, provider string) (clientID, clientSecret string, ep OAuthProviderEndpoints, ok bool) {
	if provider != "google" && provider != "github" {
		return "", "", OAuthProviderEndpoints{}, false
	}
	envID, envSecret := h.envOAuthCredentials(provider)
	clientID = envID
	clientSecret = envSecret

	if h.Pool != nil {
		var dbEnabled bool
		var dbClientID string
		var dbSecretEnc *string
		err := h.Pool.QueryRow(ctx, `
			SELECT enabled, client_id, client_secret_enc
			FROM oauth_provider_settings
			WHERE provider = $1
		`, provider).Scan(&dbEnabled, &dbClientID, &dbSecretEnc)
		if err == nil {
			if !dbEnabled {
				return "", "", OAuthProviderEndpoints{}, false
			}
			if trimmedID := strings.TrimSpace(dbClientID); trimmedID != "" {
				clientID = trimmedID
			}
			if dbSecretEnc != nil && strings.TrimSpace(*dbSecretEnc) != "" && h.Crypto != nil {
				if plain, dErr := h.Crypto.DecryptAESGCM(strings.TrimSpace(*dbSecretEnc)); dErr == nil {
					if dec := strings.TrimSpace(string(plain)); dec != "" {
						clientSecret = dec
					}
				} else {
					// Corrupt or wrong encryption key; do not silently fall back if a DB secret was set.
					clientSecret = ""
				}
			}
		} else if !errors.Is(err, pgx.ErrNoRows) && !isUndefinedTableOrColumn(err) {
			return "", "", OAuthProviderEndpoints{}, false
		}
	}

	if clientID == "" || clientSecret == "" {
		return "", "", OAuthProviderEndpoints{}, false
	}
	svc := h.oauthService()
	var found bool
	if svc.Endpoints != nil {
		ep, found = svc.Endpoints[provider]
	}
	if !found {
		ep, found = defaultOAuthEndpoints()[provider]
	}
	if !found || ep.AuthURL == "" || ep.TokenURL == "" {
		return "", "", OAuthProviderEndpoints{}, false
	}
	return clientID, clientSecret, ep, true
}

func (h *Handler) enabledOAuthProviders(ctx context.Context) []string {
	providers := make([]string, 0, 2)
	for _, p := range []string{"google", "github"} {
		if _, _, _, ok := h.oauthProviderConfig(ctx, p); ok {
			providers = append(providers, p)
		}
	}
	return providers
}

func parseOAuthCSVList(raw string) []string {
	out := make([]string, 0)
	seen := make(map[string]struct{})
	for _, part := range strings.Split(raw, ",") {
		item := strings.ToLower(strings.TrimSpace(part))
		if item == "" {
			continue
		}
		if _, exists := seen[item]; exists {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
	}
	return out
}

func normalizeOAuthCSVSlice(items []string) []string {
	out := make([]string, 0, len(items))
	seen := make(map[string]struct{}, len(items))
	for _, raw := range items {
		item := strings.ToLower(strings.TrimSpace(raw))
		if item == "" {
			continue
		}
		if _, exists := seen[item]; exists {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
	}
	return out
}

func (h *Handler) effectiveOAuthPolicy(ctx context.Context) (autoRegister, linkByVerifiedEmail bool, allowedEmails, allowedDomains []string) {
	linkByVerifiedEmail = true
	allowedEmails = []string{}
	allowedDomains = []string{}
	if h.Cfg != nil {
		autoRegister = h.Cfg.OAuthAutoRegister
		linkByVerifiedEmail = h.Cfg.OAuthLinkByVerifiedEmail
		allowedEmails = append([]string(nil), h.Cfg.OAuthAllowedEmails...)
		allowedDomains = append([]string(nil), h.Cfg.OAuthAllowedDomains...)
	}
	if h.Pool != nil {
		var dbAutoReg, dbLinkVerified *bool
		var dbAllowedEmails, dbAllowedDomains *string
		err := h.Pool.QueryRow(ctx, `
			SELECT oauth_auto_register, oauth_link_by_verified_email, oauth_allowed_emails, oauth_allowed_domains
			FROM system_settings
			WHERE id = 1
		`).Scan(&dbAutoReg, &dbLinkVerified, &dbAllowedEmails, &dbAllowedDomains)
		if err == nil {
			if dbAutoReg != nil {
				autoRegister = *dbAutoReg
			}
			if dbLinkVerified != nil {
				linkByVerifiedEmail = *dbLinkVerified
			}
			if dbAllowedEmails != nil {
				allowedEmails = parseOAuthCSVList(*dbAllowedEmails)
			}
			if dbAllowedDomains != nil {
				allowedDomains = parseOAuthCSVList(*dbAllowedDomains)
			}
		}
	}
	return autoRegister, linkByVerifiedEmail, allowedEmails, allowedDomains
}

func (h *Handler) oauthCallbackURL(provider string) string {
	base := ""
	if h.Cfg != nil {
		base = h.Cfg.OAuthCallbackBaseURL()
	}
	return base + "/api/v1/auth/oauth/" + provider + "/callback"
}

func (h *Handler) resolveOAuthRedirectURI(clientType, mode, requested string) (string, bool) {
	if clientType == "mobile" {
		if h.Cfg == nil || !h.Cfg.EnableMobileAPI {
			return "", false
		}
		if requested == "" {
			return mobileOAuthDeepLink, true
		}
		if requested == mobileOAuthDeepLink {
			return requested, true
		}
		return "", false
	}
	base := ""
	if h.Cfg != nil {
		base = strings.TrimRight(strings.TrimSpace(h.Cfg.PublicURL), "/")
	}
	if mode == "link" {
		return base + "/settings/security", true
	}
	return base + "/login/oauth-callback", true
}

func generateRandomTokenB64(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func computePKCEChallengeS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func appendQueryParam(rawURL, key, val string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		sep := "?"
		if strings.Contains(rawURL, "?") {
			sep = "&"
		}
		return rawURL + sep + url.QueryEscape(key) + "=" + url.QueryEscape(val)
	}
	q := u.Query()
	q.Set(key, val)
	u.RawQuery = q.Encode()
	return u.String()
}

func (h *Handler) buildOAuthAuthorizationURL(
	ctx context.Context,
	r *http.Request,
	provider, clientType, mode, linkUserID, requestedRedirectURI string,
) (authURLStr string, status int, errCode, errMsg string) {
	clientID, _, ep, ok := h.oauthProviderConfig(ctx, provider)
	if !ok {
		return "", http.StatusNotFound, "OAUTH_PROVIDER_DISABLED", "OAuth provider is not configured"
	}
	if h.RDB == nil {
		return "", http.StatusServiceUnavailable, "REDIS_UNAVAILABLE", "OAuth state store is unavailable"
	}

	redirectURI, ok := h.resolveOAuthRedirectURI(clientType, mode, requestedRedirectURI)
	if !ok {
		return "", http.StatusBadRequest, "INVALID_REDIRECT_URI", "redirect_uri is not allowlisted"
	}

	state, err := generateRandomTokenB64(32)
	if err != nil {
		return "", http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate OAuth state"
	}
	nonce, err := generateRandomTokenB64(32)
	if err != nil {
		return "", http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate OAuth nonce"
	}
	verifier, err := generateRandomTokenB64(32)
	if err != nil {
		return "", http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate PKCE verifier"
	}
	challenge := computePKCEChallengeS256(verifier)

	var browserIDHash string
	if rawBID := auth.ExtractBrowserID(r); rawBID != "" {
		browserIDHash = auth.HashToken(rawBID)
	}

	payload := oauthStatePayload{
		Provider:      provider,
		ClientType:    clientType,
		Mode:          mode,
		LinkUserID:    linkUserID,
		RedirectURI:   redirectURI,
		CodeVerifier:  verifier,
		Nonce:         nonce,
		BrowserIDHash: browserIDHash,
	}
	rawPayload, _ := json.Marshal(payload)
	stateKey := oauthStatePrefix + auth.HashToken(state)
	if err := h.RDB.Set(ctx, stateKey, rawPayload, oauthStateTTL).Err(); err != nil {
		return "", http.StatusInternalServerError, "REDIS_ERROR", "Failed to persist OAuth state"
	}

	authURL, err := url.Parse(ep.AuthURL)
	if err != nil {
		return "", http.StatusInternalServerError, "CONFIG_ERROR", "Invalid OAuth authorization URL"
	}
	q := authURL.Query()
	q.Set("response_type", "code")
	q.Set("client_id", clientID)
	q.Set("redirect_uri", h.oauthCallbackURL(provider))
	q.Set("state", state)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	if provider == "google" {
		q.Set("scope", "openid email profile")
		q.Set("nonce", nonce)
		q.Set("access_type", "online")
		q.Set("prompt", "select_account")
	} else if provider == "github" {
		q.Set("scope", "read:user user:email")
	}
	authURL.RawQuery = q.Encode()
	return authURL.String(), http.StatusOK, "", ""
}

// StartOAuthFlow handles GET /api/v1/auth/oauth/{provider}/start.
func (h *Handler) StartOAuthFlow(w http.ResponseWriter, r *http.Request) {
	provider := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "provider")))
	clientType := h.normalizeClientType(r.URL.Query().Get("client_type"))
	mode := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("mode")))
	if mode == "" {
		mode = "login"
	}
	if mode != "login" && mode != "link" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "mode must be login or link")
		return
	}

	var linkUserID string
	if mode == "link" {
		rawTok := auth.ExtractAccessToken(r)
		if rawTok == "" {
			models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required to link an OAuth account")
			return
		}
		claims, err := h.JWT.ParseAccessToken(rawTok)
		if err != nil {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid or expired access token")
			return
		}
		uid, err := uuid.Parse(claims.Subject)
		if err != nil {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid token subject")
			return
		}
		sid, err := uuid.Parse(claims.SessionID)
		if err != nil || sid == uuid.Nil {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_TOKEN", "Invalid session identifier")
			return
		}
		var active, mfaVerified bool
		var role string
		qErr := h.Pool.QueryRow(r.Context(), `
			SELECT u.is_active, u.role, s.mfa_verified
			FROM users u JOIN user_sessions s ON s.user_id = u.id
			WHERE u.id = $1 AND s.id = $2 AND s.revoked_at IS NULL AND s.absolute_expires_at > NOW()
		`, uid, sid).Scan(&active, &role, &mfaVerified)
		if qErr != nil || !active {
			models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Session is inactive")
			return
		}
		if !mfaVerified && h.is2FAMandatoryForRole(r.Context(), h.Pool, role) {
			models.WriteError(w, http.StatusForbidden, "MFA_REQUIRED", "Two-factor authentication verification is required")
			return
		}
		linkUserID = uid.String()
	}

	authURLStr, status, code, msg := h.buildOAuthAuthorizationURL(
		r.Context(), r, provider, clientType, mode, linkUserID, strings.TrimSpace(r.URL.Query().Get("redirect_uri")),
	)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}
	http.Redirect(w, r, authURLStr, http.StatusFound)
}

// PostOAuthLinkStart handles authenticated POST /api/v1/auth/oauth/{provider}/link-start.
// Returns { auth_url } so Web and native mobile (system browser without cookies/Bearer) can initiate linking safely.
func (h *Handler) PostOAuthLinkStart(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	provider := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "provider")))
	var req models.OAuthLinkStartRequest
	if r.Body != nil && r.ContentLength != 0 {
		if err := models.DecodeJSON(w, r, &req); err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
			return
		}
	}
	clientType := h.normalizeClientType(req.ClientType)
	authURLStr, status, code, msg := h.buildOAuthAuthorizationURL(
		r.Context(), r, provider, clientType, "link", u.ID.String(), strings.TrimSpace(req.RedirectURI),
	)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}
	models.WriteJSON(w, http.StatusOK, models.OAuthLinkStartResponse{AuthURL: authURLStr})
}

// HandleOAuthCallback handles GET /api/v1/auth/oauth/{provider}/callback.
func (h *Handler) HandleOAuthCallback(w http.ResponseWriter, r *http.Request) {
	provider := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "provider")))
	fallbackRedirect, _ := h.resolveOAuthRedirectURI("web", "login", "")

	clientID, clientSecret, ep, ok := h.oauthProviderConfig(r.Context(), provider)
	if !ok {
		http.Redirect(w, r, appendQueryParam(fallbackRedirect, "error", "provider_disabled"), http.StatusFound)
		return
	}

	rawState := strings.TrimSpace(r.URL.Query().Get("state"))
	if rawState == "" || h.RDB == nil {
		http.Redirect(w, r, appendQueryParam(fallbackRedirect, "error", "invalid_state"), http.StatusFound)
		return
	}

	stateKey := oauthStatePrefix + auth.HashToken(rawState)
	stateRaw, err := h.RDB.GetDel(r.Context(), stateKey).Result()
	if err != nil || stateRaw == "" {
		http.Redirect(w, r, appendQueryParam(fallbackRedirect, "error", "invalid_state"), http.StatusFound)
		return
	}

	var st oauthStatePayload
	if err := json.Unmarshal([]byte(stateRaw), &st); err != nil || st.Provider != provider {
		http.Redirect(w, r, appendQueryParam(fallbackRedirect, "error", "invalid_state"), http.StatusFound)
		return
	}
	targetRedirect := st.RedirectURI
	if targetRedirect == "" {
		targetRedirect = fallbackRedirect
	}

	if provErr := strings.TrimSpace(r.URL.Query().Get("error")); provErr != "" {
		http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "oauth_denied"), http.StatusFound)
		return
	}

	code := strings.TrimSpace(r.URL.Query().Get("code"))
	if code == "" {
		http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "missing_code"), http.StatusFound)
		return
	}

	ident, err := h.exchangeOAuthCodeForIdentity(r.Context(), provider, ep, clientID, clientSecret, code, st.CodeVerifier, st.Nonce)
	if err != nil {
		h.auditLog(r.Context(), r, security.SeverityHigh, security.EventOAuthLoginDenied, nil, "oauth:"+provider, map[string]any{
			"reason": err.Error(),
		})
		errCode := "oauth_failed"
		if strings.Contains(strings.ToLower(err.Error()), "email_not_verified") {
			errCode = "email_not_verified"
		}
		http.Redirect(w, r, appendQueryParam(targetRedirect, "error", errCode), http.StatusFound)
		return
	}
	if !ident.EmailVerified || strings.TrimSpace(ident.Email) == "" {
		h.auditLog(r.Context(), r, security.SeverityHigh, security.EventOAuthLoginDenied, nil, "oauth:"+provider, map[string]any{
			"reason": "email_not_verified",
			"email":  ident.Email,
		})
		http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "email_not_verified"), http.StatusFound)
		return
	}

	ident.Email = strings.ToLower(strings.TrimSpace(ident.Email))

	if st.Mode == "link" {
		linkUID, pErr := uuid.Parse(st.LinkUserID)
		if pErr != nil {
			http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "invalid_state"), http.StatusFound)
			return
		}
		if err := h.linkOAuthAccount(r.Context(), linkUID, provider, ident); err != nil {
			if isUniqueViolation(err) {
				http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "account_already_linked"), http.StatusFound)
				return
			}
			http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "link_failed"), http.StatusFound)
			return
		}
		h.auditLog(r.Context(), r, security.SeverityLow, security.EventOAuthLinked, &linkUID, "oauth:"+provider, map[string]any{
			"provider":       provider,
			"provider_email": ident.Email,
		})
		http.Redirect(w, r, appendQueryParam(targetRedirect, "linked", provider), http.StatusFound)
		return
	}

	userID, err := h.resolveOAuthLoginUser(r.Context(), r, provider, ident)
	if err != nil {
		errCode := "account_not_authorized"
		if errors.Is(err, errAccountInactive) {
			errCode = "account_inactive"
		}
		h.auditLog(r.Context(), r, security.SeverityHigh, security.EventOAuthLoginDenied, nil, "oauth:"+provider+":"+ident.Email, map[string]any{
			"provider": provider,
			"email":    ident.Email,
			"reason":   errCode,
		})
		http.Redirect(w, r, appendQueryParam(targetRedirect, "error", errCode), http.StatusFound)
		return
	}

	exchangeCode, err := generateRandomTokenB64(32)
	if err != nil {
		http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "internal_error"), http.StatusFound)
		return
	}
	exchPayload, _ := json.Marshal(oauthExchangePayload{
		UserID:     userID.String(),
		Provider:   provider,
		ClientType: st.ClientType,
	})
	exchKey := oauthExchPrefix + auth.HashToken(exchangeCode)
	if err := h.RDB.Set(r.Context(), exchKey, exchPayload, oauthExchangeTTL).Err(); err != nil {
		http.Redirect(w, r, appendQueryParam(targetRedirect, "error", "internal_error"), http.StatusFound)
		return
	}

	http.Redirect(w, r, appendQueryParam(targetRedirect, "exchange_code", exchangeCode), http.StatusFound)
}

// PostOAuthExchange handles POST /api/v1/auth/oauth/exchange.
// Always routes through mandatory 2FA when totp_enabled or policy requires it.
func (h *Handler) PostOAuthExchange(w http.ResponseWriter, r *http.Request) {
	var req models.OAuthExchangeRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	code := strings.TrimSpace(req.ExchangeCode)
	if code == "" || h.RDB == nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_EXCHANGE_CODE", "Invalid or expired OAuth exchange code")
		return
	}

	exchKey := oauthExchPrefix + auth.HashToken(code)
	raw, err := h.RDB.GetDel(r.Context(), exchKey).Result()
	if err != nil || raw == "" {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_EXCHANGE_CODE", "Invalid or expired OAuth exchange code")
		return
	}
	var payload oauthExchangePayload
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_EXCHANGE_CODE", "Invalid OAuth exchange payload")
		return
	}
	userID, err := uuid.Parse(payload.UserID)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_EXCHANGE_CODE", "Invalid user identifier")
		return
	}

	user, err := h.loadUserByID(r.Context(), userID)
	if err != nil || !user.IsActive {
		models.WriteError(w, http.StatusForbidden, "ACCOUNT_INACTIVE", "Account is inactive or not found")
		return
	}

	clientIP := auth.ClientIP(r, h.Cfg.TrustedProxies)
	if h.Lockout != nil {
		if st, lErr := h.Lockout.CheckLogin(r.Context(), user.Email, clientIP); lErr == nil && st.Locked {
			writeLockoutResponse(w, st)
			return
		}
	}

	clientType := h.normalizeClientType(req.ClientType)
	if req.ClientType == "" && payload.ClientType != "" {
		clientType = h.normalizeClientType(payload.ClientType)
	}
	authMethod := "oauth:" + payload.Provider

	// Mandatory 2FA is ALWAYS enforced after OAuth login (honoring valid trusted device tokens).
	if user.TOTPEnabled {
		trustTok := auth.ExtractMFATrustToken(r, req.MFATrustToken)
		if trustExp, trustID, ok := h.validateMFATrustDevice(r.Context(), user.ID, trustTok); ok {
			tx, txErr := h.Pool.Begin(r.Context())
			if txErr != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start session")
				return
			}
			defer tx.Rollback(r.Context())

			authResp, tokErr := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{}, issueTokenOptions{
				ClientType:        clientType,
				AuthMethod:        authMethod,
				MFAVerified:       true,
				MFATrustExpiresAt: trustExp,
			})
			if tokErr != nil {
				models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
				return
			}
			if cErr := tx.Commit(r.Context()); cErr != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit session")
				return
			}
			h.auditLog(r.Context(), r, security.SeverityInfo, security.EventMFATrustedDeviceUsed, &user.ID, "mfa_trusted_device:"+trustID.String(), map[string]any{
				"auth_method": authMethod,
				"client_type": clientType,
			})
			h.auditLog(r.Context(), r, security.SeverityInfo, security.EventOAuthLoginSuccess, &user.ID, "oauth:"+payload.Provider, map[string]any{
				"provider":       payload.Provider,
				"2fa":            true,
				"2fa_remembered": true,
				"client_type":    clientType,
			})
			models.WriteJSON(w, http.StatusOK, authResp)
			return
		}

		challengeTok, err := h.JWT.GenerateChallengeToken(user.ID, authMethod, clientType)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to create 2FA challenge")
			return
		}
		h.auditLog(r.Context(), r, security.SeverityInfo, security.EventOAuthLoginSuccess, &user.ID, "oauth:"+payload.Provider, map[string]any{
			"provider": payload.Provider,
			"stage":    "2fa_challenge",
		})
		models.WriteJSON(w, http.StatusOK, models.TwoFactorChallengeResponse{
			Requires2FA:    true,
			ChallengeToken: challengeTok,
			ExpiresIn:      int(auth.ChallengeTokenTTL.Seconds()),
		})
		return
	}

	if h.requires2FASetup(r.Context(), h.Pool, user) {
		setupTok, err := h.JWT.GenerateSetupToken(user.ID, user.Email, authMethod, clientType)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to create 2FA setup token")
			return
		}
		h.auditLog(r.Context(), r, security.SeverityInfo, security.EventOAuthLoginSuccess, &user.ID, "oauth:"+payload.Provider, map[string]any{
			"provider": payload.Provider,
			"stage":    "mfa_setup_required",
		})
		models.WriteJSON(w, http.StatusOK, models.Mandatory2FASetupResponse{
			MFASetupRequired: true,
			SetupToken:       setupTok,
			ExpiresIn:        int(auth.SetupTokenTTL.Seconds()),
			User:             &models.UserSummary{ID: user.ID, Email: user.Email, Name: user.Name},
		})
		return
	}

	// Only reached when REQUIRE_2FA_ALL_USERS=false and no policy enforces 2FA for this user.
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start session")
		return
	}
	defer tx.Rollback(r.Context())

	authResp, err := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{}, issueTokenOptions{
		ClientType:  clientType,
		AuthMethod:  authMethod,
		MFAVerified: false,
	})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit session")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventOAuthLoginSuccess, &user.ID, "oauth:"+payload.Provider, map[string]any{
		"provider":    payload.Provider,
		"2fa":         false,
		"client_type": clientType,
	})
	models.WriteJSON(w, http.StatusOK, authResp)
}

// ListOAuthAccounts handles GET /api/v1/auth/oauth/accounts.
func (h *Handler) ListOAuthAccounts(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var hasPassword bool
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT (password_hash IS NOT NULL AND password_hash <> '') FROM users WHERE id = $1
	`, u.ID).Scan(&hasPassword); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, provider, provider_email, avatar_url, created_at, updated_at
		FROM oauth_accounts
		WHERE user_id = $1
		ORDER BY created_at ASC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list linked OAuth accounts")
		return
	}
	defer rows.Close()

	items := make([]models.OAuthAccount, 0)
	for rows.Next() {
		var acc models.OAuthAccount
		if err := rows.Scan(&acc.ID, &acc.Provider, &acc.ProviderEmail, &acc.AvatarURL, &acc.CreatedAt, &acc.UpdatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan OAuth account")
			return
		}
		items = append(items, acc)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read OAuth accounts")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.OAuthAccountsResponse{
		Items:       items,
		HasPassword: hasPassword,
	})
}

// UnlinkOAuthAccount handles DELETE /api/v1/auth/oauth/accounts/{provider}.
func (h *Handler) UnlinkOAuthAccount(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	provider := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "provider")))
	if provider != "google" && provider != "github" && provider != "oidc" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Invalid OAuth provider")
		return
	}

	sudoOK, err := h.requireSudoMode(r.Context(), u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var hasPassword bool
	if err := tx.QueryRow(r.Context(), `
		SELECT (password_hash IS NOT NULL AND password_hash <> '') FROM users WHERE id = $1 FOR UPDATE
	`, u.ID).Scan(&hasPassword); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}

	var linkedCount int
	if err := tx.QueryRow(r.Context(), `SELECT COUNT(*) FROM oauth_accounts WHERE user_id = $1`, u.ID).Scan(&linkedCount); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count OAuth accounts")
		return
	}

	var exists bool
	if err := tx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM oauth_accounts WHERE user_id = $1 AND provider = $2)`, u.ID, provider).Scan(&exists); err != nil || !exists {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "OAuth provider is not linked to this account")
		return
	}

	if !hasPassword && linkedCount <= 1 {
		models.WriteError(w, http.StatusConflict, "LAST_AUTH_METHOD", "Cannot unlink your only sign-in method without setting a local password first")
		return
	}

	if _, err := tx.Exec(r.Context(), `DELETE FROM oauth_accounts WHERE user_id = $1 AND provider = $2`, u.ID, provider); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to unlink OAuth account")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit unlink")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventOAuthUnlinked, &u.ID, "oauth:"+provider, map[string]any{
		"provider": provider,
	})
	w.WriteHeader(http.StatusNoContent)
}

var (
	errAccountNotAuthorized = errors.New("account not authorized")
	errAccountInactive      = errors.New("account inactive")
)

func (h *Handler) resolveOAuthLoginUser(ctx context.Context, r *http.Request, provider string, ident oauthIdentity) (uuid.UUID, error) {
	// 1. Existing linked account.
	var uid uuid.UUID
	var isActive bool
	err := h.Pool.QueryRow(ctx, `
		SELECT u.id, u.is_active
		FROM oauth_accounts o
		JOIN users u ON u.id = o.user_id
		WHERE o.provider = $1 AND o.provider_user_id = $2
	`, provider, ident.ProviderUserID).Scan(&uid, &isActive)
	if err == nil {
		if !isActive {
			return uuid.Nil, errAccountInactive
		}
		_, _ = h.Pool.Exec(ctx, `
			UPDATE oauth_accounts SET provider_email = $3, avatar_url = $4, updated_at = NOW()
			WHERE provider = $1 AND provider_user_id = $2
		`, provider, ident.ProviderUserID, ident.Email, ident.AvatarURL)
		return uid, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, err
	}

	autoRegister, linkByVerifiedEmail, allowedEmails, allowedDomains := h.effectiveOAuthPolicy(ctx)

	// 2. Link by verified email to an existing local account.
	if linkByVerifiedEmail {
		err = h.Pool.QueryRow(ctx, `
			SELECT id, is_active FROM users WHERE LOWER(email) = LOWER($1)
		`, ident.Email).Scan(&uid, &isActive)
		if err == nil {
			if !isActive {
				return uuid.Nil, errAccountInactive
			}
			if lErr := h.linkOAuthAccount(ctx, uid, provider, ident); lErr != nil {
				return uuid.Nil, lErr
			}
			h.auditLog(ctx, r, security.SeverityLow, security.EventOAuthLinked, &uid, "oauth:"+provider, map[string]any{
				"provider":       provider,
				"provider_email": ident.Email,
				"via":            "verified_email",
			})
			return uid, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return uuid.Nil, err
		}
	}

	// 3. Auto-register / allowlist admission rules.
	if !isOAuthEmailPermitted(autoRegister, allowedEmails, allowedDomains, ident.Email) {
		return uuid.Nil, errAccountNotAuthorized
	}

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	defer tx.Rollback(ctx)

	var quota *int64
	if settings, sErr := h.getSystemSettings(ctx); sErr == nil && settings.DefaultQuotaBytes > 0 {
		q := settings.DefaultQuotaBytes
		quota = &q
	}

	displayName := strings.TrimSpace(ident.Name)
	if displayName == "" {
		if idx := strings.IndexByte(ident.Email, '@'); idx > 0 {
			displayName = ident.Email[:idx]
		} else {
			displayName = ident.Email
		}
	}
	if len(displayName) > 120 {
		displayName = displayName[:120]
	}

	newUID := uuid.New()
	if _, err := tx.Exec(ctx, `
		INSERT INTO users (id, email, name, password_hash, role, is_active, storage_quota_bytes)
		VALUES ($1, $2, $3, NULL, 'user', TRUE, $4)
	`, newUID, ident.Email, displayName, quota); err != nil {
		return uuid.Nil, err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO spaces (id, name, slug, type, owner_id, storage_quota_bytes)
		VALUES ($1, 'My Drive', $2, 'personal', $3, $4)
	`, uuid.New(), "personal-"+newUID.String(), newUID, quota); err != nil {
		return uuid.Nil, err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO oauth_accounts (user_id, provider, provider_user_id, provider_email, avatar_url)
		VALUES ($1, $2, $3, $4, $5)
	`, newUID, provider, ident.ProviderUserID, ident.Email, ident.AvatarURL); err != nil {
		return uuid.Nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return uuid.Nil, err
	}
	return newUID, nil
}

func isOAuthEmailPermitted(autoRegister bool, allowedEmails, allowedDomains []string, email string) bool {
	norm := strings.ToLower(strings.TrimSpace(email))
	if norm == "" {
		return false
	}
	hasAllowlist := len(allowedEmails) > 0 || len(allowedDomains) > 0
	if hasAllowlist {
		for _, allowed := range allowedEmails {
			if strings.EqualFold(norm, allowed) {
				return true
			}
		}
		if at := strings.LastIndexByte(norm, '@'); at >= 0 && at+1 < len(norm) {
			domain := norm[at+1:]
			for _, d := range allowedDomains {
				cleanDomain := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(d)), "@")
				if domain == cleanDomain {
					return true
				}
			}
		}
		return false
	}
	return autoRegister
}

func isOAuthEmailPermittedForAutoRegister(cfg *config.Config, email string) bool {
	if cfg == nil {
		return false
	}
	return isOAuthEmailPermitted(cfg.OAuthAutoRegister, cfg.OAuthAllowedEmails, cfg.OAuthAllowedDomains, email)
}

func (h *Handler) buildAdminOAuthProviderConfig(ctx context.Context, provider string) (models.AdminOAuthProviderConfig, error) {
	envID, envSecret := h.envOAuthCredentials(provider)
	cfgOut := models.AdminOAuthProviderConfig{
		Provider:    provider,
		CallbackURL: h.oauthCallbackURL(provider),
		Source:      "none",
	}

	var dbFound bool
	var dbEnabled bool
	var dbClientID string
	var dbSecretEnc *string
	var dbUpdatedAt time.Time
	if h.Pool != nil {
		err := h.Pool.QueryRow(ctx, `
			SELECT enabled, client_id, client_secret_enc, updated_at
			FROM oauth_provider_settings
			WHERE provider = $1
		`, provider).Scan(&dbEnabled, &dbClientID, &dbSecretEnc, &dbUpdatedAt)
		if err == nil {
			dbFound = true
		} else if !errors.Is(err, pgx.ErrNoRows) && !isUndefinedTableOrColumn(err) {
			return cfgOut, err
		}
	}

	if dbFound {
		cfgOut.Source = "db"
		cfgOut.Enabled = dbEnabled
		t := dbUpdatedAt
		cfgOut.UpdatedAt = &t
		if trimmedID := strings.TrimSpace(dbClientID); trimmedID != "" {
			cfgOut.ClientID = trimmedID
		} else {
			cfgOut.ClientID = envID
		}
		hasDBSecret := dbSecretEnc != nil && strings.TrimSpace(*dbSecretEnc) != ""
		cfgOut.HasClientSecret = hasDBSecret || envSecret != ""
		cfgOut.Configured = cfgOut.ClientID != "" && cfgOut.HasClientSecret
		return cfgOut, nil
	}

	if envID != "" || envSecret != "" {
		cfgOut.Source = "env"
		cfgOut.ClientID = envID
		cfgOut.HasClientSecret = envSecret != ""
		cfgOut.Configured = envID != "" && envSecret != ""
		cfgOut.Enabled = cfgOut.Configured
	}
	return cfgOut, nil
}

func (h *Handler) loadAdminOAuthSettingsResponse(ctx context.Context) (models.AdminOAuthSettingsResponse, error) {
	googleCfg, err := h.buildAdminOAuthProviderConfig(ctx, "google")
	if err != nil {
		return models.AdminOAuthSettingsResponse{}, err
	}
	githubCfg, err := h.buildAdminOAuthProviderConfig(ctx, "github")
	if err != nil {
		return models.AdminOAuthSettingsResponse{}, err
	}
	autoReg, linkVerified, allowedEmails, allowedDomains := h.effectiveOAuthPolicy(ctx)
	publicURL := ""
	if h.Cfg != nil {
		publicURL = strings.TrimRight(strings.TrimSpace(h.Cfg.OAuthCallbackBaseURL()), "/")
	}
	return models.AdminOAuthSettingsResponse{
		Google:              googleCfg,
		GitHub:              githubCfg,
		PublicURL:           publicURL,
		AutoRegister:        autoReg,
		LinkByVerifiedEmail: linkVerified,
		AllowedEmails:       allowedEmails,
		AllowedDomains:      allowedDomains,
	}, nil
}

// GetAdminOAuthSettings handles GET /api/v1/admin/oauth.
// Never returns plaintext client secrets.
func (h *Handler) GetAdminOAuthSettings(w http.ResponseWriter, r *http.Request) {
	resp, err := h.loadAdminOAuthSettingsResponse(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load OAuth settings")
		return
	}
	models.WriteJSON(w, http.StatusOK, resp)
}

func (h *Handler) applyAdminOAuthProviderUpdate(ctx context.Context, provider string, upd *models.AdminOAuthProviderUpdate) error {
	if upd == nil {
		return nil
	}
	envID, envSecret := h.envOAuthCredentials(provider)

	var enabled bool
	var clientID string
	var secretEnc *string

	err := h.Pool.QueryRow(ctx, `
		SELECT enabled, client_id, client_secret_enc
		FROM oauth_provider_settings
		WHERE provider = $1
	`, provider).Scan(&enabled, &clientID, &secretEnc)
	if errors.Is(err, pgx.ErrNoRows) {
		clientID = envID
		enabled = envID != "" && envSecret != ""
	} else if err != nil {
		return err
	}

	if upd.Enabled != nil {
		enabled = *upd.Enabled
	}
	if upd.ClientID != nil {
		clientID = strings.TrimSpace(*upd.ClientID)
	}
	if upd.ClearClientSecret {
		secretEnc = nil
	} else if upd.ClientSecret != nil {
		trimmed := strings.TrimSpace(*upd.ClientSecret)
		if trimmed != "" {
			if h.Crypto == nil {
				return errors.New("encryption service unavailable")
			}
			enc, encErr := h.Crypto.EncryptAESGCM([]byte(trimmed))
			if encErr != nil {
				return encErr
			}
			secretEnc = &enc
		}
	}

	effectiveID := clientID
	if effectiveID == "" {
		effectiveID = envID
	}
	hasEffectiveSecret := (secretEnc != nil && strings.TrimSpace(*secretEnc) != "") || (!upd.ClearClientSecret && envSecret != "")
	if enabled && (effectiveID == "" || !hasEffectiveSecret) {
		return fmt.Errorf("validation:%s requires both client_id and client_secret to be enabled", provider)
	}

	_, err = h.Pool.Exec(ctx, `
		INSERT INTO oauth_provider_settings (provider, enabled, client_id, client_secret_enc, updated_at)
		VALUES ($1, $2, $3, $4, NOW())
		ON CONFLICT (provider) DO UPDATE
		SET enabled = EXCLUDED.enabled,
		    client_id = EXCLUDED.client_id,
		    client_secret_enc = EXCLUDED.client_secret_enc,
		    updated_at = NOW()
	`, provider, enabled, clientID, secretEnc)
	return err
}

// UpdateAdminOAuthSettings handles PUT /api/v1/admin/oauth (admin + Sudo Mode required).
func (h *Handler) UpdateAdminOAuthSettings(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	sudoOK, err := h.requireSudoMode(r.Context(), actor.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to verify sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var req models.AdminOAuthSettingsUpdateRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	updatedProviders := make([]string, 0, 2)
	if req.Google != nil {
		if err := h.applyAdminOAuthProviderUpdate(r.Context(), "google", req.Google); err != nil {
			if strings.HasPrefix(err.Error(), "validation:") {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", strings.TrimPrefix(err.Error(), "validation:"))
				return
			}
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save Google OAuth settings")
			return
		}
		updatedProviders = append(updatedProviders, "google")
	}
	if req.GitHub != nil {
		if err := h.applyAdminOAuthProviderUpdate(r.Context(), "github", req.GitHub); err != nil {
			if strings.HasPrefix(err.Error(), "validation:") {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", strings.TrimPrefix(err.Error(), "validation:"))
				return
			}
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save GitHub OAuth settings")
			return
		}
		updatedProviders = append(updatedProviders, "github")
	}

	if req.AutoRegister != nil || req.LinkByVerifiedEmail != nil || req.AllowedEmails != nil || req.AllowedDomains != nil {
		var dbAutoReg, dbLinkVerified *bool
		var dbAllowedEmails, dbAllowedDomains *string
		_ = h.Pool.QueryRow(r.Context(), `
			SELECT oauth_auto_register, oauth_link_by_verified_email, oauth_allowed_emails, oauth_allowed_domains
			FROM system_settings
			WHERE id = 1
		`).Scan(&dbAutoReg, &dbLinkVerified, &dbAllowedEmails, &dbAllowedDomains)

		if req.AutoRegister != nil {
			v := *req.AutoRegister
			dbAutoReg = &v
		}
		if req.LinkByVerifiedEmail != nil {
			v := *req.LinkByVerifiedEmail
			dbLinkVerified = &v
		}
		if req.AllowedEmails != nil {
			joined := strings.Join(normalizeOAuthCSVSlice(*req.AllowedEmails), ",")
			dbAllowedEmails = &joined
		}
		if req.AllowedDomains != nil {
			cleaned := make([]string, 0, len(*req.AllowedDomains))
			for _, d := range *req.AllowedDomains {
				cleaned = append(cleaned, strings.TrimPrefix(strings.ToLower(strings.TrimSpace(d)), "@"))
			}
			joined := strings.Join(normalizeOAuthCSVSlice(cleaned), ",")
			dbAllowedDomains = &joined
		}

		if _, err := h.Pool.Exec(r.Context(), `
			UPDATE system_settings
			SET oauth_auto_register = $1,
			    oauth_link_by_verified_email = $2,
			    oauth_allowed_emails = $3,
			    oauth_allowed_domains = $4,
			    updated_at = NOW()
			WHERE id = 1
		`, dbAutoReg, dbLinkVerified, dbAllowedEmails, dbAllowedDomains); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save OAuth policy settings")
			return
		}
	}

	resp, err := h.loadAdminOAuthSettingsResponse(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to reload OAuth settings")
		return
	}

	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "oauth_settings", map[string]any{
		"action":                 "update_oauth_settings",
		"updated_providers":      updatedProviders,
		"google_enabled":         resp.Google.Enabled,
		"github_enabled":         resp.GitHub.Enabled,
		"auto_register":          resp.AutoRegister,
		"link_by_verified_email": resp.LinkByVerifiedEmail,
	})
	models.WriteJSON(w, http.StatusOK, resp)
}

func (h *Handler) linkOAuthAccount(ctx context.Context, userID uuid.UUID, provider string, ident oauthIdentity) error {
	_, err := h.Pool.Exec(ctx, `
		INSERT INTO oauth_accounts (user_id, provider, provider_user_id, provider_email, avatar_url)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (user_id, provider) DO UPDATE
		SET provider_user_id = EXCLUDED.provider_user_id,
		    provider_email = EXCLUDED.provider_email,
		    avatar_url = EXCLUDED.avatar_url,
		    updated_at = NOW()
	`, userID, provider, ident.ProviderUserID, ident.Email, ident.AvatarURL)
	return err
}

func (h *Handler) exchangeOAuthCodeForIdentity(
	ctx context.Context,
	provider string,
	ep OAuthProviderEndpoints,
	clientID, clientSecret, code, codeVerifier, expectedNonce string,
) (oauthIdentity, error) {
	client := h.oauthService().HTTPClient
	if client == nil {
		client = defaultOAuthHTTPClient()
	}

	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", h.oauthCallbackURL(provider))
	form.Set("client_id", clientID)
	form.Set("client_secret", clientSecret)
	form.Set("code_verifier", codeVerifier)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return oauthIdentity{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return oauthIdentity{}, fmt.Errorf("token exchange failed: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return oauthIdentity{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return oauthIdentity{}, fmt.Errorf("token endpoint returned HTTP %d", resp.StatusCode)
	}

	var tokenResp struct {
		AccessToken string `json:"access_token"`
		IDToken     string `json:"id_token"`
	}
	if err := json.Unmarshal(body, &tokenResp); err != nil {
		return oauthIdentity{}, fmt.Errorf("invalid token response: %w", err)
	}
	if tokenResp.AccessToken == "" && tokenResp.IDToken == "" {
		return oauthIdentity{}, errors.New("missing access_token and id_token")
	}

	if provider == "google" {
		return fetchGoogleIdentity(ctx, client, ep, clientID, tokenResp.IDToken, tokenResp.AccessToken, expectedNonce)
	}
	return fetchGitHubIdentity(ctx, client, ep, tokenResp.AccessToken)
}

func fetchGoogleIdentity(ctx context.Context, client *http.Client, ep OAuthProviderEndpoints, clientID, idToken, accessToken, expectedNonce string) (oauthIdentity, error) {
	if idToken != "" {
		claims, err := parseJWTUnverifiedClaims(idToken)
		if err != nil {
			return oauthIdentity{}, fmt.Errorf("invalid google id_token: %w", err)
		}
		// Validate nonce (constant-time) when present in token or required by Google OIDC.
		gotNonce, _ := claims["nonce"].(string)
		if expectedNonce != "" && subtle.ConstantTimeCompare([]byte(gotNonce), []byte(expectedNonce)) != 1 {
			return oauthIdentity{}, errors.New("google id_token nonce mismatch")
		}
		// Validate audience matches configured client ID.
		if aud, ok := claims["aud"].(string); !ok || aud != clientID {
			return oauthIdentity{}, errors.New("google id_token audience mismatch")
		}
		// Validate issuer when standard Google issuer or non-empty.
		if iss, ok := claims["iss"].(string); ok && iss != "" {
			if iss != "https://accounts.google.com" && iss != "accounts.google.com" && !strings.HasPrefix(iss, "http://127.0.0.1") && !strings.HasPrefix(iss, "http://localhost") {
				return oauthIdentity{}, errors.New("google id_token issuer invalid")
			}
		}
		// Validate expiry.
		if expF, ok := claims["exp"].(float64); ok && int64(expF) < time.Now().UTC().Unix() {
			return oauthIdentity{}, errors.New("google id_token expired")
		}
		sub, _ := claims["sub"].(string)
		email, _ := claims["email"].(string)
		name, _ := claims["name"].(string)
		pic, _ := claims["picture"].(string)
		verified, _ := claims["email_verified"].(bool)
		if !verified {
			return oauthIdentity{}, errors.New("email_not_verified")
		}
		if sub != "" && email != "" {
			return oauthIdentity{
				ProviderUserID: sub,
				Email:          email,
				EmailVerified:  verified,
				Name:           name,
				AvatarURL:      pic,
			}, nil
		}
	}

	if ep.UserInfoURL == "" || accessToken == "" {
		return oauthIdentity{}, errors.New("missing google userinfo")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ep.UserInfoURL, nil)
	if err != nil {
		return oauthIdentity{}, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := client.Do(req)
	if err != nil {
		return oauthIdentity{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return oauthIdentity{}, fmt.Errorf("google userinfo returned HTTP %d", resp.StatusCode)
	}
	var info struct {
		Sub           string `json:"sub"`
		Email         string `json:"email"`
		EmailVerified bool   `json:"email_verified"`
		Name          string `json:"name"`
		Picture       string `json:"picture"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&info); err != nil {
		return oauthIdentity{}, err
	}
	if !info.EmailVerified {
		return oauthIdentity{}, errors.New("email_not_verified")
	}
	if info.Sub == "" || info.Email == "" {
		return oauthIdentity{}, errors.New("incomplete google userinfo")
	}
	return oauthIdentity{
		ProviderUserID: info.Sub,
		Email:          info.Email,
		EmailVerified:  true,
		Name:           info.Name,
		AvatarURL:      info.Picture,
	}, nil
}

func fetchGitHubIdentity(ctx context.Context, client *http.Client, ep OAuthProviderEndpoints, accessToken string) (oauthIdentity, error) {
	if accessToken == "" {
		return oauthIdentity{}, errors.New("missing github access_token")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ep.UserInfoURL, nil)
	if err != nil {
		return oauthIdentity{}, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := client.Do(req)
	if err != nil {
		return oauthIdentity{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return oauthIdentity{}, fmt.Errorf("github user endpoint returned HTTP %d", resp.StatusCode)
	}
	var ghUser struct {
		ID        int64  `json:"id"`
		Login     string `json:"login"`
		Name      string `json:"name"`
		AvatarURL string `json:"avatar_url"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&ghUser); err != nil {
		return oauthIdentity{}, err
	}
	if ghUser.ID == 0 {
		return oauthIdentity{}, errors.New("invalid github user id")
	}

	eReq, err := http.NewRequestWithContext(ctx, http.MethodGet, ep.UserEmailsURL, nil)
	if err != nil {
		return oauthIdentity{}, err
	}
	eReq.Header.Set("Authorization", "Bearer "+accessToken)
	eReq.Header.Set("Accept", "application/vnd.github+json")
	eResp, err := client.Do(eReq)
	if err != nil {
		return oauthIdentity{}, err
	}
	defer eResp.Body.Close()
	if eResp.StatusCode < 200 || eResp.StatusCode >= 300 {
		return oauthIdentity{}, fmt.Errorf("github emails endpoint returned HTTP %d", eResp.StatusCode)
	}
	var emails []struct {
		Email    string `json:"email"`
		Primary  bool   `json:"primary"`
		Verified bool   `json:"verified"`
	}
	if err := json.NewDecoder(io.LimitReader(eResp.Body, 1<<20)).Decode(&emails); err != nil {
		return oauthIdentity{}, err
	}
	var chosenEmail string
	for _, e := range emails {
		if e.Primary && e.Verified && strings.TrimSpace(e.Email) != "" {
			chosenEmail = strings.TrimSpace(e.Email)
			break
		}
	}
	if chosenEmail == "" {
		for _, e := range emails {
			if e.Verified && strings.TrimSpace(e.Email) != "" {
				chosenEmail = strings.TrimSpace(e.Email)
				break
			}
		}
	}
	if chosenEmail == "" {
		return oauthIdentity{}, errors.New("email_not_verified")
	}
	name := strings.TrimSpace(ghUser.Name)
	if name == "" {
		name = ghUser.Login
	}
	return oauthIdentity{
		ProviderUserID: fmt.Sprintf("%d", ghUser.ID),
		Email:          chosenEmail,
		EmailVerified:  true,
		Name:           name,
		AvatarURL:      ghUser.AvatarURL,
	}, nil
}

func parseJWTUnverifiedClaims(token string) (map[string]any, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, errors.New("malformed jwt")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil {
		return nil, err
	}
	return claims, nil
}
